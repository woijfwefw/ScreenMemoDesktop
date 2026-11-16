/**
 * 截图后的复核（复审 guard-engine#4）：截图前前台不是浏览器时也要再核对，从别的应用切到排除的页面 / 被排除的应用时丢掉这一帧。
 * 用真实的 BrowserGuard 和排除规则判断「该不该截」，和 main.ts 的写法一样。
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { readBrowserPolicy } from "../shared/browser-policy.js";
import { blankRow, insertRows, readPolicy, rowsFor } from "../browser/record.js";
import { BrowserGuard } from "./browser-guard.js";
import { keepCapturedFrame, type Frontmost } from "./recheck.js";

const NOW = new Date(2026, 10, 14, 15, 0, 0).getTime();

function world() {
  const config = { excluded_domains: ["bank.example"] };
  const db = openDatabase(":memory:");
  const ctx = { deviceId: null, source: "profile-a", sessionId: "s1", browser: "chrome" };
  insertRows(db, ctx, [blankRow(NOW - 60_000, "hello")], NOW - 60_000);
  const ts = NOW - 1000;
  insertRows(db, ctx, rowsFor({ kind: "tab_activated", ts, focused: true, tab: { id: 2, windowId: 1, url: "https://online.bank.example/", title: "Accounts" } }, readPolicy(config), ts), ts);
  const guard = new BrowserGuard(db, NOW);
  const policy = readBrowserPolicy(config);
  const excludedApps = new Set(["keepass.exe"]);
  // 和 main.ts 的 allowed 一样：没被排除、浏览器守卫不拦
  const allowed = (app: Frontmost) => !(app.appId !== null && excludedApps.has(app.appId)) && guard.verdict(app, policy, NOW) === null;
  return { allowed };
}

const code: Frontmost = { appId: "code.exe", windowTitle: "main.ts - Visual Studio Code" };

describe("keepCapturedFrame", () => {
  it("截图前是 VS Code、截完已经切到停在排除网站的浏览器：丢掉（以前这一帧会记在 VS Code 名下）", () => {
    const { allowed } = world();
    expect(allowed(code)).toBe(true);
    expect(keepCapturedFrame(code, { appId: "chrome.exe", windowTitle: "Accounts - Google Chrome" }, allowed)).toBe(false);
  });

  it("截图前是 VS Code、截完已经切到被排除的应用：丢掉", () => {
    const { allowed } = world();
    expect(keepCapturedFrame(code, { appId: "keepass.exe", windowTitle: "Database - KeePass" }, allowed)).toBe(false);
  });

  it("切到了普通应用也丢掉：分不清这一帧是哪一边的画面，下一轮再截", () => {
    const { allowed } = world();
    expect(keepCapturedFrame(code, { appId: "notepad.exe", windowTitle: "notes.txt - Notepad" }, allowed)).toBe(false);
    expect(keepCapturedFrame(code, { appId: null, windowTitle: null }, allowed)).toBe(false);
  });

  it("还是同一个应用：标题变了也照存（标题一直在变的应用不能一直截不到）；同一个浏览器切到了排除的网站照样丢", () => {
    const { allowed } = world();
    expect(keepCapturedFrame(code, code, allowed)).toBe(true);
    expect(keepCapturedFrame(code, { ...code, windowTitle: "other.ts - Visual Studio Code" }, allowed)).toBe(true);
    const news: Frontmost = { appId: "chrome.exe", windowTitle: "Accounts - Google Chrome" };
    expect(keepCapturedFrame({ appId: "chrome.exe", windowTitle: "News - Google Chrome" }, news, allowed)).toBe(false);
  });
});
