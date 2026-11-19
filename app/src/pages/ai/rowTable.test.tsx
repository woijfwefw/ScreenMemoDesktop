/**
 * S05「表格」：过程列表里点开一行后那张表（RowTable → StepTable）的静态渲染（node 环境，renderToStaticMarkup）。
 * 每种工具一张表的表头和行数；守卫（还在确认的只写时间 +「正在确认能否显示…」、不再显示的只进 caption 计数）；
 * 摘要没发的标题格；每个个人内容格都在 .stb-private 里（时间 / 应用名 / 数字不在）；没有 JSON / 调用日志；
 * 没设计表的工具退回旧的 .aip-ctx + RowContext；隐私模式下敏感的截图文字先遮住。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
vi.stubGlobal("navigator", { language: "zh-CN" });

// 静态渲染里 useSyncExternalStore 用 getServerSnapshot：useT 直接给 t；媒体保护设置读这里的开关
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
const { RowTable } = await import("./RowTable");
const { buildTurnModel } = await import("./toolPresenter");
const { turnSegTitles } = await import("./stepModel");
const { rememberFullSegment } = await import("./stepDetails");
const { checkSig, frameStatusStore, segCheckStore, segTitleStore } = await import("./useEvidence");
const { stepContext } = await import("./toolContext");
const { checksOf } = await import("./StepContext");
const { redactSegmentText } = await import("../../ai/segmentExclusion");
const { recordImagesSent } = await import("../../ai/toolPayload");
const { setLangPref } = await import("../../i18n");
const { failViews, frameKwic, segmentViews } = await import("./stepColumns");
const { tableText } = await import("./stepTableLogic");

type FrameRow = import("../../types").FrameRow;
type AiPageValue = import("./context").AiPageValue;
type ProcessRow = import("./toolPresenter").ProcessRow;

const T0 = new Date(2026, 10, 16, 13, 0).getTime();
const frameRow = (id: number, extra: Partial<FrameRow> = {}): FrameRow => ({
  id,
  capturedAt: T0 + id * 60_000,
  absPath: `/f/${id}.jpg`,
  appId: "chrome.exe",
  ocrText: null,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  ...extra,
});

const cache = new Map<number, FrameRow>();
const page = {
  evidence: { getFrame: (id: number) => cache.get(id), collectFrames: () => {}, framesVersion: 0 },
  appName: (id: string | null) => (id === "chrome.exe" ? "Google Chrome" : (id ?? "")),
  icons: {},
  nav: { openViewer: vi.fn(), openSegment: vi.fn() },
} as unknown as AiPageValue;

let seq = 0;
const part = (name: string, output: unknown, input: unknown = {}) => ({ type: `tool-${name}`, toolCallId: `c${++seq}`, state: "output-available", input, output });
const failed = (name: string, errorText: string, input: unknown = {}) => ({ type: `tool-${name}`, toolCallId: `c${++seq}`, state: "output-error", input, errorText });
const rowsOf = (parts: any[]) => buildTurnModel(parts, { running: false, startedAt: T0 + 86_400_000 }).items.filter((item): item is ProcessRow => item.type === "row");
const render = (parts: any[], index = 0) => {
  const rows = rowsOf(parts);
  return renderToStaticMarkup(
    createElement(RowTable, { row: rows[index], page, turnId: "m1", startedAt: T0 + 86_400_000, segTitles: turnSegTitles(parts) }),
  );
};
const brief = (id: number, excerpt: string) => ({ id, time_local: "2026-11-16 13:05:00", app: "Google Chrome", excerpt });
const ok = (...ids: number[]) => frameStatusStore.set({ key: "k", map: new Map(ids.map((id) => [id, "ok" as const])) });

/** 表头文字（按顺序） */
const headers = (html: string) => [...html.matchAll(/<th scope="col" class="stb-th[^"]*"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").replace(/[▲▼]/g, ""));
const rowCount = (html: string) => (html.match(/<tr class="stb-row/g) ?? []).length;
const privateTexts = (html: string) => [...html.matchAll(/class="[^"]*stb-private[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1]);

afterEach(() => {
  cache.clear();
  frameStatusStore.set({ key: null, map: new Map() });
  segTitleStore.set({ key: null, map: new Map() });
  segCheckStore.set({ key: null, map: new Map() });
  protection.privacyMode = false;
});

describe("每种工具一张表", () => {
  it("翻动态：时间｜时长｜应用｜标题｜截图数；默认按开始时间倒序；caption 写交给 AI / 共匹配", () => {
    segCheckStore.set({ key: "k", map: new Map() });
    const seg = (id: number, h: number, extra: Record<string, unknown>) => ({
      segment_id: id,
      start_local: `2026-11-16 ${h}:00:00`,
      end_local: `2026-11-16 ${h}:30:00`,
      apps: ["Google Chrome"],
      sample_count: id * 10,
      ...extra,
    });
    const html = render([
      part("search_segments", {
        count: 3,
        total_count: 9,
        exclusion_key: "k",
        segments: [seg(1, 10, { summary: "看网课\n线性代数" }), seg(2, 11, { summary: "写周报\n正文" }), seg(3, 12, { summary_withheld: true })],
        exclusion_check: { 1: [7], 2: [8] },
      }),
    ]);
    expect(headers(html)).toEqual(["时间", "时长", "应用", "标题", "截图数"]);
    expect(rowCount(html)).toBe(3);
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain("交给 AI 3 段");
    expect(html).toContain("共匹配 9 段");
    expect(html).toContain("按开始时间倒序");
    // 倒序：12 点那段在最前
    expect(html.indexOf("摘要没有发给 AI，只发了时间和应用")).toBeLessThan(html.indexOf("写周报"));
    // 标题是个人内容；时间、时长、数字不是
    expect(privateTexts(html)).toEqual(expect.arrayContaining(["看网课", "写周报"]));
    expect(privateTexts(html).join("|")).not.toMatch(/10:00|30 分|Google Chrome/);
    // 正文不进表（点开再看）；没有 JSON
    expect(html).not.toContain("线性代数");
    expect(html).not.toMatch(/\{"|toolCallId|exclusion/);
  });

  it("翻页里没有摘要的段：两个视图（有摘要｜全部），标题格写「没有摘要」、整行弱化", () => {
    const html = render([
      part("search_segments", {
        count: 2,
        segments: [
          { segment_id: 1, start_local: "2026-11-16 10:00:00", end_local: "2026-11-16 10:30:00", apps: [], sample_count: 4, summary_status: "failed" },
          { segment_id: 2, start_local: "2026-11-16 11:00:00", end_local: "2026-11-16 11:30:00", apps: ["Google Chrome"], summary_withheld: true },
        ],
      }),
    ]);
    expect(html).toContain('aria-label="只看有摘要的"');
    expect(html).toMatch(/aria-pressed="true">有摘要<span class="stb-n">1<\/span>/);
    expect(html).toContain("1 段没有摘要");
    expect(headers(html)).toContain("样本");
  });

  it("截图文字（单次）：只有「按截图」视图；搜一个词时「词」列整列相同不画；命中处是 KWIC 且在 .stb-private 里", () => {
    cache.set(5, frameRow(5, { ocrText: "前面的字 本周 合计 7小时49分 后面的字", windowTitle: "使用概况 - ScreenMemo" }));
    cache.set(6, frameRow(6, { ocrText: "另一张 本周 截图" }));
    ok(5, 6);
    const html = render([part("search_screenshots_ocr", { count: 2, total_count: 2, frames: [brief(5, "前面的字"), brief(6, "另一张")] }, { query: "本周" })]);
    expect(headers(html)).toEqual(["时间", "应用", "命中处", "次数"]);
    expect(rowCount(html)).toBe(2);
    expect(html).toContain('<mark class="stb-mark">本周</mark>');
    expect(html).toMatch(/class="stb-kwic stb-private"/);
    expect(html).toContain("2 张截图");
    expect(html).not.toContain('class="stb-seg"');
  });

  it("截图文字（整轮合并）：按词｜按截图；按词的命中、交给 AI、搜了几次；0 命中整行弱化写「0 · 没找到」", () => {
    const parts = [
      part("search_screenshots_ocr", { count: 2, total_count: 40, frames: [brief(5, "本周 a"), brief(6, "本周 b")] }, { query: "本周" }),
      part("search_screenshots_ocr", { count: 1, total_count: 1, frames: [brief(6, "上周")] }, { query: "上周" }),
      part("search_screenshots_ocr", { count: 0, total_count: 0, frames: [] }, { query: "占全部记录" }),
    ];
    const html = render(parts);
    expect(headers(html)).toEqual(["词", "命中", "交给 AI", "搜了几次", "范围 / 应用"]);
    expect(rowCount(html)).toBe(3);
    expect(html).toContain('aria-label="查看方式"');
    expect(html).toContain("3 个词");
    expect(html).toContain("命中 41 处");
    expect(html).toContain("交给 AI 3 条");
    expect(html).toContain("0 · 没找到");
    expect(html).toMatch(/<tr class="stb-row is-muted[^"]*"[^>]*>(?:(?!<\/tr>).)*占全部记录/);
    // 搜索词是个人内容
    expect(privateTexts(html)).toEqual(expect.arrayContaining(["本周", "上周", "占全部记录"]));
  });

  it("截图文字（单次、0 命中）：表头照画，表体一行「一处都没找到」，没有复制按钮", () => {
    const html = render([part("search_screenshots_ocr", { count: 0, total_count: 0, frames: [] }, { query: "使用概况", start_local: "2026-11-09", end_local: "2026-11-15" })]);
    expect(headers(html).length).toBeGreaterThan(0);
    expect(html).toContain('<tr class="stb-empty">');
    expect(html).toContain("一处都没找到 · AI 拿到的是空列表");
    expect(html).toContain("范围 11/9–11/15");
    expect(html).not.toContain("stb-copy");
  });

  it("细读截图文字：时间｜应用｜窗口｜字数；窗口标题是个人内容", () => {
    cache.set(5, frameRow(5, { windowTitle: "科技爱好者周刊（第 416 期）- Google Chrome" }));
    ok(5);
    const html = render([part("get_frame_text", { count: 1, frames: [{ ...brief(5, "x".repeat(3442)) }] }, { ids: [5] })]);
    expect(headers(html)).toEqual(["时间", "应用", "窗口", "字数"]);
    expect(html).toContain("3,442");
    expect(privateTexts(html)).toContain("科技爱好者周刊（第 416 期）- Google Chrome");
    expect(html).toContain("共 3,442 字");
  });

  it("按画面内容找：画面最多两行（has-wrap）；三张都来自同一段动态 →「所属动态」列不画，上提到表上方", () => {
    for (const id of [7, 8, 9]) cache.set(id, frameRow(id));
    ok(7, 8, 9);
    segCheckStore.set({ key: "k", map: new Map([[checkSig({ key: "k", ids: [1, 2] }), true]]) });
    const parts = [
      part("search_segments", {
        count: 1,
        exclusion_key: "k",
        segments: [{ segment_id: 42, start_local: "2026-11-16 15:35:00", end_local: "2026-11-16 15:40:00", apps: ["Google Chrome"], summary: "看使用概况\n正文" }],
        exclusion_check: { 42: [1, 2] },
      }),
      part("search_ai_image_meta", {
        count: 3,
        total_count: 1052,
        exclusion_key: "k",
        matches: [
          { segment_id: 42, start_local: "2026-11-16 15:35:00", end_local: "2026-11-16 15:40:00", apps: ["Google Chrome"], description: "海报上写着 Q3 计划", keywords: ["poster"], frame_ids: [7] },
          { segment_id: 42, start_local: "2026-11-16 15:35:00", end_local: "2026-11-16 15:40:00", apps: ["Google Chrome"], description: "聊天窗口", frame_ids: [8, 9] },
        ],
        exclusion_check: { segments: { 42: [1, 2] } },
      }),
    ];
    const html = render(parts, 1);
    expect(headers(html)).toEqual(["时间", "应用", "画面", "图"]);
    expect(rowCount(html)).toBe(3);
    expect(html).toContain("stb-t has-wrap has-img");
    expect(html).toContain('<span class="stb-lift-m">都来自动态</span>');
    expect(html).toMatch(/<span class="stb-lift-t stb-private" title="看使用概况">看使用概况<\/span>/);
    // count / total_count 数的是描述（2 条描述、3 张截图 = 3 行）
    expect(html).toContain("交给 AI 3 条描述");
    expect(html).toContain("共匹配 1,052 条描述");
    expect(privateTexts(html)).toEqual(expect.arrayContaining(["海报上写着 Q3 计划", "聊天窗口"]));
  });

  it("看动态截图（两段都没拿到标题）：不画「所属动态」列", () => {
    for (const id of [5, 6]) cache.set(id, frameRow(id));
    ok(5, 6);
    const html = render([
      part("get_segment_samples", { count: 1, frames: [brief(5, "a")] }, { segment_id: 1 }),
      part("get_segment_samples", { count: 1, frames: [brief(6, "b")] }, { segment_id: 2 }),
    ]);
    expect(headers(html)).toEqual(["时间", "应用", "画面", "图"]);
    expect(html).toContain("2 段动态");
    expect(html).toContain("2 张截图");
  });

  it("查看截图：表上方「AI 想看 · 理由」（个人内容）；caption 是这一轮发了几张", () => {
    for (const id of [5, 6]) cache.set(id, frameRow(id));
    ok(5, 6);
    const html = render([part("get_images", { count: 2, frame_ids: [5, 6] }, { ids: [5, 6], reason: "确认使用概况页" })]);
    expect(html).toContain('<span class="stb-lift-m">AI 想看</span>');
    expect(html).toMatch(/class="stb-lift-t stb-private" title="确认使用概况页"/);
    expect(rowCount(html)).toBe(2);
    expect(html).toContain("调用时请求把这些截图发给 AI；当时读不出来的会跳过");
  });

  it("读完整总结：重点步骤｜全部两个视图；表上方时间段 · 时长；截断时 caption 写字数", () => {
    segCheckStore.set({ key: "k", map: new Map([[checkSig({ key: "k", ids: [3] }), true]]) });
    const at = (h: number, m: number) => new Date(2026, 10, 16, h, m).getTime();
    const steps = [
      { start_ms: at(13, 5), end_ms: at(13, 20), label: "核对输入审计", detail: "补充回答区布局反馈", highlight: true },
      { start_ms: at(13, 20), end_ms: at(13, 30), label: "做测验", detail: "", highlight: false },
    ];
    const json = JSON.stringify({ v: 2, title: "学线代", overall_summary: "总结", steps, apps: ["Google Chrome"] });
    const html = render([
      part(
        "get_segment_result",
        { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 14:59:00", structured_json: json.slice(0, json.indexOf("做测验") + 3), truncated: true, exclusion_key: "k", exclusion_check: [3] },
        { segment_id: 7, max_chars: 5000 },
      ),
    ]);
    expect(html).toContain('aria-label="显示哪些步骤"');
    expect(html).toMatch(/aria-pressed="true">重点步骤<span class="stb-n">1<\/span>/);
    expect(headers(html)).toEqual(["时间", "步骤", "图"]);
    expect(rowCount(html)).toBe(1);
    expect(html).toContain("交给 AI 前 5,000 字，后面截掉了");
    expect(html).toContain("截掉前完整的 1 步");
    expect(html).toContain("1 时 59 分");
    expect(privateTexts(html)).toContain("核对输入审计");
  });

  it("应用用时：按应用｜按天；合计行；按天里 0 分钟的天写「没有记录」", () => {
    const html = render([
      part(
        "get_app_usage",
        {
          start_local: "2026-11-09 00:00",
          end_local: "2026-11-11 00:00",
          screenshots: 420,
          summarized_segments: 5,
          total_minutes: 125.4,
          apps: [
            { app: "Google Chrome", app_id: "chrome.exe", minutes: 100.4, screenshots: 300, segments: 4 },
            { app: "Notes", app_id: "notes", minutes: 25, screenshots: 120, segments: 0 },
          ],
          days: [
            { date: "2026-11-09", minutes: 0, screenshots: 0, top_apps: [] },
            { date: "2026-11-10", minutes: 125.4, screenshots: 420, top_apps: [{ app: "Google Chrome", minutes: 100.4 }] },
          ],
        },
        { by_day: true },
      ),
    ]);
    expect(headers(html)).toEqual(["应用", "时长", "占比", "截图数", "动态段"]);
    expect(html).toContain('aria-label="按应用或按天"');
    expect(html).toContain('<tfoot><tr class="stb-foot">');
    expect(html).toContain("合计");
    expect(html).toContain("2 时 5 分");
    expect(html).toContain("80%");
    expect(html).toContain("2 个应用");
    expect(html).toContain("时长按截图估算：锁屏、离开、暂停记录的时间不算");
    // 应用名不是个人内容
    expect(privateTexts(html)).toEqual([]);
  });

  it("没恢复的失败：结果一句（原话和人话不一样时给「显示原话」开关）；没有复制按钮", () => {
    const html = render([failed("search_segments", "Invalid input for search_segments: limit: Too big", { limit: 999 })]);
    expect(headers(html)).toEqual(["结果"]);
    expect(html).toContain("1 次，没有恢复");
    expect(html).toContain("AI 没拿到这一步的结果");
    expect(html).toContain("显示原话");
    expect(privateTexts(html)).toContain("参数不对，没有执行");
    expect(html).not.toContain("stb-copy");
  });

  it("重试过（行成功）：caption 里「参数不对，已重试」是开关", () => {
    const html = render([
      failed("search_segments", "Invalid input for search_segments: limit: Too big"),
      part("search_segments", { count: 0, segments: [] }),
    ]);
    expect(html).toMatch(/<button[^>]*class="stb-lk"[^>]*aria-expanded="false"[^>]*>参数不对，已重试/);
  });
});

describe("守卫", () => {
  it("截图还没结论：只写时间 +「正在确认能否显示…」；排除 / 删了的不占行，只进 caption", () => {
    cache.set(5, frameRow(5, { ocrText: "Invoice 本周" }));
    frameStatusStore.set({ key: "k", map: new Map([[5, "ok"], [6, "hidden"]]) });
    const html = render([part("get_frame_text", { count: 3, frames: [brief(5, "Invoice"), brief(6, "bank 4,812.33"), brief(7, "pending text")] })]);
    expect(rowCount(html)).toBe(2);
    expect(html).toContain("正在确认能否显示…");
    expect(html).toContain("1 条现在不再显示");
    expect(html).not.toContain("4,812.33");
    expect(html).not.toContain("pending text");
    expect(html).toMatch(/class="stb-row is-pending/);
  });

  it("动态文字重筛不干净的不占行；调用时就没发的照列、标题格写说明", () => {
    segCheckStore.set({ key: "k2", map: new Map([[checkSig({ key: "k", ids: [10] }), true], [checkSig({ key: "k", ids: [11] }), false]]) });
    const seg = (id: number, extra: Record<string, unknown>) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], ...extra });
    const html = render([
      part("search_segments", {
        count: 3,
        exclusion_key: "k",
        segments: [seg(1, { summary: "看网课\n线性代数正文" }), seg(2, { summary: "网银\n余额 4,812" }), seg(3, { summary_withheld: true })],
        exclusion_check: { 1: [10], 2: [11] },
      }),
    ]);
    expect(rowCount(html)).toBe(2);
    expect(html).toContain("看网课");
    expect(html).not.toContain("网银");
    expect(html).toContain("摘要没有发给 AI，只发了时间和应用");
    expect(html).toContain("1 条现在不再显示");
  });

  it("隐私模式：命中敏感词的截图文字格写「已按你的设置遮住」，不露原文", () => {
    protection.privacyMode = true;
    cache.set(5, frameRow(5, { ocrText: "登录密码 123456 本周" }));
    ok(5);
    const html = render([part("search_screenshots_ocr", { count: 1, frames: [brief(5, "登录密码 123456 本周")] }, { query: "本周" })]);
    expect(html).toContain("已按你的设置遮住");
    expect(html).not.toContain("123456");
  });
});

describe("复核（S05 第二轮）", () => {
  const at = (h: number, m: number) => new Date(2026, 10, 16, h, m).getTime();
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  it("摘要没发 + 截断读不成 JSON：截断前完整的那几步按现在的规则重筛（依据收窄到这几步的截图）；不干净了一步都不列、不能复制", () => {
    // 40 步发出去的经过 + 1 步涉及排除的截图（execute 先 redact、再按 max_chars 截断：截断后的 JSON 读不成）
    const steps = Array.from({ length: 40 }, (_, k) => ({
      from_frame: String(100 + k * 2),
      to_frame: String(101 + k * 2),
      start_ms: at(13, k),
      end_ms: at(13, k + 1),
      label: `SECRETSTEP${k}`,
      detail: `detail ${"x".repeat(80)}`,
      highlight: false,
    }));
    steps.push({ from_frame: "500", to_frame: "501", start_ms: at(14, 0), end_ms: at(14, 1), label: "EXCLUDED", detail: "", highlight: false });
    const full = JSON.stringify({ v: 2, title: "T", overall_summary: "S", steps, frames: [], image_descriptions: [], apps: ["Chrome"] });
    const redacted = redactSegmentText({ outputText: "", structuredJson: full }, new Set([500]));
    expect(redacted.withheld).toBe(true);
    const seen = [...Array.from({ length: 80 }, (_, k) => 100 + k), 500, 501];
    const p = part(
      "get_segment_result",
      {
        segment_id: 7,
        start_local: "2026-11-16 13:00:00",
        end_local: "2026-11-16 14:59:00",
        exclusion_key: "k",
        skipped_excluded: 1,
        summary_withheld: true,
        output_text: "",
        structured_json: redacted.structuredJson.slice(0, 1000),
        truncated: true,
        exclusion_check: seen,
      },
      { segment_id: 7, max_chars: 1000 },
    );
    const ctx = stepContext(p as any, { cli: false, rulesChanged: true });
    expect(ctx?.kind).toBe("segmentResult");
    if (ctx?.kind !== "segmentResult") return;
    expect(ctx.steps).toEqual([]);
    expect(ctx.stepItems.length).toBeGreaterThan(0);
    // 依据收窄到截断前那几步的截图范围（不含当时就排除的 500 / 501）
    const [check] = checksOf(ctx);
    expect(check).toBeTruthy();
    expect(check.ids).not.toContain(500);
    expect(check.ids.every((id) => id >= 100 && id <= 100 + ctx.stepItems.length * 2)).toBe(true);
    // 现在的规则（k2）下这几步的截图不干净了：表里不列、不能复制，表体直说
    segCheckStore.set({ key: "k2", map: new Map([[checkSig(check), false]]) });
    const gone = render([p]);
    expect(gone).not.toContain("SECRETSTEP");
    expect(gone).not.toContain("stb-copy");
    expect(gone).toMatch(/AI 拿到的 \d+ 条现在都不再显示/);
    // 还在确认：只写「正在确认」
    segCheckStore.set({ key: "k2", map: new Map() });
    const pending = render([p]);
    expect(pending).not.toContain("SECRETSTEP");
    expect(pending).toContain("正在确认能否显示…");
    // 干净：照列
    segCheckStore.set({ key: "k2", map: new Map([[checkSig(check), true]]) });
    expect(render([p])).toContain("SECRETSTEP0");
  });

  it("单次截图文字搜索：AI 拿到的截图现在都不再显示 ≠ 一处都没找到；caption 写不再显示的条数和共匹配", () => {
    frameStatusStore.set({ key: "k", map: new Map([[5, "deleted"], [6, "hidden"]]) });
    const html = render([part("search_screenshots_ocr", { count: 2, total_count: 87, frames: [brief(5, "报价 a"), brief(6, "报价 b")] }, { query: "报价" })]);
    expect(html).not.toContain("一处都没找到");
    expect(html).not.toContain("AI 拿到的是空列表");
    expect(html).toContain("AI 拿到的 2 条现在都不再显示");
    expect(html).toContain("2 张截图");
    expect(html).toContain("2 条现在不再显示");
    expect(html).toContain("共匹配 87 张");
    // 真的 0 命中照旧
    const zero = render([part("search_screenshots_ocr", { count: 0, total_count: 0, frames: [] }, { query: "报价" })]);
    expect(zero).toContain("一处都没找到 · AI 拿到的是空列表");
  });

  it("翻动态的 5 段现在都重筛不干净：表体不说「空列表」，和 caption「交给 AI 5 段」一致", () => {
    segCheckStore.set({ key: "k2", map: new Map([1, 2, 3, 4, 5].map((id) => [checkSig({ key: "k", ids: [id] }), false])) });
    const segs = [1, 2, 3, 4, 5].map((id) => ({ segment_id: id, start_local: `2026-11-16 1${id}:00:00`, end_local: `2026-11-16 1${id}:30:00`, apps: ["Chrome"], summary: `秘密 ${id}\n正文` }));
    const html = render([part("search_segments", { count: 5, exclusion_key: "k", segments: segs, exclusion_check: Object.fromEntries(segs.map((sg) => [sg.segment_id, [sg.segment_id]])) })]);
    expect(rowCount(html)).toBe(0);
    expect(html).toContain("交给 AI 5 段");
    expect(html).toContain("5 条现在不再显示");
    expect(html).toContain("AI 拿到的 5 条现在都不再显示");
    expect(html).not.toContain("AI 拿到的是空列表");
    expect(html).not.toContain("秘密");
  });

  it("查看截图：当前模型不能看图 / 一张都没发 → 表体就写这一句，不说「空列表」，caption 不重复", () => {
    const p = part("get_images", { count: 2, frame_ids: [5, 6] }, { ids: [5, 6], reason: "确认" });
    recordImagesSent(p.toolCallId, { ids: [], skipped: 0, gone: 0, noVision: true, unchecked: false, unsure: false }, p.output);
    const html = render([p]);
    expect(html).not.toContain("AI 拿到的是空列表");
    expect(text(html).match(/当前模型不能看图，截图没有发送/g)).toHaveLength(1);
    expect(html).toMatch(/<tr class="stb-empty"><td class="stb-td" colSpan="\d+">当前模型不能看图，截图没有发送/i);
    const q = part("get_images", { count: 1, frame_ids: [7] }, { ids: [7] });
    recordImagesSent(q.toolCallId, { ids: [], skipped: 0, gone: 0, noVision: false, unchecked: false, unsure: false }, q.output);
    const none = render([q]);
    expect(none).not.toContain("AI 拿到的是空列表");
    expect(text(none).match(/这次没有发送任何截图/g)).toHaveLength(1);
  });

  it("读完整总结：筛查结论还没回来时视图就是「重点步骤｜全部」，停在重点步骤（确认后不用换视图）", () => {
    // 规则指纹还没有（刚启动）：结论还在确认
    const steps = [
      { start_ms: at(13, 5), end_ms: at(13, 20), label: "核对输入审计", detail: "", highlight: true },
      { start_ms: at(13, 20), end_ms: at(13, 30), label: "做测验", detail: "", highlight: false },
    ];
    const json = JSON.stringify({ v: 2, title: "学线代", overall_summary: "总结", steps, apps: [] });
    const p = part("get_segment_result", { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 14:00:00", structured_json: json, exclusion_key: "k", exclusion_check: [3] }, { segment_id: 7 });
    const pending = render([p]);
    expect(pending).toMatch(/aria-pressed="true">重点步骤/);
    expect(pending).toContain('data-view="key"');
    expect(pending).toContain("正在确认能否显示…");
    expect(pending).not.toContain("核对输入审计");
    segCheckStore.set({ key: "k", map: new Map() });
    const shown = render([p]);
    expect(shown).toContain('data-view="key"');
    expect(shown).toContain("核对输入审计");
  });

  it("按画面内容找：同一段两条描述共用边上那张截图，两条都列（行不丢）", () => {
    for (const id of [7, 8, 9]) cache.set(id, frameRow(id));
    ok(7, 8, 9);
    segCheckStore.set({ key: "k", map: new Map() });
    const html = render([
      part("search_ai_image_meta", {
        count: 2,
        exclusion_key: "k",
        matches: [
          { segment_id: 42, start_local: "2026-11-16 15:35:00", end_local: "2026-11-16 15:40:00", apps: ["Google Chrome"], description: "第一条描述", frame_ids: [7, 8] },
          { segment_id: 42, start_local: "2026-11-16 15:40:00", end_local: "2026-11-16 15:45:00", apps: ["Google Chrome"], description: "第二条描述", frame_ids: [8, 9] },
        ],
        exclusion_check: { segments: { 42: [1] } },
      }),
    ]);
    expect(rowCount(html)).toBe(4);
    expect(html).toContain("第一条描述");
    expect(html).toContain("第二条描述");
    expect(html).toContain("交给 AI 2 条描述");
  });

  it("重试的原话小表：认不出的报错（可能带用户内容）在「结果」格里也糊；固定的「参数不对，已重试」不糊", () => {
    const parts = [failed("search_segments", "数据库读不了：我的银行流水.xlsx"), part("search_segments", { count: 0, segments: [] })];
    const rows = rowsOf(parts);
    const key = rows[0].members[0].key;
    const html = renderToStaticMarkup(
      createElement(RowTable, {
        row: rows[0],
        page,
        turnId: "m1",
        startedAt: T0 + 86_400_000,
        segTitles: turnSegTitles(parts),
        state: { view: "all", views: { all: { sort: null, all: false, open: null, after: true, optional: false } }, focus: key },
        onStateChange: () => {},
      }),
    );
    expect(html).toContain('<table class="stb-sub">');
    expect(html).toMatch(/class="stb-dim stb-private">数据库读不了：我的银行流水\.xlsx/);
    const invalid = renderToStaticMarkup(
      createElement(RowTable, {
        row: rowsOf([failed("search_segments", "Invalid input for search_segments: limit: Too big"), part("search_segments", { count: 0, segments: [] })])[0],
        page,
        turnId: "m1",
        startedAt: T0 + 86_400_000,
        segTitles: new Map(),
        state: { view: "all", views: { all: { sort: null, all: false, open: null, after: true, optional: false } }, focus: null },
        onStateChange: () => {},
      }),
    );
    expect(invalid).toMatch(/<span class="stb-dim">参数不对，已重试<\/span>/);
  });

  it("英文：一个词只搜了一次写 Once；截断前只有 1 步、另 1 张没认出应用用单数；占比的卡片列名 / 复制表头首字母大写", () => {
    setLangPref("en");
    try {
      // 完整总结截断、只剩 1 步
      const steps = [
        { start_ms: at(13, 5), end_ms: at(13, 20), label: "Check audit", detail: "", highlight: true },
        { start_ms: at(13, 20), end_ms: at(13, 30), label: "Quiz", detail: "", highlight: false },
      ];
      const json = JSON.stringify({ v: 2, title: "T", overall_summary: "S", steps, apps: [] });
      segCheckStore.set({ key: "k", map: new Map() });
      const cut = render([
        part(
          "get_segment_result",
          { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 14:00:00", structured_json: json.slice(0, json.indexOf("Quiz") + 3), truncated: true, exclusion_key: "k", exclusion_check: [3] },
          { segment_id: 7, max_chars: 5000 },
        ),
      ]);
      expect(cut).toContain("1 complete step before the cut");
      expect(cut).not.toContain("1 complete steps");
      // 应用用时：另 1 张没认出应用；占比列
      const usage = render([
        part("get_app_usage", {
          start_local: "2026-11-09 00:00",
          end_local: "2026-11-10 00:00",
          screenshots: 101,
          other_screenshots: 1,
          total_minutes: 50,
          apps: [{ app: "Google Chrome", app_id: "chrome.exe", minutes: 50, screenshots: 100, segments: 1 }],
        }),
      ]);
      expect(usage).toContain("1 more screenshot with no app");
      expect(usage).not.toContain("1 more screenshots");
      expect(usage).toContain('data-col="pct" data-label="Share"');
      // 一个词只搜了一次：展开「按词」那一行
      const parts = [
        part("search_screenshots_ocr", { count: 1, total_count: 1, frames: [brief(5, "a")] }, { query: "invoice" }),
        part("search_screenshots_ocr", { count: 0, total_count: 0, frames: [] }, { query: "receipt" }),
      ];
      const rows = rowsOf(parts);
      const once = renderToStaticMarkup(
        createElement(RowTable, {
          row: rows[0],
          page,
          turnId: "m1",
          startedAt: T0 + 86_400_000,
          segTitles: turnSegTitles(parts),
          state: { view: "words", views: { words: { sort: null, all: false, open: rows[0].queries ? "q:invoice" : "", after: false, optional: false } }, focus: null },
          onStateChange: () => {},
        }),
      );
      // 行 key 由 ocrTermRows 给：取第一行的 data-key 再渲一次
      const key = /<tr class="stb-row[^"]*" data-key="([^"]+)"/.exec(once)?.[1];
      expect(key).toBeTruthy();
      const opened = renderToStaticMarkup(
        createElement(RowTable, {
          row: rows[0],
          page,
          turnId: "m1",
          startedAt: T0 + 86_400_000,
          segTitles: turnSegTitles(parts),
          state: { view: "words", views: { words: { sort: null, all: false, open: key!, after: false, optional: false } }, focus: key! },
          onStateChange: () => {},
        }),
      );
      expect(opened).toContain("Each search");
      expect(opened).toContain("Once");
      expect(opened).not.toContain("1 times");
    } finally {
      setLangPref("zh");
    }
  });
});

describe("复核（S05 第二轮）：引擎之外的细节", () => {
  const env = {
    page,
    turnId: "m1",
    startedAt: null,
    frameGate: () => ({ gate: "show" as const }),
    checkGate: () => "show" as const,
    reveal: { concealed: () => false, reveal: () => {}, focusRef: () => () => {} },
    appRef: (name: string) => ({ id: null, name }),
    color: () => null,
    openViewer: () => {},
    segTitles: new Map(),
  } as any;

  it("复制的时间列恒带日期：今天的段也写「月/日 时:分–时:分」（不受显示时省略今天日期的影响）；跨天两头都带日期", () => {
    const today = new Date();
    const at = (d: Date, h: number, m: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
    const row = (id: number, start: number, end: number) => ({
      key: `s${id}`, id, start, end, startLocal: "", endLocal: "", minutes: (end - start) / 60_000, title: `t${id}`, body: "", appNames: [],
      samples: 1, status: "summarized" as const, away: false, withheld: false, check: null, gate: "show" as const,
    });
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const rows = [row(1, at(today, 0, 5), at(today, 0, 40)), row(2, at(yesterday, 23, 30), at(today, 0, 10))];
    const [view] = segmentViews(rows, { given: 2, total: null, pages: 1, skipped: 0, gone: 0, info: [], paged: false }, env);
    const tsv = tableText(view.columns, view.rows).tsv.split("\n");
    const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
    expect(tsv[1].split("\t")[0]).toBe(`${md(today)} 00:05–00:40`);
    expect(tsv[2].split("\t")[0]).toBe(`${md(yesterday)} 23:30–${md(today)} 00:10`);
  });

  it("命中处按帧记住：同一帧、同样的词和摘录只算一次（悬停、计时、排序不再整屏重扫）", () => {
    const frame = frameRow(5, { ocrText: "前面 报价 后面 报价" });
    const item = { key: "f5", id: 5, timeLocal: "", at: null, app: "", text: "x", note: "", queries: ["报价"], segmentId: null } as any;
    const a = frameKwic({ item, frame });
    const b = frameKwic({ item, frame });
    expect(a).toBe(b);
    expect(a!.count).toBe(2);
    expect(frameKwic({ item: { ...item, queries: ["后面"] }, frame })).not.toBe(a);
    expect(frameKwic({ item })).toBeNull();
  });

  it("「显示原话」打开的列是二级列：窄栏（≤520px 藏三级列）里开关不会变成摆设", () => {
    const [view] = failViews([{ key: "f1", n: 1, rawError: "raw", error: "人话", input: {} }], false, "search_segments", [], env);
    const raw = view.columns.find((col) => col.key === "raw")!;
    expect(raw.optional).toBe(true);
    expect(raw.priority).not.toBe("tertiary");
  });
});

describe("没设计表的工具：退回旧面板", () => {
  it("生成图片、外部 MCP：.aip-ctx 灰底 + RowContext", () => {
    const html = render([part("generate_image", { count: 1, prompt: "a cat", images: [] })]);
    expect(html).toContain('class="aip-ctx aip-ctx-legacy"');
    expect(html).toContain("a cat");
    expect(html).not.toContain('class="stb"');
  });
});

describe("点开一行（受控 state 直接给 open）", () => {
  const openState = (view: string, key: string) => ({ view, views: { [view]: { sort: null, all: false, open: key, after: false, optional: false } }, focus: key });
  const renderOpen = (parts: any[], view: string, key: string, index = 0) => {
    const rows = rowsOf(parts);
    return renderToStaticMarkup(
      createElement(RowTable, {
        row: rows[index],
        page,
        turnId: "m1",
        startedAt: T0 + 86_400_000,
        segTitles: turnSegTitles(parts),
        state: openState(view, key),
        onStateChange: () => {},
      }),
    );
  };

  it("翻动态：重点步骤、代表截图（守卫 ok 的）、截图按应用；「全部 N 步」「AI 收到的全文」默认收着", () => {
    const at = (h: number, m: number) => new Date(2026, 10, 16, h, m).getTime();
    cache.set(31, frameRow(31));
    ok(31);
    rememberFullSegment(9, {
      id: 9,
      startTime: at(18, 38),
      endTime: at(19, 34),
      status: "done",
      error: null,
      result: {
        aiProvider: null,
        aiModel: null,
        outputText: null,
        categories: null,
        structuredJson: JSON.stringify({
          v: 2,
          title: "跟进改版",
          steps: [
            { start_ms: at(18, 38), end_ms: at(18, 41), label: "核对输入审计", detail: "", highlight: true },
            { start_ms: at(18, 50), end_ms: at(18, 55), label: "看邮件", detail: "", highlight: false },
          ],
          frames: [{ frame: "31", note: "Claude 中的清单" }, { frame: "32", note: "还在确认的那张" }],
        }),
      },
      samples: [],
      samplesTotal: 0,
      merged: false,
      mergeAttempted: false,
      mergePrevId: null,
      mergeDecisionReason: null,
      mergeForced: false,
      apps: [
        { appId: "chrome.exe", frames: 30 },
        { appId: "notes", frames: 10 },
      ],
    } as any);
    segCheckStore.set({ key: "k", map: new Map() });
    const parts = [
      part("search_segments", {
        count: 1,
        exclusion_key: "k",
        exclusion_check: { 9: [31] },
        segments: [{ segment_id: 9, start_local: "2026-11-16 18:38:00", end_local: "2026-11-16 19:34:00", apps: ["Google Chrome"], sample_count: 40, summary: "跟进改版\n正文要点" }],
      }),
    ];
    const html = renderOpen(parts, "all", "s9");
    expect(html).toContain('<tr class="stb-detail"');
    expect(html).toContain("<b>重点步骤</b><span>AI 标了 1 步 / 共 2 步</span>");
    expect(html).toMatch(/class="stb-dx-l stb-private">核对输入审计/);
    expect(html).not.toContain("看邮件");
    expect(html).toContain("代表截图");
    expect(html).toMatch(/class="stb-private">Claude 中的清单/);
    expect(html).not.toContain("还在确认的那张");
    expect(html).toContain("截图按应用");
    expect(html).toContain("共 40 张");
    expect(html).toMatch(/aria-expanded="false">全部 2 步/);
    expect(html).toMatch(/aria-expanded="false">AI 收到的全文 · 9 字/);
    expect(html).toContain("打开这段动态");
    expect(html).not.toContain("正文要点");
  });

  it("截图文字（按截图）：窗口标题、命中的词、AI 拿到的摘录；摘录里没有这个词时直说", () => {
    cache.set(5, frameRow(5, { ocrText: "开头无关 ……很多字…… 近7天 合计 7小时49分", windowTitle: "使用概况 - ScreenMemo" }));
    ok(5);
    const html = renderOpen([part("search_screenshots_ocr", { count: 1, frames: [brief(5, "开头无关")] }, { query: "近7天" })], "frames", "f5");
    expect(html).toMatch(/<dt>窗口<\/dt><dd><span class="stb-private">使用概况 - ScreenMemo<\/span>/);
    expect(html).toContain("AI 拿到的摘录");
    expect(html).toMatch(/class="stb-dx-ex stb-private"[^>]*>开头无关</);
    expect(html).toMatch(/摘录里没有「<span class="stb-private">近7天<\/span>」：命中处在截图的后半部分/);
    expect(html).toContain("查看这张截图");
  });

  it("没恢复的失败（原话和人话不一样）：展开是原话 + AI 给的参数，都在 .stb-private 里", () => {
    const raw = "Invalid input for search_segments: limit: Too big";
    const parts = [failed("search_segments", raw, { limit: 999 })];
    const key = rowsOf(parts)[0].members[0].key;
    const html = renderOpen(parts, "fail", key);
    expect(html).toMatch(new RegExp(`class="stb-raw stb-private">${raw}`));
    expect(html).toContain("AI 给的参数");
    expect(html).toMatch(/class="stb-raw stb-private">limit: 999/);
  });
});
