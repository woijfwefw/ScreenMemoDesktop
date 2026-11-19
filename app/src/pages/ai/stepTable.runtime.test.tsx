/**
 * S05 三线表（StepTable.tsx）的运行时行为：真的用 react-dom/client 挂载，DOM 是 testing/miniDom。
 * - 真 <table>：<th scope="col">、aria-sort 只在当前排序那一列；点表头翻方向、焦点留在按钮上、aria-live 读排序说法；
 * - roving tabindex：只有一行 tabindex=0；↓ / End / Home 在行间移动；
 * - Enter 展开（aria-expanded、aria-controls 指向 .stb-detail）、空格收起、Esc 收起并把焦点放回那一行；点行里的按钮不切换；
 * - 「显示全部」：aria-expanded 切换后焦点仍在按钮、.stb-wrap.is-scroll；
 * - 视图分段 aria-pressed、各视图的排序各记；受控 state / onStateChange；
 * - 复制：写 navigator.clipboard（TSV + HTML），不含 copyable=false 的行；不支持 ClipboardItem 时退回 writeText。
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, nodeLabel, type MiniElement } from "../../testing/miniDom";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal("ResizeObserver", NoopObserver);
vi.stubGlobal("MutationObserver", NoopObserver);
vi.stubGlobal("IntersectionObserver", NoopObserver);
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));

const dom = installMiniDom();
const { document } = dom;

const { createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { StepTable } = await import("./StepTable");

type StepView<R> = import("./stepTableTypes").StepView<R>;
type StepColumn<R> = import("./stepTableTypes").StepColumn<R>;
type StepTableState = import("./stepTableTypes").StepTableState;
type StepTableProps = import("./stepTableTypes").StepTableProps;

type Row = { id: string; title: string; min: number; day: string; secret?: boolean };
const rowsOf = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, title: `第 ${i + 1} 段`, min: (i * 7) % 11, day: i < 3 ? "11/17" : "11/16" }));

const cols: StepColumn<Row>[] = [
  { key: "time", label: "时间", priority: "secondary", width: 128, bare: true, sortValue: (r) => r.id, firstDir: "desc", cell: (r, c) => h("span", { className: c.ditto ? "dd is-ditto" : "dd" }, r.day), tsv: (r) => `${r.day} 18:38–19:34` },
  { key: "dur", label: "时长", priority: "secondary", align: "end", width: 104, sortValue: (r) => r.min, sortName: { desc: "按时长从长到短", asc: "按时长从短到长" }, cell: (r) => r.min, tsv: (r) => String(r.min) },
  {
    key: "title",
    label: "标题",
    priority: "primary",
    sortValue: (r) => r.title,
    firstDir: "asc",
    cell: (r) => h("span", null, r.title, h("button", { type: "button", className: "in-cell", tabIndex: -1 }, "图")),
    tsv: (r) => r.title,
  },
];

const segView = (rows: Row[], extra: Partial<StepView<Row>> = {}): StepView<Row> => ({
  key: "main",
  rows,
  rowKey: (r) => r.id,
  columns: cols,
  sort: { key: "time", dir: "desc" },
  ditto: { col: "time", group: (r) => r.day },
  detail: (r) => h("p", { className: "dx-body" }, `详情 ${r.title}`, h("button", { type: "button", className: "dx-act" }, "打开")),
  copyable: (r) => !r.secret,
  caption: { parts: ["交给 AI 12 段"] },
  ...extra,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
type Root = ReturnType<typeof createRoot>;
const roots: Root[] = [];
function mount(props: StepTableProps) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  roots.push(root);
  flushSync(() => root.render(h(StepTable, props)));
  const $ = (s: string) => container.querySelector(s) as MiniElement | null;
  const $$ = (s: string) => container.querySelectorAll(s) as MiniElement[];
  return {
    container,
    $,
    $$,
    rows: () => $$("tr.stb-row"),
    rerender: (next: StepTableProps) => flushSync(() => root.render(h(StepTable, next))),
  };
}
const click = (el: MiniElement) => flushSync(() => el.click());
const key = (el: MiniElement, k: string) => {
  const event = miniEvent("keydown", { key: k });
  flushSync(() => el.dispatchEvent(event));
  return event;
};
const text = (el: MiniElement | null) => el?.textContent ?? "";

afterEach(async () => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  for (const node of document.body.childNodes.slice()) document.body.removeChild(node);
  document.activeElement = document.body;
  await settle();
});
afterAll(() => dom.uninstall());

describe("表格语义", () => {
  it("真 <table>：<th scope=col>、aria-label；aria-sort 只在当前排序那一列；可排序列是表头按钮", () => {
    const t = mount({ label: "翻本周的动态", views: [segView(rowsOf(3))] });
    const table = t.$("table.stb-t")!;
    expect(table.getAttribute("aria-label")).toBe("翻本周的动态");
    const ths = t.$$("th");
    expect(ths.map((th) => th.getAttribute("scope"))).toEqual(["col", "col", "col"]);
    expect(ths.filter((th) => th.hasAttribute("aria-sort")).map((th) => th.getAttribute("aria-sort"))).toEqual(["descending"]);
    expect(ths[0].getAttribute("aria-sort")).toBe("descending");
    expect(t.$$("th").filter((th) => th.querySelector("button.stb-sort"))).toHaveLength(3);
    expect(t.$$("col").map((c) => c.className)).toEqual(["k-time pri-s", "k-dur pri-s", "k-title pri-p"]);
    expect(t.$$("td.stb-td").slice(0, 3).map((td) => td.getAttribute("data-label"))).toEqual(["时间", "时长", "标题"]);
    // 排序说法在 caption 末尾；初始渲染不往 aria-live 里写
    expect(text(t.$(".stb-cap-t"))).toContain("交给 AI 12 段");
    expect(text(t.$(".stb-live"))).toBe("");
  });

  it("点表头：别的列按 firstDir / 默认降序，同一列翻方向；焦点留在按钮上；aria-live 读排序说法", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(3))] });
    const dur = () => t.$$("th")[1];
    const btn = dur().querySelector("button")!;
    btn.focus();
    click(btn);
    expect(dur().getAttribute("aria-sort")).toBe("descending");
    expect(t.$$("th").filter((th) => th.hasAttribute("aria-sort"))).toHaveLength(1);
    expect(text(t.$(".stb-live"))).toBe("按时长从长到短");
    expect(text(t.$(".stb-cap-t"))).toContain("按时长从长到短");
    expect(document.activeElement).toBe(dur().querySelector("button"));
    click(dur().querySelector("button")!);
    expect(dur().getAttribute("aria-sort")).toBe("ascending");
    expect(text(t.$(".stb-live"))).toBe("按时长从短到长");
    expect(t.rows().map((r) => r.getAttribute("data-key"))).toEqual(["s1", "s3", "s2"]);
    // 文字列第一次点是升序；没有 sortName 时说「按{col}升序」
    click(t.$$("th")[2].querySelector("button")!);
    expect(t.$$("th")[2].getAttribute("aria-sort")).toBe("ascending");
    expect(text(t.$(".stb-live"))).toBe("按标题升序");
  });
});

describe("键盘：roving tabindex", () => {
  it("只有一行 tabindex=0；↓ / End / Home 移动焦点，tabindex 跟着走", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(4))] });
    const tabbable = () => t.rows().filter((r) => r.getAttribute("tabindex") === "0");
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBe(t.rows()[0]);
    t.rows()[0].focus();
    const down = key(t.rows()[0], "ArrowDown");
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(t.rows()[1]);
    expect(tabbable()).toEqual([t.rows()[1]]);
    key(t.rows()[1], "End");
    expect(nodeLabel(document.activeElement)).toBe(nodeLabel(t.rows()[3]));
    expect(document.activeElement).toBe(t.rows()[3]);
    key(t.rows()[3], "ArrowDown");
    expect(document.activeElement).toBe(t.rows()[3]);
    key(t.rows()[3], "Home");
    expect(document.activeElement).toBe(t.rows()[0]);
    expect(tabbable()).toEqual([t.rows()[0]]);
  });

  it("Enter 展开（aria-expanded、aria-controls 指向 .stb-detail）、空格收起、Esc 收起且焦点回到行", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(3))] });
    const second = () => t.rows()[1];
    second().focus();
    expect(second().getAttribute("aria-expanded")).toBe("false");
    key(second(), "Enter");
    expect(second().getAttribute("aria-expanded")).toBe("true");
    expect(second().classList.contains("is-open")).toBe(true);
    const detail = t.$("tr.stb-detail")!;
    expect(detail.id).toBeTruthy();
    expect(second().getAttribute("aria-controls")).toBe(detail.id);
    expect(text(detail)).toContain("详情 第 2 段");
    expect(detail.querySelector("td")!.getAttribute("colspan")).toBe("3");
    key(second(), " ");
    expect(second().getAttribute("aria-expanded")).toBe("false");
    expect(t.$("tr.stb-detail")).toBeNull();
    expect(second().hasAttribute("aria-controls")).toBe(false);

    // Esc：焦点在展开区里也收起，焦点回到那一行；事件不再往外传（AI 页的 Esc 层不再关别的）
    key(second(), "Enter");
    const act = t.$("tr.stb-detail")!.querySelector("button.dx-act")!;
    act.focus();
    // AI 页的 Esc 层听的是 document（React 的根监听在挂载容器上，所以这里听容器的上一层）
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    try {
      const esc = key(act, "Escape");
      expect(esc.defaultPrevented).toBe(true);
      expect(outer).not.toHaveBeenCalled();
      expect(t.$("tr.stb-detail")).toBeNull();
      expect(document.activeElement).toBe(second());
      // 没有展开的行：Esc 不拦
      const esc2 = key(second(), "Escape");
      expect(esc2.defaultPrevented).toBe(false);
      expect(outer).toHaveBeenCalledTimes(1);
    } finally {
      document.body.removeEventListener("keydown", outer);
    }
  });

  it("点行切换展开（同一视图同时只开一行）；点行里的按钮不切换；不能开的行是 .is-static、没有 aria-expanded", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(3), { canOpen: (r) => r.id !== "s1" })] });
    click(t.rows()[0]);
    expect(t.rows()[0].getAttribute("aria-expanded")).toBe("true");
    click(t.rows()[1]);
    expect(t.rows()[0].getAttribute("aria-expanded")).toBe("false");
    expect(t.rows()[1].getAttribute("aria-expanded")).toBe("true");
    expect(t.$$("tr.stb-detail")).toHaveLength(1);
    click(t.rows()[0].querySelector("button.in-cell")!);
    expect(t.rows()[0].getAttribute("aria-expanded")).toBe("false");
    expect(t.rows()[1].getAttribute("aria-expanded")).toBe("true");
    const stat = t.rows()[2];
    expect(stat.classList.contains("is-static")).toBe(true);
    expect(stat.hasAttribute("aria-expanded")).toBe(false);
    click(stat);
    expect(t.$$("tr.stb-detail")).toHaveLength(1);
  });

  it("ditto：按时间排序时同一天的日期标记省略；展开着的行后面那一行照写", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(5), { sort: { key: "time", dir: "asc" } })] });
    const flags = () => t.rows().map((r) => r.querySelector("span.dd")!.className.includes("is-ditto"));
    expect(flags()).toEqual([false, true, true, false, true]);
    click(t.rows()[0]);
    expect(flags()).toEqual([false, false, true, false, true]);
  });
});

describe("上限和显示全部", () => {
  it("11 行不折；12 行先列 10 行，「显示全部」切换后焦点仍在按钮、.is-scroll", () => {
    const eleven = mount({ label: "x", views: [segView(rowsOf(11))] });
    expect(eleven.rows()).toHaveLength(11);
    expect(eleven.$("button.stb-morebtn")).toBeNull();

    const t = mount({ label: "x", views: [segView(rowsOf(12))] });
    expect(t.rows()).toHaveLength(10);
    const more = () => t.$("button.stb-morebtn")!;
    expect(more().getAttribute("aria-expanded")).toBe("false");
    expect(text(more())).toBe("显示全部 12 行");
    expect(t.$(".stb-wrap")!.className).toBe("stb-wrap");
    more().focus();
    click(more());
    expect(t.rows()).toHaveLength(12);
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(text(more())).toBe("收起");
    expect(document.activeElement).toBe(more());
    expect(t.$(".stb-wrap")!.className).toBe("stb-wrap is-scroll");
    click(more());
    expect(t.rows()).toHaveLength(10);
    expect(document.activeElement).toBe(more());
  });
});

describe("视图、整列相同、caption", () => {
  const words: StepView<Row> = segView(rowsOf(3), { key: "words", tab: "按词", tabCount: 1317, sort: { key: "dur", dir: "desc" } });
  const frames: StepView<Row> = segView(rowsOf(4), { key: "frames", tab: "按截图" });

  it("分段 aria-pressed；切换视图各记自己的排序和展开行", () => {
    const t = mount({ label: "x", views: [words, frames], segLabel: "查看方式" });
    const seg = t.$(".stb-seg")!;
    expect(seg.getAttribute("role")).toBe("group");
    expect(seg.getAttribute("aria-label")).toBe("查看方式");
    const tabs = () => t.$(".stb-seg")!.querySelectorAll("button") as MiniElement[];
    expect(tabs().map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(text(tabs()[0])).toBe("按词1,317");
    expect(t.$(".stb")!.getAttribute("data-view")).toBe("words");
    click(t.rows()[0]);
    click(t.$$("th")[2].querySelector("button")!); // 按标题升序
    tabs()[1].focus();
    click(tabs()[1]);
    expect(tabs().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(document.activeElement).toBe(tabs()[1]);
    expect(t.rows()).toHaveLength(4);
    expect(t.$$("th")[0].getAttribute("aria-sort")).toBe("descending");
    expect(t.$("tr.stb-detail")).toBeNull();
    click(tabs()[0]);
    expect(t.$$("th")[2].getAttribute("aria-sort")).toBe("ascending");
    expect(t.$$("tr.stb-detail")).toHaveLength(1);
  });

  it("整列相同的列不画，lift 画在表上方；optional 列由 caption 的开关打开；toggle after 露出 caption.after", () => {
    const seg: StepColumn<Row> = { key: "seg", label: "所属动态", priority: "secondary", uniform: () => "742", lift: () => h("span", { className: "lifted" }, "都来自动态 742"), cell: () => "742", tsv: () => "742" };
    const raw: StepColumn<Row> = { key: "raw", label: "AI 收到的原话", priority: "tertiary", optional: true, cell: () => "RAW", tsv: () => "RAW" };
    const v = segView(rowsOf(2), {
      columns: [...cols, seg, raw],
      caption: {
        parts: ["2 次", { toggle: "optional", label: "显示原话", openLabel: "藏起原话" }, { toggle: "after", label: "另有 2 次参数不对，已重试" }],
        after: h("table", { className: "stb-sub" }),
        noSort: true,
      },
    });
    const t = mount({ label: "x", views: [v] });
    expect(t.$$("th").map((th) => text(th))).toEqual(["时间▼", "时长", "标题"]);
    expect(text(t.$(".stb-top-l")!.querySelector(".stb-lift"))).toBe("都来自动态 742");
    // noSort：caption 末尾不写排序说法
    expect(text(t.$(".stb-cap-t"))).not.toContain("降序");
    // 开关不在会被省略号截掉的文字里（.stb-cap-t），跟在它后面（.stb-cap-tg，不收缩：焦点环不被裁）
    expect(t.$(".stb-cap-t")!.querySelectorAll("button.stb-lk")).toHaveLength(0);
    expect(text(t.$(".stb-cap-t"))).toBe("2 次");
    const toggles = () => t.$(".stb-cap-tg")!.querySelectorAll("button.stb-lk") as MiniElement[];
    expect(toggles().map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    click(toggles()[0]);
    expect(t.$$("th").map((th) => text(th)).at(-1)).toBe("AI 收到的原话");
    expect(text(toggles()[0])).toBe("藏起原话");
    expect(t.$(".stb-after")).toBeNull();
    click(toggles()[1]);
    expect(toggles()[1].getAttribute("aria-expanded")).toBe("true");
    expect(t.$(".stb-after")!.querySelector("table.stb-sub")).not.toBeNull();
  });

  it("没有行：表头照画，表体一行 empty；空表不画复制按钮", () => {
    const t = mount({ label: "x", views: [segView([], { empty: "一处都没找到 · AI 拿到的是空列表" })] });
    expect(t.$$("th")).toHaveLength(3);
    const empty = t.$("tr.stb-empty")!.querySelector("td")!;
    expect(empty.getAttribute("colspan")).toBe("3");
    expect(text(empty)).toBe("一处都没找到 · AI 拿到的是空列表");
    expect(t.$("button.stb-copy")).toBeNull();
  });

  it("合计行：按可见列的 key 给内容", () => {
    const t = mount({ label: "x", views: [segView(rowsOf(2), { foot: { time: "合计", dur: "3 小时" } })] });
    expect((t.$("tr.stb-foot")!.querySelectorAll("td") as MiniElement[]).map((td) => text(td))).toEqual(["合计", "3 小时", ""]);
  });

  it("ⓘ：info 有内容才画（aria-label「说明」）", () => {
    const none = mount({ label: "x", views: [segView(rowsOf(2))] });
    expect(none.$("button.stb-info")).toBeNull();
    const t = mount({ label: "x", views: [segView(rowsOf(2), { caption: { parts: [], info: ["CLI 说明"] } })] });
    expect(t.$("button.stb-info")!.getAttribute("aria-label")).toBe("说明");
  });
});

describe("悬停预览", () => {
  it("鼠标掠过一行只重画预览，不重新渲染表里的格子（几百行的表一扫而过不卡）", async () => {
    const calls = { n: 0 };
    const counted: StepColumn<Row> = { key: "cnt", label: "计数", priority: "secondary", cell: (r) => (calls.n++, r.id), tsv: (r) => r.id };
    const frame = { id: 1, capturedAt: 0, absPath: "/f/1.jpg", appId: null, ocrText: null, deviceId: "d", starred: false, note: null, ocrRegions: null, fileSize: 1 } as any;
    const t = mount({ label: "x", views: [segView(rowsOf(5), { columns: [...cols, counted], preview: () => ({ frame }) })] });
    const before = calls.n;
    expect(before).toBeGreaterThan(0);
    // React 的 onPointerEnter / Leave 由 pointerover（从表外进来）/ pointerout（relatedTarget = 去哪儿）合成
    let from: MiniElement | null = null;
    for (const row of t.rows()) {
      const cell = row.querySelector("td") as MiniElement;
      const prev = from;
      if (prev) flushSync(() => prev.dispatchEvent(miniEvent("pointerout", { pointerType: "mouse", relatedTarget: cell })));
      else flushSync(() => cell.dispatchEvent(miniEvent("pointerover", { pointerType: "mouse", relatedTarget: null })));
      from = cell;
    }
    // 指针事件是连续优先级：flushSync 不冲，等一拍
    await settle();
    expect(t.$(".stb-pv")!.querySelector(".stb-pv-img"), "预览出来了").not.toBeNull();
    expect(calls.n, "悬停不重画格子").toBe(before);
    flushSync(() => from!.dispatchEvent(miniEvent("pointerout", { pointerType: "mouse", relatedTarget: null })));
    await settle();
    expect(t.$(".stb-pv")!.querySelector(".stb-pv-img"), "移出表收起").toBeNull();
    expect(calls.n).toBe(before);
  });
});

describe("受控", () => {
  it("记下的状态在看的视图这次不在了（失败表换成结果表）：回到第一个视图，别的视图的状态不套过来", () => {
    const state: StepTableState = { view: "fail", focus: null, views: { fail: { sort: null, all: false, open: null, after: false, optional: false }, main: { sort: null, all: true, open: "s9", after: false, optional: false } } };
    const t = mount({ label: "x", views: [segView(rowsOf(3))], state, onStateChange: () => {} });
    expect(t.$(".stb")!.getAttribute("data-view")).toBe("main");
    // 「main」这次之前没在看（记下的 sort: null 来自别处）：照它记的；但 fail 视图已经不在，状态里丢掉
    expect(t.$$("th").filter((th) => th.getAttribute("aria-sort") != null)).toHaveLength(0);
  });

  it("给了 state 就只读它；每次改动调 onStateChange(next)", () => {
    const onStateChange = vi.fn();
    const state: StepTableState = { view: "main", focus: null, views: { main: { sort: { key: "dur", dir: "asc" }, all: false, open: "s2", after: false, optional: false } } };
    const t = mount({ label: "x", views: [segView(rowsOf(3))], state, onStateChange });
    expect(t.$$("th")[1].getAttribute("aria-sort")).toBe("ascending");
    expect(t.$("tr.stb-row.is-open")!.getAttribute("data-key")).toBe("s2");
    click(t.rows()[0]);
    expect(onStateChange).toHaveBeenCalledTimes(1);
    expect(onStateChange.mock.calls[0][0]).toEqual({ ...state, focus: t.rows()[0].getAttribute("data-key"), views: { main: { ...state.views.main, open: t.rows()[0].getAttribute("data-key") } } });
    // 父组件没更新 state：界面不变
    expect(t.$("tr.stb-row.is-open")!.getAttribute("data-key")).toBe("s2");
  });

  it("父组件按 onStateChange 回写：收起再挂载（同一个 state）排序和展开的行都还在", () => {
    let saved: StepTableState | undefined;
    function Host({ show }: { show: boolean }) {
      const [state, setState] = useState<StepTableState | undefined>(saved);
      return show ? h(StepTable, { label: "x", views: [segView(rowsOf(3))], state, onStateChange: (next: StepTableState) => { saved = next; setState(next); } }) : null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    roots.push(root);
    flushSync(() => root.render(h(Host, { show: true })));
    const th = () => (container.querySelectorAll("th") as MiniElement[])[1];
    click(th().querySelector("button")!);
    click((container.querySelectorAll("tr.stb-row") as MiniElement[])[0]);
    flushSync(() => root.render(h(Host, { show: false })));
    flushSync(() => root.render(h(Host, { show: true })));
    expect(th().getAttribute("aria-sort")).toBe("descending");
    expect((container.querySelectorAll("tr.stb-row.is-open") as MiniElement[])).toHaveLength(1);
  });
});

describe("复制", () => {
  let written: { type: string; text: string }[][];
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    written = [];
    writeText = vi.fn(async () => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    // unstubAllGlobals 把上面的 localStorage / ResizeObserver 也撤了：补回来
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    vi.stubGlobal("ResizeObserver", NoopObserver);
    vi.stubGlobal("MutationObserver", NoopObserver);
    vi.stubGlobal("IntersectionObserver", NoopObserver);
  });

  it("写 text/plain（TSV）+ text/html，不含 copyable=false 的行、不受上限影响；之后图标变「已复制」", async () => {
    class FakeItem {
      constructor(public items: Record<string, Blob>) {}
    }
    vi.stubGlobal("ClipboardItem", FakeItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        write: vi.fn(async (items: FakeItem[]) => {
          const out = [];
          for (const [type, blob] of Object.entries(items[0].items)) out.push({ type, text: await blob.text() });
          written.push(out);
        }),
        writeText,
      },
    });
    const rows = rowsOf(12);
    rows[4].secret = true;
    const t = mount({ label: "x", views: [segView(rows)] });
    const btn = t.$("button.stb-copy")!;
    expect(btn.getAttribute("aria-label")).toBe("复制表格");
    click(btn);
    await settle();
    await settle();
    expect(written).toHaveLength(1);
    const plain = written[0].find((w) => w.type === "text/plain")!.text;
    const html = written[0].find((w) => w.type === "text/html")!.text;
    const lines = plain.split("\n");
    expect(lines[0]).toBe("时间\t时长\t标题");
    expect(lines).toHaveLength(12); // 表头 + 11 行（12 行里 1 行不能复制；上限 10 不影响复制）
    expect(plain).not.toContain("第 5 段");
    expect(plain).toContain("11/17 18:38–19:34");
    expect(html.startsWith("<table><thead><tr><th>时间</th>")).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect(t.$("button.stb-copy")!.getAttribute("aria-label")).toBe("已复制");
  });

  it("不支持 ClipboardItem：退回 writeText(TSV)；copy=false 不画按钮", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const t = mount({ label: "x", views: [segView(rowsOf(2))] });
    click(t.$("button.stb-copy")!);
    await settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe("时间\t时长\t标题\n11/17 18:38–19:34\t7\t第 2 段\n11/17 18:38–19:34\t0\t第 1 段");
    const none = mount({ label: "x", views: [segView(rowsOf(2))], copy: false });
    expect(none.$("button.stb-copy")).toBeNull();
  });
});
