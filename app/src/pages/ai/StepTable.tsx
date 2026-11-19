/**
 * S05「表格」：过程列表里每一步点开后，交给 AI 的内容画成一张三线表（没有灰底板、外框、竖线、斑马纹）。
 *
 * 引擎不认识工具：列 / 视图 / 展开内容由调用方（RowTable → stepColumns.tsx）按 stepTableTypes.ts 给。这里做的事：
 * - 真的 <table>：<th scope="col"> 里的排序按钮，当前排序列带 aria-sort（▲▼ 只是装饰）；改排序后 aria-live 读一句排序说法；
 * - 视图分段（按词｜按截图…，aria-pressed），各视图各记排序 / 显示全部 / 展开的行；
 * - 先列 10 行（只多 1 行直接列完），「显示全部」在 caption 最前面，展开后表体最高 360px、表头吸顶；
 * - 点行（不是行里的按钮）或 Enter / 空格展开这一行（同一视图同时只开一行）；Esc 收起并把焦点放回那一行；
 * - roving tabindex：整张表一个 Tab 停点，↑↓ Home End 在行之间移动；
 * - 整列相同的列不画（或上提到表上方一行）、按时间排序时同一天只写一次日期；
 * - caption 一行写完数据说明，ⓘ 收低频说明，最右「复制表格」（TSV + HTML，只复制能显示的行）；
 * - 鼠标悬停一行时在表右下浮一张 160×90 的预览（不占版面；键盘焦点不出预览，同样的图在展开区里有）。
 * 样式见 stepTable.css（窄栏靠容器查询：≤520px 藏三级列，≤448px 同一份 DOM 变卡片）。
 */
import { memo, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Copy, Info } from "lucide-react";
import { currentLang, t, tf, useT } from "../../i18n";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { IconButton } from "../../ui/IconButton";
import { Select } from "../../ui/Select";
import { Tooltip } from "../../ui/Tooltip";
import { cx } from "../../ui/cx";
// 带扩展名：不分大小写的文件系统上 "./FocusCrop" 会先解析到纯逻辑的 focusCrop.ts（同 AnswerFigures / EvidencePreview）
import { FocusCrop } from "./FocusCrop.tsx";
import {
  DEFAULT_CAP,
  capRows,
  dittoFlags,
  headLabel,
  initialState,
  layoutColumns,
  nextRowIndex,
  reconcileState,
  sortPhrase,
  sortRows,
  tableText,
  viewState,
} from "./stepTableLogic";
import type { CaptionPart, PreviewSpec, SortDir, SortState, StepColumn, StepTableProps, StepTableState, StepView, ViewState } from "./stepTableTypes";
import "./stepTable.css";

const PRI = { primary: "p", secondary: "s", tertiary: "t" } as const;
const PREVIEW = { w: 160, h: 90 };
/** 行里这些元素上的点击不切换展开（格子里的缩略图按钮、链接……） */
const STOP = "button, a, input, [data-stb-stop]";

/** 计数（同 toolPresenter.fmtCount：Intl 千分位）。引擎不 import toolPresenter */
const count = (n: number) => new Intl.NumberFormat(currentLang() === "zh" ? "zh-CN" : "en-US").format(Math.round(n));

const alignClass = (align: StepColumn<unknown>["align"]) => (align === "end" ? "is-end" : align === "center" ? "is-center" : undefined);

/** 写剪贴板：text/plain（TSV）+ text/html（贴进表格软件仍是表）；不支持 ClipboardItem 时退回 writeText */
async function writeClipboard(text: { tsv: string; html: string }): Promise<boolean> {
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!clip) return false;
  if (typeof ClipboardItem !== "undefined" && typeof clip.write === "function") {
    try {
      await clip.write([
        new ClipboardItem({
          "text/plain": new Blob([text.tsv], { type: "text/plain" }),
          "text/html": new Blob([text.html], { type: "text/html" }),
        }),
      ]);
      return true;
    } catch {
      // 落到 writeText
    }
  }
  try {
    await clip.writeText(text.tsv);
    return true;
  } catch {
    return false;
  }
}

/** 悬停预览的控制口：预览自己记位置和图（悬停只重画这一小块，不让整张表的每一行每一格重新渲染） */
type PreviewApi = { show(key: string, top: number, spec: PreviewSpec): void; hide(key?: string): void };

const HoverPreview = ({ api }: { api: { current: PreviewApi | null } }) => {
  const [pv, setPv] = useState<{ key: string; top: number; spec: PreviewSpec } | null>(null);
  api.current = {
    show: (key, top, spec) => setPv((prev) => (prev && prev.key === key && prev.top === top && prev.spec.frame === spec.frame ? prev : { key, top, spec })),
    hide: (key) => setPv((prev) => (prev && (key == null || prev.key === key) ? null : prev)),
  };
  // 预览只是悬停时的一眼：页面（或表自己）一滚动就收起
  useEffect(() => {
    if (!pv) return;
    const hide = () => setPv(null);
    window.addEventListener("scroll", hide, true);
    return () => window.removeEventListener("scroll", hide, true);
  }, [pv]);
  const spec = pv?.spec ?? null;
  return (
    <div className="stb-pv" aria-hidden="true" hidden={!spec} style={pv ? { top: `${pv.top}px` } : undefined}>
      {spec ? (
        spec.anchors && spec.anchors.length > 0 ? (
          <FocusCrop key={`c${spec.frame.id}`} frame={spec.frame} anchors={spec.anchors} size={PREVIEW} />
        ) : (
          <FrameThumbnail key={`t${spec.frame.id}`} frame={spec.frame} maxDim={256} className="stb-pv-img" />
        )
      ) : null}
    </div>
  );
};

function StepTableImpl({ label, views, segLabel, copy = true, state: controlled, onStateChange }: StepTableProps) {
  useT();
  const baseId = useId();
  const [inner, setInner] = useState<StepTableState>(() => initialState(views));
  // 记下的状态在看的视图这次不在了（失败表换成结果表…）：回到第一个视图，不把别的视图的状态套过来
  const state = reconcileState(controlled ?? inner, views);
  // 同一个事件里连着改两次（比如收起展开行再挪焦点）时，第二次要基于第一次的结果
  const stateRef = useRef(state);
  stateRef.current = state;
  const commit = (next: StepTableState) => {
    stateRef.current = next;
    setInner(next);
    onStateChange?.(next);
  };

  const view: StepView<any> | undefined = views.find((v) => v.key === state.view) ?? views[0];
  const vs: ViewState | null = view ? viewState(state, view) : null;
  const patchView = (patch: Partial<ViewState>) => {
    if (!view) return;
    const cur = stateRef.current;
    commit({ ...cur, views: { ...cur.views, [view.key]: { ...viewState(cur, view), ...patch } } });
  };

  const [live, setLive] = useState("");
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const preview = useRef<PreviewApi | null>(null);
  const hidePreview = (key?: string) => preview.current?.hide(key);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rowEls = useRef(new Map<string, HTMLTableRowElement>());

  if (!view || !vs) return null;

  const rows = view.rows;
  const sorted = sortRows(rows, view.columns, vs.sort);
  const { columns, lifted } = layoutColumns(view, rows, vs.optional);
  const { shown, over } = capRows(sorted, view.cap ?? DEFAULT_CAP, vs.all);
  const keys = shown.map((row) => view.rowKey(row));
  const canOpen = (row: unknown) => !!view.detail && (view.canOpen ? view.canOpen(row) : true);
  const openIndex = vs.open == null ? -1 : keys.indexOf(vs.open);
  const openKey = openIndex >= 0 && canOpen(shown[openIndex]) ? vs.open : null;
  const ditto = dittoFlags(shown, view, vs.sort, openKey);
  const focusKey = state.focus != null && keys.includes(state.focus) ? state.focus : (keys[0] ?? null);
  const detailId = `${baseId}-detail`;
  const sortCol = vs.sort ? view.columns.find((c) => c.key === vs.sort!.key && c.sortValue) : undefined;
  const span = Math.max(1, columns.length);

  /* ---------- 动作 ---------- */
  const setSort = (next: SortState) => {
    const col = view.columns.find((c) => c.key === next.key);
    patchView({ sort: next });
    hidePreview();
    if (col) setLive(sortPhrase(col, next.dir));
  };
  const sortBy = (col: StepColumn<any>) => {
    const dir: SortDir = vs.sort?.key === col.key ? (vs.sort.dir === "asc" ? "desc" : "asc") : (col.firstDir ?? "desc");
    setSort({ key: col.key, dir });
  };
  const focusRow = (key: string) => {
    const cur = stateRef.current;
    if (cur.focus !== key) commit({ ...cur, focus: key });
    rowEls.current.get(key)?.focus();
  };
  const toggleRow = (key: string) => {
    const cur = stateRef.current;
    const vcur = viewState(cur, view);
    commit({ ...cur, focus: key, views: { ...cur.views, [view.key]: { ...vcur, open: vcur.open === key ? null : key } } });
    hidePreview();
  };
  /** Esc：收起展开着的那一行，焦点放回它；没有展开的行就不拦（交给 AI 页的 Esc 层） */
  const closeOpen = (event: KeyboardEvent) => {
    if (!openKey) return false;
    event.preventDefault();
    event.stopPropagation();
    patchView({ open: null });
    hidePreview();
    focusRow(openKey);
    return true;
  };
  const switchView = (key: string) => {
    if (key === state.view) return;
    commit({ ...stateRef.current, view: key });
    hidePreview();
  };
  const doCopy = async () => {
    const text = tableText(columns, sorted, view.copyable);
    if (!(await writeClipboard(text))) return;
    setCopied(true);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
  };

  /* ---------- 行事件 ---------- */
  const onRowClick = (event: MouseEvent<HTMLTableRowElement>, row: unknown, key: string) => {
    const hit = (event.target as Element | null)?.closest?.(STOP);
    if (hit && event.currentTarget.contains(hit)) return;
    if (!canOpen(row)) {
      if (stateRef.current.focus !== key) commit({ ...stateRef.current, focus: key });
      return;
    }
    toggleRow(key);
  };
  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, row: unknown, index: number) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Escape") {
      closeOpen(event);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (canOpen(row)) toggleRow(keys[index]);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = nextRowIndex(index, event.key, keys.length);
    if (next == null) return;
    event.preventDefault();
    focusRow(keys[next]);
  };
  const onRowEnter = (event: PointerEvent<HTMLTableRowElement>, row: unknown, key: string) => {
    if (event.pointerType !== "mouse") return;
    const spec = view.preview?.(row);
    if (!spec) {
      hidePreview();
      return;
    }
    const root = rootRef.current;
    const top = root ? event.currentTarget.getBoundingClientRect().bottom - root.getBoundingClientRect().top + 6 : 0;
    preview.current?.show(key, top, spec);
  };
  const onRowLeave = (key: string) => hidePreview(key);

  /* ---------- 表上方 ---------- */
  const showTop = lifted.length > 0 || view.head != null || views.length >= 2;
  const top = showTop ? (
    <div className="stb-top">
      {lifted.length > 0 || view.head != null ? (
        <div className="stb-top-l">
          {lifted.map((node, i) => (
            <span key={i} className="stb-lift">
              {node}
            </span>
          ))}
          {view.head}
        </div>
      ) : null}
      {views.length >= 2 ? (
        <div className="stb-seg" role="group" aria-label={segLabel ?? t("查看方式")}>
          {views.map((v) => (
            <button key={v.key} type="button" aria-pressed={v.key === view.key} onClick={() => switchView(v.key)}>
              {v.tab ?? v.key}
              {v.tabCount != null ? <span className="stb-n">{count(v.tabCount)}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  ) : null;

  /* ---------- 表 ---------- */
  const table = (
    <table className={cx("stb-t", columns.some((c) => c.wrap) && "has-wrap", columns.some((c) => c.img) && "has-img")} aria-label={label}>
      <colgroup>
        {columns.map((c) => (
          <col key={c.key} className={`k-${c.key} pri-${PRI[c.priority]}`} style={c.width != null ? { width: `${c.width}px` } : undefined} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {columns.map((c) => {
            const isSorted = vs.sort?.key === c.key && !!c.sortValue;
            return (
              <th
                key={c.key}
                scope="col"
                className={cx("stb-th", `pri-${PRI[c.priority]}`, alignClass(c.align))}
                aria-sort={isSorted ? (vs.sort!.dir === "asc" ? "ascending" : "descending") : undefined}
              >
                {c.sortValue ? (
                  <button type="button" className="stb-sort" onClick={() => sortBy(c)}>
                    <span className="stb-lbl">{c.label}</span>
                    <span className="stb-arr" aria-hidden="true">
                      {isSorted ? (vs.sort!.dir === "asc" ? "▲" : "▼") : ""}
                    </span>
                  </button>
                ) : (
                  <span className="stb-lbl">{c.label}</span>
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {shown.length === 0 ? (
          <tr className="stb-empty">
            <td className="stb-td" colSpan={span}>
              {view.empty}
            </td>
          </tr>
        ) : (
          shown.flatMap((row, i) => {
            const key = keys[i];
            const expandable = canOpen(row);
            const open = expandable && key === openKey;
            const tone = view.tone?.(row);
            const out: ReactNode[] = [
              <tr
                key={`r:${key}`}
                ref={(el) => {
                  if (el) rowEls.current.set(key, el);
                  else rowEls.current.delete(key);
                }}
                className={cx("stb-row", open && "is-open", tone && `is-${tone}`, !expandable && "is-static")}
                data-key={key}
                tabIndex={key === focusKey ? 0 : -1}
                aria-expanded={expandable ? open : undefined}
                aria-controls={open ? detailId : undefined}
                onClick={(e) => onRowClick(e, row, key)}
                onKeyDown={(e) => onRowKey(e, row, i)}
                onPointerEnter={(e) => onRowEnter(e, row, key)}
                onPointerLeave={() => onRowLeave(key)}
              >
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={cx("stb-td", `pri-${PRI[c.priority]}`, alignClass(c.align), c.em && "is-em", c.bare && "is-bare")}
                    data-col={c.key}
                    data-label={headLabel(c.label)}
                  >
                    <span className={cx("stb-c", c.wrap && "is-wrap")}>{c.cell(row, { ditto: ditto[i], open })}</span>
                  </td>
                ))}
              </tr>,
            ];
            if (open && view.detail) {
              out.push(
                <tr
                  key={`d:${key}`}
                  className="stb-detail"
                  id={detailId}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") closeOpen(e);
                  }}
                >
                  <td colSpan={span}>
                    <div className="stb-dx">{view.detail(row)}</div>
                  </td>
                </tr>,
              );
            }
            return out;
          })
        )}
      </tbody>
      {view.foot ? (
        <tfoot>
          <tr className="stb-foot">
            {columns.map((c) => (
              <td key={c.key} className={cx(`pri-${PRI[c.priority]}`, alignClass(c.align))}>
                {view.foot![c.key] ?? null}
              </td>
            ))}
          </tr>
        </tfoot>
      ) : null}
    </table>
  );

  /* ---------- caption ---------- */
  const caption = view.caption;
  const partNode = (part: CaptionPart, i: number): ReactNode => {
    if (typeof part === "string") return part;
    if ("node" in part) return part.node;
    const on = part.toggle === "after" ? vs.after : vs.optional;
    return (
      <button
        key={i}
        type="button"
        className="stb-lk"
        aria-expanded={on}
        onClick={() => patchView(part.toggle === "after" ? { after: !vs.after } : { optional: !vs.optional })}
      >
        {on && part.openLabel ? part.openLabel : part.label}
      </button>
    );
  };
  // 开关（「显示原话」「已重试」）不放进会被省略号截掉的文字里：画在文字后面、不收缩，焦点环不被裁
  const textParts = caption.parts.filter((part) => typeof part === "string" || "node" in part);
  const toggleParts = caption.parts.filter((part) => typeof part !== "string" && !("node" in part));
  const parts: ReactNode[] = textParts.map(partNode);
  const sortAt = !caption.noSort && sortCol && vs.sort ? parts.push(sortPhrase(sortCol, vs.sort.dir)) - 1 : -1;
  // 排序那一句带类名：卡片模式里排序下拉本身就写着它，caption 里不再写第二遍
  const captionText = parts.flatMap((node, i) => {
    const cls = i === sortAt ? "stb-cap-sort" : undefined;
    return i === 0
      ? [
          <span key={`p${i}`} className={cls}>
            {node}
          </span>,
        ]
      : [
          <span key={`d${i}`} className={cx("stb-d", cls)} aria-hidden="true">
            ·
          </span>,
          <span key={`p${i}`} className={cls}>
            {node}
          </span>,
        ];
  });
  const sortOptions = columns
    .filter((c) => c.sortValue && c.priority !== "tertiary")
    .flatMap((c) => (["desc", "asc"] as const).map((dir) => ({ value: `${c.key}:${dir}`, label: sortPhrase(c, dir) })));
  const sortValue = vs.sort ? `${vs.sort.key}:${vs.sort.dir}` : "";
  const info = caption.info?.filter(Boolean) ?? [];


  return (
    <div className="stb" data-view={view.key} ref={rootRef} onPointerLeave={() => hidePreview()}>
      {top}
      <div className={cx("stb-wrap", over && vs.all && "is-scroll")}>{table}</div>
      <div className="stb-cap">
        {over ? (
          <>
            <button type="button" className="stb-textbtn stb-morebtn" aria-expanded={vs.all} onClick={() => patchView({ all: !vs.all })}>
              {vs.all ? t("收起") : tf("显示全部 {n} 行", { n: count(rows.length) })}
              {vs.all ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            </button>
            <span className="stb-cap-br" />
          </>
        ) : null}
        <span className="stb-cap-t">{captionText}</span>
        {toggleParts.length > 0 ? (
          <span className="stb-cap-tg">
            {toggleParts.map((part, i) => (
              <span key={i} className="stb-cap-tgi">
                <span className="stb-d" aria-hidden="true">
                  ·
                </span>
                {partNode(part, i)}
              </span>
            ))}
          </span>
        ) : null}
        {info.length > 0 ? (
          <Tooltip
            side="bottom"
            className="stb-tip"
            content={info.map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          >
            <button type="button" className="stb-info" aria-label={t("说明")}>
              <Info size={13} aria-hidden="true" />
            </button>
          </Tooltip>
        ) : null}
        <span className="stb-cap-sp" />
        {sortOptions.length > 1 && rows.length > 1 ? (
          <span className="stb-sortalt">
            <Select
              size="sm"
              ariaLabel={t("排序")}
              placeholder={t("排序")}
              value={sortValue}
              options={sortOptions}
              onChange={(value) => {
                const at = value.lastIndexOf(":");
                setSort({ key: value.slice(0, at), dir: value.slice(at + 1) === "asc" ? "asc" : "desc" });
              }}
            />
          </span>
        ) : null}
        {copy && rows.length > 0 ? (
          <IconButton
            className={cx("stb-copy", copied && "is-done")}
            size="sm"
            label={copied ? t("已复制") : t("复制表格")}
            hint={t("复制表格（可直接粘贴进表格软件）")}
            icon={copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            onClick={() => void doCopy()}
          />
        ) : null}
      </div>
      {vs.after && caption.after != null ? <div className="stb-after">{caption.after}</div> : null}
      <span className="stb-live" role="status" aria-live="polite">
        {live}
      </span>
      <HoverPreview api={preview} />
    </div>
  );
}

/**
 * memo：过程区在一轮进行中每秒跳一次计时、流式时每个字都重画这一行，但表的视图（RowTable 里 useMemo）、受控状态没变，
 * 几百行的表不用跟着重新渲染每一格（语言切换由里面的 useT 订阅）
 */
export const StepTable = memo(StepTableImpl);
