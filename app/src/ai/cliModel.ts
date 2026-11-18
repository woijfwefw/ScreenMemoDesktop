/**
 * 把本机的 Claude Code CLI / Codex CLI 包装成 AI SDK 的 LanguageModel（v4 规格），
 * 这样对话 UI 与既有代码路径完全不用改。
 *
 * CLI 自己跑 Agent 循环，经本机工具桥（desktop/cli-bridge，MCP stdio）调用和 API 模型同一套 ScreenMemo 工具：
 * 每次调用由主进程转到这里，用 agent.ts 的同一份 execute / toModelOutput 执行（cliTools.ts），产出成
 * providerExecuted 的 tool-call / tool-result —— 界面上的步骤、缩略图、证据引用和 API 模型完全一样。
 * CLI 的事件只用来出文字（回答 / Codex 的 commentary 当推理）和状态；工具没能启动时这一轮不回答，
 * finish 的 providerMetadata.screenmemo 写明 cliTools: "off" 和原因（过程行据此说明、给「重试」）。
 */
import { invoke, Channel } from "../platform";
import type { LanguageModelV4, LanguageModelV4Content, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import type { FrameRow } from "../types";
import type { ProviderEntry } from "./provider";
import { cliBrand, resolvedCliModel } from "./cliInfo";
import { CLI_MAX_IMAGES, flattenPrompt, imageNote, lastUserImages, systemText, withImageNote } from "./cliPrompt";
import type { ContextRecorder } from "./contextRecorder";
import {
  toBridgeResult,
  toolSpecsFromCallOptions,
  type BridgeFailure,
  type CliBridge,
  type CliEvent,
  type CliRunArgs,
  type CliToolsMeta,
  type CliToolSpec,
  type CliUsage,
  type ExecResult,
} from "./cliTools";

/** 对话的无响应上限。带 4 张附件时首个增量前要「上传 + 看图」，
 *  给 4 分钟；纯文本对话正常十几秒就有响应，误杀不了。工具在跑（等我们回结果）时不计时 */
const CLI_STALL_MS = 240_000;

/** V4 用量结构：CLI 没报用量时全部留空 */
const EMPTY_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

/** 主进程报的用量（desktop/cli.ts 的 CliUsage）→ V4 用量；费用放进 raw（usage.ts 的 reportedCostUsd 认 costUsd） */
function toV4Usage(u: CliUsage): LanguageModelV4Usage {
  const n = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const input = n(u.inputTokens);
  const cacheRead = n(u.cacheReadTokens);
  const cacheWrite = n(u.cacheWriteTokens);
  const output = n(u.outputTokens);
  const reasoning = n(u.reasoningTokens);
  const raw: Record<string, number | string> = {};
  if (n(u.costUsd) !== undefined) raw.costUsd = n(u.costUsd)!;
  if (u.costKind) raw.costKind = u.costKind;
  return {
    inputTokens: {
      total: input,
      noCache: input !== undefined ? Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)) : undefined,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: output,
      text: output !== undefined && reasoning !== undefined ? Math.max(0, output - reasoning) : undefined,
      reasoning,
    },
    ...(Object.keys(raw).length > 0 ? { raw } : {}),
  };
}

export type CliAgentInfo = { kind: string; name: string; path: string; version: string };

export const detectCliAgents = () => invoke<CliAgentInfo[]>("detect_cli_agents");
export const verifyCliAgent = (kind: string, path: string) =>
  invoke<CliAgentInfo>("verify_cli_agent", { kind, path });

/** provider 类型是否为本地 CLI */
export const isCliProvider = (provider: string) => provider === "claude-cli" || provider === "codex-cli";
const cliKind = (provider: string) => (provider === "claude-cli" ? "claude" : "codex");

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 界面文案（步骤的错误说明、出错提示）。只在带工具的对话轮次里用到，用时再载入 i18n：
 *  不带工具的调用（对话压缩）不依赖界面语言模块；载入不了时用中文原文 */
type Tr = { t: (zh: string) => string; tf: (zh: string, vars: Record<string, string | number>) => string };
const ZH: Tr = {
  t: (zh) => zh,
  tf: (zh, vars) => zh.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)),
};
async function loadTr(): Promise<Tr> {
  try {
    const m = await import("../i18n");
    return { t: m.t, tf: m.tf };
  } catch {
    return ZH;
  }
}

const newRequestId = () => `cli_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;

type RunInput = { prompt: string; system?: string; images: string[]; tools: CliToolSpec[] };

/**
 * 构建一个基于本地 CLI 的 LanguageModel。
 * - opts.bridge：对话用。CLI 经工具桥调用 options.tools 里的工具（agent.ts 按 activeTools 筛好），系统提示单独交给 CLI；
 * - 没有 bridge，或 opts.memory = false（对话压缩这类纯文字任务）：不带工具，system + 对话原样拼成一段交给 CLI。
 * appName / onFrames 留着是为了调用方不用改：帧缓存现在由工具自己的 execute 交给 UI（和 API 模型一样）。
 * opts.recorder：「模型上下文」的抓取（只在带工具的对话轮次里用；不改任何发送内容，抓取出错一律吞掉）：
 * 交给 CLI 的 system / prompt / 工具（cliRequest）、每个交回 CLI 的工具结果（cliResult）、主进程转来的每次请求的输入（cliStats）。
 */
export function buildCliModel(
  entry: ProviderEntry,
  modelId: string,
  _appName?: (id: string | null) => string,
  _onFrames?: (frames: FrameRow[]) => void,
  opts: { memory?: boolean; bridge?: CliBridge; recorder?: ContextRecorder } = {},
): LanguageModelV4 {
  const bridge = opts.memory === false ? undefined : opts.bridge;
  // 压缩这类不带工具的调用不记（不是对话的一轮）
  const recorder = bridge ? opts.recorder : undefined;
  /** 抓取只读、出错吞掉：绝不影响这一轮 */
  const record = (fn: (r: ContextRecorder) => void) => {
    if (!recorder) return;
    try {
      fn(recorder);
    } catch {
      /* 抓取失败不影响回答（recorder 自己也吞异常、计数） */
    }
  };
  const kind = cliKind(entry.provider);
  // baseUrl 字段在 CLI 提供商里复用为可执行文件路径
  const binPath = entry.baseUrl.trim();

  /** ready：工具就绪（CLI 即将发出第一次模型请求）时调一次；只在带工具的轮次传 */
  const run = (input: RunInput, abortSignal: AbortSignal | undefined, tr: Tr, ready?: () => void) => {
    const { t, tf } = tr;
    const requestId = newRequestId();
    const toolRun = !!bridge && input.tools.length > 0;
    let onToolsReady: (() => void) | null = ready ?? null;

    return new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        let closed = false;
        let ended = false;
        const push = (p: LanguageModelV4StreamPart) => {
          if (closed) return;
          try {
            controller.enqueue(p);
          } catch {
            /* 已关闭 */
          }
        };
        let stallTimer: ReturnType<typeof setInterval> | undefined;
        const close = () => {
          if (stallTimer !== undefined) clearInterval(stallTimer);
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            /* 已关闭 */
          }
        };
        push({ type: "stream-start", warnings: [] });

        /* ---------- 文字 / 推理分段 ---------- */
        // 每次工具调用之后开新的文字段：过程行把最后一步之前的文字当灰色说明、之后的当回答（toolPresenter.ts buildTurnModel）
        let seg = 0;
        let openText: string | null = null;
        let openTextKey: string | null = null;
        let openReasoning: string | null = null;
        let openReasoningKey: string | null = null;
        const usedIds = new Set<string>();
        const freshId = (key: string) => {
          let id = key;
          for (let n = 2; usedIds.has(id); n += 1) id = `${key}#${n}`;
          usedIds.add(id);
          return id;
        };
        const closeText = () => {
          if (openText) push({ type: "text-end", id: openText });
          openText = null;
          openTextKey = null;
        };
        const closeReasoning = () => {
          if (openReasoning) push({ type: "reasoning-end", id: openReasoning });
          openReasoning = null;
          openReasoningKey = null;
        };

        /* ---------- 桥接来的工具调用 ---------- */
        const pending = new Map<string, { ctl: AbortController; name: string }>();
        const seenCalls = new Set<string>();
        /** 还没回结果的调用一律收尾成「已停止」：不然步骤一直停在「正在…」 */
        const settlePending = (text: string) => {
          for (const [callId, p] of pending) {
            p.ctl.abort();
            push({ type: "tool-result", toolCallId: callId, toolName: p.name, result: text, isError: true });
          }
          pending.clear();
        };

        let streamedAny = false;
        let toolsReady = false;
        let usage = EMPTY_USAGE;
        const meta = (): CliToolsMeta | undefined => (bridge ? { cliTools: "on" } : undefined);

        const finish = (unified: "stop" | "error" | "other", screenmemo?: CliToolsMeta, raw?: string) => {
          if (ended) return;
          ended = true;
          settlePending(t("已停止"));
          closeReasoning();
          closeText();
          push({
            type: "finish",
            finishReason: { unified, raw },
            usage,
            ...(screenmemo ? { providerMetadata: { screenmemo: { ...screenmemo } } } : {}),
          });
          close();
        };
        const fail = (message: string) => {
          if (ended) return;
          settlePending(t("已停止"));
          closeReasoning();
          closeText();
          push({ type: "error", error: new Error(message) });
          finish("error", meta());
        };
        /** 工具没能启动：这一轮不回答（不报错、不退回别的检索），过程行按 metadata 写原因和「重试」 */
        const toolsOff = (reason: BridgeFailure, message: string) =>
          finish("other", { cliTools: "off", cliToolsReason: reason, cliToolsMessage: message }, "bridge_unavailable");

        // 无响应看门狗：CLI/网络僵死时子进程活着但一个事件都不发，对话会永远
        // 停在「正在连接」。超时就 cli_cancel（killpg）并报错收尾。工具在跑时 CLI 本来就在等我们，不算
        let lastEventAt = Date.now();
        stallTimer = setInterval(() => {
          if (ended) return;
          if (pending.size > 0) {
            lastEventAt = Date.now();
            return;
          }
          if (Date.now() - lastEventAt <= CLI_STALL_MS) return;
          void invoke("cli_cancel", { requestId }).catch(() => {});
          fail(`模型 ${Math.round(CLI_STALL_MS / 60_000)} 分钟没有任何输出，已中止。多为网络/代理链路僵死，请检查后重试。`);
        }, 10_000);

        /**
         * 带工具的一轮里，工具就绪之前就出了文字：主进程不认 tools（主进程比界面旧——开发时界面热更新了、主进程没重启，
         * 或者窗口开着时主进程那边更新了），这一轮不能这样答。重启 ScreenMemo 就好，不用重装
         */
        const toolsMissing = () => {
          if (!toolRun || toolsReady) return false;
          void invoke("cli_cancel", { requestId }).catch(() => {});
          toolsOff("runner_outdated", "the CLI runner did not start ScreenMemo's tools");
          return true;
        };

        const onToolCall = (msg: Extract<CliEvent, { type: "tool-call" }>) => {
          const callId = String(msg.callId ?? "");
          if (!callId || seenCalls.has(callId)) return;
          seenCalls.add(callId);
          toolsReady = true;
          closeText();
          closeReasoning();
          seg += 1;
          streamedAny = true;
          const name = String(msg.name ?? "");
          // 1. 步骤行马上出来（input-available →「正在…」）
          push({ type: "tool-call", toolCallId: callId, toolName: name, input: JSON.stringify(msg.input ?? {}), providerExecuted: true });
          // 2. 用 API 模型的同一份代码执行
          const ctl = new AbortController();
          const onAbort = () => ctl.abort();
          abortSignal?.addEventListener("abort", onAbort, { once: true });
          pending.set(callId, { ctl, name });
          void (async () => {
            let r: ExecResult;
            try {
              r = bridge
                ? await bridge.execute(name, msg.input, { toolCallId: callId, abortSignal: ctl.signal })
                : { ok: false, error: `Unknown tool: ${name}`, invalid: true };
            } catch (error) {
              r = { ok: false, error: errorText(error) };
            } finally {
              abortSignal?.removeEventListener("abort", onAbort);
            }
            // 已经被 tool-cancel / 停止 / 这一轮结束收尾过：主进程那边也已经答复了 CLI，晚到的结果丢掉
            if (!pending.delete(callId)) return;
            lastEventAt = Date.now();
            // 3. 界面的 tool part 拿原始结果（证据、缩略图读它）；CLI 只拿 toModelOutput 的版本
            push(
              r.ok
                ? { type: "tool-result", toolCallId: callId, toolName: name, result: (r.output ?? {}) as any }
                : { type: "tool-result", toolCallId: callId, toolName: name, result: r.error, isError: true, ...(r.invalid ? { dynamic: true } : {}) },
            );
            const bridged = toBridgeResult(r);
            void invoke("cli_tool_result", { requestId, callId, result: bridged }).catch(() => {});
            record((rec) => rec.cliResult(callId, bridged));
          })();
        };

        const channel = new Channel<CliEvent>();
        channel.onmessage = (msg) => {
          if (ended || !msg) return;
          lastEventAt = Date.now();
          switch (msg.type) {
            case "tools":
              toolsReady = true;
              // 「模型上下文」：工具就绪 = CLI 马上要发第一次模型请求（Codex 在 turn/start 之前、Claude 在 init 行）；
              // 工具没起来 / CLI 不在 / 没登录的轮次到不了这里，不会被记成「发了一次请求」
              onToolsReady?.();
              onToolsReady = null;
              return;
            case "delta": {
              if (toolsMissing()) return;
              closeReasoning();
              const key = msg.id ?? `s${seg}`;
              if (!openText || openTextKey !== key) {
                closeText();
                openText = freshId(key);
                openTextKey = key;
                push({ type: "text-start", id: openText });
              }
              push({ type: "text-delta", id: openText, delta: msg.text });
              streamedAny = true;
              return;
            }
            case "reasoning": {
              // Codex 的 commentary（「我先查一下……」）：当推理，不混进回答
              if (toolsMissing()) return;
              closeText();
              const key = `r:${msg.id}`;
              if (!openReasoning || openReasoningKey !== key) {
                closeReasoning();
                openReasoning = freshId(key);
                openReasoningKey = key;
                push({ type: "reasoning-start", id: openReasoning });
              }
              push({ type: "reasoning-delta", id: openReasoning, delta: msg.text });
              streamedAny = true;
              return;
            }
            case "progress":
              // 「正在连接模型」这类瞬态状态不进消息内容：UI 的时间线在没有任何
              // part 时本来就会显示同款 shimmer，把它塞成 reasoning part 只会在
              // 历史消息里固化出一个只有一行状态文字的空「推理过程」折叠块
              return;
            case "tool-call":
              onToolCall(msg);
              return;
            case "tool-cancel": {
              const p = pending.get(msg.callId);
              if (!p) return;
              p.ctl.abort();
              pending.delete(msg.callId);
              push({
                type: "tool-result",
                toolCallId: msg.callId,
                toolName: p.name,
                isError: true,
                result:
                  msg.reason === "timeout"
                    ? t("工具超时，没有拿到结果")
                    : msg.reason === "run-ended"
                      ? t("已停止")
                      : tf("{cli} 取消了这次工具调用：{detail}", { cli: cliBrand(entry), detail: msg.message?.trim() || msg.reason }),
              });
              return;
            }
            case "usage":
              if (msg.usage) usage = toV4Usage(msg.usage);
              return;
            case "requests":
              // 每次模型请求的输入、上下文窗口（「模型上下文」用；老主进程不发）
              if (msg.stats) record((rec) => rec.cliStats(msg.stats));
              return;
            case "error":
              if (msg.code === "bridge_unavailable" && !streamedAny) {
                toolsOff(msg.detail ?? "endpoint_failed", String(msg.message ?? ""));
              } else if (msg.code === "max_turns") {
                // Claude 的 --max-turns 用完：已经写出的部分保留
                fail(t("这一轮查找的步骤太多，先停在这里。已经写出的部分保留，可以把问题问得更具体后重试"));
              } else {
                fail(String(msg.message ?? ""));
              }
              return;
            case "done":
              finish("stop", meta());
              return;
          }
        };

        if (abortSignal?.aborted) {
          ended = true;
          close();
          return;
        }
        abortSignal?.addEventListener(
          "abort",
          () => {
            void invoke("cli_cancel", { requestId }).catch(() => {});
            if (!ended) {
              ended = true;
              settlePending(t("已停止"));
              closeReasoning();
              closeText();
            }
            close();
          },
          { once: true },
        );

        const args: CliRunArgs = {
          kind,
          path: binPath,
          prompt: input.prompt,
          model: modelId || null,
          requestId,
          effort: entry.effort ?? "",
          images: input.images,
          ...(toolRun ? { tools: input.tools } : {}),
          ...(toolRun && input.system ? { system: input.system } : {}),
        };
        // 结束靠 done / error 事件（命令本身返回得早晚不一定）；命令报错时收尾
        invoke("cli_run", { args, onEvent: channel }).catch((e) => fail(errorText(e)));
      },
    });
  };

  /** 工具轮次里 options.tools 是空的（不该发生：检索工具总在）：不带工具答就是凭空回答，这一轮不答 */
  const offStream = (reason: BridgeFailure, message: string) =>
    new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "other", raw: "bridge_unavailable" },
          usage: EMPTY_USAGE,
          providerMetadata: { screenmemo: { cliTools: "off", cliToolsReason: reason, cliToolsMessage: message } },
        });
        controller.close();
      },
    });

  /** 附件图片先落盘到 CLI 沙箱目录（cwd 之内），claude 用 Read 读、codex 走 localImage 附件 */
  const prepareRequest = async (prompt: any[], withTools: boolean): Promise<RunInput> => {
    const paths: string[] = [];
    for (const img of lastUserImages(prompt).slice(0, CLI_MAX_IMAGES)) {
      const p = await invoke<string>("save_chat_attachment", {
        base64Data: img.data,
        mediaType: img.mediaType,
      }).catch(() => null);
      if (p) paths.push(p);
    }
    // 工具轮次：系统提示单独交给 CLI（不再拼进用户这一段）；不带工具时照旧拼在开头
    const system = withTools ? systemText(prompt) : "";
    const base = flattenPrompt(withTools ? prompt.filter((m) => m.role !== "system") : prompt);
    return { prompt: withImageNote(base, imageNote(kind, paths)), system, images: paths, tools: [] };
  };

  const startStream = async (options: Parameters<LanguageModelV4["doStream"]>[0]) => {
    const prompt = options.prompt as any[];
    if (!bridge) {
      const input = await prepareRequest(prompt, false);
      return run(input, options.abortSignal, ZH);
    }
    const tools = toolSpecsFromCallOptions(options.tools, bridge.readOnly);
    if (tools.length === 0) return offStream("endpoint_failed", "no tools for this turn");
    const [input, tr] = await Promise.all([prepareRequest(prompt, true), loadTr()]);
    // 「模型上下文」：真正交给 CLI 的 system、对话文字、工具、附图张数（只读）。
    // 等工具就绪（CLI 即将发出第一次模型请求）才记：工具没起来、CLI 不在、没登录的轮次根本没有请求，不能记成发了一次
    const ready = () =>
      record((rec) =>
        rec.cliRequest({
          system: input.system ?? "",
          messages: prompt.filter((m) => m.role !== "system"),
          promptText: input.prompt,
          tools,
          images: input.images.length,
          kind,
        }),
      );
    return run({ ...input, tools }, options.abortSignal, tr, ready);
  };

  return {
    specificationVersion: "v4",
    provider: entry.provider,
    // 用量记录里的模型名：跟随 CLI 配置时写 CLI 报告的默认模型（不知道就写 default，不编一个模型名）
    modelId: resolvedCliModel(entry, modelId) || "default",
    supportedUrls: {},

    async doStream(options) {
      return { stream: await startStream(options) };
    },

    async doGenerate(options) {
      const stream = await startStream(options);
      const content: LanguageModelV4Content[] = [];
      const texts = new Map<string, { type: "text"; text: string }>();
      let finishReason: { unified: any; raw: string | undefined } = { unified: "stop", raw: undefined };
      let usage = EMPTY_USAGE;
      let providerMetadata: any;
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (value.type === "error") throw value.error;
        if (value.type === "text-start") {
          const part = { type: "text" as const, text: "" };
          texts.set(value.id, part);
          content.push(part);
        } else if (value.type === "text-delta") {
          const part = texts.get(value.id);
          if (part) part.text += value.delta;
        } else if (value.type === "tool-call" || value.type === "tool-result") {
          content.push(value);
        } else if (value.type === "finish") {
          finishReason = value.finishReason;
          usage = value.usage;
          providerMetadata = value.providerMetadata;
        }
      }
      return {
        content: content.filter((part) => part.type !== "text" || part.text !== ""),
        finishReason,
        usage,
        ...(providerMetadata ? { providerMetadata } : {}),
        warnings: [],
      };
    },
  };
}
