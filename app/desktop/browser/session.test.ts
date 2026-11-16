/**
 * 宿主会话：什么时候写库（关闭 / 暂停 / 浏览器一定被排除时不写，说不准时只写守卫要用的行）、规则变化立即推送、按来源的状态文件、
 * 启动失败、写库失败重试。
 * 用临时数据目录和内存库，不碰真实数据目录。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { BrowserAppLookup } from "./browser-process.js";
import { HostSession, type HostStatus } from "./session.js";

const SOURCE = "11111111-2222-3333-4444-555555555555";
const T0 = new Date(2026, 10, 14, 12, 0, 0).getTime();

let dir: string;
let db: DatabaseSync;
let clock: number;
let sent: any[];

function config(value: Record<string, unknown>) {
  writeFileSync(join(dir, "config.json"), JSON.stringify(value));
}
function beat(at = clock) {
  writeFileSync(join(dir, "engine.heartbeat"), String(at));
}
function session(extra: Partial<ConstructorParameters<typeof HostSession>[0]> = {}) {
  return new HostSession({ dataDir: dir, db, send: (m) => sent.push(m), now: () => clock, pid: 4242, env: {}, log: () => {}, origin: "chrome-extension://abc/", platform: "win32", ...extra });
}
const hello = (extra: Record<string, unknown> = {}) => ({ type: "hello", v: 2, source: SOURCE, browser: "chrome", browserVersion: "157", extensionVersion: "0.2.0", incognitoAllowed: false, ...extra });
const tab = { id: 7, windowId: 1, active: true, url: "https://docs.example/", title: "Docs", incognito: false, audible: false };
const event = (kind = "tab_activated") => ({ type: "event", event: { kind, ts: clock, tab, focused: true } });
const rows = () => db.prepare("SELECT kind, session_id, url FROM browser_events ORDER BY id").all() as { kind: string; session_id: string; url: string | null }[];
const kinds = () => rows().map((r) => r.kind);
const status = (): HostStatus => JSON.parse(readFileSync(join(dir, "browser-host", `${SOURCE}.status`), "utf8"));
const policies = () => sent.filter((m) => m.type === "policy").map((m) => m.policy);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-host-"));
  db = openDatabase(":memory:");
  clock = T0;
  sent = [];
});
afterEach(() => {
  try {
    db.close();
  } catch {
    // 会话关过了
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("HostSession", () => {
  it("在录制：hello 行 → welcome（enabled）→ 事件落库；按来源写状态文件，也照旧写单个状态文件", () => {
    beat();
    const s = session();
    expect(s.handle(hello())).toBeUndefined();
    expect(sent[0]).toMatchObject({ type: "welcome", v: 2, policy: { enabled: true, skipIncognito: true, recordDownloads: false, reason: null } });
    s.handle(event());
    expect(kinds()).toEqual(["hello", "tab_activated"]);
    const st = status();
    expect(st).toMatchObject({
      pid: 4242, connected: true, browser: "chrome", browserVersion: "157", extensionVersion: "0.2.0", protocol: 2,
      incognitoAllowed: false, paused: false, reason: null, error: null, origin: "chrome-extension://abc/",
    });
    expect(existsSync(join(dir, "browser-host.status"))).toBe(true);
    clock += 11_000;
    s.handle(event("tab_updated"));
    expect(status()).toMatchObject({ written: 3, lastEventAt: clock });
  });

  it("设置里关了接收：hello / 事件 / disconnect 都不写，照常回 welcome，状态只写进状态文件", () => {
    beat();
    config({ browser_extension_enabled: false });
    const s = session();
    s.handle(hello());
    expect(sent[0]).toMatchObject({ type: "welcome", policy: { enabled: false, reason: "disabled" } });
    s.handle(event());
    s.shutdown();
    expect(kinds()).toEqual([]);
    expect(status()).toMatchObject({ connected: false, paused: true, reason: "disabled", droppedWhilePaused: 1 });
  });

  it("引擎心跳过期（停止录制 / 应用退出）：暂停；心跳恢复后 5 秒内推送 enabled，并换新 session 写 hello", () => {
    beat(T0 - 60_000);
    const s = session();
    s.handle(hello());
    expect(sent[0].policy).toMatchObject({ enabled: false, reason: "paused" });
    s.handle(event());
    expect(kinds()).toEqual([]);
    clock += 5000;
    beat();
    s.tick();
    expect(policies().at(-1)).toMatchObject({ enabled: true, reason: null });
    s.handle(event());
    expect(kinds()).toEqual(["hello", "tab_activated"]);
    // 再停：写 disconnect 收尾；再恢复：新的 session_id
    clock += 60_000;
    s.tick();
    expect(policies().at(-1)).toMatchObject({ enabled: false, reason: "paused" });
    s.handle(event());
    beat();
    s.tick();
    s.handle(event());
    const all = rows();
    expect(all.map((r) => r.kind)).toEqual(["hello", "tab_activated", "disconnect", "hello", "tab_activated"]);
    expect(all[0].session_id).toBe(all[2].session_id);
    expect(all[3].session_id).not.toBe(all[0].session_id);
    expect(all[4].session_id).toBe(all[3].session_id);
  });

  it("暂停收尾的 disconnect 带原因（paused / app_excluded / disabled）；浏览器关闭（stdin 结束）的 disconnect 不带", () => {
    const disconnects = () => (db.prepare("SELECT detail_json FROM browser_events WHERE kind = 'disconnect' ORDER BY id").all() as { detail_json: string | null }[])
      .map((r) => (r.detail_json === null ? null : JSON.parse(r.detail_json)));
    beat();
    const s = session();
    s.handle(hello());
    // 停止录制：心跳过期
    clock += 40_000;
    s.tick();
    // 恢复；再把这个浏览器加进排除的应用
    beat();
    clock += 5000;
    s.tick();
    config({ excluded_apps: ["chrome.exe"] });
    clock += 5000;
    beat();
    s.tick();
    // 恢复；再关掉接收
    config({});
    clock += 5000;
    beat();
    s.tick();
    config({ browser_extension_enabled: false });
    clock += 5000;
    beat();
    s.tick();
    // 恢复；然后浏览器关了
    config({});
    clock += 5000;
    beat();
    s.tick();
    s.shutdown();
    expect(kinds()).toEqual(["hello", "disconnect", "hello", "disconnect", "hello", "disconnect", "hello", "disconnect"]);
    expect(disconnects()).toEqual([{ reason: "paused" }, { reason: "app_excluded" }, { reason: "disabled" }, null]);
  });

  it("系统睡过、醒来时引擎先写了心跳：按 paused 收尾换新会话，推 enabled false → true 让扩展马上补发 checkpoint", () => {
    const disconnects = () => (db.prepare("SELECT detail_json FROM browser_events WHERE kind = 'disconnect' ORDER BY id").all() as { detail_json: string | null }[])
      .map((r) => (r.detail_json === null ? null : JSON.parse(r.detail_json)));
    beat();
    const s = session();
    s.handle(hello());
    s.handle(event());
    // 平常每 5 秒一次：不换
    for (let i = 0; i < 3; i += 1) {
      clock += 5000;
      beat();
      s.tick();
    }
    expect(kinds()).toEqual(["hello", "tab_activated"]);
    expect(policies()).toEqual([]);

    // 睡了 20 分钟；醒来引擎先跑、写了新心跳，宿主这才 tick
    clock += 20 * 60_000;
    beat();
    clock += 2000;
    s.tick();
    expect(kinds()).toEqual(["hello", "tab_activated", "disconnect", "hello"]);
    expect(disconnects()).toEqual([{ reason: "paused" }]);
    expect(policies()).toEqual([
      { enabled: false, skipIncognito: true, recordDownloads: false, reason: "paused" },
      { enabled: true, skipIncognito: true, recordDownloads: false, reason: null },
    ]);
    s.handle(event());
    const all = rows();
    expect(all[3].session_id).not.toBe(all[0].session_id);
    expect(all[4]).toMatchObject({ kind: "tab_activated", session_id: all[3].session_id });
    // 之后照常，不再换
    clock += 5000;
    beat();
    s.tick();
    expect(kinds()).toHaveLength(5);
    expect(policies()).toHaveLength(2);
  });

  it("睡醒后第一条是扩展的消息：同样先换会话，这条消息记进新会话；ping 之类不消耗这次检查", () => {
    beat();
    const s = session();
    s.handle(hello());
    clock += 20 * 60_000;
    beat();
    s.handle({ type: "ping" });
    expect(kinds()).toEqual(["hello"]);
    clock += 100;
    s.handle(event());
    const all = rows();
    expect(all.map((r) => r.kind)).toEqual(["hello", "disconnect", "hello", "tab_activated"]);
    expect(all[3].session_id).toBe(all[2].session_id);
    expect(policies().map((p) => p.enabled)).toEqual([false, true]);
  });

  it("睡醒时宿主先检查（心跳已经过期）：走普通的暂停 → 恢复，只换一次会话", () => {
    beat();
    const s = session();
    s.handle(hello());
    clock += 20 * 60_000;
    s.tick(); // 心跳还是睡前的：暂停
    expect(policies().at(-1)).toMatchObject({ enabled: false, reason: "paused" });
    clock += 1000;
    beat();
    clock += 4000;
    s.tick(); // 引擎写了心跳：恢复
    expect(kinds()).toEqual(["hello", "disconnect", "hello"]);
    expect(policies().map((p) => p.enabled)).toEqual([false, true]);
  });

  it("没在录制时睡过：醒来不写任何行", () => {
    beat(T0 - 3600_000);
    const s = session();
    s.handle(hello());
    clock += 20 * 60_000;
    s.tick();
    expect(kinds()).toEqual([]);
    expect(policies()).toEqual([]);
  });

  it("心跳阈值跟着采集间隔：max(30 秒, 3 × capture_interval_ms)", () => {
    config({ capture_interval_ms: 20_000 });
    beat(T0 - 50_000);
    const s = session();
    s.handle(hello());
    expect(sent[0].policy.enabled).toBe(true);
    clock += 15_000;
    s.tick();
    expect(policies().at(-1)).toMatchObject({ enabled: false, reason: "paused" });
  });

  it("浏览器在 excluded_apps 里：app_excluded，不写", () => {
    beat();
    config({ excluded_apps: ["chrome.exe"] });
    const s = session();
    s.handle(hello());
    expect(sent[0].policy).toMatchObject({ enabled: false, reason: "app_excluded" });
    s.handle(event());
    expect(kinds()).toEqual([]);
    expect(status()).toMatchObject({ paused: true, reason: "app_excluded" });
  });

  describe("说不准浏览器在不在 excluded_apps 里：只写守卫要用的行", () => {
    const full = () => db.prepare("SELECT kind, session_id, window_id, tab_id, focused, url, domain, title, incognito, excluded, audible, transition, search_engine, search_query, detail_json FROM browser_events ORDER BY id").all() as Record<string, unknown>[];
    const search = (q: string) => ({ type: "event", event: { kind: "navigation", ts: clock, tabId: 7, windowId: 1, active: true, url: `https://www.google.com/search?q=${q}`, transition: "typed" } });
    const download = { type: "event", event: { kind: "download", ts: clock, download: { id: 3, url: "https://files.example/a.zip", filename: "C:\\Users\\x\\a.zip", state: "complete" } } };
    const audible = { type: "event", event: { kind: "tab_audible", ts: clock, tab: { ...tab, audible: true }, focused: true } };

    it("排除了 chromium.exe、扩展报 chromium（可能是没被排除、照常截图的 Arc）：不停记，只存标签 / 焦点 / 排除和无痕标记", () => {
      beat();
      config({ excluded_apps: ["chromium.exe"], excluded_domains: ["bank.example"], browser_record_downloads: true });
      const s = session();
      s.handle(hello({ browser: "chromium" }));
      // enabled 仍为 true（扩展照常发标签和焦点）；reason 告诉弹窗不记网页，下载反正不存、也不让扩展发（复审 S1：不能看起来像正常在记）
      expect(sent[0]).toMatchObject({ type: "welcome", policy: { enabled: true, reason: "guard_only", recordDownloads: false } });
      expect(status()).toMatchObject({ paused: false, reason: null, guardOnly: true });
      s.handle(event());
      s.handle({ type: "event", event: { kind: "tab_activated", ts: clock, focused: true, tab: { ...tab, id: 8, url: "https://bank.example/", title: "Bank" } } });
      s.handle({ type: "event", event: { kind: "window_focus", ts: clock, windowId: 2, tab: { id: 9, windowId: 2, active: true, url: "https://x.example/", title: "X", incognito: true } } });
      s.handle(search("private+question"));
      s.handle(download);
      s.handle(audible);
      const all = full();
      expect(all.map((r) => r.kind)).toEqual(["hello", "tab_activated", "tab_activated", "window_focus", "navigation"]);
      expect(JSON.parse(all[0].detail_json as string)).toMatchObject({ guardOnly: true });
      for (const row of all.slice(1)) {
        expect(row).toMatchObject({ url: null, domain: null, title: null, audible: null, transition: null, search_engine: null, search_query: null, detail_json: null });
      }
      expect(all[1]).toMatchObject({ tab_id: 7, window_id: 1, focused: 1, excluded: 0, incognito: 0 });
      expect(all[2]).toMatchObject({ tab_id: 8, excluded: 1 });
      expect(all[3]).toMatchObject({ tab_id: 9, window_id: 2, focused: 1, incognito: 1 });
      expect(JSON.stringify(all)).not.toMatch(/docs\.example|Docs|private|google|a\.zip/);
    });

    it("排除了 arc.exe、扩展报 chromium：搜索词、网址不落库（被排除的浏览器的记录不会进抽屉和 AI 提示词）", () => {
      beat();
      config({ excluded_apps: ["arc.exe"] });
      const s = session();
      s.handle(hello({ browser: "chromium" }));
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: "guard_only" });
      s.handle(search("private+question"));
      expect(db.prepare("SELECT count(*) AS n FROM browser_events WHERE search_query IS NOT NULL OR url IS NOT NULL OR domain IS NOT NULL").get()).toEqual({ n: 0 });
      expect(kinds()).toEqual(["hello", "navigation"]);
    });

    it("品牌认得出、同品牌的进程只排除了一部分（macOS 只排除 Chrome 正式版）：同样只写守卫要用的行，不停记", () => {
      beat();
      config({ excluded_apps: ["com.google.Chrome"] });
      const s = session({ platform: "darwin" });
      s.handle(hello());
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: "guard_only" });
      s.handle(event());
      expect(rows().map((r) => r.url)).toEqual([null, null]);
      expect(status().guardOnly).toBe(true);
    });

    it("被排除的是别的品牌（扩展报 chrome、排除了 msedge.exe）：照常记完整的行（排除 chrome.exe 照旧停记，见 app_excluded 那条）", () => {
      beat();
      config({ excluded_apps: ["msedge.exe"] });
      const s = session();
      s.handle(hello());
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: null });
      s.handle(event());
      expect(rows().map((r) => r.url)).toEqual([null, "https://docs.example/"]);
      expect(status()).toMatchObject({ guardOnly: false, paused: false });
    });

    it("表外的 Chromium 分支（Whale）被排除、扩展报 chromium：认出浏览器进程前只写守卫要用的行，认出是 whale.exe 就停记（复审 host-ext#1）", () => {
      beat();
      config({ excluded_apps: ["whale.exe"] });
      let requested = 0;
      const s = session({ requestBrowserApp: () => { requested += 1; } });
      s.handle(hello({ browser: "chromium" }));
      expect(requested).toBe(1);
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: "guard_only" });
      s.handle(search("private+question"));
      expect(db.prepare("SELECT count(*) AS n FROM browser_events WHERE url IS NOT NULL OR search_query IS NOT NULL").get()).toEqual({ n: 0 });
      // host.ts 查到了：拉起宿主的是 whale.exe → 一定被排除，停记
      s.setBrowserApp("whale.exe");
      expect(policies().at(-1)).toMatchObject({ enabled: false, reason: "app_excluded" });
      expect(status()).toMatchObject({ paused: true, reason: "app_excluded", guardOnly: false });
      s.handle(search("another"));
      expect(kinds()).toEqual(["hello", "navigation", "disconnect"]);
      expect(full().at(-1)!.detail_json).toBe(JSON.stringify({ reason: "app_excluded" }));
      // 只查一次
      clock += 5000;
      beat();
      s.tick();
      expect(requested).toBe(1);
    });

    it("一开始就认出了浏览器进程：排除了 chrome.exe、扩展报 chromium，其实装在 Arc 里 → 照常记完整的行；没排除应用时不去认", () => {
      beat();
      config({ excluded_apps: ["chrome.exe"] });
      const s = session({ browserApp: "arc.exe", requestBrowserApp: () => { throw new Error("不该再查"); } });
      s.handle(hello({ browser: "chromium" }));
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: null });
      s.handle(event());
      expect(rows().map((r) => r.url)).toEqual([null, "https://docs.example/"]);
      expect(status().guardOnly).toBe(false);

      let requested = 0;
      config({});
      const plain = session({ requestBrowserApp: () => { requested += 1; } });
      plain.handle(hello({ source: "22222222-2222-3333-4444-555555555555", browser: "chromium" }));
      plain.tick();
      expect(requested).toBe(0);
    });

    it("认出浏览器进程晚于 hello：从「只写守卫要用的行」换回照常记（换会话、推 false → true）", () => {
      beat();
      config({ excluded_apps: ["chrome.exe"] });
      const s = session({ requestBrowserApp: () => {} });
      s.handle(hello({ browser: "chromium" }));
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: "guard_only" });
      s.setBrowserApp("thorium.exe");
      expect(policies().map((p) => p.enabled)).toEqual([false, true]);
      expect(policies()[1]).toMatchObject({ reason: null });
      s.handle(event());
      expect(full().map((r) => r.kind)).toEqual(["hello", "disconnect", "hello", "tab_activated"]);
      expect(full().at(-1)!.url).toBe("https://docs.example/");
      // 查不到（null）：按品牌推断，回到只写守卫要用的行
      s.setBrowserApp(null);
      expect(policies().at(-1)).toMatchObject({ enabled: true, reason: "guard_only" });
    });

    it("第一次没查到浏览器进程（PowerShell 超时）：先按品牌推断；后台重查认出来了就照常记，和 host.ts 的接法一样（复审 host-ext#1 跟进）", async () => {
      beat();
      config({ excluded_apps: ["KeePass.exe", "WeChat.exe"] });
      const timers: (() => void)[] = [];
      let calls = 0;
      const lookup = new BrowserAppLookup(async () => (calls++ < 2 ? null : "thorium.exe"), [30_000, 120_000], {
        set: (callback) => timers.push(callback),
        clear: () => {},
      });
      // host.ts：一开始就排除了应用，先查一次（4 秒内查完了，结果是 null）
      const s = session({ browserApp: await lookup.first(), requestBrowserApp: () => { throw new Error("已经查过了"); } });
      lookup.onFound((app) => s.setBrowserApp(app));
      s.handle(hello({ browser: "chromium" }));
      expect(sent[0].policy).toMatchObject({ enabled: true, reason: "guard_only" });
      s.handle(event());
      expect(rows().map((r) => r.url)).toEqual([null, null]);
      // 30 秒后重查：还是查不到
      timers.shift()!();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(policies()).toEqual([]);
      // 2 分钟后再查：认出是 thorium.exe（不在排除清单里）→ 换会话，照常记
      timers.shift()!();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(policies().map((p) => p.enabled)).toEqual([false, true]);
      expect(policies()[1]).toMatchObject({ reason: null });
      s.handle(event());
      expect(rows().at(-1)!.url).toBe("https://docs.example/");
      expect(status().guardOnly).toBe(false);
    });

    it("改 excluded_apps 让它开 / 关：换会话（disconnect 带 paused），推 false → true 让扩展按新写法补发状态", () => {
      beat();
      config({ browser_record_downloads: true });
      const s = session();
      s.handle(hello({ browser: "chromium" }));
      s.handle(event());
      config({ excluded_apps: ["arc.exe"], browser_record_downloads: true });
      clock += 5000;
      beat();
      s.tick();
      expect(policies().map((p) => p.enabled)).toEqual([false, true]);
      expect(policies()[1]).toMatchObject({ reason: "guard_only", recordDownloads: false });
      expect(status().guardOnly).toBe(true);
      s.handle(event());
      config({ browser_record_downloads: true });
      clock += 5000;
      beat();
      s.tick();
      expect(policies().map((p) => p.enabled)).toEqual([false, true, false, true]);
      expect(policies()[3]).toMatchObject({ reason: null, recordDownloads: true });
      expect(status().guardOnly).toBe(false);
      s.handle(event());
      const all = full();
      expect(all.map((r) => r.kind)).toEqual(["hello", "tab_activated", "disconnect", "hello", "tab_activated", "disconnect", "hello", "tab_activated"]);
      expect(all.map((r) => r.url)).toEqual([null, "https://docs.example/", null, null, null, null, null, "https://docs.example/"]);
      expect(all[2].detail_json).toBe(JSON.stringify({ reason: "paused" }));
      expect(JSON.parse(all[3].detail_json as string).guardOnly).toBe(true);
      expect(JSON.parse(all[6].detail_json as string).guardOnly).toBeUndefined();
      expect(new Set(all.map((r) => r.session_id)).size).toBe(3);
      // 没变化就不再换
      clock += 5000;
      beat();
      s.tick();
      expect(policies()).toHaveLength(4);
    });
  });

  it("改了设置不用等下一条事件：tick 发现 config.json 变了就立即推送新规则；排除清单不发给扩展", () => {
    beat();
    const s = session();
    s.handle(hello());
    config({ browser_skip_incognito: false, browser_record_downloads: true, excluded_domains: ["bank.example"] });
    clock += 5000;
    beat();
    s.tick();
    const last = policies().at(-1);
    expect(last).toEqual({ enabled: true, skipIncognito: false, recordDownloads: true, reason: null });
    expect(JSON.stringify(sent)).not.toContain("bank.example");
    // 没变化就不重复推送
    clock += 5000;
    beat();
    s.tick();
    expect(policies()).toHaveLength(1);
    // 关掉接收：推送 disabled，写 disconnect 收尾；之后的事件和退出都不再写
    config({ browser_extension_enabled: false });
    clock += 5000;
    beat();
    s.tick();
    expect(policies().at(-1)).toMatchObject({ enabled: false, reason: "disabled" });
    s.handle(event());
    s.shutdown();
    expect(kinds()).toEqual(["hello", "disconnect"]);
  });

  it("写到一半的 config.json：沿用上一份规则", () => {
    beat();
    config({ browser_skip_incognito: false });
    const s = session();
    s.handle(hello());
    writeFileSync(join(dir, "config.json"), "{\"browser_extension_enabled\": fal");
    clock += 5000;
    beat();
    s.tick();
    expect(s.extensionPolicy()).toMatchObject({ enabled: true, skipIncognito: false });
  });

  it("stdin 结束：在录制就写 disconnect；状态文件标成未连接", () => {
    beat();
    const s = session();
    s.handle(hello());
    s.handle(event());
    s.shutdown();
    expect(kinds()).toEqual(["hello", "tab_activated", "disconnect"]);
    expect(status()).toMatchObject({ connected: false });
  });

  it("无痕访问权限：hello 和 checkpoint 里带的 incognitoAllowed、state 消息里的下载权限写进状态文件", () => {
    beat();
    const s = session();
    s.handle(hello({ incognitoAllowed: false }));
    s.handle({ type: "event", event: { kind: "checkpoint", ts: clock, incognitoAllowed: true, windows: [{ windowId: 1, focused: true, tab }] } });
    expect(status().incognitoAllowed).toBe(true);
    s.handle({ type: "state", downloadsAllowed: true });
    expect(status().downloadsAllowed).toBe(true);
  });

  it("anon 来源（扩展没给合规的实例 id）不单独建状态文件", () => {
    beat();
    const s = session();
    s.handle(hello({ source: "bad id!" }));
    expect(s.statusPaths()).toHaveLength(1);
    expect(s.ctx.source.startsWith("anon-")).toBe(true);
  });

  it("启动失败（打不开数据库 / Node 没有 node:sqlite）：写进状态文件，回 fatal error，返回 exit，什么都不写库", () => {
    const s = session({ db: null, startupError: { code: "node_sqlite_missing", message: "需要 Node.js 24" } });
    expect(s.handle(hello())).toBe("exit");
    expect(sent).toEqual([{ type: "error", code: "node_sqlite_missing", message: "需要 Node.js 24", fatal: true }]);
    expect(status()).toMatchObject({ connected: false, error: "需要 Node.js 24", errorCode: "node_sqlite_missing", paused: false });
    expect(s.handle(event())).toBeUndefined();
    s.shutdown();
    expect(kinds()).toEqual([]);
  });

  it("写库失败（库被长时间锁住）：留在内存里，下次 tick 按原来的收到时间补写；状态文件记下错误，写成功后清掉", () => {
    beat();
    let failures = 1;
    const flaky = new Proxy(db, {
      get(target, key) {
        if (key === "exec") {
          return (sql: string) => {
            if (sql === "BEGIN IMMEDIATE" && failures > 0) {
              failures -= 1;
              throw new Error("database is locked");
            }
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DatabaseSync;
    const s = session({ db: flaky });
    s.handle(hello());
    expect(kinds()).toEqual([]);
    expect(status()).toMatchObject({ errorCode: "write_failed", pendingRows: 1 });
    const firstAt = clock;
    clock += 5000;
    beat();
    s.tick();
    expect(kinds()).toEqual(["hello"]);
    expect(db.prepare("SELECT received_at FROM browser_events").get()).toEqual({ received_at: firstAt });
    s.handle(event());
    // 30 秒后状态文件按心跳刷新（中间照常 tick：一下跳 30 秒以上会被当成系统睡过）
    clock += 16_000;
    beat();
    s.tick();
    clock += 15_000;
    beat();
    s.tick();
    expect(status()).toMatchObject({ error: null, errorCode: null, pendingRows: 0, written: 2 });
  });

  it("ping → pong；hello 之前的事件、重复的 hello 不处理", () => {
    beat();
    const s = session();
    s.handle(event());
    s.handle({ type: "ping" });
    expect(sent).toEqual([{ type: "pong", ts: clock }]);
    s.handle(hello());
    s.handle(hello({ source: "99999999-2222-3333-4444-555555555555" }));
    expect(sent.filter((m) => m.type === "welcome")).toHaveLength(1);
    expect(kinds()).toEqual(["hello"]);
  });
});
