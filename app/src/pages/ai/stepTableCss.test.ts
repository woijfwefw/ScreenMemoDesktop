/**
 * S05 三线表样式（stepTable.css）和新 token（theme.css）的契约：静态渲染 / miniDom 都不算样式，这里直接查 CSS 文本。
 * - 没有灰底板 / 外框：.stb、.stb-t 不写 background / border；
 * - 只有「显示全部」之后才限高滚动（.stb-wrap.is-scroll：max-height 388 = 表体 360 + 表头 28），表头吸顶；
 * - 悬停预览不挡指针；窄栏靠两条容器查询（520 / 448）；
 * - 焦点规则一律 :focus-visible（focusPolicy.ts 的约定），不写 :focus / :focus-within；
 * - theme.css 浅 / 深两块都有五个新 token，深色行线 .085；高对比下行线加深。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** 读文件并去掉注释，只查真正生效的规则 */
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const css = source("./stepTable.css");
const theme = source("../../theme.css");

type Rule = { at: string | null; selector: string; body: string };

/** 把 CSS 拆成规则（at 规则里的规则带上它的 @ 条件；只拆一层嵌套，够这份样式用） */
function rules(text: string, at: string | null = null): Rule[] {
  const out: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const head = text.slice(i, open).trim();
    let depth = 0;
    let end = open;
    for (let j = open; j < text.length; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}" && --depth === 0) {
        end = j;
        break;
      }
    }
    const body = text.slice(open + 1, end);
    if (head.startsWith("@")) out.push(...rules(body, head));
    else out.push({ at, selector: head, body });
    i = end + 1;
  }
  return out;
}

const all = rules(css);
const top = all.filter((r) => r.at == null);
const selectors = (r: Rule) => r.selector.split(",").map((s) => s.trim());
/** 选择器列表里恰好有这一个选择器的规则（顶层） */
const exact = (sel: string, list = top) => list.filter((r) => selectors(r).includes(sel));
const decl = (body: string, prop: string) => {
  const m = new RegExp(`(?:^|;|\\s)${prop.replace(/[-]/g, "\\-")}\\s*:\\s*([^;]+)`).exec(body);
  return m ? m[1].trim() : null;
};

describe("stepTable.css", () => {
  it(".stb / .stb-t：没有底色、没有外框（三线表，不是灰底板）", () => {
    for (const sel of [".stb", ".stb-t"]) {
      const found = exact(sel);
      expect(found.length, sel).toBeGreaterThan(0);
      for (const r of found) {
        expect(r.body, sel).not.toMatch(/(^|[;\s])background(-color)?\s*:/);
        // border-collapse / border-spacing 是表格布局，不是外框
        expect(r.body, sel).not.toMatch(/(^|[;\s])border(?!-collapse|-spacing)(-[a-z-]+)?\s*:/);
        expect(r.body, sel).not.toMatch(/(^|[;\s])padding\s*:/);
      }
    }
    const root = exact(".stb")[0].body;
    expect(decl(root, "container")).toBe("stb / inline-size");
  });

  it("只有 .stb-wrap.is-scroll 限高 388px 并纵向滚动；.stb-wrap 本身不限高", () => {
    const scroll = exact(".stb-wrap.is-scroll");
    expect(scroll).toHaveLength(1);
    expect(decl(scroll[0].body, "max-height")).toBe("388px");
    expect(decl(scroll[0].body, "overflow-y")).toBe("auto");
    for (const r of exact(".stb-wrap")) {
      expect(decl(r.body, "max-height")).toBeNull();
      expect(r.body).not.toMatch(/overflow(-y)?\s*:\s*(auto|scroll)/);
    }
    const others = all.filter((r) => /max-height\s*:\s*388px/.test(r.body));
    expect(others.map((r) => r.selector)).toEqual([".stb-wrap.is-scroll"]);
  });

  it("表头只在「显示全部」的滚动框里吸顶，吸顶的是整个 thead（一层；每个 th 各自吸顶在 125% 下相邻两格之间漏竖缝）", () => {
    const th = exact(".stb-th")[0].body;
    expect(decl(th, "position")).toBeNull();
    expect(decl(th, "background")).toBe("var(--bg-window)");
    const head = exact(".stb-wrap.is-scroll > .stb-t > thead")[0].body;
    expect(decl(head, "position")).toBe("sticky");
    expect(decl(head, "top")).toBe("0");
  });

  it("悬停预览 pointer-events: none、160×90", () => {
    const pv = exact(".stb-pv")[0].body;
    expect(decl(pv, "pointer-events")).toBe("none");
    expect(decl(pv, "width")).toBe("160px");
    expect(decl(pv, "height")).toBe("90px");
  });

  it("两条容器查询：≤520px 藏三级列，≤448px 变卡片", () => {
    expect(css).toContain("@container stb (max-width: 520px)");
    expect(css).toContain("@container stb (max-width: 448px)");
    const narrow = all.filter((r) => r.at === "@container stb (max-width: 520px)");
    expect(narrow.some((r) => selectors(r).includes(".stb .pri-t") && decl(r.body, "display") === "none")).toBe(true);
    expect(narrow.some((r) => r.selector.includes("col.k-dur") && /width:\s*64px\s*!important/.test(r.body))).toBe(true);
    const card = all.filter((r) => r.at === "@container stb (max-width: 448px)");
    expect(card.some((r) => selectors(r).includes(".stb-row > .stb-td") && decl(r.body, "display") === "contents")).toBe(true);
    expect(card.some((r) => r.selector.includes(".stb-row > .stb-td::before") && /content:\s*attr\(data-label\)/.test(r.body))).toBe(true);
    expect(card.some((r) => selectors(r).includes(".stb-sortalt") && decl(r.body, "display") === "inline-flex")).toBe(true);
    expect(card.some((r) => r.selector.includes(".stb-dd.is-ditto") && decl(r.body, "display") === "none")).toBe(true);
    // 默认（宽栏）不画卡片模式的排序下拉
    expect(decl(exact(".stb-sortalt")[0].body, "display")).toBe("none");
  });

  it("压过 kit.css 的规则至少多一个类（kit.css 晚于页面 CSS 加载：同等特异性时 kit 赢）", () => {
    const card = all.filter((r) => r.at === "@container stb (max-width: 448px)");
    // 卡片模式的排序按钮：.ui-select-trigger[data-size="sm"] 是 (0,2,0)，这里要三个类
    const trigger = card.find((r) => selectors(r).some((sel) => sel.endsWith(".ui-select-trigger")) && /height:\s*24px/.test(r.body));
    expect(trigger).toBeTruthy();
    for (const sel of selectors(trigger!)) expect((sel.match(/\.[\w-]+/g) ?? []).length, sel).toBeGreaterThanOrEqual(3);
    // 复制按钮的负外边距：.ui-iconbtn { margin: 0 } 是 (0,1,0)，这里要两个类
    const copy = top.find((r) => selectors(r).some((sel) => sel.endsWith(".stb-copy")) && /margin-inline-end:\s*-4px/.test(r.body));
    expect(copy).toBeTruthy();
    for (const sel of selectors(copy!)) expect((sel.match(/\.[\w-]+/g) ?? []).length, sel).toBeGreaterThanOrEqual(2);
  });

  it("「显示全部」的滚动框左右都给行的焦点环 / 底色留位置（左右各伸出 6–7px，滚动框会裁掉 padding 盒以外）", () => {
    const body = exact(".stb-wrap.is-scroll")[0].body;
    const pad = decl(body, "padding-inline")!.split(/\s+/);
    const margin = decl(body, "margin-inline")!.split(/\s+/);
    expect(parseInt(pad[0], 10)).toBeGreaterThanOrEqual(7);
    expect(parseInt(margin[0], 10)).toBe(-parseInt(pad[0], 10));
    expect(parseInt(pad[1], 10)).toBe(12);
  });

  it("caption 的开关在省略号文字外面、不收缩；表上方那一行放不下时时间段省略、卡片里折行（不压到分段切换下面）", () => {
    expect(decl(exact(".stb-cap-tg")[0].body, "flex")).toBe("none");
    expect(decl(exact(".stb-top-l")[0].body, "overflow")).toBe("hidden");
    const span = exact(".stb-top-l > .stb-lift-m.is-span")[0].body;
    expect(decl(span, "text-overflow")).toBe("ellipsis");
    expect(decl(span, "min-width")).toBe("0");
    const card = all.filter((r) => r.at === "@container stb (max-width: 448px)");
    expect(card.some((r) => selectors(r).includes(".stb-top") && decl(r.body, "flex-wrap") === "wrap")).toBe(true);
  });

  it("焦点规则一律 :focus-visible：没有裸 :focus、:focus-within", () => {
    const focusSelectors = all.flatMap(selectors).filter((s) => s.includes(":focus"));
    expect(focusSelectors.length).toBeGreaterThan(0);
    for (const s of focusSelectors) expect(s.replace(/:focus-visible/g, ""), s).not.toContain(":focus");
    expect(css).toMatch(/\.stb-row:focus-visible/);
  });

  it("ditto 的日期在表格里留位置（visibility: hidden）", () => {
    expect(decl(exact(".stb-dd.is-ditto")[0].body, "visibility")).toBe("hidden");
  });

  it("颜色都走 token：命中词 --mark-bg、行线 --a-stline、底轨 --a-trk、图标描边 --icon-ring、应用色 --app-op", () => {
    expect(css).toContain("var(--mark-bg)");
    expect(css).toContain("var(--a-stline)");
    expect(css).toContain("var(--a-trk)");
    expect(css).toContain("var(--icon-ring)");
    expect(css).toContain("var(--app-op)");
  });
});

describe("theme.css：S05 新 token", () => {
  /** :root（浅色）/ :root[data-theme="dark"] 那一块 primitive 的内容 */
  const block = (head: string) => {
    const at = theme.indexOf(head);
    expect(at, head).toBeGreaterThanOrEqual(0);
    const open = theme.indexOf("{", at);
    return theme.slice(open + 1, theme.indexOf("}", open));
  };
  const light = block(':root,\n:root[data-theme="light"]'.replace(/\n/g, theme.includes(':root,\r\n:root[data-theme="light"]') ? "\r\n" : "\n"));
  const dark = block(':root[data-theme="dark"] {');
  const value = (body: string, name: string) => decl(body, name);

  it("浅 / 深两块都有五个新 token", () => {
    for (const name of ["--a-stline", "--a-trk", "--icon-ring", "--app-op", "--mark-bg"]) {
      expect(value(light, name), `浅色 ${name}`).not.toBeNull();
      expect(value(dark, name), `深色 ${name}`).not.toBeNull();
    }
  });

  it("取值：行线浅 .06 / 深 .085；底轨 .06 / .09；图标描边透明 / 白 10%；应用色 1 / .7；命中词琥珀 .38 / .30", () => {
    expect(value(light, "--a-stline")).toBe(".06");
    expect(value(dark, "--a-stline")).toBe(".085");
    expect(value(light, "--a-trk")).toBe(".06");
    expect(value(dark, "--a-trk")).toBe(".09");
    expect(value(light, "--icon-ring")).toBe("transparent");
    expect(value(dark, "--icon-ring")).toBe("rgb(255 255 255 / .10)");
    expect(value(light, "--app-op")).toBe("1");
    expect(value(dark, "--app-op")).toBe(".7");
    expect(value(light, "--mark-bg")).toBe("rgb(255 200 0 / .38)");
    expect(value(dark, "--mark-bg")).toBe("rgb(255 200 0 / .30)");
  });

  it("高对比（prefers-contrast: more）下行线加深到 .28", () => {
    const hc = rules(theme).filter((r) => r.at === "@media (prefers-contrast: more)");
    expect(hc.some((r) => decl(r.body, "--a-stline") === ".28")).toBe(true);
  });
});
