import { describe, expect, it } from "vitest";
import { autoFetchHold, bindingsToClear, canBindNow, providerChanged, renameOnChange } from "./dialogLogic";
import type { AiSettings, ProviderEntry } from "../../ai/provider";

const deepseek = (patch: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: "s1",
  name: "DeepSeek",
  provider: "deepseek",
  apiKey: "sk-test-good",
  baseUrl: "https://api.deepseek.com/v1",
  models: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
  ...patch,
});

describe("更换服务商时的名称", () => {
  it("还是默认名（含去重后缀）或空着：换成新服务商的名字", () => {
    expect(renameOnChange("DeepSeek", ["DeepSeek"], "Kimi")).toBe("Kimi");
    expect(renameOnChange("DeepSeek 2", ["DeepSeek"], "Kimi")).toBe("Kimi");
    expect(renameOnChange("  ", ["DeepSeek"], "Kimi")).toBe("Kimi");
    expect(renameOnChange("Custom OpenAI-compatible", ["自定义 OpenAI 兼容", "Custom OpenAI-compatible"], "Kimi")).toBe("Kimi");
  });
  it("用户自己起的名字保留", () => {
    expect(renameOnChange("公司 DeepSeek", ["DeepSeek"], "Kimi")).toBe("公司 DeepSeek");
    expect(renameOnChange("Mock 无列表网关", ["自定义 OpenAI 兼容"], "DeepSeek")).toBe("Mock 无列表网关");
    expect(renameOnChange("DeepSeek2", ["DeepSeek"], "Kimi")).toBe("DeepSeek2");
  });
});

describe("更换服务商后要清掉的用途", () => {
  const original = deepseek();
  const kimi = deepseek({ provider: "moonshot", baseUrl: "https://api.moonshot.cn/v1", apiKey: "", models: [{ id: "kimi-k2-turbo-preview" }] });
  const settings = (contexts: AiSettings["contexts"]): AiSettings => ({ providers: [original], contexts });

  it("绑在这个服务上、新服务商没有的模型清掉；跟随对话的归纳不单独清", () => {
    const s = settings({ chat: { providerId: "s1", model: "deepseek-chat" }, segments: { providerId: "", model: "" } });
    expect(bindingsToClear(s, original, kimi)).toEqual(["chat"]);
  });
  it("新服务商也有这个模型就留着；绑在别的服务上的不管", () => {
    const keep = deepseek({ provider: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1" });
    const s = settings({ chat: { providerId: "s1", model: "deepseek-chat" }, images: { providerId: "other", model: "dall-e-3" } });
    expect(bindingsToClear(s, original, keep)).toEqual([]);
  });
  it("单独绑定的归纳、图片也清；行菜单里刚选的以用户为准", () => {
    const s = settings({
      chat: { providerId: "s1", model: "deepseek-chat" },
      segments: { providerId: "s1", model: "deepseek-reasoner" },
      images: { providerId: "s1", model: "x-image" },
    });
    expect(bindingsToClear(s, original, kimi)).toEqual(["chat", "segments", "images"]);
    expect(bindingsToClear(s, original, kimi, ["chat"])).toEqual(["segments", "images"]);
  });
  it("API → CLI：原来的模型 CLI 没有，清掉（自动绑定会改成 CLI 默认模型）；没换服务商时什么都不清", () => {
    const cli = deepseek({ provider: "claude-cli", baseUrl: "C:/npm/claude.cmd", apiKey: "", models: undefined });
    const s = settings({ chat: { providerId: "s1", model: "deepseek-chat" } });
    expect(providerChanged(original, cli)).toBe(true);
    expect(bindingsToClear(s, original, cli)).toEqual(["chat"]);
    expect(bindingsToClear(s, original, deepseek({ name: "renamed" }))).toEqual([]);
  });
});

describe("行菜单「用于 …」什么时候立刻生效", () => {
  const original = deepseek();
  it("同一份配置、已保存的模型：立刻生效", () => {
    expect(canBindNow(original, deepseek({ name: "renamed" }), "deepseek-chat")).toBe(true);
  });
  it("草稿里新加的模型、改过能力标记、换了密钥 / 服务商：推迟到保存", () => {
    expect(canBindNow(original, deepseek({ models: [...original.models!, { id: "draft-only-x", manual: true }] }), "draft-only-x")).toBe(false);
    expect(canBindNow(original, deepseek({ models: [{ id: "deepseek-chat", override: { vision: true } }] }), "deepseek-chat")).toBe(false);
    expect(canBindNow(original, deepseek({ apiKey: "sk-test-other-good" }), "deepseek-chat")).toBe(false);
    expect(canBindNow(original, deepseek({ provider: "moonshot" }), "deepseek-chat")).toBe(false);
    expect(canBindNow(null, deepseek(), "deepseek-chat")).toBe(false);
  });
});

describe("自动获取先停一下", () => {
  it("明文 http 指向公网：不自动发密钥；本机 / 局域网照常", () => {
    expect(autoFetchHold(deepseek({ baseUrl: "http://gateway.example.com/v1" }), null)).toBe("plainHttp");
    expect(autoFetchHold(deepseek({ baseUrl: "http://127.0.0.1:18080/v1" }), null)).toBeNull();
    expect(autoFetchHold(deepseek({ baseUrl: "http://192.168.1.5:3000/v1" }), null)).toBeNull();
    expect(autoFetchHold(deepseek({ baseUrl: "http://gateway.example.com/v1", apiKey: "" }), null)).toBeNull();
  });
  it("已保存的服务改到另一个主机、密钥没换：先不发", () => {
    const original = deepseek();
    expect(autoFetchHold(deepseek({ baseUrl: "https://evil.example.com/v1" }), original)).toBe("hostChanged");
    expect(autoFetchHold(deepseek({ baseUrl: "https://evil.example.com/v1", apiKey: "sk-test-new-good" }), original)).toBeNull();
    expect(autoFetchHold(deepseek({ baseUrl: "https://api.deepseek.com" }), original)).toBeNull();
  });
});
