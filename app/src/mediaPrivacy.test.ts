import { describe, expect, it } from "vitest";
import { isNsfwFrame, isPrivateFrame } from "./mediaPrivacy";

describe("local screenshot protection classifiers", () => {
  it("marks common local secrets without depending on an exact value format", () => {
    expect(isPrivateFrame({ ocrText: "API_KEY = sk-local-example" })).toBe(true);
    expect(isPrivateFrame({ ocrText: "您的验证码为 482913" })).toBe(true);
    expect(isPrivateFrame({ ocrText: "seed phrase: alpha beta gamma" })).toBe(true);
  });

  it("does not blur ordinary work text", () => {
    expect(isPrivateFrame({ ocrText: "本周项目进度与会议纪要" })).toBe(false);
    expect(isPrivateFrame({ ocrText: null })).toBe(false);
  });

  it("marks locally recognized NSFW labels", () => {
    expect(isNsfwFrame({ ocrText: "NSFW content" })).toBe(true);
    expect(isNsfwFrame({ ocrText: "成人内容筛选" })).toBe(true);
  });

  it("does not mark unrelated screenshots as NSFW", () => {
    expect(isNsfwFrame({ ocrText: "ScreenMemo 设置与截图列表" })).toBe(false);
  });
});
