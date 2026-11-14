/**
 * 抽屉「窗口」一节的数据：后端给了网址（浏览器扩展）时带上 url / domain，没给时照旧只有窗口标题。
 */
import { describe, expect, it } from "vitest";
import type { SegmentRow } from "../../ai/segments";
import { cleanTitles, titleCounts } from "./model";

const appName = (id: string | null) => (id === "chrome.exe" ? "Google Chrome" : id ?? "");
const seg = (titles: NonNullable<SegmentRow["titles"]>) => ({ id: 1, startTime: 0, endTime: 1, samples: [], titles }) as unknown as SegmentRow;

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
});
