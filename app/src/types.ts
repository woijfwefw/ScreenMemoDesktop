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
};

export type HomeStats = {
  totalCount: number;
  todayCount: number;
  lastCapturedAt: number | null;
  devices: { id: string; name: string; platform: string; count: number }[];
  days: { day: string; count: number }[];
};

export type AppInfo = { id: string; name: string; path?: string | null };
