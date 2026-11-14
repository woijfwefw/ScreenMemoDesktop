import { describe, expect, it } from "vitest";
import { z } from "zod";
import { codexStrictJsonSchema, previewStructuredOutput, restoreOptionalNulls } from "./cliSegments";

describe("previewStructuredOutput", () => {
  it("从未闭合的 overall_summary JSON 字符串里持续取正文", () => {
    expect(previewStructuredOutput('{"overall_summary":"正在重')).toBe("正在重");
    expect(previewStructuredOutput('{"overall_summary":"正在重建\\n## 关键操作')).toBe(
      "正在重建\n## 关键操作",
    );
  });

  it("合并判定取 reason，不把 JSON 协议层显示到 UI", () => {
    expect(previewStructuredOutput('{"reason":"两段都在 Chrome 浏览","same_event":true}')).toBe(
      "两段都在 Chrome 浏览",
    );
  });

  it("正确解码引号、反斜杠和 unicode 转义", () => {
    expect(previewStructuredOutput('{"overall_summary":"A\\\"B \\\\ C \\u4e2d"}')).toBe('A"B \\ C 中');
  });

  it("v2：标题先出来，再接正文（和 API 路径的「标题 + 换行 + 正文」一样）", () => {
    expect(previewStructuredOutput('{"title":"Watch Du')).toBe("Watch Du");
    expect(previewStructuredOutput('{"title":"Watch Dune","overall_summary":"Watched the first')).toBe("Watch Dune\nWatched the first");
  });

  it("目标字段尚未开始时不显示其他结构化字段", () => {
    expect(previewStructuredOutput('{"apps":["Chrome"],"categories":[')).toBe("");
  });
});

describe("Codex strict JSON Schema", () => {
  const schema = z.toJSONSchema(
    z.object({
      title: z.string(),
      items: z.array(
        z.object({
          detail: z.string(),
          confidence: z.number().optional(),
        }),
      ),
    }),
    { target: "draft-7" },
  );

  it("递归把所有 properties 放进 required，并把 optional 改为 nullable", () => {
    const strict = codexStrictJsonSchema(schema) as {
      required: string[];
      properties: { items: { items: { required: string[]; properties: { confidence: { type: string[] } } } } };
    };
    expect(strict.required).toEqual(["title", "items"]);
    expect(strict.properties.items.items.required).toEqual(["detail", "confidence"]);
    expect(strict.properties.items.items.properties.confidence.type).toEqual(["number", "null"]);
  });

  it("收到 null 后恢复为 Zod optional 可解析的缺省字段", () => {
    const restored = restoreOptionalNulls(
      { title: "结果", items: [{ detail: "操作", confidence: null }] },
      schema,
    );
    expect(restored).toEqual({ title: "结果", items: [{ detail: "操作" }] });
    expect(z.object({ title: z.string(), items: z.array(z.object({ detail: z.string(), confidence: z.number().optional() })) }).safeParse(restored).success).toBe(true);
  });
});
