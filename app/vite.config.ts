import { defineConfig, type Rollup } from "vite";
import react from "@vitejs/plugin-react";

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

/**
 * 页面拆成按需加载以后，样式表仍保持拆分前的顺序（逐字节相同）。
 *
 * Rollup 排模块顺序时先走完静态引入，动态 import() 进来的模块排在最后；Vite 合并样式也按这个顺序，
 * 所以 AI 页、设置页这些懒加载页面的样式会整体挪到首页样式后面——同特异性的规则谁覆盖谁就变了。
 * 这里在构建时把动态 import() 当成「写在同一位置的静态 import」重新走一遍依赖图，得到拆分前的样式顺序；
 * 再把所有样式模块放进同一个 chunk（它只有样式，Vite 会把这个空 JS chunk 去掉），渲染时按这个顺序拼。
 * 只用到 Rollup 自己的钩子，只在构建时需要，所以挂在 build.rollupOptions.plugins 上（开发服务器按模块注入样式，不经过这里）。
 */
function keepCssOrder(): Rollup.Plugin {
  const rank = new Map<string, number>();
  return {
    name: "screenmemo:keep-css-order",
    async buildEnd(error) {
      if (error) return;
      rank.clear();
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
        const sorted = [...ids].sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
        for (const id of sorted) {
          const m = modules[id];
          delete modules[id];
          modules[id] = m;
        }
        return null;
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
