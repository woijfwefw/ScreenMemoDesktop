/**
 * 截图后的复核（复审 guard-engine#4）。截图前按前台窗口判断过（被排除的应用、浏览器守卫），可从读前台到原生助手真正抓到像素
 * 之间有几十到几百毫秒，期间用户可能 Alt+Tab 到停在排除网站的浏览器，或者被排除的应用（密码管理器）。
 * 以前只在截图前的前台是浏览器时才复核，从别的应用切过去的那一帧会照存，还记在原来那个应用名下，排除规则和 AI 筛选都认不出。
 * 现在不管截图前是什么都再读一次前台：
 *   - 换了应用：这一帧可能是前后任何一边的画面，丢掉（下一轮按新的前台正常判断，只少这一帧）；
 *   - 同一个应用：按截完时的前台再判断一次（被排除的应用、浏览器里切到了排除的网站 / 无痕窗口都丢掉）。
 *     窗口标题变了不算换应用：有的应用标题一直在变（计时、未读数），丢掉会让它一直截不到。
 * 帧仍按截图前的前台记应用和标题：应用核对过是同一个。
 */

/** pid：前台窗口所属的进程（原生助手给，浏览器守卫用它认出刚启动的浏览器；可能没有） */
export type Frontmost = { appId: string | null; windowTitle: string | null; pid?: number };

/** 截完图后这一帧还能不能存；allowed 和截图前用的是同一个判断（没被排除、浏览器守卫不拦） */
export function keepCapturedFrame(before: Frontmost, after: Frontmost, allowed: (app: Frontmost) => boolean): boolean {
  if (after.appId !== before.appId) return false;
  return allowed(after);
}
