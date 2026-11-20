/**
 * 守卫：渲染包拆分（AI、动态、设置、存储、收藏、应用页按需加载）不被无意间退回去。
 *  1. App.tsx 对这些页面只用动态 import()，没有静态引入（Settings 只允许 type-only 引入类型）；
 *  2. 从 src/main.tsx 出发、只沿静态的值引入走（import type 和纯类型的具名引入会被编译器删掉，不算），
 *     走不到这些页面文件、AI 归纳和设置 store，也走不到 AI SDK、assistant-ui、shiki、katex、markdown 这些大块依赖——
 *     它们只该在进 AI 页 / 动态页 / 设置页时才加载。哪天首页某个文件顺手从这些地方拿了一个小导出，这里会报出引用链。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const rel = (path: string) => relative(SRC, path).split(sep).join("/");
const read = (path: string) => readFileSync(path, "utf8");

/** 按需加载的页面（相对 src，不带扩展名）——App.tsx 里的写法 */
const LAZY_PAGES = ["./pages/Ai", "./pages/Dynamics", "./pages/Settings", "./pages/storage/StoragePage", "./pages/Favorites", "./pages/Apps"];
/** 首页静态依赖里不许出现的文件（相对 src） */
const NOT_ON_STARTUP_FILES = [
  "pages/Ai.tsx",
  "pages/Dynamics.tsx",
  "pages/Settings.tsx",
  "pages/storage/StoragePage.tsx",
  "pages/Favorites.tsx",
  "pages/Apps.tsx",
  "ai/segments.ts",
  "ai/settingsStore.ts",
  "ai/provider.ts",
  "ai/agent.ts",
];
/** 首页静态依赖里不许出现的包（前缀匹配包名） */
const HEAVY_PACKAGES = [
  "ai",
  "@ai-sdk/",
  "@assistant-ui/",
  "shiki",
  "@shikijs/",
  "katex",
  "rehype-",
  "remark-",
  "react-markdown",
  "micromark",
  "unified",
  "zod",
];
const isHeavy = (pkg: string) => HEAVY_PACKAGES.some((h) => (h.endsWith("/") || h.endsWith("-") ? pkg.startsWith(h) : pkg === h));

/** 区分大小写的存在判断：Windows / macOS 文件名不分大小写，"pages/ai.tsx" 也会命中 pages/Ai.tsx */
function existsExact(path: string): boolean {
  if (!existsSync(path)) return false;
  return readdirSync(dirname(path)).includes(basename(path));
}

function resolveRelative(from: string, spec: string): string | null {
  const base = join(dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsExact(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** 一个模块的静态「值」引入（会留在编译产物里的那些），按源码顺序 */
function staticValueImports(file: string): string[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  for (const stmt of source.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      // import { type A, type B } from "x"（没有默认导入）：编译后整句删掉
      const named = clause?.namedBindings;
      if (clause && !clause.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)) continue;
      out.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      if (clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly)) continue;
      out.push(stmt.moduleSpecifier.text);
    }
  }
  return out;
}

const packageName = (spec: string) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

/** 从入口出发的静态依赖：文件 → 第一次走到它的引用链；以及用到的包 → 引用链 */
function startupGraph(entry: string) {
  const files = new Map<string, string[]>();
  const packages = new Map<string, string[]>();
  const visit = (file: string, chain: string[]) => {
    if (files.has(file)) return;
    const here = [...chain, rel(file)];
    files.set(file, here);
    if (!/\.(ts|tsx)$/.test(file)) return;
    for (const spec of staticValueImports(file)) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (target) visit(target, here);
      } else {
        const pkg = packageName(spec);
        if (!packages.has(pkg)) packages.set(pkg, here);
      }
    }
  };
  visit(entry, []);
  return { files, packages };
}

describe("渲染包拆分", () => {
  const appFile = join(SRC, "App.tsx");
  const app = read(appFile);

  it("App.tsx 对非首页页面只用动态 import()", () => {
    const staticSpecs = staticValueImports(appFile);
    for (const page of LAZY_PAGES) {
      expect(staticSpecs, `App.tsx 静态引入了 ${page}`).not.toContain(page);
      expect(app, `App.tsx 没有 import("${page}")`).toContain(`import("${page}")`);
    }
    // 设置页只拿类型：必须是 import type，编译后不留引入
    for (const m of app.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"\.\/pages\/Settings";/gm)) {
      expect(m[1], "App.tsx 对 ./pages/Settings 的静态引入必须是 import type").toBeTruthy();
    }
    // AI 归纳和设置 store 连着 AI SDK：App.tsx 里也只能动态引入
    expect(staticSpecs).not.toContain("./ai/segments");
    expect(staticSpecs).not.toContain("./ai/settingsStore");
  });

  it("页面代码加载失败有兜底：Suspense 外包着 PageLoadBoundary，失败后换一个新的 lazy", () => {
    const boundary = app.indexOf("<PageLoadBoundary");
    expect(boundary, "App.tsx 的页面区没有 PageLoadBoundary").toBeGreaterThan(-1);
    expect(boundary).toBeLessThan(app.indexOf("<Suspense"));
    // React.lazy 会把失败永久记在 lazy 对象上：不换新的，下次进这页也不会重新 import()
    expect(app).toMatch(/onPageLoadError = useCallback\([^{]*\{[^}]*rebuildPage\(p\)/);
    expect(app).toContain("<PageLoadBoundary onLoadError={onPageLoadError}>");
    // 加载失败抛的是 PageLoadError（边界只接这一种）
    expect(app).toMatch(/throw new PageLoadError\(p, e\)/);
  });

  it("跳去动态页 / AI 页时，换天、定位、关查看器和切页一起提交（goTo 的 also），不先单独生效", () => {
    for (const name of ["openBatch", "openSegment", "askAi"]) {
      const start = app.indexOf(`const ${name} = useCallback(`);
      expect(start, `App.tsx 里没有 ${name}`).toBeGreaterThan(-1);
      // 到下一个 useCallback 结尾为止（openBatch 的写法会多带上 openSegment，不影响判断）
      const end = app.indexOf("\n  );", start);
      const body = app.slice(start, end < 0 ? undefined : end);
      const goTo = body.indexOf("goTo(");
      expect(goTo, `${name} 没有走 goTo`).toBeGreaterThan(-1);
      expect(body.slice(0, goTo), `${name} 在 goTo 之前就改了状态`).not.toMatch(/\b(set[A-Z]\w*|pickDay)\(/);
      expect(body, `${name} 还在用 setPage`).not.toMatch(/\bsetPage\(/);
    }
  });

  it("首页的静态依赖里没有懒加载页面和大块依赖", () => {
    const { files, packages } = startupGraph(join(SRC, "main.tsx"));
    // 先确认确实走到了首页：时间线和查看器在里面
    expect(files.has(join(SRC, "timeline", "TimelinePage.tsx"))).toBe(true);
    expect(files.has(join(SRC, "timeline", "Viewer.tsx"))).toBe(true);
    expect(packages.has("react-dom")).toBe(true);

    for (const f of NOT_ON_STARTUP_FILES) {
      const chain = files.get(join(SRC, ...f.split("/")));
      expect(chain, `${f} 被首页静态引入：${chain?.join(" → ")}`).toBeUndefined();
    }
    const heavy = [...packages].filter(([pkg]) => isHeavy(pkg)).map(([pkg, chain]) => `${pkg}: ${chain.join(" → ")}`);
    expect(heavy).toEqual([]);
  });
});
