/**
 * 正文里的时刻（TimeChip.tsx，规格 §3.4 / §5.3）：静态渲染（renderToStaticMarkup）。
 * 时刻 chip 按上下文省日期（表格行 / 议程行的 DayContext、整轮同一天 singleDay）、多帧「2 张」、确认中 / 删了、读屏标签不写「未知」；
 * 动态 chip 的图标叠放和 title；议程行同一天不重复日期、时段下的应用图标「+N」；时间带范围里的裸时间才是链接（没有时间带 → 文字；fix2 R10）；
 * 表格行的日期交给同行的 chip；英文界面的日期 / 星期写法。全部用对话 4 的形状（不带用户数据）。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
vi.stubGlobal("navigator", { language: "en-US" });
// 动态行（D 的 ai_segment_rows）：应用 id 直接放在 turn.segApps 里
vi.mock("./segmentRows", () => ({
  useSegmentRows: () => new Map(),
  useOpenSegment: () => () => {},
  segDrawerStore: { get: () => null, set() {}, subscribe: () => () => {} },
}));

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { default: ReactMarkdown } = await import("react-markdown");
const i18n = await import("../../i18n");
const { AiPageContext, createStore } = await import("./context");
const { AnswerTurnContext } = await import("./useEvidence");
const { DayContext, SegChip, TimeChip, bareRange } = await import("./TimeChip");
const { AI_MARKDOWN_COMPONENTS, answerPlugins } = await import("./AnswerMarkdown");

const at = (m: number, d: number, hh = 0, mm = 0) => new Date(2026, m - 1, d, hh, mm).getTime();
const NOW = at(11, 18, 9);

const frame = (id: number, ms: number, appId: string | null = "claude") => ({
  id,
  capturedAt: ms,
  absPath: `C:/shots/${id}.webp`,
  appId,
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
});
const FRAMES = new Map(
  [frame(14538, at(11, 14, 17, 25)), frame(14381, at(11, 14, 16, 55), "electron"), frame(2317, at(11, 10, 13, 55)), frame(2755, at(11, 10, 15, 31), "telegram"), frame(2757, at(11, 10, 15, 40), "telegram"), frame(9, at(11, 10, 9, 0), null)].map((f) => [f.id, f]),
);
const SEGS = new Map(
  [
    { id: 207, day: "2026-11-12", title: "跟进研究", startTime: at(11, 12, 17, 46), endTime: at(11, 12, 19, 49), appIds: [] },
    { id: 375, day: "2026-11-14", title: "", startTime: at(11, 14, 14, 24), endTime: at(11, 14, 15, 10), appIds: [] },
    { id: 530, day: "2026-11-14", title: "整理需求", startTime: at(11, 14, 16, 48), endTime: at(11, 14, 18, 0), appIds: [] },
    { id: 600, day: "2026-11-15", title: "", startTime: at(11, 15, 9, 0), endTime: at(11, 15, 9, 0), appIds: [] },
  ].map((s) => [s.id, s]),
);
const APPS: Record<number, string[]> = { 207: ["wechat", "qq", "chrome", "telegram", "codex", "claude"], 375: ["chrome", "claude"], 530: [] };

const page = {
  evidence: { getFrame: (id: number) => FRAMES.get(id), framesVersion: 0, collectFrames() {}, hover: createStore(null) },
  nav: { openViewer() {}, locateInTimeline() {}, openSegment() {} },
  appName: (id: string | null) => (id ? ({ claude: "Claude", electron: "ScreenMemo", telegram: "Telegram", chrome: "Chrome" } as Record<string, string>)[id] ?? id : "未知"),
  icons: { claude: "AAAA", chrome: "BBBB", wechat: "CCCC", qq: "DDDD" } as Record<string, string>,
};

const turn = (over: Record<string, unknown> = {}) => ({
  messageId: "t4",
  turnId: "t4",
  running: false,
  frames: [...FRAMES.values()],
  missingFrameIds: [],
  pendingFrameIds: [],
  segments: [...SEGS.values()],
  web: [],
  cited: true,
  allFrameIds: [...FRAMES.keys()],
  segmentById: (id: number) => SEGS.get(id),
  webById: () => undefined,
  status: (id: number) => (id === 404 ? "deleted" : id === 777 ? undefined : "ok"),
  figureIds: [],
  figureNo: () => undefined,
  figureList: [...FRAMES.values()],
  startedAt: at(11, 17, 16, 24),
  window: { start: at(11, 9), end: at(11, 17, 16, 24) },
  // 这条回答画了时间带（AI 写了 timeline-v1）：裸时间只在带的范围里链接（fix2 R10）；默认和查询窗口一样
  linkWindow: { start: at(11, 9), end: at(11, 17, 16, 24) },
  queries: [],
  singleDay: null,
  segApps: (id: number) => APPS[id] ?? [],
  linkEnabled: true,
  numbered: true,
  ...over,
});

const render = (node: any, over: Record<string, unknown> = {}, day: number | null = null) =>
  renderToStaticMarkup(
    h(AiPageContext.Provider, { value: page as never }, h(AnswerTurnContext.Provider, { value: turn(over) as never }, h(DayContext.Provider, { value: day }, node))),
  );
const md = (text: string, over: Record<string, unknown> = {}) => {
  const { remarkPlugins, rehypePlugins } = answerPlugins(true, false);
  return render(h(ReactMarkdown, { remarkPlugins: remarkPlugins as any, rehypePlugins: rehypePlugins as any, components: AI_MARKDOWN_COMPONENTS }, text), over);
};
/** 去掉标签，只看文字 */
const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");

beforeAll(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => i18n.setLangPref("zh"));

describe("时刻 chip", () => {
  it("没有上下文：写日期「11/14 17:25」；按钮 .aim-tc、12px 应用图标、读屏标签完整", () => {
    const html = render(h(TimeChip, { messageId: "t4", frameIds: [14538] }));
    expect(html).toMatch(/^<button type="button" class="aim-tc"/);
    expect(plain(html)).toBe("11/14 17:25");
    expect(html).toContain('aria-label="截图 11/14 17:25 · Claude"');
    expect(html).toContain('class="aim-appic"');
  });

  it("DayContext（这一行认定的那天）同一天 → 只写「17:25」", () => {
    expect(plain(render(h(TimeChip, { messageId: "t4", frameIds: [14538] }), {}, at(11, 14)))).toBe("17:25");
    expect(plain(render(h(TimeChip, { messageId: "t4", frameIds: [14538] }), {}, at(11, 13)))).toBe("11/14 17:25");
  });

  it("singleDay（整轮引用都在同一天）→ 只写时刻", () => {
    expect(plain(render(h(TimeChip, { messageId: "t4", frameIds: [2317] }), { singleDay: at(11, 10) }))).toBe("13:55");
  });

  it("多帧：「11/10 15:31 2 张」，读屏标签用「、」连", () => {
    const html = render(h(TimeChip, { messageId: "t4", frameIds: [2755, 2757] }));
    expect(plain(html)).toBe("11/10 15:312 张");
    expect(html).toContain('<span class="aim-tc-n">2 张</span>');
    expect(html).toContain('aria-label="截图 11/10 15:31 · Telegram、截图 11/10 15:40 · Telegram"');
  });

  it("没有应用 id：读屏「截图 {time}」、通用窗口图标，不写「未知」", () => {
    const html = render(h(TimeChip, { messageId: "t4", frameIds: [9] }));
    expect(html).toContain('aria-label="截图 11/10 09:00"');
    expect(html).toContain("aim-appic-generic");
    expect(html).not.toContain("未知");
  });

  it("确认中：只写时刻、不是按钮（.is-pending）；删了的：同高的虚线 .is-gone", () => {
    const pending = render(h(TimeChip, { messageId: "t4", frameIds: [777] }));
    expect(pending).toMatch(/^<span class="aim-tc is-pending"/);
    expect(plain(pending)).toBe("--:--");
    expect(pending).not.toContain("<button");
    const gone = render(h(TimeChip, { messageId: "t4", frameIds: [404] }));
    expect(gone).toMatch(/^<span class="aim-tc is-gone"/);
    expect(plain(gone)).toBe("截图已删除");
  });

  it("英文：「Nov 10 13:55」、多帧「2 images」", () => {
    i18n.setLangPref("en");
    expect(plain(render(h(TimeChip, { messageId: "t4", frameIds: [2317] })))).toBe("Nov 10 13:55");
    expect(plain(render(h(TimeChip, { messageId: "t4", frameIds: [2755, 2757] })))).toBe("Nov 10 15:312 images");
  });
});

describe("动态 chip", () => {
  it("前 3 个应用图标叠放（.aim-tc-stack）+ 时段；标题只进 title", () => {
    const html = render(h(SegChip, { messageId: "t4", segmentId: 207 }));
    expect(html).toMatch(/^<button type="button" class="aim-tc aim-tc-seg" title="跟进研究"/);
    expect((html.match(/class="aim-appic/g) ?? []).length).toBe(3);
    expect(html).toContain('class="aim-tc-stack"');
    expect(plain(html)).toBe("11/12 17:46–19:49");
    expect(plain(html)).not.toContain("跟进研究");
    // 同一天的上下文：只写时刻；没有标题的段 title 是「打开这段动态」
    const sameDay = render(h(SegChip, { messageId: "t4", segmentId: 375 }), {}, at(11, 14));
    expect(plain(sameDay)).toBe("14:24–15:10");
    expect(sameDay).toContain('title="打开这段动态"');
  });

  it("零长度的段只写开始时刻；查不到的段 .is-muted 只写「动态」", () => {
    expect(plain(render(h(SegChip, { messageId: "t4", segmentId: 600 })))).toBe("11/15 09:00");
    const muted = render(h(SegChip, { messageId: "t4", segmentId: 999 }));
    expect(muted).toBe('<span class="aim-tc aim-tc-seg is-muted">动态</span>');
  });
});

const CONV4 = [
  "可直接用于回答的证据：",
  "",
  "- **11/12 17:46–19:49 [seg:207]** 在 Codex 跟进。",
  "- **11/14 14:24–15:10 [seg:375]** 主要在 Chrome，14:55–15:00 间穿插查看。",
  "- **11/14 16:48–18:00 [seg:530]** 整理需求。",
  "",
  "| 应用 | 截图时点 | 今日 | 近 7 天 | 证据 |",
  "|---|---|---:|---:|---|",
  "| Claude | 11/14 17:25 | 24 分钟 | 5 小时 54 分 | [frame:14538] |",
  "| ScreenMemo | 11/14 16:55 | 31 分钟 | 4 小时 30 分 | [frame:14381] |",
  "",
  "记录覆盖 11/10 13:55:53–11/14 23:20:08；没有 11/09、11/15 动态，不等于 11/09–11/15 完整上周。上周同期 11/09 00:00–11/10 16:24 只有 16 条，首段样本 Claude [frame:2317]，最后一段 [frame:2755, 2757]。窗口外的 2025-01-02 10:00 不链接。",
].join("\n");

describe("议程行", () => {
  it("日期列 + 时段列：同一天的下一项不再写日期；时段下最多 4 个应用图标「+N」；时段是动态引用", () => {
    const html = md(CONV4);
    const dates = [...html.matchAll(/<span class="aim-ag-d">(.*?)<\/span>(?=<(?:button type="button"|span) class="aim-ag-t)/g)].map((m) => plain(m[1]));
    expect(dates).toEqual(["11/12周四", "11/14周六", ""]);
    expect(html).toContain('<li class="aim-ag">');
    const times = [...html.matchAll(/<span class="aim-ag-tm">(.*?)<\/span>/g)].map((m) => plain(m[1]));
    expect(times).toEqual(["17:46–19:49", "14:24–15:10", "16:48–18:00"]);
    expect(html).toContain('<button type="button" class="aim-ag-t" title="跟进研究"');
    expect(html).toMatch(/<span class="aim-ag-apps" aria-hidden="true">(?:<(?:img|svg)[^>]*>(?:<\/svg>)?|<svg[\s\S]*?<\/svg>){4}<span class="aim-ag-more">\+2<\/span><\/span>/);
    expect(html).toContain('<div class="aim-ag-x">');
  });

  it("议程行里的裸时间按那一行的日期认（14:55–15:00 → 11/14，在窗口里：链接）", () => {
    const html = md(CONV4);
    const links = [...html.matchAll(/<button type="button" class="aim-bt"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]);
    expect(links).toContain("14:55–15:00");
    expect(links).toContain("11/10 13:55:53–11/14 23:20:08");
    expect(links).toContain("11/09 00:00–11/10 16:24");
    // 窗口外的、纯日期的不链接
    expect(links).not.toContain("2025-01-02 10:00");
    expect(plain(html)).toContain("2025-01-02 10:00");
    expect(links.some((t) => /^11\/09$|^11\/15$|^11\/09–11\/15$/.test(t))).toBe(false);
  });

  it("没有时间带（linkWindow = null）：裸时间原样是文字；带的范围比查询窗口窄时只链接带里的；日期推断照旧按查询窗口", () => {
    const bare = md(CONV4, { linkWindow: null });
    expect(bare).not.toContain('class="aim-bt');
    expect(plain(bare)).toContain("14:55–15:00");
    expect(plain(bare)).toContain("11/09 00:00–11/10 16:24");
    const narrow = md(CONV4, { linkWindow: { start: at(11, 14), end: at(11, 15) } });
    const links = [...narrow.matchAll(/<button type="button" class="aim-bt"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]);
    // 议程行的日期（11/14）照样按查询窗口推出来：14:55–15:00 落在带里
    expect(links).toContain("14:55–15:00");
    expect(links).toContain("11/10 13:55:53–11/14 23:20:08");
    expect(links).not.toContain("11/09 00:00–11/10 16:24");
    // 表格行的日期交给同行的 chip：和链接无关，照旧
    expect([...bare.matchAll(/<button type="button" class="aim-tc"[^>]*>(.*?)<\/button>/g)].map((m) => plain(m[1]))).toEqual(["17:25", "16:55", "11/10 13:55", "11/10 15:312 张"]);
  });

  it("运行中：裸时间只画下划线（span.aim-bt.is-static），不能点", () => {
    const html = md("上周同期 11/09 00:00–11/10 16:24 只有 16 条。", { linkEnabled: false });
    expect(html).toContain('<span class="aim-bt is-static">11/09 00:00–11/10 16:24</span>');
    expect(html).not.toContain('<button type="button" class="aim-bt"');
  });

  it("表格：截图时点那一格的日期交给同行的 chip（依据列只写「17:25」「16:55」）；含引用的句子包成 .aim-sent", () => {
    const html = md(CONV4);
    const chips = [...html.matchAll(/<button type="button" class="aim-tc"[^>]*>(.*?)<\/button>/g)].map((m) => plain(m[1]));
    expect(chips).toEqual(["17:25", "16:55", "11/10 13:55", "11/10 15:312 张"]);
    expect(html).toContain('<span class="aim-sent">');
    expect(html).toContain("<colgroup>");
  });

  it("英文：议程「Nov 12 / Thu」、chip「Nov 10 13:55」", () => {
    i18n.setLangPref("en");
    const html = md(CONV4);
    const dates = [...html.matchAll(/<span class="aim-ag-d">(.*?)<\/span>(?=<(?:button type="button"|span) class="aim-ag-t)/g)].map((m) => plain(m[1]));
    expect(dates[0]).toBe("Nov 12Thu");
    expect(plain(html)).toContain("Nov 10 13:55");
  });
});

describe("裸时间：12 小时制只写了一个 AM / PM", () => {
  const ctx = { ctxDay: at(11, 14), turn: { window: { start: at(11, 9), end: at(11, 17, 16, 24) }, startedAt: at(11, 17, 16, 24), singleDay: null } };
  const hm = (r: { start: number; end: number | null } | null) =>
    r && [r.start, r.end].map((ms) => (ms == null ? null : `${new Date(ms).getDate()} ${new Date(ms).getHours()}:${String(new Date(ms).getMinutes()).padStart(2, "0")}`));

  it("bareRange：「1:05–2:10 PM」= 13:05–14:10（不是凌晨 1:05 起的 13 个小时）；「11:30–1:15 PM」「9:00–11:00 PM」「11:00–1:00 AM」", () => {
    expect(hm(bareRange({ start: "1:05", end: "2:10 PM" }, ctx))).toEqual(["14 13:05", "14 14:10"]);
    expect(hm(bareRange({ start: "11:30", end: "1:15 PM" }, ctx))).toEqual(["14 11:30", "14 13:15"]);
    expect(hm(bareRange({ start: "9:00", end: "11:00 PM" }, ctx))).toEqual(["14 21:00", "14 23:00"]);
    // 跨午夜：23:00 到第二天 01:00
    expect(hm(bareRange({ start: "11:00", end: "1:00 AM" }, ctx))).toEqual(["14 23:00", "15 1:00"]);
    expect(hm(bareRange({ start: "3:05 PM" }, ctx))).toEqual(["14 15:05", null]);
  });

  it("正文：「From 1:05–2:10 PM」整段一个链接、悬停 key 是 13:05–14:10；「3:05 PM在微信」的 PM 不丢", () => {
    i18n.setLangPref("en");
    const html = md("On Nov 14, from 1:05–2:10 PM you were in Zoom.");
    expect(html).toMatch(/<button type="button" class="aim-bt" title="[^"]+">1:05–2:10 PM<\/button>/);
    i18n.setLangPref("zh");
    const zh = md("11/14 下午 3:05 PM在微信里。");
    expect(zh).toContain(">3:05 PM</button>");
  });
});

describe("表格：小数列、英文日期首列", () => {
  it("一整列「1.5 / 2.25 / 0.75」小时是数字列：不拿它定这一行是哪天（同行的时段照常按 singleDay 链接），不追加星期", () => {
    const table = ["| 时长(小时) | 应用 | 时段 |", "|---|---|---|", "| 1.5 | Chrome | 14:55–15:30 |", "| 2.25 | Claude | 16:00–18:15 |", "| 0.75 | Codex | 19:00–19:45 |"].join("\n");
    const html = md(table, { singleDay: at(11, 14) });
    const links = [...html.matchAll(/<button type="button" class="aim-bt"[^>]*>(.*?)<\/button>/g)].map((m) => m[1]);
    expect(links).toEqual(["14:55–15:30", "16:00–18:15", "19:00–19:45"]);
    expect(html).not.toContain("aim-td-wd");
    // 小数那一列不是时间列（时段那一列才是）
    expect(html).toContain('<td data-first="1">1.5</td>');
    expect(html).not.toMatch(/<td data-first="1" data-time/);
  });

  it("小数不在首列、首列是应用：小数列不是时间列（右对齐的数字列），同行时段照常链接", () => {
    const table = ["| 应用 | 时长(小时) | 时段 |", "|---|---|---|", "| Chrome | 1.5 | 14:55–15:30 |", "| Claude | 2.25 | 16:00–18:15 |", "| Codex | 0.75 | 19:00–19:45 |"].join("\n");
    const html = md(table, { singleDay: at(11, 14) });
    expect([...html.matchAll(/<button type="button" class="aim-bt"[^>]*>(.*?)<\/button>/g)].map((m) => m[1])).toEqual(["14:55–15:30", "16:00–18:15", "19:00–19:45"]);
    expect(html).toContain('<td data-num="1">1.5</td>');
  });

  it("首列是英文月份的纯日期：追加星期「Sat」；已经写了星期的（「Thu, Nov 12」「11/14 周六」）不再追加", () => {
    i18n.setLangPref("en");
    const html = md(["| Date | Time |", "|---|---|", "| Nov 14 | 3 h |", "| Thu, Nov 12 | 2 h |"].join("\n"));
    const wd = [...html.matchAll(/<small class="aim-td-wd">(.*?)<\/small>/g)].map((m) => m[1]);
    expect(wd).toEqual(["Sat"]);
    i18n.setLangPref("zh");
    const zh = md(["| 日期 | 时长 |", "|---|---|", "| 11/14 周六 | 3 小时 |", "| 11/12 | 2 小时 |"].join("\n"));
    expect([...zh.matchAll(/<small class="aim-td-wd">(.*?)<\/small>/g)].map((m) => m[1])).toEqual(["周四"]);
  });
});
