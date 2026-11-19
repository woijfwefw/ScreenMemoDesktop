/**
 * 存储页右栏（设备与位置 + 一周里的记录时段）的纯逻辑：不依赖 React / i18n / DOM，方便单测。
 *
 * - 一周从哪天开始：跟界面语言 + 系统区域走（Intl.Locale 的 week info），读不到时中文周一、英文周日；
 * - 打卡格：7 × 24 格按帧数分 5 档（非零值按分位切），0 = 空格；
 * - 最集中的时段：帧数最多的那一格；
 * - 路径中间省略：拆成「头 + 最后一段」，头部放不下时省略号落在中间，盘符 / 开头和目录名都看得见。
 */
import type { StorageHour } from "./model";

/** 0 = 周日 … 6 = 周六（同 Date.getDay() 和 SQLite strftime('%w')） */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/* ---------------- 一周从哪天开始 ---------------- */

/**
 * 星期用的区域：系统语言和界面语言是同一种语言时照系统的（en-GB、zh-TW 带着各自的地区习惯），
 * 否则用界面语言的默认区域（中文 zh-CN、英文 en-US）。
 */
export function weekLocale(ui: "zh" | "en", nav: string | undefined | null): string {
  const n = (nav ?? "").trim();
  if (n && n.toLowerCase().split(/[-_]/)[0] === ui) return n.replace(/_/g, "-");
  return ui === "zh" ? "zh-CN" : "en-US";
}

type WeekInfo = { firstDay?: number };
type LocaleWithWeek = Intl.Locale & { getWeekInfo?: () => WeekInfo; weekInfo?: WeekInfo };

/**
 * 一周的第一天（0 = 周日）。`Intl.Locale#getWeekInfo()`（旧版 Chromium 是 `weekInfo` 属性）的 firstDay 是 1–7（7 = 周日）。
 * 读不到时：中文周一，其他周日。
 */
export function firstWeekday(locale: string, ui: "zh" | "en"): Weekday {
  try {
    const loc = new Intl.Locale(locale) as LocaleWithWeek;
    const info = typeof loc.getWeekInfo === "function" ? loc.getWeekInfo() : loc.weekInfo;
    const fd = info?.firstDay;
    if (typeof fd === "number" && Number.isInteger(fd) && fd >= 1 && fd <= 7) return (fd % 7) as Weekday;
  } catch {
    /* 区域写法不认识：走下面的默认 */
  }
  return ui === "zh" ? 1 : 0;
}

/** 从 first 开始的一周七天（0 = 周日） */
export function weekOrder(first: number): Weekday[] {
  const f = ((Math.floor(first) % 7) + 7) % 7;
  return Array.from({ length: 7 }, (_, i) => ((f + i) % 7) as Weekday);
}

/** 星期的短名（下标 0 = 周日）：zh-CN「周一」、zh-TW「週一」、en「Mon」 */
export function weekdayNames(locale: string): string[] {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat(locale, { weekday: "short" });
  } catch {
    fmt = new Intl.DateTimeFormat("en-US", { weekday: "short" });
  }
  // 2024-01-07 是周日（本地时间构造，不受时区影响）
  return Array.from({ length: 7 }, (_, w) => fmt.format(new Date(2024, 0, 7 + w)));
}

/* ---------------- 打卡格 ---------------- */

export type PunchCell = { weekday: Weekday; hour: number; count: number; bytes: number };

/** storage_overview.hours（只有有帧的格子）→ 完整的 7 × 24（下标 [weekday][hour]，没有的补 0） */
export function punchGrid(hours: readonly StorageHour[]): PunchCell[][] {
  const grid = Array.from({ length: 7 }, (_, w) =>
    Array.from({ length: 24 }, (_, h) => ({ weekday: w as Weekday, hour: h, count: 0, bytes: 0 })),
  );
  for (const r of hours) {
    const w = Math.floor(r.weekday);
    const h = Math.floor(r.hour);
    if (w < 0 || w > 6 || h < 0 || h > 23) continue;
    const c = grid[w][h];
    c.count += Math.max(0, r.count || 0);
    c.bytes += Math.max(0, r.bytes || 0);
  }
  return grid;
}

/**
 * 5 档的分界（4 个数）：非零值从小到大排好，第 k 个分界取第 k/5 分位（最近秩：第 ⌈n·k/5⌉ 个）。
 * 值 v 落在第 1 + #{分界 < v} 档。没有非零值时返回 []。
 */
export function quantileThresholds(values: readonly number[], bins = 5): number[] {
  const vals = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!vals.length) return [];
  const n = vals.length;
  return Array.from({ length: bins - 1 }, (_, i) => vals[Math.max(0, Math.ceil((n * (i + 1)) / bins) - 1)]);
}

/** 某个值落在第几档：0 = 没有记录（空格），1–5 = 由少到多（1 + 比它小的分界个数） */
export function shadeOf(v: number, th: readonly number[], bins = 5): number {
  if (!(v > 0)) return 0;
  let k = 1;
  for (const t of th) if (v > t) k += 1;
  return Math.min(bins, k);
}

/**
 * 整张格子的档位（[weekday][hour]）。
 * 全部非零格的帧数都一样（分不出多少）时一律放中间档，不假装有「最多」「最少」；否则按分位分 1–5。
 */
export function punchShades(grid: readonly (readonly PunchCell[])[], bins = 5): number[][] {
  const vals = grid.flat().map((c) => c.count);
  const nz = vals.filter((v) => v > 0);
  const flat = nz.length > 0 && nz.every((v) => v === nz[0]);
  const th = quantileThresholds(vals, bins);
  return grid.map((row) => row.map((c) => (c.count > 0 && flat ? Math.ceil(bins / 2) : shadeOf(c.count, th, bins))));
}

/** 每一档的帧数范围（图例的悬停说明）：[下限, 上限]，这一档没有格子时为 null */
export function shadeRanges(grid: readonly (readonly PunchCell[])[], shades: readonly (readonly number[])[], bins = 5): ([number, number] | null)[] {
  const out: ([number, number] | null)[] = Array.from({ length: bins }, () => null);
  grid.forEach((row, w) =>
    row.forEach((c, h) => {
      const s = shades[w]?.[h] ?? 0;
      if (s < 1) return;
      const r = out[s - 1];
      out[s - 1] = r ? [Math.min(r[0], c.count), Math.max(r[1], c.count)] : [c.count, c.count];
    }),
  );
  return out;
}

/**
 * 帧数最多的那一格（副标题「最集中：周二 10–11 时」）。
 * 并列时取占用大的；再并列取一周里靠前的（按 first 开始的顺序）、一天里早的。没有任何帧时 null。
 */
export function peakSlot(grid: readonly (readonly PunchCell[])[], first: number = 1): PunchCell | null {
  let best: PunchCell | null = null;
  for (const w of weekOrder(first)) {
    for (const c of grid[w] ?? []) {
      if (!(c.count > 0)) continue;
      if (!best || c.count > best.count || (c.count === best.count && c.bytes > best.bytes)) best = c;
    }
  }
  return best;
}

/** 每个小时（全周合计）的帧数 / 占用：格子上方的细柱 */
export function hourTotals(grid: readonly (readonly PunchCell[])[]): { count: number; bytes: number }[] {
  return Array.from({ length: 24 }, (_, h) =>
    grid.reduce((s, row) => ({ count: s.count + (row[h]?.count ?? 0), bytes: s.bytes + (row[h]?.bytes ?? 0) }), { count: 0, bytes: 0 }),
  );
}

/**
 * 键盘在格子里走（行 = 显示顺序里的第几天，列 = 小时）：
 * ← → 换小时（到头接上一天 / 下一天），↑ ↓ 换天，Home / End 到这一天的 0 / 23 时，Ctrl+Home / End 到整张的第一格 / 最后一格。
 * 不认识的键返回 null。
 */
export function moveCell(pos: { row: number; hour: number }, key: string, ctrl = false): { row: number; hour: number } | null {
  const { row, hour } = pos;
  switch (key) {
    case "ArrowLeft":
      return hour > 0 ? { row, hour: hour - 1 } : row > 0 ? { row: row - 1, hour: 23 } : { row, hour };
    case "ArrowRight":
      return hour < 23 ? { row, hour: hour + 1 } : row < 6 ? { row: row + 1, hour: 0 } : { row, hour };
    case "ArrowUp":
      return { row: Math.max(0, row - 1), hour };
    case "ArrowDown":
      return { row: Math.min(6, row + 1), hour };
    case "Home":
      return ctrl ? { row: 0, hour: 0 } : { row, hour: 0 };
    case "End":
      return ctrl ? { row: 6, hour: 23 } : { row, hour: 23 };
    default:
      return null;
  }
}

type Pos = { row: number; hour: number };
const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

/**
 * 打卡格的一次按键：返回新的光标和键盘提示开不开；不处理的键返回 null（不拦默认行为）。
 * - Esc：有提示（键盘的或悬停的，tip = true）就收起，光标留着；没有提示不拦（交给外层）；
 * - 还没走过（没有光标、提示也没开）：第一次按方向键只在起点（start）亮出提示，不挪；
 * - 之后按 moveCell 走。
 */
export function punchKey(
  st: { cursor: Pos | null; kbd: boolean; tip: boolean },
  start: Pos,
  key: string,
  ctrl = false,
): { cursor: Pos | null; kbd: boolean } | null {
  if (key === "Escape") return st.tip ? { cursor: st.cursor, kbd: false } : null;
  if (!st.kbd && !st.cursor) return NAV_KEYS.has(key) ? { cursor: start, kbd: true } : null;
  const next = moveCell(st.cursor ?? start, key, ctrl);
  return next ? { cursor: next, kbd: true } : null;
}

/* ---------------- 路径 ---------------- */

/**
 * 中间省略用：把路径拆成「头」和「尾」（尾 = 分隔符 + 最后一段，末尾的分隔符不算一段）。
 * 界面上头部可以缩成「C:\Users\…」，尾部「\ScreenMemoDesktop」永远完整显示。
 * 没有分隔符时整个当尾部。
 */
export function splitPath(path: string): { head: string; tail: string } {
  const p = path ?? "";
  let end = p.length;
  while (end > 1 && /[\\/]/.test(p[end - 1])) end -= 1;
  const body = p.slice(0, end);
  const cut = Math.max(body.lastIndexOf("\\"), body.lastIndexOf("/"));
  if (cut <= 0) return { head: "", tail: p };
  return { head: p.slice(0, cut), tail: p.slice(cut) };
}

/* ---------------- 设备 ---------------- */

/** 设备平台 → 显示名（专有名词，不翻译）与图标类别 */
export function platformInfo(platform: string): { label: string; kind: "desktop" | "phone" } {
  const p = (platform || "").toLowerCase();
  switch (p) {
    case "windows":
    case "win32":
      return { label: "Windows", kind: "desktop" };
    case "macos":
    case "darwin":
      return { label: "macOS", kind: "desktop" };
    case "linux":
      return { label: "Linux", kind: "desktop" };
    case "android":
      return { label: "Android", kind: "phone" };
    case "ios":
    case "ipados":
      return { label: p === "ios" ? "iOS" : "iPadOS", kind: "phone" };
    default:
      return { label: platform || "", kind: "desktop" };
  }
}
