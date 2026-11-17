/**
 * M5 Composer：输入框右下（发送键旁，Thread.tsx 的 ComposerTrailing 插槽）的上下文圆环（规格 §6.1、§13「用量与调试」）。
 * - 上下文用到 ≥70% 才出现；≥90% 变 --warn；其余时候中性色（不用珊瑚：它只是个指示）。
 * - 点了是压缩弹层：只有「对话快满了」一句说明和「立即压缩」——明细（ContextBreakdown、接口累计）在「本对话详情」。
 * - 界面上不写 tokens，只写百分比。
 */
import { useEffect, useRef, useState, type FC } from "react";
import { t, tf, useT } from "../../i18n";
import { useAiChat } from "./context";
import { ComposerPopover } from "./SlashMenu";
import "./composer.css";

/** 出现的门槛 / 变黄的门槛（百分比） */
export const RING_SHOW = 70;
export const RING_WARN = 90;

export const ContextRing: FC = () => {
  useT();
  const chat = useAiChat();
  const btn = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const percent = Math.round(Math.min(100, Math.max(0, chat.contextPercent || 0)));
  const visible = chat.messages.length > 0 && percent >= RING_SHOW;
  // 压缩完 / 换了对话，圆环消失时弹层也关掉
  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);
  if (!visible) return null;
  const warn = percent >= RING_WARN;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const label = tf("对话快满了 · 上下文已用 {p}%", { p: percent });

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`aic-ring${warn ? " warn" : ""}${open ? " open" : ""}`}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <circle cx="7" cy="7" r={radius} fill="none" className="aic-ring-track" strokeWidth="1.8" />
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            className="aic-ring-bar"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - percent / 100)}
            transform="rotate(-90 7 7)"
          />
        </svg>
      </button>
      <ComposerPopover
        open={open}
        onClose={(reason) => {
          setOpen(false);
          if (reason === "escape") requestAnimationFrame(() => btn.current?.focus());
        }}
        anchor={btn.current}
        placement="up"
        align="end"
        width={288}
        ignore={[btn.current]}
        role="dialog"
        label={t("对话快满了")}
        className="aic-ring-pop"
      >
        <div className="aic-ring-body">
          <div className="aic-ring-title">{t("对话快满了")}</div>
          <p className="aic-ring-text">{tf("上下文已用 {p}%。压缩后，前面的内容会变成一份摘要，AI 之后只看摘要。", { p: percent })}</p>
          <div className="aic-ring-acts">
            <button
              type="button"
              className="aic-b sm"
              disabled={!chat.canCompact}
              onClick={() => {
                chat.compactNow();
                setOpen(false);
              }}
            >
              {chat.compacting ? t("正在压缩…") : t("立即压缩")}
            </button>
            {!chat.canCompact && !chat.compacting && chat.busy && <span className="aic-ring-hint">{t("回复结束后才能压缩")}</span>}
          </div>
        </div>
      </ComposerPopover>
    </>
  );
};
