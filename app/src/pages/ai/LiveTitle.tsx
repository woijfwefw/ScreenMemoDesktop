/**
 * D03 · 运行中的活标题与带下推理句（规格 §2.12 / §3.3）。
 * - 纯展示（不读任何 context，harness 的 entry-strip 直接用）：
 *   LiveTitleView：扫描字形 +「正在…」+ 进度（弱化、等宽）+ 右侧用时和「□ 停止 Esc」。整个左半边是开合步骤列表的按钮，
 *     停止键是它旁边的独立按钮（不嵌套）。读屏只念「正在…」那一句（role=status 只包它）；进度每翻一页都变、用时每秒都变，aria-hidden。
 *   LiveReasonLine：最新一整句推理（13px 弱化色，只出整句）。
 *   ScanGlyph：15×11 的扫描字形（5 列 × 3 行小格，纯 CSS：每列 500ms steps(1) 循环、依次错开 100ms，当前列珊瑚色、上一列半透明；
 *     减弱动效时不动，第 4 列常亮）。连接中、推理中、运行中的步骤都用它。
 * - 容器：TurnLiveReason（摆在活标题下面、正文上面；fix2 起运行中没有进度带）读 turnLiveStore[这条消息 id]：列表收起、有完整句时渲染 LiveReasonLine；其它 null。
 * - turnLiveStore：TurnProcess 每次渲染把这一轮的「列表开着没有、最新一整句推理」写进来（layout effect，值相同不写；卸载时删掉）。
 *   TurnLiveReason 是 TurnProcess 的兄弟，只能靠它知道列表开没开；不在跑、正文已经开始写时 sentence 是 null。
 * - useEscToStop：运行中、这是最后一条回答时，Esc 停止这一轮（停止 / 聚焦输入框的动作由 TurnProcess 传进来）。
 *   监听挂在 window 的冒泡阶段：Ai.tsx（关 AI 页浮层）和动态抽屉的 Esc 处理挂在 document 上、一定先跑；它们关了东西会 preventDefault，
 *   这里看到 defaultPrevented 就不停（一次 Esc 只做一件事）。App.tsx 外壳弹层（侧栏设备菜单等，data-menu-root）的 Esc 也在 window 上、
 *   不 preventDefault：有这种弹层开着、或焦点在它的锚点里时不停。套件浮层开着、焦点在输入框里（assistant-ui 自己处理）、在 inert 区域里也不停。
 */
import { useEffect, useLayoutEffect, useRef, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Square } from "lucide-react";
import { t, useT } from "../../i18n";
import { layerStack } from "../../ui/layers";
import { createStore, useStoreSelector, type Store } from "./context";

export type TurnLiveState = { open: boolean; sentence: string | null };

export const turnLiveStore: Store<Readonly<Record<string, TurnLiveState>>> = createStore<Readonly<Record<string, TurnLiveState>>>({});

/** 写这一轮的状态：值没变不写（不通知订阅者） */
export function setTurnLive(turnId: string, next: TurnLiveState): void {
  const prev = turnLiveStore.get()[turnId];
  if (prev && prev.open === next.open && prev.sentence === next.sentence) return;
  turnLiveStore.set((all) => ({ ...all, [turnId]: next }));
}

/** 这一轮的过程区卸载了：删掉它的状态 */
export function clearTurnLive(turnId: string): void {
  if (!(turnId in turnLiveStore.get())) return;
  turnLiveStore.set((all) => {
    const { [turnId]: _gone, ...rest } = all;
    return rest;
  });
}

/** TurnProcess 用：每次提交后把「列表开着没有、最新一整句推理」写进 turnLiveStore；卸载时删掉 */
export function useTurnLivePublisher(turnId: string, state: TurnLiveState): void {
  useLayoutEffect(() => {
    setTurnLive(turnId, state);
  });
  useEffect(() => () => clearTurnLive(turnId), [turnId]);
}

/* =====================================================================
   纯展示
   ===================================================================== */

/** 15×11 扫描字形：5 列 × 3 行，每格 2×3（x = 列·3、y = 行·4）；动画全在 process.css（.aip-scan-col） */
export const ScanGlyph: FC = () => (
  <svg className="aip-scan" width={15} height={11} viewBox="0 0 15 11" aria-hidden focusable="false">
    {[0, 1, 2, 3, 4].map((col) => (
      <g key={col} className="aip-scan-col">
        {[0, 1, 2].map((row) => (
          <rect key={row} x={col * 3} y={row * 4} width={2} height={3} rx={0.4} />
        ))}
      </g>
    ))}
  </svg>
);

/** 最新一整句推理（运行中、步骤列表收起时在活标题下面） */
export const LiveReasonLine: FC<{ text: string }> = ({ text }) => <div className="aip-live-reason">{text}</div>;

export type LiveTitleViewProps = {
  /** 「正在翻上周的动态」 */
  text: string;
  /** 进度「200 / 379 段」「11/14 16:55、17:25」 */
  meta?: string;
  /** 用时「41 秒」（每秒都变，不念） */
  elapsed: string;
  /** 停止这一轮；不给就不出停止键（不是最后一条回答等） */
  onStop?(): void;
  /** 步骤列表开着 */
  expanded: boolean;
  onToggle(): void;
  /** 步骤列表的 id（开着时给 aria-controls） */
  controlsId?: string;
  /** 有步骤可开合（还在连接、什么都没有时 false：左半边不是按钮） */
  toggleable?: boolean;
};

/** 纯展示的活标题（停止键只收回调） */
export const LiveTitleView: FC<LiveTitleViewProps> = ({ text, meta, elapsed, onStop, expanded, onToggle, controlsId, toggleable = true }) => {
  useT();
  const head = (
    <>
      <ScanGlyph />
      <span className="aip-line-say" role="status" aria-live="polite">
        <span className="aip-line-text">{text}</span>
      </span>
      {meta && (
        <span className="aip-line-meta" aria-hidden>
          {meta}
        </span>
      )}
    </>
  );
  return (
    <div className="aip-line aip-live" data-live>
      {toggleable ? (
        <button
          type="button"
          className="aip-line-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? controlsId : undefined}
          title={expanded ? t("收起步骤") : t("展开每一步")}
          onClick={onToggle}
        >
          {head}
        </button>
      ) : (
        <div className="aip-line-btn is-static">{head}</div>
      )}
      <span className="aip-line-end">
        {elapsed && (
          <span className="aip-line-time" aria-hidden>
            {elapsed}
          </span>
        )}
        {onStop && (
          <button type="button" className="aip-stop" onClick={onStop}>
            <Square size={12} aria-hidden />
            {t("停止")}
            <kbd aria-hidden>Esc</kbd>
          </button>
        )}
      </span>
    </div>
  );
};

/* =====================================================================
   容器
   ===================================================================== */

/** 运行中、步骤列表收起、有完整句时：活标题下面那一行最新的推理；其它 null */
export const TurnLiveReason: FC = () => {
  const turnId = useAuiState((s) => String(s.message.id));
  const state = useStoreSelector(turnLiveStore, (all) => all[turnId]);
  if (!state || state.open || !state.sentence) return null;
  return <LiveReasonLine text={state.sentence} />;
};

/** 焦点在能打字的地方：输入框里的 Esc 归 assistant-ui（停止）和输入框自己 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  if ((target as HTMLElement).isContentEditable) return true;
  return target.closest("input, textarea, select") != null;
}

/**
 * 外壳（App.tsx）的弹层：侧栏的设备菜单、时间线的日期 / 应用筛选。它们的锚点容器带 data-menu-root，Esc 由 App 挂在 window 上的
 * 监听关掉——那个监听不 preventDefault，也可能排在这里之后注册，所以按「焦点在弹层的锚点里」或「有弹层开着」认出来
 */
function shellMenuOwnsEsc(target: EventTarget | null): boolean {
  if (typeof Element === "undefined") return false;
  if (target instanceof Element && target.closest("[data-menu-root]")) return true;
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return false;
  return Array.from(document.querySelectorAll("[data-menu-root]")).some((root) => root.querySelector(".sh-pop") != null);
}

/**
 * active（运行中、这是最后一条回答）时 Esc 停止这一轮。window 冒泡阶段：document 上的 Esc 处理（Ai.tsx 关 AI 页浮层、
 * 动态抽屉自己关）一定先跑，它们关了东西会 preventDefault——看到就不停。套件浮层开着、外壳的弹层（data-menu-root）开着或焦点在它的锚点里、
 * 焦点在输入框、在 inert 区域里也不停（一次 Esc 只做一件事）
 */
export function useEscToStop(active: boolean, stop: () => void): void {
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (layerStack.size() > 0) return;
      const target = event.target;
      if (isEditableTarget(target)) return;
      if (typeof Element !== "undefined" && target instanceof Element && target.closest("[inert]")) return;
      if (shellMenuOwnsEsc(target)) return;
      event.preventDefault();
      stopRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}
