/**
 * 工具参数（toolArgs.ts）：
 * - 越界但意图明确的值收进范围（limit 100 → 50、null 当没填、"12" 当 12），JSON Schema 照写范围；
 * - 时间写错、开始不早于结束：报一句能照着改的错，不悄悄当成「不限」；
 * - 校验失败的说明：哪个参数、要什么、收到了什么、怎么办；
 * - 交给 CLI 的 schema：Codex 会去掉 minimum / maximum / minLength / maxItems，范围要补进 description。
 */
import { describe, expect, it } from "vitest";
import { asSchema } from "ai";
import { z } from "zod";
import {
  ToolInputError,
  endLocalParam,
  idListParam,
  idParam,
  localRange,
  optionalFlag,
  optionalText,
  pageLimit,
  pageOffset,
  parseLocal,
  rangeHint,
  toolInput,
  validationDetail,
  withConstraintHints,
} from "./toolArgs";

const schema = z.object({
  query: optionalText("关键词"),
  end_local: endLocalParam(),
  flag: optionalFlag("开关"),
  limit: pageLimit(),
  offset: pageOffset(),
});

describe("宽容的取值", () => {
  it("limit 100 → 50、0 → 1、小数取整、\"20\" → 20、null / 空当没填；offset 负数 → 0", () => {
    expect(schema.parse({ limit: 100 }).limit).toBe(50);
    expect(schema.parse({ limit: 0 }).limit).toBe(1);
    expect(schema.parse({ limit: 7.8 }).limit).toBe(7);
    expect(schema.parse({ limit: "20" }).limit).toBe(20);
    expect(schema.parse({ limit: null }).limit).toBeUndefined();
    expect(schema.parse({ limit: "" }).limit).toBeUndefined();
    expect(schema.parse({ offset: -5 }).offset).toBe(0);
    expect(schema.parse({ query: null, end_local: null, flag: null })).toEqual({});
    expect(schema.parse({ flag: "true" }).flag).toBe(true);
  });

  it("不是数的照样报错（不瞎猜）", () => {
    expect(schema.safeParse({ limit: "many" }).success).toBe(false);
    expect(schema.safeParse({ query: 5 }).success).toBe(false);
  });

  it("JSON Schema 照写范围和说明（看得到约束的模型照着传），可选参数不进 required", async () => {
    const json = (await asSchema(toolInput(schema)).jsonSchema) as any;
    expect(json.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 50 });
    expect(json.properties.limit.description).toContain("1–50");
    expect(json.properties.query).toMatchObject({ type: "string", description: "关键词" });
    expect(json.required ?? []).toEqual([]);
    // 和 AI SDK 自己从 zod 生成的一字不差
    expect(json).toEqual(await asSchema(schema).jsonSchema);
  });

  it("id：\"12\" 当 12；一组 id：单个数当一项、去重，不在 schema 里写上限", async () => {
    const ids = z.object({ id: idParam("段"), ids: idListParam("帧") });
    expect(ids.parse({ id: "12", ids: 5 })).toEqual({ id: 12, ids: [5] });
    expect(ids.parse({ id: 1, ids: [3, "3", 4, 3] })).toEqual({ id: 1, ids: [3, 4] });
    expect(ids.parse({ id: 1, ids: Array.from({ length: 20 }, (_, i) => i + 1) }).ids).toHaveLength(20);
    expect(ids.safeParse({ id: 1, ids: [] }).success).toBe(false);
    expect(ids.safeParse({ id: 0, ids: [1] }).success).toBe(false);
    const json = (await asSchema(ids).jsonSchema) as any;
    expect(json.properties.ids.maxItems).toBeUndefined();
  });
});

describe("本地时间", () => {
  it("纯日期的 end 包含那一整天；带时分的照原样", () => {
    expect(parseLocal("2026-11-15", true)).toBe(new Date(2026, 10, 16).getTime());
    expect(parseLocal("2026-11-16 09:30")).toBe(new Date(2026, 10, 16, 9, 30).getTime());
    expect(localRange("2026-11-09 00:00", "2026-11-15")).toEqual({
      start: new Date(2026, 10, 9).getTime(),
      end: new Date(2026, 10, 16).getTime(),
    });
    expect(localRange(undefined, null)).toEqual({ start: null, end: null });
  });

  it("读不懂的时间、开始不早于结束：报错说清怎么写（不当成「不限」去搜全部记录）", () => {
    expect(() => localRange("上周一", undefined)).toThrow(/start_local「上周一」读不懂：写本地时间 YYYY-MM-DD/);
    expect(() => localRange(undefined, "yesterday")).toThrow(/end_local「yesterday」读不懂/);
    expect(() => localRange("2026-11-16", "2026-11-15")).toThrow(/start_local（2026-11-16）要早于 end_local（2026-11-15）/);
    // 同一天：end 只写日期包含那一整天，不算空
    expect(() => localRange("2026-11-15", "2026-11-15")).not.toThrow();
  });
});

describe("校验失败的说明", () => {
  const strict = z.object({
    segment_id: z.number().int().positive(),
    ids: z.array(z.number()).min(1).max(12),
    query: z.string().min(1),
    mode: z.enum(["a", "b"]).optional(),
    limit: z.number().max(50).optional(),
  });
  const detail = (input: unknown) => {
    const r = strict.safeParse(input);
    return r.success ? "" : validationDetail(r.error, input);
  };

  it("缺参数、类型不对、超上限、空字符串、不在可选值里：每个参数一句，最后说怎么办", () => {
    expect(detail({ ids: [1], query: "x" })).toBe("缺少 segment_id（数字）。按工具说明改好参数后再调用");
    expect(detail({ segment_id: "abc", ids: [1], query: "x" })).toBe('segment_id 要是数字（收到 "abc"）。按工具说明改好参数后再调用');
    expect(detail({ segment_id: 1, ids: Array.from({ length: 13 }, () => 1), query: "x" })).toBe(
      "ids 一次最多 12 项（收到 13 项），多的分几次调用。按工具说明改好参数后再调用",
    );
    expect(detail({ segment_id: 1, ids: [1], query: "" })).toBe("query 不能为空。按工具说明改好参数后再调用");
    expect(detail({ segment_id: 1, ids: [1], query: "x", mode: "c" })).toBe('mode 只能是 "a" / "b"（收到 "c"）。按工具说明改好参数后再调用');
    expect(detail({ segment_id: 1, ids: [1], query: "x", limit: 100 })).toBe("limit 不能大于 50（收到 100）。按工具说明改好参数后再调用");
    expect(detail({ segment_id: 0, ids: [], query: "x" })).toBe("segment_id 要大于 0（收到 0）；ids 至少要 1 项。按工具说明改好参数后再调用");
  });

  it("toolInput：校验失败给 ToolInputError（message 就是那句说明），成功给 zod 处理过的值", async () => {
    const s = asSchema(toolInput(z.object({ segment_id: idParam("段"), limit: pageLimit() })));
    const bad = await s.validate!({});
    expect(bad.success).toBe(false);
    if (bad.success) return;
    expect(bad.error).toBeInstanceOf(ToolInputError);
    expect(bad.error.message).toBe("缺少 segment_id（数字）。按工具说明改好参数后再调用");
    expect(await s.validate!({ segment_id: "3", limit: 100 })).toEqual({ success: true, value: { segment_id: 3, limit: 50 } });
  });
});

describe("交给 CLI 的 schema：范围补进说明", () => {
  /** Codex CLI 0.167.2 交给模型前做的事：去掉这些约束（实测） */
  const CODEX_DROPS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "minItems", "maxItems"];
  const codexView = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(codexView);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !CODEX_DROPS.includes(key)).map(([key, v]) => [key, codexView(v)]));
  };

  it("各种约束写成一句；±2^53 这种 zod 给整数补的边界不算", () => {
    expect(rangeHint({ type: "integer", minimum: 1, maximum: 50 })).toBe("取值 1–50");
    expect(rangeHint({ type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 })).toBe("正整数");
    expect(rangeHint({ type: "number", minimum: 0 })).toBe("≥ 0");
    expect(rangeHint({ type: "string", minLength: 1 })).toBe("不能为空");
    expect(rangeHint({ type: "string", minLength: 1, maxLength: 160 })).toBe("不能为空，最多 160 个字符");
    expect(rangeHint({ type: "array", minItems: 1, maxItems: 12 })).toBe("1–12 项");
    expect(rangeHint({ type: "string" })).toBeNull();
  });

  it("去掉约束之后模型还看得到范围：没写的补上，说明里已经写了的不重复；不改原 schema", () => {
    const input = {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: { type: "integer", minimum: 0, maximum: 1_000_000, description: "从第几条开始" },
        page: { type: "integer", minimum: 1, maximum: 50, description: "每页 1–50 条" },
        query: { type: "string", minLength: 1, description: "关键词" },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 160 } } },
        },
      },
      required: ["query"],
    };
    const before = JSON.stringify(input);
    const out = withConstraintHints(input) as any;
    expect(JSON.stringify(input)).toBe(before);
    const seen = codexView(out) as any;
    expect(seen.properties.limit).toEqual({ type: "integer", description: "取值 1–50" });
    expect(seen.properties.offset.description).toBe("从第几条开始（取值 0–1000000）");
    expect(seen.properties.page.description).toBe("每页 1–50 条");
    expect(seen.properties.query.description).toBe("关键词（不能为空）");
    expect(seen.properties.items.description).toBe("1–12 项");
    expect(seen.properties.items.items.properties.text.description).toBe("不能为空，最多 160 个字符");
    expect(seen.required).toEqual(["query"]);
  });
});
