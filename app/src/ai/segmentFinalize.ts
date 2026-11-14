/**
 * 模型输出（schema v2）→ 落库的结构（prompt.md §6）。纯函数，不调模型、不碰数据库。
 *
 * 只有两种情况算失败（这一段标红、要重跑）：输出解析不出来（在调用方就已经抛了），
 * 或者标题和正文**都**是空的。其余一切问题——图片序号越界、逐图描述漏图或重叠、类别不是键、
 * 实体类型写错、没选代表截图——都由代码修好，修过什么记进 warnings[]（诊断用，界面不当错误显示）。
 * 少一条逐图描述只损失一张图的查看器文字；整段失败要带着图片重跑一遍，代价大得多。
 *
 * 秘密信息兜底：所有文本字段、关键词、逐图描述都过一遍 redactSecrets。
 */
import { isCjkLanguage } from "./outputLanguage";
import { redactSecrets } from "./redact";
import {
  composeOutputText,
  entityTypeOf,
  foldKey,
  keyActionTypeOf,
  normalizeCategories,
  paragraphsOf,
  RESULT_VERSION,
  type EntityV2,
  type FrameRefV2,
  type ImageDescriptionV2,
  type KeyActionV2,
  type SegmentResultV2,
  type StepV2,
} from "./segmentResult";
import { cleanLead, LEADING_RANGE, splitHeadline, stripTitleRange } from "../timeline/segmentsView";

/** 送给模型的那几张图（顺序 = 图片索引 #1…#n） */
export type FinalizeSample = { id: number; capturedAt: number; appId: string | null };

export type FinalizeOptions = {
  /** 输出语言的 tag（存为 lang） */
  lang: string;
  appName: (id: string | null) => string;
  /** 时间窗结束：最后一步的 end_ms */
  segEnd: number;
};

export type FinalizedSegment = {
  structured: SegmentResultV2;
  outputText: string;
  /** categories 列：JSON 数组（键） */
  categoriesJson: string;
};

/** 空摘要的报错文案（和以前一样，卡片上显示它 + 重试） */
export const EMPTY_SUMMARY_ERROR = "模型返回了空摘要";

/* ---------------- 文本清理 ---------------- */

const isNullText = (s: string) => !s.trim() || s.trim().toLowerCase() === "null";
const TRAILING_PUNCT = /[。！？.!?，,；;：:、\s]+$/;
/** 「The user / This user …」一律去掉；单独的「User …」只在后面是动词时才算主语（「User interviews」「User settings page」是正常标题） */
const EN_SUBJECT = /^(?:the|this) user\s+(?=[a-z])/i;
const EN_SUBJECT_BARE = /^User (?=(?:[a-z]+ed|is|was|has|had|spent|went|took|made|began|kept|read|wrote|saw|got|ran|did)\b)/;
const MARKDOWN = /(^|\n)\s*(#{1,6}\s|[-*+•]\s|\d{1,2}[.)、]\s|>)|\*\*|`|\[[^\]]+\]\([^)]*\)/;
const LIST_LINE = /^(?:[-*+•]|\d{1,2}[.)、])\s+/;
const CJK_CHAR = /[⺀-鿿豈-﫿＀-￯　-〿]/;

const upperFirst = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/**
 * 行内 Markdown 记号：只去记号、留文字（加粗、行内代码、链接、删除线、HTML 注释）。
 * 输出按纯文本显示，所以**不碰 `<…>`**：`Vec<String>`、`<Button>`、`List<int>` 都是开发 / 设计用户真正要记的东西；
 * 也不认 `__x__`（`__init__.py`）和单个 `*`（`2*3`）。
 */
export function stripMarks(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1")
    .replace(/\*\*(?!\s)(.+?)\*\*/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
const INLINE_MD = /\*\*|`|\[[^\]]+\]\([^)]*\)|~~|<!--/;
const stripMd = (s: string) => (INLINE_MD.test(s) ? stripMarks(s) : s.replace(/\s+/g, " ").trim());

/** 句首的时间区间 / 套话 / 主语去掉（中文走 segmentsView 那套，英文去掉 "The user"）。先去时间，再去主语：「14:20–14:25 用户在…」 */
function stripLead(s: string): string {
  let t = stripTitleRange(s.trim());
  const m = LEADING_RANGE.exec(t);
  if (m && m[0].trim() && t.slice(m[0].length).trim()) t = t.slice(m[0].length).trim();
  t = cleanLead(t);
  if (EN_SUBJECT.test(t)) t = upperFirst(t.replace(EN_SUBJECT, ""));
  else if (EN_SUBJECT_BARE.test(t)) t = upperFirst(t.replace(EN_SUBJECT_BARE, ""));
  return t;
}

/** 一行标题：去 Markdown、换行、句首主语与时间、句末标点 */
export function cleanTitleText(raw: string): string {
  if (isNullText(raw)) return "";
  let t = raw.replace(/\r?\n+/g, " ").trim();
  t = t.replace(/^#{1,6}\s+/, "").replace(LIST_LINE, "");
  t = stripMd(t);
  t = stripLead(t);
  return t.replace(TRAILING_PUNCT, "").trim();
}

/** 段内多行拼回一行：中文之间不加空格，西文之间补一个空格 */
function joinLines(lines: string[], sep: "" | "list", zh: boolean): string {
  if (sep === "list") return lines.join(zh ? "；" : "; ");
  let out = "";
  for (const l of lines) {
    if (!out) out = l;
    else out += CJK_CHAR.test(out.slice(-1)) || CJK_CHAR.test(l.charAt(0)) ? l : ` ${l}`;
  }
  return out;
}

/**
 * 正文：纯文本，段与段之间空一行。模型偶尔写出的 Markdown（标题、列表、加粗、代码）去掉记号保留文字；
 * 列表合成一段（「；」连接）；第一段去掉句首的主语 / 套话 / 时间区间。
 */
export function cleanNarrative(raw: string, lang: string): string {
  if (isNullText(raw)) return "";
  const zh = isCjkLanguage(lang);
  const blocks = raw.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/);
  const paras: string[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (!MARKDOWN.test(block)) {
      // 单个换行也当分段（模型不硬折行，单换行多半就是它想分段）
      paras.push(...lines);
      continue;
    }
    const list = lines.every((l) => LIST_LINE.test(l));
    const plain = lines
      .map((l) => stripMd(l.replace(/^#{1,6}\s+/, "").replace(LIST_LINE, "").replace(/^>\s?/, "")))
      .filter(Boolean);
    if (!plain.length) continue;
    if (list) paras.push(joinLines(plain, "list", zh));
    else paras.push(...plain);
  }
  if (paras.length) paras[0] = stripLead(paras[0]);
  return paras.filter(Boolean).join("\n\n").trim();
}

/** 普通短文本字段（label / detail / note / 实体名）：一行、去 Markdown 记号、遮秘密 */
export const cleanLine = (raw: unknown, lang: string) =>
  typeof raw === "string" && !isNullText(raw) ? redactSecrets(stripMd(raw.replace(/\r?\n+/g, " ")), lang) : "";
/** 名称照录原文：只合并空白、遮秘密，不动 Markdown 记号（__init__.py、C# 之类） */
const cleanName = (raw: unknown, lang: string) =>
  typeof raw === "string" && !isNullText(raw) ? redactSecrets(raw.replace(/\s+/g, " ").trim(), lang) : "";

/* ---------------- 语言检查（只记警告，不改内容） ---------------- */

const CJK_UNIT = /[⺀-鿿豈-﫿぀-ヿ가-힯]/u;

/**
 * 一段文字里 CJK 单位的占比：每个汉字 / 假名 / 谚文记 1，其他文字的每个词记 1；数字、网址、文件名、标点不算；
 * 引号里的内容和实体名称先去掉（中文句子里夹着照录的英文名称仍算中文）。与 examples/check.mjs 同一规则。
 */
export function cjkShare(text: string, names: readonly string[] = []): { share: number; units: number; cjk: number } {
  let t = text;
  for (const n of names) if (n) t = t.split(n).join(" ");
  t = t
    .replace(/「[^」]*」|“[^”]*”|"[^"]*"|《[^》]*》|『[^』]*』/g, " ")
    .replace(/\b[a-z]+:\/\/\S+/gi, " ")
    .replace(/\b[\w.-]+\.[A-Za-z0-9]{1,5}\b/g, " ");
  const cjk = [...t].filter((c) => CJK_UNIT.test(c)).length;
  const words = (t.replace(/[⺀-鿿豈-﫿぀-ヿ가-힯]/gu, " ").match(/\p{L}+/gu) ?? []).length;
  const units = cjk + words;
  return { share: units ? cjk / units : 0, units, cjk };
}

/** 有没有哪个文本字段明显不是 lang 那种语言：中日韩要求 ≥30% CJK，其他语言 >10% CJK 就算 */
export function languageMismatch(texts: readonly string[], lang: string, names: readonly string[] = []): boolean {
  const cjkLang = isCjkLanguage(lang);
  for (const t of texts) {
    if (!t) continue;
    const { share, units, cjk } = cjkShare(t, names);
    if (units < 3) continue;
    if (cjkLang ? share < 0.3 || cjk === 0 : share > 0.1) return true;
  }
  return false;
}

/* ---------------- 序号解析 ---------------- */

/** "#3" / "3" / "图3" → 3；不是正整数返回 null（不判断越界） */
export function refNumber(ref: unknown): number | null {
  if (typeof ref === "number") return Number.isInteger(ref) ? ref : null;
  if (typeof ref !== "string") return null;
  const m = /^\s*(?:#|图|image\s*)?\s*(\d{1,4})\s*$/i.exec(ref);
  return m ? Number(m[1]) : null;
}

const p2 = (n: number) => String(n).padStart(2, "0");
const hms = (ms: number) => {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};

/* ---------------- 主函数 ---------------- */

type RawStep = { from_image?: unknown; to_image?: unknown; label?: unknown; detail?: unknown; highlight?: unknown };
type RawEntity = { type?: unknown; name?: unknown; note?: unknown };
type RawKeyAction = { type?: unknown; app?: unknown; ref_image?: unknown; detail?: unknown };
type RawFrame = { image?: unknown; note?: unknown };
type RawDescription = { from_file?: unknown; to_file?: unknown; description?: unknown; keywords?: unknown };
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as T[]) : []);

const KEYWORDS_TAIL = /\n?\s*(?:关键词|关键字|keywords?)\s*[:：]\s*([^\n]*)\s*$/i;

/** 应用显示名按帧数降序（并列按首次出现） */
export function appsBySamples(samples: readonly { appId: string | null }[], appName: (id: string | null) => string): string[] {
  const counts = new Map<string, number>();
  for (const f of samples) {
    const name = appName(f.appId)?.trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
}

export function finalizeSegmentV2(raw: unknown, samples: readonly FinalizeSample[], opts: FinalizeOptions): FinalizedSegment {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const lang = opts.lang;
  const n = samples.length;
  const warnings = new Set<string>();
  const warn = (code: string) => warnings.add(code);
  const idOf = (k: number) => String(samples[k - 1].id);
  const inRange = (k: number | null): k is number => k != null && k >= 1 && k <= n;

  /* 标题 / 正文 */
  const rawTitle = typeof o.title === "string" ? o.title : "";
  const rawSummary = typeof o.overall_summary === "string" ? o.overall_summary : "";
  let title = cleanTitleText(rawTitle);
  let summary = cleanNarrative(rawSummary, lang);
  if (!isNullText(rawTitle) && title !== rawTitle.trim()) warn("cleaned");
  if (!isNullText(rawSummary) && summary !== rawSummary.trim()) warn("cleaned");
  if (!title && !summary) throw new Error(EMPTY_SUMMARY_ERROR);
  if (!title) {
    title = splitHeadline(paragraphsOf(summary)[0] ?? summary)[0].replace(TRAILING_PUNCT, "").trim();
    warn("title_from_summary");
  }
  // 没有正文就让正文空着：卡片和详情都已经显示标题，再抄一遍就是同一句话出现两次。
  // output_text 仍是标题（非空），已归纳 / 侧栏计数 / HAS_USABLE_RESULT 不受影响
  if (!summary) warn("summary_empty");
  title = redactSecrets(title, lang);
  summary = redactSecrets(summary, lang);

  /* 经过 */
  const rawSteps: { f: number; t: number; label: string; detail: string; highlight: boolean }[] = [];
  for (const s of list<RawStep>(o.steps)) {
    let f = refNumber(s.from_image);
    let t = refNumber(s.to_image);
    // 序号写坏了（不是数字）才丢这一步；只是越界（#9，本次只有 2 张）就夹回最近的一张，标签和补充都留着
    if (f == null) {
      if (t == null || n === 0) {
        warn("bad_ref");
        continue;
      }
      f = t;
    }
    if (n === 0) continue;
    if (!inRange(f)) {
      warn("bad_ref");
      f = Math.min(n, Math.max(1, f));
    }
    if (t == null) {
      if (s.to_image != null && s.to_image !== "") warn("bad_ref");
      t = f;
    } else if (!inRange(t)) {
      warn("bad_ref");
      t = Math.min(n, Math.max(1, t));
    }
    if (f > t) {
      [f, t] = [t, f];
      warn("bad_ref");
    }
    let label = cleanLine(s.label, lang);
    let detail = cleanLine(s.detail, lang);
    if (!label && !detail) continue;
    if (!label) [label, detail] = [detail, ""];
    if (detail === label) detail = "";
    rawSteps.push({ f, t, label, detail, highlight: s.highlight === true });
  }
  rawSteps.sort((a, b) => a.f - b.f || a.t - b.t);
  const stepEnd = (t: number) => Math.max(t < n ? samples[t].capturedAt : opts.segEnd, samples[t - 1].capturedAt);
  const steps: StepV2[] = rawSteps.map((s) => ({
    from_frame: idOf(s.f),
    to_frame: idOf(s.t),
    start_ms: samples[s.f - 1].capturedAt,
    end_ms: stepEnd(s.t),
    label: s.label,
    detail: s.detail,
    highlight: s.highlight,
  }));

  /* 涉及：去重（类型 + 名称），和应用名同名的不算 */
  const apps = appsBySamples(samples, opts.appName);
  const appKeys = new Set(apps.map(foldKey));
  const seenEntity = new Set<string>();
  const entities: EntityV2[] = [];
  for (const e of list<RawEntity>(o.entities)) {
    const name = cleanName(e.name, lang);
    if (!name) continue;
    const { type, repaired } = entityTypeOf(e.type);
    if (repaired) warn("entity_type");
    const key = `${type}\u0000${foldKey(name)}`;
    if (seenEntity.has(key) || appKeys.has(foldKey(name))) continue;
    seenEntity.add(key);
    const note = cleanLine(e.note, lang);
    entities.push({ type, name, ...(note ? { note } : {}) });
  }

  /* 记下的 */
  const notes = [...new Set((Array.isArray(o.notes) ? o.notes : []).map((x) => cleanLine(x, lang)).filter(Boolean))];

  /* 敏感操作 */
  const keyActions: KeyActionV2[] = [];
  for (const a of list<RawKeyAction>(o.key_actions)) {
    const detail = cleanLine(a.detail, lang);
    const app = typeof a.app === "string" ? a.app.trim() : "";
    if (!detail && !app) continue;
    const k = refNumber(a.ref_image);
    const ref = inRange(k) ? k : null;
    if (a.ref_image != null && a.ref_image !== "" && ref == null) warn("bad_ref");
    keyActions.push({
      type: keyActionTypeOf(a.type),
      app,
      ...(ref != null ? { ref_image: idOf(ref), ref_ms: samples[ref - 1].capturedAt, ref_time: hms(samples[ref - 1].capturedAt) } : {}),
      detail,
    });
  }

  /* 类别 */
  const cats = normalizeCategories(o.categories);
  if (cats.repaired) warn("category");

  /* 逐图描述：倒序交换、越界夹回、重叠先到先得、漏掉的留空（查看器那几张不显示描述） */
  const covered = new Array<boolean>(n).fill(false);
  const ranges: { f: number; t: number; description: string; keywords: string[] }[] = [];
  let descRepaired = false;
  for (const d of list<RawDescription>(o.image_descriptions)) {
    let text = typeof d.description === "string" ? d.description.trim() : "";
    let keywords = Array.isArray(d.keywords) ? d.keywords.filter((k): k is string => typeof k === "string") : [];
    // 模型照老习惯把「关键词：…」写进了描述末尾：拆出来
    const kwTail = KEYWORDS_TAIL.exec(text);
    if (kwTail && kwTail.index > 0) {
      keywords = [...keywords, ...kwTail[1].split(/[、,，;；]/)];
      text = text.slice(0, kwTail.index).trim();
      warn("cleaned");
    }
    text = redactSecrets(text, lang);
    if (!text || n === 0) continue;
    let f = refNumber(d.from_file);
    let t = refNumber(d.to_file);
    if (f == null && t == null) {
      descRepaired = true;
      continue;
    }
    f ??= t!;
    t ??= f;
    if (f > t) {
      [f, t] = [t, f];
      descRepaired = true;
    }
    if (f < 1 || t > n) descRepaired = true;
    f = Math.min(n, Math.max(1, f));
    t = Math.min(n, Math.max(1, t));
    const kw = [...new Set(keywords.map((k) => redactSecrets(k.trim(), lang)).filter(Boolean))];
    // 和前面的范围重叠的图归前面那条；剩下的连续段各成一条
    let runStart = -1;
    for (let k = f; k <= t + 1; k++) {
      const free = k <= t && !covered[k - 1];
      if (free && runStart < 0) runStart = k;
      if (!free && runStart > 0) {
        ranges.push({ f: runStart, t: k - 1, description: text, keywords: kw });
        runStart = -1;
      }
      if (k <= t && covered[k - 1]) descRepaired = true;
    }
    for (let k = f; k <= t; k++) covered[k - 1] = true;
  }
  ranges.sort((a, b) => a.f - b.f);
  const missing = covered.flatMap((c, i) => (c ? [] : [`#${i + 1}`]));
  if (missing.length) warn(`desc_coverage:${missing.join(",")}`);
  else if (descRepaired) warn("desc_coverage");
  const imageDescriptions: ImageDescriptionV2[] = ranges.map((r) => ({
    from_file: idOf(r.f),
    to_file: idOf(r.t),
    description: r.description,
    ...(r.keywords.length ? { keywords: r.keywords } : {}),
  }));

  /* 代表截图：模型选的；一张都不能用时取最长的三条描述范围的中间那张（封面 = 最长的），再不行取中间那张样本 */
  const frames: FrameRefV2[] = [];
  const seenFrame = new Set<number>();
  for (const fr of list<RawFrame>(o.frames)) {
    const k = refNumber(fr.image);
    if (!inRange(k)) {
      warn("bad_ref");
      continue;
    }
    if (seenFrame.has(k)) continue;
    seenFrame.add(k);
    const note = cleanLine(fr.note, lang);
    frames.push({ frame: idOf(k), ...(note ? { note } : {}) });
  }
  if (!frames.length && n > 0) {
    warn("frames_derived");
    const longest = [...ranges].sort((a, b) => b.t - b.f - (a.t - a.f) || a.f - b.f).slice(0, 3);
    if (longest.length) {
      const mid = (r: { f: number; t: number }) => Math.floor((r.f + r.t) / 2);
      const [cover, ...rest] = longest;
      frames.push({ frame: idOf(mid(cover)) });
      for (const r of rest.sort((a, b) => a.f - b.f)) if (mid(r) !== mid(cover)) frames.push({ frame: idOf(mid(r)) });
    } else {
      frames.push({ frame: idOf(Math.ceil(n / 2)) });
    }
  }

  /* 语言：明显不是输出语言的只记警告（实体名、引号里的原文不算） */
  const names = entities.map((e) => e.name);
  if (languageMismatch([title, summary, ...steps.flatMap((s) => [s.label, s.detail]), ...notes], lang, names)) warn("lang_mismatch");

  const structured: SegmentResultV2 = {
    v: RESULT_VERSION,
    lang,
    title,
    overall_summary: summary,
    steps,
    entities,
    notes,
    key_actions: keyActions,
    categories: cats.keys,
    frames,
    image_descriptions: imageDescriptions,
    apps,
    warnings: [...warnings],
  };
  return {
    structured,
    outputText: composeOutputText(title, summary),
    categoriesJson: JSON.stringify(cats.keys),
  };
}
