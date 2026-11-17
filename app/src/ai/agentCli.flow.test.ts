/**
 * 本机 CLI 模型（Claude Code）走完整的 AI SDK 流程（buildChatAgent → ScreenMemoChatTransport → UI 消息）：
 * - 工具桥来的调用在界面上是普通的 tool-<name> part（state output-available、providerExecuted、原始结果），
 *   证明 activeTools 里的工具名让 SDK 按我们的 zod 校验了这次调用；排除网站的帧不进 CLI 拿到的结果；
 * - 参数无效的调用：part 停在 output-error，SDK 不抛错；
 * - 工具没能启动：这一轮没有文字、不报错，finish-step 的 providerMetadata 写明 cliTools: "off" 和原因；
 * - 换成 API 模型接着聊：历史里的 CLI 工具步骤（normalizeProviderExecuted）变成普通的工具调用 + tool 消息，按 toModelOutput 重放。
 * 假的数据层和假的 CLI 事件，不调任何模型。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Script = (channel: { onmessage?: (e: unknown) => void }, args: any) => Promise<void>;

const host = vi.hoisted(() => ({
  provider: "claude-cli",
  excluded: new Set<number>(),
  frames: [] as Record<string, unknown>[],
  invoke: [] as { cmd: string; args: Record<string, any> }[],
  script: null as null | Script,
  toolResults: new Map<string, any>(),
  apiModel: null as unknown,
}));

vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, any> = {}) => {
    host.invoke.push({ cmd, args });
    const byIds = (ids: number[]) => host.frames.filter((fr) => ids.includes(fr.id as number));
    switch (cmd) {
      case "cli_run":
        // 主进程：事件陆续经 channel 回来，命令在这一轮结束时才返回
        await host.script?.(args.onEvent, args.args);
        return null;
      case "cli_tool_result":
        host.toolResults.set(args.callId, args.result);
        return { accepted: true };
      case "browser_settings":
        return { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };
      case "segment_browser_context":
        return { pages: [], searches: [], downloads: [], excludedFrameIds: (args.frameIds as number[]).filter((id) => host.excluded.has(id)) };
      case "frames_by_ids":
        return byIds(args.ids);
      case "search_frames":
        return host.frames;
      case "ai_frame_times":
        return byIds(args.ids).map((fr) => ({ id: fr.id, capturedAt: fr.capturedAt }));
      case "ai_deleted_frames":
        return { nonBrowser: [] };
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
    resolveContext: () => ({
      entry: { id: "cli", name: "cli", provider: host.provider, baseUrl: "C:/fake/claude.cmd", models: undefined },
      model: host.provider.endsWith("-cli") ? "" : "fake-model",
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
    }),
    isCliProviderType: (provider: string) => provider === "claude-cli" || provider === "codex-cli",
    isContextConfigured: () => true,
    buildModel: () => host.apiModel,
  };
});

import { readUIMessageStream, type UIMessage } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { ScreenMemoChatTransport, buildChatAgent, normalizeProviderExecuted } from "./agent";
import { clearScreeningCache, exclusionKey } from "./browserExclusion";
import type { AiSettings } from "./provider";
import type { FrameRow } from "../types";

const SETTINGS = { providers: [], contexts: {} } as unknown as AiSettings;
const T = (m: number) => new Date(2026, 10, 12, 14, m).getTime();
const frame = (id: number, ocr: string): FrameRow =>
  ({ id, capturedAt: T(id), absPath: `/f/${id}.webp`, appId: "chrome.exe", windowTitle: `w${id}`, ocrText: ocr, note: null, starred: false }) as FrameRow;
const POLICY = { enabled: true, skipIncognito: true, excludedDomains: ["bank.example"] };

let cached: FrameRow[] = [];
const user = (id: string, text: string) => ({ id, role: "user" as const, parts: [{ type: "text", text }] });

/** 等到渲染端把这次调用的结果回给主进程 */
async function toolResult(callId: string) {
  for (let i = 0; i < 200 && !host.toolResults.has(callId); i += 1) await new Promise((r) => setTimeout(r, 0));
  return host.toolResults.get(callId);
}

async function send(messages: unknown[]) {
  const agent = buildChatAgent(SETTINGS, { appName: (id) => id ?? "?", onFrames: (frames) => void cached.push(...frames) });
  const meta: { finishStep?: any; finish?: any } = {};
  // 同 Ai.tsx 的 messageMetadata：start / finish 写元数据，finish-step 的 providerMetadata.screenmemo 记下来写进 finish
  const transport = new ScreenMemoChatTransport({
    agent,
    messageMetadata: ({ part }: any) => {
      if (part.type === "start") return { providerType: host.provider };
      if (part.type === "finish-step") meta.finishStep = part.providerMetadata;
      if (part.type === "finish") {
        meta.finish = part.finishReason;
        return { providerType: host.provider, finishReason: String(part.finishReason ?? ""), ...(meta.finishStep?.screenmemo ?? {}) };
      }
      return undefined;
    },
  } as any);
  const stream = await transport.sendMessages({ chatId: "c", trigger: "submit-message", messageId: undefined, abortSignal: undefined, messages } as any);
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
  return { message: last!, meta, chunks, agent };
}

beforeEach(() => {
  host.provider = "claude-cli";
  host.excluded = new Set([2]);
  host.frames = [frame(1, "eigenvalues lecture"), frame(2, "account balance 4,812.33"), frame(3, "eigenvectors notes")];
  host.invoke.length = 0;
  host.toolResults.clear();
  host.script = null;
  cached = [];
  clearScreeningCache();
});

describe("Claude Code 经工具桥调用 ScreenMemo 的工具", () => {
  it("界面上是普通的 tool-search_screenshots_ocr 步骤（原始结果、providerExecuted），回答单独一段；CLI 拿不到排除网站的文字", async () => {
    host.script = async (ch) => {
      ch.onmessage?.({ type: "tools", state: "ready" });
      ch.onmessage?.({ type: "delta", id: "c1", text: "我先在截图文字里找一下。" });
      ch.onmessage?.({ type: "tool-call", callId: "toolu_1", name: "search_screenshots_ocr", input: { query: "e" } });
      const result = await toolResult("toolu_1");
      ch.onmessage?.({ type: "delta", id: "c2", text: `你在看线性代数 [frame:1]（${result.content.length} 段结果）` });
      ch.onmessage?.({ type: "done", ok: true });
    };
    const { message, meta, chunks } = await send([user("u1", "我昨天在看什么？")]);

    expect(chunks.some((c) => c.type === "error")).toBe(false);
    const step = message.parts.find((p: any) => p.type === "tool-search_screenshots_ocr") as any;
    expect(step).toBeDefined();
    expect(step.state).toBe("output-available");
    expect(step.providerExecuted).toBe(true);
    expect(step.input).toEqual({ query: "e" });
    // 界面拿原始结果：筛查指纹、能发的帧（证据引用、缩略图读它）
    expect(step.output.exclusion_key).toBe(exclusionKey(POLICY));
    expect(step.output.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(cached.map((f) => f.id)).toEqual([1, 3]);

    const texts = message.parts.filter((p: any) => p.type === "text").map((p: any) => p.text);
    expect(texts).toEqual(["我先在截图文字里找一下。", "你在看线性代数 [frame:1]（1 段结果）"]);
    // 工具步骤在两段文字之间
    const order = message.parts.filter((p: any) => p.type !== "step-start").map((p: any) => p.type);
    expect(order).toEqual(["text", "tool-search_screenshots_ocr", "text"]);

    // CLI 拿 toModelOutput 的版本：没有筛查指纹、没有排除网站的文字
    const sent = JSON.stringify(host.toolResults.get("toolu_1"));
    expect(sent).not.toContain("exclusion_key");
    expect(sent).not.toContain("4,812.33");
    expect(host.toolResults.get("toolu_1").isError).toBe(false);

    expect(meta.finishStep).toEqual({ screenmemo: { cliTools: "on" } });
  });

  it("cli_run：只给 CLI 能用的工具、系统提示单独给；prompt 是对话文字（带 <turn_time>）", async () => {
    host.script = async (ch) => {
      ch.onmessage?.({ type: "tools", state: "ready" });
      ch.onmessage?.({ type: "delta", id: "c1", text: "好" });
      ch.onmessage?.({ type: "done", ok: true });
    };
    await send([user("u1", "今天做了什么？")]);
    const run = host.invoke.find((c) => c.cmd === "cli_run")!.args.args;
    const names = (run.tools as any[]).map((spec) => spec.name);
    expect(names).toContain("search_segments");
    expect(names).toContain("get_images");
    for (const never of ["configure_mcp_server", "sync_mcp_server", "set_mcp_tool_options", "preview_mcp_config_import", "delegate_subagents"]) {
      expect(names).not.toContain(never);
    }
    const spec = (run.tools as any[]).find((s) => s.name === "search_segments");
    expect(spec.readOnly).toBe(true);
    expect(spec.inputSchema.$schema).toBeUndefined();
    expect(spec.inputSchema.type).toBe("object");
    expect(String(run.system)).toContain("你只能通过 ScreenMemo 的工具读取用户的屏幕记录");
    expect(String(run.prompt)).not.toContain("你是 ScreenMemo 的屏幕记忆助手");
    expect(String(run.prompt)).toMatch(/^用户：今天做了什么？\n+<turn_time>[^<]+<\/turn_time>$/);
  });

  it("参数无效的调用：步骤停在 output-error，SDK 不抛错，CLI 收到错误后照常回答", async () => {
    host.script = async (ch) => {
      ch.onmessage?.({ type: "tools", state: "ready" });
      ch.onmessage?.({ type: "tool-call", callId: "toolu_bad", name: "get_frame_text", input: { ids: [] } });
      const result = await toolResult("toolu_bad");
      ch.onmessage?.({ type: "delta", id: "c2", text: result.isError ? "参数不对，换个方式" : "?" });
      ch.onmessage?.({ type: "done", ok: true });
    };
    const { message, chunks } = await send([user("u1", "看看第 1 张截图")]);
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    const step = message.parts.find((p: any) => p.toolCallId === "toolu_bad") as any;
    expect(step.state).toBe("output-error");
    expect(String(step.errorText)).toContain("Invalid input for get_frame_text");
    expect(host.invoke.some((c) => c.cmd === "frames_by_ids")).toBe(false);
    expect(message.parts.filter((p: any) => p.type === "text").map((p: any) => p.text)).toEqual(["参数不对，换个方式"]);
  });

  it("工具没能启动：这一轮没有文字、不报错；finish-step 写明 cliTools: off 和原因", async () => {
    host.script = async (ch) => {
      ch.onmessage?.({ type: "error", message: "pending", code: "bridge_unavailable", detail: "mcp_start_timeout" });
    };
    const { message, meta, chunks } = await send([user("u1", "我昨天在看什么？")]);
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(message.parts.filter((p: any) => p.type === "text")).toEqual([]);
    expect(meta.finishStep).toEqual({ screenmemo: { cliTools: "off", cliToolsReason: "mcp_start_timeout", cliToolsMessage: "pending" } });
    expect(meta.finish).toBe("other");
    // 界面（过程行）按消息元数据里的 cliTools / cliToolsReason 写「工具没能启动，这一轮没有回答」和原因
    expect(message.metadata).toMatchObject({ cliTools: "off", cliToolsReason: "mcp_start_timeout", cliToolsMessage: "pending" });
    expect(host.invoke.filter((c) => c.cmd === "cli_run")).toHaveLength(1);
    expect(host.invoke.map((c) => c.cmd)).not.toContain("search_frames");
  });
});

describe("换成 API 模型接着聊：历史里的 CLI 工具步骤", () => {
  it("normalizeProviderExecuted：自己的工具去掉 providerExecuted；没走完的、不认识的不带；别的 part 不动", () => {
    const messages = [
      user("u1", "q"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "text", text: "note" },
          { type: "tool-search_segments", toolCallId: "k1", state: "output-available", input: {}, output: { ok: 1 }, providerExecuted: true },
          { type: "tool-get_frame_text", toolCallId: "k2", state: "input-available", input: { ids: [1] }, providerExecuted: true },
          { type: "dynamic-tool", toolName: "get_frame_text", toolCallId: "k3", state: "output-error", input: { ids: [] }, errorText: "bad", providerExecuted: true },
          { type: "tool-web_search", toolCallId: "k4", state: "output-available", input: {}, output: {}, providerExecuted: true },
          { type: "tool-configure_mcp_server", toolCallId: "k5", state: "approval-requested", input: {}, approval: { id: "ap" } },
        ],
      },
    ];
    const names = new Set(["search_segments", "get_frame_text", "configure_mcp_server"]);
    const out = normalizeProviderExecuted(messages, names);
    expect(out).not.toBe(messages);
    expect((out[1] as any).parts).toEqual([
      { type: "text", text: "note" },
      { type: "tool-search_segments", toolCallId: "k1", state: "output-available", input: {}, output: { ok: 1 } },
      { type: "dynamic-tool", toolName: "get_frame_text", toolCallId: "k3", state: "output-error", input: { ids: [] }, errorText: "bad" },
      { type: "tool-configure_mcp_server", toolCallId: "k5", state: "approval-requested", input: {}, approval: { id: "ap" } },
    ]);
    // 原消息没被改；没有要改的就原样返回
    expect((messages[1] as any).parts[1].providerExecuted).toBe(true);
    const plain = [user("u1", "q"), { id: "a", role: "assistant", parts: [{ type: "text", text: "x" }] }];
    expect(normalizeProviderExecuted(plain, names)).toBe(plain);
  });

  it("CLI 轮次的历史交给 API 模型：工具调用配上 tool 消息，结果按 toModelOutput 重放（没有筛查指纹、没有排除网站的文字）", async () => {
    host.script = async (ch) => {
      ch.onmessage?.({ type: "tools", state: "ready" });
      ch.onmessage?.({ type: "tool-call", callId: "toolu_1", name: "search_screenshots_ocr", input: { query: "e" } });
      await toolResult("toolu_1");
      ch.onmessage?.({ type: "delta", id: "c2", text: "答 [frame:1]" });
      ch.onmessage?.({ type: "done", ok: true });
    };
    const first = await send([user("u1", "我昨天在看什么？")]);

    host.provider = "fake-provider";
    const model = new MockLanguageModelV4({
      doStream: {
        stream: convertArrayToReadableStream<any>([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "0" },
          { type: "text-delta", id: "0", delta: "ok" },
          { type: "text-end", id: "0" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          },
        ]),
      },
    });
    host.apiModel = model;
    const second = await send([user("u1", "我昨天在看什么？"), first.message, user("u2", "再详细点")]);
    expect(second.chunks.some((c) => c.type === "error")).toBe(false);

    const prompt = model.doStreamCalls[0].prompt as any[];
    const assistant = prompt.find((m) => m.role === "assistant" && m.content.some((p: any) => p.type === "tool-call"));
    const call = assistant.content.find((p: any) => p.type === "tool-call");
    expect(call).toMatchObject({ toolCallId: "toolu_1", toolName: "search_screenshots_ocr", input: { query: "e" } });
    expect(call.providerExecuted).toBeUndefined();
    // provider-executed 的结果不放进 assistant 消息，而是紧跟一条 tool 消息
    expect(assistant.content.some((p: any) => p.type === "tool-result")).toBe(false);
    const toolMessage = prompt[prompt.indexOf(assistant) + 1];
    expect(toolMessage.role).toBe("tool");
    const result = toolMessage.content.find((p: any) => p.type === "tool-result");
    expect(result.toolCallId).toBe("toolu_1");
    expect(result.output.type).toBe("json");
    expect(result.output.value.exclusion_key).toBeUndefined();
    expect(result.output.value.frames.map((f: any) => f.id)).toEqual([1, 3]);
    expect(JSON.stringify(prompt)).not.toContain("4,812.33");
  });
});
