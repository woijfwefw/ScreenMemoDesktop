/**
 * 存储页右栏 ·「设备与位置」：每台设备记了多少帧、全部截图合计、网页记录、数据目录（中间省略 + 完整路径的提示 +【打开】）。
 * 规格：docs/redesign/storage/SPEC.md「Devices and location」。
 */
import { Fragment, useId } from "react";
import { FolderOpen, Globe, Layers, Monitor, Smartphone } from "lucide-react";
import { tf, useT } from "../../i18n";
import { Button } from "../../ui/Button";
import { Tooltip } from "../../ui/Tooltip";
import { fmtCount, fmtShortDate, fmtSize } from "./model";
import { platformInfo, splitPath } from "./sideModel";
import type { DevicesCardProps } from "./types";
import "./side.css";

/** 提示框里的完整路径：分隔符后面允许换行（长路径按目录折行，不在目录名中间断开） */
function breakable(path: string) {
  return path.split(/(?<=[\\/])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

export function DevicesCard({ now, devices, frames, bytes, web, dataDir, onOpenDataDir, onOpenBrowserSettings }: DevicesCardProps) {
  const t = useT();
  const titleId = useId();
  // 帧统计还没到（设备列表已经有帧了，合计还是 0）：合计先占位，不写「0 帧」
  const loading = frames === 0 && bytes === 0 && devices.some((d) => d.count > 0);
  const { head, tail } = splitPath(dataDir);

  return (
    <section className="card st-card sg-side-card" aria-labelledby={titleId}>
      <div className="sg-card-head">
        <h2 className="sg-card-title" id={titleId}>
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
                {/* 设备名算个人内容：隐私遮挡开着时糊掉（privacy.css .sg-device-name）；「未命名设备」是界面文案，不糊 */}
                <span className={`sg-side-name${d.name ? " sg-device-name" : ""}`}>{d.name || t("未命名设备")}</span>
                {p.label && <span className="sg-side-meta">{p.label}</span>}
              </span>
              <span className="sg-side-v">{tf("{n} 帧", { n: fmtCount(d.count) })}</span>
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
              {tf("{n} 帧", { n: fmtCount(frames) })}
              <span className="sg-side-sep"> · </span>
              {fmtSize(bytes)}
            </span>
          )}
        </li>

        {web && web.count > 0 && (
          <li className="sg-side-row">
            <Globe size={16} className="sg-side-ic" aria-hidden />
            {/* 同设备行：名字 + 起始日期，条数靠右（数字是这一行要说的事，不能被省略号吃掉） */}
            <span className="sg-side-t">
              <span className="sg-side-name">{t("网页记录")}</span>
              {web.earliest != null && <span className="sg-side-meta">{tf("{date} 起", { date: fmtShortDate(web.earliest, now) })}</span>}
            </span>
            <span className="sg-side-v">{tf("{n} 条", { n: fmtCount(web.count) })}</span>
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
