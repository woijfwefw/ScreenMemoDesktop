/**
 * 查看器的 OCR 高亮词（纯函数）。
 *
 * 高亮来源有两种：时间线搜索框（整句匹配：库里按整句搜的）和 AI 页（本轮的检索词，常常是几个词用空格 / 逗号隔开）。
 * 所以：整句在这张图的文字里出现过，就只标整句（和时间线搜索的命中一致）；否则把它拆成词，标出现了的那些词。
 */

/** 拆词的分隔符：空白、中英文逗号 / 顿号 / 分号、竖线、斜杠 */
const SPLIT = /[\s,，、;；|/]+/u;
/** 搜索语法的残留：两端引号、前导减号 / 加号、末尾星号 */
const STRIP = /^["'“”‘’「」『』+-]+|["'“”‘’「」『』*]+$/gu;

const clean = (s: string) => s.replace(STRIP, "").trim();
const len = (s: string) => [...s].length;

/** 整句 + 拆开的词：去重（不分大小写），长的在前；拆出不止一个词时丢掉单个字符的词（太容易误标） */
export function highlightTerms(q: string): string[] {
  const phrase = clean(q.replace(/\s+/g, " ").trim());
  if (!phrase) return [];
  const parts = q
    .split(SPLIT)
    .map(clean)
    .filter(Boolean);
  const words = parts.length > 1 ? parts.filter((w) => len(w) > 1) : parts;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of [phrase, ...words]) {
    const k = w.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  return out.sort((a, b) => len(b) - len(a));
}

/**
 * 这张图实际要标的词：terms[0] 往往是整句——整句在任一段文字里出现过就只标整句；
 * 否则标出现过的其余词。没有词出现 → []。
 */
export function termsIn(terms: readonly string[], texts: readonly string[]): string[] {
  if (!terms.length) return [];
  const hay = texts.map((t) => t.toLowerCase());
  const has = (w: string) => {
    const k = w.toLowerCase();
    return hay.some((t) => t.includes(k));
  };
  // 整句 = 最长的那个（highlightTerms 已按长度排好；整句总是最长）
  const [phrase, ...rest] = terms;
  if (has(phrase)) return [phrase];
  return rest.filter(has);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 词 → 一个不区分大小写、带捕获组的正则（长的在前，免得短词把长词切开）；没有词 = null */
export function termsRegex(terms: readonly string[]): RegExp | null {
  const list = [...terms].filter(Boolean).sort((a, b) => len(b) - len(a));
  if (!list.length) return null;
  return new RegExp(`(${list.map(escapeRe).join("|")})`, "giu");
}

/** 一段文字里命中几处（用 termsRegex 的结果） */
export function countHits(text: string, re: RegExp | null): number {
  if (!re || !text) return 0;
  return (text.split(re).length - 1) / 2;
}

/** 一段文字里有没有任何一个词（OCR 命中框按区域判断用） */
export function hasAnyTerm(text: string, terms: readonly string[]): boolean {
  if (!text || !terms.length) return false;
  const k = text.toLowerCase();
  return terms.some((w) => k.includes(w.toLowerCase()));
}
