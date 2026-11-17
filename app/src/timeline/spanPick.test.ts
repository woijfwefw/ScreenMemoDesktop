import { describe, expect, it } from "vitest";
import type { FrameRow } from "../types";
import { middleFrame } from "./spanPick";

describe("middleFrame：一段时间里离正中间最近的一帧", () => {
  const f = (id: number, capturedAt: number) => ({ id, capturedAt }) as FrameRow;
  const frames = [f(1, 100), f(2, 140), f(3, 160), f(4, 400)];
  it("只看范围内的帧", () => {
    expect(middleFrame(frames, 100, 220)?.id).toBe(3);
    expect(middleFrame(frames, 100, 160)?.id).toBe(2);
    // 并列时取先遇到的
    expect(middleFrame(frames, 100, 200)?.id).toBe(2);
  });
  it("范围里没有帧 → undefined", () => {
    expect(middleFrame(frames, 200, 300)).toBeUndefined();
    expect(middleFrame([], 0, 1)).toBeUndefined();
  });
  it("范围两端的帧也算", () => {
    expect(middleFrame(frames, 400, 400)?.id).toBe(4);
    expect(middleFrame(frames, 160, 400)?.id).toBe(3);
  });
});
