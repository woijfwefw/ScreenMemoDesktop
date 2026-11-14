/**
 * Native Messaging 宿主：分帧，以及扩展消息落库前的隐私规则（无痕、排除域名、网址清理、搜索词、下载、只记域名）。
 * 用内存库，不碰真实数据目录。
 */
import { describe, expect, it } from "vitest";
import { openDatabase } from "../shared/db.js";
import { encodeMessage, MAX_OUTGOING, MessageReader } from "./protocol.js";
import { blankRow, eventTime, insertRows, readPolicy, rowsFor } from "./record.js";

const NOW = new Date(2026, 10, 14, 12, 0, 0).getTime();
const policy = readPolicy({ excluded_domains: ["bank.example"], browser_record_downloads: true });
const tab = (extra: Record<string, unknown> = {}) => ({
  id: 7, windowId: 1, active: true, url: "https://docs.example/page?session=abc&x=1", title: "Docs  page", incognito: false, audible: false, ...extra,
});

describe("protocol", () => {
  it("任意切分的字节流里拆出完整消息，半条留着等下一块", () => {
    const bytes = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: "二" })]);
    const reader = new MessageReader();
    expect(reader.push(bytes.subarray(0, 3))).toEqual([]);
    expect(reader.push(bytes.subarray(3, 12))).toEqual([{ a: 1 }]);
    expect(reader.pending).toBeGreaterThan(0);
    expect(reader.push(bytes.subarray(12))).toEqual([{ b: "二" }]);
    expect(reader.pending).toBe(0);
  });

  it("长度超限、JSON 坏了抛错；发出去的消息不超过 1 MB", () => {
    const head = Buffer.alloc(4);
    head.writeUInt32LE(0x7fffffff, 0);
    expect(() => new MessageReader().push(head)).toThrow();
    const bad = Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.from("{x}")]);
    expect(() => new MessageReader().push(bad)).toThrow();
    expect(() => encodeMessage("x".repeat(MAX_OUTGOING))).toThrow();
  });
});

describe("rowsFor", () => {
  it("标签事件：网址去掉会话参数、算出域名，标题压掉多余空白", () => {
    const [row] = rowsFor({ kind: "tab_activated", ts: NOW - 1000, tab: tab(), focused: true }, policy, NOW);
    expect(row).toMatchObject({
      ts: NOW - 1000, kind: "tab_activated", windowId: 1, tabId: 7, focused: true,
      url: "https://docs.example/page?x=1", domain: "docs.example", title: "Docs page", incognito: false, excluded: false,
    });
    expect(row).not.toHaveProperty("searchSource");
  });

  it("排除的域名（含子域名）：不留网址、标题和域名，只标 excluded", () => {
    const [row] = rowsFor({ kind: "tab_updated", ts: NOW, tab: tab({ url: "https://login.bank.example/", title: "Sign in" }) }, policy, NOW);
    expect(row).toMatchObject({ url: null, domain: null, title: null, excluded: true });
  });

  it("非网页地址里嵌着排除的网站（PDF 查看器、view-source:）也按排除处理", () => {
    const pdf = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/https://bank.example/statement.pdf";
    expect(rowsFor({ kind: "tab_activated", ts: NOW, tab: tab({ url: pdf, title: "statement.pdf" }) }, policy, NOW)[0])
      .toMatchObject({ url: null, title: null, excluded: true });
    expect(rowsFor({ kind: "navigation", ts: NOW, tabId: 7, url: "view-source:https://bank.example/", transition: "typed" }, policy, NOW)[0])
      .toMatchObject({ url: null, excluded: true, transition: null });
    const [local] = rowsFor({ kind: "tab_activated", ts: NOW, tab: tab({ url: "file:///C:/Users/alice/notes.txt", title: "notes.txt" }) }, policy, NOW);
    expect(local).toMatchObject({ url: "file:notes.txt", domain: null, excluded: false });
  });

  it("无痕标签默认只留「无痕」；设置允许后照常记录", () => {
    const event = { kind: "tab_activated", ts: NOW, tab: tab({ incognito: true }) };
    expect(rowsFor(event, policy, NOW)[0]).toMatchObject({ url: null, title: null, domain: null, incognito: true });
    const allowed = readPolicy({ browser_skip_incognito: false });
    expect(rowsFor(event, allowed, NOW)[0]).toMatchObject({ domain: "docs.example", incognito: true });
  });

  it("导航：记下来源（输入网址 / 前进后退 / SPA）、是否前台和搜索引擎的搜索词", () => {
    const [typed] = rowsFor({
      kind: "navigation", ts: NOW, via: "commit", tabId: 7, windowId: 1, active: true,
      url: "https://www.google.com/search?q=sqlite+wal", transition: "typed", qualifiers: ["from_address_bar"],
    }, policy, NOW);
    expect(typed).toMatchObject({ transition: "typed+from_address_bar", searchEngine: "google", searchQuery: "sqlite wal", title: null, detail: { active: true } });
    const [spa] = rowsFor({ kind: "navigation", ts: NOW, via: "history", tabId: 7, url: "https://app.example/b", transition: "link", qualifiers: ["forward_back"] }, policy, NOW);
    expect(spa).toMatchObject({ transition: "spa+link+forward_back", detail: null });
    const [background] = rowsFor({ kind: "navigation", ts: NOW, tabId: 9, active: false, url: "https://news.example/", transition: "link" }, policy, NOW);
    expect(background.detail).toEqual({ active: false });
  });

  it("导航：排除页面和无痕页面由宿主自己清空导航来源和搜索词，不靠扩展", () => {
    const [hidden] = rowsFor({ kind: "navigation", ts: NOW, tabId: 7, url: "https://bank.example/?q=1", transition: "typed", qualifiers: ["from_address_bar"] }, policy, NOW);
    expect(hidden).toMatchObject({ url: null, excluded: true, transition: null, searchQuery: null });
    // 旧版扩展手里的规则过期了，照样送来了网址和来源
    const [incognito] = rowsFor({ kind: "navigation", ts: NOW, tabId: 7, incognito: true, url: "https://www.bing.com/search?q=x", transition: "typed" }, policy, NOW);
    expect(incognito).toMatchObject({ url: null, domain: null, incognito: true, transition: null, searchQuery: null });
  });

  it("记录搜索词关闭：不解析搜索词，网址里也删掉搜索词参数（标签行和导航行都删）", () => {
    const off = readPolicy({ browser_record_search: false });
    const url = "https://www.google.com/search?q=sqlite+wal&oq=sqlite&hl=en";
    const [nav] = rowsFor({ kind: "navigation", ts: NOW, tabId: 7, url, transition: "typed" }, off, NOW);
    expect(nav).toMatchObject({ url: "https://www.google.com/search?hl=en", domain: "google.com", searchEngine: null, searchQuery: null });
    const [row] = rowsFor({ kind: "tab_updated", ts: NOW, tab: tab({ url }) }, off, NOW);
    expect(row.url).toBe("https://www.google.com/search?hl=en");
  });

  it("只记域名：去掉路径、查询和片段；搜索词照样按「记录搜索词」解析", () => {
    const domainOnly = readPolicy({ browser_url_detail: "domain", browser_record_downloads: true });
    const [row] = rowsFor({ kind: "tab_activated", ts: NOW, tab: tab({ url: "https://docs.example/a/b?c=1#d" }) }, domainOnly, NOW);
    expect(row).toMatchObject({ url: "https://docs.example/", domain: "docs.example", title: "Docs page" });
    const [nav] = rowsFor({ kind: "navigation", ts: NOW, tabId: 7, url: "https://www.bing.com/search?q=rust", transition: "typed" }, domainOnly, NOW);
    expect(nav).toMatchObject({ url: "https://www.bing.com/", searchQuery: "rust" });
    const [dl] = rowsFor({ kind: "download", ts: NOW, download: { id: 1, url: "https://cdn.example/files/a.zip?x=1", filename: "a.zip", state: "complete" } }, domainOnly, NOW);
    expect(dl.url).toBe("https://cdn.example/");
  });

  it("后台标签出声：只留 tab / window id、是否出声和域名；前台标签照常；旧版扩展没说前台按后台处理", () => {
    const [background] = rowsFor({ kind: "tab_audible", ts: NOW, tab: tab({ id: 9, active: false, audible: true }) }, policy, NOW);
    expect(background).toMatchObject({ kind: "tab_audible", tabId: 9, windowId: 1, audible: true, domain: "docs.example", url: null, title: null });
    const [front] = rowsFor({ kind: "tab_audible", ts: NOW, tab: tab({ audible: true }) }, policy, NOW);
    expect(front).toMatchObject({ url: "https://docs.example/page?x=1", title: "Docs page" });
    const legacy = tab({ audible: true });
    delete (legacy as Record<string, unknown>).active;
    expect(rowsFor({ kind: "tab_audible", ts: NOW, tab: legacy }, policy, NOW)[0]).toMatchObject({ url: null, title: null, domain: "docs.example" });
  });

  it("焦点：-1 表示浏览器失去焦点；checkpoint 每个窗口一行", () => {
    expect(rowsFor({ kind: "window_focus", ts: NOW, windowId: -1 }, policy, NOW)[0]).toMatchObject({ windowId: -1, focused: false, tabId: null });
    expect(rowsFor({ kind: "window_focus", ts: NOW, windowId: 2, tab: tab({ windowId: 2 }) }, policy, NOW)[0]).toMatchObject({ windowId: 2, focused: true, tabId: 7 });
    const rows = rowsFor({
      kind: "checkpoint", ts: NOW, incognitoAllowed: true,
      windows: [{ windowId: 1, focused: true, tab: tab() }, { windowId: 2, focused: false, tab: tab({ id: 8, windowId: 2 }) }, { windowId: 3, tab: null }],
    }, policy, NOW);
    expect(rows.map((r) => [r.windowId, r.tabId, r.focused])).toEqual([[1, 7, true], [2, 8, false]]);
  });

  it("下载：只留文件名不留目录；无痕下载、排除网站的下载整条不存", () => {
    const download = {
      id: 3, url: "https://cdn.example/file.zip?token=t", finalUrl: "https://cdn.example/file.zip?token=t", referrer: "https://docs.example/",
      filename: "C:\\Users\\me\\Downloads\\file.zip", mime: "application/zip", totalBytes: 1024, state: "complete", incognito: false,
    };
    const [row] = rowsFor({ kind: "download", ts: NOW, download }, policy, NOW);
    expect(row).toMatchObject({ kind: "download", url: "https://cdn.example/file.zip", title: "file.zip", transition: "complete" });
    expect(row.detail).toMatchObject({ id: 3, mime: "application/zip", referrerDomain: "docs.example" });
    expect(rowsFor({ kind: "download", ts: NOW, download: { ...download, incognito: true } }, policy, NOW)).toEqual([]);
    expect(rowsFor({ kind: "download", ts: NOW, download: { ...download, referrer: "https://bank.example/statements" } }, policy, NOW)).toEqual([]);
    expect(rowsFor({ kind: "download", ts: NOW, download: { ...download, url: "blob:https://bank.example/1", finalUrl: "blob:https://bank.example/1", referrer: "" } }, policy, NOW)).toEqual([]);
  });

  it("记录下载默认关：关着时下载事件整条丢弃", () => {
    const download = { id: 1, url: "https://cdn.example/a.pdf", filename: "a.pdf", state: "complete" };
    expect(rowsFor({ kind: "download", ts: NOW, download }, readPolicy({}), NOW)).toEqual([]);
    expect(rowsFor({ kind: "download", ts: NOW, download }, readPolicy({ browser_record_downloads: true }), NOW)).toHaveLength(1);
  });

  it("认不出的事件、缺 tab id 的事件不写；离谱的时间改用收到的时间", () => {
    expect(rowsFor({ kind: "keystroke", ts: NOW, value: "hunter2" }, policy, NOW)).toEqual([]);
    expect(rowsFor({ kind: "tab_activated", ts: NOW, tab: { url: "https://a.example/" } }, policy, NOW)).toEqual([]);
    expect(rowsFor(null, policy, NOW)).toEqual([]);
    expect(eventTime(NOW + 3600_000, NOW)).toBe(NOW);
    expect(eventTime("soon", NOW)).toBe(NOW);
    expect(eventTime(NOW - 5000.7, NOW)).toBe(NOW - 5001);
  });
});

describe("insertRows", () => {
  it("一个事务写入 browser_events，布尔值存 0/1、详情存 JSON", () => {
    const db = openDatabase(":memory:");
    const ctx = { deviceId: "d1", source: "profile-a", sessionId: "s1", browser: "chrome" };
    const rows = [
      blankRow(NOW, "hello"),
      ...rowsFor({ kind: "tab_activated", ts: NOW, tab: tab(), focused: true }, policy, NOW),
      ...rowsFor({ kind: "download", ts: NOW, download: { id: 1, url: "https://cdn.example/a.pdf", filename: "/tmp/a.pdf", state: "in_progress" } }, policy, NOW),
    ];
    expect(insertRows(db, ctx, rows, NOW + 5)).toBe(3);
    const stored = db.prepare("SELECT kind, session_id, browser, focused, url, received_at, detail_json FROM browser_events ORDER BY id").all();
    expect(stored.map((r) => r.kind)).toEqual(["hello", "tab_activated", "download"]);
    expect(stored[1]).toMatchObject({ session_id: "s1", browser: "chrome", focused: 1, url: "https://docs.example/page?x=1", received_at: NOW + 5 });
    expect(JSON.parse(String(stored[2].detail_json))).toMatchObject({ id: 1 });
    db.close();
  });
});
