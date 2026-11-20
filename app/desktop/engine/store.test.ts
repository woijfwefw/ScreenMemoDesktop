/**
 * 存帧后通知（引擎主线程靠它叫醒 OCR 工作线程）：必须在这帧的行写进库之后，重复帧不通知。
 * sharp 换成假的：编码结果就是原样的字节（不同的输入得到不同的 content_hash）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../shared/runtime.js", () => ({
  nativeModule: () => (image: Buffer) => {
    const chain: Record<string, unknown> = {};
    for (const name of ["removeAlpha", "toColourspace", "webp", "png", "jpeg"]) chain[name] = () => chain;
    chain.toBuffer = async () => Buffer.from(image);
    return chain;
  },
}));

import { Store } from "./store.js";

const ENCODE = { format: "webp", quality: 80, useTargetSize: false, targetSizeKb: 0 } as const;
let directory: string;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "sm-store-")); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

describe("存帧后通知", () => {
  it("行写进库之后才调 onFrameSaved（这时另一个连接已经能取到这帧）；重复帧不调", async () => {
    const seen: Array<{ id: number; row: unknown }> = [];
    const store: Store = new Store(directory, {
      onFrameSaved: (id) => {
        // OCR 工作线程用自己的连接取帧：通知时这帧必须已经能从库里取到、还没识别
        seen.push({ id, row: store.db.prepare("SELECT file_path, ocr_engine FROM screenshots WHERE id = ?").get(id) });
      },
    });
    try {
      const first = await store.saveFrame(Buffer.from("frame-a"), 1_000, "app.exe", "title", ENCODE);
      expect(first).not.toBeNull();
      expect(seen).toEqual([{ id: first, row: { file_path: store.filePathOf(first!), ocr_engine: null } }]);
      // 内容相同的帧不写库，也不通知
      expect(await store.saveFrame(Buffer.from("frame-a"), 2_000, "app.exe", "title", ENCODE)).toBeNull();
      expect(seen).toHaveLength(1);
      const second = await store.saveFrame(Buffer.from("frame-b"), 3_000, null, null, ENCODE);
      expect(seen.map((entry) => entry.id)).toEqual([first, second]);
    } finally {
      store.close();
    }
  });

  it("不传 onFrameSaved 时照常存帧", async () => {
    const store = new Store(directory);
    try {
      expect(await store.saveFrame(Buffer.from("frame"), 1_000, null, null, ENCODE)).toBeGreaterThan(0);
      expect(store.frameCount()).toBe(1);
    } finally {
      store.close();
    }
  });
});
