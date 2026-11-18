/**
 * AI 助手：基于屏幕记忆的对话问答 + 多提供商管理。
 *
 * 提供商模型对齐安卓端 ai_providers / ai_contexts：可配置多个命名提供商，
 * 「对话」「动态归纳」「图片生成」三个用途各自绑定提供商与模型。
 * 对话经 Vercel AI SDK 的 DirectChatTransport 纯前端跑工具循环。
 *
 * 页面（设计 R · P0）：会话栏 | 中间区（assistant-ui Thread）| 右栏，布局按规格 §11 的公式在 ChatView 里算。
 * 这个文件只做编排：会话的存取、运行时、布局、快捷键、问 AI，并通过 pages/ai/context.tsx 把状态和动作交给各模块；
 * 各块界面在 pages/ai/ 的模块文件里（会话栏 M1、右栏 M2、过程 M3、正文 M4、输入框 M5、空态 M6）。
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FC, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Checkbox } from "../ui/Checkbox";
import { Button } from "../ui/Button";
import { convertFileSrc, invoke } from "../platform";
import { useChat } from "@ai-sdk/react";
import { lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";
import type { FrameRow } from "../types";
import { ScreenMemoChatTransport, buildChatAgent, cliVision, previewChatContext } from "../ai/agent";
import { chatErrorText } from "../ai/chatErrors";
import { compactMessages, messagesTokens, capForModel, modelWindow, needsCompaction } from "../ai/budget";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { applyPricing, normalizeSdkUsage, recordAiUsage } from "../ai/usage";
// —— assistant-ui：对话的运行时和原语（只管行为；Thread / 附件 / 文件条的界面在 pages/ai/ 下，是我们自己的）——
import {
  AssistantRuntimeProvider,
  getExternalStoreMessages,
  MessagePrimitive,
  useAuiEvent,
  useAuiState,
  type AssistantRuntime,
  type AttachmentAdapter,
  type CompleteAttachment,
  type ExternalStoreThreadListAdapter,
  type PendingAttachment,
} from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import { Pencil } from "lucide-react";
import { Lightbox } from "../ui/Dialog";
import { IconButton } from "../ui/IconButton";
import { layerStack } from "../ui/layers";
import { Thread, type ThreadComponents } from "./ai/Thread";
import { UserMessageAttachments } from "./ai/Attachments";
import { isContextConfigured, protocolOf, resolveContext, runtimeKey, type AiSettings } from "../ai/provider";
import { modelVision } from "../ai/choices";
import { fillMissingPrices, getAiSettingsSnapshot, requestEditService, useAiSettings } from "../ai/settingsStore";
import { AiServicesSection } from "../settings/ai/AiServicesSection";
import { currentLang, t, tf, useT } from "../i18n";
import { cliMetaRevision, cliModelInfo, isCodex, resolvedCliModel, subscribeCliMeta } from "../ai/cliInfo";
import { chatToolCapabilities } from "../ai/cliTools";
import { modelLabelFor } from "../settings/ai/util";
import {
  loadAiIntegrations,
  type AiIntegrations,
  type AiSkillMetadata,
  type McpServerConfig,
} from "../ai/integrations";
import { loadModelsDevCatalog } from "../ai/catalog";
import { isContextManifest, type ContextPreviewResult, type ContextText, type ModelContextApi } from "../ai/contextManifest";
import { ContextRecorder, ContextTextCache, contextBeforeEnd, storedTextHashes, type RecorderInit } from "../ai/contextRecorder";
// —— AI 页（设计 R）各模块 ——
import "./ai/ai.css";
import * as api from "./ai/api";
import {
  AiChatContext,
  AiPageContext,
  computeAiLayout,
  createStore,
  localId,
  titlebarSlotStore,
  useAiPage,
  useStore,
  useStoreSelector,
  type AiChatValue,
  type AiNav,
  type AiPageValue,
  type ComposerApi,
  type ComposerKeyHandler,
  type ConversationsApi,
  type ExportOutcome,
  type LayoutApi,
  type ModelInfo,
  type ModelTransform,
  type ScopeApi,
} from "./ai/context";
import type {
  AskAiContext,
  AsideTab,
  AsideView,
  AttachedContext,
  ChatMessageMeta,
  ConversationCursor,
  ConversationSummary,
  EvidenceKey,
  MessagePage,
  ScopeChip,
  ScopeChipInput,
  StoredMessage,
  ToastItem,
  ToastSpec,
} from "./ai/types";
import { ConversationRail, RailReopenButton } from "./ai/ConversationRail";
import { TitlebarControls } from "./ai/TitlebarControls";
import { ToastStack } from "./ai/UndoToast";
import { clearDraft, draftKey, getDraft, setDraft } from "./ai/drafts";
import { AiAside, AiAsideAutoOpen } from "./ai/AiAside";
import { contextBreakdown, sumConversationUsage } from "./ai/ChatDetails";
import { AiAssistantMessage } from "./ai/AiAssistantMessage";
import { FilePart } from "./ai/FilePart";
import { AiToolUIs } from "./ai/ApprovalCard";
import { ThreadErrorFallback } from "./ai/MessageCards";
import { toolSummary } from "./ai/toolPresenter";
import { extractFollowUps } from "./ai/AnswerFooter";
import { ComposerAddMenu, ComposerModelPicker } from "./ai/ComposerAddMenu";
import { ContextRing } from "./ai/ContextRing";
import { ComposerContext } from "./ai/ComposerContext";
import { ComposerNotices } from "./ai/ComposerNotices";
import { AttachedContextLine } from "./ai/AttachedContextLine";
import { resolveScope } from "./ai/scopeResolver";
import { buildOutgoingParts, injectQueryContext } from "./ai/queryContext";
import { AiHome, AiHomeBelowComposer } from "./ai/AiHome";
import { KeyboardHelp } from "./ai/KeyboardHelp";
import { mergeSavedRows, messageFingerprint, needsSave, toStored, toUiMessage } from "./ai/storedMessage";
import { cancelEdit, createUserEditStore, draftFor, setEditText, startEdit, takeEdit } from "./ai/userEdit";

const databaseMessageId = (message: any, records: Map<string, StoredMessage>) =>
  records.get(String(message.id))?.id ?? Number(String(message.id).match(/^db_(\d+)$/)?.[1] ?? 0);

/* ---------------- 首次设置（对话还没选好模型时） ---------------- */

/**
 * AI 页的首次设置：和设置 → AI 是同一套组件（用途模型 + 模型服务 + 编辑框），下面再放 Skills / MCP。
 * 对话一旦能用，「开始对话」就亮起来；用户还在编辑框里时不会自动跳走。
 */
function AiSetupView({
  settings,
  integrations,
  onReloadIntegrations,
  onDone,
}: {
  settings: AiSettings;
  integrations: AiIntegrations;
  onReloadIntegrations: () => Promise<void>;
  onDone: () => void;
}) {
  useT();
  const ready = isContextConfigured(settings, "chat");
  return (
    <div className="set-page sai-standalone">
      <div className="sai-standalone-col">
        <header className="sai-standalone-head">
          <h1>{t("设置 AI 助手")}</h1>
          <p>{t("连接一个模型服务并选好对话模型就可以开始；Skills 和外部 MCP 也在这里管理。密钥只保存在本机。")}</p>
        </header>
        <AiServicesSection mode="setup" />
        <div className="set-ai">
          <AiIntegrationsPanel integrations={integrations} onReload={onReloadIntegrations} />
        </div>
        <div className="sai-standalone-foot">
          {!ready && <span>{t("先为对话选好模型")}</span>}
          <Button variant="primary" disabled={!ready} title={ready ? undefined : t("先为对话选好模型")} onClick={onDone}>
            {t("开始对话")}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 设置页用的自包含 Skills/MCP 管理卡。AI 页顶栏的「配置」入口已移除
 *  （首次未配置时仍会自动进入 ManagerView），常规入口挪到设置页。 */
export function AiIntegrationsCard() {
  const [integrations, setIntegrations] = useState<AiIntegrations>({ skills: [], mcpServers: [] });
  const reload = useCallback(async () => {
    setIntegrations(await loadAiIntegrations());
  }, []);
  useEffect(() => {
    reload().catch(() => {});
  }, [reload]);
  return <AiIntegrationsPanel integrations={integrations} onReload={reload} />;
}

/** 新建 Skill 的示例 SKILL.md（按界面语言给一份；用户会自己改） */
const skillTemplate = () =>
  currentLang() === "en"
    ? `---
name: daily-review
description: Summarize a given day's activity with evidence
---
# How to use

1. Search the Moments of the given day first.
2. Back key conclusions with screenshot evidence.
3. Write a compact summary in English.
`
    : `---
name: daily-review
description: 归纳指定日期的活动并列出证据
---
# 使用说明

1. 先搜索指定日期的动态事件。
2. 对关键结论附上截图证据。
3. 用简体中文输出紧凑总结。
`;

function AiIntegrationsPanel({
  integrations,
  onReload,
}: {
  integrations: AiIntegrations;
  onReload: () => Promise<void>;
}) {
  useT();
  /** MCP 编辑框里「传输」这一行的标签文字：下拉的名字指向它（下拉不能包在 <label> 里） */
  const transportLabelId = useId();
  const [skillDraft, setSkillDraft] = useState<string | null>(null);
  const [mcpDraft, setMcpDraft] = useState<McpServerConfig | null>(null);
  const [headersDraft, setHeadersDraft] = useState("{}");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyKey(null);
    }
  };

  const editSkill = (skill: AiSkillMetadata) =>
    void run(`skill-read:${skill.name}`, async () => {
      const result = await invoke<{ name: string; description: string; content: string }>("read_ai_skill", {
        name: skill.name,
        path: null,
      });
      setSkillDraft(`---\nname: ${result.name}\ndescription: ${result.description}\n---\n${result.content}\n`);
    });

  const saveSkill = () =>
    void run("skill-save", async () => {
      await invoke("save_ai_skill", { content: skillDraft ?? "" });
      await onReload();
      setSkillDraft(null);
      setNotice(t("Skill 已保存，下一轮对话即可调用。"));
    });

  const setSkillEnabled = (skill: AiSkillMetadata, enabled: boolean) =>
    void run(`skill-toggle:${skill.name}`, async () => {
      await invoke("set_ai_skill_enabled", { name: skill.name, enabled });
      await onReload();
    });

  const deleteSkill = (skill: AiSkillMetadata) => {
    if (!window.confirm(tf("删除 Skill「{name}」？", { name: skill.name }))) return;
    void run(`skill-delete:${skill.name}`, async () => {
      await invoke("delete_ai_skill", { name: skill.name });
      await onReload();
    });
  };

  const startMcpEdit = (server?: McpServerConfig) => {
    const next: McpServerConfig = server
      ? { ...server, headers: { ...(server.headers ?? {}) }, tools: [...server.tools] }
      : {
          id: "",
          name: "",
          transport: "streamable_http",
          url: "",
          headers: {},
          enabled: true,
          tools: [],
          lastSyncedAt: null,
          lastError: null,
        };
    setMcpDraft(next);
    setHeadersDraft(JSON.stringify(next.headers ?? {}, null, 2));
    setError(null);
    setNotice(null);
  };

  const saveMcp = () =>
    void run("mcp-save", async () => {
      if (!mcpDraft) return;
      let headers: Record<string, string> = {};
      try {
        const parsed = JSON.parse(headersDraft || "{}");
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
        headers = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
      } catch {
        throw new Error(t("请求头必须是 JSON 对象，例如 {\"Authorization\":\"Bearer TOKEN\"}"));
      }
      const saved = await invoke<McpServerConfig>("save_mcp_client_server", {
        server: { ...mcpDraft, name: mcpDraft.name.trim(), url: mcpDraft.url.trim(), headers },
      });
      await onReload();
      setMcpDraft(null);
      setNotice(tf("MCP「{name}」已保存；同步后选择要开放给 AI 的工具。", { name: saved.name }));
    });

  const saveServerEnabled = (server: McpServerConfig, enabled: boolean) =>
    void run(`mcp-toggle:${server.id}`, async () => {
      await invoke("save_mcp_client_server", { server: { ...server, enabled } });
      await onReload();
    });

  const syncMcp = (server: McpServerConfig) =>
    void run(`mcp-sync:${server.id}`, async () => {
      const result = await invoke<{ ok: boolean; count: number; error?: string | null }>("sync_mcp_client_server", {
        id: server.id,
        enableToolsAfterSync: false,
      });
      await onReload();
      if (!result.ok) throw new Error(result.error || t("MCP 同步失败"));
      setNotice(tf("已从「{name}」同步 {n} 个工具。", { name: server.name, n: result.count }));
    });

  const setMcpToolEnabled = (dynamicName: string, enabled: boolean) =>
    void run(`mcp-tool:${dynamicName}`, async () => {
      await invoke("set_mcp_client_tool_enabled", { dynamicName, enabled });
      await onReload();
    });

  const deleteMcp = (server: McpServerConfig) => {
    if (!window.confirm(tf("删除 MCP 服务「{name}」？", { name: server.name }))) return;
    void run(`mcp-delete:${server.id}`, async () => {
      await invoke("delete_mcp_client_server", { id: server.id });
      await onReload();
    });
  };

  return (
    <>
      <section className="card st-card ai-integration-card">
        <div className="st-card-head">
          <span>Skills</span>
          <button className="link-quiet" type="button" onClick={() => void invoke("open_ai_skills_dir")}>
            {t("打开目录")}
          </button>
        </div>
        <p className="st-note">{t("每个 Skill 是一个含 YAML frontmatter 的 SKILL.md；启用后，AI 会按需读取完整说明与引用文件。")}</p>
        {integrations.skills.length === 0 && !skillDraft && (
          <div className="ai-integration-empty">{t("尚未安装 Skill。可直接粘贴 SKILL.md，或在本机 Skills 目录中创建子目录。")}</div>
        )}
        {integrations.skills.map((skill) => (
          <div className="st-row ai-integration-row" key={skill.name}>
            <div className="st-row-main">
              <div className="st-row-title">
                <span className={`st-dot${skill.enabled ? " on" : ""}`} />
                {skill.name}
              </div>
              <div className="st-row-desc">{skill.description} · {tf("{n} 个文件", { n: skill.files.length })}</div>
            </div>
            <Switch
              size="sm"
              title={skill.enabled ? t("停用 Skill") : t("启用 Skill")}
              checked={skill.enabled}
              disabled={busyKey != null}
              onChange={(next) => setSkillEnabled(skill, next)}
            />
            <Button type="button" disabled={busyKey != null} onClick={() => editSkill(skill)}>
              {t("编辑")}
            </Button>
            <Button variant="danger" type="button" disabled={busyKey != null} onClick={() => deleteSkill(skill)}>
              {t("删除")}
            </Button>
          </div>
        ))}
        {skillDraft != null ? (
          <div className="ai-integration-editor">
            <label>
              <span>SKILL.md</span>
              <textarea value={skillDraft} onChange={(event) => setSkillDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <Button type="button" disabled={busyKey != null} onClick={() => setSkillDraft(null)}>
                {t("取消")}
              </Button>
              <Button variant="primary" type="button" disabled={busyKey != null || !skillDraft.trim()} onClick={saveSkill}>
                {busyKey === "skill-save" ? t("保存中…") : t("保存 Skill")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => setSkillDraft(skillTemplate())}>
              {t("+ 添加 Skill")}
            </Button>
          </div>
        )}
      </section>

      <section className="card st-card ai-integration-card">
        <div className="st-card-head">{t("外部 MCP")}</div>
        <p className="st-note">{t("支持 MCP Streamable HTTP。同步服务的 tools/list 后，可逐个决定哪些工具能由 AI 调用。")}</p>
        {integrations.mcpServers.length === 0 && !mcpDraft && (
          <div className="ai-integration-empty">{t("尚未配置 MCP 服务。")}</div>
        )}
        {integrations.mcpServers.map((server) => {
          const enabledTools = server.tools.filter((item) => item.enabled).length;
          const syncing = busyKey === `mcp-sync:${server.id}`;
          return (
            <div className="ai-mcp-server" key={server.id}>
              <div className="st-row ai-integration-row">
                <div className="st-row-main">
                  <div className="st-row-title">
                    <span className={`st-dot${server.enabled && !server.lastError ? " on" : ""}`} />
                    {server.name}
                  </div>
                  <div className="st-row-desc ai-mcp-url">{server.url}</div>
                  <div className={`ai-mcp-status${server.lastError ? " error" : ""}`}>
                    {server.lastError
                      ? server.lastError
                      : server.lastSyncedAt
                        ? `${tf("{n} 个工具，已启用 {on} 个", { n: server.tools.length, on: enabledTools })} · ${new Date(server.lastSyncedAt).toLocaleString(currentLang() === "en" ? "en-US" : "zh-CN")}`
                        : t("尚未同步工具")}
                  </div>
                </div>
                <Switch
                  size="sm"
                  title={server.enabled ? t("停用服务") : t("启用服务")}
                  checked={server.enabled}
                  disabled={busyKey != null}
                  onChange={(next) => saveServerEnabled(server, next)}
                />
                <Button type="button" disabled={busyKey != null} onClick={() => syncMcp(server)}>
                  {syncing ? t("同步中…") : t("同步")}
                </Button>
                <Button type="button" disabled={busyKey != null} onClick={() => startMcpEdit(server)}>
                  {t("编辑")}
                </Button>
                <Button variant="danger" type="button" disabled={busyKey != null} onClick={() => deleteMcp(server)}>
                  {t("删除")}
                </Button>
              </div>
              {server.tools.length > 0 && (
                <details className="ai-mcp-tools">
                  <summary>{tf("工具权限（{on}/{n}）", { on: enabledTools, n: server.tools.length })}</summary>
                  <div>
                    {server.tools.map((item) => (
                      <label key={item.dynamicName} title={item.dynamicName}>
                        <Checkbox
                          checked={item.enabled}
                          disabled={busyKey != null}
                          onCheckedChange={(next) => setMcpToolEnabled(item.dynamicName, next)}
                          aria-label={item.name}
                        />
                        <span>
                          <strong>{item.name}</strong>
                          <small>{item.description || item.dynamicName}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                </details>
              )}
            </div>
          );
        })}
        {mcpDraft ? (
          <div className="ai-integration-editor ai-mcp-editor">
            <label>
              <span>{t("名称")}</span>
              <input value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.currentTarget.value })} placeholder={t("本地工具服务")} />
            </label>
            {/* 下拉不包在 <label> 里（label 会把下拉列表里的点击转发回触发器）：名字用 labelledBy 指向这行的标签文字 */}
            <div className="ai-integration-row">
              <span id={transportLabelId}>{t("传输")}</span>
              <Select
                labelledBy={transportLabelId}
                value={mcpDraft.transport}
                onChange={(transport) => setMcpDraft({ ...mcpDraft, transport: transport as McpServerConfig["transport"] })}
                options={[
                  { value: "streamable_http", label: "Streamable HTTP" },
                  { value: "sse", label: t("SSE（旧版）") },
                ]}
              />
            </div>
            <label>
              <span>URL</span>
              <input value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.currentTarget.value })} placeholder="http://127.0.0.1:PORT/mcp" spellCheck={false} />
            </label>
            <label>
              <span>{t("请求头 JSON")}</span>
              <textarea className="ai-mcp-headers" value={headersDraft} onChange={(event) => setHeadersDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <Button type="button" disabled={busyKey != null} onClick={() => setMcpDraft(null)}>
                {t("取消")}
              </Button>
              <Button variant="primary"
               
                type="button"
                disabled={busyKey != null || !mcpDraft.name.trim() || !mcpDraft.url.trim()}
                onClick={saveMcp}
              >
                {busyKey === "mcp-save" ? t("保存中…") : t("保存 MCP")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => startMcpEdit()}>
              {t("+ 添加 MCP 服务")}
            </Button>
          </div>
        )}
      </section>
      {error && <div className="st-error ai-integration-message">{error}</div>}
      {notice && <div className="ai-integration-notice">{notice}</div>}
    </>
  );
}

type ComposerImage = { id: string; filename: string; mediaType: string; url: string };

/** 安卓端会先缩放用户附件再送模型；桌面同样限制边长与体积，避免大图拖慢流与历史落库。 */
async function prepareComposerImage(file: File): Promise<ComposerImage> {
  if (!file.type.startsWith("image/")) throw new Error(tf("{name} 不是图片", { name: file.name }));
  if (file.size > 20 * 1024 * 1024) throw new Error(tf("{name} 超过 20 MB", { name: file.name }));
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("图片处理失败"));
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const keepPng = file.type === "image/png" && file.size <= 2 * 1024 * 1024 && scale === 1;
    const mediaType = keepPng ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error(t("图片压缩失败")))), mediaType, 0.84),
    );
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error(t("图片读取失败")));
      reader.readAsDataURL(blob);
    });
    return { id: `${Date.now()}_${Math.random().toString(36).slice(2)}`, filename: file.name, mediaType, url };
  } finally {
    bitmap.close();
  }
}

/* ---------------- assistant-ui 桥接：F 自己的两块（用户消息、附件） ----------------
 * Thread（pages/ai/Thread.tsx）只用 assistant-ui 的原语管行为，界面是我们自己的；页面专属的渲染在 pages/ai/ 的模块里，
 * 插槽映射见下面的 AI_THREAD_COMPONENTS。组件都定义在模块级（identity 稳定），页面状态通过 AiPageContext / AiChatContext 下发。 */

/** 输入框为空时按 ↑：编辑上一条用户消息（规格 §10）。最后一条用户消息监听它；detail.handled 告诉输入框有人接了 */
export const EDIT_LAST_EVENT = "sm-ai-edit-last-user-message";

/** 用户消息里的文件 part（转换器目前把用户的文件都放进附件，这里是兜底） */
const UserFilePart: typeof FilePart = (part) => (
  <div className="ai-user-part">
    <FilePart {...part} />
  </div>
);
const USER_PART_COMPONENTS = { File: UserFilePart };

/** 用户消息（含原地编辑）。不走 assistant-ui 的编辑模式：那套是分支语义
 *  （我们的存储不支持），且取消编辑时消息会被吞掉。这里取消只是退出编辑，确认才截断并重发。
 *  编辑状态按消息 id 记在页面的 userEdit 里（见 ai/userEdit.ts）：assistant-ui 按下标复用这个组件，
 *  往上翻载入更早的历史后同一个实例会换成别的消息，状态放在实例里，编辑框就会跳到那条更早的消息上、从它截断。
 *  气泡里上下各挂一个 AttachedContextLine（M5）。导出只给测试用（userMessageEdit.runtime.test.ts）。 */
export const SmUserMessage: FC = () => {
  useT();
  const page = useAiPage();
  const edits = page.userEdit;
  const message = useAuiState((s) => s.message);
  const isLastUser = useAuiState((s) => {
    const list = s.thread.messages;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].role === "user") return list[i].id === s.message.id;
    return false;
  });
  const originals = getExternalStoreMessages<any>(message as any);
  const original = originals?.[0];
  /** 这条消息的 UI 消息 id（resendEdited 按它找消息、截断） */
  const messageId = original ? String(original.id) : null;
  const originalText = useMemo(
    () =>
      (((original?.parts ?? []) as any[])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n")),
    [original],
  );
  /** 正在编辑的是这条消息时才有（按 id 认，不按这个组件实例） */
  const draft = useStoreSelector(edits, (value) => draftFor(value, messageId));
  const pencilRef = useRef<HTMLButtonElement>(null);
  /** 从铅笔按钮进来的编辑被取消了：编辑框卸掉之后把焦点还给铅笔按钮 */
  const refocusPencil = useRef(false);

  useEffect(() => {
    if (!isLastUser || messageId == null) return;
    const onEditLast = (event: Event) => {
      const detail = (event as CustomEvent<{ handled?: boolean }>).detail;
      if (detail) detail.handled = true;
      startEdit(edits, messageId, originalText, "composer");
    };
    window.addEventListener(EDIT_LAST_EVENT, onEditLast);
    return () => window.removeEventListener(EDIT_LAST_EVENT, onEditLast);
  }, [isLastUser, messageId, originalText, edits]);

  useLayoutEffect(() => {
    if (draft || !refocusPencil.current) return;
    refocusPencil.current = false;
    pencilRef.current?.focus({ preventScroll: true });
  }, [draft]);

  if (draft) {
    // 编辑框（焦点就在里面）要卸掉了：焦点还给进来的地方，别掉到 <body> 上
    const returnFocus = (from: typeof draft.from | null) => {
      if (from === "composer") page.composer.focus();
      else if (from === "button") refocusPencil.current = true;
    };
    const submit = () => {
      const from = draft.from;
      // 重发的是开始编辑时的那条（draft.id），不是这个实例此刻显示的消息
      const edit = takeEdit(edits, draft.id);
      if (edit) page.resendEdited(edit.id, edit.text);
      // 文字是空的：什么都不发，只是退出编辑（发出去了的话 assistant-ui 在开始运行时自己把焦点放回输入框）
      else returnFocus(from);
    };
    const cancel = () => returnFocus(cancelEdit(edits, draft.id));
    return (
      <MessagePrimitive.Root className="ai-user-edit">
        <div className="ai-user-edit-frame">
          <textarea
            className="ai-user-edit-input"
            value={draft.text}
            autoFocus
            rows={2}
            onChange={(event) => setEditText(edits, draft.id, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                // 自己处理：只退出编辑，不连带 App 的「文本框失焦」或页面的 Esc 层
                event.stopPropagation();
                cancel();
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            aria-label={t("编辑消息")}
          />
          <div className="ai-user-edit-actions">
            <Button type="button" onClick={cancel}>
              {t("取消")}
            </Button>
            <Button type="button" variant="primary" disabled={!draft.text.trim()} onClick={submit}>
              {t("重新发送")}
            </Button>
          </div>
        </div>
      </MessagePrimitive.Root>
    );
  }

  return (
    <MessagePrimitive.Root data-role="user" className="ai-user-msg">
      <UserMessageAttachments />
      <div className="ai-user-col">
        <div className="ai-user-bubble">
          <AttachedContextLine position="top" />
          <MessagePrimitive.Parts components={USER_PART_COMPONENTS} />
          <AttachedContextLine position="bottom" />
        </div>
        {/* 悬停才显示编辑铅笔（点击原地编辑，确认后截断并重发）；提示里写明会删除此后的对话 */}
        <div className="ai-user-edit-btnwrap">
          <IconButton
            ref={pencilRef}
            className="ai-user-edit-btn"
            round
            label={t("编辑并重新发送")}
            hint={t("编辑并重新发送（会删除此后的对话）")}
            icon={<Pencil strokeWidth={1.75} />}
            onClick={() => {
              if (messageId != null) startEdit(edits, messageId, originalText, "button");
            }}
          />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
};

/** 附件失败没有内建提示（选择器照样弹但静默失败）：交给页面 toast（规格 §5.7：页面横幅去掉，附件错误用 toast） */
const SmAuiEvents: FC<{ onError: (message: string) => void }> = ({ onError }) => {
  useAuiEvent("composer.attachmentAddError", (event: any) => {
    onError(event?.message || t("附件添加失败"));
  });
  return null;
};

/** 图片附件：沿用既有的缩放管线（≤20MB，最长边 1600，转 JPEG/PNG dataURL），后端吃 dataURL */
class SmImageAttachmentAdapter implements AttachmentAdapter {
  accept = "image/*";
  /** 对话模型能不能看图（ChatView 每次渲染写入）：false = 明确不能，加图片直接拒绝（M5 已经挡了菜单、粘贴和拖放，这里是第二道） */
  vision: boolean | undefined = undefined;
  async add({ file }: { file: File }): Promise<PendingAttachment> {
    if (this.vision === false) throw new Error(t("当前模型看不了图片，图片没有加进来"));
    if (!file.type.startsWith("image/")) throw new Error(tf("{name} 不是图片", { name: file.name }));
    if (file.size > 20 * 1024 * 1024) throw new Error(tf("{name} 超过 20 MB", { name: file.name }));
    return {
      id: crypto.randomUUID(),
      type: "image",
      name: file.name,
      contentType: file.type,
      file,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }
  async send(attachment: PendingAttachment): Promise<CompleteAttachment> {
    const image = await prepareComposerImage(attachment.file);
    return {
      ...attachment,
      content: [{ type: "image", image: image.url }],
      status: { type: "complete" },
    } as CompleteAttachment;
  }
  async remove() {
    /* dataURL 附件没有远端资源要清理 */
  }
}
const smAttachmentAdapter = new SmImageAttachmentAdapter();

/** 输入框上方：线程级错误兜底（M3）+ 冲突提示 /「将带上」（M5） */
const ComposerAboveSlot: FC = () => (
  <>
    <ThreadErrorFallback />
    <ComposerNotices />
  </>
);

/** 插槽 → 模块（规格 §14.1）。assistant 消息整条由 AiAssistantMessage 渲染（正文、过程、页脚都在它里面） */
const AI_THREAD_COMPONENTS: ThreadComponents = {
  Welcome: AiHome,
  WelcomeAfterComposer: AiHomeBelowComposer,
  AssistantMessage: AiAssistantMessage,
  UserMessage: SmUserMessage,
  ComposerAbove: ComposerAboveSlot,
  ComposerHeader: ComposerContext,
  ComposerAdd: ComposerAddMenu,
  ComposerLeading: ComposerModelPicker,
  ComposerTrailing: ContextRing,
};

/* ---------------- transport：发给模型前的改写 ---------------- */

/**
 * 在 ScreenMemoChatTransport（agent.ts，M4）外面再包一层：发送时读 prepare（一个 ref 里的函数），
 * 先把 `<query_context>` 注入（M5 的 injectQueryContext），再跑各模块用 registerModelTransform 注册的改写。
 * 只改发给模型的副本；改写出错就跳过那一步，不挡发送。
 */
class AiPageTransport extends ScreenMemoChatTransport {
  prepare: ((messages: any[]) => any[]) | null = null;
  /** 这次请求是在续写最后一条 assistant 消息（审批之后接着跑）时，那条消息原来的 startedAt：计时从整轮开始算，不从续写开始 */
  resumeStartedAt: number | undefined = undefined;
  /**
   * 「模型上下文」：这一轮开始记（ContextRecorder.begin）。同步、在发出请求之前调——第 0 步的回调可能比 messageMetadata 的 start 先到，
   * 所以不在 start 里清零；续写同一条消息时接着上一段的清单记。出错吞掉，不挡发送
   */
  beginContext: ((messages: any[]) => void) | null = null;
  /**
   * 「模型上下文」：这一轮最新的清单（{ context }；还没抓到是 undefined）。出错 / 中止的结束块前面先合并它
   * （contextBeforeEnd）：被拒的那次请求的清单也能进消息；用户点停止时 onFinish 再补一次
   */
  latestContext: (() => Partial<ChatMessageMeta> | undefined) | null = null;
  override async sendMessages(options: Parameters<ScreenMemoChatTransport["sendMessages"]>[0]) {
    const last = (options.messages as any[])[options.messages.length - 1];
    const previous = last?.role === "assistant" ? Number(last?.metadata?.startedAt) : NaN;
    this.resumeStartedAt = Number.isFinite(previous) && previous > 0 ? previous : undefined;
    try {
      this.beginContext?.(options.messages as any[]);
    } catch {
      /* 抓取出错不影响这一轮 */
    }
    const messages = this.prepare ? this.prepare(options.messages as any[]) : options.messages;
    const stream = await super.sendMessages({ ...options, messages: messages as typeof options.messages });
    return contextBeforeEnd(stream, () => this.latestContext?.());
  }
}

/**
 * 「模型上下文」一轮的固定信息（按发送那一刻的设置）：走 API 还是本机 CLI、协议（推理在历史里发不发，F5）、有效上限
 * （和进度条、自动压缩同一个 capForModel）、模型窗口（占比的分母，F17）、Codex 是不是 code mode（F1）。没配置对话模型时为 null
 */
function contextInit(settings: AiSettings): Omit<RecorderInit, "resumeFrom" | "now"> | null {
  const ctx = resolveContext(settings, "chat");
  if (!ctx) return null;
  const protocol = protocolOf(ctx.entry);
  const cli = protocol === "cli";
  const model = cli ? resolvedCliModel(ctx.entry, ctx.model) : ctx.model;
  const window = modelWindow(model, ctx.entry);
  const cliKind = cli ? (ctx.entry.provider === "claude-cli" ? "claude" : "codex") : null;
  return {
    path: cli ? "cli" : "api",
    cliKind,
    protocol,
    capTokens: capForModel(model, ctx.entry),
    windowTokens: window.tokens,
    windowSource: window.source,
    deferred: cliKind === "codex" && cliModelInfo(ctx.entry, model)?.toolMode === "code_mode_only",
  };
}

/** 这段对话里最近一次同一个 CLI 实测的「CLI 自己加的」（「下一轮（预计）」借用，basis previous）；没有就是 null */
function previousCliExtra(messages: readonly any[], cliKind: RecorderInit["cliKind"]): number | null {
  if (!cliKind) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const manifest: unknown = messages[i]?.metadata?.context;
    if (!isContextManifest(manifest) || manifest.path !== "cli" || manifest.cliKind !== cliKind) continue;
    const extra = manifest.cliExtra;
    if (extra?.basis === "measured" && typeof extra.tokens === "number") return extra.tokens;
  }
  return null;
}

/**
 * 「下一轮（预计）」借这段对话里最近一轮同一个 CLI、同一个服务和模型实测到的（spec F17 / F1）：
 * - CLI 运行时报的模型窗口（优先级最高；没有它时预计只能用服务商列表 / 目录 / 通用兜底，和已记录那一轮的分母对不上）；
 * - code mode（工具说明不放在开头）：模型列表里没拉到 tool_mode 时，上一轮实测过就按上一轮。
 * 没有可借的返回 null
 */
function previousCliFacts(
  messages: readonly any[],
  cliKind: RecorderInit["cliKind"],
  meta: { providerId: string | undefined; model: string },
): { windowTokens: number | null; deferred: boolean } | null {
  if (!cliKind) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const manifest: unknown = message?.metadata?.context;
    if (!isContextManifest(manifest) || manifest.path !== "cli" || manifest.cliKind !== cliKind) continue;
    if (message.metadata?.providerId !== meta.providerId || message.metadata?.model !== meta.model) return null;
    return {
      windowTokens: manifest.windowSource === "cli" && manifest.windowTokens > 0 ? manifest.windowTokens : null,
      deferred: manifest.tools?.deferred === true,
    };
  }
  return null;
}

function prepareForModel(messages: any[], extra: readonly ModelTransform[]): any[] {
  return [injectQueryContext as ModelTransform, ...extra].reduce<any[]>((acc, fn) => {
    try {
      const next = fn(acc);
      return Array.isArray(next) ? next : acc;
    } catch {
      return acc;
    }
  }, messages);
}

/* ---------------- 本机偏好（读写都 try/catch：隐私模式 / 存储被禁时退回默认值） ---------------- */

const RAIL_PREF_KEY = "sm_ai_rail_open";
const readBool = (key: string, fallback: boolean) => {
  try {
    const value = localStorage.getItem(key);
    return value === "1" ? true : value === "0" ? false : fallback;
  } catch {
    return fallback;
  }
};
const writeBool = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* 写不进去就只在本次会话生效 */
  }
};
const readLastConversation = () => {
  try {
    return Number(localStorage.getItem("sm_chat_cid") || 0);
  } catch {
    return 0;
  }
};
const writeLastConversation = (id: number | null) => {
  try {
    if (id == null) localStorage.removeItem("sm_chat_cid");
    else localStorage.setItem("sm_chat_cid", String(id));
  } catch {
    /* 同上 */
  }
};

/* ---------------- 整段导出的前端兜底（后端还没有 export_conversation 时） ---------------- */

function conversationMarkdown(title: string, messages: any[]): string {
  const lines = [`# ${title}`, ""];
  for (const message of messages) {
    const text = ((message.parts ?? []) as any[])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("")
      .trim();
    if (!text) continue;
    lines.push(`## ${message.role === "user" ? t("你") : "AI"}`, "", text, "");
  }
  return lines.join("\n");
}

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const safeFileName = (title: string) => title.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 80) || "chat";

const isEditableTarget = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

/**
 * 会话栏（停靠的、盖在上面的浮层都用它）。它会被卸掉：停靠的因为布局（右栏停靠时给它让位、窗口变窄），
 * 浮层因为选了对话、Esc、点了外面——右栏停靠时窄一点的窗口里只剩浮层这一种会话栏。卸掉那一刻焦点还在里面的话会掉到 body，
 * 键盘用户就丢了位置——放回输入框。layout effect 的清理在 DOM 节点拿掉之前跑，这时还能看到焦点在不在里面。
 * 浮层是鼠标点外面关掉的（focusPolicy 记的输入方式是 pointer）不放：焦点去哪由那一下点击决定，别抢走用户正在拖选的文字。
 */
const RailHolder: FC<{ mode: "docked" | "overlay"; onFocusLost: () => void; boxRef?: RefObject<HTMLDivElement | null> }> = ({
  mode,
  onFocusLost,
  boxRef,
}) => {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = boxRef ?? ownRef;
  const onFocusLostRef = useRef(onFocusLost);
  onFocusLostRef.current = onFocusLost;
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el || !el.contains(document.activeElement)) return;
      requestAnimationFrame(() => {
        // 这一帧里别处已经接住焦点（Ctrl J 收起会自己聚焦输入框、浮层会聚焦搜索框、点了别的按钮）就不抢
        if (document.activeElement && document.activeElement !== document.body) return;
        if (mode === "overlay" && document.documentElement.dataset.input === "pointer") return;
        onFocusLostRef.current();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref、mode 在挂载时就定了
  }, []);
  return (
    <div className={mode === "docked" ? "ai-rail-dock" : "ai-rail-overlay"} ref={ref}>
      <ConversationRail mode={mode} />
    </div>
  );
};

/* ---------------- 对话主体 ---------------- */

type ChatViewProps = {
  settings: AiSettings;
  integrations: AiIntegrations;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons?: (ids: string[]) => void;
  nav: AiNav;
  recording?: boolean;
  onIntegrationsChanged: () => Promise<void>;
  catalogRevision: number;
  asideOpen: boolean;
  onAsideOpenChange: (open: boolean) => void;
  askAiRequest: { ctx: AskAiContext; seq: number } | null;
  onAskAiConsumed?: () => void;
  onCrumb?: (title: string | null) => void;
};

function ChatView({
  settings,
  integrations,
  appName,
  icons,
  requestIcons,
  nav,
  recording,
  onIntegrationsChanged,
  catalogRevision,
  asideOpen,
  onAsideOpenChange,
  askAiRequest,
  onAskAiConsumed,
  onCrumb,
}: ChatViewProps) {
  useT();
  const lang = currentLang();

  /* ---------- 证据缓存：工具取到的帧 id → FrameRow ---------- */
  const framesRef = useRef(new Map<number, FrameRow>());
  const [framesTick, bumpFrames] = useState(0);
  const collectFrames = useCallback((rows: FrameRow[]) => {
    rows.forEach((f) => framesRef.current.set(f.id, f));
    bumpFrames((v) => v + 1);
  }, []);
  const getFrame = useCallback((id: number) => framesRef.current.get(id), []);
  const [hoverStore] = useState(() => createStore<EvidenceKey | null>(null));

  /* ---------- toast（F 持有队列，M1 的 ToastStack 画） ---------- */
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimers = useRef(new Map<string, number>());
  const dismissToast = useCallback((id: string) => {
    const timer = toastTimers.current.get(id);
    if (timer) window.clearTimeout(timer);
    toastTimers.current.delete(id);
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);
  const showToast = useCallback(
    (spec: ToastSpec) => {
      const id = spec.id ?? localId("toast");
      const previous = toastTimers.current.get(id);
      if (previous) window.clearTimeout(previous);
      setToasts((prev) => [...prev.filter((item) => item.id !== id), { ...spec, id }]);
      toastTimers.current.set(id, window.setTimeout(() => dismissToast(id), spec.durationMs ?? 5_000));
      return id;
    },
    [dismissToast],
  );
  useEffect(() => {
    const timers = toastTimers.current;
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, []);
  const reportError = useCallback(
    (key: string, reason: unknown) =>
      showToast({ text: tf(key, { e: chatErrorText(String((reason as any)?.message ?? reason)) }), kind: "error" }),
    [showToast],
  );

  /* ---------- 模型与 transport ---------- */
  const chatCtx = useMemo(() => resolveContext(settings, "chat"), [settings]);
  // transport 只在运行时真正用到的设置变了才重建（模型列表、健康状态合并进来时不动）
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const settingsKey = runtimeKey(settings);
  // 对话模型能不能看图（决定给不给 get_images）：用户改了标记、models.dev 目录晚到时也要重建
  const chatVision = chatCtx && protocolOf(chatCtx.entry) !== "cli" ? modelVision(chatCtx.entry, chatCtx.model) : undefined;
  // 本机 CLI 模型能不能看图（决定给不给 CLI get_images）：CLI 报的模型元数据晚到时也要重建（下面订阅了 CLI 元数据的变化）
  const chatCliVision = chatCtx && protocolOf(chatCtx.entry) === "cli" ? cliVision(chatCtx.entry, chatCtx.model) : undefined;
  const modelTransformsRef = useRef<ModelTransform[]>([]);
  useEffect(() => {
    smAttachmentAdapter.vision = chatVision;
  }, [chatVision]);
  /**
   * 「模型上下文」的大段原文（给 AI 的说明、工具目录）：抓到的、读库读到的、预计算出来的先放这里（LRU 32 段），
   * 落库见 persistMessages。是内容缓存（按 hash），不随 transport 重建、不随切换对话清空
   */
  const [contextTexts] = useState(() => new ContextTextCache(32));
  /** 每个对话已经存进 ai_context_texts 的 hash（切换对话时清掉） */
  const writtenTexts = useRef(new Map<number, Set<string>>());
  const transport = useMemo(() => {
    const settings = settingsRef.current;
    const ctx = resolveContext(settings, "chat");
    let startedAt = Date.now();
    let providerMetadata: unknown;
    // 「模型上下文」的抓取（每个 transport 一个）：清单变了（rev 变大）才多发一个 message-metadata，每一步、每个结果一次
    const recorder = new ContextRecorder((text) => contextTexts.set(text));
    let sentRev = -1;
    const withContext = (out: Partial<ChatMessageMeta> | undefined, always = false): Partial<ChatMessageMeta> | undefined => {
      try {
        if (!always && recorder.rev === sentRev) return out;
        const context = recorder.snapshot();
        if (!context) return out;
        sentRev = recorder.rev;
        return { ...(out ?? {}), context };
      } catch {
        return out;
      }
    };
    // 历史轮次的 get_images 只给模型一句说明、不再读图重发（agent.ts markImageHistory）
    // messageMetadata 在之后的流事件里才读 next（续写时的 startedAt），这里先引用不会碰到未初始化
    const next: AiPageTransport = new AiPageTransport({
      agent: buildChatAgent(settings, {
        appName,
        onFrames: collectFrames,
        skills: integrations.skills,
        mcpServers: integrations.mcpServers,
        recorder,
      }),
      sendReasoning: true,
      sendSources: true,
      messageMetadata: ({ part }: any) => {
        const base: ChatMessageMeta = {
          providerId: ctx?.entry.id,
          providerName: ctx?.entry.name || ctx?.entry.provider,
          providerType: ctx?.entry.provider,
          model: modelLabelFor(ctx?.entry, ctx?.model ?? ""),
        };
        if (part.type === "start") {
          // 审批之后续写同一条消息：AI SDK 会把 metadata 合并进去，这里沿用原来的 startedAt（过程行计时覆盖整轮）
          startedAt = next.resumeStartedAt ?? Date.now();
          providerMetadata = undefined;
          // 本机 CLI 的轮次一开始就标上 cliTools: "on"：停止（AI SDK 只发 abort、不发 finish）或出错（error 之后的 finish
          // 合并不进来）时元数据只有这一份，过程行不能把它当成工具桥之前的旧消息；工具没能启动时 finish 再改成 "off" 并写原因
          const cli: Pick<ChatMessageMeta, "cliTools"> = ctx && protocolOf(ctx.entry) === "cli" ? { cliTools: "on" } : {};
          return withContext({ ...base, startedAt, ...cli });
        }
        if (part.type === "finish-step") {
          if (part.providerMetadata) providerMetadata = part.providerMetadata;
          // API：服务商报告的这一步的输入（CLI 的轮次 recorder 自己不收，CLI 的每次请求走 requests 事件）
          recorder.stepUsage(part.usage?.inputTokens);
          return withContext(undefined);
        }
        if (part.type === "finish") {
          const usage = applyPricing(normalizeSdkUsage(part.totalUsage, providerMetadata), {
            inputPricePerMillion: ctx?.inputPricePerMillion,
            outputPricePerMillion: ctx?.outputPricePerMillion,
          });
          // 本机 CLI 的轮次：工具桥开没开成（cliModel 写在 finish-step 的 providerMetadata.screenmemo）。
          // off = 工具没能启动、这一轮没有回答：过程行据此写原因、给「重试」
          const sm = (providerMetadata as { screenmemo?: Partial<ChatMessageMeta> } | undefined)?.screenmemo;
          const cli: Pick<ChatMessageMeta, "cliTools" | "cliToolsReason" | "cliToolsMessage"> =
            sm?.cliTools === "on" || sm?.cliTools === "off"
              ? {
                  cliTools: sm.cliTools,
                  ...(sm.cliTools === "off" && sm.cliToolsReason ? { cliToolsReason: sm.cliToolsReason } : {}),
                  ...(sm.cliTools === "off" && typeof sm.cliToolsMessage === "string" ? { cliToolsMessage: sm.cliToolsMessage } : {}),
                }
              : {};
          return withContext(
            {
              ...base,
              startedAt,
              finishedAt: Date.now(),
              finishReason: String(part.finishReason ?? ""),
              usage,
              ...cli,
            },
            true,
          );
        }
        // 其余事件（每个 text-delta 都过这里）：只比较一个整数，清单没变就不多发
        return withContext(undefined);
      },
      onError: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    } as any);
    next.prepare = (messages) => prepareForModel(messages, modelTransformsRef.current);
    // 出错 / 中止时总是给（always）：toUIMessageStream 已经为 error 那一步算过 metadata（sentRev 已经追上），但那份排在 error 块后面合并不进来
    next.latestContext = () => withContext(undefined, true);
    next.beginContext = (messages) => {
      const init = contextInit(settingsRef.current);
      if (!init) return;
      const last = messages[messages.length - 1];
      const previous: unknown = last?.role === "assistant" ? last?.metadata?.context : undefined;
      recorder.begin({ ...init, resumeFrom: isContextManifest(previous) ? previous : null });
    };
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- settings 经 settingsRef 读最新值，变化由 settingsKey、chatVision、chatCliVision 表达
  }, [settingsKey, chatVision, chatCliVision, integrations, appName, collectFrames, contextTexts]);

  // 整个 useChat 实例交给 useAISDKRuntime 驱动 assistant-ui（自定义 transport 原样保留）
  const chat = useChat<any>({
    transport: transport as any,
    // Android 端把流式刷新合批，桌面也限到约 25 FPS，避免每个 token 都触发整页重排。
    throttle: 40,
    // 审批卡（configure_mcp_server）点了「允许 / 拒绝」后接着跑这一轮：允许 → 执行工具，拒绝 → 模型收到「被拒绝」继续回答
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onFinish: ({ message, isError, isAbort }: any) => {
      // 「模型上下文」：点了停止（流在客户端就断了，abort 块读不到）或出错时，最新的清单可能还没合并进这条回答——这里补上。
      // 只改还在当前列表里的这条（切换对话后的停止不碰别的对话）；出错的已经在 error 块前面合并过，一样就不动
      if ((isAbort || isError) && message?.role === "assistant") {
        try {
          const context = transport.latestContext?.()?.context;
          if (context && JSON.stringify(context) !== JSON.stringify(message.metadata?.context)) {
            // 函数形式读 Chat 里最新的列表（messagesRef 受 throttle 影响可能还没跟上最后几块，不能拿它覆盖）
            chatRef.current.setMessages((current: any[]) =>
              current.some((m: any) => m?.id === message.id)
                ? current.map((m: any) => (m?.id === message.id ? { ...m, metadata: { ...(m.metadata ?? {}), context } } : m))
                : current,
            );
          }
        } catch {
          /* 抓取出错不影响这一轮 */
        }
      }
      if (
        (message?.parts ?? []).some(
          (part: any) => typeof part?.type === "string" && part.type.startsWith("tool-") && part.output?.tools_changed,
        )
      ) {
        void onIntegrationsChanged();
      }
      if (isError || !chatCtx) return;
      const meta = message.metadata as ChatMessageMeta | undefined;
      void recordAiUsage({
        segmentId: null,
        operation: "chat",
        entry: chatCtx.entry,
        model: meta?.model || chatCtx.model,
        usage: meta?.usage ?? {},
      }).catch(() => {});
    },
  });
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const { messages, status, error, clearError } = chat;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const setMessages = useCallback((next: any[] | ((current: any[]) => any[])) => {
    const value = typeof next === "function" ? next(messagesRef.current) : next;
    messagesRef.current = value;
    chat.setMessages(value);
  }, [chat.setMessages]);
  const busy = status === "submitted" || status === "streaming";
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [pendingSince, setPendingSince] = useState<number | null>(null);
  useEffect(() => {
    if (!busy) setPendingSince(null);
  }, [busy]);

  /* ---------- 会话列表 ---------- */
  const [convId, setConvId] = useState<number | null>(null);
  const convIdRef = useRef<number | null>(null);
  const [convs, setConvs] = useState<ConversationSummary[]>([]);
  const [pinnedConvs, setPinnedConvs] = useState<ConversationSummary[]>([]);
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<number>>(() => new Set());
  const [conversationSearch, setConversationSearchState] = useState("");
  const conversationSearchRef = useRef("");
  const [loadingConvs, setLoadingConvs] = useState(false);
  const [hasMoreConvs, setHasMoreConvs] = useState(false);
  const conversationCursor = useRef<ConversationCursor | null>(null);
  const conversationsRequest = useRef(0);
  const loadingConvsRef = useRef(false);
  const [historyMessages, setHistoryMessages] = useState<any[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const historyCursor = useRef<number | null>(null);
  const loadingHistoryRef = useRef(false);
  const conversationSession = useRef(0);
  /** 原地编辑用户消息：正在编辑哪条（按消息 id，见 ai/userEdit.ts）。切对话时清空 */
  const [userEdit] = useState(createUserEditStore);
  const storedMessages = useRef(new Map<string, StoredMessage>());
  const persistedContext = useRef("");
  const queuedContext = useRef("");
  const persistence = useRef(Promise.resolve());
  const scrollAnchor = useRef<{ node: HTMLElement; height: number; top: number } | null>(null);
  const uiHistoryPrefix = useRef<number | null>(null);
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const restoredRef = useRef(false);
  const loggedTools = useRef(new Set<string>());
  /** 还没落库的新对话：第一条消息带着「问 AI」的上下文卡发出时记 `ask:<来源>`，建对话时写进 source */
  const newConversationSource = useRef<string | null>(null);
  const runtimeRef = useRef<AssistantRuntime | null>(null);

  const fetchConversationPage = (query: string, cursor?: ConversationCursor | null) => {
    const args = cursor ? { beforeUpdatedAt: cursor.updatedAt, beforeId: cursor.id } : {};
    const q = query.trim();
    return q ? api.searchConversations(q, args) : api.listConversations(args);
  };

  const reloadConvs = useCallback(async (query = conversationSearchRef.current) => {
    const request = ++conversationsRequest.current;
    loadingConvsRef.current = true;
    setLoadingConvs(true);
    try {
      const page = await fetchConversationPage(query);
      if (request !== conversationsRequest.current) return page;
      conversationCursor.current = page.nextCursor;
      setHasMoreConvs(page.hasMore);
      if (!query.trim()) setPinnedConvs(page.pinned ?? []);
      setConvs((current) => {
        if (query.trim()) return page.items;
        const active = current.find((item) => item.id === convIdRef.current);
        return active && !page.items.some((item) => item.id === active.id) ? [...page.items, active] : page.items;
      });
      return page;
    } catch {
      return null;
    } finally {
      if (request === conversationsRequest.current) {
        loadingConvsRef.current = false;
        setLoadingConvs(false);
      }
    }
  }, []);

  const loadMoreConvs = useCallback(async () => {
    const cursor = conversationCursor.current;
    if (!cursor || loadingConvsRef.current) return;
    const request = conversationsRequest.current;
    loadingConvsRef.current = true;
    setLoadingConvs(true);
    try {
      const page = await fetchConversationPage(conversationSearchRef.current, cursor);
      if (request !== conversationsRequest.current) return;
      conversationCursor.current = page.nextCursor;
      setHasMoreConvs(page.hasMore);
      setConvs((current) => {
        const ids = new Set(current.map((item) => item.id));
        return [...current, ...page.items.filter((item) => !ids.has(item.id))];
      });
    } catch {
      // 保留当前列表，下一次滚动继续请求。
    } finally {
      if (request === conversationsRequest.current) {
        loadingConvsRef.current = false;
        setLoadingConvs(false);
      }
    }
  }, []);

  const setConversationSearch = useCallback(
    (query: string) => {
      conversationSearchRef.current = query;
      setConversationSearchState(query);
      void reloadConvs(query);
    },
    [reloadConvs],
  );

  const persistMessages = useCallback((snapshot = messagesRef.current as any[]) => {
    if (snapshot.length === 0) return persistence.current;
    const records = storedMessages.current;
    const fingerprint = JSON.stringify(snapshot.map((message) => [message.id, messageFingerprint(toStored(message, records.get(String(message.id))))]));
    if (fingerprint === persistedContext.current || fingerprint === queuedContext.current) return persistence.current;
    queuedContext.current = fingerprint;
    const session = conversationSession.current;
    persistence.current = persistence.current.catch(() => {}).then(async () => {
      if (session !== conversationSession.current) return;
      let id = convIdRef.current;
      if (id == null) {
        // 带着「问 AI」的上下文卡发出的第一条：记下对话从哪来（会话栏、本对话详情标来源）
        const source = newConversationSource.current;
        id = await api.createConversation({ model: chatCtx?.model ?? null, ...(source ? { source } : {}) });
        newConversationSource.current = null;
        if (session !== conversationSession.current) return;
        convIdRef.current = id;
        setConvId(id);
        writeLastConversation(id);
      }
      const pending = snapshot.filter((message) => {
        if (String(message.id).startsWith("sum_")) return false;
        return needsSave(message, records.get(String(message.id)));
      });
      // 「模型上下文」的原文（说明、工具目录）：这次要存的回答的清单引用了、内存里有、这个对话还没存过的，先存进 ai_context_texts。
      // 写失败（或老后端没有这个命令）不挡后面保存消息，代价是界面上那一段写「原文没有留下」
      const written = writtenTexts.current.get(id) ?? new Set<string>();
      const texts = new Map<string, ContextText>();
      for (const message of pending) {
        const manifest: unknown = message?.role === "assistant" ? message?.metadata?.context : undefined;
        if (!isContextManifest(manifest)) continue;
        for (const hash of storedTextHashes(manifest)) {
          if (written.has(hash) || texts.has(hash)) continue;
          const text = contextTexts.get(hash);
          if (text) texts.set(hash, text);
        }
      }
      if (texts.size > 0) {
        if ((await api.saveContextTexts(id, [...texts.values()])) === "saved") {
          for (const hash of texts.keys()) written.add(hash);
          writtenTexts.current.set(id, written);
        }
        // 这里不因为切换了对话就停下：消息照常存进 id 这个对话（和存原文之前一样，切换只影响后面更新界面的那几步）。
        // 在这里 return 会让「回答刚完就点新对话」的这一轮消息没存上
      }
      if (pending.length > 0) {
        const saved = await invoke<StoredMessage[]>("save_messages", {
          conversationId: id,
          messages: pending.map((message) => toStored(message, records.get(String(message.id)))),
        });
        const inserted = new Set<number>();
        saved.forEach((row, index) => {
          const key = String(pending[index].id);
          if (!records.has(key)) inserted.add(row.id);
          records.set(key, row);
        });
        if (session !== conversationSession.current) return;
        setHistoryMessages((current) => mergeSavedRows(current, saved, inserted, (message) => databaseMessageId(message, records)));
      }
      const context = snapshot.map((message) => toStored(message, records.get(String(message.id))));
      context.forEach((row, index) => records.set(String(snapshot[index].id), row));
      await invoke("save_conversation_context", { conversationId: id, messages: context });
      if (session !== conversationSession.current) return;
      persistedContext.current = fingerprint;
      void reloadConvs();
    }).catch((reason) => {
      if (session === conversationSession.current) {
        queuedContext.current = "";
        reportError("保存对话失败：{e}", reason);
      }
      throw reason;
    });
    return persistence.current;
  }, [chatCtx?.model, reloadConvs, reportError, contextTexts]);

  // 流式结束后增量保存历史，并单独保存模型上下文。
  useEffect(() => {
    if (!busy && !loadingConversation) void persistMessages(messages).catch(() => {});
  }, [busy, messages, loadingConversation, persistMessages]);

  // 工具调用独立留痕；放在 effect 中，避免 React 重渲染时产生副作用或重复记录。
  useEffect(() => {
    if (convId == null) return;
    for (const message of messages as any[]) {
      if (String(message.id ?? "").startsWith("db_")) continue;
      for (const [index, part] of (message.parts ?? []).entries()) {
        if (typeof part.type !== "string" || !part.type.startsWith("tool-")) continue;
        if (part.state !== "output-available" && part.state !== "output-error") continue;
        const key = `${message.id}:${part.toolCallId ?? index}`;
        if (loggedTools.current.has(key)) continue;
        loggedTools.current.add(key);
        void invoke("save_tool_call", {
          conversationId: convId,
          call: {
            toolName: part.type.slice(5),
            argumentsJson: JSON.stringify(part.input ?? {}),
            resultSummary: toolSummary(part).slice(0, 500),
            durationMs: Number.isFinite(Number(part.output?.duration_ms)) ? Number(part.output.duration_ms) : null,
          },
        }).catch(() => loggedTools.current.delete(key));
      }
    }
  }, [messages, convId]);

  const [compacting, setCompacting] = useState(false);
  // CLI 跟随配置时按它现在的默认模型算上下文上限（上限来自 CLI 报告的 context window）
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const model = chatCtx && chatCtx.entry.provider.endsWith("-cli") ? resolvedCliModel(chatCtx.entry, chatCtx.model) : (chatCtx?.model ?? "");
  const usedTokens = useMemo(() => messagesTokens(messages), [messages]);
  const capTokens = useMemo(() => capForModel(model, chatCtx?.entry), [model, chatCtx?.entry, catalogRevision]);
  const tokenParts = useMemo(() => contextBreakdown(messages), [messages]);
  const conversationUsage = useMemo(() => sumConversationUsage(messages), [messages]);
  const contextPercent = Math.min(999, Math.round((usedTokens / Math.max(1, capTokens)) * 100));

  const compactNow = async () => {
    if (busy || compacting || messages.length < 4) return;
    const session = conversationSession.current;
    const id = convIdRef.current;
    setCompacting(true);
    try {
      const previous = id != null
        ? await invoke<string | null>("load_conversation_summary", { conversationId: id }).catch(() => null)
        : null;
      const result = await compactMessages(settings, messages, id, appName, previous);
      if (result && session === conversationSession.current && id === convIdRef.current) setMessages(result.messages as any);
    } finally {
      if (session === conversationSession.current) setCompacting(false);
    }
  };
  const compactNowRef = useRef(compactNow);
  compactNowRef.current = compactNow;
  const compactStable = useCallback(() => void compactNowRef.current(), []);

  // 压缩「越线即压」：空闲时超过上限 90% 就自动压缩历史（对齐安卓 preflight compaction 的意图）
  useEffect(() => {
    if (busy || compacting || messages.length < 4) return;
    if (!needsCompaction(messages, model, chatCtx?.entry)) return;
    void compactNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- compactNow 每渲染新建，按消息变化触发即可
  }, [busy, compacting, messages, model, chatCtx?.entry]);

  const resetConversation = useCallback(() => {
    conversationSession.current += 1;
    convIdRef.current = null;
    storedMessages.current = new Map();
    persistedContext.current = "";
    queuedContext.current = "";
    historyCursor.current = null;
    loadingHistoryRef.current = false;
    scrollAnchor.current = null;
    uiHistoryPrefix.current = null;
    setHistoryMessages([]);
    setLoadingHistory(false);
    setLoadingConversation(false);
    setCompacting(false);
    setConvId(null);
    setMessages([]);
    userEdit.set(null);
    loggedTools.current.clear();
    framesRef.current.clear();
    writtenTexts.current = new Map();
    newConversationSource.current = null;
    writeLastConversation(null);
  }, [setMessages, userEdit]);

  const openConversation = useCallback(
    async (id: number) => {
      await persistence.current;
      const session = ++conversationSession.current;
      convIdRef.current = id;
      setConvId(id);
      setLoadingConversation(true);
      setCompacting(false);
      setMessages([]);
      setHistoryMessages([]);
      userEdit.set(null);
      historyCursor.current = null;
      loadingHistoryRef.current = false;
      setLoadingHistory(false);
      storedMessages.current = new Map();
      persistedContext.current = "";
      queuedContext.current = "";
      uiHistoryPrefix.current = null;
      loggedTools.current.clear();
      framesRef.current.clear();
      writtenTexts.current = new Map();
      writeLastConversation(id);
      try {
        const [page, context] = await Promise.all([
          invoke<MessagePage>("load_messages", { conversationId: id }),
          invoke<StoredMessage[]>("load_conversation_context", { conversationId: id }),
        ]);
        if (session !== conversationSession.current) return;
        for (const row of [...context, ...page.messages]) storedMessages.current.set(String(toUiMessage(row).id), row);
        const modelMessages = context.map(toUiMessage);
        persistedContext.current = JSON.stringify(modelMessages.map((message) => [message.id, messageFingerprint(toStored(message, storedMessages.current.get(String(message.id))))]));
        queuedContext.current = persistedContext.current;
        historyCursor.current = page.nextBeforeId;
        const visible = page.messages.map(toUiMessage);
        setHistoryMessages(visible);
        setMessages(modelMessages);
      } catch (reason) {
        if (session === conversationSession.current) reportError("载入对话失败：{e}", reason);
      } finally {
        if (session === conversationSession.current) setLoadingConversation(false);
      }
    },
    [setMessages, reportError, userEdit],
  );

  const loadOlderMessages = useCallback(async (viewport: HTMLElement) => {
    const beforeId = historyCursor.current;
    const id = convIdRef.current;
    if (id == null || beforeId == null || loadingHistoryRef.current) return;
    const session = conversationSession.current;
    loadingHistoryRef.current = true;
    setLoadingHistory(true);
    try {
      const page = await invoke<MessagePage>("load_messages", { conversationId: id, beforeId });
      if (session !== conversationSession.current) return;
      for (const row of page.messages) storedMessages.current.set(String(toUiMessage(row).id), row);
      historyCursor.current = page.nextBeforeId;
      scrollAnchor.current = { node: viewport, height: viewport.scrollHeight, top: viewport.scrollTop };
      const older = page.messages.map(toUiMessage);
      setHistoryMessages((current) => {
        const ids = new Set(current.map((message) => databaseMessageId(message, storedMessages.current)));
        return [...older.filter((message) => !ids.has(databaseMessageId(message, storedMessages.current))), ...current];
      });
    } catch (reason) {
      if (session === conversationSession.current) reportError("载入对话失败：{e}", reason);
    } finally {
      if (session === conversationSession.current) {
        loadingHistoryRef.current = false;
        setLoadingHistory(false);
      }
    }
  }, [reportError]);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    if (!anchor) return;
    anchor.node.scrollTop = anchor.top + anchor.node.scrollHeight - anchor.height;
    scrollAnchor.current = null;
  }, [historyMessages]);

  const truncateHistory = useCallback(async (afterId: number) => {
    await persistence.current;
    const id = convIdRef.current;
    if (id == null) return;
    const session = conversationSession.current;
    await invoke("truncate_conversation_messages", { conversationId: id, afterId });
    if (session !== conversationSession.current) return;
    const records = storedMessages.current;
    for (const [key, row] of records) if (row.id > afterId) records.delete(key);
    setHistoryMessages((current) => current.filter((message) => databaseMessageId(message, records) <= afterId));
    persistedContext.current = "";
    queuedContext.current = "";
  }, []);

  const loadModelPrefix = useCallback(async (id: number, before: number, session: number) => {
    let beforeId: number | null = before;
    let prefix: any[] = [];
    while (beforeId != null) {
      const page: MessagePage = await invoke("load_messages", { conversationId: id, beforeId });
      if (session !== conversationSession.current) return null;
      for (const row of page.messages) storedMessages.current.set(String(toUiMessage(row).id), row);
      prefix = [...page.messages.map(toUiMessage), ...prefix];
      beforeId = page.nextBeforeId;
    }
    return prefix;
  }, []);

  /* ---------- 输入框范围（chip / 上下文卡），M5 解释 ---------- */
  const [chips, setChips] = useState<ScopeChip[]>([]);
  const [attachments, setAttachments] = useState<AttachedContext[]>([]);
  const resolved = useMemo(() => resolveScope(chips, attachments), [chips, attachments]);
  const scopeRef = useRef({ chips, attachments, resolved });
  scopeRef.current = { chips, attachments, resolved };
  const addChip = useCallback((input: ScopeChipInput) => {
    const chip = { ...input, id: input.id ?? localId("chip") } as ScopeChip;
    setChips((prev) => {
      if (chip.kind === "time") return [...prev.filter((item) => item.kind !== "time"), chip];
      if (chip.kind === "app") return prev.some((item) => item.kind === "app" && item.appId === chip.appId) ? prev : [...prev, chip];
      return prev.some((item) => item.kind === "segment" && item.segmentId === chip.segmentId) ? prev : [...prev, chip];
    });
  }, []);
  const clearScope = useCallback(() => {
    setChips([]);
    setAttachments([]);
  }, []);

  /** 发送：把范围 / 上下文卡变成这条用户消息里的 data part（M5 的 buildOutgoingParts），记下发送时刻，清掉本对话的草稿 */
  const sendWithContext = useCallback(async (message?: any, options?: any) => {
    const now = Date.now();
    const text =
      typeof message?.text === "string"
        ? message.text
        : ((message?.parts ?? []) as any[]).filter((part) => part?.type === "text").map((part) => part.text).join("");
    const { chips: currentChips, attachments: currentAttachments, resolved: currentResolved } = scopeRef.current;
    let extra: any[] = [];
    let consumed = false;
    try {
      const outgoing = buildOutgoingParts({ text, chips: currentChips, attachments: currentAttachments, resolved: currentResolved, now });
      extra = outgoing.parts;
      consumed = outgoing.consumed;
    } catch {
      extra = [];
    }
    const metadata = { ...(message?.metadata ?? {}), sentAt: now };
    if (convIdRef.current == null && messagesRef.current.length === 0) {
      const origin = currentAttachments[0]?.source;
      newConversationSource.current = origin ? `ask:${origin}` : null;
    }
    let next = message;
    if (message && Array.isArray(message.parts)) next = { ...message, parts: [...message.parts, ...extra], metadata };
    else if (message && typeof message.text === "string")
      next = extra.length > 0 && !message.files ? { role: "user", parts: [{ type: "text", text: message.text }, ...extra], metadata } : { ...message, metadata };
    if (consumed) clearScope();
    if (convIdRef.current == null) newChatScope.current = null;
    clearDraft(draftKey(convIdRef.current));
    setPendingSince(now);
    return chatRef.current.sendMessage(next, options);
  }, [clearScope]);

  const resendEdited = useCallback(async (uiMessageId: string, text: string) => {
    try {
      await persistence.current;
      const session = conversationSession.current;
      const current = messagesRef.current as any[];
      const index = current.findIndex((message) => String(message.id) === uiMessageId);
      const edited = current[index] ?? historyMessages.find((message) => String(message.id) === uiMessageId);
      if (!edited) return;
      const editedId = databaseMessageId(edited, storedMessages.current);
      let prefix = index >= 0 ? current.slice(0, index) : [];
      if (index < 0 && convIdRef.current != null && editedId > 0) {
        const older = await loadModelPrefix(convIdRef.current, editedId, session);
        if (!older) return;
        prefix = older;
      }
      if (editedId > 0) await truncateHistory(editedId - 1);
      if (session !== conversationSession.current) return;
      setMessages(prefix);
      // 原消息带的上下文 / 范围（data-sm-* part）跟着重发
      const keep = ((edited.parts ?? []) as any[]).filter((part) => typeof part?.type === "string" && part.type.startsWith("data-sm-"));
      setPendingSince(Date.now());
      await chatRef.current.sendMessage({ role: "user", parts: [{ type: "text", text }, ...keep], metadata: { sentAt: Date.now() } } as any);
    } catch (reason) {
      reportError("保存对话失败：{e}", reason);
    }
  }, [historyMessages, setMessages, truncateHistory, loadModelPrefix, reportError]);

  /* ---------- 布局（§11） ---------- */
  const rootRef = useRef<HTMLDivElement>(null);
  const railOverlayRef = useRef<HTMLDivElement>(null);
  const asideOverlayRef = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(() => Math.max(0, window.innerWidth - 240));
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      setContentWidth(el.clientWidth);
      setViewportWidth(window.innerWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const [railPref, setRailPrefState] = useState(() => readBool(RAIL_PREF_KEY, true));
  const [railOverlay, setRailOverlay] = useState(false);
  const [railSearchFocusSeq, setRailSearchFocusSeq] = useState(0);
  const [asideTab, setAsideTab] = useState<AsideTab | null>(null);
  const [asideView, setAsideView] = useState<AsideView>("tabs");
  const [focusSources, setFocusSources] = useState<{ messageId: string; seq: number } | null>(null);
  // 「查看这一轮的模型上下文」的请求：seq 用全页单调递增的计数（showDetails 清成 null 之后再请求也不会和消费过的重号）
  const [detailsFocus, setDetailsFocus] = useState<LayoutApi["detailsFocus"]>(null);
  const detailsFocusSeq = useRef(0);
  const geometry = computeAiLayout({ contentWidth, viewportWidth, railPref, railOverlay, asideOpen });
  const { railMode, asideMode, railCanDock } = geometry;
  useEffect(() => {
    if (railMode === "docked" && railOverlay) setRailOverlay(false);
  }, [railMode, railOverlay]);

  const setRailPref = useCallback((open: boolean) => {
    setRailPrefState(open);
    writeBool(RAIL_PREF_KEY, open);
  }, []);
  const openRailOverlay = useCallback(() => {
    setRailOverlay(true);
    setRailSearchFocusSeq((value) => value + 1);
  }, []);
  const closeRailOverlay = useCallback(() => setRailOverlay(false), []);
  const toggleRail = useCallback(() => {
    if (railCanDock) {
      setRailPref(!railPref);
      setRailOverlay(false);
      return;
    }
    if (railOverlay) setRailOverlay(false);
    else openRailOverlay();
  }, [railCanDock, railPref, railOverlay, setRailPref, openRailOverlay]);
  /**
   * Ctrl J / 中间区左上角「对话列表」（标题栏没有会话栏开关了，靠它开合）：
   * 没露出来 → 放得下就停靠回来（记成偏好「开」），放不下就盖出浮层，都聚焦搜索；露着但焦点不在会话栏里 → 聚焦搜索；
   * 焦点已经在会话栏里（连按一次）→ 收起（停靠的记成偏好「关」），焦点回输入框（不滚视口）。
   */
  const focusRailSearch = useCallback(() => {
    if (railMode === "hidden") {
      if (!railCanDock) {
        openRailOverlay();
        return;
      }
      setRailPref(true);
      // 停靠的会话栏这次提交才挂上（它只认挂上之后的序号变化）：下一帧再要它聚焦搜索框
      requestAnimationFrame(() => setRailSearchFocusSeq((value) => value + 1));
      return;
    }
    const active = document.activeElement;
    if (!(active instanceof Element && active.closest(".air-rail"))) {
      setRailSearchFocusSeq((value) => value + 1);
      return;
    }
    if (railMode === "docked") setRailPref(false);
    else setRailOverlay(false);
    requestAnimationFrame(() => rootRef.current?.querySelector<HTMLTextAreaElement>(".aui-composer-input")?.focus({ preventScroll: true }));
  }, [railMode, railCanDock, setRailPref, openRailOverlay]);
  const openAside = useCallback(
    (tab?: AsideTab) => {
      if (tab) {
        setAsideTab(tab);
        setAsideView("tabs");
      }
      onAsideOpenChange(true);
    },
    [onAsideOpenChange],
  );
  const closeAside = useCallback(() => onAsideOpenChange(false), [onAsideOpenChange]);
  const showDetails = useCallback(() => {
    // 标题栏进来的：「模型上下文」按默认选轮次，不沿用上一次页脚指定的那一轮
    setDetailsFocus(null);
    setAsideView("details");
    onAsideOpenChange(true);
  }, [onAsideOpenChange]);
  const showContext = useCallback(
    (turnId: string, opts?: { focus?: boolean; index?: number }) => {
      const index = typeof opts?.index === "number" && Number.isFinite(opts.index) ? opts.index : null;
      setDetailsFocus({ turnId, index, focus: !!opts?.focus, seq: ++detailsFocusSeq.current });
      setAsideView("details");
      onAsideOpenChange(true);
    },
    [onAsideOpenChange],
  );
  const requestFocusSources = useCallback(
    (messageId: string) => {
      setFocusSources((prev) => ({ messageId, seq: (prev?.seq ?? 0) + 1 }));
      setAsideTab("sources");
      setAsideView("tabs");
      onAsideOpenChange(true);
    },
    [onAsideOpenChange],
  );

  /* ---------- Esc 层（最后打开的先关） ---------- */
  const escapeLayers = useRef<{ id: number; close: () => void }[]>([]);
  const escapeSeq = useRef(0);
  const registerEscapeLayer = useCallback((close: () => void) => {
    const id = ++escapeSeq.current;
    escapeLayers.current.push({ id, close });
    return () => {
      escapeLayers.current = escapeLayers.current.filter((layer) => layer.id !== id);
    };
  }, []);
  const closeTopLayer = useCallback(() => {
    const top = escapeLayers.current[escapeLayers.current.length - 1];
    if (!top) return false;
    top.close();
    return true;
  }, []);
  useEffect(() => (railMode === "overlay" ? registerEscapeLayer(() => setRailOverlay(false)) : undefined), [railMode, registerEscapeLayer]);
  useEffect(() => (asideMode === "overlay" ? registerEscapeLayer(() => onAsideOpenChange(false)) : undefined), [asideMode, registerEscapeLayer, onAsideOpenChange]);
  // 浮层：点中间区里浮层外面的地方就关（标题栏、侧栏、弹层 portal 不算「外面」）
  useEffect(() => {
    if (railMode !== "overlay" && asideMode !== "overlay") return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target || !rootRef.current?.contains(target)) return;
      if (railMode === "overlay" && !railOverlayRef.current?.contains(target)) setRailOverlay(false);
      if (asideMode === "overlay" && !asideOverlayRef.current?.contains(target)) onAsideOpenChange(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [railMode, asideMode, onAsideOpenChange]);

  /* ---------- 会话动作 ---------- */
  // 首次恢复完草稿之前不存：StrictMode 的模拟卸载、恢复中途切走都不能拿空输入框覆盖掉已存的草稿
  const draftReady = useRef(false);
  const saveCurrentDraft = useCallback(() => {
    const composer = runtimeRef.current?.thread.composer;
    if (!composer || !draftReady.current) return;
    setDraft(draftKey(convIdRef.current), { text: composer.getState().text });
  }, []);
  const restoreDraft = useCallback((id: number | null) => {
    runtimeRef.current?.thread.composer.setText(getDraft(draftKey(id))?.text ?? "");
    draftReady.current = true;
  }, []);

  /**
   * 还没发出的新对话里的范围 chip / 上下文卡（「问 AI」带来的卡片）：切去别的对话时记下，
   * 从会话栏「新对话 · 草稿 · 来自时间线」回来时连同草稿文字一起恢复（草稿文字在 drafts.ts，卡片只在内存里）
   */
  const newChatScope = useRef<{ chips: ScopeChip[]; attachments: AttachedContext[] } | null>(null);

  /** 切对话 / 开新对话：先掐流、存好当前对话和草稿，再切过去并恢复那边的草稿 */
  const switchConversation = useCallback(
    async (target: number | null, opts?: { keepScope?: boolean }) => {
      await chatRef.current.stop().catch(() => {});
      await persistMessages().catch(() => {});
      saveCurrentDraft();
      if (convIdRef.current == null && messagesRef.current.length === 0) {
        // 带着卡片走（「改为加到当前对话」）时新对话里就不再留它们
        const { chips: currentChips, attachments: currentAttachments } = scopeRef.current;
        newChatScope.current =
          !opts?.keepScope && (currentChips.length > 0 || currentAttachments.length > 0) ? { chips: currentChips, attachments: currentAttachments } : null;
      }
      if (!opts?.keepScope) clearScope();
      setRailOverlay(false);
      if (target == null) resetConversation();
      else await openConversation(target);
      restoreDraft(target);
      if (target == null && !opts?.keepScope && newChatScope.current) {
        setChips(newChatScope.current.chips);
        setAttachments(newChatScope.current.attachments);
      }
    },
    [persistMessages, saveCurrentDraft, clearScope, resetConversation, openConversation, restoreDraft],
  );
  /** 新对话（Ctrl N、会话栏搜索框右边的按钮）：总是从首页顶上看起，焦点进输入框但不让聚焦去滚视口（已经在新对话里时也一样） */
  const newChat = useCallback(async () => {
    await switchConversation(null);
    requestAnimationFrame(() => {
      const root = rootRef.current;
      root?.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]')?.scrollTo({ top: 0, behavior: "instant" });
      root?.querySelector<HTMLTextAreaElement>(".aui-composer-input")?.focus({ preventScroll: true });
    });
  }, [switchConversation]);
  const selectConversation = useCallback(
    async (id: number, opts?: { keepScope?: boolean }) => {
      if (id === convIdRef.current) {
        setRailOverlay(false);
        return;
      }
      await switchConversation(id, opts);
    },
    [switchConversation],
  );

  const conversationList = useMemo(() => {
    const seen = new Set<number>();
    const base = conversationSearch.trim() ? convs : [...pinnedConvs, ...convs];
    return base.filter((item) => {
      if (seen.has(item.id) || hiddenIds.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }, [convs, pinnedConvs, conversationSearch, hiddenIds]);
  const conversationListRef = useRef(conversationList);
  conversationListRef.current = conversationList;
  const activeConv = conversationList.find((c) => c.id === convId) ?? convs.find((c) => c.id === convId) ?? null;

  const renameConversation = useCallback(
    async (id: number, title: string) => {
      const patch = (list: ConversationSummary[]) => list.map((item) => (item.id === id ? { ...item, title } : item));
      setConvs(patch);
      setPinnedConvs(patch);
      await api.renameConversation(id, title).catch((reason) => reportError("保存对话失败：{e}", reason));
      void reloadConvs();
    },
    [reloadConvs, reportError],
  );

  const setPinned = useCallback(
    async (id: number, pinned: boolean) => {
      const row = conversationListRef.current.find((item) => item.id === id);
      const apply = (value: boolean) => {
        setConvs((list) => list.map((item) => (item.id === id ? { ...item, pinned: value } : item)));
        setPinnedConvs((list) =>
          value
            ? list.some((item) => item.id === id) || !row
              ? list.map((item) => (item.id === id ? { ...item, pinned: true } : item))
              : [...list, { ...row, pinned: true }]
            : list.filter((item) => item.id !== id),
        );
      };
      apply(pinned);
      const ok = await api.setConversationPinned(id, pinned).catch(() => false);
      if (!ok) apply(!pinned);
      else void reloadConvs();
    },
    [reloadConvs],
  );

  /** 软删除 + 10 秒撤销；之后（或离开页面时）真正删除 */
  const pendingDeletes = useRef(new Map<number, { timer: number; finalize: () => void }>());
  const removeConversation = useCallback(
    async (id: number) => {
      const row = conversationListRef.current.find((item) => item.id === id);
      const unhide = () =>
        setHiddenIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      setHiddenIds((prev) => new Set(prev).add(id));
      if (id === convIdRef.current) await switchConversation(null);
      let mode: "soft" | "unsupported";
      try {
        mode = await api.softDeleteConversation(id);
      } catch (reason) {
        unhide();
        reportError("保存对话失败：{e}", reason);
        return;
      }
      const finalize = () => {
        pendingDeletes.current.delete(id);
        clearDraft(draftKey(id));
        const done = mode === "soft" ? api.purgeDeletedConversations([id]) : api.deleteConversationNow(id);
        void done.catch(() => {}).finally(() => {
          setConvs((list) => list.filter((item) => item.id !== id));
          setPinnedConvs((list) => list.filter((item) => item.id !== id));
          unhide();
        });
      };
      const timer = window.setTimeout(finalize, 10_000);
      pendingDeletes.current.set(id, { timer, finalize });
      showToast({
        id: `delete-${id}`,
        text: tf("已删除「{title}」", { title: row?.title || t("新对话") }),
        durationMs: 10_000,
        action: {
          label: t("撤销"),
          run: () => {
            window.clearTimeout(timer);
            pendingDeletes.current.delete(id);
            void (mode === "soft" ? api.undoDeleteConversation(id).catch(() => false) : Promise.resolve(true)).then(() => {
              unhide();
              void reloadConvs();
            });
          },
        },
      });
    },
    [switchConversation, reportError, showToast, reloadConvs],
  );
  useEffect(() => {
    const pending = pendingDeletes.current;
    return () => {
      for (const item of [...pending.values()]) {
        window.clearTimeout(item.timer);
        item.finalize();
      }
    };
  }, []);

  const visibleMessages = useMemo(() => {
    const records = storedMessages.current;
    const live = new Map<number, any>();
    for (const message of messages as any[]) {
      const id = databaseMessageId(message, records);
      if (id > 0) live.set(id, message);
    }
    const visibleIds = new Set(historyMessages.map((message) => databaseMessageId(message, records)));
    let lastVisibleId = 0;
    for (const id of visibleIds) lastVisibleId = Math.max(lastVisibleId, id);
    return [
      ...historyMessages.map((message) => live.get(databaseMessageId(message, records)) ?? message),
      ...(messages as any[]).filter((message) => {
        if (String(message.id).startsWith("sum_")) return false;
        const id = databaseMessageId(message, records);
        return id === 0 || (id > lastVisibleId && !visibleIds.has(id));
      }),
    ];
  }, [messages, historyMessages]);
  const visibleMessagesRef = useRef(visibleMessages);
  visibleMessagesRef.current = visibleMessages;

  const exportConversation = useCallback(async (id: number): Promise<ExportOutcome> => {
    try {
      const result = await api.exportConversation(id);
      if (result.status === "saved") return { status: "saved", path: result.path };
      if (result.status === "canceled") return { status: "canceled" };
      // 老后端：前端拼 Markdown 走下载
      const title = conversationListRef.current.find((item) => item.id === id)?.title || t("新对话");
      let list: any[] = visibleMessagesRef.current;
      if (id !== convIdRef.current) {
        let beforeId: number | null | undefined;
        list = [];
        do {
          const page: MessagePage = await invoke("load_messages", { conversationId: id, ...(beforeId != null ? { beforeId } : {}) });
          list = [...page.messages.map(toUiMessage), ...list];
          beforeId = page.nextBeforeId;
        } while (beforeId != null);
      }
      downloadText(`${safeFileName(title)}.md`, conversationMarkdown(title, list));
      return { status: "saved" };
    } catch (reason) {
      return { status: "failed", error: chatErrorText(String((reason as any)?.message ?? reason)) };
    }
  }, []);

  // 启动时恢复最近一次会话（对齐安卓的 chat_active_cid 语义）
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    (async () => {
      void api.purgeDeletedConversations().catch(() => {});
      const page = await reloadConvs();
      // 带着「问 AI」进来的：留在那个新对话里，不再切回上次的对话
      if (handledAsk.current > 0) {
        restoreDraft(null);
        return;
      }
      const list = page?.items ?? [];
      const lastId = readLastConversation();
      let target = list.find((c) => c.id === lastId);
      if (!target && lastId > 0) {
        const saved = await api.listConversations({ conversationId: lastId }).catch(() => null);
        target = saved?.items[0];
        if (target) setConvs((current) => (current.some((item) => item.id === target!.id) ? current : [...current, target!]));
      }
      target ??= list[0];
      if (!target) {
        restoreDraft(null);
        return;
      }
      await openConversation(target.id);
      restoreDraft(target.id);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时恢复一次
  }, [setMessages]);

  // 离开 AI 页（切到别的页面，含 Ctrl K 去时间线搜索）前把输入框草稿按对话存下来
  useEffect(() => () => saveCurrentDraft(), [saveCurrentDraft]);

  /* ---------- 问 AI：别的页面带着上下文过来 → 新对话 + 上下文卡 ---------- */
  const handledAsk = useRef(0);
  useEffect(() => {
    if (!askAiRequest || handledAsk.current === askAiRequest.seq) return;
    handledAsk.current = askAiRequest.seq;
    const { ctx } = askAiRequest;
    void (async () => {
      const from = convIdRef.current;
      const fresh = from == null && messagesRef.current.length === 0;
      if (!fresh) await switchConversation(null);
      // 新的「问 AI」替换掉新对话里原来的草稿和卡片（草稿下面 setDraft 覆盖）
      clearScope();
      newChatScope.current = null;
      setAttachments([{ ...ctx, id: localId("ctx"), fromConversationId: from }]);
      setDraft(draftKey(null), { text: ctx.prompt ?? "", origin: ctx.source });
      runtimeRef.current?.thread.composer.setText(ctx.prompt ?? "");
      onAskAiConsumed?.();
      // 新对话的输入框就在问候下面：聚焦不滚视口（否则首页会被滚到中间）
      requestAnimationFrame(() => rootRef.current?.querySelector<HTMLTextAreaElement>(".aui-composer-input")?.focus({ preventScroll: true }));
    })();
  }, [askAiRequest, switchConversation, clearScope, onAskAiConsumed]);

  /* ---------- 面包屑第三级（§3.2）：会话栏不可见时显示当前对话标题 ---------- */
  const crumbTitle = railMode !== "docked" ? activeConv?.title || t("新对话") : null;
  useEffect(() => {
    onCrumb?.(crumbTitle);
  }, [crumbTitle, lang, onCrumb]);
  useEffect(() => () => onCrumb?.(null), [onCrumb]);

  // 会话列表接给 assistant-ui 的 threadList 适配器（切换 / 新建 / 重命名 / 删除都回落到上面的动作）
  const threadListAdapter = useMemo<ExternalStoreThreadListAdapter>(
    () => ({
      threadId: convId != null ? String(convId) : undefined,
      threads: conversationList.map((c) => ({
        id: String(c.id),
        status: "regular" as const,
        title: c.title || undefined,
        custom: { updatedAt: c.updatedAt, pinned: !!c.pinned, source: c.source ?? null },
      })),
      onSwitchToNewThread: () => newChat(),
      onSwitchToThread: (id) => selectConversation(Number(id)),
      onRename: (id, title) => void renameConversation(Number(id), title),
      onDelete: (id) => void removeConversation(Number(id)),
    }),
    [convId, conversationList, newChat, selectConversation, renameConversation, removeConversation],
  );

  const setUiMessages = useCallback((next: any[] | ((current: any[]) => any[])) => {
    if (typeof next === "function") {
      setMessages(next);
      return;
    }
    const current = messagesRef.current as any[];
    const indices = new Map(current.map((message, index) => [String(message.id), index]));
    const shared = next.findIndex((candidate) => indices.has(String(candidate.id)));
    if (shared >= 0) {
      const index = indices.get(String(next[shared].id))!;
      uiHistoryPrefix.current = null;
      setMessages([...current.slice(0, index), ...next.slice(shared)]);
    } else {
      uiHistoryPrefix.current = next[0] ? databaseMessageId(next[0], storedMessages.current) || null : null;
      setMessages(next);
    }
  }, [setMessages]);

  const regenerate = useCallback(async (options?: Parameters<typeof chat.regenerate>[0]) => {
    try {
      await persistence.current;
      const session = conversationSession.current;
      const beforeId = uiHistoryPrefix.current;
      uiHistoryPrefix.current = null;
      if (beforeId != null && convIdRef.current != null) {
        const prefix = await loadModelPrefix(convIdRef.current, beforeId, session);
        if (!prefix) return;
        setMessages([...prefix, ...messagesRef.current]);
      }
      const parent = [...messagesRef.current].reverse().find((message) => databaseMessageId(message, storedMessages.current) > 0);
      await truncateHistory(parent ? databaseMessageId(parent, storedMessages.current) : 0);
      if (session === conversationSession.current) {
        setPendingSince(Date.now());
        return await chatRef.current.regenerate(options);
      }
    } catch (reason) {
      reportError("保存对话失败：{e}", reason);
    }
  }, [loadModelPrefix, setMessages, truncateHistory, reportError]);

  // 跟进建议：每轮跑完后从最后一条回答里取（M4 的 extractFollowUps）；结果在 useAuiState(s => s.thread.suggestions)
  const suggestionAdapter = useMemo(
    () => ({ generate: async ({ messages: threadMessages }: { messages: readonly unknown[] }) => extractFollowUps(threadMessages) }),
    [],
  );

  const runtime = useAISDKRuntime({
    ...chat,
    messages: visibleMessages,
    setMessages: setUiMessages,
    sendMessage: sendWithContext,
    regenerate,
  } as any, {
    adapters: {
      attachments: smAttachmentAdapter,
      threadList: threadListAdapter,
      suggestion: suggestionAdapter as any,
    },
  });
  runtimeRef.current = runtime;

  /* ---------- 快捷键（§10；只在 AI 页挂着时生效） ---------- */
  const jumpAnswer = useCallback((direction: 1 | -1) => {
    const root = rootRef.current;
    if (!root) return;
    const answers = [...root.querySelectorAll<HTMLElement>('.ai-main [data-slot="aui_assistant-message-root"]')];
    if (answers.length === 0) return;
    const active = document.activeElement;
    let index = answers.findIndex((el) => el === active || (active != null && el.contains(active)));
    if (index < 0) {
      const viewport = root.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]');
      const top = viewport?.getBoundingClientRect().top ?? 0;
      const firstVisible = answers.findIndex((el) => el.getBoundingClientRect().bottom > top + 8);
      index = firstVisible < 0 ? answers.length : direction > 0 ? firstVisible - 1 : firstVisible;
    }
    const target = answers[Math.min(answers.length - 1, Math.max(0, index + direction))];
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  /** 键盘帮助弹层（§10 / A.9）：焦点不在输入框里时按 ? */
  const [keysOpen, setKeysOpen] = useState(false);
  const closeKeys = useCallback(() => setKeysOpen(false), []);
  const toggleKeys = useCallback(() => setKeysOpen((open) => !open), []);
  const keyActions = useRef({ newChat, focusRailSearch, openAside, jumpAnswer, closeTopLayer, toggleKeys });
  keyActions.current = { newChat, focusRailSearch, openAside, jumpAnswer, closeTopLayer, toggleKeys };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      // 查看器等模态开着时主区是 inert 的：快捷键不该作用到它后面的 AI 页
      if (rootRef.current?.closest("[inert]")) return;
      // 套件浮层（下拉 / 弹层 / 对话框、看大图）开着：Esc 归浮层栈收起最上面那层，快捷键也不作用到它后面的页面。
      // 浮层栈的 document 监听器先注册（ui/layers.ts 载入时就挂上），一般轮不到这里；这条兜住监听顺序变化的情况
      if (layerStack.size() > 0) return;
      const actions = keyActions.current;
      const mod = event.ctrlKey || event.metaKey;
      if (event.key === "Escape") {
        if (actions.closeTopLayer()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && event.code === "KeyN") {
        event.preventDefault();
        void actions.newChat();
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && event.code === "KeyJ") {
        event.preventDefault();
        actions.focusRailSearch();
        return;
      }
      if (event.altKey && !mod && !event.shiftKey && (event.code === "Digit1" || event.code === "Digit2")) {
        event.preventDefault();
        // Alt 1 = 来源；Alt 2 =「记得的事」（P1），P0 不做事；编号固定
        if (event.code === "Digit1") actions.openAside("sources");
        return;
      }
      if (mod && event.shiftKey && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown") && !isEditableTarget(event.target)) {
        event.preventDefault();
        actions.jumpAnswer(event.key === "ArrowUp" ? -1 : 1);
        return;
      }
      if (event.key === "?" && !mod && !event.altKey && !isEditableTarget(event.target)) {
        event.preventDefault();
        actions.toggleKeys();
      }
    };
    // document 冒泡阶段：在 React 的处理之后、App 在 window 上的处理之前
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  /** 模块注册的输入框 keydown 前置处理（M5 的 / @ 菜单等），后注册的先调 */
  const composerKeyHandlers = useRef<ComposerKeyHandler[]>([]);
  const registerComposerKeyHandler = useCallback((fn: ComposerKeyHandler) => {
    composerKeyHandlers.current = [...composerKeyHandlers.current, fn];
    return () => {
      composerKeyHandlers.current = composerKeyHandlers.current.filter((item) => item !== fn);
    };
  }, []);

  /** 输入框自己的键：先交给模块；Esc 不走 App 的「文本框失焦」（运行中 assistant-ui 已经停掉了，否则关最上层的浮层）；空输入框按 ↑ 编辑上一条 */
  const onComposerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!event.nativeEvent.isComposing) {
      for (const handler of [...composerKeyHandlers.current].reverse()) {
        let handled = false;
        try {
          handled = handler(event);
        } catch {
          handled = false;
        }
        if (handled) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
    }
    if (event.key === "Escape") {
      // 还有套件浮层开着：不拦，交给浮层栈（document 上）收起最上面那层
      if (layerStack.size() > 0) return;
      event.stopPropagation();
      if (!event.nativeEvent.defaultPrevented) closeTopLayer();
      return;
    }
    if (
      event.key === "ArrowUp" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.currentTarget.value &&
      !busyRef.current
    ) {
      const detail: { handled?: boolean } = {};
      window.dispatchEvent(new CustomEvent(EDIT_LAST_EVENT, { detail }));
      if (detail.handled) event.preventDefault();
    }
  }, [closeTopLayer]);

  /* ---------- 交给模块的两个 context ---------- */
  const fallbackMeta = useMemo<ChatMessageMeta>(
    () => ({
      providerId: chatCtx?.entry.id,
      providerName: chatCtx?.entry.name,
      providerType: chatCtx?.entry.provider,
      model: modelLabelFor(chatCtx?.entry, chatCtx?.model ?? ""),
    }),
    [chatCtx],
  );
  const resendEditedRef = useRef(resendEdited);
  resendEditedRef.current = resendEdited;
  const resendEditedStable = useCallback((id: string, text: string) => void resendEditedRef.current(id, text), []);
  const retry = useCallback(() => {
    clearError();
    void regenerate();
  }, [clearError, regenerate]);
  const stop = useCallback(() => chatRef.current.stop().catch(() => {}), []);

  /**
   * 「模型上下文」的数据接口（ai/contextManifest.ts ModelContextApi）：
   * - loadTexts：先查组件级的原文缓存（这次会话里抓到的、可能还没落库），再按当前对话读库（api.loadContextTexts，读到的也进缓存）；
   * - previewNext：「下一轮（预计）」（spec §3.5 / F20）：在 chat.messages 末尾接一条空的用户消息（带上输入框里现在选的范围），
   *   过和真实发送同一套的改写后按现在的设置量；正在回答、正在压缩时不算；算的过程中切了对话或对话变了，结果作废（stale）。
   *   同一个引用只算一次。
   * 引用只在会影响结果的输入变了时才换：对话、messages、设置、integrations、输入框的范围、回答 / 压缩的状态
   */
  const modelContext = useMemo<ModelContextApi>(() => {
    let preview: Promise<ContextPreviewResult> | null = null;
    const computePreview = async (): Promise<ContextPreviewResult> => {
      if (busyRef.current || compacting) return { status: "busy" };
      const settings = settingsRef.current;
      const init = contextInit(settings);
      if (!init || !isContextConfigured(settings, "chat")) return { status: "no-model" };
      const session = conversationSession.current;
      const base = messagesRef.current as any[];
      const now = Date.now();
      // 输入框里现在已经选的范围 / 上下文卡跟着这条空消息走（injectQueryContext 会把它算进去，F20a）
      let extra: any[] = [];
      try {
        const scope = scopeRef.current;
        extra = buildOutgoingParts({ text: "", chips: scope.chips, attachments: scope.attachments, resolved: scope.resolved, now }).parts;
      } catch {
        extra = [];
      }
      const draft = { id: "ctx_preview_next", role: "user", parts: [{ type: "text", text: "" }, ...extra], metadata: { sentAt: now } };
      // CLI 报过的窗口、实测过的 code mode：借这段对话最近一轮的（同一个服务、同一个模型）
      const chat = resolveContext(settings, "chat");
      const facts = previousCliFacts(base, init.cliKind, { providerId: chat?.entry.id, model: modelLabelFor(chat?.entry, chat?.model ?? "") });
      const previewInit = {
        ...init,
        ...(facts?.windowTokens ? { windowTokens: facts.windowTokens, windowSource: "cli" as const } : {}),
        deferred: !!init.deferred || !!facts?.deferred,
      };
      try {
        const result = await previewChatContext(settings, {
          appName,
          skills: integrations.skills,
          mcpServers: integrations.mcpServers,
          messages: prepareForModel([...base, draft], modelTransformsRef.current),
          init: previewInit,
          previousCliExtra: previousCliExtra(base, init.cliKind),
          now,
        });
        if (session !== conversationSession.current || busyRef.current || messagesRef.current !== base) return { status: "stale" };
        if (!result) return { status: "no-model" };
        for (const text of result.texts) contextTexts.set(text);
        return { status: "ready", preview: result };
      } catch {
        // 不把原因、原文带出来（F25）
        return { status: "failed" };
      }
    };
    return {
      loadTexts: async (hashes) => {
        const out = new Map<string, ContextText>();
        const missing: string[] = [];
        for (const hash of new Set(hashes)) {
          const hit = contextTexts.get(hash);
          if (hit) out.set(hash, hit);
          else missing.push(hash);
        }
        const id = convIdRef.current;
        if (missing.length > 0 && id != null) {
          for (const row of await api.loadContextTexts(id, missing)) {
            contextTexts.set(row);
            out.set(row.hash, row);
          }
        }
        return out;
      },
      previewNext: () => (preview ??= computePreview()),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 设置经 settingsRef、对话经 messagesRef / conversationSession 读最新值；列出的是「结果会变」的输入
  }, [messages, convId, settingsKey, chatVision, chatCliVision, integrations, appName, chips, attachments, busy, compacting, catalogRevision, contextTexts]);

  const chatValue = useMemo<AiChatValue>(
    () => ({
      messages,
      visibleMessages,
      status,
      busy,
      error,
      clearError,
      stop,
      retry,
      pendingSince,
      compacting,
      canCompact: !busy && !compacting && messages.length >= 4,
      compactNow: compactStable,
      usedTokens,
      capTokens,
      contextPercent,
      tokenParts,
      conversationUsage,
      fallbackMeta,
      loadingHistory,
      resendEdited: (id, text) => void resendEdited(id, text),
      previewImage: setGeneratedPreview,
      modelContext,
    }),
    [messages, visibleMessages, status, busy, error, clearError, stop, retry, pendingSince, compacting, compactStable, usedTokens, capTokens, contextPercent, tokenParts, conversationUsage, fallbackMeta, loadingHistory, resendEdited, modelContext],
  );

  const conversationsApi = useMemo<ConversationsApi>(
    () => ({
      activeId: convId,
      active: activeConv,
      list: conversationList,
      loading: loadingConvs,
      hasMore: hasMoreConvs,
      query: conversationSearch,
      setQuery: setConversationSearch,
      loadMore: () => void loadMoreConvs(),
      reload: async () => {
        await reloadConvs();
      },
      newChat,
      select: selectConversation,
      rename: renameConversation,
      setPinned,
      remove: removeConversation,
      exportConversation,
      loadingConversation,
    }),
    [convId, activeConv, conversationList, loadingConvs, hasMoreConvs, conversationSearch, setConversationSearch, loadMoreConvs, reloadConvs, newChat, selectConversation, renameConversation, setPinned, removeConversation, exportConversation, loadingConversation],
  );

  const layoutApi = useMemo<LayoutApi>(
    () => ({
      contentWidth,
      viewportWidth,
      railWidth: geometry.railWidth,
      asideWidth: geometry.asideWidth,
      railPref,
      railCanDock,
      railMode,
      toggleRail,
      openRailOverlay,
      closeRailOverlay,
      railSearchFocusSeq,
      focusRailSearch,
      asideOpen,
      asideMode,
      openAside,
      closeAside,
      toggleAside: () => onAsideOpenChange(!asideOpen),
      asideTab,
      setAsideTab: (tab) => {
        setAsideTab(tab);
        setAsideView("tabs");
      },
      asideView,
      showDetails,
      showContext,
      detailsFocus,
      backToTabs: () => setAsideView("tabs"),
      requestFocusSources,
      focusSources,
      centerView: "chat",
    }),
    [contentWidth, viewportWidth, geometry.railWidth, geometry.asideWidth, railPref, railCanDock, railMode, toggleRail, openRailOverlay, closeRailOverlay, railSearchFocusSeq, focusRailSearch, asideOpen, asideMode, openAside, closeAside, onAsideOpenChange, asideTab, asideView, showDetails, showContext, detailsFocus, requestFocusSources, focusSources],
  );

  /**
   * 把焦点放回输入框，但不让浏览器自己滚视口：空态时输入框就在问候下面（聚焦触发的滚动会把首页滚到中间、问候被挡住），
   * 有消息时输入框吸底一直可见。只有输入框确实在视口外时才最小幅度地滚它进来。
   */
  const focusComposer = useCallback(() => {
    const input = rootRef.current?.querySelector<HTMLTextAreaElement>(".aui-composer-input");
    if (!input) return;
    input.focus({ preventScroll: true });
    const viewport = input.closest<HTMLElement>('[data-slot="aui_thread-viewport"]');
    if (!viewport) return;
    const box = viewport.getBoundingClientRect();
    const at = input.getBoundingClientRect();
    if (at.top < box.top || at.bottom > box.bottom) input.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, []);
  const composerApi = useMemo<ComposerApi>(
    () => ({
      getText: () => runtimeRef.current?.thread.composer.getState().text ?? "",
      setText: (text) => runtimeRef.current?.thread.composer.setText(text),
      insertText: (text) => {
        const composer = runtimeRef.current?.thread.composer;
        if (!composer) return;
        const current = composer.getState().text;
        composer.setText(current ? `${current}${/\s$/.test(current) ? "" : " "}${text}` : text);
      },
      focus: focusComposer,
      send: (text) => {
        const thread = runtimeRef.current?.thread;
        if (!thread) return;
        if (text != null) thread.append(text);
        else thread.composer.send();
      },
      insertTemplate: ({ text, chips: presetChips }) => {
        runtimeRef.current?.thread.composer.setText(text);
        presetChips?.forEach(addChip);
        focusComposer();
      },
    }),
    [addChip, focusComposer],
  );

  const scopeApi = useMemo<ScopeApi>(
    () => ({
      chips,
      attachments,
      setChips,
      addChip,
      removeChip: (id) => setChips((prev) => prev.filter((chip) => chip.id !== id)),
      addAttachment: (ctx, opts) =>
        setAttachments((prev) => [...prev, { ...ctx, id: localId("ctx"), fromConversationId: opts?.fromConversationId ?? convIdRef.current }]),
      removeAttachment: (id) => {
        const rest = scopeRef.current.attachments.filter((item) => item.id !== id);
        setAttachments(rest);
        // 新对话里拿掉了最后一张上下文卡：会话栏不再写「草稿 · 来自时间线」
        if (rest.length === 0 && convIdRef.current == null && getDraft(draftKey(null))?.origin) {
          setDraft(draftKey(null), { text: runtimeRef.current?.thread.composer.getState().text ?? "", origin: null });
        }
      },
      clear: clearScope,
      resolved,
    }),
    [chips, attachments, addChip, clearScope, resolved],
  );

  const registerModelTransform = useCallback((fn: ModelTransform) => {
    modelTransformsRef.current = [...modelTransformsRef.current, fn];
    return () => {
      modelTransformsRef.current = modelTransformsRef.current.filter((item) => item !== fn);
    };
  }, []);

  const modelInfo = useMemo<ModelInfo>(() => {
    const isCli = chatCtx ? protocolOf(chatCtx.entry) === "cli" : false;
    return {
      context: chatCtx,
      vision: chatVision,
      isCli,
      // 「它能替你做的事」按当前模型实际能用的工具写（CLI 和 API 模型同一套工具，只差要在界面上确认的那些）
      capabilities: chatToolCapabilities(settings, { isCli, kind: chatCtx && isCodex(chatCtx.entry) ? "codex" : "claude" }),
      label: modelLabelFor(chatCtx?.entry, chatCtx?.model ?? ""),
    };
  }, [chatCtx, chatVision, settings]);

  const toastApi = useMemo(() => ({ show: showToast, dismiss: dismissToast }), [showToast, dismissToast]);
  const evidenceApi = useMemo(
    () => ({ getFrame, framesVersion: framesTick, collectFrames, hover: hoverStore }),
    [getFrame, framesTick, collectFrames, hoverStore],
  );

  const pageValue = useMemo<AiPageValue>(
    () => ({
      settings,
      integrations,
      reloadIntegrations: onIntegrationsChanged,
      model: modelInfo,
      appName,
      icons,
      requestIcons,
      recording,
      nav,
      conversations: conversationsApi,
      layout: layoutApi,
      composer: composerApi,
      scope: scopeApi,
      toast: toastApi,
      evidence: evidenceApi,
      registerModelTransform,
      registerEscapeLayer,
      registerComposerKeyHandler,
      resendEdited: resendEditedStable,
      userEdit,
    }),
    [resendEditedStable, userEdit, settings, integrations, onIntegrationsChanged, modelInfo, appName, icons, requestIcons, recording, nav, conversationsApi, layoutApi, composerApi, scopeApi, toastApi, evidenceApi, registerModelTransform, registerEscapeLayer, registerComposerKeyHandler],
  );

  const titlebarSlot = useStore(titlebarSlotStore);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AiPageContext.Provider value={pageValue}>
        <AiChatContext.Provider value={chatValue}>
          <SmAuiEvents onError={(text) => showToast({ text, kind: "error" })} />
          <AiToolUIs />
          <AiAsideAutoOpen />
          <div
            ref={rootRef}
            className="ai-page"
            data-rail={railMode}
            data-aside={asideMode}
            style={{ ["--ai-rail-w" as string]: `${geometry.railWidth}px`, ["--ai-aside-w" as string]: `${geometry.asideWidth}px` }}
          >
            {railMode === "docked" && <RailHolder mode="docked" onFocusLost={focusComposer} />}
            <section
              className="ai-main"
              aria-busy={loadingConversation || loadingHistory}
              onScrollCapture={(event) => {
                const node = event.target;
                if (node instanceof HTMLElement && node.dataset.slot === "aui_thread-viewport" && node.scrollTop <= 0) {
                  void loadOlderMessages(node);
                }
              }}
            >
              {/* 会话栏没露出来（太窄只能当浮层 / 给停靠的右栏让位 / Ctrl J 收起了）：左上角留一个看得见的入口 */}
              {railMode === "hidden" && <RailReopenButton />}
              {loadingConversation ? (
                <div role="status" className="ai-loading">
                  {t("正在载入对话…")}
                </div>
              ) : (
                <Thread components={AI_THREAD_COMPONENTS} onComposerKeyDown={onComposerKeyDown} />
              )}
              <KeyboardHelp open={keysOpen} onClose={closeKeys} />
            </section>
            {asideMode === "docked" && (
              <div className="ai-aside-dock">
                <AiAside />
              </div>
            )}
            {railMode === "overlay" && <RailHolder mode="overlay" onFocusLost={focusComposer} boxRef={railOverlayRef} />}
            {asideMode === "overlay" && (
              <div className="ai-aside-overlay" ref={asideOverlayRef}>
                <AiAside />
              </div>
            )}
            <ToastStack toasts={toasts} onDismiss={dismissToast} />
          </div>
          {titlebarSlot && createPortal(<TitlebarControls />, titlebarSlot)}
          {/* 看生成图大图：套件 Lightbox（模态 <dialog>：Esc / 点遮罩 / 关闭按钮都关，焦点还回点开它的缩略图） */}
          <Lightbox
            open={generatedPreview != null}
            onClose={() => setGeneratedPreview(null)}
            src={
              generatedPreview == null
                ? ""
                : generatedPreview.startsWith("data:") || generatedPreview.startsWith("http") || generatedPreview.startsWith("screenmemo-media:")
                  ? generatedPreview
                  : convertFileSrc(generatedPreview)
            }
            alt={t("AI 生成图片预览")}
            className="ai-generated-preview"
          />
        </AiChatContext.Provider>
      </AiPageContext.Provider>
    </AssistantRuntimeProvider>
  );
}

export type AiProps = {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons?: (ids: string[]) => void;
  /** 查看器：list = 本回答引用的全部截图（← → 切换）；highlight = OCR 高亮词 */
  openViewer: (frame: FrameRow, list?: FrameRow[], opts?: { highlight?: string }) => void;
  /** 去动态页并定位到这一段 */
  openSegment: (day: string, segmentId: number) => void;
  /** 去时间线的某个时刻（appId 给了就按应用筛选） */
  locateInTimeline: (time: number, appId?: string | null) => void;
  /** 跳到设置 → AI 的某个锚点（App 负责切页面） */
  onOpenSettings?: (anchor?: string) => void;
  /** 右栏开合（App 按「AI 页 × 宽 / 窄」记偏好；Ctrl Alt B 也在 App 里） */
  asideOpen: boolean;
  onAsideOpenChange: (open: boolean) => void;
  /** 从别的页面点「问 AI」带来的上下文（seq 只增）；处理完调 onAskAiConsumed */
  askAiRequest?: { ctx: AskAiContext; seq: number } | null;
  onAskAiConsumed?: () => void;
  /** 面包屑第三级（会话栏不可见时的当前对话标题；null = 不显示） */
  onCrumb?: (title: string | null) => void;
  /** 正在录制（S1 活动条「现在」竖线） */
  recording?: boolean;
};

export default function Ai({
  appName,
  icons,
  requestIcons,
  openViewer,
  openSegment,
  locateInTimeline,
  onOpenSettings,
  asideOpen,
  onAsideOpenChange,
  askAiRequest = null,
  onAskAiConsumed,
  onCrumb,
  recording,
}: AiProps) {
  const settings = useAiSettings();
  const [integrations, setIntegrations] = useState<AiIntegrations>({ skills: [], mcpServers: [] });
  const [catalogRevision, setCatalogRevision] = useState(0);
  // 进页面时对话还不能用：停在首次设置，直到用户点「开始对话」（编辑框里保存时不自动跳走）
  const [editing, setEditing] = useState<boolean | null>(() => {
    const s = getAiSettingsSnapshot();
    return s ? !isContextConfigured(s, "chat") : null;
  });
  useEffect(() => {
    if (settings && editing === null) setEditing(!isContextConfigured(settings, "chat"));
  }, [settings, editing]);

  const reloadIntegrations = useCallback(async () => {
    setIntegrations(await loadAiIntegrations());
  }, []);

  useEffect(() => {
    void reloadIntegrations();
    // models.dev 目录到了以后：给有模型、缺单价的用途补上估算单价（一次）
    void loadModelsDevCatalog().then(() => {
      setCatalogRevision((value) => value + 1);
      void fillMissingPrices();
    });
  }, [reloadIntegrations]);

  const nav = useMemo<AiNav>(
    () => ({
      openViewer,
      openSegment,
      locateInTimeline,
      openSettings: (anchor) => onOpenSettings?.(anchor),
      manageModels: () => onOpenSettings?.("set-b-ai-services"),
      fixService: (id) => {
        requestEditService(id, "key");
        onOpenSettings?.("set-b-ai-services");
      },
    }),
    [openViewer, openSegment, locateInTimeline, onOpenSettings],
  );

  if (!settings || editing === null) return null;

  if (editing || !isContextConfigured(settings, "chat")) {
    return (
      <AiSetupView
        settings={settings}
        integrations={integrations}
        onReloadIntegrations={reloadIntegrations}
        onDone={() => setEditing(false)}
      />
    );
  }

  return (
    <MemoChat
      settings={settings}
      integrations={integrations}
      appName={appName}
      icons={icons}
      requestIcons={requestIcons}
      nav={nav}
      recording={recording}
      onIntegrationsChanged={reloadIntegrations}
      catalogRevision={catalogRevision}
      asideOpen={asideOpen}
      onAsideOpenChange={onAsideOpenChange}
      askAiRequest={askAiRequest}
      onAskAiConsumed={onAskAiConsumed}
      onCrumb={onCrumb}
    />
  );
}

// 设置变化时整体重挂载（useChat 的 transport 在实例创建时捕获）
const MemoChat = memo(function MemoChat(props: ChatViewProps) {
  return <ChatView {...props} />;
});
