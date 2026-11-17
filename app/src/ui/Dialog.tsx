/**
 * 模态对话框：原生 <dialog>.showModal()（顶层、背景 inert、Tab 圈在里面、关掉后焦点自动回到打开它的元素）。
 *
 * - 只在 open 时挂载，传送到 layerHost(打开它时的焦点元素)：不落在输入框外壳（cursor:text，focusPolicy 靠它认输入框）
 *   或 <form> 里面，也不会成了按钮的子元素；在另一个模态对话框里打开时传送进那个对话框。
 * - <dialog> 本身铺满视口当遮罩（盖住标题栏且 no-drag），面板在中间：见 kit.css 的 .ui-dlg。
 * - 关闭原因：Esc（自己在 onKeyDown 里处理；没被内部处理掉才算）、点遮罩（按下和抬起都落在 <dialog> 本身才算）。
 *   浏览器连按 Esc 时 cancel 不可取消、会直接关掉对话框：接 native close 事件，同样报成 "escape"，
 *   不然 React 这边还以为开着，下次就打不开了。
 * - showModal 在 DialogOpen（<dialog> 的父组件）自己的 layout effect 里调用。React 提交时先跑子组件的 layout effect、
 *   再挂宿主元素的 ref、最后才跑父组件的 layout effect：放进 <dialog> 里某个子组件的 layout effect，读到的 ref 是 null，
 *   对话框就永远打不开（只剩压进浮层栈的那一层，页面快捷键全被它挡住）。
 * - 打开时先收起和打开它的元素无关的下拉 / 弹层（layerStack.dismissAbove）：键盘 Tab 出一个没收起的弹层、
 *   再按按钮打开对话框，那个弹层不会挂在遮罩底下，关掉对话框后也不会还开着。打开它的元素在某个弹层里时，那个弹层留着。
 * - 卸载时在同一个 effect 的清理里 close()：父组件的清理先于传送出去的 <dialog> 被移出文档执行，此时它还挂在文档上，
 *   浏览器才会把焦点还给打开前的元素。StrictMode 下自己关掉的那一次不当成「用户关闭」。
 */
import { useLayoutEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useT } from "../i18n";
import { cx } from "./cx";
import { layerHost } from "./floating";
import { IconButton } from "./IconButton";
import { layerStack, useDismissableLayer } from "./layers";

export type DialogCloseReason = "escape" | "backdrop";

type DialogNaming = { ariaLabel: string; labelledBy?: undefined } | { labelledBy: string; ariaLabel?: undefined };

export type DialogProps = DialogNaming & {
  open: boolean;
  onClose: (reason: DialogCloseReason) => void;
  describedBy?: string;
  role?: "dialog" | "alertdialog";
  /** 挂在 <dialog>（遮罩）上 */
  className?: string;
  /** 挂在面板上 */
  panelClassName?: string;
  /** 打开后聚焦这个元素（默认由浏览器聚焦第一个可聚焦元素） */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
};

export function Dialog(props: DialogProps) {
  if (!props.open) return null;
  return <DialogOpen {...props} />;
}

function DialogOpen({ onClose, ariaLabel, labelledBy, describedBy, role, className, panelClassName, initialFocus, children }: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  // 打开那一刻焦点所在的元素（打开它的元素）决定传送到哪里（在另一个模态对话框里就进那个对话框）
  const opener = useMemo(() => document.activeElement, []);
  const host = useMemo(() => layerHost(opener), [opener]);
  const downOnBackdrop = useRef(false);
  /** 我们自己调用的 close()（StrictMode 的模拟卸载）：随后那次 close 事件不算用户关闭 */
  const selfClosed = useRef(false);
  const closeRef = useRef(onClose);
  const initialFocusRef = useRef(initialFocus);
  useLayoutEffect(() => {
    closeRef.current = onClose;
    initialFocusRef.current = initialFocus;
  });

  // 挂载时 showModal、卸载时 close()（顺序见文件头：这里 <dialog> 的 ref 一定已经挂上）
  useLayoutEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    // 和打开它的元素无关的下拉 / 弹层先收起（自己这一层还没压进栈）；没有焦点元素时说不清是谁打开的，什么都不收
    if (opener && opener !== document.body && opener.isConnected) layerStack.dismissAbove(opener);
    if (!d.open) d.showModal();
    initialFocusRef.current?.current?.focus();
    return () => {
      if (d.open) {
        selfClosed.current = true;
        d.close();
      }
    };
  }, []);

  // 让浮层栈知道有一层模态开着（AI 页之类自己的 Esc 处理据此让路）；外面点不到，所以只会收到 "escape"
  useDismissableLayer({
    open: true,
    onDismiss: (reason) => {
      if (reason === "escape") closeRef.current("escape");
    },
    refs: [dialogRef],
  });

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    closeRef.current("escape");
  };
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    downOnBackdrop.current = e.target === dialogRef.current;
  };
  const onPointerUp = (e: PointerEvent<HTMLDialogElement>) => {
    if (downOnBackdrop.current && e.target === dialogRef.current) closeRef.current("backdrop");
    downOnBackdrop.current = false;
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className={cx("ui-dlg", className)}
      role={role === "alertdialog" ? "alertdialog" : undefined}
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onKeyDown={onKeyDown}
      onCancel={(e) => {
        e.preventDefault();
        closeRef.current("escape");
      }}
      onClose={() => {
        if (selfClosed.current) {
          selfClosed.current = false;
          return;
        }
        closeRef.current("escape");
      }}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      <div className={cx("ui-dlg-panel", panelClassName)}>
        <div className="ui-dlg-body">{children}</div>
      </div>
    </dialog>,
    host,
  );
}

export type LightboxProps = { open: boolean; onClose: () => void; src: string; alt: string; className?: string };

/** 看大图：模态对话框里一张按视口收缩的图 + 右上角关闭按钮。Esc / 点遮罩 / 关闭按钮都会关 */
export function Lightbox({ open, onClose, src, alt, className }: LightboxProps) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onClose={() => onClose()}
      ariaLabel={alt || t("图片预览")}
      className={cx("ui-lightbox", className)}
      panelClassName="ui-lightbox-panel"
    >
      <img className="ui-lightbox-img" src={src} alt={alt} draggable={false} />
      <IconButton className="ui-lightbox-close" label={t("关闭")} icon={<X strokeWidth={1.75} />} variant="outline" round onClick={() => onClose()} />
    </Dialog>
  );
}
