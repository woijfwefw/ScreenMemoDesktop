/**
 * 附件缩略图：输入框里（可移除）和用户消息里（只看）。assistant-ui 的 AttachmentPrimitive 管数据和「移除」，界面全是我们自己的。
 *
 * - 有图可看的图片附件：缩略图是一个真 <button>（aria-haspopup="dialog"），点开套件的 Lightbox 看大图。
 *   Lightbox 渲染成按钮的兄弟、传送到 body：不嵌在按钮里（无效嵌套，点击会冒泡回按钮），
 *   也不落在输入框外壳（cursor:text，focusPolicy 靠它认输入框）和 <form> 里面。
 * - 其他附件：<span role="img" tabIndex={0}>，只为了能用键盘看到文件名提示。
 * - 文件名提示是套件 Tooltip，挂 .aui-attachment-tooltip：文件名是个人内容，隐私模式（privacy.css）靠这个类名把它糊掉。
 * - 上传中 / 失败：半透明遮罩 + 图标（没有模糊滤镜）；状态同时写进缩略图的名字（「图片附件，正在上传」）。
 * 布局和尺寸在 ai.css（「附件」一节）。
 */
import { useState, type FC } from "react";
import { AlertCircle, FileText, X } from "lucide-react";
import { AttachmentPrimitive, ComposerPrimitive, MessagePrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { useT } from "../../i18n";
import { cx } from "../../ui/cx";
import { Lightbox } from "../../ui/Dialog";
import { IconButton } from "../../ui/IconButton";
import { Spinner } from "../../ui/Spinner";
import { Tooltip } from "../../ui/Tooltip";
import { useAttachmentSrc } from "./useAttachmentSrc";

/** 缩略图：图片地址可用就显示图片（载入失败退回文件图标），否则是文件图标 */
const Thumb: FC<{ src: string | undefined }> = ({ src }) => {
  const [failed, setFailed] = useState<string | null>(null);
  if (src && failed !== src) {
    return <img className="aui-attachment-tile-image" src={src} alt="" draggable={false} onError={() => setFailed(src)} />;
  }
  return <FileText className="aui-attachment-tile-icon" strokeWidth={1.5} aria-hidden="true" />;
};

const AttachmentTile: FC = () => {
  const t = useT();
  const aui = useAui();
  const isComposer = aui.attachment.source !== "message";
  const type = useAuiState((s) => s.attachment.type);
  const upload = useAuiState((s) =>
    s.attachment.status.type === "running"
      ? "uploading"
      : s.attachment.status.type === "incomplete" && s.attachment.status.reason === "error"
        ? "error"
        : undefined,
  );
  /** 失败时服务端给的原因（没有就是空串）；不是失败时 undefined */
  const errorText = useAuiState((s) =>
    s.attachment.status.type === "incomplete" && s.attachment.status.reason === "error" ? (s.attachment.status.message ?? "") : undefined,
  );
  const src = useAttachmentSrc();
  const [open, setOpen] = useState(false);

  const isImage = type === "image";
  const canPreview = isImage && !!src;
  const kind = isImage ? t("图片附件") : type === "document" ? t("文档附件") : t("文件附件");
  const name = `${kind}${upload === "error" ? t("，上传失败") : upload === "uploading" ? t("，正在上传") : ""}`;
  const tileClass = cx("aui-attachment-tile", upload === "error" && "is-error");

  const body = (
    <>
      <Thumb src={src} />
      {upload && (
        <span className={cx("aui-attachment-tile-overlay", upload === "error" && "is-error")} aria-hidden="true">
          {upload === "uploading" ? <Spinner size={16} /> : <AlertCircle strokeWidth={1.75} />}
        </span>
      )}
    </>
  );

  const tile = canPreview ? (
    <button type="button" className={tileClass} aria-label={name} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {body}
    </button>
  ) : (
    <span className={tileClass} role="img" aria-label={name} tabIndex={0}>
      {body}
    </span>
  );

  return (
    <AttachmentPrimitive.Root className={cx("aui-attachment-root", isImage && !isComposer && "aui-attachment-root-message")}>
      <Tooltip
        className="aui-attachment-tooltip"
        content={
          <>
            <AttachmentPrimitive.Name />
            {errorText !== undefined && <p className="aui-attachment-error-message">{errorText || t("上传失败")}</p>}
          </>
        }
      >
        {tile}
      </Tooltip>
      {isComposer && (
        <AttachmentPrimitive.Remove asChild>
          <IconButton
            className="aui-attachment-tile-remove"
            size="sm"
            round
            variant="outline"
            label={t("移除附件")}
            icon={<X strokeWidth={2.5} />}
          />
        </AttachmentPrimitive.Remove>
      )}
      {canPreview && (
        <Lightbox open={open} onClose={() => setOpen(false)} src={src} alt={t("附件预览")} className="aui-attachment-preview" />
      )}
    </AttachmentPrimitive.Root>
  );
};

/** 用户消息里的附件：靠右排成一行，在气泡上面 */
export const UserMessageAttachments: FC = () => (
  <div className="aui-user-message-attachments-end">
    <MessagePrimitive.Attachments>{() => <AttachmentTile />}</MessagePrimitive.Attachments>
  </div>
);

/** 输入框外框里的附件行（没有附件时整行不占位） */
export const ComposerAttachments: FC = () => (
  <div className="aui-composer-attachments">
    <ComposerPrimitive.Attachments>{() => <AttachmentTile />}</ComposerPrimitive.Attachments>
  </div>
);
