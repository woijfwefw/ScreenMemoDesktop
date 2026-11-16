/**
 * 把本机的 Claude Code CLI / Codex CLI 包装成 AI SDK 的 LanguageModel（v4 规格），
 * 这样对话 UI 与既有代码路径完全不用改。
 *
 * 与 API provider 的关键差异：CLI 自带 agent 循环、不接受我们的 tool 定义，
 * 所以这里**不产出 tool-call**——改为在发请求前自行检索本地记忆，把上下文
 * 拼进 prompt（context-stuffing）。检索证据仍按 [frame: id] 约定引用。
 */
import { invoke, Channel } from "../platform";
import type { LanguageModelV4, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import type { FrameRow } from "../types";
import type { ProviderEntry } from "./provider";
import { resolvedCliModel } from "./cliInfo";
import { languageLabel, outputLanguage } from "./outputLanguage";
import { BROWSER_CHECK_FAILED, deletedNote, screenFrames, withheldNote, type Screened } from "./browserExclusion";

/** 对话的无响应上限。带 4 张附件时首个增量前要「上传 + 看图」，
 *  给 4 分钟；纯文本对话正常十几秒就有响应，误杀不了。 */
const CLI_STALL_MS = 240_000;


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

/** 把整段对话压成纯文本（CLI 每次调用都是无状态的，历史要自己带上）。
 *  历史消息里的图片附件只留占位说明——本轮的图片走 prepareRequest 落盘后单独附上。 */
function flattenPrompt(prompt: any[]): string {
  const lines: string[] = [];
  for (const m of prompt) {
    const text =
      typeof m.content === "string"
        ? m.content
        : (m.content ?? [])
            .map((p: any) =>
              p.type === "text"
                ? p.text
                : isImagePart(p)
                  ? "（该消息带了一张图片附件）"
                  : "",
            )
            .filter(Boolean)
            .join("\n");
    if (!text.trim()) continue;
    if (m.role === "system") lines.push(text);
    else lines.push(`${m.role === "user" ? "用户" : "助手"}：${text}`);
  }
  return lines.join("\n\n");
}

const isImagePart = (p: any) => p.type === "file" && String(p.mediaType ?? "").startsWith("image/");

/** 把 file part 的 data（base64 字符串 / data URL / URL / 字节）转成 base64 字符串 */
function fileDataToBase64(data: any): string {
  if (typeof data === "string") return data;
  if (data instanceof URL) return data.href;
  if (data instanceof Uint8Array) {
    let s = "";
    for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(s);
  }
  return "";
}

/** 最后一条用户消息里的图片附件（本轮要真正交给 CLI 看的） */
function lastUserImages(prompt: any[]): { data: string; mediaType: string }[] {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return [];
    return (m.content ?? [])
      .filter(isImagePart)
      .map((p: any) => ({ data: fileDataToBase64(p.data ?? p.url), mediaType: String(p.mediaType) }))
      .filter((p: any) => p.data);
  }
  return [];
}

/** 检索与问题相关的屏幕记忆，拼成上下文块（CLI 无法调用我们的工具，只能预先喂）；导出给单测 */
export async function buildMemoryContext(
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
  // 「设置 › 浏览器」里排除的网站：和对话工具同一道筛查（browserExclusion.ts），这些帧的 OCR 文字不进上下文；
  // 检索之后、筛查之前删掉而且删的时候没确认干净的帧（删应用、历史过期跑着时）看不出是不是排除的网站，也不进上下文；
  // 判断读不到时这一轮一个片段都不带
  let screened: Screened<FrameRow>;
  try {
    screened = await screenFrames([...seen.values()]);
  } catch {
    onFrames?.([]);
    return `（${BROWSER_CHECK_FAILED}）`;
  }
  const frames = screened.allowed.sort((a, b) => b.capturedAt - a.capturedAt).slice(0, 24);
  const skipped = (screened.withheld.length > 0 ? `\n\n（${withheldNote(screened.withheld.length)}）` : "") +
    (screened.missing.length > 0 ? `\n\n（${deletedNote(screened.missing.length)}）` : "");
  // 关键：交给 UI 缓存，否则回答里的 [frame: id] 找不到对应帧，
  // 只能渲染成灰色的 #id 文本而不是可点的缩略图
  onFrames?.(frames);
  if (frames.length === 0) return `（本地屏幕记忆里没有检索到相关记录）${skipped}`;
  return (
    frames
      .map(
        (f) =>
          `[frame: ${f.id}] ${fmtLocal(f.capturedAt)} · ${appName(f.appId)}\n${(f.ocrText ?? "")
            .replace(/\s+/g, " ")
            .slice(0, 300)}`,
      )
      .join("\n\n") + skipped
  );
}

/**
 * 构建一个基于本地 CLI 的 LanguageModel。
 * opts.memory = false：不当屏幕记忆助手用（对话压缩这类纯文字任务）——不检索屏幕记忆、不加助手的前言和引用规则，
 * 只把 system + 对话原样交给 CLI。缺省 true（对话）
 */
export function buildCliModel(
  entry: ProviderEntry,
  modelId: string,
  appName: (id: string | null) => string,
  onFrames?: (frames: FrameRow[]) => void,
  opts: { memory?: boolean } = {},
): LanguageModelV4 {
  const memory = opts.memory !== false;
  const kind = cliKind(entry.provider);
  // baseUrl 字段在 CLI 提供商里复用为可执行文件路径
  const binPath = entry.baseUrl.trim();

  const run = (fullPrompt: string, images: string[], abortSignal?: AbortSignal) => {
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
        // 无响应看门狗：CLI/网络僵死时子进程活着但一个事件都不发，对话会永远
        // 停在「正在连接」。超时就 cli_cancel（killpg）并报错收尾。
        let lastEventAt = Date.now();
        const stallTimer = setInterval(() => {
          if (Date.now() - lastEventAt <= CLI_STALL_MS) return;
          clearInterval(stallTimer);
          void invoke("cli_cancel", { requestId }).catch(() => {});
          if (!errored) {
            errored = true;
            endReasoning();
            startText();
            push?.({
              type: "error",
              error: new Error(`模型 ${Math.round(CLI_STALL_MS / 60_000)} 分钟没有任何输出，已中止。多为网络/代理链路僵死，请检查后重试。`),
            });
            push?.({ type: "text-end", id: "0" });
            push?.({ type: "finish", finishReason: { unified: "error", raw: undefined }, usage: EMPTY_USAGE });
          }
          close?.();
        }, 10_000);
        channel.onmessage = (msg) => {
          lastEventAt = Date.now();
          if (msg.type === "delta") {
            endReasoning();
            startText();
            push?.({ type: "text-delta", id: "0", delta: msg.text });
          } else if (msg.type === "progress") {
            // 「正在连接模型」这类瞬态状态不进消息内容：UI 的时间线在没有任何
            // part 时本来就会显示同款 shimmer，把它塞成 reasoning part 只会在
            // 历史消息里固化出一个只有一行状态文字的空「推理过程」折叠块
          } else if (msg.type === "error") {
            errored = true;
            clearInterval(stallTimer);
            endReasoning();
            startText();
            push?.({ type: "error", error: new Error(msg.message) });
            push?.({ type: "text-end", id: "0" });
            push?.({ type: "finish", finishReason: { unified: "error", raw: undefined }, usage: EMPTY_USAGE });
            close?.();
          } else if (msg.type === "done") {
            clearInterval(stallTimer);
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
            images,
          },
          onEvent: channel,
        }).catch((e) => {
          push?.({ type: "error", error: new Error(String(e)) });
          close?.();
        });

        abortSignal?.addEventListener("abort", () => {
          clearInterval(stallTimer);
          void invoke("cli_cancel", { requestId }).catch(() => {});
          close?.();
        });
      },
    });
    return stream;
  };

  const buildFullPrompt = async (prompt: any[]) => {
    if (!memory) return flattenPrompt(prompt);
    const question = lastUserText(prompt);
    const context = await buildMemoryContext(question, appName, onFrames);
    return [
      "你是 ScreenMemo 的屏幕记忆助手。下面是从用户本机屏幕记录里检索到的相关片段（OCR 文本）。",
      `请只依据这些片段回答。默认用「${languageLabel(outputLanguage())}」回答（用户当前的界面语言）；用户用别的语言提问或明确要求时跟随用户。`,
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

  /** 附件图片先落盘到 CLI 沙箱目录（cwd 之内），claude 用 Read 读、codex 走 localImage 附件 */
  const prepareRequest = async (prompt: any[]) => {
    const paths: string[] = [];
    for (const img of lastUserImages(prompt).slice(0, 4)) {
      const p = await invoke<string>("save_chat_attachment", {
        base64Data: img.data,
        mediaType: img.mediaType,
      }).catch(() => null);
      if (p) paths.push(p);
    }
    const base = await buildFullPrompt(prompt);
    if (paths.length === 0) return { full: base, paths };
    const note =
      kind === "codex"
        ? "用户在本轮消息里附了图片，已作为附件随消息提供，请结合图片内容回答。"
        : [
            "用户在本轮消息里附了图片（请先用 Read 工具逐个读取后再回答）：",
            ...paths.map((p, i) => `#${i + 1} ${p}`),
          ].join("\n");
    return { full: `${base}\n\n${note}`, paths };
  };

  return {
    specificationVersion: "v4",
    provider: entry.provider,
    // 用量记录里的模型名：跟随 CLI 配置时写 CLI 报告的默认模型（不知道就写 default，不编一个模型名）
    modelId: resolvedCliModel(entry, modelId) || "default",
    supportedUrls: {},

    async doStream(options) {
      const { full, paths } = await prepareRequest(options.prompt as any[]);
      return { stream: run(full, paths, options.abortSignal) };
    },

    async doGenerate(options) {
      const { full, paths } = await prepareRequest(options.prompt as any[]);
      const stream = run(full, paths, options.abortSignal);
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
