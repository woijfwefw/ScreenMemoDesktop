/**
 * 用本地 CLI 做动态归纳（看图）。
 *
 * CLI 不能像 API 那样直接吞 base64 多图，唯一可靠的多图输入方式是
 * **给绝对路径 + 放开 Read 工具**（Claude Code 的 Read 能读图片），
 * 并用 `--json-schema` 强约束输出结构。每张图消耗一次工具轮次，
 * 所以轮次上限按图片数动态给。
 */
import { invoke, Channel } from "@tauri-apps/api/core";
import { z } from "zod";
import type { FrameRow } from "../types";
import type { ProviderEntry } from "./provider";
import { segmentSchema, type SegmentStructured } from "./segments";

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

type CliEvent = { type: "delta"; text: string } | { type: "done"; ok: boolean } | { type: "error"; message: string };

export async function runSegmentViaCli(
  entry: ProviderEntry,
  model: string,
  head: string,
  samples: FrameRow[],
  onDelta?: (partial: string) => void,
): Promise<SegmentStructured> {
  return runViaCli(entry, model, head, samples, segmentSchema, onDelta);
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
): Promise<z.infer<T>> {
  const paths = samples.map((f) => f.absPath);
  const isCodex = entry.provider === "codex-cli";
  // codex 用 -i 直接附图（实测支持多图）；claude 没有该旗标，只能给路径让它用 Read 读
  const prompt = isCodex
    ? [head, "", "上述图片已作为附件提供，顺序与图片索引一致。"].join("\n")
    : [
        head,
        "",
        "图片文件（请用 Read 工具逐个读取后再归纳，序号与上面的图片索引一一对应）：",
        ...paths.map((p, i) => `#${i + 1} ${p}`),
        "",
        "读完全部图片后，只输出符合给定 JSON Schema 的结果。",
      ].join("\n");

  const schema = JSON.stringify(z.toJSONSchema(outSchema, { target: "draft-7" }));
  // CLI 没有 token 级增量，但每读一张图会有事件；累积起来当"正在做什么"的进度文本
  const channel = new Channel<CliEvent>();
  let acc = "";
  channel.onmessage = (msg) => {
    if (msg.type === "delta") {
      acc += msg.text;
      onDelta?.(acc.slice(-800));
    }
  };
  const raw = await invoke<string>("cli_generate_json", {
    onEvent: channel,
    args: {
      kind: isCodex ? "codex" : "claude",
      path: entry.baseUrl.trim(),
      prompt,
      model: model || null,
      schema,
      addDir: commonDir(paths),
      images: isCodex ? paths : [],
      // 每张图一次 Read 轮次，再留几轮给思考与产出
      maxTurns: paths.length + 6,
      effort: entry.effort ?? "",
    },
  });

  const parsed = outSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`CLI 返回的结构不符合预期：${parsed.error.issues[0]?.message ?? "校验失败"}`);
  }
  return parsed.data;
}
