/**
 * 页面区的加载失败兜底（react-dom/client + testing/miniDom）：
 * - 懒加载页面的代码加载失败（PageLoadError）：边界接住、报给 onLoadError，App 退回时间线，界面不卸掉；
 * - 换一个新的 lazy 之后再进这一页，会真的重新调用加载（React.lazy 会把失败永久记在旧的 lazy 对象上）；
 * - 页面自己的运行时错误不归它管：原样交给上层，和拆分前一样。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installMiniDom } from "../testing/miniDom";

const dom = installMiniDom();
const { document } = dom;

const React = await import("react");
const { createElement: h, lazy, Suspense, Component, useState } = React;
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { PageLoadBoundary, PageLoadError } = await import("./PageLoadBoundary");

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
/** 等到条件成立（React 重试挂起的 Suspense 有约 300ms 的节流），最多 3 秒 */
async function until(ok: () => boolean) {
  for (let i = 0; i < 150 && !ok(); i++) await settle();
}
// React 会把边界接住的错误打到 console.error：测试里静音
const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

/** 测试外层的边界：接住 PageLoadBoundary 不管的错误 */
class Outer extends Component<{ children?: React.ReactNode; onError: (e: unknown) => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? h("p", null, "outer-caught") : this.props.children;
  }
}

const mounts: (() => void)[] = [];
function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as any);
  flushSync(() => root.render(node));
  mounts.push(() => {
    flushSync(() => root.unmount());
    container.remove();
  });
  return container;
}

afterEach(() => {
  mounts.splice(0).forEach((unmount) => unmount());
});
afterAll(async () => {
  // React 收尾的调度（挂起重试的节流约 300ms）跑完再拆 DOM，否则它会在拆掉之后读 window
  await settle(500);
  consoleError.mockRestore();
  dom.uninstall();
});

describe("PageLoadBoundary", () => {
  it("页面代码加载失败：退回时间线；换新的 lazy 后再进会重新加载", async () => {
    let attempts = 0;
    const load = () => {
      attempts++;
      return attempts === 1
        ? Promise.reject(new PageLoadError("ai", new Error("chunk missing")))
        : Promise.resolve({ default: () => h("p", null, "ai-page") });
    };
    let aiPage = lazy(load);
    const failures: string[] = [];
    let go: (p: "timeline" | "ai") => void = () => {};
    function Shell() {
      const [page, setPage] = useState<"timeline" | "ai">("ai");
      go = setPage;
      const Ai = aiPage;
      return h(
        PageLoadBoundary,
        {
          onLoadError: (p: string) => {
            failures.push(p);
            aiPage = lazy(load); // App 里的 rebuildPage
            setPage("timeline");
          },
        },
        h(Suspense, { fallback: h("main", { className: "page-canvas" }) }, page === "timeline" ? h("p", null, "timeline-page") : h(Ai)),
      );
    }
    const outerErrors: unknown[] = [];
    const container = mount(h(Outer, { onError: (e) => outerErrors.push(e) }, h(Shell)));
    await until(() => failures.length > 0 || outerErrors.length > 0);
    await settle();

    expect(failures).toEqual(["ai"]);
    expect(outerErrors).toEqual([]);
    expect(container.textContent).toBe("timeline-page");

    flushSync(() => go("ai"));
    await until(() => container.textContent === "ai-page");
    expect(attempts).toBe(2);
    expect(container.textContent).toBe("ai-page");
  });

  it("页面自己的运行时错误照旧交给上层", async () => {
    const boom = new Error("render bug");
    function Broken(): React.ReactNode {
      throw boom;
    }
    const failures: string[] = [];
    const outerErrors: unknown[] = [];
    const container = mount(
      h(Outer, { onError: (e) => outerErrors.push(e) }, h(PageLoadBoundary, { onLoadError: (p: string) => failures.push(p) }, h(Broken))),
    );
    await until(() => outerErrors.length > 0);

    expect(failures).toEqual([]);
    expect(outerErrors).toEqual([boom]);
    expect(container.textContent).toBe("outer-caught");
  });
});
