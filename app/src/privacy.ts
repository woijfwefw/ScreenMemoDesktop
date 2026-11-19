/**
 * 隐私遮挡（侧栏底部的眼睛按钮）：一键把截图和「从屏幕 / 活动里来的个人内容」模糊掉，方便截图展示产品。
 *
 * 和设置里的「隐私模式」不是一回事：那个在 mediaPrivacy.ts，只模糊 OCR 命中敏感词的帧，
 * 写 <html data-privacy-mode>、存 sm_media_protection。这里写 <html data-privacy="on">、存 sm_privacy，
 * 样式全在 privacy.css（每条规则都挂在 :root[data-privacy="on"] 下）。
 *
 * CSS 管不到系统原生的 title 气泡：悬停时 Chromium 把 title 原样画在系统层，截图会把它一起拍进去。
 * 所以开启期间，title 里带个人内容的元素（PRIVATE_TITLE_SELECTORS）把 title 暂存进 data-privacy-title，
 * 原处留一个空的 title=""（空 title = 没有提示，也挡住祖先的 title 冒出来），关闭时原样放回；
 * 之后新渲染的节点、React 改了 title 的节点由 MutationObserver 接着收。
 * 留占位而不是删掉 title：React 把 title 改成 undefined 时会 removeAttribute，占位在才会有 MutationRecord，
 * 放回时也认得出「期间 React 已经把 title 拿掉了」，不会把旧的个人内容写回一个不该有提示的元素上。
 * 只收这份名单里的：按钮说明这类 UI 提示照常显示。
 */
import { useSyncExternalStore } from "react";

export const PRIVACY_KEY = "sm_privacy";
export const PRIVACY_TITLE_ATTR = "data-privacy-title";

/** title 里带窗口标题 / 动态标题 / 网址 / 设备名 / 备注 / 对话标题等个人内容的元素 */
export const PRIVATE_TITLE_SELECTORS = [
  // 时间线 / 收藏 / 应用详情的帧卡片：窗口标题、OCR 首行、备注
  ".fc-sub[title]",
  ".fc-note-ind[title]",
  // 时间线：小时标题右侧的动态标题 + 摘要；搜索条「问 AI」里带着搜索词
  ".tp-hour-event[title]",
  ".tp-ask-search[title]",
  // 今日动态
  ".ta-ev[title]",
  // 查看器：信息里的窗口 / 网页 / 设备，「打开那一段动态」
  ".vw-kv-window[title]",
  ".vw-kv-page[title]",
  ".vw-kv-device[title]",
  ".vw-goto-seg[title]",
  // 外壳：AI 对话标题面包屑、设备菜单。
  // 图标栏 logo 按钮（设备名）和后台归纳按钮（流式尾巴）不在这里：Sidebar.tsx 开着时直接换成不带个人内容的提示，
  // 收掉的话它们在图标栏里连可读名字都没了
  ".sh-crumb-tail[title]",
  ".sh-pop-device .sh-cmd-item[title]",
  // 应用详情：窗口筛选、常用窗口、相关动态
  ".ap-tab.win[title]",
  ".ap-win[title]",
  ".ap-ev[title]",
  // 动态
  ".dy-ttl[title]",
  ".dy-dr-title[title]",
  ".dy-ticker[title]",
  ".dy-mg[title]",
  ".dy-spin[title]",
  ".dy-flags .fi[title]",
  ".dy-ent[title]",
  ".dy-keys .dt[title]",
  ".dy-og[title]",
  // 设置 › 浏览器：排除的网站
  ".set-bw-site-name[title]",
  // AI 助手
  ".air-row-main[title]",
  ".air-toast-text[title]",
  ".aic-ctx-c[title]",
  ".aic-att-line[title]",
  ".aic-chip[title]",
  // 动态范围 chip 上的 ×：「移除「动态标题」」；「将带上：…」整行的提示里也有动态标题
  ".aic-chip:has(> .lucide-activity) .aic-x[title]",
  ".aic-carry-tx[title]",
  ".aic-tpl-main[title]",
  ".aic-fav[title]",
  ".aic-menu .sh-cmd-item[title]",
  ".aih-tpl-item[title]",
  ".aia-grp-q[title]",
  // 模型上下文：工具结果每一行的名字、之前每一轮的提问（单行省略，完整文字在提示里）
  ".aia-cx-step-l[title]",
  ".aia-cx-hq[title]",
  ".aia-web[title]",
  ".aia-ev[title]",
  ".aim-web[title]",
  // D03 正文：动态 chip / 议程时段的提示是动态标题；时刻 chip 悬停预览卡里省略的窗口标题
  ".aim-tc-seg[title]",
  ".aim-ag-t[title]",
  ".aim-pv-win[title]",
  // 来源 Day One 行：动态标题（单行省略，完整标题在提示里）
  ".aim-src-seg-t[title]",
  // 过程（D03）：省略的关键词 / 步骤标签若带完整文字的提示，同样收起（工具行开关的提示是固定文案，不收）
  ".aip-q[title]",
  ".aip-step-label[title]",
  // 过程表（S05）：单行省略的个人内容格（标题、窗口标题、描述、原话…）完整文字在 title 上；表上方一行的动态标题 / AI 的理由
  ".stb-private[title]",
  ".stb-lift-t[title]",
] as const;
export const PRIVATE_TITLE_SELECTOR = PRIVATE_TITLE_SELECTORS.join(", ");

/* ---------------- 原生 title 气泡 ---------------- */

/** 测试里用假元素：只需要这几样 */
type TitleEl = Pick<Element, "getAttribute" | "setAttribute" | "removeAttribute" | "hasAttribute" | "matches" | "querySelectorAll">;

const select = (scope: TitleEl, sel: string): TitleEl[] => {
  try {
    return Array.from(scope.querySelectorAll(sel) as ArrayLike<TitleEl>);
  } catch {
    // 选择器写错不能让整个开关失灵：样式照样生效，只是气泡没收
    return [];
  }
};
const matches = (el: TitleEl, sel: string): boolean => {
  try {
    return el.matches(sel);
  } catch {
    return false;
  }
};

const stash = (el: TitleEl) => {
  const title = el.getAttribute("title");
  // 没有 / 空的（含自己留的占位）：没东西可收
  if (!title) return;
  el.setAttribute(PRIVACY_TITLE_ATTR, title);
  el.setAttribute("title", "");
};

/** 收起之后 React 把 title 拿掉了（prop 变成 undefined → removeAttribute 删了占位）：暂存的旧值作废 */
const dropStale = (el: TitleEl) => {
  if (el.hasAttribute(PRIVACY_TITLE_ATTR) && !el.hasAttribute("title")) el.removeAttribute(PRIVACY_TITLE_ATTR);
};

/** 把 scope（含自己）里带个人内容的 title 收起来 */
export function hidePrivateTitles(scope: TitleEl) {
  if (matches(scope, PRIVATE_TITLE_SELECTOR)) stash(scope);
  select(scope, PRIVATE_TITLE_SELECTOR).forEach(stash);
}

/**
 * 放回收起来的 title：只放回占位 "" 还在的。期间 React 写了新 title 的以新的为准；
 * 期间 React 把 title 拿掉了的（占位没了）不放回 —— 不然这个元素会一直挂着旧的个人内容，直到 React 下次写 title
 */
export function restorePrivateTitles(scope: TitleEl) {
  const sel = `[${PRIVACY_TITLE_ATTR}]`;
  const els = matches(scope, sel) ? [scope, ...select(scope, sel)] : select(scope, sel);
  for (const el of els) {
    const saved = el.getAttribute(PRIVACY_TITLE_ATTR);
    el.removeAttribute(PRIVACY_TITLE_ATTR);
    if (saved != null && el.getAttribute("title") === "") el.setAttribute("title", saved);
  }
}

/** MutationObserver 的回调（导出给测试）：新插入的子树、title / class 变了的元素都重新过一遍名单 */
export function onPrivacyMutations(records: ReadonlyArray<Pick<MutationRecord, "type" | "target" | "addedNodes">>) {
  for (const r of records) {
    if (r.type === "childList") {
      r.addedNodes.forEach((n) => {
        if (n.nodeType === 1) hidePrivateTitles(n as unknown as TitleEl);
      });
    } else if (r.type === "attributes") {
      // 自己刚写的占位 "" 也会进来：stash 跳过空 title，什么也不做
      const el = r.target as unknown as TitleEl;
      dropStale(el);
      hidePrivateTitles(el);
    }
  }
}

let observer: MutationObserver | null = null;

function watchTitles(next: boolean) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (next) {
    hidePrivateTitles(root);
    if (!observer && typeof MutationObserver === "function") {
      observer = new MutationObserver(onPrivacyMutations);
      observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["title", "class"] });
    }
  } else {
    observer?.disconnect();
    observer = null;
    restorePrivateTitles(root);
  }
}

/* ---------------- 开关 store ---------------- */

const readStored = (): boolean => {
  try {
    return localStorage.getItem(PRIVACY_KEY) === "on";
  } catch {
    return false;
  }
};

let current = readStored();
const listeners = new Set<() => void>();

function apply(next: boolean) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (next) root.dataset.privacy = "on";
  else delete root.dataset.privacy;
  watchTitles(next);
}

export const privacyOn = (): boolean => current;

export function setPrivacy(next: boolean) {
  // 存储被禁 / 配额满：只在本次会话生效，模糊照样开
  try {
    localStorage.setItem(PRIVACY_KEY, next ? "on" : "off");
  } catch {
    /* ignore */
  }
  if (next === current) return;
  current = next;
  apply(next);
  listeners.forEach((fn) => fn());
}

export const togglePrivacy = () => setPrivacy(!current);

/** 模块级 subscribe：每次渲染传同一个函数，React 才不会每次提交后退订再重订 */
export const subscribePrivacy = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** 组件里订阅开关（侧栏按钮的按下态） */
export function usePrivacy(): boolean {
  return useSyncExternalStore(subscribePrivacy, privacyOn, () => false);
}

let initialized = false;

/** 应用启动时恢复（App.tsx 模块顶层，和 initTheme 一起，React 首次渲染前就挂好属性） */
export function initPrivacy() {
  current = readStored();
  apply(current);
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  // 另一个窗口改了开关：跟着变
  window.addEventListener("storage", (event) => {
    if (event.key !== PRIVACY_KEY) return;
    const next = readStored();
    if (next === current) return;
    current = next;
    apply(next);
    listeners.forEach((fn) => fn());
  });
}
