import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PpOcr } from "./ocr.js";

const state = vi.hoisted(() => ({
  dictionary: "",
  sessions: [] as Array<{ path: string; options: Record<string, unknown> }>,
}));

vi.mock("../shared/runtime.js", () => ({
  nativeModule: () => ({
    InferenceSession: {
      create: async (path: string, options: Record<string, unknown>) => {
        state.sessions.push({ path, options });
        return { release: async () => {} };
      },
    },
  }),
}));

vi.mock("./ocr-models.js", () => ({
  ensureOcrModels: async () => ({
    detection: "det.onnx",
    recognition: "rec.onnx",
    dictionary: state.dictionary,
    tier: "best",
    engine: "ppocr-test",
  }),
}));

describe("PpOcr sessions", () => {
  let directory: string | undefined;

  afterEach(() => {
    state.sessions.length = 0;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  // Every frame and every batch of text lines has a different tensor shape.
  // With onnxruntime's CPU arena the engine kept each peak (2.4 GB after ten
  // frames, ~4 GB after a few hours) until the process ran out of memory.
  it("creates both models without the CPU memory arena", async () => {
    directory = mkdtempSync(join(tmpdir(), "screenmemo-ocr-"));
    state.dictionary = join(directory, "dict.txt");
    writeFileSync(state.dictionary, "a\nb\n");

    const ocr = await PpOcr.create(directory, "best");

    expect(state.sessions.map((session) => session.path)).toEqual(["det.onnx", "rec.onnx"]);
    for (const { options } of state.sessions) {
      expect(options).toMatchObject({ executionProviders: ["cpu"], enableCpuMemArena: false });
    }
    await ocr.close();
  });
});
