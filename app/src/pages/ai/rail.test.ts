/**
 * M1 Rail：会话栏分组、草稿标记、草稿存储、整段导出提示，会话栏的静态渲染（node 环境，renderToStaticMarkup），
 * 以及会话栏 / 右栏的停靠规则（computeAiLayout：右栏优先停靠，放不下两栏时会话栏让位）。
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n / drafts 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

// 静态渲染（renderToStaticMarkup）里 useSyncExternalStore 必须有 getServerSnapshot；useT 只是订阅语言变化，测试里直接给 t
vi.mock("../../i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../i18n")>();
  return { ...actual, useT: () => actual.t };
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const i18n = await import("../../i18n");
const { AiPageContext, computeAiLayout, RAIL_MAIN_MIN, ASIDE_MAIN_MIN } = await import("./context");
const rail = await import("./ConversationRail");
const railDrafts = await import("./drafts");

type Summary = import("./types").ConversationSummary;
type Draft = import("./drafts").Draft;

const conv = (id: number, updatedAt: number, extra: Partial<Summary> = {}): Summary => ({
  id,
  title: `对话 ${id}`,
  model: null,
  updatedAt,
  messageCount: 2,
  pinned: false,
  source: null,
  ...extra,
});

/** 渲染结果里的 [分组标题, [行标题…]] */
const sectionsOf = (html: string) =>
  [...html.matchAll(/<h2 class="air-grp"[^>]*>([^<]*)<\/h2><ul class="air-rows">(.*?)<\/ul>/g)].map((match) => [
    match[1],
    [...match[2].matchAll(/class="air-row-t">([^<]*)</g)].map((row) => row[1]),
  ]);

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();

afterEach(() => {
  i18n.setLangPref("zh");
});

describe("groupConversations", () => {
  const now = at(2026, 11, 16, 15, 0);

  it("置顶 / 今天 / 昨天 / 更早，按本地日期分；空组不出现；组内按更新时间倒序", () => {
    const groups = rail.groupConversations(
      [
        conv(1, at(2026, 11, 16, 9)),
        conv(2, at(2026, 11, 16, 14)),
        conv(3, at(2026, 11, 15, 23, 59)),
        conv(4, at(2026, 11, 15, 0, 0)),
        conv(5, at(2026, 11, 14, 23, 59)),
        conv(6, at(2026, 10, 1), { pinned: true }),
        conv(7, at(2026, 11, 16, 0, 0)),
      ],
      now,
    );
    expect(groups.map((g) => [g.id, g.items.map((c) => c.id)])).toEqual([
      ["pinned", [6]],
      ["today", [2, 1, 7]],
      ["yesterday", [3, 4]],
      ["earlier", [5]],
    ]);
  });

  it("没有置顶、没有昨天时不出空组；同一 id 只出现一次；未来时间算今天", () => {
    const groups = rail.groupConversations([conv(1, now + 60_000), conv(1, now), conv(2, at(2026, 1, 1))], now);
    expect(groups.map((g) => g.id)).toEqual(["today", "earlier"]);
    expect(groups[0].items).toHaveLength(1);
  });

  it("同一时刻按 id 倒序（稳定）", () => {
    const groups = rail.groupConversations([conv(3, now), conv(9, now), conv(5, now)], now);
    expect(groups[0].items.map((c) => c.id)).toEqual([9, 5, 3]);
  });

  it("跨夏令时：「昨天」按日历日算，不是往前减 24 小时", () => {
    const previous = process.env.TZ;
    // 还原时要「设」回一个时区名：delete process.env.TZ 不会让 Node 重置已缓存的时区，后面的测试会一直跑在纽约时间
    const original = Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = "America/New_York";
    try {
      // 2026-03-08 美东进入夏令时（那天只有 23 小时）：今天 0 点往前减 24 小时会落到 3/7 23:00，3/7 23:30 就被错算成「昨天」
      expect(new Date(at(2026, 3, 9, 10)).getTimezoneOffset()).toBe(240);
      expect(new Date(at(2026, 3, 7, 10)).getTimezoneOffset()).toBe(300);
      const today = rail.startOfLocalDay(at(2026, 3, 9, 10));
      expect(new Date(today).getHours()).toBe(0);
      const groups = rail.groupConversations(
        [conv(1, at(2026, 3, 8, 0, 30)), conv(2, at(2026, 3, 7, 23, 30))],
        at(2026, 3, 9, 10),
      );
      expect(groups.map((g) => [g.id, g.items.map((c) => c.id)])).toEqual([
        ["yesterday", [1]],
        ["earlier", [2]],
      ]);
    } finally {
      process.env.TZ = previous ?? original;
    }
  });
});

describe("文案", () => {
  it("分组标题「置顶」= Pinned，菜单动作「置顶」= Pin", () => {
    expect(rail.groupLabel("pinned")).toBe("置顶");
    expect(rail.groupLabel("earlier")).toBe("更早");
    i18n.setLangPref("en");
    expect(rail.groupLabel("pinned")).toBe("Pinned");
    expect(i18n.t("置顶")).toBe("Pin");
    expect(rail.groupLabel("today")).toBe("Today");
    expect(rail.groupLabel("earlier")).toBe("Earlier");
  });

  it("草稿标记：带来源写来源，只有文字写「草稿」，空的不写", () => {
    const draft = (text: string, origin: Draft["origin"] = null): Draft => ({ text, origin, updatedAt: 1 });
    expect(rail.draftLabel(draft("", "timeline"))).toBe("草稿 · 来自时间线");
    expect(rail.draftLabel(draft("x", "dynamics"))).toBe("草稿 · 来自动态");
    expect(rail.draftLabel(draft("x", "search"))).toBe("草稿 · 来自搜索");
    expect(rail.draftLabel(draft("写了一半"))).toBe("草稿");
    expect(rail.draftLabel(draft("   "))).toBeNull();
    expect(rail.draftLabel(null)).toBeNull();
    i18n.setLangPref("en");
    expect(rail.draftLabel(draft("", "dynamics"))).toBe("Draft · from Moments");
    expect(rail.draftLabel(draft("x"))).toBe("Draft");
  });

  it("快捷键文字（Windows / Linux）", () => {
    expect(rail.shortcutLabel("J")).toBe("Ctrl J");
    expect(rail.ariaShortcut("N")).toBe("Control+N");
  });
});

describe("newChatDraftRow（「新对话 · 草稿」行）", () => {
  const withOrigin: Draft = { text: "", origin: "timeline", updatedAt: 1 };
  const plain: Draft = { text: "写了一半", origin: null, updatedAt: 1 };

  it("问 AI 带来的：总是列出，人在新对话里时是当前行", () => {
    expect(rail.newChatDraftRow({ new: withOrigin }, null, false)).toEqual({ draft: withOrigin, active: true });
    expect(rail.newChatDraftRow({ new: withOrigin }, 7, false)).toEqual({ draft: withOrigin, active: false });
  });

  it("自己写的：切走了才列出；人还在新对话里不列", () => {
    expect(rail.newChatDraftRow({ new: plain }, 7, false)).toEqual({ draft: plain, active: false });
    expect(rail.newChatDraftRow({ new: plain }, null, false)).toBeNull();
  });

  it("搜索时、没有草稿时不列", () => {
    expect(rail.newChatDraftRow({ new: withOrigin }, null, true)).toBeNull();
    expect(rail.newChatDraftRow({ "7": plain }, null, false)).toBeNull();
  });

  it("定时任务产生的对话", () => {
    expect(rail.isScheduledSource("automation:3")).toBe(true);
    expect(rail.isScheduledSource("ask:timeline")).toBe(false);
    expect(rail.isScheduledSource(null)).toBe(false);
  });
});

describe("drafts 存储", () => {
  const fresh = async (saved?: string) => {
    store.delete("sm_ai_drafts");
    if (saved !== undefined) store.set("sm_ai_drafts", saved);
    vi.resetModules();
    return import("./drafts");
  };

  it("存、取、清；来源省略 = 保留，传 null = 清掉；空文字且没来源 = 删掉", async () => {
    const d = await fresh();
    expect(d.draftKey(null)).toBe("new");
    expect(d.draftKey(undefined)).toBe("new");
    expect(d.draftKey(12)).toBe("12");

    d.setDraft("new", { text: "", origin: "timeline" });
    expect(d.getDraft("new")).toMatchObject({ text: "", origin: "timeline" });
    d.setDraft("new", { text: "这张截图里" });
    expect(d.getDraft("new")).toMatchObject({ text: "这张截图里", origin: "timeline" });
    d.setDraft("new", { text: "这张截图里", origin: null });
    expect(d.getDraft("new")).toMatchObject({ text: "这张截图里", origin: null });
    d.setDraft("new", { text: "  " });
    expect(d.getDraft("new")).toBeNull();

    d.setDraft("3", { text: "hello" });
    expect(JSON.parse(store.get("sm_ai_drafts") ?? "{}")["3"].text).toBe("hello");
    d.clearDraft("3");
    expect(d.getDraft("3")).toBeNull();
    expect(store.has("sm_ai_drafts")).toBe(false);
  });

  it("新对话落库后把草稿挪到新 id", async () => {
    const d = await fresh();
    d.setDraft("new", { text: "接着问", origin: "search" });
    d.moveDraft("new", "42");
    expect(d.getDraft("new")).toBeNull();
    expect(d.getDraft("42")).toMatchObject({ text: "接着问", origin: "search" });
    d.moveDraft("missing", "43");
    expect(d.getDraft("43")).toBeNull();
  });

  it("本机存的坏数据：整段坏了当没有；逐条校验，坏的丢掉", async () => {
    expect((await fresh("{not json")).getDraft("1")).toBeNull();
    const d = await fresh(
      JSON.stringify({
        "1": { text: "ok", origin: "timeline", updatedAt: 5 },
        "2": { text: 3 },
        "3": { text: "x", origin: "evil" },
        "4": null,
        "5": { text: "  ", origin: null },
      }),
    );
    expect(d.getDraft("1")).toEqual({ text: "ok", origin: "timeline", updatedAt: 5 });
    expect(d.getDraft("2")).toBeNull();
    expect(d.getDraft("3")).toEqual({ text: "x", origin: null, updatedAt: 0 });
    expect(d.getDraft("4")).toBeNull();
    expect(d.getDraft("5")).toBeNull();
  });

  it("最多留 MAX_DRAFTS 条：丢最旧的，新对话的草稿一直留着", async () => {
    const d = await fresh();
    let clock = 1_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock++);
    try {
      d.setDraft("new", { text: "新对话" });
      for (let i = 1; i <= d.MAX_DRAFTS + 5; i++) d.setDraft(String(i), { text: `#${i}` });
    } finally {
      spy.mockRestore();
    }
    const saved = JSON.parse(store.get("sm_ai_drafts") ?? "{}") as Record<string, Draft>;
    expect(Object.keys(saved)).toHaveLength(d.MAX_DRAFTS);
    expect(saved.new?.text).toBe("新对话");
    expect(saved["1"]).toBeUndefined();
    expect(saved["6"]).toBeUndefined();
    expect(saved["7"]?.text).toBe("#7");
    expect(saved[String(d.MAX_DRAFTS + 5)]).toBeDefined();
  });
});

describe("exportConversationWithToast", () => {
  const toast = () => ({ show: vi.fn(() => "id"), dismiss: vi.fn() });
  const api = (outcome: unknown) => ({ exportConversation: vi.fn(async () => outcome) }) as any;

  it("存好了：提示文件名；取消：不提示；失败：错误提示", async () => {
    let t1 = toast();
    await rail.exportConversationWithToast(api({ status: "saved", path: "C:\\Users\\me\\Documents\\昨天下午.md" }), t1, 1);
    expect(t1.show).toHaveBeenCalledWith({ text: "已导出：昨天下午.md" });

    t1 = toast();
    await rail.exportConversationWithToast(api({ status: "saved" }), t1, 1);
    expect(t1.show).toHaveBeenCalledWith({ text: "已导出整段对话" });

    t1 = toast();
    await rail.exportConversationWithToast(api({ status: "canceled" }), t1, 1);
    expect(t1.show).not.toHaveBeenCalled();

    t1 = toast();
    await rail.exportConversationWithToast(api({ status: "failed", error: "磁盘满了" }), t1, 1);
    expect(t1.show).toHaveBeenCalledWith({ text: "导出失败：磁盘满了", kind: "error" });

    t1 = toast();
    await rail.exportConversationWithToast({ exportConversation: vi.fn(async () => Promise.reject(new Error("boom"))) } as any, t1, 1);
    expect(t1.show).toHaveBeenCalledWith({ text: "导出失败：boom", kind: "error" });
  });
});

describe("ConversationRail 渲染", () => {
  const now = Date.now();
  const startToday = rail.startOfLocalDay(now);

  const render = (conversations: Record<string, unknown>, mode: "docked" | "overlay" = "docked") => {
    const page = {
      conversations: {
        activeId: null,
        active: null,
        list: [],
        loading: false,
        hasMore: false,
        query: "",
        setQuery: vi.fn(),
        loadMore: vi.fn(),
        reload: vi.fn(),
        newChat: vi.fn(),
        select: vi.fn(),
        rename: vi.fn(),
        setPinned: vi.fn(),
        remove: vi.fn(),
        exportConversation: vi.fn(),
        loadingConversation: false,
        ...conversations,
      },
      layout: { railSearchFocusSeq: 0, closeRailOverlay: vi.fn() },
      toast: { show: vi.fn(), dismiss: vi.fn() },
      registerEscapeLayer: () => () => {},
    } as any;
    return renderToStaticMarkup(
      createElement(AiPageContext.Provider, { value: page }, createElement(rail.ConversationRail, { mode })),
    );
  };

  afterEach(() => {
    railDrafts.clearDraft("new");
    railDrafts.clearDraft("2");
    railDrafts.clearDraft("1");
  });

  it("分组、当前行、别的对话的草稿标记；当前对话不标草稿", () => {
    railDrafts.setDraft("2", { text: "还没发" });
    railDrafts.setDraft("1", { text: "当前对话里的字" });
    const html = render({
      activeId: 1,
      list: [
        conv(1, now, { title: "昨天下午我在看什么？" }),
        conv(2, startToday - 3_600_000, { title: "那个 Blender 视频叫什么" }),
        conv(3, startToday - 5 * 86_400_000, { title: "" }),
        conv(4, startToday - 9 * 86_400_000, { title: "Linear Algebra 测验错题", pinned: true }),
      ],
    });
    expect(sectionsOf(html)).toEqual([
      ["置顶", ["Linear Algebra 测验错题"]],
      ["今天", ["昨天下午我在看什么？"]],
      ["昨天", ["那个 Blender 视频叫什么"]],
      ["更早", ["新对话"]],
    ]);
    const current = html.match(/<li class="air-row on">(.*?)<\/li>/)?.[1] ?? "";
    expect(current).toContain('aria-current="page"');
    expect(current).toContain("昨天下午我在看什么？");
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    // 只有对话 2 标「草稿」（对话 1 是当前对话，草稿就在输入框里）
    expect(html.match(/class="air-row-s"/g)).toHaveLength(1);
    expect(html).toMatch(/data-id="2"[^>]*>.*?class="air-row-s">草稿</);
    expect(html).not.toContain("没有匹配的对话");
  });

  it("「问 AI」带来的新对话草稿：今天最上面一行，是当前行", () => {
    railDrafts.setDraft("new", { text: "", origin: "timeline" });
    const html = render({ activeId: null, list: [conv(9, now - 1_000)] });
    // 搜索框右边的「新对话」按钮也叫「新对话」：这里只看列表里的那一行
    const row = html.indexOf('class="air-row-t">新对话<');
    expect(row).toBeGreaterThan(-1);
    expect(html.indexOf("今天")).toBeLessThan(row);
    expect(row).toBeLessThan(html.indexOf("对话 9"));
    expect(html).toContain("草稿 · 来自时间线");
    expect(html).toMatch(/data-id="new" aria-current="page"/);
  });

  it("没有「今天」组时也给草稿行补一个「今天」，放在置顶后面", () => {
    railDrafts.setDraft("new", { text: "", origin: "dynamics" });
    const html = render({
      activeId: null,
      list: [conv(5, startToday - 9 * 86_400_000, { pinned: true }), conv(6, startToday - 9 * 86_400_000)],
    });
    const pinned = html.indexOf("置顶");
    const today = html.indexOf("今天");
    const earlier = html.indexOf("更早");
    expect(pinned).toBeGreaterThan(-1);
    expect(today).toBeGreaterThan(pinned);
    expect(earlier).toBeGreaterThan(today);
    expect(html).toContain("草稿 · 来自动态");
  });

  it("搜索没有结果：「没有匹配的对话」，不列草稿行；加载中显示「正在加载…」", () => {
    railDrafts.setDraft("new", { text: "", origin: "timeline" });
    const html = render({ query: "耳机", list: [] });
    expect(html).toContain("没有匹配的对话");
    expect(html).not.toContain("草稿 · 来自时间线");
    expect(html).toContain('value="耳机"');

    const loading = render({ query: "耳机", list: [], loading: true });
    expect(loading).not.toContain("没有匹配的对话");
    expect(loading).toContain("正在加载…");
  });

  it("顶部一行：搜索框右边是「新对话」图标按钮（带快捷键），停靠和浮层一样", () => {
    for (const mode of ["docked", "overlay"] as const) {
      const html = render({}, mode);
      const top = html.match(/<div class="air-top">(.*?)<\/div><div class="air-list"/)?.[1] ?? "";
      expect(top.indexOf('class="air-search"')).toBeGreaterThan(-1);
      // 按钮在搜索框（label）后面、同一行里
      expect(top.indexOf('class="air-new"')).toBeGreaterThan(top.indexOf("</label>"));
      expect(top).toMatch(/class="air-new" aria-label="新对话" aria-keyshortcuts="(Control|Meta)\+N" title="新对话 · (Ctrl N|⌘N)"/);
    }
  });

  it("会话栏收起时的「对话列表」按钮：tooltip 带 Ctrl J，点它走 focusRailSearch", () => {
    const focusRailSearch = vi.fn();
    const html = renderToStaticMarkup(
      createElement(
        AiPageContext.Provider,
        { value: { layout: { focusRailSearch } } as any },
        createElement(rail.RailReopenButton),
      ),
    );
    expect(html).toMatch(/class="air-reopen" aria-label="对话列表" aria-keyshortcuts="(Control|Meta)\+J" title="对话列表 · (Ctrl J|⌘J)"/);
  });

  it("英文界面", () => {
    i18n.setLangPref("en");
    const html = render({ activeId: 1, list: [conv(1, now), conv(2, startToday - 9 * 86_400_000, { pinned: true })] }, "overlay");
    expect(html).toContain("Pinned");
    expect(html).toContain("Today");
    expect(html).toContain('placeholder="Search chats…"');
    expect(html).toContain('aria-label="Chat"');
    expect(html).toContain('data-mode="overlay"');
    expect(html).toMatch(/class="air-new" aria-label="New chat"[^>]*title="New chat · (Ctrl N|⌘N)"/);
  });
});

describe("computeAiLayout（右栏优先停靠，会话栏让位）", () => {
  // 内容区 C = 视口 W − 应用侧栏（240，收起时 56）
  const layout = (W: number, opts: { sidebar?: number; railPref?: boolean; railOverlay?: boolean; asideOpen?: boolean } = {}) =>
    computeAiLayout({
      contentWidth: W - (opts.sidebar ?? 240),
      viewportWidth: W,
      railPref: opts.railPref ?? true,
      railOverlay: opts.railOverlay ?? false,
      asideOpen: opts.asideOpen ?? false,
    });

  it("1280 / 1282：右栏打开就停靠（不再盖住中间区），会话栏让位成 hidden；偏好不变，右栏一关就停靠回来", () => {
    expect(layout(1280)).toMatchObject({ railMode: "docked", asideMode: "closed", railWidth: 224 });
    const open = layout(1280, { asideOpen: true });
    expect(open).toMatchObject({ railMode: "hidden", asideMode: "docked", railCanDock: false });
    expect(1280 - 240 - open.asideWidth).toBeGreaterThanOrEqual(ASIDE_MAIN_MIN);
    expect(1280 - 240 - open.railWidth - open.asideWidth).toBeLessThan(ASIDE_MAIN_MIN);
    // 用户的窗口 1282 宽（侧栏展开）
    expect(layout(1282, { asideOpen: true })).toMatchObject({ railMode: "hidden", asideMode: "docked" });
    expect(layout(1282)).toMatchObject({ railMode: "docked", asideMode: "closed" });
  });

  it("让位时 Ctrl J / 左上角入口盖出浮层，右栏照样停靠", () => {
    expect(layout(1280, { asideOpen: true, railOverlay: true })).toMatchObject({ railMode: "overlay", asideMode: "docked", railCanDock: false });
  });

  it("1456 / 1920：会话栏和右栏都停靠，中间区 ≥ 560", () => {
    const mid = layout(1456, { asideOpen: true });
    expect(mid).toMatchObject({ railMode: "docked", asideMode: "docked", railCanDock: true });
    expect(1456 - 240 - mid.railWidth - mid.asideWidth).toBeGreaterThanOrEqual(ASIDE_MAIN_MIN);
    expect(layout(1920, { asideOpen: true })).toMatchObject({ railMode: "docked", asideMode: "docked", railWidth: 280, asideWidth: 400 });
  });

  it("两栏刚好放下的边界：C − R − A = 560 停靠两栏，少 1px 会话栏就让位", () => {
    // W = 1400：R = round(218.4) → 224，A = round(329) = 329；C = 560 + 224 + 329 = 1113
    const W = 1400;
    const fit = computeAiLayout({ contentWidth: 1113, viewportWidth: W, railPref: true, railOverlay: false, asideOpen: true });
    expect(fit).toMatchObject({ railWidth: 224, asideWidth: 329, railMode: "docked", asideMode: "docked" });
    const tight = computeAiLayout({ contentWidth: 1112, viewportWidth: W, railPref: true, railOverlay: false, asideOpen: true });
    expect(tight).toMatchObject({ railMode: "hidden", asideMode: "docked", railCanDock: false });
  });

  it("1100：右栏单独停靠中间区也只剩 540 < 560 → 右栏覆盖，会话栏照常停靠", () => {
    expect(1100 - 240 - 320).toBeLessThan(ASIDE_MAIN_MIN);
    expect(layout(1100, { asideOpen: true })).toMatchObject({ railMode: "docked", asideMode: "overlay", railCanDock: true });
    // 收起应用侧栏：C = 1044，右栏停靠（中间 724），会话栏让位
    expect(layout(1100, { sidebar: 56, asideOpen: true })).toMatchObject({ railMode: "hidden", asideMode: "docked" });
  });

  it("900 + 侧栏展开：会话栏 + 480 的中间区都放不下 → 只能当浮层（没打开时是 hidden）；收起侧栏就又能停靠", () => {
    expect(900 - 240 - 224).toBeLessThan(RAIL_MAIN_MIN);
    expect(layout(900, { asideOpen: true })).toMatchObject({ railCanDock: false, railMode: "hidden", asideMode: "overlay" });
    expect(layout(900, { railOverlay: true })).toMatchObject({ railMode: "overlay" });
    expect(layout(900, { sidebar: 56, asideOpen: true })).toMatchObject({ railMode: "docked", asideMode: "overlay" });
  });

  it("偏好「关」（Ctrl J 收起）：hidden，右栏按没有会话栏的宽度算", () => {
    expect(layout(1280, { railPref: false })).toMatchObject({ railMode: "hidden", railCanDock: true });
    expect(layout(1280, { railPref: false, asideOpen: true })).toMatchObject({ railMode: "hidden", asideMode: "docked" });
    // 偏好「关」时盖出的浮层：右栏关上后还是浮层（不会自己停靠回来）
    expect(layout(1280, { railPref: false, asideOpen: true, railOverlay: true })).toMatchObject({ railMode: "overlay", asideMode: "docked" });
    expect(layout(1280, { railPref: false, railOverlay: true })).toMatchObject({ railMode: "overlay", asideMode: "closed" });
  });

  it("右栏单独停靠的边界：C − A = 560 停靠（会话栏让位），少 1px 右栏就覆盖、会话栏按 C − R ≥ 480 停靠", () => {
    // W = 1400：A = round(0.235 × 1400) = 329，R = 224
    const at = (contentWidth: number) => computeAiLayout({ contentWidth, viewportWidth: 1400, railPref: true, railOverlay: false, asideOpen: true });
    expect(at(889)).toMatchObject({ asideWidth: 329, asideMode: "docked", railMode: "hidden", railCanDock: false });
    expect(at(888)).toMatchObject({ asideWidth: 329, asideMode: "overlay", railMode: "docked", railCanDock: true });
  });

  it("A、R 按四舍五入取整（不是只舍不入或只入不舍）", () => {
    const widths = (W: number) => computeAiLayout({ contentWidth: W - 240, viewportWidth: W, railPref: true, railOverlay: false, asideOpen: true });
    // 0.235 × 1490 = 350.15 → 350；0.235 × 1450 = 340.75 → 341
    expect(widths(1490).asideWidth).toBe(350);
    expect(widths(1450).asideWidth).toBe(341);
    // 0.156 × 1600 = 249.6 → 250；0.156 × 1540 = 240.24 → 240
    expect(widths(1600).railWidth).toBe(250);
    expect(widths(1540).railWidth).toBe(240);
  });

  it("盖出来的会话栏浮层和停靠的一样有焦点兜底：卸掉时焦点在里面就放回输入框（Esc、选了当前对话）", () => {
    const source = readFileSync(new URL("../Ai.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/<RailHolder mode="overlay" onFocusLost=\{focusComposer\}/);
    expect(source).toMatch(/<RailHolder mode="docked" onFocusLost=\{focusComposer\}/);
    expect(source).not.toMatch(/<ConversationRail mode="overlay"/);
  });
});
