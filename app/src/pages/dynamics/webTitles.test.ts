/**
 * 浏览器扩展对上的网页：抽屉「窗口 / 网页」的数据（url / domain / frameIds）、只显示文字的地方按显示文字去重、
 * 轮询缓存比较网址、网址的显示规则（抽屉和查看器共用）、「主要是浏览器帧」的判断。
 */
import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../../ai/segments";
import type { FrameRow } from "../../types";
import {
  cleanTitles,
  entryFrameIds,
  extensionBrowserOf,
  extensionBrowserShare,
  hostToUnicode,
  isExtensionBrowser,
  sameSegmentRow,
  segTitles,
  titleCounts,
  titleTexts,
  webLinkTip,
  webLinkView,
} from "./model";

const appName = (id: string | null) => (id === "chrome.exe" ? "Google Chrome" : id ?? "");
const seg = (titles: NonNullable<SegmentRow["titles"]>) => ({ id: 1, startTime: 0, endTime: 1, samples: [], titles }) as unknown as SegmentRow;

const frame = (id: number, appId: string | null, windowTitle: string | null, ocrText: string | null = null): FrameRow => ({
  id,
  capturedAt: id * 1000,
  absPath: "",
  appId,
  ocrText,
  deviceId: "d",
  starred: false,
  note: null,
  ocrRegions: null,
  fileSize: 1,
  windowTitle,
});

describe("cleanTitles + 网址", () => {
  it("带网址的条目保留 url / domain；没网址的照旧清洗窗口标题", () => {
    const out = cleanTitles(titleCounts([seg([
      { appId: "chrome.exe", title: "Pull requests · acme/app", frames: 5, url: "https://github.com/acme/app/pulls", domain: "github.com" },
      { appId: "chrome.exe", title: "Earlier page - Google Chrome", frames: 2 },
    ])]), appName, 8);
    expect(out).toEqual([
      { appId: "chrome.exe", title: "Pull requests · acme/app", frames: 5, url: "https://github.com/acme/app/pulls", domain: "github.com" },
      { appId: "chrome.exe", title: "Earlier page", frames: 2 },
    ]);
  });

  it("同一网站同一标题的几个网址并成一条（留帧数最多的网址）；没网址的同名条目并进去", () => {
    const out = cleanTitles(titleCounts([seg([
      { appId: "chrome.exe", title: "Inbox", frames: 4, url: "https://mail.example/#inbox/1", domain: "mail.example" },
      { appId: "chrome.exe", title: "Inbox", frames: 2, url: "https://mail.example/#inbox/2", domain: "mail.example" },
      { appId: "chrome.exe", title: "Inbox - Google Chrome", frames: 1 },
      { appId: "chrome.exe", title: "Inbox", frames: 1, url: "https://other.example/inbox", domain: "other.example" },
    ])]), appName, 8);
    expect(out).toEqual([
      { appId: "chrome.exe", title: "Inbox", frames: 7, url: "https://mail.example/#inbox/1", domain: "mail.example" },
      { appId: "chrome.exe", title: "Inbox", frames: 1, url: "https://other.example/inbox", domain: "other.example" },
    ]);
  });

  it("标签标题清洗后为空（「新标签页」这类）但有网站：用域名当标题", () => {
    const out = cleanTitles(titleCounts([seg([
      { appId: "chrome.exe", title: "Google Chrome", frames: 3, url: "https://example.org/", domain: "example.org" },
    ])]), appName, 8);
    expect(out).toEqual([{ appId: "chrome.exe", title: "example.org", frames: 3, url: "https://example.org/", domain: "example.org" }]);
  });

  it("几段合起来时同一网址的帧数相加", () => {
    const page = { appId: "chrome.exe", title: "Docs", url: "https://docs.example/", domain: "docs.example" };
    expect(titleCounts([seg([{ ...page, frames: 2 }]), seg([{ ...page, frames: 3 }])])).toEqual([{ ...page, frames: 5 }]);
  });

  it("帧 id 跟着条目走：合并的条目、几段相加时都并起来", () => {
    const page = { appId: "chrome.exe", title: "Docs", url: "https://docs.example/", domain: "docs.example" };
    expect(titleCounts([seg([{ ...page, frames: 2, frameIds: [1, 2] }]), seg([{ ...page, frames: 1, frameIds: [9] }])])).toEqual([
      { ...page, frames: 3, frameIds: [1, 2, 9] },
    ]);
    const out = cleanTitles(titleCounts([seg([
      { appId: "chrome.exe", title: "Inbox", frames: 3, url: "https://mail.example/a", domain: "mail.example", frameIds: [1, 2, 3] },
      { appId: "chrome.exe", title: "Inbox - Google Chrome", frames: 1, frameIds: [7] },
    ])]), appName, 8);
    expect(out).toEqual([{ appId: "chrome.exe", title: "Inbox", frames: 4, url: "https://mail.example/a", domain: "mail.example", frameIds: [1, 2, 3, 7] }]);
  });

  it("后端没给聚合：样本的窗口标题带上各自的帧 id", () => {
    const s = { id: 1, startTime: 0, endTime: 1, samples: [frame(1, "a", "Doc"), frame(2, "a", "Doc"), frame(3, "b", "Chat")] } as unknown as SegmentRow;
    expect(titleCounts([s])).toEqual([
      { appId: "a", title: "Doc", frames: 2, frameIds: [1, 2] },
      { appId: "b", title: "Chat", frames: 1, frameIds: [3] },
    ]);
  });

  it("帧数相同时带网址的条目排在纯窗口标题前面", () => {
    const out = titleCounts([seg([
      { appId: "chrome.exe", title: "Window only", frames: 1 },
      { appId: "chrome.exe", title: "Page", frames: 1, url: "https://a.example/", domain: "a.example" },
      { appId: "chrome.exe", title: "Busy", frames: 4 },
    ])]);
    expect(out.map((x) => x.title)).toEqual(["Busy", "Page", "Window only"]);
  });
});

describe("只显示文字的地方按显示文字去重", () => {
  it("同一标题来自不同网站：只出现一次", () => {
    const counts = titleCounts([seg([
      { appId: "chrome.exe", title: "首页", frames: 3, url: "https://a.example/", domain: "a.example" },
      { appId: "chrome.exe", title: "首页", frames: 2, url: "https://b.example/", domain: "b.example" },
      { appId: "chrome.exe", title: "Docs", frames: 1 },
    ])]);
    // 抽屉要两条（两个网站），文字行只要一条
    expect(cleanTitles(counts, appName, 8)).toHaveLength(3);
    expect(titleTexts(counts, appName, 4)).toEqual(["首页", "Docs"]);
    expect(segTitles(seg([
      { appId: "chrome.exe", title: "首页", frames: 3, url: "https://a.example/", domain: "a.example" },
      { appId: "chrome.exe", title: "首页", frames: 2, url: "https://b.example/", domain: "b.example" },
    ]), appName)).toEqual(["首页"]);
  });

  it("去重后仍取够 max 条", () => {
    const counts = titleCounts([seg([
      { appId: "chrome.exe", title: "A", frames: 5, url: "https://a.example/", domain: "a.example" },
      { appId: "chrome.exe", title: "A", frames: 4, url: "https://b.example/", domain: "b.example" },
      { appId: "x", title: "B", frames: 3 },
      { appId: "x", title: "C", frames: 2 },
    ])]);
    expect(titleTexts(counts, appName, 3)).toEqual(["A", "B", "C"]);
  });
});

describe("sameSegmentRow 比较网址", () => {
  const base = {
    id: 1,
    status: "pending",
    error: null,
    startTime: 0,
    endTime: 1,
    samplesTotal: 0,
    merged: false,
    mergeAttempted: false,
    mergeForced: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    result: null,
    samples: [],
  };
  const row = (title: Record<string, unknown>) => ({ ...base, titles: [{ appId: "chrome.exe", title: "Docs", frames: 2, ...title }] }) as unknown as SegmentRow;
  it("只补上 / 改了网址、域名或帧 id 时算变了", () => {
    expect(sameSegmentRow(row({}), row({}))).toBe(true);
    expect(sameSegmentRow(row({}), row({ url: "https://docs.example/", domain: "docs.example" }))).toBe(false);
    expect(sameSegmentRow(row({ url: "https://docs.example/a", domain: "docs.example" }), row({ url: "https://docs.example/b", domain: "docs.example" }))).toBe(false);
    expect(sameSegmentRow(row({ url: "https://x/", domain: "x" }), row({ url: "https://x/", domain: "y" }))).toBe(false);
    expect(sameSegmentRow(row({ frameIds: [1, 2] }), row({ frameIds: [1, 3] }))).toBe(false);
    expect(sameSegmentRow(row({ frameIds: [1, 2] }), row({ frameIds: [1, 2] }))).toBe(true);
  });
});

describe("条目背后的帧（遮挡）", () => {
  const samples = [frame(1, "chrome.exe", "Inbox - Google Chrome"), frame(2, "chrome.exe", "Docs - Google Chrome"), frame(3, "qq.exe", "群聊")];
  it("后端给了 frameIds 就用它", () => {
    expect(entryFrameIds({ appId: "chrome.exe", title: "Inbox", frameIds: [10, 11] }, samples, appName)).toEqual([10, 11]);
  });
  it("没给：样本里同一应用、清洗后标题相同的几张；一张都对不上就算这个应用的全部样本", () => {
    expect(entryFrameIds({ appId: "chrome.exe", title: "Inbox" }, samples, appName)).toEqual([1]);
    expect(entryFrameIds({ appId: "chrome.exe", title: "example.org" }, samples, appName)).toEqual([1, 2]);
    expect(entryFrameIds({ appId: "code.exe", title: "x" }, samples, appName)).toEqual([]);
  });
});

describe("网址的显示", () => {
  it("Unicode 主机 + 路径：不带协议和 www.，查询串折成 ?…，片段折成 #…", () => {
    const v = webLinkView("https://www.github.com/acme/app/pulls?q=is%3Aopen&page=2#top");
    expect(v.text).toBe("github.com/acme/app/pulls?…#…");
    expect(v.href).toBe("https://www.github.com/acme/app/pulls?q=is%3Aopen&page=2#top");
    expect(v.full).toBe("https://www.github.com/acme/app/pulls?q=is:open&page=2#top");
    expect(v.puny).toBeNull();
    expect(webLinkTip(v)).toBe(v.full);
  });

  it("只有根路径时不写斜杠；端口保留", () => {
    expect(webLinkView("https://example.org/").text).toBe("example.org");
    expect(webLinkView("http://localhost:5173/app").text).toBe("localhost:5173/app");
  });

  it("国际化域名显示 Unicode、路径解码；提示框里另写 punycode（防同形字冒充）", () => {
    const v = webLinkView("https://xn--fsqu00a.xn--0zwm56d/%E9%A1%B5%E9%9D%A2");
    expect(v.text).toBe("例子.测试/页面");
    expect(v.full).toBe("https://例子.测试/页面");
    expect(v.puny).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(webLinkTip(v)).toBe("https://例子.测试/页面\nPunycode: xn--fsqu00a.xn--0zwm56d");
    // 西里尔字母冒充拉丁字母：显示的是 Unicode，提示框里看得出不是同一个域名
    expect(webLinkView("https://xn--pple-43d.com/").puny).toBe("xn--pple-43d.com");
  });

  it("不是 http(s) 的地址：纯文本（没有 href），带上协议", () => {
    const v = webLinkView("ftp://files.example.org/pub/readme.txt");
    expect(v.href).toBeNull();
    expect(v.text).toBe("ftp://files.example.org/pub/readme.txt");
    expect(webLinkView("file:///C:/notes.txt").href).toBeNull();
    expect(webLinkView("not a url").href).toBeNull();
  });

  it("显示的文字里不留方向控制符", () => {
    expect(webLinkView("https://example.org/%E2%80%AEgnp.exe").text).toBe("example.org/gnp.exe");
  });

  it("hostToUnicode：xn-- 标签转回 Unicode，坏标签原样保留", () => {
    expect(hostToUnicode("xn--mnchen-3ya.de")).toBe("münchen.de");
    expect(hostToUnicode("www.xn--bcher-kva.example")).toBe("www.bücher.example");
    expect(hostToUnicode("plain.example")).toBe("plain.example");
    expect(hostToUnicode("xn--!!.example")).toBe("xn--!!.example");
  });
});

describe("能连扩展的浏览器", () => {
  it("Chrome / Edge / Brave / Chromium（Windows exe、macOS bundle id、完整路径）", () => {
    expect(extensionBrowserOf("chrome.exe")).toBe("chrome");
    expect(extensionBrowserOf("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")).toBe("edge");
    expect(extensionBrowserOf("com.brave.Browser")).toBe("brave");
    expect(extensionBrowserOf("org.chromium.Chromium")).toBe("chromium");
    expect(isExtensionBrowser("firefox.exe")).toBe(false);
    expect(isExtensionBrowser("Code.exe")).toBe(false);
    expect(isExtensionBrowser(null)).toBe(false);
    expect(isExtensionBrowser("constructor")).toBe(false);
  });

  it("一段里浏览器帧的占比", () => {
    const s = { id: 1, startTime: 0, endTime: 1, samples: [], apps: [{ appId: "chrome.exe", frames: 6 }, { appId: "msedge.exe", frames: 1 }, { appId: "Code.exe", frames: 3 }] } as unknown as SegmentRow;
    expect(extensionBrowserShare(s)).toBeCloseTo(0.7);
  });
});
