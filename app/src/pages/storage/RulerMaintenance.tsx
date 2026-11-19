/**
 * 存储刻度卡片的下半：维护设置（和刻度尺同卡，隔一条发丝线）。
 *
 * - 「当前」一句话说清现在的规则；改过设置（maintenance.previous 不为空）后给「撤销更改」；
 * - 一行紧凑的控件（标签在行内）：历史压缩 / 单张目标体积 / 过期清理 / 始终保留收藏 / 每天自动维护；
 *   窄了换行时两个开关一起走，不会单独剩一个；「始终保留收藏」一直可用（它同时管压缩和过期）；
 * - 预览一句（数字全来自后端 history_maintenance_preview）、上次维护的真实结果、【立即维护】；
 * - 开着过期时先在行内确认（危险色图标 + 文字，没有底色），确认句里的帧数、网页记录条数来自预览。
 * 焦点在这一块里（正在调设置）/ 鼠标停在预览那句话上时告诉父组件（onEngage）：图上进入预览
 * （隐藏 ≈压缩前的帽，状态带分出「将压缩 / 将删除」）。只是路过这块不算：不然鼠标往下一挪图就变样。
 */
import { useEffect, useId, useState } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { currentLang, t, tf, useT } from "../../i18n";
import { Button } from "../../ui/Button";
import { NumField } from "../../ui/NumField";
import { Select } from "../../ui/Select";
import { Switch } from "../../ui/Switch";
import { addDays, fmtCount, fmtSize, inSentence, lastRunTime, whenParts } from "./model";
import type { MaintenanceRun, MaintenanceSettings, MaintenanceState } from "./useMaintenance";
import { ageTf } from "./RulerChart";
import { ymd } from "./rulerModel";

type DayOption = { value: string; label: string; n?: number };
const COMPRESS_OPTIONS: DayOption[] = [
  { value: "0", label: "不压缩" },
  { value: "7", label: "{n} 天后", n: 7 },
  { value: "30", label: "{n} 天后", n: 30 },
  { value: "90", label: "{n} 天后", n: 90 },
  { value: "180", label: "{n} 天后", n: 180 },
  { value: "365", label: "1 年后" },
];
const EXPIRE_OPTIONS: DayOption[] = [
  { value: "0", label: "永不过期" },
  { value: "30", label: "保留 {n} 天", n: 30 },
  { value: "90", label: "保留 {n} 天", n: 90 },
  { value: "180", label: "保留 {n} 天", n: 180 },
  { value: "365", label: "保留 1 年" },
  { value: "730", label: "保留 2 年" },
];
const options = (list: DayOption[]) => list.map((o) => ({ value: o.value, label: o.n == null ? t(o.label) : tf(o.label, { n: o.n }) }));

export type RulerMaintenanceProps = {
  maintenance: MaintenanceState;
  today: string;
  /** 页面的「现在」：上次维护的今天 / 昨天按它算（和头条同一个时钟、同一种写法） */
  now: number;
  /** 第一帧那天（确认句的起始日期）；还没有记录时 null */
  firstDay: string | null;
  compressedPerFrame: number;
  onEngage: (on: boolean) => void;
};

/** 「当前：…」那句话（天 / 年的单位写在整句模板里，英文才不会拼出「30 d」） */
export function currentSentence(s: MaintenanceSettings): string {
  const a =
    s.compressAfterDays > 0
      ? ageTf(
          s.compressAfterDays,
          ["{n} 天前的截图压缩到约 {kb} KB（文字照样能搜到）", "1 年前的截图压缩到约 {kb} KB（文字照样能搜到）", "{n} 年前的截图压缩到约 {kb} KB（文字照样能搜到）"],
          { kb: s.compressTargetKb },
        )
      : t("截图不压缩");
  const b =
    s.expireAfterDays > 0
      ? ageTf(s.expireAfterDays, ["{n} 天前的记录会被删除", "1 年前的记录会被删除", "{n} 年前的记录会被删除"])
      : t("记录永不过期");
  const c = s.keepStarred ? t("收藏的截图不压缩也不删除") : t("收藏的截图也照常压缩和删除");
  return tf("当前：{a}，{b}；{c}。", { a, b, c });
}

/**
 * 「上次维护 …」那句话（settings.lastRun 是后端存下的真实结果；只有时间时只写时间）。
 * at = lastRunTime(settings)（头条用同一个），now = 页面的「现在」：两处写出来的时间一字不差。
 */
export function lastRunSentence(run: MaintenanceRun | null | undefined, at: number | null, now: number): string {
  const when = at ?? run?.finishedAt ?? null;
  if (!when) return t("还没维护过");
  const w = whenParts(when, now);
  const time =
    w.kind === "today"
      ? inSentence(tf("今天 {time}", { time: w.text }), currentLang())
      : w.kind === "yesterday"
        ? inSentence(tf("昨天 {time}", { time: w.text }), currentLang())
        : w.text;
  let s = tf("上次维护 {time}", { time });
  if (!run) return s;
  const bits: string[] = [];
  if (run.compressedCount > 0) bits.push(tf("压缩了 {n} 帧", { n: fmtCount(run.compressedCount) }));
  if (run.deletedCount > 0) bits.push(tf("删除了 {n} 帧", { n: fmtCount(run.deletedCount) }));
  if (bits.length) {
    s += ` · ${bits.join(t("、"))}`;
    if (run.bytesFreed > 0) s += tf("，腾出 {size}", { size: fmtSize(run.bytesFreed) });
  } else s += ` · ${t("没有需要处理的记录")}`;
  if (run.failedCount > 0) s += tf("；{n} 项未处理", { n: fmtCount(run.failedCount) });
  return s;
}

export function RulerMaintenance({ maintenance, today, now, firstDay, compressedPerFrame, onEngage }: RulerMaintenanceProps) {
  const t = useT();
  const id = useId();
  const { settings, preview, previewError, previous, update, revert, confirming, running, result, error, run, cancel, nothingEnabled } = maintenance;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => onEngage(hovered || focused), [hovered, focused, onEngage]);

  if (!settings) {
    return (
      <div className="sg-ruler-maint">
        <p className="sg-ruler-now">{t("正在读取设置…")}</p>
      </div>
    );
  }

  const C = settings.compressAfterDays;
  const E = settings.expireAfterDays;
  const hasExpire = !!preview && preview.expireCount > 0;
  // 收藏留下几帧：后端按执行时同一条截止线数的
  const kept = hasExpire ? preview.expireStarredKept : 0;
  // 预览算失败：说清楚，不要一直「正在计算…」
  const failed = !preview && !!previewError;

  let previewLine: string;
  if (failed) previewLine = t("没法计算这次维护会处理什么");
  else if (!preview) previewLine = t("正在计算…");
  else if (preview.compressCount + preview.expireCount <= 0) previewLine = t("没有需要处理的记录");
  else {
    const parts: string[] = [];
    if (preview.compressCount > 0)
      parts.push(
        tf("压缩 {n} 帧（{size} → ≈ {after}）", {
          n: fmtCount(preview.compressCount),
          size: fmtSize(preview.compressBytes),
          after: fmtSize(preview.compressCount * compressedPerFrame),
        }),
      );
    if (preview.expireCount > 0)
      parts.push(
        preview.expireBrowserCount > 0
          ? tf("删除 {m} 帧和 {w} 条网页记录（{size}）", {
              m: fmtCount(preview.expireCount),
              w: fmtCount(preview.expireBrowserCount),
              size: fmtSize(preview.expireBytes),
            })
          : tf("删除 {m} 帧（{size}）", { m: fmtCount(preview.expireCount), size: fmtSize(preview.expireBytes) }),
      );
    if (kept > 0) parts.push(tf("收藏的 {k} 帧保留", { k: fmtCount(kept) }));
    previewLine = tf("下次维护：{what}", { what: parts.join(" · ") });
  }
  const hasWork = !!preview && preview.compressCount + preview.expireCount > 0;

  let confirmText = "";
  if (confirming) {
    if (preview && preview.expireCount > 0) {
      const from = firstDay ? ymd(firstDay) : "…";
      const to = ymd(addDays(today, -E));
      confirmText =
        (preview.expireBrowserCount > 0
          ? tf("将永久删除 {from}–{to} 的 {n} 帧截图和它们的文字记录，以及这段时间的 {w} 条网页记录，腾出 {size}。", {
              from,
              to,
              n: fmtCount(preview.expireCount),
              w: fmtCount(preview.expireBrowserCount),
              size: fmtSize(preview.expireBytes),
            })
          : tf("将永久删除 {from}–{to} 的 {n} 帧截图和它们的文字记录，腾出 {size}。", {
              from,
              to,
              n: fmtCount(preview.expireCount),
              size: fmtSize(preview.expireBytes),
            })) +
        (kept > 0 ? tf("收藏的 {k} 帧保留。", { k: fmtCount(kept) }) : "") +
        t("删除后无法恢复。");
    } else confirmText = preview ? t("没有到期的记录要删除。") : failed ? t("没法计算这次维护会处理什么") : t("正在计算…");
  }

  return (
    <div
      className="sg-ruler-maint"
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <p className="sg-ruler-now">
        {currentSentence(settings)}
        {previous && (
          <button type="button" className="sg-ruler-link" onClick={revert}>
            {t("撤销更改")}
          </button>
        )}
      </p>

      <div className="sg-ruler-ctl">
        <div className="sg-ruler-ctl-group">
          <span className="sg-ruler-field">
            <span className="lbl" id={`${id}-cmp`}>
              {t("历史压缩")}
            </span>
            <Select
              size="sm"
              className="sg-ruler-select"
              labelledBy={`${id}-cmp`}
              value={String(C)}
              options={options(COMPRESS_OPTIONS)}
              onChange={(v) => update({ compressAfterDays: Number(v) })}
            />
          </span>
          <span className="sg-ruler-field">
            <span className="lbl" aria-hidden>
              {t("单张目标体积")}
            </span>
            <NumField
              className="sg-ruler-num"
              ariaLabel={t("单张目标体积（KB）")}
              suffix="KB"
              min={80}
              max={1000}
              step={10}
              disabled={C <= 0}
              value={settings.compressTargetKb}
              clamp={(raw) => (Number.isFinite(raw) && raw > 0 ? Math.min(1000, Math.max(80, Math.round(raw))) : settings.compressTargetKb)}
              onCommit={(kb) => update({ compressTargetKb: kb })}
            />
          </span>
          <span className="sg-ruler-field">
            <span className="lbl" id={`${id}-exp`}>
              {t("过期清理")}
            </span>
            <Select
              size="sm"
              className="sg-ruler-select"
              labelledBy={`${id}-exp`}
              value={String(E)}
              options={options(EXPIRE_OPTIONS)}
              onChange={(v) => update({ expireAfterDays: Number(v) })}
            />
          </span>
        </div>
        <div className="sg-ruler-ctl-group switches">
          <label className="sg-ruler-field">
            <span className="lbl" id={`${id}-star`}>
              {t("始终保留收藏")}
            </span>
            <Switch size="sm" checked={settings.keepStarred} labelledBy={`${id}-star`} onChange={(v) => update({ keepStarred: v })} />
          </label>
          <label className="sg-ruler-field">
            <span className="lbl" id={`${id}-auto`}>
              {t("每天自动维护")}
            </span>
            <Switch size="sm" checked={settings.autoMaintenance} labelledBy={`${id}-auto`} onChange={(v) => update({ autoMaintenance: v })} />
          </label>
        </div>
      </div>

      <div className="sg-ruler-foot">
        <div className="sg-ruler-pv">
          <div
            className={`sg-ruler-pv-line${failed ? " st-error" : ""}`}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            {hasWork && <i className="sg-ruler-key hatch" aria-hidden />}
            {previewLine}
          </div>
          <div className="sg-ruler-last">{lastRunSentence(settings.lastRun ?? result, lastRunTime(settings), now)}</div>
        </div>
        <Button size="sm" variant="secondary" disabled={nothingEnabled || running} onClick={run} className="sg-ruler-run">
          <RefreshCw size={14} strokeWidth={1.9} aria-hidden className={running ? "spin" : undefined} />
          {running ? t("正在维护…") : t("立即维护")}
        </Button>
      </div>

      {confirming && (
        <div className="sg-ruler-confirm" role="alert">
          <TriangleAlert size={16} strokeWidth={1.9} aria-hidden />
          <p>{confirmText}</p>
          <Button size="sm" variant="ghost" onClick={cancel}>
            {t("取消")}
          </Button>
          <Button size="sm" variant="danger" onClick={run} disabled={running}>
            {preview && preview.expireCount > 0 ? tf("删除 {n} 帧并维护", { n: fmtCount(preview.expireCount) }) : t("立即维护")}
          </Button>
        </div>
      )}

      {error && <p className="st-error sg-ruler-error">{error}</p>}
    </div>
  );
}
