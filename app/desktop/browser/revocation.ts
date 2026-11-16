/**
 * 「设置 › 浏览器」断开之后，让已经在运行的宿主立刻停下（复审 settings#1）。
 *
 * 只删注册表项 / 清单拦不住已经连着的宿主：浏览器拉起的进程照样运行，扩展的 Native Messaging 端口一直开着
 * （MV3 里打开的端口让 Service Worker 保活），要等浏览器彻底退出才会断，期间照常记录，图标也不会变红。
 * 所以主进程（browser-integration.ts）断开时在 <数据目录>/browser-host/revoked.json 写一个断开标记，
 * 列出现在找不到本应用注册的浏览器品牌；宿主（host.ts）在收到每条消息、每 5 秒的定时检查、以及这个目录有变化时读它：
 * 自己的品牌被断开了，就回一条 policy（enabled: false，扩展不再排队）和一条非致命 error，在录制就写 disconnect 收尾，
 * 然后退出。扩展重连时浏览器找不到宿主，工具栏图标显示红色「!」。重新连接（browser_register）时把重新注册上的品牌去掉。
 *
 * 品牌：四个有自己注册的浏览器（chrome / edge / chromium / brave）按各自的查找顺序判断（Edge 会退回读 Chromium、Chrome 的）。
 * 扩展认不出品牌的 Chromium 系浏览器（Arc、360、Thorium 等）在 hello 里也报 chromium（background.js detectBrowser 的最后一步），
 * 宿主分不清它们和真正的 Chromium，也不知道它们读的是 Chromium 还是 Chrome 的键，所以一律按 Chromium 自己的注册判断：
 *   - 断开 Chromium（设置页它们就显示在 Chromium 一行）：一起停，哪怕其实读的是 Chrome 的键——用户断开的就是这一行。
 *     那一行没装也给「立即连接」，写回 Chromium 的注册就从标记里去掉（复审 verify:S3）；
 *   - 断开 Chrome：不停。真正的 Chromium 读自己的键，停了它，它自己的注册还在、那一行也没有「立即连接」，就连不回来了；
 *     其实读 Chrome 键的要等浏览器重启才连不上。
 * Opera、Vivaldi 等（扩展认得出、但不是这四个的品牌），以及没报品牌的来源（旧扩展），记作 others：Windows 上它们读 Google Chrome 的注册表键，
 * Chrome 的注册没了就一起停；别的平台不确定它们读哪个浏览器的目录，只在一个注册都不剩时停。一个注册都不剩时 all = true：不管什么品牌都停。
 *
 * 这里只有纯逻辑和一个读文件的小类，主进程和宿主共用；不引用 browser-integration.ts（宿主不用加载注册逻辑）。
 */
import { readFileSync } from "node:fs";

export const REVOCATION_FILE = "revoked.json";
/** 有自己注册的浏览器（和 browser-integration.ts 的 BROWSER_IDS 是同一组，测试会检查） */
export const REGISTERED_BRANDS = ["chrome", "edge", "chromium", "brave"] as const;
export type RegisteredBrand = typeof REGISTERED_BRANDS[number];
/** Windows 上 Opera、Vivaldi 等借用哪个浏览器的注册 */
export const WINDOWS_BORROWED_REGISTRATION: RegisteredBrand = "chrome";

export type Revocation = {
  /** 一个注册都不剩：所有宿主都停 */
  all: boolean;
  /** 被断开的、有自己注册的浏览器 */
  brands: RegisteredBrand[];
  /** Opera、Vivaldi 等借用注册的浏览器（和没报品牌的来源）也被断开；报 chromium 的不算在这里，见文件头 */
  others: boolean;
  at: number | null;
};

const isRegisteredBrand = (value: unknown): value is RegisteredBrand => REGISTERED_BRANDS.includes(value as RegisteredBrand);

/** 标记文件的内容；没有、读不懂或者什么都没断开时为 null */
export function parseRevocation(text: string | null): Revocation | null {
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const brands = Array.isArray(r.brands) ? [...new Set(r.brands.filter(isRegisteredBrand))] : [];
  const revocation: Revocation = {
    all: r.all === true,
    brands,
    others: r.others === true,
    at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : null,
  };
  return isEmpty(revocation) ? null : revocation;
}

export function serializeRevocation(revocation: Revocation): string {
  return `${JSON.stringify({ v: 1, all: revocation.all, brands: revocation.brands, others: revocation.others, at: revocation.at })}\n`;
}

function isEmpty(revocation: Revocation): boolean {
  return !revocation.all && !revocation.others && revocation.brands.length === 0;
}

/** brand：宿主从扩展的 hello 里拿到的品牌（record.ts browserName），没报或格式不对时 null；扩展认不出品牌时报的是 chromium */
export function isRevoked(revocation: Revocation | null, brand: string | null): boolean {
  if (!revocation) return false;
  if (revocation.all) return true;
  return isRegisteredBrand(brand) ? revocation.brands.includes(brand) : revocation.others;
}

/**
 * 断开之后写的标记：registered(b) = 这个浏览器按自己的查找顺序还能找到本应用的注册。
 * borrowed：Opera 等借用的注册（Windows 上是 chrome）；不知道时（macOS / Linux）为 null，others 只在一个注册都不剩时断开。
 * 什么都没断开返回 null。
 */
export function revocationFor(registered: (brand: RegisteredBrand) => boolean, borrowed: RegisteredBrand | null, at: number): Revocation | null {
  const missing = REGISTERED_BRANDS.filter((brand) => !registered(brand));
  const all = missing.length === REGISTERED_BRANDS.length;
  const revocation: Revocation = { all, brands: missing, others: all || (borrowed !== null && missing.includes(borrowed)), at };
  return isEmpty(revocation) ? null : revocation;
}

/**
 * 重新注册之后（以及每次读状态时自愈）：只保留现在仍然找不到注册的品牌，只减不加；什么都不剩返回 null。
 * 一个注册都不剩（all）之后又注册了一部分：换成具体的品牌。
 */
export function narrowRevocation(
  revocation: Revocation,
  registered: (brand: RegisteredBrand) => boolean,
  borrowed: RegisteredBrand | null,
): Revocation | null {
  if (revocation.all) {
    if (REGISTERED_BRANDS.every((brand) => !registered(brand))) return revocation;
    return revocationFor(registered, borrowed, revocation.at ?? 0);
  }
  const brands = revocation.brands.filter((brand) => !registered(brand));
  const others = revocation.others && (borrowed === null || !registered(borrowed));
  const next: Revocation = { all: false, brands, others, at: revocation.at };
  return isEmpty(next) ? null : next;
}

export function sameRevocation(a: Revocation | null, b: Revocation | null): boolean {
  if (a === null || b === null) return a === b;
  return a.all === b.all && a.others === b.others && a.brands.length === b.brands.length && a.brands.every((brand) => b.brands.includes(brand));
}

/** 宿主这边：读标记文件判断自己的品牌有没有被断开。读不到（没有文件、正在改名）按没断开算，下次再读 */
export class RevocationCheck {
  constructor(
    private readonly file: string,
    private readonly read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  ) {}

  revoked(brand: string | null): boolean {
    let text: string;
    try {
      text = this.read(this.file);
    } catch {
      return false;
    }
    return isRevoked(parseRevocation(text), brand);
  }
}

/**
 * 被断开时宿主回给扩展的两条消息：policy 让扩展别再发、也别排队（重连上之前的事件都不留），error 说明原因（随后退出）。
 * policy.reason 用单独的 revoked（复审 host-ext#3）：以前借用 disabled，弹窗把之后没发的事件记成「已关闭」，
 * 像是用户关了「接收浏览器扩展的网页记录」。0.2.x 扩展只看 enabled 为 false，照样不发、不排队。
 */
export function revokedReplies(policy: { skipIncognito: boolean; recordDownloads: boolean }): unknown[] {
  return [
    { type: "policy", policy: { enabled: false, skipIncognito: policy.skipIncognito, recordDownloads: policy.recordDownloads, reason: "revoked" } },
    { type: "error", code: "revoked", message: "disconnected in ScreenMemo settings", fatal: false },
  ];
}
