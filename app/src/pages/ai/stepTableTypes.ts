/**
 * S05「表格」：每一步交给 AI 的内容画成一张三线表（StepTable.tsx）。这里只有类型：
 * 列定义（StepColumn）、视图（StepView：按词｜按截图、重点｜全部…）、caption、表格状态。
 * 表格引擎不认识任何工具；每个工具的列 / 视图在 stepColumns.tsx 里按这些类型写。
 */
import type { ReactNode } from "react";
import type { FrameRow } from "../../types";

export type ColPriority = "primary" | "secondary" | "tertiary";
export type SortDir = "asc" | "desc";
export type SortState = { key: string; dir: SortDir };

/** cell() 的第二个参数 */
export type CellCtx = {
  /** 当前按 view.ditto.col 排序、且和上一行同一组（同一天）：日期部分写成 .stb-dd.is-ditto（表格里 visibility:hidden，卡片里 display:none）。
   *  展开着的行后面那一行、不按这一列排序时恒为 false */
  ditto: boolean;
  /** 这一行展开着（主列整句换行、不省略） */
  open: boolean;
};

export type StepColumn<R> = {
  /** 稳定 key：<col class="k-{key}">、td[data-col]、排序状态都用它 */
  key: string;
  /** 表头文字，已经过 t()；也是卡片模式的 data-label、复制时的表头 */
  label: string;
  /** 默认 "start"。数字列 "end"（右对齐、等宽数字） */
  align?: "start" | "end" | "center";
  /** primary = 主列（主色、卡片标题）；tertiary 在容器 ≤520px 时藏掉 */
  priority: ColPriority;
  /** px（B 按 currentLang() 给中 / 英宽度）。不给 = 弹性列；每个视图恰好一列不给（通常是主列） */
  width?: number;
  /** 关键数字列用主色（截图文字的「命中」、应用用时的「时长」） */
  em?: boolean;
  /** 最多两行（-webkit-line-clamp: 2）；有这种列的整张表顶对齐、行高随内容 */
  wrap?: 2;
  /** 48×27 缩略图列：整张表行高 36（否则 32）；不进复制 */
  img?: boolean;
  /** 卡片模式（≤448px）里不写列名（时间、时长、应用自己就说得清） */
  bare?: boolean;
  /** 有它 = 表头可点排序。null 永远排最后（不论方向） */
  sortValue?: (row: R) => string | number | null;
  /** 第一次点这一列时的方向，默认 "desc"；文字列给 "asc" */
  firstDir?: SortDir;
  /** caption 里的排序说法、aria-live 读的句子，例如 { desc: t("按开始时间倒序"), asc: t("按开始时间正序") }；
   *  不给时引擎用 tf("按{col}降序"/"按{col}升序", { col: label }) */
  sortName?: { asc: string; desc: string };
  /** 「整列相同不画」检测用的值。不给 = 这一列不参与检测 */
  uniform?: (row: R) => string;
  /** 整列相同时画在表上方的一行（.stb-lift）；返回 null 或不给 = 整列相同时直接不画这一列 */
  lift?: (row: R) => ReactNode | null;
  /** 默认不画；caption 里 { toggle: "optional" } 打开（没恢复的失败的「AI 收到的原话」列） */
  optional?: boolean;
  cell: (row: R, ctx: CellCtx) => ReactNode;
  /** 复制用的纯文字（TSV / HTML 共用）。img 列不给 = 不进复制；其余列必须给（时间列给完整的「11/17 18:38–19:34」，不受 ditto 影响） */
  tsv?: (row: R) => string;
};

/** 悬停预览（160×90，pointer-events:none）：anchors 有值 → FocusCrop 以命中为中心裁切；否则 FrameThumbnail 整图 */
export type PreviewSpec = { frame: FrameRow; anchors?: readonly string[] };

export type CaptionPart =
  | string
  | { node: ReactNode }
  /** 文字按钮（.stb-lk，带 aria-expanded）：after = 在 caption 下面露出 caption.after；optional = 画出 optional 列 */
  | { toggle: "after" | "optional"; label: string; openLabel?: string };

export type StepCaption = {
  parts: readonly CaptionPart[];
  /** ⓘ 的提示（每条一个 <p>；提示往下开，不盖住表里的行）。空 / 不给 = 不画 ⓘ */
  info?: readonly string[];
  /** 不在 caption 末尾写排序说法（应用用时、失败、0 结果） */
  noSort?: boolean;
  /** toggle:"after" 打开后画在 caption 下面（重试的原话小表） */
  after?: ReactNode;
};

export type RowTone = "muted" | "plain" | "pending";

export type StepView<R> = {
  key: string;
  /** 分段按钮文字（只有 ≥2 个视图时画分段）；tabCount 是按钮里弱化的计数（「全部 379」的 379） */
  tab?: string;
  tabCount?: number;
  rows: readonly R[];
  rowKey: (row: R) => string;
  columns: readonly StepColumn<R>[];
  /** 默认排序；null = 保持 rows 原顺序且表头没有 aria-sort */
  sort?: SortState | null;
  /** 按 col 排序时用 group(row) 省略重复的日期 */
  ditto?: { col: string; group: (row: R) => string };
  /** 默认 10。行数 > cap + 1 才折（只多 1 行直接列完） */
  cap?: number;
  /** muted =「离开」/ 0 命中 / 没有摘要 / 0 分钟的天；plain = 非重点步骤（主列次色）；pending = 还在确认 */
  tone?: (row: R) => RowTone | undefined;
  /** 默认：有 detail 就能开；pending 行 B 返回 false */
  canOpen?: (row: R) => boolean;
  /** 展开内容：返回组件元素（里面可以用 hooks），引擎包进 <tr class="stb-detail"><td colSpan><div class="stb-dx"> */
  detail?: (row: R) => ReactNode;
  preview?: (row: R) => PreviewSpec | null;
  /** 默认 true；还在确认的、按设置遮住的行 B 返回 false（不进剪贴板） */
  copyable?: (row: R) => boolean;
  /** 没有行时表体那一行的文字（表头照画） */
  empty?: ReactNode;
  /** 合计行（应用用时）：按可见列的 key 给内容，缺的留空 */
  foot?: Partial<Record<string, ReactNode>>;
  /** 表上方左边那一行（完整总结的「时间段 · 时长 · 应用」、「AI 想看 · 理由」）。上提的整列相同列画在它前面 */
  head?: ReactNode;
  caption: StepCaption;
};

export type ViewState = { sort: SortState | null; all: boolean; open: string | null; after: boolean; optional: boolean };
export type StepTableState = { view: string; views: Record<string, ViewState>; focus: string | null };

export type StepTableProps = {
  /** <table aria-label>（步骤那一行的说法） */
  label: string;
  views: readonly StepView<any>[];
  /** 分段组的 aria-label；不给用 t("查看方式") */
  segLabel?: string;
  /** 复制按钮，默认 true（失败、0 结果给 false） */
  copy?: boolean;
  /** 受控（ToolRow 按行记，收起再展开还在）；不给就自己记 */
  state?: StepTableState;
  onStateChange?(next: StepTableState): void;
};
