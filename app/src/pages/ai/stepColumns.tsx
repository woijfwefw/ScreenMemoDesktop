/**
 * S05「表格」：每种工具的视图（StepView[]）——列、默认排序、ditto、展开内容、caption。纯函数（不用 hooks）：
 * 守卫的结论、调色板、展开区要的回调都在 env 里由 RowTable 给。展开内容返回组件元素（stepDetails.tsx，里面可以用 hooks）。
 *
 * 列宽按界面语言给（规格 §2：中 / 英）；个人内容格包 .stb-private（标题、命中处、窗口、描述、词、理由、失败原话），
 * 时间、时长、数字、应用名不包。复制（tsv）只用文字，时间列复制完整的「11/17 18:38–19:34」（不受同一天省略日期影响）。
 */
import type { ReactNode } from "react";
import { currentLang, t, tf } from "../../i18n";
import type { FrameRow } from "../../types";
import type { AiPageValue } from "./context";
import { clockOf, dateRangeText, frameStamp, sameLocalDay, shortDate, shortWeekday } from "./dateFormat";
import { fmtSpan } from "./SourcesPanel";
import { AppCell, AppIcons, BarCell, ColorBar, KwicCell, NEUTRAL, PrivateText, TagsCell, ThumbCell, WhenCell, type AppRef } from "./stepCells";
import {
  FailDetail,
  FrameTextDetail,
  OcrFrameDetail,
  OcrTermDetail,
  RetryTable,
  SegDetail,
  ShotDetail,
  SummaryStepDetail,
  cachedFullSegment,
  keyFramesOf,
  type GatedFrame,
  type RevealApi,
} from "./stepDetails";
import {
  dayGroup,
  kwicOf,
  pctText,
  type Kwic,
  type FailRow,
  type FrameItem,
  type MetaItem,
  type OcrSearch,
  type OcrTermRow,
  type SegRowModel,
  type SummaryStepRow,
  type TurnSegTitles,
} from "./stepModel";
import type { CaptionPart, PreviewSpec, StepCaption, StepColumn, StepView } from "./stepTableTypes";
import type { CtxFacts, SegCheck, UsageData } from "./toolContext";
import { counted, fmtCount } from "./toolPresenter";
import type { Gate } from "./stepModel";

/* =====================================================================
   env：RowTable 给的守卫结论和回调
   ===================================================================== */

export type StepEnv = {
  page: AiPageValue;
  turnId: string;
  startedAt: number | null;
  /** 截图现在能不能看（frameStatusStore + 缓存） */
  frameGate(id: number): { gate: Gate; frame?: FrameRow };
  /** 一份筛查依据现在还干不干净（没有依据 → gone） */
  checkGate(check: SegCheck | null): Gate;
  /** 隐私模式 / 敏感内容保护下这张截图的文字要不要先遮住（还没按「仍然显示」） */
  reveal: RevealApi;
  /** 应用名 → 图标用的应用 id（对不上 → id null，字母头像） */
  appRef(name: string): AppRef;
  /** 应用色（调色板） */
  color(appId: string | null): string | null;
  /** 查看器：list = 这张表里守卫 ok 的帧（按时间升序） */
  openViewer(frame: FrameRow, list: FrameRow[], highlight?: string): void;
  /** 这一轮的动态标题（所属动态） */
  segTitles: TurnSegTitles;
  /** 一段动态这段时间的截图数（ai_segment_rows 的 frameCount，和展开区「截图按应用 共 N 张」同一个口径）；还没取到 → null */
  segFrames?(id: number): number | null;
  /** 一段动态的应用 id（ai_segment_rows 轻量行，按帧数降序）；还没取到 → [] */
  segApps?(id: number): readonly string[];
  /** 这一行重试过的那几次（caption 里的「已重试」开关 + 原话小表） */
  retry?: { label: string; attempts: { key: string; n: number; rawError: string; invalid: boolean }[] };
};

/* =====================================================================
   通用
   ===================================================================== */

const en = () => currentLang() === "en";
const w = (zh: number, enW: number) => (en() ? enW : zh);
const locale = () => (en() ? "en-US" : "zh-CN");

/**
 * 表格里的时长（mock 的 minTxt / usageTxt）：短写法，数字列定宽 44px 放得下——
 * 不到 hourFrom 分钟写「94 分」，以上「2 时 5 分」/「2 时」（英文 94m / 2h 5m）；<1 →「<1 分」；null →「—」。
 * 翻动态从 120 分钟起写时（一段动态很少超过两小时，「94 分」比「1 时 34 分」好比）；应用用时、完整总结从 60 分钟起。
 */
export function minutesText(min: number | null, hourFrom = 60): string {
  if (min == null || !Number.isFinite(min)) return "—";
  if (min < 1) return t("<1 分");
  const m = Math.round(min);
  if (m < hourFrom) return tf("{min} 分", { min: m });
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? tf("{h} 时 {m} 分", { h, m: r }) : tf("{h} 时", { h });
}

const pendingText = () => <span className="stb-pending">{t("正在确认能否显示…")}</span>;

/** caption 里的「另 N 条现在不再显示」+ ⓘ 里那句说明 */
function goneParts(gone: number): { parts: CaptionPart[]; info: string[] } {
  if (gone <= 0) return { parts: [], info: [] };
  return {
    parts: [counted(gone, "1 条现在不再显示", "{count} 条现在不再显示")],
    info: [t("不再显示的条目涉及排除的网站、已删除的截图，或者无法确认")],
  };
}

/**
 * 表体为空时那一行：AI 拿到了、只是现在都不再显示（守卫）→ 直说「AI 拿到的 N 条现在都不再显示」；
 * 真的什么都没拿到 → fallback（默认「这次没有结果，AI 拿到的是空列表」）
 */
export function emptyText(shown: number, gone: number, fallback?: ReactNode): ReactNode {
  if (shown === 0 && gone > 0) return counted(gone, "AI 拿到的 1 条现在不再显示", "AI 拿到的 {count} 条现在都不再显示");
  return fallback ?? t("这次没有结果，AI 拿到的是空列表");
}

/** ⓘ：CLI 说明、CLI 截断、排除规则后来改过（各次调用去重） */
export function factInfo(facts: readonly CtxFacts[]): string[] {
  const out: string[] = [];
  for (const f of facts) for (const note of [f.cliNote, f.cliCut, f.rulesChanged]) if (note && !out.includes(note)) out.push(note);
  return out;
}

/** 重试过的行：caption 里的开关 + caption 下面的原话小表 */
function retryCaption(env: StepEnv): Pick<StepCaption, "after"> & { parts: CaptionPart[] } {
  if (!env.retry || env.retry.attempts.length === 0) return { parts: [] };
  return { parts: [{ toggle: "after", label: env.retry.label }], after: <RetryTable attempts={env.retry.attempts} /> };
}

function caption(parts: (CaptionPart | null | false | undefined)[], info: string[], env: StepEnv, extra: Partial<StepCaption> = {}): StepCaption {
  const retry = retryCaption(env);
  return {
    parts: [...parts.filter((p): p is CaptionPart => !!p), ...retry.parts],
    info,
    ...(retry.after ? { after: retry.after } : {}),
    ...extra,
  };
}

/** 截图列表：守卫 ok 的帧按时间升序（查看器 ← → 在里面走） */
const viewerList = (frames: readonly FrameRow[]) => [...new Map(frames.map((f) => [f.id, f])).values()].sort((a, b) => a.capturedAt - b.capturedAt);

const appsOf = (names: readonly string[], env: StepEnv): AppRef[] => names.map((name) => env.appRef(name));

const timeCol = <R,>(opts: {
  at: (r: R) => number | null;
  end?: (r: R) => number | null;
  raw?: (r: R) => string;
  width: number;
  names?: { asc: string; desc: string };
  bare?: boolean;
}): StepColumn<R> => ({
  key: "time",
  label: t("时间"),
  priority: "secondary",
  width: opts.width,
  bare: opts.bare ?? true,
  sortValue: (r) => opts.at(r),
  firstDir: "desc",
  sortName: opts.names ?? { desc: t("按时间倒序"), asc: t("按时间正序") },
  cell: (r, ctx) => <WhenCell start={opts.at(r)} end={opts.end?.(r) ?? null} ditto={ctx.ditto} raw={opts.raw?.(r) ?? ""} />,
  tsv: (r) => {
    const a = opts.at(r);
    if (a == null) return opts.raw?.(r) ?? "";
    const e = opts.end?.(r);
    if (e == null) return frameStamp(a);
    // 复制的时间恒带日期（表里同一天省略日期、今天不写日期都只是显示）：同一天「11/17 18:38–19:34」，跨天两头都写日期
    const end = Math.max(a, e);
    return `${frameStamp(a)}–${sameLocalDay(a, end) ? clockOf(end) : frameStamp(end)}`;
  },
});

/* =====================================================================
   §2.1 翻动态
   ===================================================================== */

export function segmentViews(
  rows: readonly SegRowModel[],
  facts: { given: number; total: number | null; pages: number; skipped: number; gone: number; info: string[]; paged: boolean },
  env: StepEnv,
): StepView<SegRowModel>[] {
  const segIds = rows.map((r) => r.id);
  const max = Math.max(1, ...rows.map((r) => r.minutes ?? 0));
  const unsummarized = rows.filter((r) => r.status !== "summarized" && !r.withheld);
  const sampled = facts.paged || unsummarized.length > 0;
  const nCol = sampled ? t("样本") : t("截图数");
  // 「截图数」= 这段时间的截图数（展开区的占比条同一个数）；取不到时退回交给 AI 的样本数。翻页的「样本」列就是样本数
  const nOf = (r: SegRowModel): number | null => (sampled ? r.samples : (env.segFrames?.(r.id) ?? r.samples));
  const columns: StepColumn<SegRowModel>[] = [
    timeCol<SegRowModel>({
      at: (r) => r.start,
      end: (r) => r.end,
      raw: (r) => [r.startLocal, r.endLocal].filter(Boolean).join("–"),
      width: w(128, 152),
      names: { desc: t("按开始时间倒序"), asc: t("按开始时间正序") },
    }),
    {
      key: "dur",
      label: t("时长"),
      align: "end",
      priority: "secondary",
      width: 104,
      bare: true,
      sortValue: (r) => r.minutes,
      firstDir: "desc",
      sortName: { desc: t("按时长从长到短"), asc: t("按时长从短到长") },
      cell: (r) => (r.minutes == null ? <span className="stb-faint">—</span> : <BarCell ratio={r.minutes / max} text={minutesText(r.minutes, 120)} vw={w(44, 46)} />),
      tsv: (r) => (r.minutes == null ? "" : String(Math.round(r.minutes))),
    },
    {
      key: "apps",
      label: t("应用"),
      priority: "secondary",
      width: 98,
      bare: true,
      cell: (r) => (r.gate === "pending" ? null : <AppIcons apps={appsOf(r.appNames, env)} icons={env.page.icons} />),
      tsv: (r) => (r.gate === "pending" ? "" : r.appNames.join(", ")),
    },
    {
      key: "title",
      label: t("标题"),
      priority: "primary",
      sortValue: (r) => (r.gate === "show" && !r.withheld && r.status === "summarized" && r.title ? r.title : null),
      firstDir: "asc",
      cell: (r) => {
        if (r.gate === "pending") return pendingText();
        if (r.withheld) return <span className="stb-dim">{t("摘要没有发给 AI，只发了时间和应用")}</span>;
        if (r.status !== "summarized") return <span className="stb-dim">{t("没有摘要")}</span>;
        return <PrivateText text={r.title || r.body.split("\n")[0] || ""} />;
      },
      tsv: (r) =>
        r.withheld ? t("摘要没有发给 AI，只发了时间和应用") : r.status !== "summarized" ? t("没有摘要") : r.title || r.body.split("\n")[0] || "",
    },
    {
      key: "n",
      label: nCol,
      align: "end",
      priority: "tertiary",
      width: w(52, 56),
      sortValue: (r) => nOf(r),
      firstDir: "desc",
      cell: (r) => {
        const n = nOf(r);
        return r.gate === "pending" || n == null ? null : fmtCount(n);
      },
      tsv: (r) => {
        const n = nOf(r);
        return n == null ? "" : String(n);
      },
    },
  ];
  const parts: CaptionPart[] = [tf("交给 AI {count} 段", { count: fmtCount(facts.given) })];
  if (facts.total != null && facts.total > facts.given) parts.push(tf("共匹配 {total} 段", { total: fmtCount(facts.total) }));
  if (facts.pages > 1) parts.push(tf("{n} 页", { n: fmtCount(facts.pages) }));
  if (unsummarized.length > 0) parts.push(counted(unsummarized.length, "1 段没有摘要", "{count} 段没有摘要"));
  const gone = goneParts(facts.gone);
  const info = [...gone.info, ...facts.info];
  if (facts.skipped > 0) {
    info.unshift(
      counted(facts.skipped, "其中 1 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）", "其中 {count} 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）"),
    );
  }
  const base = (key: string, list: readonly SegRowModel[], tab?: string): StepView<SegRowModel> => ({
    key,
    ...(tab ? { tab, tabCount: list.length } : {}),
    rows: list,
    rowKey: (r) => r.key,
    columns,
    sort: { key: "time", dir: "desc" },
    ditto: { col: "time", group: (r) => dayGroup(r.start, r.key) },
    tone: (r) => (r.gate === "pending" ? "pending" : r.away || (r.status !== "summarized" && !r.withheld) ? "muted" : undefined),
    canOpen: (r) => r.gate === "show" && r.status === "summarized",
    detail: (r) => <SegDetail seg={r} page={env.page} turnId={env.turnId} segIds={segIds} />,
    // 悬停预览：AI 选的第一张代表截图（这一段的完整行点开过、缓存里有，而且现在确认能看时）
    preview: (r): PreviewSpec | null => {
      if (r.gate !== "show" || r.withheld) return null;
      const first = keyFramesOf(cachedFullSegment(r.id))[0];
      const g = first ? env.frameGate(first.id) : null;
      return g?.gate === "show" && g.frame ? { frame: g.frame } : null;
    },
    copyable: (r) => r.gate === "show",
    empty: emptyText(rows.length, facts.gone),
    caption: caption([...parts, ...gone.parts], info, env),
  });
  // 全部行的视图 key 恒为 "all"：翻页流式进来第一段没有摘要的段时多出「有摘要」视图，用户在看的「全部」（排序、展开的行）不换
  if (unsummarized.length > 0) {
    const summarized = rows.filter((r) => r.status === "summarized" || r.withheld);
    return [base("summarized", summarized, t("有摘要")), base("all", rows, t("全部"))];
  }
  return [base("all", rows)];
}

/* =====================================================================
   §2.2 截图文字（按词 / 按截图）
   ===================================================================== */

export type OcrFrameRow = { key: string; item: FrameItem; gate: Gate; frame?: FrameRow };

/** 按截图的一行：守卫 + 命中处 */
export function ocrFrameRows(items: readonly FrameItem[], env: StepEnv): { rows: OcrFrameRow[]; gone: number } {
  const rows: OcrFrameRow[] = [];
  let gone = 0;
  for (const item of items) {
    const g = env.frameGate(item.id);
    if (g.gate === "gone") {
      gone += 1;
      continue;
    }
    rows.push({ key: item.key, item, gate: g.gate, frame: g.frame });
  }
  return { rows, gone };
}

/**
 * 一张截图的命中处（KWIC）：按帧对象 + 词 + 摘录记住。整屏的截图文字有几 KB，命中处格、次数格、按次数排序、复制都要它，
 * 不能每次渲染（悬停、流式、每秒一跳的计时）都重新折空白、转小写、全文找一遍
 */
const kwicCache = new WeakMap<FrameRow, Map<string, Kwic>>();
export function frameKwic(r: { item: FrameItem; frame?: FrameRow }): Kwic | null {
  if (!r.frame) return null;
  const key = `${r.item.queries.join("\u0001")}\u0000${r.item.text}`;
  let byKey = kwicCache.get(r.frame);
  if (!byKey) {
    byKey = new Map();
    kwicCache.set(r.frame, byKey);
  }
  let k = byKey.get(key);
  if (!k) {
    k = kwicOf(r.frame.ocrText ?? r.item.text, r.item.queries, r.item.text);
    byKey.set(key, k);
  }
  return k;
}

const frameApp = (r: { item: FrameItem; frame?: FrameRow }, env: StepEnv): AppRef =>
  r.frame?.appId ? { id: r.frame.appId, name: env.page.appName(r.frame.appId) || r.item.app } : env.appRef(r.item.app);

export function ocrViews(
  input: {
    terms: readonly OcrTermRow[] | null;
    frames: readonly OcrFrameRow[];
    gone: number;
    searches: readonly OcrSearch[];
    info: string[];
  },
  env: StepEnv,
): { views: StepView<any>[]; copy: boolean } {
  const okFrames = input.frames.flatMap((r) => (r.gate === "show" && r.frame ? [r.frame] : []));
  const list = viewerList(okFrames);
  const gone = goneParts(input.gone);
  const info = [...gone.info, ...input.info];
  const views: StepView<any>[] = [];

  if (input.terms) {
    const terms = input.terms;
    const maxHits = Math.max(1, ...terms.map((r) => r.hits));
    const gatedOf = (term: OcrTermRow): GatedFrame[] =>
      term.frameIds.flatMap((id) => {
        const r = input.frames.find((f) => f.item.id === id);
        return r && r.gate === "show" && r.frame ? [{ item: r.item, frame: r.frame }] : [];
      });
    const hits = terms.reduce((sum, r) => sum + r.hits, 0);
    const given = terms.reduce((sum, r) => sum + r.given, 0);
    const cols: StepColumn<OcrTermRow>[] = [
      {
        key: "q",
        label: t("词"),
        priority: "primary",
        width: w(112, 120),
        sortValue: (r) => r.q,
        firstDir: "asc",
        cell: (r) => <PrivateText text={r.q} className={r.hits === 0 ? "stb-dim" : undefined} />,
        tsv: (r) => r.q,
      },
      {
        key: "hits",
        label: t("命中"),
        align: "end",
        priority: "secondary",
        width: 160,
        em: true,
        sortValue: (r) => r.hits,
        firstDir: "desc",
        sortName: { desc: t("按命中数降序"), asc: t("按命中数升序") },
        cell: (r) => (r.hits > 0 ? <BarCell ratio={r.hits / maxHits} text={fmtCount(r.hits)} vw={40} /> : <BarCell ratio={0} text={t("0 · 没找到")} vw={40} zero />),
        tsv: (r) => String(r.hits),
      },
      {
        key: "given",
        label: t("交给 AI"),
        align: "end",
        priority: "secondary",
        width: w(76, 72),
        sortValue: (r) => r.given,
        firstDir: "desc",
        cell: (r) => (r.hits > 0 ? fmtCount(r.given) : <span className="stb-faint">—</span>),
        tsv: (r) => String(r.given),
      },
      {
        key: "calls",
        label: t("搜了几次"),
        align: "end",
        priority: "tertiary",
        width: w(76, 80),
        sortValue: (r) => r.calls,
        firstDir: "desc",
        cell: (r) => fmtCount(r.calls),
        tsv: (r) => String(r.calls),
      },
      {
        key: "scope",
        label: t("范围 / 应用"),
        priority: "secondary",
        cell: (r) => (
          <span className="stb-app">
            <span className="stb-nm">
              {r.s0 != null && r.s1 != null ? dateRangeText(r.s0, r.s1, env.startedAt) : ""}
              {r.searches.length > 1 && <span className="stb-dim"> · {tf("{n} 个范围", { n: fmtCount(r.searches.length) })}</span>}
            </span>
            {r.apps.length > 0 && <AppIcons apps={appsOf(r.apps, env)} icons={env.page.icons} max={4} />}
          </span>
        ),
        tsv: (r) => [r.s0 != null && r.s1 != null ? dateRangeText(r.s0, r.s1, env.startedAt) : "", r.apps.join(" ")].filter(Boolean).join(" "),
      },
    ];
    views.push({
      key: "words",
      tab: t("按词"),
      rows: terms,
      rowKey: (r) => r.key,
      columns: cols,
      sort: { key: "hits", dir: "desc" },
      tone: (r) => (r.hits === 0 ? "muted" : undefined),
      detail: (r) => <OcrTermDetail term={r} frames={gatedOf(r)} startedAt={env.startedAt} appRef={env.appRef} page={env.page} />,
      preview: (r): PreviewSpec | null => {
        const first = gatedOf(r)[0];
        return first ? { frame: first.frame, anchors: [r.q] } : null;
      },
      empty: t("这次没有结果，AI 拿到的是空列表"),
      caption: caption(
        [
          counted(terms.length, "1 个词", "{count} 个词"),
          hits === 1 ? t("命中 1 处") : tf("命中 {count} 处", { count: fmtCount(hits) }),
          tf("交给 AI {count} 条", { count: fmtCount(given) }),
          ...gone.parts,
        ],
        info,
        env,
      ),
    });
  }

  const multiQuery = new Set(input.frames.flatMap((r) => r.item.queries)).size > 1;
  const cols: StepColumn<OcrFrameRow>[] = [
    timeCol<OcrFrameRow>({ at: (r) => r.frame?.capturedAt ?? r.item.at, raw: (r) => r.item.timeLocal, width: w(92, 104) }),
    {
      key: "app",
      label: t("应用"),
      priority: "secondary",
      width: 124,
      bare: true,
      sortValue: (r) => frameApp(r, env).name || null,
      firstDir: "asc",
      cell: (r) => <AppCell app={frameApp(r, env)} icons={env.page.icons} />,
      tsv: (r) => frameApp(r, env).name,
    },
    {
      key: "kwic",
      label: t("命中处"),
      priority: "primary",
      cell: (r) => {
        if (r.gate === "pending" || !r.frame) return pendingText();
        if (env.reveal.concealed(r.item.id)) return <span className="stb-dim">{t("已按你的设置遮住")}</span>;
        return <KwicCell kwic={frameKwic(r)!} />;
      },
      tsv: (r) => {
        const k = frameKwic(r);
        return k ? `${k.before}${k.match}${k.after}` : "";
      },
    },
    {
      key: "q",
      label: t("词"),
      priority: "secondary",
      width: w(106, 110),
      uniform: (r) => r.item.queries.join("|"),
      sortValue: (r) => r.item.queries[0] ?? null,
      firstDir: "asc",
      cell: (r) => (r.gate === "pending" ? null : <TagsCell tags={r.item.queries} />),
      tsv: (r) => r.item.queries.join(" "),
    },
    {
      key: "n",
      label: t("次数"),
      align: "end",
      priority: "tertiary",
      width: w(46, 52),
      sortValue: (r) => frameKwic(r)?.count ?? null,
      firstDir: "desc",
      cell: (r) => {
        const n = frameKwic(r)?.count;
        if (n == null) return null;
        return n > 1 ? `×${fmtCount(n)}` : <span className="stb-faint">×{fmtCount(Math.max(1, n))}</span>;
      },
      tsv: (r) => {
        const n = frameKwic(r)?.count;
        return n == null ? "" : String(n);
      },
    },
  ];
  const several = input.frames.filter((r) => r.item.queries.length > 1).length;
  const single = !input.terms && input.searches.length === 1 ? input.searches[0] : null;
  // 0 结果按 AI 拿到的算（count、total_count 都是 0），不按守卫过后剩下的行：截图后来删了 / 排除了 ≠ 一处都没找到
  const zero = !!single && single.given === 0 && (single.total ?? 0) === 0 && input.gone === 0;
  const frameParts: CaptionPart[] = zero
    ? [
        single.range ? tf("范围 {range}", { range: dateRangeText(single.range.start, single.range.end, env.startedAt) }) : null,
        single.app ?? t("全部应用"),
      ].filter((p): p is string => !!p)
    : [
        // AI 拿到的张数（含现在不再显示的，后面那句单独写几条不再显示；和翻动态「交给 AI 5 段 · 5 条现在不再显示」一个口径）
        counted(input.frames.length + input.gone, "1 张截图", "{count} 张截图"),
        multiQuery && several > 0 ? tf("{count} 张被几个词同时命中", { count: fmtCount(several) }) : null,
        !input.terms && single && (single.total ?? 0) > single.given
          ? tf("共匹配 {total} 张", { total: fmtCount(single.total ?? 0) })
          : null,
        ...gone.parts,
      ].filter((p): p is string => !!p);
  views.push({
    key: "frames",
    ...(input.terms ? { tab: t("按截图") } : {}),
    rows: input.frames,
    rowKey: (r) => r.key,
    columns: cols,
    sort: { key: "time", dir: "desc" },
    ditto: { col: "time", group: (r) => dayGroup(r.frame?.capturedAt ?? r.item.at, r.key) },
    tone: (r) => (r.gate === "pending" ? "pending" : undefined),
    canOpen: (r) => r.gate === "show" && !!r.frame,
    detail: (r) =>
      r.frame ? (
        <OcrFrameDetail g={{ item: r.item, frame: r.frame }} reveal={env.reveal} onOpen={() => env.openViewer(r.frame!, list, r.item.queries[0])} />
      ) : null,
    preview: (r) => (r.gate === "show" && r.frame ? { frame: r.frame, anchors: r.item.queries } : null),
    copyable: (r) => r.gate === "show" && !env.reveal.concealed(r.item.id),
    empty: zero ? t("一处都没找到 · AI 拿到的是空列表") : emptyText(input.frames.length, input.gone),
    caption: caption(frameParts, info, env, zero ? { noSort: true } : {}),
  });
  return { views, copy: !zero && (input.frames.length > 0 || (input.terms?.length ?? 0) > 0) };
}

/* =====================================================================
   §2.3 细读截图文字
   ===================================================================== */

export function frameTextViews(frames: readonly OcrFrameRow[], meta: { gone: number; calls: number; notLoaded: string | null; info: string[] }, env: StepEnv): StepView<OcrFrameRow>[] {
  const list = viewerList(frames.flatMap((r) => (r.gate === "show" && r.frame ? [r.frame] : [])));
  const gone = goneParts(meta.gone);
  const chars = frames.reduce((sum, r) => sum + r.item.text.length, 0);
  const cols: StepColumn<OcrFrameRow>[] = [
    timeCol<OcrFrameRow>({ at: (r) => r.frame?.capturedAt ?? r.item.at, raw: (r) => r.item.timeLocal, width: w(92, 104) }),
    {
      key: "app",
      label: t("应用"),
      priority: "secondary",
      width: 168,
      bare: true,
      sortValue: (r) => frameApp(r, env).name || null,
      firstDir: "asc",
      cell: (r) => <AppCell app={frameApp(r, env)} icons={env.page.icons} />,
      tsv: (r) => frameApp(r, env).name,
    },
    {
      key: "win",
      label: t("窗口"),
      priority: "primary",
      sortValue: (r) => r.frame?.windowTitle || null,
      firstDir: "asc",
      cell: (r) => {
        if (r.gate === "pending" || !r.frame) return pendingText();
        return r.frame.windowTitle ? <PrivateText text={r.frame.windowTitle} /> : <span className="stb-dim">{t("没有窗口标题")}</span>;
      },
      tsv: (r) => r.frame?.windowTitle ?? "",
    },
    {
      key: "chars",
      label: t("字数"),
      align: "end",
      priority: "secondary",
      width: w(66, 72),
      sortValue: (r) => r.item.text.length,
      firstDir: "desc",
      cell: (r) => (r.gate === "pending" ? null : fmtCount(r.item.text.length)),
      tsv: (r) => String(r.item.text.length),
    },
  ];
  return [
    {
      key: "main",
      rows: frames,
      rowKey: (r) => r.key,
      columns: cols,
      sort: { key: "time", dir: "desc" },
      ditto: { col: "time", group: (r) => dayGroup(r.frame?.capturedAt ?? r.item.at, r.key) },
      tone: (r) => (r.gate === "pending" ? "pending" : undefined),
      canOpen: (r) => r.gate === "show" && !!r.frame,
      detail: (r) => (r.frame ? <FrameTextDetail g={{ item: r.item, frame: r.frame }} reveal={env.reveal} onOpen={() => env.openViewer(r.frame!, list)} /> : null),
      preview: (r) => (r.gate === "show" && r.frame ? { frame: r.frame } : null),
      copyable: (r) => r.gate === "show" && !env.reveal.concealed(r.item.id),
      empty: emptyText(frames.length, meta.gone),
      caption: caption(
        [
          counted(frames.length + meta.gone, "1 张截图", "{count} 张截图"),
          frames.length > 0 ? tf("共 {count} 字", { count: fmtCount(chars) }) : null,
          meta.calls > 1 ? tf("合并了 {count} 次调用", { count: fmtCount(meta.calls) }) : null,
          ...gone.parts,
        ],
        [...gone.info, ...(meta.notLoaded ? [meta.notLoaded] : []), ...meta.info],
        env,
      ),
    },
  ];
}

/* =====================================================================
   §2.4 / §2.5 截图表（按画面内容找、看动态截图、查看截图、按时间列截图）
   ===================================================================== */

export type ShotRow = {
  key: string;
  gate: Gate;
  frame?: FrameRow;
  at: number | null;
  raw: string;
  /** 工具结果里的应用名（帧缓存里没有应用 id 时用） */
  app: string;
  /** 画面：描述（按画面内容找）/ 窗口标题 */
  what: string;
  /** 画面列是不是描述（按画面内容找） */
  isDescription: boolean;
  keywords: string[];
  /** 所属动态 */
  segmentId: number | null;
  /** 没有画面描述时给摘录（看动态截图 / 按时间列截图） */
  item?: FrameItem;
};

/** 所属动态的标题：这一轮拿到过、而且现在重筛干净的才写 */
export function segTitleOf(id: number | null, env: StepEnv): { title: string; start: number | null; end: number | null } | null {
  if (id == null) return null;
  const info = env.segTitles.get(id);
  if (!info) return null;
  const title = info.title && env.checkGate(info.check) === "show" ? info.title : "";
  return { title, start: info.start, end: info.end };
}

export function shotViews(
  rows: readonly ShotRow[],
  meta: {
    kind: "meta" | "samples" | "images" | "list";
    parts: CaptionPart[];
    info: string[];
    gone: number;
    head?: ReactNode;
    withSeg: boolean;
    /** AI 什么都没拿到时表体那一行（查看截图：「当前模型不能看图」「这次没有发送任何截图」）；不给用默认 */
    empty?: string;
  },
  env: StepEnv,
): StepView<ShotRow>[] {
  const list = viewerList(rows.flatMap((r) => (r.gate === "show" && r.frame ? [r.frame] : [])));
  const gone = goneParts(meta.gone);
  const shotApp = (r: ShotRow): AppRef => (r.frame?.appId ? { id: r.frame.appId, name: env.page.appName(r.frame.appId) || r.app } : env.appRef(r.app));
  const anyTitle = rows.some((r) => !!segTitleOf(r.segmentId, env)?.title);
  const cols: StepColumn<ShotRow>[] = [
    timeCol<ShotRow>({ at: (r) => r.frame?.capturedAt ?? r.at, raw: (r) => r.raw, width: w(92, 104) }),
    {
      key: "app",
      label: t("应用"),
      priority: "secondary",
      width: 116,
      bare: true,
      sortValue: (r) => shotApp(r).name || null,
      firstDir: "asc",
      cell: (r) => <AppCell app={shotApp(r)} icons={env.page.icons} />,
      tsv: (r) => shotApp(r).name,
    },
    {
      key: "what",
      label: t("画面"),
      priority: "primary",
      ...(meta.kind === "meta" ? { wrap: 2 as const } : {}),
      cell: (r) => {
        if (r.gate === "pending") return pendingText();
        const title = r.isDescription ? r.what : r.frame?.windowTitle || r.what;
        if (title) return <PrivateText text={title} />;
        if (r.item?.text && !env.reveal.concealed(r.item.id)) return <PrivateText text={r.item.text.slice(0, 40)} className="stb-dim" />;
        return <span className="stb-dim">{t("没有窗口标题")}</span>;
      },
      tsv: (r) => (r.isDescription ? r.what : r.frame?.windowTitle || r.what),
    },
  ];
  if (meta.withSeg && (meta.kind === "meta" || anyTitle)) {
    cols.push({
      key: "seg",
      label: t("所属动态"),
      priority: "secondary",
      width: 168,
      uniform: (r) => String(r.segmentId ?? ""),
      lift: (r) => {
        const info = segTitleOf(r.segmentId, env);
        const span = info?.start != null ? fmtSpan(info.start, info.end ?? info.start) : "";
        if (info?.title) {
          return (
            <>
              <span className="stb-lift-m">{t("都来自动态")}</span>
              <span className="stb-lift-t stb-private" title={info.title}>
                {info.title}
              </span>
              {span && <span className="stb-lift-m">{span}</span>}
            </>
          );
        }
        if (meta.kind === "meta" && span) {
          return (
            <>
              <span className="stb-lift-m">{t("都来自同一段动态")}</span>
              <span className="stb-lift-m">{span}</span>
            </>
          );
        }
        return null;
      },
      cell: (r) => {
        const info = segTitleOf(r.segmentId, env);
        if (info?.title) return <PrivateText text={info.title} />;
        if (meta.kind === "meta" && info?.start != null) return <span className="stb-dim">{fmtSpan(info.start, info.end ?? info.start)}</span>;
        return <span className="stb-dim">{t("这一轮没拿到标题")}</span>;
      },
      tsv: (r) => segTitleOf(r.segmentId, env)?.title ?? "",
    });
  }
  cols.push({
    key: "img",
    label: t("图"),
    align: "end",
    priority: "secondary",
    width: 62,
    img: true,
    cell: (r) =>
      r.gate === "show" && r.frame ? (
        <ThumbCell frame={r.frame} label={frameStamp(r.frame.capturedAt)} onOpen={() => env.openViewer(r.frame!, list)} />
      ) : null,
  });
  return [
    {
      key: "main",
      rows,
      rowKey: (r) => r.key,
      columns: cols,
      sort: { key: "time", dir: "desc" },
      ditto: { col: "time", group: (r) => dayGroup(r.frame?.capturedAt ?? r.at, r.key) },
      tone: (r) => (r.gate === "pending" ? "pending" : undefined),
      canOpen: (r) => r.gate === "show" && !!r.frame,
      detail: (r) =>
        r.frame ? (
          <ShotDetail
            frame={r.frame}
            keywords={r.keywords}
            item={r.isDescription ? undefined : r.item}
            reveal={env.reveal}
            onOpen={() => env.openViewer(r.frame!, list)}
          />
        ) : null,
      preview: (r) => (r.gate === "show" && r.frame ? { frame: r.frame } : null),
      copyable: (r) => r.gate === "show" && !(r.item && env.reveal.concealed(r.item.id)),
      empty: emptyText(rows.length, meta.gone, meta.empty),
      ...(meta.head ? { head: meta.head } : {}),
      caption: caption([...meta.parts, ...gone.parts], [...gone.info, ...meta.info], env),
    },
  ];
}

/** 按画面内容找的行：每条描述 × 它的截图；描述守卫和截图守卫任一 pending → pending，截图 gone → 不进行 */
export function metaRows(items: readonly MetaItem[], env: StepEnv): { rows: ShotRow[]; gone: number } {
  const rows: ShotRow[] = [];
  let gone = 0;
  for (const m of items) {
    const textGate: Gate = m.desc.text ? env.checkGate(m.desc.check) : "show";
    const fg = m.frameId != null ? env.frameGate(m.frameId) : { gate: "show" as Gate, frame: undefined };
    if (textGate === "gone" || fg.gate === "gone") {
      gone += 1;
      continue;
    }
    const gate: Gate = textGate === "pending" || fg.gate === "pending" ? "pending" : "show";
    rows.push({
      key: m.key,
      gate,
      frame: fg.frame,
      at: fg.frame?.capturedAt ?? m.start,
      raw: m.desc.startLocal,
      app: m.desc.apps[0] ?? "",
      what: m.desc.text,
      isDescription: true,
      keywords: m.desc.keywords,
      segmentId: m.desc.segmentId,
    });
  }
  return { rows, gone };
}

/** 截图列表（样本 / 查看截图 / 按时间列截图）的行 */
export function frameShotRows(items: readonly FrameItem[], env: StepEnv): { rows: ShotRow[]; gone: number } {
  const rows: ShotRow[] = [];
  let gone = 0;
  for (const item of items) {
    const g = env.frameGate(item.id);
    if (g.gate === "gone") {
      gone += 1;
      continue;
    }
    rows.push({
      key: item.key,
      gate: g.gate,
      frame: g.frame,
      at: item.at,
      raw: item.timeLocal,
      app: item.app,
      what: "",
      isDescription: false,
      keywords: [],
      segmentId: item.segmentId,
      item,
    });
  }
  return { rows, gone };
}

/** 「AI 想看 · 理由」（查看截图的 reason） */
export const reasonHead = (reason: string): ReactNode =>
  reason ? (
    <>
      <span className="stb-lift-m">{t("AI 想看")}</span>
      <span className="stb-lift-t stb-private" title={reason}>
        {reason}
      </span>
    </>
  ) : null;

/* =====================================================================
   §2.6 读完整总结
   ===================================================================== */

export function summaryViews(
  rows: readonly SummaryStepRow[],
  meta: { gate: Gate; parts: CaptionPart[]; info: string[]; gone: number; head: ReactNode },
  env: StepEnv,
): StepView<SummaryStepRow>[] {
  const pending = meta.gate === "pending";
  const shown = meta.gate === "show" ? rows : [];
  // 不再显示时整份经过都不显示：按步数计
  const goneCount = meta.gate === "gone" ? Math.max(1, rows.length, meta.gone) : meta.gone;
  const gone = goneParts(goneCount);
  const frameOf = (id: number | null) => {
    if (id == null) return undefined;
    const g = env.frameGate(id);
    return g.gate === "show" ? g.frame : undefined;
  };
  const list = viewerList(shown.flatMap((r) => [frameOf(r.fromFrame), frameOf(r.toFrame)].filter((f): f is FrameRow => !!f)));
  // 视图按这份经过本身分（不按守卫）：还在确认时也是「重点步骤｜全部」，确认完不用换视图（StepTable 第一次渲染就停在重点步骤）
  const listed = meta.gate === "gone" ? [] : rows;
  const keyCount = listed.filter((r) => r.highlight).length;
  const pendingRow: SummaryStepRow = { key: "pending", start: NaN, end: NaN, label: "", detail: "", highlight: false, fromFrame: null, toFrame: null };
  const columns = (all: boolean): StepColumn<SummaryStepRow>[] => [
    {
      key: "time",
      label: t("时间"),
      priority: "secondary",
      width: 104,
      bare: true,
      sortValue: (r) => (Number.isFinite(r.start) ? r.start : null),
      firstDir: "asc",
      sortName: { asc: t("按时间"), desc: t("按时间倒序") },
      cell: (r) => (Number.isFinite(r.start) ? <span className="stb-when"><span className="stb-tt">{`${clockOf(r.start)}–${clockOf(r.end)}`}</span></span> : null),
      tsv: (r) => (Number.isFinite(r.start) ? `${clockOf(r.start)}–${clockOf(r.end)}` : ""),
    },
    {
      key: "label",
      label: t("步骤"),
      priority: "primary",
      cell: (r) =>
        r.key === "pending" ? (
          pendingText()
        ) : (
          <>
            {all && r.highlight && (
              <span className="stb-star" role="img" aria-label={t("重点步骤")}>
                ★
              </span>
            )}
            <PrivateText text={r.label} />
          </>
        ),
      tsv: (r) => (all && r.highlight ? `★ ${r.label}` : r.label),
    },
    {
      key: "shot",
      label: t("图"),
      align: "end",
      priority: "secondary",
      width: 62,
      img: true,
      cell: (r) => {
        const frame = frameOf(r.toFrame) ?? frameOf(r.fromFrame);
        return frame ? <ThumbCell frame={frame} label={frameStamp(frame.capturedAt)} onOpen={() => env.openViewer(frame, list)} /> : null;
      },
    },
  ];
  const view = (key: string, list2: readonly SummaryStepRow[], all: boolean, tab?: string): StepView<SummaryStepRow> => ({
    key,
    ...(tab ? { tab, tabCount: list2.length } : {}),
    rows: pending ? [pendingRow] : shown.length > 0 ? list2 : [],
    rowKey: (r) => r.key,
    columns: columns(all),
    sort: { key: "time", dir: "asc" },
    ...(all ? { cap: 20 } : {}),
    tone: (r) => (r.key === "pending" ? "pending" : all && !r.highlight ? "plain" : undefined),
    canOpen: (r) => r.key !== "pending" && (!!r.detail || r.fromFrame != null || r.toFrame != null),
    detail: (r) => {
      const frames = [...new Map([frameOf(r.fromFrame), frameOf(r.toFrame)].filter((f): f is FrameRow => !!f).map((f) => [f.id, f])).values()];
      return <SummaryStepDetail detail={r.detail} frames={frames} page={env.page} list={list} />;
    },
    preview: (r) => {
      const frame = frameOf(r.toFrame) ?? frameOf(r.fromFrame);
      return frame ? { frame } : null;
    },
    copyable: (r) => r.key !== "pending",
    empty: emptyText(0, goneCount),
    head: meta.head,
    caption: caption([...meta.parts, ...gone.parts], [...gone.info, ...meta.info], env),
  });
  if (keyCount > 0) return [view("key", listed.filter((r) => r.highlight), false, t("重点步骤")), view("all", listed, true, t("全部"))];
  return [view("all", listed, false)];
}


/* =====================================================================
   §2.7 应用用时
   ===================================================================== */

type UsageApp = UsageData["apps"][number] & { key: string; ref: AppRef };
type UsageDay = NonNullable<UsageData["days"]>[number] & { key: string; at: number | null };

export function usageViews(usage: UsageData, info: string[], env: StepEnv): StepView<any>[] {
  const apps: UsageApp[] = usage.apps.map((a, i) => ({ ...a, key: `a${i}:${a.appId}`, ref: a.appId ? { id: a.appId, name: a.app } : env.appRef(a.app) }));
  const timed = usage.totalMinutes != null;
  const maxMin = Math.max(1, ...apps.map((a) => a.minutes ?? 0));
  const maxShots = Math.max(1, ...apps.map((a) => a.screenshots));
  const totalShots = usage.screenshots;
  const range = usage.start != null && usage.end != null ? dateRangeText(usage.start, usage.end, env.startedAt) : "";
  const baseParts = (n: string): CaptionPart[] =>
    [
      n,
      range,
      t("时长按截图估算：锁屏、离开、暂停记录的时间不算"),
      !timed && totalShots > 0 ? t("这段时间截图太多，没有估算时长，只给了截图数") : null,
      usage.other === 1 ? t("另 1 张截图没认出应用") : usage.other > 1 ? tf("另 {count} 张截图没认出应用", { count: fmtCount(usage.other) }) : null,
    ].filter((p): p is string => !!p);
  const empty = usage.screenshots === 0 ? t("这段时间没有截图记录") : usage.appNote ? t("没有对上这个应用") : t("这次没有结果，AI 拿到的是空列表");
  const appCols: StepColumn<UsageApp>[] = [
    {
      key: "app",
      label: t("应用"),
      priority: "primary",
      width: 196,
      sortValue: (r) => r.app || null,
      firstDir: "asc",
      cell: (r) => <AppCell app={r.ref} icons={env.page.icons} />,
      tsv: (r) => r.app,
    },
    {
      key: "min",
      label: t("时长"),
      align: "end",
      priority: "secondary",
      em: true,
      sortValue: (r) => (timed ? r.minutes : r.screenshots),
      firstDir: "desc",
      sortName: { desc: t("按时长从多到少"), asc: t("按时长从少到多") },
      cell: (r) => (
        <ColorBar
          ratio={timed ? (r.minutes ?? 0) / maxMin : r.screenshots / maxShots}
          color={env.color(r.ref.id)}
          text={timed ? minutesText(r.minutes) : "—"}
          vw={w(76, 64)}
        />
      ),
      tsv: (r) => (r.minutes == null ? "" : String(Math.round(r.minutes))),
    },
    {
      key: "pct",
      label: t("占比"),
      align: "end",
      priority: "secondary",
      width: 58,
      cell: (r) => {
        const text = timed ? pctText(r.minutes ?? 0, usage.totalMinutes ?? 0, locale()) : pctText(r.screenshots, totalShots, locale());
        return text === "<1%" ? <span className="stb-dim">{text}</span> : text;
      },
      tsv: (r) => (timed ? pctText(r.minutes ?? 0, usage.totalMinutes ?? 0, locale()) : pctText(r.screenshots, totalShots, locale())),
    },
    {
      key: "shots",
      label: t("截图数"),
      align: "end",
      priority: "secondary",
      width: 70,
      sortValue: (r) => r.screenshots,
      firstDir: "desc",
      cell: (r) => fmtCount(r.screenshots),
      tsv: (r) => String(r.screenshots),
    },
    {
      key: "segs",
      label: t("动态段"),
      align: "end",
      priority: "tertiary",
      width: 64,
      sortValue: (r) => r.segments,
      firstDir: "desc",
      cell: (r) => (r.segments > 0 ? fmtCount(r.segments) : <span className="stb-faint">0</span>),
      tsv: (r) => String(r.segments),
    },
  ];
  const views: StepView<any>[] = [
    {
      key: "apps",
      ...(usage.days ? { tab: t("按应用") } : {}),
      rows: apps,
      rowKey: (r: UsageApp) => r.key,
      columns: appCols,
      sort: { key: "min", dir: "desc" },
      empty,
      ...(apps.length > 0
        ? {
            foot: {
              app: t("合计"),
              min: timed ? minutesText(usage.totalMinutes) : "—",
              pct: "100%",
              shots: fmtCount(usage.screenshots),
              segs: fmtCount(usage.summarizedSegments),
            },
          }
        : {}),
      caption: caption(baseParts(counted(apps.length, "1 个应用", "{count} 个应用")), info, env, { noSort: true }),
    } satisfies StepView<UsageApp>,
  ];
  if (usage.days) {
    const days: UsageDay[] = usage.days.map((d, i) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d.date);
      const at = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
      return { ...d, key: `d${i}:${d.date}`, at };
    });
    const maxDay = Math.max(1, ...days.map((d) => (timed ? (d.minutes ?? 0) : d.screenshots)));
    const dayCols: StepColumn<UsageDay>[] = [
      {
        key: "date",
        label: t("日期"),
        priority: "primary",
        width: 196,
        sortValue: (r) => r.at ?? r.date,
        firstDir: "asc",
        sortName: { asc: t("按日期"), desc: t("按日期倒序") },
        cell: (r) =>
          r.at != null ? (
            <>
              {shortDate(r.at)} <span className="stb-dim">{shortWeekday(r.at)}</span>
            </>
          ) : (
            r.date
          ),
        tsv: (r) => (r.at != null ? `${shortDate(r.at)} ${shortWeekday(r.at)}` : r.date),
      },
      {
        key: "min",
        label: t("时长"),
        align: "end",
        priority: "secondary",
        em: true,
        sortValue: (r) => (timed ? r.minutes : r.screenshots),
        firstDir: "desc",
        sortName: { desc: t("按时长从多到少"), asc: t("按时长从少到多") },
        cell: (r) =>
          (timed ? !r.minutes : r.screenshots === 0) ? (
            <span className="stb-dim">{t("没有记录")}</span>
          ) : (
            <ColorBar ratio={(timed ? (r.minutes ?? 0) : r.screenshots) / maxDay} color={NEUTRAL} text={timed ? minutesText(r.minutes) : "—"} vw={w(76, 64)} />
          ),
        tsv: (r) => (r.minutes == null ? "" : String(Math.round(r.minutes))),
      },
      {
        key: "shots",
        label: t("截图数"),
        align: "end",
        priority: "secondary",
        width: 70,
        sortValue: (r) => r.screenshots,
        firstDir: "desc",
        cell: (r) => (r.screenshots > 0 ? fmtCount(r.screenshots) : <span className="stb-faint">0</span>),
        tsv: (r) => String(r.screenshots),
      },
      {
        key: "top",
        label: t("前三应用"),
        priority: "secondary",
        width: 122,
        cell: (r) => <AppIcons apps={r.topApps.slice(0, 3).map((a) => env.appRef(a.app))} icons={env.page.icons} />,
        tsv: (r) => r.topApps.slice(0, 3).map((a) => a.app).join(", "),
      },
    ];
    views.push({
      key: "days",
      tab: t("按天"),
      rows: days,
      rowKey: (r: UsageDay) => r.key,
      columns: dayCols,
      sort: { key: "date", dir: "asc" },
      tone: (r: UsageDay) => (!r.minutes || r.screenshots === 0 ? "muted" : undefined),
      empty,
      ...(days.length > 0 ? { foot: { date: t("合计"), min: timed ? minutesText(usage.totalMinutes) : "—", shots: fmtCount(usage.screenshots) } } : {}),
      caption: caption(baseParts(counted(days.length, "1 天", "{count} 天")), info, env, { noSort: true }),
    } satisfies StepView<UsageDay>);
  }
  return views;
}

/* =====================================================================
   §2.9 没恢复的失败
   ===================================================================== */

export function failViews(rows: readonly FailRow[], sameRaw: boolean, name: string, info: string[], env: StepEnv): StepView<FailRow>[] {
  const cols: StepColumn<FailRow>[] = [];
  if (rows.length > 1) {
    cols.push({ key: "n", label: t("次数"), priority: "secondary", width: 72, cell: (r) => tf("第 {n} 次", { n: r.n }), tsv: (r) => tf("第 {n} 次", { n: r.n }) });
  }
  cols.push({
    key: "res",
    label: t("结果"),
    priority: "primary",
    wrap: 2,
    cell: (r) => <PrivateText text={r.error} />,
    tsv: (r) => r.error,
  });
  if (!sameRaw) {
    cols.push({
      key: "raw",
      label: t("AI 收到的原话"),
      // 用户点「显示原话」要的列：窄栏也不藏（三级列 ≤520px 会被藏掉，开关就成了摆设）
      priority: "secondary",
      width: 330,
      optional: true,
      cell: (r) => <PrivateText text={r.rawError} className="stb-raw" />,
      tsv: (r) => r.rawError,
    });
  }
  return [
    {
      // 失败表自己的 key：同一行之后重试成功换成结果表时，失败表记下的状态（sort: null）不会套到结果表上
      key: "fail",
      rows,
      rowKey: (r) => r.key,
      columns: cols,
      sort: null,
      canOpen: () => !sameRaw,
      detail: (r) => <FailDetail name={name} rawError={r.rawError} input={r.input} />,
      preview: () => null,
      caption: caption(
        [
          counted(rows.length, "1 次，没有恢复", "{count} 次，没有恢复"),
          t("AI 没拿到这一步的结果"),
          sameRaw ? t("AI 收到的原话就是这一句") : { toggle: "optional", label: t("显示原话"), openLabel: t("藏起原话") },
        ],
        info,
        env,
        { noSort: true },
      ),
    },
  ];
}
