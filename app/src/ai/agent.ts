/**
 * 屏幕记忆问答 Agent（工具循环）。
 *
 * 结构对齐安卓端的对话链路：语言策略 + 时间上下文 + 工具使用规则拼成 system prompt，
 * 检索类工具返回紧凑 JSON，模型在关键结论处输出 [frame: id] 证据引用，
 * UI 把引用渲染成可点击的截图缩略图。
 */
import { invoke } from "@tauri-apps/api/core";
import { ToolLoopAgent, stepCountIs, tool } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import { buildModel, isCliProviderType, resolveContext, type AiSettings } from "./provider";
import { buildCliModel } from "./cliModel";

const fmtLocal = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** "2026-08-10 14:30" / "2026-08-10" → epoch ms（本地时区）；非法输入返回 null */
const parseLocal = (s: string | undefined | null): number | null => {
  if (!s?.trim()) return null;
  const t = new Date(s.trim().replace(" ", "T")).getTime();
  return Number.isFinite(t) ? t : null;
};

const excerpt = (text: string | null, max = 160) => {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
};

const frameBrief = (f: FrameRow, appName: (id: string | null) => string) => ({
  id: f.id,
  time_local: fmtLocal(f.capturedAt),
  app: appName(f.appId),
  excerpt: excerpt(f.ocrText),
  ...(f.note ? { note: f.note } : {}),
  ...(f.starred ? { starred: true } : {}),
});

export function buildChatAgent(
  settings: AiSettings,
  opts: {
    appName: (id: string | null) => string;
    /** 工具取到的帧交给 UI 缓存，供证据引用渲染缩略图 */
    onFrames: (frames: FrameRow[]) => void;
  },
) {
  const { appName, onFrames } = opts;

  const instructions = [
    "你是 ScreenMemo 的屏幕记忆助手。用户的电脑会定期截屏并做 OCR，你可以检索这些记录来回答问题。",
    "无论检索到的内容是什么语言，始终使用简体中文回答；除非用户明确要求其他语言。",
    `当前本地时间：${fmtLocal(Date.now())}（回答"今天/昨天"等相对时间以此为准；需要精确时间可调用 current_time）。`,
    "工具使用规则：",
    "- 涉及用户本地记录的问题，先调用检索工具，不要凭空猜测；不要编造工具结果。",
    "- 检索返回 count=0 时不要立刻下「没有记录」的结论：换关键词（同义词、更短的词）或改用时间范围工具再试。",
    "- 多次检索都没有新信息时停止调用工具，基于已有结果给出最佳答复，并说明查过哪些线索。",
    "- 关键结论处必须附证据引用，格式严格为 [frame: 帧id]，界面会渲染成可点击的截图。",
    "  正确：完成了配置 [frame: 12]；多个来源写 [frame: 12] [frame: 15]。",
    "  错误：#12、（12）、frame 12 —— 这些都不会被识别。id 必须来自工具返回，禁止编造。",
    "- 时间参数用「YYYY-MM-DD HH:mm」格式的本地时间字符串，不要自己换算时间戳。",
    "回答用 Markdown，简洁直接；提到应用时用应用名而不是包名。",
  ].join("\n");

  const tools = {
    search_memory: tool({
      description:
        "全文检索屏幕记录（OCR 文本、窗口标题、用户备注）。返回匹配的帧列表（含时间、应用、文本摘录）。适合「找出现过某内容的画面」类问题。",
      inputSchema: z.object({
        query: z.string().describe("检索关键词；支持中英文子串"),
        start_local: z.string().optional().describe("可选，本地时间下限，如 2026-08-10 00:00"),
        end_local: z.string().optional().describe("可选，本地时间上限"),
        limit: z.number().int().min(1).max(50).optional().describe("返回条数上限，默认 20"),
      }),
      execute: async ({ query, start_local, end_local, limit }) => {
        const rows = await invoke<FrameRow[]>("search_frames", { query });
        const start = parseLocal(start_local);
        const end = parseLocal(end_local);
        const filtered = rows.filter(
          (f) => (start == null || f.capturedAt >= start) && (end == null || f.capturedAt < end),
        );
        const shown = filtered.slice(0, limit ?? 20);
        onFrames(shown);
        return {
          count: filtered.length,
          shown: shown.length,
          frames: shown.map((f) => frameBrief(f, appName)),
        };
      },
    }),

    list_time_range: tool({
      description:
        "列出某个本地时间范围内的全部屏幕记录概览：总帧数、按应用分布、抽样帧列表。适合「我昨晚在干什么」「下午用了哪些应用」类问题。",
      inputSchema: z.object({
        start_local: z.string().describe("本地时间下限，如 2026-08-09 20:00"),
        end_local: z.string().describe("本地时间上限，如 2026-08-10 00:00"),
        app: z.string().optional().describe("可选，仅看某个应用（应用名或 bundle id）"),
      }),
      execute: async ({ start_local, end_local, app }) => {
        const start = parseLocal(start_local);
        const end = parseLocal(end_local);
        if (start == null || end == null) {
          return { error: "时间格式无法解析，请用 YYYY-MM-DD HH:mm" };
        }
        let rows = await invoke<FrameRow[]>("frames_in_range", {
          startMs: start,
          endMs: end,
          appId: null,
          limit: 3000,
        });
        if (app?.trim()) {
          const q = app.trim().toLowerCase();
          rows = rows.filter(
            (f) => f.appId?.toLowerCase().includes(q) || appName(f.appId).toLowerCase().includes(q),
          );
        }
        const byApp = new Map<string, number>();
        rows.forEach((f) => {
          const k = appName(f.appId);
          byApp.set(k, (byApp.get(k) ?? 0) + 1);
        });
        // 均匀抽样 30 帧给模型做内容参考
        const stride = Math.max(1, Math.floor(rows.length / 30));
        const samples = rows.filter((_, i) => i % stride === 0).slice(0, 30);
        onFrames(samples);
        return {
          total_count: rows.length,
          start_local: fmtLocal(start),
          end_local: fmtLocal(end),
          by_app: [...byApp.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([name, count]) => ({ app: name, frames: count })),
          samples: samples.map((f) => frameBrief(f, appName)),
        };
      },
    }),

    get_frame_text: tool({
      description: "按帧 id 取完整 OCR 文本（检索摘录不够时用来细读某几帧）。单次最多 8 帧。",
      inputSchema: z.object({
        ids: z.array(z.number().int()).min(1).max(8),
      }),
      execute: async ({ ids }) => {
        const rows = await invoke<FrameRow[]>("frames_by_ids", { ids });
        onFrames(rows);
        return rows.map((f) => ({
          id: f.id,
          time_local: fmtLocal(f.capturedAt),
          app: appName(f.appId),
          ocr_text: (f.ocrText ?? "").slice(0, 6000) || "（这一帧没有识别到文字）",
        }));
      },
    }),

    current_time: tool({
      description: "获取当前本地时间。",
      inputSchema: z.object({}),
      execute: async () => ({ now_local: fmtLocal(Date.now()) }),
    }),
  };

  const ctx = resolveContext(settings, "chat");
  if (!ctx) throw new Error("尚未配置 AI 提供商");

  // 本地 CLI：自带 agent 循环、不接受我们的工具定义——改为在模型内部
  // 先检索本地记忆再把上下文塞进 prompt，因此这里不挂 tools
  const isCli = isCliProviderType(ctx.entry.provider);
  return new ToolLoopAgent({
    model: isCli ? buildCliModel(ctx.entry, ctx.model, appName, onFrames) : buildModel(ctx.entry, ctx.model),
    instructions,
    tools,
    // CLI 模型不发起 tool-call（上下文已在模型内部检索并注入），单步即结束
    stopWhen: stepCountIs(isCli ? 1 : 10),
  });
}
