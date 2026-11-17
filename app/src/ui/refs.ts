import type { Ref, RefCallback } from "react";

/** 把几个 ref（对象 ref / 回调 ref / 空）合成一个回调 ref。调用方自己负责缓存（useMemo），避免每次渲染重挂。 */
export function mergeRefs<T>(...refs: Array<Ref<T> | undefined | null>): RefCallback<T> {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else (ref as { current: T | null }).current = node;
    }
  };
}
