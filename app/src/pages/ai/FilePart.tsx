/**
 * 消息里的文件 part（assistant-ui 的 FileMessagePartComponent）：一个文件条 —— 类型图标、文件名、大小（能算出来时）、下载。
 * - 文件名挂 data-slot="file-name"：隐私模式（privacy.css）靠它糊掉；
 * - 下载链接只给 data: / blob: / http(s): 地址；按 id 引用的文件（没有内容）不给链接；
 * - 文件名缺省时显示「未命名文件」。
 * 样式在 answer.css（.aui-file-*）。引入顺序：放在 AnswerMarkdown 之后引入它，answer.css 的先后不会变。
 */
import type { FC } from "react";
import { BracesIcon, DownloadIcon, FileIcon, FileTextIcon, ImageIcon, MusicIcon, VideoIcon } from "lucide-react";
import type { FileMessagePartComponent } from "@assistant-ui/react";
import { useT } from "../../i18n";
import "./answer.css";

type IconComponent = FC<{ className?: string; strokeWidth?: number; "aria-hidden"?: boolean | "true" }>;

export function getMimeTypeIcon(mimeType: string): IconComponent {
  const type = mimeType.toLowerCase();
  if (type.startsWith("image/")) return ImageIcon;
  if (type === "application/pdf") return FileTextIcon;
  if (type === "application/json") return BracesIcon;
  if (type.startsWith("text/")) return FileTextIcon;
  if (type.startsWith("audio/")) return MusicIcon;
  if (type.startsWith("video/")) return VideoIcon;
  return FileIcon;
}

export type FileDataKind = "data-uri" | "url" | "base64" | "id";

export function getFileDataKind(data: string, sourceType?: "url" | "id"): FileDataKind {
  if (sourceType === "url" && /^data:/i.test(data)) return "data-uri";
  if (sourceType) return sourceType;
  if (/^data:/i.test(data)) return "data-uri";
  if (/^https?:\/\//i.test(data)) return "url";
  return "base64";
}

export function getBase64Size(base64: string): number {
  const comma = base64.indexOf(",");
  const body = comma >= 0 ? base64.slice(comma + 1) : base64;
  const padding = (body.match(/=/g) || []).length;
  return Math.floor((body.length * 3) / 4) - padding;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 下载地址：只认 data: / blob: / http(s):，base64 补成 data URI；其余（按 id 引用、别的协议）没有 */
export function fileDownloadHref(data: unknown, mimeType: string, sourceType?: "url" | "id"): string | null {
  if (typeof data !== "string") return null;
  const kind = getFileDataKind(data, sourceType);
  if (kind === "id") return null;
  if (kind === "url" && !/^(https?:\/\/|blob:)/i.test(data)) return null;
  return kind === "base64" ? `data:${mimeType};base64,${data}` : data;
}

export const FilePart: FileMessagePartComponent = ({ filename, data, mimeType, sourceType }) => {
  const t = useT();
  const Icon = mimeType ? getMimeTypeIcon(mimeType) : FileIcon;
  const kind = typeof data === "string" ? getFileDataKind(data, sourceType) : "id";
  const size = typeof data === "string" && (kind === "base64" || kind === "data-uri") ? getBase64Size(data) : null;
  const href = fileDownloadHref(data, mimeType, sourceType);
  return (
    <div data-slot="file-root" className="aui-file-root">
      <span data-slot="file-icon" className="aui-file-icon">
        <Icon strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="aui-file-text">
        <span data-slot="file-name" className="aui-file-name">
          {filename || t("未命名文件")}
        </span>
        {size != null && (
          <span data-slot="file-size" className="aui-file-size">
            {formatFileSize(size)}
          </span>
        )}
      </span>
      {href && (
        <a
          data-slot="file-download"
          className="aui-file-download"
          href={href}
          download={filename || "download"}
          aria-label={t("下载")}
          {...(kind === "url" ? { target: "_blank", rel: "noopener noreferrer" } : null)}
        >
          <DownloadIcon strokeWidth={1.75} aria-hidden="true" />
        </a>
      )}
    </div>
  );
};
