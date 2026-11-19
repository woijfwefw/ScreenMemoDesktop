/**
 * 「交给 AI 的内容」的纯逻辑（toolContext.ts）：每个工具交给模型的那一份写成什么条目、什么说明；
 * 什么时候没有这块（和 ToolStep.hasContext 一致）；说明只读数字字段；英文单复数。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
vi.mock("../../platform", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p, Channel: class {} }));

const i18n = await import("../../i18n");
const { mcpResultText, needsClamp, readableText, stepContext } = await import("./toolContext");
const { buildTurnModel } = await import("./toolPresenter");
const { modelVisibleOutput } = await import("../../ai/toolPayload");
const { default: PROCESS_EN } = await import("./strings/process");

type Opts = import("./toolContext").StepContextOptions;
type Ctx = NonNullable<ReturnType<typeof stepContext>>;

const API: Opts = { cli: false, rulesChanged: false };
const done = (name: string, output: unknown, input: unknown = {}, id = name) => ({
  type: `tool-${name}`,
  toolCallId: id,
  state: "output-available",
  input,
  output,
});
const ctxOf = (name: string, output: unknown, input: unknown = {}, opts: Opts = API) => stepContext(done(name, output, input) as any, opts) as Ctx;
/** S05 之前的那一份：去掉只加的字段（facts、usage、segmentResult 的 stepItems 等、描述的 frameIds、动态的 sampleCount 等），旧字段照旧逐个比 */
const old = (ctx: any): any => {
  if (!ctx) return ctx;
  const { facts: _f, usage: _u, stepItems: _s, truncated: _t, maxChars: _m, startMs: _a, endMs: _b, appNames: _n, ...rest } = ctx;
  if (rest.kind === "descriptions") rest.items = rest.items.map(({ frameIds: _i, ...d }: any) => d);
  if (rest.kind === "segments") rest.segments = rest.segments.map(({ sampleCount: _c, status: _st, categories: _cat, ...seg }: any) => seg);
  if (rest.kind === "segmentResult") {
    const { sampleCount: _c, status: _st, categories: _cat, ...seg } = rest.segment;
    rest.segment = seg;
  }
  return rest;
};
const notesOf = (name: string, output: unknown, input: unknown = {}, opts: Opts = API) => ctxOf(name, output, input, opts).notes;
const at = (h: number, m: number) => new Date(2026, 10, 16, h, m).getTime();

afterEach(() => {
  i18n.setLangPref("zh");
});

/* ---------- 说明的中文原文（B10 表） ---------- */
const N = {
  excluded1: "另有 1 帧来自排除的网站，截图和文字都没有发给 AI",
  excludedN: "另有 {count} 帧来自排除的网站，截图和文字都没有发给 AI",
  desc1: "涉及这些截图的 1 条图片描述也没有发",
  descN: "涉及这些截图的 {count} 条图片描述也没有发",
  deleted1: "另有 1 帧截图已删除，无法确认来源，没有发给 AI",
  deletedN: "另有 {count} 帧截图已删除，无法确认来源，没有发给 AI",
  segs1: "其中 1 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）",
  segsN: "其中 {count} 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）",
  withheldSeg: "摘要没有发给 AI，只发了时间和应用",
  unverified1: "1 条图片描述无法确认，没有发给 AI",
  unverifiedN: "{count} 条图片描述无法确认，没有发给 AI",
  total1: "共匹配 1 条，这次交给 AI {count} 条",
  totalN: "共匹配 {total} 条，这次交给 AI {count} 条",
  truncated: "内容较长，只给了 AI 前 {n} 个字",
  resultWithheld: "这段动态的标题和正文没有发给 AI（涉及排除的网站或无法确认的截图），只发了不涉及这些截图的经过和图片描述",
  resultWithheldAll: "这段动态的文字都没有发给 AI（涉及排除的网站或无法确认的截图），只发了时间等基本信息",
  seenExcluded1: "这段动态看过的截图里有 1 帧来自排除的网站，涉及它的内容没有发给 AI",
  seenExcludedN: "这段动态看过的截图里有 {count} 帧来自排除的网站，涉及它们的内容没有发给 AI",
  seenDeleted1: "这段动态看过的 1 张截图已删除，无法确认来源",
  seenDeletedN: "这段动态看过的 {count} 张截图已删除，无法确认来源",
  mainPoints: "这里只列主要内容",
  sent1: "这一轮把这 1 张截图发给了 AI",
  sentN: "这一轮把这 {count} 张截图发给了 AI",
  requested: "调用时请求把这些截图发给 AI；当时读不出来的会跳过",
  noneSent: "这次没有发送任何截图",
  gone1: "另有 1 张截图已删除或读不出来，没有发送",
  goneN: "另有 {count} 张截图已删除或读不出来，没有发送",
  unchecked: "当时无法确认这些截图是否还在，一张也没有发送",
  noVision: "当前模型不能看图，截图没有发送",
  apiImages: "截图只在这一轮发给 AI；之后的轮次只告诉它当时看过几张",
  cli: "本机 CLI 模型之后的轮次不会再拿到；换成 API 模型接着聊时会重新带上",
  cliKeyed: "本机 CLI 模型之后的轮次不会再拿到；换成 API 模型接着聊时会按那时的排除规则重新带上",
  cliImages: "本机 CLI 模型之后的轮次不会再拿到这些截图；换成 API 模型接着聊时只告诉它当时看过几张",
  cliTruncated: "内容太长，本机 CLI 模型只拿到了前面一部分",
  rulesChanged: "排除规则后来改过：之后的轮次会按新规则重新筛，发给 AI 的可能比这里少",
  generate: "AI 只收到了提示词和图片保存的位置，看不到图片本身",
  subagents: "各个助手自己查了什么没有记录，这里是它们交回的结果",
  notLoaded1: "另外 1 张超出了一次能处理的张数，这次没有处理",
  notLoadedN: "另外 {count} 张超出了一次能处理的张数，这次没有处理",
  usageTotal1: "这段时间一共 1 张截图，合计约 {d}",
  usageTotalN: "这段时间一共 {count} 张截图，合计约 {d}",
  usageShots1: "这段时间一共 1 张截图",
  usageShotsN: "这段时间一共 {count} 张截图",
  usageEmpty: "这段时间没有截图记录",
  usageUntimed: "这段时间截图太多，没有估算时长，只给了截图数",
  usageMethod: "时长按截图估算：锁屏、离开、暂停记录的时间不算",
  usageApps: "各应用用时",
  usageDays: "每天合计",
};
const P = {
  cap: "交给 AI 的内容",
  toggle: "查看这次交给 AI 的内容",
  more: "再显示 {n} 条",
  fewer: "少显示一些",
  less: "收起全文",
  pending: "正在确认能否显示…",
  gone1: "1 条现在不再显示：涉及排除的网站、已删除的截图，或者无法确认",
  goneN: "{count} 条现在不再显示：涉及排除的网站、已删除的截图，或者无法确认",
  empty: "这次没有结果，AI 拿到的是空列表",
  prompt: "提示词",
  keywords: "关键词：{list}",
  note: "备注：{note}",
  image: "[图片：AI 收到的是编码后的文字，看不到画面]",
  openSegment: "在动态里打开这一段",
  concealed: "这段文字可能含敏感内容，已按你的设置遮住",
  reveal: "仍然显示",
  reasoning: "{name} · 推理",
};
const fill = (key: string, vars: Record<string, string | number>) => i18n.tf(key, vars);

const frames = [
  { id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: "Invoice #2231 due Friday", note: "报销" },
  { id: 6, time_local: "2026-11-16 13:06:00", app: "Chrome", excerpt: "Invoice list" },
];

describe("什么时候没有「交给 AI 的内容」", () => {
  it("没跑完、报错、MCP ok:false、改 MCP 设置、计划、看时间：null", () => {
    expect(stepContext({ type: "tool-search_segments", state: "input-available", input: {} } as any, API)).toBeNull();
    expect(stepContext({ type: "tool-search_segments", state: "output-error", errorText: "x" } as any, API)).toBeNull();
    expect(stepContext(done("search_segments", { error: "boom" }) as any, API)).toBeNull();
    expect(stepContext(done("mcp__notion__search", { ok: false, error: "denied" }) as any, API)).toBeNull();
    expect(stepContext(done("configure_mcp_server", { ok: true, action: "enable" }) as any, API)).toBeNull();
    expect(stepContext(done("update_todos", { count: 1, items: [] }) as any, API)).toBeNull();
    expect(stepContext(done("current_time", { now_local: "2026-11-16 13:05:00" }) as any, API)).toBeNull();
  });

  it("和过程行的 ToolStep.hasContext 一致（每个工具名）", () => {
    const names = [
      "search_segments",
      "get_segment_result",
      "get_segment_samples",
      "search_screenshots_ocr",
      "search_ai_image_meta",
      "get_images",
      "get_frame_text",
      "generate_image",
      "use_skill",
      "list_mcp_servers",
      "preview_mcp_config_import",
      "sync_mcp_server",
      "set_mcp_tool_options",
      "delegate_subagents",
      "configure_mcp_server",
      "mcp__notion__search_pages",
      "something_new",
    ];
    const parts = names.flatMap((name) => [
      done(name, { count: 0 }, {}, `${name}:ok`),
      done(name, { error: "boom" }, {}, `${name}:err`),
      { type: `tool-${name}`, toolCallId: `${name}:fail`, state: "output-error", errorText: "x" },
    ]);
    for (const part of parts) {
      const step = buildTurnModel([part as any], { running: false }).tools[0];
      // 完成的：和 stepContext 不为 null 一致；失败的也能展开（面板里只列 AI 收到的报错原句，没有条目），改 MCP 设置的除外
      const failed = step.status === "error" && step.kind !== "mcpConfig";
      expect(step.hasContext, part.toolCallId).toBe(stepContext(part as any, API) !== null || failed);
      if (step.status === "error") expect(stepContext(part as any, API), part.toolCallId).toBeNull();
    }
    // 每个能展开的工具确实有内容
    expect(names.filter((name) => name !== "configure_mcp_server").every((name) => stepContext(done(name, { count: 0 }) as any, API) !== null)).toBe(true);
    // 运行中：两边都没有
    const running = { type: "tool-get_images", toolCallId: "r", state: "input-available", input: { ids: [1] } };
    expect(buildTurnModel([running as any], { running: true }).tools[0].hasContext).toBe(false);
    expect(stepContext(running as any, API)).toBeNull();
  });
});

describe("界面上的条目只读发给模型的那一份", () => {
  /** 去掉只给守卫用的筛查依据（check）：剩下的条目和说明只能来自 modelVisibleOutput */
  const visible = (ctx: Ctx | null) => JSON.parse(JSON.stringify(ctx, (key, value) => (key === "check" ? undefined : value)));
  const outputs: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["search_segments", { count: 1, exclusion_key: "k", segments: [{ segment_id: 1, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], summary: "看网课\n线性代数" }], exclusion_check: { 1: [3] } }, {}],
    ["get_segment_result", { segment_id: 1, exclusion_key: "k", output_text: "看网课\n线性代数", structured_json: "", exclusion_check: [3] }, {}],
    ["search_screenshots_ocr", { count: 2, total_count: 9, exclusion_key: "k", frames }, { query: "invoice" }],
    ["search_ai_image_meta", { count: 1, exclusion_key: "k", matches: [{ segment_id: 1, description: "slides", frame_ids: [3] }], exclusion_check: { segments: { 1: [3] }, ranges: [["3", "3"]] } }, {}],
    ["list_mcp_servers", { tool: "list_mcp_servers", ok: true, count: 1, exclusion_key: "k", servers: [{ name: "Notion" }] }, {}],
  ];
  it.each(outputs)("%s", (name, output, input) => {
    const full = ctxOf(name, output, input);
    const stripped = ctxOf(name, modelVisibleOutput(output), input);
    expect(visible(full)).toEqual(visible(stripped));
  });
  it("其它工具：条目就是 modelVisibleOutput 的可读版", () => {
    const output = { tool: "sync_mcp_server", tools_changed: true, count: 2, exclusion_key: "k", duration_ms: 3 };
    expect(old(ctxOf("sync_mcp_server", output))).toEqual({ kind: "text", blocks: [{ text: readableText(modelVisibleOutput(output)) }], notes: [] });
  });
});

describe("每个工具", () => {
  it("search_segments：标题 / 正文拆开；没发的摘要没有字；筛查依据；被扣下几段、共匹配几条", () => {
    const output = {
      count: 6,
      total_count: 30,
      exclusion_key: "k1",
      skipped_segments: 2,
      skipped_note: "写给模型的原句",
      segments: [
        { segment_id: 1, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome", "Code"], summary: "\n# 看网课\n看线性代数网课。\n经过：13:05 看视频" },
        { segment_id: 2, start_local: "2026-11-16 14:00:00", end_local: "2026-11-16 14:10:00", apps: ["Chrome"], summary_withheld: true },
      ],
      exclusion_check: { 1: [3, 4] },
    };
    const ctx = ctxOf("search_segments", output);
    expect(ctx.kind).toBe("segments");
    if (ctx.kind !== "segments") return;
    expect(ctx.segments[0]).toMatchObject({ id: 1, title: "看网课", body: "看线性代数网课。\n经过：13:05 看视频", apps: ["Chrome", "Code"], withheld: false, check: { key: "k1", ids: [3, 4] } });
    expect(ctx.segments[1]).toMatchObject({ id: 2, title: "", body: "", withheld: true, check: null });
    expect(ctx.notes).toEqual([fill(N.segsN, { count: 2 }), fill(N.totalN, { total: 30, count: 6 })]);
    // 写给模型的说明原句从不显示
    expect(JSON.stringify(ctx)).not.toContain("写给模型的原句");
    expect(notesOf("search_segments", { count: 0, total_count: 1, segments: [] })).toEqual([fill(N.total1, { count: 0 })]);
    expect(notesOf("search_segments", { count: 3, total_count: 3, segments: [] })).toEqual([]);
  });

  it("截图文字：高亮词 = 检索词；排除的网站 / 删了的帧各一句；细读是全文", () => {
    const ctx = ctxOf("search_screenshots_ocr", { count: 2, total_count: 2, frames, skipped_excluded: 2, skipped_deleted: 3 }, { query: " invoice " });
    expect(ctx).toMatchObject({ kind: "frames", full: false, highlight: "invoice" });
    if (ctx.kind !== "frames") return;
    expect(ctx.frames[0]).toEqual({ id: 5, timeLocal: "2026-11-16 13:05:00", app: "Chrome", text: "Invoice #2231 due Friday", note: "报销" });
    expect(ctx.frames[1].note).toBe("");
    expect(ctx.notes).toEqual([fill(N.excludedN, { count: 2 }), fill(N.deletedN, { count: 3 })]);
    expect(ctxOf("get_frame_text", { count: 1, frames: [frames[0]], skipped_excluded: 1 })).toMatchObject({ kind: "frames", full: true, notes: [N.excluded1] });
    expect(old(ctxOf("get_segment_samples", { count: 0, frames: [] }))).toEqual({ kind: "frames", frames: [], full: false, notes: [] });
  });

  it("get_segment_result：v2 给标题、正文（总结 + 记下的）和经过；截断时写字数；摘要没发时什么文字都没有", () => {
    const v2 = JSON.stringify({
      v: 2,
      title: "Linear Algebra · Week 3",
      overall_summary: "看完 3 个视频",
      notes: ["测验 8/10"],
      steps: [
        { start_ms: at(13, 5), end_ms: at(13, 20), label: "看视频", detail: "特征值" },
        { start_ms: "x", end_ms: at(13, 30), label: "做测验", detail: "" },
      ],
      frames: [],
      image_descriptions: [],
    });
    const ctx = ctxOf("get_segment_result", { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", output_text: "x", structured_json: v2, exclusion_key: "k", exclusion_check: [1, 2] });
    expect(ctx.kind).toBe("segmentResult");
    if (ctx.kind !== "segmentResult") return;
    expect(ctx.segment).toMatchObject({ id: 7, title: "Linear Algebra · Week 3", body: "看完 3 个视频\n测验 8/10", withheld: false, check: { key: "k", ids: [1, 2] } });
    expect(ctx.steps).toEqual(["13:05–13:20 看视频 — 特征值", "做测验"]);
    expect(ctx.notes).toEqual([N.mainPoints]);

    // 不是 v2：第一行是标题
    const legacy = ctxOf("get_segment_result", { segment_id: 7, output_text: "## 看网课\n正文", structured_json: "" });
    expect(legacy).toMatchObject({ segment: { title: "看网课", body: "正文" }, steps: [], notes: [] });

    i18n.setLangPref("en");
    const truncated = notesOf("get_segment_result", { segment_id: 7, output_text: "a", structured_json: "", truncated: true }, { max_chars: 12000 });
    expect(truncated).toEqual(["This was long, so the AI got only the first 12,000 characters"]);
    i18n.setLangPref("zh");
    expect(notesOf("get_segment_result", { segment_id: 7, output_text: "a", truncated: true }, {})).toEqual([fill(N.truncated, { n: (12000).toLocaleString("zh-CN") })]);

    // 摘要没发、v2 能拆：标题正文没有，发出去的那几步经过照列；筛查依据收窄到这几步截图范围里看过的截图
    const withheld = ctxOf("get_segment_result", {
      segment_id: 7,
      output_text: "",
      structured_json: JSON.stringify({
        v: 2,
        steps: [
          { start_ms: at(13, 5), end_ms: at(13, 6), label: "看视频", detail: "", from_frame: "2", to_frame: "3" },
          { start_ms: at(13, 8), end_ms: at(13, 9), label: "记笔记", detail: "", from_frame: "9" },
        ],
        frames: [],
        image_descriptions: [],
      }),
      summary_withheld: true,
      skipped_excluded: 1,
      skipped_deleted: 2,
      exclusion_key: "k",
      exclusion_check: [1, 2, 3, 5, 9],
    });
    expect(withheld).toMatchObject({ segment: { title: "", body: "", withheld: true, check: { key: "k", ids: [2, 3, 9] } } });
    if (withheld.kind !== "segmentResult") return;
    expect(withheld.steps).toEqual(["13:05–13:06 看视频", "13:08–13:09 记笔记"]);
    expect(withheld.notes).toEqual([N.resultWithheld, N.seenExcluded1, fill(N.seenDeletedN, { count: 2 }), N.mainPoints]);

    // 老格式 / 读不出来：整条没发（structured_json 是空的），不说「发了经过」
    const nothing = ctxOf("get_segment_result", { segment_id: 7, output_text: "", structured_json: "", summary_withheld: true, skipped_excluded: 1 });
    expect(nothing).toMatchObject({ segment: { title: "", body: "", withheld: true }, steps: [] });
    expect(nothing.notes).toEqual([N.resultWithheldAll, N.seenExcluded1]);
    // 截断了读不出来：发了一部分，列不出来，只说列的是主要内容
    const cut = notesOf("get_segment_result", { segment_id: 7, output_text: "", structured_json: '{"v":2,"steps":[{"lab', summary_withheld: true, truncated: true });
    expect(cut).toEqual([N.resultWithheld, fill(N.truncated, { n: (12000).toLocaleString("zh-CN") }), N.mainPoints]);
  });

  it("图片描述：关键词；涉及排除网站 / 无法确认的几条；筛查依据按段", () => {
    const ctx = ctxOf("search_ai_image_meta", {
      count: 1,
      total_count: 5,
      exclusion_key: "k",
      skipped_excluded: 1,
      skipped_descriptions: 2,
      skipped_deleted: 1,
      unverified_descriptions: 2,
      matches: [{ segment_id: 3, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:05:00", apps: ["Chrome"], description: "海报", keywords: ["poster", "sale"], frame_ids: [7] }],
      exclusion_check: { segments: { 3: [7, 8] }, ranges: [["7", "8"]] },
    });
    expect(ctx.kind).toBe("descriptions");
    if (ctx.kind !== "descriptions") return;
    expect(old(ctx).items[0]).toEqual({
      segmentId: 3,
      startLocal: "2026-11-16 13:00:00",
      endLocal: "2026-11-16 13:05:00",
      apps: ["Chrome"],
      text: "海报",
      keywords: ["poster", "sale"],
      check: { key: "k", ids: [7, 8] },
    });
    expect(ctx.notes).toEqual([N.excluded1, fill(N.descN, { count: 2 }), N.deleted1, fill(N.unverifiedN, { count: 2 }), fill(N.totalN, { total: 5, count: 1 })]);
    // 老结果没有筛查依据
    const legacy = ctxOf("search_ai_image_meta", { count: 1, matches: [{ segment_id: 3, description: "x" }] });
    expect(legacy.kind === "descriptions" && legacy.items[0].check).toBeNull();
  });

  it("查看截图：这次会话记下了发了哪几张就按记下的写；没记下（重开过）写成「请求发送的」上限；不能看图只有一句", () => {
    const output = { count: 2, frame_ids: [4, 5], exclusion_key: "k", skipped_excluded: 1 };
    const sent = { ids: [4, 5], skipped: 1, gone: 2, unchecked: false, unsure: false };
    expect(old(ctxOf("get_images", output, {}, { ...API, imagesSent: sent }))).toEqual({
      kind: "images",
      frameIds: [4, 5],
      notes: [fill(N.sentN, { count: 2 }), fill(N.goneN, { count: 2 }), N.excluded1, N.apiImages],
    });
    expect(old(ctxOf("get_images", output))).toEqual({ kind: "images", frameIds: [4, 5], notes: [N.requested, N.excluded1, N.apiImages] });
    expect(notesOf("get_images", output, {}, { ...API, imagesSent: { ...sent, ids: [], gone: 0, skipped: 0, unchecked: true } })).toEqual([N.noneSent, N.unchecked, N.apiImages]);
    expect(notesOf("get_images", output, {}, { ...API, imagesSent: { ...sent, ids: [4], gone: 0, skipped: 0 } })).toEqual([N.sent1, N.apiImages]);
    const noVision = ctxOf("get_images", output, {}, { ...API, imagesSent: { ids: [], skipped: 0, gone: 0, unchecked: false, unsure: false, noVision: true } });
    expect(old(noVision)).toEqual({ kind: "images", frameIds: [], notes: [N.noVision] });
    // 本机 CLI：CLI 之后拿不到；换成 API 模型接着聊时只告诉它看过几张
    const cli = notesOf("get_images", output, {}, { cli: true, rulesChanged: false, imagesSent: sent });
    expect(cli).toContain(N.cliImages);
    expect(cli).not.toContain(N.apiImages);
    expect(cli).not.toContain(N.cliKeyed);
    // 排除规则后来改过：查看截图不写这句（截图只在这一轮发）
    expect(notesOf("get_images", output, {}, { cli: false, rulesChanged: true })).not.toContain(N.rulesChanged);
  });

  it("一次只处理前几张：多给的 id（not_loaded_ids）写一句「另外 N 张这次没有处理」", () => {
    const sent = { ids: [4], skipped: 0, gone: 0, unchecked: false, unsure: false };
    expect(notesOf("get_images", { count: 1, frame_ids: [4], not_loaded_ids: [7, 8] }, {}, { ...API, imagesSent: sent })).toEqual([
      N.sent1,
      fill(N.notLoadedN, { count: 2 }),
      N.apiImages,
    ]);
    expect(notesOf("get_images", { count: 1, frame_ids: [4], not_loaded_ids: [7] })).toContain(N.notLoaded1);
    const text = notesOf("get_frame_text", { count: 1, frames: [], not_loaded_ids: [9, 10, 11], not_loaded_note: "给模型的原句" });
    expect(text).toEqual([fill(N.notLoadedN, { count: 3 })]);
    expect(text.join("")).not.toContain("给模型的原句");
  });

  it("应用用时（get_app_usage）：每个应用一行「应用 · 时长 · 张数」，按天的每天一行；写给模型的说明不显示", () => {
    const ctx = ctxOf("get_app_usage", {
      tool: "get_app_usage",
      count: 3,
      screenshots: 420,
      total_minutes: 125.4,
      apps: [
        { app: "Figma", app_id: "com.figma", minutes: 64.6, screenshots: 300, segments: 4 },
        { app: "", app_id: "com.example.tool", minutes: 60.3, screenshots: 119, segments: 0 },
        { app: "Notes", app_id: "notes", minutes: 0.4, screenshots: 1, segments: 0 },
      ],
      days: [{ date: "2026-11-16", minutes: 125.4, screenshots: 420, top_apps: [] }],
      method_note: "给模型的原句",
    });
    expect(old(ctx)).toEqual({
      kind: "text",
      blocks: [
        { label: N.usageApps, text: "Figma · 1 小时 5 分 · 300 张截图\ncom.example.tool · 1 小时 0 分 · 119 张截图\nNotes · 不到 1 分钟 · 1 张截图" },
        { label: N.usageDays, text: "2026-11-16 · 2 小时 5 分 · 420 张截图" },
      ],
      notes: [fill(N.usageTotalN, { count: 420, d: "2 小时 5 分" }), N.usageMethod],
    });
    expect(JSON.stringify(ctx)).not.toContain("给模型的原句");
    // 截图太多没估时长；没有截图
    expect(notesOf("get_app_usage", { count: 1, screenshots: 9000, total_minutes: null, apps: [{ app: "A", minutes: null, screenshots: 9000 }] })).toEqual([
      fill(N.usageShotsN, { count: 9000 }),
      N.usageUntimed,
      N.usageMethod,
    ]);
    expect(old(ctxOf("get_app_usage", { count: 0, screenshots: 0, total_minutes: 0, apps: [] }))).toEqual({ kind: "text", blocks: [], notes: [N.usageEmpty, N.usageMethod] });
  });

  it("生成图片、技能、外部 MCP、子代理、其它工具", () => {
    expect(old(ctxOf("generate_image", { count: 1, prompt: "a cat", images: [{ path: "/x.png" }] }))).toEqual({
      kind: "text",
      blocks: [{ label: P.prompt, text: "a cat" }],
      notes: [N.generate],
    });
    expect(old(ctxOf("use_skill", { ok: true, name: "daily", content: "# Daily\nsteps", files: ["a.md", { path: "b.md" }] }))).toEqual({
      kind: "text",
      blocks: [
        { label: "daily", text: "# Daily\nsteps" },
        { label: "文件", text: "a.md\nb.md" },
      ],
      notes: [],
    });
    expect(ctxOf("use_skill", { name: "daily", content: "x", files: [] })).toMatchObject({ blocks: [{ label: "daily", text: "x" }] });
    const mcp = ctxOf("mcp__notion__search", { tool: "mcp__notion__search", ok: true, result: { content: [{ type: "text", text: "Page A" }, { type: "image", data: "AAAA" }] } });
    expect(old(mcp)).toEqual({ kind: "text", blocks: [{ text: `Page A\n\n${P.image}` }], notes: [] });
    // 只给了 structuredContent（content 是空的）：模型收到的是它，不能说成空列表
    const structured = ctxOf("mcp__notion__search", { ok: true, result: { content: [], structuredContent: { items: [{ title: "Q3 plan" }] } } });
    expect(old(structured)).toEqual({ kind: "text", blocks: [{ text: "items:\n  - title: Q3 plan" }], notes: [] });
    const subagents = ctxOf("delegate_subagents", {
      ok: false,
      count: 2,
      results: [
        { name: "助手 A", ok: true, content: "找到 3 段", reasoning: "截图文字里有「周会 10:00」" },
        { name: "助手 B", ok: false, error: "动态事件 #9 不存在" },
        { name: "助手 C", ok: true, content: "没找到", reasoning: "  " },
      ],
    });
    // 推理也交回给了主模型（这个工具没有 toModelOutput，整份结果都发了）：一起列出来
    expect(old(subagents)).toEqual({
      kind: "text",
      blocks: [
        { label: "助手 A", text: "找到 3 段" },
        { label: fill(P.reasoning, { name: "助手 A" }), text: "截图文字里有「周会 10:00」" },
        { label: "助手 B", text: "没完成：动态事件 #9 不存在" },
        { label: "助手 C", text: "没找到" },
      ],
      notes: [N.subagents],
    });
  });

  it("本机 CLI：每种都说之后的轮次拿不到、换成 API 模型会重新带上；太长加截断说明；排除规则改过、有指纹的结果写（CLI 的也写）", () => {
    const CLI: Opts = { cli: true, rulesChanged: false };
    for (const [name, output] of [
      ["search_segments", { count: 0, segments: [] }],
      ["get_segment_result", { segment_id: 1, output_text: "x" }],
      ["search_screenshots_ocr", { count: 0, frames: [] }],
      ["search_ai_image_meta", { count: 0, matches: [] }],
      ["generate_image", { prompt: "x" }],
      ["mcp__a__b", { ok: true, result: { content: [] } }],
      ["list_mcp_servers", { ok: true, servers: [] }],
    ] as const) {
      expect(notesOf(name, output, {}, CLI), name).toContain(N.cli);
      expect(notesOf(name, output, {}, API), name).not.toContain(N.cli);
    }
    const huge = { count: 1, frames: [{ id: 1, time_local: "2026-11-16 13:05:00", app: "x", excerpt: "a".repeat(400_001) }] };
    expect(notesOf("get_frame_text", huge, {}, CLI)).toEqual([N.cli, N.cliTruncated]);
    // 只有记了指纹的（JSON 工具）、规则真的改过才写；CLI 的结果换成 API 模型接着聊时也按新规则重放，一样写
    const keyed = { count: 0, frames: [], exclusion_key: "old" };
    expect(notesOf("get_frame_text", keyed, {}, { cli: false, rulesChanged: true })).toEqual([N.rulesChanged]);
    expect(notesOf("get_frame_text", keyed, {}, { cli: false, rulesChanged: false })).toEqual([]);
    expect(notesOf("get_frame_text", keyed, {}, { cli: true, rulesChanged: false })).toEqual([N.cliKeyed]);
    expect(notesOf("get_frame_text", keyed, {}, { cli: true, rulesChanged: true })).toEqual([N.cliKeyed, N.rulesChanged]);
    expect(notesOf("get_frame_text", { count: 0, frames: [] }, {}, { cli: false, rulesChanged: true })).toEqual([]);
  });
});

describe("通用可读化", () => {
  it("readableText：省略工具名、耗时、ok:true；URL 查询参数和请求头打码；嵌套缩进", () => {
    const text = readableText({
      tool: "list_mcp_servers",
      ok: true,
      duration_ms: 12,
      exclusion_key: "k",
      count: 1,
      servers: [{ name: "Notion", url: "https://mcp.example.com/sse?token=abc", headers: { Authorization: "Bearer secret" }, tools: [] }],
    });
    expect(text).toBe(
      ["count: 1", "servers:", "  - name: Notion", "    url: https://mcp.example.com/sse?token=***", "    headers:", "      Authorization: ***", "    tools: []"].join("\n"),
    );
    expect(text).not.toContain("secret");
    expect(text).not.toContain("abc");
    expect(readableText({ ok: false, error: "x" })).toBe("ok: false\nerror: x");
    expect(readableText(["a", 2])).toBe("- a\n- 2");
    expect(readableText("plain")).toBe("plain");
  });

  it("mcpResultText：文字原样拼起来，图片写成看不到画面，资源写文字或地址；没有 content 时可读化", () => {
    expect(mcpResultText({ content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] })).toBe("A\n\nB");
    expect(mcpResultText({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] })).toBe(P.image);
    expect(mcpResultText({ content: [{ type: "resource", resource: { uri: "file:///a.txt" } }, { type: "resource", resource: { uri: "u", text: "T" } }] })).toBe("file:///a.txt\n\nT");
    expect(mcpResultText({ rows: 2 })).toBe("rows: 2");
    // structuredContent：文字里没有原样写过一遍时接在后面；写过了不重复；什么字都没有时可读化整个结果
    expect(mcpResultText({ content: [{ type: "text", text: "A" }], structuredContent: { n: 1 } })).toBe("A\n\nn: 1");
    expect(mcpResultText({ content: [{ type: "text", text: '{ "n": 1 }' }], structuredContent: { n: 1 } })).toBe('{ "n": 1 }');
    expect(mcpResultText({ content: [], structuredContent: { n: 1 } })).toBe("n: 1");
    expect(mcpResultText({ content: [], isError: false })).toBe("content: []\nisError: false");
  });

  it("needsClamp：超过 180 字或 3 行", () => {
    expect(needsClamp("a".repeat(180))).toBe(false);
    expect(needsClamp("a".repeat(181))).toBe(true);
    expect(needsClamp("1\n2\n3")).toBe(false);
    expect(needsClamp("1\n2\n3\n4")).toBe(true);
  });
});

describe("英文", () => {
  const keys = [...Object.values(N), ...Object.values(P)];

  it("每一句都有英文", () => {
    for (const key of keys) expect(PROCESS_EN[key], key).toBeTruthy();
    // 沿用的词条（核心词典 / 这个模块已有的）
    i18n.setLangPref("en");
    for (const key of ["显示全部", "文件", "、", "没完成：{e}", "截图 {time} · {app}"]) expect(i18n.t(key), key).not.toBe(key);
  });

  it("数到 1 和数到 2 的英文分单复数", () => {
    const pairs: [string, string, Record<string, number>][] = [
      [N.excluded1, N.excludedN, { count: 2 }],
      [N.desc1, N.descN, { count: 2 }],
      [N.deleted1, N.deletedN, { count: 2 }],
      [N.segs1, N.segsN, { count: 2 }],
      [N.unverified1, N.unverifiedN, { count: 2 }],
      [N.total1, N.totalN, { total: 2, count: 1 }],
      [N.seenExcluded1, N.seenExcludedN, { count: 2 }],
      [N.seenDeleted1, N.seenDeletedN, { count: 2 }],
      [N.sent1, N.sentN, { count: 2 }],
      [N.gone1, N.goneN, { count: 2 }],
      [P.gone1, P.goneN, { count: 2 }],
      [N.notLoaded1, N.notLoadedN, { count: 2 }],
      [N.usageShots1, N.usageShotsN, { count: 2 }],
    ];
    i18n.setLangPref("en");
    for (const [one, many, vars] of pairs) {
      const a = i18n.tf(one, { count: 1 });
      const b = i18n.tf(many, vars);
      expect(a, one).not.toBe(b.replace(/\b2\b/, "1"));
      expect(b, many).not.toMatch(/[一-鿿]/);
    }
    expect(notesOf("search_segments", { count: 0, skipped_segments: 1, segments: [] })).toEqual([
      "1 Moment's summary wasn't sent to the AI (it involves an excluded site, or couldn't be checked)",
    ]);
    expect(notesOf("get_images", { frame_ids: [1, 2] }, {}, { ...API, imagesSent: { ids: [1, 2], skipped: 0, gone: 0, unchecked: false, unsure: false } })[0]).toBe(
      "Sent these 2 screenshots to the AI in this turn",
    );
  });
});

describe("S05 表格用的字段（只加不改）", () => {
  it("search_segments：样本数、有没有摘要（summary_status）、类别；摘要没发的也算有摘要", () => {
    const ctx = ctxOf("search_segments", {
      count: 3,
      total_count: 9,
      has_more: true,
      segments: [
        { segment_id: 1, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], sample_count: 12, categories: ["开发"], summary: "标题\n正文" },
        { segment_id: 2, start_local: "2026-11-16 14:00:00", end_local: "2026-11-16 14:05:00", apps: [], sample_count: 3, summary_status: "failed" },
        { segment_id: 3, start_local: "2026-11-16 15:00:00", end_local: "2026-11-16 15:05:00", apps: ["Chrome"], sample_count: 1, summary_withheld: true },
      ],
    });
    if (ctx.kind !== "segments") throw new Error(ctx.kind);
    expect(ctx.segments.map((s) => [s.sampleCount, s.status, s.categories])).toEqual([
      [12, "summarized", ["开发"]],
      [3, "failed", []],
      [1, "summarized", []],
    ]);
    expect(ctx.facts).toMatchObject({ count: 3, total: 9, hasMore: true, cliNote: null, notLoaded: 0 });
    // 旧字段不变
    expect(ctx.segments[0]).toMatchObject({ id: 1, title: "标题", body: "正文", withheld: false });
    expect(ctxOf("search_segments", { segments: [{ segment_id: 4, start_local: "x", end_local: "y" }] })).toMatchObject({
      segments: [{ sampleCount: null, status: "none", categories: [] }],
    });
  });

  it("图片描述带 frame_ids；查看截图 / 细读带 not_loaded 个数", () => {
    const ctx = ctxOf("search_ai_image_meta", { count: 1, matches: [{ segment_id: 3, description: "海报", frame_ids: [7, 7, 8, "x"] }] });
    expect(ctx.kind === "descriptions" && ctx.items[0].frameIds).toEqual([7, 8]);
    expect(ctxOf("get_frame_text", { count: 1, frames: [], not_loaded_ids: [4, 5] }).facts.notLoaded).toBe(2);
  });

  it("get_segment_result：每一步（重点、起止截图）、应用、起止；截断读不成 JSON 时取截断前完整的那几步", () => {
    const steps = [
      { start_ms: at(13, 5), end_ms: at(13, 20), label: "看视频", detail: "特征值", highlight: true, from_frame: "11", to_frame: "12" },
      { start_ms: at(13, 20), end_ms: at(13, 30), label: "做测验", detail: "", highlight: false },
    ];
    const json = JSON.stringify({ v: 2, title: "学线代", overall_summary: "总结", steps, apps: ["Chrome", "Notes"] });
    const ctx = ctxOf("get_segment_result", { segment_id: 7, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 14:00:00", structured_json: json });
    if (ctx.kind !== "segmentResult") throw new Error(ctx.kind);
    expect(ctx.stepItems).toEqual([
      { start: at(13, 5), end: at(13, 20), label: "看视频", detail: "特征值", highlight: true, fromFrame: 11, toFrame: 12 },
      { start: at(13, 20), end: at(13, 30), label: "做测验", detail: "", highlight: false, fromFrame: null, toFrame: null },
    ]);
    expect(ctx).toMatchObject({ truncated: false, maxChars: null, startMs: at(13, 0), endMs: at(14, 0), appNames: ["Chrome", "Notes"] });
    // 截断：structured_json 在第二步中间断开 → 只有第一步
    const cut = json.slice(0, json.indexOf("做测验") + 2);
    const truncated = ctxOf("get_segment_result", { segment_id: 7, structured_json: cut, truncated: true }, { max_chars: 5000 });
    if (truncated.kind !== "segmentResult") throw new Error(truncated.kind);
    expect(truncated.stepItems.map((s) => s.label)).toEqual(["看视频"]);
    expect(truncated).toMatchObject({ truncated: true, maxChars: 5000 });
    // 摘要没发：不给应用名（标题、正文本来就没有）
    const withheld = ctxOf("get_segment_result", { segment_id: 7, summary_withheld: true, structured_json: json });
    expect(withheld).toMatchObject({ appNames: [], segment: { title: "", status: "summarized", sampleCount: null } });
  });

  it("get_app_usage：结构化读数（应用、按天、其余截图、没对上应用）；写给模型的说明不在里面", () => {
    const ctx = ctxOf("get_app_usage", {
      start_local: "2026-11-16 00:00",
      end_local: "2026-11-17 00:00",
      screenshots: 420,
      summarized_segments: 5,
      total_minutes: 125.4,
      apps: [{ app: "Figma", app_id: "com.figma", minutes: 64.6, screenshots: 300, segments: 4 }],
      days: [{ date: "2026-11-16", minutes: 125.4, screenshots: 420, top_apps: [{ app: "Figma", minutes: 64.6 }] }],
      other_screenshots: 120,
      method_note: "给模型的原句",
    });
    if (ctx.kind !== "text") throw new Error(ctx.kind);
    expect(ctx.usage).toEqual({
      start: new Date(2026, 10, 16).getTime(),
      end: new Date(2026, 10, 17).getTime(),
      totalMinutes: 125.4,
      screenshots: 420,
      summarizedSegments: 5,
      apps: [{ appId: "com.figma", app: "Figma", minutes: 64.6, screenshots: 300, segments: 4 }],
      days: [{ date: "2026-11-16", minutes: 125.4, screenshots: 420, topApps: [{ app: "Figma", minutes: 64.6 }] }],
      other: 120,
      appNote: false,
    });
    expect(JSON.stringify(ctx.usage)).not.toContain("给模型的原句");
    const none = ctxOf("get_app_usage", { screenshots: 3, total_minutes: null, apps: [], app_note: "没有" });
    expect(none.kind === "text" && none.usage).toMatchObject({ totalMinutes: null, appNote: true, apps: [] });
    expect(none.kind === "text" && none.usage?.days).toBeUndefined();
    // 别的文字工具没有 usage
    expect(ctxOf("generate_image", { prompt: "x" })).not.toHaveProperty("usage");
  });

  it("facts 里的 CLI / 规则句子和 notes 里的同一句", () => {
    const keyed = { count: 1, frames: [], exclusion_key: "k" };
    const ctx = ctxOf("get_frame_text", keyed, {}, { cli: true, rulesChanged: true });
    expect(ctx.facts).toMatchObject({ cliNote: N.cliKeyed, cliCut: null, rulesChanged: N.rulesChanged });
    expect(ctx.notes).toEqual([N.cliKeyed, N.rulesChanged]);
    const api = ctxOf("get_frame_text", keyed);
    expect(api.facts).toMatchObject({ cliNote: null, cliCut: null, rulesChanged: null });
  });
});
