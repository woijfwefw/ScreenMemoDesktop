/**
 * 存储页右栏 ·「设备与位置」：每台设备记了多少帧、全部截图合计、网页记录、数据目录（中间省略 + 完整路径的提示 +【打开】）。
 * 规格：docs/redesign/storage/SPEC.md「Devices and location」。
 */
import { Fragment } from "react";
import { FolderOpen, Globe, Layers, Monitor, Smartphone } from "lucide-react";
import { currentLang, tf, useT } from "../../i18n";
import { Button } from "../../ui/Button";
import { Tooltip } from "../../ui/Tooltip";
import { fmtSize } from "./model";
import { platformInfo, splitPath } from "./sideModel";
import type { DevicesCardProps } from "./types";
import "./side.css";

/** 网页记录从哪天开始：中文「2026/5/23」，英文按系统区域写月份缩写（「May 23, 2026」「23 May 2026」） */
function fmtStartDate(ms: number): string {
  const d = new Date(ms);
  if (currentLang() === "zh") return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  const nav = typeof navigator !== "undefined" ? navigator.language : "";
  const loc = nav && nav.toLowerCase().startsWith("en") ? nav : "en-US";
  return new Intl.DateTimeFormat(loc, { year: "numeric", month: "short", day: "numeric" }).format(d);
}

/** 提示框里的完整路径：分隔符后面允许换行（长路径按目录折行，不在目录名中间断开） */
function breakable(path: string) {
  return path.split(/(?<=[\\/])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

export function DevicesCard({ devices, frames, bytes, web, dataDir, onOpenDataDir, onOpenBrowserSettings }: DevicesCardProps) {
  const t = useT();
  // 帧统计还没到（设备列表已经有帧了，合计还是 0）：合计先占位，不写「0 帧」
  const loading = frames === 0 && bytes === 0 && devices.some((d) => d.count > 0);
  const { head, tail } = splitPath(dataDir);

  return (
    <section className="card st-card sg-side-card" aria-labelledby="sg-side-title">
      <div className="sg-card-head">
        <h2 className="sg-card-title" id="sg-side-title">
          {t("设备与位置")}
        </h2>
      </div>
      <ul className="sg-side-list">
        {devices.map((d) => {
          const p = platformInfo(d.platform);
          const Icon = p.kind === "phone" ? Smartphone : Monitor;
          return (
            <li className="sg-side-row" key={d.id}>
              <Icon size={16} className="sg-side-ic" aria-hidden />
              <span className="sg-side-t">
                <span className="sg-side-name">{d.name || t("未命名设备")}</span>
                {p.label && <span className="sg-side-meta">{p.label}</span>}
              </span>
              <span className="sg-side-v">{tf("{n} 帧", { n: d.count.toLocaleString() })}</span>
            </li>
          );
        })}

        <li className="sg-side-row sg-side-total">
          <Layers size={16} className="sg-side-ic" aria-hidden />
          <span className="sg-side-t">
            <span className="sg-side-name">{t("全部截图")}</span>
          </span>
          {loading ? (
            <span className="sg-skel sg-side-skel" aria-hidden />
          ) : (
            <span className="sg-side-v">
              {tf("{n} 帧", { n: frames.toLocaleString() })}
              <span className="sg-side-sep"> · </span>
              {fmtSize(bytes)}
            </span>
          )}
        </li>

        {web && web.count > 0 && (
          <li className="sg-side-row">
            <Globe size={16} className="sg-side-ic" aria-hidden />
            <span className="sg-side-t">
              <span className="sg-side-name">{tf("网页记录 {n} 条", { n: web.count.toLocaleString() })}</span>
              {web.earliest != null && <span className="sg-side-meta">{tf("{date} 起", { date: fmtStartDate(web.earliest) })}</span>}
            </span>
            {onOpenBrowserSettings && (
              <Button size="sm" variant="secondary" onClick={onOpenBrowserSettings}>
                {t("管理")}
              </Button>
            )}
          </li>
        )}

        <li className="sg-side-row sg-side-loc">
          <FolderOpen size={16} className="sg-side-ic" aria-hidden />
          <span className="sg-side-t sg-side-stack">
            <span className="sg-side-name">{t("数据位置")}</span>
            {dataDir ? (
              <Tooltip content={<span className="sg-side-fullpath">{breakable(dataDir)}</span>} describe={false}>
                {/* 可聚焦：键盘也能看到完整路径（读屏直接读到完整文字，省略只是 CSS；提示和它同文，不再挂 describedby） */}
                <span className="sg-side-path" tabIndex={0} dir="ltr">
                  {head && <span className="sg-side-path-head">{head}</span>}
                  <span className="sg-side-path-tail">{tail}</span>
                </span>
              </Tooltip>
            ) : (
              <span className="sg-skel sg-side-skel wide" />
            )}
          </span>
          <Button size="sm" variant="secondary" onClick={onOpenDataDir} disabled={!dataDir}>
            {t("打开")}
          </Button>
        </li>
      </ul>
    </section>
  );
}
