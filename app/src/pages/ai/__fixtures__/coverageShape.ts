/**
 * 合成夹具：按「对话 4」查询窗口（2026-11-09 00:00 – 11-17 16:24，周一起）的形状造的时间带覆盖数据（5 分钟桶）。
 * 只有形状：哪几天有记录、每天大概几点到几点、夜里 6–24 小时的断口、整天没有记录的 11/09 和 11/15；
 * 应用是中性的 app.alpha … app.golf，用量是确定性的伪随机块。不带任何用户数据。
 * 全部用本地时间构造，和机器时区无关。
 */
import type { Coverage } from "../timeCoverage";
import type { TimeRange } from "../turnTimeline";

export const at = (m: number, d: number, h = 0, min = 0, s = 0) => new Date(2026, m - 1, d, h, min, s).getTime();

/** 这一轮的开始（也是「本周」串的结束） */
export const CONV4_STARTED = at(11, 17, 16, 24);
/** 查询窗口：上周一 0 点 – 这一轮开始 */
export const CONV4_WINDOW: TimeRange = { start: at(11, 9), end: CONV4_STARTED };
/** 周一起（ISO） */
export const CONV4_WEEK_START = 1;
export const BUCKET_MS = 5 * 60_000;

/** 每天有记录的时段（本地）；11/11 中午有一段 1.5 小时的空白（< 6h，留在日段里） */
export const CONV4_DAYS: readonly { from: number; to: number }[] = [
  { from: at(11, 10, 13, 55, 53), to: at(11, 10, 23, 10) },
  { from: at(11, 11, 9, 30), to: at(11, 11, 12, 0) },
  { from: at(11, 11, 13, 30), to: at(11, 11, 23, 50) },
  { from: at(11, 12, 10, 0), to: at(11, 12, 23, 30) },
  { from: at(11, 13, 9, 0), to: at(11, 13, 22, 0) },
  { from: at(11, 14, 13, 40), to: at(11, 14, 23, 20, 8) },
  { from: at(11, 16, 9, 36), to: at(11, 16, 22, 9) },
  { from: at(11, 17, 8, 14), to: at(11, 17, 16, 23) },
];

export const CONV4_APPS = ["app.alpha", "app.bravo", "app.charlie", "app.delta", "app.echo", "app.foxtrot", "app.golf"] as const;

/** 确定性的伪随机（LCG） */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/**
 * 覆盖数据：每个有记录的桶一个主导应用（8 帧、4 分钟）+ 有时一个次要应用（2 帧、40 秒）；
 * 主导应用按块连着用（3–14 个桶一块），偶尔是「其他」（-1）。头一帧 11/10 13:55:53，最后一帧 11/17 16:23
 */
export function conv4Coverage(): Coverage {
  const random = rng(4);
  const start = CONV4_WINDOW.start;
  const cells: number[] = [];
  let app = 0;
  let left = 0;
  for (const day of CONV4_DAYS) {
    const b0 = Math.floor((day.from - start) / BUCKET_MS);
    const b1 = Math.floor((day.to - 1 - start) / BUCKET_MS);
    for (let b = b0; b <= b1; b += 1) {
      if (left <= 0) {
        const pick = random();
        app = pick < 0.08 ? -1 : Math.floor(pick * CONV4_APPS.length) % CONV4_APPS.length;
        left = 3 + Math.floor(random() * 12);
      }
      left -= 1;
      const minor = random() < 0.3 ? (app + 1 + Math.floor(random() * (CONV4_APPS.length - 1))) % CONV4_APPS.length : null;
      const row: [number, number, number, number][] = [[b, app, 8, 240_000]];
      if (minor != null && minor !== app) row.push([b, minor, 2, 40_000]);
      row.sort((x, y) => x[1] - y[1]);
      for (const quad of row) cells.push(...quad);
    }
  }
  return {
    start,
    end: start + Math.ceil((CONV4_WINDOW.end - start) / BUCKET_MS) * BUCKET_MS,
    bucketMs: BUCKET_MS,
    apps: [...CONV4_APPS],
    cells,
    firstAt: CONV4_DAYS[0].from,
    lastAt: at(11, 17, 16, 23),
  };
}

/** 小工具：从四元组造 Coverage（测试里手写几个桶用） */
export function coverageOf(range: TimeRange, bucketMs: number, apps: readonly string[], quads: readonly [number, number, number, number][], edges?: { firstAt?: number | null; lastAt?: number | null }): Coverage {
  const cells = quads.flat();
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  for (const [bucket, , frames] of quads) {
    if (frames <= 0) continue;
    const bs = range.start + bucket * bucketMs;
    if (firstAt == null || bs < firstAt) firstAt = bs;
    if (lastAt == null || bs + bucketMs - 1 > lastAt) lastAt = bs + bucketMs - 1;
  }
  return {
    start: range.start,
    end: range.end,
    bucketMs,
    apps: [...apps],
    cells,
    firstAt: edges?.firstAt !== undefined ? edges.firstAt : firstAt,
    lastAt: edges?.lastAt !== undefined ? edges.lastAt : lastAt,
  };
}
