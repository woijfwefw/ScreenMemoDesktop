/**
 * 动态归纳执行器：把一个时间窗的采样截图发给视觉模型，产出结构化事件卡片。
 *
 * 遵循安卓端动态链路的三个约定：
 * 1. 不喂 OCR 文本——只发图片本体 + 「时间戳|应用名」索引清单；
 * 2. 模型用 #序号 引用图片，落库前归一化回真实帧 id；
 * 3. overall_summary 固定「## 关键操作 / ## 主要活动 / ## 重点内容」三小节。
 */
import { invoke } from "@tauri-apps/api/core";
import { streamObject } from "ai";
import { z } from "zod";
import type { FrameRow } from "../types";
import { buildModel, isCliProviderType, isContextConfigured, resolveContext, type AiSettings } from "./provider";
import { runSegmentViaCli } from "./cliSegments";

/** 单事件送模型的图片硬上限（对齐安卓 PROVIDER_IMAGE_HARD_LIMIT） */
const IMAGE_HARD_LIMIT = 16;

/**
 * 单次请求的重试次数（总尝试 = MAX_REQUEST_RETRIES + 1）。
 *
 * SDK 默认 2（3 次尝试、退避 2s+4s ≈ 6 秒就放弃）。中转网关抖一下动辄几十秒，
 * 6 秒熬不过去，结果是一整批段落被连续判失败。4 次重试 ≈ 2+4+8+16 = 30 秒。
 */
export const MAX_REQUEST_RETRIES = 4;

/** 连续失败到这个数就掐断整批：中转挂了就别再往下烧掉几十段 */
const CONSECUTIVE_FAIL_LIMIT = 3;

/** 上游/网关类错误——重试与熔断都针对它 */
export const isUpstreamError = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return /upstream|temporarily unavailable|502|503|504|bad gateway|timeout/i.test(m);
};

export type SegmentResultRow = {
  aiProvider: string | null;
  aiModel: string | null;
  outputText: string | null;
  structuredJson: string | null;
  categories: string | null;
};

export type SegmentRow = {
  id: number;
  startTime: number;
  endTime: number;
  status: string;
  error: string | null;
  result: SegmentResultRow | null;
  /** 渲染用采样帧（day_segments 会截断，合并链路请用 merge_prev_candidate 拿全量） */
  samples: FrameRow[];
  /** 采样帧真实总数 */
  samplesTotal: number;
  /** 本段是合并出来的（安卓 merged_flag） */
  merged: boolean;
  /** 已做过合并判定：做过就不再自动重判，只能用户手动强制合并 */
  mergeAttempted: boolean;
  mergePrevId: number | null;
  /** 展示用判定原因：模型的 reason 或系统硬限制说明 */
  mergeDecisionReason: string | null;
  mergeForced: boolean;
};

export const segmentSchema = z.object({
  apps: z.array(z.string()).describe("时间段内出现的应用名"),
  categories: z.array(z.string()).describe("中文类别标签，如 办公、视频、聊天"),
  timeline: z.array(
    z.object({
      time: z.string().describe("HH:mm:ss"),
      app: z.string(),
      action: z.string().describe("浏览|观看|聊天|购物|搜索|编辑|游戏|设置|下载|分享|其他"),
      summary: z.string(),
    }),
  ),
  key_actions: z.array(
    z.object({
      type: z
        .string()
        .describe("pay|login|register|permission_grant|oauth_authorize|purchase|captcha|other"),
      app: z.string(),
      ref_image: z.string().optional().describe("图片序号，如 #3"),
      ref_time: z.string().optional().describe("HH:mm:ss"),
      detail: z.string().describe("精简说明，避免敏感信息"),
      confidence: z.number().optional(),
    }),
  ),
  overall_summary: z.string().describe("Markdown 总结，含固定三小节"),
});

export type SegmentStructured = z.infer<typeof segmentSchema>;

const fmtHms = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtFull = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

const SEGMENT_PROMPT = `请基于以下多张屏幕截图对该时间段做中文总结，输出结构化结果；必须严格遵循：
- 直接理解图片内容，不要逐图描述；按应用/主题整合用户在该时间段的"行为总结"（浏览/观看/聊天/购物/办公/设置/下载/分享/游戏 等）；
- 对视频标题、作者、品牌等独特信息，按屏幕原样在输出中保留；
- 图片仅用序号引用（#1、#2…），序号见下方图片索引；
- overall_summary 为纯 Markdown（禁止代码块围栏）：开头先输出一段无标题的简短总结，随后必须依次包含且只包含这三个二级小节："## 关键操作"、"## 主要活动"、"## 重点内容"，每个小节用 "- " 输出至少 3 条要点；信息不足时给出占位但有意义的要点（如"无明显关键操作"），禁止删除小节；
- 在"## 关键操作"中，将相邻/连续同类行为合并为区间，格式 "HH:mm:ss-HH:mm:ss：行为描述"，控制 3-8 条精要；
- key_actions 只记录敏感/重要操作（支付、登录、注册、授权、验证码等），没有就返回空数组；
- 无论截图内容是什么语言，始终用简体中文输出。`;

/** "#3" / "3" → 采样帧 id；解析失败原样保留 */
function normalizeRefs(structured: SegmentStructured, samples: FrameRow[]): SegmentStructured {
  const byIndex = (ref: string | undefined) => {
    if (!ref) return ref;
    const n = Number(ref.replace(/^#/, "").trim());
    const f = Number.isInteger(n) && n >= 1 ? samples[n - 1] : undefined;
    return f ? String(f.id) : ref;
  };
  return {
    ...structured,
    key_actions: structured.key_actions.map((a) => ({ ...a, ref_image: byIndex(a.ref_image) })),
  };
}

/* ---------------- 自动归纳（对齐安卓端"实时增量"路径的桌面版） ---------------- */

// 模块级互斥：自动归纳与手动生成共用，避免同一窗口被并发归纳
let autoBusy = false;
export const isAutoRunning = () => autoBusy;

/**
 * 抢占这把互斥锁跑一段 AI 工作，跑完释放。
 *
 * 合并会**删除另一条段落**，所以任何能触发合并的入口都必须串行：
 * 两条链同时跑时，各自在几十秒前把 prev 读进了内存，后提交的那条会拿
 * 过期的内容覆盖先提交的结果，被删段的摘要就永久没了。
 * 强制合并是用户点出来的、不走 runDays，必须显式加锁。
 */
export async function withAiLock<T>(fn: () => Promise<T>, waitMs = 30_000): Promise<T> {
  for (let waited = 0; autoBusy && waited < waitMs; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (autoBusy) throw new Error("自动归纳正在进行，请稍后重试");
  autoBusy = true;
  try {
    return await fn();
  } finally {
    autoBusy = false;
  }
}

/**
 * 自动补全某天的动态：规划窗口 → 逐个归纳 pending（不碰 failed，失败留给手动重试）。
 * AI 未配置或已有归纳在跑时静默返回。
 */
export async function autoRunDay(
  day: string,
  appName: (id: string | null) => string,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  if (autoBusy) return;
  const settings = await invoke<AiSettings>("ai_settings").catch(() => null);
  if (!settings || !isContextConfigured(settings, "segments")) return;
  autoBusy = true;
  try {
    await invoke("plan_segments", { day }).catch(() => {});
    const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => [] as SegmentRow[]);
    // 每轮限量：自动归纳是后台行为，不该长时间占满 CPU/额度（下一轮继续补）
    const AUTO_MAX_PER_TICK = 3;
    const pending = rows
      .filter((s) => s.status === "pending")
      .sort((a, b) => a.startTime - b.startTime)
      .slice(0, AUTO_MAX_PER_TICK);
    let done = 0;
    for (const seg of pending) {
      try {
        await runSegment(settings, seg, appName);
      } catch {
        /* 已被 mark_segment_failed 记录 */
      }
      done += 1;
      onProgress?.(done, pending.length);
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    autoBusy = false;
  }
}

/** 批量执行进度（补全/重建共用） */
export type BatchProgress = {
  dayLabel: string;
  dayIndex: number;
  dayTotal: number;
  segDone: number;
  segTotal: number;
  /** 当前正在归纳的窗口 id（UI 据此在对应卡片上显示流式文本） */
  segId?: number;
  /** 当前子步骤（归纳完成后进入合并判定/合并总结时显示） */
  stage?: string;
};

/** 同一次应用运行内，单个窗口的失败重试上限（对齐安卓端的重试计数语义） */
const MAX_RETRY = 2;
const failCount = new Map<number, number>();
/** 用户显式重试单卡时清零，让它能再试 */
export const clearFailCount = (segId: number) => failCount.delete(segId);

let batchCancel = false;
let batchAbort: AbortController | null = null;
/** 中止批量补全/重建：立即断掉正在进行的那一段的流，并停止后续。 */
export const cancelBatch = () => {
  batchCancel = true;
  batchAbort?.abort();
};

/** 所有有截图的日期（旧 → 新），供「全部」范围使用。 */
export async function listAllDays(): Promise<string[]> {
  const stats = await invoke<{ days: { day: string }[] }>("home_stats").catch(() => null);
  return (stats?.days ?? []).map((d) => d.day).sort();
}

/**
 * 批量补全/重建（对齐安卓端 backfillToLatest / DynamicRebuildService）：
 * 逐天顺序执行；rebuild 时先删该天全部窗口与结果再重新规划归纳。
 * 与自动归纳共用互斥；cancelBatch() 可中止。
 */
export async function runDays(
  days: string[],
  opts: {
    rebuild: boolean;
    appName: (id: string | null) => string;
    onProgress?: (p: BatchProgress) => void;
    onDayDone?: (day: string) => void;
    /** 单个窗口跑完（含合并）时触发：合并可能删掉别的卡片，列表要跟上 */
    onSegDone?: (day: string) => void;
    onDelta?: (segId: number, partial: string) => void;
  },
): Promise<void> {
  // 手动操作优先：自动归纳正在跑时等它让出（而不是静默什么都不做）
  for (let waited = 0; autoBusy && waited < 30_000; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (autoBusy) throw new Error("自动归纳正在进行，请稍后重试");
  const settings = await invoke<AiSettings>("ai_settings").catch(() => null);
  // 手动触发的批量必须报错而不是静默返回：没配 AI 时点重建什么都不发生，
  // 用户只会以为按钮坏了（自动归纳那条路径静默是对的，它是后台行为）
  if (!settings || !isContextConfigured(settings, "segments")) {
    throw new Error("尚未配置动态归纳的提供商，请先到设置里配置");
  }
  autoBusy = true;
  batchCancel = false;
  batchAbort = new AbortController();
  let consecutiveFails = 0;
  try {
    for (let i = 0; i < days.length; i++) {
      if (batchCancel) break;
      const day = days[i];
      if (opts.rebuild) {
        await invoke("reset_day_segments", { day });
      }
      // 规划失败必须冒泡：重建已经删了这一天，静默吞掉会让用户看到"没有记录"
      // 却查不出原因（摘要已物理删除）
      await invoke("plan_segments", { day });
      const rows = await invoke<SegmentRow[]>("day_segments", { day }).catch(() => [] as SegmentRow[]);
      const targets = rows
        .filter((s) => {
          if (s.status === "pending") return true;
          if (opts.rebuild) return false;
          // 补全时重试失败段，但跳过重试已达上限的（否则每次点补全都把
          // 历史失败全部重跑一遍，白烧额度）
          return s.status === "failed" && (failCount.get(s.id) ?? 0) < MAX_RETRY;
        })
        .sort((a, b) => a.startTime - b.startTime);
      for (let j = 0; j < targets.length; j++) {
        if (batchCancel) break;
        const emit = (stage?: string) =>
          opts.onProgress?.({
            dayLabel: day,
            dayIndex: i + 1,
            dayTotal: days.length,
            segDone: j,
            segTotal: targets.length,
            segId: targets[j].id,
            stage,
          });
        emit();
        try {
          await runSegment(
            settings,
            targets[j],
            opts.appName,
            (partial) => opts.onDelta?.(targets[j].id, partial),
            batchAbort?.signal,
            { onMergeProgress: (_s, detail) => emit(detail) },
          );
          consecutiveFails = 0;
        } catch (e) {
          // 记失败次数：连续失败的段不再无限重试
          const id = targets[j].id;
          failCount.set(id, (failCount.get(id) ?? 0) + 1);
          consecutiveFails += 1;
          // 提供商挂了的时候，继续往下跑只会把剩下几十段全标成失败，
          // 还白烧一遍额度。连着几段都失败就认定不是单段的问题
          if (consecutiveFails >= CONSECUTIVE_FAIL_LIMIT) {
            const why = e instanceof Error ? e.message : String(e);
            throw new Error(
              isUpstreamError(e)
                ? `连续 ${consecutiveFails} 段失败，已停止。提供商暂时不可用（${why}），稍后再试即可，已完成的不受影响。`
                : `连续 ${consecutiveFails} 段失败，已停止：${why}`,
            );
          }
        }
        opts.onSegDone?.(day);
        await new Promise((r) => setTimeout(r, 1000));
      }
      opts.onDayDone?.(day);
    }
  } finally {
    autoBusy = false;
    batchAbort = null;
  }
}

/** 跑一个窗口的归纳并落库。抛错前会先 mark_segment_failed。 */
export async function runSegment(
  settings: AiSettings,
  seg: SegmentRow,
  appName: (id: string | null) => string,
  /** 流式回调：生成过程中的部分摘要（UI 实时展示） */
  onDelta?: (partialSummary: string) => void,
  /** 中止信号：用户点停止时立即断流，而不是等当前段跑完 */
  signal?: AbortSignal,
  /** merge=false 用于「只重跑这一段」的场景，避免顺手改动相邻事件 */
  opts?: { merge?: boolean; onMergeProgress?: (stage: string, detail: string, segId: number) => void },
): Promise<void> {
  try {
    // 采样超上限时均匀抽稀
    let samples = seg.samples;
    if (samples.length > IMAGE_HARD_LIMIT) {
      const stride = samples.length / IMAGE_HARD_LIMIT;
      samples = Array.from({ length: IMAGE_HARD_LIMIT }, (_, i) => samples[Math.floor(i * stride)]);
    }
    if (samples.length === 0) throw new Error("该窗口没有采样帧");

    const ctx = resolveContext(settings, "segments");
    if (!ctx) throw new Error("尚未配置动态归纳的提供商");

    const index = samples
      .map((f, i) => `  - [#${i + 1}] ${fmtHms(f.capturedAt)} | ${appName(f.appId)}`)
      .join("\n");
    const head = `${SEGMENT_PROMPT}\n时间段：${fmtFull(seg.startTime)} - ${fmtFull(seg.endTime)}\n图片索引（仅使用序号引用图片）\n${index}`;

    let object: SegmentStructured;
    if (isCliProviderType(ctx.entry.provider)) {
      // 本地 CLI：不能塞 base64，改为给绝对路径让它用 Read 工具逐张看图
      object = await runSegmentViaCli(ctx.entry, ctx.model, head, samples, onDelta);
    } else {
      if (!ctx.model) throw new Error("尚未配置动态归纳的模型");
      const images = await Promise.all(
        samples.map((f) => invoke<string>("frame_image_base64", { id: f.id, maxDim: 1024 })),
      );
      const model = buildModel(ctx.entry, ctx.model);
      // 流内错误（401/429/中断）不会让 partialObjectStream 抛出，只能靠 onError 捕获
      let streamErr: unknown = null;
      const res = streamObject({
        model,
        schema: segmentSchema,
        abortSignal: signal,
        maxRetries: MAX_REQUEST_RETRIES,
        onError: ({ error }) => {
          streamErr = error;
        },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: head },
              ...images.map((b64) => ({ type: "image" as const, image: b64, mediaType: "image/jpeg" })),
            ],
          },
        ],
      });
      // 必须无条件消费：AI SDK 的 object promise 只在流被拉到 finish 才 settle，
      // 没有消费者时 TransformStream 不推进，await res.object 会永久挂起
      for await (const partial of res.partialObjectStream) {
        const text = (partial as Partial<SegmentStructured>)?.overall_summary;
        if (typeof text === "string" && text) onDelta?.(text);
      }
      if (streamErr) throw streamErr instanceof Error ? streamErr : new Error(String(streamErr));
      object = await res.object;
    }

    const normalized = normalizeRefs(object, samples);
    // 空摘要不能落库成 completed：UI 判定 done 要求有正文，
    // 否则卡片会卡在"既不显示内容也不能重试"的死状态。
    // 字面量 "null" 同样算空——zod 的 z.string() 放行它，存进去卡片会显示 "null"
    const summary = normalized.overall_summary?.trim() ?? "";
    if (!summary || summary.toLowerCase() === "null") {
      throw new Error("模型返回了空摘要");
    }
    const saved = resolveContext(settings, "segments")!;
    const structuredJson = JSON.stringify(normalized);
    await invoke("save_segment_result", {
      segmentId: seg.id,
      aiProvider: saved.entry.name || saved.entry.provider,
      aiModel: saved.model,
      outputText: normalized.overall_summary,
      structuredJson,
      categories: JSON.stringify(normalized.categories),
    });

    // 归纳完成后立刻尝试向前合并（对齐安卓：合并是归纳链路的一步，不是独立任务）。
    // 合并失败不影响本段——摘要已经落库了，合并只是锦上添花。
    if (opts?.merge !== false) {
      const fresh: SegmentRow = {
        ...seg,
        status: "completed",
        error: null,
        result: {
          aiProvider: saved.entry.name || saved.entry.provider,
          aiModel: saved.model,
          outputText: normalized.overall_summary,
          structuredJson,
          categories: JSON.stringify(normalized.categories),
        },
      };
      const { tryMergeBackward } = await import("./merge");
      await tryMergeBackward(settings, fresh, appName, {
        onProgress: opts?.onMergeProgress,
        signal,
      }).catch(() => {});
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 卡片上直接显示原始 SDK 文案的话，用户没法判断是自己配错了还是对方挂了
    const shown = isUpstreamError(e) ? `提供商暂时不可用，稍后重试即可：${msg}` : msg;
    await invoke("mark_segment_failed", { segmentId: seg.id, error: shown.slice(0, 500) }).catch(() => {});
    throw e;
  }
}
