import { useEffect, useMemo, useState } from "react";
import { Button } from "../ui/Button";
import { invoke } from "../platform";
import { fmtSize } from "../format";
import { Select } from "../ui/Select";
import { NumField } from "../ui/NumField";
import { Switch } from "../ui/Switch";
import { tf, useT } from "../i18n";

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

const DAY_OPTIONS = [
  { value: "0", label: "关闭" },
  { value: "7", label: "7 天后" },
  { value: "30", label: "30 天后" },
  { value: "90", label: "90 天后" },
  { value: "180", label: "180 天后" },
  { value: "365", label: "1 年后" },
];

const EXPIRE_OPTIONS = [
  { value: "0", label: "永不过期" },
  { value: "30", label: "保留 30 天" },
  { value: "90", label: "保留 90 天" },
  { value: "180", label: "保留 180 天" },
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


  const summary = useMemo(() => {
    if (!preview) return "正在计算可处理记录…";
    const bits: string[] = [];
    if (settings?.compressAfterDays) bits.push(`${preview.compressCount} 帧可压缩（${fmtSize(preview.compressBytes)}）`);
    if (settings?.expireAfterDays) bits.push(`${preview.expireCount} 帧将过期（${fmtSize(preview.expireBytes)}）`);
    return bits.length ? bits.join(" · ") : "压缩和过期清理均未启用";
  }, [preview, settings?.compressAfterDays, settings?.expireAfterDays]);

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
        <div className="st-card-head">历史压缩与过期清理</div>
        <p className="st-note">正在读取设置…</p>
      </section>
    );
  }

  const nothingEnabled = settings.compressAfterDays === 0 && settings.expireAfterDays === 0;

  return (
    <section className="card st-card history-maintenance">
      <div className="st-card-head">历史压缩与过期清理</div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">历史压缩</div>
          <div className="st-row-desc">把超过所选天数的旧截图重新压缩成体积更小的 JPEG（有损，优先保住文字可读性）；OCR、备注、收藏和时间信息不变</div>
        </div>
        <Select
          className="history-select"
          value={String(settings.compressAfterDays)}
          options={DAY_OPTIONS}
          onChange={(value) => update({ compressAfterDays: Number(value) })}
        />
      </div>
      {settings.compressAfterDays > 0 && (
        <div className="st-row history-subrow">
          <div className="st-row-main">
            <div className="st-row-title">单张目标体积</div>
            <div className="st-row-desc">可输入 80–1000 KB；优先保留文字可读性，复杂画面可能略高于目标值</div>
          </div>
          <NumField
            className="history-size-field"
            ariaLabel="单张目标体积（KB）"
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
          <div className="st-row-title">过期清理</div>
          <div className="st-row-desc">{t("超过保留时间后删除截图、OCR 文本、关联动态和同一时段的网页记录；执行前会再次确认")}</div>
        </div>
        <Select
          className="history-select"
          value={String(settings.expireAfterDays)}
          options={EXPIRE_OPTIONS}
          onChange={(value) => update({ expireAfterDays: Number(value) })}
        />
      </div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">始终保留收藏</div>
          <div className="st-row-desc">收藏截图保持原始质量，并跳过过期删除</div>
        </div>
        <Switch checked={settings.keepStarred} onChange={(next) => update({ keepStarred: next })} ariaLabel="保留收藏" />
      </div>
      <div className="st-row">
        <div className="st-row-main">
          <div className="st-row-title">每天自动维护</div>
          <div className="st-row-desc">应用启动后每天至多运行一次；默认关闭</div>
        </div>
        <Switch checked={settings.autoMaintenance} onChange={(next) => update({ autoMaintenance: next })} ariaLabel="自动维护" />
      </div>
      <div className="history-maintenance-footer">
        <div className="history-maintenance-status">
          <span>{summary}</span>
          {settings.lastRunAt && <span>上次维护：{new Date(settings.lastRunAt).toLocaleString("zh-CN", { hour12: false })}</span>}
          {result && (
            <strong>
              已压缩 {result.compressedCount} 帧、清理 {result.deletedCount} 帧，释放 {fmtSize(result.bytesFreed)}
              {result.failedCount ? `；${result.failedCount} 项未处理` : ""}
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
            <Button size="sm" type="button" onClick={() => setConfirming(false)}>取消</Button>
            <Button variant="danger" size="sm" type="button" onClick={run}>确认维护</Button>
          </div>
        ) : (
          <Button type="button" disabled={running || nothingEnabled} onClick={run}>
            {running ? "正在维护…" : "立即维护"}
          </Button>
        )}
      </div>
    </section>
  );
}
