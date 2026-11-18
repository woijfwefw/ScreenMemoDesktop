/**
 * 「看交给 AI 的内容」（GivenPanel.tsx 的入口和面板，每一行的内容是 StepContext.tsx 的 RowContext）的静态渲染（node 环境，renderToStaticMarkup）：
 * 按现在的守卫再过一遍才显示（截图、动态文字）；还没结论的只占一行；不再显示的只写个数字；长文字先折起来；
 * 隐私模式下敏感的截图文字先遮住。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([
  ["sm_lang", "zh"],
  ["sm_media_protection", JSON.stringify({ privacyMode: true, nsfwProtection: false, dimScreenshotsInDark: true })],
]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

// 静态渲染里 useSyncExternalStore 用 getServerSnapshot：useT 直接给 t；媒体保护设置读这里的开关（服务端快照总是默认值）
vi.mock("../../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../i18n")>();
  return { ...actual, useT: () => actual.t };
});
const protection = vi.hoisted(() => ({ dimScreenshotsInDark: true, nsfwProtection: false, privacyMode: false }));
vi.mock("../../mediaPrivacy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../mediaPrivacy")>();
  return { ...actual, useMediaProtection: () => protection };
});
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { RowContext } = await import("./StepContext");
const { GivenEntry, GivenPanel } = await import("./GivenPanel");
const { buildTurnModel } = await import("./toolPresenter");
const { checkSig, frameStatusStore, requestSegChecks, segCheckStore, segTitleStore } = await import("./useEvidence");

type FrameRow = import("../../types").FrameRow;
type AiPageValue = import("./context").AiPageValue;

const T0 = new Date(2026, 10, 16, 13, 0).getTime();
const row = (id: number, ocrText: string | null = null): FrameRow => ({
  id,
  capturedAt: T0 + id * 60_000,
  absPath: `/f/${id}.jpg`,
  appId: "chrome.exe",
  ocrText,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
});

const cache = new Map<number, FrameRow>();
const page = {
  evidence: { getFrame: (id: number) => cache.get(id), collectFrames: () => {}, framesVersion: 0 },
  appName: (id: string | null) => id ?? "?",
  nav: { openViewer: vi.fn(), openSegment: vi.fn() },
} as unknown as AiPageValue;

const part = (name: string, output: unknown, input: unknown = {}) => ({ type: `tool-${name}`, toolCallId: `call-${name}`, state: "output-available", input, output });
type ProcessRow = import("./toolPresenter").ProcessRow;
/** 一组调用 → 过程列表的行（buildTurnModel 的分组） */
const rowsOf = (parts: any[]) => buildTurnModel(parts, { running: false }).items.filter((item): item is ProcessRow => item.type === "row");
/** 一次调用在面板里的内容（RowContext：只有一次时直接列条目） */
const render = (p: ReturnType<typeof part>) => renderToStaticMarkup(createElement(RowContext, { members: rowsOf([p])[0].members, page }));
const brief = (id: number, excerpt: string) => ({ id, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt });
/** 正常显示的条目数（不算「正在确认」「不再显示」那几行） */
const shownItems = (html: string) => (html.match(/class="aip-ctx-item"/g) ?? []).length;

afterEach(() => {
  cache.clear();
  frameStatusStore.set({ key: null, map: new Map() });
  segTitleStore.set({ key: null, map: new Map() });
  segCheckStore.set({ key: null, map: new Map() });
  protection.privacyMode = false;
});

describe("「交给 AI 的内容」面板", () => {
  it("入口：列表最后「看交给 AI 的内容」按钮（aria-expanded）+ 摘要；面板根节点是带名字的 group，id 是按钮的 aria-controls，按行分节", () => {
    const parts = [
      part("get_frame_text", { count: 0, frames: [] }, { ids: [1] }),
      { ...part("search_segments", { count: 4, segments: [] }), toolCallId: "s1" },
      { ...part("update_todos", { count: 1, items: [{ text: "x" }] }), toolCallId: "todo" },
    ];
    const model = buildTurnModel(parts as any[], { running: false });
    const rows = model.items.filter((item): item is ProcessRow => item.type === "row");
    const entry = renderToStaticMarkup(createElement(GivenEntry, { rows, summary: model.given, page }));
    expect(entry).toMatch(/^<div class="aip-given"><button type="button" class="aip-given-btn" aria-expanded="false"><svg[^>]*lucide-eye[\s\S]*<\/svg>看交给 AI 的内容<\/button>/);
    expect(entry).toContain('<span class="aip-given-sum">动态 4 段</span>');
    const html = renderToStaticMarkup(createElement(GivenPanel, { id: "given-42", rows, page }));
    expect(html).toMatch(/^<div class="aip-ctx aip-given-panel" id="given-42" role="group" aria-label="交给 AI 的内容">/);
    // 节标题 = 行的说法；计划那一行没有内容，不列
    expect(html).toContain('<section class="aip-ctx-sec aip-given-sec"><div class="aip-given-h">细读了 0 张截图里的文字</div>');
    expect(html).toContain('<div class="aip-given-h">翻动态</div>');
    expect(html).not.toContain("定了 1 步计划");
    expect(html).toContain("这次没有结果，AI 拿到的是空列表");
    // 没有 JSON / 调用日志
    expect(html).not.toMatch(/\{"|toolCallId|exec-/);
  });

  it("截图：现在能看的显示文字；排除 / 删了的不列，只写个数；还没结论的只占一行", () => {
    cache.set(5, row(5));
    cache.set(6, row(6));
    frameStatusStore.set({ key: "k", map: new Map([[5, "ok"], [6, "hidden"]]) });
    const html = render(
      part("search_screenshots_ocr", { count: 3, frames: [brief(5, "Invoice #2231 due Friday"), brief(6, "bank balance 4,812.33"), brief(7, "pending text")], exclusion_key: "k" }, { query: "invoice" }),
    );
    expect(html).toContain("Invoice #2231 due Friday");
    expect(html).not.toContain("4,812.33");
    expect(html).not.toContain("pending text");
    expect(html).toContain("正在确认能否显示…");
    expect(html).toContain("1 条现在不再显示：涉及排除的网站、已删除的截图，或者无法确认");
    // 今天只写时刻，别的日子带日期（fmtWhen）
    expect(html).toMatch(/aria-label="截图 ([^"]* )?13:05 · Chrome"/);
    expect(shownItems(html)).toBe(1);
  });

  it("动态：重筛干净的显示摘要；不干净的不列；调用时就没发的只写时间和应用", () => {
    // 规则后来改过（现在是 k2）：按这次调用记下的依据重筛的结论
    segCheckStore.set({ key: "k2", map: new Map([[checkSig({ key: "k", ids: [10] }), true], [checkSig({ key: "k", ids: [11] }), false]]) });
    const seg = (id: number, extra: Record<string, unknown>) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], ...extra });
    const html = render(
      part("search_segments", {
        count: 3,
        exclusion_key: "k",
        segments: [seg(1, { summary: "看网课\n线性代数正文" }), seg(2, { summary: "网银\n余额 4,812" }), seg(3, { summary_withheld: true })],
        exclusion_check: { 1: [10], 2: [11] },
      }),
    );
    expect(html).toContain("看网课");
    expect(html).toContain("线性代数正文");
    expect(html).not.toContain("4,812");
    expect(html).not.toContain("网银");
    expect(html).toContain("摘要没有发给 AI，只发了时间和应用");
    expect(html).toContain("1 条现在不再显示");
    expect(html).toContain('title="在动态里打开这一段"');
  });

  it("超过 8 条先列 8 条，其余点「再显示 N 条」（展开后按钮还在，焦点不会掉）", () => {
    const ids = Array.from({ length: 10 }, (_, i) => 101 + i);
    for (const id of ids) cache.set(id, row(id));
    frameStatusStore.set({ key: "k", map: new Map(ids.map((id) => [id, "ok" as const])) });
    const html = render(part("get_segment_samples", { count: 10, frames: ids.map((id) => brief(id, `excerpt ${id}`)) }));
    expect(shownItems(html)).toBe(8);
    expect(html).toContain('<button type="button" class="aip-ctx-more" aria-expanded="false">再显示 2 条</button>');
    expect(html).toContain("excerpt 108");
    expect(html).not.toContain("excerpt 109");
  });

  it("还在确认的不占「先列 8 条」的名额，也不算进「再显示 N 条」", () => {
    const ids = Array.from({ length: 10 }, (_, i) => 201 + i);
    // 全都还没结论：只有一行「正在确认」，没有点了也不会多出东西的「再显示」
    const allPending = render(part("get_frame_text", { count: 10, frames: ids.map((id) => brief(id, `text ${id}`)) }));
    expect(allPending).toContain("正在确认能否显示…");
    expect(allPending).not.toContain("再显示");
    // 8 条能看 + 2 条还在确认：8 条都列出来，「正在确认」一行，没有「再显示」
    for (const id of ids.slice(2)) cache.set(id, row(id));
    frameStatusStore.set({ key: "k", map: new Map(ids.slice(2).map((id) => [id, "ok" as const])) });
    const mixed = render(part("get_frame_text", { count: 10, frames: ids.map((id) => brief(id, `text ${id}`)) }));
    expect(shownItems(mixed)).toBe(8);
    expect(mixed).toContain("text 210");
    expect(mixed).toContain("正在确认能否显示…");
    expect(mixed).not.toContain("再显示");
  });

  it("右栏把这一段的标题记成不显示（例如它那边的条目没有标题），面板照样按这次调用自己的依据显示描述", () => {
    // 回答引用了 [seg:42]：右栏 / 正文那边按段 id 记成了 false（逐图描述检索的结果没给它标题和依据）
    segTitleStore.set({ key: "k", map: new Map([[42, false]]) });
    segCheckStore.set({ key: "k", map: new Map() });
    const html = render(
      part("search_ai_image_meta", {
        count: 1,
        exclusion_key: "k",
        matches: [{ segment_id: 42, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:05:00", apps: ["Chrome"], description: "海报上写着 Q3 计划" }],
        exclusion_check: { segments: { 42: [7] }, ranges: [["7", "7"]] },
      }),
    );
    expect(html).toContain("海报上写着 Q3 计划");
    expect(html).not.toContain("现在不再显示");
  });

  it("面板的结论记在自己的表里，不改右栏按段 id 记的标题结论", async () => {
    // 测试里策略读不到（invoke 打桩返回 null）：现在的指纹是 "unknown"
    const check = { key: "unknown", ids: [7, 8] };
    requestSegChecks([check]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(segCheckStore.get().map.get(checkSig(check))).toBe(true);
    expect(segTitleStore.get().map.size).toBe(0);
  });

  it("动态的完整结果：摘要没发时列出发出去的经过（按它们自己的依据重筛）；依据现在不干净就不列", () => {
    const v2 = JSON.stringify({
      v: 2,
      steps: [{ start_ms: new Date(2026, 10, 16, 13, 5).getTime(), end_ms: new Date(2026, 10, 16, 13, 6).getTime(), label: "看视频", detail: "", from_frame: "2", to_frame: "3" }],
      frames: [],
      image_descriptions: [],
    });
    const output = { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", output_text: "", structured_json: v2, summary_withheld: true, exclusion_key: "k", exclusion_check: [1, 2, 3] };
    segCheckStore.set({ key: "k", map: new Map() });
    const shown = render(part("get_segment_result", output));
    expect(shown).toContain("13:05–13:06 看视频");
    expect(shown).toContain("只发了不涉及这些截图的经过和图片描述");
    segCheckStore.set({ key: "k2", map: new Map([[checkSig({ key: "k", ids: [2, 3] }), false]]) });
    const gone = render(part("get_segment_result", output));
    expect(gone).not.toContain("看视频");
    expect(gone).toContain("1 条现在不再显示");
  });

  it("长文字先折成 3 行，带「显示全部」", () => {
    cache.set(5, row(5));
    frameStatusStore.set({ key: "k", map: new Map([[5, "ok"]]) });
    const html = render(part("get_frame_text", { count: 1, frames: [brief(5, "长".repeat(300))] }));
    expect(html).toContain('class="aip-ctx-text is-clamped"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("显示全部");
  });

  it("隐私模式：命中敏感词的截图文字先遮住，「仍然显示」才露出来", () => {
    protection.privacyMode = true;
    cache.set(5, row(5));
    frameStatusStore.set({ key: "k", map: new Map([[5, "ok"]]) });
    const html = render(part("get_frame_text", { count: 1, frames: [brief(5, "您的验证码为 482913")] }));
    expect(html).not.toContain("482913");
    expect(html).toContain("这段文字可能含敏感内容，已按你的设置遮住");
    expect(html).toContain("仍然显示");
    protection.privacyMode = false;
    expect(render(part("get_frame_text", { count: 1, frames: [brief(5, "您的验证码为 482913")] }))).toContain("482913");
  });

  it("说明一行一条；交给模型的说明原句不显示", () => {
    const html = render(part("get_frame_text", { count: 0, frames: [], skipped_excluded: 2, skipped_note: "写给模型的原句" }));
    expect(html).toContain('<ul class="aip-ctx-notes"><li>另有 2 帧来自排除的网站，截图和文字都没有发给 AI</li></ul>');
    expect(html).not.toContain("写给模型的原句");
  });

  it("截图条目：左边 128×72 的缩略图按钮，右边时刻 · 应用和截图文字", () => {
    cache.set(5, row(5));
    frameStatusStore.set({ key: "k", map: new Map([[5, "ok"]]) });
    const html = render(part("get_frame_text", { count: 1, frames: [brief(5, "Invoice list")] }));
    expect(html).toMatch(/<li class="aip-ctx-item"><div class="aip-ctx-frame"><button type="button" class="aip-ctx-thumb" aria-label="截图 [^"]*13:05 · Chrome"/);
    expect(html).toContain('<div class="aip-ctx-fbody"><div class="aip-ctx-meta">');
    expect(html).toContain("Invoice list");
  });

  it("失败的步骤：先列「AI 收到的报错」（每次一条原句），条目照常在后面；没有条目的失败只列报错", () => {
    const raw = "Invalid input for search_segments: limit: Too big: expected number to be at most 50";
    const failed = { type: "tool-search_segments", toolCallId: "f1", state: "output-error", rawInput: { limit: 100 }, errorText: raw };
    const ok = part("search_segments", { count: 0, segments: [] });
    // 重试成功的一行（失败并进了后面同名成功的那一次）：报错 + 成功那次的内容
    const [row] = rowsOf([failed, ok]);
    expect(row.members).toHaveLength(2);
    const retried = renderToStaticMarkup(createElement(RowContext, { members: row.members, page }));
    expect(retried).toContain('<div class="aip-ctx-h">AI 收到的报错</div>');
    expect(retried).toContain('<span class="aip-ctx-n">第 1 次</span><span class="aip-ctx-text aip-ctx-raw">' + raw + "</span>");
    expect(retried).toContain("这次没有结果，AI 拿到的是空列表");
    // 面板最后的「收起」
    expect(renderToStaticMarkup(createElement(GivenPanel, { id: "g", rows: [row], page, onClose: () => {} }))).toContain('class="aip-textbtn aip-given-close"');
    // 没恢复的失败：只有报错这一节（没有空列表的说法）
    const only = renderToStaticMarkup(createElement(RowContext, { members: rowsOf([failed])[0].members, page }));
    expect(only).toContain("AI 收到的报错");
    expect(only).toContain(raw);
    expect(only).not.toContain("空列表");
    // 没有重试、没有失败：没有这一节
    expect(render(ok)).not.toContain("AI 收到的报错");
  });

  it("翻页合成的一行：按页分节，默认只展开第一页", () => {
    const seg = (id: number) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], summary_withheld: true });
    const p1 = { ...part("search_segments", { count: 50, segments: [seg(1)] }, { limit: 50, offset: 0 }), toolCallId: "p1" };
    const p2 = { ...part("search_segments", { count: 29, segments: [seg(2)] }, { limit: 50, offset: 50 }), toolCallId: "p2" };
    const [row] = rowsOf([p1, p2]);
    const html = renderToStaticMarkup(createElement(RowContext, { members: row.members, page, paged: true }));
    expect(html).toContain('<button type="button" class="aip-textbtn aip-ctx-page-h" aria-expanded="true"><span>第 1 页 · 50 段</span>');
    expect(html).toContain('<button type="button" class="aip-textbtn aip-ctx-page-h" aria-expanded="false"><span>第 2 页 · 29 段</span>');
    // 第一页的条目在，第二页的收着
    expect((html.match(/摘要没有发给 AI，只发了时间和应用/g) ?? []).length).toBe(1);
  });

  it("整轮聚合的几次（截图文字搜了几个词）：每次一节，标题是这次的说法 · 命中数（同一次查询翻到后面的页带上「第 n 页」）", () => {
    const a = { ...part("search_screenshots_ocr", { count: 0, frames: [] }, { query: "预算", limit: 20, offset: 0 }), toolCallId: "o1" };
    const b = { ...part("search_screenshots_ocr", { count: 0, frames: [] }, { query: "预算", limit: 20, offset: 20 }), toolCallId: "o2" };
    const c = { ...part("search_screenshots_ocr", { count: 0, frames: [] }, { query: "发票" }), toolCallId: "o3" };
    const [row] = rowsOf([a, b, c]);
    const html = renderToStaticMarkup(createElement(RowContext, { members: row.members, page }));
    // 「这次的说法」（带搜索词）单独一个 .aip-ctx-page-l：隐私模糊糊它，页码 / 计数不糊
    expect(html).toContain('<span><span class="aip-ctx-page-l">在截图文字里找「预算」</span> · 0 处</span>');
    expect(html).toContain('<span><span class="aip-ctx-page-l">在截图文字里找「预算」</span> · 第 2 页 · 0 处</span>');
    expect(html).toContain('<span><span class="aip-ctx-page-l">在截图文字里找「发票」</span> · 0 处</span>');
    expect((html.match(/aria-expanded="true"/g) ?? []).length).toBe(1);
    // 节标题里的搜索词全在 .aip-ctx-page-l 里（privacy.css 糊它）
    const headings = [...html.matchAll(/class="aip-textbtn aip-ctx-page-h"[^>]*>(<span>.*?<\/span>)<svg/g)].map((m) => m[1]);
    expect(headings.length).toBe(3);
    for (const h of headings) expect(h.replace(/<span class="aip-ctx-page-l">[^<]*<\/span>/, "")).not.toMatch(/预算|发票/);
  });

  it("文字类（技能、外部 MCP）不过守卫，直接显示", () => {
    const html = render(part("use_skill", { ok: true, name: "daily", content: "Step 1\nStep 2", files: [] }));
    expect(html).toContain('<div class="aip-ctx-title">daily</div>');
    expect(html).toContain("Step 1\nStep 2");
  });
});
