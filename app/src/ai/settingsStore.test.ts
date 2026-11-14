import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ file: null as any, saves: [] as any[], fail: false }));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    if (cmd === "ai_settings") return structuredClone(host.file);
    if (cmd === "save_ai_settings") {
      if (host.fail) throw new Error("disk full");
      host.saves.push(structuredClone(args.settings));
      host.file = structuredClone(args.settings);
      return null;
    }
    throw new Error(`unexpected ${cmd}`);
  }),
  Channel: class {},
}));

import {
  __resetForTest,
  __setPeekForTest,
  bindPurpose,
  browserAiSettingsOf,
  effectiveBrowserAi,
  extensionEverConnected,
  getAiMeta,
  getAiSettingsSnapshot,
  isV2,
  loadAiSettings,
  migrateAiSettings,
  removeProvider,
  setBrowserAi,
  setPurposePrices,
  upsertProvider,
} from "./settingsStore";
import type { AiSettings, ProviderEntry } from "./provider";

const p = (id: string, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({ id, name: id, provider: "custom", apiKey: "k", baseUrl: "http://x/v1", ...patch });
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  __resetForTest();
  host.saves.length = 0;
  host.fail = false;
  __setPeekForTest((id) =>
    id === "gpt-5.1"
      ? ({ providerId: "openai", providerName: "OpenAI", id, name: id, inputModalities: ["text", "image"], outputModalities: ["text"], cost: { input: 1.25, output: 10 }, toolCall: true } as any)
      : null,
  );
});

describe("读入", () => {
  it("没有 version 的旧主进程 → 旧版模式", async () => {
    host.file = { providers: [p("a")], contexts: {}, promptAddons: {} };
    await loadAiSettings();
    expect(isV2()).toBe(false);
    __resetForTest();
    host.file = { ...host.file, version: 2 };
    await loadAiSettings();
    expect(isV2()).toBe(true);
  });

  it("归纳跨服务继承对话模型 → 写成显式值；幂等；只在有改动时保存", async () => {
    const old: AiSettings = {
      providers: [p("a"), p("b")],
      contexts: { chat: { providerId: "a", model: "gpt-5.1", inputPricePerMillion: 1, outputPricePerMillion: 2 }, segments: { providerId: "b", model: "" } },
    };
    const once = migrateAiSettings(old);
    expect(once.changed).toBe(true);
    expect(once.settings.contexts.segments).toEqual({ providerId: "b", model: "gpt-5.1", inputPricePerMillion: 1, outputPricePerMillion: 2 });
    expect(migrateAiSettings(once.settings).changed).toBe(false);
    // CLI 服务不迁移；同一服务（跟随对话）不迁移
    expect(migrateAiSettings({ ...old, providers: [p("a"), { ...p("b"), provider: "claude-cli" }] }).changed).toBe(false);
    expect(migrateAiSettings({ ...old, contexts: { ...old.contexts, segments: { providerId: "a", model: "" } } }).changed).toBe(false);

    host.file = old;
    await loadAiSettings();
    await flush();
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].contexts.segments.model).toBe("gpt-5.1");
    __resetForTest();
    host.saves.length = 0;
    await loadAiSettings();
    await flush();
    expect(host.saves).toHaveLength(0);
  });
});

describe("浏览器信息的默认值", () => {
  const base: AiSettings = { providers: [], contexts: {} };
  const withBrowser = (browserContext: unknown) => ({ ...base, browserContext }) as AiSettings;

  it("扩展连接过：默认用站点 + 标签标题，搜索词和下载默认关；没连接过两个都关", () => {
    expect(effectiveBrowserAi(base, true)).toEqual({ use: true, searchesAndDownloads: false });
    expect(effectiveBrowserAi(base, false)).toEqual({ use: false, searchesAndDownloads: false });
    expect(effectiveBrowserAi(null)).toEqual({ use: true, searchesAndDownloads: false });
  });

  it("关了主开关，子开关跟着不生效；打开子开关才带搜索词和下载", () => {
    expect(effectiveBrowserAi(withBrowser({ use: false, searchesAndDownloads: true }))).toEqual({ use: false, searchesAndDownloads: false });
    expect(effectiveBrowserAi(withBrowser({ searchesAndDownloads: true }))).toEqual({ use: true, searchesAndDownloads: true });
    expect(effectiveBrowserAi(withBrowser({ searchesAndDownloads: true }), false)).toEqual({ use: false, searchesAndDownloads: false });
  });

  it("写坏的值按没写过处理", () => {
    expect(browserAiSettingsOf(withBrowser({ use: "yes", searchesAndDownloads: 1 }))).toEqual({});
    expect(browserAiSettingsOf(withBrowser([true]))).toEqual({});
    expect(effectiveBrowserAi(withBrowser({ use: "no", searchesAndDownloads: "yes" }))).toEqual({ use: true, searchesAndDownloads: false });
  });

  it("扩展连接过：有正常来源才算（anon- 来源、没报浏览器的来源、读不到都不算）", () => {
    expect(extensionEverConnected([{ source: "8f0c2b7e-1", browser: "chrome", lastReceivedAt: 1 }])).toBe(true);
    expect(extensionEverConnected([{ source: "anon-1", browser: "chrome" }, { source: "x", browser: null }, { source: "y", browser: " " }])).toBe(false);
    expect(extensionEverConnected([])).toBe(false);
    expect(extensionEverConnected(null)).toBe(false);
    expect(extensionEverConnected({ rows: [] })).toBe(false);
  });
});

describe("写入", () => {
  it("removeProvider 保留 promptAddons / version，绑定清成空，不改指到别的服务", async () => {
    host.file = {
      version: 2,
      providers: [p("a"), p("b")],
      contexts: { chat: { providerId: "a", model: "m" }, segments: { providerId: "", model: "" }, images: { providerId: "b", model: "dall-e-3" } },
      promptAddons: { chat: "x" },
    };
    await loadAiSettings();
    await removeProvider("a");
    const saved = host.saves.at(-1);
    expect(saved.promptAddons).toEqual({ chat: "x" });
    expect(saved.version).toBe(2);
    expect(saved.providers.map((x: any) => x.id)).toEqual(["b"]);
    expect(saved.contexts.chat).toEqual({ providerId: "", model: "" });
    expect(saved.contexts.images).toEqual({ providerId: "b", model: "dall-e-3" });
  });

  it("bindPurpose 一次保存写服务 + 模型，并重填单价；CLI 不带单价", async () => {
    host.file = { version: 2, providers: [p("a"), p("c", { provider: "claude-cli", baseUrl: "C:/claude.cmd" })], contexts: { chat: { providerId: "c", model: "", inputPricePerMillion: 9 } } };
    await loadAiSettings();
    await bindPurpose("chat", { providerId: "a", model: "gpt-5.1" });
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].contexts.chat).toEqual({ providerId: "a", model: "gpt-5.1", inputPricePerMillion: 1.25, outputPricePerMillion: 10 });
    await bindPurpose("chat", { providerId: "a", model: "unknown" });
    expect(host.saves[1].contexts.chat).toEqual({ providerId: "a", model: "unknown" });
    await bindPurpose("chat", { providerId: "c", model: "" });
    expect(host.saves[2].contexts.chat).toEqual({ providerId: "c", model: "" });
  });

  it("跟随对话；改对话时原来跟随的归纳继续跟随", async () => {
    host.file = {
      version: 2,
      providers: [p("a"), p("b")],
      contexts: { chat: { providerId: "a", model: "m" }, segments: { providerId: "a", model: "" } },
    };
    await loadAiSettings();
    await bindPurpose("chat", { providerId: "b", model: "n" });
    expect(getAiSettingsSnapshot()!.contexts.segments).toEqual({ providerId: "", model: "" });
    await bindPurpose("segments", { providerId: "a", model: "vl" });
    expect(getAiSettingsSnapshot()!.contexts.segments.model).toBe("vl");
    await bindPurpose("segments", "follow-chat");
    expect(getAiSettingsSnapshot()!.contexts.segments).toEqual({ providerId: "", model: "" });
  });

  it("手动输入模型：加进服务列表并绑定，一次保存", async () => {
    host.file = { version: 2, providers: [p("a", { models: [{ id: "x" }] })], contexts: {} };
    await loadAiSettings();
    await bindPurpose("chat", { providerId: "a", model: " my-model " }, { addManual: true });
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].providers[0].models).toEqual([{ id: "x" }, { id: "my-model", manual: true }]);
    expect(host.saves[0].contexts.chat.model).toBe("my-model");
  });

  it("新增服务后自动绑定，并打上「已自动选择」", async () => {
    host.file = { version: 2, providers: [], contexts: {}, promptAddons: { chat: "keep" } };
    await loadAiSettings();
    const bound = await upsertProvider(p("a", { models: [{ id: "gpt-5.1" }, { id: "gpt-image-1" }] }), { autoBind: true });
    expect(bound).toEqual(["chat", "images"]);
    expect(getAiMeta().autoTags).toEqual(["chat", "images"]);
    const saved = host.saves.at(-1);
    expect(saved.contexts.chat.model).toBe("gpt-5.1");
    expect(saved.promptAddons).toEqual({ chat: "keep" });
    // 手动换模型后标记消失
    await bindPurpose("chat", { providerId: "a", model: "gpt-image-1" });
    expect(getAiMeta().autoTags).toEqual(["images"]);
  });

  it("单价：手改与恢复 models.dev", async () => {
    host.file = { version: 2, providers: [p("a")], contexts: { chat: { providerId: "a", model: "gpt-5.1" } } };
    await loadAiSettings();
    await setPurposePrices("chat", { input: 3, output: 4 });
    expect(getAiSettingsSnapshot()!.contexts.chat).toMatchObject({ inputPricePerMillion: 3, outputPricePerMillion: 4 });
    await setPurposePrices("chat", "auto");
    expect(getAiSettingsSnapshot()!.contexts.chat).toMatchObject({ inputPricePerMillion: 1.25, outputPricePerMillion: 10 });
  });

  it("保存失败保留内存状态并给出错误", async () => {
    host.file = { version: 2, providers: [p("a")], contexts: {} };
    await loadAiSettings();
    host.fail = true;
    await bindPurpose("chat", { providerId: "a", model: "gpt-5.1" });
    expect(getAiSettingsSnapshot()!.contexts.chat.model).toBe("gpt-5.1");
    expect(getAiMeta().saveError).toBe("保存失败：disk full");
  });

  it("读 ai.json 失败：界面按空设置显示，但之后的修改不会把空设置写回去；重试读到了就以文件为准", async () => {
    host.file = { version: 2, providers: [p("real")], contexts: { chat: { providerId: "real", model: "m" } } };
    const { invoke } = await import("../platform");
    (invoke as any).mockImplementationOnce(async () => {
      throw new Error("ipc down");
    });
    const s = await loadAiSettings();
    expect(s.providers).toEqual([]);
    expect(getAiMeta().saveError).toContain("读取失败");
    await upsertProvider(p("new"));
    expect(host.saves).toHaveLength(0);
    expect(host.file.providers[0].id).toBe("real");
    const { retrySave } = await import("./settingsStore");
    await retrySave();
    expect(getAiSettingsSnapshot()!.providers.map((x) => x.id)).toEqual(["real"]);
    expect(getAiMeta().saveError).toBeNull();
  });

  it("图片生成可以设为「不使用」（写成空，之后不会被自动选回来）", async () => {
    host.file = { version: 2, providers: [p("a", { models: [{ id: "gpt-image-1" }] })], contexts: { images: { providerId: "a", model: "gpt-image-1" } } };
    await loadAiSettings();
    await bindPurpose("images", "none");
    expect(host.saves.at(-1).contexts.images).toEqual({ providerId: "", model: "" });
    const bound = await upsertProvider(getAiSettingsSnapshot()!.providers[0], { autoBind: true });
    expect(bound).not.toContain("images");
    expect(host.saves.at(-1).contexts.images).toEqual({ providerId: "", model: "" });
  });

  it("浏览器信息：setBrowserAi 整份保存（服务 / promptAddons / version 不丢）；没变化不保存；读回一致", async () => {
    host.file = { version: 2, providers: [p("a")], contexts: { chat: { providerId: "a", model: "m" } }, promptAddons: { segments: "keep" } };
    await loadAiSettings();
    await setBrowserAi({ searchesAndDownloads: true });
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].browserContext).toEqual({ searchesAndDownloads: true });
    expect(host.saves[0].promptAddons).toEqual({ segments: "keep" });
    expect(host.saves[0].providers.map((x: any) => x.id)).toEqual(["a"]);
    expect(host.saves[0].version).toBe(2);
    await setBrowserAi({ searchesAndDownloads: true });
    expect(host.saves).toHaveLength(1);
    await setBrowserAi({ use: false });
    expect(host.saves[1].browserContext).toEqual({ searchesAndDownloads: true, use: false });
    __resetForTest();
    await loadAiSettings();
    expect(browserAiSettingsOf(getAiSettingsSnapshot())).toEqual({ use: false, searchesAndDownloads: true });
  });

  it("更换服务商：清掉新服务商没有的绑定（一次保存），再自动挑", async () => {
    host.file = { version: 2, providers: [p("a", { models: [{ id: "old-model" }] })], contexts: { chat: { providerId: "a", model: "old-model" } } };
    await loadAiSettings();
    const bound = await upsertProvider(p("a", { models: [{ id: "gpt-5.1" }] }), { autoBind: true, clear: ["chat"] });
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].contexts.chat.model).toBe("gpt-5.1");
    expect(bound).toContain("chat");
  });
});
