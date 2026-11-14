/**
 * 用本地 CLI 做动态归纳（看图）。
 *
 * CLI 不能像 API 那样直接吞 base64 多图，唯一可靠的多图输入方式是
 * **给绝对路径 + 放开 Read 工具**（Claude Code 的 Read 能读图片），
 * 并用 `--json-schema` 强约束输出结构。每张图消耗一次工具轮次，
 * 所以轮次上限按图片数动态给。
 */
import { invoke, Channel } from "../platform";
import { z } from "zod";
import type { FrameRow } from "../types";
import type { ProviderEntry } from "./provider";
import { segmentSchemaFor, type SegmentModelOutputV2 } from "./segments";
import type { AiCallResult, AiUsage } from "./usage";

/** 采样帧的公共父目录：--add-dir 只放开这一处 */
function commonDir(paths: string[]): string {
  if (paths.length === 0) return "";
  const split = paths.map((p) => p.split("/"));
  const first = split[0];
  let i = 0;
  for (; i < first.length - 1; i++) {
    if (!split.every((s) => s[i] === first[i])) break;
  }
  return first.slice(0, i).join("/") || "/";
}

type CliEvent =
  | { type: "delta"; text: string }
  | { type: "progress"; text: string }
  | { type: "done"; ok: boolean }
  | { type: "error"; message: string };

type JsonObject = Record<string, unknown>;

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Codex 的原生 structured outputs 使用 OpenAI strict JSON Schema 规则：
 * 每个 object 的 properties 都必须完整出现在 required 中；业务上的可选字段
 * 要通过 nullable 表达。Zod 默认把 optional 字段从 required 中删掉，因此需要
 * 在发给 app-server 前递归转换。
 */
export function codexStrictJsonSchema(input: unknown): unknown {
  const allowNull = (schema: unknown): unknown => {
    if (!isJsonObject(schema)) return { anyOf: [schema, { type: "null" }] };
    if (typeof schema.type === "string") {
      if (schema.type === "null") return schema;
      return { ...schema, type: [schema.type, "null"] };
    }
    if (Array.isArray(schema.type)) {
      return schema.type.includes("null") ? schema : { ...schema, type: [...schema.type, "null"] };
    }
    const choices = Array.isArray(schema.anyOf) ? schema.anyOf : null;
    if (choices?.some((choice) => isJsonObject(choice) && choice.type === "null")) return schema;
    return { anyOf: [schema, { type: "null" }] };
  };

  const visit = (value: unknown): unknown => {
    if (!isJsonObject(value)) return value;
    const out: JsonObject = { ...value };

    for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
      if (Array.isArray(value[keyword])) out[keyword] = value[keyword].map(visit);
    }
    if (value.items !== undefined) out.items = visit(value.items);
    for (const keyword of ["$defs", "definitions"] as const) {
      const defs = value[keyword];
      if (isJsonObject(defs)) {
        out[keyword] = Object.fromEntries(Object.entries(defs).map(([key, schema]) => [key, visit(schema)]));
      }
    }

    if (isJsonObject(value.properties)) {
      const originallyRequired = new Set(
        Array.isArray(value.required) ? value.required.filter((key): key is string => typeof key === "string") : [],
      );
      const properties = Object.fromEntries(
        Object.entries(value.properties).map(([key, schema]) => {
          const strict = visit(schema);
          return [key, originallyRequired.has(key) ? strict : allowNull(strict)];
        }),
      );
      out.properties = properties;
      out.required = Object.keys(properties);
      if (out.additionalProperties === undefined) out.additionalProperties = false;
    }
    return out;
  };

  return visit(input);
}

/** 把 strict schema 为 optional 字段生成的 null 恢复成 Zod optional 的缺省值。 */
export function restoreOptionalNulls(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value)) {
    const itemSchema = isJsonObject(schema) ? schema.items : undefined;
    return value.map((item) => restoreOptionalNulls(item, itemSchema));
  }
  if (!isJsonObject(value) || !isJsonObject(schema) || !isJsonObject(schema.properties)) return value;

  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [],
  );
  const restored: JsonObject = { ...value };
  for (const [key, childSchema] of Object.entries(schema.properties)) {
    if (!(key in restored)) continue;
    if (restored[key] === null && !required.has(key)) {
      delete restored[key];
    } else {
      restored[key] = restoreOptionalNulls(restored[key], childSchema);
    }
  }
  return restored;
}

/** 从 raw 里取 `"key": "…"` 的字符串值（允许还没写完：边到边解码 JSON 转义）；没有这个键返回 null */
function partialJsonString(raw: string, key: string): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw);
  if (!match) return null;
  const start = match.index + match[0].length;
  let out = "";
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') return out;
    if (c !== "\\") {
      out += c;
      continue;
    }
    if (i + 1 >= raw.length) return out;
    const esc = raw[++i];
    const simple: Record<string, string> = {
      '"': '"',
      "\\": "\\",
      "/": "/",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
    };
    if (esc in simple) {
      out += simple[esc];
      continue;
    }
    if (esc === "u") {
      const hex = raw.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return out;
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
    }
  }
  return out;
}

/**
 * 从尚未闭合的结构化 JSON 流里取 UI 真正要展示的文本。
 *
 * Codex app-server 会逐 token 推送整个 JSON 对象；直接把它塞进工具栏会看到
 * `{"title":"...` 这一层协议噪声。这里允许字符串尚未闭合，边到边解码 JSON 转义。
 * 和 API 路径（segmentResult.previewSegment）同一个形状：归纳 / 合并总结 = 「标题\n正文」（标题先出来，
 * 卡片第一行先有字），合并判定 = reason。
 */
export function previewStructuredOutput(raw: string): string {
  const title = partialJsonString(raw, "title") ?? "";
  const summary = partialJsonString(raw, "overall_summary") ?? "";
  if (title || summary) return title && summary ? `${title}\n${summary}` : title || summary;
  return partialJsonString(raw, "reason") ?? "";
}

/** CLI 无响应上限：整段间隔内一个事件都没有就视为链路僵死。
 *  实测一段 15 张截图（约 6 万输入 token）正常也要 264 秒才有第一个事件
 *  （codex 在最终 JSON 开始产出前不发任何增量），所以要给到 8 分钟，
 *  只兜「真僵死」的底，不误杀慢但正常的段。 */
const CLI_STALL_MS = 480_000;

const abortReason = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new DOMException("已取消", "AbortError");

export async function runSegmentViaCli(
  entry: ProviderEntry,
  model: string,
  head: string,
  samples: FrameRow[],
  onDelta?: (partial: string) => void,
  signal?: AbortSignal,
  /** 提示词框架的语言（segmentPrompt.ts）：Read 工具那几行说明跟着它，不在英文框架里夹中文 */
  frame: "zh" | "en" = "zh",
): Promise<AiCallResult<SegmentModelOutputV2>> {
  return runViaCli(entry, model, head, samples, segmentSchemaFor(frame), onDelta, signal, frame, segmentSchemaFor(frame, true));
}

/**
 * 用 CLI 跑一次「看图 + 按 schema 产出 JSON」。
 * 归纳、合并判定、合并总结走的是同一条路，只有 schema 与提示词不同。
 */
export async function runViaCli<T extends z.ZodType>(
  entry: ProviderEntry,
  model: string,
  head: string,
  samples: FrameRow[],
  outSchema: T,
  onDelta?: (partial: string) => void,
  signal?: AbortSignal,
  frame: "zh" | "en" = "zh",
  /** 校验用的宽松 schema（缺了次要字段补默认值，见 segments.ts generationSchema）；不给就用 outSchema 严格校验 */
  lenient?: z.ZodType<z.infer<T>>,
): Promise<AiCallResult<z.infer<T>>> {
  if (signal?.aborted) throw abortReason(signal);
  const paths = samples.map((f) => f.absPath);
  const isCodex = entry.provider === "codex-cli";
  const zh = frame === "zh";
  // 合并总结是纯文字调用（没有图）：不加读图说明、不附图、不放开目录
  const prompt = paths.length === 0
    ? head
    : isCodex
    ? [head, "", zh ? "上述图片已作为附件提供，顺序与图片索引一致。" : "The images are attached in the same order as the image index."].join("\n")
    : [
        head,
        "",
        zh
          ? "图片文件（请用 Read 工具逐个读取后再归纳，序号与上面的图片索引一一对应）："
          : "Image files (read each one with the Read tool before writing; the numbers match the image index above):",
        ...paths.map((p, i) => `#${i + 1} ${p}`),
        "",
        zh ? "读完全部图片后，只输出符合给定 JSON Schema 的结果。" : "After reading every image, output only the result that matches the given JSON Schema.",
      ].join("\n");

  const jsonSchema = z.toJSONSchema(outSchema, { target: "draft-7" });
  const schema = JSON.stringify(isCodex ? codexStrictJsonSchema(jsonSchema) : jsonSchema);
  // Codex 的 exec --json 只有 item.completed，没有 token 增量。Rust 侧对结构化
  // 生成改走 app-server，它会发 item/agentMessage/delta；这里累积原始 JSON，
  // 再只抽取摘要/判定理由给 UI。
  const channel = new Channel<CliEvent>();
  let rawStream = "";
  let lastPreview = "";
  // 无响应看门狗：CLI/网络链路僵死时（进程活着但一个事件都不发），Rust 侧的
  // 阻塞读会永远等下去，批量任务就吊死在「等待模型响应」。这里盯事件间隔，
  // 超时就走既有的 cli_cancel（killpg 整个进程组），让该段失败、批量继续。
  let lastEventAt = Date.now();
  let stalled = false;
  channel.onmessage = (msg) => {
    lastEventAt = Date.now();
    if (msg.type === "delta") {
      rawStream += msg.text;
      const preview = previewStructuredOutput(rawStream);
      if (preview && preview !== lastPreview) {
        lastPreview = preview;
        onDelta?.(preview);
      }
    } else if (msg.type === "progress" && !lastPreview) {
      // Claude CLI 读图时没有正文 token，但至少保留一条真实活动文案；Codex
      // app-server 一旦开始生成 JSON，就会立刻被上面的实际响应替换。
      onDelta?.(msg.text);
    }
  };
  const requestId = `cli_json_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
  const onAbort = () => void invoke("cli_cancel", { requestId }).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  const stallTimer = setInterval(() => {
    if (Date.now() - lastEventAt <= CLI_STALL_MS) return;
    stalled = true;
    void invoke("cli_cancel", { requestId }).catch(() => {});
  }, 10_000);
  let result: { output: string; usage: AiUsage | null };
  try {
    result = await invoke<{ output: string; usage: AiUsage | null }>("cli_generate_json", {
      onEvent: channel,
      args: {
        kind: isCodex ? "codex" : "claude",
        path: entry.baseUrl.trim(),
        prompt,
        model: model || null,
        schema,
        addDir: paths.length ? commonDir(paths) : "",
        images: isCodex ? paths : [],
        // 每张图一次 Read 轮次，再留几轮给思考与产出（纯文字调用就是这几轮）
        maxTurns: paths.length + 6,
        effort: entry.effort ?? "",
        requestId,
      },
    });
  } catch (e) {
    if (signal?.aborted) throw abortReason(signal);
    if (stalled) {
      throw new Error(`模型 ${Math.round(CLI_STALL_MS / 60_000)} 分钟没有任何输出，已中止本段。多为网络/代理链路僵死，请检查后重试。`);
    }
    throw e;
  } finally {
    clearInterval(stallTimer);
    signal?.removeEventListener("abort", onAbort);
  }

  if (signal?.aborted) throw abortReason(signal);

  const raw = result.output;
  const json = restoreOptionalNulls(JSON.parse(raw), jsonSchema);
  const finalPreview = previewStructuredOutput(raw);
  if (finalPreview && finalPreview !== lastPreview) onDelta?.(finalPreview);
  const parsed = (lenient ?? outSchema).safeParse(json);
  if (!parsed.success) {
    throw new Error(`CLI 返回的结构不符合预期：${parsed.error.issues[0]?.message ?? "校验失败"}`);
  }
  return {
    value: parsed.data,
    usage: result.usage ?? {},
  };
}
