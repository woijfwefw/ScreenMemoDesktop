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
};

export type AppInfo = { id: string; name: string; path?: string | null };
