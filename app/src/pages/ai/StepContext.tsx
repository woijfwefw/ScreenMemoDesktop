/**
 * M3 Process / D03 fix2 §8：过程列表里每一行工具点开后「这一步交给 AI 的内容」（TurnProcess.tsx 的 ToolRow 在这一行下面就地渲染 RowContext）。
 *
 * 内容来自 toolContext.ts 的 stepContext：这次调用在它那一轮发给模型的那一份（和 agent.ts toModelOutput 同一个函数），按工具写成好读的条目，
 * 再加几行按数字字段写的说明（筛掉了什么、CLI 之后的轮次拿不到、排除规则后来改过……）。
 *
 * 隐私：条目要按现在的规则再过一遍守卫才显示（useEvidence）：
 * - 截图：和右栏来源同一张表（frameStatusStore）。现在确认能看（ok）而且缓存里有 → 显示；还没结论 → 「正在确认能否显示…」；
 *   排除的网站 / 删了 → 不列，只在末尾写一个数字；
 * - 动态 / 图片描述：调用时摘要就没发的只写时间和应用；有文字的按这次调用记下的筛查依据重筛，干净才显示。
 *   结论按依据记（segCheckStore），不用右栏按段 id 记的标题结论（segTitleStore）：那边的 false 也可能只是「没有标题可显示」，
 *   那边的 true 也可能是别的调用、别的依据得出的；
 * - 截图文字在「隐私模式 / 敏感内容保护」下命中敏感词时先遮住，点「仍然显示」才露出来（和输入框里的截图卡同一个判断）。
 * 交给模型的说明原句（skipped_note 等）从不显示。
 *
 * 一行里有失败的调用（重试前的、没恢复的）：先列「AI 收到的报错」，每次失败一条原句（就是模型收到的那句，过程行上只写人话）。
 * 一行合了几次调用（翻页、整轮聚合的截图文字、相邻的几次动态样本……）：每次一节，标题是这次的说法（翻页的写「第 n 页」），默认只展开第一节。
 * 截图条目：左边 128×72 的缩略图（点开查看器），右边「时刻 · 应用」、截图文字（先折成 3 行）。
 * 动态条目（时间 · 应用 + 标题）点开 AI 页内的只读抽屉（useOpenSegment：抽屉里的上一段 / 下一段在这次调用结果的动态里走；
 * 老后端没有 ai_segment_rows 时它自己退回去动态页定位）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FC, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { currentLang, t, tf, useT } from "../../i18n";
import { imagesSentFor, subscribeImagesSent } from "../../ai/toolPayload";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { useStoreSelector, type AiPageValue } from "./context";
import { fmtSpan, fmtWhen } from "./SourcesPanel";
import { needsClamp, stepContext, type CtxDescription, type CtxFrame, type SegCheck, type StepContext } from "./toolContext";
import { counted, pageNoOf, type RawPart, type ToolStep } from "./toolPresenter";
import { useOpenSegment } from "./segmentRows";
import {
  frameStatusStore,
  localDay,
  parseLocalTime,
  revalidateEvidence,
  segCheckStore,
  segTitleStore,
  useFrameStatuses,
  useSegChecks,
} from "./useEvidence";

/** 列表先列这么多条，多的点「再显示 N 条」 */
const LIST_CAP = 8;

type Gate = "show" | "pending" | "gone";

/** 要确认能不能显示的帧 */
export function frameIdsOf(ctx: StepContext | null): number[] {
  if (!ctx) return [];
  if (ctx.kind === "frames") return ctx.frames.map((f) => f.id);
  if (ctx.kind === "images") return ctx.frameIds;
  return [];
}

/** 动态文字的显示标记：有标题用标题，没有就用正文（守卫只看「有没有字」和筛查依据，不看写的是什么） */
export const segMark = (title: string, body: string, steps: readonly string[] = []) => title || body || steps.join("\n");

/** 要按现在的规则确认还干不干净的筛查依据（动态文字、图片描述、摘要没发时发出去的那几步经过） */
export function checksOf(ctx: StepContext | null): SegCheck[] {
  if (!ctx) return [];
  let list: (SegCheck | null)[] = [];
  if (ctx.kind === "segments") {
    list = ctx.segments.filter((s) => !s.withheld && segMark(s.title, s.body)).map((s) => s.check);
  } else if (ctx.kind === "segmentResult") {
    const s = ctx.segment;
    // 摘要没发：发出去的经过（v2 拆出来的、或截断前完整的那几步）要按现在的规则重筛
    if (s.withheld ? ctx.steps.length > 0 || ctx.stepItems.length > 0 : segMark(s.title, s.body, ctx.steps)) list = [s.check];
  } else if (ctx.kind === "descriptions") {
    list = ctx.items.filter((d) => d.text).map((d) => d.check);
  }
  return list.filter((x): x is SegCheck => x != null);
}

const flip = <K,>(set: ReadonlySet<K>, key: K): ReadonlySet<K> => {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
};

/** 应用名：最多 3 个，多的写 +N */
const appsText = (apps: readonly string[]) => (apps.length === 0 ? "" : `${apps.slice(0, 3).join(t("、"))}${apps.length > 3 ? ` +${apps.length - 3}` : ""}`);

/** 一段时间：读得出来写「11/15 13:05–14:20」，读不出来原样 */
export function spanText(startLocal: string, endLocal: string): string {
  const start = parseLocalTime(startLocal);
  if (start == null) return [startLocal, endLocal].filter(Boolean).join("–");
  const end = parseLocalTime(endLocal);
  return fmtSpan(start, end ?? start);
}

/**
 * 一节的标题：翻页的「第 n 页 · 50 段」；其它「这次的说法 · 命中数」（同一次查询翻到后面的页带上「第 n 页」）。
 * label = 这次的说法（step.label：带搜索词 / 动态标题，隐私模糊时要糊，单独一个 .aip-ctx-page-l）；rest = 页码和计数（不糊）
 */
function memberHeading(step: ToolStep, paged: boolean): { label: string; rest: string } {
  const page = pageNoOf(step.part);
  if (paged) return { label: "", rest: [tf("第 {n} 页", { n: page }), step.detail].filter(Boolean).join(" · ") };
  return { label: step.label, rest: [page > 1 ? tf("第 {n} 页", { n: page }) : null, step.detail].filter(Boolean).join(" · ") };
}

/** 节标题的文字：说法（.aip-ctx-page-l，隐私模糊）+「 · 」+ 页码 / 计数 */
const MemberHeading: FC<{ step: ToolStep; paged: boolean }> = ({ step, paged }) => {
  const { label, rest } = memberHeading(step, paged);
  return (
    <span>
      {label ? <span className="aip-ctx-page-l">{label}</span> : null}
      {label && rest ? ` · ${rest}` : rest || null}
    </span>
  );
};

/**
 * 一行（过程列表里的一个桶）交给 AI 的内容：先列 AI 收到的报错（失败的那几次），再列每次成功调用的条目。
 * 只有一次时直接列（没有节标题）；几次时每次一节（可开合，默认只展开第一次有内容时的那一节；按调用的 key 记开合，流式中新来的一节
 * 默认收起，已开的不变——先跑完的后插到前面也不换人；一节变几节时那一节不重挂，「再显示 N 条」和焦点都留着）。
 * paged = 这一行是同一次查询翻的几页；turnId = 这条回答（动态抽屉记下从哪一轮打开的）
 */
export const RowContext: FC<{ members: readonly ToolStep[]; page: AiPageValue; paged?: boolean; turnId?: string }> = ({
  members,
  page,
  paged = false,
  turnId,
}) => {
  useT();
  const attempts = members.filter((step) => step.status === "error" && !!step.rawError);
  const shown = members.filter((step) => step.status !== "error" && step.hasContext);
  // 开着的节按调用的 key 记（不按下标）：先跑完的那次先出现、后来前面又插进一次时，用户开着的那一节不换人。
  // 第一次有内容时把那时的第一节记成开着（只记一次）；之后新来的节默认收着
  const [openSections, setOpenSections] = useState<{ seeded: boolean; keys: ReadonlySet<string> }>(() =>
    shown.length > 0 ? { seeded: true, keys: new Set([shown[0].key]) } : { seeded: false, keys: NO_SECTIONS },
  );
  if (!openSections.seeded && shown.length > 0) setOpenSections({ seeded: true, keys: new Set([shown[0].key]) });
  const multi = shown.length > 1;
  return (
    <>
      {attempts.length > 0 && (
        <section className="aip-ctx-sec aip-ctx-errs">
          <div className="aip-ctx-h">{t("AI 收到的报错")}</div>
          <ol className="aip-ctx-errlist">
            {attempts.map((attempt, index) => (
              <li key={attempt.key} className="aip-ctx-err">
                <span className="aip-ctx-n">{tf("第 {n} 次", { n: index + 1 })}</span>
                <span className="aip-ctx-text aip-ctx-raw">{attempt.rawError}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {/* 树的形状不随节数变：一节时也是同一个带 key 的 <section>（只是没有标题行），第二节来了第一节的 CtxBody 不重挂
          （「再显示 N 条」「仍然显示」、焦点都留着）；标题行占第一个位置（一节时是 null），CtxBody 一直在第二个位置 */}
      {shown.map((step) => {
        const open = !multi || openSections.keys.has(step.key);
        return (
          <section key={step.key} className={multi ? "aip-ctx-sec aip-ctx-page" : "aip-ctx-sec aip-ctx-one"}>
            {multi ? (
              <button
                type="button"
                className="aip-textbtn aip-ctx-page-h"
                aria-expanded={open}
                onClick={() => setOpenSections((prev) => ({ seeded: true, keys: flip(prev.keys, step.key) }))}
              >
                <MemberHeading step={step} paged={paged} />
                {open ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
              </button>
            ) : null}
            {open ? <CtxBody part={step.part} page={page} turnId={turnId} /> : null}
          </section>
        );
      })}
    </>
  );
};

const NO_SECTIONS: ReadonlySet<string> = new Set();

/** 这次调用结果里的动态 id（抽屉里的上一段 / 下一段在里面走） */
export function segIdsOf(ctx: StepContext | null): number[] {
  if (!ctx) return [];
  if (ctx.kind === "segments") return ctx.segments.map((s) => s.id).filter((id) => id > 0);
  if (ctx.kind === "segmentResult") return ctx.segment.id > 0 ? [ctx.segment.id] : [];
  if (ctx.kind === "descriptions") return [...new Set(ctx.items.map((d) => d.segmentId).filter((id) => id > 0))];
  return [];
}

/** 一次调用的条目和说明（翻页的每一页各一份） */
const CtxBody: FC<{ part: RawPart; page: AiPageValue; turnId?: string }> = ({ part, page, turnId }) => {
  const lang = currentLang();
  const openSegment = useOpenSegment(turnId);
  useEffect(revalidateEvidence, []);
  const cli = part.providerExecuted === true;
  const callId = String(part.toolCallId ?? "");
  // 按 id + 这次的结果对：同一个 id 在别的轮次又用过时，不拿那一次的记录
  const sent = useSyncExternalStore(
    subscribeImagesSent,
    () => imagesSentFor(callId, part.output),
    () => imagesSentFor(callId, part.output),
  );
  // 现在的排除规则指纹（守卫的结论按它记）：和这次调用时记下的不一样 = 之后改过规则
  // （本机 CLI 模型的结果也算：换成 API 模型接着聊时按新规则重放）
  const fk = useStoreSelector(frameStatusStore, (s) => s.key);
  const ck = useStoreSelector(segCheckStore, (s) => s.key);
  const sk = useStoreSelector(segTitleStore, (s) => s.key);
  const currentKey = fk ?? ck ?? sk;
  const recordedKey = part.output?.exclusion_key;
  const rulesChanged = typeof recordedKey === "string" && currentKey != null && currentKey !== recordedKey;
  const ctx = useMemo(
    () => stepContext(part, { cli, rulesChanged, imagesSent: sent }),
    // 按 part 里不变的字段算，不按外壳：流式时 @ai-sdk/react 每次更新都把这条消息的 part 浅拷贝一遍（output / input 还是原来那个）。
    // lang：说明是按界面语言写的
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [part.type, part.toolName, part.state, part.errorText, part.input, part.output, cli, rulesChanged, sent, lang],
  );
  const statusOf = useFrameStatuses(frameIdsOf(ctx), page.evidence);
  const checks = useMemo(() => checksOf(ctx), [ctx]);
  const segIds = useMemo(() => segIdsOf(ctx), [ctx]);
  const verdictOf = useSegChecks(checks);
  const protection = useMediaProtection();
  const [showAll, setShowAll] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const [revealed, setRevealed] = useState<ReadonlySet<number>>(() => new Set());
  /** 「仍然显示」按下后接住焦点的那一条（按钮自己会被换掉，焦点不能掉到 body） */
  const revealFocus = useRef<number | null>(null);

  if (!ctx) return null;

  /* ---------- 守卫 ---------- */
  const frameGate = (frameId: number): { gate: Gate; frame?: FrameRow } => {
    const status = statusOf(frameId);
    if (status === "hidden" || status === "deleted") return { gate: "gone" };
    const frame = status === "ok" ? page.evidence.getFrame(frameId) : undefined;
    return frame ? { gate: "show", frame } : { gate: "pending" };
  };
  /** 这次调用记下的一份筛查依据现在还干不干净；没有依据的拿不准，不显示 */
  const checkGate = (check: SegCheck | null): Gate => {
    if (!check) return "gone";
    const verdict = verdictOf(check);
    return verdict === true ? "show" : verdict === false ? "gone" : "pending";
  };
  /** 动态文字：调用时没发的、没有字的不用判断；其余按这次调用的筛查依据重筛的结论 */
  const segGate = (withheld: boolean, mark: string, check: SegCheck | null): Gate => (withheld || !mark ? "show" : checkGate(check));

  /* ---------- 小部件 ---------- */
  /** 长文字（先折成 3 行）。focusOnReveal：刚按「仍然显示」露出来的这一条接住焦点 */
  const textBlock = (text: string, index: number, focusOnReveal = false): ReactNode => {
    if (!text) return null;
    const clamp = needsClamp(text);
    const open = opened.has(index);
    return (
      <>
        <div
          className={`aip-ctx-text${clamp && !open ? " is-clamped" : ""}`}
          tabIndex={focusOnReveal ? -1 : undefined}
          ref={
            focusOnReveal
              ? (el) => {
                  if (el && revealFocus.current === index) {
                    revealFocus.current = null;
                    el.focus({ preventScroll: true });
                  }
                }
              : undefined
          }
        >
          {text}
        </div>
        {clamp && (
          <button type="button" className="aip-ctx-more" aria-expanded={open} onClick={() => setOpened((prev) => flip(prev, index))}>
            {open ? t("收起全文") : t("显示全部")}
          </button>
        )}
      </>
    );
  };

  const segHead = (segmentId: number, startLocal: string, endLocal: string, apps: readonly string[], title: string): ReactNode => {
    const start = parseLocalTime(startLocal);
    const day = start != null && segmentId > 0 ? localDay(start) : "";
    const inner = (
      <>
        <span className="aip-ctx-meta">{[spanText(startLocal, endLocal), appsText(apps)].filter(Boolean).join(" · ")}</span>
        {title && <span className="aip-ctx-title">{title}</span>}
      </>
    );
    return day ? (
      <button type="button" className="aip-ctx-open" title={t("打开这段动态")} onClick={() => openSegment({ id: segmentId, day }, segIds)}>
        {inner}
      </button>
    ) : (
      <span className="aip-ctx-head">{inner}</span>
    );
  };

  /** 一帧：左边缩略图（点开查看器），右边时刻 · 应用、截图文字（长的先折成 3 行；敏感的先遮住） */
  const frameRow = (f: CtxFrame, frame: FrameRow, index: number, list: FrameRow[], highlight?: string): ReactNode => {
    const at = parseLocalTime(f.timeLocal);
    const when = at != null ? fmtWhen(at) : f.timeLocal;
    const label = tf("截图 {time} · {app}", { time: when, app: f.app });
    const probe = { ocrText: frame.ocrText ?? f.text };
    // 遮的是这里要显示的文字：没有文字就没什么可遮
    const concealed =
      !!f.text && !revealed.has(index) && ((protection.privacyMode && isPrivateFrame(probe)) || (protection.nsfwProtection && isNsfwFrame(probe)));
    return (
      <div className="aip-ctx-frame">
        <button
          type="button"
          className="aip-ctx-thumb"
          aria-label={label}
          title={label}
          onClick={() => page.nav.openViewer(frame, list, highlight ? { highlight } : undefined)}
        >
          <FrameThumbnail frame={frame} maxDim={256} className="ai-shot" />
        </button>
        <div className="aip-ctx-fbody">
          <div className="aip-ctx-meta">{[when, f.app].filter(Boolean).join(" · ")}</div>
          {concealed ? (
            <>
              <div className="aip-ctx-sub">{t("这段文字可能含敏感内容，已按你的设置遮住")}</div>
              <button
                type="button"
                className="aip-ctx-more"
                onClick={() => {
                  revealFocus.current = index;
                  setRevealed((prev) => flip(prev, index));
                }}
              >
                {t("仍然显示")}
              </button>
            </>
          ) : (
            textBlock(f.text, index, revealed.has(index))
          )}
          {/* aip-ctx-private：隐私遮挡要糊的个人内容（和遮挡说明、「没有发给 AI」这类同样式的提示区分开） */}
          {f.note && <div className="aip-ctx-sub aip-ctx-private">{tf("备注：{note}", { note: f.note })}</div>}
        </div>
      </div>
    );
  };

  /* ---------- 条目（按种类）：每条给出守卫结论和内容 ---------- */
  type Row = { key: string; gate: Gate; node: ReactNode };
  let rows: Row[] = [];
  let thumbs: ReactNode = null;
  let steps: string[] = [];

  if (ctx.kind === "frames") {
    const gated = ctx.frames.map((f) => ({ f, ...frameGate(f.id) }));
    const list = gated
      .flatMap((x) => (x.gate === "show" && x.frame ? [x.frame] : []))
      .sort((a, b) => a.capturedAt - b.capturedAt);
    const highlight = ctx.highlight;
    rows = gated.map(({ f, gate, frame }, index) => ({
      key: `f${f.id}:${index}`,
      gate,
      node: frame ? frameRow(f, frame, index, list, highlight) : null,
    }));
  } else if (ctx.kind === "images") {
    const gated = ctx.frameIds.map((frameId) => ({ frameId, ...frameGate(frameId) }));
    const frames = gated.flatMap((x) => (x.gate === "show" && x.frame ? [x.frame] : []));
    const sorted = [...frames].sort((a, b) => a.capturedAt - b.capturedAt);
    thumbs =
      frames.length > 0 ? (
        <div className="aip-ctx-shots">
          {frames.map((frame) => {
            // 没有应用 id 的帧不写「未知」（F34）
            const time = fmtWhen(frame.capturedAt);
            const label = frame.appId ? tf("截图 {time} · {app}", { time, app: page.appName(frame.appId) }) : tf("截图 {time}", { time });
            return (
              <button key={frame.id} type="button" className="aip-ctx-thumb" aria-label={label} title={label} onClick={() => page.nav.openViewer(frame, sorted)}>
                <FrameThumbnail frame={frame} maxDim={256} className="ai-shot" />
              </button>
            );
          })}
        </div>
      ) : null;
    rows = gated.filter((x) => x.gate !== "show").map((x, index) => ({ key: `i${x.frameId}:${index}`, gate: x.gate, node: null }));
  } else if (ctx.kind === "segments") {
    rows = ctx.segments.map((s, index) => ({
      key: `s${s.id}:${index}`,
      gate: segGate(s.withheld, segMark(s.title, s.body), s.check),
      node: (
        <>
          {segHead(s.id, s.startLocal, s.endLocal, s.apps, s.withheld ? "" : s.title)}
          {s.withheld ? <div className="aip-ctx-sub">{t("摘要没有发给 AI，只发了时间和应用")}</div> : textBlock(s.body, index)}
        </>
      ),
    }));
  } else if (ctx.kind === "segmentResult") {
    const s = ctx.segment;
    if (s.withheld) {
      // 调用时标题和正文就没发：只写时间（说明在下面）；发出去的那几步经过按它们自己的筛查依据重筛
      const stepsGate = ctx.steps.length > 0 ? checkGate(s.check) : "show";
      steps = stepsGate === "show" ? ctx.steps : [];
      rows = [{ key: `r${s.id}`, gate: "show", node: segHead(s.id, s.startLocal, s.endLocal, s.apps, "") }];
      if (stepsGate !== "show") rows.push({ key: `r${s.id}:steps`, gate: stepsGate, node: null });
    } else {
      const gate = segGate(false, segMark(s.title, s.body, ctx.steps), s.check);
      const textShown = gate === "show";
      steps = textShown ? ctx.steps : [];
      rows = [
        {
          key: `r${s.id}`,
          gate,
          node: (
            <>
              {segHead(s.id, s.startLocal, s.endLocal, s.apps, textShown ? s.title : "")}
              {textShown && textBlock(s.body, 0)}
            </>
          ),
        },
      ];
    }
  } else if (ctx.kind === "descriptions") {
    rows = ctx.items.map((d: CtxDescription, index) => ({
      key: `d${d.segmentId}:${index}`,
      gate: segGate(false, d.text, d.check),
      node: (
        <>
          {segHead(d.segmentId, d.startLocal, d.endLocal, d.apps, "")}
          {textBlock(d.text, index)}
          {d.keywords.length > 0 && (
            <div className="aip-ctx-sub aip-ctx-private">{tf("关键词：{list}", { list: d.keywords.join(t("、")) })}</div>
          )}
        </>
      ),
    }));
  } else {
    rows = ctx.blocks
      .filter((b) => b.text || b.label)
      .map((b, index) => ({
        key: `b${index}`,
        gate: "show" as const,
        node: (
          <>
            {b.label && <div className="aip-ctx-title">{b.label}</div>}
            {textBlock(b.text, index)}
          </>
        ),
      }));
  }

  /* ---------- 组装 ---------- */
  // 只有真正显示的条目占「先列 8 条」的名额：还在确认的并成一行、不再显示的只写个数，都不算进「再显示 N 条」
  const listed = rows.filter((row) => row.gate === "show" && row.node != null);
  const pending = rows.some((row) => row.gate === "pending");
  const gone = rows.filter((row) => row.gate === "gone").length;
  // 查看截图的条目是缩略图（最多 12 张，不折）
  const overflow = (ctx.kind === "images" ? 0 : Math.max(0, listed.length - LIST_CAP)) + Math.max(0, steps.length - LIST_CAP);
  const capped = showAll ? listed : listed.slice(0, LIST_CAP);
  const stepsShown = showAll ? steps : steps.slice(0, LIST_CAP);
  const items: ReactNode[] = capped.map((row) => (
    <li key={row.key} className="aip-ctx-item">
      {row.node}
    </li>
  ));
  if (pending) {
    // 还在确认的几条并成一行（不露任何内容）
    items.push(
      <li key="pending" className="aip-ctx-item aip-ctx-pending">
        {t("正在确认能否显示…")}
      </li>,
    );
  }
  if (gone > 0) {
    items.push(
      <li key="gone" className="aip-ctx-item aip-ctx-sub">
        {counted(
          gone,
          "1 条现在不再显示：涉及排除的网站、已删除的截图，或者无法确认",
          "{count} 条现在不再显示：涉及排除的网站、已删除的截图，或者无法确认",
        )}
      </li>,
    );
  }
  // 查看截图记下了这一轮发了什么时，说明里已经写了「没有发送任何截图 / 不能看图」，不再说空列表
  const empty = items.length === 0 && thumbs == null && stepsShown.length === 0 && !(ctx.kind === "images" && sent);

  return (
    <>
      {empty ? (
        <div className="aip-ctx-sub">{t("这次没有结果，AI 拿到的是空列表")}</div>
      ) : (
        <>
          {thumbs}
          {items.length > 0 && <ul className="aip-ctx-list">{items}</ul>}
          {stepsShown.length > 0 && (
            <ol className="aip-ctx-steps">
              {stepsShown.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ol>
          )}
          {/* 展开后按钮还在（改成「少显示一些」）：按下去焦点不会因为按钮没了掉到 body */}
          {overflow > 0 && (
            <button type="button" className="aip-ctx-more" aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
              {showAll ? t("少显示一些") : tf("再显示 {n} 条", { n: overflow })}
            </button>
          )}
        </>
      )}
      {ctx.notes.length > 0 && (
        <ul className="aip-ctx-notes">
          {ctx.notes.map((note, index) => (
            <li key={index}>{note}</li>
          ))}
        </ul>
      )}
    </>
  );
};
