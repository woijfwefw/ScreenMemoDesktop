/**
 * 应用页表格的纯数据层：行模型、排序、筛选、时间与大小格式化、近 30 天趋势。
 * 不依赖 React / i18n / DOM，方便单测；需要翻译的格式化函数接收一个 Fmt（默认原样替换占位符）。
 */
import type { AppDailyCount, AppStatEx, FrameRow } from "../../types";

export const TREND_DAYS = 30;
/** 最近一帧距今不到 3 分钟 = 正在截屏（引擎按间隔截，30 秒刷新一次，留足余量） */
export const LIVE_MS = 180_000;
export const DAY_MS = 86_400_000;

/** 页面拿到的数据：app_overview 失败时退回 app_stats，此时 daily / latest 为 null（对应列显示「—」） */
export type OverviewData = {
  apps: AppStatEx[];
  daily: AppDailyCount[] | null;
  latest: FrameRow[] | null;
};

export type SortKey = "name" | "count" | "size" | "avg" | "last" | "first" | "days";
export type SortState = { key: SortKey; desc: boolean };
export const DEFAULT_SORT: SortState = { key: "last", desc: true };
const SORT_KEYS: SortKey[] = ["name", "count", "size", "avg", "last", "first", "days"];

export type AppRowModel = {
  appId: string;
  /** 显示名（排序 / 筛选用） */
  name: string;
  count: number;
  totalSize: number;
  lastCapturedAt: number;
  firstCapturedAt: number | null;
  activeDays: number | null;
  /** 每帧平均大小 */
  avg: number;
  /** 占全部帧数的比例 0..1 */
  share: number;
  /** 占比条宽度（相对帧数最多的应用），3..100 */
  barPct: number;
  /** 近 30 天逐日帧数，下标 29 = 今天；数据缺失时为 null */
  trend: number[] | null;
  latest: FrameRow | null;
};

export type TableModel = {
  rows: AppRowModel[];
  totalFrames: number;
  totalSize: number;
  /** 今天有记录的应用数 */
  todayApps: number;
  /** 全表单日最大帧数（趋势柱共用同一刻度） */
  globalMax: number;
  /** 近 30 天的日期键，从最早到今天 */
  days: string[];
};

const pad = (n: number) => String(n).padStart(2, "0");

/** 本地日期键 YYYY-MM-DD（与 SQLite date(..., 'localtime') 一致） */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 趋势窗口起点：今天往前 29 天的本地零点（窗口 = 含今天的 30 个本地日） */
export function trendSinceMs(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (TREND_DAYS - 1)).getTime();
}

/** 近 30 天的日期键（最早 → 今天）。逐日构造 Date，跨夏令时也不会错位 */
export function trendDays(now: number): string[] {
  const d = new Date(now);
  return Array.from({ length: TREND_DAYS }, (_, i) =>
    localDayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (TREND_DAYS - 1) + i).getTime()),
  );
}

/**
 * 数据签名（30 秒轮询用：没变就不 setState，整表不重渲染）。除了帧数与最近时间，还要盖住两类「帧数不变、内容变了」：
 * - OCR 稍后才回填 ocr_text：隐私 / NSFW 判定靠它，最近一帧要据此重新决定是否模糊；
 * - 历史压缩改写 file_path 与 file_size：旧路径的文件已被删掉，大小与合计也变了。
 */
export function overviewSignature(d: OverviewData): string {
  const apps = d.apps
    .map((a) => `${a.appId}:${a.count}:${a.totalSize}:${a.lastCapturedAt}:${a.firstCapturedAt ?? ""}:${a.activeDays ?? ""}`)
    .join("|");
  const latest =
    d.latest == null
      ? "-"
      : d.latest.map((f) => `${f.appId ?? ""}:${f.id}:${f.absPath}:${f.ocrText == null ? -1 : f.ocrText.length}`).join("|");
  return `${d.daily == null ? "s" : "o"}#${apps}#${latest}`;
}

/**
 * 近 30 天柱图的几何（单位：设备像素）。每天占整数个设备像素、柱宽与间隔也是整数，
 * 配合 crispEdges，任何起点（125% 下的小数位置也一样）都画成等宽柱，不会一宽一窄。
 * dayCss = 这一档每天大约占几个 CSS 像素（只往下取整，总宽不超过 30 × dayCss）。
 */
export function sparkGeometry(dayCss: number, dpr: number) {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const gap = Math.max(1, Math.round(d));
  const pitch = Math.max(gap + 2, Math.floor(dayCss * d + 1e-6));
  const width = TREND_DAYS * pitch - gap;
  const height = Math.round(20 * d);
  return { dpr: d, gap, pitch, bar: pitch - gap, width, height, cssWidth: width / d, cssHeight: height / d };
}
export type SparkGeometry = ReturnType<typeof sparkGeometry>;

export function buildTable(data: OverviewData, nameOf: (appId: string) => string, now: number): TableModel {
  const days = trendDays(now);
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const trends = new Map<string, number[]>();
  let globalMax = 0;
  if (data.daily) {
    for (const row of data.daily) {
      const i = dayIndex.get(row.day);
      if (i == null) continue;
      let arr = trends.get(row.appId);
      if (!arr) trends.set(row.appId, (arr = new Array<number>(TREND_DAYS).fill(0)));
      arr[i] += row.count;
      if (arr[i] > globalMax) globalMax = arr[i];
    }
  }
  const latestBy = new Map<string, FrameRow>();
  for (const f of data.latest ?? []) {
    const key = f.appId ?? "";
    const prev = latestBy.get(key);
    if (!prev || f.capturedAt > prev.capturedAt || (f.capturedAt === prev.capturedAt && f.id > prev.id)) latestBy.set(key, f);
  }
  let totalFrames = 0;
  let totalSize = 0;
  let maxCount = 0;
  for (const a of data.apps) {
    totalFrames += a.count;
    totalSize += a.totalSize;
    if (a.count > maxCount) maxCount = a.count;
  }
  const todayStart = startOfLocalDay(now);
  let todayApps = 0;
  const rows = data.apps.map((a): AppRowModel => {
    if (a.lastCapturedAt >= todayStart) todayApps += 1;
    return {
      appId: a.appId,
      name: nameOf(a.appId),
      count: a.count,
      totalSize: a.totalSize,
      lastCapturedAt: a.lastCapturedAt,
      firstCapturedAt: a.firstCapturedAt ?? null,
      activeDays: a.activeDays ?? null,
      avg: a.count > 0 ? a.totalSize / a.count : 0,
      share: totalFrames > 0 ? a.count / totalFrames : 0,
      barPct: maxCount > 0 ? Math.max(3, (100 * a.count) / maxCount) : 3,
      trend: data.daily ? trends.get(a.appId) ?? new Array<number>(TREND_DAYS).fill(0) : null,
      latest: data.latest ? latestBy.get(a.appId) ?? null : null,
    };
  });
  return { rows, totalFrames, totalSize, todayApps, globalMax, days };
}

/** 大小写不敏感的子串匹配：显示名或应用 id */
export function filterRows(rows: AppRowModel[], query: string): AppRowModel[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => r.name.toLowerCase().includes(q) || r.appId.toLowerCase().includes(q));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function sortValue(r: AppRowModel, key: SortKey): number {
  switch (key) {
    case "count": return r.count;
    case "size": return r.totalSize;
    case "avg": return r.avg;
    case "last": return r.lastCapturedAt;
    case "first": return r.firstCapturedAt ?? -Infinity;
    case "days": return r.activeDays ?? -Infinity;
    default: return 0;
  }
}

/** 排序；并列时按最近一帧降序、再按名称 */
export function sortRows(rows: AppRowModel[], sort: SortState): AppRowModel[] {
  const dir = sort.desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    let v = sort.key === "name" ? collator.compare(a.name, b.name) : sortValue(a, sort.key) - sortValue(b, sort.key);
    if (Number.isNaN(v)) v = 0;
    if (v !== 0) return v * dir;
    return b.lastCapturedAt - a.lastCapturedAt || collator.compare(a.name, b.name);
  });
}

/** 点表头：同一列翻转方向；新列名称默认升序，其余默认降序 */
export function nextSort(cur: SortState, key: SortKey): SortState {
  if (cur.key === key) return { key, desc: !cur.desc };
  return { key, desc: key !== "name" };
}

export function parseSort(raw: string | null | undefined): SortState {
  if (!raw) return DEFAULT_SORT;
  try {
    const v = JSON.parse(raw) as Partial<SortState>;
    if (v && SORT_KEYS.includes(v.key as SortKey) && typeof v.desc === "boolean") return { key: v.key as SortKey, desc: v.desc };
  } catch {
    /* 坏数据：回默认 */
  }
  return DEFAULT_SORT;
}

/** 趋势柱高（viewBox 单位，满高 18）：全表同一对数刻度，有帧的天至少 3，1 帧也看得见 */
export function sparkHeight(n: number, globalMax: number): number {
  if (n <= 0) return 0;
  if (globalMax <= 1) return 18;
  return Math.max(3, Math.round((18 * Math.log1p(n)) / Math.log1p(globalMax)));
}

/* ---------------- 格式化 ---------------- */

export type Fmt = (zh: string, vars?: Record<string, string | number>) => string;
/** 默认：原样中文，只替换占位符（单测与非 React 环境用） */
export const zhFmt: Fmt = (zh, vars = {}) => zh.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

export const fmtSize = (bytes: number) => {
  if (bytes <= 0) return "0 KB";
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(2)} GB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

export const fmtPct = (share: number) => {
  const p = share * 100;
  if (p > 0 && p < 0.1) return "<0.1%";
  return `${p.toFixed(1)}%`;
};

export const fmtClock = (ms: number, seconds = false) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ""}`;
};

/** 完整日期时间（悬停提示）：2026/11/10 15:27:21 */
export const fmtDateTime = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${fmtClock(ms, true)}`;
};

/** M月D日（同年）/ YYYY/M/D（跨年） */
export function fmtDate(ms: number, now: number, f: Fmt = zhFmt): string {
  const d = new Date(ms);
  if (d.getFullYear() !== new Date(now).getFullYear()) return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return f("{m}月{d}日", { m: d.getMonth() + 1, d: d.getDate() });
}

/** 最近：刚刚 / N 分钟前 / N 小时前（当天 6 小时内）/ 今天 HH:mm / 昨天 HH:mm / M月D日 / YYYY/M/D */
export function fmtLast(ms: number, now: number, f: Fmt = zhFmt): string {
  const diff = now - ms;
  if (diff < 60_000) return f("刚刚");
  if (diff < 3_600_000) return f("{n} 分钟前", { n: Math.floor(diff / 60_000) });
  const today = startOfLocalDay(now);
  if (ms >= today) {
    if (diff < 6 * 3_600_000) return f("{n} 小时前", { n: Math.floor(diff / 3_600_000) });
    return f("今天 {time}", { time: fmtClock(ms) });
  }
  if (ms >= startOfLocalDay(today - 1)) return f("昨天 {time}", { time: fmtClock(ms) });
  return fmtDate(ms, now, f);
}

/** 首次：今天 HH:mm / 昨天 / M月D日 / YYYY/M/D */
export function fmtFirst(ms: number, now: number, f: Fmt = zhFmt): string {
  const today = startOfLocalDay(now);
  if (ms >= today) return f("今天 {time}", { time: fmtClock(ms) });
  if (ms >= startOfLocalDay(today - 1)) return f("昨天");
  return fmtDate(ms, now, f);
}

/** 趋势格的日期：11月9日 */
export function fmtDayKey(day: string, f: Fmt = zhFmt): string {
  const [, m, d] = day.split("-").map(Number);
  return f("{m}月{d}日", { m, d });
}
