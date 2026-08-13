import { describe, expect, it } from "vitest";
import { estimateTokens, messageTokens, messagesTokens } from "./budget";

describe("对话上下文估算", () => {
  it("计入正文、推理和工具参数/结果", () => {
    const message = {
      role: "assistant",
      parts: [
        { type: "text", text: "回答内容" },
        { type: "reasoning", text: "推理过程" },
        { type: "tool-search_segments", input: { query: "项目" }, output: { count: 3, items: ["a", "b"] } },
      ],
    };
    expect(messageTokens(message)).toBeGreaterThan(estimateTokens("回答内容") + 8);
    expect(messagesTokens([message])).toBe(messageTokens(message));
  });

  it("图片附件按视觉预算计数，不按 base64 字符串长度膨胀", () => {
    const short = messageTokens({ parts: [{ type: "file", mediaType: "image/jpeg", url: "data:image/jpeg;base64,a" }] });
    const huge = messageTokens({
      parts: [{ type: "file", mediaType: "image/jpeg", url: `data:image/jpeg;base64,${"A".repeat(500_000)}` }],
    });
    expect(short).toBe(huge);
    expect(huge).toBeLessThan(2_000);
  });
});
