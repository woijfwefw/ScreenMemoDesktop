/**
 * 回答里的代码块：卡头（文件名或语言 + 复制按钮）+ 带行号的代码区（超过 maxHeight 自己滚）。
 *
 * - 着色见 codeHighlight.ts：亮 / 暗两套颜色写在每个片段的 --sk-l / --sk-d 上，answer.css 按主题选用；
 *   着色出来之前先显示纯文本。
 * - 行号是装饰：aria-hidden、不可选中（选中复制时不会带上行号）。
 * - 复制：按钮名字和提示变成「已复制」1.6 秒，同时用一条读屏状态播报出来。
 * - wrap：长行折行（不折时横向滚动）。
 * 样式在 answer.css（.aim-code*）：代码区自带不透明底（background-attachment: local），滚动时字照样走 ClearType。
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Check, Copy, FileCode2 } from "lucide-react";
import { useT } from "../../i18n";
import { IconButton } from "../../ui/IconButton";
import { useCodeTokens, type CodeLanguage } from "./codeHighlight";
import "./answer.css";

export type CodeBlockProps = {
  code: string;
  language?: CodeLanguage;
  /** 卡头显示的名字（比如围栏上写的语言 py / chart-v1）；不给时显示着色语言（纯文本则不显示） */
  filename?: string;
  /** 代码区最大高度（px），超出自己滚 */
  maxHeight?: number;
  /** 长行折行 */
  wrap?: boolean;
};

export function CodeBlock({ code, language = "text", filename, maxHeight = 280, wrap = false }: CodeBlockProps) {
  const t = useT();
  const tokens = useCodeTokens(code, language);
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = () => {
    void navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      },
      () => {},
    );
  };

  const label = filename || (language === "text" ? "" : language);
  const lines = code.split("\n");

  return (
    <div className="aim-code" data-wrap={wrap || undefined}>
      <div className="aim-code-head">
        <FileCode2 className="aim-code-ic" strokeWidth={1.75} aria-hidden="true" />
        {label && <span className="aim-code-name">{label}</span>}
        <IconButton
          className="aim-code-copy"
          label={copied ? t("已复制") : t("复制代码")}
          icon={copied ? <Check strokeWidth={1.75} /> : <Copy strokeWidth={1.75} />}
          onClick={copy}
        />
        <span className="ui-sr" role="status">
          {copied ? t("已复制") : ""}
        </span>
      </div>
      <div className="aim-code-scroll" style={{ maxHeight }}>
        <pre className="aim-code-pre">
          <code>
            {lines.map((line, index) => {
              const lineTokens = tokens?.[index];
              return (
                <span key={index} className="aim-code-line">
                  <span className="aim-code-ln" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="aim-code-tx">
                    {lineTokens
                      ? lineTokens.map((token) => (
                          <span
                            key={token.offset}
                            className="aim-code-tok"
                            style={{ "--sk-l": token.light, "--sk-d": token.dark ?? token.light } as CSSProperties}
                          >
                            {token.content}
                          </span>
                        ))
                      : line}
                  </span>
                </span>
              );
            })}
          </code>
        </pre>
      </div>
    </div>
  );
}
