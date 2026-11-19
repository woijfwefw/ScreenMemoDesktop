/**
 * M5 Composer：输入框右下（发送键旁，Thread.tsx 的 ComposerTrailing 插槽）的上下文用量（规格 §6.1、§13「用量与调试」）。
 * - 一直显示（用户反馈 2026-11-19：上下文窗口要在输入框上，不要藏在「本对话详情」里）：小圆环 + 百分比；
 *   新对话（还没有消息）也显示 0%，让人知道窗口有多大。≥ RING_WARN 变 --warn；其余时候中性色（不用珊瑚：它只是个指示）。
 * - 点开是一张小卡：用了多少 / 窗口多大、压缩说明和「立即压缩」（快满时才强调）、「查看模型上下文」进「本对话详情」看明细。
 * - 按钮上只写百分比；token 数在卡里，按界面语言的紧凑写法（「3.1万」「31K」）。
 */
import { useEffect, useRef, useState, type FC } from "react";
import { t, tf, useT } from "../../i18n";
import { useAiChat, useAiPageOptional } from "./context";
import { fmtTokens } from "./contextView";
import { ComposerPopover } from "./SlashMenu";
import "./composer.css";

/** 卡里强调「对话快满了」的门槛 / 变黄的门槛（百分比） */
export const RING_SHOW = 70;
export const RING_WARN = 90;

export const ContextRing: FC = () => {
  useT();
  const chat = useAiChat();
  const page = useAiPageOptional();
  const btn = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const percent = Math.round(Math.min(100, Math.max(0, chat.contextPercent || 0)));
  const hasCap = chat.capTokens > 0;
  // 换了对话时弹层关掉
  useEffect(() => {
    setOpen(false);
  }, [chat.messages.length === 0]);
  if (!hasCap) return null;
  const nearlyFull = percent >= RING_SHOW;
  const warn = percent >= RING_WARN;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const label = tf("上下文已用 {p}%", { p: percent });
  const usage = tf("{used} / {cap} tokens", { used: fmtTokens(chat.usedTokens), cap: fmtTokens(chat.capTokens) });

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`aic-ring${warn ? " warn" : ""}${open ? " open" : ""}`}
        title={`${label} · ${usage}`}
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
        <span className="aic-ring-pct" aria-hidden="true">
          {percent}%
        </span>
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
        label={nearlyFull ? t("对话快满了") : t("上下文")}
        className="aic-ring-pop"
      >
        <div className="aic-ring-body">
          <div className="aic-ring-title">{nearlyFull ? t("对话快满了") : t("上下文")}</div>
          <div className="aic-ring-meter" aria-hidden="true">
            <span className={`aic-ring-meter-bar${warn ? " warn" : ""}`} style={{ width: `${percent}%` }} />
          </div>
          <p className="aic-ring-usage">
            {label} · {usage}
          </p>
          <p className="aic-ring-text">{t("压缩后，前面的内容会变成一份摘要，AI 之后只看摘要。")}</p>
          <div className="aic-ring-acts">
            <button
              type="button"
              className={`aic-b sm${nearlyFull ? "" : " ghost"}`}
              disabled={!chat.canCompact}
              onClick={() => {
                chat.compactNow();
                setOpen(false);
              }}
            >
              {chat.compacting ? t("正在压缩…") : t("立即压缩")}
            </button>
            {!chat.canCompact && !chat.compacting && chat.busy && <span className="aic-ring-hint">{t("回复结束后才能压缩")}</span>}
            {page && chat.messages.length > 0 && (
              <button
                type="button"
                className="aic-ring-more"
                onClick={(event) => {
                  setOpen(false);
                  page.layout.showDetails();
                  if (event.detail === 0) requestAnimationFrame(() => document.getElementById("aia-cx-h")?.focus());
                }}
              >
                {t("查看模型上下文")}
              </button>
            )}
          </div>
        </div>
      </ComposerPopover>
    </>
  );
};
