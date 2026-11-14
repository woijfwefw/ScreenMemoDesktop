import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import {
  __configureModelStore,
  __resetModelStore,
  abortDraft,
  cancel,
  getHealth,
  getListState,
  healthOf,
  markTestOk,
  refresh,
  refreshStale,
  signatureOf,
} from "./modelStore";
import { __resetForTest, __setPeekForTest, getAiSettingsSnapshot, loadAiSettings, patchProvider } from "./settingsStore";
import { ProviderFailure } from "./providerErrors";
import type { ListResult } from "./modelList";
import type { ProviderEntry } from "./provider";

const p = (id: string, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  name: id,
  provider: "custom",
  apiKey: "sk-test-good",
  baseUrl: "http://127.0.0.1:18080/v1",
  ...patch,
});
const ok = (ids: string[]): ListResult => ({ models: ids.map((id) => ({ id })), base: "b", url: "u", host: "h", ms: 1, at: 1000 });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

beforeEach(() => {
  __resetForTest();
  __resetModelStore();
  __setPeekForTest(() => null);
  host.saves.length = 0;
});
afterEach(() => __configureModelStore({ lister: null, cliLister: null, now: null }));

describe("模型列表获取", () => {
  it("同一签名的并发请求共用一个", async () => {
    const lister = vi.fn(async () => ok(["a"]));
    __configureModelStore({ lister });
    const e = p("x");
    const [r1, r2] = await Promise.all([refresh(e), refresh(e)]);
    expect(lister).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
    expect(getListState("x")?.status).toBe("ok");
  });

  it("晚到的旧响应被丢弃", async () => {
    const first = deferred<ListResult>();
    const second = deferred<ListResult>();
    const lister = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    __configureModelStore({ lister });
    const a = refresh(p("x"));
    const b = refresh(p("x", { apiKey: "sk-test-other-good" }));
    second.resolve(ok(["new"]));
    expect((await b).kind).toBe("ok");
    first.resolve(ok(["old"]));
    expect((await a).kind).toBe("stale");
    expect(getListState("x")?.signature).toBe(signatureOf(p("x", { apiKey: "sk-test-other-good" })));
  });

  it("取消：状态回到空闲，晚到的响应不改状态", async () => {
    const d = deferred<ListResult>();
    __configureModelStore({ lister: vi.fn(() => d.promise) });
    const r = refresh(p("x"));
    cancel("x");
    expect(getListState("x")).toMatchObject({ status: "idle", canceled: true });
    d.resolve(ok(["late"]));
    expect((await r).kind).toBe("stale");
    expect(getListState("x")?.status).toBe("idle");
  });

  it("CLI 不走 HTTP 列表（交给 cli_models）；缺密钥 / 没填路径的不发请求", async () => {
    const lister = vi.fn(async () => ok(["a"]));
    const cliLister = vi.fn(async () => ({ models: [{ id: "fx-a" }], source: "cache" as const }));
    __configureModelStore({ lister, cliLister });
    expect((await refresh(p("c", { provider: "claude-cli", baseUrl: "C:/x" }))).kind).toBe("ok");
    expect((await refresh(p("c2", { provider: "codex-cli", baseUrl: " " }))).kind).toBe("skipped");
    expect((await refresh(p("d", { provider: "deepseek", apiKey: "", baseUrl: "" }))).kind).toBe("skipped");
    expect(lister).not.toHaveBeenCalled();
    expect(cliLister).toHaveBeenCalledTimes(1);
  });
});

describe("已保存服务的写回", () => {
  it("第一次拿到列表：写回 models / modelsAt 并自动绑定", async () => {
    host.file = { version: 2, providers: [p("x")], contexts: {} };
    await loadAiSettings();
    __configureModelStore({ lister: vi.fn(async () => ok(["gpt-5.1", "dall-e-3"])) });
    await refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    const saved = host.saves.at(-1);
    expect(saved.providers[0].models).toEqual([{ id: "gpt-5.1" }, { id: "dall-e-3" }]);
    expect(saved.providers[0].modelsAt).toBe(1000);
    expect(saved.contexts.chat.model).toBe("gpt-5.1");
    expect(saved.contexts.images.model).toBe("dall-e-3");
  });

  it("列表没变化不保存", async () => {
    host.file = { version: 2, providers: [p("x", { models: [{ id: "a" }], modelsAt: 5 })], contexts: { chat: { providerId: "x", model: "a" } } };
    await loadAiSettings();
    __configureModelStore({ lister: vi.fn(async () => ok(["a"])) });
    await refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    expect(host.saves).toHaveLength(0);
  });

  it("noList 写进设置", async () => {
    host.file = { version: 2, providers: [p("x", { baseUrl: "http://127.0.0.1:18080/nolist/v1", models: [{ id: "m", manual: true }] })], contexts: {} };
    await loadAiSettings();
    __configureModelStore({
      lister: vi.fn(async () => {
        throw new ProviderFailure({ kind: "noList", status: 404, method: "GET", url: "u", host: "h", ms: 1, at: 1 });
      }),
    });
    const r = await refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    expect(r.kind).toBe("error");
    expect(getListState("x")?.status).toBe("warn");
    expect(host.saves.at(-1).providers[0]).toMatchObject({ noList: true, models: [{ id: "m", manual: true }] });
  });

  it("请求期间地址或密钥改了：结果不写回", async () => {
    host.file = { version: 2, providers: [p("x")], contexts: {} };
    await loadAiSettings();
    const d = deferred<ListResult>();
    __configureModelStore({ lister: vi.fn(() => d.promise) });
    const r = refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    await patchProvider("x", { apiKey: "sk-test-changed-good" });
    const savesBefore = host.saves.length;
    d.resolve(ok(["a"]));
    await r;
    expect(host.saves.length).toBe(savesBefore);
    expect(getAiSettingsSnapshot()!.providers[0].models).toBeUndefined();
  });

  it("列表没变化：本次会话里不再反复请求；modelsAt 很旧时只补写一次时间", async () => {
    let now = 10 * 24 * 3600 * 1000;
    host.file = { version: 2, providers: [p("x", { models: [{ id: "a" }], modelsAt: 1 })], contexts: { chat: { providerId: "x", model: "a" } } };
    await loadAiSettings();
    const lister = vi.fn(async () => ({ ...ok(["a"]), at: now }));
    __configureModelStore({ lister, now: () => now });
    refreshStale(getAiSettingsSnapshot()!.providers);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(lister).toHaveBeenCalledTimes(1);
    expect(host.saves).toHaveLength(1);
    expect(host.saves[0].providers[0].modelsAt).toBe(now);
    // 5 分钟后再打开选择器：内存里记着刚获取过，不再请求
    now += 5 * 60 * 1000;
    refreshStale(getAiSettingsSnapshot()!.providers);
    refreshStale(getAiSettingsSnapshot()!.providers);
    await new Promise((r) => setTimeout(r, 0));
    expect(lister).toHaveBeenCalledTimes(1);
    // 再过 20 分钟（超过 10 分钟）：再查一次，但列表没变、modelsAt 刚补过，不写盘
    now += 20 * 60 * 1000;
    refreshStale(getAiSettingsSnapshot()!.providers);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(lister).toHaveBeenCalledTimes(2);
    expect(host.saves).toHaveLength(1);
  });

  it("编辑框里试别的密钥：结论只属于草稿，不覆盖已保存服务的健康状态", async () => {
    host.file = { version: 2, providers: [p("x", { apiKey: "sk-test-wrong", models: [{ id: "a" }] })], contexts: {} };
    await loadAiSettings();
    const saved = getAiSettingsSnapshot()!.providers[0];
    __configureModelStore({
      lister: vi.fn(async (e: ProviderEntry) => {
        if (e.apiKey === "sk-test-wrong") throw new ProviderFailure({ kind: "auth", status: 401, method: "GET", url: "u", host: "h", ms: 1, at: 1 });
        return ok(["a"]);
      }),
    });
    await refresh(saved, { persist: true });
    expect(healthOf(saved)).toMatchObject({ ok: false, kind: "auth" });
    // 草稿换了好密钥：获取成功、测试成功，都不改已保存服务的「密钥无效」
    const draft = { ...saved, apiKey: "sk-test-good" };
    await refresh(draft);
    markTestOk(draft);
    expect(healthOf(saved)).toMatchObject({ ok: false, kind: "auth" });
    // 从没保存过的草稿：不留健康记录
    await refresh(p("draft-only"));
    expect(getHealth("draft-only")).toBeUndefined();
  });

  it("关掉编辑框：中止草稿自己的请求，状态回到请求前；后台刷新不受影响", async () => {
    const d = deferred<ListResult>();
    const lister = vi.fn(() => d.promise);
    __configureModelStore({ lister });
    const r = refresh(p("draft"));
    expect(getListState("draft")?.status).toBe("loading");
    abortDraft("draft", { forget: true });
    expect(getListState("draft")).toBeUndefined();
    expect((lister.mock.calls[0] as any[])[1].signal.aborted).toBe(true);
    d.resolve(ok(["late"]));
    expect((await r).kind).toBe("stale");

    const bg = deferred<ListResult>();
    __configureModelStore({ lister: vi.fn(() => bg.promise) });
    const r2 = refresh(p("saved"), { persist: true });
    abortDraft("saved");
    expect(getListState("saved")?.status).toBe("loading");
    bg.resolve(ok(["a"]));
    expect((await r2).kind).toBe("ok");
  });

  it("旧版主进程（没有 version）：列表只放内存，不写盘", async () => {
    host.file = { providers: [p("x", { models: [{ id: "a" }] })], contexts: { chat: { providerId: "x", model: "a" } } };
    await loadAiSettings();
    __configureModelStore({ lister: vi.fn(async () => ok(["a", "b"])) });
    await refresh(getAiSettingsSnapshot()!.providers[0], { persist: true });
    expect(getAiSettingsSnapshot()!.providers[0].models?.map((m) => m.id)).toEqual(["a", "b"]);
    expect(host.saves).toHaveLength(0);
  });

  it("后台刷新跳过新鲜的、无列表的；CLI 走 cli_models、一轮会话只问一次", async () => {
    const lister = vi.fn(async () => ok(["a"]));
    const cliLister = vi.fn(async () => ({ models: [], source: "none" as const }));
    __configureModelStore({ lister, cliLister, now: () => 1_000_000 });
    refreshStale([
      p("fresh", { modelsAt: 1_000_000 - 60_000 }),
      p("stale", { modelsAt: 1 }),
      p("never"),
      p("nolist", { noList: true }),
      p("cli", { provider: "codex-cli", baseUrl: "C:/codex.cmd" }),
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(lister.mock.calls.map((c: any[]) => c[0].id)).toEqual(["stale", "never"]);
    expect(cliLister).toHaveBeenCalledTimes(1);
    expect((cliLister.mock.calls[0] as any[])[1]).toEqual({ refresh: false, offline: false });
    refreshStale([p("cli", { provider: "codex-cli", baseUrl: "C:/codex.cmd" })]);
    await new Promise((r) => setTimeout(r, 0));
    expect(cliLister).toHaveBeenCalledTimes(1);
  });
});
