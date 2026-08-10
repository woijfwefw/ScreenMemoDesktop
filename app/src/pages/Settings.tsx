import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type EngineStatus = { running: boolean; pid: number | null; lastHeartbeatMs: number | null };
export type EngineSettings = { captureIntervalMs: number; phashThreshold: number; autoStart: boolean };
type AppInfo = { id: string; name: string; path?: string | null };
type OcrStatus = { backend: string; ready: boolean; pendingReocr: number };

const INTERVALS = [1000, 2000, 3000, 5000, 10000, 15000, 30000, 60000];
const DEDUPE = [
  { v: 6, label: "保守", desc: "画面稍有变化就记录，帧数多、更完整" },
  { v: 12, label: "均衡（默认）", desc: "过滤静止画面，保留有效变化" },
  { v: 20, label: "激进", desc: "只记录明显变化，最省空间" },
];

export default function Settings({
  engine,
  onEngine,
  apps,
  icons,
  requestIcons,
}: {
  engine: EngineStatus | null;
  onEngine: (s: EngineStatus) => void;
  apps: AppInfo[];
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
}) {
  const [settings, setSettings] = useState<EngineSettings | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perm, setPerm] = useState<boolean | null>(null);
  const [ocr, setOcr] = useState<OcrStatus | null>(null);

  // OCR 引擎状态（PP-OCRv5 就绪进度 + 旧帧重识别余量）
  useEffect(() => {
    const load = () => invoke<OcrStatus>("ocr_status").then(setOcr).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    invoke<EngineSettings>("engine_settings").then(setSettings).catch(() => {});
    invoke<string[]>("load_capture_rules")
      .then((list) => setExcluded(new Set(list)))
      .catch(() => {});
  }, []);

  // 权限实时探测（打开设置页期间轮询）
  useEffect(() => {
    const check = () => invoke<boolean>("screen_permission_granted").then(setPerm).catch(() => {});
    check();
    const t = setInterval(check, 3000);
    return () => clearInterval(t);
  }, []);

  const saveSettings = useCallback((next: EngineSettings) => {
    setSettings(next);
    invoke("save_engine_settings", { settings: next }).catch(() => {});
  }, []);

  const toggleEngine = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const st = await invoke<EngineStatus>(engine?.running ? "stop_engine" : "start_engine");
      onEngine(st);
    } catch (e) {
      // WebView 里 alert() 是空操作，错误要渲染在页面里
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveExcluded = (next: Set<string>) => {
    setExcluded(next);
    invoke("save_capture_rules", { excluded: [...next] }).catch(() => {});
  };
  const toggleApp = (id: string) => {
    const next = new Set(excluded);
    next.has(id) ? next.delete(id) : next.add(id);
    saveExcluded(next);
  };

  const shownApps = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? apps.filter((a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
      : apps;
  }, [apps, filter]);

  // 只为可见前 40 行拉图标，滚动继续用首字母兜底
  useEffect(() => {
    requestIcons(shownApps.slice(0, 40).map((a) => a.id));
  }, [shownApps, requestIcons]);

  const hbAge =
    engine?.lastHeartbeatMs != null ? Math.max(0, Math.round((Date.now() - engine.lastHeartbeatMs) / 1000)) : null;

  return (
    <div className="st-page">
      <h1 className="st-title">设置</h1>

      <section className="card st-card">
        <div className="st-card-head">录制</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">
              <span className={`st-dot${engine?.running ? " on" : ""}`} />
              {engine?.running ? "录制中" : "未在录制"}
            </div>
            <div className="st-row-desc">
              {engine?.running
                ? `引擎进程 ${engine.pid ?? "—"}${hbAge != null ? ` · 心跳 ${hbAge} 秒前` : ""} · 关闭本窗口不会停止录制`
                : "引擎未运行，屏幕不会被记录"}
            </div>
          </div>
          <button className={engine?.running ? "btn" : "btn btn-primary"} onClick={toggleEngine} disabled={busy}>
            {busy ? "处理中…" : engine?.running ? "停止录制" : "开始录制"}
          </button>
        </div>
        {error && <div className="st-error">{error}</div>}
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">打开应用时自动开始录制</div>
            <div className="st-row-desc">启动 ScreenMemo 时自动拉起采集引擎（已授权屏幕录制时才会拉起）</div>
          </div>
          <label className="sw">
            <input
              type="checkbox"
              checked={settings?.autoStart ?? true}
              onChange={(e) => settings && saveSettings({ ...settings, autoStart: e.target.checked })}
            />
            <i />
          </label>
        </div>
      </section>

      <section className="card st-card">
        <div className="st-card-head">文字识别</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">
              <span className={`st-dot${ocr?.ready ? " on" : ""}`} />
              PP-OCRv5 中文识别引擎（最高精度档）
            </div>
            <div className="st-row-desc">
              {ocr?.ready
                ? ocr.pendingReocr > 0
                  ? `已就绪 · 正在用新引擎重识别旧记录，剩余 ${ocr.pendingReocr} 帧`
                  : "已就绪 · 所有记录均为最新引擎识别"
                : engine?.running
                  ? "正在准备（首次需下载约 170MB 模型），期间由系统引擎兜底识别"
                  : "引擎启动后自动准备；对中文屏幕文字的识别质量显著优于系统引擎"}
            </div>
          </div>
        </div>
      </section>

      <section className="card st-card">
        <div className="st-card-head">采集参数</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">截屏间隔</div>
            <div className="st-row-desc">每隔多久截取一帧；修改即时生效，无需重启引擎</div>
          </div>
          <select
            className="st-select"
            value={settings?.captureIntervalMs ?? 5000}
            onChange={(e) => settings && saveSettings({ ...settings, captureIntervalMs: Number(e.target.value) })}
          >
            {settings != null && !INTERVALS.includes(settings.captureIntervalMs) && (
              <option value={settings.captureIntervalMs}>{settings.captureIntervalMs / 1000} 秒（自定义）</option>
            )}
            {INTERVALS.map((ms) => (
              <option key={ms} value={ms}>
                {ms / 1000} 秒
              </option>
            ))}
          </select>
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">画面去重</div>
            <div className="st-row-desc">
              {DEDUPE.find((d) => d.v === (settings?.phashThreshold ?? 12))?.desc ??
                "画面没有实质变化时跳过，不重复记录"}
            </div>
          </div>
          <select
            className="st-select"
            value={settings?.phashThreshold ?? 12}
            onChange={(e) => settings && saveSettings({ ...settings, phashThreshold: Number(e.target.value) })}
          >
            {settings != null && !DEDUPE.some((d) => d.v === settings.phashThreshold) && (
              <option value={settings.phashThreshold}>自定义（阈值 {settings.phashThreshold}）</option>
            )}
            {DEDUPE.map((d) => (
              <option key={d.v} value={d.v}>
                {d.label}
              </option>
            ))}
          </select>
        </div>
      </section>

      <section className="card st-card">
        <div className="st-card-head">
          记录范围
          <span className="hm-sub" style={{ fontWeight: 400 }}>
            {excluded.size > 0 ? `已排除 ${excluded.size} 个应用` : "记录所有应用"}
          </span>
        </div>
        <p className="st-note">
          取消勾选的应用在前台时，引擎<strong>根本不截屏</strong>——不产生任何数据。修改即时生效。
        </p>
        <div className="st-apps">
          <div className="st-apps-filter">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="搜索应用…"
              spellCheck={false}
            />
            <button
              className="ob-apps-action"
              onClick={() => {
                // 只作用于当前可见（过滤后）的行；不可见的排除项原样保留
                const next = new Set(excluded);
                shownApps.forEach((a) => next.delete(a.id));
                saveExcluded(next);
              }}
            >
              全部记录
            </button>
            <button
              className="ob-apps-action"
              onClick={() => {
                const next = new Set(excluded);
                shownApps.forEach((a) => (next.has(a.id) ? next.delete(a.id) : next.add(a.id)));
                saveExcluded(next);
              }}
            >
              反选
            </button>
          </div>
          <div className="st-apps-list">
            {shownApps.map((a) => (
              <label className="st-app-row" key={a.id}>
                <input type="checkbox" checked={!excluded.has(a.id)} onChange={() => toggleApp(a.id)} />
                <span className="hm-appicon">
                  {icons[a.id] ? <img src={`data:image/png;base64,${icons[a.id]}`} alt="" /> : a.name.charAt(0)}
                </span>
                <span className="st-app-name">{a.name}</span>
                <span className="st-app-id">{a.id}</span>
              </label>
            ))}
            {shownApps.length === 0 && <div className="hm-menu-empty">没有匹配的应用</div>}
          </div>
        </div>
      </section>

      <section className="card st-card">
        <div className="st-card-head">权限</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">
              <span className={`st-dot${perm ? " on" : ""}`} />
              屏幕录制权限
            </div>
            <div className="st-row-desc">
              {perm
                ? "已授权，引擎可以截取屏幕"
                : "未授权时引擎无法截屏。开发模式下权限记在启动引擎的宿主应用名下。"}
            </div>
          </div>
          {!perm && (
            <button className="btn" onClick={() => invoke("open_screen_permission").catch(() => {})}>
              前往授权
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
