/**
 * 用途行「修改单价」里那两个单价框的草稿逻辑（不依赖 React，priceDraft.test.ts 直接驱动）。
 *
 * - 可以留空：空 = 不填单价，按 models.dev 的价格估算（框里的占位符写着那个价格）。
 * - 失焦 / Enter（Enter 会让它失焦）提交：非数字、负数都当「没填」，最多保留 4 位小数；值真的变了才调 onCommit。
 * - Esc 还原并失焦，不提交。提交读的是失焦那一刻框里的实际文字，还原靠 reverting 标记：
 *   Esc 里先 setDraft 再 blur()，blur 是同步触发的，那时组件还没重渲染，闭包里的草稿还是刚敲的值 ——
 *   照旧按草稿提交就成了「按 Esc 反而保存」。
 */

/** 单价 → 框里的文字（没有单价就是空） */
export const priceDraftText = (v?: number): string => (v == null ? "" : String(v));

/** 框里的文字 → 要保存的单价：空、非数字、负数都是 undefined；最多 4 位小数 */
export function parsePrice(raw: string): number | undefined {
  const s = raw.trim();
  if (s === "") return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n * 10000) / 10000;
}

export function createPriceEditor({
  get,
  setDraft,
}: {
  /** 每次调用时取最新的 value / onCommit */
  get: () => { value?: number; onCommit: (v: number | undefined) => void };
  setDraft: (draft: string) => void;
}) {
  let reverting = false;
  return {
    /** 返回 true = 这次按键处理掉了（Esc），调用方应当拦住它，别再冒泡去关别的东西 */
    keyDown(key: string, input: { blur(): void }): boolean {
      if (key === "Enter") {
        input.blur();
        return false;
      }
      if (key !== "Escape") return false;
      reverting = true;
      setDraft(priceDraftText(get().value));
      input.blur();
      // 已经失焦的框（blur 没触发 onBlur）：别让标记留到下一次失焦
      reverting = false;
      return true;
    },
    /** raw = 失焦时框里的实际文字 */
    blur(raw: string) {
      const { value, onCommit } = get();
      if (reverting) {
        reverting = false;
        setDraft(priceDraftText(value));
        return;
      }
      const next = parsePrice(raw);
      setDraft(priceDraftText(next));
      if (next !== value) onCommit(next);
    },
  };
}
