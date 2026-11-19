/**
 * S05「表格」的入口：过程列表里点开一行工具（TurnProcess.tsx 的 ToolRow）后，这一行交给 AI 的内容画成一张三线表。
 *
 * 1. 每次成功的调用算一份 stepContext（交给模型的那一份；和 StepContext.tsx 的 CtxBody 同样的依赖、同样的 rulesChanged / imagesSent 算法）；
 * 2. 按现在的守卫再过一遍（useEvidence：截图 frameStatusStore、动态 / 描述文字按筛查依据重筛；隐私模式下敏感的截图文字先遮住）；
 * 3. 按工具选视图（stepColumns.tsx），交给 StepTable（引擎不认识工具）。
 * 没在 S05 里设计的工具（生成图片、技能、子代理、外部 MCP、其它、老格式的完整总结）退回旧的 RowContext 面板（.aip-ctx 灰底）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FC, type ReactNode } from "react";
import { currentLang, t, tf, useT } from "../../i18n";
import { imagesSentFor, subscribeImagesSent } from "../../ai/toolPayload";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { useAppPalette } from "../../timeline/appColor";
import type { FrameRow } from "../../types";
import { useStoreSelector, type AiPageValue } from "./context";
import { useSegmentRows } from "./segmentRows";
import { RowContext, checksOf, frameIdsOf } from "./StepContext";
import { fmtSpan } from "./SourcesPanel";
import { AppIcons, type AppRef } from "./stepCells";
import {
  factInfo,
  failViews,
  frameShotRows,
  frameTextViews,
  metaRows,
  minutesText,
  ocrFrameRows,
  ocrViews,
  reasonHead,
  segmentViews,
  shotViews,
  summaryViews,
  usageViews,
  type StepEnv,
} from "./stepColumns";
import type { RevealApi } from "./stepDetails";
import {
  appIdOfName,
  callsOf,
  failRows,
  frameUnion,
  metaItems,
  ocrSearches,
  ocrTermRows,
  retryAttempts,
  segmentFacts,
  segmentRows,
  summaryRows,
  type Call,
  type Gate,
  type TurnSegTitles,
} from "./stepModel";
import { StepTable } from "./StepTable.tsx";
import type { StepTableState, StepView } from "./stepTableTypes";
import { stepContext, type SegCheck, type StepContext } from "./toolContext";
import { callRange, counted, fmtCount, retryText, stepErrorText, type ProcessRow, type ToolStep } from "./toolPresenter";
import { dateRangeText } from "./dateFormat";
import { frameStatusStore, revalidateEvidence, segCheckStore, segTitleStore, useFrameStatuses, useSegChecks } from "./useEvidence";

export { turnSegTitles, type TurnSegTitles } from "./stepModel";

export type RowTableProps = {
  row: ProcessRow;
  page: AiPageValue;
  turnId: string;
  /** 这一轮开始的时刻（TurnProcess 的 labelNow）：callRange 没写结束时算到这里 */
  startedAt: number | null;
  segTitles: TurnSegTitles;
  state?: StepTableState;
  onStateChange?(next: StepTableState): void;
};

/** S05 设计了表的工具（其余退回旧面板） */
const TABLE_TOOLS: ReadonlySet<string> = new Set([
  "search_segments",
  "search_screenshots_ocr",
  "get_frame_text",
  "search_ai_image_meta",
  "get_segment_samples",
  "get_images",
  "get_segment_result",
  "get_app_usage",
]);

/** 这次调用交给模型的那一份（同 CtxBody：按 part 里不变的字段算；imagesSent 订阅这次会话的记录） */
function useStepContexts(members: readonly ToolStep[]): (StepContext | null)[] {
  const lang = currentLang();
  // 现在的排除规则指纹（守卫的结论按它记）：和这次调用时记下的不一样 = 之后改过规则
  const fk = useStoreSelector(frameStatusStore, (s) => s.key);
  const ck = useStoreSelector(segCheckStore, (s) => s.key);
  const sk = useStoreSelector(segTitleStore, (s) => s.key);
  const currentKey = fk ?? ck ?? sk;
  // get_images：这次会话里记下的、这一轮真正发出去的（按 id + 这次的结果对）
  const sentSig = useSyncExternalStore(
    subscribeImagesSent,
    () => sentSignature(members),
    () => sentSignature(members),
  );
  const parts = members.map((step) => step.part);
  // 依赖数组定长：流式中一行多出一页时成员变多，不能把每个 output / input 摊进依赖（React 会报依赖数组变长、只比前缀）。
  // 按 part 里不变的字段算：流式时 part 外壳每次都会浅拷贝（output / input 还是原来那个），所以按对象身份记一个序号
  const partsKey = members.map((step) => `${step.key}|${step.part.state}|${identityOf(step.part.output)}|${identityOf(step.part.input)}`).join(",");
  return useMemo(
    () =>
      parts.map((part) => {
        if (part.state !== "output-available") return null;
        const recordedKey = part.output?.exclusion_key;
        const rulesChanged = typeof recordedKey === "string" && currentKey != null && currentKey !== recordedKey;
        return stepContext(part, {
          cli: part.providerExecuted === true,
          rulesChanged,
          imagesSent: imagesSentFor(String(part.toolCallId ?? ""), part.output),
        });
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [partsKey, currentKey, sentSig, lang],
  );
}

/** 对象身份 → 序号（useStepContexts 的定长依赖用）；不是对象的按值 */
const identities = new WeakMap<object, number>();
let identitySeq = 0;
function identityOf(value: unknown): string {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return `v${String(value)}`;
  let id = identities.get(value as object);
  if (id == null) {
    id = ++identitySeq;
    identities.set(value as object, id);
  }
  return `o${id}`;
}

/** 隐私模式 / 敏感内容的判断按帧记住：两条正则扫整屏的截图文字，不能每次渲染（悬停、流式）都扫一遍 */
const sensitiveCache = new WeakMap<FrameRow, { privacy: boolean; nsfw: boolean }>();
function sensitiveOf(frame: FrameRow): { privacy: boolean; nsfw: boolean } {
  let hit = sensitiveCache.get(frame);
  if (!hit) {
    hit = { privacy: isPrivateFrame(frame), nsfw: isNsfwFrame(frame) };
    sensitiveCache.set(frame, hit);
  }
  return hit;
}

const sentSignature = (members: readonly ToolStep[]) =>
  members
    .filter((step) => step.name === "get_images")
    .map((step) => {
      const sent = imagesSentFor(String(step.part.toolCallId ?? ""), step.part.output);
      return sent ? `${sent.ids.join(".")}/${sent.skipped}/${sent.gone}/${sent.noVision ? 1 : 0}/${sent.unchecked ? 1 : 0}` : "-";
    })
    .join(",");

/** 这一行列到的动态段 id（翻动态 / 完整总结） */
function segmentIdsOf(ctxs: readonly (StepContext | null)[]): number[] {
  const ids = new Set<number>();
  for (const ctx of ctxs) {
    if (ctx?.kind === "segments") for (const s of ctx.segments) if (s.id > 0) ids.add(s.id);
    if (ctx?.kind === "segmentResult" && ctx.segment.id > 0) ids.add(ctx.segment.id);
  }
  return [...ids];
}

/** 这一行用到的帧 id（守卫一起问） */
function frameIdsAll(ctxs: readonly (StepContext | null)[]): number[] {
  const ids = new Set<number>();
  for (const ctx of ctxs) {
    if (!ctx) continue;
    for (const id of frameIdsOf(ctx)) ids.add(id);
    if (ctx.kind === "descriptions") for (const d of ctx.items) for (const id of d.frameIds) ids.add(id);
    if (ctx.kind === "segmentResult") for (const s of ctx.stepItems) for (const id of [s.fromFrame, s.toFrame]) if (id != null) ids.add(id);
  }
  return [...ids];
}

export const RowTable: FC<RowTableProps> = ({ row, page, turnId, startedAt, segTitles, state, onStateChange }) => {
  useT();
  useEffect(revalidateEvidence, []);
  const ctxs = useStepContexts(row.members);
  const frameIds = useMemo(() => frameIdsAll(ctxs), [ctxs]);
  const checks = useMemo(() => {
    const list: SegCheck[] = ctxs.flatMap((ctx) => checksOf(ctx));
    for (const info of segTitles.values()) if (info.title && info.check) list.push(info.check);
    return list;
  }, [ctxs, segTitles]);
  const statusOf = useFrameStatuses(frameIds, page.evidence);
  const verdictOf = useSegChecks(checks);
  const protection = useMediaProtection();
  const [revealed, setRevealed] = useState<ReadonlySet<number>>(() => new Set());
  /** 「仍然显示」按下后接住焦点的那一帧（按钮自己会被换掉，焦点不能掉到 body） */
  const revealFocus = useRef<number | null>(null);

  // 应用色（只有应用用时画应用色条；按截图数降序给调色板）
  const usageCtx = row.name === "get_app_usage" ? [...ctxs].reverse().find((c) => c?.kind === "text" && !!c.usage) : undefined;
  const usage = usageCtx?.kind === "text" ? usageCtx.usage : undefined;
  const ranked = useMemo(
    () =>
      usage
        ? [...usage.apps]
            .filter((a) => a.appId)
            .sort((a, b) => b.screenshots - a.screenshots)
            .map((a) => ({ appId: a.appId, count: a.screenshots }))
        : [],
    [usage],
  );
  const palette = useAppPalette(page.icons, ranked, usage?.start ?? undefined);
  // 调色板每次渲染都是新对象：表按这一行用到的应用色记（色变了才重算表）
  const paletteSig = ranked.map((a) => palette.color(a.appId) ?? "").join(",");
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  // 应用名 → id 的候选：已有图标的、这一行截图的应用、这一行动态段的应用（ai_segment_rows 的轻量行，抽屉 / 来源也用这份缓存）。
  // 工具结果里只有显示名；不认识的应用画字母头像
  const segIds = useMemo(() => segmentIdsOf(ctxs), [ctxs]);
  const segLite = useSegmentRows(segIds);
  const knownIds = useMemo(() => {
    const ids = new Set(Object.keys(page.icons));
    for (const id of frameIds) {
      const appId = page.evidence.getFrame(id)?.appId;
      if (appId) ids.add(appId);
    }
    for (const lite of segLite.values()) for (const appId of lite.apps) ids.add(appId);
    return [...ids];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.icons, frameIds, segLite, page.evidence.framesVersion]);
  // 表里要画的应用图标：没取过的请求一次（App 的 requestIcons 自己去重；清单里没有的会告诉调色板别等）
  const { requestIcons } = page;
  const iconWant = knownIds
    .filter((id) => !page.icons[id])
    .slice(0, 80)
    .join("\u0000");
  useEffect(() => {
    if (iconWant) requestIcons?.(iconWant.split("\u0000"));
  }, [iconWant, requestIcons]);
  const lang = currentLang();

  // 表（列、行、caption）只在数据或守卫的结论变了时重算：父组件每秒一跳的计时、流式的每个字都会让这一行重新渲染，
  // OCR 一张表几百行，不能每次都重建行模型和视图
  const built = useMemo(() => {
    /* ---------- 守卫 ---------- */
    const frameGate = (id: number): { gate: Gate; frame?: FrameRow } => {
      const status = statusOf(id);
      if (status === "hidden" || status === "deleted") return { gate: "gone" };
      const frame = status === "ok" ? page.evidence.getFrame(id) : undefined;
      return frame ? { gate: "show", frame } : { gate: "pending" };
    };
    const checkGate = (check: SegCheck | null): Gate => {
      if (!check) return "gone";
      const verdict = verdictOf(check);
      return verdict === true ? "show" : verdict === false ? "gone" : "pending";
    };
    const segGate = (withheld: boolean, mark: string, check: SegCheck | null): Gate => (withheld || !mark ? "show" : checkGate(check));
    const reveal: RevealApi = {
      concealed: (id) => {
        if (revealed.has(id)) return false;
        const frame = page.evidence.getFrame(id);
        if (!frame || (!protection.privacyMode && !protection.nsfwProtection)) return false;
        const hit = sensitiveOf(frame);
        return (protection.privacyMode && hit.privacy) || (protection.nsfwProtection && hit.nsfw);
      },
      reveal: (id) => {
        revealFocus.current = id;
        setRevealed((prev) => new Set(prev).add(id));
      },
      focusRef: (id) => (el) => {
        if (!el || revealFocus.current !== id) return;
        revealFocus.current = null;
        el.focus({ preventScroll: true });
      },
    };
    const appRef = (name: string): AppRef => ({
      id: appIdOfName(name, knownIds, page.appName),
      name,
    });
    const attempts = retryAttempts(row.members);
    const env: StepEnv = {
      page,
      turnId,
      startedAt,
      frameGate,
      checkGate,
      reveal,
      appRef,
      color: (id) => (id ? paletteRef.current.color(id) : null),
      openViewer: (frame, list, highlight) => page.nav.openViewer(frame, list, highlight ? { highlight } : undefined),
      segTitles,
      segFrames: (id) => {
        const lite = segLite.get(id);
        return lite && lite.frameCount > 0 ? lite.frameCount : null;
      },
      segApps: (id) => segLite.get(id)?.apps ?? [],
      ...(row.retry && attempts.length > 0 ? { retry: { label: retryText(row.retry), attempts } } : {}),
    };

    const calls = callsOf(row.members, ctxs);
    const info = factInfo(calls.map((c) => c.ctx.facts));
    return buildTable(row, calls, info, env, segGate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row, ctxs, statusOf, verdictOf, protection, revealed, paletteSig, segLite, knownIds, page, page.evidence.framesVersion, turnId, startedAt, segTitles, lang]);

  if (!built) {
    return (
      <div className="aip-ctx aip-ctx-legacy">
        <RowContext members={row.members} page={page} paged={row.kind === "segSearch" && (row.paging?.pages ?? 0) > 1} turnId={turnId} />
      </div>
    );
  }
  return <StepTable label={row.label} views={built.views} segLabel={built.segLabel} copy={built.copy} state={state} onStateChange={onStateChange} />;
};

type Built = { views: StepView<any>[]; segLabel?: string; copy?: boolean };

/** 按工具选表；没有设计的种类 → null（退回旧面板） */
export function buildTable(
  row: ProcessRow,
  calls: readonly Call[],
  info: string[],
  env: StepEnv,
  segGate: (withheld: boolean, mark: string, check: SegCheck | null) => Gate,
): Built | null {
  if (row.status === "error") {
    const { rows, sameRaw } = failRows(row.members, row.error, stepErrorText);
    return {
      views: failViews(rows, sameRaw, row.name, info, env),
      copy: false,
    };
  }
  if (!TABLE_TOOLS.has(row.name)) return null;
  // 还在跑、一次都没有结果：先不画表（头部的「正在…」就是状态）
  if (calls.length === 0) return null;
  switch (row.name) {
    case "search_segments": {
      const { rows, gone } = segmentRows(calls, segGate);
      const facts = segmentFacts(calls);
      const views = segmentViews(rows, { ...facts, gone, info, paged: (row.paging?.pages ?? 0) > 1 }, env);
      return {
        views,
        segLabel: views.length > 1 ? t("只看有摘要的") : undefined,
        copy: rows.length > 0,
      };
    }
    case "search_screenshots_ocr": {
      const searches = ocrSearches(calls, env.startedAt);
      const withQuery = searches.some((s) => s.q);
      if (!withQuery) return listShots(calls, info, env);
      const items = frameUnion(searches.map((s) => ({ frames: s.frames, q: s.q })));
      const { rows, gone } = ocrFrameRows(items, env);
      const terms = row.queries && row.queries.length > 0 ? ocrTermRows(searches) : null;
      const { views, copy } = ocrViews(
        {
          terms,
          frames: rows,
          gone,
          searches,
          info: [...info, ...notLoadedNotes(calls)],
        },
        env,
      );
      return { views, segLabel: t("查看方式"), copy };
    }
    case "get_frame_text": {
      const items = frameUnion(
        calls.map((c) => ({
          frames: c.ctx.kind === "frames" ? c.ctx.frames : [],
        })),
      );
      const { rows, gone } = ocrFrameRows(items, env);
      const notLoaded = calls.reduce((sum, c) => sum + c.ctx.facts.notLoaded, 0);
      const notLoadedNote =
        notLoaded > 0 ? counted(notLoaded, "另外 1 张超出了一次能处理的张数，这次没有处理", "另外 {count} 张超出了一次能处理的张数，这次没有处理") : null;
      return {
        views: frameTextViews(rows, { gone, calls: calls.length, notLoaded: notLoadedNote, info }, env),
        copy: rows.length > 0,
      };
    }
    case "search_ai_image_meta": {
      const { rows, gone } = metaRows(metaItems(calls), env);
      const given = calls.reduce((sum, c) => sum + (c.ctx.facts.count ?? 0), 0);
      const total = calls[calls.length - 1].ctx.facts.total;
      const range = rangeOfCalls(calls, env.startedAt);
      // count / total_count 数的是描述（一条描述覆盖几张截图，表里每张一行）：caption 按描述写
      const parts = [
        given === 1 ? t("交给 AI 1 条描述") : tf("交给 AI {count} 条描述", { count: fmtCount(given) }),
        total != null && total > given ? tf("共匹配 {total} 条描述", { total: fmtCount(total) }) : null,
        range,
      ].filter((p): p is string => !!p);
      const extra = calls.flatMap((c) => c.ctx.notes.filter((n) => !isTotalNote(n) && !isTrailing(n, c.ctx)));
      return {
        views: shotViews(
          rows,
          {
            kind: "meta",
            parts,
            info: [...dedupe(extra), ...info],
            gone,
            withSeg: true,
          },
          env,
        ),
        copy: rows.length > 0,
      };
    }
    case "get_segment_samples": {
      const items = frameUnion(
        calls.map((c) => ({
          frames: c.ctx.kind === "frames" ? c.ctx.frames : [],
          segmentId: segIdOfStep(c.step),
        })),
      );
      const { rows, gone } = frameShotRows(items, env);
      const segs = new Set(items.map((i) => i.segmentId).filter((id) => id != null)).size;
      const parts = [segs > 1 ? counted(segs, "1 段动态", "{count} 段动态") : null, counted(items.length - gone, "1 张截图", "{count} 张截图")].filter(
        (p): p is string => !!p,
      );
      const extra = calls.flatMap((c) => c.ctx.notes.filter((n) => !isTrailing(n, c.ctx)));
      return {
        views: shotViews(
          rows,
          {
            kind: "samples",
            parts,
            info: [...dedupe(extra), ...info],
            gone,
            withSeg: true,
          },
          env,
        ),
        copy: rows.length > 0,
      };
    }
    case "get_images": {
      const ids = [...new Set(calls.flatMap((c) => (c.ctx.kind === "images" ? c.ctx.frameIds : [])))];
      const items = ids.map((id) => ({
        key: `i${id}`,
        id,
        timeLocal: "",
        at: null,
        app: "",
        text: "",
        note: "",
        queries: [],
        segmentId: null,
      }));
      const { rows, gone } = frameShotRows(items, env);
      const notes = dedupe(calls.flatMap((c) => c.ctx.notes));
      const reason = calls.map((c) => String((c.step.part.input as any)?.reason ?? "").trim()).find(Boolean) ?? "";
      // 这一轮记下了一张都没发（当前模型不能看图 / 没有发送任何截图）：表体就写这一句，不说「AI 拿到的是空列表」，caption 不再重复
      const nothingSent = ids.length === 0 && (notes[0] === t("当前模型不能看图，截图没有发送") || notes[0] === t("这次没有发送任何截图"));
      const head = reasonHead(reason);
      return {
        views: shotViews(
          rows,
          nothingSent
            ? {
                kind: "images",
                parts: [],
                info: notes.slice(1),
                gone,
                withSeg: false,
                head,
                empty: notes[0],
              }
            : {
                kind: "images",
                parts: notes.slice(0, 1),
                info: notes.slice(1),
                gone,
                withSeg: false,
                head,
              },
          env,
        ),
        copy: rows.length > 0,
      };
    }
    case "get_segment_result":
      return summaryTable(calls, info, env, segGate);
    case "get_app_usage": {
      const last = [...calls].reverse().find((c) => c.ctx.kind === "text" && c.ctx.usage);
      if (!last || last.ctx.kind !== "text" || !last.ctx.usage) return null;
      const usage = last.ctx.usage;
      return {
        views: usageViews(usage, info, env),
        segLabel: usage.days ? t("按应用或按天") : undefined,
        copy: usage.apps.length > 0,
      };
    }
    default:
      return null;
  }
}

/** 按时间列截图（截图文字搜索没有 query） */
function listShots(calls: readonly Call[], info: string[], env: StepEnv): Built {
  const items = frameUnion(calls.map((c) => ({ frames: c.ctx.kind === "frames" ? c.ctx.frames : [] })));
  const { rows, gone } = frameShotRows(items, env);
  const given = calls.reduce((sum, c) => sum + (c.ctx.facts.count ?? 0), 0);
  const total = calls[calls.length - 1].ctx.facts.total;
  const range = rangeOfCalls(calls, env.startedAt);
  const parts = [
    tf("交给 AI {count} 张", { count: fmtCount(given) }),
    total != null && total > given ? tf("共匹配 {total} 张", { total: fmtCount(total) }) : null,
    range,
  ].filter((p): p is string => !!p);
  const extra = calls.flatMap((c) => c.ctx.notes.filter((n) => !isTotalNote(n) && !isTrailing(n, c.ctx)));
  return {
    views: shotViews(
      rows,
      {
        kind: "list",
        parts,
        info: [...dedupe(extra), ...info],
        gone,
        withSeg: false,
      },
      env,
    ),
    copy: rows.length > 0,
  };
}

/** 读完整总结 */
function summaryTable(calls: readonly Call[], info: string[], env: StepEnv, segGate: (withheld: boolean, mark: string, check: SegCheck | null) => Gate): Built | null {
  const call = [...calls].reverse().find((c) => c.ctx.kind === "segmentResult");
  if (!call || call.ctx.kind !== "segmentResult") return null;
  const ctx = call.ctx;
  // 读不出经过（老格式 / 摘要没发时也没有经过）→ 旧面板
  if (ctx.stepItems.length === 0) return null;
  const s = ctx.segment;
  // 摘要没发时表里列的是发出去的那几步经过（v2 拆出来的，或截断前完整的那几步）：一样按现在的规则重筛（筛查依据已收窄到这几步的截图）
  const gate: Gate = s.withheld ? env.checkGate(s.check) : segGate(false, s.title || s.body || ctx.steps.join("\n"), s.check);
  const rows = summaryRows(ctx.stepItems);
  const start = ctx.startMs;
  const end = ctx.endMs;
  // 应用名：总结里 AI 写的；没写时用这段的轻量行（按帧数降序的真 app id，和翻动态那一格同一份）
  const lite = env.segApps?.(s.id) ?? [];
  const appRefs = ctx.appNames.length > 0 ? ctx.appNames.map((name) => env.appRef(name)) : lite.map((id) => ({ id, name: env.page.appName(id) }));
  const spanText = start != null ? `${fmtSpan(start, end ?? start)}${end != null && end > start ? ` · ${minutesText((end - start) / 60_000)}` : ""}` : "";
  const head: ReactNode =
    start != null ? (
      <>
        {/* 跨天 / 英文的时间段很长：窄栏里它省略（悬停看全），不压到右边的分段切换下面 */}
        <span className="stb-lift-m is-span" title={spanText}>
          {spanText}
        </span>
        {gate === "show" && appRefs.length > 0 && <AppIcons apps={appRefs} icons={env.page.icons} max={4} />}
      </>
    ) : null;
  const parts = ctx.truncated
    ? [
        tf("交给 AI 前 {n} 字，后面截掉了", {
          n: fmtCount(ctx.maxChars ?? 12_000),
        }),
        rows.length === 1 ? t("截掉前完整的 1 步") : tf("截掉前完整的 {count} 步", { count: fmtCount(rows.length) }),
      ]
    : [counted(rows.length, "1 步", "{count} 步")];
  const keep = ctx.notes.filter((n) => !isTrailing(n, ctx) && n !== t("这里只列主要内容") && !n.startsWith(tf("内容较长，只给了 AI 前 {n} 个字", { n: "" }).slice(0, 6)));
  return {
    views: summaryViews(rows, { gate, parts, info: [...keep, ...info], gone: 0, head }, env),
    segLabel: t("显示哪些步骤"),
    copy: gate === "show",
  };
}

/* ---------- 小工具 ---------- */

const dedupe = (list: readonly string[]) => [...new Set(list)];

/** notes 里 CLI / 规则那几句（已经进了 ⓘ，不再重复） */
const isTrailing = (note: string, ctx: StepContext) => note === ctx.facts.cliNote || note === ctx.facts.cliCut || note === ctx.facts.rulesChanged;

/** 「共匹配 N 条，这次交给 AI M 条」（caption 里已经按数字写了） */
const isTotalNote = (note: string) => {
  const one = tf("共匹配 1 条，这次交给 AI {count} 条", {
    count: "\u0000",
  }).split("\u0000")[0];
  const many = tf("共匹配 {total} 条，这次交给 AI {count} 条", {
    total: "\u0000",
    count: "\u0000",
  }).split("\u0000")[0];
  return (!!one && note.startsWith(one)) || (!!many && note.startsWith(many));
};

/** get_frame_text / OCR 的 not_loaded 那句 */
function notLoadedNotes(calls: readonly Call[]): string[] {
  const n = calls.reduce((sum, c) => sum + c.ctx.facts.notLoaded, 0);
  return n > 0 ? [counted(n, "另外 1 张超出了一次能处理的张数，这次没有处理", "另外 {count} 张超出了一次能处理的张数，这次没有处理")] : [];
}

const segIdOfStep = (step: ToolStep): number | null => {
  const raw = (step.part.input as any)?.segment_id ?? (step.part.output as any)?.segment_id;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** 这几次调用查的时间段（日期区间） */
function rangeOfCalls(calls: readonly Call[], startedAt: number | null): string {
  let lo: number | null = null;
  let hi: number | null = null;
  for (const { step } of calls) {
    const input = (step.part.input ?? {}) as Record<string, any>;
    const r = callRange(step.name, input, step.part.output, startedAt);
    if (!r) continue;
    lo = lo == null ? r.start : Math.min(lo, r.start);
    hi = hi == null ? r.end : Math.max(hi, r.end);
  }
  return lo != null && hi != null ? dateRangeText(lo, hi, startedAt) : "";
}
