/**
 * S05「表格」的单元格小部件：时间、数据条、应用图标、缩略图、搜索词小签、命中处。只出标记（类名见规格 §1.7），样式在 stepTable.css。
 * 个人内容（搜索词、命中处的截图文字）包在 .stb-private 里（隐私遮挡要糊）；时间、数字、应用名、应用图标不包。
 * 格子里的按钮一律 tabIndex=-1：整张表一个 Tab 停点（行的 roving tabindex），同样的动作在展开区里都有。
 */
import type { CSSProperties, FC, ReactNode } from "react";
import { currentLang } from "../../i18n";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { AppIcon } from "../../timeline/TodayAside";
import { clockOf, shortDate } from "./dateFormat";
import type { Kwic } from "./stepModel";

/** 没上色的应用 / 按天的中性条 */
export const NEUTRAL = "rgb(var(--ink) / .42)";

type Vars = CSSProperties & Record<`--${string}`, string>;

/**
 * 时间：弱化定宽的日期（ditto 时隐藏）+ 时刻主体；end 给了写「18:38–19:34」（跨天结束也只写时刻：日期就在左边）。
 * 读不出时刻（raw）原样写，不参与 ditto
 */
export const WhenCell: FC<{ start: number | null; end?: number | null; ditto?: boolean; raw?: string }> = ({ start, end = null, ditto = false, raw = "" }) => {
  if (start == null) return <span className="stb-when">{raw}</span>;
  return (
    <span className={currentLang() === "en" ? "stb-when is-en" : "stb-when"}>
      <span className={ditto ? "stb-dd is-ditto" : "stb-dd"}>{shortDate(start)}</span>
      <span className="stb-tt">{end != null && end > start ? `${clockOf(start)}–${clockOf(end)}` : clockOf(start)}</span>
    </span>
  );
};

/** 数据条（时长 / 命中）：条在左（底轨 + 填充），数字在右定宽 --vw；zero = 只有文字（「0 · 没找到」） */
export const BarCell: FC<{ ratio: number; text: ReactNode; vw: number; zero?: boolean }> = ({ ratio, text, vw, zero = false }) => {
  if (zero) {
    return (
      <span className="stb-bar-cell is-zero">
        <span className="stb-v stb-dim">{text}</span>
      </span>
    );
  }
  const pct = Math.max(3, Math.min(100, (Number.isFinite(ratio) ? ratio : 0) * 100));
  return (
    <span className="stb-bar-cell" style={{ "--vw": `${vw}px` } as Vars}>
      <span className="stb-bar">
        <i className="stb-bar-f" style={{ width: `${pct.toFixed(1)}%` }} />
      </span>
      <span className="stb-v">{text}</span>
    </span>
  );
};

/** 应用用时：应用色条在格内（color = 调色板给的 light-dark(...)，没上色用中性墨色） */
export const ColorBar: FC<{ ratio: number; color: string | null; text: ReactNode; vw?: number }> = ({ ratio, color, text, vw }) => {
  const pct = Math.max(0, Math.min(100, (Number.isFinite(ratio) ? ratio : 0) * 100));
  const style: Vars = { "--c": color ?? NEUTRAL };
  if (vw) style["--vw"] = `${vw}px`;
  return (
    <span className="stb-cbar" style={style}>
      <span className="stb-trk">
        <i style={{ width: `${pct.toFixed(1)}%` }} />
      </span>
      <span className="stb-v">{text}</span>
    </span>
  );
};

export type AppRef = { id: string | null; name: string };

/** 应用图标（最多 max 个，多的写 +N）；名字给读屏（aria-label 不是个人内容：应用名） */
export const AppIcons: FC<{ apps: readonly AppRef[]; icons: Record<string, string>; max?: number; size?: number }> = ({ apps, icons, max = 3, size = 16 }) => {
  if (apps.length === 0) return null;
  const shown = apps.slice(0, max);
  return (
    <span className="stb-ics" role="img" aria-label={apps.map((a) => a.name).join(", ")} title={apps.map((a) => a.name).join(", ")}>
      {shown.map((a, i) => (
        <AppIcon key={`${a.id ?? a.name}:${i}`} id={a.id} icons={icons} name={a.name} size={size} />
      ))}
      {apps.length > max && <span className="stb-more-n">+{apps.length - max}</span>}
    </span>
  );
};

/** 单个应用：图标 + 名字 */
export const AppCell: FC<{ app: AppRef; icons: Record<string, string> }> = ({ app, icons }) =>
  app.name ? (
    <span className="stb-app">
      <AppIcon id={app.id} icons={icons} name={app.name} size={16} />
      <span className="stb-nm">{app.name}</span>
    </span>
  ) : null;

/** 48×27 缩略图（按钮：点开查看器；tabIndex=-1，展开区里有同样的入口） */
export const ThumbCell: FC<{ frame: FrameRow; label: string; onOpen(): void }> = ({ frame, label, onOpen }) => (
  <button
    type="button"
    className="stb-thumb"
    tabIndex={-1}
    aria-label={label}
    onClick={(event) => {
      event.stopPropagation();
      onOpen();
    }}
  >
    <FrameThumbnail frame={frame} maxDim={96} className="ai-shot" />
  </button>
);

/** 搜索词 / 关键词小签（个人内容） */
export const TagCell: FC<{ text: string }> = ({ text }) => (
  <span className="stb-tag stb-private" title={text}>
    {text}
  </span>
);

/** 第一个词 + 「+N」 */
export const TagsCell: FC<{ tags: readonly string[] }> = ({ tags }) =>
  tags.length === 0 ? null : (
    <>
      <TagCell text={tags[0]} />
      {tags.length > 1 && <span className="stb-more-n">+{tags.length - 1}</span>}
    </>
  );

/** 命中处：前文右对齐（左侧渐隐）｜命中词（琥珀底）｜后文；没有命中时只有后文（摘录开头） */
export const KwicCell: FC<{ kwic: Kwic }> = ({ kwic }) => (
  <span className="stb-kwic stb-private" title={`${kwic.before}${kwic.match}${kwic.after}`}>
    <span className="stb-kb">
      <span>{kwic.before}</span>
    </span>
    {kwic.match ? <mark className="stb-mark">{kwic.match}</mark> : <span />}
    <span className="stb-ka">{kwic.after}</span>
  </span>
);

/** 截断的个人内容：完整文字放在这个 .stb-private 元素自己的 title 上（隐私遮挡会把 title 收起来） */
export const PrivateText: FC<{ text: string; className?: string }> = ({ text, className }) => (
  <span className={className ? `stb-private ${className}` : "stb-private"} title={text}>
    {text}
  </span>
);
