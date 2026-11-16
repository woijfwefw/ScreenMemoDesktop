/**
 * 动态归纳结果（segment_results.structured_json）的共享模型。
 *
 * v2（`"v": 2`）是一行标题 + 纯文本正文 + 各司其职的结构化字段（经过 / 涉及 / 记下的 / 敏感操作 / 代表截图 /
 * 逐图描述），合并事件把原始事件放在显式的 originals[] 里。老格式（三小节 Markdown、正文里用
 * `<!--sm:original-->` 分隔原始事件）没有版本号，由 src/pages/dynamics/eventVM.ts 适配成同一个视图模型。
 *
 * 这里只有类型、词表和宽容的读取函数，不依赖任何别的模块：segmentsView / model / merge / agent / 测试都能直接引，
 * 不会形成循环引用。
 */

/* ---------------- 老格式：合并事件的原始事件标记 ---------------- */

/**
 * 合并总结与原始事件之间的分隔标记（老格式）。
 *
 * 安卓用的是 `---`，但那同时是 Markdown 的水平分割线——模型在引言与第一个小节之间写一条 `---` 是极常见的写法，
 * 一旦命中就会被误判成「这段已经带着原始事件了」。换成 HTML 注释：Markdown 渲染出来什么都没有，模型也不会自己产出。
 * v2 不再往正文里追加它，原始事件放在 originals[]。
 */
export const ORIGINAL_MARK = "<!--sm:original-->";

/** 按原始事件标记拆分：[合并后的总结, 原始事件1, 原始事件2, …] */
export function splitMergedParts(summary: string): string[] {
  const t = summary.trim();
  if (!t || t.toLowerCase() === "null") return [];
  return summary
    .replace(/\r\n?/g, "\n")
    .split(new RegExp(`^[ \\t]*${ORIGINAL_MARK}[ \\t]*$`, "m"))
    .map((p) => p.trim())
    .filter((p) => p && p.toLowerCase() !== "null");
}

/* ---------------- 词表（语言无关的键；界面用 t() 翻译） ---------------- */

export const CATEGORY_KEYS = [
  "coding", "writing", "office", "design", "study", "reading", "research", "browsing", "social", "chat", "email",
  "meeting", "video", "music", "gaming", "shopping", "finance", "travel", "files", "system", "idle", "other",
] as const;
export type CategoryKey = (typeof CATEGORY_KEYS)[number];

export const ENTITY_TYPES = [
  "person", "group", "message", "file", "page", "media", "project", "product", "place", "course", "game", "other",
] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const KEY_ACTION_TYPES = [
  "login", "captcha", "register", "permission_grant", "oauth_authorize", "account_change",
  "pay", "purchase", "transfer", "download", "upload", "install", "delete", "share", "other",
] as const;
export type KeyActionType = (typeof KEY_ACTION_TYPES)[number];

const CATEGORY_SET = new Set<string>(CATEGORY_KEYS);
const ENTITY_SET = new Set<string>(ENTITY_TYPES);
const KEY_ACTION_SET = new Set<string>(KEY_ACTION_TYPES);

/**
 * 老数据的中文类别标签、模型偶尔写出的近义词 → 键。
 * 只收意思明确的词；「娱乐」「工作」这种说不清是哪一类的不收，落到 other。
 */
export const CATEGORY_SYNONYMS: Readonly<Record<string, CategoryKey>> = {
  开发: "coding", 编程: "coding", 编码: "coding", 代码: "coding", 写代码: "coding", 调试: "coding",
  development: "coding", programming: "coding", code: "coding", dev: "coding", software: "coding",
  写作: "writing", 笔记: "writing", 记笔记: "writing", 撰写: "writing", notes: "writing", "note-taking": "writing",
  办公: "office", 文档: "office", 表格: "office", 幻灯片: "office", 文书: "office", 演示: "office",
  documents: "office", docs: "office", spreadsheet: "office", spreadsheets: "office", slides: "office",
  设计: "design", 绘图: "design", 作图: "design",
  学习: "study", 上课: "study", 网课: "study", 作业: "study", 课程: "study", learning: "study", education: "study", class: "study", homework: "study",
  阅读: "reading", 读书: "reading", 看书: "reading", 电子书: "reading", read: "reading",
  查资料: "research", 研究: "research", 调研: "research", 搜索: "research", 资料: "research", search: "research",
  浏览: "browsing", 网页: "browsing", 上网: "browsing", 浏览网页: "browsing", web: "browsing", browse: "browsing",
  社交: "social", 社交媒体: "social", 信息流: "social", 刷信息流: "social", 社区: "social", "social media": "social", feed: "social",
  聊天: "chat", 通讯: "chat", 即时通讯: "chat", 沟通: "chat", 消息: "chat", messaging: "chat", messages: "chat", im: "chat",
  邮件: "email", 邮箱: "email", 电子邮件: "email", mail: "email", "e-mail": "email",
  会议: "meeting", 开会: "meeting", 通话: "meeting", 视频会议: "meeting", meetings: "meeting", call: "meeting", calls: "meeting",
  视频: "video", 观看: "video", 看视频: "video", 直播: "video", 影视: "video", 电影: "video", videos: "video", watching: "video", streaming: "video",
  音乐: "music", 音频: "music", 播客: "music", 听歌: "music", audio: "music", podcast: "music", podcasts: "music",
  游戏: "gaming", 玩游戏: "gaming", game: "gaming", games: "gaming",
  购物: "shopping", 网购: "shopping", 电商: "shopping", shop: "shopping",
  理财: "finance", 金融: "finance", 银行: "finance", 财务: "finance", 记账: "finance", 支付: "finance", banking: "finance", money: "finance",
  出行: "travel", 旅行: "travel", 旅游: "travel", 地图: "travel", 订票: "travel", 导航: "travel", maps: "travel", trip: "travel",
  文件: "files", 文件管理: "files", file: "files", "file management": "files",
  设置: "system", 系统: "system", 系统设置: "system", 安装: "system", 更新: "system", settings: "system", install: "system",
  离开: "idle", 空闲: "idle", 锁屏: "idle", 待机: "idle", 屏保: "idle", 离开电脑: "idle", away: "idle", afk: "idle", "lock screen": "idle",
  其他: "other", 其它: "other", misc: "other",
};

/** 一个类别字符串 → 键；认不出来返回 null */
export function categoryKeyOf(raw: unknown): CategoryKey | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim().toLowerCase();
  if (!t) return null;
  if (CATEGORY_SET.has(t)) return t as CategoryKey;
  return CATEGORY_SYNONYMS[t] ?? CATEGORY_SYNONYMS[raw.trim()] ?? null;
}

/**
 * 类别列表 → 去重后的键（顺序保留，主线在前）。认不出来的落到 other；结果为空时给 ["other"]。
 * repaired = 有值不是键（被换成了近义词的键或 other），或者原本是空的。
 */
export function normalizeCategories(list: unknown): { keys: CategoryKey[]; repaired: boolean } {
  const raw = Array.isArray(list) ? list : [];
  const out: CategoryKey[] = [];
  let repaired = raw.length === 0;
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      repaired = true;
      continue;
    }
    const exact = CATEGORY_SET.has(item.trim()) ? (item.trim() as CategoryKey) : null;
    const key = exact ?? categoryKeyOf(item) ?? "other";
    if (!exact) repaired = true;
    if (!out.includes(key)) out.push(key);
  }
  if (out.length > 1 && out.includes("other")) {
    // 有具体的键时，「其他」只是认不出来的那几个的兜底，不单独占一个标签
    out.splice(out.indexOf("other"), 1);
  }
  return { keys: out.length ? out : ["other"], repaired };
}

export const isCategoryKey = (s: unknown): s is CategoryKey => typeof s === "string" && CATEGORY_SET.has(s);

export function entityTypeOf(raw: unknown): { type: EntityType; repaired: boolean } {
  const t = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (ENTITY_SET.has(t)) return { type: t as EntityType, repaired: false };
  const alias: Record<string, EntityType> = {
    people: "person", user: "person", contact: "person", chat: "group", channel: "group", team: "group",
    email: "message", thread: "message", post: "message", document: "file", doc: "file", note: "file",
    website: "page", web: "page", article: "page", url: "page", video: "media", song: "media", music: "media",
    podcast: "media", stream: "media", repo: "project", repository: "project", workspace: "project",
    item: "product", service: "product", location: "place", destination: "place", lesson: "course",
    assignment: "course", class: "course",
  };
  return { type: alias[t] ?? "other", repaired: true };
}

/** key_actions.type → 词表里的键；老数据 / 模型的近义写法顺手认一下，其余归 other */
export function keyActionTypeOf(raw: unknown): KeyActionType {
  const t = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (KEY_ACTION_SET.has(t)) return t as KeyActionType;
  const alias: Record<string, KeyActionType> = {
    payment: "pay", password: "account_change", permission: "permission_grant", oauth: "oauth_authorize",
    "2fa": "captcha", otp: "captcha", signup: "register", sign_up: "register", signin: "login", sign_in: "login",
    order: "purchase", buy: "purchase", send_file: "upload", uninstall: "delete",
  };
  return alias[t] ?? "other";
}

/* ---------------- v2 的存储结构 ---------------- */

export const RESULT_VERSION = 2 as const;

/** 经过的一步。时间与帧 id 由代码从图片索引里取，模型只写 #序号 */
export type StepV2 = {
  from_frame?: string;
  to_frame?: string;
  start_ms: number;
  end_ms: number;
  label: string;
  detail: string;
  highlight: boolean;
};
export type EntityV2 = { type: EntityType; name: string; note?: string };
export type KeyActionV2 = {
  type: string;
  app: string;
  /** 帧 id（模型写的 #序号已换成真实 id） */
  ref_image?: string;
  ref_ms?: number;
  /** HH:mm:ss（本地时间） */
  ref_time?: string;
  detail: string;
};
export type FrameRefV2 = { frame: string; note?: string };
export type ImageDescriptionV2 = { from_file: string; to_file: string; description: string; keywords?: string[] };

/** 合并事件里保留的一段原始事件（已展平：合并事件再合并时只带它的 originals，不带合并后的正文） */
export type OriginalV2 = {
  id?: number;
  start_ms: number;
  end_ms: number;
  title: string;
  overall_summary: string;
  steps: StepV2[];
  entities: EntityV2[];
  notes: string[];
  key_actions: KeyActionV2[];
  categories: string[];
  frames: FrameRefV2[];
  lang: string;
  v: 1 | 2;
  /** 从老格式转来的原始事件：原文 Markdown（详情里能看到全部要点） */
  legacy_markdown?: string;
};

export type SegmentResultV2 = {
  v: 2;
  /** 生成时的输出语言（BCP-47） */
  lang: string;
  title: string;
  overall_summary: string;
  steps: StepV2[];
  entities: EntityV2[];
  notes: string[];
  key_actions: KeyActionV2[];
  categories: string[];
  frames: FrameRefV2[];
  image_descriptions: ImageDescriptionV2[];
  /** 图片索引里出现的应用显示名（按帧数降序），代码填 */
  apps: string[];
  /** 软修复记录（诊断用，界面不当错误显示） */
  warnings: string[];
  originals?: OriginalV2[];
  merge?: { source: "text" | "fallback" };
  /**
   * 写这段文字时真正发给模型的截图 id（排除网站的图拿掉、抽稀之后的那些；合并 = 两边的并集）。
   * AI 对话据此判断这段文字有没有看过现在被排除的网站的截图（segmentExclusion.ts）。
   * 没有这一项 = 老数据，或者合并时有一边是老数据：不知道看过哪些，按这一段的全部样本算。
   */
  seen_frames?: string[];
};

/* ---------------- 宽容读取 ---------------- */

const isNullish = (s: string | null | undefined) => {
  const t = s?.trim();
  return !t || t.toLowerCase() === "null";
};

export function parseResultJson(json: string | null | undefined): Record<string, unknown> | null {
  if (isNullish(json)) return null;
  try {
    const v = JSON.parse(json!);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const strList = (v: unknown) => arr(v).filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim());
const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const idStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined);

export function readSteps(v: unknown): StepV2[] {
  return arr(v).flatMap((x) => {
    const o = obj(x);
    if (!o) return [];
    const label = str(o.label).trim();
    const detail = str(o.detail).trim();
    if (!label && !detail) return [];
    const start = num(o.start_ms);
    const end = num(o.end_ms);
    return [{
      from_frame: idStr(o.from_frame),
      to_frame: idStr(o.to_frame),
      start_ms: start,
      end_ms: Number.isFinite(end) ? end : start,
      label: label || detail,
      detail: label ? detail : "",
      highlight: o.highlight === true,
    }];
  });
}

export function readEntities(v: unknown): EntityV2[] {
  return arr(v).flatMap((x) => {
    const o = obj(x);
    const name = str(o?.name).trim();
    if (!o || !name) return [];
    return [{ type: entityTypeOf(o.type).type, name, ...(optStr(o.note) ? { note: optStr(o.note) } : {}) }];
  });
}

export function readKeyActions(v: unknown): KeyActionV2[] {
  return arr(v).flatMap((x) => {
    const o = obj(x);
    if (!o) return [];
    const detail = str(o.detail).trim();
    const app = str(o.app).trim();
    if (!detail && !app) return [];
    const ms = num(o.ref_ms);
    return [{
      type: str(o.type).trim() || "other",
      app,
      ...(idStr(o.ref_image) ? { ref_image: idStr(o.ref_image) } : {}),
      ...(Number.isFinite(ms) ? { ref_ms: ms } : {}),
      ...(optStr(o.ref_time) ? { ref_time: optStr(o.ref_time) } : {}),
      detail,
    }];
  });
}

export function readFrames(v: unknown): FrameRefV2[] {
  return arr(v).flatMap((x) => {
    const o = obj(x);
    const frame = idStr(o?.frame);
    if (!o || !frame) return [];
    return [{ frame, ...(optStr(o.note) ? { note: optStr(o.note) } : {}) }];
  });
}

export function readImageDescriptions(v: unknown): ImageDescriptionV2[] {
  return arr(v).flatMap((x) => {
    const o = obj(x);
    const description = str(o?.description).trim();
    const from = idStr(o?.from_file);
    if (!o || !description || !from) return [];
    const keywords = strList(o.keywords);
    return [{ from_file: from, to_file: idStr(o.to_file) ?? from, description, ...(keywords.length ? { keywords } : {}) }];
  });
}

function readOriginal(v: unknown): OriginalV2 | null {
  const o = obj(v);
  if (!o) return null;
  const title = str(o.title).trim();
  const summary = str(o.overall_summary).trim();
  const legacy = optStr(o.legacy_markdown);
  if (!title && !summary && !legacy) return null;
  const id = num(o.id);
  return {
    ...(Number.isFinite(id) ? { id } : {}),
    start_ms: num(o.start_ms),
    end_ms: num(o.end_ms),
    title,
    overall_summary: summary,
    steps: readSteps(o.steps),
    entities: readEntities(o.entities),
    notes: strList(o.notes),
    key_actions: readKeyActions(o.key_actions),
    categories: strList(o.categories),
    frames: readFrames(o.frames),
    lang: str(o.lang) || "zh-Hans",
    v: o.v === 2 ? 2 : 1,
    ...(legacy ? { legacy_markdown: legacy } : {}),
  };
}

/**
 * structured_json → v2 结果；不是 v2（没有 `"v": 2`、解析失败、老三小节格式）返回 null。
 * 读取是宽容的：缺的数组当空，类型不对的字段丢掉，不会因为一处坏数据让整张卡片渲染失败。
 */
export function readV2(json: string | null | undefined | Record<string, unknown>): SegmentResultV2 | null {
  const o = typeof json === "string" || json == null ? parseResultJson(json) : json;
  if (!o || o.v !== RESULT_VERSION) return null;
  const originals = arr(o.originals).map(readOriginal).filter((x): x is OriginalV2 => !!x);
  const merge = obj(o.merge);
  const seen = readSeenFrames(o.seen_frames);
  return {
    v: 2,
    lang: str(o.lang) || "zh-Hans",
    title: str(o.title).trim(),
    overall_summary: str(o.overall_summary).trim(),
    steps: readSteps(o.steps),
    entities: readEntities(o.entities),
    notes: strList(o.notes),
    key_actions: readKeyActions(o.key_actions),
    categories: strList(o.categories),
    frames: readFrames(o.frames),
    image_descriptions: readImageDescriptions(o.image_descriptions),
    apps: strList(o.apps),
    warnings: strList(o.warnings),
    ...(originals.length ? { originals } : {}),
    ...(merge && (merge.source === "text" || merge.source === "fallback") ? { merge: { source: merge.source } } : {}),
    ...(seen ? { seen_frames: seen } : {}),
  };
}

/** seen_frames 原样读：不是数组、或者有一项不是 id，整个当作没有（宁可按全部样本算，也不按一份坏的清单放行） */
function readSeenFrames(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const ids = v.map(idStr);
  return ids.every((id): id is string => id !== undefined && /^\d+$/.test(id)) ? [...new Set(ids as string[])] : null;
}

/** 一条 structured_json 记下的「写这段文字时发给模型的截图 id」；老数据、不是 v2、读不出来时为 null */
export function seenFramesOf(json: string | null | undefined | Record<string, unknown>): number[] | null {
  const o = typeof json === "string" || json == null ? parseResultJson(json) : json;
  if (!o || o.v !== RESULT_VERSION) return null;
  return seenFrameIdsOf(o.seen_frames);
}

/** seen_frames 字段的原始值（数据层 ai_segment_frame_refs 原样给的）→ 帧 id；规则同 readV2，读不出来为 null */
export function seenFrameIdsOf(v: unknown): number[] | null {
  const seen = readSeenFrames(v);
  return seen ? seen.map(Number) : null;
}

/** structured_json 是不是 v2（只看版本号，不做完整读取） */
export function isV2Json(json: string | null | undefined): boolean {
  return parseResultJson(json)?.v === RESULT_VERSION;
}

/* ---------------- 文本拼装 ---------------- */

/** 落库的 output_text：标题一行 + 正文（老读者、助手片段拿到的第一行就是标题） */
export const composeOutputText = (title: string, summary: string) =>
  title && summary ? `${title}\n${summary}` : title || summary;

/** 正文按空行分段（单个换行也当分段：模型很少硬折行） */
export function paragraphsOf(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * 流式预览：标题 + 换行 + 正文（任一可能还没写完）；合并判定取 reason。
 * 三个流式出口（API 归纳、合并、CLI）都走它，卡片第一行当标题、其余当正文显示。
 */
export function previewSegment(partial: unknown): string {
  const o = obj(partial);
  if (!o) return "";
  const title = str(o.title);
  const summary = str(o.overall_summary);
  if (title || summary) return title && summary ? `${title}\n${summary}` : title || summary;
  return str(o.reason);
}

/** 不区分大小写、合并空白的比较键（实体去重、和应用名比较用） */
export const foldKey = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
