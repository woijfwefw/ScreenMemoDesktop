import { describe, expect, it } from "vitest";
import { applyPricing, normalizeSdkUsage } from "./usage";

describe("normalizeSdkUsage", () => {
  it("归一化 AI SDK 的 token、缓存与推理明细", () => {
    expect(
      normalizeSdkUsage({
        inputTokens: 1_200,
        outputTokens: 300,
        totalTokens: 1_500,
        inputTokenDetails: { cacheReadTokens: 800, cacheWriteTokens: 25 },
        outputTokenDetails: { reasoningTokens: 75 },
      }),
    ).toEqual({
      inputTokens: 1_200,
      outputTokens: 300,
      totalTokens: 1_500,
      cacheReadTokens: 800,
      cacheWriteTokens: 25,
      reasoningTokens: 75,
    });
  });

  it("OpenAI-compatible usage.cost 视为网关报告的实际美元金额", () => {
    const usage = normalizeSdkUsage({
      inputTokens: 10,
      outputTokens: 5,
      raw: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00123 },
    });
    expect(usage.costUsd).toBe(0.00123);
    expect(usage.costKind).toBe("reported");
  });

  it("能从 provider metadata 中识别明确的总费用字段", () => {
    const usage = normalizeSdkUsage(
      { inputTokens: 10, outputTokens: 5 },
      { gateway: { total_cost_usd: "0.02" } },
    );
    expect(usage.costUsd).toBe(0.02);
    expect(usage.costKind).toBe("reported");
  });

  it("不把深层的通用 cost 当成本次实际支出", () => {
    const usage = normalizeSdkUsage(
      { inputTokens: 10, outputTokens: 5 },
      { model: { pricing: { cost: 99 } } },
    );
    expect(usage.costUsd).toBeUndefined();
  });
});

describe("applyPricing", () => {
  it("按输入/输出每百万 token 单价估算金额", () => {
    const usage = applyPricing(
      { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 },
      { inputPricePerMillion: 2, outputPricePerMillion: 10 },
    );
    expect(usage.costUsd).toBeCloseTo(0.007, 10);
    expect(usage.costKind).toBe("estimated");
  });

  it("接口已报告实际金额时不被本地估算覆盖", () => {
    const usage = applyPricing(
      { inputTokens: 1_000, outputTokens: 500, costUsd: 0.123, costKind: "reported" },
      { inputPricePerMillion: 2, outputPricePerMillion: 10 },
    );
    expect(usage.costUsd).toBe(0.123);
    expect(usage.costKind).toBe("reported");
  });
});
