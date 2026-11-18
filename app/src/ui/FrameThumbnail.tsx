import { convertFileSrc, invoke } from "../platform";
import { useEffect, useRef, useState, type ImgHTMLAttributes } from "react";
import type { FrameRow } from "../types";
import { isNsfwFrame, isPrivateFrame } from "../mediaPrivacy";

type ThumbFrame = Pick<FrameRow, "id" | "absPath"> & Partial<Pick<FrameRow, "ocrText">>;
type ThumbProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  frame: ThumbFrame;
  maxDim?: number;
  /**
   * thumb（默认）= frame_thumbnail_path 的落盘缩略图；original = 直接读原图（convertFileSrc(absPath)，不进缩略图队列、
   * 也不进内存缓存：每次挂载都等进视口才给地址）。AI 页的焦点裁切要按 OCR 坐标从原图取一块（原图尺寸用透传的 onLoad 读
   * naturalWidth / naturalHeight）。两种都进视口才加载、都带 frame-thumbnail / frame-private / frame-nsfw 类（隐私模糊管线不变）。
   */
  source?: "thumb" | "original";
};

/**
 * 缩略图使用 Rust 已有的落盘 JPEG 缓存，避免 WebKit 为一个 120px 卡片解码整张屏幕截图。
 * Rust 只返回缓存路径，由 asset protocol 直接读取，不再把每张 JPEG base64 后跨 IPC 复制。
 * 队列限制并发，避免首次浏览某天时几十张原图同时做降采样。
 */
const thumbCache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
const queue: Array<{
  key: string;
  frame: ThumbFrame;
  maxDim: number;
  resolve: (src: string) => void;
}> = [];
let active = 0;
// 只会加入当前视口内的图片，因此这里可以提高并发，避免一屏 30–40 张图
// 被两路队列拖成数秒。Rust 的图像依赖在 dev profile 也开启了优化。
const MAX_ACTIVE = 8;
const MAX_MEMORY_CACHE = 320;

if (typeof window !== "undefined") {
  window.addEventListener("sm-storage-updated", () => thumbCache.clear());
}

function remember(key: string, src: string) {
  thumbCache.delete(key);
  thumbCache.set(key, src);
  while (thumbCache.size > MAX_MEMORY_CACHE) {
    const oldest = thumbCache.keys().next().value as string | undefined;
    if (!oldest) break;
    thumbCache.delete(oldest);
  }
}

function pumpQueue() {
  while (active < MAX_ACTIVE && queue.length > 0) {
    const job = queue.shift()!;
    active += 1;
    void invoke<string>("frame_thumbnail_path", { id: job.frame.id, maxDim: job.maxDim })
      .then((path) => {
        const src = convertFileSrc(path);
        remember(job.key, src);
        job.resolve(src);
      })
      .catch(() => job.resolve(convertFileSrc(job.frame.absPath)))
      .finally(() => {
        active -= 1;
        pending.delete(job.key);
        pumpQueue();
      });
  }
}

/** 缓存 key：缩略图按尺寸分档，原图单独一档 */
const cacheKey = (id: number, maxDim: number, source: "thumb" | "original") => (source === "original" ? `${id}:original` : `${id}:${maxDim}`);

function loadThumbnail(frame: ThumbFrame, maxDim: number, source: "thumb" | "original" = "thumb"): Promise<string> {
  const key = cacheKey(frame.id, maxDim, source);
  // 原图不进内存 LRU：地址是现成的（不用排队等 Rust 降采样），记进去只会挤掉时间线的缩略图，
  // 还会让重挂载的原图跳过 IntersectionObserver、视口外的也一起读进来解码
  if (source === "original") return Promise.resolve(convertFileSrc(frame.absPath));
  const cached = thumbCache.get(key);
  if (cached) {
    // 触碰后移到 Map 末尾，维持简单 LRU 顺序。
    remember(key, cached);
    return Promise.resolve(cached);
  }
  const current = pending.get(key);
  if (current) return current;
  const promise = new Promise<string>((resolve) => {
    queue.push({ key, frame, maxDim, resolve });
    pumpQueue();
  });
  pending.set(key, promise);
  return promise;
}

export function FrameThumbnail({ frame, maxDim = 480, source = "thumb", className, alt = "", ...props }: ThumbProps) {
  const key = cacheKey(frame.id, maxDim, source);
  const nodeRef = useRef<HTMLImageElement | null>(null);
  const [src, setSrc] = useState(() => thumbCache.get(key) ?? "");

  useEffect(() => {
    let live = true;
    let observer: IntersectionObserver | null = null;
    const cached = thumbCache.get(key);
    setSrc(cached ?? "");

    const start = () => {
      observer?.disconnect();
      observer = null;
      void loadThumbnail(frame, maxDim, source).then((next) => live && setSrc(next));
    };

    if (cached) return () => {
      live = false;
    };

    const node = nodeRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      start();
    } else {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) start();
        },
        { rootMargin: "0px", threshold: 0.01 },
      );
      observer.observe(node);
    }

    return () => {
      live = false;
      observer?.disconnect();
    };
  }, [frame.id, frame.absPath, key, maxDim, source]);

  return (
    <img
      {...props}
      ref={nodeRef}
      className={`frame-thumbnail${isPrivateFrame(frame) ? " frame-private" : ""}${isNsfwFrame(frame) ? " frame-nsfw" : ""}${className ? ` ${className}` : ""}`}
      src={src || undefined}
      alt={alt}
      // IntersectionObserver 已经负责严格懒加载；src 出现时图片就在视口内，
      // 此处必须 eager，避免 WebKit 再套一层内部懒加载队列。
      loading="eager"
      decoding="async"
    />
  );
}
