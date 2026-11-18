/**
 * D03 · AI 页内的动态抽屉（规格 §3.5「页内动态抽屉」）：正文的动态 chip / 议程时段、来源里的 Day One 行点开（useOpenSegment），
 * 不离开 AI 页，盖在 .ai-main 右侧——复用动态页的 Drawer（同一个组件、同一套 .dy-* 样式和隐私规则），只读（readOnly：
 * 没有删除 / 归纳 / 重试 / 强制合并 / 配置 AI，那些在 AI 页点了也没处理）。
 *
 * - 挂在 Thread（Thread.tsx）里、<ThreadRoot/> 旁边：于是在 .ai-main（position: relative）里；.aim-segdr 绝对定位在右侧，
 *   z-index 50：盖过吸底输入框区（1）和回到底部（10），低于右栏浮层（55）和会话栏浮层（60）。
 * - 数据：ai_segment_rows({ ids: [segId], full: true }) 的 row（根段，daySegments({activity:true}) 同形状）；取数中显示套件 Spinner；
 *   拿不到（老后端 / 段已删 / 报错）→ 关掉并退回 nav.openSegment(day, id)（去动态页定位那张卡片）。
 * - 头部时间按钮的提示是「在列表中定位」：去动态页、滚到这张卡片并闪一下（nav.openSegment(根段那天, 根段)），不是跳时间线。
 * - 上一段 / 下一段在打开时给的 list（这一轮引用的动态）里走；Esc：焦点在抽屉里时 Drawer 自己关（preventDefault），
 *   焦点在别处时靠 useEscapeLayer（Ai.tsx 关最上面一层并 preventDefault）——两条都不会连带触发运行中的「Esc 停止」。
 *   关上时焦点还给打开它的元素（还连着的话）。切对话（conversations.activeId 变）、AI 页 / 线程卸载时关掉。
 */
import { useEffect, useMemo, useRef, useState, type FC } from "react";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import { t, useT } from "../../i18n";
import { Spinner } from "../../ui/Spinner";
import { SCRUB_OTHER, useAppPalette } from "../../timeline/appColor";
import { Drawer } from "../dynamics/Drawer";
import { segState } from "../dynamics/model";
import type { RowActions, RowCtx } from "../dynamics/Row";
import { useAiPageOptional, useEscapeLayer, useStore, type AiPageValue } from "./context";
import { cachedSegmentRow, fetchSegmentRows, segDrawerStore, segmentDay, type SegDrawerState } from "./segmentRows";
// 抽屉的 .dy-* 样式（动态页也引它；在这里引一次，AI 页先于动态页打开时也有）
import "../dynamics.css";
import "./sources.css";

const OTHER_COLOR = `light-dark(${SCRUB_OTHER.light}, ${SCRUB_OTHER.dark})`;
const NO_QUEUE: ReadonlySet<number> = new Set();
const noop = () => {};

/** 关掉抽屉；焦点还给打开它的元素（还连在文档上的话） */
function closeDrawer(state: SegDrawerState | null, opts: { restoreFocus?: boolean } = {}) {
  segDrawerStore.set(null);
  const back = state?.returnFocus;
  if (opts.restoreFocus !== false && back && back.isConnected) back.focus({ preventScroll: true });
}

export const SegmentDrawerHost: FC = () => {
  const page = useAiPageOptional();
  const state = useStore(segDrawerStore);
  // 切对话：关掉（新对话里没有这一段）
  const activeId = page?.conversations.activeId ?? null;
  const lastConversation = useRef(activeId);
  useEffect(() => {
    if (lastConversation.current === activeId) return;
    lastConversation.current = activeId;
    closeDrawer(segDrawerStore.get(), { restoreFocus: false });
  }, [activeId]);
  // 线程 / AI 页卸载：关掉（回来时不再自己弹出来）
  useEffect(() => () => segDrawerStore.set(null), []);
  if (!page || !state) return null;
  return <SegDrawerPanel page={page} state={state} />;
};

function SegDrawerPanel({ page, state }: { page: AiPageValue; state: SegDrawerState }) {
  useT();
  const { nav } = page;
  /** 已经取到的完整行（换一段时先留着上一段，取到了再换，不闪 Spinner） */
  const [loaded, setLoaded] = useState<{ id: number; row: SegmentRow } | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const close = () => closeDrawer(stateRef.current);
  useEscapeLayer(true, close);

  const segId = state.segId;
  useEffect(() => {
    let live = true;
    const fallback = () => {
      if (!live) return;
      const current = stateRef.current;
      const lite = cachedSegmentRow(current.segId);
      closeDrawer(current, { restoreFocus: false });
      nav.openSegment(current.day || (lite ? segmentDay(lite.startTime) : ""), current.segId);
    };
    fetchSegmentRows([segId], { full: true }).then(
      (rows) => {
        if (!live) return;
        const row = rows?.find((r) => r.id === segId)?.row;
        if (row) setLoaded({ id: segId, row });
        else fallback();
      },
      () => fallback(),
    );
    return () => {
      live = false;
    };
  }, [segId, nav]);

  const row = loaded?.row ?? null;
  const shownId = loaded?.id ?? segId;
  const list = state.list.length > 0 ? state.list : [segId];
  const index = Math.max(0, list.indexOf(shownId));
  const go = (delta: number) => {
    const next = list[index + delta];
    if (next == null) return;
    const lite = cachedSegmentRow(next);
    segDrawerStore.set({ ...stateRef.current, segId: next, day: lite ? segmentDay(lite.startTime) : "" });
  };

  // 抽屉页脚的应用占比 / 头部图标用的调色板：和时间线、动态页同一套登记表（帧数真实，≥3 帧的新应用会照常登记）
  const ranked = useMemo(
    () => (row?.apps ?? []).filter((a): a is { appId: string; frames: number } => !!a.appId).map((a) => ({ appId: a.appId, count: a.frames })),
    [row],
  );
  const palette = useAppPalette(page.icons, ranked, row?.startTime);
  const { icons, requestIcons, appName } = page;
  const missingIcons = ranked
    .slice(0, 8)
    .map((a) => a.appId)
    .filter((id) => !icons[id])
    .join("\u0000");
  useEffect(() => {
    if (missingIcons) requestIcons?.(missingIcons.split("\u0000"));
  }, [missingIcons, requestIcons]);

  const ctx: RowCtx = useMemo(
    () => ({ mixed: false, aiReady: false, busy: true, palette, otherColor: OTHER_COLOR, icons, appName }),
    [palette, icons, appName],
  );
  const actions: RowActions = useMemo(
    () => ({
      onSelect: noop,
      onToggle: noop,
      onOpenFrame: (frame: FrameRow, frames?: FrameRow[]) => nav.openViewer(frame, frames),
      onAskDelete: noop,
      onDelete: noop,
      onRetry: noop,
      onGenerate: noop,
      onForceMerge: noop,
      onGoAi: noop,
      onExpandFold: noop,
      onCollapseFold: noop,
    }),
    [nav],
  );

  if (!row) {
    return (
      <div className="aim-segdr" data-loading="">
        <div className="aim-segdr-load">
          <Spinner size={16} label={t("正在加载…")} />
        </div>
      </div>
    );
  }
  return (
    <div className="aim-segdr">
      <Drawer
        seg={row}
        state={segState(row, { runningId: null, mergingId: null, queued: NO_QUEUE, batchDay: false })}
        index={index}
        total={list.length}
        target={null}
        targetSeq={0}
        overlay
        stepThumbs={3}
        ctx={ctx}
        actions={actions}
        readOnly
        onPrev={() => go(-1)}
        onNext={() => go(1)}
        onClose={close}
        onLocate={() => {
          closeDrawer(stateRef.current, { restoreFocus: false });
          nav.openSegment(segmentDay(row.startTime), row.id);
        }}
      />
    </div>
  );
}
