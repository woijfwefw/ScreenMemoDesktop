/**
 * D03 · 时间带的覆盖数据（规格 §2.5）：数据层命令 ai_time_coverage 的包装、归一化、缓存、useTimeCoverage。
 * - 未知命令（老后端，api.isUnknownCommand）/ 范围不对 / tooMany → null，不抛（时间带不画，chip、来源列表照常）；
 * - 模块级缓存：key = `${start}|${end}|${bucketMs}`（start 向下、end 向上取整到桶），window 事件 "sm-storage-updated"（清理 / 导入 / 删除后）清空；
 * - useTimeCoverage：enabled=false 不发请求；窗口变了（运行中变宽）时 500ms 防抖后重取，等新结果期间仍给上一次的覆盖（不闪）。
 * 只有 app id 和数字，没有标题 / 文字；排除的应用在数据层就是 -1。
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "../../platform";
import { isUnknownCommand } from "./api";
import type { TimeRange } from "./turnTimeline";

/** 数据层原样返回的形状（cells 是扁平四元组 [bucketIndex, appIndex, frames, ms]*；appIndex -1 = 无 app / 排除的应用） */
export type CoverageWire = {
  start: number;
  end: number;
  bucketMs: number;
  apps: string[];
  cells: number[];
  firstAt: number | null;
  lastAt: number | null;
  tooMany?: true;
};

export type Coverage = {
  start: number;
  end: number;
  bucketMs: number;
  apps: readonly string[];
  /** 归一化后的四元组（长度是 4 的倍数；坏行丢掉） */
  cells: readonly number[];
  firstAt: number | null;
  lastAt: number | null;
};

const SEC = 1000;
const MIN = 60 * SEC;
/** 可选的桶宽（10 秒 … 60 分钟） */
export const COVERAGE_BUCKETS: readonly number[] = [10 * SEC, 15 * SEC, 30 * SEC, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, 60 * MIN];

/** 选桶：[10s,15s,30s,1m,2m,5m,10m,15m,30m,60m] 里 ≥ (end−start)/4096 的最小值（对话 4 → 5 分钟）；都不够取 60 分钟 */
export function pickBucket(range: TimeRange): number {
  const need = Math.max(0, range.end - range.start) / 4096;
  return COVERAGE_BUCKETS.find((bucket) => bucket >= need) ?? COVERAGE_BUCKETS[COVERAGE_BUCKETS.length - 1];
}

const finite = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** 数据层的结果 → Coverage：字段不对 / tooMany → null；坏的四元组（下标越界、负数、非整数桶号）丢掉 */
export function normalizeCoverage(raw: unknown): Coverage | null {
  if (!raw || typeof raw !== "object") return null;
  const wire = raw as Partial<CoverageWire> & Record<string, unknown>;
  if (wire.tooMany) return null;
  const start = finite(wire.start);
  const end = finite(wire.end);
  const bucketMs = finite(wire.bucketMs);
  if (start == null || end == null || end <= start || bucketMs == null || bucketMs <= 0) return null;
  const apps = Array.isArray(wire.apps) ? wire.apps.map((app) => (typeof app === "string" ? app : String(app ?? ""))) : [];
  const rawCells = Array.isArray(wire.cells) ? wire.cells : [];
  const cells: number[] = [];
  for (let i = 0; i + 3 < rawCells.length; i += 4) {
    const bucket = finite(rawCells[i]);
    const app = finite(rawCells[i + 1]);
    const frames = finite(rawCells[i + 2]);
    const ms = finite(rawCells[i + 3]);
    if (bucket == null || app == null || frames == null || ms == null) continue;
    if (!Number.isInteger(bucket) || bucket < 0 || !Number.isInteger(app) || app < -1 || app >= apps.length) continue;
    if (frames < 0 || ms < 0) continue;
    // 不认识 / 空的应用 id 按「其他」算
    cells.push(bucket, app >= 0 && apps[app] ? app : -1, frames, ms);
  }
  const at = (value: unknown) => {
    const n = finite(value);
    return n == null ? null : n;
  };
  return { start, end, bucketMs, apps, cells, firstAt: at(wire.firstAt), lastAt: at(wire.lastAt) };
}

/** 未知命令（老后端）/ 范围不对 / tooMany → null，不抛；别的错误（库被锁等）照常抛，由调用方决定（useTimeCoverage 当作没有、不缓存） */
export async function getTimeCoverage(args: { start: number; end: number; bucketMs?: number; now?: number }): Promise<Coverage | null> {
  const { start, end } = args;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  try {
    return normalizeCoverage(await invoke("ai_time_coverage", args));
  } catch (error) {
    if (isUnknownCommand(error)) return null;
    const text = error instanceof Error ? error.message : String(error ?? "");
    if (text.includes("时间范围")) return null;
    throw error;
  }
}

/* =====================================================================
   模块级缓存 + useTimeCoverage
   ===================================================================== */

type Request = { key: string; range: TimeRange; start: number; end: number; bucketMs: number };
type Entry = { done: true; value: Coverage | null } | { done: false; promise: Promise<Coverage | null> };

/** 最多记这么多个窗口（一页里的回答数量级；超了丢最早的） */
const CACHE_MAX = 48;
const cache = new Map<string, Entry>();
let version = 0;
const listeners = new Set<() => void>();

/** 清空缓存（数据变了）：挂着的 useTimeCoverage 各自重取一次 */
export function clearTimeCoverageCache(): void {
  cache.clear();
  version += 1;
  listeners.forEach((fn) => fn());
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("sm-storage-updated", clearTimeCoverageCache);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const versionSnapshot = () => version;

/** 窗口 → 这次请求（按桶取整：start 向下、end 向上；请求范围会比窗口略宽，轴和格子只用窗口里的部分） */
export function coverageRequestOf(range: TimeRange): Request {
  const bucketMs = pickBucket(range);
  const start = Math.floor(range.start / bucketMs) * bucketMs;
  const end = Math.max(start + bucketMs, Math.ceil(range.end / bucketMs) * bucketMs);
  return { key: `${start}|${end}|${bucketMs}`, range, start, end, bucketMs };
}

/** 取（同一个 key 的并发请求合成一次）。出错（不是老后端 / 范围不对的那种）不缓存，下次再取 */
export function loadTimeCoverage(request: Request): Promise<Coverage | null> {
  const entry = cache.get(request.key);
  if (entry) return entry.done ? Promise.resolve(entry.value) : entry.promise;
  const owner = version;
  const promise = getTimeCoverage({ start: request.start, end: request.end, bucketMs: request.bucketMs }).then(
    (value) => {
      if (version === owner) {
        cache.set(request.key, { done: true, value });
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
      }
      return value;
    },
    (error) => {
      if (version === owner && cache.get(request.key)?.done === false) cache.delete(request.key);
      throw error;
    },
  );
  cache.set(request.key, { done: false, promise });
  return promise;
}

/** 已有结果（含 null）就同步给；没有 → undefined */
export function cachedTimeCoverage(request: Request): Coverage | null | undefined {
  const entry = cache.get(request.key);
  return entry?.done ? entry.value : undefined;
}

/** 窗口变了以后等这么久再重取（运行中每来一次带区间的调用窗口都可能变宽） */
const REFETCH_DEBOUNCE_MS = 500;

export type TimeCoverageState = {
  coverage: Coverage | null;
  loading: boolean;
  /** 这一次请求已经有结果（含 null）：pending / 占位按它判断，不按 loading */
  resolved: boolean;
  /** coverage 对应的那个窗口（重取期间是上一次的）：轴按它建，免得新窗口配旧覆盖、多出来的部分画成「没有记录」 */
  range: TimeRange | null;
};

type Held = { key: string; owner: string; range: TimeRange; coverage: Coverage | null };

/**
 * 模块级缓存：key = `${start}|${end}|${bucketMs}`（start 向下、end 向上取整到桶）；window 事件 "sm-storage-updated" 清空。
 * enabled=false 不发请求；运行中窗口变宽时 500ms 防抖后重取（等的时候给上一次的结果，resolved 仍为 true）。
 * resolved = 这一次请求已经有结果（含 null）：pending / 占位按它判断，不按 loading。
 * owner = 这个窗口属于哪一轮（turnId）：「上一次的结果」只在同一轮里沿用。assistant-ui 按下标复用消息组件（往上加载更早的
 * 消息时同一个实例换成了另一条），换了轮的不能拿上一条的覆盖和窗口先画、也不防抖——直接占位、马上取
 */
export function useTimeCoverage(range: TimeRange | null, opts: { enabled: boolean; owner?: string }): TimeCoverageState {
  const cacheVersion = useSyncExternalStore(subscribe, versionSnapshot, versionSnapshot);
  const request = range && opts.enabled && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start ? coverageRequestOf(range) : null;
  const key = request?.key ?? null;
  const owner = opts.owner ?? "";
  const [state, setHeld] = useState<Held | null>(null);
  const held = state && state.owner === owner ? state : null;

  useEffect(() => {
    if (!request) return;
    let alive = true;
    const settle = (coverage: Coverage | null) => {
      if (alive) setHeld({ key: request.key, owner, range: request.range, coverage });
    };
    const run = () => {
      loadTimeCoverage(request).then(settle, () => settle(null));
    };
    const cached = cachedTimeCoverage(request);
    if (cached !== undefined) {
      settle(cached);
      return () => {
        alive = false;
      };
    }
    // 已经有上一次的结果、换了窗口：防抖（运行中窗口一直在变宽）；第一次、或缓存被清空后同一窗口重取：马上取
    const debounce = held != null && held.key !== request.key;
    const timer = debounce ? setTimeout(run, REFETCH_DEBOUNCE_MS) : null;
    if (!debounce) run();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // request 由 key 决定；held 只用来判断要不要防抖，不该因为它变了重跑（换了轮 = owner 变了要重跑）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, cacheVersion, owner]);

  if (!request) return { coverage: null, loading: false, resolved: false, range: null };
  if (held && held.key === request.key) return { coverage: held.coverage, loading: cachedTimeCoverage(request) === undefined && cache.has(request.key), resolved: true, range: held.range };
  const cached = cachedTimeCoverage(request);
  if (cached !== undefined) return { coverage: cached, loading: false, resolved: true, range: request.range };
  if (held) return { coverage: held.coverage, loading: true, resolved: true, range: held.range };
  return { coverage: null, loading: true, resolved: false, range: null };
}
