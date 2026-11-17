/**
 * 焦点策略（focusPolicy.ts）静默切换某元素的焦点环后，在该元素上派发（冒泡）的事件名。
 *
 * 单独放在这个没有副作用的模块里：focusPolicy.ts 一被导入就会接管 focus() / showModal()，
 * 组件（ui/Tooltip）只要这个事件名，不能顺带把焦点策略装进测试环境。
 */
export const FOCUS_RING_EVENT = "screenmemo:focusring";
