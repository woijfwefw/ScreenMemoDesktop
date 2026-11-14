/** 前后端共享的行结构（与壳进程 serde camelCase 对齐）。 */

export type FrameRow = {
  id: number;
  capturedAt: number;
  absPath: string;
  appId: string | null;
  ocrText: string | null;
  deviceId: string;
  starred: boolean;
  note: string | null;
  ocrRegions: string | null;
  fileSize: number;
  /** 截图时前台窗口标题（screenshots.window_title）；老数据 / 取不到时为 null。
   *  可选：AI 工具、动态样本等少数来源构造的行可能不带它。 */
  windowTitle?: string | null;
  /** 浏览器扩展对上的网页（已按当前浏览器设置过滤；domain 是显示用的 Unicode 域名）。
   *  可选：大多数来源不带，查看器自己用 frame_page 去问；带了（哪怕是 null = 没对上网页）就直接用，不再问。 */
  url?: string | null;
  domain?: string | null;
  /** 仅用于从动态卡片打开大图时携带对应的 AI 图片描述，不落库到 screenshots。 */
  aiDescription?: string | null;
  aiProvider?: string | null;
  aiModel?: string | null;
};

export type HomeStats = {
  totalCount: number;
  todayCount: number;
  lastCapturedAt: number | null;
  devices: { id: string; name: string; platform: string; count: number }[];
  days: { day: string; count: number }[];
  dayCount: number;
  appCount: number;
  totalSize: number;
  /** 收藏（starred）帧总数；侧栏「收藏」计数用 */
  starredCount?: number;
};

export type AppInfo = { id: string; name: string; path?: string | null };

/** 每个应用的统计（app_overview）。appId 为空串 = 没有应用 id 的帧（未知应用） */
export type AppStatEx = {
  appId: string;
  count: number;
  totalSize: number;
  lastCapturedAt: number;
  /** app_stats 兜底时没有这两项 */
  firstCapturedAt: number | null;
  /** 有截图记录的本地日数（全部历史） */
  activeDays: number | null;
};

/** 某个应用某个本地日的帧数（day = YYYY-MM-DD） */
export type AppDailyCount = { appId: string; day: string; count: number };

/** 应用页一次取齐：统计 + 近 30 天逐日帧数 + 每个应用的最近一帧 */
export type AppOverview = {
  apps: AppStatEx[];
  daily: AppDailyCount[];
  latest: FrameRow[];
};
