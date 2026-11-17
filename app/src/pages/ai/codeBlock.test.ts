/**
 * M4 正文里两块自己的组件（node 环境，renderToStaticMarkup）：
 * - CodeBlock：围栏语言 → 着色语言的映射；卡头（文件名 / 语言、复制按钮的名字走 t()）、行号对读屏隐藏、没有英文的 Writing / Ready；
 * - FilePart：data-slot 约定（隐私遮挡靠 file-name）、「未命名文件」兜底、下载链接只给安全地址。
 * 着色要等 effect 里异步载入 shiki，静态渲染只看得到纯文本那一版（缓存里已有的除外）；流式时沿用上一版着色的规则单独测（tokensForCode）。
 */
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
const i18n = await import("../../i18n");
const { highlightCode, toCodeLanguage, tokensForCode } = await import("./codeHighlight");
const { CodeBlock } = await import("./CodeBlock");
const { FilePart, fileDownloadHref, formatFileSize, getBase64Size } = await import("./FilePart");

afterEach(() => {
  i18n.setLangPref("zh");
});

describe("toCodeLanguage", () => {
  it("常见别名归到装了语法的几种，其余按纯文本", () => {
    const cases: Array<[string, string]> = [
      ["json", "json"],
      ["JSONC", "json"],
      ["diff", "diff"],
      ["patch", "diff"],
      ["sh", "bash"],
      ["Shell", "bash"],
      ["zsh", "bash"],
      ["jsx", "tsx"],
      ["tsx", "tsx"],
      ["ts", "typescript"],
      ["javascript", "typescript"],
      ["py", "text"],
      ["chart-v1", "text"],
      ["", "text"],
    ];
    for (const [hint, lang] of cases) expect(toCodeLanguage(hint), hint).toBe(lang);
  });
});

describe("流式输出时沿用上一版着色（tokensForCode）", () => {
  const row = (text: string) => [{ content: text, offset: 0, light: "#000", dark: "#fff" }];
  const joined = (lines: ReturnType<typeof tokensForCode>) => (lines ?? []).map((line) => line.map((token) => token.content).join(""));

  it("同一版原样用；语言变了、不是前缀、纯文本都不沿用", () => {
    const prev = { code: "a\nb", language: "typescript" as const, lines: [row("a"), row("b")] };
    expect(tokensForCode(prev, "a\nb", "typescript")).toBe(prev.lines);
    expect(tokensForCode(prev, "a\nb", "tsx")).toBeNull();
    expect(tokensForCode(prev, "x\nb", "typescript")).toBeNull();
    expect(tokensForCode(prev, "a\nb", "text")).toBeNull();
    expect(tokensForCode(null, "a\nb", "typescript")).toBeNull();
  });

  it("代码在变长：只沿用完整行，正在续写的那一行不用旧的半截（否则已经到了的字被吃掉）", () => {
    const prev = { code: "const a = 1;\nexport const b = fo", language: "typescript" as const, lines: [row("const a = 1;"), row("export const b = fo")] };
    const code = "const a = 1;\nexport const b = foo(a";
    const lines = tokensForCode(prev, code, "typescript");
    expect(joined(lines)).toEqual(["const a = 1;"]);
    // CodeBlock：有着色行的行用片段，没有的用原文 —— 每一行显示出来的字都和当前代码一致
    const shown = code.split("\n").map((line, i) => (lines?.[i] ? lines[i].map((t) => t.content).join("") : line));
    expect(shown).toEqual(code.split("\n"));
  });

  it("真的着色（shiki）：沿用下来的每一行都和当前代码的同一行逐字相同", async () => {
    const steps = ["const a = 1;\nexport const b = fo", "const a = 1;\nexport const b = foo(a", "const a = 1;\nexport const b = foo(a);\n", "const a = 1;\nexport const b = foo(a);\nb;"];
    for (let i = 0; i + 1 < steps.length; i++) {
      const prefix = steps[i];
      const lines = await highlightCode(prefix, "typescript");
      expect(lines, prefix).not.toBeNull();
      const code = steps[i + 1];
      const reused = tokensForCode({ code: prefix, language: "typescript", lines: lines! }, code, "typescript");
      const actual = code.split("\n");
      joined(reused).forEach((text, index) => expect(text, `${JSON.stringify(code)} 第 ${index + 1} 行`).toBe(actual[index]));
    }
  });
});

describe("CodeBlock", () => {
  const render = (props: Parameters<typeof CodeBlock>[0]) => renderToStaticMarkup(h(CodeBlock, props));

  it("卡头显示文件名；复制按钮的名字是「复制代码」，不写 title；没有 Writing / Ready", () => {
    const html = render({ code: "const a = 1;\nconst b = 2;", language: "typescript", filename: "ts" });
    expect(html).toContain('<span class="aim-code-name">ts</span>');
    expect(html).toMatch(/<button[^>]*class="ui-iconbtn aim-code-copy"[^>]*aria-label="复制代码"/);
    expect(html).not.toMatch(/<button[^>]*\stitle=/);
    expect(html).not.toMatch(/Writing|Ready|Copy code/);
    // 复制完成的播报位置一直在（空的），读屏才收得到后来填进去的「已复制」
    expect(html).toContain('<span class="ui-sr" role="status"></span>');
  });

  it("没给文件名时显示着色语言；纯文本不显示语言", () => {
    expect(render({ code: "{}", language: "json" })).toContain('<span class="aim-code-name">json</span>');
    expect(render({ code: "plain", language: "text" })).not.toContain("aim-code-name");
  });

  it("每行一个行号，行号对读屏隐藏；代码原样（转义）", () => {
    const html = render({ code: "a < b\n\nc", language: "text" });
    const numbers = [...html.matchAll(/<span class="aim-code-ln" aria-hidden="true">(\d+)<\/span>/g)].map((m) => m[1]);
    expect(numbers).toEqual(["1", "2", "3"]);
    expect(html).toContain('<span class="aim-code-tx">a &lt; b</span>');
  });

  it("maxHeight 写在代码区上；wrap 打 data-wrap", () => {
    const html = render({ code: "x", maxHeight: 320, wrap: true });
    expect(html).toContain('<div class="aim-code" data-wrap="true">');
    expect(html).toContain('class="aim-code-scroll" style="max-height:320px"');
    expect(render({ code: "x" })).toContain('<div class="aim-code">');
  });

  it("英文界面：复制按钮是 Copy code", () => {
    i18n.setLangPref("en");
    expect(render({ code: "x" })).toMatch(/aria-label="Copy code"/);
  });
});

describe("FilePart", () => {
  const render = (props: Record<string, unknown>) =>
    renderToStaticMarkup(h(FilePart as any, { type: "file", status: { type: "complete" }, mimeType: "application/pdf", ...props }));

  it("文件条的 data-slot 都在；文件名挂 file-name（隐私遮挡）", () => {
    const html = render({ filename: "报告.pdf", data: "data:application/pdf;base64,QUJD" });
    for (const slot of ["file-root", "file-icon", "file-name", "file-size", "file-download"]) {
      expect(html, slot).toContain(`data-slot="${slot}"`);
    }
    expect(html).toMatch(/data-slot="file-name"[^>]*>报告\.pdf</);
    expect(html).toContain(">3 B<");
    expect(html).toMatch(/<a [^>]*href="data:application\/pdf;base64,QUJD"[^>]*download="报告\.pdf"[^>]*aria-label="下载"/);
  });

  it("没有文件名时显示「未命名文件」（英文界面 Unnamed file）", () => {
    expect(render({ data: "QUJD" })).toMatch(/data-slot="file-name"[^>]*>未命名文件</);
    i18n.setLangPref("en");
    expect(render({ data: "QUJD" })).toMatch(/data-slot="file-name"[^>]*>Unnamed file</);
  });

  it("下载链接只给 data: / blob: / http(s):；按 id 引用、别的协议都不给", () => {
    expect(fileDownloadHref("QUJD", "text/plain")).toBe("data:text/plain;base64,QUJD");
    expect(fileDownloadHref("https://example.com/a.png", "image/png")).toBe("https://example.com/a.png");
    expect(fileDownloadHref("blob:abc", "image/png", "url")).toBe("blob:abc");
    expect(fileDownloadHref("file-123", "image/png", "id")).toBeNull();
    expect(fileDownloadHref("javascript:alert(1)", "text/html", "url")).toBeNull();
    expect(fileDownloadHref("file:///etc/passwd", "text/plain", "url")).toBeNull();
    expect(render({ data: "file-123", sourceType: "id" })).not.toContain("file-download");
    // 外链在新窗口打开，不带 opener
    expect(render({ data: "https://example.com/a.pdf" })).toMatch(/target="_blank" rel="noopener noreferrer"/);
  });

  it("大小：base64 按解码后的字节算", () => {
    expect(getBase64Size("QUJD")).toBe(3);
    expect(getBase64Size("data:text/plain;base64,QUI=")).toBe(2);
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
