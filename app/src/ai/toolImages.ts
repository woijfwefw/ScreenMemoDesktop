/**
 * 工具结果里的截图（get_images）怎么交给 Chat Completions 协议的服务。
 *
 * Anthropic、Google、OpenAI Responses 的工具结果本身就能带图（AI SDK 把 content 里的 file 转成各家的图片块）；
 * Chat Completions（OpenAI 官方域名以外的 OpenAI 协议、全部 OpenAI 兼容服务）的 tool 消息只能是文字，
 * @ai-sdk/openai 和 @ai-sdk/openai-compatible 遇到 content 都会 JSON.stringify 整段输出——截图的 base64 就成了
 * tool 消息里几十万字的纯文本，模型看不到图，请求还会超出上下文。
 *
 * 所以发给这类服务之前改写提示词：tool 消息里只留文字（加一句「截图在下一条消息里」），图片原样放进紧跟其后的
 * user 消息（image_url）。tool 和 user 之间插一条很短的 assistant 消息：Mistral 系的服务（官方接口，以及经 vLLM、
 * Ollama 等跑的 Mistral 模型）不接受 tool 后面直接跟 user，别的服务接受这个顺序。
 * 历史轮次的截图不在这里处理：agent.ts 在发请求前就把它们换成一句说明（markImageHistory），只有这一轮刚加载的图会发。
 */
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type {
  LanguageModelV4,
  LanguageModelV4FilePart,
  LanguageModelV4Prompt,
  LanguageModelV4TextPart,
  LanguageModelV4ToolResultOutput,
} from "@ai-sdk/provider";

type ContentItem = Extract<LanguageModelV4ToolResultOutput, { type: "content" }>["value"][number];

const isImageFile = (item: ContentItem): item is Extract<ContentItem, { type: "file" }> =>
  item.type === "file" && /^image(\/|$)/i.test(item.mediaType);

/** tool 消息里留下的说明（给模型看）：截图挪到了下一条消息 */
export const toolImagesMovedNote = (n: number) => `（这次加载的 ${n} 张截图按顺序放在下一条消息里）`;

/** 插在 tool 和放截图的 user 消息之间的 assistant 消息（给模型看，内容尽量短） */
export const TOOL_IMAGES_BRIDGE = "（工具返回了截图，见下一条消息）";

/** 放截图的 user 消息开头（给模型看） */
export const toolImagesHeader = (toolNames: string[], n: number) =>
  `以下是工具 ${[...new Set(toolNames)].join("、")} 刚才加载的 ${n} 张截图（按顺序，和工具结果里的 frame id 一一对应），不是用户上传的图片。`;

/**
 * 把 tool 消息里的图片挪到紧跟其后的 user 消息（只改带图的工具结果；没有图片时原样返回同一个数组）。
 * 工具结果里的文字原样留在 tool 消息里。
 */
export function liftToolImages(prompt: LanguageModelV4Prompt): LanguageModelV4Prompt {
  let changed = false;
  const out: LanguageModelV4Prompt = [];
  for (const message of prompt) {
    if (message.role !== "tool") {
      out.push(message);
      continue;
    }
    const files: LanguageModelV4FilePart[] = [];
    const toolNames: string[] = [];
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || part.output.type !== "content") return part;
      const images = part.output.value.filter(isImageFile);
      if (images.length === 0) return part;
      const texts = part.output.value
        .filter((item) => !isImageFile(item))
        .map((item) => (item.type === "text" ? item.text : JSON.stringify(item)));
      for (const image of images) {
        files.push({
          type: "file",
          data: image.data,
          mediaType: image.mediaType,
          ...(image.filename ? { filename: image.filename } : {}),
        });
      }
      toolNames.push(part.toolName);
      return { ...part, output: { type: "text" as const, value: [...texts, toolImagesMovedNote(images.length)].join("\n") } };
    });
    if (files.length === 0) {
      out.push(message);
      continue;
    }
    changed = true;
    out.push({ ...message, content });
    out.push({ role: "assistant", content: [{ type: "text", text: TOOL_IMAGES_BRIDGE }] });
    const header: LanguageModelV4TextPart = { type: "text", text: toolImagesHeader(toolNames, files.length) };
    out.push({ role: "user", content: [header, ...files] });
  }
  return changed ? out : prompt;
}

/** Chat Completions 协议用的中间件：每次请求前改写提示词（liftToolImages） */
export const toolImagesMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => {
    const prompt = liftToolImages(params.prompt);
    return prompt === params.prompt ? params : { ...params, prompt };
  },
};

/** 给 Chat Completions 协议的模型套上 toolImagesMiddleware */
export const withToolImages = (model: LanguageModelV4): LanguageModel =>
  wrapLanguageModel({ model, middleware: toolImagesMiddleware });
