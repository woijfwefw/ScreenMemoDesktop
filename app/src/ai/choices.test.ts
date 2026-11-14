import { describe, expect, it } from "vitest";
import {
  autoBindContexts,
  boundModelIds,
  bucketFor,
  choiceSections,
  classifyKind,
  contextText,
  effectiveModel,
  effectiveModels,
  mergeModels,
  priceText,
  purposesUsing,
  recommend,
  sortChoices,
  withManualModel,
  type Peek,
} from "./choices";
import type { ModelCatalogMeta } from "./catalog";
import type { AiSettings, ProviderEntry } from "./provider";

const meta = (id: string, patch: Partial<ModelCatalogMeta>): ModelCatalogMeta => ({
  providerId: "openai",
  providerName: "OpenAI",
  id,
  name: id,
  inputModalities: ["text"],
  outputModalities: ["text"],
  cost: {},
  ...patch,
});

const CATALOG: Record<string, ModelCatalogMeta> = {
  "gpt-5.1": meta("gpt-5.1", { inputModalities: ["text", "image"], toolCall: true, reasoning: true, contextTokens: 400000, cost: { input: 1.25, output: 10 }, releaseDate: "2025-11-13" }),
  "gpt-4o-mini": meta("gpt-4o-mini", { inputModalities: ["text", "image"], toolCall: true, contextTokens: 128000, cost: { input: 0.15, output: 0.6 }, releaseDate: "2024-07-18" }),
  "deepseek-chat": meta("deepseek-chat", { toolCall: true, contextTokens: 128000, cost: { input: 0.28, output: 0.42 }, releaseDate: "2025-09-29" }),
  "deepseek-reasoner": meta("deepseek-reasoner", { toolCall: false, reasoning: true, contextTokens: 128000, releaseDate: "2025-09-29" }),
  "qwen3-vl-plus": meta("qwen3-vl-plus", { inputModalities: ["text", "image"], toolCall: true, releaseDate: "2025-09-23" }),
  "gpt-image-1": meta("gpt-image-1", { inputModalities: ["text", "image"], outputModalities: ["image"] }),
};
const peek: Peek = (id) => CATALOG[id] ?? null;

const api = (id: string, models: string[] | undefined, patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  name: id.toUpperCase(),
  provider: "custom",
  apiKey: "sk-test-good",
  baseUrl: "http://127.0.0.1:18080/v1",
  models: models?.map((m) => ({ id: m })),
  ...patch,
});
const cli = (id: string, models?: ProviderEntry["models"]): ProviderEntry => ({
  id,
  name: "Claude Code CLI",
  provider: "claude-cli",
  apiKey: "",
  baseUrl: "C:/npm/claude.cmd",
  ...(models ? { models, modelsAt: 1 } : {}),
});
/** 假装从 CLI 拉到的列表（fixture，不是内置） */
const CLI_PULLED: ProviderEntry["models"] = [
  { id: "fx-claude-a", caps: { kind: "chat", vision: true } },
  { id: "fx-claude-b", caps: { kind: "chat", vision: false } },
  { id: "fx-claude-c", caps: { kind: "chat" } },
];

describe("分组（名字只用来分组）", () => {
  it("classifyKind", () => {
    expect(classifyKind("text-embedding-3-small")).toBe("embedding");
    expect(classifyKind("bge-reranker-v2-m3")).toBe("rerank");
    expect(classifyKind("whisper-1")).toBe("audio");
    expect(classifyKind("tts-1-hd")).toBe("audio");
    expect(classifyKind("omni-moderation-latest")).toBe("moderation");
    expect(classifyKind("dall-e-3")).toBe("image");
    expect(classifyKind("gpt-image-1")).toBe("image");
    expect(classifyKind("Kwai-Kolors/Kolors")).toBe("image");
    expect(classifyKind("qwen3-vl-plus")).toBe("chat");
  });
  it("名字里有 vision 也不产生能力", () => {
    const m = effectiveModel({ id: "moonshot-v1-32k-vision-preview" }, null, peek);
    expect(m.vision).toBeUndefined();
    expect(m.kind).toBe("chat");
  });
});

describe("能力合并优先级", () => {
  it("override > 上游声明 > models.dev", () => {
    const entry = api("a", []);
    expect(effectiveModel({ id: "gpt-5.1" }, entry, peek)).toMatchObject({ vision: true, toolCall: true, contextTokens: 400000, priceIn: 1.25, priceOut: 10 });
    expect(effectiveModel({ id: "gpt-5.1", caps: { vision: false, contextTokens: 1000 } }, entry, peek)).toMatchObject({ vision: false, contextTokens: 1000 });
    expect(effectiveModel({ id: "gpt-5.1", caps: { vision: false }, override: { vision: true } }, entry, peek)).toMatchObject({ vision: true, visionOverride: true });
    expect(effectiveModel({ id: "unknown-model" }, entry, peek)).toMatchObject({ vision: undefined, toolCall: undefined, contextTokens: undefined });
  });
  it("目录说只出图 → 图片类；上游声明的 kind 优先", () => {
    expect(effectiveModel({ id: "gpt-image-1" }, null, peek).kind).toBe("image");
    expect(effectiveModel({ id: "my-painter", caps: { kind: "image" } }, null, peek).kind).toBe("image");
  });
  it("排序：对话 → 图像 → 其他；发布日期新的在前；再按 id（数字感知）", () => {
    const sorted = sortChoices(
      ["whisper-1", "dall-e-3", "deepseek-chat", "gpt-5.1", "gpt-4o-mini", "model-10", "model-9"].map((id) => effectiveModel({ id }, null, peek)),
    ).map((m) => m.id);
    expect(sorted).toEqual(["gpt-5.1", "deepseek-chat", "gpt-4o-mini", "model-9", "model-10", "dall-e-3", "whisper-1"]);
  });
});

describe("合并获取结果", () => {
  it("上游为准，保留 override；不再列出的：被用着 / 改过就标 missing，否则丢弃；手动的留在后面", () => {
    const saved = [
      { id: "a", override: { vision: true } },
      { id: "gone-bound" },
      { id: "gone-free" },
      { id: "gone-override", override: { vision: false } },
      { id: "my-manual", manual: true as const },
      { id: "now-listed", manual: true as const },
      { id: "back", missing: true as const },
    ];
    const merged = mergeModels(saved, [{ id: "a", caps: { contextTokens: 9 } }, { id: "now-listed" }, { id: "back" }, { id: "new" }], new Set(["gone-bound"]));
    expect(merged).toEqual([
      { id: "a", caps: { contextTokens: 9 }, override: { vision: true } },
      { id: "now-listed" },
      { id: "back" },
      { id: "new" },
      { id: "gone-bound", missing: true },
      { id: "gone-override", missing: true, override: { vision: false } },
      { id: "my-manual", manual: true },
    ]);
  });
  it("手动添加去重", () => {
    expect(withManualModel([{ id: "a" }], " a ")).toEqual([{ id: "a" }]);
    expect(withManualModel(undefined, "x")).toEqual([{ id: "x", manual: true }]);
  });
});

describe("按用途过滤", () => {
  const MOCK = ["gpt-5.1", "gpt-4o-mini", "deepseek-chat", "qwen3-vl-plus", "text-embedding-3-small", "whisper-1", "tts-1", "dall-e-3", "gpt-image-1", "omni-moderation-latest", "bge-reranker-v2-m3"];
  const s: AiSettings = { providers: [api("a", MOCK), api("g", ["gemini-x"], { provider: "gemini", baseUrl: "" }), cli("c", CLI_PULLED)], contexts: {} };

  it("对话：只看对话模型，隐藏数量", () => {
    const r = choiceSections(s, "chat", { only: true, peek });
    expect(r.sections[0].shown.map((m) => m.id)).toEqual(["gpt-5.1", "deepseek-chat", "qwen3-vl-plus", "gpt-4o-mini"]);
    expect(r.sections[0].hidden).toBe(7);
    // CLI：默认行 + 从 CLI 拉到的（保持 CLI 给的顺序），没有任何内置别名
    expect(r.sections[2].shown.map((m) => m.id)).toEqual(["", "fx-claude-a", "fx-claude-b", "fx-claude-c"]);
    expect(choiceSections(s, "chat", { only: false, peek }).sections[0].shown).toHaveLength(11);
  });
  it("动态归纳：能看图的在前，未知的折叠；CLI 只藏明确说了不能看图的", () => {
    const r = choiceSections(s, "segments", { only: true, peek });
    expect(r.sections[0].shown.map((m) => m.id)).toEqual(["gpt-5.1", "qwen3-vl-plus", "gpt-4o-mini"]);
    expect(r.sections[0].unknown.map((m) => m.id)).toEqual([]);
    expect(r.sections[0].hidden).toBe(8); // deepseek-chat (不能看图) + 7 个非对话
    expect(r.sections[1].unknown.map((m) => m.id)).toEqual(["gemini-x"]);
    expect(r.sections[2].shown.map((m) => m.id)).toEqual(["", "fx-claude-a", "fx-claude-c"]);
    expect(r.sections[2].hidden).toBe(1);
  });
  it("图片生成：只列支持图片接口的服务，只看图片模型", () => {
    const r = choiceSections(s, "images", { only: true, peek });
    expect(r.sections.map((x) => x.entry.id)).toEqual(["a"]);
    expect(r.unsupported).toBe(2);
    expect(r.sections[0].shown.map((m) => m.id)).toEqual(["dall-e-3", "gpt-image-1"]);
  });
  it("搜索跨服务按模型 id 与服务名", () => {
    const r = choiceSections(s, "chat", { only: true, query: "deep", peek });
    expect(r.sections[0].shown.map((m) => m.id)).toEqual(["deepseek-chat"]);
    expect(r.sections[2].shown).toHaveLength(0);
    expect(choiceSections(s, "chat", { only: true, query: "claude code", peek }).sections[2].shown).toHaveLength(4);
  });
  it("bucketFor 关掉筛选时全部显示", () => {
    expect(bucketFor("segments", effectiveModel({ id: "whisper-1" }, null, peek), s.providers[0], false)).toBe("show");
  });
});

describe("自动绑定", () => {
  it("API：对话选第一个能调工具的；对话模型能看图就让归纳跟随；图片选第一个图片模型", () => {
    const entry = api("a", ["deepseek-reasoner", "gpt-5.1", "dall-e-3", "gpt-image-1"]);
    const s: AiSettings = { providers: [entry], contexts: {} };
    const r = autoBindContexts(s, entry, { peek });
    expect(r.bound).toEqual(["chat", "images"]);
    expect(r.contexts.chat).toEqual({ providerId: "a", model: "gpt-5.1", inputPricePerMillion: 1.25, outputPricePerMillion: 10 });
    expect(r.contexts.segments).toEqual({ providerId: "", model: "" });
    expect(r.contexts.images.model).toBe("dall-e-3");
  });
  it("对话模型不确定能看图、服务里有确定能看图的 → 归纳单独选它", () => {
    const entry = api("a", ["deepseek-chat", "qwen3-vl-plus"]);
    // deepseek-chat 能调工具但不能看图；qwen3-vl-plus 也能调工具（排序在前）→ 先把 qwen 去掉工具能力
    const s: AiSettings = { providers: [entry], contexts: {} };
    const custom: Peek = (id) => (id === "qwen3-vl-plus" ? { ...CATALOG[id], toolCall: false } : peek(id));
    const r = autoBindContexts(s, entry, { peek: custom });
    expect(r.contexts.chat.model).toBe("deepseek-chat");
    expect(r.contexts.segments.model).toBe("qwen3-vl-plus");
    expect(r.bound).toEqual(["chat", "segments"]);
  });
  it("已经设置的用途不动；旧数据里图片只有服务没有模型算没设置", () => {
    const old = api("old", ["gpt-4o-mini"]);
    const entry = api("a", ["gpt-5.1", "gpt-image-1"]);
    const s: AiSettings = {
      providers: [old, entry],
      contexts: { chat: { providerId: "old", model: "gpt-4o-mini" }, images: { providerId: "old", model: "" } },
    };
    const r = autoBindContexts(s, entry, { peek });
    expect(r.bound).toEqual(["images"]);
    expect(r.contexts.chat.model).toBe("gpt-4o-mini");
  });
  it("图片生成写成空（用户选了「不使用」/ 删了原服务）：不再自动替他选", () => {
    const entry = api("a", ["gpt-5.1", "gpt-image-1"]);
    const s: AiSettings = { providers: [entry], contexts: { chat: { providerId: "a", model: "gpt-5.1" }, images: { providerId: "", model: "" } } };
    const r = autoBindContexts(s, entry, { peek });
    expect(r.bound).toEqual([]);
    expect(r.contexts.images).toEqual({ providerId: "", model: "" });
  });
  it("effectiveModels 按列表数组缓存；列表换了就重新算", () => {
    const entry = api("a", ["gpt-5.1", "dall-e-3"]);
    const first = effectiveModels(entry);
    expect(effectiveModels({ ...entry })).toBe(first);
    expect(effectiveModels({ ...entry, name: "renamed" })).not.toBe(first);
    expect(effectiveModels({ ...entry, models: [...entry.models!] })).not.toBe(first);
  });
  it("CLI：对话绑定 CLI 默认模型，归纳跟随对话；不碰图片", () => {
    const c = cli("c");
    const s: AiSettings = { providers: [c], contexts: { segments: { providerId: "zzz", model: "" } } };
    const r = autoBindContexts({ ...s, contexts: {} }, c, { peek });
    expect(r.contexts.chat).toEqual({ providerId: "c", model: "" });
    expect(r.bound).toEqual(["chat"]);
    expect(r.contexts.images).toBeUndefined();
  });
  it("CLI 从没拉过列表：只有「跟随 CLI 配置」一行，列表算未知；不套 models.dev 的价格", () => {
    const never = choiceSections({ providers: [cli("c")], contexts: {} }, "chat", { only: true, peek });
    expect(never.sections[0].shown.map((m) => m.id)).toEqual([""]);
    expect(never.sections[0].listKnown).toBe(false);
    const pulled = effectiveModels(cli("c", [{ id: "gpt-5.1", caps: { kind: "chat", contextTokens: 9000 } }]), { peek });
    expect(pulled[1]).toMatchObject({ id: "gpt-5.1", contextTokens: 9000 });
    expect(pulled[1].priceIn).toBeUndefined();
    expect(pulled[1].toolCall).toBeUndefined();
  });
  it("recommend", () => {
    const models = effectiveModels(api("a", ["deepseek-reasoner", "deepseek-chat", "dall-e-3"]), { peek });
    expect(recommend("chat", models)?.id).toBe("deepseek-chat");
    expect(recommend("segments", models)).toBeUndefined();
    expect(recommend("images", models)?.id).toBe("dall-e-3");
  });
});

describe("用途占用", () => {
  it("跟随对话时归纳算在对话的服务上", () => {
    const s: AiSettings = {
      providers: [api("a", ["gpt-5.1"]), api("b", ["dall-e-3"])],
      contexts: { chat: { providerId: "a", model: "gpt-5.1" }, segments: { providerId: "", model: "" }, images: { providerId: "b", model: "dall-e-3" } },
    };
    expect(purposesUsing(s, "a")).toEqual(["chat", "segments"]);
    expect(purposesUsing(s, "b")).toEqual(["images"]);
    expect([...boundModelIds(s, "a")]).toEqual(["gpt-5.1"]);
  });
});

describe("展示", () => {
  it("上下文与价格", () => {
    expect(contextText(400000)).toBe("400K");
    expect(contextText(128000)).toBe("128K");
    expect(contextText(1048576)).toBe("1M");
    expect(contextText(32768)).toBe("32.8K");
    expect(contextText(undefined)).toBe("—");
    expect(priceText(1.25, 10)).toBe("$1.25 / $10");
    expect(priceText(0.28, 0.42)).toBe("$0.28 / $0.42");
    expect(priceText(undefined, undefined)).toBeNull();
  });
});
