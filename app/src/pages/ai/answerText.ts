/**
 * 回答正文交给 Markdown 之前的预处理（纯函数，不读 React）：AnswerMarkdown 渲染前用它，时间带模型（useTurnStrip 的 blockSignature →
 * timelineFence.firstTimelineBlock）认 ```timeline-v1 块时也用它——两边看到的是同一份文字，认出来的块才对得上（fix2 复核 F1）。
 * 单独一个文件：useTurnStrip 不能 import AnswerMarkdown（AnswerMarkdown → useTurnStrip，会绕成一圈）。
 */

const FOLLOWUPS_FENCE = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*followups-v1[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/gi;
/** 流式输出到一半：结尾那一行是还没写完的围栏开头（任何语言：「```follo」「```timel」「```cha」，或只有「```」） */
const PARTIAL_FENCE = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*[\w-]*$/;
/** 流式输出到一半：结尾的半截引用（「[frame:12」） */
const PARTIAL_MARK = /[[【][ \t]*(?:frame|seg|web|app)?[^\]】\n]{0,40}$/i;

const normalizeMath = (value: string) =>
  value
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
    .replace(/\\\((.+?)\\\)/g, (_, body: string) => `$${body.trim()}$`);

/** 去掉 followups-v1 块（闭合或流式中没闭合的都去掉）；流式中再去掉结尾半截的围栏开头和半截标记 */
export function prepareAnswerText(text: string, running = false): string {
  let out = text.replace(FOLLOWUPS_FENCE, "$1");
  if (running) {
    const fence = PARTIAL_FENCE.exec(out);
    if (fence) {
      out = out.slice(0, fence.index);
    } else {
      const mark = PARTIAL_MARK.exec(out);
      // 只去掉像标记开头的半截（「[frame」「[seg:8」），普通的「[」照常显示
      if (mark && /[[【][ \t]*(frame|seg|web|app)/i.test(mark[0])) out = out.slice(0, mark.index);
    }
  }
  return normalizeMath(out.replace(/\s+$/, ""));
}
