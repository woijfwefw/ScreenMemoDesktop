/* App 层的定时刷新规则（从 App.tsx 抽出来的纯逻辑，方便单测） */

/** startVisiblePolling 只用到 document 的这几样（测试里换成假的） */
export type VisibilitySource = {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * 只在页面可见时轮询：先立刻跑一次 load（拿到初值），之后每 intervalMs 跑一次；
 * 窗口隐藏 / 最小化（document.hidden）时停掉定时器，变回可见时立刻跑一次再接着轮询。
 * 返回停止函数（useEffect 的清理）。
 */
export function startVisiblePolling(
  load: () => void,
  intervalMs: number,
  source: VisibilitySource = document,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const resume = () => {
    if (timer === undefined) timer = setInterval(load, intervalMs);
  };
  const pause = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (source.hidden) {
      pause();
    } else if (timer === undefined) {
      load();
      resume();
    }
  };
  load();
  if (!source.hidden) resume();
  source.addEventListener("visibilitychange", onVisibility);
  return () => {
    pause();
    source.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * 时间线按天拉帧要跟着哪个「今天的帧数」重拉：只有选中的就是今天时才跟 todayCount 走（录制中每 15 秒会变）；
 * 选中过去某天时返回固定的 null，todayCount 变了也不整天重拉（大的一天要 0.6 s、克隆 9 MB）。
 * 过去某天的帧数基本不变，但 OCR 文字会晚到（OCR worker 先做新帧，积压的旧帧、放回队列重做的失败帧晚些才写 ocr_text），
 * 那一路由 watchDayOcr 盯着。
 */
export function liveDayCount(selectedDay: string, today: string, todayCount: number | null | undefined): number | null {
  return selectedDay === today ? todayCount ?? null : null;
}

/**
 * 选中过去某天时盯着那天的 OCR 进度（fetchSignature 取 day_ocr_progress 的签名），只在可见时轮询（startVisiblePolling）。
 * 第一次拿到的签名只当基线（刚拉过 day_frames，不用再拉）；之后签名变了才调 onChange（让 day_frames 重拉一次），
 * 没变就什么都不做。取签名失败的那次跳过，基线不动。返回停止函数；停止后迟到的结果也不再回调。
 */
export function watchDayOcr(
  fetchSignature: () => Promise<string>,
  onChange: () => void,
  intervalMs: number,
  source: VisibilitySource = document,
): () => void {
  let baseline: string | undefined;
  let stopped = false;
  const stopPolling = startVisiblePolling(
    () => {
      fetchSignature()
        .then((signature) => {
          if (stopped) return;
          const changed = baseline !== undefined && signature !== baseline;
          baseline = signature;
          if (changed) onChange();
        })
        .catch(() => {});
    },
    intervalMs,
    source,
  );
  return () => {
    stopped = true;
    stopPolling();
  };
}

type OcrFrame = { id: number; ocrText: string | null };

/**
 * 查看器打开时拿的是帧的快照（{ frame, list }），按天重拉补上的 OCR 文字进不去。用刚从库里拉回来的帧（fresh，
 * day_frames 的返回值；不能用 frames 状态，星标 / 备注的本地补丁也会改它，里面的 OCR 文字可能比快照还旧）按 id 把
 * 快照里的 ocrText 补成最新的：只换 ocrText，别的字段原样留着（从搜索结果打开的帧带着命中框 ocrRegions，day_frames 不带）。
 * frame 和 list 里同 id 的那一项用同一个新对象；什么都没变就原样返回 state（setState 不触发重画）。
 */
export function syncOcrText<F extends OcrFrame, S extends { frame: F; list: F[] }>(state: S, fresh: readonly OcrFrame[]): S {
  if (!fresh.length) return state;
  const byId = new Map(fresh.map((f) => [f.id, f]));
  const patched = new Map<number, F>();
  const patch = (f: F): F => {
    const done = patched.get(f.id);
    if (done) return done;
    const next = byId.get(f.id);
    if (!next || next.ocrText === f.ocrText) return f;
    const updated = { ...f, ocrText: next.ocrText };
    patched.set(f.id, updated);
    return updated;
  };
  const list = state.list.map(patch);
  const frame = patch(state.frame);
  if (!patched.size) return state;
  return { ...state, frame, list };
}
