/**
 * 手写的 9 种用户（学生网课、设计师、表格 + 邮件的上班族、全屏看视频、英文界面、频繁切换的开发者、离开电脑、
 * 在日文网站购物、合并起来的游戏玩家）走一遍：提示词 → 模型输出（手写，不是模型生成的）→ finalizeSegmentV2 → eventVM。
 * 保证界面和落库对完全不同的人、不同的语言都能用；字段不适用的时候（没有人物、没有要记的、一直是同一件事）是空的而不是凑出来的。
 */
import { describe, expect, it } from "vitest";
import personas from "./__fixtures__/personas.json";
import { buildSegmentPrompt } from "./segmentPrompt";
import { finalizeSegmentV2 } from "./segmentFinalize";
import { outputLanguage } from "./outputLanguage";
import { buildMergedV2, sourceEventCount, type MergeSummaryOutput } from "./merge";
import type { OriginalV2 } from "./segmentResult";
import type { SegmentRow } from "./segments";
import type { FrameRow } from "../types";
import { toEventVM } from "../pages/dynamics/eventVM";

type SingleCase = {
  id: string;
  ui_lang: string;
  input: { date: string; start: string; end: string; prev?: { start: string; end: string; title: string }; index: string[] };
  output: Record<string, unknown> & { title: string; steps: unknown[]; entities: unknown[]; notes: unknown[]; key_actions: unknown[] };
};
type GamerCase = {
  id: string;
  ui_lang: string;
  range: { date: string; start: string; end: string; shares: string };
  originals: (Omit<OriginalV2, "start_ms" | "end_ms" | "steps" | "frames"> & {
    start: string;
    end: string;
    steps: { start: string; end: string; label: string; detail: string; highlight: boolean }[];
    frames: { frame: string; time: string; app: string; note?: string }[];
  })[];
  merge_output: MergeSummaryOutput;
};

const cases = (personas as { cases: unknown[] }).cases;
const singles = cases.filter((c) => (c as { output?: unknown }).output) as SingleCase[];
const gamer = cases.find((c) => (c as { id: string }).id === "gamer") as GamerCase;
const at = (date: string, hms: string) => new Date(`${date}T${hms.length === 5 ? `${hms}:00` : hms}`).getTime();
const appName = (id: string | null) => id ?? "";

function segOf(id: number, start: number, end: number, structured: unknown, outputText: string, samples: FrameRow[] = []): SegmentRow {
  return {
    id,
    startTime: start,
    endTime: end,
    status: "completed",
    error: null,
    result: { aiProvider: "fixture", aiModel: "fixture", outputText, structuredJson: JSON.stringify(structured), categories: null },
    samples,
    samplesTotal: samples.length,
    merged: false,
    mergeAttempted: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    mergeForced: false,
  };
}

describe("9 种用户", () => {
  it("覆盖的场景足够不一样", () => {
    expect(cases.map((c) => (c as { id: string }).id).sort()).toEqual(
      ["designer", "developer", "english", "gamer", "idle", "office", "shopper", "student", "video"].sort(),
    );
  });

  it.each(singles.map((c) => [c.id, c] as const))("%s：提示词 → 落库 → 卡片 / 详情的视图模型", (_id, c) => {
    const lang = outputLanguage(c.ui_lang);
    const samples = c.input.index.map((line, i) => {
      const [time, app, title] = line.split("|");
      return { id: 9000 + i, capturedAt: at(c.input.date, time), appId: app, absPath: "", windowTitle: title } as unknown as FrameRow;
    });
    const start = at(c.input.date, c.input.start);
    const end = at(c.input.date, c.input.end);

    // 提示词：输出语言跟着界面语言；窗口标题都在图片索引里
    const prompt = buildSegmentPrompt({
      lang,
      start,
      end,
      samples: samples.map((f) => ({ capturedAt: f.capturedAt, app: f.appId ?? "", title: (f as unknown as { windowTitle: string }).windowTitle })),
      prev: c.input.prev ? { start: at(c.input.date, c.input.prev.start), end: at(c.input.date, c.input.prev.end), title: c.input.prev.title } : null,
    });
    expect(prompt.frame).toBe(c.ui_lang === "zh" ? "zh" : "en");

    // 落库：手写输出本来就守规矩，修复不该改动标题、引用或语言
    const r = finalizeSegmentV2(c.output, samples, { lang: lang.tag, appName, segEnd: end });
    const s = r.structured;
    expect(s.title).toBe(c.output.title);
    expect(s.warnings.filter((w) => /^(bad_ref|entity_type|category|lang_mismatch|title_from_summary|summary_empty)$/.test(w))).toEqual([]);
    expect(s.steps).toHaveLength(c.output.steps.length);
    expect(s.steps.every((x) => Number.isFinite(x.start_ms) && x.end_ms >= x.start_ms)).toBe(true);
    expect(s.entities).toHaveLength(c.output.entities.length);
    expect(s.key_actions).toHaveLength(c.output.key_actions.length);
    expect(r.outputText.startsWith(`${s.title}\n`)).toBe(true);

    // 卡片 / 清单 / 详情共用的视图模型
    const vm = toEventVM(segOf(1, start, end, s, r.outputText, samples), appName)!;
    expect(vm.v).toBe(2);
    expect(vm.title).toBe(s.title);
    expect(vm.narrative.length).toBeGreaterThan(0);
    expect(vm.chips.length).toBe(s.steps.filter((x) => x.highlight).length);
    expect(vm.cats.every((x) => x.i18n)).toBe(true);
  });

  it("离开电脑：除了类别，列表全是空的（不从静止的画面编活动）", () => {
    const idle = singles.find((c) => c.id === "idle")!;
    expect(idle.output.steps).toEqual([]);
    expect(idle.output.entities).toEqual([]);
    expect(idle.output.notes).toEqual([]);
    expect(idle.output.key_actions).toEqual([]);
    expect(idle.output.categories).toEqual(["idle"]);
  });

  it("全屏看视频：没有经过、没有敏感操作", () => {
    const video = singles.find((c) => c.id === "video")!;
    expect(video.output.steps).toEqual([]);
    expect(video.output.key_actions).toEqual([]);
  });

  it("合并起来的游戏：纯文字合并总结的经过解析回原始事件的时间，原始事件全部保留", () => {
    const d = gamer.range.date;
    const originals: OriginalV2[] = gamer.originals.map((o) => ({
      ...o,
      start_ms: at(d, o.start),
      end_ms: at(d, o.end),
      steps: o.steps.map((s) => ({ start_ms: at(d, s.start), end_ms: at(d, s.end), label: s.label, detail: s.detail, highlight: s.highlight })),
      frames: o.frames.map((f) => ({ frame: f.frame, ...(f.note ? { note: f.note } : {}) })),
      key_actions: [],
      lang: "zh-Hans",
      v: 2,
    }));
    const ids = originals.flatMap((o) => o.frames.map((f) => f.frame));
    const r = buildMergedV2(gamer.merge_output, {
      originals,
      sides: [{ keyActions: [], entities: originals.flatMap((o) => o.entities), apps: ["ELDEN RING", "Discord"] }],
      imageDescriptions: [],
      candidates: new Map(ids.map((id) => [id.toLowerCase(), id])),
      samples: [],
      appName,
      lang: "zh-Hans",
      start: at(d, gamer.range.start),
      end: at(d, gamer.range.end),
    });
    const s = r.structured;
    expect(s.originals).toHaveLength(4);
    expect(s.steps).toHaveLength(4);
    expect(s.steps[0].start_ms).toBe(at(d, "21:00:00"));
    expect(s.steps[1]).toMatchObject({ start_ms: originals[1].steps[0].start_ms, end_ms: originals[2].steps[1].end_ms, highlight: true });
    expect(s.frames.map((f) => f.frame)).toEqual(["c4", "c1"]);
    expect(s.key_actions).toEqual([]);
    expect(new Set(s.entities.map((e) => e.name)).size).toBe(s.entities.length);
    const seg = segOf(2, at(d, gamer.range.start), at(d, gamer.range.end), s, r.outputText);
    expect(sourceEventCount(seg)).toBe(4);
    const vm = toEventVM(seg, appName)!;
    expect(vm.originals).toHaveLength(4);
    expect(vm.originals[0].start).toBe(at(d, "21:00:00"));
  });
});
