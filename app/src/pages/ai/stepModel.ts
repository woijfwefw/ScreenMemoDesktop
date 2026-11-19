/**
 * S05「表格」：过程列表里每一行（ProcessRow）点开后那张表的行模型——纯逻辑，无 React。
 *
 * 数据只读两样：这一行每次调用交给模型的那一份（toolContext.ts stepContext，只加字段）和调用参数（搜索词、范围、应用）。
 * 守卫（截图现在能不能看、动态文字现在还干不干净）不在这里判断：调用方传进 gate 函数（RowTable 里由 useEvidence 的 hook 给）。
 * - 翻动态：几页按 id 去重拼起来（翻页重叠时留第一次）；
 * - 截图文字：同一个参数签名（去掉 offset / limit）的几页合成「一次搜索」；按词的读数和 toolPresenter 给 QueryGrid 的 row.queries 同一个口径；
 *   按截图 = 各次结果的帧并集，带上返回过它的词；命中处（KWIC）从截图文字现算；
 * - 其余：按截图 / 每条描述 × 它的截图 / 完整总结的每一步 / 应用用时 / 每次失败。
 */
import type { RawPart, ToolStep } from "./toolPresenter";
import { callRange, toolErrorOf, toolNameOf } from "./toolPresenter";
import type { CtxDescription, CtxFrame, CtxStepItem, SegCheck, StepContext } from "./toolContext";
import { stepContext } from "./toolContext";
import { categoryKeyOf } from "../../ai/segmentResult";
import { localDay, parseLocalTime } from "./useEvidence";
import type { TimeRange } from "./turnTimeline";

export type Gate = "show" | "pending" | "gone";
/** 动态 / 描述文字的守卫：调用时没发的、没有字的直接 show；其余按这次调用记下的筛查依据重筛 */
export type SegGateFn = (withheld: boolean, mark: string, check: SegCheck | null) => Gate;

/* =====================================================================
   这一轮的动态标题（所属动态那一列 / 上提那一行用）
   ===================================================================== */

export type TurnSegTitles = ReadonlyMap<number, { title: string; check: SegCheck | null; start: number | null; end: number | null }>;

const isToolPart = (part: RawPart | null | undefined): part is RawPart =>
  !!part && typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool");

/**
 * 这一轮里每段动态的标题 / 起止：search_segments 的 segments[]、get_segment_result 的结果（摘要没发的不取标题，只有起止）。
 * 先出现的为准；先出现的没有标题、后来的有时补上标题。显示前照样要过 useSegChecks(check)
 */
export function turnSegTitles(rawParts: readonly RawPart[]): TurnSegTitles {
  const out = new Map<number, { title: string; check: SegCheck | null; start: number | null; end: number | null }>();
  const put = (id: number, title: string, check: SegCheck | null, startLocal: string, endLocal: string) => {
    if (!(id > 0)) return;
    const prev = out.get(id);
    if (prev && (prev.title || !title)) return;
    const start = parseLocalTime(startLocal);
    const end = parseLocalTime(endLocal);
    out.set(id, {
      title,
      check: title ? check : null,
      start: prev?.start ?? start,
      end: prev?.end ?? (end != null && start != null && end < start ? start : end),
    });
  };
  for (const part of rawParts) {
    if (!isToolPart(part) || part.state !== "output-available" || toolErrorOf(part)) continue;
    const name = toolNameOf(part);
    if (name !== "search_segments" && name !== "get_segment_result") continue;
    const ctx = stepContext(part, { cli: false, rulesChanged: false });
    if (ctx?.kind === "segments") {
      for (const s of ctx.segments) put(s.id, s.withheld ? "" : s.title, s.check, s.startLocal, s.endLocal);
    } else if (ctx?.kind === "segmentResult") {
      const s = ctx.segment;
      put(s.id, s.withheld ? "" : s.title, s.check, s.startLocal, s.endLocal);
    }
  }
  return out;
}

/* =====================================================================
   通用
   ===================================================================== */

/** 一次成功调用和它交给模型的那一份 */
export type Call = { step: ToolStep; ctx: StepContext };

/** 行里成功、有内容的调用（失败的、还在跑的没有 ctx） */
export const callsOf = (members: readonly ToolStep[], ctxs: readonly (StepContext | null)[]): Call[] =>
  members.flatMap((step, i) => (ctxs[i] ? [{ step, ctx: ctxs[i]! }] : []));

const inputOf = (part: RawPart): Record<string, any> => {
  const input = part.input ?? part.rawInput;
  return input && typeof input === "object" && !Array.isArray(input) ? input : {};
};
const outputOf = (part: RawPart): Record<string, any> =>
  part.output && typeof part.output === "object" && !Array.isArray(part.output) ? part.output : {};
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** 参数签名（翻页认同一次查询）：去掉 offset / limit，键排序后的 JSON（同 toolPresenter.querySignature） */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
export function querySig(step: ToolStep): string {
  const { offset: _offset, limit: _limit, ...rest } = inputOf(step.part);
  return `${step.name}|${stableJson(rest)}`;
}

/** 参数没通过校验（同 toolPresenter 的 INVALID_INPUT） */
export const INVALID_INPUT = /^Invalid input for (?:tool )?[\w-]+:/;

/* =====================================================================
   翻动态 search_segments
   ===================================================================== */

export type SegRowModel = {
  key: string;
  id: number;
  start: number | null;
  end: number | null;
  startLocal: string;
  endLocal: string;
  /** 分钟（读不出起止为 null） */
  minutes: number | null;
  title: string;
  body: string;
  appNames: string[];
  samples: number | null;
  status: "summarized" | "pending" | "failed" | "none";
  /** 类别全是「离开」 */
  away: boolean;
  withheld: boolean;
  check: SegCheck | null;
  gate: Gate;
};

/** 几页按 id 去重拼起来（翻页重叠时留第一次）；gate = gone 的不进 rows，只计数 */
export function segmentRows(calls: readonly Call[], segGate: SegGateFn): { rows: SegRowModel[]; gone: number } {
  const seen = new Set<number>();
  const rows: SegRowModel[] = [];
  let gone = 0;
  for (const { ctx } of calls) {
    if (ctx.kind !== "segments") continue;
    for (const s of ctx.segments) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      const start = parseLocalTime(s.startLocal);
      const end = parseLocalTime(s.endLocal);
      const mark = s.title || s.body;
      const gate = segGate(s.withheld, mark, s.check);
      if (gate === "gone") {
        gone += 1;
        continue;
      }
      const cats = s.categories.map(categoryKeyOf);
      rows.push({
        key: `s${s.id}`,
        id: s.id,
        start,
        end,
        startLocal: s.startLocal,
        endLocal: s.endLocal,
        minutes: start != null && end != null ? Math.max(0, (end - start) / 60_000) : null,
        title: s.title,
        body: s.body,
        appNames: s.apps,
        samples: s.sampleCount,
        status: s.status,
        away: cats.length > 0 && cats.every((c) => c === "idle"),
        withheld: s.withheld,
        check: s.check,
        gate,
      });
    }
  }
  return { rows, gone };
}

/** 翻动态的读数：Σ count、最后一个成功页的 total_count、几页（同一 offset 只算一次）、摘要没发的段数 */
export function segmentFacts(calls: readonly Call[]): { given: number; total: number | null; pages: number; skipped: number } {
  let given = 0;
  let total: number | null = null;
  let skipped = 0;
  const offsets = new Set<number>();
  for (const { step, ctx } of calls) {
    given += ctx.facts.count ?? 0;
    total = ctx.facts.total ?? total;
    offsets.add(num(inputOf(step.part).offset) ?? 0);
    skipped += Math.max(0, Math.floor(num(outputOf(step.part).skipped_segments) ?? 0));
  }
  return { given, total, pages: offsets.size, skipped };
}

/* =====================================================================
   截图文字 search_screenshots_ocr
   ===================================================================== */

/** 一次搜索（同一个参数签名的几页合一） */
export type OcrSearch = {
  sig: string;
  q: string;
  range: TimeRange | null;
  app: string | null;
  /** 最后一页的 total_count */
  total: number | null;
  /** 各页 count 之和 */
  given: number;
  /** 成功的次数（含翻页） */
  calls: number;
  frames: CtxFrame[];
};

export function ocrSearches(calls: readonly Call[], startedAt: number | null): OcrSearch[] {
  const bySig = new Map<string, OcrSearch>();
  for (const { step, ctx } of calls) {
    const sig = querySig(step);
    const input = inputOf(step.part);
    let s = bySig.get(sig);
    if (!s) {
      s = {
        sig,
        q: text(input.query),
        range: callRange(step.name, input, step.part.output, startedAt),
        app: text(input.app) || null,
        total: null,
        given: 0,
        calls: 0,
        frames: [],
      };
      bySig.set(sig, s);
    }
    const out = outputOf(step.part);
    s.calls += 1;
    s.given += num(out.count) ?? 0;
    s.total = num(out.total_count) ?? s.total;
    if (ctx.kind === "frames") s.frames.push(...ctx.frames);
  }
  return [...bySig.values()];
}

export type OcrTermRow = {
  key: string;
  q: string;
  /** 各签名 total_count（没有用 count）之和 */
  hits: number;
  given: number;
  calls: number;
  searches: OcrSearch[];
  /** 各次范围的最早起点 / 最晚终点 */
  s0: number | null;
  s1: number | null;
  /** 各次限定的应用（去重） */
  apps: string[];
  /** 这个词命中的帧（各次结果的并集，按出现先后） */
  frameIds: number[];
};

/** 按词：每个词一行（读数和 toolPresenter 的 row.queries 同一个口径） */
export function ocrTermRows(searches: readonly OcrSearch[]): OcrTermRow[] {
  const byQ = new Map<string, OcrTermRow>();
  for (const s of searches) {
    let row = byQ.get(s.q);
    if (!row) {
      row = { key: `q:${s.q}`, q: s.q, hits: 0, given: 0, calls: 0, searches: [], s0: null, s1: null, apps: [], frameIds: [] };
      byQ.set(s.q, row);
    }
    row.hits += s.total ?? s.given;
    row.given += s.given;
    row.calls += s.calls;
    row.searches.push(s);
    if (s.range) {
      row.s0 = row.s0 == null ? s.range.start : Math.min(row.s0, s.range.start);
      row.s1 = row.s1 == null ? s.range.end : Math.max(row.s1, s.range.end);
    }
    if (s.app && !row.apps.includes(s.app)) row.apps.push(s.app);
    for (const f of s.frames) if (!row.frameIds.includes(f.id)) row.frameIds.push(f.id);
  }
  return [...byQ.values()];
}

/** 一张截图（帧并集里的一项） */
export type FrameItem = {
  key: string;
  id: number;
  timeLocal: string;
  at: number | null;
  /** 工具结果里的应用显示名 */
  app: string;
  /** 交给模型的文字（摘录 220 字 / 细读的全文） */
  text: string;
  note: string;
  /** 返回过它的词（按出现先后；按时间列截图的没有） */
  queries: string[];
  /** 所属动态（看动态截图：这次调用的 segment_id） */
  segmentId: number | null;
};

/** 各次结果的帧并集（按 id，留第一次的文字），带上返回过它的词 */
export function frameUnion(sources: readonly { frames: readonly CtxFrame[]; q?: string; segmentId?: number | null }[]): FrameItem[] {
  const byId = new Map<number, FrameItem>();
  for (const src of sources) {
    for (const f of src.frames) {
      let item = byId.get(f.id);
      if (!item) {
        item = {
          key: `f${f.id}`,
          id: f.id,
          timeLocal: f.timeLocal,
          at: parseLocalTime(f.timeLocal),
          app: f.app,
          text: f.text,
          note: f.note,
          queries: [],
          segmentId: src.segmentId ?? null,
        };
        byId.set(f.id, item);
      } else if (!item.text && f.text) {
        item.text = f.text;
      }
      if (src.q && !item.queries.includes(src.q)) item.queries.push(src.q);
    }
  }
  return [...byId.values()];
}

/* ---------- 命中处（KWIC） ---------- */

export type Kwic = { before: string; match: string; after: string; count: number };

const BEFORE = 16;
const AFTER = 24;

/** 不分大小写找（toLowerCase 改了长度时退回区分大小写） */
function finder(hay: string) {
  const lower = hay.toLowerCase();
  const same = lower.length === hay.length;
  return (needle: string, from = 0) => (same ? lower.indexOf(needle.toLowerCase(), from) : hay.indexOf(needle, from));
}

/**
 * 命中处：空白折成一个空格；按 queries 的顺序找第一个出现的词（拉丁字母不分大小写）；前文最多 16 字（从开头截断不加省略号，
 * CSS 左侧渐隐）、后文最多 24 字、count = 这个词在全文里出现几次；都找不到 → 退回摘录前 40 字，count 0
 */
export function kwicOf(source: string, queries: readonly string[], excerpt: string = source): Kwic {
  const hay = source.replace(/\s+/g, " ").trim();
  const find = finder(hay);
  for (const raw of queries) {
    const q = raw.replace(/\s+/g, " ").trim();
    if (!q) continue;
    const idx = find(q);
    if (idx < 0) continue;
    let count = 0;
    for (let at = idx; at >= 0; at = find(q, at + q.length)) count += 1;
    return {
      before: hay.slice(Math.max(0, idx - BEFORE), idx),
      match: hay.slice(idx, idx + q.length),
      after: hay.slice(idx + q.length, idx + q.length + AFTER),
      count,
    };
  }
  return { before: "", match: "", after: excerpt.replace(/\s+/g, " ").trim().slice(0, 40), count: 0 };
}

/** 摘录里有没有这个词（不分大小写） */
export const excerptHas = (excerpt: string, q: string | undefined): boolean => !!q && finder(excerpt.replace(/\s+/g, " "))(q.replace(/\s+/g, " ").trim()) >= 0;

/* =====================================================================
   按画面内容找 search_ai_image_meta
   ===================================================================== */

export type MetaItem = {
  key: string;
  desc: CtxDescription;
  /** 这条描述的一张截图（老结果没有 frame_ids 时 null） */
  frameId: number | null;
  start: number | null;
  end: number | null;
};

export function metaItems(calls: readonly Call[]): MetaItem[] {
  const out: MetaItem[] = [];
  const seen = new Set<string>();
  // 一行 = 一条描述 × 它的一张截图。同一段里两条描述的范围可能共用边上那张截图：两条都要列（key 带描述的序号，不只是段 + 帧）。
  // 只在同一次查询的几页之间去重（翻页重叠）：caption 的「交给 AI N 条描述」是各次调用的 count 之和，换个说法再搜拿到的同一条照列。
  // 序号按出现顺序给：流式中新来的页 / 调用排在后面，已有行的 key 不变
  const sigIds = new Map<string, number>();
  const descIds = new Map<string, number>();
  for (const { step, ctx } of calls) {
    if (ctx.kind !== "descriptions") continue;
    const sig = querySig(step);
    let g = sigIds.get(sig);
    if (g == null) {
      g = sigIds.size;
      sigIds.set(sig, g);
    }
    for (const desc of ctx.items) {
      const identity = `${g}\u0000${desc.segmentId}\u0000${desc.startLocal}\u0000${desc.endLocal}\u0000${desc.text}`;
      let d = descIds.get(identity);
      if (d == null) {
        d = descIds.size;
        descIds.set(identity, d);
      }
      const start = parseLocalTime(desc.startLocal);
      const end = parseLocalTime(desc.endLocal);
      const ids = desc.frameIds.length > 0 ? desc.frameIds : [null];
      for (const frameId of ids) {
        const key = `m${desc.segmentId}:${d}:${frameId ?? "-"}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, desc, frameId, start, end });
      }
    }
  }
  return out;
}

/* =====================================================================
   完整总结 get_segment_result
   ===================================================================== */

export type SummaryStepRow = CtxStepItem & { key: string };

export const summaryRows = (items: readonly CtxStepItem[]): SummaryStepRow[] => items.map((item, i) => ({ ...item, key: `p${i}` }));

/* =====================================================================
   应用用时 get_app_usage
   ===================================================================== */

/** 名字 → 应用 id：在候选 id 里找 appName(id) === name 的第一个；name 本身就是 id 也认；找不到 null（画字母头像） */
export function appIdOfName(name: string, candidates: Iterable<string>, appName: (id: string | null) => string): string | null {
  const want = name.trim();
  if (!want) return null;
  const list = [...candidates];
  for (const id of list) if (id === want || appName(id) === want) return id;
  // 工具结果里的应用名是 AI 照窗口写的（「QQ」「Electron」），应用清单没解析出名字时显示名是去掉 .exe 的 id（「qq」）：不分大小写再对一次
  const low = want.toLowerCase();
  for (const id of list) if (id.toLowerCase() === low || appName(id).toLowerCase() === low || id.toLowerCase().replace(/\.exe$/, "") === low) return id;
  return null;
}

/** 应用用时里的百分比：>0 且 <1% 写「<1%」 */
export function pctText(part: number, whole: number, locale: string): string {
  if (!(whole > 0) || !(part >= 0)) return "";
  const ratio = part / whole;
  if (ratio > 0 && ratio < 0.01) return "<1%";
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(ratio);
}

/* =====================================================================
   失败
   ===================================================================== */

export type FailRow = { key: string; n: number; rawError: string; error: string; input: Record<string, any> };

/** 没恢复的失败：每次一行；sameRaw = 每次的原话都和步骤行那句人话一字不差 */
export function failRows(members: readonly ToolStep[], rowError: string | undefined, errorText: (raw: string) => string): { rows: FailRow[]; sameRaw: boolean } {
  const rows = members
    .filter((step) => step.status === "error")
    .map((step, i) => ({
      key: step.key,
      n: i + 1,
      rawError: step.rawError ?? "",
      error: step.rawError ? errorText(step.rawError) : (step.error ?? ""),
      input: inputOf(step.part),
    }));
  const sameRaw = rows.length > 0 && rows.every((r) => r.rawError === (rowError ?? ""));
  return { rows, sameRaw };
}

/** 重试过的那几次（行成功）：原话 + 是不是参数没通过校验 */
export const retryAttempts = (members: readonly ToolStep[]) =>
  members.filter((step) => step.status === "error" && !!step.rawError).map((step, i) => ({ key: step.key, n: i + 1, rawError: step.rawError!, invalid: INVALID_INPUT.test(step.rawError!) }));

/* =====================================================================
   日期分组
   ===================================================================== */

/** ditto 的分组键：本地日；读不出来的时间各自一组（不参与省略） */
export const dayGroup = (ms: number | null, key: string): string => (ms != null ? localDay(ms) : `?${key}`);
