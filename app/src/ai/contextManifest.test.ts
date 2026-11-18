import { describe, expect, it } from "vitest";
import {
  CONTEXT_HASH_RE,
  CONTEXT_SECTIONS,
  SUMMARY_PREFIX,
  TEXT_CAP_BYTES,
  capContextText,
  groupByUserStart,
  isContextManifest,
  isSummaryText,
  parseToolCatalog,
  serializeToolCatalog,
  textHash,
  turnManifest,
  type ContextManifest,
  type ToolCatalogEntry,
} from "./contextManifest";
import { CJK_SAFETY, IMAGE_TOKENS, estimateTokens, tokensOfBytes, utf8Bytes } from "./tokenEstimate";
import { capForModel, estimateTokens as budgetEstimate, modelWindow, windowForModel } from "./budget";

/** 一份字段齐全的清单（契约要求「没有 / 否」写显式值，这里也照写） */
function manifest(over: Partial<ContextManifest> = {}): ContextManifest {
  return {
    v: 1,
    path: "cli",
    cliKind: "codex",
    protocol: "cli",
    capturedAt: 1,
    capTokens: 100_000,
    windowTokens: 120_000,
    windowSource: "declared",
    requests: { count: 1, first: 10, last: 10, firstReported: null, lastReported: null },
    system: { tokens: 1, text: { hash: textHash("system", "s"), truncated: false } },
    tools: { tokens: 2, count: 1, text: null, deferred: false },
    summary: null,
    history: { tokens: 0, groups: [], earlier: null, textOnly: true },
    user: { tokens: 3, text: 3, scope: 0, time: 0, images: 0, files: 0 },
    results: { tokens: 0, calls: {}, more: null, own: 0, reported: null },
    cliExtra: { tokens: null, basis: "unknown", text: null },
    ...over,
  };
}

describe("tokenEstimate：唯一的估算口径", () => {
  it("UTF-8 字节 ÷ 4 向上取整；budget 原样导出同一个函数", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(utf8Bytes("中文")).toBe(6);
    expect(estimateTokens("中文")).toBe(2);
    expect(tokensOfBytes(0)).toBe(0);
    expect(budgetEstimate).toBe(estimateTokens);
    expect(IMAGE_TOKENS).toBe(1_000);
  });

  it("窗口与有效上限：capForModel = 窗口 ÷ CJK_SAFETY（和改之前一样），来源按声明 > 兜底", () => {
    const entry = { provider: "openai-compatible", baseUrl: "http://x", name: "x", models: [{ id: "m", caps: { contextTokens: 120_000 } }] } as any;
    expect(modelWindow("m", entry)).toEqual({ tokens: 120_000, source: "declared" });
    expect(windowForModel("m", entry)).toBe(120_000);
    expect(capForModel("m", entry)).toBe(Math.floor(120_000 / CJK_SAFETY));
    // 没有声明、目录里也查不到：通用兜底 272000
    const unknown = modelWindow("no-such-model-anywhere", { provider: "openai-compatible", baseUrl: "http://x", name: "x" } as any);
    expect(unknown).toEqual({ tokens: 272_000, source: "fallback" });
    expect(capForModel("no-such-model-anywhere", null)).toBe(Math.floor(272_000 / CJK_SAFETY));
  });
});

describe("段落顺序与摘要前缀", () => {
  it("各段按模型收到的先后排", () => {
    expect([...CONTEXT_SECTIONS]).toEqual(["cli", "system", "tools", "summary", "history", "user", "results"]);
  });

  it("摘要消息按文字前缀认", () => {
    expect(isSummaryText(`${SUMMARY_PREFIX}\n上次聊到…`)).toBe(true);
    expect(isSummaryText("助手：【此前对话摘要】")).toBe(false);
  });
});

describe("textHash", () => {
  it("同一个 kind 和 body 稳定；格式 = 14 位十六进制 + 字节数", () => {
    const a = textHash("system", "给 AI 的说明");
    expect(a).toBe(textHash("system", "给 AI 的说明"));
    expect(a).toMatch(CONTEXT_HASH_RE);
    expect(a.endsWith(`-${utf8Bytes("给 AI 的说明")}`)).toBe(true);
    expect(textHash("tools", "")).toMatch(CONTEXT_HASH_RE);
  });

  it("kind 不同、body 不同，hash 都不同", () => {
    const body = "same body";
    expect(textHash("system", body)).not.toBe(textHash("tools", body));
    expect(textHash("summary", body)).not.toBe(textHash("system", body));
    expect(textHash("system", body)).not.toBe(textHash("system", `${body}.`));
  });
});

describe("capContextText：按 UTF-8 字节截，不切开字符", () => {
  it("没超就原样", () => {
    expect(capContextText("abc", 3)).toEqual({ body: "abc", truncated: false });
    expect(capContextText("x".repeat(10)).truncated).toBe(false);
  });

  it("中文按字节截短、带标记，不留半个字", () => {
    const body = "中文".repeat(100); // 600 B
    const capped = capContextText(body, 100);
    expect(capped.truncated).toBe(true);
    expect(utf8Bytes(capped.body)).toBeLessThanOrEqual(100);
    expect(capped.body).toBe("中文".repeat(16) + "中"); // 99 B：第 34 个字只放得下 1 个字节，整个退掉
    expect(capped.body.includes("�")).toBe(false);
  });

  it("emoji（4 字节、代理对）不切开；默认上限是 TEXT_CAP_BYTES", () => {
    const capped = capContextText("a😀😀", 6);
    expect(capped).toEqual({ body: "a😀", truncated: true });
    const big = capContextText("中".repeat(TEXT_CAP_BYTES)); // 3 × 上限字节
    expect(big.truncated).toBe(true);
    expect(utf8Bytes(big.body)).toBeLessThanOrEqual(TEXT_CAP_BYTES);
  });
});

describe("工具目录的存储格式", () => {
  const entries: ToolCatalogEntry[] = [
    { name: "search_segments", description: "查动态", inputSchema: { type: "object", properties: { query: { type: "string" } } }, source: "builtin", tokens: 120 },
    { name: "use_skill", description: "技能", inputSchema: {}, source: "skill", tokens: 30 },
  ];

  it("往返一致", () => {
    expect(parseToolCatalog(serializeToolCatalog(entries))).toEqual(entries);
  });

  it("读不懂的整段 null；单条字段不全的跳过或补默认值", () => {
    expect(parseToolCatalog("not json")).toBeNull();
    expect(parseToolCatalog('{"name":"x"}')).toBeNull();
    expect(parseToolCatalog(JSON.stringify([null, { description: "no name" }, { name: "x", source: "weird", tokens: -3, inputSchema: [1] }]))).toEqual([
      { name: "x", description: "", inputSchema: {}, source: "builtin", tokens: 0 },
    ]);
  });
});

describe("清单的取法", () => {
  it("一轮取最后一条带清单的；坏数据不算", () => {
    const first = manifest({ capturedAt: 1 });
    const second = manifest({ capturedAt: 2 });
    expect(turnManifest([{ metadata: { context: first } }, { metadata: { context: second } }, { metadata: {} }])).toBe(second);
    expect(turnManifest([{ metadata: { context: first } }, { metadata: { context: { v: 2 } } }])).toBe(first);
    expect(turnManifest([{}, { metadata: null }])).toBeNull();
    expect(isContextManifest(manifest())).toBe(true);
    expect(isContextManifest({ ...manifest(), results: { calls: null } })).toBe(false);
  });

  it("显式值的清单经 JSON 往返不变（落库在 parts_json 里）", () => {
    const m = manifest({ summary: { tokens: 5, text: { hash: textHash("summary", `${SUMMARY_PREFIX}\nx`), truncated: false } } });
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });
});

describe("groupByUserStart", () => {
  it("遇到 user 开新组；第一组可以没有 user", () => {
    const msgs = [
      { role: "assistant", id: "sum" },
      { role: "assistant", id: "a0" },
      { role: "user", id: "u1" },
      { role: "assistant", id: "a1" },
      { role: "tool", id: "t1" },
      { role: "user", id: "u2" },
    ];
    expect(groupByUserStart(msgs).map((g) => g.map((m) => m.id))).toEqual([["sum", "a0"], ["u1", "a1", "t1"], ["u2"]]);
    expect(groupByUserStart([])).toEqual([]);
  });
});
