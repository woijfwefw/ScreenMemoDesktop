/**
 * TimeStrip（D03 §3.1，纯展示，renderToStaticMarkup）：类名、data-mode、钉子合组（4px / 15 秒、最多 3 根）、悬停态的标签文字、
 * 墨线最小宽、刻度间距过滤、图例项按条件出现、运行中前沿「读到 …」（中 / 英）、来源模式带高 48、完成态点带 = 展开来源（cursor: pointer）；
 * strip.css 里没有 transform、没有颜色字面量、焦点只写 :focus-visible；strings/strip.ts 覆盖用到的每个 key。
 * 占位和就绪的带一样高（同样的盒子 + strip.css 里的固定尺寸；图例不换行，宽 ≥ 600 一行、< 600 两行）；窄栏（英文）刻度不挨上、不出右边。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
vi.stubGlobal("navigator", { language: "en-US" });

const { renderToStaticMarkup } = await import("react-dom/server");
const { setLangPref, t } = await import("../../i18n");
const { StripPlaceholder, TimeStrip, clampView, gapLabel, gapTextFits, groupPins, layoutWeekLabels, legendFit, markSpan, pinLabel, stripTicks, textWidth } = await import("./TimeStrip");
const { buildAxis } = await import("./timeAxis");
const { buildCells } = await import("./stripCells");
const { dateRangeText } = await import("./dateFormat");
const { anchorKey } = await import("./anchors");
const { CONV4_STARTED, CONV4_WINDOW, at, conv4Coverage } = await import("./__fixtures__/coverageShape");

const HERE = dirname(fileURLToPath(import.meta.url));
afterEach(() => setLangPref("zh"));

const coverage = conv4Coverage();
const axisAt = (width = 704) => buildAxis(CONV4_WINDOW, coverage, { width, weekStart: 1, now: CONV4_STARTED })!;
const AXIS = axisAt();
const CELLS = buildCells(AXIS, coverage);
const weekLabel = (week: { start: number; end: number; preset: "thisWeek" | "lastWeek" | null }) => ({
  name: week.preset === "thisWeek" ? t("本周") : week.preset === "lastWeek" ? t("上周") : null,
  range: dateRangeText(week.start, week.end, CONV4_STARTED),
});
type Props = Parameters<typeof TimeStrip>[0];
const render = (overrides: Partial<Props> = {}) =>
  renderToStaticMarkup(
    <TimeStrip
      turnId="t1"
      axis={AXIS}
      cells={CELLS}
      color={(id) => (id ? `var(--app-${id.replace(".", "-")})` : "var(--ts-rest)")}
      mode="done"
      pins={[]}
      segMarks={[]}
      linkEnabled
      weekLabel={weekLabel}
      now={CONV4_STARTED}
      {...overrides}
    />,
  );
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;
/** 「11/10 15:31」那种本地时刻 */
const F1 = at(11, 10, 13, 55, 53);
const F2 = at(11, 10, 15, 31, 10);
const F3 = at(11, 10, 15, 31, 20);
const F4 = at(11, 14, 16, 55);
const F5 = at(11, 14, 17, 25);

describe("TimeStrip · 结构", () => {
  it("类名与 data-mode、读屏标签；带、斜纹块写时长、周标签「上周 11/9–11/15」「本周 11/16–11/17」", () => {
    const html = render({ legend: { apps: [], rest: true, gaps: true } });
    expect(html).toMatch(/^<div class="aim-ts" data-mode="done" data-ready=""/);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="查询的时间范围：11/9–11/17"');
    for (const cls of ["aim-ts-weeks", "aim-ts-wk", "aim-ts-body", "aim-ts-band", "aim-ts-tick", "aim-ts-legend", "aim-ts-sw"]) expect(html).toContain(cls);
    expect(html).toContain("<b>上周</b><span class=\"aim-ts-wkr\">11/9–11/15</span>");
    expect(html).toContain("<b>本周</b><span class=\"aim-ts-wkr\">11/16–11/17</span>");
    expect(html).toContain(">38 小时</text>");
    expect(html).toContain(">25 小时</text>");
    // 每颗日段一个 clipPath；断口有悬停提示
    expect(count(html, /<clipPath /g)).toBe(AXIS.pieces.filter((p) => p.kind === "run").length);
    expect(html).toMatch(/class="aim-ts-brk"[^>]*><title>11\/10 23:\d\d–11\/11 09:30 没有记录（10 小时 \d+ 分）<\/title>/);
    // 格子按应用上色（内联 fill），没有 ghost / dim
    expect(html).toContain("fill:var(--app-app-");
    expect(html).not.toContain("is-ghost");
    expect(html).not.toContain("is-dim");
  });

  it("完成态点带 = 展开来源：有 onOpenSources 时根节点可点（cursor: pointer）；运行中 / 没给动作时不可点", () => {
    expect(render({ onOpenSources: () => {} })).toMatch(/^<div class="aim-ts" data-mode="done" data-ready="" data-clickable=""/);
    expect(render()).not.toContain("data-clickable");
    expect(render({ mode: "running", linkEnabled: false, onOpenSources: () => {} })).not.toContain("data-clickable");
    const css = readFileSync(join(HERE, "strip.css"), "utf8");
    expect(css).toMatch(/\.aim-ts\[data-clickable\]\s*\{\s*cursor:\s*pointer;/);
  });

  it("来源模式：带高 48（--ts-h），聚光外的格子 dim；ready=false 时没有 data-ready", () => {
    const spot = buildCells(AXIS, coverage, { spotlight: [{ start: at(11, 14, 14, 24), end: at(11, 14, 15, 10) }] });
    const html = render({ mode: "sources", cells: spot, ready: false });
    expect(html).toMatch(/^<div class="aim-ts" data-mode="sources"/);
    expect(html).toContain("--ts-h:48px");
    expect(html).toContain("is-dim");
    expect(html).not.toContain("data-ready");
    expect(render()).toContain("--ts-h:20px");
    // 图例只在完成态（稿子 sources.png：48px 带下面直接是来源列表）
    const legend = { apps: [{ appId: "app.alpha", name: "Alpha" }], rest: true, gaps: true };
    expect(render({ mode: "sources", legend })).not.toContain("aim-ts-legend");
    expect(render({ mode: "done", legend })).toContain("aim-ts-legend");
  });
});

describe("TimeStrip · 钉子", () => {
  it("合组：屏幕 x 相差 < 4px 或时刻相差 ≤ 15 秒并成一组（按时刻排序）", () => {
    const x = (ms: number) => (ms - at(11, 10)) / 60_000; // 1px / 分钟
    const groups = groupPins(
      [
        { id: 3, at: at(11, 10, 12, 0, 10) },
        { id: 1, at: at(11, 10, 10) },
        { id: 2, at: at(11, 10, 10, 3) },
        { id: 4, at: at(11, 10, 12, 0, 20) },
        { id: 5, at: at(11, 10, 14) },
      ],
      x,
    );
    expect(groups.map((g) => g.ids)).toEqual([[1, 2], [3, 4], [5]]);
    expect(groups[0].at).toBe(at(11, 10, 10, 1, 30));
    expect(pinLabel(groups[0])).toBe("10:00 · 10:03");
    expect(pinLabel(groups[1])).toBe("12:00");
    expect(pinLabel({ ids: [9], at: F4 })).toBe("16:55");
    // 悬停来自正文 chip：只写那颗 chip 引用的钉（整组照样长高）；悬停整组 / 没交集时写全部
    const pair = { ids: [14381, 14538], at: (F4 + F5) / 2, times: [F4, F5] };
    expect(pinLabel(pair, [14538])).toBe("17:25");
    expect(pinLabel(pair, [14381, 14538])).toBe("16:55 · 17:25");
    expect(pinLabel(pair, [999])).toBe("16:55 · 17:25");
    expect(pinLabel(pair, null)).toBe("16:55 · 17:25");
  });

  it("一组最多画 3 根；悬停到的组（frame id 相交）长高 + 标签；钉子悬停写多 id 的 frame key", () => {
    const pins = [
      { ids: [1], at: F1, times: [F1] },
      { ids: [2, 3, 4, 5], at: F2, times: [F2, F3, F3, F3] },
      { ids: [14381, 14538], at: (F4 + F5) / 2, times: [F4, F5] },
    ];
    const html = render({ pins });
    expect(count(html, /class="aim-ts-pin"/g)).toBe(1 + 3 + 2);
    expect(html).not.toContain("aim-ts-pinlab");
    const hover = render({ pins, hovered: { turnId: "t1", kind: "frame", ids: [14538] } });
    expect(count(hover, /class="aim-ts-pin is-hot"/g)).toBe(2);
    expect(hover).toContain('class="aim-ts-pinlab"');
    // 从正文 17:25 的 chip 悬停：整组长高，标签只写这颗 chip 的时刻（稿子 hover.png）
    expect(hover).toContain("<span>17:25</span>");
    // 悬停钉组本身（key 是整组的 id）：写全部
    expect(render({ pins, hovered: { turnId: "t1", kind: "frame", ids: [14381, 14538] } })).toContain("<span>16:55 · 17:25</span>");
    // 别的类 / 别的帧不算
    expect(render({ pins, hovered: { turnId: "t1", kind: "seg", ids: [14538] } })).not.toContain("is-hot");
    expect(anchorKey("t1", "frame", pins[2].ids)).toBe("t1:frame:14381,14538");
  });

  it("运行中：没有引用钉 / 墨线 / 图例；正在细读的帧画成闪光晕的钉组 +「16:55 · 17:25」", () => {
    const html = render({
      mode: "running",
      linkEnabled: false,
      pins: [{ ids: [1], at: F1 }],
      segMarks: [{ id: 7, start: at(11, 12, 17, 46), end: at(11, 12, 19, 49) }],
      hot: [
        { id: 14381, at: F4 },
        { id: 14538, at: F5 },
      ],
      legend: { apps: [{ appId: "app.alpha", name: "Alpha" }], rest: true, gaps: true },
    });
    expect(html).toMatch(/^<div class="aim-ts" data-mode="running"/);
    expect(count(html, /class="aim-ts-pin is-hot is-live"/g)).toBe(2);
    expect(html).toContain("<span>16:55 · 17:25</span>");
    expect(html).not.toContain("aim-ts-legend");
    // 墨线只在完成 / 来源画（运行中容器不给；给了也只是墨线，没有图例项）
    expect(html).not.toContain("引用的截图");
  });
});

describe("TimeStrip · 墨线、前沿、刻度、图例", () => {
  it("墨线：宽 = max(x(end) − x(start), 3)；零长度画成 3px 一点；悬停加粗；来源模式悬停时带上方标时段", () => {
    const marks = [
      { id: 207, start: at(11, 12, 17, 46), end: at(11, 12, 19, 49) },
      { id: 375, start: at(11, 14, 14, 24), end: at(11, 14, 15, 10) },
      { id: 9, start: at(11, 13, 10), end: at(11, 13, 10) },
    ];
    const html = render({ segMarks: marks });
    const widths = [...html.matchAll(/class="aim-ts-mark"[^>]*style="left:([\d.]+)px;width:([\d.]+)px"/g)].map((m) => Number(m[2]));
    expect(widths.length).toBe(3);
    expect(widths[0]).toBeCloseTo(AXIS.x(marks[0].end) - AXIS.x(marks[0].start), 1);
    expect(widths[2]).toBe(3);
    for (const w of widths) expect(w).toBeGreaterThanOrEqual(3);
    const hot = render({ segMarks: marks, mode: "sources", hovered: { turnId: "t1", kind: "seg", ids: [375] } });
    expect(count(hot, /class="aim-ts-mark is-hot"/g)).toBe(1);
    expect(hot).toContain('class="aim-ts-pinlab is-seg"');
    expect(hot).toContain("<span>11/14 14:24–15:10</span>");
    // 完成态悬停只加粗，不写时段
    expect(render({ segMarks: marks, hovered: { turnId: "t1", kind: "seg", ids: [375] } })).not.toContain("is-seg");
  });

  it("正文裸时间悬停（time key）：带下那一段画成加粗的细条", () => {
    const html = render({ hovered: { turnId: "t1", kind: "time", ids: [], range: [at(11, 14, 14, 55), at(11, 14, 15)] } });
    expect(html).toContain('class="aim-ts-mark is-hot is-time"');
    expect(render({ hovered: { turnId: "t1", kind: "time", ids: [], range: [at(10, 1), at(10, 2)] } })).not.toContain("is-time");
  });

  it("运行中前沿：2px 竖线 +「读到 11/12 16:04」/「Read up to Nov 12 16:04」；没有前沿不画", () => {
    const front = at(11, 12, 16, 4);
    const html = render({ mode: "running", linkEnabled: false, front });
    expect(html).toContain('class="aim-ts-front"');
    expect(html).toContain('class="aim-ts-pinlab is-front"');
    expect(html).toContain("<span>读到 11/12 16:04</span>");
    expect(render({ mode: "running", linkEnabled: false, front: null })).not.toContain("aim-ts-front");
    expect(render({ front })).not.toContain("aim-ts-front");
    setLangPref("en");
    const en = render({ mode: "running", linkEnabled: false, front });
    expect(en).toContain("<span>Read up to Nov 12 16:04</span>");
    expect(en.replace(/[  ]/g, " ")).toContain('aria-label="Time range searched: Nov 9 – 17"');
  });

  it("刻度：每天最长那一截的起点；整天在斜纹块里的淡色写在斜纹块下；间距 < 34 或离右边不到 28 的丢掉", () => {
    const ticks = stripTicks(AXIS);
    expect(ticks.map((tick) => [tick.text, tick.miss])).toEqual([
      ["11/9", true],
      ["11/10", false],
      ["11/11", false],
      ["11/12", false],
      ["11/13", false],
      ["11/14", false],
      ["11/15", true],
      ["11/16", false],
      ["11/17", false],
    ]);
    expect(ticks[0].x).toBe(1);
    const day11 = AXIS.pieces.find((p) => p.kind === "run" && p.start === at(11, 11, 9, 30))!;
    expect(ticks[2].x).toBeCloseTo(day11.x, 1);
    const narrow = stripTicks(axisAt(320));
    expect(narrow.length).toBeLessThan(ticks.length);
    for (let i = 1; i < narrow.length; i += 1) expect(narrow[i].x - narrow[i - 1].x).toBeGreaterThanOrEqual(34);
    for (const tick of narrow) expect(tick.x).toBeLessThanOrEqual(320 - 28);
    const html = render();
    expect(html).toContain('class="aim-ts-tick is-miss"');
    setLangPref("en");
    expect(stripTicks(AXIS).map((tick) => tick.text)).toContain("Nov 10");
  });

  it("图例：应用色块 + 名字；有「其他」格才写其他；有斜纹块 / 钉子 / 墨线才出对应的三种标记", () => {
    const legend = { apps: [{ appId: "app.alpha", name: "Alpha" }, { appId: "app.bravo", name: "Bravo" }], rest: true, gaps: true };
    const full = render({ legend, pins: [{ ids: [1], at: F1 }], segMarks: [{ id: 7, start: F2, end: F3 }] });
    expect(full).toContain('<span class="aim-ts-sw" style="background:var(--app-app-alpha)"></span><span class="aim-ts-lgn">Alpha</span>');
    for (const text of ["其他", "没有记录", "引用的截图", "引用的动态"]) expect(full).toContain(text);
    for (const cls of ["aim-ts-sw is-rest", "aim-ts-sw is-gap", "aim-ts-sw is-pin", "aim-ts-sw is-mark"]) expect(full).toContain(cls);
    const bare = render({ legend: { ...legend, rest: false, gaps: false } });
    const legendOf = (html: string) => html.slice(html.indexOf('<div class="aim-ts-legend"'));
    expect(legendOf(bare)).toContain("Alpha");
    for (const text of ["其他", "没有记录", "引用的截图", "引用的动态"]) expect(legendOf(bare)).not.toContain(text);
    expect(bare).not.toContain("aim-ts-lg-keys");
    expect(render({ legend: null })).not.toContain("aim-ts-legend");
    setLangPref("en");
    const en = render({ legend, pins: [{ ids: [1], at: F1 }], segMarks: [{ id: 7, start: F2, end: F3 }] });
    for (const text of ["Other", "Nothing recorded", "Cited screenshots", "Cited Moments", "Last week", "This week", ">38 h</text>", "Nov 9 – 15"]) {
      expect(en.replace(/[  ]/g, " ")).toContain(text);
    }
  });
});

describe("TimeStrip · 图例量尺", () => {
  it("图例：标记的文字也包在 .aim-ts-lgn 里（窄到极限时省略号）；隐藏量尺列全部应用 +「+N」样本；还没量（静态渲染）时不出「+N」", () => {
    const legend = { apps: [{ appId: "app.alpha", name: "Alpha" }, { appId: "app.bravo", name: "Bravo" }], rest: true, gaps: true };
    const html = render({ legend, pins: [{ ids: [1], at: F1 }], segMarks: [{ id: 7, start: F2, end: F3 }] });
    for (const text of ["没有记录", "引用的截图", "引用的动态"]) expect(html).toContain(`<span class="aim-ts-lgn">${text}</span>`);
    const ruler = html.slice(html.indexOf('<span class="aim-ts-lg-ruler">'));
    expect(count(ruler, /class="aim-ts-lgm"/g)).toBe(3);
    for (const text of ["Alpha", "Bravo", "其他"]) expect(ruler).toContain(`<span class="aim-ts-lgn">${text}</span>`);
    expect(ruler).toContain('<span class="aim-ts-lgm aim-ts-lgmore">+2</span>');
    const apps = html.slice(html.indexOf('<span class="aim-ts-lg-apps">'), html.indexOf('<span class="aim-ts-lg-keys">'));
    expect(count(apps, /class="aim-ts-lg"/g)).toBe(3);
    expect(apps).not.toContain("aim-ts-lgmore");
    // 只有一项时不用量尺（放不下也只是它自己省略号）
    expect(render({ legend: { apps: [{ appId: "app.alpha", name: "Alpha" }], rest: false, gaps: false } })).not.toContain("aim-ts-lg-ruler");
  });
});

describe("TimeStrip · 占位和就绪一样高（任何语言、栏宽）", () => {
  const code = readFileSync(join(HERE, "strip.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const theme = readFileSync(join(HERE, "../../theme.css"), "utf8");
  /** 第一条只由这个选择器开头的规则的声明（容器查询块单独取） */
  const decls = (selector: string, src: string) => {
    const re = new RegExp(`(?:^|[}\\n])\\s*${selector.replace(/[.[\]()*+?^$|\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`);
    return re.exec(src)?.[1] ?? "";
  };
  const px = (block: string, prop: string) => {
    const m = new RegExp(`(?:^|[;\\s])${prop}:\\s*([\\d.]+)px\\s*;`).exec(block);
    return m ? Number(m[1]) : NaN;
  };
  const boxes = (html: string) => [...html.matchAll(/<div class="(aim-ts-(?:weeks|body|legend))"/g)].map((m) => m[1]);

  it("占位画和就绪的带同样的盒子（周标签行 / 带体 / 完成态的图例），根上不写死高度", () => {
    const legend = { apps: [{ appId: "app.alpha", name: "Alpha" }], rest: true, gaps: true };
    for (const mode of ["done", "sources", "running"] as const) {
      const placeholder = renderToStaticMarkup(<StripPlaceholder mode={mode} />);
      expect(placeholder).toContain('data-pending=""');
      expect(placeholder).not.toContain("style=");
      expect(boxes(placeholder), mode).toEqual(boxes(render({ mode, legend, linkEnabled: mode !== "running" })));
    }
    expect(boxes(renderToStaticMarkup(<StripPlaceholder mode="done" />))).toEqual(["aim-ts-weeks", "aim-ts-body", "aim-ts-legend"]);
    // 高度不在 [data-pending] 上写死（写死的数会和图例实际的行数对不上）
    expect(code).not.toMatch(/\[data-pending\][^{]*\{[^}]*height/);
  });

  it("这几个盒子的高度是固定的、和内容无关：完成 104（窄栏图例两行 124）、运行中 74、来源 102", () => {
    const sp3 = Number(/--sp-3:\s*(\d+)px/.exec(theme)?.[1]);
    expect(sp3).toBe(12);
    const root = decls(".aim-ts", code);
    expect(root).toMatch(/container:\s*aim-ts \/ inline-size;/);
    expect(root).toMatch(/overflow-x:\s*clip;/);
    const pins = px(root, "--ts-pins");
    const bandH = { done: px(root, "--ts-h"), running: px(root, "--ts-h"), sources: px(decls('.aim-ts[data-mode="sources"]', code), "--ts-h") };
    expect(bandH).toEqual({ done: 20, running: 20, sources: 48 });
    const weeks = px(decls(".aim-ts-weeks", code), "height");
    expect(decls(".aim-ts-body", code)).toMatch(/height:\s*calc\(var\(--ts-pins\) \+ var\(--ts-h\) \+ 22px\);/);
    const body = (mode: keyof typeof bandH) => pins + bandH[mode] + 22;
    // 图例：固定高、不换行、裁掉溢出；上距 --sp-3
    const legend = decls(".aim-ts-legend", code);
    expect(legend).toMatch(/margin-top:\s*var\(--sp-3\);/);
    expect(legend).toMatch(/overflow:\s*clip;/);
    expect(legend).toMatch(/white-space:\s*nowrap;/);
    expect(code).not.toMatch(/flex-wrap:\s*wrap/);
    const groups = decls(".aim-ts-lg-apps,\n.aim-ts-lg-keys", code);
    expect(px(groups, "height")).toBe(18);
    expect(groups).toMatch(/overflow:\s*clip;/);
    const oneRow = px(legend, "height");
    const narrow = /@container aim-ts \(max-width: 599\.98px\) \{([\s\S]*?)\n\}/.exec(code)?.[1] ?? "";
    const narrowLegend = decls(".aim-ts-legend", narrow);
    expect(narrowLegend).toMatch(/flex-direction:\s*column;/);
    const twoRows = px(narrowLegend, "height");
    expect(px(narrowLegend, "row-gap")).toBe(twoRows - 2 * 18);
    const total = { done: weeks + body("done") + sp3 + oneRow, doneNarrow: weeks + body("done") + sp3 + twoRows, running: weeks + body("running"), sources: weeks + body("sources") };
    expect(total).toEqual({ done: 104, doneNarrow: 124, running: 74, sources: 102 });
  });

  it("legendFit：全放得下全列；否则「前 k 项 +「+N」」放得下的最大 k；至少留 1 项；量不到（宽 0）全列", () => {
    // 微软雅黑 12px 实测的自然宽（色块 8 + 间距 5 + 名字）：Claude / Google Chrome / Electron / Codex / flowtrace，「+N」15.9
    const EN = [52.7, 103.9, 59.5, 49.2, 66];
    // 704 宽一行：英文三种标记 363.2 + 间距 14 → 应用那一格 326.8：前 3 项 +「+2」
    expect(legendFit(EN, 704 - 363.2 - 14, 12, 15.9)).toBe(3);
    // 两行（< 600）：应用独占一行
    expect(legendFit(EN, 560, 12, 15.9)).toBe(5);
    expect(legendFit(EN, 379.3, 12, 15.9)).toBe(5);
    expect(legendFit(EN, 370, 12, 15.9)).toBe(4);
    expect(legendFit(EN, 40, 12, 15.9)).toBe(1);
    expect(legendFit(EN, 0, 12, 15.9)).toBe(5);
    expect(legendFit([52.7, 0, 59.5], 80, 12, 15.9)).toBe(3);
    expect(legendFit([], 300, 12, 15.9)).toBe(0);
  });
});

describe("TimeStrip · 窄栏", () => {
  it("字宽估计宁宽勿窄（微软雅黑实测：11px「Nov 14」37.9、「11/14」30.5；12px「38 小时」41.6）", () => {
    expect(textWidth("Nov 14", 11)).toBeGreaterThanOrEqual(37.9);
    expect(textWidth("11/14", 11)).toBeGreaterThanOrEqual(30.5);
    expect(textWidth("38 小时", 12)).toBeGreaterThanOrEqual(41.6);
    expect(textWidth("38 h", 12)).toBeGreaterThanOrEqual(25);
  });

  it("英文刻度在各种栏宽下都不挨上（间距 ≥ 上一个的字宽 + 6）、不伸出右边；704 宽九天都在", () => {
    setLangPref("en");
    for (const width of [320, 360, 400, 440, 480, 519, 560, 600, 640, 704]) {
      const ticks = stripTicks(axisAt(width));
      expect(ticks.length, String(width)).toBeGreaterThan(3);
      for (let i = 1; i < ticks.length; i += 1) expect(ticks[i].x - ticks[i - 1].x, `${width} ${ticks[i].text}`).toBeGreaterThanOrEqual(textWidth(ticks[i - 1].text, 11) + 6);
      for (const tick of ticks) expect(tick.x + textWidth(tick.text, 11), `${width} ${tick.text}`).toBeLessThanOrEqual(width);
    }
    expect(stripTicks(AXIS).map((tick) => tick.text)).toEqual(["Nov 9", "Nov 10", "Nov 11", "Nov 12", "Nov 13", "Nov 14", "Nov 15", "Nov 16", "Nov 17"]);
  });

  it("斜纹块里的时长放不下就不写（悬停提示里有）：48px 写「38 小时」，缩到 28px 不写", () => {
    expect(gapTextFits("38 小时", 48)).toBe(true);
    expect(gapTextFits("38 小时", 28)).toBe(false);
    expect(gapTextFits("38 h", 32)).toBe(true);
    expect(render()).toContain(">38 小时</text>");
  });

  it("墨线夹在带里（来源模式放大后伸出两边的部分不画，不让线程视口横向滚动）；带里的不变", () => {
    expect(markSpan(100, 200, 704)).toEqual({ left: 100, w: 100 });
    expect(markSpan(100, 100, 704)).toEqual({ left: 98.5, w: 3 });
    expect(markSpan(-100, 50, 704)).toEqual({ left: 0, w: 50 });
    expect(markSpan(600, 900, 704)).toEqual({ left: 600, w: 104 });
    expect(markSpan(705, 705, 704)).toEqual({ left: 701, w: 3 });
    const html = render({ mode: "sources", view: { x0: 300, k: 4 }, segMarks: [{ id: 1, start: at(11, 10, 14), end: at(11, 14, 20) }] });
    // React 把 0 写成「left:0」（不带 px）
    const [, left, width] = /class="aim-ts-mark"[^>]*style="left:([\d.]+)(?:px)?;width:([\d.]+)px"/.exec(html) ?? [];
    expect(left).toBe("0");
    expect(Number(left)).toBeGreaterThanOrEqual(0);
    expect(Number(left) + Number(width)).toBeLessThanOrEqual(704);
  });
});

describe("TimeStrip · 小工具", () => {
  it("斜纹块时长：< 72 小时写小时，否则天", () => {
    expect(gapLabel(37.9 * 3600_000)).toBe("38 小时");
    expect(gapLabel(80 * 3600_000)).toBe("3 天");
    setLangPref("en");
    expect(gapLabel(24.6 * 3600_000)).toBe("25 h");
    expect(gapLabel(100 * 3600_000)).toBe("4 d");
  });

  it("视图夹在 k ∈ [1, 8]、x0 ∈ [0, width·(1 − 1/k)]", () => {
    expect(clampView({ x0: -5, k: 0.5 }, 704)).toEqual({ x0: 0, k: 1 });
    expect(clampView({ x0: 900, k: 20 }, 704)).toEqual({ x0: 704 * (1 - 1 / 8), k: 8 });
    expect(clampView({ x0: 100, k: 2 }, 704)).toEqual({ x0: 100, k: 2 });
  });

  it("周标签：之后的标签不越过右边；和前一个重叠时前一个只留名字", () => {
    const measure = (label: { name: string | null; range: string }, part: "name" | "full") => (part === "name" ? (label.name ? 30 : 0) : (label.name ? 30 : 0) + 70);
    expect(
      layoutWeekLabels(
        [
          { key: "a", x: 0, name: "上周", range: "11/9–11/15" },
          { key: "b", x: 650, name: "本周", range: "11/16–11/17" },
        ],
        704,
        measure,
      ),
    ).toEqual([
      { key: "a", name: "上周", range: "11/9–11/15", left: 0, showRange: true },
      { key: "b", name: "本周", range: "11/16–11/17", left: 604, showRange: true },
    ]);
    const tight = layoutWeekLabels(
      [
        { key: "a", x: 0, name: "上周", range: "11/9–11/15" },
        { key: "b", x: 60, name: "本周", range: "11/16–11/17" },
      ],
      704,
      measure,
    );
    expect(tight.map((l) => [l.key, l.showRange])).toEqual([
      ["a", false],
      ["b", true],
    ]);
    // 没有名字的标签重叠了就不出
    expect(layoutWeekLabels([{ key: "a", x: 0, name: null, range: "11/2–11/8" }, { key: "b", x: 40, name: "本周", range: "11/9" }], 704, measure).map((l) => l.key)).toEqual(["b"]);
  });
});

describe("strip.css / 词条", () => {
  const css = readFileSync(join(HERE, "strip.css"), "utf8");
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");

  it("没有 transform、没有颜色字面量（只用 token / 局部变量）、焦点只写 :focus-visible", () => {
    expect(code).not.toMatch(/transform/);
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).not.toMatch(/\brgba?\(\s*\d/);
    expect(code).not.toMatch(/:focus(?!-visible)/);
    // 暗色覆盖在 :root[data-theme="dark"] .aim-ts 里
    expect(code).toMatch(/:root\[data-theme="dark"\] \.aim-ts \{[^}]*--ts-ring: rgb\(var\(--ink\) \/ \.08\)/);
    expect(code).toMatch(/--pin/);
    expect(code).toMatch(/prefers-reduced-motion: reduce/);
  });

  it("附录 B 里 A 的类名都在源码里", () => {
    const source = ["TimeStrip.tsx", "RangeBar.tsx"].map((file) => readFileSync(join(HERE, file), "utf8")).join("\n") + css;
    for (const cls of [
      "aim-ts",
      "aim-ts-weeks",
      "aim-ts-wk",
      "aim-ts-body",
      "aim-ts-band",
      "aim-ts-pin",
      "aim-ts-pinlab",
      "aim-ts-front",
      "aim-ts-mark",
      "aim-ts-tick",
      "aim-ts-legend",
      "aim-ts-sw",
      "aip-rb",
      "is-hot",
      "is-miss",
      "data-ready",
      "data-pending",
      "data-mode",
    ]) {
      expect(source, cls).toContain(cls);
    }
  });

  it("英文：strings/strip.ts 和已有词典覆盖时间带 / 范围条用到的每个 t / tf key", async () => {
    const source = ["TimeStrip.tsx", "RangeBar.tsx"].map((file) => readFileSync(join(HERE, file), "utf8")).join("\n");
    const keys = [...source.matchAll(/\bt[f]?\(\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(5);
    const { default: STRIP_EN } = await import("./strings/strip");
    setLangPref("en");
    for (const key of keys) {
      const english = t(key);
      expect(english, key).not.toBe(key);
      expect(/[一-鿿]/.test(english), `${key} → ${english}`).toBe(false);
    }
    // 这个文件里的 key 都真的被用到（核心词典已有的不重写）
    for (const key of Object.keys(STRIP_EN)) expect(keys, key).toContain(key);
    for (const existing of ["{n} 天", "没有记录", "其他", "上周", "本周"]) expect(Object.keys(STRIP_EN)).not.toContain(existing);
  });
});
