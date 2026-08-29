import { useCallback, useEffect, useMemo, useState } from "react";
import { Checkbox } from "@/components/motion/checkbox";
import { Button } from "../ui/Button";
import { invoke } from "@tauri-apps/api/core";
import { applyTheme, themePref, type ThemePref } from "../theme";
import { langPref, setLangPref, useT, type LangPref } from "../i18n";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { NumField } from "../ui/NumField";
import { AiConfigCards, AiIntegrationsCard } from "./Ai";
import { emptySettings, type AiSettings } from "../ai/provider";
import { updateMediaProtection, useMediaProtection } from "../mediaPrivacy";

export type EngineStatus = { running: boolean; pid: number | null; lastHeartbeatMs: number | null };
export type EngineSettings = { captureIntervalMs: number; phashThreshold: number; autoStart: boolean };
type AppInfo = { id: string; name: string; path?: string | null };
type OcrStatus = { backend: string; ready: boolean; pendingReocr: number };
type QualitySettings = {
  imageFormat?: string | null;
  imageQuality?: number | null;
  useTargetSize?: boolean | null;
  targetSizeKb?: number | null;
};
type DynamicsSettings = {
  segmentDurationSec?: number | null;
  segmentSampleIntervalSec?: number | null;
  mergeEnabled?: boolean | null;
  mergeMaxSpanSec?: number | null;
  mergeMaxGapSec?: number | null;
  mergeMaxImages?: number | null;
  mergeMaxEvents?: number | null;
};

const INTERVALS = [1000, 2000, 3000, 5000, 10000, 15000, 30000, 60000];
const DEDUPE = [
  { v: 6, label: "保守", desc: "画面稍有变化就记录，帧数多、更完整" },
  { v: 12, label: "均衡（默认）", desc: "过滤静止画面，保留有效变化" },
  { v: 20, label: "激进", desc: "只记录明显变化，最省空间" },
];

/** 设置页目录：id 对应各 section，左侧导航按它滚动定位与高亮 */
const ST_NAV = [
  ["st-sec-scope", "记录范围"],
  ["st-sec-appearance", "外观"],
  ["st-sec-privacy", "隐私与截图"],
  ["st-sec-recording", "录制"],
  ["st-sec-ocr", "文字识别"],
  ["st-sec-ai", "AI 配置"],
  ["st-sec-capture", "采集参数"],
  ["st-sec-quality", "截图质量"],
  ["st-sec-merge", "动态合并"],
  ["st-sec-permission", "权限"],
  ["st-sec-misc", "其他"],
] as const;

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
  const [ocrModel, setOcrModel] = useState<string>("");

  useEffect(() => {
    invoke<string>("ocr_model").then(setOcrModel).catch(() => {});
  }, []);
  const [quality, setQuality] = useState<QualitySettings | null>(null);
  const [dyn, setDyn] = useState<DynamicsSettings | null>(null);

  useEffect(() => {
    invoke<DynamicsSettings>("dynamics_settings").then(setDyn).catch(() => setDyn({}));
  }, []);
  const saveDyn = (patch: Partial<DynamicsSettings>) => {
    const next = { ...(dyn ?? {}), ...patch };
    setDyn(next);
    invoke("save_dynamics_settings", { settings: next }).catch(() => {});
  };

  useEffect(() => {
    invoke<QualitySettings>("quality_settings").then(setQuality).catch(() => setQuality({}));
  }, []);
  const saveQuality = (patch: Partial<QualitySettings>) => {
    const next = { ...(quality ?? {}), ...patch };
    setQuality(next);
    invoke("save_quality_settings", { settings: next }).catch(() => {});
  };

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

  const t = useT();
  const [theme, setTheme] = useState<ThemePref>(themePref());
  const [lang, setLang] = useState<LangPref>(langPref());
  const mediaProtection = useMediaProtection();
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  useEffect(() => {
    invoke<AiSettings>("ai_settings").then(setAiSettings).catch(() => setAiSettings(emptySettings()));
  }, []);

  // 左侧目录的滚动高亮：取可视区内最靠上的 section
  const [activeSection, setActiveSection] = useState<string>(ST_NAV[0][0]);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const top = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.target.getBoundingClientRect().top - b.target.getBoundingClientRect().top)[0];
        if (top) setActiveSection(top.target.id);
      },
      { rootMargin: "-10% 0px -70% 0px", threshold: 0 },
    );
    for (const [id] of ST_NAV) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
    // AI 配置块在 aiSettings 拉到后才挂载，届时重挂 observer
  }, [aiSettings != null]);

  return (
    <div className="st-page st-has-nav">
      <aside className="st-nav" aria-label="设置目录">
        {ST_NAV.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={activeSection === id ? "active" : undefined}
            onClick={() => {
              // 点击立即高亮，不等滚动监听（避免平滑滚动期间高亮滞后）
              setActiveSection(id);
              document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          >
            {label}
          </button>
        ))}
      </aside>
      <div className="st-main">
        <h1 className="st-title">{t("设置")}</h1>
      <section className="card st-card" id="st-sec-scope">
        <div className="st-card-head">
          记录范围
          <span className="hm-sub" style={{ fontWeight: 400 }}>
            {excluded.size > 0 ? `另排除 ${excluded.size} 个应用` : "使用默认保护规则"}
          </span>
        </div>
        <p className="st-note">
          取消勾选的应用在前台时，引擎<strong>根本不截屏</strong>——不产生任何数据。修改即时生效。
          系统登录窗口和 ScreenMemo 自身始终排除。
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
                <Checkbox
                  checked={!excluded.has(a.id)}
                  onCheckedChange={() => toggleApp(a.id)}
                  aria-label={`记录 ${a.name}`}
                />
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


      <section className="card st-card" id="st-sec-appearance">
        <div className="st-card-head">{t("外观")}</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">{t("外观")}</div>
          </div>
          <Select
            value={theme}
            onChange={(v) => {
              setTheme(v as ThemePref);
              applyTheme(v as ThemePref);
            }}
            options={[
              { value: "auto", label: t("跟随系统") },
              { value: "light", label: t("浅色") },
              { value: "dark", label: t("深色") },
            ]}
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">{t("语言")} / Language</div>
          </div>
          <Select
            value={lang}
            onChange={(v) => {
              setLang(v as LangPref);
              setLangPref(v as LangPref);
            }}
            options={[
              { value: "auto", label: t("跟随系统") },
              { value: "zh", label: "中文" },
              { value: "en", label: "English" },
            ]}
          />
        </div>
      </section>

      <section className="card st-card" id="st-sec-privacy">
        <div className="st-card-head">隐私与截图显示</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">深色模式降低截图亮度</div>
            <div className="st-row-desc">给缩略图和大图增加本地灰暗处理，减少明亮画面在深色界面中的刺眼感</div>
          </div>
          <Switch
            checked={mediaProtection.dimScreenshotsInDark}
            onChange={(next) => updateMediaProtection({ dimScreenshotsInDark: next })}
            ariaLabel="深色模式降低截图亮度"
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">NSFW 内容保护</div>
            <div className="st-row-desc">用本地 OCR 粗筛可能的成人内容并默认模糊；原图不上传、不修改，打开大图后可手动显示</div>
          </div>
          <Switch
            checked={mediaProtection.nsfwProtection}
            onChange={(next) => updateMediaProtection({ nsfwProtection: next })}
            ariaLabel="NSFW 内容保护"
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">隐私模式</div>
            <div className="st-row-desc">模糊可能包含密码、验证码、令牌、卡号、证件号、私钥或助记词的截图，查看大图时再主动显示</div>
          </div>
          <Switch
            checked={mediaProtection.privacyMode}
            onChange={(next) => updateMediaProtection({ privacyMode: next })}
            ariaLabel="隐私模式"
          />
        </div>
      </section>

      <section className="card st-card" id="st-sec-recording">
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
          <Button variant={engine?.running ? "secondary" : "primary"} onClick={toggleEngine} disabled={busy}>
            {busy ? "处理中…" : engine?.running ? "停止录制" : "开始录制"}
          </Button>
        </div>
        {error && <div className="st-error">{error}</div>}
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">打开应用时自动开始录制</div>
            <div className="st-row-desc">启动 ScreenMemo 时自动拉起采集引擎（已授权屏幕录制时才会拉起）</div>
          </div>
          <Switch
            checked={settings?.autoStart ?? true}
            onChange={(next) => settings && saveSettings({ ...settings, autoStart: next })}
            ariaLabel="打开应用时自动开始录制"
          />
        </div>
      </section>

      <section className="card st-card" id="st-sec-ocr">
        <div className="st-card-head">文字识别</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">
              <span className={`st-dot${ocr?.ready ? " on" : ""}`} />
              {ocr?.backend === "ppocr-v6-small"
                ? "PP-OCRv6 small 中文识别引擎（最高精度档）"
                : ocr?.backend === "ppocr-v6-medium"
                  ? "PP-OCRv6 medium 中文识别引擎（极限精度档）"
                  : ocr?.backend === "ppocr-v6-tiny"
                    ? "PP-OCRv6 tiny 中文识别引擎（轻量档）"
                    : ocr?.backend?.startsWith("ppocr")
                      ? `${ocr.backend} 中文识别引擎`
                      : "文字识别引擎（准备中，暂由系统 Vision 兜底）"}
            </div>
            <div className="st-row-desc">
              {ocr?.ready
                ? ocr.pendingReocr > 0
                  ? `已就绪 · 正在用新引擎重识别旧记录，剩余 ${ocr.pendingReocr} 帧`
                  : "已就绪 · 所有记录均为最新引擎识别"
                : engine?.running
                  ? "正在准备（首次需下载模型），期间由系统引擎兜底识别"
                  : "引擎启动后自动准备；对中文屏幕文字的识别质量显著优于系统引擎"}
            </div>
          </div>
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">识别档位</div>
            <div className="st-row-desc">
              {ocrModel === "medium"
                ? "极限精度：比最高精度档多认约 1% 字符，但单帧约 26 秒，采集高峰会积压"
                : ocrModel === "mobile"
                  ? "轻量：单帧约 1.6 秒，精度略低于最高精度档"
                  : "最高精度（推荐）：单帧约 6.5 秒，精度与速度的最优点"}
              ；切换后重启录制引擎生效，全部记录会自动重识别
            </div>
          </div>
          <Select
            value={ocrModel}
            onChange={(v) => {
              setOcrModel(v);
              invoke("save_ocr_model", { model: v || null }).catch(() => {});
            }}
            options={[
              { value: "", label: "最高精度（v6 small，推荐）" },
              { value: "medium", label: "极限精度（v6 medium，慢 4 倍）" },
              { value: "mobile", label: "轻量（v6 tiny）" },
            ]}
          />
        </div>
      </section>

      {aiSettings && (
        <div id="st-sec-ai" className="st-stack">
          <div className="st-card-head" style={{ margin: "6px 2px 0" }}>AI 配置</div>
          <AiConfigCards settings={aiSettings} onChange={setAiSettings} />
          {/* Skills / 外部 MCP 管理：AI 页顶栏的「配置」入口已移除，统一在设置页维护 */}
          <AiIntegrationsCard />
        </div>
      )}

      <section className="card st-card" id="st-sec-capture">
        <div className="st-card-head">采集参数</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">截屏间隔</div>
            <div className="st-row-desc">每隔多久截取一帧；修改即时生效，无需重启引擎</div>
          </div>
          <Select
            value={String(settings?.captureIntervalMs ?? 5000)}
            onChange={(v) => settings && saveSettings({ ...settings, captureIntervalMs: Number(v) })}
            options={[
              ...(settings != null && !INTERVALS.includes(settings.captureIntervalMs)
                ? [{ value: String(settings.captureIntervalMs), label: `${settings.captureIntervalMs / 1000} 秒（自定义）` }]
                : []),
              ...INTERVALS.map((ms) => ({ value: String(ms), label: `${ms / 1000} 秒` })),
            ]}
          />
        </div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">画面去重</div>
            <div className="st-row-desc">
              {DEDUPE.find((d) => d.v === (settings?.phashThreshold ?? 12))?.desc ??
                "画面没有实质变化时跳过，不重复记录"}
            </div>
          </div>
          <Select
            value={String(settings?.phashThreshold ?? 12)}
            onChange={(v) => settings && saveSettings({ ...settings, phashThreshold: Number(v) })}
            options={[
              ...(settings != null && !DEDUPE.some((d) => d.v === settings.phashThreshold)
                ? [{ value: String(settings.phashThreshold), label: `自定义（阈值 ${settings.phashThreshold}）` }]
                : []),
              ...DEDUPE.map((d) => ({ value: String(d.v), label: d.label })),
            ]}
          />
        </div>
      </section>

      <section className="card st-card" id="st-sec-quality">
        <div className="st-card-head">截图质量</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">目标大小</div>
            <div className="st-row-desc">
              {quality?.useTargetSize
                ? "已开启：每帧自动压到目标大小以内（WebP 质量二分）"
                : "关闭时按下方格式保存原图；开启后限制每帧文件大小，长期录制最省磁盘"}
            </div>
          </div>
          <Switch
            checked={quality?.useTargetSize ?? false}
            onChange={(next) => saveQuality({ useTargetSize: next })}
            ariaLabel="启用目标大小"
          />
        </div>
        {quality?.useTargetSize && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">目标大小（KB）</div>
              <div className="st-row-desc">最低 50 KB；应用可在「应用」页单独覆盖</div>
            </div>
            <NumField
              className="ap-kb"
              ariaLabel="单张目标大小（KB）"
              min={50}
              value={quality.targetSizeKb ?? 200}
              clamp={(raw) => Math.max(50, raw || 200)}
              onCommit={(kb) => saveQuality({ targetSizeKb: kb })}
            />
          </div>
        )}
        {!quality?.useTargetSize && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">图片格式</div>
              <div className="st-row-desc">
                默认 WebP 无损：原图画质，体积约为 PNG 的一半；JPEG 更小但有损
              </div>
            </div>
            <Select
              value={quality?.imageFormat ?? "webp"}
              onChange={(v) => saveQuality({ imageFormat: v })}
              options={[
                { value: "webp", label: "WebP（无损原图，推荐）" },
                { value: "jpeg", label: "JPEG（有损）" },
                { value: "png", label: "PNG（无损）" },
              ]}
            />
          </div>
        )}
        {!quality?.useTargetSize && (quality?.imageFormat ?? "jpeg") === "jpeg" && (
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">JPEG 质量</div>
              <div className="st-row-desc">默认 82：清晰度与体积的平衡点</div>
            </div>
            <Select
              value={String(quality?.imageQuality ?? 82)}
              onChange={(v) => saveQuality({ imageQuality: Number(v) })}
              options={[60, 70, 82, 90, 100].map((q) => ({ value: String(q), label: String(q) }))}
            />
          </div>
        )}
      </section>

      <section className="card st-card" id="st-sec-merge">
        <div className="st-card-head">动态合并</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">自动合并相邻的同一件事</div>
            <div className="st-row-desc">
              一段归纳完成后，模型会判断它和上一条是不是同一件事；是就并成一条更长的动态。
              每次判断额外消耗一次 AI 调用，合并成功再消耗一次（重新生成合并后的总结）。
            </div>
          </div>
          <Switch
            checked={dyn?.mergeEnabled ?? true}
            onChange={(next) => saveDyn({ mergeEnabled: next })}
            ariaLabel="自动归纳"
          />
        </div>
        {(dyn?.mergeEnabled ?? true) && (
          <>
            <div className="st-row">
              <div className="st-row-main">
                <div className="st-row-title">合并后最长跨度（分钟）</div>
                <div className="st-row-desc">
                  合并会一路向前递归，这条是唯一的收敛保证；填 0 表示不限制（可能连锁合并出一条超长动态）
                </div>
              </div>
              <NumField
                className="ap-kb"
                ariaLabel="合并后最长跨度（分钟）"
                min={0}
                value={Math.round((dyn?.mergeMaxSpanSec ?? 3 * 3600) / 60)}
                clamp={(raw) => Math.max(0, raw || 0)}
                onCommit={(min) => saveDyn({ mergeMaxSpanSec: min * 60 })}
              />
            </div>
            <div className="st-row">
              <div className="st-row-main">
                <div className="st-row-title">最大时间间隔（分钟）</div>
                <div className="st-row-desc">两段之间空档超过这个值就不合并；填 0 表示不限制</div>
              </div>
              <NumField
                className="ap-kb"
                ariaLabel="最大时间间隔（分钟）"
                min={0}
                value={Math.round((dyn?.mergeMaxGapSec ?? 3600) / 60)}
                clamp={(raw) => Math.max(0, raw || 0)}
                onCommit={(min) => saveDyn({ mergeMaxGapSec: min * 60 })}
              />
            </div>
            <div className="st-row">
              <div className="st-row-main">
                <div className="st-row-title">最多原始事件数</div>
                <div className="st-row-desc">
                  合并后最多包含多少个五分钟原始事件；默认 12，填 0 表示不限制
                </div>
              </div>
              <NumField
                className="ap-kb"
                ariaLabel="最多原始事件数"
                min={0}
                value={dyn?.mergeMaxEvents ?? 12}
                clamp={(raw) => Math.max(0, Math.round(raw || 0))}
                onCommit={(n) => saveDyn({ mergeMaxEvents: n })}
              />
            </div>
            <div className="st-row">
              <div className="st-row-main">
                <div className="st-row-title">最大图片数</div>
                <div className="st-row-desc">合并后采样帧超过这个数就不合并；填 0 表示不限制</div>
              </div>
              <NumField
                className="ap-kb"
                ariaLabel="最大图片数"
                min={0}
                value={dyn?.mergeMaxImages ?? 200}
                clamp={(raw) => Math.max(0, raw || 0)}
                onCommit={(n) => saveDyn({ mergeMaxImages: n })}
              />
            </div>
          </>
        )}
      </section>

      <section className="card st-card" id="st-sec-permission">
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
            <Button onClick={() => invoke("open_screen_permission").catch(() => {})}>
              前往授权
            </Button>
          )}
        </div>
      </section>

      <section className="card st-card" id="st-sec-misc">
        <div className="st-card-head">其他</div>
        <div className="st-row">
          <div className="st-row-main">
            <div className="st-row-title">重新查看引导</div>
            <div className="st-row-desc">重新走一遍首次启动的权限与记录范围引导</div>
          </div>
          <Button
            onClick={() => {
              localStorage.removeItem("sm_onboarded");
              location.reload();
            }}
          >
            重新查看
          </Button>
        </div>
      </section>
      </div>
    </div>
  );
}
