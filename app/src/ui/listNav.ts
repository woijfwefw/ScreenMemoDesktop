/**
 * 列表键盘导航的纯逻辑（不碰 DOM，listNav.test.ts 覆盖）：
 *   moveActive       ↑↓ / Home / End / PgUp / PgDn 挪高亮行，跳过禁用行，不回绕
 *   matchTypeahead   按首字母跳行（不分大小写；连按同一个字母在匹配项之间轮换）
 *   createTypeahead  500ms 内连续敲的字拼成一个查询串
 *   selectKeyAction  下拉（select-only combobox）在一次按键上该做什么
 */

export type NavKey = "ArrowDown" | "ArrowUp" | "Home" | "End" | "PageDown" | "PageUp";

const NAV_KEYS = new Set<string>(["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"]);

/** 从 start 开始按 step 方向找第一个可用行（含 start）；越界返回 -1 */
function scan(start: number, step: 1 | -1, count: number, isDisabled: (i: number) => boolean): number {
  for (let i = start; i >= 0 && i < count; i += step) if (!isDisabled(i)) return i;
  return -1;
}

/**
 * 挪动高亮行。没有可去的行就留在原地（不回绕）。
 * current < 0（还没有高亮行）时：↓ / PgDn / Home 落到第一个可用行，↑ / PgUp / End 落到最后一个。
 */
export function moveActive(
  current: number,
  key: NavKey,
  count: number,
  isDisabled: (i: number) => boolean,
  pageSize = 10,
): number {
  if (count <= 0) return -1;
  const first = scan(0, 1, count, isDisabled);
  if (first < 0) return current >= 0 && current < count ? current : -1;
  const last = scan(count - 1, -1, count, isDisabled);
  if (current < 0 || current >= count) {
    return key === "ArrowDown" || key === "PageDown" || key === "Home" ? first : last;
  }
  switch (key) {
    case "Home":
      return first;
    case "End":
      return last;
    case "ArrowDown": {
      const next = scan(current + 1, 1, count, isDisabled);
      return next < 0 ? current : next;
    }
    case "ArrowUp": {
      const prev = scan(current - 1, -1, count, isDisabled);
      return prev < 0 ? current : prev;
    }
    case "PageDown": {
      const target = Math.min(current + pageSize, count - 1);
      const fwd = scan(target, 1, count, isDisabled);
      if (fwd >= 0) return fwd;
      // 目标往后全是禁用行：退回去找离目标最近、但仍在当前行之后的可用行
      for (let i = target - 1; i > current; i--) if (!isDisabled(i)) return i;
      return current;
    }
    case "PageUp": {
      const target = Math.max(current - pageSize, 0);
      const back = scan(target, -1, count, isDisabled);
      if (back >= 0) return back;
      for (let i = target + 1; i < current; i++) if (!isDisabled(i)) return i;
      return current;
    }
  }
}

/** 一个字符反复出现（"a"、"aaa"）—— 这时按首字母在匹配项之间轮换，而不是找 "aaa" 开头的项 */
function repeatedChar(query: string): string | null {
  const chars = [...query];
  return chars.length > 0 && chars.every((c) => c === chars[0]) ? chars[0] : null;
}

/**
 * 首字母跳行：返回匹配行的下标，没有匹配返回 -1。
 * - 不分大小写（toLocaleLowerCase），按标签开头比对（忽略开头空白）；
 * - 多字符查询从 from 本身开始找（继续打字时停在当前匹配上），找到尾再从头绕回；
 * - 只有一个重复字符时从 from 的下一行开始找，所以连按同一个字母会依次轮换匹配项。
 */
export function matchTypeahead(
  labels: readonly string[],
  query: string,
  from: number,
  isDisabled: (i: number) => boolean,
): number {
  const count = labels.length;
  if (!query || count === 0) return -1;
  const single = repeatedChar(query);
  const needle = (single ?? query).toLocaleLowerCase();
  const start = single != null ? from + 1 : Math.max(from, 0);
  for (let n = 0; n < count; n++) {
    const i = (((start + n) % count) + count) % count;
    if (isDisabled(i)) continue;
    if (labels[i].trimStart().toLocaleLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

/** 首字母查询缓冲：timeoutMs 内连续敲的字拼在一起，超时后从头开始。时间由调用方传入，方便测试。 */
export function createTypeahead(timeoutMs = 500): {
  push(ch: string, now: number): string;
  /** 现在还在「连续输入」窗口里吗（空格这时算查询的一部分，不算「选中」） */
  pending(now: number): boolean;
  reset(): void;
} {
  let buffer = "";
  let last = -Infinity;
  return {
    push(ch, now) {
      buffer = now - last <= timeoutMs ? buffer + ch : ch;
      last = now;
      return buffer;
    },
    pending(now) {
      return buffer !== "" && now - last <= timeoutMs;
    },
    reset() {
      buffer = "";
      last = -Infinity;
    },
  };
}

export type SelectKeyAction =
  | { type: "none" }
  | { type: "open"; active: number }
  | { type: "move"; active: number }
  | { type: "commit"; index: number }
  | { type: "close" }
  | { type: "typeahead"; char: string };

/** 可打印字符：单个码位，且没按 Ctrl / ⌘（那是快捷键） */
function printable(e: { key: string; ctrlKey?: boolean; metaKey?: boolean }): boolean {
  return !e.ctrlKey && !e.metaKey && [...e.key].length === 1;
}

/**
 * 下拉触发器上一次按键的含义（APG 的 select-only combobox；焦点始终留在触发器上）。
 *
 * 收起时：↓ / ↑ / Alt+↓ / Enter / 空格 打开并高亮当前选中项（没有就第一个可用项）；
 *        Home / End 打开并高亮第一个 / 最后一个；可打印字符打开并按首字母跳。
 * 展开时：↑↓ Home End PgUp PgDn 挪高亮（不回绕）；Enter、空格（不在连续输入中时）、Alt+↑ 选中并收起；
 *        Esc 收起；Tab 收起但**不选中**，焦点照常移走；可打印字符按首字母跳。
 * 输入法合成中、Ctrl / ⌘ 组合键一律不处理。
 */
export function selectKeyAction(
  s: {
    open: boolean;
    active: number;
    selected: number;
    count: number;
    isDisabled: (i: number) => boolean;
    /** 首字母查询还在连续输入窗口里（这时空格是查询的一部分） */
    typing?: boolean;
  },
  e: { key: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean },
): SelectKeyAction {
  if (e.isComposing || e.key === "Process") return { type: "none" };
  const { open, active, selected, count, isDisabled } = s;
  const usable = (i: number) => i >= 0 && i < count && !isDisabled(i);

  if (!open) {
    if (e.ctrlKey || e.metaKey) return { type: "none" };
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      if (count === 0) return { type: "none" };
      return { type: "open", active: usable(selected) ? selected : moveActive(-1, "Home", count, isDisabled) };
    }
    if (e.key === "Home" || e.key === "End") {
      if (count === 0) return { type: "none" };
      return { type: "open", active: moveActive(-1, e.key, count, isDisabled) };
    }
    if (!e.altKey && printable(e)) return { type: "typeahead", char: e.key };
    return { type: "none" };
  }

  switch (e.key) {
    case "Escape":
    case "Tab":
      return { type: "close" };
    case "Enter":
      return usable(active) ? { type: "commit", index: active } : { type: "close" };
    case " ":
      if (s.typing) return { type: "typeahead", char: " " };
      return usable(active) ? { type: "commit", index: active } : { type: "close" };
    case "ArrowUp":
      if (e.altKey) return usable(active) ? { type: "commit", index: active } : { type: "close" };
      break;
  }
  if (e.ctrlKey || e.metaKey) return { type: "none" };
  if (NAV_KEYS.has(e.key)) return { type: "move", active: moveActive(active, e.key as NavKey, count, isDisabled) };
  if (!e.altKey && printable(e)) return { type: "typeahead", char: e.key };
  return { type: "none" };
}
