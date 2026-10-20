/**
 * AI 助手：基于屏幕记忆的对话问答 + 多提供商管理。
 *
 * 提供商模型对齐安卓端 ai_providers / ai_contexts：可配置多个命名提供商，
 * 「对话」「动态归纳」「图片生成」三个用途各自绑定提供商与模型。
 * 对话经 Vercel AI SDK 的 DirectChatTransport 纯前端跑工具循环。
 */
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FC } from "react";
import { Checkbox } from "@/components/motion/checkbox";
import { Button } from "../ui/Button";
import { convertFileSrc, invoke } from "../platform";
import { useChat } from "@ai-sdk/react";
import { DirectChatTransport } from "ai";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import type { FrameRow } from "../types";
import { FrameThumbnail } from "../ui/FrameThumbnail";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { buildChatAgent } from "../ai/agent";
import { fetchModels, sortModels } from "../ai/models";
import { compactMessages, estimateTokens, messagesTokens, capForModel, needsCompaction } from "../ai/budget";
import { Chart, parseChart, renderAppMarkers } from "../ai/render";
import { Combo, Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { detectCliAgents, verifyCliAgent, type CliAgentInfo } from "../ai/cliModel";
import { applyPricing, normalizeSdkUsage, recordAiUsage, type AiUsage } from "../ai/usage";
// beUI（beui.dev）—— 原样搬进来的 shadcn registry 源码，一行没改。
// 布局尺度按 assistant-ui 的 base demo：正文栏 44rem、消息间距 24px、
// composer 是一张 24px 圆角卡片并吸在滚动容器底部（空态时整块垂直居中）。
import { TodoList, type TodoItem, type TodoItemStatus } from "@/components/agents/todo-list";
import { AgentProgress } from "@/components/agents/loading-states/agent-progress";
import { ImageGeneration } from "@/components/agents/image-generation";
import { CodeBlock } from "@/components/agents/code-block";
import type { AgentCodeLanguage } from "@/components/agents/agent-code";
import { Citations, type CitationItem } from "@/components/agents/citations";
import { Drawer } from "@/components/motion/drawer";
import { MorphingModal } from "@/components/motion/morphing-modal";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/motion/popover";
// —— assistant-ui：对话界面层（Thread/ThreadList 等 elements 源码在 components/assistant-ui/ 下）——
import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  getExternalStoreMessages,
  MessagePrimitive,
  useAuiEvent,
  useAuiState,
  useMessagePartText,
  type AttachmentAdapter,
  type CompleteAttachment,
  type ExternalStoreThreadListAdapter,
  type PendingAttachment,
  type ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import { Pencil } from "lucide-react";
import { Thread, type ThreadComponents } from "@/components/assistant-ui/elements/thread.aui";
import { UserMessageAttachments } from "@/components/assistant-ui/elements/attachment.aui";
import { File as AuiFile } from "@/components/assistant-ui/elements/file";
import { Image as AuiImage } from "@/components/assistant-ui/elements/image";
import { ThreadListItems, ThreadListNew, ThreadListRoot, ThreadListSearch } from "@/components/assistant-ui/elements/thread-list.aui";
import { ToolFallback } from "@/components/assistant-ui/elements/tool-fallback.aui";
import { ContextBreakdown } from "@/components/assistant-ui/elements/context-breakdown";
import {
  Select as BeSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/motion/select";
import {
  EFFORT_OPTIONS,
  PROVIDER_PRESETS,
  emptySettings,
  entryReady,
  isCliProviderType,
  isContextConfigured,
  presetOf,
  resolveContext,
  type AiSettings,
  type ContextSel,
  type ProviderEntry,
} from "../ai/provider";
import {
  loadAiIntegrations,
  type AiIntegrations,
  type AiSkillMetadata,
  type McpServerConfig,
} from "../ai/integrations";
import { loadModelsDevCatalog, peekModelCatalog } from "../ai/catalog";

const saveSettings = (s: AiSettings) => invoke("save_ai_settings", { settings: s }).catch(() => {});

type Conversation = { id: number; title: string; model: string | null; updatedAt: number; messageCount: number };
type StoredMessage = { id: number; role: string; content: string; partsJson: string | null; createdAt: number };
type MessagePage = { messages: StoredMessage[]; hasMore: boolean; nextBeforeId: number | null };
type ConversationCursor = { updatedAt: number; id: number };
type ConversationPage = { items: Conversation[]; hasMore: boolean; nextCursor: ConversationCursor | null };
type ChatMessageMeta = {
  providerId?: string;
  providerName?: string;
  providerType?: string;
  model?: string;
  startedAt?: number;
  finishedAt?: number;
  finishReason?: string;
  usage?: AiUsage;
};

/** 落库：正文用于重放，工具活动等结构化片段原样存 parts_json */
function toStored(m: any, stored?: StoredMessage): StoredMessage {
  const text = (m.parts ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");
  const others = (m.parts ?? []).filter((p: any) => p.type !== "text");
  if (m.metadata) others.push({ type: "data-sm-message-meta", data: m.metadata });
  if (String(m.id).startsWith("sum_")) others.push({ type: "data-sm-context-id", data: m.id });
  return {
    id: stored?.id ?? Number(String(m.id).match(/^db_(\d+)$/)?.[1] ?? 0),
    role: m.role,
    content: text,
    partsJson: others.length > 0 ? JSON.stringify(others) : null,
    createdAt: stored?.createdAt ?? Date.now(),
  };
}

/** 从库里还原成 useChat 的消息结构 */
function toUiMessage(r: StoredMessage): any {
  let extra: any[] = [];
  try {
    extra = r.partsJson ? JSON.parse(r.partsJson) : [];
  } catch {
    extra = [];
  }
  const metaPart = extra.find((p: any) => p?.type === "data-sm-message-meta");
  const contextId = extra.find((p: any) => p?.type === "data-sm-context-id");
  extra = extra.filter((p: any) => p?.type !== "data-sm-message-meta" && p?.type !== "data-sm-context-id");
  return {
    id: typeof contextId?.data === "string" ? contextId.data : `db_${r.id}`,
    role: r.role,
    parts: [...(r.content ? [{ type: "text", text: r.content }] : []), ...extra],
    ...(metaPart?.data ? { metadata: metaPart.data } : {}),
  };
}

const messageFingerprint = (message: StoredMessage) =>
  JSON.stringify([message.role, message.content, message.partsJson]);

const databaseMessageId = (message: any, records: Map<string, StoredMessage>) =>
  records.get(String(message.id))?.id ?? Number(String(message.id).match(/^db_(\d+)$/)?.[1] ?? 0);

/* ---------------- 模型选择（按提供商拉取列表，可手动输入） ---------------- */

/**
 * 拉当前提供商的模型列表。原本只长在 ModelSelect 里，现在 composer 的模型下拉
 * （beUI PromptInput 的 Select）也要同一份，抽出来共用，避免两处各拉一次。
 */
export function useProviderModels(entry: ProviderEntry | null) {
  const [models, setModels] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(false);

  useEffect(() => {
    setModels(null);
    setErr(false);
    if (!entry || !entryReady(entry)) return;
    // 本地 CLI 没有 /models 接口：用预设别名当建议，留空则用 CLI 默认模型
    if (isCliProviderType(entry.provider)) {
      setModels(presetOf(entry.provider).models);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      fetchModels(entry)
        .then((ids) => !cancelled && setModels(sortModels(ids)))
        .catch(() => !cancelled && setErr(true))
        .finally(() => !cancelled && setLoading(false));
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry?.id, entry?.apiKey, entry?.baseUrl, entry?.provider]);

  return { models, loading, err };
}

export function ModelSelect({
  entry,
  value,
  onChange,
  placeholder,
}: {
  entry: ProviderEntry | null;
  value: string;
  onChange: (m: string) => void;
  placeholder?: string;
}) {
  const { models, loading, err } = useProviderModels(entry);

  return (
    <Combo
      value={value}
      onChange={onChange}
      suggestions={models ?? []}
      loading={loading}
      placeholder={err ? "拉取失败，手动填模型 ID" : (placeholder ?? "模型 ID，可直接输入")}
    />
  );
}

/* ---------------- 提供商编辑表单 ---------------- */

function ProviderForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: ProviderEntry;
  onSave: (e: ProviderEntry) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<ProviderEntry>(initial);
  const [showKey, setShowKey] = useState(false);
  const [detected, setDetected] = useState<CliAgentInfo[] | null>(null);
  const [cliErr, setCliErr] = useState<string | null>(null);
  const preset = presetOf(draft.provider);
  const isCli = isCliProviderType(draft.provider);
  const set = (patch: Partial<ProviderEntry>) => setDraft((d) => ({ ...d, ...patch }));

  // 选到 CLI 类型时自动探测本机安装
  useEffect(() => {
    if (!isCli) return;
    setCliErr(null);
    let cancelled = false;
    detectCliAgents()
      .then((list) => {
        if (cancelled) return;
        setDetected(list);
        const want = draft.provider === "claude-cli" ? "claude" : "codex";
        const hit = list.find((a) => a.kind === want);
        // 未填路径时自动填入探测结果
        if (hit && !draft.baseUrl.trim()) set({ baseUrl: hit.path, name: draft.name.trim() || hit.name });
      })
      .catch(() => !cancelled && setDetected([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.provider, isCli]);

  const checkPath = async () => {
    setCliErr(null);
    const kind = draft.provider === "claude-cli" ? "claude" : "codex";
    try {
      const info = await verifyCliAgent(kind, draft.baseUrl.trim());
      setCliErr(`✓ ${info.name} ${info.version}`);
    } catch (e) {
      setCliErr(String(e));
    }
  };

  const pickType = (id: string) => {
    const p = presetOf(id);
    setDraft((d) => ({
      ...d,
      provider: id,
      baseUrl: p.baseUrl,
      name: d.name.trim() ? d.name : p.label,
    }));
  };

  return (
    <div className="ai-form ai-provider-form">
      <label>
        <span>类型</span>
        <Select
          value={draft.provider}
          onChange={pickType}
          options={PROVIDER_PRESETS.map((p) => ({ value: p.id, label: p.label }))}
        />
      </label>
      <label>
        <span>名称</span>
        <input
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder={preset.label}
          spellCheck={false}
        />
      </label>
      {isCli ? (
        <>
          <label>
            <span>可执行文件</span>
            <input
              value={draft.baseUrl}
              onChange={(e) => set({ baseUrl: e.target.value })}
              placeholder={draft.provider === "claude-cli" ? "/usr/local/bin/claude" : "/usr/local/bin/codex"}
              spellCheck={false}
            />
          </label>
          <div className="ai-cli-hint">
            {detected == null ? (
              "正在探测本机 CLI…"
            ) : detected.length > 0 ? (
              <>
                探测到：
                {detected.map((a) => (
                  <button key={a.path} className="link-quiet" onClick={() => set({ baseUrl: a.path })}>
                    {a.name} {a.version}
                  </button>
                ))}
              </>
            ) : (
              "未探测到已安装的 CLI，可手动填写可执行文件路径"
            )}
            <button className="link-quiet" onClick={() => void checkPath()} disabled={!draft.baseUrl.trim()}>
              测试
            </button>
            {cliErr && <div className={cliErr.startsWith("✓") ? "ai-cli-ok" : "ai-fetch-err"}>{cliErr}</div>}
            <label style={{ gridColumn: "1 / -1", display: "grid", gridTemplateColumns: "110px 1fr", gap: 12, alignItems: "center" }}>
              <span>推理档位</span>
              <Select
                value={draft.effort ?? ""}
                onChange={(v) => set({ effort: v })}
                options={EFFORT_OPTIONS}
              />
            </label>
          </div>
        </>
      ) : (
        <label>
          <span>API 地址</span>
          <input
            value={draft.baseUrl}
            onChange={(e) => set({ baseUrl: e.target.value })}
            placeholder={preset.baseUrl || "https://your-gateway.example.com/v1"}
            spellCheck={false}
          />
        </label>
      )}
      {!isCli && preset.needsKey && (
        <label>
          <span>API Key</span>
          <div className="ai-key-wrap">
            <input
              type={showKey ? "text" : "password"}
              value={draft.apiKey}
              onChange={(e) => set({ apiKey: e.target.value })}
              placeholder="sk-…"
              spellCheck={false}
              autoComplete="off"
            />
            <button type="button" className="ai-eye" title={showKey ? "隐藏密钥" : "显示密钥"} onClick={() => setShowKey((v) => !v)}>
              {showKey ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                  <path d="M14.12 14.12A3 3 0 1 1 9.88 9.88M1 1l22 22" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              )}
            </button>
          </div>
        </label>
      )}
      <div className="ai-form-actions">
        <Button onClick={onCancel}>
          取消
        </Button>
        <Button variant="primary"
         
          disabled={!entryReady(draft)}
          onClick={() => onSave({ ...draft, name: draft.name.trim() || preset.label })}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

/* ---------------- 提供商管理 + 用途绑定 ---------------- */

export function AiConfigCards({
  settings,
  onChange,
}: {
  settings: AiSettings;
  onChange: (s: AiSettings) => void;
}) {
  const [editing, setEditing] = useState<ProviderEntry | null>(null);
  const [adding, setAdding] = useState(settings.providers.length === 0);
  const update = (next: AiSettings) => {
    onChange(next);
    void saveSettings(next);
  };

  const upsertProvider = (e: ProviderEntry) => {
    const exists = settings.providers.some((p) => p.id === e.id);
    const providers = exists
      ? settings.providers.map((p) => (p.id === e.id ? e : p))
      : [...settings.providers, e];
    // 首个提供商自动绑定到全部用途；模型仍由用户按用途单独选择
    const contexts = { ...settings.contexts };
    for (const ctx of ["chat", "segments", "images"] as const) {
      if (!contexts[ctx]?.providerId) contexts[ctx] = { providerId: e.id, model: contexts[ctx]?.model ?? "" };
    }
    update({ providers, contexts });
    setEditing(null);
    setAdding(false);
  };

  const removeProvider = (id: string) => {
    const providers = settings.providers.filter((p) => p.id !== id);
    const contexts = { ...settings.contexts };
    for (const ctx of Object.keys(contexts)) {
      if (contexts[ctx].providerId === id) {
        contexts[ctx] = { providerId: providers[0]?.id ?? "", model: "" };
      }
    }
    update({ providers, contexts });
  };

  return (
    <>
      <section className="card st-card">
        <div className="st-card-head">提供商</div>
        {settings.providers.map((p) =>
          editing?.id === p.id ? (
            <ProviderForm key={p.id} initial={editing} onSave={upsertProvider} onCancel={() => setEditing(null)} />
          ) : (
            <div className="st-row" key={p.id}>
              <div className="st-row-main">
                <div className="st-row-title">{p.name}</div>
                <div className="st-row-desc">
                  {presetOf(p.provider).label} · {p.baseUrl || presetOf(p.provider).baseUrl}
                </div>
              </div>
              <span style={{ display: "inline-flex", gap: 8 }}>
                {/* 本地 CLI 的路径/档位由探测决定，不开编辑入口 */}
                {!isCliProviderType(p.provider) && (
                  <Button onClick={() => setEditing(p)}>
                    编辑
                  </Button>
                )}
                <Button variant="danger" className="ap-btn-danger" onClick={() => removeProvider(p.id)}>
                  删除
                </Button>
              </span>
            </div>
          ),
        )}
        {adding ? (
          <ProviderForm
            initial={{
              id: `p${Date.now().toString(36)}`,
              name: "",
              provider: "custom",
              apiKey: "",
              baseUrl: "",
            }}
            onSave={upsertProvider}
            onCancel={() => setAdding(false)}
          />
        ) : (
          <div className="st-row">
            <Button onClick={() => setAdding(true)}>
              + 添加提供商
            </Button>
          </div>
        )}
      </section>

    </>
  );
}

function ManagerView({
  settings,
  integrations,
  onChange,
  onReloadIntegrations,
  onDone,
}: {
  settings: AiSettings;
  integrations: AiIntegrations;
  onChange: (s: AiSettings) => void;
  onReloadIntegrations: () => Promise<void>;
  onDone?: () => void;
}) {
  return (
    <div className="st-page">
      <h1 className="st-title">AI 助手设置</h1>
      <p className="ph-desc" style={{ marginBottom: 18 }}>
        提供商、用途模型、Skills 与外部 MCP 工具均在这里管理。密钥和 MCP 请求头只保存在本机。
      </p>
      <AiConfigCards settings={settings} onChange={onChange} />
      <AiIntegrationsPanel integrations={integrations} onReload={onReloadIntegrations} />
      {onDone && (
        <div className="ai-form-actions">
          <Button variant="primary" disabled={!isContextConfigured(settings, "chat")} onClick={onDone}>
            完成
          </Button>
        </div>
      )}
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

const SKILL_TEMPLATE = `---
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
      setNotice("Skill 已保存，下一轮对话即可调用。 ");
    });

  const setSkillEnabled = (skill: AiSkillMetadata, enabled: boolean) =>
    void run(`skill-toggle:${skill.name}`, async () => {
      await invoke("set_ai_skill_enabled", { name: skill.name, enabled });
      await onReload();
    });

  const deleteSkill = (skill: AiSkillMetadata) => {
    if (!window.confirm(`删除 Skill「${skill.name}」？`)) return;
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
        throw new Error("请求头必须是 JSON 对象，例如 {\"Authorization\":\"Bearer TOKEN\"}");
      }
      const saved = await invoke<McpServerConfig>("save_mcp_client_server", {
        server: { ...mcpDraft, name: mcpDraft.name.trim(), url: mcpDraft.url.trim(), headers },
      });
      await onReload();
      setMcpDraft(null);
      setNotice(`MCP「${saved.name}」已保存；同步后选择要开放给 AI 的工具。`);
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
      if (!result.ok) throw new Error(result.error || "MCP 同步失败");
      setNotice(`已从「${server.name}」同步 ${result.count} 个工具。`);
    });

  const setMcpToolEnabled = (dynamicName: string, enabled: boolean) =>
    void run(`mcp-tool:${dynamicName}`, async () => {
      await invoke("set_mcp_client_tool_enabled", { dynamicName, enabled });
      await onReload();
    });

  const deleteMcp = (server: McpServerConfig) => {
    if (!window.confirm(`删除 MCP 服务「${server.name}」？`)) return;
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
            打开目录
          </button>
        </div>
        <p className="st-note">每个 Skill 是一个含 YAML frontmatter 的 SKILL.md；启用后，AI 会按需读取完整说明与引用文件。</p>
        {integrations.skills.length === 0 && !skillDraft && (
          <div className="ai-integration-empty">尚未安装 Skill。可直接粘贴 SKILL.md，或在本机 Skills 目录中创建子目录。</div>
        )}
        {integrations.skills.map((skill) => (
          <div className="st-row ai-integration-row" key={skill.name}>
            <div className="st-row-main">
              <div className="st-row-title">
                <span className={`st-dot${skill.enabled ? " on" : ""}`} />
                {skill.name}
              </div>
              <div className="st-row-desc">{skill.description} · {skill.files.length} 个文件</div>
            </div>
            <Switch
              size="sm"
              title={skill.enabled ? "停用 Skill" : "启用 Skill"}
              checked={skill.enabled}
              disabled={busyKey != null}
              onChange={(next) => setSkillEnabled(skill, next)}
            />
            <Button type="button" disabled={busyKey != null} onClick={() => editSkill(skill)}>
              编辑
            </Button>
            <Button variant="danger" className="ap-btn-danger" type="button" disabled={busyKey != null} onClick={() => deleteSkill(skill)}>
              删除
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
                取消
              </Button>
              <Button variant="primary" type="button" disabled={busyKey != null || !skillDraft.trim()} onClick={saveSkill}>
                {busyKey === "skill-save" ? "保存中…" : "保存 Skill"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => setSkillDraft(SKILL_TEMPLATE)}>
              + 添加 Skill
            </Button>
          </div>
        )}
      </section>

      <section className="card st-card ai-integration-card">
        <div className="st-card-head">外部 MCP</div>
        <p className="st-note">支持 MCP Streamable HTTP。同步服务的 tools/list 后，可逐个决定哪些工具能由 AI 调用。</p>
        {integrations.mcpServers.length === 0 && !mcpDraft && (
          <div className="ai-integration-empty">尚未配置 MCP 服务。</div>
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
                        ? `${server.tools.length} 个工具，已启用 ${enabledTools} 个 · ${new Date(server.lastSyncedAt).toLocaleString()}`
                        : "尚未同步工具"}
                  </div>
                </div>
                <Switch
                  size="sm"
                  title={server.enabled ? "停用服务" : "启用服务"}
                  checked={server.enabled}
                  disabled={busyKey != null}
                  onChange={(next) => saveServerEnabled(server, next)}
                />
                <Button type="button" disabled={busyKey != null} onClick={() => syncMcp(server)}>
                  {syncing ? "同步中…" : "同步"}
                </Button>
                <Button type="button" disabled={busyKey != null} onClick={() => startMcpEdit(server)}>
                  编辑
                </Button>
                <Button variant="danger" className="ap-btn-danger" type="button" disabled={busyKey != null} onClick={() => deleteMcp(server)}>
                  删除
                </Button>
              </div>
              {server.tools.length > 0 && (
                <details className="ai-mcp-tools">
                  <summary>工具权限（{enabledTools}/{server.tools.length}）</summary>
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
              <span>名称</span>
              <input value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.currentTarget.value })} placeholder="本地工具服务" />
            </label>
            <label>
              <span>传输</span>
              <Select
                value={mcpDraft.transport}
                onChange={(transport) => setMcpDraft({ ...mcpDraft, transport: transport as McpServerConfig["transport"] })}
                options={[
                  { value: "streamable_http", label: "Streamable HTTP" },
                  { value: "sse", label: "Legacy SSE" },
                ]}
              />
            </label>
            <label>
              <span>URL</span>
              <input value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.currentTarget.value })} placeholder="http://127.0.0.1:PORT/mcp" spellCheck={false} />
            </label>
            <label>
              <span>请求头 JSON</span>
              <textarea className="ai-mcp-headers" value={headersDraft} onChange={(event) => setHeadersDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <Button type="button" disabled={busyKey != null} onClick={() => setMcpDraft(null)}>
                取消
              </Button>
              <Button variant="primary"
               
                type="button"
                disabled={busyKey != null || !mcpDraft.name.trim() || !mcpDraft.url.trim()}
                onClick={saveMcp}
              >
                {busyKey === "mcp-save" ? "保存中…" : "保存 MCP"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <Button type="button" onClick={() => startMcpEdit()}>
              + 添加 MCP 服务
            </Button>
          </div>
        )}
      </section>
      {error && <div className="st-error ai-integration-message">{error}</div>}
      {notice && <div className="ai-integration-notice">{notice}</div>}
    </>
  );
}

/* ---------------- 消息渲染 ---------------- */

/** beUI CodeBlock 只认这几种语言，其余一律按纯文本上色。 */
function toAgentLanguage(hint: string): AgentCodeLanguage {
  const key = hint.toLowerCase();
  if (key === "json" || key === "jsonc") return "json";
  if (key === "diff" || key === "patch") return "diff";
  if (key === "bash" || key === "sh" || key === "shell" || key === "zsh") return "bash";
  if (key === "tsx" || key === "jsx") return "tsx";
  if (key === "ts" || key === "typescript" || key === "js" || key === "javascript") return "typescript";
  return "text";
}

const AI_MARKDOWN_COMPONENTS = {
  // CodeBlock 自带 <pre>，这里把 Markdown 默认的那层 <pre> 拆掉，否则会套两层滚动容器
  pre: ({ children }: any) => <>{children}</>,
  code: ({ className, children, ...props }: any) => {
    const fence = /language-(\w+)/.exec(className || "");
    if (!fence) {
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    }
    return (
      <CodeBlock
        code={String(children).replace(/\n$/, "")}
        language={toAgentLanguage(fence[1])}
        filename={fence[1]}
        maxHeight={320}
        wrap
      />
    );
  },
};

function TextWithEvidence({
  text,
  frames,
  icons,
  onOpen,
}: {
  text: string;
  frames: Map<number, FrameRow>;
  icons: Record<string, string>;
  onOpen: (f: FrameRow) => void;
}) {
  const normalizeMath = (value: string) =>
    value
      .replace(/\\\[([\s\S]*?)\\\]/g, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
      .replace(/\\\((.+?)\\\)/g, (_, body: string) => `$${body.trim()}$`);
  // chart-v1 代码块先抽出来单独渲染，其余按 Markdown 走
  const blocks = useMemo(() => text.split(/```chart-v1\s*([\s\S]*?)```/g), [text]);
  // 两组 memo 必须在条件返回之前执行：流式正文从普通 Markdown 变成完整 chart fence 时，
  // React 的 Hook 数量仍保持一致，避免中途出现 “Rendered fewer hooks”。
  const parts = useMemo(
    () => text.split(/(\[frame:\s*[\d\s,]+\]|【frame:\s*[\d\s,]+】|(?:^|(?<=[\s，。；：)])）?)#\d{1,7}\b)/g),
    [text],
  );
  if (blocks.length > 1) {
    return (
      <>
        {blocks.map((b, i) =>
          i % 2 === 1 ? (
            (() => {
              const spec = parseChart(b);
              return spec ? <Chart spec={spec} key={i} /> : null;
            })()
          ) : b ? (
            <TextWithEvidence key={i} text={b} frames={frames} icons={icons} onOpen={onOpen} />
          ) : null,
        )}
      </>
    );
  }
  // 容忍模型写出的各种变体：[frame: 12] / [frame:12,15] / 【frame: 12】/ 裸的 #12
  return (
    <>
      {parts.map((seg, i) => {
        const m =
          seg.match(/^\[frame:\s*([\d\s,]+)\]$/) ??
          seg.match(/^【frame:\s*([\d\s,]+)】$/) ??
          seg.match(/^#(\d{1,7})$/);
        if (!m) {
          // 标记之间往往夹着「一个空格」这样的纯空白段。它们本身不带信息，
          // 但会被渲染成块级 .ai-md，把相邻的截图缩略图各挤到一行。直接跳过。
          if (!seg.trim()) return null;
          return seg ? (
            <div className="ai-md" key={i}>
              {/(\[app:\s*[^\]]+\])/.test(seg) ? (
                <p>{renderAppMarkers(seg, icons)}</p>
              ) : (
                <ReactMarkdown
                  remarkPlugins={[remarkGfm, remarkMath]}
                  rehypePlugins={[rehypeKatex]}
                  components={AI_MARKDOWN_COMPONENTS}
                >
                  {normalizeMath(seg)}
                </ReactMarkdown>
              )}
            </div>
          ) : null;
        }
        const ids = m[1]
          .split(",")
          .map((s) => Number(s.trim()))
          .filter(Number.isFinite);
        return (
          <span className="ai-evidence" key={i}>
            {ids.map((id) => {
              const f = frames.get(id);
              return f ? (
                <button className="ai-evidence-chip" key={id} title={`查看帧 #${id}`} onClick={() => onOpen(f)}>
                  <FrameThumbnail frame={f} maxDim={256} />
                </button>
              ) : null;
            })}
          </span>
        );
      })}
    </>
  );
}

const TOOL_LABELS: Record<string, string> = {
  search_memory: "检索记忆",
  list_time_range: "查看时间段",
  search_segments: "搜索动态",
  get_segment_result: "读取事件详情",
  get_segment_samples: "获取事件样本",
  search_screenshots_ocr: "搜索 OCR",
  search_ai_image_meta: "搜索图片描述",
  get_images: "查看图片",
  get_frame_text: "细读帧",
  generate_image: "生成图片",
  update_todos: "更新计划",
  delegate_subagents: "并行子代理",
  use_skill: "读取 Skill",
  list_mcp_servers: "查看 MCP 服务",
  preview_mcp_config_import: "预览 MCP 配置",
  configure_mcp_server: "配置 MCP 服务",
  sync_mcp_server: "同步 MCP 工具",
  set_mcp_tool_options: "更新 MCP 工具",
  current_time: "看了下时间",
};
const toolLabel = (name: string) =>
  TOOL_LABELS[name] ??
  (name.startsWith("mcp__") ? `MCP · ${name.split("__").slice(-1)[0] || name}` : name);

function toolSummary(part: any): string {
  const input = part.input ?? {};
  const output = part.output ?? {};
  if (part.state === "output-error") return part.errorText || "执行失败";
  if (output.error) return `错误：${output.error}`;
  const name = typeof part.type === "string" ? part.type.slice(5) : "";
  switch (name) {
    case "search_memory":
    case "search_screenshots_ocr":
    case "search_ai_image_meta":
    case "search_segments": {
      const shown = output.count;
      const total = output.total_count;
      const query = input.query?.trim();
      return `${query ? `「${query}」 · ` : ""}${shown != null ? `返回 ${shown} 条` : ""}${total != null && total !== shown ? `（共 ${total} 条）` : ""}`;
    }
    case "list_time_range":
      return `${input.start_local ?? "…"} → ${input.end_local ?? "…"}${output.total_count != null ? ` · ${output.total_count} 帧` : ""}`;
    case "get_segment_result":
      return input.segment_id ? `事件 #${input.segment_id}` : "";
    case "get_segment_samples":
      return `事件 #${input.segment_id ?? "?"}${output.count != null ? ` · ${output.count} 帧` : ""}`;
    case "get_images":
      return output.count != null ? `已加载 ${output.count} 张` : `${input.ids?.length ?? 0} 张`;
    case "get_frame_text":
      return `${(input.ids ?? []).map((i: number) => `#${i}`).join(" ")}${output.count != null ? ` · ${output.count} 帧` : ""}`;
    case "generate_image":
      return output.count != null ? `已生成 ${output.count} 张` : `${input.count ?? 1} 张`;
    case "update_todos":
      return `${output.count ?? input.items?.length ?? 0} 项`;
    case "delegate_subagents":
      return output.count != null
        ? `${output.count} 个子代理${output.ok === false ? " · 部分失败" : ""}`
        : `${input.tasks?.length ?? 0} 个任务`;
    case "use_skill":
      return output.name || input.name || "";
    case "list_mcp_servers":
      return output.count != null ? `${output.count} 个服务` : "";
    case "configure_mcp_server":
      return `${input.action ?? "更新"}${output.tools_changed ? " · 下轮生效" : ""}`;
    case "sync_mcp_server":
      return output.count != null ? `同步 ${output.count} 个工具` : input.name || input.id || "";
    case "set_mcp_tool_options":
      return `${input.enabled ? "启用" : "停用"} ${input.dynamic_name ?? ""}`;
    case "current_time":
      return output.now_local ?? "";
    default:
      if (name.startsWith("mcp__")) return output.ok === false ? `MCP 错误：${output.error ?? "调用失败"}` : "外部 MCP 调用完成";
      return output.count != null ? `${output.count} 条` : "";
  }
}

const compactNumber = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

type ContextBreakdown = {
  user: number;
  assistant: number;
  reasoning: number;
  tools: number;
};

function contextBreakdown(messages: any[]): ContextBreakdown {
  const out: ContextBreakdown = { user: 0, assistant: 0, reasoning: 0, tools: 0 };
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type === "text") {
        out[message.role === "user" ? "user" : "assistant"] += estimateTokens(String(part.text ?? ""));
      } else if (part.type === "reasoning") {
        out.reasoning += estimateTokens(String(part.text ?? ""));
      } else if (typeof part.type === "string" && part.type.startsWith("tool-")) {
        // 图片数据本身由工具路径/引用表示，不把 data URL 算进上下文估值。
        const safe = JSON.stringify({ input: part.input ?? null, output: part.output ?? null }).replace(
          /data:[^;]+;base64,[A-Za-z0-9+/=]+/g,
          "[image-data]",
        );
        out.tools += estimateTokens(safe);
      }
    }
  }
  return out;
}

function sumConversationUsage(messages: any[]): AiUsage {
  const sum: Required<Omit<AiUsage, "costKind">> = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  let hasCost = false;
  let reported = true;
  for (const message of messages) {
    const usage = (message.metadata as ChatMessageMeta | undefined)?.usage;
    if (!usage) continue;
    sum.inputTokens += usage.inputTokens ?? 0;
    sum.outputTokens += usage.outputTokens ?? 0;
    sum.reasoningTokens += usage.reasoningTokens ?? 0;
    sum.cacheReadTokens += usage.cacheReadTokens ?? 0;
    sum.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
    sum.totalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    if (usage.costUsd != null) {
      hasCost = true;
      sum.costUsd += usage.costUsd;
      if (usage.costKind !== "reported") reported = false;
    }
  }
  return {
    ...sum,
    ...(hasCost ? { costUsd: sum.costUsd, costKind: reported ? "reported" : "estimated" } : { costUsd: undefined }),
  };
}
const compactDuration = (ms: number) =>
  ms < 1_000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1_000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;
const jsonPreview = (value: unknown, max = 4_000) => {
  try {
    const text = JSON.stringify(value, null, 2);
    return text.length > max ? `${text.slice(0, max)}\n…` : text;
  } catch {
    return String(value ?? "");
  }
};

/** 工具里的 todo 状态用下划线（update_todos 的约定），beUI 的 TodoList 用连字符。 */
function toTodoItem(item: any, index: number): TodoItem {
  const raw = String(item?.status ?? "pending");
  const status: TodoItemStatus =
    raw === "completed" ? "completed" : raw === "in_progress" || raw === "in-progress" ? "in-progress" : raw === "cancelled" ? "cancelled" : "pending";
  return { id: String(item?.id ?? index), title: item?.text ?? item?.title ?? "", status };
}

function GeneratedImagesFromParts({ parts, active, onPreview }: { parts: any[]; active: boolean; onPreview: (path: string) => void }) {
  const images = parts
    .filter((part) => part.type === "tool-generate_image")
    .flatMap((part) => (Array.isArray(part.output?.images) ? part.output.images : []))
    .filter((image: any) => typeof image?.path === "string");
  const generating = active && parts.some((part) => part.type === "tool-generate_image" && part.state !== "output-available");
  if (images.length === 0 && !generating) return null;
  // beUI ImageGeneration：queued→complete 的去模糊过渡由它自己做，我们只喂状态和图。
  return (
    <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
      {images.map((image: any, i: number) => (
        <button key={image.path ?? i} type="button" className="cursor-zoom-in text-left" onClick={() => onPreview(image.path)}>
          <ImageGeneration status="complete" size="fluid" label={`AI 生成图片 ${i + 1}`} showStatus={false}>
            <img src={convertFileSrc(image.path)} alt={`AI 生成图片 ${i + 1}`} loading="lazy" />
          </ImageGeneration>
        </button>
      ))}
      {generating && images.length === 0 && (
        <ImageGeneration status="generating" size="fluid" label="正在生成图片" statusText="正在生成图片…" />
      )}
    </div>
  );
}

function MessageStats({ message, fallback }: { message: any; fallback: ChatMessageMeta }) {
  if (message.role !== "assistant") return null;
  const meta: ChatMessageMeta = { ...fallback, ...(message.metadata ?? {}) };
  const usage = meta.usage;
  const duration = meta.startedAt && meta.finishedAt ? Math.max(0, meta.finishedAt - meta.startedAt) : 0;
  const output = usage?.outputTokens ?? 0;
  const tps = duration > 0 && output > 0 ? output / (duration / 1_000) : 0;
  return (
    <div className="ai-msg-stats" title={[meta.providerName, meta.model, meta.finishReason].filter(Boolean).join(" · ")}>
      <AiProviderLogo provider={meta.providerType || meta.providerName} model={meta.model} size={14} />
      <span className="ai-msg-model">{meta.model || meta.providerName || "AI"}</span>
      {usage?.inputTokens != null && <span>↑ {compactNumber(usage.inputTokens)}</span>}
      {usage?.outputTokens != null && <span>↓ {compactNumber(usage.outputTokens)}</span>}
      {(usage?.reasoningTokens ?? 0) > 0 && <span>推理 {compactNumber(usage!.reasoningTokens!)}</span>}
      {(usage?.cacheReadTokens ?? 0) > 0 && <span>缓存 {compactNumber(usage!.cacheReadTokens!)}</span>}
      {usage?.costUsd != null && <span>{usage.costKind === "estimated" ? "约 " : ""}${usage.costUsd.toFixed(6)}</span>}
      {tps > 0 && <span>{tps.toFixed(1)} tok/s</span>}
      {duration > 0 && <span>{compactDuration(duration)}</span>}
    </div>
  );
}

function RequestLogsPanel({
  messages,
  fallback,
  onClose,
}: {
  messages: any[];
  fallback: ChatMessageMeta;
  onClose: () => void;
}) {
  const turns = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.role === "assistant")
    .reverse();
  return (
    <Drawer open onOpenChange={(next) => { if (!next) onClose(); }} side="right" ariaLabel="AI 调用日志" className="ai-log-panel">
      <section className="contents">
        <header>
          <div>
            <h2>AI 调用日志</h2>
            <p>按轮查看模型、流状态、token、耗时，以及每次工具的参数与结果。</p>
          </div>
          <button type="button" aria-label="关闭日志" onClick={onClose}>×</button>
        </header>
        <div className="ai-log-list">
          {turns.length === 0 && <div className="ai-integration-empty">当前会话还没有 AI 调用。</div>}
          {turns.map(({ message, index }, order) => {
            const storedMeta = (message.metadata ?? {}) as ChatMessageMeta;
            const meta: ChatMessageMeta = { ...fallback, ...storedMeta };
            const usage = meta.usage;
            const tools = (message.parts ?? []).filter(
              (part: any) => typeof part.type === "string" && part.type.startsWith("tool-"),
            );
            const text = (message.parts ?? [])
              .filter((part: any) => part.type === "text")
              .map((part: any) => part.text)
              .join("")
              .replace(/\s+/g, " ")
              .trim();
            const duration = meta.startedAt && meta.finishedAt ? Math.max(0, meta.finishedAt - meta.startedAt) : 0;
            return (
              <article className="ai-log-turn" key={message.id ?? index}>
                <div className="ai-log-turn-head">
                  <AiProviderLogo provider={meta.providerType || meta.providerName} model={meta.model} size={17} />
                  <strong>第 {turns.length - order} 轮</strong>
                  <span>{meta.providerName || "AI"} · {meta.model || "默认模型"}</span>
                  <time>{meta.startedAt ? new Date(meta.startedAt).toLocaleString() : "历史记录"}</time>
                </div>
                <div className="ai-log-metrics">
                  <span>
                    状态 {storedMeta.finishedAt ? storedMeta.finishReason || "完成" : storedMeta.startedAt ? "记录中" : "历史记录"}
                  </span>
                  {usage?.inputTokens != null && <span>输入 {compactNumber(usage.inputTokens)}</span>}
                  {usage?.outputTokens != null && <span>输出 {compactNumber(usage.outputTokens)}</span>}
                  {(usage?.reasoningTokens ?? 0) > 0 && <span>推理 {compactNumber(usage!.reasoningTokens!)}</span>}
                  {(usage?.cacheReadTokens ?? 0) > 0 && <span>缓存读取 {compactNumber(usage!.cacheReadTokens!)}</span>}
                  {usage?.costUsd != null && <span>{usage.costKind === "estimated" ? "估算" : "实际"} ${usage.costUsd.toFixed(6)}</span>}
                  {duration > 0 && <span>耗时 {compactDuration(duration)}</span>}
                  <span>工具 {tools.length} 次</span>
                </div>
                {text && <p className="ai-log-answer">{text.slice(0, 260)}{text.length > 260 ? "…" : ""}</p>}
                {tools.length > 0 && (
                  <div className="ai-log-tools">
                    {tools.map((part: any, toolIndex: number) => {
                      const name = part.type.slice(5);
                      const failed = part.state === "output-error" || part.output?.error;
                      return (
                        <details key={part.toolCallId ?? toolIndex}>
                          <summary>
                            <span className={failed ? "failed" : "ok"}>{failed ? "!" : "✓"}</span>
                            <strong>{toolLabel(name)}</strong>
                            <em>{toolSummary(part)}</em>
                          </summary>
                          <div className="ai-log-json">
                            <label>参数<pre>{jsonPreview(part.input ?? {})}</pre></label>
                            <label>{failed ? "错误" : "结果"}<pre>{jsonPreview(failed ? part.errorText ?? part.output?.error : part.output ?? {})}</pre></label>
                          </div>
                        </details>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>
    </Drawer>
  );
}

type ComposerImage = { id: string; filename: string; mediaType: string; url: string };

/** 安卓端会先缩放用户附件再送模型；桌面同样限制边长与体积，避免大图拖慢流与历史落库。 */
async function prepareComposerImage(file: File): Promise<ComposerImage> {
  if (!file.type.startsWith("image/")) throw new Error(`${file.name} 不是图片`);
  if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB`);
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("图片处理失败");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const keepPng = file.type === "image/png" && file.size <= 2 * 1024 * 1024 && scale === 1;
    const mediaType = keepPng ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("图片压缩失败"))), mediaType, 0.84),
    );
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error("图片读取失败"));
      reader.readAsDataURL(blob);
    });
    return { id: `${Date.now()}_${Math.random().toString(36).slice(2)}`, filename: file.name, mediaType, url };
  } finally {
    bitmap.close();
  }
}

/* ---------------- assistant-ui 桥接：页面专属渲染件 ----------------
 * Thread/Composer/ThreadList 的结构与交互全部交给 assistant-ui（elements 本地源码），
 * 这里只提供 ScreenMemo 特有的渲染：证据引用、工具汉化、用量统计、模型切换、上下文余量。
 * 组件都定义在模块级（identity 稳定），页面状态通过 SmChatContext 下发。 */

type SmChatBits = {
  frames: Map<number, FrameRow>;
  /** framesRef 是可变 Map，靠这个计数器触发引用消费方重渲染 */
  framesVersion: number;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onPreview: (src: string) => void;
  fallbackMeta: ChatMessageMeta;
  providers: ProviderEntry[];
  chatEntry: ProviderEntry | null;
  chatModel: string;
  setQuickChatContext: (patch: Partial<ContextSel>) => void;
  usedTokens: number;
  capTokens: number;
  contextPercent: number;
  tokenParts: ReturnType<typeof contextBreakdown>;
  conversationUsage: ReturnType<typeof sumConversationUsage>;
  busy: boolean;
  compacting: boolean;
  messagesCount: number;
  compactNow: () => void;
  openLogs: () => void;
  showContext: boolean;
  setShowContext: (v: boolean) => void;
  onAttachmentError: (msg: string) => void;
  /** 原地编辑确认：按原始 UIMessage id 截断此后对话，并把改好的文本直接重发 */
  resendEdited: (uiMessageId: string, text: string) => void;
};

const SmChatContext = createContext<SmChatBits | null>(null);
function useSmChat(): SmChatBits {
  const bits = useContext(SmChatContext);
  if (!bits) throw new Error("SmChatContext 未提供");
  return bits;
}

/** assistant 消息正文：沿用既有的 TextWithEvidence（[frame:id] 缩略图、chart-v1、KaTeX、[app:] 图标）。
 *  外层必须是普通块级流——用 flex-col 会把每个文本段/缩略图组各挤成一行。 */
const SmText: FC = () => {
  const { text } = useMessagePartText();
  const bits = useSmChat();
  return (
    <div className="w-full">
      <TextWithEvidence text={text} frames={bits.frames} icons={bits.icons} onOpen={bits.onOpenFrame} />
    </div>
  );
};

/** 工具卡：update_todos 渲染成任务清单，其余走 elements 的 ToolFallback（工具名汉化） */
const SmToolFallback: ToolCallMessagePartComponent = (part) => {
  if (part.toolName === "update_todos") {
    const raw = ((part.result as any)?.items ?? (part.args as any)?.items ?? []) as any[];
    if (raw.length > 0) return <TodoList items={raw.map(toTodoItem)} title="任务清单" collapseOnComplete={false} />;
  }
  return <ToolFallback {...(part as any)} toolName={toolLabel(part.toolName)} />;
};

/** assistant 消息尾注：生成图预览、网页出处、模型/耗时/用量统计（读原始 UIMessage） */
const SmAssistantExtras: FC = () => {
  const bits = useSmChat();
  const message = useAuiState((s) => s.message);
  const originals = getExternalStoreMessages<any>(message as any);
  if (!Array.isArray(originals) || originals.length === 0) return null;
  // joinStrategy 默认合并连续 assistant 消息：图片/出处聚合全部，统计取最后一条的 metadata
  const parts = originals.flatMap((m: any) => m.parts ?? []);
  const last = originals[originals.length - 1];
  const sources: CitationItem[] = parts
    .filter((p: any) => p.type === "source-url" || p.type === "source-document")
    .map((p: any, i: number) => ({
      id: String(p.sourceId ?? p.id ?? i),
      title: p.title || p.filename || p.url || "来源",
      url: typeof p.url === "string" ? p.url : undefined,
      domain: p.type === "source-document" ? (p.filename ?? "文档") : undefined,
    }));
  return (
    <div className="flex w-full flex-col gap-2">
      <GeneratedImagesFromParts parts={parts} active={false} onPreview={bits.onPreview} />
      {sources.length > 0 && <Citations citations={sources} title="网页出处" idPrefix={`src-${last.id}`} className="w-full" />}
      <MessageStats message={last} fallback={bits.fallbackMeta} />
    </div>
  );
};

/** composer 里的下拉触发器：沿用迁移前 PromptInput 的幽灵样式（logo + 名称，无边框） */
const COMPOSER_SELECT_TRIGGER =
  "h-8 w-auto max-w-52 rounded-xl border-0 bg-transparent px-2 py-0 text-xs hover:bg-muted focus-visible:ring-2";

/** composer 左下：提供商 + 模型选择（写回 contexts.chat，下一次请求生效） */
const SmComposerLeading: FC = () => {
  const bits = useSmChat();
  const { models: providerModels } = useProviderModels(bits.chatEntry);
  const entry = bits.chatEntry;
  if (!entry) return null;
  const list = providerModels ?? [];
  const current = bits.chatModel || "";
  const modelIds = current && !list.includes(current) ? [current, ...list] : list;
  return (
    <div className="flex min-w-0 items-center">
      {bits.providers.length > 1 && (
        <BeSelect value={entry.id} onValueChange={(v) => bits.setQuickChatContext({ providerId: v })}>
          <SelectTrigger className={COMPOSER_SELECT_TRIGGER}>
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="grid size-4 shrink-0 place-items-center">
                <AiProviderLogo provider={entry.provider} size={14} />
              </span>
              <span className="truncate text-muted-foreground">{entry.name}</span>
            </span>
          </SelectTrigger>
          <SelectContent className="right-auto w-52 shadow-none">
            {bits.providers.map((p) => (
              <SelectItem key={p.id} value={p.id} className="py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="grid size-5 shrink-0 place-items-center">
                    <AiProviderLogo provider={p.provider} size={16} />
                  </span>
                  <span className="min-w-0 truncate text-sm text-foreground">{p.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </BeSelect>
      )}
      {modelIds.length > 0 && (
        <BeSelect value={current} onValueChange={(m) => bits.setQuickChatContext({ model: m })}>
          <SelectTrigger className={COMPOSER_SELECT_TRIGGER}>
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="grid size-4 shrink-0 place-items-center">
                <AiProviderLogo provider={entry.provider} model={current} size={14} />
              </span>
              <span className="truncate text-muted-foreground">{current || "选择模型"}</span>
            </span>
          </SelectTrigger>
          <SelectContent className="right-auto w-52 shadow-none">
            {modelIds.map((id) => (
              <SelectItem key={id} value={id} className="py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="grid size-5 shrink-0 place-items-center">
                    <AiProviderLogo provider={entry.provider} model={id} size={14} />
                  </span>
                  <span className="min-w-0 truncate text-sm text-foreground">{id}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </BeSelect>
      )}
    </div>
  );
};

/** composer 右下（发送键旁）：上下文占用圆环，点击展开官方 context-breakdown 面板 */
const SmComposerTrailing: FC = () => {
  const bits = useSmChat();
  if (bits.messagesCount === 0) return null;
  const warn = bits.usedTokens > bits.capTokens * 0.9;
  const percent = Math.min(100, Math.max(0, bits.contextPercent));
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <Popover open={bits.showContext} onOpenChange={bits.setShowContext} side="top" align="end" panelRadius={16}>
      <PopoverTrigger>
        {/* 视觉上是 14px 的小环；点击热区留 20px */}
        <button
          type="button"
          className="grid size-5 flex-none translate-y-[4px] place-items-center rounded-full outline-none hover:bg-muted focus-visible:ring-2"
          title={`对话上下文约 ${bits.usedTokens} / ${bits.capTokens} tokens（${bits.contextPercent}%）`}
          aria-label="查看上下文占用"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" className="-rotate-90" aria-hidden="true">
            <circle cx="7" cy="7" r={radius} fill="none" stroke="var(--bg-raised)" strokeWidth="1.8" />
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              stroke={warn ? "var(--warn)" : "var(--accent-solid)"}
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - percent / 100)}
              style={{ transition: "stroke-dashoffset 0.4s ease" }}
            />
          </svg>
        </button>
      </PopoverTrigger>
      <PopoverContent className="ai-context-popover">
        {/* assistant-ui 的 context-breakdown 元素：分段条 + 逐类图例 + 剩余空间 */}
        <ContextBreakdown
          className="max-w-none border-0 bg-transparent p-0"
          limit={bits.capTokens}
          segments={[
            { label: "用户", tokens: bits.tokenParts.user, tint: "bg-[#e77b5b]" },
            { label: "回答", tokens: bits.tokenParts.assistant, tint: "bg-[#5f91d8]" },
            { label: "推理", tokens: bits.tokenParts.reasoning, tint: "bg-[#9b78cf]" },
            { label: "工具", tokens: bits.tokenParts.tools, tint: "bg-[#63a37b]" },
          ]}
        />
        <div className="ai-context-usage">
          <span>本会话接口累计</span>
          <strong>输入 {compactNumber(bits.conversationUsage.inputTokens ?? 0)}</strong>
          <strong>输出 {compactNumber(bits.conversationUsage.outputTokens ?? 0)}</strong>
          {(bits.conversationUsage.cacheReadTokens ?? 0) > 0 && (
            <strong>缓存 {compactNumber(bits.conversationUsage.cacheReadTokens!)}</strong>
          )}
          {bits.conversationUsage.costUsd != null && (
            <strong>{bits.conversationUsage.costKind === "estimated" ? "约 " : ""}${bits.conversationUsage.costUsd.toFixed(6)}</strong>
          )}
        </div>
        <div className="ai-context-actions">
          <Button type="button" disabled={bits.busy || bits.compacting || bits.messagesCount < 4} onClick={() => bits.compactNow()}>
            {bits.compacting ? "压缩中…" : "立即压缩"}
          </Button>
          <Button type="button" onClick={() => { bits.setShowContext(false); bits.openLogs(); }}>
            查看调用日志
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
};

const SM_SUGGESTIONS = ["我今天都干了什么？", "昨天下午我在看什么？", "帮我找一下出现过「预算」的画面"];

/** 空态欢迎语 + 建议按钮（点击即发送） */
const SmWelcome: FC = () => (
  <div className="mb-6 flex w-full flex-col items-center px-4 text-center">
    <h1 className="text-2xl font-medium tracking-tight" style={{ fontFamily: "var(--font-display)" }}>
      问问你的屏幕记忆
    </h1>
    <p className="mt-2 text-sm text-muted-foreground">回答会附带截图出处，点击缩略图可查看原图。</p>
    <div className="mt-5 flex w-full flex-wrap items-center justify-center gap-2">
      {SM_SUGGESTIONS.map((s) => (
        <ThreadPrimitive.Suggestion key={s} prompt={s} method="replace" autoSend asChild>
          <button
            type="button"
            className="h-auto gap-1.5 rounded-full border border-border/60 px-3.5 py-1.5 text-sm font-normal whitespace-nowrap text-foreground transition-colors hover:bg-muted"
          >
            {s}
          </button>
        </ThreadPrimitive.Suggestion>
      ))}
    </div>
  </div>
);

/** 用户消息（含原地编辑）。不走 assistant-ui 的编辑模式：那套是分支语义
 *  （我们的存储不支持），且取消编辑时消息会被吞掉。这里编辑状态纯本地——
 *  取消只是退出编辑，确认才截断并重发。外观沿用 elements 的用户气泡/编辑卡。 */
const SmUserMessage: FC = () => {
  const bits = useSmChat();
  const message = useAuiState((s) => s.message);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const originals = getExternalStoreMessages<any>(message as any);
  const original = originals?.[0];
  const originalText = useMemo(
    () =>
      (((original?.parts ?? []) as any[])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n")),
    [original],
  );

  if (editing) {
    const submit = () => {
      const text = draft.trim();
      setEditing(false);
      if (!text || !original) return;
      bits.resendEdited(String(original.id), text);
    };
    return (
      <MessagePrimitive.Root className="flex flex-col px-2">
        <div className="border-border/60 bg-(--composer-bg) ms-auto flex w-full max-w-[85%] flex-col rounded-(--composer-radius) border">
          <textarea
            className="text-foreground min-h-14 w-full resize-none bg-transparent px-4 pt-3 pb-1 text-base outline-none"
            value={draft}
            autoFocus
            rows={2}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEditing(false);
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            aria-label="编辑消息"
          />
          <div className="mx-2.5 mb-2.5 flex items-center gap-1.5 self-end">
            <Button type="button" onClick={() => setEditing(false)}>
              取消
            </Button>
            <Button type="button" variant="primary" disabled={!draft.trim()} onClick={submit}>
              重新发送
            </Button>
          </div>
        </div>
      </MessagePrimitive.Root>
    );
  }

  return (
    <MessagePrimitive.Root
      data-role="user"
      className="group/usermsg fade-in slide-in-from-bottom-1 animate-in grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [&:where(>*)]:col-start-2"
    >
      <UserMessageAttachments />
      <div className="relative col-start-2 min-w-0">
        <div className="bg-muted text-foreground rounded-xl px-4 py-2 wrap-break-word empty:hidden">
          <MessagePrimitive.Parts
            components={{
              File: (part: any) => (
                <div className="py-1">
                  <AuiFile {...part} />
                </div>
              ),
              Image: (part: any) => (
                <div className="py-1">
                  <AuiImage {...part} />
                </div>
              ),
            }}
          />
        </div>
        {/* 悬停才显示编辑铅笔（点击原地编辑，确认后截断并重发） */}
        <div className="absolute start-0 top-1/2 -translate-x-full -translate-y-1/2 pe-2 opacity-0 transition-opacity group-hover/usermsg:opacity-100 focus-within:opacity-100 rtl:translate-x-full">
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground hover:bg-muted grid size-7 place-items-center rounded-full outline-none focus-visible:ring-2"
            title="编辑并重新发送（会删除此后的对话）"
            aria-label="编辑并重新发送"
            onClick={() => {
              setDraft(originalText);
              setEditing(true);
            }}
          >
            <Pencil className="size-3.5" />
          </button>
        </div>
      </div>
    </MessagePrimitive.Root>
  );
};

/** 附件失败没有内建提示（选择器照样弹但静默失败），把事件接到页面的错误横幅 */
const SmAuiEvents: FC = () => {
  const bits = useSmChat();
  useAuiEvent("composer.attachmentAddError", (event: any) => {
    bits.onAttachmentError(event?.message || "附件添加失败");
  });
  return null;
};

/** 图片附件：沿用既有的缩放管线（≤20MB，最长边 1600，转 JPEG/PNG dataURL），后端吃 dataURL */
class SmImageAttachmentAdapter implements AttachmentAdapter {
  accept = "image/*";
  async add({ file }: { file: File }): Promise<PendingAttachment> {
    if (!file.type.startsWith("image/")) throw new Error(`${file.name} 不是图片`);
    if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB`);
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

const SM_THREAD_COMPONENTS: ThreadComponents = {
  Welcome: SmWelcome,
  Text: SmText,
  ToolFallback: SmToolFallback,
  AssistantMessageExtras: SmAssistantExtras,
  ComposerLeading: SmComposerLeading,
  ComposerTrailing: SmComposerTrailing,
  UserMessage: SmUserMessage,
};

/* ---------------- 对话主体 ---------------- */

function ChatView({
  settings,
  integrations,
  appName,
  icons,
  onOpenFrame,
  onSettingsChange,
  onIntegrationsChanged,
  catalogRevision,
}: {
  settings: AiSettings;
  integrations: AiIntegrations;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onSettingsChange: (settings: AiSettings) => void;
  onIntegrationsChanged: () => Promise<void>;
  catalogRevision: number;
}) {
  // 工具取到的帧缓存：id → FrameRow，证据引用据此渲染缩略图
  const framesRef = useRef(new Map<number, FrameRow>());
  const [framesTick, bumpFrames] = useState(0);
  const collectFrames = useCallback((rows: FrameRow[]) => {
    rows.forEach((f) => framesRef.current.set(f.id, f));
    bumpFrames((v) => v + 1);
  }, []);

  const chatCtx = resolveContext(settings, "chat");
  const transport = useMemo(() => {
    const ctx = resolveContext(settings, "chat");
    let startedAt = Date.now();
    let providerMetadata: unknown;
    return new DirectChatTransport({
      agent: buildChatAgent(settings, {
        appName,
        onFrames: collectFrames,
        skills: integrations.skills,
        mcpServers: integrations.mcpServers,
      }),
      sendReasoning: true,
      sendSources: true,
      messageMetadata: ({ part }: any) => {
        const base: ChatMessageMeta = {
          providerId: ctx?.entry.id,
          providerName: ctx?.entry.name || ctx?.entry.provider,
          providerType: ctx?.entry.provider,
          model: ctx?.model || "默认模型",
        };
        if (part.type === "start") {
          startedAt = Date.now();
          providerMetadata = undefined;
          return { ...base, startedAt };
        }
        if (part.type === "finish-step" && part.providerMetadata) providerMetadata = part.providerMetadata;
        if (part.type === "finish") {
          const usage = applyPricing(normalizeSdkUsage(part.totalUsage, providerMetadata), {
            inputPricePerMillion: ctx?.inputPricePerMillion,
            outputPricePerMillion: ctx?.outputPricePerMillion,
          });
          return {
            ...base,
            startedAt,
            finishedAt: Date.now(),
            finishReason: String(part.finishReason ?? ""),
            usage,
          };
        }
        return undefined;
      },
      onError: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    } as any);
  }, [settings, integrations, appName, collectFrames]);

  // 整个 useChat 实例交给 useAISDKRuntime 驱动 assistant-ui（自定义 transport 原样保留）
  const chat = useChat<any>({
    transport: transport as any,
    // Android 端把流式刷新合批，桌面也限到约 25 FPS，避免每个 token 都触发整页重排。
    throttle: 40,
    onFinish: ({ message, isError }: any) => {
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
  const { messages, status, error, clearError } = chat;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const setMessages = useCallback((next: any[] | ((current: any[]) => any[])) => {
    const value = typeof next === "function" ? next(messagesRef.current) : next;
    messagesRef.current = value;
    chat.setMessages(value);
  }, [chat.setMessages]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [convId, setConvId] = useState<number | null>(null);
  const convIdRef = useRef<number | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [conversationSearch, setConversationSearch] = useState("");
  const [loadingConvs, setLoadingConvs] = useState(false);
  const conversationCursor = useRef<ConversationCursor | null>(null);
  const conversationsRequest = useRef(0);
  const loadingConvsRef = useRef(false);
  const [historyMessages, setHistoryMessages] = useState<any[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const historyCursor = useRef<number | null>(null);
  const loadingHistoryRef = useRef(false);
  const conversationSession = useRef(0);
  const storedMessages = useRef(new Map<string, StoredMessage>());
  const persistedContext = useRef("");
  const queuedContext = useRef("");
  const persistence = useRef(Promise.resolve());
  const scrollAnchor = useRef<{ node: HTMLElement; height: number; top: number } | null>(null);
  const uiHistoryPrefix = useRef<number | null>(null);
  const [showContext, setShowContext] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const restoredRef = useRef(false);
  const loggedTools = useRef(new Set<string>());
  const busy = status === "submitted" || status === "streaming";

  useEffect(() => {
    if (!generatedPreview && !showLogs) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setGeneratedPreview(null);
      if (event.key === "Escape") setShowLogs(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [generatedPreview, showLogs]);

  const reloadConvs = useCallback(async (query = conversationSearch) => {
    const request = ++conversationsRequest.current;
    loadingConvsRef.current = true;
    setLoadingConvs(true);
    try {
      const page = await invoke<ConversationPage>("list_conversations", { query });
      if (request !== conversationsRequest.current) return page;
      conversationCursor.current = page.nextCursor;
      setConvs((current) => {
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
  }, [conversationSearch]);

  const loadMoreConvs = useCallback(async () => {
    const cursor = conversationCursor.current;
    if (!cursor || loadingConvsRef.current) return;
    const request = conversationsRequest.current;
    loadingConvsRef.current = true;
    setLoadingConvs(true);
    try {
      const page = await invoke<ConversationPage>("list_conversations", {
        query: conversationSearch,
        beforeUpdatedAt: cursor.updatedAt,
        beforeId: cursor.id,
      });
      if (request !== conversationsRequest.current) return;
      conversationCursor.current = page.nextCursor;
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
  }, [conversationSearch]);

  // 启动时恢复最近一次会话（对齐安卓的 chat_active_cid 语义）
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    (async () => {
      const page = await reloadConvs();
      const list = page?.items ?? [];
      const lastId = Number(localStorage.getItem("sm_chat_cid") || 0);
      let target = list.find((c) => c.id === lastId);
      if (!target && lastId > 0) {
        const saved = await invoke<ConversationPage>("list_conversations", { conversationId: lastId }).catch(() => null);
        target = saved?.items[0];
        if (target) setConvs((current) => current.some((item) => item.id === target!.id) ? current : [...current, target!]);
      }
      target ??= list[0];
      if (!target) return;
      await openConversation(target.id);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时恢复一次
  }, [setMessages]);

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
        id = await invoke<number>("create_conversation", { title: null, model: chatCtx?.model ?? null });
        if (session !== conversationSession.current) return;
        convIdRef.current = id;
        setConvId(id);
        localStorage.setItem("sm_chat_cid", String(id));
      }
      const pending = snapshot.filter((message) => {
        if (String(message.id).startsWith("sum_")) return false;
        const stored = records.get(String(message.id));
        return !stored || messageFingerprint(stored) !== messageFingerprint(toStored(message, stored));
      });
      if (pending.length > 0) {
        const saved = await invoke<StoredMessage[]>("save_messages", {
          conversationId: id,
          messages: pending.map((message) => toStored(message, records.get(String(message.id)))),
        });
        saved.forEach((row, index) => records.set(String(pending[index].id), row));
        if (session !== conversationSession.current) return;
        setHistoryMessages((current) => {
          const updates = new Map(saved.map((row) => [row.id, toUiMessage(row)]));
          const next = current.map((message) => {
            const rowId = records.get(String(message.id))?.id ?? Number(String(message.id).slice(3));
            const updated = updates.get(rowId);
            updates.delete(rowId);
            return updated ?? message;
          });
          return [...next, ...updates.values()];
        });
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
        setAttachmentError(String(reason));
      }
      throw reason;
    });
    return persistence.current;
  }, [chatCtx?.model, reloadConvs]);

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

  // 贴底滚动交给 beUI 的 MessageScroller（followOutput + live-edge 判定），
  // 它比原来那句 scrollHeight 减法多做了一件事：用户主动上翻/滚轮就退出跟随。

  const [compacting, setCompacting] = useState(false);
  const model = chatCtx?.model ?? "";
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

  const setQuickChatContext = (patch: Partial<ContextSel>) => {
    const current = settings.contexts.chat ?? { providerId: settings.providers[0]?.id ?? "", model: "" };
    const next = { ...current, ...patch };
    if (patch.providerId && patch.providerId !== current.providerId) next.model = "";
    const updated = { ...settings, contexts: { ...settings.contexts, chat: next } };
    onSettingsChange(updated);
    void saveSettings(updated);
  };

  // 发送入口已交给 assistant-ui 的 composer；压缩改成「越线即压」：
  // 空闲时超过上限 90% 就自动压缩历史（对齐安卓 preflight compaction 的意图）
  useEffect(() => {
    if (busy || compacting || messages.length < 4) return;
    if (!needsCompaction(messages, model, chatCtx?.entry)) return;
    void compactNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- compactNow 每渲染新建，按消息变化触发即可
  }, [busy, compacting, messages, model, chatCtx?.entry]);

  // 会话增删改查原本内联在顶栏那个下拉菜单里；换成左侧 AISidebar 后要具名复用。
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
    loggedTools.current.clear();
    framesRef.current.clear();
    localStorage.removeItem("sm_chat_cid");
  }, [setMessages]);

  // 历史消息里的 [frame: id] 只存了 id；帧缓存（framesRef）是内存态，切页面、
  // 换会话后为空，证据缩略图会退化成灰色 #id 文本。载入历史后按引用 id 批量补水。
  const hydrateCitedFrames = useCallback(
    async (msgs: any[]) => {
      const ids = new Set<number>();
      for (const m of msgs) {
        for (const p of m.parts ?? []) {
          if (p?.type !== "text" || typeof p.text !== "string") continue;
          for (const match of p.text.matchAll(/\[frame:\s*([\d\s,]+)\]|【frame:\s*([\d\s,]+)】|#(\d{1,7})\b/g)) {
            for (const token of (match[1] ?? match[2] ?? match[3] ?? "").split(/[\s,]+/)) {
              const id = Number(token);
              if (Number.isInteger(id) && id > 0) ids.add(id);
            }
          }
        }
      }
      if (ids.size === 0) return;
      // 裸 #id 可能只是普通文本（如 PR #84），多查到的 id 数据库里不存在就不返回，无副作用
      const rows = await invoke<FrameRow[]>("frames_by_ids", { ids: [...ids].slice(0, 400) }).catch(
        () => [] as FrameRow[],
      );
      if (rows.length > 0) collectFrames(rows);
    },
    [collectFrames],
  );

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
      historyCursor.current = null;
      loadingHistoryRef.current = false;
      setLoadingHistory(false);
      storedMessages.current = new Map();
      persistedContext.current = "";
      queuedContext.current = "";
      uiHistoryPrefix.current = null;
      loggedTools.current.clear();
      framesRef.current.clear();
      localStorage.setItem("sm_chat_cid", String(id));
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
        void hydrateCitedFrames(visible);
      } catch (reason) {
        if (session === conversationSession.current) setAttachmentError(String(reason));
      } finally {
        if (session === conversationSession.current) setLoadingConversation(false);
      }
    },
    [setMessages, hydrateCitedFrames],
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
      void hydrateCitedFrames(older);
    } catch (reason) {
      if (session === conversationSession.current) setAttachmentError(String(reason));
    } finally {
      if (session === conversationSession.current) {
        loadingHistoryRef.current = false;
        setLoadingHistory(false);
      }
    }
  }, [hydrateCitedFrames]);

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
      await chat.sendMessage({ text });
    } catch (reason) {
      setAttachmentError(String(reason));
    }
  }, [historyMessages, setMessages, chat.sendMessage, truncateHistory, loadModelPrefix]);

  const renameConversation = useCallback(
    async (id: number, title: string) => {
      await invoke("rename_conversation", { conversationId: id, title }).catch(() => {});
      void reloadConvs();
    },
    [reloadConvs],
  );

  const deleteConversation = useCallback(
    async (id: number) => {
      await invoke("delete_conversation", { conversationId: id }).catch(() => {});
      if (id === convId) resetConversation();
      setConvs((current) => current.filter((conversation) => conversation.id !== id));
      void reloadConvs();
    },
    [convId, reloadConvs, resetConversation],
  );

  const activeConv = convs.find((c) => c.id === convId) ?? null;

  // 会话列表接给 assistant-ui 的 ThreadList：切换/新建/重命名/删除都回落到既有的 SQLite 逻辑
  const threadListAdapter = useMemo<ExternalStoreThreadListAdapter>(
    () => ({
      threadId: convId != null ? String(convId) : undefined,
      threads: convs.map((c) => ({ id: String(c.id), status: "regular" as const, title: c.title || undefined })),
      onSwitchToNewThread: async () => {
        // 运行中切走要先掐流，threadList 适配器不会替我们做
        await chat.stop().catch(() => {});
        await persistMessages();
        resetConversation();
      },
      onSwitchToThread: async (id) => {
        await chat.stop().catch(() => {});
        await persistMessages();
        await openConversation(Number(id));
      },
      onRename: (id, title) => void renameConversation(Number(id), title),
      onDelete: (id) => void deleteConversation(Number(id)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chat 实例方法引用稳定
    [convId, convs, resetConversation, openConversation, renameConversation, deleteConversation, persistMessages],
  );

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

  const runtime = useAISDKRuntime({
    ...chat,
    messages: visibleMessages,
    setMessages: setUiMessages,
    regenerate: async (options: Parameters<typeof chat.regenerate>[0]) => {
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
        if (session === conversationSession.current) return await chat.regenerate(options);
      } catch (reason) {
        setAttachmentError(String(reason));
      }
    },
  } as any, {
    adapters: {
      attachments: smAttachmentAdapter,
      threadList: threadListAdapter,
    },
  });

  const smBits = useMemo<SmChatBits>(
    () => ({
      frames: framesRef.current,
      framesVersion: framesTick,
      icons,
      onOpenFrame,
      onPreview: setGeneratedPreview,
      fallbackMeta: {
        providerId: chatCtx?.entry.id,
        providerName: chatCtx?.entry.name,
        providerType: chatCtx?.entry.provider,
        model: chatCtx?.model || "默认模型",
      },
      providers: settings.providers,
      chatEntry: chatCtx?.entry ?? null,
      chatModel: chatCtx?.model ?? "",
      setQuickChatContext,
      usedTokens,
      capTokens,
      contextPercent,
      tokenParts,
      conversationUsage,
      busy,
      compacting,
      messagesCount: messages.length,
      compactNow: () => void compactNow(),
      openLogs: () => setShowLogs(true),
      showContext,
      setShowContext,
      onAttachmentError: setAttachmentError,
      resendEdited,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- compactNow/setQuickChatContext 每渲染新建但语义稳定
    [
      framesTick,
      icons,
      onOpenFrame,
      chatCtx?.entry,
      chatCtx?.model,
      settings.providers,
      usedTokens,
      capTokens,
      contextPercent,
      tokenParts,
      conversationUsage,
      busy,
      compacting,
      messages.length,
      showContext,
    ],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <SmChatContext.Provider value={smBits}>
        <SmAuiEvents />
        <div className="ai-chat beui-scope">
          {/* 左侧会话栏：assistant-ui thread-list 元素（搜索/新建/重命名/删除内建） */}
          <aside className="ai-threads">
            <ThreadListRoot
              aria-busy={loadingConvs}
              onScroll={(event) => {
                const node = event.currentTarget;
                if (node.scrollTop + node.clientHeight >= node.scrollHeight - 1) void loadMoreConvs();
              }}
            >
              <ThreadListNew />
              {(convs.length > 0 || conversationSearch !== "") && (
                <ThreadListSearch value={conversationSearch} onValueChange={(value) => {
                  setConversationSearch(value);
                  void reloadConvs(value);
                }} />
              )}
              <ThreadListItems searchQuery={conversationSearch} />
              {loadingConvs && <div role="status" className="text-muted-foreground px-2.5 py-2 text-sm">正在加载…</div>}
            </ThreadListRoot>
          </aside>

          <div className="ai-thread-col">
            <div className="ai-head">
              <span className="ai-head-title">{activeConv?.title || "新对话"}</span>
              {busy && (
                <AgentProgress
                  className="flex-none"
                  running
                  label={status === "submitted" ? "正在连接" : "正在响应"}
                />
              )}
            </div>

            {(attachmentError || error) && (
              <div className="st-error" style={{ margin: "0 16px 8px" }}>
                {attachmentError || String((error as any)?.message || error)}
                <button
                  className="link-quiet"
                  onClick={() => {
                    setAttachmentError(null);
                    clearError();
                  }}
                >
                  知道了
                </button>
              </div>
            )}

            <div
              className="min-h-0 flex-1"
              aria-busy={loadingConversation || loadingHistory}
              onScrollCapture={(event) => {
                const node = event.target;
                if (node instanceof HTMLElement && node.dataset.slot === "aui_thread-viewport" && node.scrollTop <= 0) {
                  void loadOlderMessages(node);
                }
              }}
            >
              {loadingConversation
                ? <div role="status" className="text-muted-foreground px-4 py-4 text-sm">正在载入对话…</div>
                : <Thread components={SM_THREAD_COMPONENTS} />}
            </div>
          </div>

          <MorphingModal
            viewId={generatedPreview}
            onClose={() => setGeneratedPreview(null)}
            placement="center"
            className="ai-generated-preview"
          >
            {generatedPreview && (
              <img
                className="max-h-full max-w-full object-contain"
                src={generatedPreview.startsWith("data:") || generatedPreview.startsWith("http") || generatedPreview.startsWith("screenmemo-media:")
                  ? generatedPreview
                  : convertFileSrc(generatedPreview)}
                alt="AI 生成图片预览"
              />
            )}
          </MorphingModal>
          {showLogs && (
            <RequestLogsPanel
              messages={messages as any[]}
              fallback={{
                providerId: chatCtx?.entry.id,
                providerName: chatCtx?.entry.name,
                providerType: chatCtx?.entry.provider,
                model: chatCtx?.model || "默认模型",
              }}
              onClose={() => setShowLogs(false)}
            />
          )}
        </div>
      </SmChatContext.Provider>
    </AssistantRuntimeProvider>
  );
}

export default function Ai({
  appName,
  icons,
  onOpenFrame,
}: {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
}) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [integrations, setIntegrations] = useState<AiIntegrations>({ skills: [], mcpServers: [] });
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [editing, setEditing] = useState(false);

  const reloadIntegrations = useCallback(async () => {
    setIntegrations(await loadAiIntegrations());
  }, []);

  useEffect(() => {
    invoke<AiSettings>("ai_settings")
      .then((s) => {
        setSettings(s);
        if (!isContextConfigured(s, "chat")) setEditing(true);
      })
      .catch(() => setSettings(emptySettings()));
    void reloadIntegrations();
    void loadModelsDevCatalog().then(() => {
      setCatalogRevision((value) => value + 1);
      setSettings((current) => {
        if (!current) return current;
        let changed = false;
        const contexts = Object.fromEntries(
          Object.entries(current.contexts).map(([key, selection]) => {
            if (!selection.model?.trim() || (selection.inputPricePerMillion != null && selection.outputPricePerMillion != null)) {
              return [key, selection];
            }
            const entry = current.providers.find((provider) => provider.id === selection.providerId) ?? current.providers[0];
            const meta = peekModelCatalog(selection.model, entry);
            if (!meta || (meta.cost.input == null && meta.cost.output == null)) return [key, selection];
            changed = true;
            return [
              key,
              {
                ...selection,
                inputPricePerMillion: selection.inputPricePerMillion ?? meta.cost.input,
                outputPricePerMillion: selection.outputPricePerMillion ?? meta.cost.output,
              },
            ];
          }),
        );
        if (!changed) return current;
        const next = { ...current, contexts };
        queueMicrotask(() => void saveSettings(next));
        return next;
      });
    });
  }, [reloadIntegrations]);

  if (!settings) return null;

  if (editing || !isContextConfigured(settings, "chat")) {
    return (
      <ManagerView
        settings={settings}
        integrations={integrations}
        onChange={setSettings}
        onReloadIntegrations={reloadIntegrations}
        onDone={isContextConfigured(settings, "chat") ? () => setEditing(false) : undefined}
      />
    );
  }

  return (
    <MemoChat
      settings={settings}
      integrations={integrations}
      appName={appName}
      icons={icons}
      onOpenFrame={onOpenFrame}
      onSettingsChange={setSettings}
      onIntegrationsChanged={reloadIntegrations}
      catalogRevision={catalogRevision}
    />
  );
}

// 设置变化时整体重挂载（useChat 的 transport 在实例创建时捕获）
const MemoChat = memo(function MemoChat(props: {
  settings: AiSettings;
  integrations: AiIntegrations;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onSettingsChange: (settings: AiSettings) => void;
  onIntegrationsChanged: () => Promise<void>;
  catalogRevision: number;
}) {
  return <ChatView {...props} />;
});
