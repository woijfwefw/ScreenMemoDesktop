import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { visionRecognize } from '../shared/native.js';
import { nativeModule } from '../shared/runtime.js';
import { ensureOcrModels } from './ocr-models.js';

type OrtModule = typeof import('onnxruntime-node');
type OrtSession = import('onnxruntime-node').InferenceSession;

interface Point { x: number; y: number }
type Quad = [Point, Point, Point, Point];
interface RgbImage { data: Uint8Array; width: number; height: number }
interface TextCrop { index: number; image: RgbImage; ratio: number }
export interface OcrResult { text: string; regions: string; engine: string }

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function roundCoordinate(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

function orderQuad(points: readonly Point[]): Quad {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  const left = sorted.slice(0, 2).sort((a, b) => a.y - b.y);
  const right = sorted.slice(2, 4).sort((a, b) => a.y - b.y);
  return [left[0], right[0], right[1], left[1]];
}

function cross(origin: Point, a: Point, b: Point): number {
  return (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
}

function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const unique = sorted.filter((point, index) => index === 0 || point.x !== sorted[index - 1].x || point.y !== sorted[index - 1].y);
  if (unique.length < 3) return unique;
  const lower: Point[] = [];
  const upper: Point[] = [];
  for (const point of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  for (let index = unique.length - 1; index >= 0; index--) {
    const point = unique[index];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function minimumRectangle(points: readonly Point[]): { box: Quad; minSide: number } | undefined {
  const hull = convexHull(points);
  if (hull.length < 3) return undefined;
  let bestArea = Infinity;
  let result: { box: Quad; minSide: number } | undefined;
  for (let index = 0; index < hull.length; index++) {
    const origin = hull[index];
    const next = hull[(index + 1) % hull.length];
    const length = Math.hypot(next.x - origin.x, next.y - origin.y);
    if (length === 0) continue;
    const ux = (next.x - origin.x) / length;
    const uy = (next.y - origin.y) / length;
    const vx = -uy;
    const vy = ux;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const point of hull) {
      const dx = point.x - origin.x;
      const dy = point.y - origin.y;
      const u = ux * dx + uy * dy;
      const v = vx * dx + vy * dy;
      minU = Math.min(minU, u);
      maxU = Math.max(maxU, u);
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
    }
    const width = maxU - minU;
    const height = maxV - minV;
    const area = width * height;
    if (area < bestArea) {
      bestArea = area;
      const point = (u: number, v: number): Point => ({ x: origin.x + ux * u + vx * v, y: origin.y + uy * u + vy * v });
      result = { box: orderQuad([point(minU, minV), point(maxU, minV), point(maxU, maxV), point(minU, maxV)]), minSide: Math.min(width, height) };
    }
  }
  return result;
}

// Suzuki border following, with foreground-pixel coordinates and hole contours.
function findContours(prediction: Float32Array, width: number, height: number): Point[][] {
  const pixels = new Int32Array(width * height);
  for (let index = 0; index < pixels.length; index++) pixels[index] = prediction[index] > 0.3 ? 1 : 0;
  const directions: Point[] = [{ x: -1, y: 0 }, { x: -1, y: -1 }, { x: 0, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: -1, y: 1 }];
  const directionIndex = (x: number, y: number): number => directions.findIndex(point => point.x === x && point.y === y);
  const nonzero = (x: number, y: number): boolean => x >= 0 && x < width && y >= 0 && y < height && pixels[y * width + x] !== 0;
  const contours: Point[][] = [];
  let border = 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = pixels[y * width + x];
      if (value === 0) continue;
      let initialDirection: number;
      if (value === 1 && x > 0 && pixels[y * width + x - 1] === 0) initialDirection = 0;
      else if (value > 0 && x + 1 < width && pixels[y * width + x + 1] === 0) initialDirection = 4;
      else continue;
      border++;
      let first: Point | undefined;
      for (let step = 0; step < 8; step++) {
        const direction = directions[(initialDirection + step) % 8];
        if (nonzero(x + direction.x, y + direction.y)) {
          first = { x: x + direction.x, y: y + direction.y };
          break;
        }
      }
      const points: Point[] = [];
      if (!first) {
        points.push({ x, y });
        pixels[y * width + x] = -border;
      } else {
        let previous = first;
        let current = { x, y };
        for (;;) {
          points.push(current);
          const start = directionIndex(previous.x - current.x, previous.y - current.y);
          let next = current;
          let rightEdge = false;
          for (let step = 7; step >= 0; step--) {
            const offset = (start + step) % 8;
            const direction = directions[offset];
            if (nonzero(current.x + direction.x, current.y + direction.y)) {
              next = { x: current.x + direction.x, y: current.y + direction.y };
              break;
            }
            if (offset === 4) rightEdge = true;
          }
          const position = current.y * width + current.x;
          if (current.x + 1 === width || rightEdge) pixels[position] = -border;
          else if (pixels[position] === 1) pixels[position] = border;
          if (next.x === x && next.y === y && current.x === first.x && current.y === first.y) break;
          previous = current;
          current = next;
        }
      }
      contours.push(points);
    }
  }
  return contours;
}

function boxScore(prediction: Float32Array, width: number, height: number, box: Quad): number {
  const minX = clamp(Math.floor(Math.min(...box.map(point => point.x))), 0, width - 1);
  const maxX = clamp(Math.ceil(Math.max(...box.map(point => point.x))), 0, width - 1) + 1;
  const minY = clamp(Math.floor(Math.min(...box.map(point => point.y))), 0, height - 1);
  const maxY = clamp(Math.ceil(Math.max(...box.map(point => point.y))), 0, height - 1) + 1;
  let total = 0;
  let count = 0;
  for (let row = minY; row < maxY; row++) {
    const y = row + 0.5;
    const intersections: number[] = [];
    for (let index = 0; index < 4; index++) {
      const a = box[index];
      const b = box[(index + 1) % 4];
      if ((a.y <= y && y < b.y) || (b.y <= y && y < a.y)) intersections.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
    }
    intersections.sort((a, b) => a - b);
    let lineScore = 0;
    for (let index = 0; index + 1 < intersections.length; index += 2) {
      const left = Math.trunc(Math.max(intersections[index], minX));
      const right = Math.trunc(Math.min(intersections[index + 1], maxX));
      for (let x = left; x < right; x++) {
        lineScore = Math.fround(lineScore + prediction[row * width + x]);
        count++;
      }
    }
    total = Math.fround(total + lineScore);
  }
  return count === 0 ? 0 : total / count;
}

function unclipRectangle(box: Quad): { box: Quad; minSide: number } | undefined {
  const width = Math.hypot(box[1].x - box[0].x, box[1].y - box[0].y);
  const height = Math.hypot(box[3].x - box[0].x, box[3].y - box[0].y);
  if (width === 0 || height === 0) return undefined;
  const delta = width * height * 1.5 / (2 * (width + height));
  const ux = (box[1].x - box[0].x) / width;
  const uy = (box[1].y - box[0].y) / width;
  const vx = (box[3].x - box[0].x) / height;
  const vy = (box[3].y - box[0].y) / height;
  // The enclosing minimum rectangle of a round offset of a rectangle expands
  // each half extent by delta; recognition consumes that enclosing quad.
  const shift = (point: Point, u: number, v: number): Point => ({ x: point.x + delta * (ux * u + vx * v), y: point.y + delta * (uy * u + vy * v) });
  return { box: [shift(box[0], -1, -1), shift(box[1], 1, -1), shift(box[2], 1, 1), shift(box[3], -1, 1)], minSide: Math.min(width, height) + 2 * delta };
}

function sortBoxes(boxes: Quad[]): Quad[] {
  const minimum = (box: Quad, axis: 'x' | 'y'): number => Math.min(...box.map(point => point[axis]));
  boxes.sort((a, b) => minimum(a, 'y') - minimum(b, 'y') || minimum(a, 'x') - minimum(b, 'x'));
  for (let index = 0; index + 1 < boxes.length; index++) {
    for (let previous = index; previous >= 0; previous--) {
      if (Math.abs(minimum(boxes[previous + 1], 'y') - minimum(boxes[previous], 'y')) < 10 && minimum(boxes[previous + 1], 'x') < minimum(boxes[previous], 'x')) {
        [boxes[previous], boxes[previous + 1]] = [boxes[previous + 1], boxes[previous]];
      } else break;
    }
  }
  return boxes;
}

function detectionBoxes(prediction: Float32Array, width: number, height: number, originalWidth: number, originalHeight: number): Quad[] {
  const boxes: Quad[] = [];
  for (const contour of findContours(prediction, width, height)) {
    const rectangle = minimumRectangle(contour);
    if (!rectangle || rectangle.minSide < 3 || boxScore(prediction, width, height, rectangle.box) < 0.6) continue;
    const expanded = unclipRectangle(rectangle.box);
    if (!expanded || expanded.minSide < 5) continue;
    boxes.push(expanded.box.map(point => ({ x: clamp(roundCoordinate(point.x * originalWidth / width), 0, originalWidth), y: clamp(roundCoordinate(point.y * originalHeight / height), 0, originalHeight) })) as Quad);
  }
  return sortBoxes(boxes);
}

interface Contribution { first: number; weights: number[] }

function triangleContributions(input: number, output: number): Contribution[] {
  const ratio = input / output;
  const support = Math.max(1, ratio);
  return Array.from({ length: output }, (_, index) => {
    const center = (index + 0.5) * ratio;
    const first = Math.max(0, Math.floor(center - support));
    const last = Math.min(input, Math.ceil(center + support));
    const weights: number[] = [];
    let total = 0;
    for (let source = first; source < last; source++) {
      const weight = Math.max(0, 1 - Math.abs((source + 0.5 - center) / support));
      weights.push(weight);
      total += weight;
    }
    return { first, weights: weights.map(weight => weight / total) };
  });
}

function resizeTriangle(image: RgbImage, width: number, height: number): RgbImage {
  if (image.width === width && image.height === height) return image;
  const horizontal = triangleContributions(image.width, width);
  const vertical = triangleContributions(image.height, height);
  const intermediate = new Float32Array(image.width * height * 3);
  for (let y = 0; y < height; y++) {
    const contribution = vertical[y];
    for (let x = 0; x < image.width; x++) {
      const target = (y * image.width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        let value = 0;
        for (let index = 0; index < contribution.weights.length; index++) value += image.data[((contribution.first + index) * image.width + x) * 3 + channel] * contribution.weights[index];
        intermediate[target + channel] = value;
      }
    }
  }
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const contribution = horizontal[x];
      const target = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        let value = 0;
        for (let index = 0; index < contribution.weights.length; index++) value += intermediate[(y * image.width + contribution.first + index) * 3 + channel] * contribution.weights[index];
        data[target + channel] = clamp(Math.round(value), 0, 255);
      }
    }
  }
  return { data, width, height };
}

function cubicWeight(value: number): number {
  const distance = Math.abs(value);
  return distance <= 1 ? 1.5 * distance ** 3 - 2.5 * distance ** 2 + 1 : distance < 2 ? -0.5 * distance ** 3 + 2.5 * distance ** 2 - 4 * distance + 2 : 0;
}

function solveHomography(from: Quad, to: Quad): number[] {
  const matrix: number[][] = [];
  for (let index = 0; index < 4; index++) {
    const { x, y } = from[index];
    const target = to[index];
    matrix.push([x, y, 1, 0, 0, 0, -target.x * x, -target.x * y, target.x]);
    matrix.push([0, 0, 0, x, y, 1, -target.y * x, -target.y * y, target.y]);
  }
  for (let column = 0; column < 8; column++) {
    let pivot = column;
    for (let row = column + 1; row < 8; row++) if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    if (Math.abs(matrix[pivot][column]) < Number.EPSILON) throw new Error('无法计算 OCR 文本区域透视变换');
    [matrix[pivot], matrix[column]] = [matrix[column], matrix[pivot]];
    const divisor = matrix[column][column];
    for (let index = column; index <= 8; index++) matrix[column][index] /= divisor;
    for (let row = 0; row < 8; row++) {
      if (row === column) continue;
      const scale = matrix[row][column];
      for (let index = column; index <= 8; index++) matrix[row][index] -= scale * matrix[column][index];
    }
  }
  return matrix.map(row => row[8]).concat(1);
}

function cropQuad(image: RgbImage, input: Quad): RgbImage | undefined {
  const box = orderQuad(input);
  const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
  const width = Math.round(Math.max(distance(box[0], box[1]), distance(box[2], box[3])));
  const height = Math.round(Math.max(distance(box[0], box[3]), distance(box[1], box[2])));
  const left = Math.max(0, Math.trunc(Math.min(...box.map(point => point.x))));
  const top = Math.max(0, Math.trunc(Math.min(...box.map(point => point.y))));
  const right = Math.min(image.width, Math.trunc(Math.max(...box.map(point => point.x))));
  const bottom = Math.min(image.height, Math.trunc(Math.max(...box.map(point => point.y))));
  if (width === 0 || height === 0 || right <= left || bottom <= top) return undefined;
  const source = box.map(point => ({ x: point.x - left, y: point.y - top })) as Quad;
  const rectangle: Quad = [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }];
  const transform = solveHomography(rectangle, source);
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const divisor = transform[6] * x + transform[7] * y + 1;
      const sourceX = (transform[0] * x + transform[1] * y + transform[2]) / divisor;
      const sourceY = (transform[3] * x + transform[4] * y + transform[5]) / divisor;
      const integerX = Math.floor(sourceX);
      const integerY = Math.floor(sourceY);
      const weightsX = [-1, 0, 1, 2].map(offset => cubicWeight(sourceX - integerX - offset));
      const weightsY = [-1, 0, 1, 2].map(offset => cubicWeight(sourceY - integerY - offset));
      const values = [0, 0, 0];
      for (let row = 0; row < 4; row++) {
        const sampleY = top + clamp(integerY + row - 1, 0, bottom - top - 1);
        for (let column = 0; column < 4; column++) {
          const sampleX = left + clamp(integerX + column - 1, 0, right - left - 1);
          const weight = weightsY[row] * weightsX[column];
          const position = (sampleY * image.width + sampleX) * 3;
          for (let channel = 0; channel < 3; channel++) values[channel] += image.data[position + channel] * weight;
        }
      }
      const target = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel++) data[target + channel] = clamp(Math.round(values[channel]), 0, 255);
    }
  }
  if (height < width * 1.5) return { data, width, height };
  const rotated = new Uint8Array(data.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const target = ((width - 1 - x) * height + y) * 3;
    const source = (y * width + x) * 3;
    rotated.set(data.subarray(source, source + 3), target);
  }
  return { data: rotated, width: height, height: width };
}

function decodeCtc(output: import('onnxruntime-node').Tensor, dictionary: readonly string[]): string[] {
  if (output.type !== 'float32' || output.dims.length !== 3) throw new Error('OCR 识别模型输出格式不正确');
  const [batch, timesteps, classes] = output.dims;
  if (classes !== dictionary.length) throw new Error(`OCR 模型与字典不匹配：${classes} / ${dictionary.length}`);
  const probabilities = output.data as Float32Array;
  const texts: string[] = [];
  for (let item = 0; item < batch; item++) {
    let previous = -1;
    let text = '';
    for (let timestep = 0; timestep < timesteps; timestep++) {
      const offset = (item * timesteps + timestep) * classes;
      let chosen = 0;
      let probability = probabilities[offset];
      for (let character = 1; character < classes; character++) if (probabilities[offset + character] >= probability) {
        chosen = character;
        probability = probabilities[offset + character];
      }
      if (chosen !== 0 && chosen !== previous) text += dictionary[chosen];
      previous = chosen;
    }
    texts.push(text);
  }
  return texts;
}

/**
 * 两个模型共用的会话参数。
 * - 关掉 CPU arena：每帧、每批文字行的张量形状都不一样，arena 会留住见过的最大一次、从不归还
 *   （十帧 1920x1080 后 2.4 GB，跑几个小时约 4 GB），把引擎内存耗尽。关掉后每次推理用完就释放。
 * - 2 个线程、线程池不自旋：4 线程加自旋时，线程在等活的空档里空转吃 CPU，机器忙的时候浪费最大。
 *   实测每帧 OCR 11.8 → 8.9 CPU 秒（机器忙时 15.9–19.4 → 10.4），峰值约少 50 MB，识别文字逐字相同；
 *   代价是一帧的墙钟时间 3.1 → 5.2–6.5 秒，连续变化时排几帧队，屏幕一停就追上。
 *   extra 是 onnxruntime 的会话配置项（session.intra_op.allow_spinning 等），onnxruntime-node 1.30 实测生效。
 */
export const OCR_SESSION_OPTIONS: import('onnxruntime-node').InferenceSession.SessionOptions = {
  executionProviders: ['cpu'],
  intraOpNumThreads: 2,
  interOpNumThreads: 1,
  enableCpuMemArena: false,
  extra: { session: { intra_op: { allow_spinning: '0' }, inter_op: { allow_spinning: '0' } } },
};

/** 识别模型的输入高度（PP-OCR rec 固定 48） */
export const REC_HEIGHT = 48;
/** 识别输入的最小宽度（短词补白到这个宽度，和训练时一致） */
export const REC_MIN_WIDTH = 320;
/**
 * 识别输入的最大宽度（宽高比上限 25）。超长的一行（整屏宽的标题栏、日志行）原来按原宽高比送进去，
 * 一批 8 行时输出张量最大 184 MB；封顶后最大 86 MB，样本上字符召回 99.9%。
 */
export const REC_MAX_WIDTH = 1200;
/**
 * 每批识别几行。原来 8 行一批、补白到这批里最宽的一行，内存峰值跟着最宽的行翻 8 倍；
 * 一行一批后 OCR 峰值 804 → 674 MB、rec 少约 11% CPU，文字差异极小（字符召回 99.7%，相似度 0.996）。
 * 系统内存吃紧时 OCR 不容易因为 bad_alloc 失败；以后按文字行像素缓存识别结果也要求一行一批（结果只取决于这一行）。
 */
export const REC_BATCH_SIZE = 1;

/** 一批文字行（各自的宽高比）送进识别模型的张量宽度：补白到最宽的一行，不小于 REC_MIN_WIDTH、不大于 REC_MAX_WIDTH */
export function recognitionTensorWidth(ratios: readonly number[]): number {
  return Math.trunc(REC_HEIGHT * Math.min(REC_MAX_WIDTH / REC_HEIGHT, Math.max(REC_MIN_WIDTH / REC_HEIGHT, ...ratios)));
}

/**
 * 识别结果缓存的条数上限（每个 PpOcr 实例一份）。一条是约 40 个字符的键加上一行文字，
 * 一行最多 REC_MAX_WIDTH / 8 = 150 个字，4096 条最坏约 2 MB，平常几百 KB；约够最近十几到几十帧的文字行。
 */
export const REC_CACHE_ENTRIES = 4096;

export interface PpOcrOptions {
  /** 识别结果缓存的条数上限，0 关掉缓存 */
  recCacheEntries?: number;
}

export interface RecognitionCacheStats {
  /** 命中缓存、没跑识别模型的文字行数 */
  hits: number;
  /** 没命中、跑了识别模型的文字行数（缓存关着时不计） */
  misses: number;
  entries: number;
}

/**
 * 按送进识别模型的输入缓存识别出的文字。一行一批时这一行的输入（缩放到高 48 的像素、补白后的张量宽度）
 * 完全决定输出，推理又是确定的，所以输入相同就直接用上次的文字，结果逐字不变。
 * 连续的截图里很多行（菜单、标题栏、侧栏、没滚动的正文）像素完全不变：真实的 30 帧连续截图上
 * 36% 的行命中，识别 CPU 少 32%、整帧 OCR 的 CPU 少 24%；隔几小时到几天的 27 帧上命中 11%、整帧少 9%。
 * 两种情况下开关缓存的结果都逐字、逐框相同。
 * Map 按插入顺序迭代：命中时删掉重插挪到最新，超过上限删最旧的。
 */
class RecognitionCache {
  private readonly entries = new Map<string, string>();
  hits = 0;
  misses = 0;

  constructor(private readonly capacity: number) {}

  get(key: string): string | undefined {
    const text = this.entries.get(key);
    if (text === undefined) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.entries.delete(key);
    this.entries.set(key, text);
    return text;
  }

  set(key: string, text: string): void {
    this.entries.delete(key);
    this.entries.set(key, text);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  stats(): RecognitionCacheStats {
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }
}

/**
 * 一行文字送进识别模型的输入的指纹：张量宽度、像素宽度和缩放后的 RGB 字节（高固定 48）。
 * 张量里像素以外补的是 0，所以这三样相同 ⇔ 送进模型的张量相同。
 * sha1 约 1 GB/s（这里比 md5、sha256 都快），一行最多 1200x48x3 = 169 KB，每行 0.05–0.2 ms，远小于一次识别推理。
 */
function recognitionKey(normalized: RgbImage, tensorWidth: number): string {
  return `${tensorWidth}:${normalized.width}:${createHash('sha1').update(normalized.data).digest('base64')}`;
}

let sharpTuned = false;

/**
 * 引擎（采集主线程、OCR 工作线程）里第一次用 sharp 之前调一次：关掉 libvips 的操作缓存、只用一个线程。
 * 缓存对一次性的截图编码 / 解码没有命中，只占内存；多线程在后台录屏时只是和前台应用抢 CPU。
 * 采集循环 119 → 约 90 MB，峰值 215 → 约 140 MB。设置是整个进程的，重复调用只生效一次。
 */
export function tuneSharp(): void {
  if (sharpTuned) return;
  sharpTuned = true;
  try {
    const sharp = nativeModule<typeof import('sharp').default>('sharp');
    sharp.cache(false);
    sharp.concurrency(1);
  } catch (error) {
    console.warn('设置 sharp 缓存和线程数失败', error);
  }
}

export class PpOcr {
  private readonly recCache: RecognitionCache | undefined;

  private constructor(private readonly ort: OrtModule, private readonly detector: OrtSession, private readonly recognizer: OrtSession, private readonly dictionary: string[], readonly engine: string, recCacheEntries: number) {
    this.recCache = recCacheEntries > 0 ? new RecognitionCache(recCacheEntries) : undefined;
  }

  static async create(dataDir: string, tier: string, options: PpOcrOptions = {}): Promise<PpOcr> {
    const models = await ensureOcrModels(dataDir, tier);
    const content = await readFile(models.dictionary, 'utf8');
    const characters = content.split(/\r?\n/).filter(line => line.length > 0).map(line => [...line][0]);
    const ort = nativeModule<OrtModule>('onnxruntime-node');
    const detector = await ort.InferenceSession.create(models.detection, OCR_SESSION_OPTIONS);
    try {
      const recognizer = await ort.InferenceSession.create(models.recognition, OCR_SESSION_OPTIONS);
      return new PpOcr(ort, detector, recognizer, ['', ...characters, ' '], models.engine, Math.max(0, Math.trunc(options.recCacheEntries ?? REC_CACHE_ENTRIES)));
    } catch (error) {
      await detector.release();
      throw error;
    }
  }

  /** 识别结果缓存从创建起的命中情况；缓存关着时是 undefined */
  recognitionCacheStats(): RecognitionCacheStats | undefined {
    return this.recCache?.stats();
  }

  async recognize(imagePath: string): Promise<OcrResult> {
    const sharp = nativeModule<typeof import('sharp').default>('sharp');
    const decoded = await sharp(imagePath).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const image: RgbImage = { data: decoded.data, width: decoded.info.width, height: decoded.info.height };
    const ratio = Math.min(1, 1920 / Math.max(image.width, image.height));
    const width = Math.max(32, Math.floor((Math.trunc(image.width * ratio) + 16) / 32) * 32);
    const height = Math.max(32, Math.floor((Math.trunc(image.height * ratio) + 16) / 32) * 32);
    const resized = resizeTriangle(image, width, height);
    const plane = width * height;
    const input = new Float32Array(plane * 3);
    const mean = [0.485, 0.456, 0.406];
    const standardDeviation = [0.229, 0.224, 0.225];
    for (let pixel = 0; pixel < plane; pixel++) for (let channel = 0; channel < 3; channel++) input[channel * plane + pixel] = (resized.data[pixel * 3 + 2 - channel] / 255 - mean[channel]) / standardDeviation[channel];
    const detection = await this.detector.run({ [this.detector.inputNames[0]]: new this.ort.Tensor('float32', input, [1, 3, height, width]) });
    const heatmap = detection[this.detector.outputNames[0]];
    if (heatmap.type !== 'float32' || heatmap.dims.length !== 4) throw new Error('OCR 检测模型输出格式不正确');
    const boxes = detectionBoxes(heatmap.data as Float32Array, heatmap.dims[3], heatmap.dims[2], image.width, image.height);
    const crops: TextCrop[] = [];
    for (let index = 0; index < boxes.length; index++) {
      const cropped = cropQuad(image, boxes[index]);
      if (cropped) crops.push({ index, image: cropped, ratio: cropped.width / cropped.height });
    }
    crops.sort((a, b) => a.ratio - b.ratio);
    const texts = new Map<number, string>();
    for (let start = 0; start < crops.length; start += REC_BATCH_SIZE) {
      const batch = crops.slice(start, start + REC_BATCH_SIZE);
      const tensorWidth = recognitionTensorWidth(batch.map(crop => crop.ratio));
      // 超过宽度上限的长行按上限横向压缩（不截断），整行文字都还在
      const normalized = batch.map(crop => resizeTriangle(crop.image, Math.min(tensorWidth, Math.ceil(REC_HEIGHT * crop.ratio)), REC_HEIGHT));
      // 只在一行一批时查缓存：多行一批时张量补白到这批最宽的一行，一行的结果还取决于同批的其他行
      const cacheKey = this.recCache && batch.length === 1 ? recognitionKey(normalized[0], tensorWidth) : undefined;
      const cached = cacheKey === undefined ? undefined : this.recCache?.get(cacheKey);
      if (cached !== undefined) {
        texts.set(batch[0].index, cached);
        continue;
      }
      const tensorPlane = tensorWidth * REC_HEIGHT;
      const tensor = new Float32Array(batch.length * tensorPlane * 3);
      for (let index = 0; index < batch.length; index++) {
        const { data, width: cropWidth } = normalized[index];
        for (let y = 0; y < REC_HEIGHT; y++) for (let x = 0; x < cropWidth; x++) for (let channel = 0; channel < 3; channel++) {
          tensor[index * tensorPlane * 3 + channel * tensorPlane + y * tensorWidth + x] = (data[(y * cropWidth + x) * 3 + 2 - channel] / 255 - 0.5) / 0.5;
        }
      }
      const recognition = await this.recognizer.run({ [this.recognizer.inputNames[0]]: new this.ort.Tensor('float32', tensor, [batch.length, 3, REC_HEIGHT, tensorWidth]) });
      const decoded = decodeCtc(recognition[this.recognizer.outputNames[0]], this.dictionary);
      for (let index = 0; index < batch.length; index++) texts.set(batch[index].index, decoded[index] ?? '');
      // 推理或解码抛错时走不到这里，不会把失败的结果写进缓存
      if (cacheKey !== undefined) this.recCache?.set(cacheKey, decoded[0] ?? '');
    }
    const lines: string[] = [];
    const regions: Array<[number, number, number, number, string]> = [];
    for (let index = 0; index < boxes.length; index++) {
      const text = texts.get(index);
      if (text === undefined) continue;
      const box = boxes[index];
      const left = Math.min(...box.map(point => point.x));
      const top = Math.min(...box.map(point => point.y));
      const right = Math.max(...box.map(point => point.x));
      const bottom = Math.max(...box.map(point => point.y));
      lines.push(text);
      regions.push([roundCoordinate(left), roundCoordinate(top), roundCoordinate(right - left), roundCoordinate(bottom - top), text]);
    }
    return { text: lines.join('\n'), regions: regions.length ? JSON.stringify(regions) : '', engine: this.engine };
  }

  async close(): Promise<void> {
    await this.detector.release();
    await this.recognizer.release();
  }
}

export async function recognizeVision(imagePath: string, _dataDir: string): Promise<{ text: string; regions?: string }> {
  return { text: await visionRecognize(imagePath) };
}
