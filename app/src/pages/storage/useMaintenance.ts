/**
 * 历史压缩与过期清理的状态（原 pages/HistoryMaintenance.tsx 的逻辑，搬出来给存储页的刻度尺卡片用）：
 * - 设置改了立即保存（和以前一样），同时记下改之前的设置：页面上给「撤销更改」；
 * - 预览数字（N 帧可压缩 / 将过期、网页记录条数）一律来自后端 history_maintenance_preview —— 和真正执行用的是同一套规则；
 *   图表上的斜线、下拉选项里的「省 ≈」只是客户端估算，界面上带 ≈；
 * - 开着过期时「立即维护」先进入确认（confirming），确认后才执行；
 * - 执行完记下真实结果（lastRun），并发 sm-storage-updated：存储页、时间线缩略图都刷新。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../../platform";

export type MaintenanceRun = {
  compressedCount: number;
  deletedCount: number;
  bytesFreed: number;
  failedCount: number;
  finishedAt: number;
  browserEventsDeleted: number;
  /** 这次压缩用的单张目标体积（KB）；老版本没记 */
  compressTargetKb?: number;
};

export type MaintenanceSettings = {
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
  autoMaintenance: boolean;
  lastRunAt: number | null;
  lastRun?: MaintenanceRun | null;
};

export type MaintenancePreview = {
  compressCount: number;
  compressBytes: number;
  expireCount: number;
  expireBytes: number;
  /** 一起删掉的网页记录条数（旧桌面进程没有这一项时为 0） */
  expireBrowserCount: number;
  /** 过期线以外因为「始终保留收藏」留下的帧（后端按执行时同一条截止线数；旧桌面进程没有时为 0） */
  expireStarredKept: number;
};

export const DEFAULT_MAINTENANCE: MaintenanceSettings = {
  compressAfterDays: 30,
  compressTargetKb: 240,
  expireAfterDays: 0,
  keepStarred: true,
  autoMaintenance: false,
  lastRunAt: null,
  lastRun: null,
};

export type MaintenanceState = {
  /** null = 还在读 */
  settings: MaintenanceSettings | null;
  preview: MaintenancePreview | null;
  /** 预览请求失败的原因（失败时 preview 为 null，别当成「正在计算」） */
  previewError: string;
  /** 改设置之前的样子；没改过 / 已撤销 / 已执行后 / 又手动改回原样后为 null */
  previous: MaintenanceSettings | null;
  update: (patch: Partial<MaintenanceSettings>) => void;
  revert: () => void;
  confirming: boolean;
  running: boolean;
  /** 这次页面里刚跑完的结果（显示「已压缩 N 帧…」） */
  result: MaintenanceRun | null;
  error: string;
  /** 开着过期且没在确认 → 进入确认；否则执行 */
  run: () => void;
  cancel: () => void;
  /** 没开压缩也没开过期 */
  nothingEnabled: boolean;
};

const SAVED_KEYS = ["compressAfterDays", "compressTargetKb", "expireAfterDays", "keepStarred", "autoMaintenance"] as const;

export function useMaintenance(): MaintenanceState {
  const [settings, setSettings] = useState<MaintenanceSettings | null>(null);
  const [preview, setPreview] = useState<MaintenancePreview | null>(null);
  /** 预览算失败（不是「还在算」）：界面写错误，不一直写「正在计算…」 */
  const [previewError, setPreviewError] = useState("");
  const [previous, setPrevious] = useState<MaintenanceSettings | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MaintenanceRun | null>(null);
  const [error, setError] = useState("");
  const settingsRef = useRef<MaintenanceSettings | null>(null);
  settingsRef.current = settings;
  const previousRef = useRef<MaintenanceSettings | null>(null);
  previousRef.current = previous;

  useEffect(() => {
    let live = true;
    invoke<MaintenanceSettings>("history_maintenance_settings")
      .then((value) => live && setSettings({ ...DEFAULT_MAINTENANCE, ...value }))
      .catch(() => live && setSettings(DEFAULT_MAINTENANCE));
    return () => {
      live = false;
    };
  }, []);

  // 预览跟着设置走（100 ms 防抖，连着改只算最后一次）；维护跑完 / 删了东西后也重算
  const [previewTick, setPreviewTick] = useState(0);
  useEffect(() => {
    // 维护跑完 / 删了东西、窗口重新拿到焦点（可能过了好久、过了零点）：截止线跟着「现在」走，预览要重算
    const bump = () => setPreviewTick((n) => n + 1);
    const onVisible = () => {
      if (document.visibilityState === "visible") bump();
    };
    window.addEventListener("sm-storage-updated", bump);
    window.addEventListener("focus", bump);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("sm-storage-midnight", bump);
    return () => {
      window.removeEventListener("sm-storage-updated", bump);
      window.removeEventListener("focus", bump);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("sm-storage-midnight", bump);
    };
  }, []);
  const previewKey = settings ? SAVED_KEYS.map((k) => String(settings[k])).join("|") : "";
  useEffect(() => {
    if (!settingsRef.current) return;
    let live = true;
    const timer = window.setTimeout(() => {
      invoke<MaintenancePreview>("history_maintenance_preview", { settings: settingsRef.current })
        .then((value) => {
          if (!live) return;
          setPreview({
            ...value,
            expireBrowserCount: Number(value?.expireBrowserCount) || 0,
            expireStarredKept: Number(value?.expireStarredKept) || 0,
          });
          setPreviewError("");
        })
        .catch((reason) => {
          if (!live) return;
          setPreview(null);
          setPreviewError(String(reason) || "error");
        });
    }, 100);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [previewKey, previewTick]);

  const save = useCallback((next: MaintenanceSettings) => {
    invoke("save_history_maintenance_settings", { settings: next }).catch((reason) => setError(String(reason)));
  }, []);

  const update = useCallback(
    (patch: Partial<MaintenanceSettings>) => {
      const current = settingsRef.current;
      if (!current) return;
      const next = { ...current, ...patch };
      if (SAVED_KEYS.every((k) => next[k] === current[k])) return;
      const before = previousRef.current;
      if (!before) setPrevious(current);
      // 手动改回了原来的设置：等于没改，不再算「预览中」，也不再给「撤销更改」
      else if (SAVED_KEYS.every((k) => next[k] === before[k])) setPrevious(null);
      setSettings(next);
      setResult(null);
      setConfirming(false);
      setError("");
      save(next);
    },
    [save],
  );

  const revert = useCallback(() => {
    const p = previousRef.current;
    if (p) {
      const current = settingsRef.current;
      const restored = { ...p, lastRunAt: current?.lastRunAt ?? p.lastRunAt, lastRun: current?.lastRun ?? p.lastRun };
      setSettings(restored);
      save(restored);
    }
    setPrevious(null);
    setConfirming(false);
    setResult(null);
    setError("");
  }, [save]);

  const execute = useCallback(async () => {
    const current = settingsRef.current;
    if (!current) return;
    setRunning(true);
    setConfirming(false);
    setResult(null);
    setError("");
    try {
      const value = await invoke<MaintenanceRun>("run_history_maintenance", { settings: current });
      setResult(value);
      setPrevious(null);
      setSettings((s) => (s ? { ...s, lastRunAt: value.finishedAt, lastRun: value } : s));
      window.dispatchEvent(new Event("sm-storage-updated"));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setRunning(false);
    }
  }, []);

  const run = useCallback(() => {
    const current = settingsRef.current;
    if (!current || running) return;
    if (current.expireAfterDays > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    void execute();
  }, [running, confirming, execute]);

  const cancel = useCallback(() => setConfirming(false), []);

  return {
    settings,
    preview,
    previewError,
    previous,
    update,
    revert,
    confirming,
    running,
    result,
    error,
    run,
    cancel,
    nothingEnabled: !!settings && settings.compressAfterDays === 0 && settings.expireAfterDays === 0,
  };
}
