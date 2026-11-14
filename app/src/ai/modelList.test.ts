import { afterEach, describe, expect, it, vi } from "vitest";
import { capsOf, listModels, parseModelPayload } from "./modelList";
import { ProviderFailure } from "./providerErrors";
import type { ProviderEntry } from "./provider";

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;
const json = (status: number, body: unknown, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = vi.fn(async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), headers: Object.fromEntries(new Headers(init.headers).entries()) });
    const key = `${url.pathname}${url.search}`;
    const route = routes[key] ?? routes[url.pathname];
    if (!route) return json(404, { detail: "Not Found" });
    return route(url, init);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const entry = (patch: Partial<ProviderEntry>): ProviderEntry => ({ id: "p", name: "Mock", provider: "custom", apiKey: "sk-test-good", baseUrl: "http://127.0.0.1:18080/v1", ...patch });

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProviderFailure);
    return (e as ProviderFailure).info;
  }
  throw new Error("expected a failure");
}

afterEach(() => vi.useRealTimers());

describe("payload 解析", () => {
  it("OpenAI {data}、裸数组、{models}、去重、去 models/ 前缀", () => {
    expect(parseModelPayload({ object: "list", data: [{ id: "a" }, { id: " b " }, { id: "a" }, { id: "" }] })?.map((m) => m.id)).toEqual(["a", "b"]);
    expect(parseModelPayload([{ id: "x" }, { slug: "y" }, "z"])?.map((m) => m.id)).toEqual(["x", "y", "z"]);
    expect(parseModelPayload({ models: [{ name: "models/gemini-2.5-pro" }] })?.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);
    expect(parseModelPayload({ data: [{ id: "x".repeat(201) }] })).toEqual([]);
    expect(parseModelPayload({ foo: 1 })).toBeNull();
    expect(parseModelPayload("nope")).toBeNull();
  });
  it("只读声明的能力，不按名字猜", () => {
    expect(capsOf({ id: "gpt-4o-vision-preview" })).toBeUndefined();
    expect(
      capsOf({
        id: "openai/gpt-5",
        architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
        context_length: 400000,
        supported_parameters: ["tools", "reasoning", "temperature"],
      }),
    ).toEqual({ vision: true, imageOut: false, contextTokens: 400000, toolCall: true, reasoning: true });
    expect(capsOf({ id: "g", inputTokenLimit: 1048576 })).toEqual({ contextTokens: 1048576 });
    expect(capsOf({ id: "q", capabilities: { vision: false } })).toEqual({ vision: false });
  });
});

describe("OpenAI 风格列表", () => {
  it("GET {base}/models，带 Bearer 与 Accept", async () => {
    const f = fakeFetch({ "/v1/models": () => json(200, { object: "list", data: [{ id: "gpt-5.1" }, { id: "dall-e-3" }] }) });
    const r = await listModels(entry({}), { fetch: f.fetch });
    expect(r.models.map((m) => m.id)).toEqual(["gpt-5.1", "dall-e-3"]);
    expect(r.host).toBe("127.0.0.1:18080");
    expect(r.rewrittenBase).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].headers.authorization).toBe("Bearer sk-test-good");
    expect(f.calls[0].headers.accept).toBe("application/json");
  });
  it("没有密钥时不带 Authorization（本地服务）", async () => {
    const f = fakeFetch({ "/v1/models": () => json(200, { data: [{ id: "qwen3" }] }) });
    await listModels(entry({ provider: "ollama", apiKey: "", baseUrl: "http://127.0.0.1:18080/v1" }), { fetch: f.fetch });
    expect(f.calls[0].headers.authorization).toBeUndefined();
  });
  it("根地址 404 → 补 /v1 重试，成功就报告改写后的地址", async () => {
    const f = fakeFetch({ "/root/v1/models": () => json(200, { data: [{ id: "m1" }] }) });
    const r = await listModels(entry({ baseUrl: "http://127.0.0.1:18080/root" }), { fetch: f.fetch });
    expect(f.calls.map((c) => new URL(c.url).pathname)).toEqual(["/root/models", "/root/v1/models"]);
    expect(r.rewrittenBase).toBe("http://127.0.0.1:18080/root/v1");
    expect(r.base).toBe("http://127.0.0.1:18080/root/v1");
  });
  it("已有版本段的 404 不重试，报「没有模型列表接口」", async () => {
    const f = fakeFetch({});
    const info = await failure(listModels(entry({ baseUrl: "http://127.0.0.1:18080/nolist/v1" }), { fetch: f.fetch }));
    expect(f.calls).toHaveLength(1);
    expect(info.kind).toBe("noList");
    expect(info.status).toBe(404);
    expect(info.url).toBe("http://127.0.0.1:18080/nolist/v1/models");
  });
  it("…/api/openrouter 不重试", async () => {
    const f = fakeFetch({});
    await failure(listModels(entry({ baseUrl: "https://x.example.com/api/openrouter" }), { fetch: f.fetch }));
    expect(f.calls).toHaveLength(1);
  });
  it("200 但是网页 / 不是 JSON / 形状不认识 → notJson；空列表正常返回", async () => {
    const html = fakeFetch({ "/v1/models": () => json(200, "<html><body>login</body></html>", "text/html") });
    expect((await failure(listModels(entry({}), { fetch: html.fetch }))).kind).toBe("notJson");
    const garbage = fakeFetch({ "/v1/models": () => json(200, "not json", "text/plain") });
    expect((await failure(listModels(entry({}), { fetch: garbage.fetch }))).kind).toBe("notJson");
    const shape = fakeFetch({ "/v1/models": () => json(200, { hello: "world" }) });
    expect((await failure(listModels(entry({}), { fetch: shape.fetch }))).kind).toBe("notJson");
    const empty = fakeFetch({ "/v1/models": () => json(200, { data: [] }) });
    expect((await listModels(entry({}), { fetch: empty.fetch })).models).toEqual([]);
  });
  it("401 带上游原文；500 网页取摘要", async () => {
    const f = fakeFetch({ "/v1/models": () => json(401, { error: { message: "Incorrect API key provided: sk-te****" } }) });
    const info = await failure(listModels(entry({ apiKey: "sk-test-wrong" }), { fetch: f.fetch }));
    expect(info.kind).toBe("auth");
    expect(info.upstream).toBe("Incorrect API key provided: sk-te****");
    const broken = fakeFetch({
      "/broken/v1/models": () => json(500, "<html><head><title>500</title></head><body><h1>500 Internal Server Error</h1><hr>nginx</body></html>", "text/html"),
    });
    const b = await failure(listModels(entry({ baseUrl: "http://127.0.0.1:18080/broken/v1" }), { fetch: broken.fetch }));
    expect(b.kind).toBe("server");
    expect(b.upstream).toBe("500 Internal Server Error nginx");
  });
  it("OpenRouter 的能力字段被保留", async () => {
    const f = fakeFetch({
      "/api/v1/models": () =>
        json(200, { data: [{ id: "openai/gpt-5", architecture: { input_modalities: ["text", "image"] }, context_length: 400000, supported_parameters: ["tools"] }] }),
    });
    const r = await listModels(entry({ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" }), { fetch: f.fetch });
    expect(r.models[0]).toEqual({ id: "openai/gpt-5", caps: { vision: true, contextTokens: 400000, toolCall: true, reasoning: false } });
  });
  it("硅基流动：主列表带对话过滤；第二次取图片模型，失败不影响", async () => {
    const ok = fakeFetch({
      "/v1/models?type=text&sub_type=chat": () => json(200, { data: [{ id: "Qwen/Qwen3-VL-30B-A3B-Instruct" }] }),
      "/v1/models?type=image": () => json(200, { data: [{ id: "Kwai-Kolors/Kolors" }] }),
    });
    const r = await listModels(entry({ provider: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1" }), { fetch: ok.fetch });
    expect(r.models).toEqual([{ id: "Qwen/Qwen3-VL-30B-A3B-Instruct" }, { id: "Kwai-Kolors/Kolors", caps: { kind: "image" } }]);
    const second = fakeFetch({
      "/v1/models?type=text&sub_type=chat": () => json(200, { data: [{ id: "a" }] }),
      "/v1/models?type=image": () => json(500, "boom", "text/plain"),
    });
    const r2 = await listModels(entry({ provider: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1" }), { fetch: second.fetch });
    expect(r2.models.map((m) => m.id)).toEqual(["a"]);
  });
});

describe("Anthropic 与 Gemini", () => {
  it("Anthropic：x-api-key + 版本头，has_more 分页", async () => {
    const f = fakeFetch({
      "/anthropic/v1/models?limit=1000": () => json(200, { data: [{ type: "model", id: "claude-a" }], has_more: true, last_id: "claude-a" }),
      "/anthropic/v1/models?limit=1000&after_id=claude-a": () => json(200, { data: [{ type: "model", id: "claude-b" }], has_more: false, last_id: "claude-b" }),
    });
    const r = await listModels(entry({ protocol: "anthropic", baseUrl: "http://127.0.0.1:18080/anthropic" }), { fetch: f.fetch });
    expect(r.models.map((m) => m.id)).toEqual(["claude-a", "claude-b"]);
    expect(f.calls[0].headers["x-api-key"]).toBe("sk-test-good");
    expect(f.calls[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(f.calls[0].headers.authorization).toBeUndefined();
  });
  it("Anthropic：游标重复 → 分页异常", async () => {
    const f = fakeFetch({
      "/anthropic/v1/models?limit=1000": () => json(200, { data: [{ id: "a" }], has_more: true, last_id: "a" }),
      "/anthropic/v1/models?limit=1000&after_id=a": () => json(200, { data: [{ id: "b" }], has_more: true, last_id: "a" }),
    });
    const info = await failure(listModels(entry({ provider: "claude", baseUrl: "http://127.0.0.1:18080/anthropic/v1" }), { fetch: f.fetch }));
    expect(info.kind).toBe("paging");
  });
  it("Gemini：只留 generateContent，pageToken 分页，上下文来自 inputTokenLimit", async () => {
    const f = fakeFetch({
      "/gemini/v1beta/models?pageSize=1000": () =>
        json(200, {
          models: [
            { name: "models/gemini-2.5-pro", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
          ],
          nextPageToken: "t1",
        }),
      "/gemini/v1beta/models?pageSize=1000&pageToken=t1": () => json(200, { models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] }),
    });
    const r = await listModels(entry({ provider: "gemini", baseUrl: "http://127.0.0.1:18080/gemini/v1beta" }), { fetch: f.fetch });
    expect(r.models).toEqual([{ id: "gemini-2.5-pro", caps: { contextTokens: 1048576 } }, { id: "gemini-2.5-flash" }]);
    expect(f.calls[0].headers["x-goog-api-key"]).toBe("sk-test-good");
  });
});

describe("超时与取消", () => {
  it("20 秒总超时 → timeout", async () => {
    vi.useFakeTimers();
    const hang = vi.fn(
      (_input: any, init: RequestInit = {}) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    ) as unknown as typeof fetch;
    const p = listModels(entry({ baseUrl: "http://127.0.0.1:18080/hang/v1" }), { fetch: hang });
    const check = failure(p);
    await vi.advanceTimersByTimeAsync(20_000);
    const info = await check;
    expect(info.kind).toBe("timeout");
  });
  it("调用方取消 → canceled", async () => {
    const controller = new AbortController();
    const hang = ((_: any, init: RequestInit = {}) =>
      new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const p = failure(listModels(entry({}), { fetch: hang, signal: controller.signal }));
    controller.abort();
    expect((await p).kind).toBe("canceled");
  });
  it("不是 http(s) 地址 → invalidUrl，不发请求", async () => {
    const f = fakeFetch({});
    expect((await failure(listModels(entry({ baseUrl: "ftp://x" }), { fetch: f.fetch }))).kind).toBe("invalidUrl");
    expect(f.calls).toHaveLength(0);
  });
});
