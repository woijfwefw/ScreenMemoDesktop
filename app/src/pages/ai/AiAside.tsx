/**
 * M2 Aside：右栏外壳（规格 §7.1、§2.4）。
 *
 * - 贴边的整高面板（同左侧应用侧栏 / 会话栏）：铺满停靠列 / 覆盖层，只有 1px 左边线，没有外边距和内嵌卡片；
 *   骨架类沿用 .ta / .ta-card / .ta-head / .ta-title / .ta-badge，外观差异全在 aside.css（.ta.aia 等复合选择器）。
 *   中间单独滚动（.aia-body，底色 local，保住 ClearType），底部操作行。宽度由 F 的布局给，这里撑满。
 * - 头部只有一行朴素的标题「来源 N」（N = 各轮截图、动态、网页之和，没有时不写），没有页签，也没有右栏自己的关闭按钮：
 *   关右栏走标题栏按钮、Ctrl/⌘ Alt B、覆盖层点外面。P0 没有「记得的事」（Alt 2 不做事，F 已处理）。
 * - 视图栈：来源 / details（本对话详情；卡头「‹ 返回」回到来源，ChatDetails 自己画卡头，下面没有更深的一层）。
 *
 * 自动打开一次（§2.4）：AiAsideAutoOpen —— 第一次出现带证据的回答完成时打开右栏「来源」，本机记一个标记，之后以用户为准
 * （用户自己开过右栏也算）。右栏关着时 AiAside 不挂载，所以它是单独的组件，要由 F 挂在页面里。
 */
import { useEffect, useRef, useState, type FC } from "react";
import { currentLang, t, useT } from "../../i18n";
import { assistantTurns, useAiChat, useAiPage } from "./context";
import { collectMessageEvidence, useConversationEvidence } from "./useEvidence";
import { SourcesPanel, evidenceCount, fmtInt, sourcesTotal } from "./SourcesPanel";
import { ChatDetails } from "./ChatDetails";
import "./aside.css";

export const AiAside: FC = () => {
  useT();
  const { layout } = useAiPage();
  const evidence = useConversationEvidence();
  const total = sourcesTotal(evidence);

  return (
    <div className="ta-wrap">
      <aside className="ta aia" aria-label={t("右栏")} data-lang={currentLang()}>
        <section className="ta-card aia-card">
          {layout.asideView === "details" ? (
            <ChatDetails />
          ) : (
            <>
              <div className="ta-head aia-head">
                <span className="ta-title">{t("来源")}</span>
                {total > 0 && <span className="ta-badge">{fmtInt(total)}</span>}
              </div>
              <div className="aia-panel">
                <SourcesPanel evidence={evidence} />
              </div>
            </>
          )}
        </section>
      </aside>
    </div>
  );
};

/* =====================================================================
   自动打开一次（规格 §2.4）
   ===================================================================== */

const AUTO_OPEN_KEY = "sm_ai_aside_auto_opened";

const readAutoOpened = () => {
  try {
    return localStorage.getItem(AUTO_OPEN_KEY) === "1";
  } catch {
    return false;
  }
};
const writeAutoOpened = () => {
  try {
    localStorage.setItem(AUTO_OPEN_KEY, "1");
  } catch {
    /* 存不了就只在这次会话里生效 */
  }
};

/**
 * 第一次出现带证据的回答完成时，把右栏打开到「来源」一次；本机记标记，之后以用户为准。
 * 用户自己开过右栏（偏好里本来就开着也算）就直接记标记，不再自动打开。
 * 不渲染任何东西；要挂在 AiPageContext + AiChatContext 里面、右栏外面（右栏关着时 AiAside 不挂载）。
 */
export const AiAsideAutoOpen: FC = () => {
  const { layout, evidence } = useAiPage();
  const chat = useAiChat();
  const [done, setDone] = useState(readAutoOpened);
  const wasBusy = useRef(chat.busy);
  /** 刚跑完、还在等它的证据（帧补水可能晚一点到）的那一轮 */
  const pendingTurn = useRef<string | null>(null);

  useEffect(() => {
    if (done || !layout.asideOpen) return;
    writeAutoOpened();
    setDone(true);
  }, [done, layout.asideOpen]);

  useEffect(() => {
    if (done) return;
    const was = wasBusy.current;
    wasBusy.current = chat.busy;
    if (chat.busy) {
      pendingTurn.current = null;
      return;
    }
    const turns = assistantTurns(chat.visibleMessages);
    if (was) pendingTurn.current = turns[turns.length - 1]?.id ?? null;
    const id = pendingTurn.current;
    if (!id) return;
    const turn = turns.find((item) => item.id === id);
    if (!turn) {
      pendingTurn.current = null; // 换了对话
      return;
    }
    if (evidenceCount(collectMessageEvidence(turn.id, turn.messages, evidence.getFrame)) === 0) return;
    pendingTurn.current = null;
    writeAutoOpened();
    setDone(true);
    if (!layout.asideOpen) layout.openAside("sources");
  }, [done, chat.busy, chat.visibleMessages, evidence.framesVersion, evidence.getFrame, layout]);

  return null;
};

// Ai.tsx 在 <AiChatContext.Provider> 里、右栏容器外（紧挨着 <AiToolUIs />）挂一次 <AiAsideAutoOpen />：
//   右栏关着时 AiAside 不挂载，「第一次出现带证据的回答自动打开一次」（规格 §2.4）靠它。
