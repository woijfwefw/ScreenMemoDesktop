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
import {
  PROVIDER_PRESETS,
  emptySettings,
  entryReady,
  isContextConfigured,
  presetOf,
  resolveContext,
  type AiSettings,
  type ProviderEntry,
} from "../ai/provider";

const saveSettings = (s: AiSettings) => invoke("save_ai_settings", { settings: s }).catch(() => {});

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
  const [manual, setManual] = useState(false);
  const [err, setErr] = useState(false);

  useEffect(() => {
    setModels(null);
    setErr(false);
    if (!entry || !entryReady(entry)) return;
    let cancelled = false;
    const t = setTimeout(() => {
      fetchModels(entry)
        .then((ids) => !cancelled && setModels(sortModels(ids)))
        .catch(() => !cancelled && setErr(true));
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [entry?.id, entry?.apiKey, entry?.baseUrl, entry?.provider]);

  if (models && models.length > 0 && !manual) {
    const inList = models.includes(value);
    return (
      <select
        className="st-select ai-model-select"
        value={inList ? value : "__manual__"}
        onChange={(e) => {
          if (e.target.value === "__manual__") setManual(true);
          else onChange(e.target.value);
        }}
      >
        {!inList && value && <option value="__manual__">{value}（手动）</option>}
        {!inList && !value && <option value="__manual__">选择模型…</option>}
        {models.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
        <option value="__manual__">手动输入…</option>
      </select>
    );
  }
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={err ? "拉取失败，手动填模型 ID" : (placeholder ?? "模型 ID")}
      spellCheck={false}
      autoFocus={manual}
      onBlur={() => manual && value && setManual(false)}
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
  const preset = presetOf(draft.provider);
  const set = (patch: Partial<ProviderEntry>) => setDraft((d) => ({ ...d, ...patch }));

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
        <select className="st-select" value={draft.provider} onChange={(e) => pickType(e.target.value)}>
          {PROVIDER_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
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
      <label>
        <span>API 地址</span>
        <input
          value={draft.baseUrl}
          onChange={(e) => set({ baseUrl: e.target.value })}
          placeholder={preset.baseUrl || "https://your-gateway.example.com/v1"}
          spellCheck={false}
        />
      </label>
      {preset.needsKey && (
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

function ManagerView({
  settings,
  onChange,
  onDone,
}: {
  settings: AiSettings;
  onChange: (s: AiSettings) => void;
  onDone?: () => void;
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
    segments: ["动态归纳", "事件卡片归纳使用（需要支持看图的模型）"],
  };

  return (
    <div className="st-page">
      <h1 className="st-title">AI 提供商</h1>
      <p className="ph-desc" style={{ marginBottom: 18 }}>
        可配置多个提供商；「对话」与「动态归纳」各自选择提供商与模型。密钥只保存在本机（ai.json）。
      </p>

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
                  <select
                    className="st-select"
                    value={entry?.id ?? ""}
                    onChange={(e) => setContext(ctx, { providerId: e.target.value })}
                  >
                    {settings.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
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
  onOpen,
}: {
  text: string;
  frames: Map<number, FrameRow>;
  onOpen: (f: FrameRow) => void;
}) {
  const parts = useMemo(() => text.split(/(\[frame:\s*[\d\s,]+\])/g), [text]);
  return (
    <>
      {parts.map((seg, i) => {
        const m = seg.match(/^\[frame:\s*([\d\s,]+)\]$/);
        if (!m) {
          return seg ? (
            <div className="ai-md" key={i}>
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{seg}</ReactMarkdown>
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
              ) : (
                <span className="ai-evidence-miss" key={id}>
                  #{id}
                </span>
              );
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
  onOpenFrame,
  onReconfigure,
}: {
  settings: AiSettings;
  appName: (id: string | null) => string;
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

  const { messages, sendMessage, stop, status, error, clearError, setMessages } = useChat({ transport });
  const [input, setInput] = useState("");
  const busy = status === "submitted" || status === "streaming";
  const listRef = useRef<HTMLDivElement>(null);
  const chatCtx = resolveContext(settings, "chat");

  // 流式输出时贴底滚动（用户上翻超过一屏就不打扰）
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const send = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    clearError();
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
          <button className="link-quiet" style={{ margin: 0 }} onClick={() => setMessages([])}>
            清空对话
          </button>
        )}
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
        {messages.map((m) => (
          <div className={`ai-msg ai-msg-${m.role}`} key={m.id}>
            {m.parts.map((p: any, i: number) => {
              if (p.type === "text")
                return m.role === "user" ? (
                  <div className="ai-bubble" key={i}>
                    {p.text}
                  </div>
                ) : (
                  <TextWithEvidence key={i} text={p.text} frames={framesRef.current} onOpen={onOpenFrame} />
                );
              if (typeof p.type === "string" && p.type.startsWith("tool-")) {
                const name = p.type.slice(5);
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
              send();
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
          <button className="btn btn-primary" onClick={send} disabled={!input.trim()}>
            发送
          </button>
        )}
      </div>
    </div>
  );
}

/* ---------------- 页面入口 ---------------- */

export default function Ai({
  appName,
  onOpenFrame,
}: {
  appName: (id: string | null) => string;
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
    <MemoChat settings={settings} appName={appName} onOpenFrame={onOpenFrame} onReconfigure={() => setEditing(true)} />
  );
}

// 设置变化时整体重挂载（useChat 的 transport 在实例创建时捕获）
const MemoChat = memo(function MemoChat(props: {
  settings: AiSettings;
  appName: (id: string | null) => string;
  onOpenFrame: (f: FrameRow) => void;
  onReconfigure: () => void;
}) {
  return <ChatView key={JSON.stringify(props.settings)} {...props} />;
});
