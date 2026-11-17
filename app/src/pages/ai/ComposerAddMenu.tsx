/**
 * M5 Composer：输入框左下角——「+」菜单（ComposerAddMenu，规格 §6.3，.sh-pop + .sh-cmd-*，宽 320）和模型选择器（ComposerModelPicker）。
 *
 * 「+」菜单（输入框吸底时向上展开，空态时向下；窗口矮了照样滚）：
 *   添加图片…（当前模型看不了图时禁用并写原因）· 收藏的截图 › · 动态片段 ›
 *   ── 时间范围：[今天][昨天][本周][上周][自定义…]（选中 = 中性底 + ✓，悬停写出解析出的日期）
 *   ── 应用 · 今天用得最多（色键 + 图标 + 细条 + 时长 + ✓，同 AppFilter 弹层；全部 N 个 ›）
 *   ── 快捷任务 /
 * 键盘捷径：在词首输入 `@` 打开同一个菜单，只列「时间范围 / 应用」，继续输入就过滤；↑↓ 选，Enter / Tab 加上，Esc 关。
 * 当前模型明确看不了图（page.model.vision === false）时，往输入框粘贴 / 拖进图片也拦下，弹 toast 说原因（规格 §15 #28）。
 *
 * ComposerModelPicker（ComposerLeading 插槽）：原样搬来的 SmComposerLeading（ModelPicker，运行中禁用）。不写死模型列表。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FC, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { ComposerPrimitive, useAuiState } from "@assistant-ui/react";
import { Activity, Check, ChevronLeft, ChevronRight, ImagePlus, Plus, Star, Zap } from "lucide-react";
import { ModelPicker } from "../../ai/ModelPicker";
import { currentLang, t, tf, useT } from "../../i18n";
import { isNsfwFrame, isPrivateFrame, useMediaProtection } from "../../mediaPrivacy";
import { invoke } from "../../platform";
import { ShAppIcon } from "../../timeline/AppFilter";
import { useAppPalette } from "../../timeline/appColor";
import { useDaySegments } from "../../timeline/useDaySegments";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { getAiScopeStats } from "./api";
import { useAiChat, useAiPage, useComposerKeyHandler } from "./context";
import {
  addDays,
  appUsageFromFrames,
  chipTitle,
  dayKey,
  dayRangeChip,
  fmtClock,
  fmtUsage,
  fmtWhen,
  presetLabel,
  startOfDay,
  weekStartDay,
} from "./scopeResolver";
import { ComposerPopover, composerParts, moveMenuFocus, openTemplatePicker } from "./SlashMenu";
import type { AskAiContext, ScopeChip, TimePreset } from "./types";
import "./composer.css";

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;
const PRESETS: readonly TimePreset[] = ["today", "yesterday", "thisWeek", "lastWeek"];
/** 菜单里直接列几个应用（其余在「全部 N 个 ›」里） */
const TOP_APPS = 4;
/** @ 过滤时最多列几个应用 */
const MENTION_APPS = 6;
/** 预设的别名（@ 过滤用，不显示）：界面语言之外也认中英文 */
const PRESET_ALIASES: Record<TimePreset, string> = {
  today: "今天 today",
  yesterday: "昨天 yesterday",
  thisWeek: "本周 这周 this week",
  lastWeek: "上周 last week",
  custom: "自定义 custom range",
};

/* =====================================================================
   今天各应用的用量（「+」菜单打开时取，缓存 1 分钟）
   ===================================================================== */

type AppUsage = { appId: string; ms: number; frames: number };
let usageCache: { day: string; at: number; apps: AppUsage[] } | null = null;

async function loadTodayUsage(now: number): Promise<AppUsage[]> {
  const day = dayKey(now);
  if (usageCache && usageCache.day === day && now - usageCache.at < 60_000) return usageCache.apps;
  let apps: AppUsage[] | null = null;
  // M8 的 ai_scope_stats 带了时长就用它（一次聚合查询）；老后端 / 没带时长时按当天的帧估算（同应用详情的估算规则）
  try {
    const stats = await getAiScopeStats({ start: startOfDay(now), end: now });
    if (stats?.perApp?.some((p) => typeof p.durationMs === "number")) {
      apps = stats.perApp
        .filter((p) => !!p.appId)
        .map((p) => ({ appId: p.appId, ms: p.durationMs ?? 0, frames: p.screenshots }))
        .sort((a, b) => b.ms - a.ms || b.frames - a.frames);
    }
  } catch {
    apps = null;
  }
  if (!apps) {
    const rows = await invoke<FrameRow[]>("day_frames", { day, all: true, regions: false });
    apps = appUsageFromFrames(rows ?? [], now);
  }
  usageCache = { day, at: now, apps };
  return apps;
}

function useTodayUsage(active: boolean): { apps: AppUsage[]; loading: boolean } {
  const [state, setState] = useState<{ apps: AppUsage[]; loading: boolean }>(() => ({ apps: usageCache?.apps ?? [], loading: false }));
  useEffect(() => {
    if (!active) return;
    let alive = true;
    setState((prev) => ({ ...prev, loading: true }));
    loadTodayUsage(Date.now())
      .then((apps) => alive && setState({ apps, loading: false }))
      .catch(() => alive && setState((prev) => ({ ...prev, loading: false })));
    return () => {
      alive = false;
    };
  }, [active]);
  return state;
}

/* =====================================================================
   「+」菜单
   ===================================================================== */

type Menu = { via: "click" } | { via: "mention"; query: string; from: number; to: number };
type View = "main" | "favorites" | "moments" | "apps" | "custom";
type Option = { key: string; kind: "preset"; preset: TimePreset } | { key: string; kind: "app"; appId: string };

/** 词首的 `@查询`（到光标为止） */
const MENTION = /(^|\s)@([^\s@]{0,24})$/u;

export const ComposerAddMenu: FC = () => {
  useT();
  const page = useAiPage();
  const text = useAuiState((s) => s.composer.text);
  const isEmpty = useAuiState((s) => s.thread.messages.length === 0);
  const btn = useRef<HTMLButtonElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [view, setView] = useState<View>("main");
  const [hl, setHl] = useState(0);
  /** Esc 关掉的那个 `@`（位置）：同一个 @ 不再自己弹出来 */
  const dismissedAt = useRef<number | null>(null);
  const menuRef = useRef(menu);
  menuRef.current = menu;

  const usage = useTodayUsage(menu !== null);
  const ranked = useMemo(
    () => [...usage.apps].sort((a, b) => b.frames - a.frames).map((a) => ({ appId: a.appId, count: a.frames })),
    [usage.apps],
  );
  const palette = useAppPalette(page.icons, ranked);
  const { requestIcons } = page;
  useEffect(() => {
    if (menu && usage.apps.length) requestIcons?.(usage.apps.map((a) => a.appId));
  }, [menu, usage.apps, requestIcons]);

  /* ---------- @ 检测：跟着输入框文字和光标走 ---------- */
  useEffect(() => {
    const { input } = composerParts(btn.current);
    const focused = !!input && document.activeElement === input;
    const caret = input?.selectionStart ?? (text ?? "").length;
    const match = focused ? MENTION.exec((text ?? "").slice(0, caret)) : null;
    if (!match) {
      dismissedAt.current = null;
      setMenu((cur) => (cur?.via === "mention" ? null : cur));
      return;
    }
    const from = caret - match[2].length - 1;
    if (dismissedAt.current === from) return;
    setMenu((cur) => (cur?.via === "click" ? cur : { via: "mention", query: match[2], from, to: caret }));
    setView("main");
  }, [text]);

  /** refocus：button = 回「+」；input = 回输入框；none = 不动（点了外面）；省略 = 焦点在菜单里时回「+」 */
  const close = useCallback((refocus?: "button" | "input" | "none") => {
    const wasInside = !!pop.current?.contains(document.activeElement);
    setMenu(null);
    setView("main");
    const target = refocus === "none" ? null : (refocus ?? (wasInside ? "button" : null));
    if (!target) return;
    requestAnimationFrame(() => {
      if (target === "button") btn.current?.focus();
      else composerParts(btn.current).input?.focus();
    });
  }, []);

  /* ---------- 选项 ---------- */
  const chips = page.scope.chips;
  const timeChip = chips.find((c): c is Extract<ScopeChip, { kind: "time" }> => c.kind === "time") ?? null;
  const activePreset: TimePreset | null = timeChip ? (timeChip.preset !== "custom" && timeChip.start == null ? timeChip.preset : "custom") : null;
  const appOn = (id: string) => chips.some((c) => c.kind === "app" && c.appId === id);
  const query = menu?.via === "mention" ? menu.query.toLowerCase() : "";
  const lang = currentLang();

  const presetOptions = useMemo<Option[]>(
    () =>
      [...PRESETS, "custom" as const]
        .filter((p) => !query || `${presetLabel(p)} ${PRESET_ALIASES[p]}`.toLowerCase().includes(query))
        .map((p) => ({ key: `p:${p}`, kind: "preset", preset: p })),
    [query, lang], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const appList = useMemo(() => {
    if (!query) return usage.apps;
    return usage.apps.filter((a) => page.appName(a.appId).toLowerCase().includes(query) || a.appId.toLowerCase().includes(query));
  }, [usage.apps, query, page]);
  const shownApps = menu?.via === "mention" ? appList.slice(0, query ? MENTION_APPS : TOP_APPS) : appList.slice(0, TOP_APPS);
  const options = useMemo<Option[]>(
    () => [...presetOptions, ...shownApps.map((a) => ({ key: `a:${a.appId}`, kind: "app" as const, appId: a.appId }))],
    [presetOptions, shownApps],
  );
  useEffect(() => setHl(0), [query, menu?.via]);

  /* ---------- 动作 ---------- */
  const removeMentionToken = useCallback(() => {
    const cur = menuRef.current;
    if (cur?.via !== "mention") return;
    const value = page.composer.getText();
    const next = `${value.slice(0, cur.from)}${value.slice(cur.to)}`.replace(/ {2,}/g, " ");
    page.composer.setText(next.trimStart() === next ? next : next.trimStart());
  }, [page.composer]);

  const togglePreset = (preset: TimePreset) => {
    if (preset === "custom") {
      if (menuRef.current?.via === "mention") {
        removeMentionToken();
        setMenu({ via: "click" });
      }
      setView("custom");
      return;
    }
    if (menuRef.current?.via === "mention") {
      removeMentionToken();
      page.scope.addChip({ kind: "time", preset });
      close("input");
      return;
    }
    if (activePreset === preset && timeChip) page.scope.removeChip(timeChip.id);
    else page.scope.addChip({ kind: "time", preset });
  };

  const toggleApp = (appId: string) => {
    if (menuRef.current?.via === "mention") {
      removeMentionToken();
      if (!appOn(appId)) page.scope.addChip({ kind: "app", appId });
      close("input");
      return;
    }
    const existing = chips.find((c) => c.kind === "app" && c.appId === appId);
    if (existing) page.scope.removeChip(existing.id);
    else page.scope.addChip({ kind: "app", appId });
  };

  const pickOption = (option: Option | undefined) => {
    if (!option) return;
    if (option.kind === "preset") togglePreset(option.preset);
    else toggleApp(option.appId);
  };

  /* ---------- @ 模式的键盘（焦点在输入框里） ---------- */
  useComposerKeyHandler((event) => {
    const cur = menuRef.current;
    if (cur?.via !== "mention" || !options.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      setHl((h) => (h + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
      return true;
    }
    if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
      pickOption(options[Math.min(hl, options.length - 1)]);
      return true;
    }
    if (event.key === "Escape") {
      dismissedAt.current = cur.from;
      setMenu(null);
      return true;
    }
    return false;
  });

  /* ---------- 点开：焦点进菜单 ---------- */
  useEffect(() => {
    if (menu?.via !== "click") return;
    const id = requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>("[data-menu-item]:not(:disabled)")?.focus());
    return () => cancelAnimationFrame(id);
  }, [menu?.via, view]);

  useEffect(() => {
    if (menu?.via !== "mention") return;
    pop.current?.querySelector<HTMLElement>(`[data-opt="${options[hl]?.key}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hl, menu?.via, options]);

  /* ---------- 看不了图的模型：粘贴 / 拖进图片也拦下 ---------- */
  useVisionGuard(btn, page.model.vision === false, (msg) => page.toast.show({ text: msg, kind: "info" }));

  const onListKey = (event: ReactKeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveMenuFocus(pop.current, event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "ArrowLeft" && view !== "main" && view !== "custom") {
      event.preventDefault();
      setView("main");
    }
  };

  const { shell } = composerParts(btn.current);
  const mention = menu?.via === "mention";
  const hlKey = mention ? options[hl]?.key : undefined;
  const visionOff = page.model.vision === false;
  // @ 过滤到什么都没有：不弹（Enter 照常发送）
  const open = menu !== null && !(mention && options.length === 0);

  const attachFrame = (frame: FrameRow) => {
    const exists = page.scope.attachments.some((a) => a.kind === "frame" && a.frames?.[0]?.id === frame.id);
    if (!exists) {
      const ctx: AskAiContext = {
        source: "timeline",
        kind: "frame",
        frames: [frame],
        at: frame.capturedAt,
        appId: frame.appId,
        ...(frame.windowTitle ? { title: frame.windowTitle } : {}),
        via: "favorites",
      };
      page.scope.addAttachment(ctx);
    }
    close("input");
  };

  const appRow = (a: AppUsage, max: number) => {
    const name = page.appName(a.appId);
    const on = appOn(a.appId);
    const color = palette.color(a.appId);
    const fill = color ?? "var(--scrub-rest)";
    const key = `a:${a.appId}`;
    return (
      <button
        type="button"
        key={a.appId}
        data-menu-item
        data-opt={key}
        role="menuitemcheckbox"
        aria-checked={on}
        className={`sh-cmd-item${on ? " selected" : ""}${hlKey === key ? " hl" : ""}`}
        title={`${name} · ${fmtUsage(a.ms)}`}
        onMouseMove={mention ? () => setHl(options.findIndex((o) => o.key === key)) : undefined}
        onClick={() => toggleApp(a.appId)}
      >
        <i className="sh-dist-key" style={{ "--c": fill } as CSSProperties} aria-hidden />
        <ShAppIcon id={a.appId} name={name} icons={page.icons} />
        <span className="sh-cmd-name">{name}</span>
        <span className="sh-dist-track" aria-hidden>
          <span className="sh-dist-fill" style={{ width: `${Math.max(3, Math.round((a.ms / (max || 1)) * 100))}%`, "--c": fill } as CSSProperties} />
        </span>
        <span className="sh-cmd-cnt aic-dur">{fmtUsage(a.ms)}</span>
        <Check {...ICON} className="sh-check" />
      </button>
    );
  };

  const maxMs = usage.apps[0]?.ms ?? 1;

  const main = (
    <>
      {!mention && (
        <>
          {visionOff ? (
            <button type="button" className="sh-cmd-item aic-dis" disabled aria-disabled="true" title={t("当前模型看不了图片")}>
              <ImagePlus {...ICON} className="sh-cmd-ic" />
              <span className="sh-cmd-name aic-flex-none">{t("添加图片…")}</span>
              <span className="aic-hint">{t("当前模型看不了图片")}</span>
            </button>
          ) : (
            <ComposerPrimitive.AddAttachment asChild>
              <button type="button" className="sh-cmd-item" data-menu-item role="menuitem" onClick={() => close("none")}>
                <ImagePlus {...ICON} className="sh-cmd-ic" />
                <span className="sh-cmd-name aic-flex-none">{t("添加图片…")}</span>
                <span className="aic-hint">{t("也可以直接粘贴或拖进来")}</span>
              </button>
            </ComposerPrimitive.AddAttachment>
          )}
          <button type="button" className="sh-cmd-item" data-menu-item role="menuitem" aria-haspopup="menu" onClick={() => setView("favorites")}>
            <Star {...ICON} className="sh-cmd-ic" />
            <span className="sh-cmd-name">{t("收藏的截图")}</span>
            <ChevronRight size={14} strokeWidth={1.75} className="aic-chev" aria-hidden />
          </button>
          <button type="button" className="sh-cmd-item" data-menu-item role="menuitem" aria-haspopup="menu" onClick={() => setView("moments")}>
            <Activity {...ICON} className="sh-cmd-ic" />
            <span className="sh-cmd-name">{t("动态片段")}</span>
            <ChevronRight size={14} strokeWidth={1.75} className="aic-chev" aria-hidden />
          </button>
          <div className="sh-cmd-sep" />
        </>
      )}
      {presetOptions.length > 0 && (
        <>
          <div className="sh-cmd-group-label">
            <span>{t("时间范围")}</span>
          </div>
          <div className="aic-rng" role="group" aria-label={t("时间范围")}>
            {presetOptions.map((option) => {
              if (option.kind !== "preset") return null;
              const p = option.preset;
              const on = activePreset === p;
              const label = p === "custom" ? t("自定义…") : presetLabel(p);
              const tip =
                p === "custom"
                  ? on && timeChip
                    ? chipTitle(timeChip)
                    : t("选一段日期")
                  : chipTitle({ id: "", kind: "time", preset: p });
              return (
                <button
                  type="button"
                  key={option.key}
                  data-menu-item
                  data-opt={option.key}
                  role="menuitemradio"
                  aria-checked={on}
                  className={`aic-pill${on ? " on" : ""}${hlKey === option.key ? " hl" : ""}`}
                  title={tip}
                  onMouseMove={mention ? () => setHl(options.findIndex((o) => o.key === option.key)) : undefined}
                  onClick={() => togglePreset(p)}
                >
                  {on && <Check size={14} strokeWidth={2} aria-hidden />}
                  {label}
                </button>
              );
            })}
          </div>
        </>
      )}
      {(!mention || shownApps.length > 0 || !query) && (
        <>
          {presetOptions.length > 0 && <div className="sh-cmd-sep" />}
          <div className="sh-cmd-group-label">
            <span>{t("应用 · 今天用得最多")}</span>
            {!mention && usage.apps.length > TOP_APPS && (
              <button type="button" className="aic-group-link" data-menu-item onClick={() => setView("apps")}>
                {tf("全部 {n} 个", { n: usage.apps.length })}
                <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
              </button>
            )}
          </div>
          {shownApps.length > 0 ? (
            shownApps.map((a) => appRow(a, maxMs))
          ) : (
            <div className="sh-cmd-empty aic-empty">{usage.loading ? t("正在加载…") : query ? t("没有匹配的应用") : t("今天还没录到内容")}</div>
          )}
        </>
      )}
      {!mention && (
        <>
          <div className="sh-cmd-sep" />
          <button
            type="button"
            className="sh-cmd-item"
            data-menu-item
            role="menuitem"
            onClick={() => {
              setMenu(null);
              setView("main");
              openTemplatePicker();
            }}
          >
            <Zap {...ICON} className="sh-cmd-ic" />
            <span className="sh-cmd-name">{t("快捷任务")}</span>
            <span className="aic-kb">/</span>
          </button>
        </>
      )}
    </>
  );

  const back = (label: string) => (
    <div className="aic-sub-head">
      <button type="button" className="aic-back" data-menu-item onClick={() => setView("main")}>
        <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
        <span>{label}</span>
      </button>
    </div>
  );

  let body = main;
  if (view === "favorites") body = <>{back(t("收藏的截图"))}<FavoritesView onPick={attachFrame} /></>;
  else if (view === "moments") body = <>{back(t("动态片段"))}<MomentsView /></>;
  else if (view === "apps")
    body = (
      <>
        {back(t("应用 · 今天"))}
        {usage.apps.map((a) => appRow(a, maxMs))}
      </>
    );
  else if (view === "custom")
    body = (
      <>
        {back(t("自定义时间范围"))}
        <CustomRange
          onPick={(chip) => {
            page.scope.addChip(chip);
            setView("main");
          }}
        />
      </>
    );

  return (
    <div className="aic-add">
      <button
        ref={btn}
        type="button"
        className={`aic-plus${open ? " open" : ""}`}
        title={t("添加内容和范围")}
        aria-label={t("添加内容和范围")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close("button") : (setMenu({ via: "click" }), setView("main")))}
      >
        <Plus {...ICON} />
      </button>
      <ComposerPopover
        open={open}
        onClose={(reason) => {
          const cur = menuRef.current;
          if (cur?.via === "mention") {
            dismissedAt.current = cur.from;
            close(reason === "escape" ? "input" : "none");
          } else close(reason === "escape" ? "button" : "none");
        }}
        anchor={shell ?? btn.current}
        placement={isEmpty ? "down" : "up"}
        width={320}
        ignore={mention ? [shell, btn.current] : [btn.current]}
        role="menu"
        label={t("添加内容和范围")}
        className="aic-menu"
        popRef={(el) => (pop.current = el)}
      >
        <div className="sh-cmd-list aic-menu-list" onKeyDown={onListKey}>
          {body}
        </div>
      </ComposerPopover>
    </div>
  );
};

/* =====================================================================
   子列表
   ===================================================================== */

/** 收藏的截图（最新的在前）：点一张 = 加成上下文卡 */
const FavoritesView: FC<{ onPick(frame: FrameRow): void }> = ({ onPick }) => {
  const page = useAiPage();
  const protection = useMediaProtection();
  const [frames, setFrames] = useState<FrameRow[] | null>(null);
  useEffect(() => {
    let alive = true;
    invoke<FrameRow[]>("favorite_frames")
      .then((rows) => alive && setFrames([...(rows ?? [])].sort((a, b) => b.capturedAt - a.capturedAt).slice(0, 60)))
      .catch(() => alive && setFrames([]));
    return () => {
      alive = false;
    };
  }, []);
  const { requestIcons } = page;
  useEffect(() => {
    if (frames?.length) requestIcons?.([...new Set(frames.map((f) => f.appId).filter((x): x is string => !!x))]);
  }, [frames, requestIcons]);
  if (frames === null) return <div className="sh-cmd-empty aic-empty">{t("正在加载…")}</div>;
  if (!frames.length) return <div className="sh-cmd-empty aic-empty">{t("还没有收藏的截图")}</div>;
  const now = Date.now();
  return (
    <>
      {frames.map((f) => {
        const app = page.appName(f.appId);
        // 隐私模式 / 成人内容保护遮住了缩略图时，窗口标题也不写（同 FrameCard）；备注是用户自己写的
        const concealed = (protection.privacyMode && isPrivateFrame(f)) || (protection.nsfwProtection && isNsfwFrame(f));
        const title = f.note?.trim() || (concealed ? app : f.windowTitle?.trim() || app);
        return (
          <button type="button" key={f.id} className="sh-cmd-item aic-fav" data-menu-item role="menuitem" title={`${title} · ${fmtWhen(f.capturedAt, now)}`} onClick={() => onPick(f)}>
            <FrameThumbnail frame={f} maxDim={96} className="aic-fav-thumb" />
            <span className="sh-cmd-name">{title}</span>
            <span className="sh-cmd-cnt">{fmtWhen(f.capturedAt, now)}</span>
          </button>
        );
      })}
    </>
  );
};

/** 今天和昨天整理好的动态：点一段 = 加 / 去掉一个动态范围 chip */
const MomentsView: FC = () => {
  const page = useAiPage();
  const now = Date.now();
  const today = dayKey(now);
  const yesterday = dayKey(addDays(startOfDay(now), -1));
  const todaySegs = useDaySegments(today);
  const yesterdaySegs = useDaySegments(yesterday);
  const chips = page.scope.chips;
  const on = (id: number) => chips.find((c) => c.kind === "segment" && c.segmentId === id);
  const group = (label: string, day: string, segs: typeof todaySegs) =>
    segs.length > 0 && (
      <div key={day}>
        <div className="sh-cmd-group-label">
          <span>{label}</span>
          <span className="sh-cmd-group-n">{segs.length}</span>
        </div>
        {segs.map((s) => {
          const chip = on(s.id);
          return (
            <button
              type="button"
              key={s.id}
              data-menu-item
              role="menuitemcheckbox"
              aria-checked={!!chip}
              className={`sh-cmd-item${chip ? " selected" : ""}`}
              title={s.title}
              onClick={() => (chip ? page.scope.removeChip(chip.id) : page.scope.addChip({ kind: "segment", day, segmentId: s.id, title: s.title }))}
            >
              <Activity {...ICON} className="sh-cmd-ic" />
              <span className="sh-cmd-name">{s.title}</span>
              <span className="sh-cmd-cnt">
                {fmtClock(s.startTime)}–{fmtClock(s.endTime)}
              </span>
              <Check {...ICON} className="sh-check" />
            </button>
          );
        })}
      </div>
    );
  if (!todaySegs.length && !yesterdaySegs.length) return <div className="sh-cmd-empty aic-empty">{t("最近两天还没有整理好的动态")}</div>;
  return (
    <>
      {group(t("今天"), today, todaySegs)}
      {group(t("昨天"), yesterday, yesterdaySegs)}
    </>
  );
};

/** 「自定义…」：按区域设置的周起始日排的月历，点两下选出开始日和结束日（同一天点两下 = 那一天） */
const CustomRange: FC<{ onPick(chip: Omit<Extract<ScopeChip, { kind: "time" }>, "id">): void }> = ({ onPick }) => {
  const now = Date.now();
  const today = startOfDay(now);
  const first = weekStartDay();
  const lang = currentLang() === "en" ? "en-US" : "zh-CN";
  const [month, setMonth] = useState(() => {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  });
  const [anchor, setAnchor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  const cells = useMemo(() => {
    const m = new Date(month);
    const lead = (((m.getDay() - first) % 7) + 7) % 7;
    return Array.from({ length: 42 }, (_, k) => {
      const d = new Date(m.getFullYear(), m.getMonth(), 1 - lead + k);
      return { ms: d.getTime(), date: d.getDate(), outside: d.getMonth() !== m.getMonth() };
    });
  }, [month, first]);
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang, { weekday: "narrow" });
    // 2026-11-15 是周日：从它往后数到周起始日
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2026, 10, 15 + ((first + i) % 7))));
  }, [lang, first]);
  const title = new Intl.DateTimeFormat(lang, { year: "numeric", month: "long" }).format(new Date(month));
  const shift = (delta: number) => {
    const m = new Date(month);
    setMonth(new Date(m.getFullYear(), m.getMonth() + delta, 1).getTime());
  };
  const thisMonth = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime();
  const other = hover ?? anchor;
  const lo = anchor != null && other != null ? Math.min(anchor, other) : null;
  const hi = anchor != null && other != null ? Math.max(anchor, other) : null;

  return (
    <div className="aic-cal">
      <div className="sh-cal-head">
        <button type="button" className="sh-btn-icon sm sh-outline" data-menu-item onClick={() => shift(-1)} aria-label={t("上个月")} title={t("上个月")}>
          <ChevronLeft {...ICON} />
        </button>
        <span className="sh-cal-title">{title}</span>
        <button
          type="button"
          className="sh-btn-icon sm sh-outline"
          data-menu-item
          disabled={month >= thisMonth}
          onClick={() => shift(1)}
          aria-label={t("下个月")}
          title={t("下个月")}
        >
          <ChevronRight {...ICON} />
        </button>
      </div>
      <div className="sh-cal-grid" role="grid" onMouseLeave={() => setHover(null)}>
        {weekdays.map((w, i) => (
          <span key={i} className="sh-cal-wd" aria-hidden>
            {w}
          </span>
        ))}
        {cells.map((c) => {
          const future = c.ms > today;
          const inRange = lo != null && hi != null && c.ms >= lo && c.ms <= hi;
          const end = c.ms === anchor || (anchor != null && c.ms === hover);
          return (
            <button
              type="button"
              key={c.ms}
              data-menu-item
              disabled={future}
              className={`sh-cal-day${c.outside ? " outside" : ""}${c.ms === today ? " today" : ""}${inRange ? " aic-in" : ""}${end ? " aic-end" : ""}`}
              aria-pressed={c.ms === anchor}
              aria-label={new Intl.DateTimeFormat(lang, { month: "long", day: "numeric", weekday: "long" }).format(new Date(c.ms))}
              onMouseEnter={() => anchor != null && setHover(c.ms)}
              onFocus={() => anchor != null && setHover(c.ms)}
              onClick={() => {
                if (anchor == null) {
                  setAnchor(c.ms);
                  return;
                }
                onPick(dayRangeChip(anchor, c.ms));
              }}
            >
              {c.date}
            </button>
          );
        })}
      </div>
      <div className="aic-cal-hint">{anchor == null ? t("先点开始日，再点结束日") : t("再点一下结束日（同一天点两下 = 只看那一天）")}</div>
    </div>
  );
};

/* =====================================================================
   看不了图的模型：拦下粘贴 / 拖进来的图片
   ===================================================================== */

const hasImageFiles = (data: DataTransfer | null) =>
  !!data && [...(data.items ?? [])].some((item) => item.kind === "file" && item.type.startsWith("image/"));

/**
 * 捕获阶段（window）先看一眼：目标在这个输入框里、带图片文件、当前模型明确看不了图 → 不交给 assistant-ui 加附件，
 * 弹 toast 说原因。粘贴的文字照常进输入框（不 preventDefault）；拖放要 preventDefault（免得窗口打开那个文件），
 * 再补一个 dragleave 让外框退出「拖进来」的样子。
 */
function useVisionGuard(anchor: RefObject<HTMLElement | null>, blocked: boolean, notify: (text: string) => void) {
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  useEffect(() => {
    if (!blocked) return;
    const inside = (target: EventTarget | null) => {
      const root = anchor.current?.closest(".aui-composer-root");
      return !!root && target instanceof Node && root.contains(target);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (!inside(event.target) || !hasImageFiles(event.clipboardData)) return;
      event.stopPropagation();
      notifyRef.current(t("当前模型看不了图片，图片没有加进来"));
    };
    const onDrop = (event: DragEvent) => {
      if (!inside(event.target) || !hasImageFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      const zone = (event.target as Element).closest?.("[data-slot='aui_composer-shell']");
      zone?.dispatchEvent(new DragEvent("dragleave", { bubbles: true, cancelable: true, relatedTarget: null }));
      notifyRef.current(t("当前模型看不了图片，图片没有加进来"));
    };
    window.addEventListener("paste", onPaste, true);
    window.addEventListener("drop", onDrop, true);
    return () => {
      window.removeEventListener("paste", onPaste, true);
      window.removeEventListener("drop", onDrop, true);
    };
  }, [blocked, anchor]);
}

/* =====================================================================
   模型选择器（原样）
   ===================================================================== */

/** 对话模型选择器（跨服务搜索、分组、能力标签；选择即写回 contexts.chat，下一次请求生效） */
export const ComposerModelPicker: FC = () => {
  const page = useAiPage();
  const chat = useAiChat();
  useT();
  return (
    <div className="aic-model-slot">
      <ModelPicker
        purpose="chat"
        variant="composer"
        disabled={chat.busy}
        disabledTitle={t("回复结束后再切换模型")}
        onManage={page.nav.manageModels}
        onFix={page.nav.fixService}
      />
    </div>
  );
};
