/**
 * AI 助手页的后端包装（M8）：新命令的参数和结果整理，以及主进程 / 数据 worker 还是老版本（「未知桌面命令」）时的降级。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ list: [] as { command: string; args: unknown }[], reply: new Map<string, (args: any) => unknown>() }));
vi.mock("../../platform", () => ({
  invoke: async (command: string, args?: unknown) => {
    calls.list.push({ command, args });
    const handler = calls.reply.get(command);
    if (!handler) throw new Error(`未知桌面命令：${command}`);
    return handler(args);
  },
}));
const settings = vi.hoisted(() => ({ value: null as unknown, configured: false }));
vi.mock("../../ai/settingsStore", () => ({ getAiSettingsSnapshot: () => settings.value }));
vi.mock("../../ai/provider", () => ({ isContextConfigured: (_s: unknown, purpose: string) => purpose === "segments" && settings.configured }));

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {}, removeItem: () => {} });
const api = await import("./api");

beforeEach(() => {
  calls.list = [];
  calls.reply.clear();
  settings.value = null;
  settings.configured = false;
});

const row = { id: 3, title: "周报", model: "m", updatedAt: 10, messageCount: 2, pinned: 1, source: "ask:timeline" };

describe("会话", () => {
  it("列表：pinned 转成布尔、带置顶数组；老后端的行按没置顶、手动", async () => {
    calls.reply.set("list_conversations", () => ({ items: [row, { id: 4, title: null }], hasMore: false, nextCursor: null, pinned: [row] }));
    const page = await api.listConversations();
    expect(page.items[0]).toEqual({ ...row, pinned: true });
    expect(page.items[1]).toMatchObject({ id: 4, title: "", pinned: false, source: null });
    expect(page.pinned?.map((item) => item.id)).toEqual([3]);
  });

  it("按内容搜；老后端退回按标题筛", async () => {
    calls.reply.set("search_conversations", () => ({ items: [row], hasMore: false, nextCursor: null }));
    expect((await api.searchConversations("周", { limit: 5 })).items).toHaveLength(1);
    expect(calls.list.at(-1)).toEqual({ command: "search_conversations", args: { query: "周", limit: 5 } });
    calls.reply.delete("search_conversations");
    calls.reply.set("list_conversations", () => ({ items: [], hasMore: false, nextCursor: null }));
    await api.searchConversations("周");
    expect(calls.list.at(-1)).toEqual({ command: "list_conversations", args: { query: "周" } });
  });

  it("置顶 / 软删除 / 撤销 / 清理：老后端时降级，别的错误照常抛", async () => {
    expect(await api.setConversationPinned(3, true)).toBe(false);
    expect(await api.softDeleteConversation(3)).toBe("unsupported");
    expect(await api.undoDeleteConversation(3)).toBe(false);
    await expect(api.purgeDeletedConversations([3])).resolves.toBeUndefined();
    calls.reply.set("set_conversation_pinned", () => undefined);
    calls.reply.set("soft_delete_conversation", () => undefined);
    calls.reply.set("undo_delete_conversation", () => ({ restored: true }));
    calls.reply.set("purge_deleted_conversations", () => ({ purged: 1 }));
    expect(await api.setConversationPinned(3, true)).toBe(true);
    expect(await api.softDeleteConversation(3)).toBe("soft");
    expect(await api.undoDeleteConversation(3)).toBe(true);
    await api.purgeDeletedConversations();
    expect(calls.list.at(-1)).toEqual({ command: "purge_deleted_conversations", args: {} });
    // 空列表不发
    const before = calls.list.length;
    await api.purgeDeletedConversations([]);
    expect(calls.list.length).toBe(before);
    calls.reply.set("set_conversation_pinned", () => {
      throw new Error("会话不存在");
    });
    await expect(api.setConversationPinned(9, true)).rejects.toThrow("会话不存在");
  });

  it("整段导出：带按界面语言翻好的小标题；保存、取消、老后端", async () => {
    calls.reply.set("export_conversation", () => ({ path: "C:\\Docs\\周报.md" }));
    expect(await api.exportConversation(3)).toEqual({ status: "saved", path: "C:\\Docs\\周报.md" });
    expect(calls.list.at(-1)?.args).toEqual({ conversationId: 3, labels: { user: "You", assistant: "AI", untitled: "New chat" } });
    calls.reply.set("export_conversation", () => null);
    expect(await api.exportConversation(3)).toEqual({ status: "canceled" });
    calls.reply.delete("export_conversation");
    expect(await api.exportConversation(3)).toEqual({ status: "unsupported" });
  });
});

describe("本地统计", () => {
  const full = {
    earliestDay: "2026-10-03",
    daysWithData: 45,
    todayScreenshots: 702,
    todaySegments: 5,
    lastSummarizedAt: 1000,
    autoSummaries: null,
    browserExtension: { connected: true, todayRecords: 38 },
    excludedApps: 2,
    excludedSites: 3,
    lastCapturedAt: 2000,
  };

  it("自动整理开没开按已载入的 AI 设置补；设置还没载入时是 null", async () => {
    calls.reply.set("ai_local_stats", () => full);
    expect(await api.getAiLocalStats()).toEqual(full);
    settings.value = {};
    settings.configured = true;
    expect((await api.getAiLocalStats()).autoSummaries).toBe(true);
    settings.configured = false;
    expect((await api.getAiLocalStats()).autoSummaries).toBe(false);
  });

  it("老后端：退回 home_stats 能算的部分，其余是 null", async () => {
    calls.reply.set("home_stats", () => ({ days: [{ day: "2026-11-16", count: 3 }, { day: "2026-10-03", count: 1 }], dayCount: 2, todayCount: 3, lastCapturedAt: 5 }));
    expect(await api.getAiLocalStats()).toEqual({
      earliestDay: "2026-10-03",
      daysWithData: 2,
      todayScreenshots: 3,
      todaySegments: 0,
      lastSummarizedAt: null,
      autoSummaries: null,
      browserExtension: null,
      excludedApps: null,
      excludedSites: null,
      lastCapturedAt: 5,
    });
  });

  it("范围统计：范围不对不发请求；老后端返回 null；时长可以没有", async () => {
    expect(await api.getAiScopeStats({ start: 10, end: 5 })).toBeNull();
    expect(await api.getAiScopeStats({ start: Number.NaN, end: 5 })).toBeNull();
    expect(calls.list).toEqual([]);
    expect(await api.getAiScopeStats({ start: 0, end: 10 })).toBeNull();
    calls.reply.set("ai_scope_stats", () => ({
      start: 0,
      end: 10,
      screenshots: 4,
      segments: 1,
      perApp: [{ appId: "code.exe", screenshots: 3, segments: 1, durationMs: 60_000 }, { appId: "x", screenshots: 1, segments: 0 }, { appId: "" }],
    }));
    expect(await api.getAiScopeStats({ start: 0, end: 10, apps: ["code.exe"] })).toEqual({
      start: 0,
      end: 10,
      screenshots: 4,
      segments: 1,
      perApp: [{ appId: "code.exe", screenshots: 3, segments: 1, durationMs: 60_000 }, { appId: "x", screenshots: 1, segments: 0 }],
    });
    expect(calls.list.at(-1)?.args).toEqual({ start: 0, end: 10, apps: ["code.exe"] });
  });
});

const { textHash } = await import("../../ai/contextManifest");

describe("模型上下文的原文（ai_context_texts）", () => {
  const sys = { hash: textHash("system", "说明"), kind: "system" as const, body: "说明" };
  const tools = { hash: textHash("tools", "[]"), kind: "tools" as const, body: "[]" };

  it("存：按批发、只发合格的；老后端 unsupported，别的错误 failed，都不抛", async () => {
    const got: any[] = [];
    calls.reply.set("save_context_texts", (args) => void got.push(args));
    const many = Array.from({ length: 20 }, (_, i) => ({ hash: textHash("system", `b${i}`), kind: "system" as const, body: `b${i}` }));
    expect(await api.saveContextTexts(7, [...many, { ...sys, hash: "bad" }, { ...tools, kind: "summary" as any }])).toBe("saved");
    expect(got.map((args) => args.texts.length)).toEqual([16, 4]);
    expect(got[0]).toMatchObject({ conversationId: 7 });
    calls.reply.clear();
    expect(await api.saveContextTexts(7, [sys])).toBe("unsupported");
    calls.reply.set("save_context_texts", () => {
      throw new Error("disk full");
    });
    expect(await api.saveContextTexts(7, [sys])).toBe("failed");
  });

  it("读：去重、按批读、只留要的和合格的行；老后端 []，别的错误照常抛", async () => {
    calls.reply.set("load_context_texts", (args) =>
      [sys, tools, { hash: "x", kind: "system", body: "?" }, { ...tools, hash: textHash("tools", "other") }].filter((t) => args.hashes.includes(t.hash) || t.hash === "x"),
    );
    expect(await api.loadContextTexts(7, [sys.hash, sys.hash, tools.hash, "not-a-hash"])).toEqual([sys, tools]);
    expect(calls.list.at(-1)).toMatchObject({ command: "load_context_texts", args: { conversationId: 7, hashes: [sys.hash, tools.hash] } });
    calls.reply.clear();
    expect(await api.loadContextTexts(7, [sys.hash])).toEqual([]);
    calls.reply.set("load_context_texts", () => {
      throw new Error("boom");
    });
    await expect(api.loadContextTexts(7, [sys.hash])).rejects.toThrow("boom");
  });
});
