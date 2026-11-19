/**
 * 「模型上下文」的抓取走完整的 AI SDK 流程（buildChatAgent → ScreenMemoChatTransport → UI 消息）：
 * - 零行为变化（F23）：API 轮次带不带 recorder，toUIMessageStream 逐块相同；CLI 轮次 cli_run 的参数、回给 CLI 的结果相同；
 * - API 的清单：说明 = buildInstructions 的原文，工具个数 = 给模型的工具数，结果里有那次调用；服务商报告的每步输入记进 *Reported；
 *   messageMetadata 每步多发一个 message-metadata，客户端合并出来的就是最后一份快照；
 * - CLI 分支不挂 onStepStart；CLI 的清单由 cliModel 记，code mode 的调用 id 认出来；cliToolSpecs 和真实 startStream 交给 CLI 的逐项相同（F20b）；
 * - 「下一轮（预计）」（previewChatContext）：不执行工具、不发请求，按路径量。
 * 假的数据层、假的模型（MockLanguageModelV4）和假的 CLI 事件，不调任何模型。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Script = (channel: { onmessage?: (e: unknown) => void }, args: any) => Promise<void>;

const host = vi.hoisted(() => ({
  provider: "openai-compatible",
  configured: true,
  invoke: [] as { cmd: string; args: Record<string, any> }[],
  script: null as null | Script,
  toolResults: new Map<string, any>(),
  apiModel: null as unknown,
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    switch (cmd) {
      case "cli_run":
        await host.script?.(args.onEvent, args.args);
        return null;
      case "cli_tool_result":
        host.toolResults.set(args.callId, args.result);
        return { accepted: true };
      default:
        return null;
    }
  }),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

vi.mock("../i18n", () => ({
  currentLang: () => "zh",
  t: (s: string) => s,
  tf: (s: string, vars: Record<string, unknown>) => s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)),
}));

vi.mock("./provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("./provider")>();
  return {
    ...real,
    resolveContext: () =>
      host.configured
        ? {
            entry: { id: "svc", name: "svc", provider: host.provider, baseUrl: host.provider.endsWith("-cli") ? "C:/fake/codex.cmd" : "http://x", models: undefined },
            model: host.provider.endsWith("-cli") ? "" : "fake-model",
            inputPricePerMillion: 0,
            outputPricePerMillion: 0,
          }
        : null,
    isCliProviderType: (provider: string) => provider === "claude-cli" || provider === "codex-cli",
    isContextConfigured: () => true,
    buildModel: () => host.apiModel,
  };
});

import { readUIMessageStream, type UIMessage } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { ScreenMemoChatTransport, TURN_TIME_TAG, buildChatAgent, chatAgentParts, formatTurnTime, previewChatContext } from "./agent";
import { ContextRecorder, type RecorderInit } from "./contextRecorder";
import { READ_ONLY_TOOLS, cliToolSpecs } from "./cliTools";
import { isContextManifest, parseToolCatalog, textHash, type ContextText } from "./contextManifest";
import { tokensOfBytes, utf8Bytes } from "./tokenEstimate";
import type { AiSettings } from "./provider";

const SETTINGS = { providers: [], contexts: {} } as unknown as AiSettings;
const OPTS = { appName: (id: string | null) => id ?? "?", onFrames: () => {} };
const tok = (text: string) => tokensOfBytes(utf8Bytes(text));
const user = (id: string, text: string, sentAt?: number) => ({ id, role: "user" as const, parts: [{ type: "text", text }], ...(sentAt ? { metadata: { sentAt } } : {}) });
const API_INIT: RecorderInit = { path: "api", cliKind: null, protocol: "openai-compatible", capTokens: 100_000, windowTokens: 120_000, windowSource: "declared" };
const CLI_INIT: RecorderInit = { path: "cli", cliKind: "codex", protocol: "cli", capTokens: 226_666, windowTokens: 272_000, windowSource: "fallback" };

const usage = (input: number) => ({ inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } });
const TODOS = { items: [{ text: "先查动态", status: "pending" }] };

/** 第 1 步调的工具：current_time（不碰数据层；update_todos 已经不给模型了） */
const NOW_INPUT = {};

/** 两步的 API 轮次：第 1 步调 current_time，第 2 步写回答 */
function twoStepModel() {
  let calls = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      calls += 1;
      const parts =
        calls === 1
          ? [
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: "call_1", toolName: "current_time", input: JSON.stringify(NOW_INPUT) },
              { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: usage(120) },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "计划好了" },
              { type: "text-end", id: "t" },
              { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: usage(180) },
            ];
      return { stream: convertArrayToReadableStream<any>(parts) };
    },
  });
}

async function collect(stream: ReadableStream<any>) {
  const chunks: any[] = [];
  let last: UIMessage | undefined;
  const [mine, theirs] = stream.tee();
  const reading = (async () => {
    const reader = theirs.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  })();
  for await (const message of readUIMessageStream({ stream: mine })) last = message;
  await reading;
  return { chunks, message: last! };
}

/** 耗时字段（duration_ms）和 current_time 的结果每次不一样，比较前抹掉 */
const normalize = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/"duration_ms":\d+/g, '"duration_ms":0')
      .replace(/"now_local":"[^"]*"/g, '"now_local":""'),
  );

/** 同 Ai.tsx 的 messageMetadata：finish-step 记服务商报告的输入；清单变了（rev 变大）才多发一个 message-metadata */
function metadataWith(recorder: ContextRecorder) {
  let sentRev = -1;
  const withContext = (out: Record<string, unknown> | undefined, always = false) => {
    if (!always && recorder.rev === sentRev) return out;
    const context = recorder.snapshot();
    if (!context) return out;
    sentRev = recorder.rev;
    return { ...(out ?? {}), context };
  };
  return ({ part }: any) => {
    if (part.type === "start") return withContext({ startedAt: 1 });
    if (part.type === "finish-step") {
      recorder.stepUsage(part.usage?.inputTokens);
      return withContext(undefined);
    }
    if (part.type === "finish") return withContext({ finishedAt: 2 }, true);
    return withContext(undefined);
  };
}

beforeEach(() => {
  host.provider = "openai-compatible";
  host.configured = true;
  host.invoke.length = 0;
  host.toolResults.clear();
  host.script = null;
  host.apiModel = null;
});

describe("API 轮次：onStepStart", () => {
  it("带不带 recorder，toUIMessageStream 逐块相同（零行为变化）；清单：说明、工具个数、这一轮的结果、两次请求", async () => {
    const run = async (recorder?: ContextRecorder) => {
      host.apiModel = twoStepModel();
      const agent = buildChatAgent(SETTINGS, { ...OPTS, recorder });
      recorder?.begin(API_INIT);
      const transport = new ScreenMemoChatTransport({ agent } as any);
      const stream = await transport.sendMessages({ chatId: "c", trigger: "submit-message", messageId: undefined, abortSignal: undefined, messages: [user("u1", "帮我列个计划")] } as any);
      return { ...(await collect(stream)), agent: agent as any };
    };
    const plain = await run();
    const texts: ContextText[] = [];
    const recorder = new ContextRecorder((text) => texts.push(text));
    const recorded = await run(recorder);
    expect(normalize(recorded.chunks)).toEqual(normalize(plain.chunks));
    expect(recorder.errors).toBe(0);

    const s = recorder.snapshot()!;
    const instructions = String(recorded.agent.settings.instructions);
    expect(s.system).toEqual({ tokens: tok(instructions), text: { hash: textHash("system", instructions), truncated: false } });
    expect(texts.find((t) => t.kind === "system")?.body).toBe(instructions);
    // 工具个数 = 给模型的工具数（update_todos 只为旧对话留着定义，不给模型、不算）
    const offered: string[] = recorded.agent.settings.activeTools;
    expect(offered).not.toContain("update_todos");
    expect(s.tools.count).toBe(offered.length);
    expect(parseToolCatalog(texts.find((t) => t.kind === "tools")!.body)?.map((e) => e.name)).toEqual(offered);
    expect(Object.keys(s.results.calls)).toEqual(["call_1"]);
    expect(s.requests.count).toBe(2);
    expect(s.requests.last).toBeGreaterThan(s.requests.first);
    expect(s.results.own).toBe(tok(JSON.stringify(NOW_INPUT)));
    // 最新一条用户消息没有 sentAt：transport 按现在补上 <turn_time>
    expect(s.user.text).toBe(tok("帮我列个计划"));
    expect(s.user.time).toBeGreaterThan(0);
    expect(s.path).toBe("api");
  });

  it("messageMetadata 每步多发一个 message-metadata：客户端合并出来的就是最后一份快照，带服务商报告的第一步 / 最后一步输入；消息内容不变", async () => {
    host.apiModel = twoStepModel();
    const plainAgent = buildChatAgent(SETTINGS, OPTS);
    const plain = await collect(
      await new ScreenMemoChatTransport({ agent: plainAgent } as any).sendMessages({ chatId: "c", trigger: "submit-message", messages: [user("u1", "帮我列个计划")] } as any),
    );
    host.apiModel = twoStepModel();
    const recorder = new ContextRecorder(() => {});
    const agent = buildChatAgent(SETTINGS, { ...OPTS, recorder });
    recorder.begin(API_INIT);
    const transport = new ScreenMemoChatTransport({ agent, messageMetadata: metadataWith(recorder) } as any);
    const { chunks, message } = await collect(await transport.sendMessages({ chatId: "c", trigger: "submit-message", messages: [user("u1", "帮我列个计划")] } as any));
    const metadataChunks = chunks.filter((c) => c.type === "message-metadata");
    expect(metadataChunks.length).toBeGreaterThanOrEqual(2);
    const context = (message.metadata as any).context;
    expect(isContextManifest(context)).toBe(true);
    expect(context).toEqual(recorder.snapshot());
    expect(context.requests).toMatchObject({ count: 2, firstReported: 120, lastReported: 180 });
    // 去掉 message-metadata 块之后，消息的 parts 和不带 recorder 的完全相同
    expect(normalize(message.parts)).toEqual(normalize(plain.message.parts));
    expect(normalize(chunks.filter((c) => c.type !== "message-metadata").map(({ messageMetadata: _m, ...rest }: any) => rest))).toEqual(
      normalize(plain.chunks.map(({ messageMetadata: _m, ...rest }: any) => rest)),
    );
  });

  it("只在 API 分支挂 onStepStart；CLI 分支不挂（SDK 那一层的历史工具结果 CLI 并没有收到）", () => {
    const recorder = new ContextRecorder(() => {});
    expect(typeof (buildChatAgent(SETTINGS, { ...OPTS, recorder }) as any).settings.onStepStart).toBe("function");
    expect((buildChatAgent(SETTINGS, OPTS) as any).settings.onStepStart).toBeUndefined();
    host.provider = "codex-cli";
    expect((buildChatAgent(SETTINGS, { ...OPTS, recorder }) as any).settings.onStepStart).toBeUndefined();
  });

  it("chatAgentParts 和 buildChatAgent 用的是同一份说明、工具和工具名；没配置模型时 null", () => {
    const parts = chatAgentParts(SETTINGS, OPTS)!;
    const agent = buildChatAgent(SETTINGS, OPTS) as any;
    expect(parts.instructions).toBe(agent.settings.instructions);
    expect(Object.keys(parts.tools)).toEqual(Object.keys(agent.tools));
    expect(parts.activeTools).toEqual(agent.settings.activeTools);
    host.configured = false;
    expect(chatAgentParts(SETTINGS, OPTS)).toBeNull();
    expect(() => buildChatAgent(SETTINGS, OPTS)).toThrow("尚未配置 AI 提供商");
  });
});

/** 等到渲染端把这次调用的结果回给主进程 */
async function toolResult(callId: string) {
  for (let i = 0; i < 200 && !host.toolResults.has(callId); i += 1) await new Promise((r) => setTimeout(r, 0));
  return host.toolResults.get(callId);
}

describe("CLI 轮次：cliModel 记", () => {
  const CALL = "exec-34ed7683-84b1-44db-8a87-edef3e603e70";
  const script: Script = async (ch) => {
    ch.onmessage?.({ type: "tools", state: "ready" });
    ch.onmessage?.({ type: "requests", stats: { count: 1, firstInput: 20_000, lastInput: 20_000, contextWindow: 828_400 } });
    ch.onmessage?.({ type: "tool-call", callId: CALL, name: "current_time", input: {} });
    await toolResult(CALL);
    ch.onmessage?.({ type: "requests", stats: { count: 2, firstInput: 20_000, lastInput: 20_400, contextWindow: 828_400 } });
    ch.onmessage?.({ type: "delta", id: "c2", text: "现在是下午" });
    ch.onmessage?.({ type: "done", ok: true });
  };

  it("带不带 recorder：cli_run 的参数、回给 CLI 的结果一样（F23）；清单按交给 CLI 的东西记，code mode 的 exec- 调用认出来；cliToolSpecs 和交给 CLI 的逐项相同（F20b）", async () => {
    host.provider = "codex-cli";
    const run = async (recorder?: ContextRecorder) => {
      host.invoke.length = 0;
      host.toolResults.clear();
      host.script = script;
      const agent = buildChatAgent(SETTINGS, { ...OPTS, recorder });
      recorder?.begin(CLI_INIT);
      const transport = new ScreenMemoChatTransport({ agent } as any);
      await collect(await transport.sendMessages({ chatId: "c", trigger: "submit-message", messages: [user("u1", "现在几点？", Date.now())] } as any));
      const { requestId: _r, ...args } = host.invoke.find((c) => c.cmd === "cli_run")!.args.args;
      const results = host.invoke.filter((c) => c.cmd === "cli_tool_result").map((c) => c.args.result);
      return { args, results };
    };
    const plain = await run();
    const recorder = new ContextRecorder(() => {});
    const recorded = await run(recorder);
    // 只有 <turn_time> 的分钟可能不同（两次发送之间跨了分钟）：抹掉再比
    const strip = (v: unknown) => JSON.parse(JSON.stringify(v).replace(new RegExp(`<${TURN_TIME_TAG}>[^<]*</${TURN_TIME_TAG}>`, "g"), ""));
    expect(strip(normalize(recorded))).toEqual(strip(normalize(plain)));
    expect(recorder.errors).toBe(0);

    const s = recorder.snapshot()!;
    expect(s.path).toBe("cli");
    expect(s.system.tokens).toBe(tok(recorded.args.system));
    expect(s.tools.count).toBe(recorded.args.tools.length);
    expect(s.tools.deferred).toBe(true);
    expect(Object.keys(s.results.calls)).toEqual([CALL]);
    expect(s.requests).toMatchObject({ count: 2, firstReported: 20_000, lastReported: 20_400 });
    expect(s.results.reported).toBe(400);
    expect(s.cliExtra).toEqual({ tokens: 20_000 - s.requests.first, basis: "measured", text: null });
    expect(s.windowTokens).toBe(828_400);
    expect(s.user.time).toBeGreaterThan(0);
    expect(s.history.textOnly).toBe(true);

    const parts = chatAgentParts(SETTINGS, OPTS)!;
    expect(await cliToolSpecs(parts.tools, parts.activeTools, READ_ONLY_TOOLS)).toEqual(recorded.args.tools);
  });
});

describe("下一轮（预计）：previewChatContext", () => {
  const history = () => [
    user("u1", "我上午做了什么？", new Date(2026, 10, 18, 9, 0).getTime()),
    {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "reasoning", text: "先列计划", state: "done" },
        { type: "tool-update_todos", toolCallId: "t1", state: "output-available", input: TODOS, output: { tool: "update_todos", count: 1, items: TODOS.items, duration_ms: 3 } },
        { type: "text", text: "上午在写代码" },
      ],
    },
    { id: "draft", role: "user", parts: [{ type: "text", text: "" }], metadata: { sentAt: new Date(2026, 10, 18, 10, 0).getTime() } },
  ];

  it("API：历史的工具结果按现在的规则重放、计进之前的对话；说明和工具目录的原文一起返回；只算一次请求；不执行工具", async () => {
    const preview = (await previewChatContext(SETTINGS, { ...OPTS, messages: history(), init: API_INIT, now: new Date(2026, 10, 18, 10, 0).getTime() }))!;
    const m = preview.manifest;
    expect(m.path).toBe("api");
    expect(m.history.groups).toHaveLength(1);
    expect(m.history.groups[0][3]).toBe(1);
    expect(m.history.groups[0][2]).toBeGreaterThan(0);
    // openai-compatible：推理在历史里会发
    expect(m.history.groups[0][1]).toBe(tokensOfBytes(utf8Bytes("先列计划") + utf8Bytes("上午在写代码")));
    expect(m.user.text).toBe(0);
    expect(m.user.time).toBeGreaterThan(0);
    expect(m.requests).toEqual({ count: 1, first: m.requests.first, last: m.requests.first, firstReported: null, lastReported: null });
    expect(preview.texts.map((t) => t.kind).sort()).toEqual(["system", "tools"]);
    expect(preview.texts.find((t) => t.kind === "system")?.hash).toBe(m.system.text?.hash);
    expect(m.capturedAt).toBe(new Date(2026, 10, 18, 10, 0).getTime());
    // 不执行工具、不发请求
    expect(host.invoke.map((c) => c.cmd)).not.toContain("cli_run");
  });

  it("CLI：只带文字（不碰工具结果），工具清单和真实发送同一个函数；CLI 自己加的借上一次实测；没有就是不知道", async () => {
    host.provider = "codex-cli";
    const preview = (await previewChatContext(SETTINGS, { ...OPTS, messages: history(), init: CLI_INIT, previousCliExtra: 9_000 }))!;
    const m = preview.manifest;
    expect(m.path).toBe("cli");
    expect(m.cliKind).toBe("codex");
    expect(m.history.textOnly).toBe(true);
    // 之前的对话按交给 CLI 的文字量：问题带它当时的 <turn_time>，回答只有文字（推理、工具结果不发），调用次数照记
    const asked = `用户：我上午做了什么？\n\n<${TURN_TIME_TAG}>${formatTurnTime(new Date(2026, 10, 18, 9, 0).getTime())}</${TURN_TIME_TAG}>`;
    expect(m.history.groups).toEqual([[tokensOfBytes(utf8Bytes(asked) + 2), tokensOfBytes(utf8Bytes("助手：上午在写代码") + 2), 0, 1, 0]]);
    expect(m.cliExtra).toEqual({ tokens: 9_000, basis: "previous", text: null });
    const parts = chatAgentParts(SETTINGS, OPTS)!;
    expect(m.tools.count).toBe((await cliToolSpecs(parts.tools, parts.activeTools, READ_ONLY_TOOLS)).length);
    const unknown = (await previewChatContext(SETTINGS, { ...OPTS, messages: history(), init: CLI_INIT }))!;
    expect(unknown.manifest.cliExtra).toEqual({ tokens: null, basis: "unknown", text: null });
    expect(host.invoke.map((c) => c.cmd)).not.toContain("cli_run");
  });

  it("没配置对话模型：null", async () => {
    host.configured = false;
    expect(await previewChatContext(SETTINGS, { ...OPTS, messages: history(), init: API_INIT })).toBeNull();
  });
});
