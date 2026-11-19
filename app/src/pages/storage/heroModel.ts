/**
 * 头条（Hero）的纯逻辑：90 天后 ScreenMemo 净增多少、磁盘快满的判断、整盘分段条的设备像素分配、
 * 「上次维护」时间、年月、维护策略的说法。不依赖 React / i18n / DOM，方便单测。
 *
 * 90 天净增（projectGrowth）和 model.ts 的 projectRunway 用同一套假设：
 * - 速度 = 最近一段的日历天平均（recentRate），新截图按原始大小写入；
 * - 满 compressAfterDays 天变成压缩后的大小，满 expireAfterDays 天删掉（新截图里的收藏占比很小，忽略）；
 * - 现有截图也按同样的规则老化：已过压缩线还没压的，下次维护就变小；已过过期线的，下次维护就删（保留收藏时收藏不删）；
 * - 记录不满 MIN_HISTORY_DAYS 天不推算（返回 null）；只算截图本身。
 * 所以「推算 N 天后写满」⇔「N 天后净增 ≥ 现在的可用空间」（单测核对）。
 * 唯一的区别：过期线不晚于压缩线（例如 180 天后压缩、保留 30 天）时，截图到不了压缩那天就删了，这里不再算压缩省下的那份。
 */
import {
  MIN_HISTORY_DAYS,
  addDays,
  compressedBytesPerFrame,
  daysBetween,
  rawBytesPerFrame,
  recentRate,
  type MaintenancePolicy,
  type Rate,
  type Runway,
  type StorageDay,
  type StorageFrames,
} from "./model";

/** 整盘条上「N 天后约 +X」的 N */
export const GROWTH_HORIZON_DAYS = 90;
/** 推算还能记多久少于这么多天 → 磁盘快满了 */
export const LOW_RUNWAY_DAYS = 30;
/** 可用空间少于整盘的这个比例 → 磁盘快满了 */
export const LOW_FREE_RATIO = 0.05;

/**
 * 按当前维护策略，horizon 天后截图一共比现在多（正）或少（负）多少字节。
 * 记录不满 MIN_HISTORY_DAYS 天、或没有速度数据 → null（和还能记多久一样，不推算）。
 */
export function projectGrowth(input: {
  days: readonly StorageDay[];
  frames: StorageFrames;
  today: string;
  policy: MaintenancePolicy;
  rate?: Rate | null;
  horizon?: number;
}): number | null {
  const { days, frames, today, policy } = input;
  const horizon = Math.max(0, Math.floor(input.horizon ?? GROWTH_HORIZON_DAYS));
  const recorded = days.length ? daysBetween(days[0].day, today) + 1 : 0;
  if (recorded < MIN_HISTORY_DAYS) return null;
  const rate = input.rate === undefined ? recentRate(days, today) : input.rate;
  if (!rate) return null;

  const perDay = Math.max(0, rate.framesPerDay);
  const raw = rawBytesPerFrame(days, today) ?? (perDay > 0 ? rate.bytesPerDay / perDay : 0);
  const small = Math.min(raw, compressedBytesPerFrame(frames, policy));
  const C = policy.compressAfterDays > 0 ? policy.compressAfterDays : Infinity;
  const E = policy.expireAfterDays > 0 ? policy.expireAfterDays : Infinity;
  /** 压缩在过期之前发生，才有压缩这一步 */
  const compresses = C < E;
  const within = (n: number) => n >= 1 && n <= horizon;

  let net = 0;
  // 现有截图的老化
  for (const d of days) {
    const age = daysBetween(d.day, today);
    const starredKept = policy.keepStarred ? d.starredBytes : 0;
    const starredCount = policy.keepStarred ? d.starredCount : 0;
    const uncompressed = Math.max(0, d.count - d.compressedCount);
    const pending = Math.max(0, uncompressed - starredCount);
    const pendingBytes = pending ? (d.bytes - d.compressedBytes) * (pending / Math.max(1, uncompressed)) : 0;
    const save = compresses ? Math.max(0, pendingBytes - pending * small) : 0;
    if (age >= E) {
      // 下次维护就删
      net -= Math.max(0, d.bytes - starredKept);
    } else if (age >= C) {
      // 已过压缩线：下次维护就压；以后到了过期线再删
      net -= save;
      if (within(E - age)) net -= Math.max(0, d.bytes - save - starredKept);
    } else {
      if (compresses && within(C - age)) net -= save;
      if (within(E - age)) {
        const left = compresses && within(C - age) ? d.bytes - save : d.bytes;
        net -= Math.max(0, left - starredKept);
      }
    }
  }
  // 以后每天新写进来的：第 n 天写 perDay 帧（原始大小），C 天后变小，E 天后删掉
  for (let n = 1; n <= horizon; n++) {
    net += perDay * raw;
    if (compresses && n > C) net -= perDay * (raw - small);
    if (n > E) net -= perDay * (compresses ? small : raw);
  }
  return net;
}

/** 磁盘快满了：推算的还能记多久不到 30 天，或者可用空间不到整盘的 5% */
export function isLowDisk(runway: Runway | null, disk: { total: number; free: number } | null): boolean {
  if (runway?.kind === "fills" && !runway.capped && runway.days < LOW_RUNWAY_DAYS) return true;
  return !!disk && disk.total > 0 && disk.free / disk.total < LOW_FREE_RATIO;
}

/* ---------------- 整盘分段条 ---------------- */

export type DiskSegKey = "app" | "other" | "growth" | "free";
export type DiskSeg = { key: DiskSegKey; bytes: number };

/**
 * 整盘的四段：ScreenMemo / 其他文件 / 90 天后约 +X（从可用里划出来）/ 剩下的可用。
 * growth ≤ 0 或没有推算 → 没有那一段；growth 超过可用 → 那一段占满可用（fillsWithin = true）。
 */
export function diskSegments(
  disk: { total: number; free: number },
  app: number,
  growth: number | null,
): { segs: DiskSeg[]; other: number; carved: number; fillsWithin: boolean } {
  const free = Math.max(0, Math.min(disk.free, disk.total));
  const other = Math.max(0, disk.total - free - app);
  const want = growth != null && growth > 0 ? growth : 0;
  const carved = Math.min(free, want);
  const segs: DiskSeg[] = [
    { key: "app", bytes: Math.max(0, app) },
    { key: "other", bytes: other },
    { key: "growth", bytes: carved },
    { key: "free", bytes: free - carved },
  ];
  return { segs, other, carved, fillsWithin: want > 0 && want >= free };
}

/**
 * 把 values 按比例分到 widthDev 个设备像素里（整数），非零段之间留 gapDev。
 * 非零段至少 minDev（太小也要看得见）；为 0 的段宽 0、不占间隔。返回每段的整数宽度，总和 + 间隔 = widthDev。
 */
export function splitBar(widthDev: number, gapDev: number, values: readonly number[], minDev = 1): number[] {
  const out = values.map(() => 0);
  const live = values.map((v, i) => (v > 0 ? i : -1)).filter((i) => i >= 0);
  if (!live.length || widthDev <= 0) return out;
  const avail = Math.max(0, Math.floor(widthDev) - gapDev * (live.length - 1));
  const sum = live.reduce((s, i) => s + values[i], 0);
  const ideal = live.map((i) => (values[i] / sum) * avail);
  const w = ideal.map((x) => Math.max(minDev, Math.floor(x)));
  let diff = avail - w.reduce((s, x) => s + x, 0);
  // 多出来的像素给小数部分最大的段；超了就从最宽的段里扣（不扣到 minDev 以下）
  const byRemainder = live.map((_, k) => k).sort((a, b) => ideal[b] - Math.floor(ideal[b]) - (ideal[a] - Math.floor(ideal[a])) || a - b);
  for (let k = 0; diff > 0; k = (k + 1) % byRemainder.length, diff--) w[byRemainder[k]] += 1;
  while (diff < 0) {
    let widest = -1;
    for (let k = 0; k < w.length; k++) if (w[k] > minDev && (widest < 0 || w[k] > w[widest])) widest = k;
    if (widest < 0) break;
    w[widest] -= 1;
    diff++;
  }
  live.forEach((i, k) => (out[i] = w[k]));
  return out;
}

/** 占整盘的百分比：一位小数，太小写 <0.1%（0 写 0%） */
export function fmtShare(part: number, whole: number): string {
  if (!(whole > 0) || part <= 0) return "0%";
  const p = (part / whole) * 100;
  if (p < 0.1) return "<0.1%";
  return `${p >= 99.95 ? "100" : p.toFixed(1)}%`;
}

/* ---------------- 时间 ---------------- */

const pad = (n: number) => String(n).padStart(2, "0");

/** 「上次维护」的时间：今天 / 昨天写时分，更早写月/日，不是今年再带年 */
export type WhenLabel =
  | { kind: "today" | "yesterday"; hm: string }
  | { kind: "date"; md: string }
  | { kind: "year"; ymd: string };

export function whenLabel(ms: number, now: number): WhenLabel {
  const d = new Date(ms);
  const n = new Date(now);
  const key = (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = key(n);
  if (key(d) === today) return { kind: "today", hm };
  if (key(d) === addDays(today, -1)) return { kind: "yesterday", hm };
  if (d.getFullYear() === n.getFullYear()) return { kind: "date", md: `${d.getMonth() + 1}/${d.getDate()}` };
  return { kind: "year", ymd: `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}` };
}

/** 年月：中文「2027 年 7 月」，英文「Jul 2027」 */
export function monthLabel(ms: number, lang: "zh" | "en"): string {
  const d = new Date(ms);
  if (lang === "zh") return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
  return new Intl.DateTimeFormat("en", { year: "numeric", month: "short" }).format(d);
}

/* ---------------- 维护策略的说法 ---------------- */

/** i18n 键 + 占位符：Hero 用 tf(key, vars) 翻译。键是中文原文 */
export type Phrase = { key: string; vars?: Record<string, string | number> };

/** 「30 天后压缩」/「1 年后压缩」；不压缩 → null（整句换一个模板） */
export function compressPhrase(days: number): Phrase | null {
  if (!(days > 0)) return null;
  if (days === 365) return { key: "1 年后压缩" };
  return { key: "{n} 天后压缩", vars: { n: days } };
}

/** 「永不过期」/「保留 180 天」/「保留 1 年」/「保留 2 年」（和维护设置下拉的选项同一套键） */
export function expirePhrase(days: number): Phrase {
  if (!(days > 0)) return { key: "永不过期" };
  if (days === 365) return { key: "保留 1 年" };
  if (days === 730) return { key: "保留 2 年" };
  return { key: "保留 {n} 天", vars: { n: days } };
}
