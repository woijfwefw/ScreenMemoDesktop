/**
 * S05 三线表的纯逻辑（文件名不叫 stepTable.ts：不分大小写的文件系统上 "./StepTable" 会先解析到它，组件就找不到了；
 * 没有 React 渲染、不碰 DOM；stepTable.test.ts 覆盖）：
 *   initialState / viewState   表格状态（每个视图各记排序、显示全部、展开的行）
 *   sortRows                   稳定排序，null 恒在最后，文字按界面语言自然序
 *   capRows                    先列 10 行；只多 1 行时直接列完
 *   dittoFlags                 按时间排序时和上一行同一天的行不再写日期
 *   layoutColumns              整列相同的列不画（或上提到表上方一行）、optional 列默认不画
 *   sortPhrase                 caption / aria-live 里的排序说法
 *   tableText                  「复制表格」的 TSV + HTML
 *   nextRowIndex               ↑↓ Home End 在行之间移动（不回绕）
 * 引擎不认识任何工具：工具名、toolPresenter、toolContext 一概不出现在这里。
 */
import type { ReactNode } from "react";
import { currentLang, tf } from "../../i18n";
import { moveActive, type NavKey } from "../../ui/listNav";
import { enLocale } from "./dateFormat";
import type { SortDir, SortState, StepColumn, StepTableState, StepView, ViewState } from "./stepTableTypes";

export const DEFAULT_CAP = 10;

const freshView = (view: StepView<any>): ViewState => ({ sort: view.sort ?? null, all: false, open: null, after: false, optional: false });

/** 第一次渲染：停在第一个视图；每个视图用它自己的默认排序 */
export function initialState(views: readonly StepView<any>[]): StepTableState {
  const states: Record<string, ViewState> = {};
  for (const view of views) states[view.key] = freshView(view);
  return { view: views[0]?.key ?? "", views: states, focus: null };
}

/** 某个视图现在的状态；流式中新出现的视图（状态里还没有）补默认 */
export function viewState(state: StepTableState, view: StepView<any>): ViewState {
  return state.views[view.key] ?? freshView(view);
}

/**
 * 记下的状态里在看的视图这一次不在了（这一行从失败表换成了结果表、视图集换了）：回到第一个视图，
 * 并且丢掉记在已经不存在的视图上的状态（失败表的 sort: null 不能套到之后结果表同名的视图上）。
 * 视图都还在 → 原样返回同一个对象
 */
export function reconcileState(state: StepTableState, views: readonly StepView<any>[]): StepTableState {
  if (views.length === 0 || views.some((v) => v.key === state.view)) return state;
  const keep: Record<string, ViewState> = {};
  for (const v of views) if (state.views[v.key]) keep[v.key] = state.views[v.key];
  return { ...state, view: views[0].key, views: keep };
}

let collatorCache: { key: string; collator: Intl.Collator } | null = null;
function collator(): Intl.Collator {
  const locale = currentLang() === "zh" ? "zh-CN" : enLocale();
  if (collatorCache?.key !== locale) collatorCache = { key: locale, collator: new Intl.Collator(locale, { numeric: true }) };
  return collatorCache.collator;
}

/** 两个非空值比大小：数字按数值，其余按界面语言的自然序（「第 2 段」在「第 10 段」前面） */
function compareValues(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : 1;
  return collator().compare(String(a), String(b));
}

/**
 * 稳定排序（同值保持原顺序）；null / undefined / NaN 不论方向都排最后。
 * sort 为 null、指向不存在或不可排序的列：原顺序（拷贝一份）。
 */
export function sortRows<R>(rows: readonly R[], cols: readonly StepColumn<R>[], sort: SortState | null): R[] {
  const col = sort ? cols.find((c) => c.key === sort.key) : undefined;
  const value = col?.sortValue;
  if (!sort || !value) return rows.slice();
  const sign = sort.dir === "asc" ? 1 : -1;
  const keyed = rows.map((row, index) => {
    const v = value(row);
    return { row, index, v: v == null || (typeof v === "number" && Number.isNaN(v)) ? null : v };
  });
  keyed.sort((x, y) => {
    if (x.v == null || y.v == null) {
      if (x.v == null && y.v == null) return x.index - y.index;
      return x.v == null ? 1 : -1;
    }
    return compareValues(x.v, y.v) * sign || x.index - y.index;
  });
  return keyed.map((k) => k.row);
}

/** 先列 cap 行；over = 行数 > cap + 1（只多出 1 行时直接列完：按钮和那一行一样高，藏它没意义） */
export function capRows<R>(rows: readonly R[], cap: number, all: boolean): { shown: R[]; over: boolean } {
  const over = rows.length > cap + 1;
  return { shown: over && !all ? rows.slice(0, cap) : rows.slice(), over };
}

/**
 * 每一行的日期要不要省略：只在按 view.ditto.col 排序时；第 i 行和第 i-1 行同一组（同一天）就省略，
 * 但第 i-1 行是展开着的那一行时照写（展开区把两行隔开了）。
 */
export function dittoFlags<R>(shown: readonly R[], view: StepView<R>, sort: SortState | null, openKey: string | null): boolean[] {
  const ditto = view.ditto;
  if (!ditto || !sort || sort.key !== ditto.col) return shown.map(() => false);
  const groups = shown.map((row) => ditto.group(row));
  return shown.map((_, i) => i > 0 && groups[i] === groups[i - 1] && view.rowKey(shown[i - 1]) !== openKey);
}

/**
 * 这一视图实际画哪些列：
 * - optional 列只在打开（caption 的「显示原话」）时画；
 * - 至少 2 行时，带 uniform 的列若所有行的值都一样 → 不画这一列；lift(rows[0]) 不是 null 的进 lifted（画在表上方一行）。
 */
export function layoutColumns<R>(view: StepView<R>, rows: readonly R[], optionalOn: boolean): { columns: StepColumn<R>[]; lifted: ReactNode[] } {
  const columns: StepColumn<R>[] = [];
  const lifted: ReactNode[] = [];
  for (const col of view.columns) {
    if (col.optional && !optionalOn) continue;
    if (col.uniform && rows.length >= 2) {
      const first = col.uniform(rows[0]);
      if (rows.every((row) => col.uniform!(row) === first)) {
        const lift = col.lift?.(rows[0]);
        if (lift != null) lifted.push(lift);
        continue;
      }
    }
    columns.push(col);
  }
  return { columns, lifted };
}

/** 「按时长从长到短」：列给了 sortName 用它，否则「按{col}降序 / 升序」 */
export function sortPhrase(col: StepColumn<any>, dir: SortDir): string {
  if (col.sortName) return col.sortName[dir];
  return tf(dir === "desc" ? "按{col}降序" : "按{col}升序", { col: col.label });
}

/**
 * 列名的首字母大写（英文表头里的「share」→「Share」；中文不变）。表头格由 CSS ::first-letter 大写，
 * 卡片模式的列名（td[data-label]）和复制的表头不经过那条 CSS，用这里的写法，三处一致
 */
export const headLabel = (label: string): string => (label ? label.charAt(0).toLocaleUpperCase() + label.slice(1) : label);

const flat = (s: string) => s.replace(/[\t\r\n]+/g, " ");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * 「复制表格」：只用有 tsv 的列（缩略图列不进）；跳过 copyable 为 false 的行（还在确认、按设置遮住的）。
 * tsv 第一行是表头；格子里的制表符 / 换行换成空格。html 是同一份内容的 <table>（贴进 Excel / 飞书仍是表），全部转义。
 */
export function tableText<R>(cols: readonly StepColumn<R>[], rows: readonly R[], copyable?: (r: R) => boolean): { tsv: string; html: string } {
  const used = cols.filter((c) => c.tsv);
  const kept = copyable ? rows.filter((r) => copyable(r)) : rows.slice();
  const head = used.map((c) => flat(headLabel(c.label)));
  const body = kept.map((r) => used.map((c) => flat(c.tsv!(r))));
  const tsv = [head, ...body].map((cells) => cells.join("\t")).join("\n");
  const html =
    "<table><thead><tr>" +
    head.map((c) => `<th>${escapeHtml(c)}</th>`).join("") +
    "</tr></thead><tbody>" +
    body.map((cells) => `<tr>${cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("") +
    "</tbody></table>";
  return { tsv, html };
}

const ROW_KEYS = new Set<string>(["ArrowDown", "ArrowUp", "Home", "End"]);

/** 行之间的键盘移动（不回绕）；不是这四个键 → null */
export function nextRowIndex(current: number, key: string, count: number): number | null {
  if (!ROW_KEYS.has(key)) return null;
  const next = moveActive(current, key as NavKey, count, () => false);
  return next < 0 ? null : next;
}
