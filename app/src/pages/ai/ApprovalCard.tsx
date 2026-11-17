/**
 * M3 Process：审批卡（规格 §5.7；P0 只用于 configure_mcp_server，M4 在 agent.ts 里给它加 needsApproval）。
 * 写明改哪个服务、改什么、允许和拒绝各自的后果、能不能改回来；「允许」是全页唯一的实心主按钮（--accent-solid），
 * 「拒绝」outline；卡片聚焦时 Ctrl Enter 允许、Ctrl Backspace 拒绝。
 * 状态：等你确认 → 已允许 · 正在保存 → 原地变成结果卡（ResultCard）；拒绝 →「已拒绝 · MCP 设置没有改动」；出错 → 结果卡（警告）。
 * 没有审批门的老调用（needsApproval 之前落库的）直接显示结果卡。
 *
 * 隐私：参数里的请求头只显示名字（值一律不显示），URL 的查询参数值打码。
 *
 * - ApprovalCard：ToolCallMessagePartComponent（part.respondToApproval 应答）。AiAssistantMessage 在正文后面渲染它
 *   （按工具名注册的 toolUI 优先，没注册的工具卡片也用它兜底）。
 * - AiToolUIs：F 在 AssistantRuntimeProvider 里（两个页面 context 里面、线程外面）挂一次：按工具名注册 toolUI
 *   （P0 = configure_mcp_server → ApprovalCard），顺便挂过程模块的聊天桥（MessageCards.tsx 的 ProcessChatBridge）。
 */
import { useRef, useState, type FC, type KeyboardEvent } from "react";
import { makeAssistantToolUI, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import { Check, LoaderCircle, ServerCog, Settings2 } from "lucide-react";
import type { McpServerConfig } from "../../ai/integrations";
import { chatErrorText } from "../../ai/chatErrors";
import { t, tf, useT } from "../../i18n";
import { useAiPageOptional } from "./context";
import { ProcessChatBridge } from "./MessageCards";
import { ResultCard } from "./ResultCard";
import { formatClock, maskUrl } from "./toolPresenter";
import "./process.css";

// 点「允许 / 拒绝」= addToolApprovalResponse 记下回答；Ai.tsx 的 useChat 带
// `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses`，这一轮随即接着跑。
// configure_mcp_server 在 agent.ts 里带 needsApproval（老历史里没走审批的调用只显示结果卡）。

/** 这次会话里用户点「允许」的时刻（结果卡写「你在 15:51 允许的」；重开对话后不知道就不写） */
const allowedAt = new Map<string, number>();

type ServerLine = { name: string; url?: string; transport?: string; headerNames: string[] };

type McpTarget = {
  action: "upsert" | "import_json" | "remove" | "enable" | "disable";
  servers: ServerLine[];
  /** upsert 时：设置里已经有同名 / 同 id 的服务 */
  exists: boolean;
  sync: boolean;
};

const ACTIONS = new Set(["upsert", "import_json", "remove", "enable", "disable"]);

/** 从参数和现有设置里读出「改哪个服务、改什么」（请求头只留名字） */
function describeTarget(args: any, current: readonly McpServerConfig[]): McpTarget {
  const a = args && typeof args === "object" ? args : {};
  const action = (ACTIONS.has(a.action) ? a.action : "upsert") as McpTarget["action"];
  const existing = current.find((server) => (a.id && server.id === a.id) || (a.name && server.name === a.name));
  const headerNames = (headers: unknown) => (headers && typeof headers === "object" ? Object.keys(headers as object) : []);
  if (action === "import_json") {
    let servers: ServerLine[] = [];
    try {
      const parsed = JSON.parse(String(a.config_json ?? "{}"));
      const map = parsed?.mcpServers ?? parsed ?? {};
      servers = Object.entries(map as Record<string, any>).map(([name, raw]) => ({
        name,
        url: typeof raw?.url === "string" ? raw.url : undefined,
        transport: raw?.transport === "sse" ? "SSE" : undefined,
        headerNames: headerNames(raw?.headers),
      }));
    } catch {
      servers = [];
    }
    return { action, servers, exists: false, sync: false };
  }
  if (action === "upsert") {
    return {
      action,
      servers: [
        {
          name: String(a.name ?? existing?.name ?? a.id ?? ""),
          url: typeof a.url === "string" ? a.url : existing?.url,
          transport: (a.transport ?? existing?.transport) === "sse" ? "SSE" : undefined,
          headerNames: headerNames(a.headers ?? existing?.headers),
        },
      ],
      exists: existing != null,
      sync: a.sync_after_save === true,
    };
  }
  return {
    action,
    servers: [{ name: String(existing?.name ?? a.name ?? a.id ?? ""), url: existing?.url, headerNames: [] }],
    exists: existing != null,
    sync: false,
  };
}

const serverName = (target: McpTarget) => target.servers[0]?.name || t("未命名的服务");

/** 「会停用「Notion」」 */
function willText(target: McpTarget): string {
  const server = serverName(target);
  switch (target.action) {
    case "import_json":
      return tf("会导入 {count} 个 MCP 服务", { count: target.servers.length });
    case "remove":
      return tf("会删除「{server}」", { server });
    case "enable":
      return tf("会启用「{server}」", { server });
    case "disable":
      return tf("会停用「{server}」", { server });
    default:
      return target.exists ? tf("会更新「{server}」", { server }) : tf("会新建「{server}」", { server });
  }
}

/** 结果卡的内容行：「已停用「Notion」」 */
function doneText(target: McpTarget, output: any): string {
  const server = serverName(target);
  switch (target.action) {
    case "import_json":
      return tf("已导入 {count} 个 MCP 服务", { count: typeof output?.count === "number" ? output.count : target.servers.length });
    case "remove":
      return tf("已删除「{server}」", { server });
    case "enable":
      return tf("已启用「{server}」", { server });
    case "disable":
      return tf("已停用「{server}」", { server });
    default:
      return tf("已保存「{server}」", { server });
  }
}

const ServerBox: FC<{ target: McpTarget }> = ({ target }) => {
  if (target.servers.length === 0) return null;
  return (
    <div className="aip-appr-box">
      {target.servers.map((server, index) => (
        <div className="aip-appr-server" key={`${server.name}:${index}`}>
          <div className="aip-appr-line">
            <span className="aip-appr-name">{server.name || t("未命名的服务")}</span>
            {server.transport && <span className="aip-appr-dim">{server.transport}</span>}
            {server.url && (
              <>
                <span className="aip-appr-dim" aria-hidden>
                  ·
                </span>
                <span className="aip-appr-url" title={maskUrl(server.url)}>
                  {maskUrl(server.url)}
                </span>
              </>
            )}
          </div>
          {server.headerNames.length > 0 && (
            <div className="aip-appr-dim">{tf("请求头 {names}（内容已隐藏）", { names: server.headerNames.join(", ") })}</div>
          )}
        </div>
      ))}
    </div>
  );
};

export const ApprovalCard: ToolCallMessagePartComponent = (part) => {
  useT();
  const page = useAiPageOptional();
  const [answer, setAnswer] = useState<boolean | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const target = describeTarget(part.args, page?.integrations.mcpServers ?? []);
  const approval = part.approval;
  const result = part.result as any;
  const hasResult = result !== undefined;
  const denied = approval?.approved === false || answer === false;
  const failed = hasResult && !denied && (part.isError === true || (result && typeof result === "object" && (result.error || result.ok === false)));
  const done = hasResult && !denied && !failed;
  const pending = !hasResult && !denied && answer == null && approval != null && approval.approved === undefined && approval.resolution === undefined;
  const executing = !hasResult && !denied && !pending && (approval?.approved === true || answer === true || part.status?.type === "running");

  const respond = (approved: boolean) => {
    if (!pending) return;
    setAnswer(approved);
    if (approved) allowedAt.set(part.toolCallId, Date.now());
    try {
      part.respondToApproval({ approved });
    } catch {
      setAnswer(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!pending || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      respond(true);
    } else if (event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      respond(false);
    }
  };

  const settingsAction = page ? (
    <button type="button" className="sh-btn aip-btn aip-btn-sm aip-btn-ghost" onClick={() => page.nav.openSettings("set-b-mcp")}>
      <Settings2 size={14} aria-hidden />
      {t("在设置里查看")}
    </button>
  ) : undefined;

  if (done) {
    const at = allowedAt.get(part.toolCallId);
    return (
      <ResultCard
        icon={<ServerCog size={20} />}
        title={at != null ? `${t("已更新 MCP 设置")} · ${tf("你在 {time} 允许的", { time: formatClock(at) })}` : t("已更新 MCP 设置")}
        detail={doneText(target, result)}
        meta={result?.tools_changed ? t("工具有变化，从下一条消息开始生效") : undefined}
        actions={settingsAction}
      />
    );
  }
  if (failed) {
    const raw = typeof result?.error === "string" ? result.error : typeof result === "string" ? result : "";
    return (
      <ResultCard
        tone="error"
        icon={<ServerCog size={20} />}
        title={t("没改成 MCP 设置")}
        detail={raw ? chatErrorText(raw) : willText(target)}
        meta={t("MCP 设置保持不变")}
        actions={settingsAction}
      />
    );
  }
  if (denied) {
    return (
      <div className="aip-card aip-appr is-settled" role="group" aria-label={t("修改外部 MCP 设置")}>
        <div className="aip-appr-hd">
          <ServerCog size={18} aria-hidden />
          <span className="aip-appr-title">{t("修改外部 MCP 设置")}</span>
          <span className="aip-appr-st">{t("已拒绝")}</span>
        </div>
        <p className="aip-appr-p">{t("已拒绝 · MCP 设置没有改动")}</p>
      </div>
    );
  }
  if (!pending && !executing) return null;

  return (
    <div
      ref={cardRef}
      className="aip-card aip-appr"
      tabIndex={pending ? 0 : -1}
      role="group"
      aria-label={pending ? t("修改外部 MCP 设置，等你确认") : t("修改外部 MCP 设置")}
      onKeyDown={onKeyDown}
    >
      <div className="aip-appr-hd">
        <ServerCog size={18} aria-hidden />
        <span className="aip-appr-title">{t("修改外部 MCP 设置")}</span>
        <span className="aip-appr-st" role="status">
          {pending ? (
            <>
              <span className="aip-dot" aria-hidden />
              {t("等你确认")}
            </>
          ) : (
            <>
              <LoaderCircle size={14} className="aip-spin" aria-hidden />
              {t("已允许 · 正在保存")}
            </>
          )}
        </span>
      </div>
      <p className="aip-appr-p">{willText(target)}</p>
      <ServerBox target={target} />
      <div className="aip-appr-checks">
        <div>
          <Check size={14} aria-hidden />
          {t("只改这台电脑上的 MCP 设置")}
        </div>
        {target.sync && (
          <div>
            <Check size={14} aria-hidden />
            {t("保存后会连接一次，刷新它提供的工具")}
          </div>
        )}
        <div>
          <Check size={14} aria-hidden />
          {t("工具有变化时，从下一条消息开始生效")}
        </div>
      </div>
      <div className="aip-appr-conseq">
        <b>{t("允许后：")}</b>
        {target.action === "remove" ? t("马上删除，要用的话得重新添加") : t("马上生效，之后可以在设置里改回来")}
        <span aria-hidden> · </span>
        <b>{t("拒绝的话：")}</b>
        {t("MCP 设置保持不变")}
      </div>
      {pending && (
        <div className="aip-appr-acts">
          <button type="button" className="sh-btn aip-btn aip-btn-solid" title={t("允许 · Ctrl Enter")} onClick={() => respond(true)}>
            <Check size={16} aria-hidden />
            {t("允许")}
          </button>
          <button type="button" className="sh-btn aip-btn" title={t("拒绝 · Ctrl Backspace")} onClick={() => respond(false)}>
            {t("拒绝")}
          </button>
        </div>
      )}
    </div>
  );
};

/** configure_mcp_server → ApprovalCard（按工具名注册；AiAssistantMessage 之外的默认消息组件也会用到它） */
const McpConfigToolUI = makeAssistantToolUI({ toolName: "configure_mcp_server", render: ApprovalCard });

/** F 挂一次：注册 toolUI + 过程模块的聊天桥 */
export const AiToolUIs: FC = () => (
  <>
    <McpConfigToolUI />
    <ProcessChatBridge />
  </>
);
