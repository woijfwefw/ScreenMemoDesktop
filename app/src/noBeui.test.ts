/**
 * 守卫：原先整套搬进 src 的第三方组件库（连同 Tailwind）已经删掉，界面控件一律走自有套件（src/ui）。
 *  1. src/components、src/lib、src/hooks 三个目录和那份接入样式表都不存在（src/hooks.ts 是我们自己的模块，不算）；
 *  2. src 下的 ts / tsx / css，以及 index.html、tsconfig.json、tsconfig.node.json、vite.config.ts 里，
 *     不出现被删掉的包名、路径别名、组件库的名字（组件库名字不分大小写，注释也算）；
 *  3. CSS 里没有 Tailwind 的 at-rule（级联层、theme、apply……），全应用的 CSS 都不分层；
 *  4. src/ui 之外的 .tsx 不写原生下拉框、复选框、单选框 —— 都走套件的 Select / Checkbox / RadioGroup；
 *  5. className（含 xxxClassName、cx(…)）里没有 Tailwind 工具类；
 *  6–8. vite.config.ts 没有 Tailwind 插件和路径别名，package.json / 锁文件根包的依赖里没有删掉的包。
 * 本文件自己的禁用词全部拆开再拼（glue），免得第 2 条搜到自己。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const glue = (...parts: string[]) => parts.join("");
const SRC = dirname(fileURLToPath(import.meta.url));
const APP = dirname(SRC);
const rel = (path: string) => relative(APP, path).split(sep).join("/");
const read = (path: string) => readFileSync(path, "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const files = walk(SRC);
const code = files.filter((f) => /\.(ts|tsx|css)$/.test(f));
const css = files.filter((f) => f.endsWith(".css"));
const UI_DIR = join(SRC, "ui") + sep;

/** 删掉的包（plan §1 的卸载清单）：第 2 条拿它查源码，第 7、8 条拿它查 package.json 和锁文件 */
const REMOVED_PACKAGES = [
  glue("mo", "tion"),
  glue("radix", "-ui"),
  glue("class-variance", "-authority"),
  glue("cl", "sx"),
  glue("tailwind", "-merge"),
  glue("tw", "-shimmer"),
  glue("@assistant-ui/react", "-markdown"),
  glue("zu", "stand"),
  glue("tailwind", "css"),
  glue("@tailwind", "css/vite"),
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const literal = (s: string, flags = "") => new RegExp(escape(s), flags);

/** 第 2 条：[说明, 正则] */
const BANNED: Array<[string, RegExp]> = [
  ["路径别名（@ 开头加斜杠的模块路径）", new RegExp(glue("[\"'`]", "@", "\\/"))],
  ["组件库的名字（不分大小写）", literal(glue("be", "ui"), "i")],
  [
    "动画库的 import",
    new RegExp(glue("(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*)[\"']", "mo", "tion", "(?:\\/[^\"']*)?[\"']")),
  ],
  ["动画库的 React 入口", literal(glue("mo", "tion/re", "act"))],
  ...REMOVED_PACKAGES.filter((p) => p !== glue("mo", "tion")).map((p): [string, RegExp] => [`包名 ${p}`, literal(p)]),
  ["旧组件的 classNames 属性", literal(glue("class", "Names="))],
];

describe("旧组件库已经整体删掉", () => {
  it("1. 搬进来的组件 / 工具 / hooks 目录和接入样式表都不在了", () => {
    for (const dir of ["components", "lib", "hooks"]) {
      expect(existsSync(join(SRC, dir)), `src/${dir}/`).toBe(false);
    }
    expect(existsSync(join(SRC, glue("be", "ui.css")))).toBe(false);
  });

  it("2. 源码和配置里不再出现删掉的包名、路径别名、组件库的名字", () => {
    expect(code.length).toBeGreaterThan(100);
    const targets = [...code, ...["index.html", "tsconfig.json", "tsconfig.node.json", "vite.config.ts"].map((f) => join(APP, f))];
    const hits: string[] = [];
    for (const file of targets) {
      const lines = read(file).split("\n");
      lines.forEach((line, i) => {
        for (const [what, re] of BANNED) if (re.test(line)) hits.push(`${rel(file)}:${i + 1}  ${what}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("3. CSS 里没有 Tailwind 的 at-rule，也不分级联层", () => {
    expect(css.length).toBeGreaterThan(10);
    const at = new RegExp(
      glue("@(?:", ["layer", "theme", "apply", "source", "custom-variant", "plugin", "utility", "tailwind", "config", "variant", "reference"].join("|"), ")\\b"),
    );
    const hits: string[] = [];
    for (const file of css) {
      read(file)
        .split("\n")
        .forEach((line, i) => {
          if (at.test(line)) hits.push(`${rel(file)}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("4. 套件之外不写原生下拉框 / 复选框 / 单选框", () => {
    const native = [/<select\b/, /\btype\s*=\s*\{?\s*["'](?:checkbox|radio)["']/];
    const hits: string[] = [];
    for (const file of files.filter((f) => f.endsWith(".tsx") && !f.startsWith(UI_DIR))) {
      read(file)
        .split("\n")
        .forEach((line, i) => {
          if (native.some((re) => re.test(line))) hits.push(`${rel(file)}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });
});

// ---------------------------------------------------------------- 第 5 条：className 里没有 Tailwind 工具类

/** Tailwind 工具类的样子（plan §6 第 5 条；z 和 scroll 按 critique #28 收窄，别误伤我们自己的 .z 和 .scroll-slim） */
const TW: RegExp[] = [
  /^[\w-]+:/, // 变体：hover: / md: / dark: / data-[…]:
  /[[\]]/, // 任意值：w-[40vh]
  /\/\d+$/, // 透明度 / 分数：bg-black/50、w-1/2
  /^-?[mp][trblxyse]?-/, // 外边距 / 内边距
  /^-?(gap|space|size|w|h|min-w|min-h|max-w|max-h|inset|top|left|right|bottom|start|end)-/,
  /^(flex|grid|inline-flex|inline-grid|inline-block|contents|block|inline|hidden|relative|absolute|fixed|sticky|grow|shrink-0|truncate|sr-only|isolate|container)$/,
  /^(items|justify|self|place|col|row|order|basis|auto-rows|auto-cols|rounded|border|bg|text|font|leading|tracking|opacity|shadow|ring|outline|overflow|whitespace|break|wrap|resize|object|cursor|select|pointer-events|transition|duration|ease|delay|animate|translate|scale|rotate|fill|stroke|aspect)(-|$)/,
  /^-?z-(\d+|auto)$/,
  /^scroll-(m[trblxyse]?-|p[trblxyse]?-|smooth$|auto$)/,
  /^(group|peer)(\/|$)/,
  /^(fade-in|fade-out|slide-in-from-.+|zoom-in-.+|animate-in|animate-out)$/,
];
const isTw = (token: string) => TW.some((re) => re.test(token));

/** text[at] 是引号 / 反引号：返回配对的结束引号下标（模板字符串里的 ${…} 整段跳过） */
function stringEnd(text: string, at: number): number {
  const q = text[at];
  let k = at + 1;
  while (k < text.length && text[k] !== q) {
    if (text[k] === "\\") k++;
    else if (q === "`" && text[k] === "$" && text[k + 1] === "{") k = closing(text, k + 1);
    k++;
  }
  return k;
}

/** text[open] 是 { 或 (：返回配对的右括号下标（跳过字符串） */
function closing(text: string, open: number): number {
  const o = text[open];
  const c = o === "{" ? "}" : ")";
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    const ch = text[k];
    if (ch === '"' || ch === "'" || ch === "`") k = stringEnd(text, k);
    else if (ch === o) depth++;
    else if (ch === c && --depth === 0) return k;
  }
  return text.length;
}

/** JS 片段里的全部字符串字面量；模板字符串取静态部分，${…} 里的字面量也收（表达式两边断开，不拼成一个词） */
function literals(src: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    const q = src[i];
    if (q !== '"' && q !== "'" && q !== "`") continue;
    let s = "";
    let j = i + 1;
    while (j < src.length && src[j] !== q) {
      if (src[j] === "\\") {
        s += src[j + 1] ?? "";
        j += 2;
      } else if (q === "`" && src[j] === "$" && src[j + 1] === "{") {
        const end = closing(src, j + 1);
        out.push(s);
        s = " ";
        out.push(...literals(src.slice(j + 2, end)));
        j = end + 1;
      } else s += src[j++];
    }
    out.push(s);
    i = j;
  }
  return out;
}

/** 一份源码里所有写进 className / xxxClassName / cx(…) 的字符串 */
function classStrings(text: string): string[] {
  const out: string[] = [];
  const prop = /\b(\w*[cC]lassName)\s*(=|:)\s*/g;
  let m: RegExpExecArray | null;
  while ((m = prop.exec(text))) {
    const at = m.index + m[0].length;
    const ch = text[at];
    if (ch === '"' || ch === "'" || ch === "`") out.push(...literals(text.slice(at, stringEnd(text, at) + 1)));
    else if (ch === "{" && m[2] === "=") out.push(...literals(text.slice(at + 1, closing(text, at))));
  }
  const call = /\bcx\(/g;
  while ((m = call.exec(text))) {
    const open = m.index + m[0].length - 1;
    out.push(...literals(text.slice(open + 1, closing(text, open))));
  }
  return out;
}

describe("5. className 里没有 Tailwind 工具类", () => {
  it("匹配规则：认得出工具类，也不误伤我们自己的类名", () => {
    const tw = ["flex", "px-2", "-mt-1", "hover:bg-muted", "size-4", "-top-12", "z-10", "scroll-mt-2", "scroll-smooth", "bg-black/50", "w-[40vh]", "rounded-xl", "text-sm", "animate-in", "group/item", "shrink-0"];
    const ours = ["scroll-slim", "z", "is-grow", "is-inline", "ui-btn", "ph-desc", "dy-modal-opt", "aui-composer-shell", "hm-nav-btn", "sh-outline", "ap-dh-back", "cs"];
    expect(tw.filter((t) => !isTw(t))).toEqual([]);
    expect(ours.filter(isTw)).toEqual([]);
  });

  it("取类名字符串：引号、花括号表达式、模板字符串、cx(…) 都能取到", () => {
    const src = [
      `<a className="one two" />`,
      `<b className={open ? "three" : "four"} />`,
      "<c className={`five ${on ? \"six\" : \"\"} seven`} />",
      `<d panelClassName={cx("eight", x && "nine")} />`,
      `const k = cx("ten", "eleven");`,
      `const o = { className: "twelve" };`,
    ].join("\n");
    const tokens = classStrings(src).flatMap((s) => s.split(/\s+/).filter(Boolean));
    for (const t of ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]) {
      expect(tokens, t).toContain(t);
    }
  });

  it("src 里（测试文件除外）没有一个 Tailwind 工具类", () => {
    const sources = files.filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f));
    let strings = 0;
    const hits: string[] = [];
    for (const file of sources) {
      const text = read(file);
      for (const s of classStrings(text)) {
        strings++;
        for (const token of s.split(/\s+/).filter(Boolean)) if (isTw(token)) hits.push(`${rel(file)}  ${token}`);
      }
    }
    // 防止扫描本身失效（一个类名都没取到也会「通过」）
    expect(strings).toBeGreaterThan(300);
    expect(hits).toEqual([]);
  });
});

describe("构建配置和依赖里也没有了", () => {
  it("6. vite.config.ts 只用 react() 一个插件，没有 Tailwind 插件、没有路径别名", () => {
    const vite = read(join(APP, "vite.config.ts"));
    expect(vite).toMatch(/plugins:\s*\[\s*react\(\)\s*,?\s*\]/);
    expect(vite).not.toMatch(new RegExp(glue("tailwind", "css\\s*\\(")));
    expect(vite).not.toMatch(/\balias\s*:/);
  });

  // 只查根包：radix 那个包和那个状态库是 @assistant-ui/react 的间接依赖，会留在锁文件 / node_modules 里，这不归我们管
  const direct = (pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }) =>
    Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });

  it("7. package.json 的 dependencies / devDependencies 不含删掉的包", () => {
    const deps = direct(JSON.parse(read(join(APP, "package.json"))));
    expect(deps.length).toBeGreaterThan(5);
    expect(deps.filter((d) => REMOVED_PACKAGES.includes(d))).toEqual([]);
  });

  it("8. package-lock.json 根包的依赖里也不含这些包", () => {
    const lock = JSON.parse(read(join(APP, "package-lock.json")));
    const deps = direct(lock.packages[""]);
    expect(deps.length).toBeGreaterThan(5);
    expect(deps.filter((d) => REMOVED_PACKAGES.includes(d))).toEqual([]);
  });
});
