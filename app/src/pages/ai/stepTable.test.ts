/**
 * S05 三线表的纯逻辑（stepTableLogic.ts）：排序、先列 10 行、同一天省略日期、整列相同不画 / 上提、排序说法、复制文本、行间键盘移动。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const i18n = await import("../../i18n");
const { DEFAULT_CAP, capRows, dittoFlags, headLabel, initialState, layoutColumns, nextRowIndex, reconcileState, sortPhrase, sortRows, tableText, viewState } = await import(
  "./stepTableLogic"
);
type StepColumn<R> = import("./stepTableTypes").StepColumn<R>;
type StepView<R> = import("./stepTableTypes").StepView<R>;

type Row = { id: string; name: string | null; n: number | null; day: string; seg?: number };
const r = (id: string, name: string | null, n: number | null, day = "11/17", seg = 1): Row => ({ id, name, n, day, seg });

const nameCol: StepColumn<Row> = { key: "name", label: "标题", priority: "primary", sortValue: (x) => x.name, firstDir: "asc", cell: (x) => x.name, tsv: (x) => x.name ?? "" };
const nCol: StepColumn<Row> = { key: "n", label: "时长", priority: "secondary", align: "end", sortValue: (x) => x.n, cell: (x) => x.n, tsv: (x) => String(x.n ?? "") };
const plainCol: StepColumn<Row> = { key: "day", label: "日期", priority: "secondary", cell: (x) => x.day, tsv: (x) => `${x.day} 18:38–19:34` };
const imgCol: StepColumn<Row> = { key: "img", label: "图", priority: "secondary", img: true, cell: () => null };
const cols = [nameCol, nCol, plainCol, imgCol];

const view = (rows: Row[], extra: Partial<StepView<Row>> = {}): StepView<Row> => ({
  key: "main",
  rows,
  rowKey: (x) => x.id,
  columns: cols,
  caption: { parts: [] },
  ...extra,
});

describe("sortRows", () => {
  it("稳定：同值保持原顺序（两个方向都是）", () => {
    const rows = [r("a", "x", 2), r("b", "y", 1), r("c", "z", 2), r("d", "w", 1)];
    expect(sortRows(rows, cols, { key: "n", dir: "desc" }).map((x) => x.id)).toEqual(["a", "c", "b", "d"]);
    expect(sortRows(rows, cols, { key: "n", dir: "asc" }).map((x) => x.id)).toEqual(["b", "d", "a", "c"]);
  });

  it("null 不论方向都排最后", () => {
    const rows = [r("a", null, null), r("b", "乙", 3), r("c", "甲", 1)];
    expect(sortRows(rows, cols, { key: "n", dir: "desc" }).map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(sortRows(rows, cols, { key: "n", dir: "asc" }).map((x) => x.id)).toEqual(["c", "b", "a"]);
    expect(sortRows(rows, cols, { key: "name", dir: "asc" }).at(-1)!.id).toBe("a");
    expect(sortRows(rows, cols, { key: "name", dir: "desc" }).at(-1)!.id).toBe("a");
  });

  it("文字按自然序：数字部分按数值比（第 2 段在第 10 段前面）；中文按中文排序规则", () => {
    const rows = [r("a", "第 10 段", 0), r("b", "第 2 段", 0), r("c", "第 1 段", 0)];
    expect(sortRows(rows, cols, { key: "name", dir: "asc" }).map((x) => x.name)).toEqual(["第 1 段", "第 2 段", "第 10 段"]);
    const zh = [r("a", "周报", 0), r("b", "阿里", 0), r("c", "表格", 0)];
    expect(sortRows(zh, cols, { key: "name", dir: "asc" }).map((x) => x.name)).toEqual(["阿里", "表格", "周报"]);
  });

  it("sort 为 null / 指向不存在或不可排序的列：原顺序（返回的是拷贝）", () => {
    const rows = [r("a", "z", 1), r("b", "a", 2)];
    const same = sortRows(rows, cols, null);
    expect(same).toEqual(rows);
    expect(same).not.toBe(rows);
    expect(sortRows(rows, cols, { key: "nope", dir: "asc" }).map((x) => x.id)).toEqual(["a", "b"]);
    expect(sortRows(rows, cols, { key: "day", dir: "asc" }).map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("capRows", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => i);
  it("10 行、11 行不折（只多 1 行直接列完）；12 行先列 10 行", () => {
    expect(DEFAULT_CAP).toBe(10);
    expect(capRows(many(10), 10, false)).toEqual({ shown: many(10), over: false });
    expect(capRows(many(11), 10, false)).toEqual({ shown: many(11), over: false });
    const twelve = capRows(many(12), 10, false);
    expect(twelve.over).toBe(true);
    expect(twelve.shown).toHaveLength(10);
  });
  it("显示全部：全部行，over 仍为 true（按钮还在，写「收起」）", () => {
    const all = capRows(many(12), 10, true);
    expect(all).toEqual({ shown: many(12), over: true });
  });
  it("自定义上限（全部步骤 20）", () => {
    expect(capRows(many(21), 20, false).over).toBe(false);
    expect(capRows(many(22), 20, false).shown).toHaveLength(20);
  });
});

describe("dittoFlags", () => {
  const rows = [r("a", "x", 1, "11/17"), r("b", "y", 2, "11/17"), r("c", "z", 3, "11/17"), r("d", "w", 4, "11/16")];
  const v = view(rows, { ditto: { col: "day", group: (x) => x.day } });
  it("只在按 ditto 列排序时省略和上一行同一组的日期", () => {
    expect(dittoFlags(rows, v, { key: "day", dir: "desc" }, null)).toEqual([false, true, true, false]);
    expect(dittoFlags(rows, v, { key: "n", dir: "desc" }, null)).toEqual([false, false, false, false]);
    expect(dittoFlags(rows, v, null, null)).toEqual([false, false, false, false]);
    expect(dittoFlags(rows, view(rows), { key: "day", dir: "desc" }, null)).toEqual([false, false, false, false]);
  });
  it("展开着的那一行后面一行重写日期", () => {
    expect(dittoFlags(rows, v, { key: "day", dir: "desc" }, "a")).toEqual([false, false, true, false]);
    expect(dittoFlags(rows, v, { key: "day", dir: "desc" }, "b")).toEqual([false, true, false, false]);
  });
});

describe("layoutColumns", () => {
  const seg: StepColumn<Row> = {
    key: "seg",
    label: "所属动态",
    priority: "secondary",
    uniform: (x) => String(x.seg),
    lift: (x) => `都来自动态 ${x.seg}`,
    cell: (x) => x.seg,
    tsv: (x) => String(x.seg),
  };
  const q: StepColumn<Row> = { key: "q", label: "词", priority: "secondary", uniform: (x) => x.day, cell: (x) => x.day, tsv: (x) => x.day };
  const raw: StepColumn<Row> = { key: "raw", label: "AI 收到的原话", priority: "tertiary", optional: true, cell: () => "raw", tsv: () => "raw" };
  const v = (rows: Row[]) => view(rows, { columns: [nameCol, seg, q, raw] });

  it("≥2 行且整列相同：不画；lift 非 null 的进 lifted，lift 为 null / 没有 lift 的直接去掉", () => {
    const rows = [r("a", "x", 1, "11/17", 7), r("b", "y", 2, "11/17", 7)];
    const out = layoutColumns(v(rows), rows, false);
    expect(out.columns.map((c) => c.key)).toEqual(["name"]);
    expect(out.lifted).toEqual(["都来自动态 7"]);
    const nullLift = { ...seg, lift: () => null };
    const out2 = layoutColumns(view(rows, { columns: [nameCol, nullLift] }), rows, false);
    expect(out2.columns.map((c) => c.key)).toEqual(["name"]);
    expect(out2.lifted).toEqual([]);
  });

  it("值不全相同：照画", () => {
    const rows = [r("a", "x", 1, "11/17", 7), r("b", "y", 2, "11/16", 8)];
    const out = layoutColumns(v(rows), rows, false);
    expect(out.columns.map((c) => c.key)).toEqual(["name", "seg", "q"]);
    expect(out.lifted).toEqual([]);
  });

  it("只有 1 行（或没有行）时不检测", () => {
    const one = [r("a", "x", 1)];
    expect(layoutColumns(v(one), one, false).columns.map((c) => c.key)).toEqual(["name", "seg", "q"]);
    expect(layoutColumns(v([]), [], false).columns.map((c) => c.key)).toEqual(["name", "seg", "q"]);
  });

  it("optional 列默认不画，打开后画", () => {
    const one = [r("a", "x", 1)];
    expect(layoutColumns(v(one), one, false).columns.some((c) => c.key === "raw")).toBe(false);
    expect(layoutColumns(v(one), one, true).columns.at(-1)!.key).toBe("raw");
  });
});

describe("sortPhrase", () => {
  it("有 sortName 用它；没有就是「按{col}降序 / 升序」", () => {
    const named = { ...nCol, sortName: { desc: "按时长从长到短", asc: "按时长从短到长" } };
    expect(sortPhrase(named, "desc")).toBe("按时长从长到短");
    expect(sortPhrase(named, "asc")).toBe("按时长从短到长");
    expect(sortPhrase(nCol, "desc")).toBe("按时长降序");
    expect(sortPhrase(nCol, "asc")).toBe("按时长升序");
  });
  it("英文界面", () => {
    i18n.setLangPref("en");
    try {
      expect(sortPhrase({ ...nCol, label: "Length" }, "desc")).toBe("By Length, descending");
    } finally {
      i18n.setLangPref("zh");
    }
  });
});

describe("tableText", () => {
  it("跳过 img 列和 copyable=false 的行；时间列用 tsv 给的完整时间；格子里的 \\t \\n 换成空格", () => {
    const rows = [r("a", "第一\t行\n续", 1), r("b", "藏起来", 2), r("c", "第三", null)];
    const { tsv } = tableText(cols, rows, (x) => x.id !== "b");
    expect(tsv).toBe(["标题\t时长\t日期", "第一 行 续\t1\t11/17 18:38–19:34", "第三\t\t11/17 18:38–19:34"].join("\n"));
    expect(tsv).not.toContain("藏起来");
    expect(tsv).not.toContain("图");
  });
  it("HTML：同一份内容的 <table>，转义 < & > \"", () => {
    const { html } = tableText([nameCol], [r("a", `<b>"A&B"</b>`, 1)]);
    expect(html).toBe(`<table><thead><tr><th>标题</th></tr></thead><tbody><tr><td>&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;</td></tr></tbody></table>`);
  });
  it("没给 copyable：全部行", () => {
    expect(tableText([nameCol], [r("a", "x", 1), r("b", "y", 1)]).tsv.split("\n")).toHaveLength(3);
  });
});

describe("nextRowIndex", () => {
  it("↓ ↑ Home End，边界不回绕；其它键 null", () => {
    expect(nextRowIndex(0, "ArrowDown", 3)).toBe(1);
    expect(nextRowIndex(2, "ArrowDown", 3)).toBe(2);
    expect(nextRowIndex(1, "ArrowUp", 3)).toBe(0);
    expect(nextRowIndex(0, "ArrowUp", 3)).toBe(0);
    expect(nextRowIndex(1, "Home", 3)).toBe(0);
    expect(nextRowIndex(0, "End", 3)).toBe(2);
    expect(nextRowIndex(0, "PageDown", 3)).toBeNull();
    expect(nextRowIndex(0, "Enter", 3)).toBeNull();
    expect(nextRowIndex(0, "ArrowDown", 0)).toBeNull();
  });
});

describe("reconcileState / headLabel", () => {
  it("在看的视图还在：原样（同一个对象）；不在了：回到第一个视图，丢掉不存在的视图的状态", () => {
    const a = view([], { key: "all", sort: { key: "n", dir: "desc" } });
    const b = view([], { key: "summarized" });
    const s = initialState([a, b]);
    expect(reconcileState(s, [a, b])).toBe(s);
    const stale = { view: "fail", focus: "x", views: { fail: { sort: null, all: false, open: null, after: false, optional: false }, all: s.views.all } };
    const next = reconcileState(stale, [a, b]);
    expect(next.view).toBe("all");
    expect(Object.keys(next.views)).toEqual(["all"]);
    expect(next.focus).toBe("x");
  });

  it("列名首字母大写（英文小写词 share → Share；中文不变）；复制的表头用它", () => {
    expect(headLabel("share")).toBe("Share");
    expect(headLabel("占比")).toBe("占比");
    expect(headLabel("")).toBe("");
    const lower: StepColumn<Row> = { key: "pct", label: "share", priority: "secondary", cell: () => null, tsv: () => "41%" };
    expect(tableText([lower], [r("a", "x", 1)]).tsv.split("\n")[0]).toBe("Share");
  });
});

describe("initialState / viewState", () => {
  it("停在第一个视图；每个视图用自己的默认排序；缺的视图补默认", () => {
    const a = view([], { key: "words", sort: { key: "n", dir: "desc" } });
    const b = view([], { key: "frames" });
    const s = initialState([a, b]);
    expect(s).toEqual({
      view: "words",
      focus: null,
      views: {
        words: { sort: { key: "n", dir: "desc" }, all: false, open: null, after: false, optional: false },
        frames: { sort: null, all: false, open: null, after: false, optional: false },
      },
    });
    const c = view([], { key: "later", sort: { key: "name", dir: "asc" } });
    expect(viewState(s, c)).toEqual({ sort: { key: "name", dir: "asc" }, all: false, open: null, after: false, optional: false });
    expect(viewState(s, a)).toBe(s.views.words);
  });
});
