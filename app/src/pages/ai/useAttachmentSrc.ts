/**
 * 当前附件（AttachmentPrimitive 的上下文里）用来显示的图片地址：
 * - 还在输入框里的图片附件带着 File：建一个 object URL，File 变了或卸载时释放；
 * - 已发出去的附件只有内容里的图片（dataURL）：直接用它。
 * 不是图片附件时返回 undefined。
 *
 * 两个 useAuiState 选择器都只返回原始值 / 稳定引用（File 对象、字符串），不需要浅比较，也不会每次渲染都换新值。
 */
import { useEffect, useState } from "react";
import { useAuiState } from "@assistant-ui/react";

function useFileSrc(file: File | undefined): string | undefined {
  const [entry, setEntry] = useState<{ file: File; url: string } | undefined>(undefined);

  useEffect(() => {
    if (!file) {
      setEntry(undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    setEntry({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return entry !== undefined && entry.file === file ? entry.url : undefined;
}

export function useAttachmentSrc(): string | undefined {
  const file = useAuiState((s) => (s.attachment.type === "image" ? s.attachment.file : undefined));
  const contentSrc = useAuiState((s) => {
    if (s.attachment.type !== "image" || s.attachment.file) return undefined;
    for (const part of s.attachment.content ?? []) {
      if (part.type === "image" && part.image) return part.image;
    }
    return undefined;
  });
  return useFileSrc(file) ?? contentSrc;
}
