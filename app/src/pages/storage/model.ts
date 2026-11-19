/**
 * 存储页的纯数据层：增长速度、按维护策略推算还能用多久、压缩省下多少、每个应用的单帧大小、按年龄分层。
 * 不依赖 React / i18n / DOM，方便单测。数据来自 storage_overview（帧统计）+ storage_footprint（目录、磁盘）。
 *
 * 几条容易错的地方（调研结论，见 docs/redesign/storage/research）：
 * - 速度只看最近一段（默认 30 天），不用全部历史的平均：开了压缩、刚装、换了用法后，全历史平均都会错得很离谱；
 *   今天还没过完，不算进去；窗口里没开电脑的日子算 0（按日历天平均，才是「每过一天磁盘少多少」）。
 * - 记录不满 MIN_HISTORY_DAYS 天时不推算（谷歌相册的做法），界面说明原因。
 * - 推算按维护策略走：新截图先按原始大小写入，满 compressAfterDays 天后变成压缩后的大小，满 expireAfterDays 天后删掉。
 *   开了过期 → 占用会停在一个上限（plateau），永远写不满时明说。
 * - 已压缩那几天的「原始大小」是估算（≈）：压缩前的文件已经没了，按最近未压缩的单帧平均大小乘帧数。
 */

export const DAY_MS = 86_400_000;
/** 记录天数不到这个数时不推算还能用多久 */
export const MIN_HISTORY_DAYS = 14;
/** 速度窗口（日历天，不含今天） */
export const RATE_WINDOW_DAYS = 30;
/** 推算的上限：超过就说「超过 5 年」 */
export const RUNWAY_CAP_DAYS = 5 * 365;
/** 压缩后的单帧大小：没有实测（还没压过）时按目标大小的这个比例估（JPEG 二分找质量，一般落在目标的 80–95%） */
export const COMPRESSED_FILL = 0.88;
/** 单张目标体积的默认值（KB）：老版本没记下压缩时用的目标，按它算 */
export const DEFAULT_TARGET_KB = 240;

export type StorageDay = {
  day: string;
  count: number;
  bytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
  starredBytes: number;
};

export type StorageApp = { appId: string; count: number; bytes: number; first: number; last: number };
export type StorageAppDay = { appId: string; day: string; count: number; bytes: number };
export type StorageHour = { weekday: number; hour: number; count: number; bytes: number };

export type StorageFrames = {
  count: number;
  bytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
  starredBytes: number;
  first: number | null;
  last: number | null;
  today: number;
};

export type StorageOverview = {
  generatedAt: number;
  frames: StorageFrames;
  days: StorageDay[];
  apps: StorageApp[];
  appDays: StorageAppDay[];
  hours: StorageHour[];
};

export type StorageFootprint = {
  database: number;
  databaseWal: number;
  thumbnails: number;
  backups: number;
  models: number;
  appCache: number;
  other: number;
};

export type StorageFootprintResult = {
  dataDir: string;
  disk: { total: number; free: number } | null;
  footprint: StorageFootprint;
  scannedAt: number;
};

export type MaintenancePolicy = {
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** 本地日期键 YYYY-MM-DD（与 SQLite date(..., 'localtime') 一致） */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 日期键 → 当天本地零点 */
export function dayStart(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** a → b 隔了几个本地日（跨夏令时也准：按日历算，不按 24 小时除） */
export function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split("-").map(Number);
  const [yb, mb, db] = b.split("-").map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / DAY_MS);
}

/** 从 key 往后（负数往前）挪 n 个本地日 */
export function addDays(key: string, n: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return dayKey(new Date(y, m - 1, d + n).getTime());
}

/* ---------------- 单帧大小 ---------------- */

/** 原始（未压缩）截图的单帧平均大小：优先看最近 RATE_WINDOW_DAYS 天未压缩的帧，没有就看全部未压缩的；都没有 → null */
export function rawBytesPerFrame(days: readonly StorageDay[], today: string): number | null {
  const since = addDays(today, -RATE_WINDOW_DAYS);
  let n = 0;
  let b = 0;
  for (const d of days) {
    if (d.day < since) continue;
    n += d.count - d.compressedCount;
    b += d.bytes - d.compressedBytes;
  }
  if (n > 0) return b / n;
  n = 0;
  b = 0;
  for (const d of days) {
    n += d.count - d.compressedCount;
    b += d.bytes - d.compressedBytes;
  }
  return n > 0 ? b / n : null;
}

/** 压缩后的单帧平均大小：有实测用实测，没有按目标大小估 */
/**
 * 压缩后的单帧平均大小。没压过：按目标大小估（目标 × COMPRESSED_FILL）。
 * 压过：用实测平均，再按「现在的目标 / 当时的目标」缩放——改了单张目标体积，估算要跟着变（以前实测一有就不看目标了）。
 * 当时的目标存在上次维护的结果里（lastRun.compressTargetKb）；老数据没有，按默认 240 KB。
 */
export function compressedBytesPerFrame(
  frames: StorageFrames,
  policy: Pick<MaintenancePolicy, "compressTargetKb">,
  measuredTargetKb = DEFAULT_TARGET_KB,
): number {
  if (frames.compressedCount > 0) {
    const measured = frames.compressedBytes / frames.compressedCount;
    return measured * (policy.compressTargetKb / Math.max(1, measuredTargetKb));
  }
  return policy.compressTargetKb * 1024 * COMPRESSED_FILL;
}

/* ---------------- 增长速度 ---------------- */

export type Rate = {
  /** 窗口（日历天，不含今天） */
  windowDays: number;
  /** 窗口里有记录的天数 */
  activeDays: number;
  /** 每个日历天平均新增的帧数 / 字节（按原始大小：这些帧还没到压缩的时候） */
  framesPerDay: number;
  bytesPerDay: number;
  /** 有记录的那些天平均每天多少（「开电脑的日子一天大约多少」） */
  bytesPerActiveDay: number;
};

/**
 * 最近 windowDays 个完整日历天（不含今天）的速度。记录还没那么久时，窗口缩到「第一天 → 昨天」。
 * 一天都没有（今天才装）→ null。
 */
export function recentRate(days: readonly StorageDay[], today: string, windowDays = RATE_WINDOW_DAYS): Rate | null {
  const past = days.filter((d) => d.day < today);
  if (!past.length) return null;
  const first = past[0].day;
  const span = Math.min(windowDays, daysBetween(first, today));
  if (span <= 0) return null;
  const since = addDays(today, -span);
  let frames = 0;
  let bytes = 0;
  let active = 0;
  for (const d of past) {
    if (d.day < since) continue;
    frames += d.count;
    bytes += d.bytes;
    if (d.count > 0) active += 1;
  }
  return {
    windowDays: span,
    activeDays: active,
    framesPerDay: frames / span,
    bytesPerDay: bytes / span,
    bytesPerActiveDay: active ? bytes / active : 0,
  };
}

/* ---------------- 按策略推算 ---------------- */

export type Runway =
  /** 记录太短，不推算 */
  | { kind: "insufficient"; recordedDays: number; needDays: number }
  /** 最近没在录（速度为 0） */
  | { kind: "idle" }
  /** 开了过期：占用停在 ceiling，永远写不满（磁盘还要留出 ceiling 的余量） */
  | { kind: "plateau"; ceiling: number; reachedInDays: number; fits: true }
  /** 会写满：days 天后（> RUNWAY_CAP_DAYS 时 capped） */
  | { kind: "fills"; days: number; capped: boolean; ceiling: number | null };

/**
 * 按维护策略推算「从现在起，截图还能写多久磁盘才满」。
 *
 * 模型（以天为单位，每天新增 rate.framesPerDay 帧）：第 t 天写进来的帧，在第 t + compressAfterDays 天变成压缩后的大小，
 * 在第 t + expireAfterDays 天被删掉（收藏的不受影响：收藏占比很小，忽略）。现有的截图也按同样的规则老化：
 * 还没压缩、已过压缩线的帧下次维护时会变小（这部分省出来的空间算进可用空间），过期线以外的会被删。
 * 只看截图本身；数据库、缩略图跟着帧数慢慢涨，量级小一两个数量级，忽略。
 *
 * free = 现在磁盘剩余；返回 null 表示没有速度数据。
 */
export function projectRunway(input: {
  days: readonly StorageDay[];
  frames: StorageFrames;
  today: string;
  free: number;
  policy: MaintenancePolicy;
  rate?: Rate | null;
  /** 已压缩的那些帧当时用的单张目标体积（KB），见 compressedBytesPerFrame */
  measuredTargetKb?: number;
}): Runway {
  const { days, frames, today, free, policy } = input;
  const recorded = days.length ? daysBetween(days[0].day, today) + 1 : 0;
  if (recorded < MIN_HISTORY_DAYS) return { kind: "insufficient", recordedDays: recorded, needDays: MIN_HISTORY_DAYS };
  const rate = input.rate ?? recentRate(days, today);
  if (!rate || rate.framesPerDay <= 0) return { kind: "idle" };

  const raw = rawBytesPerFrame(days, today) ?? rate.bytesPerDay / Math.max(1e-9, rate.framesPerDay);
  const small = Math.min(raw, compressedBytesPerFrame(frames, policy, input.measuredTargetKb));
  const perDay = rate.framesPerDay;
  const C = policy.compressAfterDays > 0 ? policy.compressAfterDays : Infinity;
  const E = policy.expireAfterDays > 0 ? policy.expireAfterDays : Infinity;
  const CAP = RUNWAY_CAP_DAYS;

  // 现有截图的老化：今天下次维护就能省出来的算进 budget；以后哪天跨过压缩线 / 过期线，那天省出来的记进 freed[n]
  const freed = new Float64Array(CAP + 2);
  const at = (n: number, bytes: number) => {
    if (n >= 1 && n <= CAP && bytes > 0) freed[n] += bytes;
  };
  let reclaim = 0;
  for (const d of days) {
    const age = daysBetween(d.day, today);
    const starredKept = policy.keepStarred ? d.starredBytes : 0;
    const starredCount = policy.keepStarred ? d.starredCount : 0;
    const pending = Math.max(0, d.count - d.compressedCount - starredCount);
    const pendingBytes = pending ? (d.bytes - d.compressedBytes) * (pending / Math.max(1, d.count - d.compressedCount)) : 0;
    const save = Math.max(0, pendingBytes - pending * small);
    const afterCompress = d.bytes - save;
    // 压缩只在压缩线早于过期线时才会发生（C ≥ E：还没到压缩的岁数就先被删了）
    const compresses = C < E;
    if (age >= E) {
      reclaim += d.bytes - starredKept;
    } else if (age >= C) {
      reclaim += save;
      at(E - age, afterCompress - starredKept);
    } else {
      if (compresses) at(C - age, save);
      at(E - age, (compresses ? afterCompress : d.bytes) - starredKept);
    }
  }
  const budget = free + reclaim;

  // 一天一天往前推：第 n 天新写 perDay 帧（原始大小）；n − C 天写的那批今天压缩、n − E 天写的那批今天删掉
  let used = 0;
  for (let n = 1; n <= CAP; n++) {
    used += perDay * raw - freed[n];
    if (C < E && n > C) used -= perDay * (raw - small);
    if (n > E) used -= perDay * (C < E ? small : raw);
    if (used >= budget) return { kind: "fills", days: n, capped: false, ceiling: null };
  }
  if (Number.isFinite(E)) {
    // 稳态：过期线以内的 E 天截图，其中最近 min(C, E) 天是原始大小，更早的是压缩后的大小
    const rawDays = Math.min(C, E);
    const ceiling = perDay * (rawDays * raw + Math.max(0, E - rawDays) * small);
    return { kind: "plateau", ceiling, reachedInDays: Math.max(0, Math.round(E)), fits: true };
  }
  return { kind: "fills", days: CAP, capped: true, ceiling: null };
}

/* ---------------- 压缩省下多少 ---------------- */

export type Savings = {
  /** 已压缩的帧现在占多少 */
  compressedBytes: number;
  /** ≈ 它们压缩前占多少（估算） */
  originalBytes: number;
  /** ≈ 省下多少 */
  savedBytes: number;
};

export function compressionSavings(days: readonly StorageDay[], frames: StorageFrames, today: string): Savings | null {
  if (frames.compressedCount <= 0) return null;
  const raw = rawBytesPerFrame(days, today);
  if (raw == null) return null;
  const original = frames.compressedCount * raw;
  return {
    compressedBytes: frames.compressedBytes,
    originalBytes: original,
    savedBytes: Math.max(0, original - frames.compressedBytes),
  };
}

/** 某一天压缩前大约多大（没压缩的部分按实际，压缩了的部分按 raw 估） */
export function estimatedOriginal(d: StorageDay, raw: number | null): number {
  if (!d.compressedCount || raw == null) return d.bytes;
  return d.bytes - d.compressedBytes + d.compressedCount * raw;
}

/* ---------------- 维护预览（按天） ---------------- */

export type DayFate = {
  day: string;
  /** 距今几天（今天 = 0） */
  age: number;
  /** 这一天按当前策略：保持 / 下次维护会压缩一部分 / 会删掉一部分 */
  fate: "keep" | "compress" | "expire";
  /** 下次维护会省出多少（估算） */
  reclaim: number;
  /** 会被处理的帧数 */
  frames: number;
};

export function dayFates(
  days: readonly StorageDay[],
  frames: StorageFrames,
  today: string,
  policy: MaintenancePolicy,
  measuredTargetKb?: number,
): DayFate[] {
  const raw = rawBytesPerFrame(days, today) ?? 0;
  const small = Math.min(raw, compressedBytesPerFrame(frames, policy, measuredTargetKb));
  const C = policy.compressAfterDays > 0 ? policy.compressAfterDays : Infinity;
  const E = policy.expireAfterDays > 0 ? policy.expireAfterDays : Infinity;
  return days.map((d) => {
    const age = daysBetween(d.day, today);
    const starred = policy.keepStarred ? d.starredCount : 0;
    if (age >= E) {
      return {
        day: d.day,
        age,
        fate: "expire" as const,
        reclaim: policy.keepStarred ? d.bytes - d.starredBytes : d.bytes,
        frames: d.count - starred,
      };
    }
    if (age >= C) {
      const pending = Math.max(0, d.count - d.compressedCount - starred);
      if (pending > 0) {
        const pendingBytes = (d.bytes - d.compressedBytes) * (pending / Math.max(1, d.count - d.compressedCount));
        return { day: d.day, age, fate: "compress" as const, reclaim: Math.max(0, pendingBytes - pending * small), frames: pending };
      }
    }
    return { day: d.day, age, fate: "keep" as const, reclaim: 0, frames: 0 };
  });
}

/* ---------------- 每个应用 ---------------- */

export type AppRow = StorageApp & {
  share: number;
  /** 单帧平均大小 */
  perFrame: number;
  /** 最近 n 天逐日字节（下标 n-1 = 今天） */
  trend: number[];
};

export function appRows(overview: StorageOverview, today: string, trendDays = 30): AppRow[] {
  const total = overview.frames.bytes || 1;
  const keys = Array.from({ length: trendDays }, (_, i) => addDays(today, i - (trendDays - 1)));
  const index = new Map(keys.map((k, i) => [k, i]));
  const trend = new Map<string, number[]>();
  for (const r of overview.appDays) {
    const i = index.get(r.day);
    if (i == null) continue;
    let arr = trend.get(r.appId);
    if (!arr) trend.set(r.appId, (arr = new Array(trendDays).fill(0)));
    arr[i] += r.bytes;
  }
  return overview.apps.map((a) => ({
    ...a,
    share: a.bytes / total,
    perFrame: a.count ? a.bytes / a.count : 0,
    trend: trend.get(a.appId) ?? new Array(trendDays).fill(0),
  }));
}

/* ---------------- 数据目录合计 ---------------- */

export type FootprintPart = { key: keyof StorageFootprint | "screenshots"; bytes: number };

export function footprintParts(screenshots: number, fp: StorageFootprint | null): FootprintPart[] {
  const parts: FootprintPart[] = [{ key: "screenshots", bytes: screenshots }];
  if (!fp) return parts;
  for (const key of ["database", "databaseWal", "thumbnails", "backups", "models", "appCache", "other"] as const) {
    parts.push({ key, bytes: fp[key] });
  }
  return parts;
}

export const footprintTotal = (parts: readonly FootprintPart[]) => parts.reduce((s, p) => s + p.bytes, 0);

/* ---------------- 补齐日历 ---------------- */

/** 从第一天到今天每一天都有一条（没记录的日子补 0），方便按天画 */
export function fillDays(days: readonly StorageDay[], today: string): StorageDay[] {
  if (!days.length) return [];
  const byDay = new Map(days.map((d) => [d.day, d]));
  const out: StorageDay[] = [];
  const last = days[days.length - 1].day > today ? days[days.length - 1].day : today;
  for (let k = days[0].day; k <= last; k = addDays(k, 1)) {
    out.push(byDay.get(k) ?? { day: k, count: 0, bytes: 0, compressedCount: 0, compressedBytes: 0, starredCount: 0, starredBytes: 0 });
  }
  return out;
}

/* ---------------- 格式化 ---------------- */

/** 与 app/src/format.ts 的 fmtSize 一致（1024 进制，标 GB / MB / KB：和 Windows 资源管理器一致） */
export const fmtSize = (bytes: number) => {
  if (bytes <= 0) return "0 KB";
  // 进位按「显示出来的数字」算：1020 MB 写成 1.00 GB，不写四位数的 MB / KB
  if (bytes >= 999.95 * (1 << 20)) return `${(bytes / (1 << 30)).toFixed(2)} GB`;
  if (bytes >= 999.5 * 1024) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

/** 大号数字：拆成 [数字, 单位]，大值少保留一位小数（≥100 GB 不带小数，≥10 GB 一位） */
export function sizeParts(bytes: number): [string, string] {
  if (bytes <= 0) return ["0", "KB"];
  const GB = 1 << 30;
  const MB = 1 << 20;
  if (bytes >= 999.5 * MB) {
    const v = bytes / GB;
    return [v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2), "GB"];
  }
  if (bytes >= 999.5 * 1024) {
    const v = bytes / MB;
    return [v >= 99.95 ? v.toFixed(0) : v.toFixed(1), "MB"];
  }
  return [String(Math.max(1, Math.round(bytes / 1024))), "KB"];
}

/* ---------------- 全页统一的格式（各部分都用这几个，别各写一份） ---------------- */

/** 计数：千分位固定用逗号（和 AppDetail 一致，不跟着系统区域变成 1.234） */
export const fmtCount = (n: number) => Math.round(n).toLocaleString("en-US");

/** 占比：一位小数；大于 0 但不到 0.1% 写「<0.1%」 */
export function fmtShare(part: number, total: number): string {
  if (!(total > 0) || part <= 0) return "0%";
  const p = (part / total) * 100;
  if (p < 0.05) return "<0.1%";
  return `${p.toFixed(1)}%`;
}

/** 短日期：今年写 M/D，别的年份写 YYYY/M/D（ms 或 YYYY-MM-DD） */
export function fmtShortDate(at: number | string, now: number): string {
  const d = typeof at === "string" ? new Date(dayStart(at)) : new Date(at);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

/**
 * 「什么时候」：今天 HH:mm / 昨天 HH:mm / M/D（今年）/ YYYY/M/D。kind 给翻译用（today / yesterday 要包 t()），
 * text 是不需要翻译的那部分（时间或日期）。头条的状态行和刻度卡的「上次维护」都用它：同一个时刻两处写法一样。
 */
export function whenParts(ms: number, now: number): { kind: "today" | "yesterday" | "date"; text: string } {
  const d = new Date(ms);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = dayKey(now);
  const key = dayKey(ms);
  if (key === today) return { kind: "today", text: hm };
  if (key === addDays(today, -1)) return { kind: "yesterday", text: hm };
  return { kind: "date", text: fmtShortDate(ms, now) };
}

/**
 * 放进句子中间的短语：英文首字母改小写（「今天 {time}」的译文 "Today 03:23" 在句中写成 "today 03:23"）；中文原样。
 * lang 由调用方传（model.ts 不依赖 i18n）。
 */
export const inSentence = (s: string, lang: "zh" | "en") => (lang === "en" ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** 上次维护的时间：优先用存下来的真实结果，没有再用 lastRunAt */
export function lastRunTime(settings: { lastRunAt: number | null; lastRun?: { finishedAt: number } | null } | null): number | null {
  return settings?.lastRun?.finishedAt ?? settings?.lastRunAt ?? null;
}

/**
 * 「按原始大小算」的每天新增：最近窗口里已经压过的那几天按原始单帧大小折回去（推算用的是写进来时的大小）。
 * 头条依据行写这个数，和推算的假设一致（直接写 rate.bytesPerDay 会把压过的天算小）。
 */
export function rawBytesPerDay(rate: Rate, rawPerFrame: number | null): number {
  return rawPerFrame == null ? rate.bytesPerDay : rate.framesPerDay * rawPerFrame;
}

/** 每天多少：≥1 GB 写 GB，否则 MB */
export const fmtRate = (bytesPerDay: number) => fmtSize(bytesPerDay);

/* ---------------- 天数 / 时长 ---------------- */

/** 记录了几天：从第一帧那天到今天（含今天），按日历算。整页只用这一个定义（标题、14 天门槛都用它） */
export function recordedDays(days: readonly StorageDay[], today: string): number {
  return days.length ? daysBetween(days[0].day, today) + 1 : 0;
}

/**
 * 粗略时长（只往下取整，不往上凑：232 天说「7 个月」，不说「8 个月」）：
 * < 60 天 → 天；< 2 年 → 月（30 天一月）；否则 → 年（365 天一年）。
 */
export function roughDuration(days: number): { n: number; unit: "day" | "month" | "year" } {
  const d = Math.max(0, Math.floor(days));
  if (d < 60) return { n: d, unit: "day" };
  if (d < 730) return { n: Math.floor(d / 30), unit: "month" };
  return { n: Math.floor(d / 365), unit: "year" };
}
