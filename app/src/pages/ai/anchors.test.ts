/**
 * anchors.ts（D03 §2.6）：段内悬停联动的 key 写法与匹配。P0 写，C 维护。
 */
import { describe, expect, it } from "vitest";
import { anchorKey, anchorsMatch, parseAnchor, timeAnchorKey } from "./anchors";
import { evidenceKey } from "./types";

describe("anchorKey / timeAnchorKey", () => {
  it("单 id 和 evidenceKey 完全相同（老调用方不变）", () => {
    expect(anchorKey("m1", "frame", [14381])).toBe(evidenceKey("m1", "frame", 14381));
    expect(anchorKey("m1", "seg", [207])).toBe("m1:seg:207");
    expect(anchorKey("m1", "web", [-1])).toBe(evidenceKey("m1", "web", -1));
  });

  it("多 id 去重、升序、用「,」连", () => {
    expect(anchorKey("m1", "frame", [14538, 14381, 14538])).toBe("m1:frame:14381,14538");
    expect(anchorKey("m1", "frame", [3, -2, 1])).toBe("m1:frame:-2,1,3");
  });

  it("时间段：`turn:time:start-end`，倒着给的两头对调", () => {
    expect(timeAnchorKey("m1", 1000, 61000)).toBe("m1:time:1000-61000");
    expect(timeAnchorKey("m1", 61000, 1000)).toBe("m1:time:1000-61000");
  });
});

describe("parseAnchor", () => {
  it("拆回 turnId / kind / ids", () => {
    expect(parseAnchor("m1:frame:14381,14538")).toEqual({ turnId: "m1", kind: "frame", ids: [14381, 14538] });
    expect(parseAnchor("m1:seg:207")).toEqual({ turnId: "m1", kind: "seg", ids: [207] });
  });

  it("turnId 里有「:」也从右边拆", () => {
    expect(parseAnchor("conv:12:msg:abc:frame:5")).toEqual({ turnId: "conv:12:msg:abc", kind: "frame", ids: [5] });
    expect(parseAnchor(timeAnchorKey("a:b", 5, 9))).toEqual({ turnId: "a:b", kind: "time", ids: [], range: [5, 9] });
  });

  it("网页来源的负数 id 能拆回来", () => {
    expect(parseAnchor(evidenceKey("m1", "web", -1))).toEqual({ turnId: "m1", kind: "web", ids: [-1] });
    expect(parseAnchor(anchorKey("m1", "web", [-2, -1]))).toEqual({ turnId: "m1", kind: "web", ids: [-2, -1] });
  });

  it("坏 key → null", () => {
    expect(parseAnchor(null)).toBeNull();
    expect(parseAnchor(undefined)).toBeNull();
    expect(parseAnchor("")).toBeNull();
    expect(parseAnchor("m1:frame:")).toBeNull();
    expect(parseAnchor("m1:other:5")).toBeNull();
    expect(parseAnchor("m1:frame:1.5")).toBeNull();
    expect(parseAnchor("m1:time:-5-9")).toBeNull();
  });
});

describe("anchorsMatch", () => {
  it("没有悬停 → false；完全相同 → true", () => {
    expect(anchorsMatch(null, "m1:frame:1")).toBe(false);
    expect(anchorsMatch("m1:frame:1", "m1:frame:1")).toBe(true);
  });

  it("同一轮同一类、id 有交集就配上（钉子组 ↔ 多帧 chip ↔ 单帧 chip）", () => {
    const group = anchorKey("m1", "frame", [14381, 14538]);
    expect(anchorsMatch(group, anchorKey("m1", "frame", [14538]))).toBe(true);
    expect(anchorsMatch(anchorKey("m1", "frame", [14381]), group)).toBe(true);
    expect(anchorsMatch(group, anchorKey("m1", "frame", [999]))).toBe(false);
    expect(anchorsMatch(anchorKey("m1", "frame", [1]), anchorKey("m1", "frame", [2]))).toBe(false);
  });

  it("不同轮不配", () => {
    expect(anchorsMatch(anchorKey("m1", "frame", [1, 2]), anchorKey("m2", "frame", [1]))).toBe(false);
  });

  it("不同类一律 false（同一个数字也不行）", () => {
    expect(anchorsMatch("m1:frame:207", "m1:seg:207")).toBe(false);
    expect(anchorsMatch(timeAnchorKey("m1", 0, 10), "m1:frame:5")).toBe(false);
    expect(anchorsMatch("m1:web:-1", "m1:seg:-1")).toBe(false);
  });

  it("time 与 time 区间相交", () => {
    const a = timeAnchorKey("m1", 1000, 5000);
    expect(anchorsMatch(a, timeAnchorKey("m1", 4000, 9000))).toBe(true);
    expect(anchorsMatch(a, timeAnchorKey("m1", 5000, 9000))).toBe(false);
    expect(anchorsMatch(a, timeAnchorKey("m1", 3000, 3000))).toBe(true);
    expect(anchorsMatch(a, timeAnchorKey("m1", 9000, 12000))).toBe(false);
    expect(anchorsMatch(a, timeAnchorKey("m2", 1000, 5000))).toBe(false);
  });
});
