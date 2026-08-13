/**
 * 把本机的 Claude Code CLI / Codex CLI 包装成 AI SDK 的 LanguageModel（v4 规格），
 * 这样对话 UI 与既有代码路径完全不用改。
 *
 * 与 API provider 的关键差异：CLI 自带 agent 循环、不接受我们的 tool 定义，
 * 所以这里**不产出 tool-call**——改为在发请求前自行检索本地记忆，把上下文
 * 拼进 prompt（context-stuffing）。检索证据仍按 [frame: id] 约定引用。
 */
import { invoke, Channel } from "@tauri-apps/api/core";
import type { LanguageModelV4, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import type { FrameRow } from "../types";
import type { ProviderEntry } from "./provider";


/** V4 用量结构：CLI 不返回 token 计数，全部留空 */
const EMPTY_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

export type CliAgentInfo = { kind: string; name: string; path: string; version: string };
type CliEvent =
  | { type: "delta"; text: string }
  | { type: "progress"; text: string }
  | { type: "done"; ok: boolean }
  | { type: "error"; message: string };

export const detectCliAgents = () => invoke<CliAgentInfo[]>("detect_cli_agents");
export const verifyCliAgent = (kind: string, path: string) =>
  invoke<CliAgentInfo>("verify_cli_agent", { kind, path });

/** provider 类型是否为本地 CLI */
export const isCliProvider = (provider: string) => provider === "claude-cli" || provider === "codex-cli";
const cliKind = (provider: string) => (provider === "claude-cli" ? "claude" : "codex");

const fmtLocal = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 从最后一条用户消息里提取纯文本 */
function lastUserText(prompt: any[]): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    return (m.content ?? [])
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n");
  }
  return "";
}

/** 把整段对话压成纯文本（CLI 每次调用都是无状态的，历史要自己带上） */
function flattenPrompt(prompt: any[]): string {
  const lines: string[] = [];
  for (const m of prompt) {
    const text =
      typeof m.content === "string"
        ? m.content
        : (m.content ?? [])
            .filter((p: any) => p.type === "text")
            .map((p: any) => p.text)
            .join("\n");
    if (!text.trim()) continue;
    if (m.role === "system") lines.push(text);
    else lines.push(`${m.role === "user" ? "用户" : "助手"}：${text}`);
  }
  return lines.join("\n\n");
}

/** 检索与问题相关的屏幕记忆，拼成上下文块（CLI 无法调用我们的工具，只能预先喂） */
async function buildMemoryContext(
  question: string,
  appName: (id: string | null) => string,
  onFrames?: (frames: FrameRow[]) => void,
): Promise<string> {
  // 关键词：去掉常见疑问词，逐个检索取并集
  const stop = /^(我|的|了|吗|呢|什么|怎么|哪些|一下|帮我|请|今天|昨天|在|是|有|和|与)$/;
  const words = question
    .split(/[\s，。？！、,.?!]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !stop.test(w))
    .slice(0, 4);
  const seen = new Map<number, FrameRow>();
  for (const w of words.length > 0 ? words : [question.slice(0, 8)]) {
    const rows = await invoke<FrameRow[]>("search_frames", { query: w }).catch(() => [] as FrameRow[]);
    rows.slice(0, 12).forEach((f) => seen.set(f.id, f));
    if (seen.size >= 24) break;
  }
  // 没检索到就补最近的帧，至少让模型知道最近在干什么
  if (seen.size === 0) {
    const end = Date.now();
    const rows = await invoke<FrameRow[]>("frames_in_range", {
      startMs: end - 6 * 3600 * 1000,
      endMs: end,
      appId: null,
      limit: 400,
    }).catch(() => [] as FrameRow[]);
    const stride = Math.max(1, Math.floor(rows.length / 12));
    rows.filter((_, i) => i % stride === 0).slice(0, 12).forEach((f) => seen.set(f.id, f));
  }
  const frames = [...seen.values()].sort((a, b) => b.capturedAt - a.capturedAt).slice(0, 24);
  // 关键：交给 UI 缓存，否则回答里的 [frame: id] 找不到对应帧，
  // 只能渲染成灰色的 #id 文本而不是可点的缩略图
  onFrames?.(frames);
  if (frames.length === 0) return "（本地屏幕记忆里没有检索到相关记录）";
  return frames
    .map(
      (f) =>
        `[frame: ${f.id}] ${fmtLocal(f.capturedAt)} · ${appName(f.appId)}\n${(f.ocrText ?? "")
          .replace(/\s+/g, " ")
          .slice(0, 300)}`,
    )
    .join("\n\n");
}

/** 构建一个基于本地 CLI 的 LanguageModel。 */
export function buildCliModel(
  entry: ProviderEntry,
  modelId: string,
  appName: (id: string | null) => string,
  onFrames?: (frames: FrameRow[]) => void,
): LanguageModelV4 {
  const kind = cliKind(entry.provider);
  // baseUrl 字段在 CLI 提供商里复用为可执行文件路径
  const binPath = entry.baseUrl.trim();

  const run = (fullPrompt: string, abortSignal?: AbortSignal) => {
    const requestId = `cli_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
    let push: ((p: LanguageModelV4StreamPart) => void) | null = null;
    let close: (() => void) | null = null;

    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        push = (p) => controller.enqueue(p);
        close = () => {
          try {
            controller.close();
          } catch {
            /* 已关闭 */
          }
        };
        controller.enqueue({ type: "stream-start", warnings: [] });

        const channel = new Channel<CliEvent>();
        let errored = false;
        let textStarted = false;
        let reasoningStarted = false;
        let reasoningEnded = false;
        const endReasoning = () => {
          if (reasoningStarted && !reasoningEnded) {
            reasoningEnded = true;
            push?.({ type: "reasoning-end", id: "progress" });
          }
        };
        const startText = () => {
          if (!textStarted) {
            textStarted = true;
            push?.({ type: "text-start", id: "0" });
          }
        };
        channel.onmessage = (msg) => {
          if (msg.type === "delta") {
            endReasoning();
            startText();
            push?.({ type: "text-delta", id: "0", delta: msg.text });
          } else if (msg.type === "progress") {
            if (!reasoningStarted) {
              reasoningStarted = true;
              push?.({ type: "reasoning-start", id: "progress" });
            }
            if (!reasoningEnded && msg.text.trim()) {
              push?.({ type: "reasoning-delta", id: "progress", delta: `${msg.text.trim()}\n` });
            }
          } else if (msg.type === "error") {
            errored = true;
            endReasoning();
            startText();
            push?.({ type: "error", error: new Error(msg.message) });
            push?.({ type: "text-end", id: "0" });
            push?.({ type: "finish", finishReason: { unified: "error", raw: undefined }, usage: EMPTY_USAGE });
            close?.();
          } else if (msg.type === "done") {
            if (!errored) {
              endReasoning();
              startText();
              push?.({ type: "text-end", id: "0" });
              push?.({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: EMPTY_USAGE });
            }
            close?.();
          }
        };

        invoke("cli_run", {
          args: {
            kind,
            path: binPath,
            prompt: fullPrompt,
            model: modelId || null,
            requestId,
            effort: entry.effort ?? "",
          },
          onEvent: channel,
        }).catch((e) => {
          push?.({ type: "error", error: new Error(String(e)) });
          close?.();
        });

        abortSignal?.addEventListener("abort", () => {
          void invoke("cli_cancel", { requestId }).catch(() => {});
          close?.();
        });
      },
    });
    return stream;
  };

  const buildFullPrompt = async (prompt: any[]) => {
    const question = lastUserText(prompt);
    const context = await buildMemoryContext(question, appName, onFrames);
    return [
      "你是 ScreenMemo 的屏幕记忆助手。下面是从用户本机屏幕记录里检索到的相关片段（OCR 文本）。",
      "请只依据这些片段回答。始终用简体中文回答。",
      "",
      "引用格式（重要）：关键结论后面必须写 [frame: 帧id] 标注出处，界面会把它渲染成可点击的截图。",
      "  · 正确：完成了提供商配置 [frame: 438]；多个来源写 [frame: 438] [frame: 264]",
      "  · 错误：写成 #438、（438）、frame 438 —— 这些都不会被识别成截图",
      "  · id 必须来自下面片段里出现过的，禁止编造",
      "片段不足以回答时，如实说明并建议用户换个关键词。",
      "",
      "=== 屏幕记忆片段 ===",
      context,
      "=== 片段结束 ===",
      "",
      flattenPrompt(prompt),
    ].join("\n");
  };

  return {
    specificationVersion: "v4",
    provider: entry.provider,
    modelId: modelId || "default",
    supportedUrls: {},

    async doStream(options) {
      const full = await buildFullPrompt(options.prompt as any[]);
      return { stream: run(full, options.abortSignal) };
    },

    async doGenerate(options) {
      const full = await buildFullPrompt(options.prompt as any[]);
      const stream = run(full, options.abortSignal);
      let text = "";
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.type === "text-delta") text += value.delta;
        if (value?.type === "error") throw value.error;
      }
      return {
        content: text ? [{ type: "text" as const, text }] : [],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage: EMPTY_USAGE,
        warnings: [],
      };
    },
  };
}
