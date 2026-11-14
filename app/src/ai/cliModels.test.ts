/**
 * 本机 CLI 的模型列表在渲染层的部分：modelStore 的状态 / 合并 / 落盘 / 退回缓存、cliInfo 的档位与默认值，
 * 以及「预设里不许再写死模型 / 档位」的守卫。主进程（cli_models）全部用假的 lister，不起任何进程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const host = vi.hoisted(() => ({ file: null as any, saves: [] as any[] }));
vi.mock("../platform", () => ({
  invoke: vi.fn(async (cmd: string, args?: any) => {
    if (cmd === "ai_settings") return structuredClone(host.file);
    if (cmd === "save_ai_settings") {
      host.saves.push(structuredClone(args.settings));
      host.file = structuredClone(args.settings);
      return null;
    }
    throw new Error(`unexpected ${cmd}`);
  }),
  Channel: class {},
}));

import { __configureModelStore, __resetModelStore, ensureCli, getListState, healthOf, refresh, refreshStale, warmCli } from "./modelStore";
import { __resetForTest, __setPeekForTest, getAiSettingsSnapshot, loadAiSettings } from "./settingsStore";
import {
  __resetCliMeta,
  cliMetaOf,
  effortChoices,
  effortMismatch,
  listedFromCli,
  resolvedCliModel,
  setCliMeta,
  EFFORT_LABELS,
  type CliModelsResult,
} from "./cliInfo";
import { PRESETS } from "./presets";
import * as provider from "./provider";
import { choiceSections, effectiveModels } from "./choices";
import type { ProviderEntry } from "./provider";

const codex = (id: string, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  name: "Codex CLI",
  provider: "codex-cli",
  apiKey: "",
  baseUrl: "C:/fake bin/codex.cmd",
  effort: "",
  ...patch,
});
const claude = (id: string, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  name: "Claude Code CLI",
  provider: "claude-cli",
  apiKey: "",
  baseUrl: "C:/fake bin/claude.cmd",
  effort: "",
  ...patch,
});

/** fixture：假装 Codex 报告的列表 */
const PULLED: CliModelsResult = {
  models: [
    { id: "fx-sol", name: "FX Sol", contextTokens: 500000, vision: true, efforts: ["low", "medium", "high", "ultra"], defaultEffort: "low" },
    { id: "fx-luna", name: "FX Luna", contextTokens: 272000, vision: false, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ],
  defaultModel: "fx-sol",
  defaultEffort: "ultra",
  effortLevels: ["low", "medium", "high", "ultra"],
  source: "app-server",
  fetchedAt: 5000,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  __resetForTest();
  __resetModelStore();
  __resetCliMeta();
  __setPeekForTest(() => null);
  host.saves.length = 0;
});
afterEach(() => __configureModelStore({ lister: null, cliLister: null, now: null }));

describe("CLI 模型列表 · modelStore", () => {
  it("第一次拉到：合并写进 ai.json（id / 上下文 / 看图），元数据放内存；对话自动绑定「跟随 CLI 配置」", async () => {
    host.file = { version: 2, providers: [codex("c")], contexts: {} };
    await loadAiSettings();
    const cliLister = vi.fn(async () => PULLED);
    __configureModelStore({ cliLister, now: () => 6000 });
    const out = await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
    expect(out.kind).toBe("ok");
    expect((cliLister.mock.calls[0] as any[])[1]).toEqual({ refresh: true, offline: false });
    const saved = host.saves.at(-1).providers[0];
    expect(saved.models).toEqual([
      { id: "fx-sol", caps: { kind: "chat", vision: true, contextTokens: 500000 } },
      { id: "fx-luna", caps: { kind: "chat", vision: false, contextTokens: 272000 } },
    ]);
    expect(saved.modelsAt).toBe(5000);
    expect(host.saves.at(-1).contexts.chat).toEqual({ providerId: "c", model: "" });
    // 显示名 / 档位 / 默认值不落盘，在内存里
    expect(JSON.stringify(host.saves.at(-1))).not.toContain("FX Sol");
    const entry = getAiSettingsSnapshot()!.providers[0];
    expect(cliMetaOf(entry)?.defaultModel).toBe("fx-sol");
    expect(resolvedCliModel(entry, "")).toBe("fx-sol");
    expect(getListState("c")).toMatchObject({ status: "ok", count: 2, host: "Codex" });
    expect(healthOf(entry)).toMatchObject({ ok: true });
    // 重启后（内存清空）列表和数量还在
    __resetCliMeta();
    expect(effectiveModels(getAiSettingsSnapshot()!.providers[0]).map((m) => m.id)).toEqual(["", "fx-sol", "fx-luna"]);
  });

  it("拉取失败但有本机缓存：显示缓存（warn），不标坏健康状态；不写回设置（不会把只有新列表里有的模型标成未列出）", async () => {
    host.file = {
      version: 2,
      providers: [codex("c", { models: [{ id: "fx-new", caps: { kind: "chat" } }, { id: "mine", manual: true }], modelsAt: 9000 })],
      contexts: { chat: { providerId: "c", model: "fx-new" } },
    };
    await loadAiSettings();
    __configureModelStore({ cliLister: async () => ({ ...PULLED, source: "cache", error: "fake: not logged in" }) });
    const out = await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
    expect(out.kind).toBe("ok");
    const st = getListState("c")!;
    expect(st.status).toBe("warn");
    expect(st.error).toMatchObject({ kind: "cliFallback", upstream: "fake: not logged in", host: "Codex" });
    expect(healthOf(getAiSettingsSnapshot()!.providers[0])).toBeUndefined();
    expect(host.saves).toHaveLength(0);
    expect(getAiSettingsSnapshot()!.providers[0].models).toEqual([{ id: "fx-new", caps: { kind: "chat" } }, { id: "mine", manual: true }]);
    // 主进程给的是上次拉到的（不是 Codex 缓存）：换一种说法
    __configureModelStore({ cliLister: async () => ({ ...PULLED, error: "fake: not logged in" }) });
    await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
    expect(getListState("c")!.error).toMatchObject({ kind: "cliStale" });
    expect(host.saves).toHaveLength(0);
  });

  it("比已保存列表还旧的结果（重启后读到旧缓存）不覆盖；上游没给的上下文 / 看图沿用已保存的", async () => {
    host.file = {
      version: 2,
      providers: [codex("c", { models: [{ id: "fx-sol", caps: { kind: "chat", contextTokens: 777 } }, { id: "fx-new", caps: { kind: "chat" } }], modelsAt: 9000 })],
      contexts: { chat: { providerId: "c", model: "fx-new" } },
    };
    await loadAiSettings();
    __configureModelStore({ cliLister: async () => ({ ...PULLED, source: "cache", fetchedAt: 5000 }) });
    await refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    expect(host.saves).toHaveLength(0);
    // 新的拉取：没有上下文的沿用已保存的 777
    __configureModelStore({
      cliLister: async () => ({ models: [{ id: "fx-sol" }, { id: "fx-new", vision: true }], source: "app-server", fetchedAt: 10_000 }),
    });
    await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
    expect(getAiSettingsSnapshot()!.providers[0].models).toEqual([
      { id: "fx-sol", caps: { kind: "chat", contextTokens: 777 } },
      { id: "fx-new", caps: { kind: "chat", vision: true } },
    ]);
  });

  it("CLI 列表拉不到的健康状态只在这一轮会话里（不写进 localStorage）", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    try {
      host.file = { version: 2, providers: [claude("k", { models: [{ id: "fx-a" }], modelsAt: 1 })], contexts: {} };
      await loadAiSettings();
      __configureModelStore({ cliLister: async () => ({ models: [], source: "none", error: "boom" }) });
      await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
      expect(healthOf(getAiSettingsSnapshot()!.providers[0])).toMatchObject({ ok: false, kind: "cli" });
      expect(store.get("sm_ai_health") ?? "{}").not.toContain('"cli"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("拉取失败、什么都没有：error + 健康状态；已保存的列表不动", async () => {
    host.file = { version: 2, providers: [claude("k", { models: [{ id: "fx-a" }], modelsAt: 1 })], contexts: {} };
    await loadAiSettings();
    __configureModelStore({ cliLister: async () => ({ models: [], source: "none", error: "Claude Code CLI 没有在 15 秒内返回模型列表" }) });
    const out = await refresh(getAiSettingsSnapshot()!.providers[0], { force: true, persist: true });
    expect(out).toMatchObject({ kind: "error", error: { kind: "cli", host: "Claude Code" } });
    expect(getListState("k")?.status).toBe("error");
    expect(healthOf(getAiSettingsSnapshot()!.providers[0])).toMatchObject({ ok: false, kind: "cli" });
    expect(host.saves).toHaveLength(0);
    expect(getAiSettingsSnapshot()!.providers[0].models).toEqual([{ id: "fx-a" }]);
  });

  it("offline 只拿到默认值：不改列表、不写盘、状态回到请求前", async () => {
    host.file = { version: 2, providers: [claude("k", { models: [{ id: "fx-a" }], modelsAt: 1 })], contexts: {} };
    await loadAiSettings();
    const cliLister = vi.fn(async () => ({ models: [], source: "none" as const, defaultModel: "fx-a" }));
    __configureModelStore({ cliLister });
    warmCli(getAiSettingsSnapshot()!.providers);
    await tick();
    await tick();
    expect((cliLister.mock.calls[0] as any[])[1]).toEqual({ refresh: false, offline: true });
    expect(getListState("k")).toBeUndefined();
    expect(host.saves).toHaveLength(0);
    expect(cliMetaOf(getAiSettingsSnapshot()!.providers[0])?.defaultModel).toBe("fx-a");
    // warm 只一次
    warmCli(getAiSettingsSnapshot()!.providers);
    await tick();
    expect(cliLister).toHaveBeenCalledTimes(1);
  });

  it("不会刷出一堆进程：同一份配置在拉就共用；自动请求每轮会话一次；Claude 有列表时自动请求只读文件", async () => {
    const d = deferred<CliModelsResult>();
    const cliLister = vi.fn(() => d.promise);
    __configureModelStore({ cliLister });
    const e = codex("c");
    const a = refresh(e);
    const c = ensureCli(e);
    refreshStale([e, e]);
    // 「拉取模型」碰上后台那次：等它回来再自己真的问一次（两个「拉取模型」共用一次）
    const b = refresh(e, { force: true });
    const b2 = refresh(e, { force: true });
    expect(cliLister).toHaveBeenCalledTimes(1);
    d.resolve(PULLED);
    expect(await c).toBe(await a);
    expect((await b).kind).toBe("ok");
    expect(await b2).toBe(await b);
    expect(cliLister).toHaveBeenCalledTimes(2);
    expect((cliLister.mock.calls[1] as any[])[1]).toEqual({ refresh: true, offline: false });
    expect((await ensureCli(e)).kind).toBe("skipped");
    refreshStale([e]);
    await tick();
    expect(cliLister).toHaveBeenCalledTimes(2);
    // 「拉取模型」随时可以再拉
    __configureModelStore({ cliLister: vi.fn(async () => PULLED) });
    expect((await refresh(e, { force: true })).kind).toBe("ok");

    const k = vi.fn(async () => ({ models: [], source: "none" as const }));
    __configureModelStore({ cliLister: k });
    refreshStale([claude("k", { models: [{ id: "fx-a" }] })]);
    await tick();
    expect((k.mock.calls[0] as any[])[1]).toEqual({ refresh: false, offline: true });
  });

  it("只读文件的那次还在路上时打开设置：等它回来再自动问一次 CLI（不会被吞掉）", async () => {
    const offline = deferred<CliModelsResult>();
    const cliLister = vi.fn().mockReturnValueOnce(offline.promise).mockResolvedValueOnce(PULLED);
    __configureModelStore({ cliLister });
    const e = claude("k");
    warmCli([e]);
    refreshStale([e]);
    expect(cliLister).toHaveBeenCalledTimes(1);
    offline.resolve({ models: [], source: "none" });
    await tick();
    await tick();
    expect(cliLister).toHaveBeenCalledTimes(2);
    expect((cliLister.mock.calls[1] as any[])[1]).toEqual({ refresh: false, offline: false });
  });

  it("编辑框里拉取、可执行文件没改：结果直接存进服务", async () => {
    host.file = { version: 2, providers: [claude("k")], contexts: {} };
    await loadAiSettings();
    __configureModelStore({ cliLister: async () => ({ ...PULLED, source: "cli" }) });
    const draft = structuredClone(getAiSettingsSnapshot()!.providers[0]);
    await refresh(draft, { force: true });
    expect(getAiSettingsSnapshot()!.providers[0].models?.map((m) => m.id)).toEqual(["fx-sol", "fx-luna"]);
    // 换了路径的草稿：只属于草稿
    __configureModelStore({ cliLister: async () => ({ ...PULLED, models: [PULLED.models[0]], source: "cli" }) });
    await refresh({ ...draft, baseUrl: "D:/elsewhere/claude.exe" }, { force: true });
    expect(getAiSettingsSnapshot()!.providers[0].models?.map((m) => m.id)).toEqual(["fx-sol", "fx-luna"]);
  });

  it("晚到的旧响应丢弃（路径改了）", async () => {
    const first = deferred<CliModelsResult>();
    const cliLister = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ...PULLED, models: [PULLED.models[1]] });
    __configureModelStore({ cliLister });
    const a = refresh(codex("c"));
    const b = refresh(codex("c", { baseUrl: "D:/other/codex.exe" }));
    expect((await b).kind).toBe("ok");
    first.resolve(PULLED);
    expect((await a).kind).toBe("stale");
    expect(getListState("c")?.count).toBe(1);
    // 元数据按路径对上：旧路径的不算
    expect(cliMetaOf(codex("c"))).toBeUndefined();
    expect(cliMetaOf(codex("c", { baseUrl: "D:/other/codex.exe" }))?.models).toHaveLength(1);
  });
});

describe("cliInfo", () => {
  const e = codex("c");
  it("档位选项来自上游；当前值不在里面也保留；没拉到就只有当前值", () => {
    expect(effortChoices(PULLED)).toEqual(["low", "medium", "high", "ultra"]);
    expect(effortChoices({ models: [{ id: "a", efforts: ["low", "future"] }], source: "cli", effortLevels: ["low", "max"] })).toEqual(["low", "max", "future"]);
    expect(effortChoices(undefined, "xhigh")).toEqual(["xhigh"]);
    expect(effortChoices(PULLED, "weird")).toEqual(["low", "medium", "high", "ultra", "weird"]);
    expect(effortChoices(undefined)).toEqual([]);
  });
  it("模型不支持选的档位：给出会改用的档位；跟随配置时按 CLI 的默认档位判断；数据不全不提示", () => {
    expect(effortMismatch(PULLED, "fx-luna", "ultra")).toEqual({ model: "fx-luna", effort: "ultra", fallback: "medium" });
    expect(effortMismatch(PULLED, "fx-luna", "")).toEqual({ model: "fx-luna", effort: "ultra", fallback: "medium" });
    expect(effortMismatch(PULLED, "", "")).toBeNull(); // 默认模型 fx-sol 支持 ultra
    expect(effortMismatch(PULLED, "fx-sol", "ultra")).toBeNull();
    expect(effortMismatch(PULLED, "unknown-model", "ultra")).toBeNull();
    expect(effortMismatch(undefined, "fx-luna", "ultra")).toBeNull();
  });
  it("落盘字段：kind = chat，只取上游声明的上下文 / 看图", () => {
    expect(listedFromCli({ models: [{ id: "a" }, { id: "b", vision: false, contextTokens: 10, efforts: ["low"] }], source: "cli" })).toEqual([
      { id: "a", caps: { kind: "chat" } },
      { id: "b", caps: { kind: "chat", vision: false, contextTokens: 10 } },
    ]);
  });
  it("offline 的默认值不盖掉这一轮拉到的元数据", () => {
    setCliMeta("c", e, PULLED);
    setCliMeta("c", e, { models: [], source: "none", defaultModel: "fx-luna" });
    expect(cliMetaOf(e)?.models).toHaveLength(2);
    expect(cliMetaOf(e)?.defaultModel).toBe("fx-luna");
  });
  it("拉取失败（空列表 + 错误）不抹掉上次拉到的显示名 / 档位", () => {
    setCliMeta("c", e, PULLED);
    setCliMeta("c", e, { models: [], source: "none", error: "timeout" });
    expect(cliMetaOf(e)).toMatchObject({ error: "timeout", effortLevels: PULLED.effortLevels });
    expect(cliMetaOf(e)?.models.map((m) => m.name)).toEqual(["FX Sol", "FX Luna"]);
  });
  it("编辑框里试别的路径：只写那条路径的元数据，已保存的那份不受影响", () => {
    setCliMeta("c", e, PULLED);
    const draft = { ...e, baseUrl: "D:/elsewhere/codex.exe" };
    setCliMeta("c", draft, { ...PULLED, models: [PULLED.models[1]], defaultModel: "fx-luna" });
    expect(cliMetaOf(e)?.defaultModel).toBe("fx-sol");
    expect(cliMetaOf(draft)?.defaultModel).toBe("fx-luna");
  });
  it("默认行的能力跟着 CLI 现在的默认模型：只看图时文字模型的默认行被藏起来", () => {
    const entry = codex("c", { models: [{ id: "fx-sol", caps: { kind: "chat", vision: true, contextTokens: 500000 } }, { id: "fx-luna", caps: { kind: "chat", vision: false } }] });
    setCliMeta("c", entry, { ...PULLED, defaultModel: "fx-luna" });
    const s = { providers: [entry], contexts: {} };
    expect(effectiveModels(entry)[0]).toMatchObject({ id: "", cliDefault: true, vision: false });
    expect(choiceSections(s, "segments", { only: true }).sections[0].shown.map((m) => m.id)).toEqual(["fx-sol"]);
    setCliMeta("c", entry, { ...PULLED, defaultModel: "fx-sol" });
    expect(effectiveModels(entry)[0]).toMatchObject({ id: "", vision: true, contextTokens: 500000 });
    // 搜索按默认行显示的内容（默认模型名）也能找到它
    expect(choiceSections(s, "chat", { only: true, query: "sol" }).sections[0].shown.map((m) => m.id)).toEqual(["", "fx-sol"]);
  });
  it("动态归纳选了「跟随 CLI 配置」：和对话同一个 CLI 也不算跟随对话", () => {
    const c = codex("c");
    const s = { providers: [c], contexts: { chat: { providerId: "c", model: "fx-sol" }, segments: { providerId: "c", model: "" } } };
    expect(provider.followsChat(s)).toBe(false);
    expect(provider.resolveContext(s, "segments")).toMatchObject({ model: "" });
    expect(provider.followsChat({ ...s, contexts: { ...s.contexts, segments: { providerId: "", model: "" } } })).toBe(true);
  });
});

describe("不写死模型 / 档位", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  it("预设里没有模型列表：除了 regions，预设的字段都不是数组", () => {
    for (const p of PRESETS) {
      const arrays = Object.entries(p).filter(([, v]) => Array.isArray(v)).map(([k]) => k);
      expect(arrays.filter((k) => k !== "regions"), p.id).toEqual([]);
      expect(p, p.id).not.toHaveProperty("cliModels");
      expect(p, p.id).not.toHaveProperty("models");
    }
  });
  it("源码里没有 cliModels / EFFORT_OPTIONS / 写死的模型列表、默认模型、默认档位", () => {
    const root = join(here, "../..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (!["node_modules", "__fixtures__", "dist", "dist-desktop"].includes(name)) walk(path);
        } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$|\.d\.ts$/.test(name) && name !== "i18n.ts") files.push(path);
      }
    };
    walk(join(root, "src"));
    walk(join(root, "desktop"));
    expect(files.length).toBeGreaterThan(50);
    const MODEL = String.raw`(?:gpt-\d[\w.-]*|o\d(?:-[\w]+)?|claude-(?:\d|sonnet|opus|haiku)[\w.-]*|sonnet|opus|haiku|gemini-\d[\w.-]*|deepseek-(?:chat|reasoner|v\d)[\w.-]*)`;
    // 模型数组（一个元素也算）：["gpt-6"] / ['sonnet', …] / [..., "gpt-5.4"]
    const modelArray = new RegExp(String.raw`\[\s*(?:["'][^"'\n]*["']\s*,\s*)*["']${MODEL}["']`, "i");
    // 写死的默认模型 / 默认档位：x || "gpt-6" / x ?? "medium"
    const modelDefault = new RegExp(String.raw`(?:\|\||\?\?)\s*["']${MODEL}["']`, "i");
    const effortDefault = /(?:\|\||\?\?)\s*["'](?:none|minimal|low|medium|high|xhigh|max|ultra)["']/;
    const effortArray = /\[\s*["'](?:minimal|low|medium|high|xhigh|max|ultra)["']\s*,\s*["'](?:minimal|low|medium|high|xhigh|max|ultra)["']/;
    /** 允许的：models.dev 元数据匹配用的 Claude 家族名（不是给用户选的列表）；生图工具的 quality 参数（不是推理档位） */
    const allowed = (file: string, line: string) =>
      (file.endsWith("catalog.ts") && /const families = new Set\(/.test(line)) || (file.endsWith("agent.ts") && /quality: z\.enum\(/.test(line));
    const hits: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (/^\s*(?:\/\/|\*|\/\*)/.test(line) || allowed(file, line)) return;
          if (/cliModels\s*[:?]\s*\[|EFFORT_OPTIONS|MODEL_CAPS|PROVIDER_PRESETS/.test(line) || modelArray.test(line) || modelDefault.test(line) || effortDefault.test(line) || effortArray.test(line)) {
            hits.push(`${file.slice(root.length + 1)}:${i + 1}: ${line.trim()}`);
          }
        });
    }
    expect(hits).toEqual([]);
    expect(provider).not.toHaveProperty("EFFORT_OPTIONS");
    expect(provider).not.toHaveProperty("PROVIDER_PRESETS");
  });
  it("守卫本身能抓到写死的列表（防止正则失效）", () => {
    const MODEL = String.raw`(?:gpt-\d[\w.-]*|o\d(?:-[\w]+)?|claude-(?:\d|sonnet|opus|haiku)[\w.-]*|sonnet|opus|haiku|gemini-\d[\w.-]*|deepseek-(?:chat|reasoner|v\d)[\w.-]*)`;
    const modelArray = new RegExp(String.raw`\[\s*(?:["'][^"'\n]*["']\s*,\s*)*["']${MODEL}["']`, "i");
    const modelDefault = new RegExp(String.raw`(?:\|\||\?\?)\s*["']${MODEL}["']`, "i");
    for (const bad of [`cliModels: ["gpt-5.4-codex", "gpt-5.4"]`, `const m = ['gpt-6']`, `["", "sonnet"]`, `models: ["claude-sonnet-4-5"]`]) expect(modelArray.test(bad), bad).toBe(true);
    expect(modelDefault.test(`model || "gpt-6-astra"`)).toBe(true);
    expect(modelArray.test(`["regions", "en"]`)).toBe(false);
  });
  it("档位只有显示用的标签（键是档位值、值是中文标签），没有「推荐」之类的默认", () => {
    for (const [k, v] of Object.entries(EFFORT_LABELS)) {
      expect(k).toMatch(/^[a-z]+$/);
      expect(v).not.toMatch(/推荐|默认/);
    }
  });
  it("主进程不再塞默认档位", () => {
    const cli = readFileSync(join(here, "../../desktop/cli.ts"), "utf8");
    expect(cli).not.toMatch(/\|\|\s*"(?:low|medium|high)"/);
    expect(cli).not.toMatch(/\[\s*"high",\s*"medium",\s*"low"\s*\]/);
    expect(cli).not.toMatch(/model_reasoning_effort=/);
  });
});
