/**
 * 「本对话详情」里的「模型上下文」一节（ModelContext.tsx，挂在 ChatDetails 里）真的挂载（react-dom/client，DOM 是 testing/miniDom）：
 * - 默认选最新一轮有记录的；段按发送顺序；界面骨架里没有 JSON 痕迹（原文 .aia-cx-text、用户自己装的 .aia-cx-private、
 *   RowContext .aip-ctx 里面是 AI 收到的原文 / 内容，不算）；没有原生下拉框；
 * - 每段 button[aria-expanded][aria-controls] → div[role=region][aria-labelledby]；原文展开时才按 hash 读（loadTexts）；
 *   工具清单按人话列，技能 / 外接 MCP 标 .aia-cx-private；工具结果每一行名字 .aia-cx-step-l，点开是 RowContext；
 * - 「在过程里看 ›」只在那条回答的过程列表挂着时出现，点了发 processReveal 请求（覆盖式右栏先关）；
 * - detailsFocus（页脚 ⋯ 进来的）：选中那一轮、只滚 .aia-body、键盘触发的焦点到 #aia-cx-h；同一个请求只处理一次；id 找不到按轮号；
 * - 老轮次：「这一轮没有记录模型上下文」+「看下一轮会发什么」→ 预计（没有模型 / 算好了）；
 * - 选择器的选项只写轮次和时刻（不写提问）、没有记录的标出来、最后是「下一轮（预计）」；
 * - 进度条和合计差得多时那一句说明（F18）；英文界面没有漏翻的中文；
 * - 页脚 ⋯ 菜单那一项：调 layout.showContext(turnId, { focus, index })，键盘触发（detail 0）focus 为真；turnIndexOf 的轮号。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom, miniEvent, setMiniLayout, type MiniElement, type MiniNode } from "../../testing/miniDom";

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

const { createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const i18n = await import("../../i18n");
const { serializeToolCatalog } = await import("../../ai/contextManifest");
const { AiPageContext, AiChatContext, createStore } = await import("./context");
const { ChatDetails } = await import("./ChatDetails");
const { ContextMenuItem, turnIndexOf } = await import("./AnswerFooter");
const { processRevealConsumers, processRevealStore } = await import("./processReveal");

type ContextManifest = import("../../ai/contextManifest").ContextManifest;

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
afterAll(async () => {
  await settle();
  dom.uninstall();
});
afterEach(() => {
  i18n.setLangPref("zh");
  processRevealConsumers.set({});
  processRevealStore.set(null);
  setMiniLayout(null);
});

/* ---------------- 夹具 ---------------- */

const T0 = new Date(2026, 10, 16, 14, 22).getTime();
const SYSTEM_HASH = "aaaaaaaaaaaaaa-120";
const TOOLS_HASH = "bbbbbbbbbbbbbb-300";
const SYSTEM_TEXT = '你是 ScreenMemo 的屏幕记忆助手。\n画图时写 ```chart-v1\n{"type":"bar","series":[{"name":"x"}]}\n```';
const TOOLS_TEXT = serializeToolCatalog([
  {
    name: "search_segments",
    description: "Search the user's Moments by time and keyword.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query"] },
    source: "builtin",
    tokens: 420,
  },
  { name: "use_skill", description: "Skills: invoice-helper", inputSchema: { type: "object", properties: { name: { type: "string" } } }, source: "skill", tokens: 90 },
  { name: "mcp__notion__search", description: "Search my Notion", inputSchema: { type: "object", properties: {} }, source: "mcp", tokens: 60 },
]);

function manifest(over: Partial<ContextManifest> = {}): ContextManifest {
  return {
    v: 1,
    path: "api",
    cliKind: null,
    protocol: "openai-compatible",
    capturedAt: T0,
    capTokens: 100_000,
    windowTokens: 120_000,
    windowSource: "declared",
    requests: { count: 3, first: 6_000, last: 9_000, firstReported: 6_402, lastReported: 9_118 },
    system: { tokens: 2_300, text: { hash: SYSTEM_HASH, truncated: false } },
    tools: { tokens: 2_900, count: 3, text: { hash: TOOLS_HASH, truncated: false }, deferred: false },
    summary: null,
    history: { tokens: 400, groups: [[100, 300, 0, 0, 0]], earlier: null, textOnly: false },
    user: { tokens: 120, text: 80, scope: 0, time: 40, images: 0, files: 0 },
    results: { tokens: 2_000, calls: { c1: [1_200, 0], c2: [800, 1] }, more: null, own: 300, reported: null },
    cliExtra: null,
    ...over,
  };
}

const seg = (id: number) => ({ segment_id: id, start_local: "2026-11-16 13:00:00", end_local: "2026-11-16 13:30:00", apps: ["Chrome"], summary_withheld: true });
function messages(context: ContextManifest | null = manifest()) {
  return [
    { id: "u1", role: "user", parts: [{ type: "text", text: "上周我在 Figma 上做了什么？" }], metadata: { sentAt: T0 - 3_600_000 } },
    { id: "a1", role: "assistant", parts: [{ type: "text", text: "你改了设计稿。" }], metadata: { startedAt: T0 - 3_600_000, finishedAt: T0 - 3_590_000 } },
    { id: "u2", role: "user", parts: [{ type: "text", text: "那这周呢？" }], metadata: { sentAt: T0 } },
    {
      id: "a2",
      role: "assistant",
      parts: [
        { type: "tool-search_segments", toolCallId: "c1", state: "output-available", input: { query: "Figma" }, output: { count: 2, segments: [seg(1), seg(2)] } },
        {
          type: "tool-get_frame_text",
          toolCallId: "c2",
          state: "output-available",
          input: { ids: [5] },
          output: { count: 1, frames: [{ id: 5, time_local: "2026-11-16 13:05:00", app: "Chrome", excerpt: "Invoice list" }] },
        },
        { type: "text", text: "这周你主要在改首页。" },
      ],
      metadata: { startedAt: T0, finishedAt: T0 + 60_000, ...(context ? { context } : {}) },
    },
  ];
}

type Opts = {
  visible?: any[];
  focus?: any;
  asideMode?: "docked" | "overlay";
  usedTokens?: number;
  preview?: () => Promise<any>;
  busy?: boolean;
  compacting?: boolean;
  loadTexts?: (hashes: readonly string[]) => Promise<Map<string, any>>;
};

function setup(opts: Opts = {}) {
  const loadTexts = vi.fn(opts.loadTexts ?? (async (hashes: readonly string[]) => {
    const all = new Map<string, any>([
      [SYSTEM_HASH, { hash: SYSTEM_HASH, kind: "system", body: SYSTEM_TEXT }],
      [TOOLS_HASH, { hash: TOOLS_HASH, kind: "tools", body: TOOLS_TEXT }],
    ]);
    return new Map(hashes.filter((x) => all.has(x)).map((x) => [x, all.get(x)]));
  }));
  const previewNext = vi.fn(opts.preview ?? (async () => ({ status: "no-model" })));
  const modelContext = { loadTexts, previewNext };
  const closeAside = vi.fn();
  const showContext = vi.fn();
  const visible = opts.visible ?? messages();
  let activeId: number | null = 7;
  const makePage = (focus: any) =>
    ({
      layout: { backToTabs: vi.fn(), detailsFocus: focus ?? null, asideMode: opts.asideMode ?? "docked", closeAside, showContext },
      conversations: { activeId, exportConversation: vi.fn(), remove: vi.fn() },
      toast: { show: vi.fn() },
      model: { label: "gpt" },
      integrations: { mcpServers: [] },
      scope: { chips: [], attachments: [], resolved: { summary: "" } },
      evidence: { getFrame: () => undefined, collectFrames: () => {}, framesVersion: 0, hover: createStore(null) },
      appName: (x: string | null) => x ?? "",
      icons: {},
      nav: { openViewer: vi.fn(), openSegment: vi.fn(), locateInTimeline: vi.fn() },
      registerEscapeLayer: () => () => {},
    }) as any;
  const chat = {
    messages: visible,
    visibleMessages: visible,
    busy: !!opts.busy,
    conversationUsage: { inputTokens: 30_000, outputTokens: 900 },
    contextPercent: 10,
    usedTokens: opts.usedTokens ?? 9_000,
    capTokens: 100_000,
    canCompact: false,
    compacting: !!opts.compacting,
    compactNow: vi.fn(),
    fallbackMeta: {},
    tokenParts: { user: 0, assistant: 0, reasoning: 0, tools: 0 },
    modelContext,
  } as any;
  let chatValue = chat;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  /** over：换对话（activeId）、换 chat 的字段（比如流式时每次新建的 modelContext、换了对话的消息） */
  const render = (focus: any, over: { activeId?: number | null; chat?: Record<string, unknown> } = {}) => {
    if ("activeId" in over) activeId = over.activeId ?? null;
    if (over.chat) chatValue = { ...chatValue, ...over.chat };
    flushSync(() =>
      root.render(
        h(AiPageContext.Provider, { value: makePage(focus) }, h(AiChatContext.Provider, { value: chatValue }, h("aside", { className: "ta aia" }, h(ChatDetails)))),
      ),
    );
  };
  render(opts.focus);
  const section = () => container.querySelector("section.aia-cx") as MiniElement;
  const $$ = (selector: string) => container.querySelectorAll(selector) as MiniElement[];
  const rowBy = (kind: string) => container.querySelectorAll(".aia-cx-sec").find((el) => el.getAttribute("data-kind") === kind)?.querySelector("button.aia-cx-row") as MiniElement;
  const click = async (el: MiniElement | null | undefined) => {
    if (!el) throw new Error("没有这个元素");
    flushSync(() => el.click());
    await settle();
  };
  return { container, section, $$, rowBy, click, render, loadTexts, previewNext, modelContext, closeAside, showContext, unmount: () => flushSync(() => root.unmount()) };
}

/** 一棵子树的文字，跳过这些类的子树（AI 收到的原文、用户自己装的、RowContext 的内容） */
function skeletonText(node: MiniNode, skip = ["aia-cx-text", "aia-cx-private", "aip-ctx", "aia-cx-q", "aia-cx-hq", "aia-cx-step-l"]): string {
  const el = node as MiniElement;
  const cls = el.getAttribute?.("class") ?? "";
  if (cls && skip.some((name) => cls.split(/\s+/).includes(name))) return "";
  if (node.nodeType === 3) return (node as any).data ?? (node as any).textContent ?? "";
  return node.childNodes.map((child) => skeletonText(child, skip)).join(" ");
}

/* ---------------- 测试 ---------------- */

describe("有记录的一轮", () => {
  it("默认选最新一轮有记录的；段按发送顺序；合计、服务商报告、请求次数；骨架里没有 JSON；没有原生下拉框", async () => {
    const t = setup();
    await settle();
    const section = t.section();
    expect(section).toBeTruthy();
    expect(section.querySelector(".aia-cx-q")?.textContent).toBe("那这周呢？");
    expect(t.$$(".aia-cx-sec").map((el) => el.getAttribute("data-kind"))).toEqual(["system", "tools", "history", "user", "results"]);
    expect(section.querySelector(".aia-cx-total")?.textContent).toContain("tokens");
    const text = section.textContent ?? "";
    expect(text).toContain("服务商报告：第一次 6,402 · 最后一次 9,118 tokens");
    expect(text).toContain("这一轮发给 AI 3 次");
    expect(text).toContain("到这里会自动压缩");
    expect(text).toContain("token 数按字数估算");
    expect(t.container.querySelectorAll("select")).toHaveLength(0);
    // 分段条只是画给眼睛看的
    expect(section.querySelector(".aia-cx-bar")?.getAttribute("aria-hidden")).toBe("true");
    // 原来进度条下面那 4 行明细没了
    expect(t.container.textContent).not.toContain("你的消息");
    for (const kind of ["system", "tools", "history", "user", "results"]) await t.click(t.rowBy(kind));
    const skeleton = skeletonText(section);
    expect(skeleton).not.toMatch(/\{"|":|\[\{|"type"|properties/);
    t.unmount();
  });

  it("每段 aria-expanded / aria-controls → role=region；原文展开时才按 hash 读，原样显示（里面的格式示例也照原样）", async () => {
    const t = setup();
    await settle();
    expect(t.loadTexts).not.toHaveBeenCalled();
    const row = t.rowBy("system");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.getAttribute("aria-controls")).toBeNull();
    await t.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    const region = t.container.querySelectorAll("[role]").find((el) => el.getAttribute("role") === "region")!;
    expect(row.getAttribute("aria-controls")).toBe(region.id);
    expect(region.getAttribute("aria-labelledby")).toBe(row.id);
    expect(t.loadTexts).toHaveBeenCalledWith([SYSTEM_HASH]);
    await settle();
    expect(region.textContent).toContain("AI 收到的就是这段原文");
    const body = region.querySelector(".aia-cx-text")!;
    expect(body.textContent).toBe(SYSTEM_TEXT);
    // 中文界面不加「这段说明是中文写的」
    expect(region.textContent).not.toContain("这段说明是中文写的");
    await t.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(t.container.querySelectorAll(".aia-cx-region")).toHaveLength(0);
    t.unmount();
  });

  it("工具清单按人话：人话名 + 原名、参数说明；技能、外接 MCP 整条 .aia-cx-private 并标出来", async () => {
    const t = setup();
    await settle();
    await t.click(t.rowBy("tools"));
    await settle();
    const tools = t.$$(".aia-cx-tool");
    expect(tools).toHaveLength(3);
    expect(tools[0].querySelector(".aia-cx-tool-n")?.textContent).toBe("搜索动态");
    expect(tools[0].querySelector(".aia-cx-tool-id")?.textContent).toBe("search_segments");
    expect(tools[0].querySelector(".aia-cx-tool-p")?.textContent).toBe("参数：query（文字，必填） · limit（整数，1–50）");
    expect(tools[0].querySelectorAll(".aia-cx-private")).toHaveLength(0);
    expect(tools[1].textContent).toContain("你装的技能");
    expect(tools[1].querySelector(".aia-cx-tool-n")?.getAttribute("class")).toContain("aia-cx-private");
    expect(tools[2].textContent).toContain("外接 MCP");
    expect(tools[2].querySelector(".aia-cx-tool-p")?.textContent).toBe("没有参数");
    t.unmount();
  });

  it("之前的对话：第 1 轮 + 提问（.aia-cx-hq，完整文字在 title）；工具结果：行名 .aia-cx-step-l，点开是 RowContext；AI 自己写的那一行", async () => {
    const t = setup();
    await settle();
    await t.click(t.rowBy("history"));
    const hrow = t.$$("button.aia-cx-hrow")[0];
    expect(hrow.textContent).toContain("第 1 轮");
    expect(hrow.querySelector(".aia-cx-hq")?.getAttribute("title")).toBe("上周我在 Figma 上做了什么？");
    await t.click(hrow);
    expect(t.container.querySelector(".aia-cx-hbody")?.textContent).toContain("你改了设计稿。");

    await t.click(t.rowBy("results"));
    const labels = t.$$(".aia-cx-step-l").map((el) => el.textContent);
    expect(labels.length).toBe(2);
    const srow = t.$$("button.aia-cx-srow")[0];
    expect(srow.getAttribute("aria-expanded")).toBe("false");
    await t.click(srow);
    expect(srow.getAttribute("aria-expanded")).toBe("true");
    const ctx = t.container.querySelector(".aia-cx-ctx")!;
    expect(ctx.getAttribute("role")).toBe("group");
    expect(ctx.querySelectorAll(".aip-ctx-item").length).toBeGreaterThan(0);
    expect(t.section().textContent).toContain("AI 每一步写下的思路和调用");
    t.unmount();
  });

  it("「在过程里看 ›」只在那条回答的过程列表挂着时出现；点了发请求（覆盖式右栏先关）", async () => {
    const t = setup({ asideMode: "overlay" });
    await settle();
    await t.click(t.rowBy("results"));
    await t.click(t.$$("button.aia-cx-srow")[0]);
    expect(t.$$("button.aia-cx-reveal")).toHaveLength(0);
    flushSync(() => processRevealConsumers.set({ a2: 1 }));
    await settle();
    const link = t.$$("button.aia-cx-reveal")[0];
    expect(link?.textContent).toBe("在过程里看");
    await t.click(link);
    expect(t.closeAside).toHaveBeenCalledTimes(1);
    expect(processRevealStore.get()).toMatchObject({ turnId: "a2", toolCallId: "c1" });
    t.unmount();
  });
});

describe("从页脚进来（detailsFocus）", () => {
  it("选中那一轮、只滚 .aia-body、键盘触发的焦点到标题；同一个请求不再处理；id 找不到按轮号", async () => {
    setMiniLayout((el) => {
      const cls = el.getAttribute("class") ?? "";
      if (cls === "aia-body") return { rect: { left: 0, top: 100, width: 320, height: 600 } };
      if (cls.includes("aia-cx") && el.localName === "section") return { rect: { left: 0, top: 400, width: 320, height: 300 } };
      return null;
    });
    const focus = { turnId: "a1", index: 1, focus: true, seq: 1 };
    const t = setup({ focus });
    await settle();
    expect(t.section().textContent).toContain("这一轮没有记录模型上下文");
    expect(document.activeElement?.id).toBe("aia-cx-h");
    const body = t.container.querySelector(".aia-body")!;
    expect(body.scrollTop).toBe(292);

    // 同一个请求（比如右栏重画）：不再滚、不再移焦点
    body.scrollTop = 0;
    (document.activeElement as MiniElement).blur();
    t.render(focus);
    await settle();
    expect(body.scrollTop).toBe(0);
    expect(document.activeElement?.id).not.toBe("aia-cx-h");

    // 鼠标点的（focus false）、id 已经变了（nanoid → db_）：按轮号找到第 2 轮，不移焦点
    t.render({ turnId: "gone", index: 2, focus: false, seq: 2 });
    await settle();
    expect(t.section().querySelector(".aia-cx-q")?.textContent).toBe("那这周呢？");
    expect(t.$$(".aia-cx-sec")).toHaveLength(5);
    expect(document.activeElement?.id).not.toBe("aia-cx-h");
    t.unmount();
  });
});

describe("老轮次和下一轮（预计）", () => {
  it("没有记录：说明 +「看下一轮会发什么」→ 预计；还没选模型时说一句", async () => {
    const t = setup({ visible: messages(null) });
    await settle();
    // 一轮都没有记录：默认就是预计
    expect(t.previewNext).toHaveBeenCalledTimes(1);
    expect(t.section().textContent).toContain("还没有选模型，没法估算");
    t.unmount();

    const old = setup({ visible: messages(null), focus: { turnId: "a2", index: 2, focus: false, seq: 1 } });
    await settle();
    const text = old.section().textContent ?? "";
    expect(text).toContain("这一轮没有记录模型上下文");
    expect(text).toContain("只有这次更新之后的新回答才会记录");
    expect(old.$$(".aia-cx-sec")).toHaveLength(0);
    const next = old.$$("button.aia-link").find((b) => b.textContent === "看下一轮会发什么");
    await old.click(next);
    expect(old.previewNext).toHaveBeenCalled();
    expect(old.section().textContent).toContain("还没有选模型，没法估算");
    old.unmount();
  });

  it("预计算好了：说明那一句、没有「你问」和「工具结果」；你下一句话会加在这里；正在回答时不算", async () => {
    const preview = manifest({ requests: { count: 1, first: 5_000, last: 5_000, firstReported: null, lastReported: null }, results: { tokens: 0, calls: {}, more: null, own: 0, reported: null } });
    const t = setup({ visible: messages(null), preview: async () => ({ status: "ready", preview: { manifest: preview, texts: [{ hash: SYSTEM_HASH, kind: "system", body: SYSTEM_TEXT }] } }) });
    await settle();
    const section = t.section();
    expect(section.textContent).toContain("按现在的设置和对话估算");
    expect(section.querySelector(".aia-cx-q")).toBeNull();
    expect(t.$$(".aia-cx-sec").map((el) => el.getAttribute("data-kind"))).toEqual(["system", "tools", "history", "user"]);
    expect(section.textContent).not.toContain("服务商报告");
    await t.click(t.rowBy("user"));
    expect(section.textContent).toContain("你下一句话会加在这里");
    // 预计带回来的原文直接用，不再去读
    await t.click(t.rowBy("system"));
    expect(t.loadTexts).not.toHaveBeenCalled();
    expect(section.querySelector(".aia-cx-text")?.textContent).toBe(SYSTEM_TEXT);
    expect(section.textContent, "大小都知道时不说").not.toContain("合计没算");
    t.unmount();

    // CLI 的预计、这段对话里还没实测过「Codex 自己加的」：那一段写「不知道」，合计下面说一句没算它
    const cli = manifest({
      path: "cli",
      cliKind: "codex",
      protocol: "cli",
      requests: { count: 1, first: 5_000, last: 5_000, firstReported: null, lastReported: null },
      results: { tokens: 0, calls: {}, more: null, own: 0, reported: null },
      cliExtra: { tokens: null, basis: "unknown", text: null },
    });
    const c = setup({ visible: messages(null), preview: async () => ({ status: "ready", preview: { manifest: cli, texts: [] } }) });
    await settle();
    expect(c.$$(".aia-cx-sec").map((el) => el.getAttribute("data-kind"))).toEqual(["cli", "system", "tools", "history", "user"]);
    expect(c.rowBy("cli").textContent).toContain("不知道");
    expect(c.$$(".aia-cx-sub").map((el) => el.textContent)).toContain("合计没算「Codex 自己加的」：那部分大小不知道");
    c.unmount();

    // 刚发出去、回答还没开始（最后一条是你问）：默认预计，但正在回答时不算
    const busy = setup({ visible: messages(null).slice(0, 3), busy: true });
    await settle();
    expect(busy.previewNext).not.toHaveBeenCalled();
    expect(busy.section().textContent).toContain("等这一轮回答完再估算");
    busy.unmount();
    // 回答已经开始、清单还没抓到：默认选这一轮，写「还在进行」
    const running = setup({ visible: messages(null), busy: true });
    await settle();
    expect(running.section().textContent).toContain("还在进行，数字会随着每一步更新");
    expect(running.$$(".aia-cx-sec")).toHaveLength(0);
    running.unmount();
  });

  it("选择器：选项只写轮次和时刻（不写提问），没有记录的标出来，最后是「下一轮（预计）」", async () => {
    // 列表要锚在看得见的触发器上（零尺寸的触发器算滚出视口，列表立刻收起）
    setMiniLayout((el) => ((el.getAttribute("class") ?? "").includes("ui-select-trigger") ? { rect: { left: 900, top: 200, width: 300, height: 28 } } : null));
    const t = setup({ visible: [...messages(null).slice(0, 2), ...messages().slice(2)] });
    await settle();
    const trigger = t.section().querySelector("button.ui-select-trigger")!;
    expect(trigger.getAttribute("aria-label")).toBe("选择轮次");
    flushSync(() => trigger.click());
    await settle();
    const labels = document.querySelectorAll("li").filter((el) => el.getAttribute("role") === "option").map((el) => el.textContent ?? "");
    expect(labels).toHaveLength(3);
    expect(labels[0]).toMatch(/^第 1 轮 · .+ · 没有记录$/);
    expect(labels[1]).toMatch(/^第 2 轮 · /);
    expect(labels[1]).not.toContain("没有记录");
    expect(labels[2]).toBe("下一轮（预计）");
    expect(labels.join(" ")).not.toMatch(/Figma|这周/);
    // 选「下一轮（预计）」
    const option = document.querySelectorAll("li").filter((el) => el.getAttribute("role") === "option")[2];
    flushSync(() => option.click());
    await settle();
    expect(t.previewNext).toHaveBeenCalled();
    t.unmount();
  });
});

describe("和进度条对不上时的说明（F18）、英文", () => {
  it("合计和「上下文」进度条差 ≥ 窗口 1% 才说一句", async () => {
    const far = setup({ usedTokens: 1_000 });
    await settle();
    expect(far.container.querySelector(".aia-dt-note")?.textContent).toBe("这里只算对话内容；下面的模型上下文还包括给 AI 的说明和工具");
    far.unmount();
    // 进度条比模型上下文大（本机 CLI 不带之前的工具结果）：换一句，不说「还包括说明和工具」
    const over = setup({ usedTokens: 60_000 });
    await settle();
    expect(over.container.querySelector(".aia-dt-note")?.textContent).toBe("这里按存下的全部对话估算；下面的模型上下文只算 AI 实际收到的部分");
    over.unmount();
    // 合计 = 2300 + 2900 + 400 + 120 + 2300 = 8020
    const near = setup({ usedTokens: 8_000 });
    await settle();
    expect(near.container.querySelector(".aia-dt-note")).toBeNull();
    near.unmount();
  });

  it("英文界面：骨架里没有漏翻的中文；非中文界面说明一句「这段说明是中文写的」", async () => {
    i18n.setLangPref("en");
    const t = setup();
    await settle();
    for (const kind of ["system", "tools", "history", "user", "results"]) await t.click(t.rowBy(kind));
    await settle();
    await t.click(t.$$("button.aia-cx-hrow")[0]);
    const skeleton = skeletonText(t.section());
    expect(skeleton).toContain("Model context");
    expect(skeleton).toContain("These instructions are written in Chinese");
    expect(skeleton).not.toMatch(/[一-鿿]/);
    t.unmount();
  });
});

describe("流式重画、换对话、压缩中", () => {
  it("读不到 / 读失败的原文：modelContext 每次流式更新都换引用也不跟着重读；失败的按退避自己再读", async () => {
    // 读不到（原文没存下）：展开时读一次；之后 20 次新的 modelContext（流式时约 25 次 / 秒）都不再读
    const missing = setup({ loadTexts: async () => new Map() });
    await settle();
    await missing.click(missing.rowBy("system"));
    await settle();
    expect(missing.loadTexts).toHaveBeenCalledTimes(1);
    expect(missing.section().textContent).toContain("原文没有留下");
    for (let i = 0; i < 20; i++) missing.render(null, { chat: { modelContext: { ...missing.modelContext } } });
    await settle();
    expect(missing.loadTexts).toHaveBeenCalledTimes(1);
    missing.unmount();

    // 读失败（比如库正忙）：同样不跟着重画重读，过了退避（1s、2s…）自己再读
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const failed = setup({ loadTexts: async () => Promise.reject(new Error("database is locked")) });
      await vi.advanceTimersByTimeAsync(30);
      flushSync(() => failed.rowBy("system").click());
      await vi.advanceTimersByTimeAsync(30);
      expect(failed.loadTexts).toHaveBeenCalledTimes(1);
      expect(failed.section().textContent).toContain("没能读取原文");
      for (let i = 0; i < 20; i++) failed.render(null, { chat: { modelContext: { ...failed.modelContext } } });
      await vi.advanceTimersByTimeAsync(100);
      expect(failed.loadTexts).toHaveBeenCalledTimes(1);
      // 一小步一小步地走：每步之间让 React 把失败之后的重画、定时器的 effect 做完
      const advance = async (ms: number) => {
        for (let left = ms; left > 0; left -= 50) await vi.advanceTimersByTimeAsync(Math.min(50, left));
      };
      await advance(1_000);
      expect(failed.loadTexts).toHaveBeenCalledTimes(2);
      await advance(1_000);
      expect(failed.loadTexts, "第二次之后等 2s").toHaveBeenCalledTimes(2);
      await advance(1_100);
      expect(failed.loadTexts).toHaveBeenCalledTimes(3);
      failed.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("换了对话：上一段对话里选的那一轮不带过来（不按轮号落到新对话的同号轮次），回到默认；展开着的段收起", async () => {
    const t = setup({ focus: { turnId: "a1", index: 1, focus: false, seq: 1 } });
    await settle();
    expect(t.section().textContent).toContain("这一轮没有记录模型上下文");

    // 对话 B：同样两轮，第 1 轮也没有记录、第 2 轮有记录（消息 id 不同）
    const other = messages().map((message) => ({ ...message, id: `b_${message.id}` }));
    t.render(null, { activeId: 8, chat: { messages: other, visibleMessages: other } });
    await settle();
    expect(t.section().textContent).not.toContain("这一轮没有记录模型上下文");
    expect(t.section().querySelector(".aia-cx-q")?.textContent).toBe("那这周呢？");
    expect(t.$$(".aia-cx-sec")).toHaveLength(5);

    // 在 B 里展开一段、换回 A：展开的收起
    await t.click(t.rowBy("system"));
    expect(t.rowBy("system").getAttribute("aria-expanded")).toBe("true");
    t.render(null, { activeId: 7, chat: { messages: messages(), visibleMessages: messages() } });
    await settle();
    expect(t.rowBy("system").getAttribute("aria-expanded")).toBe("false");
    t.unmount();

    // 新对话第一次落库（activeId null → 数字）还是同一段：选的那一轮留着
    const fresh = setup();
    fresh.render(null, { activeId: null });
    await settle();
    fresh.render({ turnId: "a1", index: 1, focus: false, seq: 2 });
    await settle();
    expect(fresh.section().textContent).toContain("这一轮没有记录模型上下文");
    fresh.render(null, { activeId: 9 });
    await settle();
    expect(fresh.section().textContent).toContain("这一轮没有记录模型上下文");
    fresh.unmount();
  });

  it("压缩中选「下一轮（预计）」：说正在压缩，不说等回答；不去算", async () => {
    const t = setup({ visible: messages(null), compacting: true });
    await settle();
    expect(t.section().textContent).toContain("正在压缩，压缩完再估算");
    expect(t.section().textContent).not.toContain("等这一轮回答完再估算");
    expect(t.previewNext).not.toHaveBeenCalled();
    // 压缩完了才算
    t.render(null, { chat: { compacting: false, modelContext: { ...t.modelContext } } });
    await settle();
    expect(t.previewNext).toHaveBeenCalledTimes(1);
    expect(t.section().textContent).toContain("还没有选模型，没法估算");
    t.unmount();

    i18n.setLangPref("en");
    const en = setup({ visible: messages(null), compacting: true });
    await settle();
    expect(en.section().textContent).toContain("Estimates once condensing finishes");
    en.unmount();
  });
});

describe("页脚 ⋯「查看这一轮的模型上下文」", () => {
  it("调 layout.showContext(turnId, { focus, index })；键盘触发（click 的 detail 是 0）focus 为真", async () => {
    const showContext = vi.fn();
    const onPick = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container as any);
    flushSync(() =>
      root.render(h(AiPageContext.Provider, { value: { layout: { showContext } } as any }, h(ContextMenuItem, { turnId: "a2", index: 2, onPick }))),
    );
    const item = container.querySelector("button") as MiniElement;
    expect(item.getAttribute("role")).toBe("menuitem");
    expect(item.textContent).toBe("查看这一轮的模型上下文");
    flushSync(() => item.dispatchEvent(miniEvent("click", { button: 0, detail: 1 })));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(showContext).toHaveBeenLastCalledWith("a2", { focus: false, index: 2 });
    flushSync(() => item.dispatchEvent(miniEvent("click", { button: 0, detail: 0 })));
    expect(showContext).toHaveBeenLastCalledWith("a2", { focus: true, index: 2 });
    flushSync(() => root.unmount());
  });

  it("turnIndexOf：线程里第几条 assistant（压缩摘要 sum_ 不算）", () => {
    const thread = [
      { id: "sum_1", role: "assistant" },
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "u2", role: "user" },
      { id: "a2", role: "assistant" },
    ];
    expect(turnIndexOf(thread, "a1")).toBe(1);
    expect(turnIndexOf(thread, "a2")).toBe(2);
    expect(turnIndexOf(thread, "zz")).toBeUndefined();
    expect(turnIndexOf(undefined, "a1")).toBeUndefined();
  });
});
