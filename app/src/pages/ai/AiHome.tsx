/**
 * M6 Home：S1 新对话空态（规格 §9.1，附录 A.3；上边距 clamp(28px, 6vh, 56px)，在 ai.css 的 --ai-empty-top）。不调任何模型。
 * - AiHome（Thread.tsx 的 Welcome 插槽，输入框之前）：问候（--fs-7 display，按时段：早上好 / 上午好 / 下午好 / 晚上好）+ 能力说明（副标题）。
 * - AiHomeBelowComposer（WelcomeAfterComposer 插槽，输入框之后）：只有 QuickTasks。
 *   首页只留问候 + 副标题、输入框和快捷任务：数据卡（带活动条）和「从今天的活动问起」不放在首页；
 *   P0 也不显示「记得的事 / 定时任务」入口和「待跟进」。改 MCP 设置要你点「允许」这件事也不在首页写（审批卡会当场问）。
 * 空态时输入框不吸底，就在这两块中间（Thread.tsx 负责）。
 *
 * 文案和规格原句的差别（只写这个版本真的有的能力）：规格的能力说明「也能替你导出报告、收藏截图、定时运行——这些动作都会先问你」
 * 说的是 P1 / P2 的动作，所以能力说明只写查找 + 出处 + 图表；查找、出处、图表 CLI 模型和 API 模型一样。
 */
import { useEffect, useState, type FC } from "react";
import { t, useT } from "../../i18n";
import { QuickTasks } from "./QuickTasks";
import "./home.css";

/** 按本地钟点选问候（中文原文 key）：5–9 早上、9–12 上午、12–18 下午、其余晚上 */
export function greetingKey(hour: number): string {
  if (hour >= 5 && hour < 9) return "早上好，想从屏幕记忆里找点什么？";
  if (hour >= 9 && hour < 12) return "上午好，想从屏幕记忆里找点什么？";
  if (hour >= 12 && hour < 18) return "下午好，想从屏幕记忆里找点什么？";
  return "晚上好，想从屏幕记忆里找点什么？";
}

/** 当前钟点；跨过整点时更新（问候跟着换） */
function useHour(): number {
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    const timer = setInterval(() => {
      const next = new Date().getHours();
      setHour((prev) => (prev === next ? prev : next));
    }, 60_000);
    return () => clearInterval(timer);
  }, []);
  return hour;
}

export const AiHome: FC = () => {
  useT();
  const hour = useHour();
  return (
    <header className="aih-hero">
      <h1 className="aih-greeting">{t(greetingKey(hour))}</h1>
      <p className="aih-lede">{t("我能查你的截图、屏幕上的文字和动态，回答都附出处，也能把结果画成图表。")}</p>
    </header>
  );
};

export const AiHomeBelowComposer: FC = () => {
  useT();
  return (
    <div className="aih-below">
      <QuickTasks />
    </div>
  );
};
