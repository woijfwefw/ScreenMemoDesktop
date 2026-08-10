/**
 * AI 助手：基于屏幕记忆的对话问答 + 多提供商管理。
 *
 * 提供商模型对齐安卓端 ai_providers / ai_contexts：可配置多个命名提供商，
 * 「对话」与「动态归纳」两个用途各自绑定提供商与模型。
 * 对话经 Vercel AI SDK 的 DirectChatTransport 纯前端跑工具循环。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { useChat } from "@ai-sdk/react";
import { DirectChatTransport } from "ai";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { FrameRow } from "../types";
import { buildChatAgent } from "../ai/agent";
import { fetchModels, sortModels } from "../ai/models";
import { compactMessages, messagesTokens, capForModel, needsCompaction } from "../ai/budget";
import { Chart, parseChart, renderAppMarkers } from "../ai/render";
import { Combo, Select } from "../ui/Select";
import { detectCliAgents, verifyCliAgent, type CliAgentInfo } from "../ai/cliModel";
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
  type ProviderEntry,
} from "../ai/provider";

const saveSettings = (s: AiSettings) => invoke("save_ai_settings", { settings: s }).catch(() => {});

type Conversation = { id: number; title: string; model: string | null; updatedAt: number; messageCount: number };
type StoredMessage = { id: number; role: string; content: string; partsJson: string | null; createdAt: number };

/** 落库：正文用于重放，工具活动等结构化片段原样存 parts_json */
function toStored(m: any): Omit<StoredMessage, "id"> {
  const text = (m.parts ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("");
  const others = (m.parts ?? []).filter((p: any) => p.type !== "text");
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
  return {
    id: `db_${r.id}`,
    role: r.role,
    parts: [...(r.content ? [{ type: "text", text: r.content }] : []), ...extra],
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

  const update = (next: AiSettings) => {
    onChange(next);
    void saveSettings(next);
  };

  const upsertProvider = (e: ProviderEntry) => {
    const exists = settings.providers.some((p) => p.id === e.id);
    const providers = exists
      ? settings.providers.map((p) => (p.id === e.id ? e : p))
      : [...settings.providers, e];
    // 首个提供商自动绑定到两个用途
    const contexts = { ...settings.contexts };
    for (const ctx of ["chat", "segments"] as const) {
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

  const setContext = (ctx: "chat" | "segments", patch: Partial<{ providerId: string; model: string }>) => {
    const cur = settings.contexts[ctx] ?? { providerId: settings.providers[0]?.id ?? "", model: "" };
    // 换提供商时清空模型（各家模型列表不同）
    const next = { ...cur, ...patch };
    if (patch.providerId && patch.providerId !== cur.providerId) next.model = "";
    update({ ...settings, contexts: { ...settings.contexts, [ctx]: next } });
  };

  const CTX_LABELS: Record<"chat" | "segments", [string, string]> = {
    chat: ["对话", "AI 助手问答使用"],
    segments: ["动态归纳", "事件卡片归纳使用（需要能看图：API 视觉模型，或本地 CLI）"],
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
          {(["chat", "segments"] as const).map((ctx) => {
            const sel = settings.contexts[ctx];
            const entry = settings.providers.find((p) => p.id === sel?.providerId) ?? settings.providers[0];
            return (
              <div className="st-row" key={ctx}>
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
                    placeholder={ctx === "segments" ? "留空 = 跟随对话模型" : "模型 ID"}
                  />
                </span>
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}

function ManagerView({
  settings,
  onChange,
  onDone,
}: {
  settings: AiSettings;
  onChange: (s: AiSettings) => void;
  onDone?: () => void;
}) {
  return (
    <div className="st-page">
      <h1 className="st-title">AI 提供商</h1>
      <p className="ph-desc" style={{ marginBottom: 18 }}>
        可配置多个提供商；「对话」与「动态归纳」各自选择提供商与模型。密钥只保存在本机（ai.json）。
      </p>
      <AiConfigCards settings={settings} onChange={onChange} />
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
  // chart-v1 代码块先抽出来单独渲染，其余按 Markdown 走
  const blocks = useMemo(() => text.split(/```chart-v1\s*([\s\S]*?)```/g), [text]);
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
  const parts = useMemo(
    () => text.split(/(\[frame:\s*[\d\s,]+\]|【frame:\s*[\d\s,]+】|(?:^|(?<=[\s，。；：)])）?)#\d{1,7}\b)/g),
    [text],
  );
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
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{seg}</ReactMarkdown>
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
                  <img src={convertFileSrc(f.absPath)} loading="lazy" alt="" />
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
  get_frame_text: "细读帧",
  current_time: "看了下时间",
};

function toolSummary(part: any): string {
  const input = part.input ?? {};
  switch (part.type) {
    case "tool-search_memory": {
      const n = part.output?.count;
      return `「${input.query ?? "…"}」${n != null ? ` · 命中 ${n} 帧` : ""}`;
    }
    case "tool-list_time_range": {
      const n = part.output?.total_count;
      return `${input.start_local ?? "…"} → ${input.end_local ?? "…"}${n != null ? ` · ${n} 帧` : ""}`;
    }
    case "tool-get_frame_text":
      return (input.ids ?? []).map((i: number) => `#${i}`).join(" ");
    default:
      return "";
  }
}

/* ---------------- 对话主体 ---------------- */

function ChatView({
  settings,
  appName,
  icons,
  onOpenFrame,
  onReconfigure,
}: {
  settings: AiSettings;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onReconfigure: () => void;
}) {
  // 工具取到的帧缓存：id → FrameRow，证据引用据此渲染缩略图
  const framesRef = useRef(new Map<number, FrameRow>());
  const [, bumpFrames] = useState(0);
  const collectFrames = useCallback((rows: FrameRow[]) => {
    rows.forEach((f) => framesRef.current.set(f.id, f));
    bumpFrames((v) => v + 1);
  }, []);

  const transport = useMemo(
    () =>
      new DirectChatTransport({
        agent: buildChatAgent(settings, { appName, onFrames: collectFrames }),
      }),
    [settings, appName, collectFrames],
  );

  const { messages, sendMessage, stop, status, error, clearError, setMessages, regenerate } = useChat({ transport });
  const [input, setInput] = useState("");
  const [convId, setConvId] = useState<number | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [showList, setShowList] = useState(false);
  const restoredRef = useRef(false);
  const loggedTools = useRef(new Set<string>());
  const busy = status === "submitted" || status === "streaming";
  const listRef = useRef<HTMLDivElement>(null);
  const chatCtx = resolveContext(settings, "chat");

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

  // 流式输出时贴底滚动（用户上翻超过一屏就不打扰）
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const [compacting, setCompacting] = useState(false);
  const model = chatCtx?.model ?? "";
  const usedTokens = useMemo(() => messagesTokens(messages), [messages]);
  const capTokens = useMemo(() => capForModel(model), [model]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy || compacting) return;
    setInput("");
    clearError();
    // 超过上限 90% 先压缩历史（对齐安卓 preflight compaction），再发送
    if (needsCompaction(messages, model)) {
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
    void sendMessage({ text });
  };

  const SUGGESTIONS = ["我今天都干了什么？", "昨天下午我在看什么？", "帮我找一下出现过「预算」的画面"];

  return (
    <div className="ai-chat">
      <div className="ai-head">
        <span className="ai-head-model" title={`${chatCtx?.entry.name ?? ""} · ${chatCtx?.model ?? ""}`}>
          {chatCtx?.entry.name} · {chatCtx?.model}
        </span>
        {messages.length > 0 && (
          <span
            className={`ai-tokens${usedTokens > capTokens * 0.9 ? " warn" : ""}`}
            title={`已用约 ${usedTokens} / ${capTokens} tokens（超过 90% 会自动压缩历史）`}
          >
            {Math.round((usedTokens / capTokens) * 100)}%
          </span>
        )}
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
                <button key={s} className="ai-sug" onClick={() => void sendMessage({ text: s })}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, mi) => (
          <div className={`ai-msg ai-msg-${m.role}`} key={m.id}>
            {m.parts.map((p: any, i: number) => {
              if (p.type === "text")
                return m.role === "user" ? (
                  <div className="ai-bubble" key={i}>
                    {p.text}
                  </div>
                ) : (
                  <TextWithEvidence key={i} text={p.text} frames={framesRef.current} icons={icons} onOpen={onOpenFrame} />
                );
              if (typeof p.type === "string" && p.type.startsWith("tool-")) {
                const name = p.type.slice(5);
                // 完成的工具调用落库一次（对齐安卓 ai_tool_call_details）
                if (p.state === "output-available" && convId != null && !loggedTools.current.has(`${m.id}:${i}`)) {
                  loggedTools.current.add(`${m.id}:${i}`);
                  void invoke("save_tool_call", {
                    conversationId: convId,
                    call: {
                      toolName: name,
                      argumentsJson: JSON.stringify(p.input ?? {}),
                      resultSummary: toolSummary(p).slice(0, 500),
                      durationMs: null,
                    },
                  }).catch(() => {});
                }
                const running = p.state === "input-streaming" || p.state === "input-available";
                return (
                  <div className={`ai-tool${running ? " run" : ""}`} key={i}>
                    <span className="ai-tool-name">{TOOL_LABELS[name] ?? name}</span>
                    <span className="ai-tool-sum">{toolSummary(p)}</span>
                    {running && <span className="ai-tool-spin" />}
                  </div>
                );
              }
              return null;
            })}
            {!busy && (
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
        ))}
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
          <button className="btn" onClick={() => void stop()}>
            停止
          </button>
        ) : (
          <button className="btn btn-primary" onClick={() => void send()} disabled={!input.trim() || compacting}>
            {compacting ? "压缩中…" : "发送"}
          </button>
        )}
      </div>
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
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    invoke<AiSettings>("ai_settings")
      .then((s) => {
        setSettings(s);
        if (!isContextConfigured(s, "chat")) setEditing(true);
      })
      .catch(() => setSettings(emptySettings()));
  }, []);

  if (!settings) return null;

  if (editing || !isContextConfigured(settings, "chat")) {
    return (
      <ManagerView
        settings={settings}
        onChange={setSettings}
        onDone={isContextConfigured(settings, "chat") ? () => setEditing(false) : undefined}
      />
    );
  }

  return (
    <MemoChat
      settings={settings}
      appName={appName}
      icons={icons}
      onOpenFrame={onOpenFrame}
      onReconfigure={() => setEditing(true)}
    />
  );
}

// 设置变化时整体重挂载（useChat 的 transport 在实例创建时捕获）
const MemoChat = memo(function MemoChat(props: {
  settings: AiSettings;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  onOpenFrame: (f: FrameRow) => void;
  onReconfigure: () => void;
}) {
  return <ChatView key={JSON.stringify(props.settings)} {...props} />;
});
