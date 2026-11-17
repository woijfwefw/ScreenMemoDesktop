/**
 * 全站下拉（APG 的 select-only combobox）。样式见 ui/kit.css 的 .ui-select*。
 *
 * - 焦点始终留在触发器上（role="combobox"），高亮行用 aria-activedescendant 指过去；
 * - 收起时 ↓ / ↑ / Alt+↓ / Enter / 空格打开（高亮当前选中项），Home / End 打开并跳到首 / 尾，打字按首字母跳；
 * - 展开时 ↑↓ Home End PgUp PgDn 挪高亮（不回绕），首字母跳（500ms 内连打拼成一个词，连按同一个字母轮换）；
 *   Enter / 空格 / Alt+↑ 选中并收起，Esc 收起（焦点留在触发器），Tab 收起但不选中、焦点照常移走；
 * - 列表进顶层（popover="manual"），传送到 layerHost(触发器)：在模态对话框里也点得到；
 *   至少和触发器一样宽、按内容撑开，选项一律单行（CJK 不会竖排折行）；放不下就往上开。
 * - 点到外面、焦点离开触发器、触发器滚出视口（或被所在滚动区裁掉）都会收起；选项上按下不抢焦点（整个面板 mousedown 都 preventDefault，
 *   点到列表滚动条也不会把焦点带进列表）。onChange 只在值真的变了时调用。
 * - 开着时点它的 <label for>：这一下按压先把列表收起，标签转给触发器的 click 不再把它打开（同原生下拉，点标签能关）。
 * - 重摆（窗口缩放、页面滚动、尺寸变化）不丢列表的滚动位置；高度上限变了时把高亮行滚回可见。
 * - 当前值不在 options 里时（比如历史遗留的自定义值）显示 placeholder，没有就显示原始值。
 * - 名字：ariaLabel 或 labelledBy（指向可见的标签）；外层 .cs 保留成布局钩子。
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cx } from "./cx";
import { layerHost, useAnchoredPanel } from "./floating";
import { createPressGuard, useDismissableLayer } from "./layers";
import { createTypeahead, matchTypeahead, moveActive, selectKeyAction } from "./listNav";

export type SelectOpt = { value: string; label: string; disabled?: boolean };

/** 名字必填，二选一：ariaLabel（没有可见标签时）或 labelledBy（可见标签元素的 id） */
type SelectNaming = { ariaLabel: string; labelledBy?: undefined } | { labelledBy: string; ariaLabel?: undefined };

export type SelectProps = SelectNaming & {
  value: string;
  options: readonly SelectOpt[];
  /** 只在值真的变了时调用 */
  onChange: (value: string) => void;
  disabled?: boolean;
  /** 触发器的 id（给 <label htmlFor> 用） */
  id?: string;
  describedBy?: string;
  /** 当前值不在 options 里时显示的文字；默认显示原始值 */
  placeholder?: string;
  /** 触发器 32 / 28 高，默认 md */
  size?: "sm" | "md";
  /** 挂在外层 .cs 上 */
  className?: string;
};

/** 让第 index 项在列表里可见（只滚列表自己，不牵动页面） */
function revealOption(list: HTMLElement | null, index: number) {
  const el = list?.children[index] as HTMLElement | undefined;
  if (!list || !el) return;
  const top = el.offsetTop;
  const bottom = top + el.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export function Select({
  value,
  options,
  onChange,
  ariaLabel,
  labelledBy,
  disabled,
  id,
  describedBy,
  placeholder,
  size = "md",
  className,
}: SelectProps) {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optId = (i: number) => `${baseId}-opt-${i}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const typeahead = useRef(createTypeahead());
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const pressGuard = useMemo(() => createPressGuard(), []);
  /** 上一次摆位的高度上限（打开时清空）：变了才把高亮行滚回可见，不跟用户自己滚的列表较劲 */
  const placedMax = useRef<number | null>(null);

  const count = options.length;
  const selected = options.findIndex((o) => o.value === value);
  const current = selected >= 0 ? options[selected] : undefined;
  const isDisabled = (i: number) => !!options[i]?.disabled;
  const firstUsable = () => moveActive(-1, "Home", count, isDisabled);
  const startIndex = () => (selected >= 0 && !isDisabled(selected) ? selected : firstUsable());

  const openList = (at: number) => {
    setActive(at);
    setHost(layerHost(triggerRef.current));
    lastPointer.current = null;
    placedMax.current = null;
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    typeahead.current.reset();
  };
  /** 点到外面 / 焦点离开：记下是哪一下按压收起的（见 onClick） */
  const dismiss = () => {
    pressGuard.dismissed();
    close();
  };
  const commit = (i: number) => {
    const o = options[i];
    if (!o || o.disabled) return;
    close();
    if (o.value !== value) onChange(o.value);
  };
  const runTypeahead = (ch: string) => {
    const query = typeahead.current.push(ch, now());
    const from = open ? active : selected;
    const hit = matchTypeahead(
      options.map((o) => o.label),
      query,
      from,
      isDisabled,
    );
    if (open) {
      if (hit >= 0) setActive(hit);
    } else {
      openList(hit >= 0 ? hit : startIndex());
    }
  };

  // 禁用了 / 选项清空了：收起
  useEffect(() => {
    if (open && (disabled || count === 0)) close();
  }, [open, disabled, count]);
  // 选项变短了：高亮行别指到外面去
  useEffect(() => {
    if (open && active >= count) setActive(moveActive(-1, "End", count, isDisabled));
  });

  useAnchoredPanel({
    open: open && !!host,
    anchor: triggerRef,
    panel: panelRef,
    side: "bottom",
    align: "start",
    offset: 4,
    matchWidth: true,
    maxHeight: 320,
    onAnchorHidden: close,
    onPlaced: (p) => {
      if (p.maxHeight === placedMax.current) return;
      placedMax.current = p.maxHeight;
      if (active >= 0) revealOption(listRef.current, active);
    },
  });
  useDismissableLayer({
    open,
    onDismiss: dismiss,
    refs: [triggerRef, panelRef],
    host: () => (host && host !== document.body ? host : null),
  });
  // 打开后、每次挪高亮后：让高亮行可见（摆位之后再滚，max-height 已经写上了）
  useLayoutEffect(() => {
    if (open && active >= 0) revealOption(listRef.current, active);
  }, [open, active, host]);

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const action = selectKeyAction(
      { open, active, selected, count, isDisabled, typing: typeahead.current.pending(now()) },
      { key: e.key, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing },
    );
    switch (action.type) {
      case "none":
        return;
      case "open":
        e.preventDefault();
        openList(action.active);
        return;
      case "move":
        e.preventDefault();
        setActive(action.active);
        return;
      case "commit":
        e.preventDefault();
        commit(action.index);
        return;
      case "close":
        // Tab：收起但不拦截，焦点照常移到下一个控件
        if (e.key !== "Tab") {
          e.preventDefault();
          e.stopPropagation();
        }
        close();
        return;
      case "typeahead":
        e.preventDefault();
        runTypeahead(action.char);
        return;
    }
  };

  const label = current?.label ?? placeholder ?? value;

  return (
    <span className={cx("cs ui-select", className)} data-size={size}>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        className="ui-select-trigger"
        data-size={size}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? optId(active) : undefined}
        aria-label={labelledBy ? undefined : ariaLabel}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          // 这一下按压刚把列表收起（点在 <label for> 上，标签又把 click 转了过来）：不再重新打开
          if (!open && pressGuard.swallowClick()) return;
          if (open) close();
          else if (count > 0) openList(startIndex());
        }}
        onKeyDown={onKeyDown}
        // 空格的原生「点击」在 keyup 时触发：keydown 已经处理过了，这里拦掉，免得刚打开又被 onClick 关上
        onKeyUp={(e) => {
          if (e.key === " ") e.preventDefault();
        }}
        onBlur={(e) => {
          if (open && !panelRef.current?.contains(e.relatedTarget as Node | null)) dismiss();
        }}
      >
        <span className="ui-select-value" data-placeholder={current ? undefined : ""}>
          {label}
        </span>
        <ChevronDown className="ui-select-chevron" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {open &&
        host &&
        createPortal(
          <div
            ref={panelRef}
            popover="manual"
            className="ui-pop ui-select-pop"
            // 面板里任何地方（选项、留白、滚动条）按下都不抢走触发器的焦点
            onMouseDown={(e) => e.preventDefault()}
          >
            <ul
              ref={listRef}
              role="listbox"
              id={listId}
              className="ui-select-list"
              aria-label={labelledBy ? undefined : ariaLabel}
              aria-labelledby={labelledBy}
            >
              {options.map((o, i) => (
                <li
                  key={o.value}
                  id={optId(i)}
                  role="option"
                  className="ui-select-opt"
                  aria-selected={i === selected}
                  aria-disabled={o.disabled || undefined}
                  data-active={i === active || undefined}
                  onPointerMove={(e: PointerEvent<HTMLLIElement>) => {
                    // 只认指针真的动了：键盘挪高亮把列表滚到静止的指针底下时，不让指针把高亮抢回去
                    const last = lastPointer.current;
                    if (last && last.x === e.clientX && last.y === e.clientY) return;
                    lastPointer.current = { x: e.clientX, y: e.clientY };
                    if (!o.disabled && i !== active) setActive(i);
                  }}
                  onClick={() => commit(i)}
                >
                  <span className="ui-select-label">{o.label}</span>
                  <Check className="ui-check" strokeWidth={1.75} aria-hidden="true" />
                </li>
              ))}
            </ul>
          </div>,
          host,
        )}
    </span>
  );
}
