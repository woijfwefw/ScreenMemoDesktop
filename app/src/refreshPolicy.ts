/* 定时刷新规则（从 App.tsx / 设置页抽出来的纯逻辑，方便单测） */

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
 * 时间线盯着选中那天（今天也一样）的 OCR 进度（fetchSignature 取 day_ocr_progress 的签名），只在可见时轮询（startVisiblePolling）。
 * 这是 day_frames 除了换天、存储变化之外唯一的重拉时机，不再跟 home_stats 的 todayCount 走：
 * - OCR 文字会晚到：OCR worker 按 captured_at 倒序做帧，一帧 5–6.5 s，屏幕连续变化时会排队；登录时拉起的引擎还推迟 90 s 才开始
 *   OCR；积压的旧帧、放回队列重做的失败帧更晚才写 ocr_text。
 * - 选中今天也一样：打包版里 ScreenMemo 自己在引擎的排除名单里，用户切过来看时间线时不存新帧、todayCount 不变，
 *   切过来之前最后几帧的文字写进库以后，光跟 todayCount 就再也拉不到（查看器里一直「没有识别到文字」）。
 * - 签名把还没 OCR 的帧也算进去（NULL 记成「-」），新帧进来签名同样会变，所以今天不必再跟 todayCount 重拉（否则一帧拉两次）；
 *   选中过去某天时今天的帧数怎么涨都不会让它重拉（大的一天要 0.6 s、克隆 9 MB）。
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

/** 引擎心跳超过这么久（最大采集间隔 60 s 的 1.5 倍）视为无响应，界面不再声称「录制中」 */
export const HEARTBEAT_STALE_MS = 90_000;

/** 一次引擎状态（engine_status，或 start_engine / stop_engine 的返回）连同取到它的时间（Date.now()） */
export type EngineSnapshot<S extends { running: boolean; lastHeartbeatMs: number | null }> = { status: S; at: number };

/**
 * 界面上的「录制中」：引擎在跑，且取到状态的那一刻（snapshot.at）心跳不旧。
 * 按取到状态的时间比，不按渲染时的现在：窗口隐藏时 engine_status 不轮询（startVisiblePolling），30 秒一跳的「现在」
 * 却照样让主界面重渲染——拿渲染时间去比停在隐藏前的心跳，隐藏 90 秒后侧栏和活动条就变成「已暂停」，恢复窗口的第一帧
 * 也画成这样，等 engine_status 回来才翻回去。可见时每 5 秒取一次状态，引擎真卡住了照样在 90 秒后判出来。
 */
export function engineRecording(snapshot: EngineSnapshot<{ running: boolean; lastHeartbeatMs: number | null }> | null): boolean {
  if (!snapshot?.status.running) return false;
  const beat = snapshot.status.lastHeartbeatMs;
  return beat == null || snapshot.at - beat <= HEARTBEAT_STALE_MS;
}

/** watchScreenPermission 用到的 window：只要 focus 事件（测试里换成假的） */
export type FocusSource = {
  addEventListener(type: "focus", listener: () => void): void;
  removeEventListener(type: "focus", listener: () => void): void;
};

/**
 * 设置页的「屏幕录制权限」。问一次要经主进程的原生助手（screen_permission_granted），一直问下去会让助手的「空闲 60 秒释放」
 * 永远等不到空闲，所以只在有意义的时候问：
 * - 开始时、窗口重新获得焦点时（去系统设置里改完回来）、变回可见时各问一次；窗口隐藏时一律不问；
 * - poll（macOS）：还没拿到「已授权」时每 intervalMs 再问一次（用户可能开着系统设置去授权，窗口不失焦也要看到变化）；
 *   拿到「已授权」就停掉定时器——撤销授权得去系统设置，回到窗口时的焦点 / 可见事件会再问，问到「未授权」再接着轮询；
 * - 不 poll（Windows）：没有屏幕录制权限可言（只有锁屏 / 安全桌面时为 false），不轮询。
 * 同一时间只有一个请求在路上（焦点和可见事件常常一起来）；问失败了不回调（poll 时接着轮询）。
 * 返回停止函数；停止后迟到的结果不再回调。
 */
export function watchScreenPermission(
  check: () => Promise<boolean>,
  onValue: (granted: boolean) => void,
  options: { poll: boolean; intervalMs: number; source?: VisibilitySource; focusSource?: FocusSource },
): () => void {
  const { poll, intervalMs, source = document, focusSource = window } = options;
  let granted: boolean | null = null;
  let inFlight = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const syncTimer = () => {
    const want = poll && !stopped && !source.hidden && granted !== true;
    if (want && timer === undefined) timer = setInterval(ask, intervalMs);
    if (!want && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const ask = () => {
    if (stopped || inFlight || source.hidden) return;
    inFlight = true;
    check().then(
      (value) => {
        inFlight = false;
        if (stopped) return;
        granted = value;
        onValue(value);
        syncTimer();
      },
      () => {
        inFlight = false;
      },
    );
  };
  const onVisibility = () => {
    syncTimer();
    ask();
  };
  ask();
  syncTimer();
  focusSource.addEventListener("focus", ask);
  source.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    syncTimer();
    focusSource.removeEventListener("focus", ask);
    source.removeEventListener("visibilitychange", onVisibility);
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
