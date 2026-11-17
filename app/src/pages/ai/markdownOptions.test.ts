/**
 * 回答正文的 remark-rehype 选项（markdownOptions.ts）：GFM 脚注那一节的标题。
 * remark-gfm 总会加一个「Footnotes」二级标题，类名是 Tailwind 的 sr-only；Tailwind 删掉之后没人藏它，
 * 中文回答里冒出一个显眼的英文标题。现在：文字走 t()、挂套件的 .ui-sr（只给读屏）。
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { default: ReactMarkdown } = await import("react-markdown");
const { default: remarkGfm } = await import("remark-gfm");
const { default: remarkMath } = await import("remark-math");
const i18n = await import("../../i18n");
const { answerRehypeOptions } = await import("./markdownOptions");

afterEach(() => {
  i18n.setLangPref("zh");
});

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const MD = "答案见脚注[^1]。\n\n[^1]: 来源说明";
const render = () =>
  renderToStaticMarkup(h(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkMath], remarkRehypeOptions: answerRehypeOptions() }, MD));

describe("GFM 脚注那一节的标题", () => {
  it("只给读屏（.ui-sr），文字是界面语言：中文界面没有英文的 Footnotes", () => {
    const html = render();
    expect(html).toContain('<section data-footnotes="true" class="footnotes"><h2 class="ui-sr" id="footnote-label">脚注</h2>');
    expect(html).not.toContain("Footnotes");
    expect(html).not.toContain("sr-only");
    // 脚注本身照常渲染
    expect(html).toContain("来源说明");
  });

  it("英文界面：Footnotes（同样只给读屏）", () => {
    i18n.setLangPref("en");
    expect(render()).toContain('<h2 class="ui-sr" id="footnote-label">Footnotes</h2>');
  });

  it("没有选项时就是那个外露的英文标题（防止以后有人把选项拿掉）", () => {
    const html = renderToStaticMarkup(h(ReactMarkdown, { remarkPlugins: [remarkGfm] }, MD));
    expect(html).toContain('<h2 class="sr-only" id="footnote-label">Footnotes</h2>');
  });

  it("AnswerMarkdown 把选项传给 ReactMarkdown；.ui-sr 真的藏得住（.aim-md h2 只改外边距 / 字号，不动定位和裁剪）", () => {
    expect(source("./AnswerMarkdown.tsx")).toMatch(/<ReactMarkdown[\s\S]{0,200}remarkRehypeOptions=\{answerRehypeOptions\(\)\}/);
    const kit = source("../../ui/kit.css");
    const sr = /\.ui-sr\s*\{([^}]*)\}/.exec(kit)?.[1] ?? "";
    for (const decl of [/position:\s*absolute/, /width:\s*1px/, /height:\s*1px/, /overflow:\s*hidden/, /clip-path:\s*inset\(50%\)/]) {
      expect(sr).toMatch(decl);
    }
    const answer = source("./answer.css");
    for (const m of answer.matchAll(/([^{}]*\bh2\b[^{}]*)\{([^}]*)\}/g)) {
      expect(m[2], m[1].trim()).not.toMatch(/(?<![\w-])(position|width|height|overflow|clip|clip-path)\s*:/);
    }
  });
});
