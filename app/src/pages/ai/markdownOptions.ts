/**
 * 回答正文 Markdown → HTML（remark-rehype）这一步的选项（AnswerMarkdown 用）。
 *
 * GFM 脚注：remark-gfm 总会在脚注那一节前面加一个二级标题，默认是英文「Footnotes」、类名是 Tailwind 的 sr-only
 * ——以前靠 Tailwind 生成的 .sr-only 把它藏起来只给读屏；现在没有那条规则，中文回答里就冒出一个显眼的英文标题。
 * 这里把标题文字换成 t() 过的、类名换成套件的 .ui-sr（kit.css：只给读屏）。
 */
import type { Options } from "react-markdown";
import { t } from "../../i18n";

export type AnswerRehypeOptions = NonNullable<Options["remarkRehypeOptions"]>;

/** 每次调用按当前界面语言取文字（语言切换后重新调用） */
export function answerRehypeOptions(): AnswerRehypeOptions {
  return {
    footnoteLabel: t("脚注"),
    footnoteLabelProperties: { className: ["ui-sr"] },
  };
}
