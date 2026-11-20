import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PpOcr, REC_BATCH_SIZE, REC_CACHE_ENTRIES, REC_HEIGHT, REC_MAX_WIDTH, REC_MIN_WIDTH, recognitionTensorWidth, tuneSharp, type PpOcrOptions } from "./ocr.js";

interface FakeTensor { type: string; data: Float32Array; dims: number[] }

const state = vi.hoisted(() => ({
  dictionary: "",
  sessions: [] as Array<{ path: string; options: Record<string, unknown> }>,
  /** 识别模型每次 run 的输入形状 */
  recInputs: [] as number[][],
  /** 假的截图（RGB，白底）和检测模型输出的热力图里文字行的位置（检测输入坐标） */
  image: { width: 0, height: 0 },
  lines: [] as Array<{ x0: number; x1: number; y0: number; y1: number }>,
  sharpCalls: [] as string[],
  /** 截图像素（RGB）；不设时是纯白 */
  pixels: undefined as Uint8Array | undefined,
  /** 识别模型的输出：默认每行认出一个 "a"；"checksum" 时由输入张量算出几个 a / b，不同的输入一般认出不同的字 */
  recOutput: "a" as "a" | "checksum",
  /** 识别模型 run 时抛错 */
  recFail: false,
}));

vi.mock("../shared/runtime.js", () => {
  class Tensor {
    constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {}
  }
  const session = (path: string) => ({
    inputNames: ["x"],
    outputNames: ["y"],
    release: async () => {},
    run: async (feeds: Record<string, FakeTensor>) => {
      const input = feeds.x;
      if (path === "det.onnx") {
        const [, , height, width] = input.dims;
        const heatmap = new Float32Array(width * height);
        for (const line of state.lines) for (let y = line.y0; y < line.y1; y++) heatmap.fill(1, y * width + line.x0, y * width + line.x1);
        return { y: new Tensor("float32", heatmap, [1, 1, height, width]) };
      }
      state.recInputs.push([...input.dims]);
      if (state.recFail) throw new Error("识别模型出错");
      const [batch, , , width] = input.dims;
      const timesteps = Math.max(1, Math.floor(width / 8));
      const classes = 4; // '', a, b, ' '
      const probabilities = new Float32Array(batch * timesteps * classes);
      const itemSize = input.data.length / batch;
      for (let item = 0; item < batch; item++) {
        // 默认每行认出一个 "a"：第一步是 a，之后都是空白
        let characters = [1];
        if (state.recOutput === "checksum") {
          let checksum = 0;
          for (let index = 0; index < itemSize; index++) checksum = (checksum * 31 + Math.round((input.data[item * itemSize + index] + 1) * 127.5) + index) % 1_000_003;
          // 8 位二进制 → 8 个 a / b，中间隔着空白，CTC 不会把相邻的同一个字合并
          characters = Array.from({ length: 8 }, (_, bit) => ((checksum >> bit) & 1) + 1);
        }
        for (let step = 0; step < timesteps; step++) {
          const character = step % 2 === 0 && step / 2 < characters.length ? characters[step / 2] : 0;
          probabilities[(item * timesteps + step) * classes + character] = 1;
        }
      }
      return { y: new Tensor("float32", probabilities, [batch, timesteps, classes]) };
    },
  });
  const ort = {
    Tensor,
    InferenceSession: {
      create: async (path: string, options: Record<string, unknown>) => {
        state.sessions.push({ path, options });
        return session(path);
      },
    },
  };
  const sharp = Object.assign((_path: string) => {
    const chain = {
      removeAlpha: () => chain,
      toColourspace: () => chain,
      raw: () => chain,
      toBuffer: async () => ({
        data: state.pixels ? Uint8Array.from(state.pixels) : new Uint8Array(state.image.width * state.image.height * 3).fill(255),
        info: { width: state.image.width, height: state.image.height, channels: 3 },
      }),
    };
    return chain;
  }, {
    cache: (value: unknown) => { state.sharpCalls.push(`cache:${String(value)}`); },
    concurrency: (value: unknown) => { state.sharpCalls.push(`concurrency:${String(value)}`); },
  });
  return { nativeModule: (name: string) => (name === "sharp" ? sharp : ort) };
});

vi.mock("./ocr-models.js", () => ({
  ensureOcrModels: async () => ({
    detection: "det.onnx",
    recognition: "rec.onnx",
    dictionary: state.dictionary,
    tier: "best",
    engine: "ppocr-test",
  }),
}));

describe("PpOcr", () => {
  let directory: string | undefined;

  afterEach(() => {
    state.sessions.length = 0;
    state.recInputs.length = 0;
    state.lines.length = 0;
    state.pixels = undefined;
    state.recOutput = "a";
    state.recFail = false;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function create(options?: PpOcrOptions): Promise<PpOcr> {
    if (!directory) {
      directory = mkdtempSync(join(tmpdir(), "screenmemo-ocr-"));
      state.dictionary = join(directory, "dict.txt");
      writeFileSync(state.dictionary, "a\nb\n");
    }
    return PpOcr.create(directory, "best", options);
  }

  // Every frame and every batch of text lines has a different tensor shape.
  // With onnxruntime's CPU arena the engine kept each peak (2.4 GB after ten
  // frames, ~4 GB after a few hours) until the process ran out of memory.
  it("两个模型都不用 CPU arena；2 个线程、线程池不自旋", async () => {
    const ocr = await create();
    expect(state.sessions.map((session) => session.path)).toEqual(["det.onnx", "rec.onnx"]);
    for (const { options } of state.sessions) {
      expect(options).toEqual({
        executionProviders: ["cpu"],
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
        enableCpuMemArena: false,
        extra: { session: { intra_op: { allow_spinning: "0" }, inter_op: { allow_spinning: "0" } } },
      });
    }
    await ocr.close();
  });

  it("识别一行一批；输入宽度补到 320、最多 1200，超长的行按上限压缩", async () => {
    const ocr = await create();
    // 2400x200 的截图，检测输入是 1920x160；三行：很长的一行（宽高比约 70）、中等的一行、短词
    state.image = { width: 2400, height: 200 };
    state.lines.push({ x0: 10, x1: 1910, y0: 20, y1: 32 }, { x0: 300, x1: 1000, y0: 120, y1: 140 }, { x0: 100, x1: 200, y0: 80, y1: 100 });
    const result = await ocr.recognize("frame.webp");
    expect(result.text.split("\n")).toEqual(["a", "a", "a"]);
    expect(JSON.parse(result.regions)).toHaveLength(3);
    expect(state.recInputs).toHaveLength(3);
    for (const dims of state.recInputs) {
      expect(dims.slice(0, 3)).toEqual([REC_BATCH_SIZE, 3, REC_HEIGHT]);
      expect(dims[3]).toBeGreaterThanOrEqual(REC_MIN_WIDTH);
      expect(dims[3]).toBeLessThanOrEqual(REC_MAX_WIDTH);
    }
    const widths = state.recInputs.map((dims) => dims[3]);
    expect(widths[0]).toBe(REC_MIN_WIDTH);
    expect(widths[1]).toBeGreaterThan(REC_MIN_WIDTH);
    expect(widths[1]).toBeLessThan(REC_MAX_WIDTH);
    expect(widths[2]).toBe(REC_MAX_WIDTH);
    await ocr.close();
  });

  describe("识别结果缓存", () => {
    // 640x160 的截图，检测输入也是 640x160（坐标不缩放）
    const WIDTH = 640;
    const HEIGHT = 160;

    /** 有纹理的截图：像素只取决于 (x mod 80, y mod 40)，横向差 80、纵向差 40 的两块内容完全一样 */
    function texturedPixels(): Uint8Array {
      const pixels = new Uint8Array(WIDTH * HEIGHT * 3);
      for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) for (let channel = 0; channel < 3; channel++) {
        pixels[(y * WIDTH + x) * 3 + channel] = ((x % 80) * 7 + (y % 40) * 13 + channel * 50) % 256;
      }
      return pixels;
    }

    function setFrame(lines: Array<{ x0: number; x1: number; y0: number; y1: number }>, pixels?: Uint8Array): void {
      state.image = { width: WIDTH, height: HEIGHT };
      state.lines.splice(0, state.lines.length, ...lines);
      state.pixels = pixels;
    }

    const LINE_A = { x0: 40, x1: 240, y0: 20, y1: 32 };
    const LINE_B = { x0: 40, x1: 160, y0: 100, y1: 114 };
    const LINE_C = { x0: 100, x1: 560, y0: 130, y1: 146 };
    /** 和 A 内容完全一样的一行（右移 320、下移 40） */
    const TWIN_A = { x0: LINE_A.x0 + 320, x1: LINE_A.x1 + 320, y0: LINE_A.y0 + 40, y1: LINE_A.y1 + 40 };

    it("默认开着，上限 4096 条", async () => {
      expect(REC_CACHE_ENTRIES).toBe(4096);
      const ocr = await create();
      expect(ocr.recognitionCacheStats()).toEqual({ hits: 0, misses: 0, entries: 0 });
      await ocr.close();
      const off = await create({ recCacheEntries: 0 });
      expect(off.recognitionCacheStats()).toBeUndefined();
      await off.close();
    });

    it("同一行像素第二次不跑识别模型，文字和框都和第一次一样", async () => {
      const ocr = await create();
      state.recOutput = "checksum";
      setFrame([LINE_A, LINE_B], texturedPixels());
      const first = await ocr.recognize("frame-1.webp");
      expect(state.recInputs).toHaveLength(2);
      const second = await ocr.recognize("frame-2.webp");
      expect(state.recInputs).toHaveLength(2);
      expect(second).toEqual(first);
      expect(ocr.recognitionCacheStats()).toEqual({ hits: 2, misses: 2, entries: 2 });
      await ocr.close();
    });

    it("像素差一个字节就重新识别", async () => {
      const ocr = await create();
      state.recOutput = "checksum";
      const pixels = texturedPixels();
      setFrame([LINE_A, LINE_B], pixels);
      await ocr.recognize("frame-1.webp");
      expect(state.recInputs).toHaveLength(2);
      // 改 A 行正中间一个像素的一个通道
      const changed = Uint8Array.from(pixels);
      const position = (26 * WIDTH + 140) * 3 + 1;
      changed[position] = (changed[position] + 128) % 256;
      state.pixels = changed;
      await ocr.recognize("frame-2.webp");
      // A 行重新识别，B 行命中
      expect(state.recInputs).toHaveLength(3);
      expect(ocr.recognitionCacheStats()).toEqual({ hits: 1, misses: 3, entries: 3 });
      await ocr.close();
    });

    it("条数上限生效，按最近使用淘汰", async () => {
      const ocr = await create({ recCacheEntries: 2 });
      // 白底上宽度不同的三行：缩放后的像素宽度不同，是三个不同的输入
      setFrame([LINE_A, LINE_B]);
      await ocr.recognize("frame-1.webp");
      expect(state.recInputs).toHaveLength(2);
      expect(ocr.recognitionCacheStats()?.entries).toBe(2);
      // 只有 A：命中，A 变成最近用过的
      setFrame([LINE_A]);
      await ocr.recognize("frame-2.webp");
      expect(state.recInputs).toHaveLength(2);
      // C 是新的：识别后挤掉最久没用的 B，不是 A
      setFrame([LINE_C]);
      await ocr.recognize("frame-3.webp");
      expect(state.recInputs).toHaveLength(3);
      expect(ocr.recognitionCacheStats()?.entries).toBe(2);
      setFrame([LINE_A]);
      await ocr.recognize("frame-4.webp");
      expect(state.recInputs).toHaveLength(3);
      setFrame([LINE_B]);
      await ocr.recognize("frame-5.webp");
      expect(state.recInputs).toHaveLength(4);
      expect(ocr.recognitionCacheStats()).toEqual({ hits: 2, misses: 4, entries: 2 });
      await ocr.close();
    });

    it("开关缓存识别结果逐字、逐框一致（包括顺序）", async () => {
      state.recOutput = "checksum";
      const base = texturedPixels();
      const changed = Uint8Array.from(base);
      // 只改 B 行里的一段像素
      for (let x = 60; x < 140; x++) changed[(106 * WIDTH + x) * 3] ^= 0x55;
      // 同一帧里有两行内容完全一样（A 和 TWIN_A），第二行在同一帧里就命中
      const frames: Array<[Array<typeof LINE_A>, Uint8Array]> = [
        [[LINE_A, LINE_B, LINE_C, TWIN_A], base],
        [[LINE_A, LINE_B, LINE_C, TWIN_A], changed],
        [[LINE_B, LINE_C], base],
        [[LINE_A, LINE_B, LINE_C, TWIN_A], base],
      ];
      const run = async (options: PpOcrOptions) => {
        const ocr = await create(options);
        const before = state.recInputs.length;
        const results = [];
        for (const [lines, pixels] of frames) {
          setFrame(lines, pixels);
          results.push(await ocr.recognize("frame.webp"));
        }
        const runs = state.recInputs.length - before;
        await ocr.close();
        return { results, runs };
      };
      const off = await run({ recCacheEntries: 0 });
      const on = await run({});
      expect(on.results).toEqual(off.results);
      // 不同的行认出的字不同，两行一样的认出的字一样，说明文字没有对错框
      const regions = JSON.parse(on.results[0].regions) as Array<[number, number, number, number, string]>;
      expect(regions).toHaveLength(4);
      expect(new Set(regions.map((region) => region[4])).size).toBe(3);
      expect(off.runs).toBe(14);
      // 第 1 帧 3 次（twin 命中），第 2 帧只有 B 变了，第 3、4 帧全部命中
      expect(on.runs).toBe(4);
    });

    it("识别抛错不写缓存，下次重新识别", async () => {
      const ocr = await create();
      setFrame([LINE_A]);
      state.recFail = true;
      await expect(ocr.recognize("frame-1.webp")).rejects.toThrow("识别模型出错");
      expect(ocr.recognitionCacheStats()?.entries).toBe(0);
      state.recFail = false;
      const result = await ocr.recognize("frame-2.webp");
      expect(result.text).toBe("a");
      expect(state.recInputs).toHaveLength(2);
      expect(ocr.recognitionCacheStats()).toEqual({ hits: 0, misses: 2, entries: 1 });
      await ocr.close();
    });
  });
});

describe("识别输入宽度", () => {
  it("一行一批，宽高比 25（宽 1200）封顶，不足 320 的补到 320", () => {
    expect(REC_BATCH_SIZE).toBe(1);
    expect(REC_MAX_WIDTH).toBe(1200);
    expect(REC_MAX_WIDTH / REC_HEIGHT).toBe(25);
    expect(recognitionTensorWidth([1])).toBe(320);
    expect(recognitionTensorWidth([10])).toBe(480);
    expect(recognitionTensorWidth([24.5])).toBe(1176);
    expect(recognitionTensorWidth([25])).toBe(1200);
    expect(recognitionTensorWidth([70])).toBe(1200);
    // 没封顶时和原来的公式一样
    for (const ratio of [0.5, 6.7, 7.31, 13.999, 20]) expect(recognitionTensorWidth([ratio])).toBe(Math.trunc(48 * Math.max(320 / 48, ratio)));
  });
});

describe("tuneSharp", () => {
  it("关掉 libvips 缓存、只用一个线程，进程里只设一次", () => {
    tuneSharp();
    tuneSharp();
    expect(state.sharpCalls).toEqual(["cache:false", "concurrency:1"]);
  });
});
