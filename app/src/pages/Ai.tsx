/**
 * AI 助手：基于屏幕记忆的对话问答 + 多提供商管理。
 *
 * 提供商模型对齐安卓端 ai_providers / ai_contexts：可配置多个命名提供商，
 * 「对话」「动态归纳」「图片生成」三个用途各自绑定提供商与模型。
 * 对话经 Vercel AI SDK 的 DirectChatTransport 纯前端跑工具循环。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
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
import { detectCliAgents, verifyCliAgent, type CliAgentInfo } from "../ai/cliModel";
import { applyPricing, normalizeSdkUsage, recordAiUsage, type AiUsage } from "../ai/usage";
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
function toStored(m: any): Omit<StoredMessage, "id"> {
  const text = (m.parts ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");
  const others = (m.parts ?? []).filter((p: any) => p.type !== "text");
  if (m.metadata) others.push({ type: "data-sm-message-meta", data: m.metadata });
  return {
    role: m.role,
    content: text,
    partsJson: others.length > 0 ? JSON.stringify(others) : null,
    createdAt: 0,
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
  extra = extra.filter((p: any) => p?.type !== "data-sm-message-meta");
  return {
    id: `db_${r.id}`,
    role: r.role,
    parts: [...(r.content ? [{ type: "text", text: r.content }] : []), ...extra],
    ...(metaPart?.data ? { metadata: metaPart.data } : {}),
  };
}

/* ---------------- 模型选择（按提供商拉取列表，可手动输入） ---------------- */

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
            <div className="ai-cli-note">
              无需 API Key——复用该 CLI 自己的登录（首次请先在终端运行一次
              {draft.provider === "claude-cli" ? " claude " : " codex login "}
              完成登录），调用会消耗你的订阅额度。仅用于文字问答：已禁用其文件读写与联网工具，
              工作目录限制在本应用数据目录内。
              {draft.provider === "claude-cli" &&
                "注意：Claude Code 会把每次会话记录写进 ~/.claude/projects/，其中包含我们送入的屏幕记忆片段。"}
            </div>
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
        <button className="btn" onClick={onCancel}>
          取消
        </button>
        <button
          className="btn btn-primary"
          disabled={!entryReady(draft)}
          onClick={() => onSave({ ...draft, name: draft.name.trim() || preset.label })}
        >
          保存
        </button>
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
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({
    chat: settings.promptAddons?.chat ?? "",
    segments: settings.promptAddons?.segments ?? "",
    merge: settings.promptAddons?.merge ?? "",
  });

  useEffect(() => {
    setPromptDrafts({
      chat: settings.promptAddons?.chat ?? "",
      segments: settings.promptAddons?.segments ?? "",
      merge: settings.promptAddons?.merge ?? "",
    });
  }, [settings.promptAddons]);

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

  const setContext = (ctx: "chat" | "segments" | "images", patch: Partial<ContextSel>) => {
    const cur = settings.contexts[ctx] ?? { providerId: settings.providers[0]?.id ?? "", model: "" };
    // 换提供商时清空模型（各家模型列表不同）
    const next = { ...cur, ...patch };
    if (patch.providerId && patch.providerId !== cur.providerId) {
      next.model = "";
      next.inputPricePerMillion = undefined;
      next.outputPricePerMillion = undefined;
    }
    if (patch.model !== undefined && patch.model !== cur.model) {
      next.inputPricePerMillion = undefined;
      next.outputPricePerMillion = undefined;
      const targetProviderId = patch.providerId ?? next.providerId;
      const targetEntry = settings.providers.find((provider) => provider.id === targetProviderId) ?? settings.providers[0];
      const meta = peekModelCatalog(patch.model, targetEntry);
      if (meta?.cost.input != null) next.inputPricePerMillion = meta.cost.input;
      if (meta?.cost.output != null) next.outputPricePerMillion = meta.cost.output;
    }
    update({ ...settings, contexts: { ...settings.contexts, [ctx]: next } });
  };

  const CTX_LABELS: Record<"chat" | "segments" | "images", [string, string]> = {
    chat: ["对话", "AI 助手问答使用"],
    segments: ["动态归纳", "事件卡片归纳使用（需要能看图：API 视觉模型，或本地 CLI）"],
    images: ["图片生成", "AI 助手调用 generate_image 时使用；当前支持 OpenAI / OpenAI 兼容接口"],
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
                <button className="btn" onClick={() => setEditing(p)}>
                  编辑
                </button>
                <button className="btn ap-btn-danger" onClick={() => removeProvider(p.id)}>
                  删除
                </button>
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
            <button className="btn" onClick={() => setAdding(true)}>
              + 添加提供商
            </button>
          </div>
        )}
      </section>

      {settings.providers.length > 0 && (
        <section className="card st-card">
          <div className="st-card-head">用途绑定</div>
          {(["chat", "segments", "images"] as const).map((ctx) => {
            const sel = settings.contexts[ctx];
            const entry = settings.providers.find((p) => p.id === sel?.providerId) ?? settings.providers[0];
            return (
              <div className="st-row ai-context-row" key={ctx}>
                <div className="st-row-main">
                  <div className="st-row-title">{CTX_LABELS[ctx][0]}</div>
                  <div className="st-row-desc">{CTX_LABELS[ctx][1]}</div>
                </div>
                <span className="ai-ctx-pickers">
                  <Select
                    value={entry?.id ?? ""}
                    onChange={(v) => setContext(ctx, { providerId: v })}
                    options={settings.providers.map((p) => ({ value: p.id, label: p.name }))}
                  />
                  <ModelSelect
                    entry={entry ?? null}
                    value={sel?.model ?? ""}
                    onChange={(m) => setContext(ctx, { model: m })}
                    placeholder={ctx === "segments" ? "留空 = 跟随对话模型" : ctx === "images" ? "图片模型 ID" : "模型 ID"}
                  />
                </span>
              </div>
            );
          })}
        </section>
      )}

      <section className="card st-card ai-prompt-addons">
        <div className="st-card-head">提示词补充说明</div>
        <p className="st-note">只追加到内置模板末尾，不替换结构化输出、证据和合并限制；每项最多 500 字。</p>
        {(
          [
            ["chat", "AI 对话", "例如：回答尽量精简，先列结论再列时间线。"],
            ["segments", "普通事件", "例如：重点保留开发任务、文件名和 issue 编号。"],
            ["merge", "事件合并", "例如：切换应用但仍围绕同一项目时优先视为连续活动。"],
          ] as const
        ).map(([key, label, placeholder]) => {
          const value = promptDrafts[key] ?? "";
          const saved = settings.promptAddons?.[key] ?? "";
          return (
            <div className="ai-prompt-addon-row" key={key}>
              <div>
                <strong>{label}</strong>
                <span>{value.trim().length}/500</span>
              </div>
              <textarea
                value={value}
                maxLength={500}
                placeholder={placeholder}
                onChange={(event) => setPromptDrafts((current) => ({ ...current, [key]: event.currentTarget.value }))}
              />
              <button
                className="btn"
                type="button"
                disabled={value === saved}
                onClick={() =>
                  update({
                    ...settings,
                    promptAddons: { ...(settings.promptAddons ?? {}), [key]: value.trim() },
                  })
                }
              >
                保存
              </button>
            </div>
          );
        })}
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
          <button className="btn btn-primary" disabled={!isContextConfigured(settings, "chat")} onClick={onDone}>
            完成
          </button>
        </div>
      )}
    </div>
  );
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
            <label className="sw sw-sm" title={skill.enabled ? "停用 Skill" : "启用 Skill"}>
              <input
                type="checkbox"
                checked={skill.enabled}
                disabled={busyKey != null}
                onChange={(event) => setSkillEnabled(skill, event.currentTarget.checked)}
              />
              <i />
            </label>
            <button className="btn" type="button" disabled={busyKey != null} onClick={() => editSkill(skill)}>
              编辑
            </button>
            <button className="btn ap-btn-danger" type="button" disabled={busyKey != null} onClick={() => deleteSkill(skill)}>
              删除
            </button>
          </div>
        ))}
        {skillDraft != null ? (
          <div className="ai-integration-editor">
            <label>
              <span>SKILL.md</span>
              <textarea value={skillDraft} onChange={(event) => setSkillDraft(event.currentTarget.value)} spellCheck={false} />
            </label>
            <div className="ai-form-actions">
              <button className="btn" type="button" disabled={busyKey != null} onClick={() => setSkillDraft(null)}>
                取消
              </button>
              <button className="btn btn-primary" type="button" disabled={busyKey != null || !skillDraft.trim()} onClick={saveSkill}>
                {busyKey === "skill-save" ? "保存中…" : "保存 Skill"}
              </button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <button className="btn" type="button" onClick={() => setSkillDraft(SKILL_TEMPLATE)}>
              + 添加 Skill
            </button>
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
                <label className="sw sw-sm" title={server.enabled ? "停用服务" : "启用服务"}>
                  <input
                    type="checkbox"
                    checked={server.enabled}
                    disabled={busyKey != null}
                    onChange={(event) => saveServerEnabled(server, event.currentTarget.checked)}
                  />
                  <i />
                </label>
                <button className="btn" type="button" disabled={busyKey != null} onClick={() => syncMcp(server)}>
                  {syncing ? "同步中…" : "同步"}
                </button>
                <button className="btn" type="button" disabled={busyKey != null} onClick={() => startMcpEdit(server)}>
                  编辑
                </button>
                <button className="btn ap-btn-danger" type="button" disabled={busyKey != null} onClick={() => deleteMcp(server)}>
                  删除
                </button>
              </div>
              {server.tools.length > 0 && (
                <details className="ai-mcp-tools">
                  <summary>工具权限（{enabledTools}/{server.tools.length}）</summary>
                  <div>
                    {server.tools.map((item) => (
                      <label key={item.dynamicName} title={item.dynamicName}>
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          disabled={busyKey != null}
                          onChange={(event) => setMcpToolEnabled(item.dynamicName, event.currentTarget.checked)}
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
              <button className="btn" type="button" disabled={busyKey != null} onClick={() => setMcpDraft(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                type="button"
                disabled={busyKey != null || !mcpDraft.name.trim() || !mcpDraft.url.trim()}
                onClick={saveMcp}
              >
                {busyKey === "mcp-save" ? "保存中…" : "保存 MCP"}
              </button>
            </div>
          </div>
        ) : (
          <div className="st-row">
            <button className="btn" type="button" onClick={() => startMcpEdit()}>
              + 添加 MCP 服务
            </button>
          </div>
        )}
      </section>
      {error && <div className="st-error ai-integration-message">{error}</div>}
      {notice && <div className="ai-integration-notice">{notice}</div>}
    </>
  );
}

/* ---------------- 消息渲染 ---------------- */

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
          return seg ? (
            <div className="ai-md" key={i}>
              {/(\[app:\s*[^\]]+\])/.test(seg) ? (
                <p>{renderAppMarkers(seg, icons)}</p>
              ) : (
                <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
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

function ThinkingTimeline({
  parts,
  active,
}: {
  parts: any[];
  active: boolean;
}) {
  const reasoning = parts
    .filter((p) => p.type === "reasoning")
    .map((p) => p.text ?? "")
    .join("\n")
    .trim();
  const toolParts = parts.filter((p) => typeof p.type === "string" && p.type.startsWith("tool-"));
  const runningTools = toolParts.filter((p) => p.state === "input-streaming" || p.state === "input-available");
  const [open, setOpen] = useState(active);
  const wasActive = useRef(active);
  useEffect(() => {
    if (active) setOpen(true);
    else if (wasActive.current) setOpen(false);
    wasActive.current = active;
  }, [active]);

  if (!active && !reasoning && toolParts.length === 0) return null;
  const current = runningTools[runningTools.length - 1];
  const currentName = current ? toolLabel(current.type.slice(5)) : "";
  const status = active
    ? current
      ? `正在${currentName}`
      : toolParts.length > 0
        ? "正在整理答案"
        : reasoning
          ? "正在思考"
          : "正在连接模型"
    : `思考完成${toolParts.length > 0 ? ` · 调用了 ${toolParts.length} 个工具` : ""}`;

  return (
    <section className={`ai-thinking${active ? " active" : ""}`}>
      <button className="ai-thinking-head" type="button" onClick={() => setOpen((v) => !v)}>
        <span className={active ? "ai-tool-spin" : "ai-thinking-check"}>{active ? "" : "✓"}</span>
        <span>{status}</span>
        <span className="ai-thinking-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="ai-thinking-body">
          {reasoning && (
            <details className="ai-reasoning" open={active && toolParts.length === 0}>
              <summary>推理过程</summary>
              <div>{reasoning}</div>
            </details>
          )}
          {toolParts.map((part, index) => {
            const name = part.type.slice(5);
            const running = part.state === "input-streaming" || part.state === "input-available";
            const failed = part.state === "output-error" || !!part.output?.error;
            const duration = Number(part.output?.duration_ms ?? 0);
            const todos = name === "update_todos" ? (part.output?.items ?? part.input?.items ?? []) : [];
            const subagents =
              name === "delegate_subagents" ? (part.output?.results ?? part.input?.tasks ?? []) : [];
            return (
              <div className={`ai-tool-card${running ? " running" : failed ? " failed" : " done"}`} key={part.toolCallId ?? index}>
                <details open={running}>
                  <summary>
                    <span className="ai-tool-state">{running ? <span className="ai-tool-spin" /> : failed ? "!" : "✓"}</span>
                    <span className="ai-tool-card-name">{toolLabel(name)}</span>
                    <span className="ai-tool-card-summary">{toolSummary(part)}</span>
                    {duration > 0 && <span className="ai-tool-duration">{compactDuration(duration)}</span>}
                  </summary>
                  <div className="ai-tool-detail-grid">
                    <div>
                      <span>参数</span>
                      <pre>{jsonPreview(part.input ?? {})}</pre>
                    </div>
                    {!running && (
                      <div>
                        <span>{failed ? "错误" : "结果"}</span>
                        <pre>{jsonPreview(failed ? part.errorText ?? part.output?.error : part.output ?? {})}</pre>
                      </div>
                    )}
                  </div>
                </details>
                {todos.length > 0 && (
                  <ul className="ai-todos">
                    {todos.map((item: any, i: number) => (
                      <li className={item.status ?? "pending"} key={i}>
                        <span>{item.status === "completed" ? "✓" : item.status === "in_progress" ? "●" : "○"}</span>
                        {item.text}
                      </li>
                    ))}
                  </ul>
                )}
                {subagents.length > 0 && (
                  <ul className="ai-subagents">
                    {subagents.map((agent: any, i: number) => {
                      const complete = agent.ok === true;
                      const failed = agent.ok === false;
                      return (
                        <li className={failed ? "failed" : complete ? "complete" : "running"} key={agent.id ?? i}>
                          <span>{failed ? "!" : complete ? "✓" : <span className="ai-tool-spin" />}</span>
                          <strong>{agent.name || agent.id || `子代理 ${i + 1}`}</strong>
                          <em>{agent.role || "worker"}</em>
                          <small>
                            {complete
                              ? String(agent.content ?? "").replace(/\s+/g, " ").slice(0, 160)
                              : failed
                                ? agent.error
                                : agent.task}
                          </small>
                          {agent.duration_ms > 0 && <time>{compactDuration(agent.duration_ms)}</time>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function GeneratedImagesFromParts({ parts, active, onPreview }: { parts: any[]; active: boolean; onPreview: (path: string) => void }) {
  const images = parts
    .filter((part) => part.type === "tool-generate_image")
    .flatMap((part) => (Array.isArray(part.output?.images) ? part.output.images : []))
    .filter((image: any) => typeof image?.path === "string");
  const generating = active && parts.some((part) => part.type === "tool-generate_image" && part.state !== "output-available");
  if (images.length === 0 && !generating) return null;
  return (
    <div className="ai-generated-grid ai-generated-result">
      {images.map((image: any, i: number) => (
        <button key={image.path ?? i} type="button" onClick={() => onPreview(image.path)}>
          <img src={convertFileSrc(image.path)} alt={`AI 生成图片 ${i + 1}`} loading="lazy" />
        </button>
      ))}
      {generating && images.length === 0 && <div className="ai-generated-skeleton">正在生成图片…</div>}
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
    <div className="ai-log-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <section className="ai-log-panel" onClick={(event) => event.stopPropagation()}>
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
    </div>
  );
}

type GeneratedImageItem = {
  path: string;
  fileName: string;
  createdAt: number;
  sizeBytes: number;
};

type GeneratedImagePage = {
  items: GeneratedImageItem[];
  totalCount: number;
  totalBytes: number;
};

const formatBytes = (bytes: number) => {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  if (bytes < 1_024 * 1_024 * 1_024) return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
  return `${(bytes / (1_024 * 1_024 * 1_024)).toFixed(2)} GB`;
};

/** 对齐安卓端的生成图片记录：文件留在本地目录，面板按页懒加载缩略图。 */
function GeneratedImagesHistoryPanel({
  onClose,
  onPreview,
}: {
  onClose: () => void;
  onPreview: (path: string) => void;
}) {
  const [page, setPage] = useState<GeneratedImagePage>({ items: [], totalCount: 0, totalBytes: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async (offset = 0) => {
    setLoading(true);
    setError(null);
    try {
      const next = await invoke<GeneratedImagePage>("list_generated_images", { offset, limit: 60 });
      setPage((current) => ({
        ...next,
        items: offset === 0 ? next.items : [...current.items, ...next.items],
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (item: GeneratedImageItem) => {
    if (!window.confirm("删除这张生成图片？此操作会同时删除本地文件。")) return;
    setDeleting(item.path);
    setError(null);
    try {
      await invoke("delete_generated_image", { path: item.path });
      setPage((current) => ({
        ...current,
        items: current.items.filter((candidate) => candidate.path !== item.path),
        totalCount: Math.max(0, current.totalCount - 1),
        totalBytes: Math.max(0, current.totalBytes - item.sizeBytes),
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeleting(null);
    }
  };

  return (
    <div className="ai-log-backdrop" role="dialog" aria-modal="true" aria-label="生成图片历史" onClick={onClose}>
      <section className="ai-log-panel ai-generated-history-panel" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>生成图片历史</h2>
            <p>{page.totalCount} 张 · {formatBytes(page.totalBytes)}，图片保存在本机应用数据目录。</p>
          </div>
          <div className="ai-generated-history-actions">
            <button className="btn" type="button" onClick={() => void invoke("open_generated_images_dir").catch(() => {})}>
              打开目录
            </button>
            <button className="ai-panel-close" type="button" aria-label="关闭生成图片历史" onClick={onClose}>×</button>
          </div>
        </header>
        <div className="ai-generated-history-body">
          {error && <div className="st-error">{error}</div>}
          {!loading && page.items.length === 0 && !error && (
            <div className="ai-integration-empty">还没有生成图片。让 AI 调用图片生成工具后会自动保存在这里。</div>
          )}
          <div className="ai-generated-history-grid">
            {page.items.map((item) => (
              <article className="ai-generated-history-card" key={item.path}>
                <button type="button" className="ai-generated-history-image" onClick={() => onPreview(item.path)}>
                  <img
                    src={convertFileSrc(item.path)}
                    alt={`AI 生成图片，${new Date(item.createdAt).toLocaleString()}`}
                    loading="lazy"
                    decoding="async"
                  />
                </button>
                <footer>
                  <div>
                    <time>{new Date(item.createdAt).toLocaleString()}</time>
                    <small>{formatBytes(item.sizeBytes)}</small>
                  </div>
                  <button
                    className="link-quiet"
                    type="button"
                    disabled={deleting === item.path}
                    aria-label={`删除 ${item.fileName}`}
                    onClick={() => void remove(item)}
                  >
                    {deleting === item.path ? "删除中" : "删除"}
                  </button>
                </footer>
              </article>
            ))}
          </div>
          {loading && <div className="ai-generated-history-loading"><span className="ai-tool-spin" />正在读取图片…</div>}
          {!loading && page.items.length < page.totalCount && (
            <button className="btn ai-generated-history-more" type="button" onClick={() => void load(page.items.length)}>
              加载更多（剩余 {page.totalCount - page.items.length} 张）
            </button>
          )}
        </div>
      </section>
    </div>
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

/* ---------------- 对话主体 ---------------- */

function ChatView({
  settings,
  integrations,
  appName,
  icons,
  onOpenFrame,
  onSettingsChange,
  onReconfigure,
  onIntegrationsChanged,
  catalogRevision,
}: {
  settings: AiSettings;
  integrations: AiIntegrations;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onSettingsChange: (settings: AiSettings) => void;
  onReconfigure: () => void;
  onIntegrationsChanged: () => Promise<void>;
  catalogRevision: number;
}) {
  // 工具取到的帧缓存：id → FrameRow，证据引用据此渲染缩略图
  const framesRef = useRef(new Map<number, FrameRow>());
  const [, bumpFrames] = useState(0);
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

  const { messages, sendMessage, stop, status, error, clearError, setMessages, regenerate } = useChat<any>({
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
  const [input, setInput] = useState("");
  const [composerImages, setComposerImages] = useState<ComposerImage[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [convId, setConvId] = useState<number | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [showList, setShowList] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [showGeneratedHistory, setShowGeneratedHistory] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [generatedPreview, setGeneratedPreview] = useState<string | null>(null);
  const restoredRef = useRef(false);
  const loggedTools = useRef(new Set<string>());
  const busy = status === "submitted" || status === "streaming";
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!busy) setStopping(false);
  }, [busy]);

  useEffect(() => {
    if (!generatedPreview && !showLogs && !showGeneratedHistory) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setGeneratedPreview(null);
      if (event.key === "Escape") setShowLogs(false);
      if (event.key === "Escape") setShowGeneratedHistory(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [generatedPreview, showGeneratedHistory, showLogs]);

  const reloadConvs = useCallback(
    () => invoke<Conversation[]>("list_conversations").then(setConvs).catch(() => {}),
    [],
  );

  // 启动时恢复最近一次会话（对齐安卓的 chat_active_cid 语义）
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    (async () => {
      const list = await invoke<Conversation[]>("list_conversations").catch(() => [] as Conversation[]);
      setConvs(list);
      const lastId = Number(localStorage.getItem("sm_chat_cid") || 0);
      const target = list.find((c) => c.id === lastId) ?? list[0];
      if (!target) return;
      setConvId(target.id);
      const rows = await invoke<StoredMessage[]>("load_messages", { conversationId: target.id }).catch(
        () => [] as StoredMessage[],
      );
      if (rows.length > 0) setMessages(rows.map(toUiMessage));
    })();
  }, [setMessages]);

  // 消息变化后落库（流式结束时才写，避免半截状态；整会话覆盖写）
  useEffect(() => {
    if (busy || messages.length === 0) return;
    (async () => {
      let id = convId;
      if (id == null) {
        id = await invoke<number>("create_conversation", { title: null, model: chatCtx?.model ?? null }).catch(
          () => null,
        );
        if (id == null) return;
        setConvId(id);
        localStorage.setItem("sm_chat_cid", String(id));
      }
      await invoke("save_messages", { conversationId: id, messages: messages.map(toStored) }).catch(() => {});
      void reloadConvs();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, messages.length]);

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

  // 流式输出时贴底滚动（用户上翻超过一屏就不打扰）
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const [compacting, setCompacting] = useState(false);
  const model = chatCtx?.model ?? "";
  const usedTokens = useMemo(() => messagesTokens(messages), [messages]);
  const capTokens = useMemo(() => capForModel(model, chatCtx?.entry), [model, chatCtx?.entry, catalogRevision]);
  const tokenParts = useMemo(() => contextBreakdown(messages), [messages]);
  const conversationUsage = useMemo(() => sumConversationUsage(messages), [messages]);
  const contextPercent = Math.min(999, Math.round((usedTokens / Math.max(1, capTokens)) * 100));

  const compactNow = async () => {
    if (busy || compacting || messages.length < 4) return;
    setCompacting(true);
    try {
      const previous = convId != null
        ? await invoke<string | null>("load_conversation_summary", { conversationId: convId }).catch(() => null)
        : null;
      const result = await compactMessages(settings, messages, convId, appName, previous);
      if (result) setMessages(result.messages as any);
    } finally {
      setCompacting(false);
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

  const send = async (provided?: string) => {
    const text = (provided ?? input).trim();
    if ((!text && composerImages.length === 0) || busy || compacting) return;
    const files = composerImages.map(({ filename, mediaType, url }) => ({ type: "file" as const, filename, mediaType, url }));
    setInput("");
    setComposerImages([]);
    setAttachmentError(null);
    clearError();
    // 超过上限 90% 先压缩历史（对齐安卓 preflight compaction），再发送
    if (needsCompaction(messages, model, chatCtx?.entry)) {
      setCompacting(true);
      try {
        const prev = convId != null
          ? await invoke<string | null>("load_conversation_summary", { conversationId: convId }).catch(() => null)
          : null;
        const res = await compactMessages(settings, messages, convId, appName, prev);
        if (res) setMessages(res.messages as any);
      } catch {
        /* 压缩失败不挡发送，交给模型自己截断 */
      } finally {
        setCompacting(false);
      }
    }
    await sendMessage(files.length > 0 ? { text, files } : { text });
  };

  const pickImages = async (files: FileList | null) => {
    if (!files?.length) return;
    setAttachmentError(null);
    const available = Math.max(0, 4 - composerImages.length);
    try {
      const prepared = await Promise.all(Array.from(files).slice(0, available).map(prepareComposerImage));
      setComposerImages((current) => [...current, ...prepared].slice(0, 4));
      if (files.length > available) setAttachmentError("单次最多附加 4 张图片");
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const stopCurrent = async () => {
    if (!busy || stopping) return;
    setStopping(true);
    try {
      await stop();
    } finally {
      // 正常情况下 status 会马上离开 streaming；兜底让按钮不会永久卡在“停止中”。
      window.setTimeout(() => setStopping(false), 800);
    }
  };

  const SUGGESTIONS = ["我今天都干了什么？", "昨天下午我在看什么？", "帮我找一下出现过「预算」的画面"];

  return (
    <div className="ai-chat">
      <div className="ai-head">
        <div className="ai-model-quick-wrap">
          <button
            type="button"
            className="ai-head-model ai-head-model-button"
            title={`${chatCtx?.entry.name ?? ""} · ${chatCtx?.model ?? ""}（点击切换）`}
            disabled={busy}
            onClick={() => setShowModelPicker((value) => !value)}
          >
            <AiProviderLogo provider={chatCtx?.entry.provider} model={chatCtx?.model} size={16} />
            <span>{chatCtx?.entry.name}</span>
            <span className="ai-head-model-sep">·</span>
            <strong>{chatCtx?.model || "默认模型"}</strong>
            <span className="hm-caret">▾</span>
          </button>
          {showModelPicker && (
            <div className="ai-model-quick-popover">
              <label>
                <span>提供商</span>
                <Select
                  value={chatCtx?.entry.id ?? ""}
                  onChange={(providerId) => setQuickChatContext({ providerId })}
                  options={settings.providers.map((provider) => ({ value: provider.id, label: provider.name }))}
                />
              </label>
              <label>
                <span>模型</span>
                <ModelSelect
                  entry={chatCtx?.entry ?? null}
                  value={settings.contexts.chat?.model ?? ""}
                  onChange={(nextModel) => setQuickChatContext({ model: nextModel })}
                  placeholder="模型 ID"
                />
              </label>
              <button className="link-quiet" type="button" onClick={() => { setShowModelPicker(false); onReconfigure(); }}>
                管理提供商、价格与工具
              </button>
            </div>
          )}
        </div>
        {busy && (
          <span className="ai-live-state">
            <span className="ai-tool-spin" />
            {status === "submitted" ? "正在连接" : stopping ? "正在停止" : "正在响应"}
          </span>
        )}
        {messages.length > 0 && (
          <div className="ai-context-wrap">
            <button
              type="button"
              className={`ai-tokens${usedTokens > capTokens * 0.9 ? " warn" : ""}`}
              title={`对话上下文约 ${usedTokens} / ${capTokens} tokens`}
              onClick={() => setShowContext((value) => !value)}
            >
              {contextPercent}%
            </button>
            {showContext && (
              <div className="ai-context-popover">
                <div className="ai-context-title">
                  <strong>对话上下文</strong>
                  <span>{model || "默认模型"}</span>
                </div>
                <div className="ai-context-numbers">
                  <strong>{compactNumber(usedTokens)}</strong>
                  <span>/ {compactNumber(capTokens)} token</span>
                  <em>{contextPercent}%</em>
                </div>
                <div className="ai-context-bar">
                  <i className="user" style={{ width: `${Math.min(100, (tokenParts.user / capTokens) * 100)}%` }} />
                  <i className="assistant" style={{ width: `${Math.min(100, (tokenParts.assistant / capTokens) * 100)}%` }} />
                  <i className="reasoning" style={{ width: `${Math.min(100, (tokenParts.reasoning / capTokens) * 100)}%` }} />
                  <i className="tools" style={{ width: `${Math.min(100, (tokenParts.tools / capTokens) * 100)}%` }} />
                </div>
                <div className="ai-context-legend">
                  <span><i className="user" />用户 {compactNumber(tokenParts.user)}</span>
                  <span><i className="assistant" />回答 {compactNumber(tokenParts.assistant)}</span>
                  <span><i className="reasoning" />推理 {compactNumber(tokenParts.reasoning)}</span>
                  <span><i className="tools" />工具 {compactNumber(tokenParts.tools)}</span>
                </div>
                <div className="ai-context-usage">
                  <span>本会话接口累计</span>
                  <strong>输入 {compactNumber(conversationUsage.inputTokens ?? 0)}</strong>
                  <strong>输出 {compactNumber(conversationUsage.outputTokens ?? 0)}</strong>
                  {(conversationUsage.cacheReadTokens ?? 0) > 0 && <strong>缓存 {compactNumber(conversationUsage.cacheReadTokens!)}</strong>}
                  {conversationUsage.costUsd != null && <strong>{conversationUsage.costKind === "estimated" ? "约 " : ""}${conversationUsage.costUsd.toFixed(6)}</strong>}
                </div>
                <p>达到 90% 时发送前自动压缩；统计不按图片 base64 字符串误算。</p>
                <div className="ai-context-actions">
                  <button type="button" className="btn" disabled={busy || compacting || messages.length < 4} onClick={() => void compactNow()}>
                    {compacting ? "压缩中…" : "立即压缩"}
                  </button>
                  <button type="button" className="btn" onClick={() => { setShowContext(false); setShowLogs(true); }}>
                    查看调用日志
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        <button
          className="link-quiet ai-history-link"
          type="button"
          title="查看 AI 生成图片历史"
          onClick={() => {
            setShowLogs(false);
            setShowGeneratedHistory(true);
          }}
        >
          图片历史
        </button>
        <div className="hm-dd">
          <button className={`hm-pill${showList ? " open" : ""}`} onClick={() => setShowList((v) => !v)}>
            会话{convs.length > 0 ? `（${convs.length}）` : ""}
            <span className="hm-caret">▾</span>
          </button>
          {showList && (
            <div className="hm-menu hm-menu-right ai-conv-menu">
              <button
                className="hm-item hm-click"
                onClick={() => {
                  setShowList(false);
                  setConvId(null);
                  setMessages([]);
                  loggedTools.current.clear();
                  framesRef.current.clear();
                  localStorage.removeItem("sm_chat_cid");
                }}
              >
                ＋ 新建对话
              </button>
              {convs.map((c) => (
                <div className={`hm-item hm-click${c.id === convId ? " on" : ""}`} key={c.id}>
                  <button
                    className="ai-conv-open"
                    onClick={async () => {
                      setShowList(false);
                      setConvId(c.id);
                      loggedTools.current.clear();
                      framesRef.current.clear();
                      localStorage.setItem("sm_chat_cid", String(c.id));
                      const rows = await invoke<StoredMessage[]>("load_messages", {
                        conversationId: c.id,
                      }).catch(() => [] as StoredMessage[]);
                      setMessages(rows.map(toUiMessage));
                    }}
                  >
                    <span className="hm-item-name">{c.title || "未命名对话"}</span>
                    <span className="hm-count">{c.messageCount}</span>
                  </button>
                  <button
                    className="ai-conv-del"
                    title="重命名"
                    onClick={async () => {
                      const name = window.prompt("重命名对话", c.title || "");
                      if (name == null) return;
                      await invoke("rename_conversation", { conversationId: c.id, title: name }).catch(() => {});
                      void reloadConvs();
                    }}
                  >
                    ✎
                  </button>
                  <button
                    className="ai-conv-del"
                    title="删除对话"
                    onClick={async () => {
                      await invoke("delete_conversation", { conversationId: c.id }).catch(() => {});
                      if (c.id === convId) {
                        setConvId(null);
                        setMessages([]);
                        loggedTools.current.clear();
                        framesRef.current.clear();
                        localStorage.removeItem("sm_chat_cid");
                      }
                      void reloadConvs();
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <button className="link-quiet" style={{ margin: 0 }} onClick={onReconfigure}>
          配置
        </button>
      </div>

      <div className="ai-list" ref={listRef}>
        {messages.length === 0 && (
          <div className="ai-hello">
            <p className="ai-hello-title">问问你的屏幕记忆</p>
            <p className="hm-sub">回答会附带截图出处，点击缩略图可查看原图。</p>
            <div className="ai-sugs">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="ai-sug" onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, mi) => {
          const isActive = busy && m.role === "assistant" && mi === messages.length - 1;
          const hasAssistantText = (m.parts as any[]).some((p) => p.type === "text" && p.text?.trim());
          return (
          <div className={`ai-msg ai-msg-${m.role}${isActive ? " active" : ""}`} key={m.id}>
            {m.role === "assistant" && (
              <ThinkingTimeline
                parts={m.parts as any[]}
                active={isActive}
              />
            )}
            {(m.parts as any[]).map((p: any, i: number) => {
              if (p.type === "text") {
                if (m.role === "user") {
                  return (
                    <div className="ai-bubble" key={i}>
                      {p.text}
                    </div>
                  );
                }
                return (
                  <div className={isActive ? "ai-stream-text" : undefined} key={i}>
                    <TextWithEvidence text={p.text} frames={framesRef.current} icons={icons} onOpen={onOpenFrame} />
                    {isActive && i === m.parts.length - 1 && <span className="ai-stream-caret" />}
                  </div>
                );
              }
              if (p.type === "source-url") {
                return (
                  <a className="ai-source" href={p.url} target="_blank" rel="noreferrer" key={i}>
                    {p.title || p.url}
                  </a>
                );
              }
              if (p.type === "source-document") {
                return (
                  <span className="ai-source" title={p.filename || p.title || "文档来源"} key={i}>
                    {p.title || p.filename || "文档来源"}
                  </span>
                );
              }
              if (p.type === "file" && typeof p.mediaType === "string" && p.mediaType.startsWith("image/") && p.url) {
                return (
                  <button className="ai-file-image" type="button" key={i} onClick={() => setGeneratedPreview(p.url)}>
                    <img src={p.url} alt={p.filename || "AI 图片"} loading="lazy" />
                  </button>
                );
              }
              // reasoning / tool-* 由上面的 ThinkingTimeline 统一按时间线展示。
              return null;
            })}
            {isActive && !hasAssistantText && (
              <div className="ai-stream-placeholder">
                <span className="ai-stream-caret" />
              </div>
            )}
            {m.role === "assistant" && (
              <GeneratedImagesFromParts
                parts={m.parts as any[]}
                active={isActive}
                onPreview={(path) => setGeneratedPreview(path)}
              />
            )}
            {m.role === "assistant" && (
              <MessageStats
                message={m}
                fallback={{
                  providerId: chatCtx?.entry.id,
                  providerName: chatCtx?.entry.name,
                  providerType: chatCtx?.entry.provider,
                  model: chatCtx?.model || "默认模型",
                }}
              />
            )}
            {!isActive && (
              <div className="ai-msg-acts">
                <button
                  className="link-quiet"
                  title="复制内容"
                  onClick={() => {
                    const t = (m.parts as any[])
                      .filter((p) => p.type === "text")
                      .map((p) => p.text)
                      .join("");
                    void navigator.clipboard.writeText(t);
                  }}
                >
                  复制
                </button>
                {m.role === "user" && (
                  <button
                    className="link-quiet"
                    title="回填到输入框并删除此后的对话"
                    onClick={() => {
                      const t = (m.parts as any[])
                        .filter((p) => p.type === "text")
                        .map((p) => p.text)
                        .join("");
                      setInput(t);
                      setMessages(messages.slice(0, mi) as any);
                    }}
                  >
                    编辑重发
                  </button>
                )}
                {m.role === "assistant" && mi === messages.length - 1 && (
                  <button className="link-quiet" title="用同一个问题重新生成" onClick={() => void regenerate()}>
                    重新生成
                  </button>
                )}
                <button
                  className="link-quiet ai-msg-del"
                  title="删除这条消息"
                  onClick={() => setMessages(messages.filter((_, i) => i !== mi) as any)}
                >
                  删除
                </button>
              </div>
            )}
          </div>
          );
        })}
        {error && (
          <div className="st-error">
            {String(error.message || error)}
            <button className="link-quiet" onClick={() => clearError()}>
              知道了
            </button>
          </div>
        )}
      </div>

      <div className="ai-inputbar">
        {(composerImages.length > 0 || attachmentError) && (
          <div className="ai-composer-attachments">
            {composerImages.map((image) => (
              <div className="ai-composer-image" key={image.id} title={image.filename}>
                <img src={image.url} alt={image.filename} />
                <button
                  type="button"
                  aria-label={`移除 ${image.filename}`}
                  onClick={() => setComposerImages((current) => current.filter((item) => item.id !== image.id))}
                >
                  ×
                </button>
              </div>
            ))}
            {attachmentError && <span className="ai-attachment-error">{attachmentError}</span>}
          </div>
        )}
        <input
          ref={fileInputRef}
          className="ai-file-input"
          type="file"
          accept="image/*"
          multiple
          onChange={(event) => void pickImages(event.currentTarget.files)}
        />
        <button
          className="btn ai-attach"
          type="button"
          title={isCliProviderType(chatCtx?.entry.provider ?? "") ? "本地 CLI 对话暂不接收图片附件" : "添加图片（最多 4 张）"}
          disabled={busy || composerImages.length >= 4 || isCliProviderType(chatCtx?.entry.provider ?? "")}
          onClick={() => fileInputRef.current?.click()}
        >
          ＋图片
        </button>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="问点什么…（Enter 发送，Shift+Enter 换行）"
          rows={1}
          spellCheck={false}
        />
        {busy ? (
          <button className="btn ai-stop" onClick={() => void stopCurrent()} disabled={stopping}>
            {stopping ? "停止中…" : "停止"}
          </button>
        ) : (
          <button
            className="btn btn-primary"
            onClick={() => void send()}
            disabled={(!input.trim() && composerImages.length === 0) || compacting}
          >
            {compacting ? "压缩中…" : "发送"}
          </button>
        )}
      </div>
      {generatedPreview && (
        <div className="ai-generated-preview" role="dialog" aria-modal="true" onClick={() => setGeneratedPreview(null)}>
          <button className="ai-generated-preview-close" type="button" aria-label="关闭" onClick={() => setGeneratedPreview(null)}>
            ×
          </button>
          <img
            src={generatedPreview.startsWith("data:") || generatedPreview.startsWith("http") || generatedPreview.startsWith("asset:")
              ? generatedPreview
              : convertFileSrc(generatedPreview)}
            alt="AI 生成图片预览"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      )}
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
      {showGeneratedHistory && (
        <GeneratedImagesHistoryPanel
          onClose={() => setShowGeneratedHistory(false)}
          onPreview={(path) => {
            setShowGeneratedHistory(false);
            setGeneratedPreview(path);
          }}
        />
      )}
    </div>
  );
}

/* ---------------- 页面入口 ---------------- */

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
      onReconfigure={() => setEditing(true)}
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
  onReconfigure: () => void;
  onIntegrationsChanged: () => Promise<void>;
  catalogRevision: number;
}) {
  return <ChatView {...props} />;
});
