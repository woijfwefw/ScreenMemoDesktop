/**
 * 套件样式（ui/kit.css）和页面对套件控件的覆盖（ui.css）的契约：静态渲染 / miniDom 都不算样式，这里直接查 CSS。
 * 每一条都对着运行时量出来的回归：
 * - 开关「开」时焦点环画在实心强调色轨道上（描边同色、光晕 13%），几乎看不见；高对比模式下 Highlight 环叠在 Highlight 轨道里；
 * - 默认对话框面板没有内边距，直角的 .ui-dlg-body 盖住 12px 圆角；
 * - 高对比模式下禁用的下拉选项和可用的一样，转圈成了不动的整圈；
 * - 历史压缩的数字框被旧的下划线规则盖成无边框直角（还叠着套件的光晕）；
 * - MCP 编辑器里「传输」下拉比同一表单的输入框矮一截、字号不同。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 读文件并去掉注释，只查真正生效的规则。
 * 换行统一成 \n：Windows 上 core.autocrlf=true 检出的是 CRLF，下面按 "\n" 拼的选择器（多行选择器列表）否则对不上。
 */
const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/\r\n?/g, "\n")
    .replace(/\/\*[\s\S]*?\*\//g, "");
const kit = source("./kit.css");
const ui = source("../ui.css");
const theme = source("../theme.css");

/** 某个 @media 块的内容（按花括号配对） */
function media(css: string, query: string): string {
  const at = css.indexOf(`@media ${query}`);
  expect(at, `没有 @media ${query}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  throw new Error("花括号不配对");
}

/** 去掉所有 @media 块之后的顶层 CSS */
function topLevel(css: string): string {
  let out = css;
  for (let at = out.indexOf("@media"); at >= 0; at = out.indexOf("@media")) {
    const open = out.indexOf("{", at);
    let depth = 0;
    let end = open;
    for (let i = open; i < out.length; i++) {
      if (out[i] === "{") depth++;
      else if (out[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    out = out.slice(0, at) + out.slice(end + 1);
  }
  return out;
}

/** 选择器完全相同的规则的声明（多条拼起来）；没有返回空串 */
function decls(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]).join(";");
}
function rule(css: string, selector: string, where: string): string {
  const found = decls(css, selector);
  expect(found, `${where} 里没有 ${selector}`).not.toBe("");
  return found;
}
const prop = (block: string, name: string) => new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;]+)`).exec(block)?.[1]?.trim();

describe("开关的焦点环（kit.css）", () => {
  it("画在轨道外面：outline 用 --ring、正的 outline-offset；不再只改描边 / 贴边光晕", () => {
    const fv = rule(topLevel(kit), ".ui-switch:focus-visible", "kit.css");
    expect(prop(fv, "outline")).toMatch(/var\(--ring-w\)\s+solid\s+var\(--ring\)/);
    const offset = prop(fv, "outline-offset") ?? "";
    expect(parseFloat(offset), "outline-offset").toBeGreaterThanOrEqual(2);
    expect(fv).not.toMatch(/outline\s*:\s*none/);
    expect(fv).not.toMatch(/border-color/);
    expect(fv).not.toMatch(/box-shadow/);
  });

  it("高对比模式：theme.css 的系统色环只在颜色 / 粗细上带 !important，offset 由 kit.css（后加载、同优先级）的正值说了算", () => {
    const fc = media(theme, "(forced-colors: active)");
    const forced = /:is\(button[^{]*\):focus-visible\s*\{([^}]*)\}/.exec(fc)?.[1] ?? "";
    expect(forced).toMatch(/outline:\s*2px solid Highlight !important/);
    expect(prop(forced, "outline-offset")).not.toMatch(/!important/);
    // kit.css 在 theme.css 之后加载
    const main = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
    expect(main.indexOf('"./theme.css"')).toBeLessThan(main.indexOf('"./ui/kit.css"'));
    // 高对比块里也不能把开关的 offset 改回负的
    expect(decls(media(kit, "(forced-colors: active)"), ".ui-switch:focus-visible")).not.toMatch(/outline-offset:\s*-/);
  });
});

describe("对话框面板（kit.css）", () => {
  it("默认面板留内边距（≥ 0.3 × 12px 圆角），直角的 .ui-dlg-body 碰不到圆角；看大图的透明面板不留", () => {
    const panel = rule(topLevel(kit), ".ui-dlg-panel", "kit.css");
    expect(prop(panel, "border-radius")).toBe("var(--r-4)");
    expect(prop(panel, "padding")).toBe("var(--sp-1)");
    expect(prop(theme, "--sp-1")).toBe("4px");
    expect(prop(rule(topLevel(kit), ".ui-lightbox-panel", "kit.css"), "padding")).toBe("0");
    // 直角实色块（ClearType）保持不变
    expect(prop(rule(topLevel(kit), ".ui-dlg-body", "kit.css"), "background-color")).toBe("inherit");
  });
});

describe("Windows 高对比（kit.css 的 forced-colors 块）", () => {
  const fc = () => media(kit, "(forced-colors: active)");

  it("禁用的下拉选项换成 GrayText（强制配色会把 --text-faint 抹成和可用项一样）", () => {
    expect(prop(rule(fc(), '.ui-select-opt[aria-disabled="true"]', "forced-colors 块"), "color")).toBe("GrayText");
  });

  it("转圈自己指定系统色：底圈和弧不同色，看得出弧和转动", () => {
    const spin = rule(fc(), ".ui-spin", "forced-colors 块");
    expect(prop(spin, "forced-color-adjust")).toBe("none");
    const ring = prop(spin, "border-color");
    const arc = prop(spin, "border-top-color");
    // !important：页面里跟着文字色走的覆盖（动态页的转圈）优先级更高，高对比下也得让位给系统色
    expect(ring).toBe("GrayText !important");
    expect(arc).toBe("CanvasText !important");
  });
});

describe("页面对套件控件的覆盖（ui.css）", () => {
  it("存储页「单张目标体积」的数字框用套件的描边框：页面样式不盖掉 .ui-field-input 的边框 / 圆角 / 聚焦态（旧的历史维护规则已删）", () => {
    const top = topLevel(ui);
    expect(top).not.toContain(".history-size-field");
    // 存储页刻度卡（pages/storage/ruler.css）里所有命中 .ui-field-input 的规则（声明块里不含花括号：@media 里的规则也单独匹配到）
    const ruler = source("../pages/storage/ruler.css");
    const blocks = [...ruler.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => sel.includes("ui-field-input"));
    expect(blocks.length, "ruler.css 里应有 .ui-field-input 的规则").toBeGreaterThan(0);
    for (const [, sel, body] of blocks) {
      for (const p of ["border", "border-bottom", "border-radius", "box-shadow", "outline", "background"]) {
        expect(new RegExp(`(^|;)\\s*${p}\\s*:`).test(body), `${sel.trim()} 不该改 ${p}`).toBe(false);
      }
    }
  });

  it("MCP 编辑器里的「传输」下拉和同一表单的输入框上下内边距、字号、行高相同，高度随内容（不是套件默认的 32px）", () => {
    const top = topLevel(ui);
    const input = rule(top, ".ai-integration-editor input,\n.ai-integration-editor textarea", "ui.css");
    const trigger = rule(top, ".ai-integration-editor .ui-select-trigger", "ui.css");
    expect(prop(input, "padding")).toBe("8px 10px");
    expect(prop(trigger, "padding-block")).toBe("8px");
    expect(prop(trigger, "font-size")).toBe(prop(input, "font-size"));
    expect(prop(trigger, "height")).toBe("auto");
    expect(prop(trigger, "line-height")).toBe("inherit");
  });
});
