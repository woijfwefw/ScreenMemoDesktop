/**
 * D03 · 运行中的两行字（规格 §3.3）：纯函数，不读 React / context（harness 的 entry-strip 直接用）。
 * - lastSentence：最新推理的最后一个完整句子（带下那一行 TurnLiveReason；只出整句，不逐字跳）。
 *   去掉 Markdown 记号和证据标记（[frame: …] 等），用 Intl.Segmenter 按界面语言切句，只取以句末标点结尾的最后一句；
 *   没有完整句（半句还在流式输出）、加密推理（没有文字）→ null。
 * - liveLineOf：活标题的一句话和进度：「正在翻上周的动态」+「200 / 379 段」，「正在细读 2 张截图里的文字」+「11/14 16:55、17:25」
 *   （同一天只写一次日期，连接词走 t「、」）；连接中「正在连接…」、在想「正在想…」、正文开始后「正在写回答」。
 */
import { currentLang, t, tf } from "../../i18n";
import { enLocale, shortDate } from "./dateFormat";
import { fmtCount, formatClock, type ProcessRow, type ReasoningStep, type TurnModel } from "./toolPresenter";

/** 句末标点（后面可以跟收尾的引号 / 括号） */
const SENTENCE_END = /[。！？.!?…][”"’'）)\]」』]*$/;

/** 推理里的 Markdown 记号、证据标记、链接 → 读得出来的纯文字（一行） */
export function plainReasoning(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[(?:frame|seg|web)s?:[^\]]*\]/gi, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=$|[^*\w])/g, "$1$2")
    .replace(/\s+/g, " ")
    // 去掉标记后标点前留下的空格（「看了截图 。」）
    .replace(/ +([。！？，、；：.!?,;:…])/g, "$1")
    .trim();
}

function sentencesOf(text: string, lang: string): string[] {
  const Segmenter = (Intl as typeof Intl & { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof Segmenter === "function") {
    try {
      const segmenter = new Segmenter(lang === "zh" ? "zh" : enLocale(), { granularity: "sentence" });
      return [...segmenter.segment(text)].map((piece) => piece.segment.trim()).filter(Boolean);
    } catch {
      /* 退回下面的按标点切 */
    }
  }
  return (text.match(/[^。！？.!?…]+[。！？.!?…]+[”"’'）)\]」』]*|[^。！？.!?…]+$/g) ?? []).map((piece) => piece.trim()).filter(Boolean);
}

/** 最后一个完整句子（以句末标点结尾）；没有 → null。lang：界面语言（zh 用中文切句规则，其它用 enLocale()） */
export function lastSentence(text: string | null | undefined, lang: string = currentLang()): string | null {
  const plain = plainReasoning(String(text ?? ""));
  if (!plain) return null;
  const sentences = sentencesOf(plain, lang);
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (SENTENCE_END.test(sentences[i])) return sentences[i];
  }
  return null;
}

export type LiveLine = { text: string; meta?: string };

/** 帧时刻 → 「11/14 16:55、17:25」：同一天只写一次日期 */
export function frameTimesText(times: readonly number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  let lastDay = "";
  const parts = sorted.map((at) => {
    const day = new Date(at).toDateString();
    const clock = formatClock(at);
    if (day === lastDay) return clock;
    lastDay = day;
    return `${shortDate(at)} ${clock}`;
  });
  return parts.join(t("、"));
}

/** 这一行正在跑的那一次（活标题的进度按它写） */
const runningMember = (row: ProcessRow) => [...row.members].reverse().find((m) => m.status === "running" || m.status === "waiting") ?? null;

/** 活标题的进度：翻页串「200 / 379 段」；细读 / 查看截图「11/14 16:55、17:25」（正在看的那几张）；其它没有 */
export function liveMetaOf(row: ProcessRow | null, timeOf: (id: number) => number | null | undefined = () => null): string | undefined {
  if (!row) return undefined;
  if (row.kind === "segSearch" && row.paging && !row.paging.done && row.paging.total != null) {
    return tf("{done} / {total} 段", { done: fmtCount(row.paging.read), total: fmtCount(row.paging.total) });
  }
  if (row.kind === "frameText" || row.kind === "images") {
    const member = runningMember(row);
    const input = member ? (member.part.input ?? member.part.rawInput) : null;
    const ids: unknown[] = Array.isArray(input?.ids) ? input.ids : [];
    const known = new Map(row.ticks.map((tick) => [tick.id, tick.at] as const));
    const times = ids
      .map((id) => (typeof id === "number" ? (known.get(id) ?? timeOf(id) ?? null) : null))
      .filter((at): at is number => at != null && Number.isFinite(at));
    return times.length > 0 ? frameTimesText(times) : undefined;
  }
  return undefined;
}

/**
 * 活标题的一句话 + 进度。hasParts：这一轮已经收到 part（没有时「正在连接…」）。
 * timeOf：工具结果里没有时刻的帧再查证据缓存（page.evidence.getFrame(id)?.capturedAt）
 */
export function liveLineOf(
  model: Pick<TurnModel, "current" | "answerText">,
  opts: { hasParts: boolean; timeOf?: (id: number) => number | null | undefined },
): LiveLine {
  if (!opts.hasParts) return { text: t("正在连接…") };
  const current: ProcessRow | ReasoningStep | null = model.current;
  if (current?.type === "row") {
    const meta = liveMetaOf(current, opts.timeOf);
    return meta ? { text: current.running, meta } : { text: current.running };
  }
  if (current?.type === "reasoning") return { text: t("正在想…") };
  if (model.answerText.trim()) return { text: t("正在写回答") };
  return { text: t("正在想…") };
}
