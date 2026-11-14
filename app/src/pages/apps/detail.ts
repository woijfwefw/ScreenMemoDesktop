/**
 * 应用详情页的纯数据层：app_detail 的结构、时长格式、30 天 / 24 小时序列、柱子几何、窗口标题整理、相似截图折叠。
 * 不依赖 React / DOM，方便单测；需要翻译的格式化函数接收一个 Fmt（默认原样替换占位符）。
 */
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { trendDays, zhFmt, type Fmt } from "./model";

/* ---------------- app_detail 的结构（desktop/data/queries.ts 的 appDetail） ---------------- */

/** 帧数 + 估算的使用时长（毫秒） */
export type Usage = { frames: number; ms: number };
export type DailyUsage = Usage & { day: string };
/** 一个窗口（按 titleKey 聚合；key 为空串 = 没有窗口标题的帧） */
export type WindowStat = Usage & { key: string; lastAt: number };
/** 这个应用占了一成以上画面的已归纳动态 */
export type RelatedSegment = {
  id: number;
  startTime: number;
  endTime: number;
  merged: boolean;
  outputText: string | null;
  structuredJson: string | null;
  categories: string | null;
  /** 这一段里这个应用的帧数 / 全部帧数 */
  appFrames: number;
  allFrames: number;
};
export type AppDetailData = {
  appId: string;
  now: number;
  /** 近 30 天窗口的起点（本地零点） */
  sinceMs: number;
  /** 单次间隔最多计多久（估算说明里用） */
  capMs: number;
  total: { frames: number; bytes: number; firstAt: number | null; lastAt: number | null; activeDays: number };
  today: Usage;
  week: Usage;
  month: Usage;
  /** 近 30 天有记录的日子（升序） */
  daily: DailyUsage[];
  /** 近 30 天按本地小时（24 项） */
  hours: Usage[];
  /** 近 30 天的窗口，按时长降序（最多 40 个） */
  windows: WindowStat[];
  windowCount: number;
  related: RelatedSegment[];
};

/* ---------------- 时长 ---------------- */

/** 时长：「1 小时 12 分」「2 小时」「45 分钟」「不到 1 分钟」；0 = 「—」 */
export function fmtUsage(ms: number, f: Fmt = zhFmt): string {
  if (!(ms > 0)) return "—";
  const total = Math.round(ms / 60_000);
  if (total < 1) return f("不到 1 分钟");
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return f("{m} 分钟", { m });
  return m ? f("{h} 小时 {m} 分", { h, m }) : f("{h} 小时", { h });
}

/** 帧数：「1 帧」/「1,234 帧」 */
export const fmtFrames = (n: number, f: Fmt = zhFmt) =>
  n === 1 ? f("1 帧") : f("{n} 帧", { n: n.toLocaleString("en-US") });

/* ---------------- 序列 ---------------- */

/** 近 30 天逐日（最早 → 今天），没记录的天补 0 */
export function dailySeries(daily: readonly DailyUsage[], now: number): DailyUsage[] {
  const by = new Map(daily.map((d) => [d.day, d]));
  return trendDays(now).map((day) => {
    const d = by.get(day);
    return { day, frames: d?.frames ?? 0, ms: d?.ms ?? 0 };
  });
}

/**
 * 一天里最常用的连续 span 个小时（按时长，跨午夜也算：23–01 点）。
 * 占比不到全天的 1/4、或总共不到 10 分钟时返回 null（说「多在某某点」没有意义）。
 */
export function peakHours(hours: readonly Usage[], span = 2): { from: number; to: number; share: number } | null {
  const total = hours.reduce((s, h) => s + h.ms, 0);
  if (total < 10 * 60_000 || hours.length !== 24) return null;
  let best = -1;
  let bestMs = -1;
  for (let h = 0; h < 24; h++) {
    let ms = 0;
    for (let k = 0; k < span; k++) ms += hours[(h + k) % 24].ms;
    if (ms > bestMs) {
      bestMs = ms;
      best = h;
    }
  }
  const share = bestMs / total;
  if (share < 0.25) return null;
  return { from: best, to: (best + span) % 24, share };
}

/* ---------------- 柱子几何（设备像素，和活动条一样取整） ---------------- */

/**
 * n 根等宽柱子铺满 width（设备像素），柱间 gap：柱宽取整，余数平分到两侧，每根柱子的左边都落在整像素上。
 * 太窄放不下时柱宽至少 1、间隔照样留。
 */
export function columnLayout(width: number, n: number, gap: number): { x: number[]; w: number } {
  if (n <= 0) return { x: [], w: 0 };
  const w = Math.max(1, Math.floor((width - (n - 1) * gap) / n));
  const used = n * w + (n - 1) * gap;
  const left = Math.max(0, Math.floor((width - used) / 2));
  return { x: Array.from({ length: n }, (_, i) => left + i * (w + gap)), w };
}

/** 柱高（设备像素）：线性，按 max 满高；有值的至少 min，看得见 */
export function columnHeight(v: number, max: number, full: number, min: number): number {
  if (!(v > 0) || !(max > 0)) return 0;
  return Math.max(min, Math.round((v / max) * full));
}

/* ---------------- 窗口标题 ---------------- */

/** 与 desktop/data/queries.ts 的 titleKey 一致（测试逐条核对）：不可见字符、空白、开头 / 结尾的未读计数 */
const INVISIBLE_MARKS = /[​-‏‪-‮⁠-⁩﻿]/g;
export function titleKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(INVISIBLE_MARKS, "").replace(/\s+/g, " ").trim();
  s = s.replace(/^[([]\d{1,6}\+?[)\]]\s*/, "").replace(/\s*\(\d{1,6}\+?\)$/, "").trim();
  return s.length > 200 ? s.slice(0, 200) : s;
}

const SUFFIX_SEP = /\s[-–—|·]\s/g;

/**
 * 大多数窗口标题共有的结尾（「 - Google Chrome」「 — Visual Studio Code」）：按帧数加权占一半以上才算。
 * 显示时去掉它，标题里真正有区别的部分才放得下。没有这样的结尾返回 null。
 */
export function commonTitleSuffix(windows: readonly { key: string; frames: number }[]): string | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const w of windows) {
    if (!w.key) continue;
    total += w.frames;
    // 只看最后一个分隔符之后的那段（含分隔符）
    let last = -1;
    for (const m of w.key.matchAll(SUFFIX_SEP)) last = m.index ?? -1;
    if (last <= 0) continue;
    const suffix = w.key.slice(last);
    counts.set(suffix, (counts.get(suffix) ?? 0) + w.frames);
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [s, n] of counts) {
    if (n > bestN) {
      best = s;
      bestN = n;
    }
  }
  return best && total > 0 && bestN / total > 0.5 ? best : null;
}

/**
 * 工具行上直接列成 tab 的窗口：近 30 天时长占这个应用 3% 以上（且至少 1 分钟）的，最多 max 个。
 * row = 要不要出工具行的窗口筛选：值得单独看的窗口有两个以上，或者窗口多到值得给一个「N 个窗口」下拉；
 * 只有一个主窗口加几个零头（Claude 的「选择文件夹」）时整行不出，免得一排看起来能筛、筛了也一样的 tab。
 * more = 还有没列成 tab 的窗口（给「N 个窗口」下拉）。
 */
export function windowTabs(
  windows: readonly WindowStat[],
  monthMs: number,
  max = 3,
): { tabs: WindowStat[]; row: boolean; more: boolean } {
  const floor = Math.max(60_000, 0.03 * monthMs);
  const tabs = windows.filter((w) => w.ms >= floor).slice(0, max);
  const row = tabs.length >= 2 || windows.length > max;
  return { tabs, row, more: row && windows.length > tabs.length };
}

/** 显示用的窗口标题：去掉共有结尾（去完是空的就留原样） */
export function displayTitle(key: string, suffix: string | null): string {
  if (suffix && key.endsWith(suffix) && key.length > suffix.length) return key.slice(0, -suffix.length).trim();
  return key;
}

/* ---------------- 相关动态 ---------------- */

/** app_detail 带回的一条相关动态 → segmentsView.toDaySegment 认得的 SegmentRow（只填它读的字段） */
export function relatedAsSegmentRow(r: RelatedSegment): SegmentRow {
  return {
    id: r.id,
    startTime: r.startTime,
    endTime: r.endTime,
    status: "completed",
    error: null,
    result: { aiProvider: null, aiModel: null, outputText: r.outputText, structuredJson: r.structuredJson, categories: r.categories },
    samples: [],
    samplesTotal: 0,
    merged: r.merged,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
  };
}

/* ---------------- 相似截图折叠 ---------------- */

/** 相邻两帧最多隔多久还能算一组 */
export const SIMILAR_GAP_MS = 5 * 60_000;
/** 一组最多跨多久（一小时的视频折成几张，时间上还看得出先后） */
export const SIMILAR_SPAN_MS = 15 * 60_000;
/**
 * OCR 文字三字片段的 Jaccard 相似度阈值。整屏 OCR 噪声不小：本机实测同一窗口相邻两帧的中位数只有 0.4–0.6
 * （画面真的变了，比如弹出对话框，会掉到 0.1–0.2）；0.7 大约是「只差光标、视频画面、零星几个字」。
 */
export const SIMILAR_TEXT = 0.7;
/** 两帧都没有 OCR 文字时：间隔不超过这么久、文件大小相差不到 10% 才算同一画面 */
const BLANK_GAP_MS = 60_000;
const TEXT_CAP = 6000;

/**
 * OCR 文字 → 三字片段集合（每个片段编成一个 48 位整数，不会撞）。
 * 去掉空白和数字：任务栏时钟、未读数、网速 / CPU 占用这类每帧都在变的数字不该让两张一样的画面显得不同。
 */
export function textSignature(text: string | null | undefined): Set<number> | null {
  if (!text) return null;
  const s = text.replace(/[\s\d０-９]+/g, "");
  if (s.length < 3) return null;
  const n = Math.min(s.length, TEXT_CAP);
  const out = new Set<number>();
  for (let i = 0; i + 3 <= n; i++) out.add((s.charCodeAt(i) * 65536 + s.charCodeAt(i + 1)) * 65536 + s.charCodeAt(i + 2));
  return out;
}

export function jaccard(a: Set<number>, b: Set<number>): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let both = 0;
  for (const x of small) if (big.has(x)) both++;
  const union = a.size + b.size - both;
  return union ? both / union : 1;
}

/**
 * 把一天的帧（新 → 旧）按「同一窗口、内容几乎一样的连续截图」分组：
 * 和组里第一帧（锚）比——同一个窗口（titleKey）、和上一帧隔不到 5 分钟、整组不超过 15 分钟，
 * 且 OCR 文字的三字片段相似度 ≥ 0.8（两帧都没有文字时：隔不到 1 分钟、文件大小相差不到 10%）。
 * 和锚比而不是和上一帧比：慢慢打字、慢慢滚动的一长串不会被一路串成一组。
 * 返回的每组仍是新 → 旧，第一帧是代表（卡片上显示它）。
 */
export function groupSimilar(frames: readonly FrameRow[]): FrameRow[][] {
  const groups: FrameRow[][] = [];
  let cur: FrameRow[] | null = null;
  let anchorKey = "";
  let anchorSig: Set<number> | null = null;
  for (const f of frames) {
    const key = titleKey(f.windowTitle);
    const sig = textSignature(f.ocrText);
    if (cur) {
      const anchor = cur[0];
      const prev = cur[cur.length - 1];
      const near = Math.abs(prev.capturedAt - f.capturedAt) <= SIMILAR_GAP_MS && Math.abs(anchor.capturedAt - f.capturedAt) <= SIMILAR_SPAN_MS;
      if (near && key === anchorKey) {
        const same =
          sig && anchorSig
            ? jaccard(sig, anchorSig) >= SIMILAR_TEXT
            : !sig && !anchorSig &&
              Math.abs(prev.capturedAt - f.capturedAt) <= BLANK_GAP_MS &&
              Math.abs(anchor.fileSize - f.fileSize) <= 0.1 * Math.max(anchor.fileSize, f.fileSize, 1);
        if (same) {
          cur.push(f);
          continue;
        }
      }
    }
    cur = [f];
    groups.push(cur);
    anchorKey = key;
    anchorSig = sig;
  }
  return groups;
}
