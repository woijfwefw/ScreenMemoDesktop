import { invoke } from "@tauri-apps/api/core";
import type { ProviderEntry } from "./provider";

/** 各家协议归一化后的单次模型调用用量。 */
export type AiUsage = {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  costKind?: "reported" | "estimated";
};

export type AiCallResult<T> = { value: T; usage: AiUsage };

type Pricing = {
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
};

const finiteNonNegative = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** 只认明确表示“本次请求总费用”的字段，避免误把模型单价当成实际支出。 */
function reportedCostUsd(...sources: unknown[]): number | undefined {
  const keys = ["total_cost_usd", "totalCostUsd", "cost_usd", "costUsd", "total_cost", "totalCost"];
  const visit = (value: unknown, depth: number): number | undefined => {
    const obj = asRecord(value);
    if (!obj) return undefined;
    for (const key of keys) {
      const n = finiteNonNegative(obj[key]);
      if (n !== undefined) return n;
    }
    if (depth <= 0) return undefined;
    for (const child of Object.values(obj)) {
      const n = visit(child, depth - 1);
      if (n !== undefined) return n;
    }
    return undefined;
  };
  for (const source of sources) {
    // OpenRouter 等 OpenAI-compatible 网关把本次请求费用直接放在 usage.cost。
    // 这里只读传入对象的根级 cost，不递归读 cost，避免把 metadata.pricing.cost
    // 一类模型单价误当成已经发生的支出。
    const direct = finiteNonNegative(asRecord(source)?.cost);
    if (direct !== undefined) return direct;
    const n = visit(source, 2);
    if (n !== undefined) return n;
  }
  return undefined;
}

/**
 * Vercel AI SDK 已把 OpenAI / Anthropic / Gemini / OpenAI-compatible 的 usage
 * 统一成这组字段；raw/providerMetadata 只用来补少数网关返回的实际美元金额。
 */
export function normalizeSdkUsage(rawUsage: unknown, providerMetadata?: unknown): AiUsage {
  const usage = asRecord(rawUsage) ?? {};
  const inputDetails = asRecord(usage.inputTokenDetails) ?? {};
  const outputDetails = asRecord(usage.outputTokenDetails) ?? {};
  const inputTokens = finiteNonNegative(usage.inputTokens);
  const outputTokens = finiteNonNegative(usage.outputTokens);
  const result: AiUsage = {
    inputTokens,
    outputTokens,
    reasoningTokens: finiteNonNegative(outputDetails.reasoningTokens),
    cacheReadTokens: finiteNonNegative(inputDetails.cacheReadTokens),
    cacheWriteTokens: finiteNonNegative(inputDetails.cacheWriteTokens),
    totalTokens:
      finiteNonNegative(usage.totalTokens) ??
      (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined),
  };
  const cost = reportedCostUsd(usage.raw, providerMetadata);
  if (cost !== undefined) {
    result.costUsd = cost;
    result.costKind = "reported";
  }
  return result;
}

/** CLI 已经返回归一化字段时，同样补上用户配置的本地估算价格。 */
export function applyPricing(usage: AiUsage, pricing: Pricing): AiUsage {
  if (usage.costUsd !== undefined) return usage;
  const inputPrice = finiteNonNegative(pricing.inputPricePerMillion);
  const outputPrice = finiteNonNegative(pricing.outputPricePerMillion);
  if (inputPrice === undefined && outputPrice === undefined) return usage;

  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  if (input === 0 && output === 0) return usage;
  const cost = (input * (inputPrice ?? 0) + output * (outputPrice ?? 0)) / 1_000_000;
  return { ...usage, costUsd: cost, costKind: "estimated" };
}

/** 每次成功拿到模型结果都单独落一条审计记录；没有 usage 的协议也记录请求次数。 */
export async function recordAiUsage({
  segmentId,
  operation,
  entry,
  model,
  usage,
}: {
  segmentId: number | null;
  operation: "segment_summary" | "merge_decision" | "merge_summary" | "probe" | "chat" | "image_generation" | "subagent";
  entry: ProviderEntry;
  model: string;
  usage: AiUsage;
}): Promise<void> {
  const requestId = `aiu_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
  await invoke("record_ai_usage", {
    event: {
      requestId,
      segmentId,
      operation,
      providerId: entry.id,
      providerName: entry.name || entry.provider,
      model,
      inputTokens: usage.inputTokens ?? null,
      outputTokens: usage.outputTokens ?? null,
      reasoningTokens: usage.reasoningTokens ?? null,
      cacheReadTokens: usage.cacheReadTokens ?? null,
      cacheWriteTokens: usage.cacheWriteTokens ?? null,
      totalTokens: usage.totalTokens ?? null,
      costUsd: usage.costUsd ?? null,
      costKind: usage.costKind ?? null,
    },
  });
}
