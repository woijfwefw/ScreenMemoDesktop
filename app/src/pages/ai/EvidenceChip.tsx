/**
 * M4 Answer：行内证据里不随 D03 改写的几种（规格 §5.4、§5.5）。时刻 chip、动态 chip、议程时段、裸时间在 TimeChip.tsx。
 * - WebChip：globe + 域名，悬停显示标题和停留时长，点击用默认浏览器打开。工具没给出这条网页记录时不显示（不编造）。
 * - AppMark：[app:] 行内标记，16px 应用图标 + 名称。
 * （[frame:…] 的 chip 是 TimeChip.tsx 的 TimeChip；旧的 EvidenceChip 名字已经没有调用方，D03 删了）
 * 联动：回答完成后（linkEnabled）悬停 / 聚焦 chip 时，右栏「来源」对应条目换中性底，反之亦然。
 */
import { useEffect, type FC } from "react";
import { Globe } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { useAiPage } from "./context";
import { evidenceKey } from "./types";
import { AppGlyph } from "./EvidencePreview";
import { useAnswerTurn, useHoverLink } from "./useEvidence";
import "./answer.css";

/* ---------------- 网页 ---------------- */

export type WebChipProps = {
  messageId: string;
  webId: number;
  url?: string;
  domain?: string;
  title?: string;
  dwellMs?: number;
};

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

export const WebChip: FC<WebChipProps> = ({ messageId, webId, ...given }) => {
  useT();
  const turn = useAnswerTurn();
  const known = given.url ? given : turn?.webById(webId);
  const turnId = turn?.turnId || messageId;
  const { hovered, bind } = useHoverLink(evidenceKey(turnId, "web", webId), { enabled: turn?.linkEnabled ?? true });
  if (!known?.url) return null;
  const domain = known.domain || known.url;
  const minutes = known.dwellMs ? Math.max(1, Math.round(known.dwellMs / 60_000)) : 0;
  const tip = [known.title, minutes ? tf("停留 {n} 分钟", { n: minutes }) : "", isWebUrl(known.url) ? t("用默认浏览器打开") : ""].filter(Boolean).join(" · ");
  const body = (
    <>
      <Globe size={12} aria-hidden className="aim-ev-ic" />
      {domain}
    </>
  );
  return isWebUrl(known.url) ? (
    <a
      className={`aim-ev aim-web${hovered ? " is-linked" : ""}`}
      href={known.url}
      target="_blank"
      rel="noopener noreferrer"
      title={tip}
      aria-label={tf("网页 {domain}", { domain })}
      {...bind}
    >
      {body}
    </a>
  ) : (
    <span className={`aim-ev aim-web${hovered ? " is-linked" : ""}`} title={tip} {...bind}>
      {body}
    </span>
  );
};

/* ---------------- 应用标记 ---------------- */

export const AppMark: FC<{ name: string; appId?: string }> = ({ name, appId }) => {
  const page = useAiPage();
  const icon = appId ? page.icons[appId] : undefined;
  const { requestIcons } = page;
  useEffect(() => {
    if (appId && !icon) requestIcons?.([appId]);
  }, [appId, icon, requestIcons]);
  return (
    <span className="aim-app">
      <AppGlyph icon={icon} name={name} size={16} />
      {name}
    </span>
  );
};
