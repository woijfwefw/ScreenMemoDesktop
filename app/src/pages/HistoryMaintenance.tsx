import { useEffect, useState } from "react";
import { Button } from "../ui/Button";
import { invoke } from "../platform";
import { fmtSize } from "../format";
import { Select } from "../ui/Select";
import { NumField } from "../ui/NumField";
import { Switch } from "../ui/Switch";
import { currentLang, tf, useT } from "../i18n";

export type HistoryMaintenanceSettings = {
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
  autoMaintenance: boolean;
  lastRunAt: number | null;
};

type Preview = {
  compressCount: number;
  compressBytes: number;
  expireCount: number;
  expireBytes: number;
};

type Result = {
  compressedCount: number;
  deletedCount: number;
  bytesFreed: number;
  failedCount: number;
  finishedAt: number;
};

const DEFAULTS: HistoryMaintenanceSettings = {
  compressAfterDays: 30,
  compressTargetKb: 240,
  expireAfterDays: 0,
  keepStarred: true,
  autoMaintenance: false,
  lastRunAt: null,
};

/** 下拉选项：label 是中文 key，带 n 的按 tf 填数字 */
type DayOption = { value: string; label: string; n?: number };

const DAY_OPTIONS: DayOption[] = [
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

export default function HistoryMaintenance() {
  const t = useT();
  const [settings, setSettings] = useState<HistoryMaintenanceSettings | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [running, setRunning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    invoke<HistoryMaintenanceSettings>("history_maintenance_settings")
      .then((value) => {
        setSettings(value);
      })
      .catch(() => {
        setSettings(DEFAULTS);
      });
  }, []);

  useEffect(() => {
    if (!settings) return;
    let live = true;
    const timer = window.setTimeout(() => {
      invoke<Preview>("history_maintenance_preview", { settings })
        .then((value) => live && setPreview(value))
        .catch(() => live && setPreview(null));
    }, 100);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [settings]);

  const update = (patch: Partial<HistoryMaintenanceSettings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    setResult(null);
    setConfirming(false);
    setError("");
    invoke("save_history_maintenance_settings", { settings: next }).catch((reason) => setError(String(reason)));
  };

  const options = (list: DayOption[]) =>
    list.map((o) => ({ value: o.value, label: o.n == null ? t(o.label) : tf(o.label, { n: o.n }) }));

  // 每次渲染现算（很便宜）：切换界面语言时跟着变
  const summary = (() => {
    if (!preview) return t("正在计算可处理记录…");
    const bits: string[] = [];
    if (settings?.compressAfterDays) bits.push(tf("{n} 帧可压缩（{size}）", { n: preview.compressCount, size: fmtSize(preview.compressBytes) }));
    if (settings?.expireAfterDays) bits.push(tf("{n} 帧将过期（{size}）", { n: preview.expireCount, size: fmtSize(preview.expireBytes) }));
    return bits.length ? bits.join(" · ") : t("压缩和过期清理均未启用");
  })();

  const run = async () => {
    if (!settings || running) return;
    const needsConfirmation = settings.expireAfterDays > 0;
    if (needsConfirmation && !confirming) {
      setConfirming(true);
      return;
    }
    setRunning(true);
    setConfirming(false);
    setResult(null);
    setError("");
    try {
      const value = await invoke<Result>("run_history_maintenance", { settings });
      setResult(value);
      setSettings((current) => current ? { ...current, lastRunAt: value.finishedAt } : current);
      window.dispatchEvent(new Event("sm-storage-updated"));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setRunning(false);
    }
  };

  if (!settings) {
    return (
      <section className="card st-card history-maintenance">
        <div className="st-card-head">{t("历史压缩与过期清理")}</div>
        <p className="st-note">{t("正在读取设置…")}</p>
      </section>
    );
  }

  const nothingEnabled = settings.compressAfterDays === 0 && settings.expireAfterDays === 0;

  return (
    <section className="card st-card history-maintenance">
      <div className="st-card-head">{t("历史压缩与过期清理")}</div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">{t("历史压缩")}</div>
          <div className="st-row-desc">
            {t("把超过所选天数的旧截图重新压缩成体积更小的 JPEG（有损，优先保住文字可读性）；OCR、备注、收藏和时间信息不变")}
          </div>
        </div>
        <Select
          className="history-select"
          ariaLabel={t("历史压缩")}
          value={String(settings.compressAfterDays)}
          options={options(DAY_OPTIONS)}
          onChange={(value) => update({ compressAfterDays: Number(value) })}
        />
      </div>
      {settings.compressAfterDays > 0 && (
        <div className="st-row history-subrow">
          <div className="st-row-main">
            <div className="st-row-title">{t("单张目标体积")}</div>
            <div className="st-row-desc">{t("可输入 80–1000 KB；优先保留文字可读性，复杂画面可能略高于目标值")}</div>
          </div>
          <NumField
            className="history-size-field"
            ariaLabel={t("单张目标体积（KB）")}
            suffix="KB"
            min={80}
            max={1000}
            step={10}
            value={settings.compressTargetKb}
            clamp={(raw) => (Number.isFinite(raw) ? Math.min(1000, Math.max(80, Math.round(raw))) : settings.compressTargetKb)}
            onCommit={(kb) => update({ compressTargetKb: kb })}
          />
        </div>
      )}
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">{t("过期清理")}</div>
          <div className="st-row-desc">{t("超过保留时间后删除截图、OCR 文本、关联动态和同一时段的网页记录；执行前会再次确认")}</div>
        </div>
        <Select
          className="history-select"
          ariaLabel={t("过期清理")}
          value={String(settings.expireAfterDays)}
          options={options(EXPIRE_OPTIONS)}
          onChange={(value) => update({ expireAfterDays: Number(value) })}
        />
      </div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">{t("始终保留收藏")}</div>
          <div className="st-row-desc">{t("收藏截图保持原始质量，并跳过过期删除")}</div>
        </div>
        <Switch checked={settings.keepStarred} onChange={(next) => update({ keepStarred: next })} ariaLabel={t("保留收藏")} />
      </div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">{t("每天自动维护")}</div>
          <div className="st-row-desc">{t("应用启动后每天至多运行一次；默认关闭")}</div>
        </div>
        <Switch checked={settings.autoMaintenance} onChange={(next) => update({ autoMaintenance: next })} ariaLabel={t("自动维护")} />
      </div>
      <div className="history-maintenance-footer">
        <div className="history-maintenance-status">
          <span>{summary}</span>
          {settings.lastRunAt && (
            <span>
              {tf("上次维护：{time}", {
                time: new Date(settings.lastRunAt).toLocaleString(currentLang() === "en" ? "en-US" : "zh-CN", { hour12: false }),
              })}
            </span>
          )}
          {result && (
            <strong>
              {tf("已压缩 {a} 帧、清理 {b} 帧，释放 {size}", {
                a: result.compressedCount,
                b: result.deletedCount,
                size: fmtSize(result.bytesFreed),
              })}
              {result.failedCount ? tf("；{n} 项未处理", { n: result.failedCount }) : ""}
            </strong>
          )}
          {error && <span className="st-error">{error}</span>}
        </div>
        {confirming ? (
          <div className="history-confirm">
            <span>
              {preview
                ? tf("确定永久删除 {n} 帧及同一时段的网页记录？", { n: preview.expireCount })
                : t("确定永久删除所有已过期的截图和网页记录？")}
            </span>
            <Button size="sm" type="button" onClick={() => setConfirming(false)}>
              {t("取消")}
            </Button>
            <Button variant="danger" size="sm" type="button" onClick={run}>
              {t("确认维护")}
            </Button>
          </div>
        ) : (
          <Button type="button" disabled={running || nothingEnabled} onClick={run}>
            {running ? t("正在维护…") : t("立即维护")}
          </Button>
        )}
      </div>
    </section>
  );
}
