/**
 * M3 Process / D03：一次工具调用「交给 AI 的内容」（过程列表里点开那一行工具后在它下面就地展开的内容，TurnProcess.tsx 的 ToolRow → StepContext.tsx 渲染）的纯逻辑，无 React。
 *
 * 忠实：JSON 工具在调用的那一轮发给模型的 = 存下的 output 去掉只给重放用的字段（toolPayload.ts modelVisibleOutput，
 * agent.ts 的 toModelOutput 用的是同一个函数）。这里只把那一份按工具写成好读的条目，说明里的每个数字都读自同一份 output 的数字字段；
 * 结果里写给模型看的中文说明（skipped_note / deleted_note / summary_note / unverified_note）从不显示，界面按数字自己写。
 * get_images 的图在 toModelOutput 里才读：这次会话里记下了真正发出去的哪几张（imagesSent），重开应用后只能写成「请求发送的」上限说法。
 *
 * 显示时还要再过一遍现在的守卫（排除的网站、删掉的截图）：那是 StepContext.tsx 的事，这里不判断。
 */
import { currentLang, t, tf } from "../../i18n";
import { chatErrorText } from "../../ai/chatErrors";
import { idsInRange } from "../../ai/segmentExclusion";
import { readV2 } from "../../ai/segmentResult";
import { CLI_RESULT_CHARS, modelVisibleOutput, type ImagesSent } from "../../ai/toolPayload";
import { counted, formatClock, formatDuration, maskUrl, toolErrorOf, toolKind, toolNameOf, type RawPart } from "./toolPresenter";

export type SegCheck = { key: unknown; ids: number[] };
export type CtxFrame = { id: number; timeLocal: string; app: string; text: string; note: string };
export type CtxSegment = {
  id: number;
  startLocal: string;
  endLocal: string;
  apps: string[];
  title: string;
  body: string;
  /** 调用时摘要就没有发（排除的网站 / 截图删了 / 无法确认）：只发了时间和应用 */
  withheld: boolean;
  /**
   * 筛查依据（执行时的策略指纹 + 这段看过的截图 id）：按现在的规则重筛干净才显示文字。
   * get_segment_result 摘要没发（withheld）时是发出去的那几步经过的依据：只含它们截图范围里看过的截图
   */
  check: SegCheck | null;
};
export type CtxDescription = {
  segmentId: number;
  startLocal: string;
  endLocal: string;
  apps: string[];
  text: string;
  keywords: string[];
  check: SegCheck | null;
};
export type StepContext =
  | { kind: "frames"; frames: CtxFrame[]; full: boolean; highlight?: string; notes: string[] }
  | { kind: "segments"; segments: CtxSegment[]; notes: string[] }
  | { kind: "segmentResult"; segment: CtxSegment; steps: string[]; notes: string[] }
  | { kind: "descriptions"; items: CtxDescription[]; notes: string[] }
  | { kind: "images"; frameIds: number[]; notes: string[] }
  | { kind: "text"; blocks: { label?: string; text: string }[]; notes: string[] };
export type StepContextOptions = {
  /** 本机 CLI 模型的调用（part.providerExecuted） */
  cli: boolean;
  /** 排除规则在这次调用之后改过（现在的指纹和 output.exclusion_key 不一样） */
  rulesChanged: boolean;
  /** get_images：这次会话里记下的、这一轮真正发出去的 */
  imagesSent?: ImagesSent;
};

/* ---------------- 小工具 ---------------- */

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const arr = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const strList = (value: unknown): string[] => arr(value).filter((s): s is string => typeof s === "string" && s.trim() !== "");
const numList = (value: unknown): number[] => arr(value).map(Number).filter((n) => Number.isSafeInteger(n));
const validId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

/** 第一行非空的当标题（去掉开头的 #），其余各行当正文 */
function splitTitle(text: string): { title: string; body: string } {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0) return { title: "", body: "" };
  return { title: lines[first].replace(/^#+\s*/, "").trim(), body: lines.slice(first + 1).join("\n").trim() };
}

/** 长文字要不要先折成 3 行：> 180 字或 > 3 行 */
export function needsClamp(text: string): boolean {
  return text.length > 180 || text.split("\n").length > 3;
}

/* ---------------- 通用可读化 ---------------- */

const MASK = "***";
/** 只在最外层省略的字段（工具名、耗时：界面别处已经有了） */
const TOP_OMIT: ReadonlySet<string> = new Set(["tool", "duration_ms"]);

const isScalar = (value: unknown) => value == null || typeof value !== "object";

function scalarText(value: unknown, pad: string): string {
  if (value === null || value === undefined) return "null";
  const text = String(value);
  // 多行字符串：续行缩进到这一层下面
  return text.includes("\n") ? text.split(/\r?\n/).join(`\n${pad}  `) : text;
}

function readableLines(value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (isScalar(item)) return [`${pad}- ${scalarText(item, pad)}`];
      const inner = readableLines(item, indent + 2);
      if (inner.length === 0) return [`${pad}- ${Array.isArray(item) ? "[]" : "{}"}`];
      return [`${pad}- ${inner[0].slice(indent + 2)}`, ...inner.slice(1)];
    });
  }
  if (isObject(value)) {
    return Object.entries(value).flatMap(([key, raw]) => {
      if (indent === 0 && (TOP_OMIT.has(key) || (key === "ok" && raw === true))) return [];
      if (key.startsWith("exclusion_")) return [];
      let v: unknown = raw;
      if (key === "url" && typeof v === "string") v = maskUrl(v);
      else if (key === "headers" && isObject(v)) v = Object.fromEntries(Object.keys(v).map((name) => [name, MASK]));
      if (isScalar(v)) return [`${pad}${key}: ${scalarText(v, pad)}`];
      const inner = readableLines(v, indent + 2);
      if (inner.length === 0) return [`${pad}${key}: ${Array.isArray(v) ? "[]" : "{}"}`];
      return [`${pad}${key}:`, ...inner];
    });
  }
  return value === undefined ? [] : [`${pad}${scalarText(value, pad)}`];
}

/**
 * 通用可读化：对象 → 「key: value」行（嵌套缩进 2 格）、数组 → 「- item」行；省略 tool / duration_ms / exclusion_* / ok:true；
 * key 为 url 的字符串过 maskUrl，key 为 headers 的对象只留键名、值写 ***
 */
export function readableText(value: unknown): string {
  return readableLines(value, 0).join("\n");
}

/** 一段文字是不是同一份 JSON（MCP 服务按约定会把 structuredContent 再写一遍成文字） */
function sameJson(text: string, value: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(value);
  } catch {
    return false;
  }
}

/**
 * MCP 结果：content[] 里 text 原样、image → 「[图片：AI 收到的是编码后的文字，看不到画面]」、resource → resource.text ?? resource.uri；
 * structuredContent（模型也收到了）没有被哪段文字原样写过一遍时，可读化后接在后面；
 * 没有 content[]、或者上面一个字都没有时 readableText(result)
 */
export function mcpResultText(result: unknown): string {
  if (!isObject(result) || !Array.isArray(result.content)) return readableText(result);
  const texts: string[] = result.content
    .map((item: any) => {
      if (item?.type === "text") return str(item.text);
      if (item?.type === "image") return t("[图片：AI 收到的是编码后的文字，看不到画面]");
      if (item?.type === "resource") return str(item.resource?.text) || str(item.resource?.uri);
      return readableText(item);
    })
    .filter((text: string) => text !== "");
  const structured = result.structuredContent;
  if (structured != null && !result.content.some((item: any) => item?.type === "text" && sameJson(str(item.text), structured))) {
    const text = readableText(structured);
    if (text) texts.push(text);
  }
  return texts.length > 0 ? texts.join("\n\n") : readableText(result);
}

/* ---------------- 说明（只读数字字段） ---------------- */

const excludedFramesNote = (n: number) =>
  counted(n, "另有 1 帧来自排除的网站，截图和文字都没有发给 AI", "另有 {count} 帧来自排除的网站，截图和文字都没有发给 AI");
const deletedFramesNote = (n: number) =>
  counted(n, "另有 1 帧截图已删除，无法确认来源，没有发给 AI", "另有 {count} 帧截图已删除，无法确认来源，没有发给 AI");

/** 共匹配 N 条、这次交给 AI 几条（total_count 和 count 都是数字、而且 total > count 时） */
function totalNote(o: Record<string, any>): string | null {
  const total = o.total_count;
  const shown = o.count;
  if (typeof total !== "number" || typeof shown !== "number" || !Number.isFinite(total) || !Number.isFinite(shown) || !(total > shown)) return null;
  return total === 1 ? tf("共匹配 1 条，这次交给 AI {count} 条", { count: shown }) : tf("共匹配 {total} 条，这次交给 AI {count} 条", { total, count: shown });
}

/** 帧列表工具（样本、搜索 OCR、细读）的说明 */
function frameNotes(o: Record<string, any>): string[] {
  const notes: string[] = [];
  if (count(o.skipped_excluded) > 0) notes.push(excludedFramesNote(count(o.skipped_excluded)));
  if (count(o.skipped_deleted) > 0) notes.push(deletedFramesNote(count(o.skipped_deleted)));
  const notLoaded = notLoadedNote(o);
  if (notLoaded) notes.push(notLoaded);
  return notes;
}

/** get_images / get_frame_text 一次只处理前几张：多给的 id 记在 not_loaded_ids 里（AI 需要时会再调用一次） */
function notLoadedNote(o: Record<string, any>): string | null {
  const n = numList(o.not_loaded_ids).length;
  return n > 0 ? counted(n, "另外 1 张超出了一次能处理的张数，这次没有处理", "另外 {count} 张超出了一次能处理的张数，这次没有处理") : null;
}

/** 应用用时的分钟数（get_app_usage 给的是一位小数的分钟）：不到 1 分钟单说，其余按整分钟写「55 分」「1 小时 2 分」 */
function minutesText(value: unknown): string {
  const minutes = typeof value === "number" && Number.isFinite(value) ? value : null;
  if (minutes == null) return "";
  return minutes < 1 ? t("不到 1 分钟") : formatDuration(Math.round(minutes) * 60_000);
}

/** get_app_usage：每个应用一行「应用 · 时长 · 张数」，按天细分的每天一行；结果里写给模型的说明（method_note 等）不显示 */
function usageOf(o: Record<string, any>): Extract<StepContext, { kind: "text" }> {
  const apps = arr(o.apps).map((a) =>
    [str(a?.app) || str(a?.app_id), minutesText(a?.minutes), counted(count(a?.screenshots), "1 张截图", "{count} 张截图")].filter(Boolean).join(" · "),
  );
  const days = arr(o.days).map((d) =>
    [str(d?.date), minutesText(d?.minutes), counted(count(d?.screenshots), "1 张截图", "{count} 张截图")].filter(Boolean).join(" · "),
  );
  const blocks: { label?: string; text: string }[] = [];
  if (apps.length > 0) blocks.push({ label: t("各应用用时"), text: apps.join("\n") });
  if (days.length > 0) blocks.push({ label: t("每天合计"), text: days.join("\n") });
  const notes: string[] = [];
  const total = minutesText(o.total_minutes);
  const shots = count(o.screenshots);
  if (shots > 0) {
    notes.push(
      total
        ? shots === 1
          ? tf("这段时间一共 1 张截图，合计约 {d}", { d: total })
          : tf("这段时间一共 {count} 张截图，合计约 {d}", { count: shots, d: total })
        : counted(shots, "这段时间一共 1 张截图", "这段时间一共 {count} 张截图"),
    );
  } else {
    notes.push(t("这段时间没有截图记录"));
  }
  if (o.total_minutes == null && shots > 0) notes.push(t("这段时间截图太多，没有估算时长，只给了截图数"));
  notes.push(t("时长按截图估算：锁屏、离开、暂停记录的时间不算"));
  return { kind: "text", blocks, notes };
}

/**
 * 非图片工具末尾的说明：本机 CLI 模型之后的轮次不再拿到（换成 API 模型接着聊时会重新带上：agent.ts normalizeProviderExecuted
 * 把它当普通的工具调用、经 toModelOutput 按那时的规则重放）、CLI 截断、之后改过排除规则（API 模型的重放、换模型后的重放都按新规则重筛）
 */
function trailingNotes(o: Record<string, any>, raw: unknown, opts: StepContextOptions): string[] {
  const notes: string[] = [];
  if (opts.cli) {
    notes.push(
      typeof o.exclusion_key === "string"
        ? t("本机 CLI 模型之后的轮次不会再拿到；换成 API 模型接着聊时会按那时的排除规则重新带上")
        : t("本机 CLI 模型之后的轮次不会再拿到；换成 API 模型接着聊时会重新带上"),
    );
    let size = 0;
    try {
      size = JSON.stringify(modelVisibleOutput(raw) ?? null).length;
    } catch {
      size = 0;
    }
    if (size > CLI_RESULT_CHARS) notes.push(t("内容太长，本机 CLI 模型只拿到了前面一部分"));
  }
  if (opts.rulesChanged && typeof o.exclusion_key === "string") {
    notes.push(t("排除规则后来改过：之后的轮次会按新规则重新筛，发给 AI 的可能比这里少"));
  }
  return notes;
}

/* ---------------- 每个工具 ---------------- */

function framesOf(o: Record<string, any>): CtxFrame[] {
  return arr(o.frames).flatMap((f) => {
    const id = validId(f?.id);
    if (id == null) return [];
    return [{ id, timeLocal: str(f.time_local), app: str(f.app), text: str(f.excerpt), note: str(f.note) }];
  });
}

const checkOf = (key: unknown, ids: unknown): SegCheck | null => (Array.isArray(ids) ? { key, ids: numList(ids) } : null);

function segmentsOf(o: Record<string, any>): CtxSegment[] {
  const checks = isObject(o.exclusion_check) ? o.exclusion_check : {};
  return arr(o.segments).flatMap((s) => {
    const id = validId(s?.segment_id);
    if (id == null) return [];
    const withheld = !!s.summary_withheld;
    const { title, body } = withheld ? { title: "", body: "" } : splitTitle(str(s.summary));
    return [
      {
        id,
        startLocal: str(s.start_local),
        endLocal: str(s.end_local),
        apps: strList(s.apps),
        title,
        body,
        withheld,
        check: checkOf(o.exclusion_key, checks[String(id)]),
      },
    ];
  });
}

function stepLine(step: { start_ms: number; end_ms: number; label: string; detail: string }): string {
  const text = [step.label, step.detail].filter(Boolean).join(" — ");
  if (!Number.isFinite(step.start_ms) || !Number.isFinite(step.end_ms)) return text;
  return `${formatClock(step.start_ms)}–${formatClock(step.end_ms)} ${text}`;
}

function segmentResultOf(o: Record<string, any>, i: Record<string, any>): Extract<StepContext, { kind: "segmentResult" }> {
  const withheld = !!o.summary_withheld;
  let title = "";
  let body = "";
  let steps: string[] = [];
  let parsed = false;
  let check = checkOf(o.exclusion_key, o.exclusion_check);
  const json = str(o.structured_json);
  const v2 = readV2(json || null);
  if (!withheld) {
    if (v2) {
      parsed = true;
      title = v2.title;
      body = [v2.overall_summary, ...v2.notes].filter((line) => line.trim() !== "").join("\n");
      steps = v2.steps.map(stepLine).filter(Boolean);
    } else {
      ({ title, body } = splitTitle(str(o.output_text) || json));
    }
  } else if (v2) {
    // 摘要没发、但 v2 能拆：发出去的是不涉及那些截图的经过（还有代表截图、图片描述）。经过照列；
    // 筛查依据收窄到这几步截图范围里看过的截图（和拆的时候同一个判断：segmentExclusion.ts idsInRange）
    parsed = true;
    steps = v2.steps.map(stepLine).filter(Boolean);
    if (check) {
      const seen = check.ids;
      check = { key: check.key, ids: [...new Set(v2.steps.flatMap((step) => idsInRange(step.from_frame, step.to_frame, seen)))] };
    }
  }
  const notes: string[] = [];
  if (withheld) {
    // 老格式 / 读不出来的整条没发（structured_json 是空的）；被截断读不出来的发了一部分，列不出来
    notes.push(
      json
        ? t("这段动态的标题和正文没有发给 AI（涉及排除的网站或无法确认的截图），只发了不涉及这些截图的经过和图片描述")
        : t("这段动态的文字都没有发给 AI（涉及排除的网站或无法确认的截图），只发了时间等基本信息"),
    );
    if (json) parsed = true;
  }
  const excluded = count(o.skipped_excluded);
  if (excluded > 0) {
    notes.push(
      counted(
        excluded,
        "这段动态看过的截图里有 1 帧来自排除的网站，涉及它的内容没有发给 AI",
        "这段动态看过的截图里有 {count} 帧来自排除的网站，涉及它们的内容没有发给 AI",
      ),
    );
  }
  const deleted = count(o.skipped_deleted);
  if (deleted > 0) notes.push(counted(deleted, "这段动态看过的 1 张截图已删除，无法确认来源", "这段动态看过的 {count} 张截图已删除，无法确认来源"));
  if (o.truncated === true) {
    const max = Number(i.max_chars) || 12_000;
    notes.push(tf("内容较长，只给了 AI 前 {n} 个字", { n: max.toLocaleString(currentLang() === "zh" ? "zh-CN" : "en-US") }));
  }
  if (parsed) notes.push(t("这里只列主要内容"));
  return {
    kind: "segmentResult",
    segment: {
      id: validId(o.segment_id) ?? 0,
      startLocal: str(o.start_local),
      endLocal: str(o.end_local),
      apps: [],
      title,
      body,
      withheld,
      check,
    },
    steps,
    notes,
  };
}

function descriptionsOf(o: Record<string, any>): CtxDescription[] {
  const bySegment = isObject(o.exclusion_check) && isObject(o.exclusion_check.segments) ? o.exclusion_check.segments : {};
  return arr(o.matches).flatMap((m) => {
    const segmentId = validId(m?.segment_id);
    if (segmentId == null) return [];
    return [
      {
        segmentId,
        startLocal: str(m.start_local),
        endLocal: str(m.end_local),
        apps: strList(m.apps),
        text: str(m.description),
        keywords: strList(m.keywords),
        check: checkOf(o.exclusion_key, bySegment[String(segmentId)]),
      },
    ];
  });
}

function imagesOf(o: Record<string, any>, opts: StepContextOptions): Extract<StepContext, { kind: "images" }> {
  const sent = opts.imagesSent;
  const notes: string[] = [];
  let frameIds: number[];
  if (sent) {
    frameIds = sent.ids.filter((id) => Number.isSafeInteger(id));
    if (sent.noVision) {
      notes.push(t("当前模型不能看图，截图没有发送"));
    } else {
      notes.push(sent.ids.length > 0 ? counted(sent.ids.length, "这一轮把这 1 张截图发给了 AI", "这一轮把这 {count} 张截图发给了 AI") : t("这次没有发送任何截图"));
      if (sent.gone > 0) notes.push(counted(sent.gone, "另有 1 张截图已删除或读不出来，没有发送", "另有 {count} 张截图已删除或读不出来，没有发送"));
      if (sent.unchecked) notes.push(t("当时无法确认这些截图是否还在，一张也没有发送"));
      if (sent.skipped > 0) notes.push(excludedFramesNote(sent.skipped));
    }
    const notLoaded = notLoadedNote(o);
    if (notLoaded) notes.push(notLoaded);
  } else {
    frameIds = numList(o.frame_ids).filter((id) => id > 0);
    notes.push(t("调用时请求把这些截图发给 AI；当时读不出来的会跳过"));
    notes.push(...frameNotes(o));
  }
  if (!sent?.noVision) {
    notes.push(
      opts.cli
        ? t("本机 CLI 模型之后的轮次不会再拿到这些截图；换成 API 模型接着聊时只告诉它当时看过几张")
        : t("截图只在这一轮发给 AI；之后的轮次只告诉它当时看过几张"),
    );
  }
  return { kind: "images", frameIds: [...new Set(frameIds)], notes };
}

/**
 * 一次调用交给 AI 的内容。null 当且仅当：state ≠ output-available、toolErrorOf(part) 不为空、或者是 configure_mcp_server / update_todos / current_time
 * （和 ToolStep.hasContext 一致，测试守住）
 */
export function stepContext(part: RawPart, opts: StepContextOptions): StepContext | null {
  if (!part || part.state !== "output-available" || toolErrorOf(part)) return null;
  const name = toolNameOf(part);
  const kind = toolKind(name);
  if (kind === "mcpConfig" || kind === "todos" || kind === "time") return null;
  const raw: unknown = part.output;
  const o: Record<string, any> = isObject(raw) ? raw : {};
  const i: Record<string, any> = isObject(part.input) ? part.input : {};
  const tail = () => trailingNotes(o, raw, opts);
  switch (name) {
    case "search_segments":
      return {
        kind: "segments",
        segments: segmentsOf(o),
        notes: [
          ...(count(o.skipped_segments) > 0
            ? [
                counted(
                  count(o.skipped_segments),
                  "其中 1 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）",
                  "其中 {count} 段动态的摘要没有发给 AI（涉及排除的网站，或无法确认）",
                ),
              ]
            : []),
          ...[totalNote(o)].filter((n): n is string => !!n),
          ...tail(),
        ],
      };
    case "get_segment_result": {
      const result = segmentResultOf(o, i);
      return { ...result, notes: [...result.notes, ...tail()] };
    }
    case "get_segment_samples":
      return { kind: "frames", frames: framesOf(o), full: false, notes: [...frameNotes(o), ...tail()] };
    case "search_screenshots_ocr": {
      const query = str(i.query).trim();
      return {
        kind: "frames",
        frames: framesOf(o),
        full: false,
        ...(query ? { highlight: query } : {}),
        notes: [...frameNotes(o), ...[totalNote(o)].filter((n): n is string => !!n), ...tail()],
      };
    }
    case "get_frame_text":
      return { kind: "frames", frames: framesOf(o), full: true, notes: [...frameNotes(o), ...tail()] };
    case "search_ai_image_meta": {
      const notes: string[] = [];
      if (count(o.skipped_excluded) > 0) notes.push(excludedFramesNote(count(o.skipped_excluded)));
      if (count(o.skipped_descriptions) > 0) {
        notes.push(counted(count(o.skipped_descriptions), "涉及这些截图的 1 条图片描述也没有发", "涉及这些截图的 {count} 条图片描述也没有发"));
      }
      if (count(o.skipped_deleted) > 0) notes.push(deletedFramesNote(count(o.skipped_deleted)));
      if (count(o.unverified_descriptions) > 0) {
        notes.push(counted(count(o.unverified_descriptions), "1 条图片描述无法确认，没有发给 AI", "{count} 条图片描述无法确认，没有发给 AI"));
      }
      const total = totalNote(o);
      if (total) notes.push(total);
      return { kind: "descriptions", items: descriptionsOf(o), notes: [...notes, ...tail()] };
    }
    case "get_images":
      return imagesOf(o, opts);
    case "get_app_usage": {
      const usage = usageOf(o);
      return { ...usage, notes: [...usage.notes, ...tail()] };
    }
    case "generate_image":
      return {
        kind: "text",
        blocks: [{ label: t("提示词"), text: str(o.prompt) }],
        notes: [t("AI 只收到了提示词和图片保存的位置，看不到图片本身"), ...tail()],
      };
    case "use_skill": {
      const files = arr(o.files);
      return {
        kind: "text",
        blocks: [
          { label: str(o.name), text: str(o.content) },
          ...(files.length > 0
            ? [{ label: t("文件"), text: files.map((f) => (typeof f === "string" ? f : str(f?.path) || readableText(f))).join("\n") }]
            : []),
        ],
        notes: tail(),
      };
    }
    case "delegate_subagents":
      return {
        kind: "text",
        // 每个助手交回的结果，连同它交回的推理（这个工具没有 toModelOutput：模型收到的是整份结果，推理也在里面）
        blocks: arr(o.results).flatMap((r) => {
          const name = str(r?.name);
          const result = { label: name, text: r?.ok ? str(r.content) : tf("没完成：{e}", { e: chatErrorText(str(r?.error)) }) };
          const reasoning = str(r?.reasoning).trim();
          return reasoning ? [result, { label: name ? tf("{name} · 推理", { name }) : t("推理"), text: reasoning }] : [result];
        }),
        notes: [t("各个助手自己查了什么没有记录，这里是它们交回的结果"), ...tail()],
      };
    default:
      if (kind === "mcp") return { kind: "text", blocks: [{ text: mcpResultText(o.result ?? raw) }], notes: tail() };
      return { kind: "text", blocks: [{ text: readableText(modelVisibleOutput(raw)) }], notes: tail() };
  }
}
