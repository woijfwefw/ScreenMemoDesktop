import { useSyncExternalStore } from "react";
import {
  Activity,
  Check,
  ChevronsUpDown,
  Eye,
  EyeOff,
  HardDrive,
  History,
  LayoutGrid,
  Monitor,
  Moon,
  Settings as SettingsIcon,
  Smartphone,
  Star,
  Sun,
  type LucideIcon,
} from "lucide-react";
import logoUrl from "../assets/logo.png";
import type { HomeStats } from "../types";
import type { BatchRuntime } from "../ai/segments";
import { fmtSize } from "../format";
import { applyTheme } from "../theme";
import { togglePrivacy, usePrivacy } from "../privacy";
import { currentLang, useT } from "../i18n";
import type { Page } from "./types";
import { AiAssistantIcon } from "./AiIcon";

/**
 * 左侧栏（240px，--bg-sidebar 底 + 右侧细线；图标模式 56px）。
 * 顶部：logo + ScreenMemo + 当前设备（点开设备菜单 → deviceFilter）。
 * 中部：记忆 / 数据两组导航，带计数。
 * 底部：动态批量处理指示、录制卡（珊瑚脉冲点 + 开关）、设置 + 隐私遮挡 + 主题切换。
 * 图标模式只留图标，文字与计数隐藏，靠 title 提示。
 */

type NavItem = { key: Page; label: string; icon: LucideIcon; soon?: boolean };

export const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "记忆",
    items: [
      { key: "timeline", label: "时间线", icon: History },
      { key: "apps", label: "应用", icon: LayoutGrid },
      { key: "favorites", label: "收藏", icon: Star },
      { key: "dynamics", label: "动态", icon: Activity },
      // 线性「AI」，选中时变实心方块（见 AiIcon.ts / ai-icon.css）
      { key: "ai", label: "AI 助手", icon: AiAssistantIcon },
    ],
  },
  {
    title: "数据",
    items: [
      { key: "storage", label: "存储", icon: HardDrive },
      { key: "import", label: "手机导入", icon: Smartphone, soon: true },
    ],
  },
];

/** 面包屑用：页面 → 所属分组与名称（设置不在分组里，挂在 ScreenMemo 下） */
export const PAGE_META: Record<Page, { group: string; label: string; icon: LucideIcon }> = (() => {
  const m = {} as Record<Page, { group: string; label: string; icon: LucideIcon }>;
  NAV_GROUPS.forEach((g) => g.items.forEach((it) => (m[it.key] = { group: g.title, label: it.label, icon: it.icon })));
  m.settings = { group: "ScreenMemo", label: "设置", icon: SettingsIcon };
  return m;
})();

const PLATFORM_LABEL: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  android: "Android",
  ios: "iOS",
};
const platformLabel = (p: string) => PLATFORM_LABEL[p] ?? p;
const isDesktopPlatform = (p: string) => p === "windows" || p === "macos" || p === "linux";

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

// data-theme 由 theme.ts 写在 <html> 上；设置页、系统跟随都会改它，这里订阅属性变化
const subscribeTheme = (fn: () => void) => {
  const ob = new MutationObserver(fn);
  ob.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => ob.disconnect();
};
const getTheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

const fmtClock = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const fmtLast = (ms: number) => {
  const d = new Date(ms);
  if (d.toDateString() === new Date().toDateString()) return fmtClock(ms);
  // 英文界面只写「Nov 10」：「Today 0 frames · last …」本来就比中文长，再带时刻侧栏放不下
  if (currentLang() === "en") return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${d.getMonth() + 1}月${d.getDate()}日 ${fmtClock(ms).slice(0, 5)}`;
};

export type SidebarProps = {
  page: Page;
  onPage: (p: Page) => void;
  collapsed: boolean;
  stats: HomeStats | null;
  /** 收藏数（home_stats.starredCount，星标切换时乐观 ±1；null = 还不知道，不显示） */
  favCount: number | null;
  /** 今天已归纳出的动态条数 */
  dynCount: number;
  deviceFilter: string | null;
  onDeviceFilter: (id: string | null) => void;
  menuOpen: boolean;
  onMenuOpen: (open: boolean) => void;
  recording: boolean;
  engineBusy: boolean;
  onToggleRecording: () => void;
  batch: BatchRuntime | null;
  /** 点「重建中 / 补全中」：打开动态页，切到正在处理的那一天、滚到正在归纳的那一段 */
  onOpenBatch: () => void;
  /** 查看器等模态打开时整栏不可聚焦 */
  inert?: boolean;
};

export default function Sidebar({
  page,
  onPage,
  collapsed,
  stats,
  favCount,
  dynCount,
  deviceFilter,
  onDeviceFilter,
  menuOpen,
  onMenuOpen,
  recording,
  engineBusy,
  onToggleRecording,
  batch,
  onOpenBatch,
  inert,
}: SidebarProps) {
  const t = useT();
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  const privacy = usePrivacy();
  const devices = stats?.devices ?? [];

  const current = deviceFilter
    ? devices.find((d) => d.id === deviceFilter) ?? null
    : devices.length === 1
      ? devices[0]
      : null;
  const deviceLine = current
    ? `${current.name} · ${platformLabel(current.platform)}`
    : deviceFilter
      ? t("设备")
      : t("全部设备");

  const count = (key: Page): string | null => {
    switch (key) {
      case "timeline":
        return stats ? stats.todayCount.toLocaleString("en-US") : null;
      case "apps":
        return stats ? String(stats.appCount) : null;
      case "favorites":
        return favCount != null ? String(favCount) : null;
      case "dynamics":
        return dynCount > 0 ? String(dynCount) : null;
      case "storage":
        return stats ? fmtSize(stats.totalSize) : null;
      default:
        return null;
    }
  };

  const recLabel = engineBusy ? t("处理中…") : recording ? t("录制中") : t("已暂停");
  const recMeta = `${t("今日")} ${(stats?.todayCount ?? 0).toLocaleString("en-US")} ${t("帧")}${
    stats?.lastCapturedAt ? ` · ${t("最近")} ${fmtLast(stats.lastCapturedAt)}` : ""
  }`;
  const recTitle = `${recLabel} · ${recMeta}\n${recording ? t("点击停止录制（屏幕截图和浏览器记录都会暂停）") : t("点击开始录制")}`;

  const batchLabel = batch
    ? `${batch.cancelling ? t("停止中") : batch.kind === "rebuild" ? t("重建中") : t("补全中")}${
        !batch.cancelling && batch.progress.segTotal > 0
          ? ` ${batch.progress.segDone + 1}/${batch.progress.segTotal}`
          : ""
      }`
    : "";

  // 隐私遮挡：截图展示前一键糊掉截图和个人内容（privacy.ts / privacy.css）。
  // 不带 .sh-theme-btn：图标栏里主题按钮会藏起来，这个必须留着
  const privacyBtn = (
    <button
      type="button"
      className="sh-btn-icon sm sh-privacy-btn"
      aria-pressed={privacy}
      aria-label={t("隐私遮挡")}
      title={
        privacy
          ? t("隐私遮挡已开启：截图和个人内容都已模糊，点击关闭")
          : t("开启隐私遮挡：模糊截图和个人内容，方便截图展示")
      }
      onClick={togglePrivacy}
    >
      {privacy ? <EyeOff {...ICON} /> : <Eye {...ICON} />}
    </button>
  );

  return (
    <aside className={`sh-sidebar${collapsed ? " collapsed" : ""}`} aria-label={t("主导航")} inert={inert}>
      <div className="sh-sb-header">
        <div className="sh-team-wrap" data-menu-root="device">
          <button
            type="button"
            className={`sh-team${menuOpen ? " open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            // 图标栏里文字都藏了，名字只能自己给；title 是那里唯一看得到的说明，隐私遮挡开着时不带设备名
            aria-label={collapsed ? t("切换设备") : undefined}
            title={collapsed ? `ScreenMemo · ${privacy && current ? t("切换设备") : deviceLine}` : t("切换设备")}
            onClick={() => onMenuOpen(!menuOpen)}
          >
            <img className="sh-logo" src={logoUrl} alt="" draggable={false} />
            <span className="sh-team-text">
              <span className="sh-team-name">ScreenMemo</span>
              {/* 真设备名才算个人内容（隐私遮挡要糊）；「全部设备 / 设备」是界面文案 */}
              <span className={`sh-team-sub${current ? " is-device" : ""}`}>{deviceLine}</span>
            </span>
            <ChevronsUpDown {...ICON} className="sh-team-chev" />
          </button>
          {menuOpen && (
            <div className="sh-pop sh-pop-device" role="menu" aria-label={t("设备")}>
              <div className="sh-cmd-list">
                <div className="sh-cmd-group-label">{t("设备")}</div>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={!deviceFilter}
                  className={`sh-cmd-item${!deviceFilter ? " selected" : ""}`}
                  onClick={() => {
                    onDeviceFilter(null);
                    onMenuOpen(false);
                  }}
                >
                  <span className="sh-all-ic">
                    <LayoutGrid size={11} strokeWidth={1.75} aria-hidden />
                  </span>
                  <span className="sh-cmd-name">{t("全部设备")}</span>
                  <span className="sh-cmd-cnt">{(stats?.totalCount ?? 0).toLocaleString("en-US")}</span>
                  <Check {...ICON} className="sh-check" />
                </button>
                {devices.map((d) => {
                  const Icon = isDesktopPlatform(d.platform) ? Monitor : Smartphone;
                  return (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={deviceFilter === d.id}
                      key={d.id}
                      className={`sh-cmd-item${deviceFilter === d.id ? " selected" : ""}`}
                      title={`${d.name} · ${platformLabel(d.platform)}`}
                      onClick={() => {
                        onDeviceFilter(d.id);
                        onMenuOpen(false);
                      }}
                    >
                      <Icon {...ICON} className="sh-cmd-ic" />
                      <span className="sh-cmd-name">{d.name}</span>
                      <span className="sh-cmd-cnt">{d.count.toLocaleString("en-US")}</span>
                      <Check {...ICON} className="sh-check" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      <nav className="sh-sb-content">
        {NAV_GROUPS.map((g) => (
          <div className="sh-sb-group" key={g.title}>
            <div className="sh-sb-label">{t(g.title)}</div>
            <ul className="sh-sb-menu">
              {g.items.map((it) => {
                const Icon = it.icon;
                const n = count(it.key);
                const label = t(it.label);
                return (
                  <li key={it.key}>
                    <button
                      type="button"
                      className={`sh-item${page === it.key ? " active" : ""}${it.soon ? " soon" : ""}`}
                      aria-current={page === it.key ? "page" : undefined}
                      aria-label={label}
                      title={collapsed ? (n ? `${label} · ${n}` : label) : undefined}
                      onClick={() => onPage(it.key)}
                    >
                      <Icon {...ICON} />
                      <span className="sh-label">{label}</span>
                      {n && <span className="sh-count">{n}</span>}
                      {it.soon && <span className="sh-badge-outline">{t("规划中")}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="sh-sb-footer">
        {/* 批量补全/重建在模块里跑，跟页面无关——放这里，切到哪一页都知道后台在动 */}
        {batch && (
          <button
            type="button"
            className="sh-item sh-running"
            // 名字不靠 title（图标栏里 .sh-label 藏了）；流式尾巴是模型写的个人内容，隐私遮挡开着时只给进度
            aria-label={batchLabel}
            title={privacy ? batchLabel : batch.ticker || t("正在处理动态")}
            onClick={onOpenBatch}
          >
            <span className="sh-spin" aria-hidden />
            <span className="sh-label">{batchLabel}</span>
          </button>
        )}

        {collapsed ? (
          <button
            type="button"
            className={`sh-rec sh-rec-mini${recording ? "" : " paused"}`}
            role="switch"
            aria-checked={recording}
            aria-label={t("录制开关")}
            title={recTitle}
            disabled={engineBusy}
            onClick={onToggleRecording}
          >
            <span className="sh-rec-dot" />
          </button>
        ) : (
          <div className={`sh-rec${recording ? "" : " paused"}`} title={recTitle}>
            <div className="sh-rec-top">
              <span className="sh-rec-dot" />
              <span className="sh-rec-label">{recLabel}</span>
              <button
                type="button"
                className="sh-switch"
                role="switch"
                aria-checked={recording}
                aria-label={t("录制开关")}
                disabled={engineBusy}
                onClick={onToggleRecording}
              />
            </div>
            <div className="sh-rec-meta">{recMeta}</div>
          </div>
        )}

        {/* 图标栏竖排：隐私遮挡在设置上面，设置仍是最底下一格。换位置靠 DOM 顺序而不是 CSS order，
            Tab 的顺序才跟画面一致；展开时一行是 [设置][隐私遮挡][主题] */}
        <div className="sh-sb-row">
          {collapsed && privacyBtn}
          <button
            type="button"
            className={`sh-item${page === "settings" ? " active" : ""}`}
            aria-current={page === "settings" ? "page" : undefined}
            aria-label={t("设置")}
            title={collapsed ? t("设置") : undefined}
            onClick={() => onPage("settings")}
          >
            <SettingsIcon {...ICON} />
            <span className="sh-label">{t("设置")}</span>
          </button>
          {!collapsed && privacyBtn}
          <button
            type="button"
            className="sh-btn-icon sm sh-theme-btn"
            title={theme === "dark" ? t("切换到浅色") : t("切换到深色")}
            aria-label={theme === "dark" ? t("切换到浅色") : t("切换到深色")}
            onClick={() => applyTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <Sun {...ICON} /> : <Moon {...ICON} />}
          </button>
        </div>
      </div>
    </aside>
  );
}
