/**
 * 存储页各部分的 props 契约（StoragePage.tsx 组装；每部分一个文件 + 一个 css + 一个 strings 文件）。
 * 设计依据：docs/redesign/storage/SPEC.md（刻度尺方案 a-ruler + 评审的嫁接与必改项）。
 */
import type { AppPalette } from "../../timeline/appColor";
import type { MaintenanceState } from "./useMaintenance";
import type { FootprintData } from "./useStorage";
import type { Rate, Runway, Savings, StorageOverview } from "./model";

export type DeviceRow = { id: string; name: string; platform: string; count: number };
export type WebStats = { count: number; earliest: number | null; latest: number | null };

/** 头条 + 整盘分段条 */
export type HeroProps = {
  overview: StorageOverview | null;
  footprint: FootprintData | null;
  /** ScreenMemo 合计（截图 + 数据目录里其他东西）；目录还没扫完时 = 只有截图，footprint 为 null */
  total: number;
  today: string;
  recordedDays: number;
  rate: Rate | null;
  /** 按当前（已保存的）维护设置推算；null = 还没有数据 */
  runway: Runway | null;
  maintenance: MaintenanceState;
  /** 页面的「现在」（= overview.generatedAt）：今天 / 昨天都按它算，和其他部分同一个时钟 */
  now: number;
  /** 最近未压缩的单帧平均字节（依据行写「按原始大小」的每天新增用） */
  rawPerFrame: number | null;
  /** 已压缩的帧当时用的单张目标体积（KB），传给 compressedBytesPerFrame / projectGrowth */
  measuredTargetKb: number;
};

/** 招牌：全历史刻度尺 + 同卡的维护设置 / 预览 / 确认 / 上次维护 */
export type RulerCardProps = {
  overview: StorageOverview | null;
  today: string;
  recordedDays: number;
  maintenance: MaintenanceState;
  /** 最近未压缩的单帧平均字节（估算压缩前大小用）；没有数据时 null */
  rawPerFrame: number | null;
  /** 压缩后的单帧平均字节（实测或按目标估） */
  compressedPerFrame: number;
  savings: Savings | null;
  /** 已压缩的帧当时用的单张目标体积（KB），传给 dayFates，让「单张目标体积」影响预览估算 */
  measuredTargetKb: number;
  /** 页面的「现在」（= overview.generatedAt） */
  now: number;
  palette: AppPalette;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
  /** 点某一天 → 时间线那一天 */
  onOpenDay: (day: string) => void;
};

/** 「每一个字节」：数据目录逐项 + 可清理项的动作 */
export type FootprintCardProps = {
  overview: StorageOverview | null;
  footprint: FootprintData | null;
  total: number;
  /** 页面的「现在」（= overview.generatedAt）：日期只按它判断今年 / 往年 */
  now: number;
  /** 清理完：重取数据（StoragePage 会发 sm-storage-updated） */
  onChanged: () => void;
};

/** 设备与位置 */
export type DevicesCardProps = {
  /** 页面的「现在」（= overview.generatedAt） */
  now: number;
  devices: DeviceRow[];
  frames: number;
  bytes: number;
  web: WebStats | null;
  dataDir: string;
  onOpenDataDir: () => void;
  onOpenBrowserSettings?: () => void;
};

/** 一周里的记录时段（星期 × 小时，按帧数） */
export type PunchcardProps = {
  overview: StorageOverview | null;
  now: number;
};

/** 按应用 */
export type AppLedgerProps = {
  overview: StorageOverview | null;
  today: string;
  palette: AppPalette;
  icons: Record<string, string>;
  appName: (id: string | null) => string;
  requestIcons: (ids: string[]) => void;
  onOpenApps: () => void;
};
