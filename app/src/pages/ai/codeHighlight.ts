/**
 * 回答代码块的语法着色（shiki 细粒度用法：core + JS 正则引擎，语法和主题按需动态加载）。
 *
 * - 只装几种常用语言，其余一律当纯文本（toCodeLanguage）；不引 shiki 的全量入口
 *   （那会把几百份语法各打一个 chunk），也不要 oniguruma 的 wasm。
 * - 一次着色出亮 / 暗两套颜色（GitHub 高对比主题），CSS 按 :root[data-theme] 选用，切主题不用重新着色。
 * - 结果按「语言 + 全文」缓存，有上限（流式输出时每个半截都是新 key，不设上限会一直涨）。
 * - 着色器载入失败就一直显示纯文本，不抛错。
 */
import { useEffect, useState } from "react";
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export type CodeLanguage = "bash" | "diff" | "json" | "text" | "tsx" | "typescript";

/** 一个着色片段：offset 是它在全文里的位置（同一行里唯一，用作 key） */
export type CodeToken = { content: string; offset: number; light?: string; dark?: string };
export type CodeTokenLines = CodeToken[][];

/** Markdown 围栏的语言标记 → 着色语言；认不出的按纯文本 */
export function toCodeLanguage(hint: string): CodeLanguage {
  const key = hint.trim().toLowerCase();
  if (key === "json" || key === "jsonc") return "json";
  if (key === "diff" || key === "patch") return "diff";
  if (key === "bash" || key === "sh" || key === "shell" || key === "zsh") return "bash";
  if (key === "tsx" || key === "jsx") return "tsx";
  if (key === "ts" || key === "typescript" || key === "js" || key === "javascript") return "typescript";
  return "text";
}

const LIGHT_THEME = "github-light-high-contrast";
const DARK_THEME = "github-dark-high-contrast";
const CACHE_MAX = 200;

let highlighter: Promise<HighlighterCore> | null = null;
const cache = new Map<string, CodeTokenLines>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    themes: [import("shiki/themes/github-light-high-contrast.mjs"), import("shiki/themes/github-dark-high-contrast.mjs")],
    langs: [
      import("shiki/langs/bash.mjs"),
      import("shiki/langs/diff.mjs"),
      import("shiki/langs/json.mjs"),
      import("shiki/langs/tsx.mjs"),
      import("shiki/langs/typescript.mjs"),
    ],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
}

const cacheKey = (code: string, language: CodeLanguage) => `${language}\u0000${code}`;

function remember(key: string, lines: CodeTokenLines) {
  cache.delete(key);
  cache.set(key, lines);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 着色一段代码（纯文本不着色，直接返回 null） */
export async function highlightCode(code: string, language: CodeLanguage): Promise<CodeTokenLines | null> {
  if (language === "text") return null;
  const key = cacheKey(code, language);
  const hit = cache.get(key);
  if (hit) return hit;
  const shiki = await getHighlighter();
  const lines = shiki
    .codeToTokensWithThemes(code, { lang: language, themes: { light: LIGHT_THEME, dark: DARK_THEME } })
    .map((line) =>
      line.map((token) => ({
        content: token.content,
        offset: token.offset,
        light: token.variants.light?.color,
        dark: token.variants.dark?.color,
      })),
    );
  remember(key, lines);
  return lines;
}

/** 某一版代码的着色结果 */
export type CodeTokenResult = { code: string; language: CodeLanguage; lines: CodeTokenLines };

/**
 * 拿着色结果对当前代码：同一版原样用；当前代码以那一版开头（流式输出在变长）时，只沿用那一版的「完整行」——
 * 它的最后一行可能正在被续写（「export const b = fo」→「… = foo(a」），沿用的话这一行会显示成旧的半截、
 * 把已经到了的字吃掉。去掉这一行，它和之后新增的行都先按纯文本显示（CodeBlock 对没有着色行的行用原文）。
 * 前面那些行逐字节相同（旧代码是新代码的前缀），不用再比对内容（也不受 CRLF 影响：着色行里不带 \r）。
 */
export function tokensForCode(result: CodeTokenResult | null, code: string, language: CodeLanguage): CodeTokenLines | null {
  if (language === "text" || !result || result.language !== language) return null;
  if (result.code === code) return result.lines;
  if (code.startsWith(result.code)) return result.lines.slice(0, -1);
  return null;
}

/**
 * 组件里用：拿到着色结果前返回 null（先显示纯文本）。
 * 流式输出时代码一直在变长：新的结果出来之前，沿用上一版着色的完整行（见 tokensForCode）。
 */
export function useCodeTokens(code: string, language: CodeLanguage): CodeTokenLines | null {
  const key = cacheKey(code, language);
  const [result, setResult] = useState<CodeTokenResult | null>(() => {
    const hit = cache.get(key);
    return hit ? { code, language, lines: hit } : null;
  });

  useEffect(() => {
    if (language === "text") return;
    let cancelled = false;
    highlightCode(code, language).then(
      (lines) => {
        if (!cancelled && lines) setResult({ code, language, lines });
      },
      () => {
        /* 着色器载入失败：保持纯文本 */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [code, key, language]);

  return tokensForCode(result, code, language);
}
