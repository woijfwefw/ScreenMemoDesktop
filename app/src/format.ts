/** 通用格式化（多页共用） */

export const fmtSize = (bytes: number) => {
  if (bytes <= 0) return "0 KB";
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(2)} GB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

/** OCR 文本块：[[x,y,w,h,"text"],…] */
export type OcrRegion = [number, number, number, number, string];

export function parseRegions(json: string | null): OcrRegion[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? (arr as OcrRegion[]) : [];
  } catch {
    return [];
  }
}
