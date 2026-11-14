/**
 * 动态归纳 / 合并的输出语言：跟随用户在应用里选的界面语言（设置 → 语言），
 * 不跟截图里的语言，也不写死中文。ScreenMemo 的用户来自世界各地。
 *
 * - 中文界面 → 中文提示词框架 + 中文示例，输出「简体中文」；
 * - 英文界面 → 英文框架 + 英文示例，输出 English；
 * - 以后界面加了别的语言（ja / ko / es …）：用英文框架，按名字要求模型用那种语言写（「日本語 (Japanese)」），
 *   不需要改别的代码。
 * 存进 structured_json.lang 的是 tag：用户后来切换界面语言，老卡片不会被改写，详情里只提示「以 … 生成」。
 */

export type OutputLanguage = {
  /** BCP-47，存为 structured_json.lang */
  tag: string;
  /** 用它自己的文字写的名字，放进提示词 */
  native: string;
  /** 英文名，顺带写上，任何模型都认得 */
  english: string;
  /** 用哪一套提示词框架与示例 */
  frame: "zh" | "en";
};

const KNOWN: Record<string, OutputLanguage> = {
  zh: { tag: "zh-Hans", native: "简体中文", english: "Simplified Chinese", frame: "zh" },
  "zh-hans": { tag: "zh-Hans", native: "简体中文", english: "Simplified Chinese", frame: "zh" },
  "zh-cn": { tag: "zh-Hans", native: "简体中文", english: "Simplified Chinese", frame: "zh" },
  "zh-hant": { tag: "zh-Hant", native: "繁體中文", english: "Traditional Chinese", frame: "zh" },
  "zh-tw": { tag: "zh-Hant", native: "繁體中文", english: "Traditional Chinese", frame: "zh" },
  "zh-hk": { tag: "zh-Hant", native: "繁體中文", english: "Traditional Chinese", frame: "zh" },
  en: { tag: "en", native: "English", english: "English", frame: "en" },
};

/* ---------------- 界面语言从哪里来 ---------------- */

/**
 * 真正的来源是 src/i18n.ts 的 currentLang()。这里**懒加载**它，而不是静态 import：
 * i18n 在模块加载时就读 localStorage，纯函数模块（提示词拼装、测试）一静态引用它就会在没有 localStorage 的
 * 环境里直接崩。应用里 i18n 一启动就加载了，这里的动态 import 拿到的是同一个模块实例。
 */
let source: (() => string) | null = null;
let loading: Promise<void> | null = null;

function loadSource(): Promise<void> {
  if (!loading) {
    loading = import("../i18n").then(
      (m) => {
        source = m.currentLang;
      },
      () => {
        /* 没有 i18n（测试 / 非浏览器环境）：按同样的规则自己读 */
      },
    );
  }
  return loading;
}
void loadSource();

/** 与 i18n.ts 同一套规则的兜底：sm_lang 显式选了就用，否则跟随系统语言（zh* → zh，其余 → en） */
function fallbackUiLang(): string {
  try {
    const v = globalThis.localStorage?.getItem("sm_lang");
    if (v === "zh" || v === "en") return v;
  } catch {
    /* 无痕 / 禁用存储 */
  }
  try {
    return globalThis.navigator?.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    return "en";
  }
}

/** 当前界面语言（"auto" 已解析）；i18n 还没加载完时按同样的规则读 */
export function currentUiLang(): string {
  if (source) {
    try {
      return source();
    } catch {
      /* 落到兜底 */
    }
  }
  return fallbackUiLang();
}

/* ---------------- 语言 → 提示词用的描述 ---------------- */

/**
 * 默认的输出语言 tag：界面语言；界面是中文、但语言设置是「跟随系统」且系统是繁体（台湾 / 香港 / 澳门）时用繁体中文
 * ——界面只有简体，归纳不必跟着简体走。手动选了中文就是简体。
 */
function defaultOutputTag(): string {
  const ui = currentUiLang();
  if (ui !== "zh") return ui;
  try {
    if (globalThis.localStorage?.getItem("sm_lang") === "zh") return ui;
  } catch {
    /* 无痕 / 禁用存储：按跟随系统处理 */
  }
  try {
    const nav = globalThis.navigator?.language ?? "";
    if (/^zh-(?:tw|hk|mo|hant)\b/i.test(nav)) return "zh-hant";
  } catch {
    /* 没有 navigator */
  }
  return ui;
}

/** 输出语言。默认跟随当前界面语言（见 defaultOutputTag） */
export function outputLanguage(ui: string = defaultOutputTag()): OutputLanguage {
  const key = (ui || "").trim();
  const hit = KNOWN[key.toLowerCase()];
  if (hit) return hit;
  // 以后的界面语言：用它自己的文字和英文各说一遍名字，配英文框架与示例
  let native = key || "en";
  let english = native;
  try {
    native = new Intl.DisplayNames([key], { type: "language" }).of(key) ?? native;
    english = new Intl.DisplayNames(["en"], { type: "language" }).of(key) ?? english;
  } catch {
    /* 不认识的 tag：保留原样 */
  }
  return { tag: key || "en", native, english, frame: "en" };
}

/** 确保读到了 i18n 的真实设置再取输出语言（归纳 / 合并开跑前调用一次） */
export async function resolveOutputLanguage(): Promise<OutputLanguage> {
  await loadSource();
  return outputLanguage();
}

/** 「简体中文」·「English」·「日本語 (Japanese)」 */
export const languageLabel = (l: OutputLanguage) =>
  l.native === l.english || l.frame === "zh" ? l.native : `${l.native} (${l.english})`;

/** 存下来的 lang 和当前输出语言是不是同一种（只比主语言 + 简繁） */
export function sameOutputLanguage(tag: string | null | undefined, l: OutputLanguage = outputLanguage()): boolean {
  if (!tag) return true;
  return outputLanguage(tag).tag.toLowerCase() === l.tag.toLowerCase();
}

/** 期望输出里大量出现汉字 / 假名 / 谚文的语言（中日韩）；其余语言的输出里不该有它们 */
export const isCjkLanguage = (tag: string) => /^(zh|ja|ko)\b/i.test(tag);
