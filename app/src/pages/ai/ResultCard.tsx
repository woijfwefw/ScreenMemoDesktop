/**
 * M3 Process：结果卡（规格 §5.7「结果卡」）。动作做完后审批卡原地变成它。P0 只有 configure_mcp_server 用得上
 * （P2 起导出 / 定时任务 / 收藏）。外观同 mock 的 .r-result：左边 40 的图标块，中间三行（状态 · 内容 · 补充），右边操作。
 *
 * 契约：ResultCard({ title, detail?, actions? })；加了可选的 meta / icon / tone。
 */
import type { FC, ReactNode } from "react";
import { CircleCheck, TriangleAlert } from "lucide-react";
import "./process.css";

export type ResultCardProps = {
  /** 已翻译的状态行（「已更新 MCP 设置 · 你在 15:51 允许的」） */
  title: string;
  /** 已翻译的内容行（「已停用「Notion」」） */
  detail?: string;
  /** 操作按钮（打开 / 撤销 / 在设置里查看……） */
  actions?: ReactNode;
  /** 已翻译的补充说明（「工具有变化，从下一条消息开始生效」） */
  meta?: string;
  /** 左边图标块里的图标（默认一个勾） */
  icon?: ReactNode;
  /** error：状态行用警告图标（没做成） */
  tone?: "ok" | "error";
};

export const ResultCard: FC<ResultCardProps> = ({ title, detail, actions, meta, icon, tone = "ok" }) => (
  <div className="aip-card aip-result" role="group" aria-label={title}>
    <span className="aip-result-ic" aria-hidden>
      {icon ?? <CircleCheck size={20} />}
    </span>
    <div className="aip-result-main">
      <div className="aip-result-k" data-tone={tone}>
        {tone === "error" ? <TriangleAlert size={14} aria-hidden /> : <CircleCheck size={14} aria-hidden />}
        <span>{title}</span>
      </div>
      {detail && <div className="aip-result-c">{detail}</div>}
      {meta && <div className="aip-result-p">{meta}</div>}
    </div>
    {actions && <div className="aip-result-acts">{actions}</div>}
  </div>
);
