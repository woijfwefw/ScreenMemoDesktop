/**
 * 存储页（方案 a「刻度尺」+ 评审嫁接，设计稿 docs/redesign/storage/a-ruler.html，规格 docs/redesign/storage/SPEC.md）。
 *
 * 自上而下：
 *   1. 头条（不进卡片）：「N 个月的屏幕记忆，共占 X GB」→ 还能记多久（按近 30 天的节奏 + 当前维护设置）→ 依据 → 整盘分段条
 *   2. 存储刻度（招牌，整宽卡片）：全历史每天一根柱子（原图 / 已压缩 / ≈压缩前），压缩线、过期线画在尺子上，
 *      同卡底部是维护设置、预览、确认、上次维护
 *   3. 两栏：左「每一个字节」（数据目录逐项 + 清理）；右「设备与位置」+「一周里的记录时段」
 *   4. 按应用
 *
 * 数据：useStorage（storage_overview + storage_footprint）、useMaintenance（设置 / 预览 / 执行）、browser_events_stats。
 * 每部分只拿自己要的 props（types.ts），派生量（速度、推算、单帧大小）在这里算一次。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "../../platform";
import { useT } from "../../i18n";
import { useAppPalette } from "../../timeline/appColor";
import { useStorage } from "./useStorage";
import { useMaintenance } from "./useMaintenance";
import {
  compressedBytesPerFrame,
  compressionSavings,
  dayKey,
  DEFAULT_TARGET_KB,
  footprintParts,
  footprintTotal,
  projectRunway,
  rawBytesPerFrame,
  recentRate,
  recordedDays as countRecordedDays,
} from "./model";
import type { DeviceRow, WebStats } from "./types";
import { Hero } from "./Hero";
import { RulerCard } from "./RulerCard";
import { FootprintCard } from "./FootprintCard";
import { DevicesCard } from "./DevicesCard";
import { Punchcard } from "./Punchcard";
import { AppLedger } from "./AppLedger";
import "./storage.css";

export type StoragePageProps = {
  appName: (id: string | null) => string;
  icons: Record<string, string>;
  requestIcons: (ids: string[]) => void;
  devices: DeviceRow[];
  /** 数据目录（App 启动时取的；footprint 到了以它为准） */
  dataDir: string;
  onOpenDay: (day: string) => void;
  onOpenApps: () => void;
  onOpenBrowserSettings?: () => void;
};

export default function StoragePage({
  appName,
  icons,
  requestIcons,
  devices,
  dataDir,
  onOpenDay,
  onOpenApps,
  onOpenBrowserSettings,
}: StoragePageProps) {
  const t = useT();
  const storage = useStorage();
  const maintenance = useMaintenance();
  const [web, setWeb] = useState<WebStats | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      invoke<WebStats>("browser_events_stats")
        .then((value) => live && setWeb(value && typeof value.count === "number" ? value : null))
        .catch(() => live && setWeb(null));
    load();
    window.addEventListener("sm-storage-updated", load);
    return () => {
      live = false;
      window.removeEventListener("sm-storage-updated", load);
    };
  }, []);

  const { overview, footprint } = storage;
  const now = overview?.generatedAt ?? Date.now();
  const today = dayKey(now);

  const derived = useMemo(() => {
    const days = overview?.days ?? [];
    const settings = maintenance.settings;
    const recorded = countRecordedDays(days, today);
    const rate = overview ? recentRate(days, today) : null;
    const rawPerFrame = overview ? rawBytesPerFrame(days, today) : null;
    // 已压缩的帧当时用的单张目标体积：改了目标后，压缩后大小的估算按「现在 / 当时」缩放
    const measuredTargetKb = settings?.lastRun?.compressTargetKb ?? DEFAULT_TARGET_KB;
    const compressedPerFrame = overview && settings ? compressedBytesPerFrame(overview.frames, settings, measuredTargetKb) : 0;
    const savings = overview ? compressionSavings(days, overview.frames, today) : null;
    const runway =
      overview && footprint?.disk && settings
        ? projectRunway({ days, frames: overview.frames, today, free: footprint.disk.free, policy: settings, rate, measuredTargetKb })
        : null;
    const total = footprintTotal(footprintParts(overview?.frames.bytes ?? 0, footprint?.footprint ?? null));
    return { recorded, rate, rawPerFrame, compressedPerFrame, savings, runway, total, measuredTargetKb };
  }, [overview, footprint, maintenance.settings, today]);

  // 按全部历史的帧数排名给应用上色：颜色跟着应用走（同时间线活动条的登记表），这里只决定槽不够时谁并进「其他」
  const ranked = useMemo(
    () => (overview?.apps ?? []).filter((a) => a.appId).map((a) => ({ appId: a.appId, count: a.count })).sort((a, b) => b.count - a.count),
    [overview],
  );
  const palette = useAppPalette(icons, ranked, now);

  const onChanged = useCallback(() => window.dispatchEvent(new Event("sm-storage-updated")), []);
  const openDataDir = useCallback(() => {
    invoke("open_data_dir").catch(() => {});
  }, []);

  if (storage.error === "outdated") {
    return (
      <div className="sg-page">
        <section className="card st-card">
          <div className="st-row">
            <div className="st-row-main">
              <div className="st-row-title">{t("需要重启 ScreenMemo")}</div>
              <div className="st-row-desc">{t("新的存储页需要新版本的后台进程，重启 ScreenMemo 后就能看到。")}</div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="sg-page" aria-busy={!overview}>
      <Hero
        overview={overview}
        footprint={footprint}
        total={derived.total}
        today={today}
        recordedDays={derived.recorded}
        rate={derived.rate}
        runway={derived.runway}
        maintenance={maintenance}
        now={now}
        rawPerFrame={derived.rawPerFrame}
        measuredTargetKb={derived.measuredTargetKb}
      />
      <RulerCard
        overview={overview}
        today={today}
        recordedDays={derived.recorded}
        maintenance={maintenance}
        rawPerFrame={derived.rawPerFrame}
        compressedPerFrame={derived.compressedPerFrame}
        savings={derived.savings}
        measuredTargetKb={derived.measuredTargetKb}
        now={now}
        palette={palette}
        icons={icons}
        appName={appName}
        onOpenDay={onOpenDay}
      />
      <div className="sg-grid">
        <FootprintCard overview={overview} footprint={footprint} total={derived.total} now={now} onChanged={onChanged} />
        <div className="sg-side">
          <DevicesCard
            now={now}
            devices={devices}
            frames={overview?.frames.count ?? 0}
            bytes={overview?.frames.bytes ?? 0}
            web={web}
            dataDir={footprint?.dataDir || dataDir}
            onOpenDataDir={openDataDir}
            onOpenBrowserSettings={onOpenBrowserSettings}
          />
          <Punchcard overview={overview} now={now} />
        </div>
      </div>
      <AppLedger
        overview={overview}
        today={today}
        palette={palette}
        icons={icons}
        appName={appName}
        requestIcons={requestIcons}
        onOpenApps={onOpenApps}
      />
    </div>
  );
}
