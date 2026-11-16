/**
 * get_images 的截图怎么到服务商：用真实的 @ai-sdk 各家转换器（provider.ts buildModel）发一段带截图工具结果的对话，
 * 只把桌面宿主的 fetch 换成假的，检查请求体。
 * - Chat Completions（OpenAI 兼容、非官方域名的 OpenAI）：tool 消息里只有文字，截图作为 image_url 放进紧跟的 user 消息，
 *   中间隔一条很短的 assistant 消息（Mistral 系不接受 tool 后面直接跟 user）；base64 不会出现在 tool 消息里；
 * - Anthropic、OpenAI Responses：工具结果本身带图，不改。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ bodies: [] as any[], urls: [] as string[] }));
vi.mock("../desktop-http", () => ({
  fetch: vi.fn(async (input: any, init?: RequestInit) => {
    seen.urls.push(String(input instanceof Request ? input.url : input));
    seen.bodies.push(JSON.parse(String(init?.body ?? "null")));
    const reply = {
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }),
}));

import { generateText, type ModelMessage } from "ai";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { buildModel, usesChatCompletions, type ProviderEntry } from "./provider";
import { TOOL_IMAGES_BRIDGE, liftToolImages, toolImagesMovedNote } from "./toolImages";

/** 一张截图的 base64（真实的截图是十几万到几十万字符） */
const IMG = "A".repeat(4_000);
const IMG2 = "B".repeat(4_000);

const entry = (patch: Partial<ProviderEntry>): ProviderEntry => ({
  id: "p",
  name: "p",
  provider: "custom",
  apiKey: "sk-test",
  baseUrl: "http://127.0.0.1:18080/v1",
  ...patch,
});

/** 用户问 → 模型调 get_images → 工具结果带两张图（和 agent.ts get_images 的 toModelOutput 同样的形状） */
const conversation = (): ModelMessage[] => [
  { role: "user", content: "看看 #1 #3 截图里是什么" },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "get_images", input: { ids: [1, 3] } }] },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "get_images",
        output: {
          type: "content",
          value: [
            { type: "text", text: "已按顺序加载 frame id：1, 3。请只依据这些图片观察。" },
            { type: "file", data: { type: "data", data: IMG }, mediaType: "image/jpeg" },
            { type: "file", data: { type: "data", data: IMG2 }, mediaType: "image/jpeg" },
          ],
        },
      },
    ],
  },
];

const send = async (e: ProviderEntry) => {
  seen.bodies.length = 0;
  // Responses / Anthropic 的回复格式和假回复对不上：只看请求体，解析失败不管
  await generateText({ model: buildModel(e, "m"), messages: conversation(), maxRetries: 0 }).catch(() => {});
  expect(seen.bodies).toHaveLength(1);
  return seen.bodies[0];
};

beforeEach(() => {
  seen.bodies.length = 0;
  seen.urls.length = 0;
});

describe("Chat Completions：截图不进 tool 消息的文字，改放进紧跟的 user 消息", () => {
  for (const [label, e] of [
    ["OpenAI 兼容（DeepSeek、硅基流动、Ollama、自定义……）", entry({ provider: "custom" })],
    ["OpenAI 协议的网关 / 中转（非官方域名）", entry({ provider: "openai", baseUrl: "https://gateway.example/v1" })],
  ] as const) {
    it(label, async () => {
      expect(usesChatCompletions(e)).toBe(true);
      const body = await send(e);
      const messages: any[] = body.messages;
      const toolIndex = messages.findIndex((m) => m.role === "tool");
      const tool = messages[toolIndex];
      expect(typeof tool.content).toBe("string");
      expect(tool.content).not.toContain(IMG);
      expect(tool.content).toContain("已按顺序加载 frame id：1, 3。");
      expect(tool.content).toContain(toolImagesMovedNote(2));
      // 整个请求里 base64 只以 image_url 的形式出现
      expect(JSON.stringify(messages).split(IMG).length - 1).toBe(1);
      expect(messages[toolIndex + 1]).toMatchObject({ role: "assistant", content: TOOL_IMAGES_BRIDGE });
      const user = messages[toolIndex + 2];
      expect(user.role).toBe("user");
      const images = user.content.filter((p: any) => p.type === "image_url").map((p: any) => p.image_url.url);
      expect(images).toEqual([`data:image/jpeg;base64,${IMG}`, `data:image/jpeg;base64,${IMG2}`]);
      expect(user.content[0]).toMatchObject({ type: "text" });
      expect(messages).toHaveLength(toolIndex + 3);
    });
  }
});

describe("原生支持工具结果带图的协议不改", () => {
  it("OpenAI 官方（Responses）：function_call_output 里直接是 input_image，没有多出来的 user 消息", async () => {
    const e = entry({ provider: "openai", baseUrl: "https://api.openai.com/v1" });
    expect(usesChatCompletions(e)).toBe(false);
    const body = await send(e);
    const output = body.input.find((item: any) => item.type === "function_call_output");
    expect(output.output.map((p: any) => p.type)).toEqual(["input_text", "input_image", "input_image"]);
    expect(body.input.filter((item: any) => item.role === "user")).toHaveLength(1);
  });

  it("Anthropic：tool_result 里直接是图片块", async () => {
    const e = entry({ provider: "custom", protocol: "anthropic", baseUrl: "http://127.0.0.1:18080/v1" });
    expect(usesChatCompletions(e)).toBe(false);
    const body = await send(e);
    const result = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((p: any) => p.type === "tool_result");
    expect(result.content.map((p: any) => p.type)).toEqual(["text", "image", "image"]);
    expect(JSON.stringify(body).split(IMG).length - 1).toBe(1);
  });
});

describe("liftToolImages", () => {
  it("没有带图的工具结果：原样返回同一个数组", () => {
    const prompt: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "get_frame_text", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "get_frame_text", output: { type: "json", value: { ok: 1 } } }] },
    ];
    expect(liftToolImages(prompt)).toBe(prompt);
  });

  it("同一步里几个工具结果：图按顺序收进一条 user 消息，放在这一组 tool 结果之后；不带图的结果不动", () => {
    const prompt: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "a", toolName: "get_images", input: {} },
          { type: "tool-call", toolCallId: "b", toolName: "get_frame_text", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "a",
            toolName: "get_images",
            output: { type: "content", value: [{ type: "file", data: { type: "data", data: IMG }, mediaType: "image/jpeg" }] },
          },
          { type: "tool-result", toolCallId: "b", toolName: "get_frame_text", output: { type: "json", value: { ok: 1 } } },
        ],
      },
    ];
    const out = liftToolImages(prompt);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
    const tool = out[2] as Extract<LanguageModelV4Prompt[number], { role: "tool" }>;
    expect(tool.content[0]).toMatchObject({ output: { type: "text", value: toolImagesMovedNote(1) } });
    expect(tool.content[1]).toBe((prompt[2] as any).content[1]);
    const user = out[4] as Extract<LanguageModelV4Prompt[number], { role: "user" }>;
    expect(user.content.slice(1)).toEqual([{ type: "file", data: { type: "data", data: IMG }, mediaType: "image/jpeg" }]);
  });
});
