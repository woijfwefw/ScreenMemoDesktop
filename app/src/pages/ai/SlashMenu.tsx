/**
 * M5 Composer：快捷任务和我的模板菜单（规格 §6.3、§10）。
 * - 输入框开头输入 `/`：打开，继续输入就过滤（焦点留在输入框里，↑↓ 选、Enter / Tab 填入、Esc 关）；
 * - 「+」菜单底部「快捷任务 /」：同一个菜单，焦点进菜单。
 * 选一个 = 把模板文字和预设范围 chip 一起填进输入框，不发送（composer.insertTemplate）。
 * 输入框里有自己写的话时，菜单底部有「把输入框里的话存为模板」。
 *
 * 这个文件还放了本模块几个弹层共用的东西（「+」菜单、上下文圆环也用）：
 * - ComposerPopover：portal 到 body 的 .sh-pop，按锚点算 fixed 位置（输入框吸底时向上、空态时向下，放不下就翻），
 *   点外面关、Esc 关（useEscapeLayer），窗口矮了照样滚；
 * - templateMenuStore / openTemplatePicker()：「+」菜单打开快捷任务菜单用。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FC, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAuiState } from "@assistant-ui/react";
import { BookmarkPlus, X } from "lucide-react";
import { currentLang, t, useT } from "../../i18n";
import { createStore, useAiPage, useComposerKeyHandler, useEscapeLayer, useStore } from "./context";
import {
  BUILTIN_TEMPLATES,
  deleteTemplate,
  filterTemplates,
  saveTemplate,
  templateDescription,
  templateIcon,
  templateText,
  templateTitle,
  useMyTemplates,
  type QuickTemplate,
} from "./templates";
import "./composer.css";

/* =====================================================================
   共用弹层
   ===================================================================== */

export type PopoverPlacement = "up" | "down";

/** 为什么关：Esc（焦点该回到打开它的地方）/ 点了外面（焦点留在用户点的地方） */
export type PopoverCloseReason = "escape" | "outside";

type PopoverProps = {
  open: boolean;
  onClose(reason: PopoverCloseReason): void;
  /** 定位用的元素（输入框外框 / 按钮） */
  anchor: HTMLElement | null;
  /** 首选方向；放不下时翻到另一边 */
  placement: PopoverPlacement;
  align?: "start" | "end";
  width: number;
  /** 点这些元素不算「点外面」（打开它的按钮） */
  ignore?: readonly (HTMLElement | null | undefined)[];
  className?: string;
  role?: string;
  label?: string;
  id?: string;
  children: ReactNode;
  /** 弹层元素（键盘导航要找里面的项） */
  popRef?: (el: HTMLDivElement | null) => void;
};

/** 标题栏 48 + 一点余量：弹层不盖到标题栏（右上 138px 是原生按钮区） */
const TOP_GUARD = 56;
const GAP = 6;
const EDGE = 8;

export function ComposerPopover({ open, onClose, anchor, placement, align = "start", width, ignore, className, role, label, id, children, popRef }: PopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState<CSSProperties | null>(null);
  useEscapeLayer(open, () => onClose("escape"));

  const place = useCallback(() => {
    if (!anchor || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const above = rect.top - GAP - TOP_GUARD;
    const below = vh - rect.bottom - GAP - EDGE;
    const wanted = Math.min(ref.current?.scrollHeight ?? 480, 560);
    let dir = placement;
    if (dir === "up" && above < Math.min(wanted, 240) && below > above) dir = "down";
    else if (dir === "down" && below < Math.min(wanted, 240) && above > below) dir = "up";
    const w = Math.min(width, vw - 2 * EDGE);
    const left = align === "start" ? rect.left - 1 : rect.right - w + 1;
    const next: CSSProperties = {
      position: "fixed",
      width: w,
      left: Math.max(EDGE, Math.min(left, vw - w - EDGE)),
      maxHeight: Math.max(120, dir === "up" ? above : below),
    };
    if (dir === "up") next.bottom = vh - rect.top + GAP;
    else next.top = rect.bottom + GAP;
    setStyle((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.bottom === next.bottom && prev.maxHeight === next.maxHeight && prev.width === next.width
        ? prev
        : next,
    );
  }, [anchor, placement, align, width]);

  useLayoutEffect(() => {
    if (!open) {
      setStyle(null);
      return;
    }
    place();
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    // 内容变高（切到子列表、数据回来）后重新量一次
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ref.current) observer?.observe(ref.current);
    if (anchor) observer?.observe(anchor);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      observer?.disconnect();
    };
  }, [open, place, anchor]);

  // 点外面关（捕获阶段：早于别的组件把焦点挪走）
  const ignoreRef = useRef(ignore);
  ignoreRef.current = ignore;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (ignoreRef.current?.some((el) => el?.contains(target))) return;
      closeRef.current("outside");
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={(el) => {
        ref.current = el;
        popRef?.(el);
      }}
      id={id}
      role={role}
      aria-label={label}
      className={`sh-pop aic-pop${className ? ` ${className}` : ""}`}
      style={style ?? { position: "fixed", visibility: "hidden", width, left: -9999, top: 0 }}
    >
      {children}
    </div>,
    document.body,
  );
}

/** 弹层里用方向键在 [data-menu-item] 之间挪焦点（焦点在弹层里时） */
export function moveMenuFocus(pop: HTMLElement | null, delta: number): boolean {
  if (!pop) return false;
  const items = [...pop.querySelectorAll<HTMLElement>("[data-menu-item]:not(:disabled)")];
  if (!items.length) return false;
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = index < 0 ? (delta > 0 ? 0 : items.length - 1) : (index + delta + items.length) % items.length;
  items[next].focus();
  items[next].scrollIntoView({ block: "nearest" });
  return true;
}

/** 输入框外框和输入框（从本模块挂在输入框里的任意元素往上找） */
export function composerParts(el: HTMLElement | null): { shell: HTMLElement | null; input: HTMLTextAreaElement | null } {
  const root = el?.closest<HTMLElement>(".aui-composer-root") ?? null;
  return {
    shell: root?.querySelector<HTMLElement>(".aui-composer-shell") ?? null,
    input: root?.querySelector<HTMLTextAreaElement>(".aui-composer-input") ?? null,
  };
}

/* =====================================================================
   快捷任务菜单
   ===================================================================== */

type MenuState = { open: false } | { open: true; via: "slash" | "button" };
/** 「+」菜单的「快捷任务」用它打开这个菜单（焦点进菜单） */
export const templateMenuStore = createStore<MenuState>({ open: false });
export const openTemplatePicker = () => templateMenuStore.set({ open: true, via: "button" });

/** 输入框开头的 `/查询`（不跨行，最长 30 个字） */
const SLASH = /^\/([^\n]{0,30})$/;

export const SlashMenu: FC = () => {
  useT();
  const page = useAiPage();
  const text = useAuiState((s) => s.composer.text);
  const isEmpty = useAuiState((s) => s.thread.messages.length === 0);
  const state = useStore(templateMenuStore);
  const mine = useMyTemplates();
  const probe = useRef<HTMLSpanElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);
  const [hl, setHl] = useState(0);
  /** 用户按 Esc 关掉了这一段 `/…`：直到把开头的 / 删掉重来之前都不再自己弹出来 */
  const dismissed = useRef(false);
  const lang = currentLang();

  const slash = SLASH.exec(text ?? "");
  const query = state.open && state.via === "slash" && slash ? slash[1] : "";

  // 输入框开头打 `/` → 打开；`/…` 被改掉了（删掉 /、换了行）→ 关
  useEffect(() => {
    const cur = templateMenuStore.get();
    if (!slash) {
      dismissed.current = false;
      if (cur.open && cur.via === "slash") templateMenuStore.set({ open: false });
      return;
    }
    if (!dismissed.current && !cur.open) templateMenuStore.set({ open: true, via: "slash" });
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps

  const builtin = useMemo(() => filterTemplates(BUILTIN_TEMPLATES, query), [query, lang]);
  const custom = useMemo(() => filterTemplates(mine, query), [mine, query, lang]);
  const flat = useMemo(() => [...builtin, ...custom], [builtin, custom]);
  useEffect(() => setHl(0), [query, state.open]);

  const close = useCallback(() => {
    const cur = templateMenuStore.get();
    if (cur.open && cur.via === "slash") dismissed.current = true;
    templateMenuStore.set({ open: false });
  }, []);

  const pick = useCallback(
    (tpl: QuickTemplate) => {
      templateMenuStore.set({ open: false });
      page.composer.insertTemplate({ text: templateText(tpl), chips: tpl.chips });
    },
    [page.composer],
  );

  // 按钮打开时焦点进菜单
  useEffect(() => {
    if (!state.open || state.via !== "button") return;
    const id = requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>("[data-menu-item]")?.focus());
    return () => cancelAnimationFrame(id);
  }, [state]);

  // `/` 模式：焦点在输入框里，↑↓ Enter Tab Esc 在这里处理
  useComposerKeyHandler((event) => {
    const cur = templateMenuStore.get();
    if (!cur.open || cur.via !== "slash") return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!flat.length) return true;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setHl((h) => (h + delta + flat.length) % flat.length);
      return true;
    }
    if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
      const tpl = flat[Math.min(hl, flat.length - 1)];
      if (!tpl) return event.key === "Tab";
      pick(tpl);
      return true;
    }
    if (event.key === "Escape") {
      close();
      return true;
    }
    return false;
  });

  useEffect(() => {
    if (!state.open) return;
    pop.current?.querySelector<HTMLElement>(`[data-idx="${hl}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hl, state.open]);

  const { shell, input } = composerParts(probe.current);
  const draft = (text ?? "").trim();
  const canSave = state.open && state.via === "button" && !!draft && !draft.startsWith("/");

  const onPopClose = (reason: PopoverCloseReason) => {
    const cur = templateMenuStore.get();
    const viaButton = cur.open && cur.via === "button";
    close();
    // 从「+」菜单打开的：Esc 关掉后焦点回输入框；点外面关的不抢焦点
    if (viaButton && reason === "escape") requestAnimationFrame(() => input?.focus());
  };

  const row = (tpl: QuickTemplate, idx: number) => {
    const Icon = templateIcon(tpl.icon);
    const desc = templateDescription(tpl);
    return (
      <div className={`aic-tpl${state.open && state.via === "slash" && idx === hl ? " hl" : ""}`} key={tpl.id} data-idx={idx}>
        <button
          type="button"
          className="aic-tpl-main"
          data-menu-item
          role="menuitem"
          onMouseMove={() => setHl(idx)}
          onClick={() => pick(tpl)}
          title={tpl.custom ? tpl.text : desc || undefined}
        >
          <Icon size={16} strokeWidth={1.75} className="aic-tpl-ic" aria-hidden />
          <span className="aic-tpl-text">
            <span className="aic-tpl-title">{templateTitle(tpl)}</span>
            {desc ? <span className="aic-tpl-desc">{desc}</span> : tpl.custom ? <span className="aic-tpl-desc">{tpl.text}</span> : null}
          </span>
        </button>
        {tpl.custom && (
          <button type="button" className="aic-x aic-tpl-del" aria-label={t("删除这个模板")} title={t("删除这个模板")} onClick={() => deleteTemplate(tpl.id)}>
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <span ref={probe} hidden aria-hidden />
      <ComposerPopover
        open={state.open}
        onClose={onPopClose}
        anchor={shell}
        placement={isEmpty ? "down" : "up"}
        width={360}
        ignore={[shell]}
        role="menu"
        label={t("快捷任务")}
        className="aic-menu aic-slash"
        popRef={(el) => (pop.current = el)}
      >
        <div
          className="sh-cmd-list aic-menu-list"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              moveMenuFocus(pop.current, event.key === "ArrowDown" ? 1 : -1);
            }
          }}
        >
          <div className="sh-cmd-group-label">
            <span>{t("快捷任务")}</span>
            {state.open && state.via === "slash" && <span className="aic-kb">/</span>}
          </div>
          {builtin.map((tpl, i) => row(tpl, i))}
          {mine.length > 0 && (
            <Fragment>
              <div className="sh-cmd-sep" />
              <div className="sh-cmd-group-label">
                <span>{t("我的模板")}</span>
              </div>
              {custom.map((tpl, i) => row(tpl, builtin.length + i))}
            </Fragment>
          )}
          {flat.length === 0 && <div className="sh-cmd-empty">{t("没有匹配的快捷任务")}</div>}
          {canSave && (
            <Fragment>
              <div className="sh-cmd-sep" />
              <button
                type="button"
                className="sh-cmd-item"
                data-menu-item
                role="menuitem"
                onClick={() => {
                  const saved = saveTemplate({ title: "", text: draft, chips: page.scope.chips });
                  if (saved) page.toast.show({ text: t("已存为我的模板，输入 / 就能找到") });
                }}
              >
                <BookmarkPlus size={16} strokeWidth={1.75} className="sh-cmd-ic" aria-hidden />
                <span className="sh-cmd-name">{t("把输入框里的话存为模板")}</span>
              </button>
            </Fragment>
          )}
        </div>
      </ComposerPopover>
    </>
  );
};
