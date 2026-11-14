/**
 * 用途模型选择器：设置页的用途行（field）、对话输入框左下（composer）、动态页归纳设置的第二页（inline）共用。
 *
 * - 面板直接渲染在 PopoverContent 里（不再套一层 portal 的下拉），点击不会被当成「点到外面」。
 * - 按服务分节，跨服务搜索；默认筛选（只看对话模型 / 只看能看图的 / 只看图片生成模型）旁边写着藏了多少个。
 * - 列表高度按触发器那一侧的剩余空间量，列表在面板内部滚动，所有模型都够得着；当前值不会被分页藏起来。
 * - 选择只调用一次 onChange；调用方一次保存写入服务 + 模型。
 * - 无障碍：一个 listbox 通过 aria-owns 拥有「跟随对话 / 不使用」和各服务的 group（只含 option）；
 *   小节标题里的刷新、重试等按钮在 listbox 之外。「再显示 N 个」「能力未知」也是 option，方向键就能走到。
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { Ban, Check, ChevronDown, ChevronRight, ChevronsUpDown, CircleDashed, Filter, PencilLine, RefreshCw } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/motion/popover";
import { t, tf, useT } from "../i18n";
import { AiProviderLogo } from "../ui/AiProviderLogo";
import { ProviderMark } from "../settings/ai/ProviderMark";
import { Badge, Spinner, cliDefaultLabel, effortLabel, errorText, healthText, modelLabelFor, pullTitle, upstreamOf, PURPOSE_LABEL } from "../settings/ai/util";
import { cliBrand, cliMetaOf, cliMetaRevision, subscribeCliMeta } from "./cliInfo";
import { catalogRevision, subscribeCatalog } from "./catalog";
import {
  choiceSections,
  contextText,
  effectiveModels,
  priceText,
  type ChoiceSection,
  type EffectiveModel,
} from "./choices";
import { canFetch, getListState, healthOf, refresh, refreshStale, useModelStoreVersion, warmCli } from "./modelStore";
import { followsChat, protocolOf, resolveContext, supportsImages, type AiSettings, type ProviderEntry, type Purpose } from "./provider";
import { bindPurpose, useAiSettings, type BindSelection } from "./settingsStore";
import "../settings/ai/ai-settings.css";

export type PickerSelection = BindSelection;
export type PickerOnChange = (sel: PickerSelection, opts?: { addManual?: boolean }) => void;

const PAGE = 20;
const GAP = 8;
const TITLEBAR = 48;
/** 关掉后多久卸载面板（等收起动画放完）：关着的面板不再跟着设置 / 列表变化重算 */
const UNMOUNT_MS = 400;

const CHIP_LABEL: Record<Purpose, string> = { chat: "只看对话模型", segments: "只看能看图的模型", images: "只看图片生成模型" };
const HIDDEN_LABEL: Record<Purpose, string> = {
  chat: "已隐藏 {n} 个嵌入、语音等模型",
  segments: "已隐藏 {n} 个不支持图片输入的模型",
  images: "已隐藏 {n} 个非图片生成模型",
};
export const PURPOSE_MODEL_LABEL: Record<Purpose, string> = { chat: "对话模型", segments: "动态归纳模型", images: "图片生成模型" };
const UNBOUND_HINT: Record<Purpose, string> = {
  chat: "AI 助手暂时不能用",
  segments: "不会自动生成动态",
  images: "可选；不设置时 AI 助手不能画图",
};

/* ---------------- 当前值 ---------------- */

export type CurrentBinding =
  | { kind: "follow"; chat: { entry: ProviderEntry; model: string } | null }
  | { kind: "bound"; entry: ProviderEntry; model: string; price?: { input?: number; output?: number } }
  | { kind: "deleted"; model: string }
  | { kind: "unbound"; entry?: ProviderEntry };

export function currentBinding(s: AiSettings, purpose: Purpose): CurrentBinding {
  if (purpose === "segments" && followsChat(s)) {
    const chat = resolveContext(s, "chat");
    return { kind: "follow", chat: chat && (chat.model || protocolOf(chat.entry) === "cli") ? { entry: chat.entry, model: chat.model } : null };
  }
  const sel = s.contexts?.[purpose];
  if (sel?.providerId && !s.providers.some((p) => p.id === sel.providerId)) return { kind: "deleted", model: sel.model };
  const r = purpose === "images" && !sel?.providerId ? null : resolveContext(s, purpose);
  if (!r) return { kind: "unbound" };
  if (!r.model && protocolOf(r.entry) !== "cli") return { kind: "unbound", entry: r.entry };
  return { kind: "bound", entry: r.entry, model: r.model, price: { input: r.inputPricePerMillion ?? undefined, output: r.outputPricePerMillion ?? undefined } };
}

/** 模型的短名：CLI 跟随配置时写它现在的默认模型 */
const modelLabel = (entry: ProviderEntry | undefined, id: string) => modelLabelFor(entry, id);

function capBadges(m: EffectiveModel | undefined, purpose: Purpose, max = 3): ReactNode[] {
  if (!m) return [];
  const out: ReactNode[] = [];
  if (purpose === "images" || m.kind === "image") {
    if (m.kind === "image") out.push(<Badge key="img">{t("生图")}</Badge>);
    return out;
  }
  if (m.vision) out.push(<Badge key="v">{t("视觉")}</Badge>);
  if (m.reasoning) out.push(<Badge key="r">{t("推理")}</Badge>);
  if (m.toolCall) out.push(<Badge key="t">{t("工具")}</Badge>);
  return out.slice(0, max);
}

function findModel(entry: ProviderEntry, id: string): EffectiveModel | undefined {
  return effectiveModels(entry).find((m) => m.id === id);
}

/* ---------------- 面板 ---------------- */

type Opt =
  | { key: string; type: "follow" }
  | { key: string; type: "none" }
  | { key: string; type: "model"; entry: ProviderEntry; model: EffectiveModel; unknown?: boolean }
  /** 「再显示 N 个」：Enter / 点击展开下一页 */
  | { key: string; type: "more"; entryId: string; n: number }
  /** 「能力未知（N）」折叠开关 */
  | { key: string; type: "unknown"; entryId: string; n: number; open: boolean };

const keyOf = (entryId: string, modelId: string) => `${entryId}\u0000${modelId}`;

export function ModelPickerPanel({
  purpose,
  onSelect,
  onClose,
  onManage,
  onFix,
  inline = false,
  autoFocus = true,
  maxHeight,
}: {
  purpose: Purpose;
  onSelect: PickerOnChange;
  onClose: () => void;
  onManage?: () => void;
  onFix?: (entryId: string) => void;
  inline?: boolean;
  autoFocus?: boolean;
  maxHeight?: number;
}) {
  useT();
  const settings = useAiSettings();
  useModelStoreVersion();
  useSyncExternalStore(subscribeCatalog, catalogRevision);
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const uid = useId().replace(/:/g, "");
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState(true);
  const [pages, setPages] = useState<Record<string, number>>({});
  const [unknownOpen, setUnknownOpen] = useState<Record<string, boolean>>({});
  const [active, setActive] = useState<string | null>(null);
  const [manual, setManual] = useState<{ open: boolean; providerId: string; id: string }>({ open: false, providerId: "", id: "" });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const manualRef = useRef<HTMLInputElement>(null);

  // 打开选择器 = 后台刷新超过 10 分钟的服务（CLI 每轮会话最多自动问一次）
  useEffect(() => {
    if (settings) refreshStale(settings.providers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }, [autoFocus]);

  const current = settings ? currentBinding(settings, purpose) : ({ kind: "unbound" } as CurrentBinding);
  const { sections, hiddenTotal, unsupported } = useMemo(
    () => (settings ? choiceSections(settings, purpose, { only, query }) : { sections: [] as ChoiceSection[], hiddenTotal: 0, unsupported: 0 }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings, purpose, only, query, catalogRevision()],
  );
  // CLI 的「跟随配置」行不算一个模型
  const totalModels = sections.reduce((n, s) => n + s.total - (protocolOf(s.entry) === "cli" ? 1 : 0), 0);
  const isCurrent = (entry: ProviderEntry, id: string) => current.kind === "bound" && current.entry.id === entry.id && current.model === id;
  const q = query.trim().toLowerCase();
  const showFollow = purpose === "segments" && (!q || "跟随对话 same as chat".includes(q) || t("跟随对话").toLowerCase().includes(q));
  // 图片生成可以不设置：第一项「不使用」
  const showNone = purpose === "images" && (!q || "不使用 none off".includes(q) || t("不使用图片生成").toLowerCase().includes(q));
  const noneCurrent = purpose === "images" && current.kind === "unbound" && !!settings?.contexts?.images && !settings.contexts.images.providerId;

  /** 这一节显示到第几行：当前值在后面的分页里时，自动展开到它那一页（不会看不到勾） */
  const limitOf = (s: ChoiceSection) => {
    const base = pages[s.entry.id] ?? PAGE;
    if (current.kind === "bound" && current.entry.id === s.entry.id) {
      const i = s.shown.findIndex((m) => m.id === current.model);
      if (i >= base) return Math.ceil((i + 1) / PAGE) * PAGE;
    }
    return base;
  };
  /** 能力未知的折叠区：当前值在里面就默认展开；搜索时总是展开 */
  const unknownShown = (s: ChoiceSection) =>
    !!query ||
    (unknownOpen[s.entry.id] ?? (current.kind === "bound" && current.entry.id === s.entry.id && s.unknown.some((m) => m.id === current.model)));

  // 可选项（键盘顺序 = 显示顺序）
  const options = useMemo(() => {
    const opts: Opt[] = [];
    if (showNone) opts.push({ key: "none", type: "none" });
    if (showFollow) opts.push({ key: "follow", type: "follow" });
    for (const s of sections) {
      const limit = limitOf(s);
      for (const m of s.shown.slice(0, limit)) opts.push({ key: keyOf(s.entry.id, m.id), type: "model", entry: s.entry, model: m });
      if (s.shown.length > limit) opts.push({ key: `${s.entry.id}\u0000#more`, type: "more", entryId: s.entry.id, n: Math.min(PAGE, s.shown.length - limit) });
      if (s.unknown.length) {
        const open = unknownShown(s);
        if (!query) opts.push({ key: `${s.entry.id}\u0000#unknown`, type: "unknown", entryId: s.entry.id, n: s.unknown.length, open });
        if (open) for (const m of s.unknown) opts.push({ key: keyOf(s.entry.id, m.id), type: "model", entry: s.entry, model: m, unknown: true });
      }
    }
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sections, pages, unknownOpen, showFollow, showNone, query, current.kind === "bound" ? keyOf(current.entry.id, current.model) : current.kind]);
  const optIndex = useMemo(() => new Map(options.map((o, i) => [o.key, i])), [options]);
  const optId = (key: string) => `${uid}-o-${optIndex.get(key) ?? "x"}`;
  const groupId = (entryId: string) => `${uid}-g-${entryId}`;

  /** 「再显示 N 个」展开后高亮落在新露出来的第一行（键盘位置不跳回顶部） */
  const pendingIndex = useRef<number | null>(null);
  // 查询变了：高亮第一个；第一次打开：高亮当前值
  useEffect(() => {
    const selectable = options.filter((o) => o.type !== "more" && o.type !== "unknown");
    if (!options.length) return setActive(null);
    if (pendingIndex.current != null) {
      const o = options[Math.min(pendingIndex.current, options.length - 1)];
      pendingIndex.current = null;
      if (o) return setActive(o.key);
    }
    if (active && options.some((o) => o.key === active)) return;
    const cur =
      current.kind === "follow" ? "follow" : current.kind === "bound" ? keyOf(current.entry.id, current.model) : noneCurrent ? "none" : null;
    setActive(cur && options.some((o) => o.key === cur) ? cur : (selectable[0] ?? options[0]).key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options]);
  useEffect(() => {
    if (!active) return;
    const el = document.getElementById(optId(active));
    el?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const choose = useCallback(
    (o: Opt) => {
      if (o.type === "follow") onSelect("follow-chat");
      else if (o.type === "none") onSelect("none");
      else if (o.type === "model") onSelect({ providerId: o.entry.id, model: o.model.id });
      else if (o.type === "more") {
        pendingIndex.current = options.findIndex((x) => x.key === o.key);
        const s = sections.find((x) => x.entry.id === o.entryId);
        const shownNow = s ? limitOf(s) : PAGE;
        setPages((p) => ({ ...p, [o.entryId]: shownNow + PAGE }));
      } else setUnknownOpen((u) => ({ ...u, [o.entryId]: !o.open }));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onSelect, options, sections, pages],
  );

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (manual.open && document.activeElement === manualRef.current) {
        setManual((m) => ({ ...m, open: false }));
        inputRef.current?.focus();
        return;
      }
      onClose();
      return;
    }
    if ((e.target as HTMLElement).closest(".sai-pick-manual")) return;
    // 只有在搜索框里时方向键才移动高亮（Tab 到小节按钮上时按钮自己处理按键）
    if (e.target !== inputRef.current) return;
    const i = options.findIndex((o) => o.key === active);
    const move = (to: number) => {
      e.preventDefault();
      if (!options.length) return;
      setActive(options[Math.max(0, Math.min(options.length - 1, to))].key);
    };
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Home" && (e.ctrlKey || !query)) move(0);
    else if (e.key === "End" && (e.ctrlKey || !query)) move(options.length - 1);
    else if (e.key === "PageDown") move(i + 8);
    else if (e.key === "PageUp") move(i - 8);
    else if (e.key === "Enter") {
      const o = options[i];
      if (o) {
        e.preventDefault();
        choose(o);
      }
    }
  };

  const manualEligible = (settings?.providers ?? []).filter((p) => purpose !== "images" || supportsImages(p));
  const openManual = () => {
    const def = current.kind === "bound" ? current.entry.id : manualEligible[0]?.id ?? "";
    setManual({ open: true, providerId: manualEligible.some((p) => p.id === manual.providerId) ? manual.providerId : def, id: query.trim() });
    requestAnimationFrame(() => manualRef.current?.focus());
  };
  const applyManual = () => {
    const id = manual.id.trim();
    if (!id || !manual.providerId) return;
    onSelect({ providerId: manual.providerId, model: id }, { addManual: true });
  };

  if (!settings) return null;

  /** 行的公共属性：鼠标按下不抢走搜索框的焦点，悬停即高亮 */
  const rowProps = (key: string, onPick: () => void) => ({
    id: optId(key),
    "data-active": active === key ? "" : undefined,
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
    onMouseMove: () => active !== key && setActive(key),
    onClick: onPick,
  });

  const renderOption = (o: Opt & { type: "model" }) => {
    const cur = isCurrent(o.entry, o.model.id);
    const price = priceText(o.model.priceIn, o.model.priceOut);
    const isCliRow = protocolOf(o.entry) === "cli";
    const meta = isCliRow ? cliMetaOf(o.entry) : undefined;
    const info = meta?.models.find((m) => m.id === (o.model.cliDefault ? meta.defaultModel : o.model.id));
    const label = o.model.cliDefault ? cliDefaultLabel(o.entry) : o.model.id;
    const ctx = o.model.contextTokens ?? (o.model.cliDefault ? info?.contextTokens : undefined);
    const title = [label, info?.name && info.name !== label ? info.name : "", info?.description ?? ""].filter(Boolean).join(" · ");
    return (
      <div key={o.key} role="option" aria-selected={cur} className="sai-opt" title={title} {...rowProps(o.key, () => choose(o))}>
        <span className="sai-opt-check">{cur && <Check size={14} strokeWidth={2.2} aria-hidden />}</span>
        {/* id 放不下就省略号，能力徽标不缩、不折行（不会被裁掉一半） */}
        <span className="sai-opt-main">
          <span className={`sai-opt-id${o.model.cliDefault ? " sai-opt-id-plain" : ""}`} data-current={cur ? "" : undefined}>
            {label}
          </span>
          <span className="sai-opt-badges">
            {capBadges(o.model, purpose)}
            {o.model.manual && <Badge>{t("手动添加")}</Badge>}
            {o.model.missing && <Badge tone="warn">{t("上游未列出")}</Badge>}
            {o.unknown && <span className="sai-opt-hint">{t("未确认能看图")}</span>}
          </span>
        </span>
        <span className="sai-opt-meta">
          {isCliRow ? (
            ctx ? <span className="sai-num">{contextText(ctx)}</span> : null
          ) : (
            <>
              <span className="sai-num">{contextText(o.model.contextTokens)}</span>
              {price && <span className="sai-num sai-opt-price">{price}</span>}
            </>
          )}
        </span>
      </div>
    );
  };

  const renderAction = (o: Opt & ({ type: "more" } | { type: "unknown" })) =>
    o.type === "more" ? (
      <div key={o.key} role="option" aria-selected={false} className="sai-opt sai-opt-action" {...rowProps(o.key, () => choose(o))}>
        <span className="sai-opt-check" />
        <span className="sai-opt-plain sai-accent">{tf("再显示 {n} 个", { n: o.n })}</span>
      </div>
    ) : (
      <div key={o.key} role="option" aria-selected={false} className="sai-opt sai-opt-action sai-opt-unknown" {...rowProps(o.key, () => choose(o))}>
        <span className="sai-opt-check">{o.open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}</span>
        <span className="sai-opt-plain">
          {tf("能力未知（{n}）", { n: o.n })}
          <span className="sai-sr">{o.open ? t("，已展开") : t("，已收起")}</span>
        </span>
      </div>
    );

  const sectionNote = (s: ChoiceSection) => {
    const st = getListState(s.entry.id);
    const h = healthOf(s.entry);
    const isCli = protocolOf(s.entry) === "cli";
    if (isCli) {
      if (st?.status === "loading") return null;
      const pull = (label: string) => (
        <button type="button" className="sai-link" title={pullTitle(s.entry, true)} onClick={() => void refresh(s.entry, { force: true, persist: true })}>
          {label}
        </button>
      );
      const failed = st?.status === "error" && st.error ? st.error : h && !h.ok ? h : null;
      if (failed) {
        // 列表拉不到不影响用 CLI 自己的配置跑：黄色，不说「去修复」
        const why = st?.error ? upstreamOf(st.error) : undefined;
        const saved = (s.entry.models ?? []).length;
        return (
          <div className="sai-pick-note" data-tone="warn">
            <span title={why}>
              {healthText(failed)}
              {why && `：${why.length > 80 ? `${why.slice(0, 80)}…` : why}`}
              {saved > 0 && ` · ${tf("已保存的 {n} 个模型仍可选", { n: saved })}`}
            </span>
            {pull(t("重试"))}
          </div>
        );
      }
      // 拉取失败、先显示缓存 / 上次拉到的列表：说一声，列表可能不是最新的
      if (st?.status === "warn" && st.error && (st.error.kind === "cliFallback" || st.error.kind === "cliStale")) {
        const why = upstreamOf(st.error);
        return (
          <div className="sai-pick-note" data-tone="warn">
            <span title={why}>{errorText(st.error)}</span>
            {pull(t("重试"))}
          </div>
        );
      }
      if (!s.listKnown) {
        return (
          <div className="sai-pick-note">
            <span>{tf("还没有从 {cli} 拉取模型", { cli: cliBrand(s.entry) })}</span>
            {pull(t("拉取模型"))}
          </div>
        );
      }
      return <div className="sai-pick-note">{tf("本机 CLI · 推理档位 {e}", { e: effortLabel(s.entry.effort, s.entry) })}</div>;
    }
    if (st?.status === "loading" && !s.listKnown) return null;
    if (s.entry.noList) return <div className="sai-pick-note">{t("这个服务不提供模型列表 · 手动添加的模型")}</div>;
    const err = st?.error && st.status === "error" ? st.error : h && !h.ok && h.kind !== "noList" ? h : null;
    if (err) {
      const saved = (s.entry.models ?? []).length;
      return (
        <div className="sai-pick-note" data-tone={h?.kind === "needsV1" || (h?.kind === "refused" && h.local) ? "warn" : "danger"}>
          <span>
            {healthText(err)}
            {saved > 0 && ` · ${tf("已保存的 {n} 个模型仍可选", { n: saved })}`}
          </span>
          <button type="button" className="sai-link" onClick={() => void refresh(s.entry, { force: true, persist: true })}>
            {t("重试")}
          </button>
          {onFix && (
            <button type="button" className="sai-link" onClick={() => onFix(s.entry.id)}>
              {t("去修复")}
            </button>
          )}
        </div>
      );
    }
    if (!s.listKnown) {
      return canFetch(s.entry) ? (
        <div className="sai-pick-note">
          <span>{t("还没有拉取模型列表")}</span>
          <button type="button" className="sai-link" title={pullTitle(s.entry, false)} onClick={() => void refresh(s.entry, { force: true, persist: true })}>
            {t("拉取模型")}
          </button>
        </div>
      ) : (
        <div className="sai-pick-note" data-tone="warn">
          <span>{t("需要先填写密钥")}</span>
          {onFix && (
            <button type="button" className="sai-link" onClick={() => onFix(s.entry.id)}>
              {t("去修复")}
            </button>
          )}
        </div>
      );
    }
    return null;
  };

  const chatOfFollow =
    current.kind === "follow"
      ? current.chat
      : (() => {
          const r = resolveContext(settings, "chat");
          return r && (r.model || protocolOf(r.entry) === "cli") ? { entry: r.entry, model: r.model } : null;
        })();
  const listId = `${uid}-list`;
  const anyVisible = options.length > 0 || current.kind === "deleted";

  // listbox 拥有的顶层项：不使用 / 跟随对话 / 已删除的当前值 + 每个服务的 group（按显示顺序）
  const owned: string[] = [];
  if (showNone) owned.push(optId("none"));
  if (showFollow) owned.push(optId("follow"));
  if (current.kind === "deleted") owned.push(`${uid}-deleted`);

  const sectionNodes = sections.map((s) => {
    const st = getListState(s.entry.id);
    const isCli = protocolOf(s.entry) === "cli";
    const staleCurrent =
      current.kind === "bound" &&
      current.entry.id === s.entry.id &&
      s.listKnown &&
      current.model &&
      !s.shown.some((m) => m.id === current.model) &&
      !s.unknown.some((m) => m.id === current.model) &&
      !effectiveModels(s.entry).some((m) => m.id === current.model);
    const unlistedCurrent = current.kind === "bound" && current.entry.id === s.entry.id && !s.listKnown && current.model && !query;
    const hasRows = s.shown.length + s.unknown.length > 0;
    if (query && !hasRows && !staleCurrent) return null;
    owned.push(groupId(s.entry.id));
    const sectionOpts = options.filter((o) => (o.type === "model" ? o.entry.id === s.entry.id : o.type === "more" || o.type === "unknown" ? o.entryId === s.entry.id : false));
    return (
      <div key={s.entry.id} className="sai-pick-sec">
        <div className="sai-pick-head">
          <ProviderMark entry={s.entry} size={16} />
          <span className="sai-pick-name" aria-hidden>
            {s.entry.name}
          </span>
          <span className="sai-num sai-faint" aria-hidden>
            {s.total - (isCli ? 1 : 0) || ""}
          </span>
          {canFetch(s.entry) && (
            <button
              type="button"
              className="sai-icon-btn"
              aria-label={tf("拉取 {name} 的模型", { name: s.entry.name })}
              title={`${tf("拉取 {name} 的模型", { name: s.entry.name })}\n${pullTitle(s.entry, isCli)}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void refresh(s.entry, { force: true, persist: true })}
            >
              {st?.status === "loading" ? <Spinner size={13} /> : <RefreshCw size={13} strokeWidth={1.9} aria-hidden />}
            </button>
          )}
        </div>
        {sectionNote(s)}
        {st?.status === "loading" && !s.listKnown && (
          <div aria-hidden>
            <div className="sai-skel-row" />
            <div className="sai-skel-row" />
            <div className="sai-skel-row" />
          </div>
        )}
        <div role="group" id={groupId(s.entry.id)} aria-label={s.entry.name} className="sai-pick-group">
          {staleCurrent && (
            <div role="option" aria-selected aria-disabled className="sai-opt" data-stale="">
              <span className="sai-opt-check">
                <Check size={14} strokeWidth={2.2} aria-hidden />
              </span>
              <span className="sai-opt-plain">{tf("{id} · 已从服务中移除，请重新选择", { id: current.kind === "bound" ? current.model : "" })}</span>
            </div>
          )}
          {unlistedCurrent &&
            current.kind === "bound" &&
            !sectionOpts.some((o) => o.key === keyOf(s.entry.id, current.model)) &&
            renderOption({
              key: keyOf(s.entry.id, current.model),
              type: "model",
              entry: s.entry,
              model: findModel(s.entry, current.model) ?? { id: current.model, kind: "chat" },
            })}
          {sectionOpts.map((o) => (o.type === "model" ? renderOption(o) : o.type === "more" || o.type === "unknown" ? renderAction(o) : null))}
        </div>
        {s.listKnown && !hasRows && !query && st?.status !== "loading" && (
          <div className="sai-pick-note sai-faint">{s.total ? t("没有符合筛选的模型") : t("这个服务还没有模型")}</div>
        )}
      </div>
    );
  });

  return (
    <div className={`sai-pick${inline ? " sai-pick-inline" : ""}`} style={maxHeight ? { maxHeight } : undefined} onKeyDown={onKey}>
      <div className="sai-pick-search">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active && optIndex.has(active) ? optId(active) : undefined}
          aria-label={tf("搜索{label}", { label: t(PURPOSE_MODEL_LABEL[purpose]) })}
          placeholder={tf("搜索 {n} 个服务里的 {m} 个模型", { n: sections.length, m: totalModels })}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <div className="sai-pick-filter">
        <button type="button" className="sai-chip" aria-pressed={only} onClick={() => setOnly((v) => !v)}>
          <Filter size={12} strokeWidth={2} aria-hidden />
          {t(CHIP_LABEL[purpose])}
        </button>
        {only && hiddenTotal > 0 && <span className="sai-pick-hidden">{tf(HIDDEN_LABEL[purpose], { n: hiddenTotal })}</span>}
      </div>

      <div className="sai-pick-list" ref={listRef}>
        {/* 唯一的 listbox：用 aria-owns 收下各服务的 group，标题栏里的按钮留在外面 */}
        <div role="listbox" id={listId} aria-label={t(PURPOSE_MODEL_LABEL[purpose])} aria-owns={owned.join(" ")} className="sai-pick-lb" />
        {showNone && (
          <div role="option" aria-selected={noneCurrent} className="sai-opt sai-opt-follow" {...rowProps("none", () => onSelect("none"))}>
            <span className="sai-opt-check">{noneCurrent && <Check size={14} strokeWidth={2.2} aria-hidden />}</span>
            <span className="sai-opt-two">
              <span className="sai-opt-plain" data-current={noneCurrent ? "" : undefined}>
                <Ban size={13} strokeWidth={1.9} className="sai-faint" aria-hidden /> {t("不使用图片生成")}
              </span>
              <span className="sai-opt-sub">{t("AI 助手的「生成图片」工具不可用，不会产生生图费用")}</span>
            </span>
          </div>
        )}
        {showFollow && (
          <div role="option" aria-selected={current.kind === "follow"} className="sai-opt sai-opt-follow" {...rowProps("follow", () => onSelect("follow-chat"))}>
            <span className="sai-opt-check">{current.kind === "follow" && <Check size={14} strokeWidth={2.2} aria-hidden />}</span>
            <span className="sai-opt-two">
              <span className="sai-opt-plain" data-current={current.kind === "follow" ? "" : undefined}>
                {t("跟随对话")}
              </span>
              <span className="sai-opt-sub">
                {chatOfFollow ? `${modelLabel(chatOfFollow.entry, chatOfFollow.model)} · ${chatOfFollow.entry.name}` : t("对话还没有选择模型")}
              </span>
            </span>
          </div>
        )}
        {current.kind === "deleted" && (
          <div role="option" id={`${uid}-deleted`} aria-selected aria-disabled className="sai-opt" data-stale="">
            <span className="sai-opt-check">
              <Check size={14} strokeWidth={2.2} aria-hidden />
            </span>
            <span className="sai-opt-plain">
              {current.model ? `${current.model} · ` : ""}
              {t("已删除的服务 · 请重新选择")}
            </span>
          </div>
        )}
        {sectionNodes}
        {query && !anyVisible && <div className="sai-pick-empty">{tf("没有匹配「{q}」的模型；可以用下面的「手动输入模型 ID」", { q: query.trim() })}</div>}
        {!query && sections.length === 0 && (
          <div className="sai-pick-empty">{purpose === "images" ? t("还没有支持图片生成接口的服务") : t("还没有模型服务")}</div>
        )}
        {unsupported > 0 && purpose === "images" && (
          <div className="sai-pick-foot-note">{tf("{n} 个服务不支持图片生成接口，已隐藏", { n: unsupported })}</div>
        )}
      </div>

      {manual.open && (
        <div className="sai-pick-manual">
          <select
            className="sai-select"
            aria-label={t("服务")}
            value={manual.providerId}
            onChange={(e) => setManual((m) => ({ ...m, providerId: e.target.value }))}
          >
            {manualEligible.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            ref={manualRef}
            className="sai-input sai-mono"
            aria-label={t("模型 ID")}
            placeholder={t("模型 ID")}
            value={manual.id}
            onChange={(e) => setManual((m) => ({ ...m, id: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyManual();
              }
            }}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="button" className="sai-btn" data-variant="primary" disabled={!manual.id.trim() || !manual.providerId} onClick={applyManual}>
            {t("使用")}
          </button>
        </div>
      )}
      <div className="sai-pick-foot">
        <button type="button" className="sai-link sai-link-muted" aria-expanded={manual.open} onClick={() => (manual.open ? setManual((m) => ({ ...m, open: false })) : openManual())}>
          <PencilLine size={13} strokeWidth={1.9} aria-hidden />
          {t("手动输入模型 ID")}
        </button>
        <span className="sai-pick-keys" aria-hidden>
          {t("↑↓ 选择 · Enter 确定 · Esc 关闭")}
        </span>
        {onManage && (
          <button type="button" className="sai-link sai-link-muted" onClick={onManage}>
            {t("管理模型服务")}
            <ChevronRight size={13} strokeWidth={1.9} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/* ---------------- 触发器 ---------------- */

function FieldTrigger({ purpose, settings }: { purpose: Purpose; settings: AiSettings }) {
  const cur = currentBinding(settings, purpose);
  if (!settings.providers.length) {
    return (
      <>
        <span className="sai-bind-l1">
          <CircleDashed size={16} strokeWidth={1.75} className="sai-faint" aria-hidden />
          <span className="sai-bind-plain sai-muted">{t("先在下面添加模型服务")}</span>
        </span>
      </>
    );
  }
  if (cur.kind === "follow") {
    const chat = cur.chat;
    return (
      <>
        <span className="sai-bind-l1">
          {chat ? <ProviderMark entry={chat.entry} size={16} /> : <CircleDashed size={16} strokeWidth={1.75} className="sai-faint" aria-hidden />}
          <span className="sai-bind-plain">{t("跟随对话")}</span>
          {chat && <span className="sai-bind-id sai-muted">{modelLabel(chat.entry, chat.model)}</span>}
          <ChevronsUpDown size={14} className="sai-bind-chev" aria-hidden />
        </span>
        <span className="sai-bind-l2">
          {chat ? tf("使用对话的模型：{model} · {service}", { model: modelLabel(chat.entry, chat.model), service: chat.entry.name }) : t("对话还没有选择模型")}
        </span>
      </>
    );
  }
  if (cur.kind === "unbound" || cur.kind === "deleted") {
    const off = purpose === "images" && cur.kind === "unbound" && !!settings.contexts?.images && !settings.contexts.images.providerId;
    return (
      <>
        <span className="sai-bind-l1">
          {off ? <Ban size={16} strokeWidth={1.75} className="sai-faint" aria-hidden /> : <CircleDashed size={16} strokeWidth={1.75} className="sai-faint" aria-hidden />}
          <span className="sai-bind-plain">{cur.kind === "deleted" ? t("服务已删除，请重新选择") : off ? t("不使用") : t("尚未选择模型")}</span>
          <ChevronsUpDown size={14} className="sai-bind-chev" aria-hidden />
        </span>
        <span className="sai-bind-l2">{off ? t("AI 助手的「生成图片」工具不可用") : t(UNBOUND_HINT[purpose])}</span>
      </>
    );
  }
  const isCli = protocolOf(cur.entry) === "cli";
  const m = findModel(cur.entry, cur.model);
  const priceIn = cur.price?.input ?? m?.priceIn;
  const priceOut = cur.price?.output ?? m?.priceOut;
  const price = priceText(priceIn, priceOut);
  const line2 = isCli
    ? [cur.entry.name, t("本机 CLI"), tf("推理档位 {e}", { e: effortLabel(cur.entry.effort, cur.entry) })]
    : [
        cur.entry.name,
        m?.contextTokens ? tf("{n} 上下文", { n: contextText(m.contextTokens) }) : null,
        price ? tf("{p} 每百万 tokens", { p: price }) : t("费用未知"),
      ];
  return (
    <>
      <span className="sai-bind-l1">
        <ProviderMark entry={cur.entry} size={16} />
        <span className="sai-bind-id">{modelLabel(cur.entry, cur.model)}</span>
        <span className="sai-bind-badges">{capBadges(m, purpose)}</span>
        <ChevronsUpDown size={14} className="sai-bind-chev" aria-hidden />
      </span>
      <span className="sai-bind-l2">{line2.filter(Boolean).join(" · ")}</span>
    </>
  );
}

function bindingName(settings: AiSettings, purpose: Purpose): string {
  const cur = currentBinding(settings, purpose);
  const label = t(PURPOSE_MODEL_LABEL[purpose]);
  if (cur.kind === "follow") return tf("{label}：{model}，{service}", { label, model: t("跟随对话"), service: cur.chat?.entry.name ?? "" });
  if (cur.kind === "bound") return tf("{label}：{model}，{service}", { label, model: modelLabel(cur.entry, cur.model), service: cur.entry.name });
  if (purpose === "images" && settings.contexts?.images && !settings.contexts.images.providerId && cur.kind === "unbound") {
    return tf("{label}：{model}，{service}", { label, model: t("不使用"), service: t("AI 助手的「生成图片」工具不可用") });
  }
  return tf("{label}：{model}，{service}", { label, model: t("尚未选择模型"), service: t(UNBOUND_HINT[purpose]) });
}

export function ModelPicker({
  purpose,
  variant,
  disabled,
  disabledTitle,
  onChange,
  onManage,
  onFix,
  open: openProp,
  onOpenChange,
}: {
  purpose: Purpose;
  variant: "field" | "composer";
  disabled?: boolean;
  disabledTitle?: string;
  onChange?: PickerOnChange;
  onManage?: () => void;
  onFix?: (entryId: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  useT();
  const settings = useAiSettings();
  useModelStoreVersion();
  useSyncExternalStore(subscribeCatalog, catalogRevision);
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  // 触发器上要写 CLI 的默认模型：只读本机文件补上（不起进程，每轮会话一次）
  useEffect(() => {
    if (settings) warmCli(settings.providers);
  }, [settings]);
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [side, setSide] = useState<"top" | "bottom">(variant === "composer" ? "top" : "bottom");
  const [maxH, setMaxH] = useState(480);
  const [mountKey, setMountKey] = useState(0);
  /** 面板是否挂着：打开时挂上，关掉后等收起动画放完再卸载 */
  const [mounted, setMounted] = useState(false);

  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setOpenState(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange],
  );

  // 打开时量一次：选哪一侧、面板最多多高
  useLayoutEffect(() => {
    if (!open) return;
    setMountKey((k) => k + 1);
    setMounted(true);
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom - GAP - 16;
    const above = r.top - GAP - 16 - TITLEBAR;
    const s = variant === "composer" ? "top" : below < 360 && above > below ? "top" : "bottom";
    setSide(s);
    setMaxH(Math.max(240, Math.min(600, s === "top" ? above : below)));
  }, [open, variant]);
  useEffect(() => {
    if (open || !mounted) return;
    const timer = window.setTimeout(() => setMounted(false), UNMOUNT_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  const select: PickerOnChange = (sel, opts) => {
    if (onChange) onChange(sel, opts);
    else void bindPurpose(purpose, sel, opts);
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  if (!settings) return null;
  const noServices = settings.providers.length === 0;
  const isDisabled = disabled || noServices;
  const cur = currentBinding(settings, purpose);

  const trigger =
    variant === "field" ? (
      <button
        ref={triggerRef}
        type="button"
        className="sai-bind"
        data-binding={noServices ? "none" : cur.kind}
        disabled={isDisabled}
        title={isDisabled ? disabledTitle : undefined}
        aria-label={noServices ? t("先在下面添加模型服务") : bindingName(settings, purpose)}
      >
        <FieldTrigger purpose={purpose} settings={settings} />
      </button>
    ) : (
      <button
        ref={triggerRef}
        type="button"
        className="sai-comp-trigger"
        disabled={isDisabled}
        aria-label={bindingName(settings, purpose)}
        title={
          isDisabled
            ? disabledTitle
            : cur.kind === "bound"
              ? `${cur.entry.name} · ${modelLabel(cur.entry, cur.model)}`
              : t("选择对话模型")
        }
      >
        {cur.kind === "bound" ? (
          <AiProviderLogo provider={cur.entry.provider} model={cur.model} size={14} />
        ) : (
          <CircleDashed size={14} strokeWidth={1.75} aria-hidden />
        )}
        <span className="sai-comp-label">{cur.kind === "bound" ? modelLabel(cur.entry, cur.model) : t("选择模型")}</span>
        <ChevronDown size={13} strokeWidth={1.9} aria-hidden />
      </button>
    );

  return (
    <Popover open={open} onOpenChange={setOpen} side={side} align={variant === "composer" ? "start" : "end"} sideOffset={GAP} panelRadius={12}>
      <PopoverTrigger>{trigger}</PopoverTrigger>
      <PopoverContent className="sai sai-pick-pop">
        {mounted && mountKey > 0 && (
          <div className="sai-pick-size" data-variant={variant}>
            <ModelPickerPanel
              key={mountKey}
              purpose={purpose}
              onSelect={select}
              onClose={close}
              onManage={
                onManage &&
                (() => {
                  setOpen(false);
                  onManage();
                })
              }
              onFix={
                onFix &&
                ((id) => {
                  setOpen(false);
                  onFix(id);
                })
              }
              maxHeight={maxH}
              autoFocus={open}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export { PURPOSE_LABEL };
