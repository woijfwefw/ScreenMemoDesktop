import { defineConfig, type Rollup } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 普通的样式引入（import "./x.css"），不带 ?inline / ?url 之类的查询 */
const isPlainCss = (id: string) => /\.css$/.test(id);

type AstNode = { type: string; start: number; source?: { type?: string; value?: unknown } | null; [key: string]: unknown };

/** 按源码位置列出一个模块里的全部引入（静态 import / export … from 与动态 import() 混在一起排） */
function importsBySource(ast: AstNode): { pos: number; spec: string }[] {
  const out: { pos: number; spec: string }[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    const n = node as AstNode;
    if (typeof n.type === "string") {
      const src = n.source;
      const literal = src && src.type === "Literal" && typeof src.value === "string" ? src.value : null;
      if (
        literal &&
        (n.type === "ImportDeclaration" || n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ImportExpression")
      ) {
        out.push({ pos: n.start, spec: literal });
      }
    }
    for (const key in n) if (key !== "source") visit(n[key]);
  };
  visit(ast);
  return out.sort((a, b) => a.pos - b.pos);
}

/** app/ 目录：css-order.json 和样式模块的相对路径都以它为准 */
const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
/** 记在仓库里的期望样式顺序（相对 app/ 的路径；依赖包里的写成 node_modules/…） */
const CSS_ORDER_FILE = "css-order.json";
/** SM_CSS_ORDER=update npx vite build：把这次算出的顺序写回 CSS_ORDER_FILE（确认层叠顺序的变化是有意的之后再用） */
const CSS_ORDER_UPDATE = process.env.SM_CSS_ORDER === "update";

/** 样式文本里的类名（去掉注释、字符串、url(...)，免得把 ./a.png 之类当成类名） */
function classTokens(css: string): string[] {
  const text = css
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/url\([^)]*\)/gi, " ")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " ");
  return Array.from(text.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g), (m) => m[1]);
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 页面拆成按需加载以后，样式表仍保持拆分前的顺序（逐字节相同）。
 *
 * Rollup 排模块顺序时先走完静态引入，动态 import() 进来的模块排在最后；Vite 合并样式也按这个顺序，
 * 所以 AI 页、设置页这些懒加载页面的样式会整体挪到首页样式后面——同特异性的规则谁覆盖谁就变了。
 * 这里在构建时把动态 import() 当成「写在同一位置的静态 import」重新走一遍依赖图，得到拆分前的样式顺序；
 * 再把所有样式模块放进同一个 chunk（它只有样式，Vite 会把这个空 JS chunk 去掉），渲染时按这个顺序拼。
 *
 * 重排靠的是 Vite 的内部做法（vite:css-post 在 renderChunk 里按 chunk.modules 的键序拼样式、纯样式 chunk 会被删掉），
 * 所以产物出来以后再核对一遍，任何一条不成立就让构建失败，不会悄悄改掉界面的层叠顺序：
 *   1. 只有一份 .css，没有残留的样式 chunk；所有样式模块都在被重排的那一个 chunk 里；
 *   2. 最终样式表里各模块的先后 = 算出的顺序（每个模块取一个只有它用到的类名，看它在产物里第一次出现的位置）；
 *   3. 算出的顺序和 css-order.json 记的一致（只比两边都有的模块：新增、删掉样式文件不用改它；
 *      已有样式之间的先后变了——例如挪了 App.tsx 里 pageLoaders 的位置——才报错）。
 * 只用到 Rollup 自己的钩子，只在构建时需要，所以挂在 build.rollupOptions.plugins 上（开发服务器按模块注入样式，不经过这里）。
 */
function keepCssOrder(): Rollup.Plugin {
  const rank = new Map<string, number>();
  /** 各样式模块读进来的原文：只用来挑「只有它用到的类名」（见 generateBundle） */
  const cssText = new Map<string, string>();
  /** 含样式模块的 chunk（应当只有一个），以及其中被重排过的样式模块 */
  const cssChunks = new Set<string>();
  const reordered = new Set<string>();
  /** 相对 app/ 的路径；依赖包里的从 node_modules/ 起（worktree 的 node_modules 可能是联接，真实路径不在 app/ 下） */
  const rel = (id: string) => {
    const norm = id.replace(/\\/g, "/");
    const nm = norm.lastIndexOf("/node_modules/");
    if (nm >= 0) return norm.slice(nm + 1);
    const base = APP_ROOT.replace(/\\/g, "/").replace(/\/$/, "");
    return norm.toLowerCase().startsWith(base.toLowerCase() + "/") ? norm.slice(base.length + 1) : norm;
  };
  return {
    name: "screenmemo:keep-css-order",
    buildStart() {
      rank.clear();
      cssText.clear();
      cssChunks.clear();
      reordered.clear();
    },
    // order: "pre"：赶在 vite:css / vite:css-post 之前，拿到样式文件的原文（css-post 之后会把模块代码换成空串）。
    // 项目的样式没有 @import、也不用 CSS Modules，原文里的类名和产物里的一致
    transform: {
      order: "pre",
      handler(code, id) {
        if (isPlainCss(id)) cssText.set(id, code);
        return null;
      },
    },
    async buildEnd(error) {
      if (error) return;
      const seen = new Set<string>();
      const depsOf = async (id: string): Promise<readonly string[]> => {
        const info = this.getModuleInfo(id);
        if (!info) return [];
        // 没有动态引入的模块：Rollup 自己的顺序就是源码顺序
        if (info.dynamicallyImportedIds.length === 0 || !info.ast) return info.importedIds;
        const ordered: string[] = [];
        for (const { spec } of importsBySource(info.ast as unknown as AstNode)) {
          const resolved = await this.resolve(spec, id);
          if (resolved && !resolved.external && !ordered.includes(resolved.id)) ordered.push(resolved.id);
        }
        // 兜底：解析不出来的（理论上没有）按 Rollup 给的顺序补在后面，不漏掉任何样式
        for (const dep of [...info.importedIds, ...info.dynamicallyImportedIds]) if (!ordered.includes(dep)) ordered.push(dep);
        return ordered;
      };
      // 和 Rollup 排执行顺序一样：深度优先，依赖先于自己；样式模块没有依赖，第一次走到就是它的位置
      const visit = async (id: string) => {
        if (seen.has(id)) return;
        seen.add(id);
        for (const dep of await depsOf(id)) await visit(dep);
        if (isPlainCss(id)) rank.set(id, rank.size);
      };
      for (const id of Array.from(this.getModuleIds())) if (this.getModuleInfo(id)?.isEntry) await visit(id);
    },
    renderChunk: {
      order: "pre",
      handler(_code, chunk) {
        // 在 vite:css-post 读 chunk.modules 拼样式之前，按上面算好的顺序重排（原地改键的插入顺序）
        const modules = chunk.modules as Record<string, unknown>;
        const ids = Object.keys(modules);
        if (!ids.some((id) => rank.has(id))) return null;
        cssChunks.add(chunk.fileName);
        const sorted = [...ids].sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
        for (const id of sorted) {
          const m = modules[id];
          delete modules[id];
          modules[id] = m;
          if (rank.has(id)) reordered.add(id);
        }
        return null;
      },
    },
    // order: "post"：vite:css-post 在它自己的 generateBundle 里才产出合并的样式表、删掉纯样式 chunk，核对要排在它后面
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const fail = (msg: string) =>
          this.error(`[keep-css-order] ${msg}\n样式表的层叠顺序可能和拆分前不同了，见 vite.config.ts 的 keepCssOrder 说明。`);
        const ranked = Array.from(rank.keys());
        if (!ranked.length) return;

        // 1. 只有一份样式表、没有残留的样式 chunk、所有样式模块都在同一个被重排的 chunk 里
        const cssAssets = Object.values(bundle).filter((f) => f.type === "asset" && f.fileName.endsWith(".css"));
        if (cssAssets.length !== 1) fail(`期望只产出一份 .css，实际 ${cssAssets.length} 份：${cssAssets.map((f) => f.fileName).join(", ")}`);
        for (const f of Object.values(bundle)) {
          if (f.type !== "chunk") continue;
          const ids = Object.keys(f.modules);
          if (f.name === "styles" || (ids.length > 0 && ids.every(isPlainCss))) fail(`纯样式的 chunk 没有被去掉：${f.fileName}`);
        }
        if (cssChunks.size !== 1) fail(`样式模块应当都在同一个 chunk 里，实际分在 ${cssChunks.size} 个：${Array.from(cssChunks).join(", ")}`);
        const missed = ranked.filter((id) => !reordered.has(id));
        if (missed.length) fail(`这些样式模块没经过重排：${missed.map(rel).join(", ")}`);

        // 2. 产物里的先后：每个模块取第一个只有它用到的类名，它在样式表里第一次出现的位置必须随顺序递增
        const asset = cssAssets[0];
        const finalCss = asset.type === "asset" ? String(asset.source) : "";
        const owners = new Map<string, Set<string>>();
        const tokensOf = new Map<string, string[]>();
        for (const id of ranked) {
          const tokens = classTokens(cssText.get(id) ?? "");
          tokensOf.set(id, tokens);
          for (const t of tokens) {
            const set = owners.get(t) ?? new Set<string>();
            set.add(id);
            owners.set(t, set);
          }
        }
        let checked = 0;
        let prev: { id: string; pos: number } | null = null;
        for (const id of ranked) {
          let pos = -1;
          for (const t of tokensOf.get(id) ?? []) {
            if (owners.get(t)?.size !== 1) continue;
            const m = new RegExp(`\\.${escapeRe(t)}(?![\\w-])`).exec(finalCss);
            if (m) {
              pos = m.index;
              break;
            }
          }
          if (pos < 0) continue;
          checked++;
          if (prev && pos <= prev.pos) fail(`样式表里 ${rel(id)} 排到了 ${rel(prev.id)} 前面`);
          prev = { id, pos };
        }
        // 能核对的模块太少，说明拿到的样式文本不对（例如插件顺序变了，transform 看到的已经不是样式）：宁可失败
        if (checked < Math.max(2, Math.ceil(ranked.length * 0.6))) {
          fail(`只核对到 ${checked}/${ranked.length} 个样式模块的先后，校验本身失效了`);
        }

        // 3. 和仓库里记的期望顺序比（只比两边都有的模块）
        const current = ranked.map(rel);
        const file = path.join(APP_ROOT, CSS_ORDER_FILE);
        if (CSS_ORDER_UPDATE) {
          const doc = {
            说明:
              "构建时 vite.config.ts 的 keepCssOrder 核对样式模块的先后（只比这里有、构建里也有的）。层叠顺序的变化确认是有意的之后，用 SM_CSS_ORDER=update npx vite build 重新生成。",
            order: current,
          };
          writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
          this.warn(`[keep-css-order] 已按本次构建写入 ${CSS_ORDER_FILE}（${current.length} 个样式模块）`);
          return;
        }
        if (!existsSync(file)) fail(`缺少 ${CSS_ORDER_FILE}：用 SM_CSS_ORDER=update npx vite build 生成`);
        const expected = (JSON.parse(readFileSync(file, "utf8")) as { order: string[] }).order;
        const inBuild = new Set(current);
        const inFile = new Set(expected);
        const want = expected.filter((p) => inBuild.has(p));
        const got = current.filter((p) => inFile.has(p));
        // 两边几乎对不上（例如路径写法变了）时，下面的比较会空空地通过：宁可失败
        if (want.length < Math.max(2, Math.ceil(expected.length / 2))) {
          fail(`${CSS_ORDER_FILE} 里的 ${expected.length} 个样式模块只有 ${want.length} 个出现在这次构建里，期望顺序已经失效，请重新生成`);
        }
        const at = want.findIndex((p, i) => p !== got[i]);
        if (at >= 0) {
          fail(
            `样式模块的先后和 ${CSS_ORDER_FILE} 记的不一致：第 ${at + 1} 个期望 ${want[at]}，实际 ${got[at]}。` +
              `如果是有意调整（并确认过界面），用 SM_CSS_ORDER=update npx vite build 更新期望顺序`,
          );
        }
      },
    },
  };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  base: "./",
  clearScreen: false,
  build: {
    /* 页面按需加载（App.tsx 里的 React.lazy）只拆 JS；样式仍合成一份、启动时一起加载，内容和顺序与拆分前相同：
       拆开的话，懒加载页面的样式要进页面时才追加到文档末尾，层叠顺序会变，
       而且有些样式是跨页面共用的（例如设置页的 Skills/MCP 卡用的是 AI 页样式表里的规则）。 */
    cssCodeSplit: false,
    rollupOptions: {
      plugins: [keepCssOrder()],
      output: {
        // 所有样式模块进同一个 chunk，keepCssOrder 才能决定它们的整体顺序
        manualChunks: (id: string) => (isPlainCss(id) ? "styles" : undefined),
      },
    },
  },
  server: {
    host: "127.0.0.1",
    watch: {
      ignored: ["**/desktop/**", "**/dist-desktop/**", "**/runtime-stage/**"],
    },
  },
}));
