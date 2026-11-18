/**
 * D03 来源（SourcesSection / TurnAnchor / 页脚「来源 ›」）的静态结构（renderToStaticMarkup）：
 * Day One 行（星期 / 起止 / 标题 / 摘要 / 日期 · 时长 · 应用图标 / 代表帧 + 帧数）、零长度的动态不写结束和时长、
 * 守卫不过时的标题文案、代表帧不能显示时留空框、截图网格按拍摄时间排（查看器用同一份列表，见 sourcesSection.runtime.test）、
 * 说明行按 {link} 拆开 / cited=false 换一句、单数（「1 帧」「1 张截图已删除或不显示」）、
 * 页脚按钮「来源 5 张截图 · 4 段动态 ›」；来源的落点（fix2）：AI 放了时间带（timeline-v1）时在 .aim-tlb 里 来源头 → 带 → 列表，
 * 没有时间带时在 .aim-anchor 里 来源头 → 列表（没有带、没有滚轮提示），没展开时都不渲染；
 * 英文（--lang=en）的日期 / 星期写法，和这些文件里每个 t / tf 的 key 都有英文。
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

/** TurnAnchor 读的消息状态（assistant-ui 的 useAuiState 换成读这个对象） */
const aui = vi.hoisted(() => ({ state: { message: { id: "m1", status: { type: "complete" } }, optional: { message: null as any } } as any }));
vi.mock("@assistant-ui/react", async (orig) => ({ ...(await orig<any>()), useAuiState: (selector: (s: any) => unknown) => selector(aui.state) }));
/** 时间带（A）：换成带标记的假组件，断言位置和 mode */
const strip = vi.hoisted(() => ({ model: null as any }));
vi.mock("./useTurnStrip", async (orig) => ({ ...(await orig<any>()), useTurnStrip: () => strip.model }));
vi.mock("./TimeStrip", async () => {
  const { createElement } = await import("react");
  return {
    // data-clickable：TurnAnchor 给了完成态点带的动作（onOpenSources）
    TurnTimeStrip: ({ mode, onOpenSources }: { mode: string; onOpenSources?: () => void }) =>
      createElement("div", { "data-fake": "strip", "data-mode": mode, "data-clickable": onOpenSources ? "" : undefined }),
    TimeStrip: () => null,
  };
});
/** 这一轮的证据：TurnAnchor 里的来源头 / 列表读它 */
const evidence = vi.hoisted(() => ({ turn: null as any }));
vi.mock("./useEvidence", async (orig) => ({ ...(await orig<any>()), useTurnEvidence: () => evidence.turn }));

const { createElement: h, Fragment } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const i18n = await import("../../i18n");
const { AiPageContext, createStore } = await import("./context");
const { SegSourceRow, SourcesBody, SourcesHead, SourcesNote, ShotSource, segDuration } = await import("./SourcesSection");
const { AnswerFooter, SourcesButton, isTurnBusy, setSourcesPresent, sourceStripStore, setSourceStripOpen, sourcesLabel, sourcesPresentStore } = await import("./AnswerFooter");
const { TurnAnchor } = await import("./TurnAnchor");
const { TimelineBlock } = await import("./TimelineBlock");
const { registerStripMount, stripMountStore } = await import("./useTurnStrip");
const { AnswerTurnContext } = await import("./useEvidence");

const T = (d: number, h0: number, m: number) => new Date(2026, 10, d, h0, m).getTime();
const frame = (id: number, at: number, appId: string | null = "Code.exe") => ({ id, capturedAt: at, absPath: `C:/s/${id}.webp`, appId, ocrText: null, deviceId: "d1", starred: false, note: null, ocrRegions: null, fileSize: 1, windowTitle: null }) as any;
const seg = (id: number, start: number, end: number, extra: Record<string, unknown> = {}) => ({ id, day: "2026-11-12", title: `标题 ${id}`, startTime: start, endTime: end, appIds: [], ...extra }) as any;

function page(extra: Record<string, unknown> = {}) {
  const frames = new Map<number, any>();
  return {
    nav: { openSegment: vi.fn(), openViewer: vi.fn(), locateInTimeline: vi.fn() },
    icons: { "Code.exe": "iVBORw0KGgo=" },
    appName: (id: string | null) => (id ? id.replace(/\.exe$/i, "") : "未知"),
    requestIcons: () => {},
    layout: { asideOpen: false, openAside: vi.fn(), requestFocusSources: vi.fn() },
    evidence: { hover: createStore(null), getFrame: (id: number) => frames.get(id), framesVersion: 0, collectFrames: () => {} },
    ...extra,
  } as any;
}
const render = (node: any, value = page()) => renderToStaticMarkup(h(AiPageContext.Provider, { value }, node));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

function turn(extra: Record<string, unknown> = {}) {
  const frames = [frame(14538, T(14, 17, 25)), frame(14381, T(14, 16, 55), null), frame(2317, T(10, 13, 55))];
  return {
    turnId: "m1",
    messageId: "m1",
    running: false,
    cited: true,
    frames,
    figureList: [frames[0], frames[1], frames[2]],
    pendingFrameIds: [99],
    missingFrameIds: [],
    segments: [seg(207, T(12, 17, 46), T(12, 19, 49), { blurb: "反复检查设置。" }), seg(357, T(13, 13, 19), T(13, 13, 19))],
    web: [],
    highlight: undefined,
    ...extra,
  } as any;
}

afterEach(() => {
  i18n.setLangPref("zh");
  strip.model = null;
  setSourceStripOpen("m1", false);
  setSourcesPresent("m1", false);
});

describe("Day One 行", () => {
  it("日期块（星期 / 开始 / 结束）、标题（title = 完整标题）、摘要、日期 · 时长 · 应用图标、代表帧 +「N 帧」", () => {
    const lite = { id: 207, rootId: 207, startTime: T(12, 17, 46), endTime: T(12, 19, 49), apps: ["Code.exe", "a.exe", "b.exe", "c.exe", "d.exe", "e.exe", "f.exe"], frameCount: 1294, thumbId: 7 };
    const html = render(
      h(SegSourceRow, { turnId: "m1", segment: seg(207, T(12, 17, 46), T(12, 19, 49), { blurb: "反复检查设置。" }), lite, thumb: frame(7, T(12, 18, 0)), linkEnabled: true, onOpen: () => {} }),
    );
    expect(html).toMatch(/^<button type="button" class="aim-src-seg" data-seg="207"/);
    expect(html).toContain('<span class="aim-src-seg-d"><span class="aim-src-seg-wd">周四</span><span class="aim-src-seg-a">17:46</span><span class="aim-src-seg-b">19:49</span></span>');
    expect(html).toContain('<span class="aim-src-seg-t" title="标题 207">标题 207</span>');
    expect(html).toContain('<span class="aim-src-seg-s">反复检查设置。</span>');
    const meta = /<span class="aim-src-seg-m">([\s\S]*?)<\/span><\/span><span class="aim-src-seg-r">/.exec(html)?.[1] ?? "";
    expect(text(meta)).toBe("11/12 · 2 小时 3 分 +2");
    // 最多 5 个 12px 图标，多的写 +N；有图标的用 <img>，没有的是通用窗口图标（不写首字母）
    expect((meta.match(/class="aim-src-seg-app"/g) ?? []).length).toBe(5);
    expect(meta).toContain('<span class="aim-src-more">+2</span>');
    expect(html).toContain('<span class="aim-src-seg-th"><img');
    expect(html).toMatch(/class="frame-thumbnail aim-src-seg-img ai-shot"/);
    expect(html).toContain('<span class="aim-src-seg-n">1,294 帧</span>');
  });

  it("零长度的动态（只知道开始时刻）：不写结束、不写时长；ai_segment_rows 有真实起止时用它", () => {
    const zero = seg(357, T(13, 13, 19), T(13, 13, 19));
    const html = render(h(SegSourceRow, { turnId: "m1", segment: zero, linkEnabled: true, onOpen: () => {} }));
    expect(html).not.toContain("aim-src-seg-b");
    expect(text(/<span class="aim-src-seg-m">([\s\S]*?)<\/span><\/span>/.exec(html)?.[1] ?? "")).toBe("11/13");
    const lite = { id: 357, rootId: 357, startTime: T(13, 13, 19), endTime: T(13, 14, 3), apps: [], frameCount: 0, thumbId: null };
    const withLite = render(h(SegSourceRow, { turnId: "m1", segment: zero, lite, linkEnabled: true, onOpen: () => {} }));
    expect(withLite).toContain('<span class="aim-src-seg-b">14:03</span>');
    expect(text(withLite)).toContain("44 分钟");
    // 帧数 0 / 还没回来：不写「0 帧」
    expect(withLite).not.toContain("aim-src-seg-n");
  });

  it("守卫不过（标题不显示）：写「这段动态的标题不显示」，也不出摘要；代表帧不能显示：留同尺寸的空框", () => {
    const html = render(h(SegSourceRow, { turnId: "m1", segment: seg(1, T(12, 9, 0), T(12, 9, 30), { title: "", blurb: "不该出现" }), linkEnabled: true, onOpen: () => {} }));
    expect(html).toContain('<span class="aim-src-seg-none">这段动态的标题不显示</span>');
    expect(html).not.toContain('class="aim-src-seg-t"');
    expect(html).not.toContain("不该出现");
    expect(html).toContain('<span class="aim-src-seg-th"></span>');
  });

  it("短标题（动态抽屉头部那个）：放行时替换工具结果的长标题，title 也是它；还在问时留同高的空行（摘要照写）；问不到用长标题；守卫不过时不用", () => {
    const long = seg(207, T(12, 17, 46), T(12, 19, 49), { title: "主要跟进 AI 逆向防护研究与桌面应用开发，反复检查 ScreenMemo、流迹 FlowTrace 的设置和运行状态", blurb: "查看微信。" });
    const props = { turnId: "m1", segment: long, linkEnabled: true, onOpen: () => {} };
    const short = render(h(SegSourceRow, { ...props, shortTitle: "主要跟进 AI 逆向防护研究与桌面应用开发" }));
    expect(short).toContain('<span class="aim-src-seg-t" title="主要跟进 AI 逆向防护研究与桌面应用开发">主要跟进 AI 逆向防护研究与桌面应用开发</span>');
    expect(short).not.toContain("反复检查");
    expect(short).toContain('<span class="aim-src-seg-s">查看微信。</span>');
    // 还在问：空行（不先写长标题再换），不带 title=；摘要照写
    const pending = render(h(SegSourceRow, { ...props, titlePending: true }));
    expect(pending).toContain('<span class="aim-src-seg-t is-pending" aria-hidden="true"> </span>');
    expect(pending).not.toContain("反复检查");
    expect(pending).toContain('<span class="aim-src-seg-s">查看微信。</span>');
    // 问不到（""）/ 没问：长标题
    for (const shortTitle of ["", undefined]) expect(render(h(SegSourceRow, { ...props, shortTitle }))).toContain(`title="${long.title}"`);
    // 守卫不过：不管短标题，写「不显示」
    const blocked = render(h(SegSourceRow, { ...props, segment: { ...long, title: "" }, shortTitle: "短标题", titlePending: true }));
    expect(blocked).toContain('<span class="aim-src-seg-none">这段动态的标题不显示</span>');
    expect(blocked).not.toContain("短标题");
    expect(blocked).not.toContain("is-pending");
  });

  it("来源列表：短标题还没问到时，放行的行留空行，标题不显示的行照写「不显示」", () => {
    const html = render(h(SourcesBody, { turn: turn({ segments: [seg(207, T(12, 17, 46), T(12, 19, 49)), seg(9, T(12, 20, 0), T(12, 20, 30), { title: "" })] }), elapsedMs: 1, onOpenProcess: () => {} }));
    expect((html.match(/aim-src-seg-t is-pending/g) ?? []).length).toBe(1);
    expect(html).not.toContain("标题 207");
    expect(html).toContain("这段动态的标题不显示");
  });

  it("时长：分钟 / 小时 分 / 整小时（不到 1 分钟按 1 分钟）", () => {
    expect(segDuration(20_000)).toBe("1 分钟");
    expect(segDuration(44 * 60_000)).toBe("44 分钟");
    expect(segDuration(123 * 60_000)).toBe("2 小时 3 分");
    expect(segDuration(120 * 60_000)).toBe("2 小时");
  });
});

describe("单数", () => {
  it("「1 帧」「1 张截图已删除或不显示」：英文是单数（1 frame / 1 screenshot …），不是「1 frames」「1 screenshots」", () => {
    i18n.setLangPref("en");
    const lite = { id: 207, rootId: 207, startTime: T(12, 17, 46), endTime: T(12, 19, 49), apps: [], frameCount: 1, thumbId: null };
    const one = render(h(SegSourceRow, { turnId: "m1", segment: seg(207, T(12, 17, 46), T(12, 19, 49), { title: "Design" }), lite, linkEnabled: true, onOpen: () => {} }));
    expect(one).toContain('<span class="aim-src-seg-n">1 frame</span>');
    const gone = render(h(SourcesBody, { turn: turn({ missingFrameIds: [5], pendingFrameIds: [] }), elapsedMs: 1, onOpenProcess: () => {} }));
    expect(gone).toContain('<p class="aim-src-gone">1 screenshot deleted or not shown</p>');
    const two = render(h(SourcesBody, { turn: turn({ missingFrameIds: [5, 6], pendingFrameIds: [] }), elapsedMs: 1, onOpenProcess: () => {} }));
    expect(two).toContain('<p class="aim-src-gone">2 screenshots deleted or not shown</p>');
  });

  it("说明行的「用时」和过程行同一个写法：不到 1 秒也写「用时 1 秒」", () => {
    const html = renderToStaticMarkup(h(SourcesNote, { cited: true, elapsedMs: 600, onOpenProcess: () => {} }));
    expect(html).toContain(">用时 1 秒</button>");
  });
});

describe("截图网格", () => {
  it("按拍摄时间从早到晚（不是 figureList 的引用顺序）；图注是 12px 图标 + 弱化日期 + 时刻；没有 appId 的帧只写「截图 {time}」；确认中的放占位", () => {
    // figureList（引用顺序）是 17:25、16:55、13:55：网格按时间排成 13:55、16:55、17:25；确认中的仍在最后
    const html = render(h(SourcesBody, { turn: turn(), elapsedMs: 191_000, onOpenProcess: () => {} }));
    const ids = [...html.matchAll(/data-frame="(\d+)"/g)].map((m) => Number(m[1]));
    expect(ids).toEqual([2317, 14381, 14538]);
    expect(html.lastIndexOf("data-frame=")).toBeLessThan(html.indexOf("aim-src-shot is-pending"));
    // 同一时刻的按 id
    const same = T(14, 17, 25);
    const tie = render(h(SourcesBody, { turn: turn({ figureList: [frame(30, same), frame(20, same), frame(25, same - 1)], pendingFrameIds: [] }), elapsedMs: 1, onOpenProcess: () => {} }));
    expect([...tie.matchAll(/data-frame="(\d+)"/g)].map((m) => Number(m[1]))).toEqual([25, 20, 30]);
    expect(html).toContain('aria-label="截图 11/14 17:25 · Code"');
    expect(html).toContain('aria-label="截图 11/14 16:55"');
    expect(html).not.toContain("未知");
    expect(html).toMatch(/<span class="aim-src-cap" aria-hidden="true"><img class="aim-appic"[^>]*><span class="aim-src-d">11\/14<\/span><span class="aim-src-time">17:25<\/span><\/span>/);
    expect(html).toContain('<div class="aim-src-shot is-pending" aria-hidden="true">');
    // 组头：动态 2、截图 4（能显示的 3 + 确认中 1）；动态在截图前面
    expect(text(html)).toMatch(/^动态 2 .*截图 4 /);
    expect(html.indexOf("aim-src-segs")).toBeLessThan(html.indexOf("aim-src-shots"));
  });
});

describe("很多条（正文没引用、列的是工具用到的）", () => {
  it("动态先列 8 段、截图先列 10 张，多的点「显示全部」", () => {
    const segments = Array.from({ length: 12 }, (_, i) => seg(500 + i, T(12, 9, i), T(12, 9, i + 1)));
    const frames = Array.from({ length: 13 }, (_, i) => frame(900 + i, T(12, 10, i)));
    const html = render(h(SourcesBody, { turn: turn({ cited: false, segments, frames, figureList: [], pendingFrameIds: [] }), elapsedMs: 1000, onOpenProcess: () => {} }));
    expect((html.match(/class="aim-src-seg"/g) ?? []).length).toBe(8);
    expect((html.match(/data-frame="/g) ?? []).length).toBe(10);
    expect(html).toContain(">显示全部 12 条</button>");
    expect(html).toContain(">显示全部 13 张</button>");
    // 少的时候不出按钮
    expect(render(h(SourcesBody, { turn: turn(), elapsedMs: 1000, onOpenProcess: () => {} }))).not.toContain("aim-src-all");
  });
});

describe("说明行", () => {
  it("cited：整句按 {link} 拆开，中间是「用时 3 分 11 秒」的文字按钮；cited=false 换一句、没有按钮", () => {
    const html = renderToStaticMarkup(h(SourcesNote, { cited: true, elapsedMs: 191_000, onOpenProcess: () => {} }));
    expect(html).toBe('<p class="aim-src-note">这里只列回答里引用的；查过的全部内容在 <button type="button" class="aim-bt">用时 3 分 11 秒</button> 里。</p>');
    const none = renderToStaticMarkup(h(SourcesNote, { cited: false, elapsedMs: 191_000, onOpenProcess: () => {} }));
    expect(none).toBe('<p class="aim-src-note">回答没有直接引用；这里列的是查过的内容。</p>');
    i18n.setLangPref("en");
    const en = renderToStaticMarkup(h(SourcesNote, { cited: true, elapsedMs: 191_000, onOpenProcess: () => {} }));
    expect(text(en)).toMatch(/^Only what the answer cites is listed here\. Everything that was checked is under .+\.$/);
    expect(en).toContain('class="aim-bt"');
    expect(en).not.toMatch(/[一-鿿]/);
  });
});

describe("来源头与页脚按钮", () => {
  it("来源头：「来源」+ 计数 + 滚轮提示（只在有时间带时）+ 收起", () => {
    const html = render(h(SourcesHead, { label: "5 张截图 · 4 段动态", hint: true, onClose: () => {} }));
    expect(html).toContain('<h3 class="aim-src-h-t" tabindex="-1">来源</h3><span class="aim-src-h-n">5 张截图 · 4 段动态</span><span class="aim-src-hint">滚轮缩放 · 拖动平移</span>');
    expect(html).toContain('aria-label="收起来源"');
    expect(html).toContain("lucide-chevron-up");
    expect(render(h(SourcesHead, { label: "1 段动态", hint: false, onClose: () => {} }))).not.toContain("aim-src-hint");
  });

  it("页脚：「来源 <b>5 张截图 · 4 段动态</b>」+ ChevronRight，没有 Layers 图标；展开着时 ChevronUp", () => {
    const label = sourcesLabel({ frames: 5, segments: 4, web: 0 });
    const html = renderToStaticMarkup(h(SourcesButton, { label, expanded: false, asideOpen: false, onClick: () => {} }));
    expect(html).toContain('<span class="aim-q-text">来源 <b>5 张截图 · 4 段动态</b></span>');
    expect(html).toContain("lucide-chevron-right");
    expect(html).not.toContain("lucide-layers");
    expect(html).toContain('aria-expanded="false"');
    expect(text(html)).toBe("来源 5 张截图 · 4 段动态");
    const open = renderToStaticMarkup(h(SourcesButton, { label, expanded: true, asideOpen: false, onClick: () => {} }));
    expect(open).toContain("lucide-chevron-up");
    expect(open).toContain('class="aim-q is-on"');
    // 右栏开着：去右栏（不是开合），不带 aria-expanded
    expect(renderToStaticMarkup(h(SourcesButton, { label, expanded: false, asideOpen: true, onClick: () => {} }))).not.toContain("aria-expanded");
    i18n.setLangPref("en");
    expect(text(renderToStaticMarkup(h(SourcesButton, { label: sourcesLabel({ frames: 5, segments: 4, web: 0 }), expanded: false, asideOpen: false, onClick: () => {} })))).toBe(
      "Sources 5 screenshots · 4 Moments",
    );
  });
});

describe("来源的位置：TurnAnchor（没有时间带时）/ TimelineBlock（AI 放的时间带里）", () => {
  const BODY = '{"start":"2026-11-09","end":"2026-11-15"}';
  const KEY = BODY.replace(/\s+/g, "");
  /** 时间带模型：block = 正文里的 timeline-v1 块（null = 没有）；axis / pending 决定画没画 */
  const model = (opts: { axis?: unknown; pending?: boolean; block?: unknown; running?: boolean } = {}) => ({
    turnId: "m1",
    running: opts.running ?? false,
    startedAt: null,
    timeline: { window: null, frameTimes: new Map() },
    block: opts.block === undefined ? { key: KEY, open: false, range: null } : opts.block,
    window: { start: 0, end: 1 },
    coverage: null,
    axis: opts.axis ?? null,
    pending: opts.pending ?? false,
    activate() {},
    setWidth() {},
  });
  /** TimelineBlock 在正文（numbered）里 */
  const block = (props: { code?: string; open?: boolean; nth?: number } = {}, numbered = true) =>
    h(AnswerTurnContext.Provider, { value: { numbered } as any }, h(TimelineBlock, { code: props.code ?? `\n${BODY}\n`, open: props.open ?? false, nth: props.nth ?? 0 }));

  it("没有来源展开：TurnAnchor 不渲染（时间带不再自动摆在正文上方，有没有时间带都一样）", () => {
    evidence.turn = turn();
    expect(render(h(TurnAnchor))).toBe("");
    for (const m of [model({ axis: { width: 704 } }), model({ pending: true }), model({ block: null })]) {
      strip.model = m;
      expect(render(h(TurnAnchor))).toBe("");
    }
  });

  it("没有时间带时来源在 .aim-anchor 展开：来源头 → 列表，没有带、没有滚轮提示；右栏开着时不在这里展开", () => {
    evidence.turn = turn();
    setSourceStripOpen("m1", true);
    expect(sourceStripStore.get().m1).toBe(true);
    for (const m of [null, model({ block: null }), model({ axis: null, pending: false })]) {
      strip.model = m;
      const html = render(h(TurnAnchor));
      expect(html).toMatch(/^<div class="aim-anchor" data-mode="sources" role="region" aria-label="本回答的来源">/);
      expect(html.indexOf('class="aim-src"')).toBeGreaterThan(html.indexOf('class="aim-src-h"'));
      expect(html).not.toContain("data-fake");
      expect(html).not.toContain("aim-src-hint");
      expect(html).toContain('<span class="aim-src-h-n">4 张截图 · 2 段动态</span>');
    }
    strip.model = null;
    expect(render(h(TurnAnchor), page({ layout: { asideOpen: true } }))).toBe("");
  });

  it("时间带画出来了（或在占位）：来源头 + 48px 带 + 列表都在 .aim-tlb 里原地展开，TurnAnchor 不渲染", () => {
    evidence.turn = turn();
    setSourceStripOpen("m1", true);
    for (const m of [model({ axis: { width: 704 } }), model({ pending: true })]) {
      strip.model = m;
      // TurnAnchor 看的是 TimelineBlock 真的挂上了没有（stripMountStore），不是模型：模型说有带、正文里却没画出来时来源照样在这里
      expect(render(h(TurnAnchor))).toContain('class="aim-anchor"');
      const off = registerStripMount("m1");
      expect(render(h(TurnAnchor))).toBe("");
      off();
      off();
      expect(stripMountStore.get().m1).toBeUndefined();
      const html = render(block());
      expect(html).toMatch(/^<div class="aim-tlb" data-mode="sources" role="region" aria-label="本回答的来源">/);
      const head = html.indexOf('class="aim-src-h"');
      const band = html.indexOf('data-fake="strip"');
      const body = html.indexOf('class="aim-src"');
      expect(head).toBeGreaterThan(0);
      expect(band).toBeGreaterThan(head);
      expect(body).toBeGreaterThan(band);
      expect(html).toContain('data-fake="strip" data-mode="sources"');
    }
    // 有轴：来源头写「滚轮缩放 · 拖动平移」
    strip.model = model({ axis: { width: 704 } });
    expect(render(block())).toContain("滚轮缩放 · 拖动平移");
    // 右栏开着：块里只有带（完成态）
    expect(render(block(), page({ layout: { asideOpen: true } }))).toBe('<div class="aim-tlb" data-mode="done"><div data-fake="strip" data-mode="done"></div></div>');
  });

  it("TimelineBlock：只画这条回答第一个块（nth = 0、原文对得上）、只在正文里；没有块 / 块没画出来 → 什么都不画（不露 JSON）", () => {
    evidence.turn = turn();
    strip.model = model({ axis: { width: 704 } });
    expect(render(block())).toBe('<div class="aim-tlb" data-mode="done"><div data-fake="strip" data-mode="done"></div></div>');
    // 缩进 / 换行不同照样对得上
    expect(render(block({ code: `  {"start": "2026-11-09",\n   "end": "2026-11-15"}` }))).toContain('class="aim-tlb"');
    expect(render(block({ nth: 1 }))).toBe("");
    expect(render(block({ code: '{"start":"2026-10-01"}' }))).toBe("");
    expect(render(block({}, false))).toBe("");
    strip.model = model({ block: null, axis: { width: 704 } });
    expect(render(block())).toBe("");
    strip.model = model({ axis: null, pending: false });
    expect(render(block())).toBe("");
    strip.model = null;
    expect(render(block())).toBe("");
  });

  it("流式中围栏没闭合：同尺寸骨架（带的占位），aria-busy +「正在画时间带…」", () => {
    evidence.turn = turn({ running: true });
    strip.model = model({ block: { key: "open", open: true, range: null }, pending: true, running: true });
    aui.state = { message: { id: "m1", status: { type: "running" } }, optional: { message: null } };
    const html = render(block({ code: '{"start":"2026', open: true }));
    aui.state = { message: { id: "m1", status: { type: "complete" } }, optional: { message: null } };
    expect(html).toBe('<div class="aim-tlb" data-mode="done" role="group" aria-label="正在画时间带…" aria-busy="true"><div data-fake="strip" data-mode="done"></div></div>');
  });

  it("完成态点带 = 页脚「来源 ›」：这一轮有来源（页脚发布的 sourcesPresentStore）才可点；正文还在流时不可点、不展开", () => {
    evidence.turn = turn();
    strip.model = model({ axis: { width: 704 } });
    expect(sourcesPresentStore.get().m1).toBeUndefined();
    expect(render(block())).toBe('<div class="aim-tlb" data-mode="done"><div data-fake="strip" data-mode="done"></div></div>');
    setSourcesPresent("m1", true);
    expect(render(block())).toBe('<div class="aim-tlb" data-mode="done"><div data-fake="strip" data-mode="done" data-clickable=""></div></div>');
    strip.model = model({ axis: { width: 704 }, running: true });
    setSourceStripOpen("m1", true);
    expect(render(block())).toBe('<div class="aim-tlb" data-mode="done"><div data-fake="strip" data-mode="done"></div></div>');
  });

  it("页脚：等确认（requires-action）时不出「来源 ›」（按了也展不开）；跑完了才出", () => {
    evidence.turn = turn();
    const footer = (type: string) => {
      aui.state = { message: { id: "m1", status: { type } }, optional: { message: { id: "m1", status: { type }, isLast: false } } };
      try {
        return render(h(AnswerFooter));
      } finally {
        aui.state = { message: { id: "m1", status: { type: "complete" } }, optional: { message: null } };
      }
    };
    expect(footer("requires-action")).not.toContain('class="aim-q');
    expect(footer("complete")).toContain('class="aim-q"');
  });

  it("等确认（requires-action）和运行中一样：来源不展开（isTurnBusy），两个落点都不渲染来源", () => {
    expect(isTurnBusy("running")).toBe(true);
    expect(isTurnBusy("requires-action")).toBe(true);
    expect(isTurnBusy("complete")).toBe(false);
    evidence.turn = turn();
    setSourceStripOpen("m1", true);
    for (const type of ["requires-action", "running"]) {
      aui.state = { message: { id: "m1", status: { type } }, optional: { message: null } };
      strip.model = null;
      const anchor = render(h(TurnAnchor));
      strip.model = model({ axis: { width: 704 }, running: true });
      const inBlock = render(block());
      aui.state = { message: { id: "m1", status: { type: "complete" } }, optional: { message: null } };
      expect(anchor, type).toBe("");
      expect(inBlock, type).not.toContain("aim-src-h");
    }
  });
});

describe("英文", () => {
  it("Day One 行：星期 / 日期用英文写法（Thu、Nov 12），时长和帧数是英文", () => {
    i18n.setLangPref("en");
    const lite = { id: 207, rootId: 207, startTime: T(12, 17, 46), endTime: T(12, 19, 49), apps: [], frameCount: 294, thumbId: null };
    const html = render(h(SegSourceRow, { turnId: "m1", segment: seg(207, T(12, 17, 46), T(12, 19, 49), { title: "Design review" }), lite, linkEnabled: true, onOpen: () => {} }));
    expect(html).toContain('<span class="aim-src-seg-wd">Thu</span>');
    expect(text(html)).toContain("Nov 12 · 2 h 3 min");
    expect(html).toContain("294 frames");
    const shot = render(h(ShotSource, { turnId: "m1", frame: frame(1, T(10, 13, 55)), linkEnabled: true, onOpen: () => {} }));
    expect(shot).toContain('<span class="aim-src-d">Nov 10</span>');
    expect(text(html + shot)).not.toMatch(/[一-鿿]/);
    const body = render(h(Fragment, null, h(SourcesHead, { label: "x", hint: true, onClose: () => {} })));
    expect(text(body)).toBe("Sources x Scroll to zoom · Drag to pan");
  });

  it("D 的文件里每个 t / tf 的中文 key 都有英文（核心 / 各模块词典里已有的也算）", () => {
    i18n.setLangPref("en");
    const files = ["./SourcesSection.tsx", "./TurnAnchor.tsx", "./TimelineBlock.tsx", "./SegmentDrawerHost.tsx", "./AnswerFooter.tsx"];
    const keys = new Set<string>();
    for (const f of files) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      for (const m of src.matchAll(/\bt[f]?\(\s*"([^"]*[一-鿿][^"]*)"/g)) keys.add(m[1]);
    }
    expect(keys.size).toBeGreaterThan(15);
    for (const k of keys) {
      const en = i18n.t(k);
      expect(en, k).not.toBe(k);
      expect(en, k).not.toMatch(/[一-鿿]/);
    }
  });
});
