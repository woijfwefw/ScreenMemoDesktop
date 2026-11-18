/**
 * D03 · 焦点裁切图（规格 §3.4）：正文引用的截图、chip 的预览卡都用它。
 *
 * - 能裁（有 OCR 框、不是压缩过的文件、锚点有强命中：加载前就知道，wantsCrop）时图 = FrameThumbnail source="original"
 *   （直接读原图：OCR 框是原图像素坐标，缩略图对不上）；不裁（整张图按比例缩放）时读缩略图（frame_thumbnail_path，
 *   外框宽 × 设备像素比够用的 640 / 1024 / 1600 一档）——不为一张小图解码整张原图。都是进视口才加载、带
 *   frame-thumbnail / frame-private / frame-nsfw 和 ai-shot 类（隐私模糊、暗色压暗都走 .frame-thumbnail 的 --media-* 管线）。
 *   （规格 §3.4 写的是一律读原图；整张图改读缩略图是性能上的偏离，裁切的仍是原图）
 * - onLoad 里读 naturalWidth / naturalHeight（原图的按帧缓存，重挂载直接用；缩略图的只记比例），算 focusPlan（focusCrop.ts），
 *   按 k = 外框宽 / 裁切框宽，用 position:absolute 的 left: −x·k、top: −y·k、width: 原图宽·k 定位
 *   ——不用 transform：.frame-thumbnail 的 filter 管线和 ai.css 的约定都不碰 transform（F11）。
 * - 没有 OCR 框、是历史压缩出来的 *.history.jpg、region 超出原图 2% 以上、锚点没有强命中（focusCrop.isStrongHit：
 *   引用它的那一行 / 那一句里的数字 + 单位、引号里的词、像标签一样出现的应用名；本轮的截图文字检索词不算）→ 整张图按比例缩放
 *   （object-fit: contain），不拿检索词碰运气裁一块无关的角落。
 * - 外框尺寸用 ResizeObserver 量（窄栏、两张并排时跟着变）；量不到（测试 / 首帧）用调用方给的 size。量到的宽和 size 不同时
 *   方案按 16px 一档的宽算（planSizeFor：拖窗口时不每个像素都重算），定位仍按实际外框宽。
 * 只画图，不处理点击：外面的 button.aim-fig-media 才是查看器的入口。
 */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type SyntheticEvent } from "react";
import type { FrameRow } from "../../types";
import { FrameThumbnail } from "../../ui/FrameThumbnail";
import { cropEligible, focusPlan, hasStrongMatch, regionsOfFrame, type FocusPlan, type Size } from "./focusCrop";

/** 原图尺寸（按帧缓存；只记原图的，OCR 框按它对坐标） */
const naturalCache = new Map<number, Size>();
export const naturalSizeOf = (id: number): Size | null => naturalCache.get(id) ?? null;
/** 记下原图尺寸（onLoad 里；测试也用它预置） */
export function rememberNaturalSize(id: number, size: Size) {
  if (!(size.w > 0 && size.h > 0)) return;
  naturalCache.set(id, size);
  if (naturalCache.size > 400) naturalCache.delete(naturalCache.keys().next().value as number);
}

/** 缩略图量到的尺寸（只用它的比例：整张图按原图比例排；和原图的尺寸分开记，不拿它对 OCR 坐标） */
const shapeCache = new Map<number, Size>();
/** 这一帧的比例（原图尺寸优先，其次缩略图的）；都不知道 → null */
export const frameShapeOf = (id: number): Size | null => naturalCache.get(id) ?? shapeCache.get(id) ?? null;
function rememberShape(id: number, size: Size) {
  if (!(size.w > 0 && size.h > 0)) return;
  shapeCache.set(id, size);
  if (shapeCache.size > 400) shapeCache.delete(shapeCache.keys().next().value as number);
}

/** 能不能按焦点裁切排（有 OCR 框、不是压缩过的文件、锚点在截图文字里有强命中）——加载前就知道；结果有缓存（focusCrop.findHits） */
export const wantsCrop = (frame: FrameRow, anchors: readonly string[]): boolean => cropEligible(frame) && hasStrongMatch(regionsOfFrame(frame), anchors);

/** 整张图（不裁）用的缩略图档位：外框宽 × 设备像素比，取 640 / 1024 / 1600 里够用的最小一档（D03 之前正文图的清晰度） */
export function thumbDimFor(width: number, dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1): number {
  const need = Math.max(1, width) * Math.max(1, dpr || 1);
  return [640, 1024, 1600].find((dim) => dim >= need) ?? 1600;
}

/** 裁切方案按 16px 一档的宽算（窗口拖动时每个像素都重算一遍太贵；比例不变，图照样铺满外框） */
const PLAN_STEP = 16;
export function planSizeFor(out: Size): Size {
  if (!(out.w > 0 && out.h > 0)) return out;
  const w = Math.max(PLAN_STEP, Math.round(out.w / PLAN_STEP) * PLAN_STEP);
  return w === out.w ? out : { w, h: (w * out.h) / out.w };
}

export type FocusCropProps = {
  frame: FrameRow;
  /** 引用它的那一行 / 那一句的锚点词 */
  anchors: readonly string[];
  /** 量不到外框时用的输出尺寸（并排 346×196、整栏 704×300、预览卡 280×158） */
  size: Size;
  /** 裁切框按这个输出尺寸算（不给 = 按实际外框）。预览卡给正文并排图的尺寸：卡里是和正文图同一块、等比缩小
   *  （稿子 hover.png 的卡和正文图同一个裁切框）；按 280 宽自己算会比正文图再放大一档，把「24 分钟」切掉一半 */
  planSize?: Size;
  /** 加在 <img> 上的类（正文图加 aim-fig-img） */
  imgClassName?: string;
  onError?(): void;
  /** 原图尺寸知道了（只在读的是原图时：预览卡按它挑 OCR 那一行） */
  onNatural?(size: Size): void;
  /** 图的比例知道了（原图或缩略图：单张整图按原图比例排时用） */
  onShape?(size: Size): void;
};

/** 裁切方案（外框尺寸、原图尺寸都知道了、有强命中才有） */
export function useFocusPlan(frame: FrameRow, anchors: readonly string[], natural: Size | null, out: Size): FocusPlan | null {
  const anchorsKey = anchors.join("\u0001");
  return useMemo(() => {
    if (!natural || !cropEligible(frame)) return null;
    return focusPlan(regionsOfFrame(frame), anchors, natural, out);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- anchorsKey 代表 anchors 数组
  }, [frame.id, frame.absPath, frame.ocrRegions, anchorsKey, natural?.w, natural?.h, out.w, out.h]);
}

export function FocusCrop({ frame, anchors, size, planSize, imgClassName, onError, onNatural, onShape }: FocusCropProps) {
  const boxRef = useRef<HTMLSpanElement | null>(null);
  const [measured, setMeasured] = useState<Size | null>(null);
  const [natural, setNatural] = useState<Size | null>(() => naturalSizeOf(frame.id));
  const [loaded, setLoaded] = useState(false);
  // 加载前就知道裁不裁：要裁才读原图（OCR 框是原图像素坐标）；整张图按比例缩放时读够用的缩略图——不为一张 280 / 346 宽的图
  // 解码整张原图（默认是屏幕原尺寸的无损 WebP）
  const anchorsKey = anchors.join("\u0001");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- anchorsKey 代表 anchors 数组
  const crop = useMemo(() => wantsCrop(frame, anchors), [frame.absPath, frame.ocrRegions, anchorsKey]);
  const source = crop ? "original" : "thumb";

  useLayoutEffect(() => {
    setNatural(naturalSizeOf(frame.id));
    setLoaded(false);
  }, [frame.id]);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const read = () => {
      const w = el.clientWidth || el.getBoundingClientRect().width;
      const h = el.clientHeight || el.getBoundingClientRect().height;
      if (w > 0 && h > 0) setMeasured((prev) => (prev && Math.abs(prev.w - w) < 0.5 && Math.abs(prev.h - h) < 0.5 ? prev : { w, h }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const out = measured ?? size;
  // 外框就是调用方给的尺寸（704 栏里的并排图 / 整栏图）时按它算（和预览卡的 PREVIEW_PLAN 同一块）；窄栏、拖窗口时量到的宽
  // 按 16px 一档算，不每个像素都重新规划一遍
  const planOut = planSize ?? (out.w === size.w && out.h === size.h ? out : planSizeFor(out));
  const plan = useFocusPlan(frame, anchors, crop ? natural : null, planOut);

  const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    setLoaded(true);
    if (!img.naturalWidth || !img.naturalHeight) return;
    const next = { w: img.naturalWidth, h: img.naturalHeight };
    if (source === "original") {
      rememberNaturalSize(frame.id, next);
      setNatural((prev) => (prev && prev.w === next.w && prev.h === next.h ? prev : next));
      onNatural?.(next);
    } else {
      rememberShape(frame.id, next);
    }
    onShape?.(next);
  };

  let style: CSSProperties | undefined;
  if (plan && natural) {
    const [x, y, w] = plan.box;
    const k = out.w / w;
    const px = (v: number) => Math.round(v * 100) / 100;
    style = { position: "absolute", left: px(-x * k), top: px(-y * k), width: px(natural.w * k), height: px(natural.h * k), maxWidth: "none" };
  }
  return (
    <span className="aim-crop" ref={boxRef}>
      <FrameThumbnail
        frame={frame}
        source={source}
        maxDim={thumbDimFor(size.w)}
        className={`aim-crop-img ai-shot${imgClassName ? ` ${imgClassName}` : ""}${plan ? " is-cropped" : " is-contain"}${loaded ? " is-loaded" : ""}`}
        style={style}
        onLoad={onLoad}
        onError={onError}
      />
    </span>
  );
}
