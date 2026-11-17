import { useCallback, useEffect, useRef, useState } from "react";
import { Checkbox } from "../ui/Checkbox";
import { Button } from "../ui/Button";
import { invoke } from "../platform";
import { tf, useT } from "../i18n";
import logoUrl from "../assets/logo.png";

const IS_MAC = navigator.userAgent.includes("Mac");
const TOTAL = 6;

type AppInfo = { id: string; name: string; path?: string | null };
/** 浏览器预览环境（无桌面后端）时的演示列表 */
const DEMO_APPS: AppInfo[] = [
  { id: "com.tencent.xinWeChat", name: "微信" },
  { id: "com.tencent.qq", name: "QQ" },
  { id: "com.google.Chrome", name: "Chrome" },
  { id: "com.apple.Safari", name: "Safari" },
  { id: "com.apple.mail", name: "邮件" },
];

/** 胶片时间线是贯穿整个引导的舞台，每一步以不同状态与它互动 */
type StripMode = "drift" | "privacy" | "search" | "paused";

/* 像素星：logo 母题（四方块十字），背景点缀 */
function Sparkle({ size = 14, style }: { size?: number; style?: React.CSSProperties }) {
  const u = size / 3;
  return (
    <svg className="ob-sparkle" width={size} height={size} style={style} aria-hidden>
      <rect x={u} y={0} width={u} height={u} fill="currentColor" />
      <rect x={0} y={u} width={u} height={u} fill="currentColor" />
      <rect x={u * 2} y={u} width={u} height={u} fill="currentColor" />
      <rect x={u} y={u * 2} width={u} height={u} fill="currentColor" />
    </svg>
  );
}

const STROKE = {
  fill: "none" as const,
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

const IconLock = (
  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
    <rect x="4" y="9" width="12" height="8" rx="2" {...STROKE} />
    <path d="M7 9 V6.5 a3 3 0 0 1 6 0 V9" {...STROKE} />
  </svg>
);
const IconOff = (
  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
    <path d="M5.5 4 C4 5.5 3 7.6 3 10 a7 7 0 0 0 14 0 c0-2.4-1-4.5-2.5-6" {...STROKE} />
    <path d="M10 2.5 V9" {...STROKE} />
  </svg>
);
const IconEye = (
  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
    <path d="M2.5 10 C4.5 6 7 4.5 10 4.5 s5.5 1.5 7.5 5.5 c-2 4-4.5 5.5-7.5 5.5 S4.5 14 2.5 10 Z" {...STROKE} />
    <circle cx="10" cy="10" r="2.4" {...STROKE} />
    <path d="M4 16 L16 4" {...STROKE} />
  </svg>
);
const IconDisplay = (
  <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden>
    <rect x="2.5" y="3.5" width="17" height="12" rx="2.5" {...STROKE} strokeWidth={2} />
    <path d="M8 19 h6" {...STROKE} strokeWidth={2} />
    <circle cx="16" cy="7" r="1.6" fill="var(--accent)" stroke="none" />
  </svg>
);
const IconPlay = (
  <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden>
    <path d="M7 5 L17 11 L7 17 Z" {...STROKE} strokeWidth={2} />
  </svg>
);
const IconImport = (
  <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden>
    <rect x="6" y="2.5" width="10" height="17" rx="2.5" {...STROKE} strokeWidth={2} />
    <path d="M11 7 v6 M8.5 10.5 L11 13 l2.5-2.5" {...STROKE} strokeWidth={2} />
  </svg>
);
const IconMagnifier = (
  <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden style={{ color: "var(--text-muted)" }}>
    <circle cx="9" cy="9" r="5.5" {...STROKE} />
    <path d="M13.5 13.5 L17.5 17.5" {...STROKE} strokeWidth={2.2} />
  </svg>
);
const BadgeEyeOff = (
  <svg width="11" height="11" viewBox="0 0 20 20" aria-hidden>
    <path d="M2.5 10 C4.5 6 7 4.5 10 4.5 s5.5 1.5 7.5 5.5 c-2 4-4.5 5.5-7.5 5.5 S4.5 14 2.5 10 Z" {...STROKE} strokeWidth={2.4} />
    <path d="M4 16 L16 4" {...STROKE} strokeWidth={2.4} />
  </svg>
);
const BadgeLock = (
  <svg width="10" height="10" viewBox="0 0 20 20" aria-hidden>
    <rect x="4" y="9" width="12" height="8" rx="2" {...STROKE} strokeWidth={2.4} />
    <path d="M7 9 V6.5 a3 3 0 0 1 6 0 V9" {...STROKE} strokeWidth={2.4} />
  </svg>
);

/* 帧骨架：模拟不同的屏幕形态 */
function FrameContent({ kind, query }: { kind: string; query?: string }) {
  switch (kind) {
    case "chat":
      return (
        <>
          <i className="dim" style={{ width: "52%", height: 8, borderRadius: 5 }} />
          <i style={{ width: "44%", height: 8, borderRadius: 5, alignSelf: "flex-end", background: "var(--accent-soft)", opacity: 1 }} />
          <i className="dim" style={{ width: "38%", height: 8, borderRadius: 5 }} />
        </>
      );
    case "code":
      return (
        <>
          <i className="ink" style={{ width: "46%" }} />
          <i style={{ width: "62%", marginLeft: "12%" }} />
          <i className="dim" style={{ width: "40%", marginLeft: "12%" }} />
          <i style={{ width: "30%" }} />
        </>
      );
    case "article":
      return (
        <>
          <i style={{ width: "64%", height: 6, background: "var(--text-muted)" }} />
          <i className="dim" style={{ width: "88%" }} />
          <i className="dim" style={{ width: "76%" }} />
          <i style={{ width: "100%", height: 16, borderRadius: 4, opacity: 0.45 }} />
        </>
      );
    case "video":
      return (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ flex: 1, borderRadius: 5, background: "var(--bg-raised)", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <span style={{ display: "block", width: 0, height: 0, borderLeft: "8px solid var(--text-muted)", borderTop: "5px solid transparent", borderBottom: "5px solid transparent", marginLeft: 2 }} />
          </div>
          <div style={{ position: "relative", height: 3, borderRadius: 2, background: "var(--border-strong)" }}>
            <span style={{ position: "absolute", left: "62%", top: -1.5, width: 6, height: 6, borderRadius: "50%", background: "var(--accent)" }} />
          </div>
        </div>
      );
    case "table":
      return (
        <div style={{ flex: 1, display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gridTemplateRows: "6px 1fr 1fr", gap: 4 }}>
          {[...Array(9)].map((_, i) => (
            <span key={i} style={{ borderRadius: 3, background: i < 3 ? "var(--text-muted)" : "var(--bg-raised)", opacity: i < 3 ? 0.55 : 1 }} />
          ))}
        </div>
      );
    case "terminal":
      return (
        <div style={{ flex: 1, margin: "-10px -12px", background: "#2E2D2A", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
          <i style={{ width: "40%", background: "rgba(250,249,245,.45)" }} />
          <i style={{ width: "68%", background: "rgba(250,249,245,.25)" }} />
          <i style={{ width: "26%", background: "var(--accent)", opacity: 0.85 }} />
        </div>
      );
    case "chart":
      return (
        <div style={{ flex: 1, display: "flex", alignItems: "flex-end", gap: 5, paddingBottom: 2 }}>
          {[38, 62, 46, 78, 30, 56].map((h, i) => (
            <span key={i} style={{ flex: 1, height: `${h}%`, borderRadius: "2px 2px 0 0", background: i === 3 ? "var(--accent-soft)" : "var(--bg-raised)", border: "1px solid var(--border)", borderBottom: "none" }} />
          ))}
        </div>
      );
    case "browser":
      return (
        <>
          <i style={{ width: "100%", height: 6, borderRadius: 3, opacity: 0.5 }} />
          <i className="dim" style={{ width: "72%", marginTop: 2 }} />
          <i className="dim" style={{ width: "84%" }} />
          <i className="dim" style={{ width: "56%" }} />
        </>
      );
    case "hit":
      return query ? (
        <>
          <i className="dim" style={{ width: "78%" }} />
          <span className="ob-hit-chip">{query}</span>
          <i className="dim" style={{ width: "70%" }} />
        </>
      ) : (
        <>
          <i className="dim" style={{ width: "78%" }} />
          <i className="hit" style={{ width: "58%" }} />
          <i className="dim" style={{ width: "70%" }} />
          <i className="dim" style={{ width: "42%" }} />
        </>
      );
    default:
      return (
        <>
          <i style={{ width: "70%" }} />
          <i className="dim" style={{ width: "52%" }} />
          <i className="dim" style={{ width: "62%" }} />
        </>
      );
  }
}

const STRIP_FRAMES: { t: string; kind: string; w: number }[] = [
  { t: "09:00", kind: "browser", w: 104 },
  { t: "09:47", kind: "code", w: 112 },
  { t: "10:32", kind: "chat", w: 100 },
  { t: "11:15", kind: "table", w: 108 },
  { t: "12:03", kind: "article", w: 100 },
  { t: "13:28", kind: "video", w: 118 },
  { t: "14:10", kind: "hit", w: 104 },
  { t: "15:41", kind: "terminal", w: 112 },
  { t: "16:22", kind: "chart", w: 106 },
  { t: "17:56", kind: "notes", w: 98 },
];
const HIT_INDEX = 6;
const BLUR_INDEX = 2;  // 隐私步：被排除的聊天帧
const LOCK_INDEX = 5;  // 隐私步：加锁的帧

function MemoryStrip({ mode, query }: { mode: StripMode; query: string }) {
  const seeking = mode === "search" && query.length > 0;
  const containerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const hitRef = useRef<HTMLDivElement>(null);
  const s = useRef({ offset: 0, dragging: false, lastX: 0 });
  const live = useRef({ mode, seeking });
  const [dragging, setDragging] = useState(false);
  live.current = { mode, seeking };

  useEffect(() => {
    const track = trackRef.current;
    const container = containerRef.current;
    if (!track || !container) return;
    const st = s.current;
    let raf = 0;
    let fallback: ReturnType<typeof setInterval> | undefined;
    let lastTick = performance.now();
    let last = performance.now();
    const step = (now: number) => {
      lastTick = now;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const half = track.scrollWidth / 2; // 每帧读取，布局/字体就绪前为 0 时跳过
      if (!half) {
        raf = requestAnimationFrame(step);
        return;
      }
      const { mode: m, seeking: seek } = live.current;
      if (!st.dragging) {
        if (seek && hitRef.current) {
          // 搜索命中：把命中帧平滑推到播放头（容器中心）下
          const wrap = hitRef.current;
          let target = container.clientWidth / 2 - (wrap.offsetLeft + wrap.offsetWidth / 2);
          while (target > 0) target -= half;
          while (target <= -half) target += half;
          st.offset += (target - st.offset) * Math.min(1, dt * 5);
        } else {
          // 常态自滚动；未授权的灰色状态也保持慢速流动
          st.offset -= (m === "paused" ? 8 : 20) * dt;
        }
      }
      if (st.offset <= -half) st.offset += half;
      if (st.offset > 0) st.offset -= half;
      track.style.transform = `translateX(${st.offset}px)`;
      if (!fallback) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    // 兜底：环境不派发动画帧时（节流/挂起），降级为定时器驱动
    const watchdog = setInterval(() => {
      if (performance.now() - lastTick > 400 && !fallback) {
        cancelAnimationFrame(raf);
        fallback = setInterval(() => step(performance.now()), 16);
      }
    }, 200);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(watchdog);
      if (fallback) clearInterval(fallback);
    };
  }, []);

  const renderFrames = (copy: number) =>
    STRIP_FRAMES.map((f, fi) => {
      const blurred = mode === "privacy" && fi === BLUR_INDEX;
      const locked = mode === "privacy" && fi === LOCK_INDEX;
      const isHit = fi === HIT_INDEX;
      return (
        <div
          className={`ob-frame-wrap${isHit ? " hit-wrap" : ""}`}
          key={`${copy}-${fi}`}
          ref={copy === 0 && isHit ? hitRef : undefined}
        >
          <div
            className={`ob-frame${blurred ? " excluded" : ""}`}
            style={{ width: f.w, position: "relative" }}
          >
            <div className={blurred ? "ob-frame-inner blurred" : "ob-frame-inner"}>
              <FrameContent kind={f.kind} query={isHit ? query : undefined} />
            </div>
            {blurred && (
              <span className="ob-frame-tag">
                <span>{BadgeEyeOff} 已排除</span>
              </span>
            )}
            {locked && (
              <span className="ob-frame-tag">
                <span>{BadgeLock} 仅本机</span>
              </span>
            )}
          </div>
          <div className="ob-ticks">
            {[...Array(7)].map((_, i) => (
              <span key={i} className={i === 3 ? "major" : undefined} />
            ))}
          </div>
          <span className="ob-frame-time">{f.t}</span>
        </div>
      );
    });

  return (
    <div
      ref={containerRef}
      className={`ob-strip ob-anim mode-${mode}${seeking ? " searching" : ""}${dragging ? " dragging" : ""}`}
      style={{ "--i": 5 } as React.CSSProperties}
      aria-hidden
      onPointerDown={(e) => {
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        document.body.classList.add("ob-noselect");
        s.current.dragging = true;
        s.current.lastX = e.clientX;
        setDragging(true);
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!s.current.dragging) return;
        s.current.offset += e.clientX - s.current.lastX;
        s.current.lastX = e.clientX;
      }}
      onPointerUp={() => {
        document.body.classList.remove("ob-noselect");
        s.current.dragging = false;
        setDragging(false);
      }}
      onPointerCancel={() => {
        document.body.classList.remove("ob-noselect");
        s.current.dragging = false;
        setDragging(false);
      }}
    >
      <div className="ob-strip-track" ref={trackRef}>
        {renderFrames(0)}
        {renderFrames(1)}
      </div>
      <span className="ob-strip-playhead" />
    </div>
  );
}

/* 欢迎页标题逐字入场 */
function CharTitle({ text }: { text: string }) {
  return (
    <h1 className="ob-display" aria-label={text}>
      {Array.from(text).map((ch, i) => (
        <span key={i} className="ob-char" style={{ animationDelay: `${i * 26}ms` }} aria-hidden>
          {ch}
        </span>
      ))}
    </h1>
  );
}

const STEP_MODES: StripMode[] = [
  "drift",
  "privacy",
  "search",
  IS_MAC ? "paused" : "drift",
  "privacy",
  "drift",
];

export default function Onboarding({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [step, setStep] = useState(0);
  const [query, setQuery] = useState("");
  const [pct, setPct] = useState(0);
  const [permGranted, setPermGranted] = useState<boolean | null>(null);
  const [apps, setApps] = useState<AppInfo[] | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [appFilter, setAppFilter] = useState("");
  const [icons, setIcons] = useState<Record<string, string>>({});

  // 记录范围步：拉取本机已安装应用 + 已保存的排除规则
  useEffect(() => {
    if (step !== 4 || apps !== null) return;
    (async () => {
      try {
        const [list, saved] = await Promise.all([
          invoke<AppInfo[]>("list_installed_apps"),
          invoke<string[]>("load_capture_rules"),
        ]);
        setApps(list.length > 0 ? list : DEMO_APPS);
        setExcluded(new Set(saved));
        // 图标异步补齐（有磁盘缓存，二次进入秒出）
        for (const a of list) {
          if (!a.path) continue;
          invoke<string | null>("app_icon", { id: a.id, path: a.path })
            .then((b64) => {
              if (b64) setIcons((prev) => ({ ...prev, [a.id]: b64 }));
            })
            .catch(() => {});
        }
      } catch {
        setApps(DEMO_APPS); // 浏览器预览环境
      }
    })();
  }, [step, apps]);

  const saveExcluded = (next: Set<string>) => {
    invoke("save_capture_rules", { excluded: [...next] }).catch(() => {});
    return next;
  };

  const toggleApp = (id: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return saveExcluded(next);
    });
  };

  const visibleApps = (apps ?? []).filter(
    (a) =>
      !appFilter ||
      a.name.toLowerCase().includes(appFilter.toLowerCase()) ||
      a.id.toLowerCase().includes(appFilter.toLowerCase()),
  );

  /** 全选：勾上当前可见的所有应用（从排除集中移除） */
  const selectAllVisible = () => {
    setExcluded((prev) => {
      const next = new Set(prev);
      visibleApps.forEach((a) => next.delete(a.id));
      return saveExcluded(next);
    });
  };

  /** 反选：当前可见应用的勾选状态取反 */
  const invertVisible = () => {
    setExcluded((prev) => {
      const next = new Set(prev);
      visibleApps.forEach((a) => {
        if (next.has(a.id)) next.delete(a.id);
        else next.add(a.id);
      });
      return saveExcluded(next);
    });
  };

  // 权限步：每 2 秒向系统查询屏幕录制权限的真实状态
  useEffect(() => {
    if (step !== 3 || !IS_MAC) return;
    let alive = true;
    const check = () =>
      invoke<boolean>("screen_permission_granted")
        .then((v) => alive && setPermGranted(v))
        .catch(() => alive && setPermGranted(null)); // 浏览器预览环境
    check();
    const timer = setInterval(check, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [step]);

  const next = useCallback(
    () => (step === TOTAL - 1 ? onDone() : setStep((s) => s + 1)),
    [step, onDone],
  );
  const back = useCallback(() => setStep((s) => Math.max(0, s - 1)), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return; // 输入框内不拦截按键
      // 焦点在按钮 / 链接 / 文本框等可交互元素上时 Enter 由它自己处理（按钮是原生 click），这里再 next() 会连跳两步
      const interactive =
        e.target instanceof Element &&
        e.target.closest("button, a[href], input, textarea, select, [role=button], [role=link], [contenteditable]") !== null;
      if (e.key === "Enter" && !interactive) next();
      if (e.key === "ArrowLeft" || e.key === "Escape") back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next, back]);

  // 离开搜索步时清空演示查询
  useEffect(() => {
    if (step !== 2) setQuery("");
  }, [step]);

  // 隐私步：100% 数字动态涨到位
  useEffect(() => {
    if (step !== 1) { setPct(0); return; }
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / 900);
      setPct(Math.round(100 * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [step]);

  const openScreenPermission = async () => {
    try {
      await invoke("open_screen_permission");
    } catch (e) {
      console.warn("打开系统设置失败（浏览器预览环境下属预期）:", e);
    }
  };

  return (
    <div className="ob-root">
      <div className="ob-titlebar" aria-hidden="true" />
      <Sparkle size={14} style={{ top: "16%", left: "14%", animationDelay: "0s" }} />
      <Sparkle size={10} style={{ top: "28%", right: "16%", animationDelay: "1.6s" }} />
      <Sparkle size={12} style={{ bottom: "38%", right: "22%", animationDelay: "3s" }} />
      <Sparkle size={8} style={{ bottom: "44%", left: "18%", animationDelay: "2.2s" }} />

      <div className={`ob-stage${step === 4 ? " no-strip" : ""}`} key={step}>
        {step === 0 && (
          <div className="ob-center">
            <img src={logoUrl} className="ob-logo ob-anim"
              style={{ "--i": 0, marginBottom: 24 } as React.CSSProperties} alt="" />
            <CharTitle text="屏幕无痕，记忆有痕" />
            <p className="ob-sub ob-anim" style={{ "--i": 3 } as React.CSSProperties}>
              自动记录、本地识别，把你的每一天变成一条可检索的时间线。
            </p>
          </div>
        )}

        {step === 1 && (
          <div className="ob-center">
            <p className="ob-bignum ob-anim" style={{ "--i": 0 } as React.CSSProperties}>
              {pct}% 本地 · 0 上传
            </p>
            <p className="ob-bignum-note ob-anim" style={{ "--i": 1 } as React.CSSProperties}>
              这不是宣传语，是架构事实——下面时间线里被排除的帧，根本不会被记录。
            </p>
            <div className="ob-trio">
              {[
                { icon: IconLock, title: "全部在本机完成", desc: "截屏、OCR、索引不依赖任何云服务，断网也完整可用。" },
                { icon: IconOff, title: "零网络请求", desc: "除检查更新外不联网；AI 功能仅在你主动配置后使用。" },
                { icon: IconEye, title: "随时暂停与排除", desc: "按应用排除、敏感内容规则、锁屏自动暂停。" },
              ].map((it, i) => (
                <div className="ob-trio-cell ob-anim" style={{ "--i": i + 2 } as React.CSSProperties} key={it.title}>
                  <div className="ob-item-icon">{it.icon}</div>
                  <p className="ob-item-title">{it.title}</p>
                  <p className="ob-item-desc">{it.desc}</p>
                </div>
              ))}
            </div>
            <p className="ob-path ob-anim" style={{ "--i": 5 } as React.CSSProperties}>
              {IS_MAC
                ? "~/Library/Application Support/ScreenMemoDesktop"
                : "%APPDATA%\\ScreenMemoDesktop"}
            </p>
          </div>
        )}

        {step === 2 && (
          <div className="ob-center">
            <h1 className="ob-title ob-anim" style={{ "--i": 0 } as React.CSSProperties}>
              搜一个词，跳回那一刻
            </h1>
            <p className="ob-sub ob-anim" style={{ "--i": 1 } as React.CSSProperties}>
              引擎持续截屏并在本地 OCR 成索引。<strong>试试输入任何内容</strong>
              ——时间线会把命中的那一帧推到播放头下。
            </p>
            <div className="ob-search ob-anim" style={{ "--i": 2 } as React.CSSProperties}>
              {IconMagnifier}
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索你的屏幕记忆…"
                autoFocus
                spellCheck={false}
              />
            </div>
            <p className="ob-search-hint ob-anim" style={{ "--i": 3 } as React.CSSProperties}>
              {query ? "找到了——14:10 的那一帧正在向你走来" : " "}
            </p>
          </div>
        )}

        {step === 3 && (
          <div className="ob-center">
            <h1 className="ob-title ob-anim" style={{ "--i": 0 } as React.CSSProperties}>
              {IS_MAC ? "屏幕录制权限" : "无需额外权限"}
            </h1>
            <p className="ob-sub ob-anim" style={{ "--i": 1 } as React.CSSProperties}>
              {IS_MAC
                ? "授权后，下面的时间线才会真正开始流动。现在设置或以后再说都可以。"
                : "Windows 上截屏能力开箱即用，直接进入下一步。"}
            </p>
            {IS_MAC && (
              <>
                <div className="card ob-perm ob-anim"
                  style={{ "--i": 2, width: "100%", maxWidth: 500, textAlign: "left" } as React.CSSProperties}>
                  <div className="ob-perm-icon">{IconDisplay}</div>
                  <div className="ob-perm-body">
                    <p className="ob-item-title">
                      屏幕录制{" "}
                      {permGranted === true && (
                        <span className="tag tag-accent" style={{ marginLeft: 4 }}>✓ 已生效</span>
                      )}
                      {permGranted === false && (
                        <span className="tag" style={{ marginLeft: 4 }}>待授权</span>
                      )}
                    </p>
                    <p className="ob-item-desc">
                      系统设置 → 隐私与安全性 → 屏幕录制
                    </p>
                  </div>
                  {permGranted !== true && (
                    <Button onClick={openScreenPermission}>
                      {t("前往授权")}
                    </Button>
                  )}
                </div>
                <p className="ob-note ob-anim"
                  style={{ "--i": 3, maxWidth: "52ch" } as React.CSSProperties}>
                  {permGranted === true
                    ? "权限已生效。开发模式下它记在启动引擎的宿主应用名下，列表里暂时看不到 ScreenMemo 是正常的；正式安装版会以 ScreenMemo 自己的名字出现并申请授权。"
                    : "开发模式下请在列表中勾选启动它的宿主应用（如终端 / Claude）；正式安装版会以 ScreenMemo 自己的名字出现。另外 macOS 会定期（约每月）要求重新确认授权，这是系统行为，届时会暂停记录并在托盘提醒你。"}
                </p>
              </>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="ob-center">
            <h1 className="ob-title ob-anim" style={{ "--i": 0 } as React.CSSProperties}>
              哪些画面可以被记录
            </h1>
            <p className="ob-sub ob-anim" style={{ "--i": 1 } as React.CSSProperties}>
              取消勾选的应用在前台时，引擎<strong>直接跳过、不截屏</strong>——
              不产生任何数据。系统登录窗口和 ScreenMemo 自身默认始终排除，其他应用之后可在设置中调整。
            </p>
            <div className="ob-apps ob-anim" style={{ "--i": 2 } as React.CSSProperties}>
              <div className="ob-apps-filter">
                <input
                  value={appFilter}
                  onChange={(e) => setAppFilter(e.target.value)}
                  placeholder="筛选应用…"
                  spellCheck={false}
                />
                <button className="ob-apps-action" onClick={selectAllVisible}>全选</button>
                <button className="ob-apps-action" onClick={invertVisible}>反选</button>
              </div>
              <div className="ob-apps-list scroll-slim">
                {apps === null ? (
                  <p className="ob-item-desc" style={{ padding: 16 }}>正在扫描已安装的应用…</p>
                ) : (
                  visibleApps
                    .map((a) => (
                      <label className="ob-app-row" key={a.id}>
                        <Checkbox
                          checked={!excluded.has(a.id)}
                          onCheckedChange={() => toggleApp(a.id)}
                          aria-label={tf("记录 {name}", { name: a.name })}
                        />
                        <span className="ob-app-icon">
                          {icons[a.id] ? (
                            <img src={`data:image/png;base64,${icons[a.id]}`} alt="" />
                          ) : (
                            a.name.charAt(0)
                          )}
                        </span>
                        <span className="ob-app-name">{a.name}</span>
                        <span className="ob-app-id">{a.id}</span>
                      </label>
                    ))
                )}
              </div>
            </div>
            <p className="ob-note ob-anim" style={{ "--i": 3 } as React.CSSProperties}>
              {excluded.size > 0
                ? `除系统保护项外，另排除 ${excluded.size} 个应用——它们的画面不会出现在任何记录里。`
                : `已列出本机 ${apps?.length ?? 0} 个应用，并启用默认系统保护规则。`}
            </p>
          </div>
        )}

        {step === 5 && (
          <div className="ob-center">
            <h1 className="ob-title ob-anim" style={{ "--i": 0 } as React.CSSProperties}>
              准备就绪
            </h1>
            <p className="ob-sub ob-anim" style={{ "--i": 1 } as React.CSSProperties}>
              两条路开始积累你的屏幕记忆。
            </p>
            <div className="ob-choices">
              <div className="card ob-choice ob-anim" style={{ "--i": 2 } as React.CSSProperties}>
                <div className="ob-choice-icon">{IconPlay}</div>
                <p className="ob-item-title">
                  录制这台电脑 <span className="tag" style={{ marginLeft: 4 }}>即将可用</span>
                </p>
                <p className="ob-item-desc" style={{ marginTop: 4 }}>
                  启动常驻引擎，从现在开始记录桌面。
                </p>
              </div>
              <div className="card ob-choice ob-anim" style={{ "--i": 3 } as React.CSSProperties}>
                <div className="ob-choice-icon">{IconImport}</div>
                <p className="ob-item-title">
                  导入手机数据 <span className="tag" style={{ marginLeft: 4 }}>即将可用</span>
                </p>
                <p className="ob-item-desc" style={{ marginTop: 4 }}>
                  读取 Android 端导出的备份，在大屏上统一回顾。
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      {step !== 4 && <MemoryStrip mode={STEP_MODES[step]} query={step === 2 ? query : ""} />}

      <div className="ob-nav">
        <div className="ob-ruler" aria-label={`第 ${step + 1} 步，共 ${TOTAL} 步`}>
          {Array.from({ length: TOTAL }, (_, i) => (
            <span key={i} className={`ob-tick${i < step ? " done" : ""}`} />
          ))}
          <span
            className="ob-playhead"
            style={{ left: `calc(${step} * (3px + 14px) - 0.5px)` }}
          />
        </div>
        {step > 0 && (
          <button className="ob-skip" onClick={back}>
            上一步
          </button>
        )}
        <Button variant="primary" onClick={next} autoFocus>
          {step === 0 ? t("开始设置") : step === TOTAL - 1 ? t("进入 ScreenMemo") : t("继续")}{" "}
          <span className="kbd">↩</span>
        </Button>
      </div>
    </div>
  );
}
