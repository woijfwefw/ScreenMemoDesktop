/**
 * RangeBar（D03 §3.2，renderToStaticMarkup）：120×10、按时间带同一条轴缩放（s = 120 / axis.width）、底轨按周一截、
 * ranges 最小宽 1.5（开放起点 -Infinity 夹到 0）、cited 刻度用 --pin（画在最上面）、窗口外的不画、aria-hidden。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("localStorage", { getItem: () => "zh", setItem: () => {}, removeItem: () => {} });
const { renderToStaticMarkup } = await import("react-dom/server");
const { RangeBar } = await import("./RangeBar");
const { buildAxis } = await import("./timeAxis");
const { CONV4_STARTED, CONV4_WINDOW, at, conv4Coverage } = await import("./__fixtures__/coverageShape");

const AXIS = buildAxis(CONV4_WINDOW, conv4Coverage(), { width: 704, weekStart: 1, now: CONV4_STARTED })!;
const S = 120 / 704;
const rects = (html: string, cls: string) =>
  [...html.matchAll(new RegExp(`<rect class="${cls}" x="([\\d.]+)" y="([\\d.]+)" width="([\\d.]+)" height="([\\d.]+)"`, "g"))].map((m) => ({
    x: Number(m[1]),
    y: Number(m[2]),
    w: Number(m[3]),
    h: Number(m[4]),
  }));

describe("RangeBar", () => {
  it("120×10、aria-hidden；底轨按周一截（上周 / 本周两截，中间留周界的 14·s）", () => {
    const html = renderToStaticMarkup(<RangeBar axis={AXIS} ranges={[]} ticks={[]} />);
    expect(html).toMatch(/^<svg class="aip-rb" width="120" height="10" viewBox="0 0 120 10" aria-hidden="true"/);
    const tracks = rects(html, "aip-rb-trk");
    expect(tracks.length).toBe(2);
    expect(tracks[0]).toEqual({ x: 0, y: 2, w: Math.round(AXIS.weeks[0].w * S * 100) / 100, h: 6 });
    expect(tracks[1].x - (tracks[0].x + tracks[0].w)).toBeCloseTo(14 * S, 1);
    expect(tracks[1].x + tracks[1].w).toBeCloseTo(120, 1);
    expect(html).toContain('rx="2"');
  });

  it("ranges：按同一条轴缩放；最小宽 1.5；开放起点（-Infinity）夹到 0；窗口外的不画", () => {
    const thisWeek = { start: at(11, 16), end: CONV4_STARTED };
    const html = renderToStaticMarkup(
      <RangeBar
        axis={AXIS}
        ranges={[thisWeek, { start: at(11, 13, 10), end: at(11, 13, 10, 1) }, { start: -Infinity, end: at(11, 10, 16) }, { start: at(10, 1), end: at(10, 2) }]}
        ticks={[]}
      />,
    );
    const ranges = rects(html, "aip-rb-r");
    expect(ranges.length).toBe(3);
    expect(ranges[0].x).toBeCloseTo(AXIS.x(thisWeek.start) * S, 1);
    expect(ranges[0].x + ranges[0].w).toBeCloseTo(120, 1);
    expect(ranges[1].w).toBe(1.5);
    expect(ranges[2].x).toBe(0);
    expect(ranges[2].w).toBeCloseTo(AXIS.x(at(11, 10, 16)) * S, 1);
    for (const r of ranges) expect([r.y, r.h]).toEqual([2, 6]);
  });

  it("ticks：1.5×10，cited 用 --pin 且画在最上面；窗口外、读不出的跳过", () => {
    const html = renderToStaticMarkup(
      <RangeBar
        axis={AXIS}
        ranges={[]}
        ticks={[
          { at: at(11, 14, 16, 55), cited: true },
          { at: at(11, 16, 13, 49), cited: false },
          { at: at(11, 14, 17, 25), cited: true },
          { at: at(10, 1), cited: false },
          { at: NaN, cited: true },
        ]}
      />,
    );
    const plain = rects(html, "aip-rb-t");
    const cited = rects(html, "aip-rb-t is-cited");
    expect(plain.length).toBe(1);
    expect(cited.length).toBe(2);
    expect(cited[0].x).toBeCloseTo(AXIS.x(at(11, 14, 16, 55)) * S - 0.75, 1);
    for (const tick of [...plain, ...cited]) expect([tick.y, tick.w, tick.h]).toEqual([0, 1.5, 10]);
    expect(html.indexOf("aip-rb-t is-cited")).toBeGreaterThan(html.indexOf('class="aip-rb-t"'));
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "strip.css"), "utf8");
    expect(css).toMatch(/\.aip-rb-t\.is-cited \{ fill: var\(--pin\); \}/);
    expect(css).toMatch(/\.aip-rb-trk \{ fill: rgb\(var\(--ink\) \/ \.10\); \}/);
  });

  it("别的宽度按比例缩放", () => {
    const html = renderToStaticMarkup(<RangeBar axis={AXIS} ranges={[{ start: at(11, 16), end: CONV4_STARTED }]} ticks={[]} width={240} />);
    expect(html).toContain('width="240"');
    const [range] = rects(html, "aip-rb-r");
    expect(range.x + range.w).toBeCloseTo(240, 1);
  });
});
