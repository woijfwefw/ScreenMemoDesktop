/**
 * 本机 CLI 的 LanguageModel（cliModel.ts）：主进程的 CLI 事件 + 工具桥来的调用 → V4 stream parts。
 * - 工具调用产出 providerExecuted 的 tool-call / tool-result：界面拿原始结果，CLI（cli_tool_result）只拿 toModelOutput 的版本；
 * - 每次工具调用之后开新的文字段；Codex 的 commentary 当推理；
 * - 取消、超时、停止时没回结果的调用一律收尾；工具在跑时看门狗不计时；
 * - 工具没能启动：这一轮不回答（没有关键词检索、没有第二次 cli_run），finish 的 providerMetadata 写明原因；
 * - 系统提示单独交给 CLI，prompt 里没有任何「只依据这些片段」的前言；不带工具的调用（对话压缩）照旧。
 * 假的 invoke + Channel，不起任何进程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: any }[],
  channels: [] as { onmessage?: (e: unknown) => void }[],
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: any = {}) => {
    host.calls.push({ cmd, args });
    if (cmd === "cli_run") host.channels.push(args.onEvent);
    if (cmd === "cli_tool_result") return { accepted: true };
    return null;
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

// 界面文案包一层 T(…)：能看出过了 t() / tf()
vi.mock("../i18n", () => ({
  currentLang: () => "zh",
  t: (s: string) => `T(${s})`,
  tf: (s: string, vars: Record<string, unknown>) => `T(${s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))})`,
}));

import { buildCliModel } from "./cliModel";
import type { CliBridge, ExecResult } from "./cliTools";

const ENTRY = { id: "c", name: "Claude Code", provider: "claude-cli", apiKey: "", baseUrl: "C:/fake/claude.cmd" } as any;
const fnTool = (name: string) => ({
  type: "function",
  name,
  description: `desc ${name}`,
  inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { query: { type: "string" } }, additionalProperties: false },
});
const PROMPT = [
  { role: "system", content: "SYSTEM RULES" },
  { role: "user", content: [{ type: "text", text: "<query_context>{}</query_context>昨天我看了什么？\n<turn_time>2026-11-16T15:41+08:00(Mon)</turn_time>" }] },
  { role: "assistant", content: [{ type: "text", text: "上一轮的回答" }, { type: "tool-call", toolCallId: "x", toolName: "search_segments", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "search_segments", output: { type: "json", value: { secret: "old" } } }] },
  { role: "user", content: [{ type: "text", text: "那今天呢？" }] },
];

const RAW = { tool: "search_segments", exclusion_key: "v2:k", exclusion_check: { "1": [1] }, segments: [{ segment_id: 1 }], duration_ms: 3 };
const MODEL_OUT = { type: "json", value: { tool: "search_segments", segments: [{ segment_id: 1 }] } };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function makeBridge(impl?: (name: string, args: unknown, ctx: { toolCallId: string; abortSignal: AbortSignal }) => Promise<ExecResult>) {
  const execute = vi.fn(impl ?? (async (_name: string, args: unknown) => ({ ok: true as const, input: args, output: RAW, modelOutput: MODEL_OUT as any })));
  const bridge: CliBridge = { execute, readOnly: new Set(["search_segments"]) };
  return { bridge, execute };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

async function start(opts: { bridge?: CliBridge; memory?: boolean; tools?: unknown[]; prompt?: unknown[]; recorder?: any; entry?: any } = {}) {
  const model = buildCliModel(opts.entry ?? ENTRY, "", undefined, undefined, { bridge: opts.bridge, memory: opts.memory, recorder: opts.recorder });
  const ctl = new AbortController();
  const { stream } = await model.doStream({ prompt: opts.prompt ?? PROMPT, tools: opts.tools ?? [fnTool("search_segments")], abortSignal: ctl.signal } as any);
  const parts: any[] = [];
  const reader = stream.getReader();
  const done = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  })();
  const channel = host.channels[host.channels.length - 1];
  const run = host.calls.filter((c) => c.cmd === "cli_run").at(-1)?.args.args;
  return { emit: (e: unknown) => channel?.onmessage?.(e), parts, done, ctl, run };
}

const shape = (parts: any[]) =>
  parts.map((p) => {
    switch (p.type) {
      case "text-start":
      case "text-end":
      case "reasoning-start":
      case "reasoning-end":
        return `${p.type} ${p.id}`;
      case "text-delta":
      case "reasoning-delta":
        return `${p.type} ${p.id} ${p.delta}`;
      case "tool-call":
        return `tool-call ${p.toolCallId} ${p.toolName}`;
      case "tool-result":
        return `tool-result ${p.toolCallId}${p.isError ? " error" : ""}`;
      default:
        return p.type;
    }
  });

beforeEach(() => {
  host.calls.length = 0;
  host.channels.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("工具轮次：工具桥来的调用 → providerExecuted 的 tool-call / tool-result", () => {
  it("文字 → 工具 → 文字：每步之后开新的文字段；界面拿原始结果，CLI 拿 toModelOutput 的版本", async () => {
    const { bridge, execute } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "progress", text: "正在连接模型" });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "delta", id: "c1", text: "我先查一下动态。" });
    s.emit({ type: "tool-call", callId: "toolu_1", name: "search_segments", input: { query: "昨天" } });
    await flush();
    s.emit({ type: "delta", id: "c2", text: "昨天你在写代码 [seg:1]" });
    s.emit({ type: "done", ok: true });
    await s.done;

    expect(shape(s.parts)).toEqual([
      "stream-start",
      "text-start c1",
      "text-delta c1 我先查一下动态。",
      "text-end c1",
      "tool-call toolu_1 search_segments",
      "tool-result toolu_1",
      "text-start c2",
      "text-delta c2 昨天你在写代码 [seg:1]",
      "text-end c2",
      "finish",
    ]);
    const call = s.parts.find((p) => p.type === "tool-call");
    expect(call).toEqual({ type: "tool-call", toolCallId: "toolu_1", toolName: "search_segments", input: '{"query":"昨天"}', providerExecuted: true });
    const result = s.parts.find((p) => p.type === "tool-result");
    expect(result).toEqual({ type: "tool-result", toolCallId: "toolu_1", toolName: "search_segments", result: RAW });
    const finish = s.parts.at(-1);
    expect(finish.finishReason.unified).toBe("stop");
    expect(finish.providerMetadata).toEqual({ screenmemo: { cliTools: "on" } });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toBe("search_segments");
    expect(execute.mock.calls[0][1]).toEqual({ query: "昨天" });
    expect(execute.mock.calls[0][2]?.toolCallId).toBe("toolu_1");

    const sent = host.calls.filter((c) => c.cmd === "cli_tool_result");
    expect(sent).toHaveLength(1);
    expect(sent[0].args).toEqual({
      requestId: s.run.requestId,
      callId: "toolu_1",
      result: { content: [{ type: "text", text: JSON.stringify(MODEL_OUT.value) }], isError: false },
    });
    expect(JSON.stringify(sent[0].args)).not.toContain("exclusion");
  });

  it("cli_run：工具 specs、单独的系统提示；prompt 只有对话文字（带 <turn_time> / <query_context>），没有预先检索的片段", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge, tools: [fnTool("search_segments"), fnTool("generate_image")] });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(s.run.kind).toBe("claude");
    expect(s.run.tools).toEqual([
      { name: "search_segments", description: "desc search_segments", inputSchema: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false }, readOnly: true, timeoutMs: 120_000 },
      { name: "generate_image", description: "desc generate_image", inputSchema: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false }, readOnly: false, timeoutMs: 280_000 },
    ]);
    expect(s.run.system).toBe("SYSTEM RULES");
    const prompt = String(s.run.prompt);
    expect(prompt).not.toContain("SYSTEM RULES");
    expect(prompt).toContain("用户：<query_context>{}</query_context>昨天我看了什么？");
    expect(prompt).toContain("<turn_time>2026-11-16T15:41+08:00(Mon)</turn_time>");
    expect(prompt).toContain("助手：上一轮的回答");
    expect(prompt).toContain("用户：那今天呢？");
    // 历史里的工具结果不进 prompt（每轮当轮重新查）
    expect(prompt).not.toContain("old");
    expect(prompt).not.toContain("请只依据这些片段回答");
    expect(prompt).not.toContain("屏幕记忆片段");
    expect(prompt).not.toContain("[frame: ");
    expect(host.calls.map((c) => c.cmd)).not.toContain("search_frames");
    expect(host.calls.map((c) => c.cmd)).not.toContain("frames_in_range");
  });

  it("Codex 的 commentary（reasoning 事件）当推理，回答只有 final_answer 那一段", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "reasoning", id: "msg_a", text: "I'll search " });
    s.emit({ type: "reasoning", id: "msg_a", text: "segments." });
    s.emit({ type: "tool-call", callId: "exec-1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "delta", id: "msg_b", text: "答案" });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(shape(s.parts)).toEqual([
      "stream-start",
      "reasoning-start r:msg_a",
      "reasoning-delta r:msg_a I'll search ",
      "reasoning-delta r:msg_a segments.",
      "reasoning-end r:msg_a",
      "tool-call exec-1 search_segments",
      "tool-result exec-1",
      "text-start msg_b",
      "text-delta msg_b 答案",
      "text-end msg_b",
      "finish",
    ]);
  });

  it("没带 id 的文字（老的解析）也按工具步骤分段；同一个 id 在工具之后又出现时开新的段", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "delta", text: "a" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "delta", text: "b" });
    s.emit({ type: "delta", id: "c1", text: "c" });
    s.emit({ type: "tool-call", callId: "k2", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "delta", id: "c1", text: "d" });
    s.emit({ type: "done", ok: true });
    await s.done;
    const starts = s.parts.filter((p) => p.type === "text-start").map((p) => p.id);
    expect(starts).toEqual(["s0", "s1", "c1", "c1#2"]);
  });

  it("参数无效（工具桥拒绝）：isError 的结果，CLI 也收到错误", async () => {
    const { bridge } = makeBridge(async () => ({ ok: false, error: "Invalid input for search_segments: query: bad", invalid: true }));
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: { query: 1 } });
    await flush();
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(s.parts.find((p) => p.type === "tool-result")).toEqual({
      type: "tool-result",
      toolCallId: "k1",
      toolName: "search_segments",
      result: "Invalid input for search_segments: query: bad",
      isError: true,
      dynamic: true,
    });
    expect(host.calls.find((c) => c.cmd === "cli_tool_result")?.args.result).toEqual({
      content: [{ type: "text", text: "Invalid input for search_segments: query: bad" }],
      isError: true,
    });
  });

  it("用量事件写进 finish", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "usage", usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5, cacheReadTokens: 40, cacheWriteTokens: null, totalTokens: 120, costUsd: 0.01, costKind: "reported" } });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(s.parts.at(-1).usage).toEqual({
      inputTokens: { total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined },
      outputTokens: { total: 20, text: 15, reasoning: 5 },
      raw: { costUsd: 0.01, costKind: "reported" },
    });
  });
});

describe("没回结果的调用一律收尾", () => {
  it("tool-cancel（超时）：isError 的结果；之后工具才回来也不再出第二个结果、不再回 CLI", async () => {
    const d = deferred<ExecResult>();
    const { bridge } = makeBridge(() => d.promise);
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "tool-cancel", callId: "k1", reason: "timeout" });
    d.resolve({ ok: true, input: {}, output: RAW, modelOutput: MODEL_OUT as any });
    await flush();
    s.emit({ type: "done", ok: true });
    await s.done;
    const results = s.parts.filter((p) => p.type === "tool-result");
    expect(results).toEqual([{ type: "tool-result", toolCallId: "k1", toolName: "search_segments", isError: true, result: "T(工具超时，没有拿到结果)" }]);
    expect(host.calls.some((c) => c.cmd === "cli_tool_result")).toBe(false);
  });

  it("CLI 自己放弃了这次调用：写明是哪个 CLI、原话；交给工具的 abortSignal 被中止", async () => {
    let signal: AbortSignal | undefined;
    const { bridge } = makeBridge((_n, _a, ctx) => {
      signal = ctx.abortSignal;
      return new Promise(() => {});
    });
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "tool-cancel", callId: "k1", reason: "cli-failed", message: "tool call timed out" });
    expect(signal?.aborted).toBe(true);
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(s.parts.find((p) => p.type === "tool-result").result).toBe("T(Claude Code 取消了这次工具调用：tool call timed out)");
  });

  it("用户按停止：没回结果的调用收尾成「已停止」，CLI 进程被取消", async () => {
    const { bridge } = makeBridge(() => new Promise(() => {}));
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "delta", id: "c1", text: "先查" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await flush();
    s.ctl.abort();
    await s.done;
    expect(shape(s.parts)).toEqual(["stream-start", "text-start c1", "text-delta c1 先查", "text-end c1", "tool-call k1 search_segments", "tool-result k1 error"]);
    expect(s.parts.at(-1).result).toBe("T(已停止)");
    expect(host.calls.some((c) => c.cmd === "cli_cancel" && c.args.requestId === s.run.requestId)).toBe(true);
  });

  it("这一轮结束时还有没回结果的调用：先收尾成「已停止」再 finish", async () => {
    const { bridge } = makeBridge(() => new Promise(() => {}));
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(shape(s.parts).slice(-2)).toEqual(["tool-result k1 error", "finish"]);
  });

  it("看门狗：工具在跑时不计时；工具回来之后照常计时", async () => {
    vi.useFakeTimers();
    const d = deferred<ExecResult>();
    const { bridge } = makeBridge(() => d.promise);
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "tool-call", callId: "k1", name: "search_segments", input: {} });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(host.calls.some((c) => c.cmd === "cli_cancel")).toBe(false);
    expect(s.parts.some((p) => p.type === "error")).toBe(false);
    d.resolve({ ok: true, input: {}, output: RAW, modelOutput: MODEL_OUT as any });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(host.calls.some((c) => c.cmd === "cli_cancel")).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    await s.done;
    expect(host.calls.some((c) => c.cmd === "cli_cancel")).toBe(true);
    expect(s.parts.find((p) => p.type === "error").error.message).toContain("分钟没有任何输出");
  });
});

describe("工具没能启动：这一轮不回答", () => {
  it("输出之前 bridge_unavailable：不报错、没有文字、没有第二次 cli_run，也不做关键词检索；finish 写明原因", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "progress", text: "正在连接模型" });
    s.emit({ type: "error", message: "failed: spawn ENOENT", code: "bridge_unavailable", detail: "mcp_start_failed" });
    await s.done;
    expect(shape(s.parts)).toEqual(["stream-start", "finish"]);
    expect(s.parts[1].finishReason).toEqual({ unified: "other", raw: "bridge_unavailable" });
    expect(s.parts[1].providerMetadata).toEqual({
      screenmemo: { cliTools: "off", cliToolsReason: "mcp_start_failed", cliToolsMessage: "failed: spawn ENOENT" },
    });
    expect(host.calls.filter((c) => c.cmd === "cli_run")).toHaveLength(1);
    for (const cmd of ["search_frames", "frames_in_range", "frames_by_ids"]) expect(host.calls.map((c) => c.cmd)).not.toContain(cmd);
  });

  it("没带原因的 bridge_unavailable 按 endpoint_failed 算", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "error", message: "listen EACCES", code: "bridge_unavailable" });
    await s.done;
    expect(s.parts.at(-1).providerMetadata.screenmemo).toEqual({ cliTools: "off", cliToolsReason: "endpoint_failed", cliToolsMessage: "listen EACCES" });
  });

  it("已经出了文字之后的 bridge_unavailable：当普通错误", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "delta", id: "c1", text: "部分" });
    s.emit({ type: "error", message: "pipe closed", code: "bridge_unavailable", detail: "endpoint_failed" });
    await s.done;
    expect(shape(s.parts)).toEqual(["stream-start", "text-start c1", "text-delta c1 部分", "text-end c1", "error", "finish"]);
    expect(s.parts.at(-1).providerMetadata).toEqual({ screenmemo: { cliTools: "on" } });
  });

  it("工具还没就绪就出了文字（主进程不认工具：主进程比界面旧）：停掉 CLI，这一轮不回答，原因是要重启（不是重装）", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "delta", text: "凭空回答" });
    s.emit({ type: "delta", text: "更多" });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(shape(s.parts)).toEqual(["stream-start", "finish"]);
    expect(s.parts[1].providerMetadata.screenmemo).toMatchObject({ cliTools: "off", cliToolsReason: "runner_outdated" });
    expect(host.calls.some((c) => c.cmd === "cli_cancel")).toBe(true);
  });

  it("这一轮没有可用的工具（不该发生）：不起 CLI，也不回答", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge, tools: [] });
    await s.done;
    expect(host.calls.some((c) => c.cmd === "cli_run")).toBe(false);
    expect(s.parts.at(-1).providerMetadata.screenmemo).toMatchObject({ cliTools: "off", cliToolsReason: "endpoint_failed" });
  });
});

describe("出错", () => {
  it("步骤用完（max_turns）：已经写出的部分保留，报「这一轮查找的步骤太多」", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "tools", state: "ready" });
    s.emit({ type: "delta", id: "c1", text: "查到一半" });
    s.emit({ type: "error", message: "error_max_turns", code: "max_turns" });
    await s.done;
    expect(shape(s.parts)).toEqual(["stream-start", "text-start c1", "text-delta c1 查到一半", "text-end c1", "error", "finish"]);
    expect(s.parts.find((p) => p.type === "error").error.message).toBe(
      "T(这一轮查找的步骤太多，先停在这里。已经写出的部分保留，可以把问题问得更具体后重试)",
    );
    expect(s.parts.at(-1).finishReason.unified).toBe("error");
  });

  it("别的错误照原话报", async () => {
    const { bridge } = makeBridge();
    const s = await start({ bridge });
    s.emit({ type: "error", message: "该 CLI 尚未登录", code: "not_logged_in" });
    await s.done;
    expect(s.parts.find((p) => p.type === "error").error.message).toBe("该 CLI 尚未登录");
  });
});

describe("不带工具的调用（对话压缩，memory: false）照旧", () => {
  it("system 和对话拼成一段交给 CLI，不带 tools / system，finish 不带 cliTools", async () => {
    const { bridge, execute } = makeBridge();
    const s = await start({ bridge, memory: false, prompt: [{ role: "system", content: "你是对话压缩器" }, { role: "user", content: [{ type: "text", text: "新增对话" }] }] });
    s.emit({ type: "delta", text: "摘要" });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(s.run.prompt).toBe("你是对话压缩器\n\n用户：新增对话");
    expect(s.run.tools).toBeUndefined();
    expect(s.run.system).toBeUndefined();
    expect(shape(s.parts)).toEqual(["stream-start", "text-start s0", "text-delta s0 摘要", "text-end s0", "finish"]);
    expect(s.parts.at(-1).providerMetadata).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it("doGenerate 收齐文字", async () => {
    const model = buildCliModel(ENTRY, "", undefined, undefined, { memory: false });
    const pending = model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }] } as any);
    await flush();
    const channel = host.channels.at(-1)!;
    channel.onmessage?.({ type: "delta", text: "一" });
    channel.onmessage?.({ type: "delta", text: "二" });
    channel.onmessage?.({ type: "done", ok: true });
    const result = await pending;
    expect(result.content).toEqual([{ type: "text", text: "一二" }]);
    expect(result.finishReason.unified).toBe("stop");
  });
});

describe("「模型上下文」的抓取（recorder 只读，不改任何发送内容）", () => {
  const fakeRecorder = (impl?: () => void) => ({
    cliRequest: vi.fn((..._args: any[]) => impl?.()),
    cliResult: vi.fn((..._args: any[]) => impl?.()),
    cliStats: vi.fn((..._args: any[]) => impl?.()),
  });

  it("工具就绪时记一次（system / 对话 / prompt 原串 / 工具 / 附图张数 / CLI 种类）；交回 CLI 的结果和记下的是同一个对象；requests 事件转给 cliStats", async () => {
    const { bridge } = makeBridge();
    const recorder = fakeRecorder();
    const s = await start({ bridge, recorder });
    // 交给 CLI 还不算发了请求：工具就绪（CLI 即将发出第一次模型请求）才记
    expect(recorder.cliRequest).not.toHaveBeenCalled();
    s.emit({ type: "tools", state: "ready" });
    expect(recorder.cliRequest).toHaveBeenCalledTimes(1);
    const req = recorder.cliRequest.mock.calls[0][0] as any;
    expect(req.system).toBe("SYSTEM RULES");
    expect(req.system).toBe(s.run.system);
    expect(req.promptText).toBe(s.run.prompt);
    expect(req.tools).toEqual(s.run.tools);
    expect(req.images).toBe(0);
    expect(req.kind).toBe("claude");
    expect(req.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    // 再来一次 ready 不重复记
    s.emit({ type: "tools", state: "ready" });
    expect(recorder.cliRequest).toHaveBeenCalledTimes(1);
    s.emit({ type: "tool-call", callId: "toolu_1", name: "search_segments", input: {} });
    await flush();
    s.emit({ type: "requests", stats: { count: 2, firstInput: 900, lastInput: 1_500, contextWindow: 200_000 } });
    s.emit({ type: "done", ok: true });
    await s.done;
    const sent = host.calls.find((c) => c.cmd === "cli_tool_result")!.args;
    expect(recorder.cliResult).toHaveBeenCalledTimes(1);
    expect(recorder.cliResult.mock.calls[0]).toEqual(["toolu_1", sent.result]);
    expect((recorder.cliResult.mock.calls[0] as any[])[1]).toBe(sent.result);
    expect(recorder.cliStats).toHaveBeenCalledWith({ count: 2, firstInput: 900, lastInput: 1_500, contextWindow: 200_000 });
    // requests 事件不进 stream parts
    expect(shape(s.parts)).toEqual(["stream-start", "tool-call toolu_1 search_segments", "tool-result toolu_1", "finish"]);
  });

  it("recorder 抛错：这一轮照常（同样的 cli_run、同样回给 CLI 的结果、同样的 parts）", async () => {
    const runOnce = async (recorder?: any) => {
      host.calls.length = 0;
      const { bridge } = makeBridge();
      const s = await start({ bridge, recorder });
      s.emit({ type: "tools", state: "ready" });
      s.emit({ type: "tool-call", callId: "toolu_1", name: "search_segments", input: { query: "q" } });
      await flush();
      s.emit({ type: "requests", stats: { count: 1, firstInput: 1, lastInput: 1, contextWindow: null } });
      s.emit({ type: "delta", id: "c2", text: "答" });
      s.emit({ type: "done", ok: true });
      await s.done;
      const { requestId: _id, ...run } = s.run;
      const results = host.calls.filter((c) => c.cmd === "cli_tool_result").map((c) => c.args.result);
      return { run, results, parts: shape(s.parts) };
    };
    const plain = await runOnce();
    const throwing = fakeRecorder(() => {
      throw new Error("boom");
    });
    const broken = await runOnce(throwing);
    expect(throwing.cliRequest).toHaveBeenCalled();
    expect(throwing.cliResult).toHaveBeenCalled();
    expect(broken).toEqual(plain);
  });

  it("CLI 一次模型请求都没发（工具没能启动 / 没登录 / CLI 路径不对）：不记，这一轮是「没有记录」而不是「发了 1 次」", async () => {
    for (const end of [
      { type: "error", code: "bridge_unavailable", detail: "endpoint_failed", message: "MCP server failed to start" },
      { type: "error", code: "not_logged_in", message: "not logged in" },
      { type: "error", message: "spawn ENOENT" },
    ] as const) {
      const { bridge } = makeBridge();
      const recorder = fakeRecorder();
      const s = await start({ bridge, recorder });
      s.emit(end as any);
      await s.done;
      expect(recorder.cliRequest, end.message).not.toHaveBeenCalled();
    }
  });

  it("不带工具的调用（对话压缩，memory: false）不记", async () => {
    const recorder = fakeRecorder();
    const s = await start({ memory: false, recorder });
    s.emit({ type: "delta", text: "摘要" });
    s.emit({ type: "done", ok: true });
    await s.done;
    expect(recorder.cliRequest).not.toHaveBeenCalled();
  });
});
