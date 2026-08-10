/**
 * AI 助手：基于屏幕记忆的对话问答。
 *
 * 纯前端跑通 Vercel AI SDK 的工具循环（DirectChatTransport，无自建后端），
 * 模型经工具检索本地 SQLite，回答里的 [frame: id] 引用渲染成截图缩略图，点击进查看器。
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
import { PROVIDER_PRESETS, isConfigured, presetOf, type AiSettings } from "../ai/provider";

/* ---------------- 配置面板 ---------------- */

type ModelFetchState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; models: string[] }
  | { kind: "error"; message: string };

function ConfigPanel({
  value,
  onSaved,
  onCancel,
}: {
  value: AiSettings;
  onSaved: (s: AiSettings) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<AiSettings>(value);
  const [fetchState, setFetchState] = useState<ModelFetchState>({ kind: "idle" });
  const [showKey, setShowKey] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const preset = presetOf(draft.provider);
  const set = (patch: Partial<AiSettings>) => setDraft((d) => ({ ...d, ...patch }));

  const pickProvider = (id: string) => {
    const p = presetOf(id);
    setFetchState({ kind: "idle" });
    setDraft((d) => ({
      ...d,
      provider: id,
      baseUrl: p.baseUrl,
      model: p.models[0] ?? "",
    }));
  };

  // 凭据齐了就自动拉取模型列表（防抖 700ms；改 key/URL/提供商都会重拉）
  const canFetch = (preset.needsKey ? draft.apiKey.trim().length > 0 : true) && !!(draft.baseUrl.trim() || preset.baseUrl);
  useEffect(() => {
    if (!canFetch) {
      setFetchState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setFetchState({ kind: "loading" });
    const t = setTimeout(() => {
      fetchModels(draft)
        .then((ids) => {
          if (cancelled) return;
          const models = sortModels(ids);
          setFetchState({ kind: "ok", models });
          // 当前值不在列表里且为空/预设默认时，自动选第一个
          if (models.length > 0 && !models.includes(draft.model)) {
            setDraft((d) => (models.includes(d.model) ? d : { ...d, model: models[0] }));
          }
        })
        .catch((e) => {
          if (!cancelled) setFetchState({ kind: "error", message: String(e?.message ?? e) });
        });
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.provider, draft.apiKey, draft.baseUrl, canFetch, retryTick]);

  const fetched = fetchState.kind === "ok" ? fetchState.models : null;

  const save = () => {
    invoke("save_ai_settings", { settings: draft }).catch(() => {});
    onSaved(draft);
  };

  // 手动输入回退（下拉里选「手动输入…」切回文本框）
  const [manualFields, setManualFields] = useState<{ model: boolean; segmentsModel: boolean }>({
    model: false,
    segmentsModel: false,
  });

  /** 模型选择框：拉到列表就用下拉（含手动输入回退），否则文本框 + 建议 */
  const renderModelField = (field: "model" | "segmentsModel", placeholder: string, allowEmpty?: boolean) => {
    const val = draft[field];
    const manual = manualFields[field];
    if (fetched != null && fetched.length > 0 && !manual) {
      const inList = val === "" ? !!allowEmpty : fetched.includes(val);
      return (
        <select
          className="st-select ai-model-select"
          value={inList ? val : "__manual__"}
          onChange={(e) => {
            if (e.target.value === "__manual__") setManualFields((m) => ({ ...m, [field]: true }));
            else set({ [field]: e.target.value } as Partial<AiSettings>);
          }}
        >
          {allowEmpty && <option value="">跟随对话模型</option>}
          {!inList && val !== "" && <option value="__manual__">{val}（手动）</option>}
          {fetched.map((m) => (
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
        value={val}
        onChange={(e) => set({ [field]: e.target.value } as Partial<AiSettings>)}
        list={field === "model" ? "ai-models" : undefined}
        placeholder={placeholder}
        spellCheck={false}
        autoFocus={manual}
        onBlur={() => manual && val && setManualFields((m) => ({ ...m, [field]: false }))}
      />
    );
  };

  return (
    <section className="card st-card ai-config">
      <div className="st-card-head">AI 提供商</div>
      <p className="st-note">
        密钥只保存在本机数据目录（ai.json），请求从本机直连提供商，不经过任何中转。
      </p>
      <div className="ai-form">
        <label>
          <span>提供商</span>
          <select className="st-select" value={draft.provider} onChange={(e) => pickProvider(e.target.value)}>
            {PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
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
              <button
                type="button"
                className="ai-eye"
                title={showKey ? "隐藏密钥" : "显示密钥"}
                onClick={() => setShowKey((v) => !v)}
              >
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
        <label>
          <span>对话模型</span>
          {renderModelField("model", preset.models[0] ?? "模型 ID")}
          <datalist id="ai-models">
            {preset.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
        <label>
          <span>动态归纳模型</span>
          {renderModelField("segmentsModel", "留空 = 跟随对话模型（需要支持看图）", true)}
        </label>
        <div className="ai-fetch-state">
          {fetchState.kind === "loading" && (
            <>
              <span className="ai-tool-spin" /> 正在拉取模型列表…
            </>
          )}
          {fetchState.kind === "ok" && <>已拉取 {fetchState.models.length} 个模型，下拉选择即可</>}
          {fetchState.kind === "error" && (
            <>
              <span className="ai-fetch-err">
                {/^HTTP 401$/.test(fetchState.message)
                  ? "网关拒绝了密钥（HTTP 401）：请核对 API Key 是否完整有效；个别网关的模型列表接口需要额外权限，可手动填写模型 ID 继续使用"
                  : `拉取模型失败（${fetchState.message}），可手动填写模型 ID`}
              </span>
              <button className="link-quiet" style={{ margin: 0, flex: "none" }} onClick={() => setRetryTick((v) => v + 1)}>
                重试
              </button>
            </>
          )}
        </div>
      </div>
      <div className="ai-form-actions">
        {onCancel && (
          <button className="btn" onClick={onCancel}>
            取消
          </button>
        )}
        <button className="btn btn-primary" onClick={save} disabled={!isConfigured(draft)}>
          保存
        </button>
      </div>
    </section>
  );
}

/* ---------------- 消息渲染 ---------------- */

/** 把文本按 [frame: 12] / [frame: 12, 15] 切开，引用渲染成缩略图链 */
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
        <span className="ai-head-model" title={`${presetOf(settings.provider).label} · ${settings.model}`}>
          {presetOf(settings.provider).label} · {settings.model}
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
        if (!isConfigured(s)) setEditing(true);
      })
      .catch(() => setSettings({ provider: "openai", apiKey: "", baseUrl: "", model: "", segmentsModel: "" }));
  }, []);

  if (!settings) return null;

  if (editing || !isConfigured(settings)) {
    return (
      <div className="st-page">
        <h1 className="st-title">AI 助手</h1>
        {!isConfigured(settings) && (
          <p className="ph-desc" style={{ marginBottom: 18 }}>
            配置一个 AI 提供商，就可以用自然语言问你的屏幕记忆了——回答自带截图出处。
          </p>
        )}
        <ConfigPanel
          value={settings}
          onSaved={(s) => {
            setSettings(s);
            setEditing(false);
          }}
          onCancel={isConfigured(settings) ? () => setEditing(false) : undefined}
        />
      </div>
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
