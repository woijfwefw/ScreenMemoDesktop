import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock("../desktop-http", () => ({
  fetch: vi.fn(async (input: any) => {
    seen.urls.push(String(input instanceof Request ? input.url : input));
    throw new Error("net::ERR_CONNECTION_REFUSED");
  }),
}));

import { generateText } from "ai";
import { buildImageModel, buildModel, followsChat, isContextConfigured, resolveContext, runtimeKey, type AiSettings, type ProviderEntry } from "./provider";

const p = (id: string, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  name: id,
  provider: "custom",
  apiKey: "sk-test-good",
  baseUrl: "http://127.0.0.1:18080/v1",
  ...patch,
});
const cli = (id: string): ProviderEntry => ({ id, name: id, provider: "claude-cli", apiKey: "", baseUrl: "C:/npm/claude.cmd" });

beforeEach(() => {
  seen.urls.length = 0;
});

describe("resolveContext / isContextConfigured", () => {
  it("没写过对话用途：沿用第一个服务（旧行为）", () => {
    const s: AiSettings = { providers: [p("a"), p("b")], contexts: {} };
    expect(resolveContext(s, "chat")?.entry.id).toBe("a");
    expect(isContextConfigured(s, "chat")).toBe(false); // API 必须选模型
    expect(isContextConfigured({ providers: [cli("c")], contexts: {} }, "chat")).toBe(true); // CLI 用默认模型
  });

  it("动态归纳跟随对话：没选模型且没指向别的服务", () => {
    const s: AiSettings = {
      providers: [p("a"), p("b")],
      contexts: { chat: { providerId: "a", model: "gpt-5.1", inputPricePerMillion: 1, outputPricePerMillion: 2 }, segments: { providerId: "", model: "" } },
    };
    expect(followsChat(s)).toBe(true);
    expect(resolveContext(s, "segments")).toMatchObject({ model: "gpt-5.1", followsChat: true, inputPricePerMillion: 1 });
    expect(isContextConfigured(s, "segments")).toBe(true);
    // 同一服务、没选模型也算跟随
    expect(followsChat({ ...s, contexts: { ...s.contexts, segments: { providerId: "a", model: "" } } })).toBe(true);
    // 指向别的服务但没选模型：不再借用对话的模型
    const other = { ...s, contexts: { ...s.contexts, segments: { providerId: "b", model: "" } } };
    expect(followsChat(other)).toBe(false);
    expect(resolveContext(other, "segments")).toMatchObject({ model: "" });
    expect(isContextConfigured(other, "segments")).toBe(false);
  });

  it("删掉的服务解析为 null，不改指到第一个服务", () => {
    const s: AiSettings = { providers: [p("b")], contexts: { chat: { providerId: "", model: "" }, segments: { providerId: "", model: "" } } };
    expect(resolveContext(s, "chat")).toBeNull();
    expect(resolveContext(s, "segments")).toBeNull();
    expect(isContextConfigured(s, "chat")).toBe(false);
  });

  it("图片生成严格：必须明确选择、协议支持图片接口、有模型", () => {
    const base: AiSettings = { providers: [cli("c"), p("a"), p("g", { provider: "gemini", baseUrl: "" })], contexts: {} };
    expect(resolveContext(base, "images")).toBeNull();
    expect(isContextConfigured(base, "images")).toBe(false);
    expect(isContextConfigured({ ...base, contexts: { images: { providerId: "a", model: "" } } }, "images")).toBe(false);
    expect(isContextConfigured({ ...base, contexts: { images: { providerId: "a", model: "gpt-image-1" } } }, "images")).toBe(true);
    expect(isContextConfigured({ ...base, contexts: { images: { providerId: "g", model: "imagen" } } }, "images")).toBe(false);
    expect(isContextConfigured({ ...base, contexts: { images: { providerId: "c", model: "x" } } }, "images")).toBe(false);
  });

  it("需要密钥的服务没填密钥不算就绪；本地服务可以不填", () => {
    const s = (e: ProviderEntry): AiSettings => ({ providers: [e], contexts: { chat: { providerId: e.id, model: "m" } } });
    expect(isContextConfigured(s(p("a", { provider: "deepseek", apiKey: "", baseUrl: "" })), "chat")).toBe(false);
    expect(isContextConfigured(s(p("a", { provider: "ollama", apiKey: "", baseUrl: "" })), "chat")).toBe(true);
    expect(isContextConfigured(s(p("a", { provider: "custom", apiKey: "", baseUrl: "" })), "chat")).toBe(false); // 没有地址
  });
});

describe("buildModel 按协议路由", () => {
  const callUrl = async (entry: ProviderEntry, model = "m") => {
    await generateText({ model: buildModel(entry, model), prompt: "hi", maxRetries: 0 }).catch(() => {});
    return seen.urls.at(-1) ?? "";
  };
  it("OpenAI 官方域名走 Responses API，其他宿主走 Chat Completions", async () => {
    expect(await callUrl(p("o", { provider: "openai", baseUrl: "" }))).toBe("https://api.openai.com/v1/responses");
    expect(await callUrl(p("o", { provider: "openai", baseUrl: "http://127.0.0.1:18080/v1" }))).toBe("http://127.0.0.1:18080/v1/chat/completions");
  });
  it("自定义 Anthropic 网关补 /v1，Gemini 走 generateContent，兼容协议原样", async () => {
    expect(await callUrl(p("a", { protocol: "anthropic", baseUrl: "http://127.0.0.1:18080/anthropic" }))).toBe("http://127.0.0.1:18080/anthropic/v1/messages");
    expect(await callUrl(p("c", { provider: "claude", baseUrl: "" }))).toBe("https://api.anthropic.com/v1/messages");
    expect(await callUrl(p("g", { provider: "gemini", baseUrl: "http://127.0.0.1:18080/gemini/v1beta" }), "gemini-2.5-flash")).toBe(
      "http://127.0.0.1:18080/gemini/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(await callUrl(p("r", { baseUrl: "http://127.0.0.1:18080/root" }))).toBe("http://127.0.0.1:18080/root/chat/completions");
    expect(await callUrl(p("q", { provider: "qwen", baseUrl: "" }))).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
  });
  it("CLI 不走 HTTP；图片接口只给 OpenAI / 兼容协议", () => {
    expect(() => buildModel(cli("c"), "")).toThrow();
    expect(() => buildImageModel(p("g", { provider: "gemini", name: "Gemini" }), "imagen")).toThrow("Gemini 不支持图片生成接口");
    expect(() => buildImageModel(p("a"), "")).toThrow();
    expect(buildImageModel(p("a"), "gpt-image-1")).toBeTruthy();
  });
});

describe("runtimeKey", () => {
  it("模型列表变化不影响，地址 / 绑定变化才变", () => {
    const s: AiSettings = { providers: [p("a")], contexts: { chat: { providerId: "a", model: "m" } } };
    const withModels: AiSettings = { ...s, providers: [{ ...p("a"), models: [{ id: "x" }], modelsAt: 5 }] };
    expect(runtimeKey(withModels)).toBe(runtimeKey(s));
    expect(runtimeKey({ ...s, providers: [p("a", { baseUrl: "http://x/v1" })] })).not.toBe(runtimeKey(s));
    expect(runtimeKey({ ...s, contexts: { chat: { providerId: "a", model: "n" } } })).not.toBe(runtimeKey(s));
  });
});
