import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PpOcr, REC_BATCH_SIZE, REC_HEIGHT, REC_MAX_WIDTH, REC_MIN_WIDTH, recognitionTensorWidth, tuneSharp } from "./ocr.js";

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
      const [batch, , , width] = input.dims;
      const timesteps = Math.max(1, Math.floor(width / 8));
      const classes = 4; // '', a, b, ' '
      const probabilities = new Float32Array(batch * timesteps * classes);
      // 每行认出一个 "a"：第一步是 a，之后都是空白
      for (let item = 0; item < batch; item++) for (let step = 0; step < timesteps; step++) probabilities[(item * timesteps + step) * classes + (step === 0 ? 1 : 0)] = 1;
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
        data: new Uint8Array(state.image.width * state.image.height * 3).fill(255),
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
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function create(): Promise<PpOcr> {
    directory = mkdtempSync(join(tmpdir(), "screenmemo-ocr-"));
    state.dictionary = join(directory, "dict.txt");
    writeFileSync(state.dictionary, "a\nb\n");
    return PpOcr.create(directory, "best");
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
