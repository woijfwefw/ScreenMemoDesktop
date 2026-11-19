/**
 * cliEvents.ts：CLI 输出行 → 事件、Codex 的 JSON-RPC 路由、启动参数 / 环境 / 线程配置。
 * 夹具（__fixtures__/cli-tools/）是从 codex-cli 0.167.2、claude 2.1.198 的实测日志裁出来的（base64 换成 1×1 PNG、本机路径换掉）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerCodexRequest,
  ClaudeChatParser,
  claudeChatArgv,
  claudeInitStatus,
  claudeMcpConfig,
  claudeResultError,
  claudeSpawnEnv,
  claudeToolArgv,
  CODEX_DISABLE_FEATURES,
  CodexChatParser,
  codexCatalogFlag,
  codexCatalogWithoutMultiAgent,
  codexConfigInfo,
  codexDisableFlags,
  codexSpawnEnv,
  codexThreadConfig,
  codexTrimConfig,
  parseFeatureList,
  pickServerName,
  routeCodexLine,
  type CliEvent,
} from "./cliEvents.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", "cli-tools");
const lines = (name: string) => readFileSync(join(fixtures, name), "utf8").split(/\r?\n/).filter(Boolean);

afterEach(() => vi.restoreAllMocks());

/* ---------------- Codex ---------------- */

/** 按 cli.ts 的方式把一份 Codex 输出喂给解析器：先按 method 分路，通知交给 parser */
function runCodex(name: string, serverName: string, patch?: (value: any) => void) {
  const parser = new CodexChatParser();
  parser.serverName = serverName;
  const events: CliEvent[] = [];
  const startup: string[] = [];
  const requests: { id: unknown; method: string }[] = [];
  let completed = false;
  for (const line of lines(name)) {
    const value = JSON.parse(line);
    patch?.(value);
    const route = routeCodexLine(value);
    if (route.kind === "request") requests.push({ id: route.id, method: route.method });
    if (route.kind !== "notification") continue;
    const step = parser.notification(route.method, route.params);
    events.push(...step.events);
    if (step.startup) startup.push(step.startup.status);
    if (step.completed) completed = true;
  }
  return { parser, events, startup, requests, completed };
}

describe("Codex：一轮带 MCP 工具的输出（实测 s6 + s7 的失败调用）", () => {
  const COMMENTARY = "msg_06aa8689714116a2016afaea1db07887d0af576c9acd4c899c";
  const FINAL = "msg_06aa8689714116a2016afaea2679f487d0a8e3ef006b80bf85";

  it("我们的服务 starting → ready；别人的名字不算", () => {
    expect(runCodex("codex-mcp-turn.jsonl", "smemo_probe").startup).toEqual(["starting", "ready"]);
    expect(runCodex("codex-mcp-turn.jsonl", "screenmemo_local").startup).toEqual([]);
  });

  it("commentary 当推理（id = itemId），final_answer 才是回答；回答里没有 commentary", () => {
    const { events, parser, completed } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const reasoning = events.filter((e): e is Extract<CliEvent, { type: "reasoning" }> => e.type === "reasoning");
    const deltas = events.filter((e): e is Extract<CliEvent, { type: "delta" }> => e.type === "delta");
    expect(new Set(reasoning.map((e) => e.id))).toEqual(new Set([COMMENTARY]));
    expect(reasoning.map((e) => e.text).join("")).toBe("I’ll look up “test”, then retrieve frame 42 and inspect its colors.\n");
    expect(new Set(deltas.map((e) => e.id))).toEqual(new Set([FINAL]));
    expect(deltas.map((e) => e.text).join("")).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(deltas.some((e) => e.text.includes("look up"))).toBe(false);
    expect(parser.answer).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(parser.answerId).toBe(FINAL);
    expect(parser.streamed).toBe("PELICAN-7\nTop half: orange; bottom half: blue.");
    expect(parser.usageTotal).toMatchObject({ inputTokens: 79989, outputTokens: 185, cacheReadTokens: 71552 });
    expect(completed).toBe(true);
  });

  it("CLI 先放弃的调用（超时 failed）→ tool-cancel cli-failed，带原因", () => {
    const { events } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const cancels = events.filter((e) => e.type === "tool-cancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ type: "tool-cancel", callId: "exec-31a1520d-6a9a-4158-ad2a-1a0166370182", reason: "cli-failed" });
    expect((cancels[0] as any).message).toContain("timed out awaiting tools/call");
  });

  it("回显结果的 mcpToolCall：不出事件，连 item.result 都不读", () => {
    let touched = 0;
    const { events } = runCodex("codex-mcp-turn.jsonl", "smemo_probe", (value) => {
      const item = value.params?.item;
      if (value.method === "item/completed" && item?.type === "mcpToolCall") {
        const original = item.result;
        Object.defineProperty(item, "result", { enumerable: true, get: () => ((touched += 1), original) });
      }
    });
    expect(touched).toBe(0);
    expect(events.some((e) => JSON.stringify(e).includes("iVBORw0KGgo"))).toBe(false);
    expect(events.filter((e) => e.type === "tool-cancel")).toHaveLength(1);
  });

  it("夹具里 id 0 的 item/tool/call 是服务端请求，不是对我们请求的答复", () => {
    const { requests } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    expect(requests).toEqual([{ id: 0, method: "item/tool/call" }]);
  });

  it("锁定之外的条目（读文件、跑命令、别的 MCP 服务）报出类型", () => {
    const parser = new CodexChatParser();
    parser.serverName = "screenmemo_local";
    expect(parser.notification("item/started", { item: { type: "commandExecution", id: "c1", command: "type screenmemo.db" } }).leak).toBe("commandExecution");
    expect(parser.notification("item/started", { item: { type: "mcpToolCall", id: "c2", server: "dida365" } }).leak).toBe("mcpToolCall");
    expect(parser.notification("item/started", { item: { type: "mcpToolCall", id: "c3", server: "screenmemo_local" } }).leak).toBeUndefined();
    expect(parser.notification("item/started", { item: { type: "webSearch", id: "w1" } }).leak).toBe("webSearch");
    expect(parser.notification("item/started", { item: { type: "imageView", id: "v1", path: "C:/data/frames/1.jpg" } }).leak).toBe("imageView");
    // 结构化调用 / 不带工具的一轮（没有我们的服务）：任何 MCP 调用都是漏了
    const plain = new CodexChatParser({ structured: true });
    expect(plain.notification("item/started", { item: { type: "mcpToolCall", id: "c4", server: "screenmemo_local" } }).leak).toBe("mcpToolCall");
  });

  it("没有 itemId 的增量（旧格式）当回答、不带 id；轮次失败 / 中断 / 不再重试的错误", () => {
    const parser = new CodexChatParser();
    expect(parser.notification("item/agentMessage/delta", { delta: "hi" }).events).toEqual([{ type: "delta", text: "hi" }]);
    expect(parser.notification("error", { error: { message: "retrying" }, willRetry: true }).fail).toBeUndefined();
    expect(parser.notification("error", { error: { message: "boom" } }).fail).toBe("boom");
    expect(parser.notification("turn/failed", { error: { message: "bad" } }).fail).toBe("bad");
    expect(parser.notification("turn/completed", { turn: { status: "interrupted" } }).fail).toBe("已取消");
    expect(new CodexChatParser({ structured: true }).notification("turn/completed", { turn: { status: "inProgress" } }).fail).toBe("Codex 生成失败");
    expect(parser.notification("turn/completed", { turn: { status: "completed" } }).completed).toBe(true);
  });

  it("startupStatus failed 带原因", () => {
    const parser = new CodexChatParser();
    parser.serverName = "screenmemo_local";
    expect(parser.notification("mcpServer/startupStatus/updated", { name: "screenmemo_local", status: "failed", error: "spawn ENOENT" }).startup)
      .toEqual({ status: "failed", message: "spawn ENOENT" });
  });
});

/* ---------------- Codex：根线程 / 这一轮之外的通知（子代理）、回答写完后的收尾 ---------------- */

const ROOT = { threadId: "root-thread", turnId: "root-turn" };
const SUB = { threadId: "sub-thread", turnId: "sub-turn" };
const tokens = (input: number, output: number) => ({
  totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0,
});
const usageOf = (ids: object, input: number, output: number) => ({ ...ids, tokenUsage: { total: tokens(input, output), last: tokens(input, output) } });
/** cli.ts 拿到 thread/start、turn/start 的答复以后的解析器 */
function rooted(): CodexChatParser {
  const parser = new CodexChatParser();
  parser.serverName = "screenmemo_local";
  parser.threadId = ROOT.threadId;
  parser.turnId = ROOT.turnId;
  return parser;
}
/** 一段写完的回答：item/started → 增量 → item/completed */
function writeAnswer(parser: CodexChatParser, ids: object, id: string, text: string, phase?: string) {
  const extra = phase === undefined ? {} : { phase };
  parser.notification("item/started", { ...ids, item: { type: "agentMessage", id, text: "", ...extra } });
  parser.notification("item/agentMessage/delta", { ...ids, itemId: id, delta: text });
  return parser.notification("item/completed", { ...ids, item: { type: "agentMessage", id, text, ...extra } });
}

describe("Codex：只认根线程和这一轮（子代理 / 别的轮次的通知不算我们的）", () => {
  it("子代理写的文字（增量、写完的整段）不进我们的回答；第一次见到子代理报一次 subAgent", () => {
    const parser = rooted();
    expect(parser.notification("item/started", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "", phase: "final_answer" } })).toEqual({ events: [] });
    expect(parser.notification("item/started", { ...SUB, item: { type: "agentMessage", id: "s1", text: "", phase: "final_answer" } }))
      .toEqual({ events: [], subAgent: "agentMessage" });
    expect(parser.notification("item/agentMessage/delta", { ...SUB, itemId: "s1", delta: "建议覆盖清单：开头可写" })).toEqual({ events: [] });
    expect(parser.notification("item/agentMessage/delta", { ...ROOT, itemId: "m1", delta: "Root answer." }).events)
      .toEqual([{ type: "delta", id: "m1", text: "Root answer." }]);
    expect(parser.notification("item/completed", { ...SUB, item: { type: "agentMessage", id: "s1", text: "建议覆盖清单：开头可写…", phase: "final_answer" } }))
      .toEqual({ events: [] });
    expect(parser.answer).toBe("");
    parser.notification("item/completed", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "Root answer.", phase: "final_answer" } });
    // 根线程写完以后子代理又写了一段：不覆盖
    parser.notification("item/completed", { ...SUB, item: { type: "agentMessage", id: "s2", text: "late sub-agent text" } });
    expect(parser.answer).toBe("Root answer.");
    expect(parser.answerId).toBe("m1");
    expect(parser.streamed).toBe("Root answer.");
    // 子代理的文字没来过增量：sawAnswerDelta 只因根线程的增量为真
    const quiet = rooted();
    quiet.notification("item/agentMessage/delta", { ...SUB, itemId: "s1", delta: "sub only" });
    expect(quiet.sawAnswerDelta).toBe(false);
    expect(quiet.streamed).toBe("");
  });

  it("子代理的轮次结束、中断、失败、不再重试的错误都不收 / 不打断我们这一轮；我们自己的照常", () => {
    const parser = rooted();
    expect(parser.notification("turn/completed", { ...SUB, turn: { id: SUB.turnId, status: "completed" } })).toEqual({ events: [] });
    // 真 Codex 的 turn/completed 不带 params.turnId，只有 turn.id
    expect(parser.notification("turn/completed", { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "completed" } })).toEqual({ events: [] });
    expect(parser.notification("turn/completed", { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "interrupted" } })).toEqual({ events: [] });
    expect(parser.notification("turn/completed", { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "failed", error: { message: "x" } } })).toEqual({ events: [] });
    expect(parser.notification("error", { ...SUB, error: { message: "sub-agent boom" }, willRetry: false })).toEqual({ events: [] });
    expect(parser.lastError).toBe("");
    expect(parser.notification("turn/failed", { ...SUB, error: { message: "sub-agent failed" } })).toEqual({ events: [] });
    // 同一个线程、别的轮次（上一轮迟到的通知）也不算
    expect(parser.notification("turn/completed", { threadId: ROOT.threadId, turn: { id: "older-turn", status: "completed" } })).toEqual({ events: [] });
    expect(parser.notification("item/agentMessage/delta", { threadId: ROOT.threadId, turnId: "older-turn", itemId: "old", delta: "stale" }).events).toEqual([]);
    expect(parser.streamed).toBe("");
    // 我们的
    expect(parser.notification("error", { ...ROOT, error: { message: "boom" } }).fail).toBe("boom");
    expect(parser.notification("turn/failed", { ...ROOT, error: { message: "bad" } }).fail).toBe("bad");
    expect(parser.notification("turn/completed", { threadId: ROOT.threadId, turn: { id: ROOT.turnId, status: "interrupted" } }).fail).toBe("已取消");
    expect(parser.notification("turn/completed", { threadId: ROOT.threadId, turn: { id: ROOT.turnId, status: "completed" } }).completed).toBe(true);
  });

  it("子代理的用量不算我们的：不出 requests 事件、不改合计 / 最近一次", () => {
    const parser = rooted();
    expect(parser.notification("thread/tokenUsage/updated", usageOf(SUB, 99_999, 999))).toEqual({ events: [] });
    expect(parser.usageTotal).toBeNull();
    expect(parser.usageLast).toBeNull();
    expect(parser.requests.count).toBe(0);
    expect(parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10)).events)
      .toEqual([{ type: "requests", stats: expect.objectContaining({ count: 1, firstInput: 20, lastInput: 20 }) }]);
    parser.notification("thread/tokenUsage/updated", usageOf(SUB, 88_888, 888));
    expect(parser.usageTotal).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(parser.usageLast).toMatchObject({ inputTokens: 20, outputTokens: 10 });
    expect(parser.requests.count).toBe(1);
  });

  it("锁定不分线程：子代理读文件、跑命令、上网、看图、别的 MCP 服务一样报 leak；子代理调我们的工具不是 leak（toolUses 照报），CLI 放弃的调用照样 tool-cancel", () => {
    const parser = rooted();
    for (const type of ["commandExecution", "fileChange", "webSearch", "imageGeneration", "imageView", "dynamicToolCall"]) {
      expect(parser.notification("item/started", { ...SUB, item: { type, id: `${type}-1` } }).leak).toBe(type);
    }
    expect(parser.notification("item/started", { ...SUB, item: { type: "mcpToolCall", id: "x1", server: "dida365" } }).leak).toBe("mcpToolCall");
    const ours = parser.notification("item/started", { ...SUB, item: { type: "mcpToolCall", id: "exec-9", server: "screenmemo_local" } });
    expect(ours.leak).toBeUndefined();
    expect(ours.toolUses).toEqual(["exec-9"]);
    expect(ours.events).toEqual([]);
    expect(parser.notification("item/completed", { ...SUB, item: { type: "mcpToolCall", id: "exec-9", server: "screenmemo_local", status: "failed", error: { message: "timed out" } } }).events)
      .toEqual([{ type: "tool-cancel", callId: "exec-9", reason: "cli-failed", message: "timed out" }]);
    // 根线程上同样
    expect(parser.notification("item/started", { ...ROOT, item: { type: "fileChange", id: "f1" } }).leak).toBe("fileChange");
  });

  it("id 还没定下来，或者通知里没带 id（旧版 / 不是字符串）：一律当是我们的", () => {
    const fresh = new CodexChatParser();
    expect(fresh.notification("item/agentMessage/delta", { ...SUB, itemId: "m", delta: "hi" }).events).toEqual([{ type: "delta", id: "m", text: "hi" }]);
    expect(fresh.notification("turn/completed", { ...SUB, turn: { id: SUB.turnId, status: "completed" } }).completed).toBe(true);

    const parser = rooted();
    expect(parser.notification("item/agentMessage/delta", { delta: "no ids" }).events).toEqual([{ type: "delta", text: "no ids" }]);
    expect(parser.notification("item/agentMessage/delta", { threadId: 7, turnId: null, delta: "odd ids" }).events).toEqual([{ type: "delta", text: "odd ids" }]);
    expect(parser.notification("error", { error: { message: "boom" } }).fail).toBe("boom");
    expect(parser.notification("turn/completed", { turn: { status: "completed" } }).completed).toBe(true);

    // 只知道线程、还不知道轮次：本线程任何轮次都算，别的线程不算
    const threadOnly = new CodexChatParser();
    threadOnly.threadId = ROOT.threadId;
    expect(threadOnly.notification("item/agentMessage/delta", { threadId: ROOT.threadId, turnId: "whatever", delta: "a" }).events).toHaveLength(1);
    expect(threadOnly.notification("item/agentMessage/delta", { threadId: SUB.threadId, turnId: "whatever", delta: "b" }).events).toEqual([]);
  });

  it("turn/started 只在还没有轮次 id 时补上，而且只认根线程的", () => {
    const parser = new CodexChatParser();
    parser.threadId = ROOT.threadId;
    parser.notification("turn/started", { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "inProgress" } });
    expect(parser.turnId).toBeNull();
    parser.notification("turn/started", { threadId: ROOT.threadId, turn: { id: ROOT.turnId, status: "inProgress" } });
    expect(parser.turnId).toBe(ROOT.turnId);
    parser.notification("turn/started", { threadId: ROOT.threadId, turn: { id: "another", status: "inProgress" } });
    expect(parser.turnId).toBe(ROOT.turnId);
    // 补上以后，子代理的 turn/completed 就不收我们这一轮
    expect(parser.notification("turn/completed", { threadId: SUB.threadId, turn: { id: SUB.turnId, status: "completed" } }).completed).toBeUndefined();
  });

  it("根线程上的多代理条目（spawn_agent / 子代理活动）：报一次 subAgent，不是 leak", () => {
    const parser = rooted();
    const step = parser.notification("item/started", { ...ROOT, item: { type: "collabAgentToolCall", id: "collab-1", tool: "spawn_agent" } });
    expect(step.subAgent).toBe("collabAgentToolCall");
    expect(step.leak).toBeUndefined();
    expect(parser.notification("item/started", { ...ROOT, item: { type: "subAgentActivity", id: "act-1" } }).subAgent).toBeUndefined();
    expect(parser.notification("item/started", { ...SUB, item: { type: "agentMessage", id: "s1" } }).subAgent).toBeUndefined();
  });
});

describe("Codex：回答写完、等 turn/completed（quietFinish）", () => {
  it("final_answer 写完、根线程上没有开着的条目：final，不用等用量", () => {
    const parser = rooted();
    expect(parser.quietFinish).toBeNull();
    parser.notification("item/started", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "", phase: "final_answer" } });
    parser.notification("item/agentMessage/delta", { ...ROOT, itemId: "m1", delta: "Done." });
    // 回答本身还开着
    expect(parser.quietFinish).toBeNull();
    parser.notification("item/completed", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "Done.", phase: "final_answer" } });
    expect(parser.quietFinish).toBe("final");
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
    expect(parser.quietFinish).toBe("final");
  });

  it("phase 只记在 item/started、item/completed 没带 phase：仍按 final_answer 算", () => {
    const parser = rooted();
    parser.notification("item/started", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "", phase: "final_answer" } });
    parser.notification("item/completed", { ...ROOT, item: { type: "agentMessage", id: "m1", text: "Done." } });
    expect(parser.quietFinish).toBe("final");
  });

  it("没标 phase / partial_answer：写完以后根线程又报了一次用量才算 unknown", () => {
    for (const phase of [undefined, "partial_answer"]) {
      const parser = rooted();
      writeAnswer(parser, ROOT, "m1", "Maybe more later.", phase);
      expect(parser.quietFinish).toBeNull();
      // 子代理的用量不算
      parser.notification("thread/tokenUsage/updated", usageOf(SUB, 5, 5));
      expect(parser.quietFinish).toBeNull();
      parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
      expect(parser.quietFinish).toBe("unknown");
    }
  });

  it("回答之前的用量不算「回答之后」：先用量、再写完没标 phase 的回答 → 还是 null", () => {
    const parser = rooted();
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
    writeAnswer(parser, ROOT, "m1", "Text.");
    expect(parser.quietFinish).toBeNull();
    // 写完 → 用量 → 又写完一段：要等这一段之后的用量
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 30, 10));
    expect(parser.quietFinish).toBe("unknown");
    writeAnswer(parser, ROOT, "m2", "More text.");
    expect(parser.quietFinish).toBeNull();
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 40, 10));
    expect(parser.quietFinish).toBe("unknown");
  });

  it("开着的条目挡住：工具调用 / spawn_agent 先开、回答写完了也是 null，它们结束了才 final", () => {
    const parser = rooted();
    parser.notification("item/started", { ...ROOT, item: { type: "mcpToolCall", id: "exec-1", server: "screenmemo_local" } });
    parser.notification("item/started", { ...ROOT, item: { type: "collabAgentToolCall", id: "collab-1", tool: "wait_agent" } });
    writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
    expect(parser.quietFinish).toBeNull();
    parser.notification("item/completed", { ...ROOT, item: { type: "mcpToolCall", id: "exec-1", server: "screenmemo_local", status: "completed" } });
    expect(parser.quietFinish).toBeNull();
    parser.notification("item/completed", { ...ROOT, item: { type: "collabAgentToolCall", id: "collab-1", status: "completed" } });
    expect(parser.quietFinish).toBe("final");
  });

  it("回答写完后又开始了新条目（推理、工具调用、commentary、exec 脚本）：清掉，等下一段回答", () => {
    for (const item of [
      { type: "reasoning", id: "r1" },
      { type: "mcpToolCall", id: "exec-2", server: "screenmemo_local" },
      { type: "agentMessage", id: "c1", text: "", phase: "commentary" },
      { type: "codeModeExec", id: "x1" },
    ]) {
      const parser = rooted();
      writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
      expect(parser.quietFinish).toBe("final");
      parser.notification("item/started", { ...ROOT, item });
      expect(parser.quietFinish).toBeNull();
      parser.notification("item/completed", { ...ROOT, item: { ...item, status: "completed", text: "Thinking." } });
      // 新条目结束了也不恢复：之前那段已经不是最后的回答了
      expect(parser.quietFinish).toBeNull();
      parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
      expect(parser.quietFinish).toBeNull();
      writeAnswer(parser, ROOT, "m2", "Final.", "final_answer");
      expect(parser.quietFinish).toBe("final");
    }
  });

  it("commentary 写完不算回答写完", () => {
    const parser = rooted();
    writeAnswer(parser, ROOT, "c1", "Let me look.", "commentary");
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
    expect(parser.quietFinish).toBeNull();
    expect(parser.answer).toBe("");
  });

  it("userMessage / contextCompaction 不开条目、不清掉写完的回答", () => {
    const parser = rooted();
    writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
    parser.notification("item/started", { ...ROOT, item: { type: "userMessage", id: "u1" } });
    expect(parser.quietFinish).toBe("final");
    parser.notification("item/started", { ...ROOT, item: { type: "contextCompaction", id: "cc1" } });
    expect(parser.quietFinish).toBe("final");
  });

  it("子代理的条目、回答都不影响根线程的 quietFinish", () => {
    const parser = rooted();
    writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
    parser.notification("item/started", { ...SUB, item: { type: "agentMessage", id: "s1", text: "" } });
    parser.notification("item/started", { ...SUB, item: { type: "mcpToolCall", id: "exec-9", server: "screenmemo_local" } });
    expect(parser.quietFinish).toBe("final");
    // 子代理没标 phase 的回答写完 + 子代理的用量：根线程仍是 final（不变成 unknown / null）
    writeAnswer(parser, SUB, "s2", "sub text");
    parser.notification("thread/tokenUsage/updated", usageOf(SUB, 5, 5));
    expect(parser.quietFinish).toBe("final");
    // 根线程上什么都没写完时，子代理写完也不让我们收尾
    const idle = rooted();
    writeAnswer(idle, SUB, "s1", "sub final", "final_answer");
    idle.notification("thread/tokenUsage/updated", usageOf(SUB, 5, 5));
    expect(idle.quietFinish).toBeNull();
  });
});

describe("Codex：复审补的边角（子代理的服务状态、回答之后又一次请求、兜底收尾）", () => {
  const startup = (parser: CodexChatParser, params: object) => parser.notification("mcpServer/startupStatus/updated", { name: "screenmemo_local", error: null, failureReason: null, ...params });

  it("（回归）子代理线程上同名服务的启动状态（连接数满了 failed、子代理关掉时 cancelled）不算我们的服务：不报 startup，只报一次 subAgent", () => {
    const parser = rooted();
    const failed = startup(parser, { threadId: SUB.threadId, status: "failed", error: "MCP client for `screenmemo_local` failed to start" });
    expect(failed.startup).toBeUndefined();
    expect(failed).toEqual({ events: [], subAgent: "mcpServer" });
    expect(startup(parser, { threadId: SUB.threadId, status: "cancelled" })).toEqual({ events: [] });
    expect(startup(parser, { threadId: SUB.threadId, status: "ready" })).toEqual({ events: [] });
    // 我们自己线程的照常
    expect(startup(parser, { threadId: ROOT.threadId, status: "failed", error: "boom" }).startup).toEqual({ status: "failed", message: "boom" });
    // 没带线程 id（旧版）、或者线程还没定下来（starting 比 thread/start 的答复先到）：当是我们的
    expect(startup(parser, { status: "ready" }).startup).toEqual({ status: "ready", message: undefined });
    const early = new CodexChatParser();
    early.serverName = "screenmemo_local";
    expect(startup(early, { threadId: ROOT.threadId, status: "starting" }).startup).toEqual({ status: "starting", message: undefined });
  });

  it("（回归）回答之后根线程又来了第二条用量（又跑完了一次模型请求：exec、没摘要的推理都可能不报条目）：清掉，那段回答不再当最后的话", () => {
    for (const phase of [undefined, "partial_answer", "final_answer"]) {
      const parser = rooted();
      writeAnswer(parser, ROOT, "m1", "Let me check the frames first.", phase);
      parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
      expect(parser.quietFinish).toBe(phase === "final_answer" ? "final" : "unknown");
      parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 40, 12));
      expect(parser.quietFinish).toBeNull();
      expect(parser.quietFallback).toBe(false);
      // 第三条也不恢复
      parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 60, 14));
      expect(parser.quietFinish).toBeNull();
      // 子代理的用量不算第二条
      const sub = rooted();
      writeAnswer(sub, ROOT, "m1", "Answer.", phase);
      sub.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
      sub.notification("thread/tokenUsage/updated", usageOf(SUB, 5, 5));
      expect(sub.quietFinish).toBe(phase === "final_answer" ? "final" : "unknown");
      // 下一段回答写完：重新开始
      writeAnswer(parser, ROOT, "m2", "Done.", "final_answer");
      expect(parser.quietFinish).toBe("final");
    }
  });

  it("兜底 quietFallback：没标 phase 的回答写完、之后一直没有用量（流卡在最后一个事件上）→ true；用量到了就交给 quietFinish", () => {
    const parser = rooted();
    expect(parser.quietFallback).toBe(false);
    writeAnswer(parser, ROOT, "m1", "Answer.");
    expect(parser.quietFinish).toBeNull();
    expect(parser.quietFallback).toBe(true);
    parser.notification("thread/tokenUsage/updated", usageOf(ROOT, 20, 10));
    expect(parser.quietFinish).toBe("unknown");
    expect(parser.quietFallback).toBe(false);
    // final：quietFinish 自己就管，不算兜底
    const final = rooted();
    writeAnswer(final, ROOT, "m1", "Answer.", "final_answer");
    expect(final.quietFallback).toBe(false);
    // 回答写完之后又开始了新条目：不兜底
    const busy = rooted();
    writeAnswer(busy, ROOT, "m1", "Answer.");
    busy.notification("item/started", { ...ROOT, item: { type: "codeModeExec", id: "x1" } });
    expect(busy.quietFallback).toBe(false);
  });

  it("开着的是工具调用 / 等子代理 / exec：连兜底也不起（它们真可能跑很久）；开着的是别的（不配对的条目）：兜底照起", () => {
    for (const item of [
      { type: "mcpToolCall", id: "exec-1", server: "screenmemo_local" },
      { type: "collabAgentToolCall", id: "collab-1", tool: "wait_agent" },
      { type: "codeModeExec", id: "x1" },
    ]) {
      const parser = rooted();
      parser.notification("item/started", { ...ROOT, item });
      writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
      expect(parser.quietFinish).toBeNull();
      expect(parser.quietFallback).toBe(false);
    }
    const odd = rooted();
    odd.notification("item/started", { ...ROOT, item: { type: "plan", id: "p1" } });
    writeAnswer(odd, ROOT, "m1", "Answer.", "final_answer");
    expect(odd.quietFinish).toBeNull();
    expect(odd.quietFallback).toBe(true);
  });

  it("（回归）只报 item/started、不报 item/completed 的推理条目不算开着：final_answer 写完照样 final", () => {
    const parser = rooted();
    parser.notification("item/started", { ...ROOT, item: { type: "reasoning", id: "r1", summary: [], content: [] } });
    expect(parser.quietFinish).toBeNull();
    writeAnswer(parser, ROOT, "m1", "Answer.", "final_answer");
    expect(parser.quietFinish).toBe("final");
    // 推理开始照样清掉写完的回答（之后还有话）
    parser.notification("item/started", { ...ROOT, item: { type: "reasoning", id: "r2" } });
    expect(parser.quietFinish).toBeNull();
  });
});

describe("Codex：精简线程配置（codexTrimConfig）", () => {
  const ALL = new Set(["include_collaboration_mode_instructions", "skills", "include_permissions_instructions", "tools", "web_search", "mcp_servers"]);

  it("四个键都认识：关协作模式说明、skills 清单、权限说明、request_user_input（tools 是表，不是 false）", () => {
    expect(codexTrimConfig(ALL)).toEqual({
      include_collaboration_mode_instructions: false,
      skills: { include_instructions: false },
      include_permissions_instructions: false,
      tools: { experimental_request_user_input: { enabled: false } },
    });
  });

  it("只出 Codex 认识的键；一个都不认识就是空对象", () => {
    expect(codexTrimConfig(new Set())).toEqual({});
    expect(codexTrimConfig(new Set(["web_search", "mcp_servers", "model"]))).toEqual({});
    expect(codexTrimConfig(new Set(["skills"]))).toEqual({ skills: { include_instructions: false } });
    expect(codexTrimConfig(new Set(["tools", "include_permissions_instructions"]))).toEqual({
      include_permissions_instructions: false,
      tools: { experimental_request_user_input: { enabled: false } },
    });
    for (const subset of [["include_collaboration_mode_instructions"], ["tools"], ["skills", "tools"], [...ALL]]) {
      const known = new Set(subset);
      expect(Object.keys(codexTrimConfig(known)).every((key) => known.has(key))).toBe(true);
    }
  });

  it("绝不出 features（哪怕 Codex 认识 features / multi_agent）：线程配置里一出现 features 表，argv 上的 --disable 全部失效", () => {
    const known = new Set([...ALL, "features", "multi_agent", "multi_agent_v2", "collaboration_modes"]);
    expect(Object.hasOwn(codexTrimConfig(known), "features")).toBe(false);
    expect(JSON.stringify(codexTrimConfig(known))).not.toMatch(/features|multi_agent/);
    const ours = { name: "screenmemo_local", command: "node", args: ["server.js"], toolTimeoutMs: 280_000, actionTools: true };
    for (const config of [
      codexThreadConfig({ userServers: ["a"], ours, knownKeys: known }),
      codexThreadConfig({ userServers: ["a"], ours, knownKeys: known, trim: false }),
      codexThreadConfig({ userServers: [], knownKeys: known }),
    ]) {
      expect(Object.hasOwn(config, "features")).toBe(false);
      expect(JSON.stringify(config)).not.toMatch(/"features"|multi_agent/);
    }
  });

  it("codexThreadConfig：默认带上精简部分，trim:false 不带；别的部分不变", () => {
    const ours = { name: "screenmemo_local", command: "node", args: ["server.js"], toolTimeoutMs: 280_000 };
    const trimmed = codexThreadConfig({ userServers: ["other"], ours, knownKeys: ALL }) as any;
    const plain = codexThreadConfig({ userServers: ["other"], ours, knownKeys: ALL, trim: false }) as any;
    expect(trimmed).toMatchObject(codexTrimConfig(ALL));
    for (const key of Object.keys(codexTrimConfig(ALL))) expect(Object.hasOwn(plain, key)).toBe(false);
    const trimKeys = new Set(Object.keys(codexTrimConfig(ALL)));
    expect(Object.fromEntries(Object.entries(trimmed).filter(([key]) => !trimKeys.has(key)))).toEqual(plain);
    expect(plain.mcp_servers.other).toEqual({ enabled: false });
    expect(plain.web_search).toBe("disabled");
  });
});

describe("Codex：关掉多代理的模型目录", () => {
  const debug = {
    fetched_at: "2026-11-19T00:00:00Z",
    etag: "abc",
    models: [
      { slug: "gpt-a", display_name: "GPT A", multi_agent_version: "v2", base_instructions: "A", supported_reasoning_levels: [{ effort: "low" }] },
      { slug: "gpt-b", display_name: "GPT B" },
    ],
  };
  const cache = {
    fetched_at: "2026-11-18T00:00:00Z",
    client_version: "0.166.0",
    models: [
      { slug: "gpt-a", display_name: "stale A", multi_agent_version: "v1" },
      { slug: "gpt-new", display_name: "GPT New", multi_agent_version: "v2", priority: 1 },
    ],
  };

  it("debug models 整份照用；缓存只补这一轮选的、debug models 里没有的那一个模型（debug 的优先）；每个模型 multi_agent_version 都是 null，别的字段原样；顶层别的键留着", () => {
    const result = codexCatalogWithoutMultiAgent(JSON.stringify(debug), JSON.stringify(cache), "gpt-new")!;
    expect(result.slugs).toEqual(["gpt-a", "gpt-b", "gpt-new"]);
    const json = JSON.parse(result.json);
    expect(json.fetched_at).toBe(debug.fetched_at);
    expect(json.etag).toBe("abc");
    expect(json.models.map((m: any) => m.slug)).toEqual(["gpt-a", "gpt-b", "gpt-new"]);
    for (const model of json.models) {
      expect(Object.hasOwn(model, "multi_agent_version")).toBe(true);
      expect(model.multi_agent_version).toBeNull();
    }
    expect(json.models[0]).toEqual({ ...debug.models[0], multi_agent_version: null });
    expect(json.models[1]).toEqual({ ...debug.models[1], multi_agent_version: null });
    expect(json.models[2]).toEqual({ ...cache.models[1], multi_agent_version: null });
    // 选的模型 debug models 里有：缓存里的旧副本不顶替它
    const own = JSON.parse(codexCatalogWithoutMultiAgent(JSON.stringify(debug), JSON.stringify(cache), "gpt-a")!.json);
    expect(own.models[0].display_name).toBe("GPT A");
  });

  it("（回归）缓存里别的模型一概不补：别的版本的 Codex 写的条目（不认识的枚举值、缺字段）一条就让整份目录被拒；选的模型在 debug models 里时只用 debug models", () => {
    const foreign = JSON.stringify({ client_version: "9.9.9", models: [{ slug: "gpt-future", display_name: "Future", shell_type: "future_kind" }, { slug: "gpt-new", display_name: "GPT New" }] });
    expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), foreign, "gpt-a")!.slugs).toEqual(["gpt-a", "gpt-b"]);
    expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), foreign)!.slugs).toEqual(["gpt-a", "gpt-b"]);
    expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), foreign, null)!.slugs).toEqual(["gpt-a", "gpt-b"]);
    // 选的是缓存里才有的模型：只补它这一个，不带上别的
    expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), foreign, "gpt-new")!.slugs).toEqual(["gpt-a", "gpt-b", "gpt-new"]);
    // 哪边都没有：照样是 debug models（cli.ts 看 slugs 里没有它就不传）
    expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), foreign, "gpt-missing")!.slugs).toEqual(["gpt-a", "gpt-b"]);
  });

  it("没有缓存 / 缓存认不出：只用 debug models", () => {
    for (const text of [undefined, null, "", "garbage", "[]", '{"models":"x"}']) {
      expect(codexCatalogWithoutMultiAgent(JSON.stringify(debug), text, "gpt-new")!.slugs).toEqual(["gpt-a", "gpt-b"]);
    }
  });

  it("缺 slug / display_name 的模型去掉（display_name 缺了 app-server 一启动就退出），两边都一样", () => {
    const text = JSON.stringify({ models: [{ slug: "ok", display_name: "OK" }, { slug: "no-name" }, { display_name: "no slug" }, { slug: "", display_name: "empty" }, null, 3] });
    const extra = JSON.stringify({ models: [{ slug: "c1" }, { slug: "c2", display_name: "C2" }] });
    expect(codexCatalogWithoutMultiAgent(text, extra, "c2")!.slugs).toEqual(["ok", "c2"]);
    expect(codexCatalogWithoutMultiAgent(text, extra, "c1")!.slugs).toEqual(["ok"]);
  });

  it("认不出 / 一个模型都没有：null", () => {
    for (const text of ["", "not json", "null", "[]", "3", '"x"', "{}", '{"models":{}}', '{"models":[]}', '{"models":[{"slug":"x"}]}', '[{"slug":"a","display_name":"A"}]', "Active code page: 65001\r\n", "Active code page: 65001\r\n[1]"]) {
      expect(codexCatalogWithoutMultiAgent(text, JSON.stringify(cache), "gpt-new")).toBeNull();
    }
  });

  it("（健壮性）输出前面多一行「Active code page: 65001」（和 features list 一样，Windows 上经 .cmd 起的 CLI 会有）：照样认出来", () => {
    const result = codexCatalogWithoutMultiAgent(`Active code page: 65001\r\n${JSON.stringify(debug, null, 2)}\r\n`);
    expect(result?.slugs).toEqual(["gpt-a", "gpt-b"]);
    expect(JSON.parse(result!.json).etag).toBe("abc");
    expect(codexCatalogWithoutMultiAgent(`Active code page: 65001\n${JSON.stringify(debug)}`)?.slugs).toEqual(["gpt-a", "gpt-b"]);
  });

  /** 按 TOML 读回 -c 的值（字面字符串 '…' 原样；基本字符串 "…" 的转义和 JSON 一样） */
  const tomlString = (value: string): string => (/^'[^']*'$/.test(value) ? value.slice(1, -1) : JSON.parse(value));

  it("codexCatalogFlag：-c model_catalog_json=<TOML 字符串>，路径里的反斜杠、空格、单引号、中文、& ^ % ( ) 都原样回得来", () => {
    for (const file of [
      "C:\\Users\\o'brien\\数据 dir\\cli-catalog\\abc-1.json",
      "C:\\Users\\R&D ^x %PATH% (1)\\AppData\\Roaming\\ScreenMemoDesktop\\cli-catalog\\abc-1.json",
      "/home/u/.local/share/screenmemo/cli-catalog/x.json",
    ]) {
      const flag = codexCatalogFlag(file);
      expect(flag).toHaveLength(2);
      expect(flag[0]).toBe("-c");
      expect(flag[1].startsWith("model_catalog_json=")).toBe(true);
      expect(tomlString(flag[1].slice("model_catalog_json=".length))).toBe(file);
      expect(flag[1]).not.toMatch(/[\r\n]/);
    }
  });

  it("（回归）路径里没有单引号时用 TOML 字面字符串：参数里没有内嵌的双引号（npm 的 codex.cmd 用 %* 再解析一遍时，内嵌的 \\\" 会让 & 变成命令分隔符、^ 被吞掉）", () => {
    const file = "C:\\Users\\R&D^x\\AppData\\Roaming\\ScreenMemoDesktop\\cli-catalog\\abc-1.json";
    expect(codexCatalogFlag(file)).toEqual(["-c", `model_catalog_json='${file}'`]);
    expect(codexCatalogFlag(file)[1]).not.toContain('"');
    expect(codexCatalogFlag("/home/u/.local/share/screenmemo/cli-catalog/x.json")).toEqual(["-c", "model_catalog_json='/home/u/.local/share/screenmemo/cli-catalog/x.json'"]);
    // 有单引号（字面字符串放不下）：退回基本字符串
    expect(codexCatalogFlag("C:\\o'brien\\x.json")).toEqual(["-c", 'model_catalog_json="C:\\\\o\'brien\\\\x.json"']);
  });
});

describe("Codex：JSON-RPC 路由和服务端请求的答复", () => {
  it("带 method 又带 id 的是请求（哪怕 id 撞上我们的 1）；只带 id 的是答复；只带 method 的是通知", () => {
    expect(routeCodexLine({ method: "item/tool/call", id: 1, params: { tool: "x" } })).toEqual({ kind: "request", id: 1, method: "item/tool/call", params: { tool: "x" } });
    expect(routeCodexLine({ id: 1, result: { ok: 1 } })).toEqual({ kind: "response", id: 1, result: { ok: 1 }, error: undefined });
    expect(routeCodexLine({ id: 3, error: { code: -32600, message: "failed to load configuration" } })).toMatchObject({ kind: "response", id: 3, error: "failed to load configuration" });
    expect(routeCodexLine({ id: 2, error: "plain" })).toMatchObject({ error: "plain" });
    expect(routeCodexLine({ method: "turn/started", params: {} })).toEqual({ kind: "notification", method: "turn/started", params: {} });
    expect(routeCodexLine([1])).toEqual({ kind: "other" });
    expect(routeCodexLine(null)).toEqual({ kind: "other" });
  });

  it("dynamic 工具调用回 -32601；elicitation、批准一律拒绝；不认识的回 -32601", () => {
    expect(answerCodexRequest("item/tool/call")).toEqual({ error: { code: -32601, message: "ScreenMemo registers no dynamic tools" } });
    expect(answerCodexRequest("mcpServer/elicitation/request")).toEqual({ result: { action: "decline", content: null, _meta: null } });
    expect(answerCodexRequest("item/commandExecution/requestApproval")).toEqual({ result: { decision: "decline" } });
    expect(answerCodexRequest("item/fileChange/requestApproval")).toEqual({ result: { decision: "decline" } });
    expect(answerCodexRequest("item/permissions/requestApproval")).toEqual({ result: { permissions: {}, scope: "turn" } });
    expect(answerCodexRequest("execCommandApproval")).toMatchObject({ result: { decision: { denied: {} } } });
    for (const method of ["item/tool/requestUserInput", "currentTime/read", "attestation/generate", "account/chatgptAuthTokens/refresh"]) {
      expect(answerCodexRequest(method)).toEqual({ error: { code: -32601, message: "unsupported" } });
    }
  });
});

describe("Codex：线程配置、服务名、功能清单、环境", () => {
  const configResult = {
    config: {
      model: "x",
      web_search: null,
      tool_output_token_limit: null,
      mcp_servers: { screenmemo: { url: "http://x", enabled: false }, other: { command: "y" }, "dotted.name": { command: "z" } },
    },
    origins: {},
  };

  it("config/read：用户配的服务名、认识的键；格式不对就当没有", () => {
    const info = codexConfigInfo(configResult);
    expect(info.servers).toEqual(["screenmemo", "other", "dotted.name"]);
    expect(info.keys.has("web_search")).toBe(true);
    expect(codexConfigInfo({})).toEqual({ servers: [], keys: new Set() });
    expect(codexConfigInfo({ config: { mcp_servers: [1] } }).servers).toEqual([]);
    expect(codexConfigInfo(null).servers).toEqual([]);
  });

  it("服务名：用户已有 screenmemo（url 型）时用 screenmemo_local；被占了就 _2、_3", () => {
    expect(pickServerName(["screenmemo", "other"])).toBe("screenmemo_local");
    expect(pickServerName(["screenmemo_local"])).toBe("screenmemo_local_2");
    expect(pickServerName(["screenmemo_local", "screenmemo_local_2"])).toBe("screenmemo_local_3");
  });

  it("用户的每台服务都 {enabled:false}，我们的令牌只按名字转发；关联网搜索、放宽结果上限", () => {
    const info = codexConfigInfo(configResult);
    const ours = { name: pickServerName(info.servers), command: "C:\\Program Files\\node.exe", args: ["C:\\app dir\\server.js"], toolTimeoutMs: 280_000 };
    const config = codexThreadConfig({ userServers: info.servers, ours, knownKeys: info.keys }) as any;
    expect(config.mcp_servers.screenmemo).toEqual({ enabled: false });
    expect(config.mcp_servers.other).toEqual({ enabled: false });
    // 带点的名字是嵌套对象里的一个键，不是路径
    expect(config.mcp_servers["dotted.name"]).toEqual({ enabled: false });
    expect(config.mcp_servers.screenmemo_local).toEqual({
      command: "C:\\Program Files\\node.exe",
      args: ["C:\\app dir\\server.js"],
      env: { SCREENMEMO_BRIDGE_CLIENT: "codex" },
      env_vars: ["SCREENMEMO_BRIDGE", "SCREENMEMO_BRIDGE_TOKEN"],
      startup_timeout_sec: 20,
      tool_timeout_sec: 310,
      enabled: true,
    });
    expect(config.web_search).toBe("disabled");
    expect(config.tool_output_token_limit).toBe(60_000);
  });

  it("这一轮有不是只读的工具：我们的服务 default_tools_approval_mode approve（不然 approvalPolicy never 下 Codex 直接拒掉）；只读的一轮不加", () => {
    const ours = { name: "screenmemo_local", command: "node", args: ["server.js"], toolTimeoutMs: 280_000 };
    const withAction = codexThreadConfig({ userServers: ["other"], ours: { ...ours, actionTools: true }, knownKeys: new Set() }) as any;
    expect(withAction.mcp_servers.screenmemo_local.default_tools_approval_mode).toBe("approve");
    // 只放行我们这一台，用户的服务照样关着
    expect(withAction.mcp_servers.other).toEqual({ enabled: false });
    const readOnly = codexThreadConfig({ userServers: [], ours: { ...ours, actionTools: false }, knownKeys: new Set() }) as any;
    expect(Object.hasOwn(readOnly.mcp_servers.screenmemo_local, "default_tools_approval_mode")).toBe(false);
  });

  it("不带工具（结构化、对话压缩）：只关用户的服务；Codex 不认识的键不加；没有服务时不写 mcp_servers", () => {
    const config = codexThreadConfig({ userServers: ["a"], knownKeys: new Set() }) as any;
    expect(config).toEqual({ mcp_servers: { a: { enabled: false } } });
    expect(codexThreadConfig({ userServers: [], knownKeys: new Set(["web_search"]) })).toEqual({ web_search: "disabled" });
    const proto = codexThreadConfig({ userServers: ["__proto__"], knownKeys: new Set() }) as any;
    expect(Object.hasOwn(proto.mcp_servers, "__proto__")).toBe(true);
    expect(JSON.stringify(proto)).toBe('{"mcp_servers":{"__proto__":{"enabled":false}}}');
  });

  const FEATURES = [
    "Active code page: 65001",
    "apps                                     stable             true",
    "browser_use                              stable             true",
    "computer_use                             stable             true",
    "goals                                    stable             true",
    "guardianv2.thread_context                removed            false",
    "hooks                                    stable             true",
    "image_generation                         stable             true",
    "memories                                 removed            false",
    "multi_agent                              stable             true",
    "plugins                                  stable             true",
    "shell_tool                               stable             true",
    "skill_search                             stable             true",
    "tool_suggest                             stable             true",
    "unified_exec                             stable             true",
    "view_image                               stable             true",
    "code_mode                                under development  false",
  ].join("\r\n");

  it("features list：名字、阶段（可带空格）、开关；对不上的行跳过", () => {
    const features = parseFeatureList(FEATURES);
    expect(features.get("code_mode")).toEqual({ stage: "under development", enabled: false });
    expect(features.get("guardianv2.thread_context")).toEqual({ stage: "removed", enabled: false });
    expect(features.has("Active")).toBe(false);
  });

  it("--disable 只传清单里有、没被移除的；拿不到清单时只传一直都有的六个", () => {
    const flags = codexDisableFlags(parseFeatureList(FEATURES));
    const names = flags.filter((_, i) => i % 2 === 1);
    expect(flags.filter((_, i) => i % 2 === 0).every((f) => f === "--disable")).toBe(true);
    expect(names).toEqual(expect.arrayContaining(["plugins", "apps", "hooks", "shell_tool", "unified_exec", "view_image", "image_generation", "goals", "skill_search", "tool_suggest"]));
    expect(names).not.toContain("memories");
    expect(names).not.toContain("sleep_tool");
    expect(codexDisableFlags(null)).toEqual(CODEX_DISABLE_FEATURES.flatMap((name) => ["--disable", name]));
  });

  it("app-server 的环境：继承来的桥接变量去掉，带工具时给这一轮的", () => {
    const base = { PATH: "p", SCREENMEMO_BRIDGE: "old", SCREENMEMO_BRIDGE_TOKEN: "old-token", OTHER: "1" };
    expect(codexSpawnEnv(base, { path: "q" })).toEqual({ PATH: "q", OTHER: "1" });
    expect(codexSpawnEnv(base, { bridgeEnv: { SCREENMEMO_BRIDGE: "a", SCREENMEMO_BRIDGE_TOKEN: "t" } })).toEqual({ PATH: "p", OTHER: "1", SCREENMEMO_BRIDGE: "a", SCREENMEMO_BRIDGE_TOKEN: "t" });
  });
});

/* ---------------- Claude Code ---------------- */

function runClaude(name: string, tools = true) {
  const parser = new ClaudeChatParser({ tools });
  const events: CliEvent[] = [];
  const inits: unknown[] = [];
  for (const line of lines(name)) {
    const step = parser.push(line);
    events.push(...step.events);
    if (step.init) inits.push(step.init);
  }
  return { parser, events, inits };
}

describe("Claude Code：stream-json → 事件", () => {
  it("A（实测 connected）：init 报工具就绪；工具前后的文字是两段（c1 / c2）；tool_use 和 assistant 行不出事件", () => {
    const { events: all, inits, parser } = runClaude("claude-A-connected.jsonl");
    // 每次请求的输入（requests）另有测试，这里只看文字和状态
    const events = all.filter((e) => e.type !== "requests");
    expect(inits).toEqual([{ ok: true }]);
    expect(events[0]).toEqual({ type: "tools", state: "ready" });
    expect(events.slice(1)).toEqual([
      { type: "delta", id: "c1", text: "Searching." },
      { type: "delta", id: "c2", text: "MOCK-FINAL: frames 42 and 43 found; image received." },
    ]);
    expect(parser.sawResult).toBe(true);
    expect(parser.error).toBeUndefined();
    expect(parser.usage).toMatchObject({ outputTokens: 51, costKind: "reported" });
  });

  it("报出输出里 tool_use 块的 id（cli.ts 等它出现再把工具桥的调用交给界面）", () => {
    const parser = new ClaudeChatParser({ tools: true });
    const ids = lines("claude-A-connected.jsonl").flatMap((line) => parser.push(line).toolUses ?? []);
    // 每个调用块在 content_block_start 和 assistant 行里各出现一次
    expect([...new Set(ids)]).toEqual(["toolu_probe_lookup_01", "toolu_probe_image_02"]);
    const codex = new CodexChatParser();
    codex.serverName = "smemo_probe";
    const codexIds = lines("codex-mcp-turn.jsonl").flatMap((line) => {
      const route = routeCodexLine(JSON.parse(line));
      return route.kind === "notification" ? codex.notification(route.method, route.params).toolUses ?? [] : [];
    });
    expect(codexIds).toEqual(["exec-34ed7683-84b1-44db-8a87-edef3e603e70", "exec-95d1bc2c-a929-41ea-b97d-66e3205d79a5"]);
  });

  it("user 行（带两遍 base64 的工具结果回显）不做 JSON.parse", () => {
    const parse = vi.spyOn(JSON, "parse");
    runClaude("claude-A-connected.jsonl");
    expect(lines("claude-A-connected.jsonl").filter((line) => line.startsWith('{"type":"user"'))).toHaveLength(2);
    expect(parse.mock.calls.some(([text]) => typeof text === "string" && text.startsWith('{"type":"user"'))).toBe(false);
    expect(parse.mock.calls.length).toBeGreaterThan(20);
  });

  it("init 里 pending（实测：没登录的真 CLI，等不到服务）→ 启动超时；没有工具就绪事件", () => {
    const { events, inits } = runClaude("claude-real-pending.jsonl");
    expect(inits).toEqual([{ ok: false, reason: "mcp_start_timeout", message: "pending" }]);
    expect(events.some((e) => e.type === "tools")).toBe(false);
  });

  it("F：另一台服务坏了不影响我们的；我们的 failed / 缺席 / connected 但没有工具 → 启动失败", () => {
    expect(runClaude("claude-F-broken.jsonl").inits).toEqual([{ ok: true }]);
    expect(claudeInitStatus({ mcp_servers: [{ name: "screenmemo", status: "failed" }], tools: [] })).toEqual({ ok: false, reason: "mcp_start_failed", message: "failed" });
    expect(claudeInitStatus({ mcp_servers: [], tools: [] })).toEqual({ ok: false, reason: "mcp_start_failed", message: "absent" });
    expect(claudeInitStatus({ mcp_servers: [{ name: "screenmemo", status: "connected" }], tools: ["Read"] })).toMatchObject({ ok: false, reason: "mcp_start_failed" });
  });

  it("G：error_max_turns → max_turns 代码", () => {
    const { parser } = runClaude("claude-G-maxturns.jsonl");
    expect(parser.errorCode).toBe("max_turns");
    expect(parser.error).toBe("CLI 轮次用尽（图片较多时可调大轮次上限）");
  });

  it("B：用户的权限规则拦下了我们的工具 → 记个数，回答照常", () => {
    const { parser, events } = runClaude("claude-B-denials.jsonl");
    expect(parser.deniedCalls).toBe(2);
    expect(parser.error).toBeUndefined();
    // 没有逐字增量（这份输出没开 --include-partial-messages）：每条 assistant 文字一段
    expect(events.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["m:msg_probe_2:1", "Searching."],
      ["m:msg_probe_4:2", "MOCK-FINAL: frames 42 and 43 found; image received."],
    ]);
  });

  /** 一串行喂给带工具的解析器，收齐事件 */
  const feed = (rows: unknown[]) => {
    const parser = new ClaudeChatParser({ tools: true });
    return rows.flatMap((row) => parser.push(JSON.stringify(row)).events);
  };
  const INIT = { type: "system", subtype: "init", tools: ["mcp__screenmemo__search_segments"], mcp_servers: [{ name: "screenmemo", status: "connected" }] };
  const stream = (event: unknown) => ({ type: "stream_event", event });
  const toolUse = { type: "tool_use", id: "toolu_1", name: "mcp__screenmemo__search_segments", input: {} };

  it("工具之后那次请求改用了非流式（只有 assistant 行、没有增量）：它的文字照样出，是新的一段", () => {
    const events = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先查一下。" } }),
      { type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "我先查一下。" }] } },
      stream({ type: "content_block_start", index: 1, content_block: toolUse }),
      { type: "assistant", message: { id: "msg_1", content: [toolUse] } },
      // Claude Code 流式失败、这一次改用非流式：msg_2 只有 assistant 行
      { type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "最终回答：你昨天在写报告。" }] } },
      { type: "result", subtype: "success", is_error: false, result: "最终回答：你昨天在写报告。" },
    ]);
    expect(events.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["c1", "我先查一下。"],
      ["m:msg_2:1", "最终回答：你昨天在写报告。"],
    ]);
  });

  it("调用了工具、之后一个字都没收到（最终回答那次请求的文字没出来）：用 result 兜底；流式出过的不重复", () => {
    const missing = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先查一下。" } }),
      stream({ type: "content_block_start", index: 1, content_block: toolUse }),
      { type: "result", subtype: "success", is_error: false, result: "最终回答：在写报告。" },
    ]);
    expect(missing.filter((e) => e.type === "delta").map((e: any) => [e.id, e.text])).toEqual([
      ["c1", "我先查一下。"],
      ["r", "最终回答：在写报告。"],
    ]);
    // 最终回答流式出过：result 不再出一遍
    const streamed = feed([
      INIT,
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_start", index: 0, content_block: toolUse }),
      stream({ type: "message_start", message: { id: "msg_2" } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "答案" } }),
      { type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "答案" }] } },
      { type: "result", subtype: "success", is_error: false, result: "答案" },
    ]);
    expect(streamed.filter((e) => e.type === "delta").map((e: any) => e.text)).toEqual(["答案"]);
  });

  it("未登录 → not_logged_in；其它失败原样", () => {
    expect(claudeResultError({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" })).toMatchObject({ code: "not_logged_in" });
    expect(claudeResultError({ type: "result", subtype: "error_during_execution", is_error: true })).toEqual({ message: "CLI 返回失败（error_during_execution）" });
    expect(claudeResultError({ type: "result", subtype: "success", is_error: false, result: "ok" })).toBeUndefined();
  });

  it("不带工具：和以前一样——文字不分段、不是 JSON 的行原样当文字、init 不判定、没有增量时用 result", () => {
    const parser = new ClaudeChatParser({ tools: false });
    expect(parser.push('{"type":"system","subtype":"init","mcp_servers":[]}')).toEqual({ events: [] });
    expect(parser.push("plain text")).toEqual({ events: [{ type: "delta", text: "plain text\n" }] });
    expect(parser.push('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}').events).toEqual([{ type: "delta", text: "x" }]);
    const quiet = new ClaudeChatParser({ tools: false });
    expect(quiet.push('{"type":"result","subtype":"success","is_error":false,"result":"only result"}').events).toEqual([{ type: "delta", text: "only result" }]);
    // 带工具时不是 JSON 的行丢掉（不能在工具就绪之前冒出文字）
    expect(new ClaudeChatParser({ tools: true }).push("Active code page: 65001")).toEqual({ events: [] });
  });
});

describe("每次模型请求的输入（requests 事件，「模型上下文」用）", () => {
  const requestEvents = (events: CliEvent[]) =>
    events.filter((e): e is Extract<CliEvent, { type: "requests" }> => e.type === "requests").map((e) => e.stats);

  it("Codex：每条 tokenUsage 通知一个 requests 事件（累计值）：次数 1→4、第一次和最近一次的输入、modelContextWindow", () => {
    const { events, parser } = runCodex("codex-mcp-turn.jsonl", "smemo_probe");
    const stats = requestEvents(events);
    expect(stats.map((s) => s.count)).toEqual([1, 2, 3, 4]);
    expect(stats.at(-1)).toEqual({ count: 4, firstInput: 19729, lastInput: 20187, contextWindow: 828400 });
    expect(stats[0]).toEqual({ count: 1, firstInput: 19729, lastInput: 19729, contextWindow: 828400 });
    expect(parser.requests).toEqual(stats.at(-1));
    // 用量（费用管线）照旧：合计、最近一次
    expect(parser.usageTotal).toMatchObject({ inputTokens: 79989 });
  });

  it("Codex：没有 last.inputTokens 也没有窗口的通知不出事件；只有窗口的只更新窗口", () => {
    const parser = new CodexChatParser();
    expect(parser.notification("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 5 } } }).events).toEqual([]);
    expect(parser.notification("thread/tokenUsage/updated", { tokenUsage: { modelContextWindow: 1000 } }).events).toEqual([
      { type: "requests", stats: { count: 0, firstInput: null, lastInput: null, contextWindow: 1000 } },
    ]);
  });

  it("Claude（实测 A）：每个 message_start 一个 requests 事件，输入 = input + cache_creation + cache_read；result 的 modelUsage 带来窗口", () => {
    const { events } = runClaude("claude-A-connected.jsonl");
    const stats = requestEvents(events);
    expect(stats.map((s) => s.count)).toEqual([1, 2, 3, 3]);
    expect(stats.at(-1)).toEqual({ count: 3, firstInput: 321, lastInput: 321, contextWindow: 1_000_000 });
    const parser = new ClaudeChatParser({ tools: true });
    const stream = (event: unknown) => JSON.stringify({ type: "stream_event", event });
    expect(parser.push(stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000 } } })).events).toEqual([
      { type: "requests", stats: { count: 1, firstInput: 2103, lastInput: 2103, contextWindow: null } },
    ]);
    // 没带 usage 的 message_start 不算
    expect(parser.push(stream({ type: "message_start", message: { id: "m2" } })).events).toEqual([]);
  });

  it("Claude 没有 message_start（最少参数重试，没有逐字增量）：按 assistant 行的 message.usage 记，同一条消息的几行只算一次", () => {
    const parser = new ClaudeChatParser({ tools: false });
    const line = (id: string, content: unknown[]) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: 50, cache_read_input_tokens: 10 }, content } });
    const first = parser.push(line("a1", [{ type: "text", text: "先查" }])).events;
    expect(first[0]).toEqual({ type: "requests", stats: { count: 1, firstInput: 60, lastInput: 60, contextWindow: null } });
    expect(first[1]).toMatchObject({ type: "delta", text: "先查" });
    expect(parser.push(line("a1", [{ type: "tool_use", id: "t1" }])).events.filter((e) => e.type === "requests")).toEqual([]);
    expect(parser.push(line("a2", [{ type: "text", text: "答" }])).events[0]).toEqual({
      type: "requests",
      stats: { count: 2, firstInput: 60, lastInput: 60, contextWindow: null },
    });
  });

  it("出错的一轮（error_max_turns）：之前的 requests 事件照样已经发出；失败的 result 也带来窗口", () => {
    const parser = new ClaudeChatParser({ tools: true });
    const stream = (event: unknown) => JSON.stringify({ type: "stream_event", event });
    const events: CliEvent[] = [];
    events.push(...parser.push(stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 7 } } })).events);
    events.push(...parser.push(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, modelUsage: { m: { contextWindow: 200_000 } } })).events);
    expect(parser.errorCode).toBe("max_turns");
    expect(requestEvents(events)).toEqual([
      { count: 1, firstInput: 7, lastInput: 7, contextWindow: null },
      { count: 1, firstInput: 7, lastInput: 7, contextWindow: 200_000 },
    ]);
  });
});

describe("Claude Code：参数、mcp.json、环境", () => {
  /** 可变参数（--tools / --mcp-config / --allowedTools）后面紧跟的必须是另一个参数 */
  const variadicFollowedByFlag = (argv: string[]) =>
    ["--tools", "--mcp-config", "--allowedTools"].every((flag) => {
      const i = argv.indexOf(flag);
      return i < 0 || (argv[i + 2] ?? "--end").startsWith("--");
    });

  it("带工具：§2.2 的全部参数；MCP 配置是文件，不内联 JSON，没有 -c", () => {
    const argv = claudeToolArgv({ mcpConfigPath: "C:\\数据 dir\\runs\\r1\\mcp.json", systemPromptFile: "C:\\数据 dir\\runs\\r1\\system.md", images: 2, model: " m1 ", effort: "high" });
    expect(argv).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--no-session-persistence",
      "--permission-mode", "default",
      "--settings", '{"disableAllHooks":true}',
      "--tools", "Read",
      "--strict-mcp-config",
      "--mcp-config", "C:\\数据 dir\\runs\\r1\\mcp.json",
      "--allowedTools", "mcp__screenmemo",
      "--system-prompt-file", "C:\\数据 dir\\runs\\r1\\system.md",
      "--max-turns", "26",
      "--model", "m1",
      "--effort", "high",
    ]);
    expect(variadicFollowedByFlag(argv)).toBe(true);
    expect(argv.some((arg) => arg.includes("mcpServers"))).toBe(false);
    expect(argv).not.toContain("-c");
    const plain = claudeToolArgv({ mcpConfigPath: "x.json", images: 0 });
    expect(plain[plain.indexOf("--tools") + 1]).toBe("");
    expect(plain).not.toContain("--system-prompt-file");
    expect(plain[plain.indexOf("--max-turns") + 1]).toBe("24");
    expect(variadicFollowedByFlag(plain)).toBe(true);
  });

  it("不带工具：同样的锁定，空的 MCP 配置也是文件；最少参数只留必需的", () => {
    const full = claudeChatArgv({ minimal: false, images: 0, mcpConfigPath: "e.json", model: "", effort: "" });
    expect(full).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence", "--permission-mode", "default", "--settings", '{"disableAllHooks":true}', "--tools", "", "--strict-mcp-config", "--mcp-config", "e.json", "--max-turns", "2"]);
    expect(claudeChatArgv({ minimal: true, images: 1, mcpConfigPath: "e.json" })).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--tools", "Read", "--strict-mcp-config", "--mcp-config", "e.json"]);
    expect(variadicFollowedByFlag(full)).toBe(true);
  });

  it("mcp.json：只有 screenmemo（stdio、alwaysLoad），没有令牌和端点地址", () => {
    const text = claudeMcpConfig("C:\\node.exe", ["C:\\a b\\server.js"]);
    expect(JSON.parse(text)).toEqual({
      mcpServers: { screenmemo: { type: "stdio", command: "C:\\node.exe", args: ["C:\\a b\\server.js"], env: { SCREENMEMO_BRIDGE_CLIENT: "claude" }, alwaysLoad: true } },
    });
    expect(text).not.toMatch(/TOKEN|pipe/i);
  });

  it("环境：会话标记总是去掉；从 Claude Code 会话里启动时，会话专用的变量和宿主的代理地址也去掉，用户配置留着", () => {
    const fromSession = claudeSpawnEnv({
      PATH: "p",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk",
      CLAUDE_CODE_SESSION_ID: "s",
      CLAUDE_CODE_SIMPLE: "1",
      CLAUDE_CODE_MESSAGING_TOKEN: "m",
      CLAUDE_AGENT_SDK_VERSION: "1",
      CLAUDE_PID: "2",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9/host-proxy",
      ANTHROPIC_API_KEY: "k",
      CLAUDE_CONFIG_DIR: "c",
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      MCP_SERVER_CONNECTION_BATCH_SIZE: "3",
      SCREENMEMO_BRIDGE_TOKEN: "inherited",
    });
    expect(fromSession).toEqual({ PATH: "p", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: "c", CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe" });
    const normal = claudeSpawnEnv({ PATH: "p", ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_PROJECT_DIR: "x" }, { path: "q" });
    expect(normal).toEqual({ PATH: "q", ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_BEDROCK: "1" });
  });

  it("带工具时加上 MCP 同步连接、超时、不延迟加载工具、结果上限和这一轮的端点", () => {
    const env = claudeSpawnEnv({ PATH: "p" }, { bridgeEnv: { SCREENMEMO_BRIDGE: "\\\\.\\pipe\\x", SCREENMEMO_BRIDGE_TOKEN: "t" }, toolTimeoutMs: 280_000 });
    expect(env).toEqual({
      PATH: "p",
      MCP_CONNECTION_NONBLOCKING: "0",
      MCP_CONNECT_TIMEOUT_MS: "20000",
      MCP_TIMEOUT: "20000",
      MCP_TOOL_TIMEOUT: "310000",
      ENABLE_TOOL_SEARCH: "false",
      MAX_MCP_OUTPUT_TOKENS: "60000",
      SCREENMEMO_BRIDGE: "\\\\.\\pipe\\x",
      SCREENMEMO_BRIDGE_TOKEN: "t",
    });
  });
});
