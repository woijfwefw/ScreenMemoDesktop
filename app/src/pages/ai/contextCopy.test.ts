/**
 * 「模型上下文」的文案（strings/context.ts）：
 * - ModelContext.tsx / contextView.ts / ChatDetails.tsx 里每个带中文的字符串字面量都是词典的键，切到英文时都有译文、译文里没有中文
 *   （contextView 把键当数据交给组件 tf，所以按字面量查，不只查 t( / tf( 的调用）；
 * - 新词典里每一条的占位符和中文一致；同一个中文键不和别的词典撞出第二种译文（i18n.ts 的约定：一句中文只有一种英文）；
 * - 「参数」核心里译成 "Input"，参数说明另起了「参数：{list}」，不拿「参数」凑。
 */
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>([["sm_lang", "zh"]]);
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});

const i18n = await import("../../i18n");
const { default: CONTEXT_EN } = await import("./strings/context");

afterEach(() => i18n.setLangPref("zh"));

const HAN = /[一-鿿]/;

/** 去掉注释后的全部双引号字符串字面量 */
function literals(path: string): string[] {
  const src = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  return [...src.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1]);
}

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("「模型上下文」的英文", () => {
  it("这几个文件里每个带中文的字符串都是有英文的键", () => {
    i18n.setLangPref("en");
    const keys = new Set<string>();
    for (const file of ["./ModelContext.tsx", "./contextView.ts", "./ChatDetails.tsx"]) {
      for (const text of literals(file)) if (HAN.test(text)) keys.add(text);
    }
    expect(keys.size).toBeGreaterThan(60);
    const missing = [...keys].filter((key) => {
      const en = i18n.t(key);
      return en === key || HAN.test(en);
    });
    expect(missing).toEqual([]);
  });

  it("新词典：占位符和中文一致；没有和别的词典撞出第二种译文", () => {
    for (const [zh, en] of Object.entries(CONTEXT_EN)) expect(placeholders(en), zh).toEqual(placeholders(zh));
    const dir = new URL("./strings/", import.meta.url);
    const others = readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && name !== "context.ts")
      .map((name) => readFileSync(new URL(name, dir), "utf8"));
    others.push(readFileSync(new URL("../../i18n.ts", import.meta.url), "utf8"));
    for (const zh of Object.keys(CONTEXT_EN)) {
      const quoted = JSON.stringify(zh);
      for (const text of others) expect(text.includes(`${quoted}:`), zh).toBe(false);
    }
  });

  it("参数说明用自己的键（核心里「参数」是 Input）", () => {
    i18n.setLangPref("en");
    expect(i18n.t("参数")).toBe("Input");
    expect(i18n.tf("参数：{list}", { list: "query" })).toBe("Parameters: query");
    expect(i18n.t("查看这一轮的模型上下文")).toBe("View model context for this turn");
  });
});
