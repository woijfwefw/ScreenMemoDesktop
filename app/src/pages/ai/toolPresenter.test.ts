/**
 * toolPresenter.ts：一次调用的一句话（presentTool，D03 文案表）、时间段的叫法（rangeName）、看过的截图、脱敏、报错说法、hasContext、旧接口。
 * 周起始按系统区域：认「本周 / 上周」的用例把区域钉住（withLocale）。日期不补零（shortDate：「11/9」）。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
vi.stubGlobal("navigator", { language: "en-US" });
const { setLangPref } = await import("../../i18n");
const {
  buildTurnModel,
  callRange,
  displayToolOutput,
  maskUrl,
  mcpNames,
  presentTool,
  rangeName,
  redactToolInput,
  stepErrorText,
  toolKind,
  toolLabel,
  toolNameOf,
  toolSummary,
  toolSummaryText,
  viewedFrameIds,
} = await import("./toolPresenter");

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
/** 这一轮开始于 2026-11-17（周二）16:24:53 */
const STARTED = at(2026, 11, 17, 16, 24, 53);
const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
/** 把「系统区域」钉成 locale（weekStartDay() 读 Intl.DateTimeFormat().resolvedOptions().locale） */
function withLocale<T>(locale: string, fn: () => T): T {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...realResolved.call(this), locale };
  });
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}
/** Intl 的区间写法用细空格（U+2009）：比较时统一成普通空格 */
const plain = (value: string) => value.replace(/[   ]/g, " ");

describe("工具 → 一句话（D03 §3.3 文案表）", () => {
  it("搜索动态：有词写词；没词按时间段写整句（翻 … 的动态）；命中数单独一段", () => {
    expect(presentTool("search_segments", { query: "课程 / course" }, { count: 23 })).toEqual({
      label: "搜索动态「课程 / course」",
      detail: "23 段",
      running: "正在搜索动态「课程 / course」",
    });
    const opts = { startedAt: STARTED };
    expect(presentTool("search_segments", { start_local: "2026-11-01", end_local: "2026-11-07" }, { count: 4 }, opts)).toEqual({
      label: "翻 11/1–11/7 的动态",
      detail: "4 段",
      running: "正在翻 11/1–11/7 的动态",
    });
    expect(presentTool("search_segments", { start_local: "2026-11-15 12:00", end_local: "2026-11-15 18:00" }, null, opts).label).toBe("翻 11/15 的动态");
    // 没写起点：不带范围的整句
    expect(presentTool("search_segments", { end_local: "2026-11-15" }, null, opts).label).toBe("翻动态");
    // 还没结果：不写命中数
    expect(presentTool("search_segments", {}, undefined).detail).toBeUndefined();
    // 数字按界面语言分组
    expect(presentTool("search_segments", { query: "a" }, { count: 1317 }).detail).toBe("1,317 段");
  });

  it("动态总结：v2 结果里有标题就写标题；摘要被守卫拦下（summary_withheld）时不写；动态样本写张数", () => {
    const output = { sample_count: 8, structured_json: '{"v":2,"title":"Linear Algebra · Week 3","overall_summary":"…' };
    expect(presentTool("get_segment_result", { segment_id: 1 }, output)).toEqual({
      label: "读了动态「Linear Algebra · Week 3」的完整总结",
      running: "正在读动态「Linear Algebra · Week 3」的完整总结",
    });
    expect(presentTool("get_segment_result", { segment_id: 1 }, { ...output, summary_withheld: true }).label).toBe("读了一段动态的完整总结");
    expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 5 }).label).toBe("看了一段动态的 5 张截图");
    expect(presentTool("get_segment_samples", { segment_id: 1 }, { count: 1 }, { segTitle: "周报" }).label).toBe("看了动态「周报」的 1 张截图");
    expect(presentTool("get_segment_samples", { segment_id: 1 }, undefined, { segTitle: "周报" }).running).toBe("正在看动态「周报」的截图");
  });

  it("截图文字 / 画面内容 / 查看截图 / 细读 / 生成图片", () => {
    expect(presentTool("search_screenshots_ocr", { query: "预算" }, { count: 3 })).toMatchObject({ label: "在截图文字里找「预算」", detail: "3 处" });
    expect(presentTool("search_ai_image_meta", { query: "海报" }, { count: 2 })).toMatchObject({ label: "按画面内容找「海报」", detail: "2 张" });
    expect(presentTool("get_images", { ids: [1, 2, 3] }, undefined).running).toBe("正在看 3 张截图");
    expect(presentTool("get_images", { ids: [1, 2, 3] }, { count: 2 })).toMatchObject({ label: "看了 2 张截图" });
    expect(presentTool("get_frame_text", { ids: [1] }, { count: 1 })).toEqual({ label: "细读了 1 张截图里的文字", running: "正在细读 1 张截图里的文字" });
    expect(presentTool("get_frame_text", { ids: [1, 2] }, undefined).running).toBe("正在细读 2 张截图里的文字");
    expect(presentTool("generate_image", { prompt: "x" }, { count: 2, images: [] })).toMatchObject({ label: "生成了图片", detail: "2 张" });
  });

  it("技能、外部 MCP 工具（用设置里的服务名 / 工具名）", () => {
    expect(presentTool("use_skill", { name: "daily-review" }, { name: "daily-review" }).label).toBe("用了技能「daily-review」");
    expect(presentTool("mcp__notion__search_pages", {}, {}).label).toBe("用了「notion」的 search_pages");
    const resolve = (name: string) => (name === "mcp__notion__search_pages" ? { server: "Notion", tool: "search-pages" } : null);
    expect(presentTool("mcp__notion__search_pages", {}, {}, { mcpName: resolve }).label).toBe("用了「Notion」的 search-pages");
    expect(mcpNames("mcp__srv__a__b")).toEqual({ server: "srv", tool: "a__b" });
  });

  it("截图文字：没有搜索词 = 按时间列出截图（认得出本周就说本周）；限定了应用的写应用名", () => {
    const range = { start_local: "2026-11-16 00:00", end_local: "2026-11-17 16:24" };
    expect(presentTool("search_screenshots_ocr", { query: "", ...range }, { count: 12 })).toEqual({
      label: "列出 11/16–11/17 的截图",
      detail: "12 张",
      running: "正在列出 11/16–11/17 的截图",
    });
    expect(withLocale("zh-CN", () => presentTool("search_screenshots_ocr", { query: "", ...range }, { count: 12 }, { startedAt: STARTED }).label)).toBe("列出本周的截图");
    expect(presentTool("search_screenshots_ocr", { query: "近7天", app: "Electron", ...range }, { count: 4 })).toMatchObject({
      label: "在 Electron 的截图文字里找「近7天」",
      detail: "4 处",
      running: "正在 Electron 的截图文字里找「近7天」",
    });
    // 什么都没给：列出截图
    expect(presentTool("search_screenshots_ocr", {}, undefined).label).toBe("列出截图");
  });

  it("应用用时（get_app_usage）：优先用结果里规范化后的起止；不写命中数", () => {
    expect(toolKind("get_app_usage")).toBe("usage");
    expect(presentTool("get_app_usage", { start_local: "2026-11-16", end_local: "2026-11-17" }, { count: 6 })).toEqual({
      label: "统计了 11/16–11/17 的应用用时",
      running: "正在统计 11/16–11/17 的应用用时",
    });
    expect(presentTool("get_app_usage", {}, { start_local: "2026-11-03 00:00", end_local: "2026-11-05 00:00" }).label).toBe("统计了 11/3–11/4 的应用用时");
    expect(presentTool("get_app_usage", {}, undefined).label).toBe("统计了应用用时");
  });

  it("计划：定了 N 步计划", () => {
    expect(presentTool("update_todos", { items: [{ text: "a" }, { text: "b" }] }, { count: 2, items: [{ text: "a" }, { text: "b" }] }).label).toBe("定了 2 步计划");
  });

  it("不认识的工具也有一句话", () => {
    expect(presentTool("something_new", {}, {}).label).toBe("用了工具 something_new");
    expect(toolKind("current_time")).toBe("time");
    expect(toolKind("update_todos")).toBe("todos");
  });
});

describe("rangeName：时间段的叫法", () => {
  const range = (start: number, end: number) => ({ start, end });
  const thisWeekMon = range(at(2026, 11, 16), at(2026, 11, 17, 16, 24));
  const lastWeekMon = range(at(2026, 11, 9), at(2026, 11, 16));

  it("周一起：本周 / 上周 / 今天 / 昨天；结束写成纯日期（次日零点）的「本周」也认", () => {
    withLocale("de-DE", () => {
      expect(rangeName(thisWeekMon, STARTED)?.preset).toBe("thisWeek");
      expect(rangeName(range(at(2026, 11, 16), at(2026, 11, 18)), STARTED)?.preset).toBe("thisWeek");
      expect(rangeName(lastWeekMon, STARTED)?.preset).toBe("lastWeek");
      expect(rangeName(range(at(2026, 11, 17), STARTED), STARTED)?.preset).toBe("today");
      expect(rangeName(range(at(2026, 11, 16), at(2026, 11, 17)), STARTED)?.preset).toBe("yesterday");
      expect(rangeName(range(at(2026, 11, 2), at(2026, 11, 8)), STARTED)).toEqual({ preset: null, text: "11/2–11/7" });
    });
  });

  it("周日起：本周从 11/15 开始，同一个 11/16 起的区间就只是日期区间", () => {
    withLocale("en-US", () => {
      expect(rangeName(thisWeekMon, STARTED)).toEqual({ preset: null, text: "11/16–11/17" });
      expect(rangeName(range(at(2026, 11, 15), at(2026, 11, 17, 16, 24)), STARTED)?.preset).toBe("thisWeek");
      expect(rangeName(range(at(2026, 11, 8), at(2026, 11, 15)), STARTED)?.preset).toBe("lastWeek");
    });
  });

  it("用这一轮开始的时刻，不用现在；没给开始时刻不认预设", () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(at(2026, 11, 30, 10));
    try {
      expect(withLocale("zh-CN", () => rangeName(thisWeekMon, STARTED)?.preset)).toBe("thisWeek");
    } finally {
      spy.mockRestore();
    }
    expect(withLocale("zh-CN", () => rangeName(thisWeekMon, null))?.preset).toBeNull();
    expect(rangeName(null, STARTED)).toBeNull();
  });

  it("英文：区间按 Intl 写（不是 3/4 这种会被读反的写法）", () => {
    setLangPref("en");
    try {
      expect(plain(rangeName(range(at(2026, 11, 2), at(2026, 11, 8)), STARTED)!.text)).toBe("Nov 2 – 7");
    } finally {
      setLangPref("zh");
    }
  });

  it("callRange：parseLocal 口径（纯日期的结束取次日零点；没写结束到这一轮开始；没写 / 读不懂起点 → null）", () => {
    expect(callRange("search_segments", { start_local: "2026-11-09", end_local: "2026-11-15" }, null, STARTED)).toEqual(range(at(2026, 11, 9), at(2026, 11, 16)));
    expect(callRange("search_segments", { start_local: "2026-11-17 00:00" }, null, STARTED)).toEqual(range(at(2026, 11, 17), STARTED));
    expect(callRange("search_segments", { end_local: "2026-11-15" }, null, STARTED)).toBeNull();
    expect(callRange("search_segments", { start_local: "上周" }, null, STARTED)).toBeNull();
    expect(callRange("search_segments", { start_local: "2026-11-17 00:00" }, null, null)).toBeNull();
  });
});

describe("看过的截图（缩略图条）", () => {
  it("get_images 用筛查后的 frame_ids；get_frame_text 用 frames[].id；检索结果不算「看过」", () => {
    expect(viewedFrameIds("get_images", { ids: [1, 2, 3] }, { frame_ids: [1, 3] })).toEqual([1, 3]);
    expect(viewedFrameIds("get_frame_text", { ids: [5] }, { frames: [{ id: 5 }, { id: 5 }] })).toEqual([5]);
    // 还在跑：按请求的 id（组件只显示证据缓存里有的帧，缓存只收守卫放行的）
    expect(viewedFrameIds("get_images", { ids: [7, 8] }, undefined)).toEqual([7, 8]);
    expect(viewedFrameIds("search_screenshots_ocr", {}, { frames: [{ id: 1 }] })).toEqual([]);
  });
});

describe("原始调用：脱敏", () => {
  it("MCP 配置的请求头只留名字，URL 查询参数值打码", () => {
    const input = { action: "upsert", name: "Notion", url: "https://mcp.example.com/sse?token=abc&x=1", headers: { Authorization: "Bearer secret" } };
    const redacted = redactToolInput("configure_mcp_server", input) as any;
    expect(redacted.headers).toEqual({ Authorization: "***" });
    expect(redacted.url).toBe("https://mcp.example.com/sse?token=***&x=***");
    expect(JSON.stringify(redacted)).not.toContain("secret");
    // 原参数不被改动
    expect(input.headers.Authorization).toBe("Bearer secret");
  });

  it("导入配置（config_json）里的请求头也打码；解析不了就整段不显示", () => {
    const config = JSON.stringify({ mcpServers: { a: { url: "https://x.dev/mcp?key=k", headers: { "X-Key": "k1" } } } });
    const redacted = redactToolInput("configure_mcp_server", { action: "import_json", config_json: config }) as any;
    expect(redacted.config_json).not.toContain("k1");
    expect(redacted.config_json).toContain("X-Key");
    expect((redactToolInput("configure_mcp_server", { config_json: "{oops" }) as any).config_json).toBe("***");
    expect(redactToolInput("search_segments", { query: "a" })).toEqual({ query: "a" });
    expect(maskUrl("https://a.dev/x")).toBe("https://a.dev/x");
  });

  it("结果去掉重放用的内部字段", () => {
    expect(displayToolOutput({ count: 1, exclusion_key: "k", exclusion_check: { 1: [2] } })).toEqual({ count: 1 });
  });
});

describe("步骤上的报错说法（stepErrorText）", () => {
  it("参数没通过校验：只说「参数不对，没有执行」，不出现工具名和校验器原句", () => {
    for (const raw of [
      "Invalid input for search_segments: limit: Too big: expected number to be <=50",
      "Invalid input for tool search_screenshots_ocr: Type validation failed: Value: {}.\nError message: query: Too small",
      "Invalid input for get_segment_result: 缺少 segment_id（数字）。按工具说明改好参数后再调用",
    ]) {
      const text = stepErrorText(raw);
      expect(text).toBe("参数不对，没有执行");
      expect(text).not.toMatch(/Invalid|search_|get_/);
    }
  });

  it("其余照旧按界面语言重说（chatErrorText）", () => {
    expect(stepErrorText("动态事件 #7 不存在")).toBe("动态事件 #7 不存在");
    expect(stepErrorText("执行失败")).toBe("执行失败");
  });

  it("失败的步骤：error 是人话、rawError 是原句", () => {
    const step = buildTurnModel(
      [{ type: "tool-search_segments", toolCallId: "z", state: "output-error", rawInput: { limit: 100 }, errorText: "Invalid input for search_segments: limit: Too big" }],
      { running: false },
    ).tools[0];
    expect([step.status, step.error, step.rawError]).toEqual(["error", "参数不对，没有执行", "Invalid input for search_segments: limit: Too big"]);
  });
});

describe("步骤能不能展开「交给 AI 的内容」（hasContext）", () => {
  const stepOf = (part: Record<string, unknown>, running = false) => buildTurnModel([part as any], { running }).tools[0];
  it("运行中、改 MCP 设置的步骤不能展开；完成的可以；失败的也可以（看 AI 收到的报错原句）", () => {
    expect(stepOf({ type: "tool-search_screenshots_ocr", toolCallId: "a", state: "output-error", errorText: "x" }).hasContext).toBe(true);
    expect(stepOf({ type: "tool-search_screenshots_ocr", toolCallId: "b", state: "output-available", output: { error: "x" } }).hasContext).toBe(true);
    expect(stepOf({ type: "tool-search_screenshots_ocr", toolCallId: "c", state: "input-available", input: { query: "q" } }, true).hasContext).toBe(false);
    expect(
      stepOf({ type: "tool-configure_mcp_server", toolCallId: "d", state: "output-available", input: { action: "enable" }, output: { ok: true } }).hasContext,
    ).toBe(false);
    expect(stepOf({ type: "tool-search_screenshots_ocr", toolCallId: "e", state: "output-available", input: { query: "q" }, output: { count: 0, frames: [] } }).hasContext).toBe(true);
  });
});

describe("旧接口（契约）", () => {
  it("已知工具有名字，MCP 工具显示服务里的工具名", () => {
    expect(toolLabel("search_segments")).toBeTruthy();
    expect(toolLabel("mcp__server__do_it")).toContain("do_it");
  });
  it("报错的调用摘要是错误原句；拒绝执行有摘要", () => {
    expect(toolSummary({ type: "tool-search_segments", state: "output-error", errorText: "x" })).toBe("x");
    expect(toolSummary({ type: "tool-configure_mcp_server", state: "output-denied" })).toBe("用户拒绝执行");
    expect(toolSummaryText({ type: "tool-configure_mcp_server", state: "output-denied" })).toBe("已拒绝");
  });
  it("dynamic-tool 也认得出工具名", () => {
    expect(toolNameOf({ type: "dynamic-tool", toolName: "mcp__a__b" })).toBe("mcp__a__b");
    expect(toolNameOf({ type: "tool-get_images" })).toBe("get_images");
    expect(toolNameOf({ type: "text" })).toBe("");
  });
  it("界面上的摘要（toolSummaryText）跟界面语言走；落库留痕的 toolSummary 仍是中文原句", async () => {
    const part = { type: "tool-search_segments", state: "output-available", input: { query: "Figma" }, output: { count: 3, total_count: 9 } };
    expect(toolSummaryText(part)).toBe("「Figma」 · 返回 3 条（共 9 条）");
    const { setLangPref } = await import("../../i18n");
    setLangPref("en");
    try {
      expect(toolSummaryText(part)).toBe('"Figma" · 3 returned (9 in total)');
      expect(toolSummaryText({ type: "tool-get_images", state: "output-available", input: { ids: [1, 2] }, output: { count: 2 } })).toBe("2 loaded");
      expect(toolSummary(part)).toContain("返回 3 条");
    } finally {
      setLangPref("zh");
    }
  });
});
