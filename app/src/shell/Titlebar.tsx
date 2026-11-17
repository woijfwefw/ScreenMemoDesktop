import { useSyncExternalStore, type ReactNode, type Ref } from "react";
import { ChevronRight, Search, Undo2 } from "lucide-react";
import type { HomeStats } from "../types";
import DatePicker from "../timeline/DatePicker";
import AppFilter from "../timeline/AppFilter";
import type { AppPalette } from "../timeline/appColor";
import { currentLang, useT } from "../i18n";
import { CATEGORIES, crumbSnapshot, subscribeSection } from "../settings/model";
import { PAGE_META } from "./Sidebar";
import type { Page } from "./types";

/**
 * 主列顶部的 48px 标题栏（整条可拖动窗口，控件自身 no-drag）：
 *   侧栏开关 · | · 面包屑（分组 › 页面） · ⟷ 拖动区 ·
 *   [时间线 / 动态] 回到今天 · 日期按钮组 · [时间线] 应用筛选 · 搜索框 · | · 右栏开关
 *   （AI 页：页面插槽里的 ⋯ 本对话 · 右栏开关，不显示搜索框）
 * 时间线和动态看的是同一天（App 的 selectedDay）：两页的日期控件同一个位置、同一种用法，切页不换日子。
 * 右侧给 Windows 原生标题栏按钮（titleBarOverlay）留出 --caption-w；
 * 窄窗口逐级瘦身（见 shell.css 的媒体查询 + 容器查询），任何宽度都不进原生按钮区。
 * header 带 data-lang：英文文案更宽（「Back to today」「Timeline」），shell.css 里英文的让位阈值单独一组。
 */

export type ShellMenu = null | "date" | "app" | "device";

const IS_MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

/* lucide panel-left / panel-right；展开态把对应一侧的窄条填浅色（VS Code 布局开关的做法），一眼看出开合 */
function PanelIcon({ side, on }: { side: "left" | "right"; on: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {on &&
        (side === "left" ? (
          <path d="M9 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4z" fill="currentColor" fillOpacity=".3" stroke="none" />
        ) : (
          <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4z" fill="currentColor" fillOpacity=".3" stroke="none" />
        ))}
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d={side === "left" ? "M9 3v18" : "M15 3v18"} />
    </svg>
  );
}

export type TitlebarProps = {
  page: Page;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  asideOpen: boolean;
  onToggleAside: () => void;
  menu: ShellMenu;
  onMenu: (m: ShellMenu) => void;
  // 日期
  day: string;
  today: string;
  days: HomeStats["days"];
  dayCount: number;
  totalCount: number;
  prevDay: string | null;
  nextDay: string | null;
  onPickDay: (day: string) => void;
  // 应用筛选
  appFilter: string | null;
  onAppFilter: (id: string | null) => void;
  /** 筛选候选应用（所选日期；搜索时是搜索结果里的），按帧数降序：按钮上叠放前几个的图标 + 应用数，弹层是应用分布 */
  filterApps: { id: string; count: number }[];
  /** 候选帧集的总帧数（弹层「全部应用」那一行） */
  filterTotal: number;
  /** 正在搜索（候选来自搜索结果，跨天） */
  searching: boolean;
  /** 应用筛选弹层底部「查看全部应用」→ 应用页 */
  onOpenApps?: () => void;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  /** 当天的应用调色板：弹层里的分布条 = 活动条的图例（搜索时活动条不显示，不传给弹层） */
  palette?: AppPalette;
  // 搜索
  query: string;
  onQuery: (q: string) => void;
  searchRef: Ref<HTMLInputElement>;
  /** 页面自己的控件（拖动区之后、搜索框之前）。AI 页传 <AiTitlebarSlot />，页面用 portal 把控件渲染进去 */
  pageControls?: ReactNode;
  /** 面包屑第三级（AI 页：会话栏隐藏 / 浮层时是当前对话标题；用户内容，不翻译）。有值时第二级变成普通色 */
  crumbTail?: string | null;
};

export default function Titlebar(props: TitlebarProps) {
  const t = useT();
  const { page, menu, onMenu } = props;
  const meta = PAGE_META[page];
  // 设置页：面包屑是「设置 › 当前分类」（分类由设置页写进 settings/model 的小 store）
  const settingsCrumb = useSyncExternalStore(subscribeSection, crumbSnapshot);
  const crumbRoot = page === "settings" ? meta.label : meta.group;
  const crumbCurrent =
    page !== "settings"
      ? meta.label
      : settingsCrumb === "search"
        ? "搜索结果"
        : (CATEGORIES.find((c) => c.id === settingsCrumb)?.label ?? meta.label);
  const isTimeline = page === "timeline";
  /** 按日浏览的页：标题栏放日期控件（.tl：窄窗口时面包屑的分组名给它让位） */
  const hasDay = isTimeline || page === "dynamics";
  const isAi = page === "ai";
  /** 有整高右栏的页：时间线（今日动态）、AI 助手（来源 / AI 能看到）。开合按页面各记各的（App 传进来的 asideOpen 已经是这一页的） */
  const hasAside = isTimeline || isAi;
  /**
   * AI 页标题栏只放面包屑、⋯ 本对话（页面插槽）和右栏开关：不显示全局搜索框（「新对话」在会话栏里，
   * Ctrl K 照旧切到时间线并聚焦那里的搜索框）。控件少，面包屑的分组名不用让位。
   */
  const showSearch = !isAi;
  /** 按日浏览的页控件多：窄窗口时面包屑的分组名让位 */
  const yieldsCrumb = hasDay;
  const crumbTail = props.crumbTail?.trim() || null;
  const isToday = props.day === props.today;
  const toggleMenu = (m: Exclude<ShellMenu, null>) => (open: boolean) => onMenu(open ? m : null);

  return (
    <header className={`sh-titlebar${yieldsCrumb ? " tl" : ""}`} data-lang={currentLang()}>
      <button
        type="button"
        className="sh-btn-icon sm"
        onClick={props.onToggleSidebar}
        title={`${props.sidebarCollapsed ? t("展开侧栏") : t("收起侧栏")}  ${IS_MAC ? "⌘B" : "Ctrl B"}`}
        aria-label={props.sidebarCollapsed ? t("展开侧栏") : t("收起侧栏")}
        aria-expanded={!props.sidebarCollapsed}
      >
        <PanelIcon side="left" on={!props.sidebarCollapsed} />
      </button>
      <span className="sh-sep-v" />
      <nav className="sh-breadcrumb" aria-label={t("位置")}>
        <span className="sh-crumb sh-crumb-root">{t(crumbRoot)}</span>
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="sh-crumb-chev" />
        {crumbTail ? (
          <>
            <span className="sh-crumb sh-crumb-mid">{t(crumbCurrent)}</span>
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="sh-crumb-chev" />
            <span className="sh-crumb current sh-crumb-tail" aria-current="page" title={crumbTail}>
              {crumbTail}
            </span>
          </>
        ) : (
          <span className="sh-crumb current" aria-current="page">
            {t(crumbCurrent)}
          </span>
        )}
      </nav>

      {/* 空白处拖动窗口 */}
      <div className="sh-drag" />

      {hasDay && !isToday && (
        <button
          type="button"
          className="sh-btn sh-btn-ghost sh-today-btn"
          title={t("回到今天")}
          aria-label={t("回到今天")}
          onClick={() => props.onPickDay(props.today)}
        >
          <Undo2 {...ICON} />
          <span className="sh-today-text">{t("回到今天")}</span>
        </button>
      )}
      {hasDay && (
        <DatePicker
          day={props.day}
          today={props.today}
          days={props.days}
          dayCount={props.dayCount}
          totalCount={props.totalCount}
          prevDay={props.prevDay}
          nextDay={props.nextDay}
          open={menu === "date"}
          onOpenChange={toggleMenu("date")}
          onPick={props.onPickDay}
        />
      )}
      {isTimeline && (
        <AppFilter
          value={props.appFilter}
          onChange={props.onAppFilter}
          apps={props.filterApps}
          total={props.filterTotal}
          isToday={isToday}
          searching={props.searching}
          appName={props.appName}
          icons={props.icons}
          palette={props.searching ? null : props.palette}
          open={menu === "app"}
          onOpenChange={toggleMenu("app")}
          onOpenApps={props.onOpenApps}
        />
      )}

      {props.pageControls}

      {showSearch && (
        <label className="sh-input sh-search">
          <Search {...ICON} />
          <input
            ref={props.searchRef}
            value={props.query}
            onChange={(e) => props.onQuery(e.target.value)}
            placeholder={t("搜索屏幕记忆…")}
            spellCheck={false}
            autoComplete="off"
            aria-label={t("搜索屏幕记忆…")}
          />
          <kbd className="sh-kbd">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
        </label>
      )}

      {hasAside && (
        <>
          {/* 分隔线隔开搜索框和右栏开关；AI 页没有搜索框，⋯ 和右栏开关挨着放 */}
          {showSearch && <span className="sh-sep-v" />}
          <button
            type="button"
            className="sh-btn-icon sm"
            data-aside-toggle=""
            onClick={props.onToggleAside}
            aria-pressed={props.asideOpen}
            aria-label={props.asideOpen ? t("收起右栏") : t("展开右栏")}
            title={`${props.asideOpen ? t("收起右栏") : t("展开右栏")}  ${IS_MAC ? "⌘⌥B" : "Ctrl Alt B"}`}
          >
            <PanelIcon side="right" on={props.asideOpen} />
          </button>
        </>
      )}
    </header>
  );
}
