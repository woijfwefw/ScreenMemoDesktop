import { Component, type ReactNode } from "react";

/** 按需加载的页面代码没加载下来（文件读不到等）。只有这种错误由 PageLoadBoundary 接住；页面自己的运行时错误照旧往上抛 */
export class PageLoadError extends Error {
  readonly page: string;
  constructor(page: string, cause: unknown) {
    super(`page chunk failed to load: ${page}`, { cause });
    this.name = "PageLoadError";
    this.page = page;
  }
}

type Props = {
  /** 哪一页没加载下来：App 换掉那一页的 lazy（React.lazy 会把失败永久记在 lazy 对象上）并退回时间线 */
  onLoadError: (page: string) => void;
  children?: ReactNode;
};
type State = { caught: { error: unknown } | null };

/** 页面区的错误边界：只接 PageLoadError——交给 onLoadError，自己随即复位（复位和退回时间线在同一次同步提交里，
 *  中间那块空画布不会画到屏幕上）。其他错误在 render 里原样再抛，交给上层，和拆分前一样 */
export class PageLoadBoundary extends Component<Props, State> {
  state: State = { caught: null };
  static getDerivedStateFromError(error: unknown): State {
    return { caught: { error } };
  }
  componentDidCatch(error: unknown) {
    if (!(error instanceof PageLoadError)) return;
    this.props.onLoadError(error.page);
    this.setState({ caught: null });
  }
  render() {
    const { caught } = this.state;
    if (!caught) return this.props.children;
    if (caught.error instanceof PageLoadError) return <main className="page-canvas" />;
    throw caught.error;
  }
}
