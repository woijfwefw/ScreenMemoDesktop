/**
 * 日记卡片上的两处「放不下就折叠」：时间节点最多两排（末尾「+N 步」）、敏感操作一行（末尾「· +N」）。
 *
 * 容器写 data-fit="行数"、data-fmt="chips|flags"，条目写 data-fi，末尾的计数写 data-fmore。
 * 做法：先全部显示，一次读完每条的位置，再一次写回隐藏哪些——多个容器一起量时读写各一轮，不来回抖布局。
 * 卡片挂载 / 内容变了时量它自己（useLayoutEffect，绘制前完成，不闪）；列表宽度变了（打开详情、拖窗口）时
 * 由页面的一个 ResizeObserver 统一重量：先量屏幕附近的，其余空闲时分批量。
 */
import { tf } from "../../i18n";

type Plan = { keep: number; total: number };

/** 一行（敏感操作）：不折行、放不下的往后藏；量的时候所有条目按自然宽度排（data-measuring 让 CSS 别压缩第一条） */
const isLine = (box: HTMLElement) => (Number(box.dataset.fit) || 1) === 1;

function prepare(box: HTMLElement) {
  for (const el of box.querySelectorAll<HTMLElement>("[data-fi],[data-fmore]")) el.hidden = false;
  if (isLine(box)) box.dataset.measuring = "";
}

function measure(box: HTMLElement): Plan | null {
  const items = Array.from(box.querySelectorAll<HTMLElement>("[data-fi]"));
  const more = box.querySelector<HTMLElement>("[data-fmore]");
  if (!items.length) return null;
  const rows = Math.max(1, Number(box.dataset.fit) || 1);
  const width = box.clientWidth;
  if (!(width > 0)) return null;
  const gap = parseFloat(getComputedStyle(box).columnGap) || 0;
  const moreW = more ? more.offsetWidth : 0;
  if (isLine(box)) {
    // 一行：第一个放不下的往后都藏；计数也得放得下（第一条总留着，它自己省略）
    const right = (el: HTMLElement) => el.offsetLeft + el.offsetWidth;
    let keep = items.findIndex((el) => right(el) > width + 0.5);
    if (keep < 0) return { keep: items.length, total: items.length };
    keep = Math.max(1, keep);
    while (keep > 1 && right(items[keep - 1]) + gap + moreW > width + 0.5) keep--;
    return { keep, total: items.length };
  }
  // 行号：按 offsetTop 去重（同一排的条目 offsetTop 相同，容差 2px）
  const tops: number[] = [];
  const rowOf = items.map((el) => {
    const top = el.offsetTop;
    let r = tops.findIndex((x) => Math.abs(x - top) <= 2);
    if (r < 0) {
      tops.push(top);
      tops.sort((a, b) => a - b);
      r = tops.indexOf(top);
    }
    return top;
  });
  const rowIndex = (top: number) => tops.findIndex((x) => Math.abs(x - top) <= 2);
  let keep = rowOf.findIndex((top) => rowIndex(top) >= rows);
  if (keep < 0) return { keep: items.length, total: items.length };
  // 计数也得放进最后一排：放不下就再藏一条
  while (keep > 0) {
    const last = items[keep - 1];
    if (rowIndex(rowOf[keep - 1]) < rows - 1) break; // 最后一排是空的：计数自己占一排的开头
    if (last.offsetLeft + last.offsetWidth + gap + moreW <= width + 0.5) break;
    keep--;
  }
  return { keep, total: items.length };
}

function apply(box: HTMLElement, plan: Plan | null) {
  delete box.dataset.measuring;
  const items = box.querySelectorAll<HTMLElement>("[data-fi]");
  const more = box.querySelector<HTMLElement>("[data-fmore]");
  if (!plan || plan.keep >= plan.total) {
    if (more) more.hidden = true;
    return;
  }
  items.forEach((el, i) => {
    el.hidden = i >= plan.keep;
  });
  if (more) {
    const n = plan.total - plan.keep;
    more.textContent = box.dataset.fmt === "chips" ? tf("+{n} 步", { n }) : `· +${n}`;
    more.hidden = false;
  }
}

/** 量一组容器：先全部显示，再一起读，再一起写 */
export function fitBoxes(boxes: readonly HTMLElement[]) {
  if (!boxes.length) return;
  boxes.forEach(prepare);
  const plans = boxes.map(measure);
  boxes.forEach((b, i) => apply(b, plans[i]));
}

/**
 * 列表宽度变了：屏幕上（上下各多一屏）的卡片马上量，其余空闲时每批 12 张地量。返回取消函数。
 * root = 滚动容器（判断「屏幕附近」用）。
 */
export function refitAll(list: HTMLElement, root: HTMLElement | null): () => void {
  const boxes = Array.from(list.querySelectorAll<HTMLElement>("[data-fit]"));
  if (!boxes.length) return () => {};
  const vh = root?.clientHeight ?? window.innerHeight;
  const top = root?.getBoundingClientRect().top ?? 0;
  const near: HTMLElement[] = [];
  const later: HTMLElement[] = [];
  for (const b of boxes) {
    const r = b.getBoundingClientRect();
    (r.bottom > top - vh && r.top < top + 2 * vh ? near : later).push(b);
  }
  fitBoxes(near);
  let cancelled = false;
  let handle = 0;
  const idle = (fn: () => void) =>
    typeof window.requestIdleCallback === "function" ? window.requestIdleCallback(fn, { timeout: 1000 }) : window.setTimeout(fn, 50);
  const step = () => {
    if (cancelled || !later.length) return;
    fitBoxes(later.splice(0, 24).filter((b) => b.isConnected));
    handle = idle(step);
  };
  handle = idle(step);
  return () => {
    cancelled = true;
    if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(handle);
    else window.clearTimeout(handle);
  };
}
