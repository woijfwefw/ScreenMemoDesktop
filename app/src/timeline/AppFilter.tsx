import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronRight, LayoutGrid, Search } from "lucide-react";
import { tf, useT } from "../i18n";
import type { AppPalette } from "./appColor";

/**
 * 标题栏应用筛选 = 当前帧集的「应用分布」（原右栏「应用分布」卡 + 概况条「N 个应用」都并到这里）。
 * 帧集 = 所选日期；搜索时是搜索结果（跨天，筛选也作用在结果上），文案随之改成「搜索结果中…」。
 * 按钮：
 *   没筛选 → 帧数最多的几个应用叠放成一小摞 +「全部应用」+ 弱化的应用数（「全部 444」tab 的写法）；
 *            不到 2 个应用时退回网格图标（单个图标会被看成「已经筛选了这个应用」）；
 *   筛选中 → 该应用的图标 + 名称（名称长、空间不够时先自己省略，见 shell.css .sh-appwrap）。
 *   窄了（shell.css 的媒体查询 + sh-titlebar 容器查询）只剩图标 / 叠放图标 + ⌄。
 * 弹层：命令面板（搜索框 + 应用列表，每行一根按帧数比例的细条 + 帧数，点一下即只看这个应用），
 * 开关由 App 统一持有（menu === "app"）。
 * 这张表兼作活动条的图例：每行最前面一个色键（和活动条提示框里的一样大）= 这个应用在活动条里的颜色
 * （同一份调色板，App.tsx 算一次），细条也用同一个颜色。正常情况下每个应用都有自己的颜色；
 * 浅灰（活动条「其他」那段的颜色）只剩：图标还在解码、还没登记的新应用，一天超过 16 个应用时名次最靠后的几个。
 * 搜索时活动条不显示，没有色键，细条一律中性灰。
 * 键盘：打开即聚焦搜索框，↑ ↓ 移动高亮，Enter 选中，Esc 由 App 关闭；
 * 用键盘 / 选项 / 再点按钮关掉后焦点回到按钮，点了弹层外面关掉的不抢焦点。
 */

export type AppFilterProps = {
  value: string | null;
  onChange: (id: string | null) => void;
  /** 候选应用（所选日期，搜索时是搜索结果里的），按帧数降序 */
  apps: { id: string; count: number }[];
  /** 帧集总帧数（「全部应用」那一行的计数） */
  total: number;
  isToday: boolean;
  /** 正在搜索：apps / total 来自搜索结果 */
  searching?: boolean;
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 可选：弹层底部「查看全部应用」→ 应用页 */
  onOpenApps?: () => void;
  /** 当天的应用调色板（和活动条共用）；不传 = 细条全用中性灰（搜索时） */
  palette?: AppPalette | null;
};

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;
/** 弹层 id（按钮的 aria-controls） */
const APP_POP_ID = "sh-app-pop";
/** 按钮上叠放几个应用图标 */
const STACK = 3;

/** 英文要分单复数：n = 1 时用单数那条 key（中文两条写法相同，见 i18n.ts「1 项匹配」） */
const plural = (one: string, many: string, n: number) => tf(n === 1 ? one : many, { n });

/** 16px 应用图标；没有图标时用首字母占位（中性灰底，不用珊瑚） */
export function ShAppIcon({ id, name, icons, size = 16 }: { id: string | null; name: string; icons: Record<string, string>; size?: number }) {
  const b64 = id ? icons[id] : undefined;
  return (
    <span className="sh-appicon" style={{ width: size, height: size }} aria-hidden>
      {b64 ? <img src={`data:image/png;base64,${b64}`} alt="" /> : name.charAt(0).toUpperCase()}
    </span>
  );
}

export default function AppFilter({ value, onChange, apps, total, isToday, searching = false, appName, icons, open, onOpenChange, onOpenApps, palette = null }: AppFilterProps) {
  const t = useT();
  const [q, setQ] = useState("");
  const [hl, setHl] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 打开弹层时的焦点（通常是按钮本身）：关掉后还给它 */
  const returnFocus = useRef<HTMLElement | null>(null);
  /** 最近一次指针按下是否落在弹层 / 按钮之外（= 点了别处关掉的） */
  const pressedOutside = useRef(false);

  // 每次打开清空搜索词、高亮回到当前选中项，并把焦点放进搜索框
  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pressedOutside.current = false;
    setQ("");
    const idx = value ? apps.findIndex((a) => a.id === value) : -1;
    setHl(idx >= 0 ? idx + 1 : 0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    // 捕获阶段记下指针按在哪：早于 App 在 mousedown 里关弹层，也早于浏览器把焦点挪到 body
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside.current = !wrapRef.current?.contains(e.target as Node);
    };
    const onKey = () => {
      pressedOutside.current = false;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
      // 关闭（Esc / 选中 / 再点一次按钮）后弹层卸载，焦点会掉到 body —— 交还给打开它的按钮。
      // 点了弹层外面（哪怕点在不可聚焦的空白处）就不抢：PgDn / 空格等按键应该留给用户刚点的地方。
      const back = returnFocus.current;
      returnFocus.current = null;
      if (pressedOutside.current) return;
      requestAnimationFrame(() => {
        const cur = document.activeElement;
        if (back?.isConnected && (!cur || cur === document.body)) back.focus({ preventScroll: true });
      });
    };
    // 只在打开的那一刻重置（不依赖 apps / value）：15s 轮询刷新 apps 不该把用户的高亮拽回去
  }, [open]);

  const query = q.trim().toLowerCase();
  // 可选中的行：没输入时第一行是「全部应用」(id = null)
  const rows = useMemo(() => {
    const matched = apps.filter(
      (a) => !query || appName(a.id).toLowerCase().includes(query) || a.id.toLowerCase().includes(query),
    );
    const list: { id: string | null; count: number }[] = query ? [] : [{ id: null, count: total }];
    return list.concat(matched);
  }, [apps, query, appName, total]);
  /** 细条按帧数最多的应用归一（和原来右栏「应用分布」一致）；搜索时不重新归一，长度可比 */
  const max = apps[0]?.count || 1;

  useEffect(() => {
    setHl((h) => Math.min(h, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${hl}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hl, open]);

  const pick = (id: string | null) => {
    onChange(id);
    onOpenChange(false);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHl((h) => Math.min(rows.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHl((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows[hl];
      if (row) pick(row.id);
    }
  };

  const label = value ? appName(value) : t("全部应用");
  const firstApp = query ? 0 : 1;
  const n = apps.length;
  /** 没筛选、至少 2 个应用：按钮上叠放帧数最多的几个 */
  const stack = !value && n > 1 ? apps.slice(0, STACK) : null;
  const ariaLabel =
    value || !n
      ? tf("应用筛选：{app}", { app: label })
      : plural("应用筛选：全部应用（1 个应用）", "应用筛选：全部应用（{n} 个应用）", n);
  const countTip = searching
    ? plural("搜索结果中 1 个应用", "搜索结果中 {n} 个应用", n)
    : isToday
      ? plural("今日 1 个应用", "今日 {n} 个应用", n)
      : plural("当日 1 个应用", "当日 {n} 个应用", n);
  const tip = value ? tf("只看 {app}", { app: label }) : n ? `${countTip}\n${t("按应用筛选")}` : t("按应用筛选");
  const groupLabel = searching ? t("搜索结果中的应用") : t(isToday ? "今日应用分布" : "当日应用分布");

  return (
    <div className="sh-popwrap sh-appwrap" data-menu-root="app" ref={wrapRef}>
      <button
        type="button"
        className={`sh-btn sh-btn-outline sh-select-btn${value ? " active" : ""}${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? APP_POP_ID : undefined}
        aria-label={ariaLabel}
        title={tip}
        onClick={() => onOpenChange(!open)}
      >
        <span className="sh-val">
          {value ? (
            <ShAppIcon id={value} name={label} icons={icons} />
          ) : stack ? (
            <>
              <span className="sh-app-stack">
                {stack.map((a) => (
                  <ShAppIcon key={a.id} id={a.id} name={appName(a.id)} icons={icons} />
                ))}
              </span>
              {/* 标题栏最挤时（shell.css 容器查询）叠放图标让位给这个网格图标 */}
              <LayoutGrid {...ICON} className="sh-app-glyph" />
            </>
          ) : (
            <LayoutGrid {...ICON} />
          )}
          <span className="sh-val-text">{label}</span>
          {!value && n > 0 && <span className="sh-val-n">{n}</span>}
        </span>
        <ChevronDown {...ICON} className="sh-chev" />
      </button>

      {open && (
        <div className="sh-pop sh-pop-end sh-pop-app" id={APP_POP_ID}>
          <div className="sh-cmd-search">
            <Search {...ICON} />
            <input
              ref={inputRef}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setHl(0);
              }}
              onKeyDown={onKeyDown}
              placeholder={t("搜索应用…")}
              spellCheck={false}
              autoComplete="off"
              aria-label={t("搜索应用")}
            />
          </div>
          <div className={`sh-cmd-list${value ? " filtering" : ""}`} ref={listRef} role="listbox" aria-label={t("应用分布")}>
            {!query && (
              <>
                <button
                  type="button"
                  role="option"
                  aria-selected={!value}
                  data-idx={0}
                  className={`sh-cmd-item${!value ? " selected" : ""}${hl === 0 ? " hl" : ""}`}
                  onMouseMove={() => setHl(0)}
                  onClick={() => pick(null)}
                >
                  {palette && <i className="sh-dist-key blank" aria-hidden />}
                  <span className="sh-all-ic">
                    <LayoutGrid size={11} strokeWidth={1.75} aria-hidden />
                  </span>
                  <span className="sh-cmd-name">{t("全部应用")}</span>
                  <span className="sh-cmd-cnt">{total.toLocaleString("en-US")}</span>
                  <Check {...ICON} className="sh-check" />
                </button>
                <div className="sh-cmd-sep" />
              </>
            )}
            <div className="sh-cmd-group-label">
              <span>{groupLabel}</span>
              <span className="sh-cmd-group-n">{plural("1 个应用", "{n} 个应用", n)}</span>
            </div>
            {rows.length - firstApp <= 0 ? (
              <div className="sh-cmd-empty">{t(n || searching ? "没有匹配的应用" : "这一天还没有记录")}</div>
            ) : (
              rows.slice(firstApp).map((a, i) => {
                const idx = i + firstApp;
                const name = appName(a.id);
                const on = value === a.id;
                const share = total ? Math.round((a.count / total) * 100) : 0;
                const frames = a.count === 1 ? t("1 帧") : tf("{n} 帧", { n: a.count.toLocaleString("en-US") });
                const color = palette?.color(a.id) ?? null;
                // 没颜色（还没登记 / 一天超过 16 个应用）的细条 = 活动条「其他」段的浅灰；搜索时没有调色板，走 CSS 的中性灰
                const fill = color ?? (palette ? "var(--scrub-rest)" : null);
                return (
                  <button
                    type="button"
                    role="option"
                    aria-selected={on}
                    key={a.id}
                    data-idx={idx}
                    className={`sh-cmd-item${on ? " selected" : ""}${hl === idx ? " hl" : ""}`}
                    title={`${name} · ${frames} · ${share < 1 ? "<1" : share}%`}
                    onMouseMove={() => setHl(idx)}
                    onClick={() => pick(a.id)}
                  >
                    {palette && (
                      <i className="sh-dist-key" style={color ? ({ "--c": color } as CSSProperties) : undefined} aria-hidden />
                    )}
                    <ShAppIcon id={a.id} name={name} icons={icons} />
                    <span className="sh-cmd-name">{name}</span>
                    <span className="sh-dist-track" aria-hidden>
                      <span
                        className="sh-dist-fill"
                        style={{ width: `${Math.max(3, Math.round((a.count / max) * 100))}%`, ...(fill ? ({ "--c": fill } as CSSProperties) : null) }}
                      />
                    </span>
                    <span className="sh-cmd-cnt">{a.count.toLocaleString("en-US")}</span>
                    <Check {...ICON} className="sh-check" />
                  </button>
                );
              })
            )}
          </div>
          {onOpenApps && (
            <div className="sh-cmd-foot">
              <button
                type="button"
                className="sh-cmd-foot-link"
                onClick={() => {
                  onOpenChange(false);
                  onOpenApps();
                }}
              >
                {t("查看全部应用")}
                <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
