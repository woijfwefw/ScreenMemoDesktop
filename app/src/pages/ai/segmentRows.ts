/**
 * D03 · 动态行（规格 §2.11）：数据层命令 ai_segment_rows 的包装（真 app id、全部设备的帧数、代表帧、抽屉用的完整行），
 * 正文的 segApps（C）、来源的 Day One 行（D）都用 useSegmentRows；动态 chip / 议程时段 / 来源行点开走 useOpenSegment（AI 页内抽屉）。
 *
 * - 批量取（≤50 个一批）、模块级缓存（window 事件 "sm-storage-updated" 清空：删帧 / 重建动态之后帧数和代表帧会变）；
 *   库里没有的 id 记成「没有」，不再反复问；
 * - 老后端没有这个命令（未知桌面命令）：useSegmentRows 一直是空 Map（调用方不画应用图标 / 帧数），
 *   useOpenSegment 直接退回 nav.openSegment(day, id)（去动态页定位那张卡片）；
 * - 页内抽屉的开关是 segDrawerStore（SegmentDrawerHost 读）：useOpenSegment 写它，抽屉自己按 full 取根段的完整行，
 *   取不到（老后端 / 段已删）就关掉并退回 nav.openSegment。
 * - 来源的 Day One 行要的短标题（useSegmentTitles）：和动态抽屉头部同一个（eventVM 的 title），用 titles 的轻量行算
 *   （只有状态和归纳结果；full 只给页内抽屉、一次一个 id），只存算好的那一句（不留整行）；和行的缓存一起清。
 */
import { useCallback, useEffect, useMemo } from "react";
import type { SegmentRow } from "../../ai/segments";
import { invoke } from "../../platform";
import { toEventVM } from "../dynamics/eventVM";
import { isUnknownCommand } from "./api";
import { createStore, useAiPageOptional, useStoreSelector, type Store } from "./context";

export type SegRowLite = {
  /** 请求的 id */
  id: number;
  /** 被合并进了还在的根段时是根段 id，否则 = id；抽屉打开的是根段 */
  rootId: number;
  /** 这一段自己的起止（毫秒） */
  startTime: number;
  endTime: number;
  /** 真 app id，按帧数降序；排除的应用、null / 空串不列 */
  apps: string[];
  /** [startTime, endTime) 里全部设备的帧数（和动态页抽屉头部的帧数同一个口径） */
  frameCount: number;
  /** 代表帧：样本里按 position_index 第一张、app 不在排除名单的帧 */
  thumbId: number | null;
};

/** ai_segment_rows({ ids, full? }) 的一行；full=true 时带根段的完整行（daySegments({activity:true}) 同形状） */
export type SegRowWire = SegRowLite & { row?: SegmentRow };

/** 页内动态抽屉开着的那一段（SegmentDrawerHost 读）；切对话、AI 页卸载时清空 */
export type SegDrawerState = {
  /** 从哪一轮打开的（不在消息里打开时为 ""） */
  turnId: string;
  /** 打开的那一段（抽屉按它取根段的完整行：full 给的就是根段） */
  segId: number;
  /** 拿不到完整行时退回 nav.openSegment(day, id) 用（YYYY-MM-DD；不知道时 ""） */
  day: string;
  /** 上一段 / 下一段在这份列表里走（这一轮引用的动态 id） */
  list: readonly number[];
  /** 关上时焦点还给它（还连在文档上的话） */
  returnFocus: HTMLElement | null;
};

export const segDrawerStore: Store<SegDrawerState | null> = createStore<SegDrawerState | null>(null);

/** 每批最多几个 id（数据层也只收 50 个） */
export const SEG_ROWS_BATCH = 50;

/* =====================================================================
   归一化
   ===================================================================== */

const int = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};
const finite = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** 一行 ai_segment_rows 的结果 → SegRowWire；缺 id / 起止的坏行 → null（丢掉） */
export function normalizeSegRow(raw: unknown): SegRowWire | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = int(r.id);
  const startTime = finite(r.startTime);
  const endTime = finite(r.endTime);
  if (id == null || id <= 0 || startTime == null || endTime == null) return null;
  const rootId = int(r.rootId);
  const frameCount = finite(r.frameCount);
  const thumbId = int(r.thumbId);
  const apps = Array.isArray(r.apps) ? [...new Set(r.apps.filter((a): a is string => typeof a === "string" && a.trim() !== ""))] : [];
  const row = r.row && typeof r.row === "object" && int((r.row as Record<string, unknown>).id) != null ? (r.row as SegmentRow) : undefined;
  return {
    id,
    rootId: rootId != null && rootId > 0 ? rootId : id,
    startTime,
    endTime: Math.max(startTime, endTime),
    apps,
    frameCount: frameCount != null && frameCount > 0 ? Math.round(frameCount) : 0,
    thumbId: thumbId != null && thumbId > 0 ? thumbId : null,
    ...(row ? { row } : {}),
  };
}

/** ids → 去重的正整数，保持顺序 */
const cleanIds = (ids: readonly unknown[]): number[] => {
  const out: number[] = [];
  for (const value of ids) {
    const n = int(value);
    if (n != null && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
};

/* =====================================================================
   取数 + 模块缓存
   ===================================================================== */

/** id → 这一行；null = 问过了，库里没有 */
const cache = new Map<number, SegRowLite | null>();
/** id → 写进缓存的序号（useSegmentRows 只在自己那几个 id 变了时重渲染） */
const stamps = new Map<number, number>();
let stampSeq = 0;
/** 清缓存的次数（清过之后问过失败的 id 也要重问） */
let epoch = 0;
const inflight = new Set<number>();
/** 问过但出错了（不是未知命令）：这次不再问，存储变化后再试 */
const failed = new Set<number>();
/** id → 短标题（useSegmentTitles）；"" = 问过了，没有可用的（调用方退回自己的标题） */
const titles = new Map<number, string>();
/** id → 写进 titles 的序号（同 stamps，只是另一份：取到标题不让只看行的组件重渲染） */
const titleStamps = new Map<number, number>();
const titleInflight = new Set<number>();
/** 老后端没有 ai_segment_rows（问过一次就记下，不再每次都在主进程日志里报一次错） */
let unsupported = false;
/** 缓存版本：变了 useSegmentRows 重算 */
const version = createStore(0);
const bump = () => version.set((v) => v + 1);

/** 测试 / "sm-storage-updated" 用：清掉全部缓存（含「老后端」的结论：重启了主进程的话这次就能问到） */
export function clearSegmentRowsCache() {
  cache.clear();
  stamps.clear();
  failed.clear();
  titles.clear();
  titleStamps.clear();
  unsupported = false;
  epoch += 1;
  bump();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("sm-storage-updated", clearSegmentRowsCache);
}

/** 老后端（没有 ai_segment_rows）：调用方据此直接退回老路 */
export const segmentRowsUnsupported = () => unsupported;

/**
 * 调一次 ai_segment_rows（ids 自动去重、截成 ≤50 个一批）。未知命令 → null（老后端，同时记下来）；别的错误照抛。
 * full = 带根段的完整行（页内抽屉用，一次一个 id）；titles = 只要短标题用的轻量行（自己的状态和归纳结果，没有样本 / 窗口标题 /
 * 应用帧数 / 代表帧；被合并进别的段的不给 row）。onBatch：每一批回来就交给调用方（不等全部批次）
 */
export async function fetchSegmentRows(
  ids: readonly number[],
  opts: { full?: boolean; titles?: boolean; onBatch?(rows: readonly SegRowWire[]): void } = {},
): Promise<SegRowWire[] | null> {
  const list = cleanIds(ids);
  if (list.length === 0) return [];
  if (unsupported) return null;
  const out: SegRowWire[] = [];
  for (let i = 0; i < list.length; i += SEG_ROWS_BATCH) {
    const chunk = list.slice(i, i + SEG_ROWS_BATCH);
    let result: unknown;
    try {
      result = await invoke("ai_segment_rows", opts.full ? { ids: chunk, full: true } : opts.titles ? { ids: chunk, titles: true } : { ids: chunk });
    } catch (error) {
      if (isUnknownCommand(error)) {
        unsupported = true;
        bump();
        return null;
      }
      throw error;
    }
    const rows = Array.isArray((result as { rows?: unknown } | null)?.rows) ? (result as { rows: unknown[] }).rows : [];
    const batch: SegRowWire[] = [];
    for (const raw of rows) {
      const row = normalizeSegRow(raw);
      if (row && chunk.includes(row.id)) batch.push(row);
    }
    out.push(...batch);
    opts.onBatch?.(batch);
  }
  return out;
}

const liteOf = ({ row: _row, ...lite }: SegRowWire): SegRowLite => lite;

/** 把缓存里还没有的 id 补上（批量、去重，正在问的不再问） */
function request(ids: readonly number[]) {
  if (unsupported) return;
  const want = ids.filter((id) => !cache.has(id) && !inflight.has(id) && !failed.has(id));
  if (want.length === 0) return;
  want.forEach((id) => inflight.add(id));
  void fetchSegmentRows(want)
    .then((rows) => {
      if (rows == null) return;
      const got = new Map(rows.map((row) => [row.id, row]));
      for (const id of want) {
        cache.set(id, got.has(id) ? liteOf(got.get(id)!) : null);
        stamps.set(id, ++stampSeq);
      }
    })
    .catch(() => {
      want.forEach((id) => failed.add(id));
    })
    .finally(() => {
      want.forEach((id) => inflight.delete(id));
      bump();
    });
}

/** 缓存里的一行（没有 / 还没取到 → undefined） */
export function cachedSegmentRow(id: number): SegRowLite | undefined {
  return cache.get(id) ?? undefined;
}

const EMPTY_ROWS: ReadonlyMap<number, SegRowLite> = new Map();

/** 批量取（≤50 个一批）、模块缓存（"sm-storage-updated" 清空）；未知命令 → 空 Map（老后端）。C 的 segApps、D 的来源行都用它 */
export function useSegmentRows(ids: readonly number[]): ReadonlyMap<number, SegRowLite> {
  const key = cleanIds(ids).join(",");
  // 只看自己这几个 id：别的回答取到了它们的行时这里不重渲染
  const sig = useStoreSelector(version, () => (key ? `${epoch}|${key.split(",").map((id) => stamps.get(Number(id)) ?? 0).join(".")}` : ""));
  useEffect(() => {
    if (key) request(key.split(",").map(Number));
  }, [key, sig]);
  return useMemo(() => {
    if (!key) return EMPTY_ROWS;
    const out = new Map<number, SegRowLite>();
    for (const id of key.split(",").map(Number)) {
      const row = cache.get(id);
      if (row) out.set(id, row);
    }
    return out.size > 0 ? out : EMPTY_ROWS;
    // sig：这几个 id 的缓存变了重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sig]);
}

/* =====================================================================
   短标题（来源的 Day One 行）
   ===================================================================== */

/** eventVM 的标题和应用名无关（应用名只给窗口 / 网页小节用），这里不需要真的应用名 */
const NO_APP_NAME = () => "";

/**
 * 一段的短标题 = 动态页卡片 / 动态抽屉头部的那一个（toEventVM(row).title：v2 的 title；老格式是 toDaySegment 的标题，
 * 「17:46:36-19:49:48，主要跟进 AI 逆向防护研究与桌面应用开发，…」→「AI 逆向防护研究与桌面应用开发」）。
 * 只用这一段自己的完整行：被合并进了别的段（rootId ≠ id）时 full 给的是根段，根段的标题概括的是合并后的整段，
 * 而工具结果的守卫只查过这一段——不拿它。没有行 / 没归纳完 / 算不出来 → ""（调用方退回自己的标题）
 */
export function shortSegTitle(wire: Pick<SegRowWire, "id" | "rootId" | "row">): string {
  const row = wire.row;
  if (!row || wire.rootId !== wire.id || Number(row.id) !== wire.id) return "";
  try {
    const title = toEventVM(row, NO_APP_NAME)?.title;
    return typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  } catch {
    return "";
  }
}

/**
 * 把还没有短标题的 id 补上：ai_segment_rows({ titles: true })（≤50 个一批；轻量行：只有这一段自己的状态和归纳结果，
 * 不带样本的 OCR、窗口标题、应用帧数——full 只给页内抽屉、一次一个 id）。每批回来就先填上那一批（「显示全部」几百段时
 * 前面的行不用等最后一批）；老后端 / 出错 → ""（存储变化后再问）
 */
function requestTitles(ids: readonly number[]) {
  const want = ids.filter((id) => !titles.has(id) && !titleInflight.has(id));
  if (want.length === 0) return;
  const settled = new Set<number>();
  const settle = (got: ReadonlyMap<number, string>, which: Iterable<number> = want) => {
    for (const id of which) {
      if (settled.has(id)) continue;
      settled.add(id);
      titles.set(id, got.get(id) ?? "");
      titleStamps.set(id, ++stampSeq);
    }
  };
  if (unsupported) {
    settle(new Map());
    bump();
    return;
  }
  const at = epoch;
  want.forEach((id) => titleInflight.add(id));
  const onBatch = (rows: readonly SegRowWire[]) => {
    if (at !== epoch || rows.length === 0) return;
    settle(
      new Map(rows.map((wire) => [wire.id, shortSegTitle(wire)])),
      rows.map((wire) => wire.id),
    );
    bump();
  };
  void fetchSegmentRows(want, { titles: true, onBatch })
    .then((rows) => {
      if (at !== epoch) return;
      // 库里没有的 id（这一批没回来）：""
      settle(new Map((rows ?? []).map((wire) => [wire.id, shortSegTitle(wire)])));
    })
    .catch(() => {
      if (at === epoch) settle(new Map());
    })
    .finally(() => {
      want.forEach((id) => titleInflight.delete(id));
      // 问的途中清了缓存（重新归纳 / 删帧）：这次的结果可能是旧的，丢掉重问——等着的组件的 sig 不会再变，不能指望它们来问
      if (at !== epoch) requestTitles(want);
      bump();
    });
}

const EMPTY_TITLES: ReadonlyMap<number, string> = new Map();

/**
 * 来源 Day One 行的短标题（和动态抽屉同一个，见 shortSegTitle）。返回问完了的 id → 标题（"" = 没有，用自己的）；
 * 还在问的 id 不在 Map 里（调用方先留空行，不先写长标题再换成短的）。模块缓存，"sm-storage-updated" 清空（重新归纳后标题会变）
 */
export function useSegmentTitles(ids: readonly number[]): ReadonlyMap<number, string> {
  const key = cleanIds(ids).join(",");
  const sig = useStoreSelector(version, () => (key ? `${epoch}|${key.split(",").map((id) => titleStamps.get(Number(id)) ?? 0).join(".")}` : ""));
  useEffect(() => {
    if (key) requestTitles(key.split(",").map(Number));
  }, [key, sig]);
  return useMemo(() => {
    if (!key) return EMPTY_TITLES;
    const out = new Map<number, string>();
    for (const id of key.split(",").map(Number)) {
      const title = titles.get(id);
      if (title != null) out.set(id, title);
    }
    return out.size > 0 ? out : EMPTY_TITLES;
    // sig：这几个 id 的标题变了重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sig]);
}

/* =====================================================================
   打开动态
   ===================================================================== */

const pad2 = (n: number) => String(n).padStart(2, "0");
/** 本地日 YYYY-MM-DD（nav.openSegment 要的） */
export const segmentDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

/**
 * 打开动态：AI 页内抽屉（SegmentDrawerHost）；ai_segment_rows 不可用时退回 nav.openSegment(day, id)（去动态页定位）。
 * list = 这一轮引用的动态 id（抽屉里的上一段 / 下一段在里面走）；turnId 可选（从哪一轮打开的）
 */
export function useOpenSegment(turnId?: string): (seg: { id: number; day: string }, list?: readonly number[]) => void {
  const nav = useAiPageOptional()?.nav;
  return useCallback(
    (seg: { id: number; day: string }, list?: readonly number[]) => {
      if (!nav) return;
      if (unsupported) {
        nav.openSegment(seg.day, seg.id);
        return;
      }
      const ids = cleanIds(list ?? []);
      const focus = typeof document !== "undefined" ? document.activeElement : null;
      segDrawerStore.set({
        turnId: turnId ?? "",
        segId: seg.id,
        day: seg.day,
        list: ids.includes(seg.id) ? ids : [seg.id],
        returnFocus: focus && focus !== document.body && typeof (focus as HTMLElement).focus === "function" ? (focus as HTMLElement) : null,
      });
    },
    [nav, turnId],
  );
}
