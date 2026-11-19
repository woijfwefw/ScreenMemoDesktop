/**
 * 存储页的数据：storage_overview（数据 worker，帧统计，约 0.1–0.3 s）+ storage_footprint（主进程，目录与磁盘，首次约 1 s，缓存 10 分钟）。
 * 两个各自到、各自画：帧统计先到就先画图表，目录扫描慢一点也不挡着。
 *
 * 刷新：
 * - 「sm-storage-updated」（维护跑完、删了应用、导入）：两个都重取，目录强制重扫；
 * - 窗口重新拿到焦点 / 页面重新可见：只重取帧统计（今天的帧在涨），目录走缓存；
 * - 刷新期间保留上一次的结果（不闪骨架），失败也保留旧的，只记下错误。
 * 桌面进程还是旧版本（没有这两个命令，开发时只热更新了界面）：error = "outdated"，界面提示重启。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../../platform";
import type { StorageFootprintResult, StorageOverview } from "./model";

export type BackupFile = { name: string; bytes: number; modifiedAt: number };
export type FootprintData = StorageFootprintResult & { backupFiles: BackupFile[] };

export type StorageState = {
  overview: StorageOverview | null;
  footprint: FootprintData | null;
  /** 第一次加载失败 / 桌面进程太旧；刷新失败时旧数据还在，这里也会有值 */
  error: "outdated" | string | null;
  /** 正在重取（有旧数据时不显示骨架） */
  refreshing: boolean;
  reload: (opts?: { refresh?: boolean }) => void;
};

const isUnknownCommand = (reason: unknown) => /未知桌面命令|Unknown command|No handler/i.test(String(reason));

export function useStorage(): StorageState {
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [footprint, setFootprint] = useState<FootprintData | null>(null);
  const [error, setError] = useState<StorageState["error"]>(null);
  const [pending, setPending] = useState(0);
  // 只认最后一次请求的结果：连着刷新几次时，先发后到的旧结果不能盖掉新的
  const seq = useRef({ overview: 0, footprint: 0 });
  const live = useRef(true);

  const loadOverview = useCallback(() => {
    const id = ++seq.current.overview;
    setPending((n) => n + 1);
    invoke<StorageOverview>("storage_overview")
      .then((value) => {
        if (!live.current || id !== seq.current.overview) return;
        setOverview(value);
        setError((e) => (e === "outdated" ? e : null));
      })
      .catch((reason) => {
        if (!live.current || id !== seq.current.overview) return;
        setError(isUnknownCommand(reason) ? "outdated" : String(reason));
      })
      .finally(() => live.current && setPending((n) => n - 1));
  }, []);

  const loadFootprint = useCallback((refresh: boolean) => {
    const id = ++seq.current.footprint;
    setPending((n) => n + 1);
    invoke<FootprintData>("storage_footprint", { refresh })
      .then((value) => {
        if (!live.current || id !== seq.current.footprint) return;
        setFootprint({ ...value, backupFiles: Array.isArray(value.backupFiles) ? value.backupFiles : [] });
      })
      .catch((reason) => {
        if (!live.current || id !== seq.current.footprint) return;
        if (isUnknownCommand(reason)) setError("outdated");
        // 目录扫描失败不算整页失败：图表照常，合计里只少了截图以外的部分
      })
      .finally(() => live.current && setPending((n) => n - 1));
  }, []);

  const reload = useCallback(
    (opts: { refresh?: boolean } = {}) => {
      loadOverview();
      loadFootprint(opts.refresh === true);
    },
    [loadOverview, loadFootprint],
  );

  useEffect(() => {
    live.current = true;
    reload();
    const onUpdated = () => reload({ refresh: true });
    const onVisible = () => {
      if (document.visibilityState === "visible") loadOverview();
    };
    window.addEventListener("sm-storage-updated", onUpdated);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    // 过了零点：「今天」换了一天，帧统计重取（各部分的「今天 / 昨天」都从 overview.generatedAt 来），维护预览也重算
    let midnight = 0;
    const armMidnight = () => {
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5).getTime();
      midnight = window.setTimeout(() => {
        loadOverview();
        window.dispatchEvent(new Event("sm-storage-midnight"));
        armMidnight();
      }, next - now.getTime());
    };
    armMidnight();
    return () => {
      window.clearTimeout(midnight);
      live.current = false;
      window.removeEventListener("sm-storage-updated", onUpdated);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload, loadOverview]);

  return { overview, footprint, error, refreshing: pending > 0, reload };
}
