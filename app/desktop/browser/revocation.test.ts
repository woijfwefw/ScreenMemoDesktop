/**
 * 「设置 › 浏览器」断开后让运行中的宿主停下的断开标记（复审 settings#1），以及宿主状态文件里新加的提示字段
 * （跳过的消息不再记成一直挂着的「最近错误」，复审 host#2）。用临时数据目录和内存库，不碰真实数据目录。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_IDS } from "../browser-integration.js";
import { openDatabase } from "../shared/db.js";
import {
  isRevoked,
  narrowRevocation,
  parseRevocation,
  REGISTERED_BRANDS,
  RevocationCheck,
  REVOCATION_FILE,
  revocationFor,
  revokedReplies,
  serializeRevocation,
  type RegisteredBrand,
} from "./revocation.js";
import { HostSession, type HostStatus } from "./session.js";

const only = (...brands: RegisteredBrand[]) => (brand: RegisteredBrand) => brands.includes(brand);

describe("断开标记", () => {
  it("和 browser-integration 的四个浏览器是同一组", () => {
    expect([...REGISTERED_BRANDS].sort()).toEqual([...BROWSER_IDS].sort());
  });

  it("断开 Chrome：Chrome 和借用它的 Opera / Vivaldi 停，Edge（自己的键还在）不停；只在 Windows 上知道借用的是 Chrome", () => {
    const windows = revocationFor(only("edge", "chromium", "brave"), "chrome", 5)!;
    expect(windows).toEqual({ all: false, brands: ["chrome"], others: true, at: 5 });
    expect(["chrome", "opera", "vivaldi", null].map((brand) => isRevoked(windows, brand))).toEqual([true, true, true, true]);
    expect(["edge", "chromium", "brave"].map((brand) => isRevoked(windows, brand))).toEqual([false, false, false]);
    // macOS / Linux：不知道 Opera 等读哪个浏览器的目录，只在一个注册都不剩时停
    expect(revocationFor(only("edge", "chromium", "brave"), null, 5)).toEqual({ all: false, brands: ["chrome"], others: false, at: 5 });
  });

  it("扩展认不出品牌的 Chromium 系浏览器也报 chromium：按 Chromium 自己的注册判断（复审 verify:S3）", () => {
    // 断开 Chrome：真正的 Chromium 读自己的键，它的注册还在，不能停（停了就连不回来）
    const chromeGone = revocationFor(only("edge", "chromium", "brave"), "chrome", 5)!;
    expect(isRevoked(chromeGone, "chromium")).toBe(false);
    // 断开 Chromium 那一行：显示在这一行的都停，哪怕其实读的是还在的 Chrome 键
    const chromiumGone = revocationFor(only("chrome", "edge", "brave"), "chrome", 6)!;
    expect(chromiumGone).toEqual({ all: false, brands: ["chromium"], others: false, at: 6 });
    expect(["chromium", "chrome", "opera", null].map((brand) => isRevoked(chromiumGone, brand))).toEqual([true, false, false, false]);
    // 那一行的「立即连接」只写回 Chromium 的注册：标记删掉，它们连得回来
    expect(narrowRevocation(chromiumGone, only(...REGISTERED_BRANDS), "chrome")).toBeNull();
  });

  it("一个注册都不剩：所有宿主都停；什么都没断开时不写标记", () => {
    const all = revocationFor(only(), "chrome", 1)!;
    expect(all.all).toBe(true);
    expect(isRevoked(all, "brave")).toBe(true);
    expect(isRevoked(all, null)).toBe(true);
    expect(revocationFor(only(...REGISTERED_BRANDS), "chrome", 1)).toBeNull();
    expect(isRevoked(null, "chrome")).toBe(false);
  });

  it("写出去再读回来一样；读不懂、空的标记当作没断开", () => {
    const revocation = revocationFor(only("brave"), "chrome", 42)!;
    expect(parseRevocation(serializeRevocation(revocation))).toEqual(revocation);
    expect(parseRevocation(null)).toBeNull();
    expect(parseRevocation("{half")).toBeNull();
    expect(parseRevocation("[]")).toBeNull();
    expect(parseRevocation(JSON.stringify({ all: false, brands: ["opera", 3], others: false }))).toBeNull();
    expect(parseRevocation(JSON.stringify({ brands: ["edge", "edge", "opera"] }))).toEqual({ all: false, brands: ["edge"], others: false, at: null });
  });

  it("重新注册后去掉重新注册上的品牌（只减不加），什么都不剩时删掉标记", () => {
    const disconnected = revocationFor(only("brave"), "chrome", 1)!; // 断开 Edge（带 fallback）后
    expect(disconnected).toMatchObject({ brands: ["chrome", "edge", "chromium"], others: true });
    // Chrome 行「立即连接」：Chrome 回来了，Opera 也跟着能连；Edge 没有自己的键时会读 Chrome 的，也回来了
    expect(narrowRevocation(disconnected, only("brave", "chrome", "edge"), "chrome")).toEqual({ all: false, brands: ["chromium"], others: false, at: 1 });
    // 别的品牌没重新注册上之前不动；不会加进原来没断开的品牌
    expect(narrowRevocation({ all: false, brands: ["edge"], others: false, at: 1 }, only(), "chrome")).toEqual({ all: false, brands: ["edge"], others: false, at: 1 });
    expect(narrowRevocation(disconnected, only(...REGISTERED_BRANDS), "chrome")).toBeNull();
    // 全部断开之后只连回 Edge：换成具体的品牌
    const all = revocationFor(only(), "chrome", 9)!;
    expect(narrowRevocation(all, only(), "chrome")).toBe(all);
    expect(narrowRevocation(all, only("edge"), "chrome")).toEqual({ all: false, brands: ["chrome", "chromium", "brave"], others: true, at: 9 });
  });

  it("宿主读标记：没有文件、读的时候出错按没断开算", () => {
    const dir = mkdtempSync(join(tmpdir(), "sm-revoke-"));
    try {
      const file = join(dir, REVOCATION_FILE);
      const check = new RevocationCheck(file);
      expect(check.revoked("chrome")).toBe(false);
      writeFileSync(file, serializeRevocation(revocationFor(only("edge", "chromium", "brave"), "chrome", 1)!));
      expect(check.revoked("chrome")).toBe(true);
      expect(check.revoked("opera")).toBe(true);
      expect(check.revoked("edge")).toBe(false);
      expect(new RevocationCheck(file, () => { throw new Error("EBUSY"); }).revoked("chrome")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("被断开时回给扩展：先关掉记录（扩展不再排队），再说明原因；都不是致命错误；原因不借用「关了接收」的 disabled（复审 host-ext#3）", () => {
    expect(revokedReplies({ skipIncognito: true, recordDownloads: false })).toEqual([
      { type: "policy", policy: { enabled: false, skipIncognito: true, recordDownloads: false, reason: "revoked" } },
      { type: "error", code: "revoked", message: "disconnected in ScreenMemo settings", fatal: false },
    ]);
  });
});

/* ---------------- 宿主状态文件里的提示字段 ---------------- */

const SOURCE = "11111111-2222-3333-4444-555555555555";
let dir: string;
let db: DatabaseSync;
let clock: number;

const status = (): HostStatus => JSON.parse(readFileSync(join(dir, "browser-host", `${SOURCE}.status`), "utf8"));
function session() {
  return new HostSession({ dataDir: dir, db, send: () => {}, now: () => clock, pid: 4242, env: {}, log: () => {} });
}
const hello = { type: "hello", v: 2, source: SOURCE, browser: "edge", browserVersion: "157", extensionVersion: "0.2.0", incognitoAllowed: true };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-host-notice-"));
  db = openDatabase(":memory:");
  clock = new Date(2026, 10, 14, 12, 0, 0).getTime();
  writeFileSync(join(dir, "engine.heartbeat"), String(clock));
});
afterEach(() => {
  try {
    db.close();
  } catch {
    // 已关闭
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("宿主状态文件的提示字段", () => {
  it("跳过的消息只计数、记时间，不写成「最近错误」，状态文件立刻更新", () => {
    const s = session();
    s.handle(hello);
    expect(status()).toMatchObject({ skippedMessages: 0, skippedAt: null, revocable: true, revoked: false, error: null });
    clock += 1000;
    s.noteSkipped();
    s.noteSkipped();
    expect(status()).toMatchObject({ skippedMessages: 2, skippedAt: clock, error: null, errorCode: null });
  });

  it("在设置里被断开：收尾的状态文件写明 revoked，连接标成断开，在录制就写 disconnect", () => {
    const s = session();
    s.handle(hello);
    s.noteRevoked();
    s.shutdown();
    expect(status()).toMatchObject({ connected: false, revoked: true });
    const kinds = (db.prepare("SELECT kind FROM browser_events ORDER BY id").all() as { kind: string }[]).map((r) => r.kind);
    expect(kinds).toEqual(["hello", "disconnect"]);
  });

  it("hello 时就已经被断开（复审 host-ext#2）：不开会话、不写库，状态文件在原来的内容上记下断开过、没连着", () => {
    // 上次连着时写下的状态文件（扩展版本、最近活动）
    const first = session();
    first.handle(hello);
    first.handle({ type: "event", event: { kind: "tab_activated", ts: clock, focused: true, tab: { id: 1, windowId: 1, active: true, url: "https://a.example/", title: "A" } } });
    first.shutdown();
    const before = status();
    expect(before).toMatchObject({ connected: false, revoked: false, extensionVersion: "0.2.0" });
    const rows = () => (db.prepare("SELECT count(*) AS n FROM browser_events").get() as { n: number }).n;
    const written = rows();

    clock += 60_000;
    const s = session();
    s.noteRevokedHello(hello);
    s.noteRevoked();
    s.shutdown();
    s.handle({ type: "event", event: { kind: "tab_activated", ts: clock, focused: true, tab: { id: 1, windowId: 1, active: true, url: "https://b.example/", title: "B" } } });
    s.tick();
    expect(rows()).toBe(written);
    expect(status()).toMatchObject({
      connected: false, revoked: true, revocable: true, updatedAt: clock, browser: "edge", extensionVersion: "0.2.0", lastEventAt: before.lastEventAt, source: SOURCE,
    });

    // 从没连上过、没给合规的实例 id：不建状态文件
    const fresh = mkdtempSync(join(tmpdir(), "sm-host-notice-"));
    try {
      const other = new HostSession({ dataDir: fresh, db, send: () => {}, now: () => clock, pid: 4242, env: {}, log: () => {} });
      other.noteRevokedHello({ ...hello, source: "x" });
      expect(existsSync(join(fresh, "browser-host"))).toBe(false);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
