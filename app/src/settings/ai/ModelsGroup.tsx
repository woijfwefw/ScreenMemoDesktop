/**
 * 编辑框里的「模型」分组：拉取状态、错误 / 提示、手动添加、筛选、模型表（能力 / 上下文 / 价格）、逐行测试与菜单。
 * 本机 CLI 也一样从上游拉：Codex 问 app-server（或读它的本机缓存），Claude Code 问 CLI 自己；表里列显示名、ID、上下文、看图、支持的档位。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type RefObject } from "react";
import { Check, CircleCheck, CircleX, Copy, Ellipsis, ExternalLink, Info, RefreshCw, Search, TriangleAlert, Zap } from "lucide-react";
import { t, tf } from "../../i18n";
import { contextText, effectiveModels, matchesQuery, priceText, type EffectiveModel } from "../../ai/choices";
import { errorDetails, errorTone, healthLabel, type ErrorKind, type ProviderError } from "../../ai/providerErrors";
import type { ListState } from "../../ai/modelStore";
import type { ProviderEntry, Purpose } from "../../ai/provider";
import type { TestResult } from "../../ai/testConnection";
import { cliBrand, cliMetaOf, cliMetaRevision, isCodex, subscribeCliMeta, type CliModelsResult } from "../../ai/cliInfo";
import {
  Badge,
  PurposeBadge,
  Spinner,
  PURPOSE_LABEL,
  cliDefaultLabel,
  effortLabel,
  effortValueLabel,
  errorMeta,
  errorText,
  fmtDate,
  openExternal,
  relTime,
  pullTitle,
  secondsLabel,
  upstreamOf,
} from "./util";

const TEST_SHORT: Partial<Record<ErrorKind, string>> = {
  modelMissing: "没有这个模型",
  chatMissing: "接口不存在",
  badRequest: "请求被拒绝",
  http: "失败",
  noList: "接口不存在",
};

export type RowTest = { state: "testing" } | { state: "done"; result: TestResult };
type Filter = "all" | "chat" | "image" | "other";
const PAGE = 20;

function ManualAdd({
  inputRef,
  existing,
  onAdd,
  embedded,
}: {
  inputRef?: RefObject<HTMLInputElement | null>;
  existing: Set<string>;
  onAdd: (id: string) => void;
  embedded?: boolean;
}) {
  const [value, setValue] = useState("");
  const dup = !!value.trim() && existing.has(value.trim());
  const add = () => {
    const id = value.trim();
    if (!id || dup) return;
    onAdd(id);
    setValue("");
  };
  return (
    <span className={`sai-manual${embedded ? " sai-manual-embedded" : ""}`}>
      <input
        ref={inputRef}
        className="sai-mono"
        value={value}
        maxLength={200}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
        placeholder={t("手动添加上游没列出的模型 ID")}
        aria-label={t("手动添加模型 ID")}
        spellCheck={false}
        autoComplete="off"
      />
      <button type="button" className="sai-manual-btn" onClick={add} disabled={!value.trim() || dup}>
        {dup ? t("已在列表中") : t("添加")}
      </button>
    </span>
  );
}

export function ListNotice({
  error,
  keysUrl,
  onRefetch,
  manual,
}: {
  error: ProviderError;
  keysUrl?: string;
  onRefetch: () => void;
  manual?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const tone = errorTone(error);
  const cli = error.kind === "cli" || error.kind === "cliFallback" || error.kind === "cliStale";
  const upstream = upstreamOf(error);
  if (tone === "danger") {
    return (
      <div className="sai-notice" data-tone="danger" role="alert">
        <CircleX size={16} strokeWidth={2} className="sai-notice-icon" aria-hidden />
        <div className="sai-notice-body">
          <strong>{cli ? errorText(error) : tf("拉取模型列表失败：{reason}", { reason: errorText(error) })}</strong>
          {upstream && <blockquote className="sai-quote sai-mono">{upstream}</blockquote>}
          <span className="sai-notice-meta">{errorMeta(error)}</span>
          <span className="sai-notice-actions">
            <button type="button" className="sai-btn" data-size="sm" onClick={onRefetch}>
              <RefreshCw size={13} strokeWidth={1.9} aria-hidden />
              {t("拉取模型")}
            </button>
            {error.kind === "auth" && keysUrl && (
              <button type="button" className="sai-link" onClick={() => openExternal(keysUrl)}>
                {t("获取 API 密钥")}
                <ExternalLink size={12} strokeWidth={1.9} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="sai-link sai-link-muted"
              onClick={() => {
                void navigator.clipboard?.writeText(errorDetails(error, errorText(error))).then(() => setCopied(true));
              }}
            >
              <Copy size={12} strokeWidth={1.9} aria-hidden />
              {copied ? t("已复制") : t("复制错误详情")}
            </button>
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="sai-notice" data-tone="warn">
      <TriangleAlert size={16} strokeWidth={2} className="sai-notice-icon" aria-hidden />
      <div className="sai-notice-body">
        <strong>{errorText(error)}</strong>
        {error.kind === "noList" && (
          <span>{t("不是所有网关都开放 /models。把要用的模型 ID 加进来，再点「测试」确认能调用；网关以后支持了，点「拉取模型」即可。")}</span>
        )}
        {upstream && error.kind !== "empty" && <span className="sai-notice-meta sai-mono">{upstream}</span>}
        {error.kind !== "empty" && <span className="sai-notice-meta">{errorMeta(error)}</span>}
        {cli && (
          <span className="sai-notice-actions">
            <button type="button" className="sai-btn" data-size="sm" onClick={onRefetch}>
              <RefreshCw size={13} strokeWidth={1.9} aria-hidden />
              {t("拉取模型")}
            </button>
          </span>
        )}
        {manual}
      </div>
    </div>
  );
}

function RowMenu({
  model,
  bound,
  imagesOk,
  removable,
  onBind,
  onOverride,
  onCopy,
  onRemove,
  onClose,
  up,
}: {
  model: EffectiveModel;
  bound: Purpose[];
  imagesOk: boolean;
  removable: boolean;
  onBind: (p: Purpose) => void;
  onOverride: (v: boolean | undefined) => void;
  onCopy: () => void;
  onRemove: () => void;
  onClose: (refocus: boolean) => void;
  up: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not([aria-disabled=true])")?.focus();
  }, []);
  // 点到菜单和它的按钮以外的地方：收起（焦点留在点到的地方）
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const anchor = ref.current?.parentElement;
      if (target && anchor && !anchor.contains(target)) closeRef.current(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, []);
  const reason = (p: Purpose): string | null => {
    if (p === "images") {
      if (!imagesOk) return t("这个服务不支持图片接口");
      if (model.kind !== "image") return t("不是图片生成模型");
      return null;
    }
    if (model.kind !== "chat") return t("不是对话模型");
    if (p === "segments" && model.vision === false) return t("不支持图片输入");
    return null;
  };
  const onKey = (e: KeyboardEvent) => {
    const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      items[(i + d + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      onClose(false);
    }
  };
  const item = (label: string, run: () => void, disabledReason?: string | null, extra?: React.ReactNode) => (
    <button
      key={label}
      type="button"
      role="menuitem"
      aria-disabled={disabledReason ? true : undefined}
      className="sai-menu-item"
      onClick={() => {
        if (disabledReason) return;
        run();
      }}
    >
      <span>{label}</span>
      {disabledReason ? <span className="sai-menu-why">{disabledReason}</span> : extra}
    </button>
  );
  return (
    <div className="sai-menu" role="menu" ref={ref} data-up={up ? "" : undefined} onKeyDown={onKey} aria-label={tf("{id} 的操作", { id: model.id })}>
      {(["chat", "segments", "images"] as Purpose[]).map((p) =>
        item(
          tf("用于 {p}", { p: t(PURPOSE_LABEL[p]) }),
          () => onBind(p),
          reason(p),
          bound.includes(p) ? <Check size={13} strokeWidth={2} className="sai-accent" aria-hidden /> : null,
        ),
      )}
      <div className="sai-menu-sep" role="separator" />
      {model.visionOverride === undefined ? (
        <>
          {model.vision !== true && item(t("标记为能看图"), () => onOverride(true))}
          {model.vision !== false && item(t("标记为不能看图"), () => onOverride(false))}
        </>
      ) : (
        <>
          {item(model.visionOverride ? t("标记为不能看图") : t("标记为能看图"), () => onOverride(!model.visionOverride))}
          {item(t("恢复自动识别"), () => onOverride(undefined))}
        </>
      )}
      {item(t("复制模型 ID"), onCopy)}
      {removable && (
        <>
          <div className="sai-menu-sep" role="separator" />
          {item(t("移除"), onRemove)}
        </>
      )}
    </div>
  );
}

export function ModelsGroup({
  draft,
  host,
  isCli,
  imagesOk,
  listState,
  listError,
  keysUrl,
  local,
  keyMissing,
  canFetchNow,
  bound,
  rowTests,
  menuFor,
  setMenuFor,
  removeFor,
  setRemoveFor,
  manualRef,
  noListRef,
  onRefetch,
  onCancelFetch,
  onAddManual,
  onRemove,
  onOverride,
  onBind,
  onTestRow,
}: {
  draft: ProviderEntry;
  host: string;
  isCli: boolean;
  imagesOk: boolean;
  listState?: ListState;
  listError: ProviderError | null;
  keysUrl?: string;
  local: boolean;
  keyMissing: boolean;
  canFetchNow: boolean;
  bound: Map<string, Purpose[]>;
  rowTests: Record<string, RowTest>;
  menuFor: string | null;
  setMenuFor: (id: string | null) => void;
  removeFor: string | null;
  setRemoveFor: (id: string | null) => void;
  manualRef: RefObject<HTMLInputElement | null>;
  noListRef: RefObject<HTMLInputElement | null>;
  onRefetch: () => void;
  onCancelFetch: () => void;
  onAddManual: (id: string) => void;
  onRemove: (id: string) => void;
  onOverride: (id: string, vision: boolean | undefined) => void;
  onBind: (purpose: Purpose, id: string) => void;
  onTestRow: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE);
  const [menuUp, setMenuUp] = useState(false);
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const cliMeta: CliModelsResult | undefined = isCli ? cliMetaOf(draft) : undefined;
  const brand = isCli ? cliBrand(draft) : "";
  const infoOf = (id: string) => (id ? cliMeta?.models.find((x) => x.id === id) : undefined);
  // effectiveModels 按列表数组缓存：改名称 / 地址 / 密钥时不会把几百个模型重新算一遍
  const list = effectiveModels(draft);
  const models = useMemo(() => {
    // 被用途选中的排最前
    const rank = (m: EffectiveModel) => (bound.get(m.id)?.length ? 0 : 1);
    return [...list].sort((a, b) => rank(a) - rank(b));
  }, [list, bound]);
  const counts = useMemo(
    () => ({
      all: models.length,
      chat: models.filter((m) => m.kind === "chat").length,
      image: models.filter((m) => m.kind === "image").length,
      other: models.filter((m) => m.kind !== "chat" && m.kind !== "image").length,
    }),
    [models],
  );
  const filtered = models.filter(
    (m) =>
      (filter === "all" || (filter === "chat" ? m.kind === "chat" : filter === "image" ? m.kind === "image" : m.kind !== "chat" && m.kind !== "image")) &&
      (!query || matchesQuery(`${m.id || `${cliDefaultLabel(draft)} default`} ${infoOf(m.id)?.name ?? ""}`, query)),
  );
  const existing = useMemo(() => new Set(models.map((m) => m.id)), [models]);
  const loading = listState?.status === "loading";
  const focusMenuButton = (id: string) =>
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-menu-btn="${CSS.escape(id)}"]`)?.focus());
  /** 移除一行后焦点落到下一行（没有就上一行、再没有就手动添加框），不会掉到 <body> */
  const removeAndRefocus = (id: string) => {
    const shown = filtered.slice(0, limit).filter((x) => x.id);
    const i = shown.findIndex((x) => x.id === id);
    const neighbor = shown[i + 1] ?? shown[i - 1];
    onRemove(id);
    setRemoveFor(null);
    if (neighbor) focusMenuButton(neighbor.id);
    else requestAnimationFrame(() => manualRef.current?.focus());
  };
  const savedCount = (draft.models ?? []).length;
  const countLabel = isCli ? models.length - 1 : savedCount;

  const statusLine = (() => {
    if (isCli) {
      if (loading) {
        return (
          <>
            <Spinner size={13} />
            <span>{tf("正在向 {cli} 拉取模型…", { cli: brand })}</span>
            <button type="button" className="sai-link" onClick={onCancelFetch}>
              {t("取消")}
            </button>
          </>
        );
      }
      if (listState?.canceled) return <span>{t("已取消")}</span>;
      const fellBack = listState?.error?.kind === "cliFallback" || listState?.error?.kind === "cliStale";
      if ((listState?.status === "ok" || fellBack) && cliMeta && cliMeta.source !== "none") {
        const n = cliMeta.models.length;
        const when = cliMeta.fetchedAt ? relTime(cliMeta.fetchedAt) : "";
        const text =
          cliMeta.source === "cache"
            ? tf("来自 {cli} 在本机缓存的列表：{n} 个模型", { cli: brand, n })
            : fellBack
              ? tf("上次向 {cli} 拉取的 {n} 个模型", { cli: brand, n })
              : tf("已向 {cli} 拉取 {n} 个模型", { cli: brand, n });
        return (
          <>
            {listState?.status === "ok" && <CircleCheck size={13} strokeWidth={2} className="sai-ok" aria-hidden />}
            <span>{[text, when && (cliMeta.source === "cache" ? tf("{when}更新", { when }) : when)].filter(Boolean).join(" · ")}</span>
          </>
        );
      }
      if (listError) return null;
      if (draft.modelsAt) return <span>{tf("上次拉取 {d}", { d: fmtDate(draft.modelsAt) })}</span>;
      return <span>{t("还没有拉取模型")}</span>;
    }
    if (loading) {
      return (
        <>
          <Spinner size={13} />
          <span>{tf("正在从 {host} 拉取模型…", { host })}</span>
          <button type="button" className="sai-link" onClick={onCancelFetch}>
            {t("取消")}
          </button>
        </>
      );
    }
    if (listState?.canceled) return <span>{t("已取消")}</span>;
    if (listState?.status === "ok" && listState.at) {
      return (
        <>
          <CircleCheck size={13} strokeWidth={2} className="sai-ok" aria-hidden />
          <span>
            {tf("已从 {host} 拉取 {n} 个模型", { host: listState.host ?? "", n: listState.count ?? 0 })} · {relTime(listState.at)} · {t("能力与价格来自 models.dev")}
          </span>
        </>
      );
    }
    if (draft.modelsAt && !listError) return <span>{tf("上次拉取 {d}", { d: fmtDate(draft.modelsAt) })}</span>;
    return null;
  })();

  const headCount = countLabel > 0 ? tf("共 {n} 个", { n: countLabel }) : "";
  const showSkeleton = loading && savedCount === 0;
  const noListError = listError?.kind === "noList" ? listError : null;
  const otherError = listError && listError.kind !== "noList" ? listError : null;

  return (
    <section className="sai-dlg-group" aria-labelledby="sai-models-title">
      <div className="sai-models-head">
        <h3 id="sai-models-title" className="sai-dlg-group-title">
          {t("模型")}
          {headCount && <span className="sai-faint">{headCount}</span>}
        </h3>
        <span className="sai-models-actions">
          <ManualAdd inputRef={manualRef} existing={existing} onAdd={onAddManual} />
          <button
            type="button"
            className="sai-btn"
            onClick={onRefetch}
            disabled={!canFetchNow || loading}
            title={!canFetchNow ? (isCli ? t("先填写可执行文件路径") : keyMissing ? t("先填写 API 密钥") : t("先填写 API 地址")) : pullTitle(draft, isCli)}
          >
            {loading ? <Spinner size={13} /> : <RefreshCw size={13} strokeWidth={1.9} aria-hidden />}
            {loading ? t("拉取中…") : t("拉取模型")}
          </button>
        </span>
      </div>
      {/* 结果由对话框唯一的播报区念出来；这里只负责显示 */}
      {statusLine && <p className="sai-models-status">{statusLine}</p>}
      {noListError && (
        <ListNotice
          error={noListError}
          onRefetch={onRefetch}
          manual={<ManualAdd inputRef={noListRef} existing={existing} onAdd={onAddManual} embedded />}
        />
      )}
      {otherError && <ListNotice error={otherError} keysUrl={keysUrl} onRefetch={onRefetch} />}
      {otherError && errorTone(otherError) === "danger" && savedCount > 0 && (
        <p className="sai-models-hint">
          <Info size={13} strokeWidth={1.9} aria-hidden />
          {draft.modelsAt
            ? isCli
              ? tf("下面是 {d} 拉取的模型，仍然可以选。", { d: fmtDate(draft.modelsAt) })
              : tf("下面是 {d} 保存的模型，仍然可以选；换好密钥后会自动重新拉取。", { d: fmtDate(draft.modelsAt) })
            : t("下面是之前保存的模型，仍然可以选；换好密钥后会自动重新拉取。")}
        </p>
      )}

      {models.length > 12 && (
        <div className="sai-models-tools">
          <label className="sai-search sai-search-sm">
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input value={query} onChange={(e) => (setQuery(e.target.value), setLimit(PAGE))} placeholder={t("搜索模型")} aria-label={t("搜索模型")} spellCheck={false} autoComplete="off" />
          </label>
          <span className="sai-seg" role="group" aria-label={t("按类型筛选")}>
            {(
              [
                ["all", "全部"],
                ["chat", "对话"],
                ["image", "图像"],
                ["other", "其他"],
              ] as [Filter, string][]
            ).map(([k, label]) => (
              <button key={k} type="button" aria-pressed={filter === k} onClick={() => (setFilter(k), setLimit(PAGE))} disabled={k !== "all" && counts[k] === 0}>
                {t(label)} <span className="sai-num">{counts[k]}</span>
              </button>
            ))}
          </span>
        </div>
      )}

      {showSkeleton ? (
        <div className="sai-table" aria-hidden>
          <div className="sai-skel-row" />
          <div className="sai-skel-row" />
          <div className="sai-skel-row" />
        </div>
      ) : models.length === 0 ? (
        <div className="sai-empty-box">
          {local
            ? t("启动本地服务后，会列出它的全部模型")
            : keyMissing
              ? t("填好密钥后会自动拉取这个服务商的全部模型；上游不提供列表时可以手动添加")
              : t("还没有模型：点「拉取模型」，或在右上角手动添加")}
        </div>
      ) : (
        <div className="sai-table" role="table" aria-label={t("模型")} data-cli={isCli ? "" : undefined}>
          <div className="sai-tr sai-th" role="row">
            <span role="columnheader">{t("模型")}</span>
            <span role="columnheader" className="sai-td-num">
              {t("上下文")}
            </span>
            <span role="columnheader" className={isCli ? undefined : "sai-td-num"}>
              {isCli ? t("推理档位") : t("输入 / 输出价格")}
            </span>
            <span role="columnheader">
              <span className="sai-sr">{t("操作")}</span>
            </span>
          </div>
          {filtered.slice(0, limit).map((m) => {
            const purposes = bound.get(m.id) ?? [];
            const test = rowTests[m.id];
            const removable = !!m.manual || !!m.missing;
            const price = priceText(m.priceIn, m.priceOut);
            // CLI：默认行按 CLI 现在的默认模型显示它的上下文 / 档位
            const info = isCli ? infoOf(m.cliDefault ? (cliMeta?.defaultModel ?? "") : m.id) : undefined;
            // Claude Code 的档位是 CLI 整体声明的（模型没单独报就用它）；模型明确说不支持（空列表）才是「—」
            const rowEfforts = info?.efforts ?? (info && !isCodex(draft) ? cliMeta?.effortLevels : undefined);
            const efforts = rowEfforts?.length ? rowEfforts.map(effortValueLabel).join(" · ") : undefined;
            const ctx = m.cliDefault ? info?.contextTokens : m.contextTokens;
            return (
              <div key={m.id || "__default"} className="sai-tr-wrap" data-menu={menuFor === m.id ? "" : undefined}>
                <div className="sai-tr" role="row">
                  <span role="cell" className="sai-td-model" title={info?.description}>
                    {m.cliDefault ? (
                      <span className="sai-td-plain">{cliDefaultLabel(draft)}</span>
                    ) : isCli && info?.name && info.name !== m.id ? (
                      <>
                        <span className="sai-td-plain">{info.name}</span>
                        <span className="sai-td-id sai-td-sub">{m.id}</span>
                      </>
                    ) : (
                      <span className="sai-td-id">{m.id}</span>
                    )}
                    {purposes.map((p) => (
                      <PurposeBadge key={p} purpose={p} />
                    ))}
                    {!isCli && m.kind === "image" && <Badge>{t("生图")}</Badge>}
                    {/* 图片模型只标「生图」：目录里给它们的工具 / 推理标记对生图没有意义 */}
                    {m.kind !== "image" && (m.cliDefault ? info?.vision : m.vision) === true && <Badge>{t("视觉")}</Badge>}
                    {!isCli && m.kind !== "image" && m.reasoning === true && <Badge>{t("推理")}</Badge>}
                    {!isCli && m.kind !== "image" && m.toolCall === true && <Badge>{t("工具")}</Badge>}
                    {m.manual && <Badge>{t("手动添加")}</Badge>}
                    {m.missing && <Badge tone="warn">{t("上游未列出")}</Badge>}
                  </span>
                  <span role="cell" className="sai-td-num sai-num">
                    {isCli ? (ctx ? contextText(ctx) : "—") : contextText(m.contextTokens)}
                  </span>
                  {isCli ? (
                    <span role="cell" className="sai-td-efforts" title={m.cliDefault && cliMeta?.defaultEffort ? effortLabel("", draft) : rowEfforts?.join(", ")}>
                      {/* 默认行：CLI 不带档位时用的那一档（和推理档位里「跟随 … 配置（…）」是同一个值） */}
                      {m.cliDefault && cliMeta?.defaultEffort ? effortValueLabel(cliMeta.defaultEffort) : (efforts ?? "—")}
                    </span>
                  ) : (
                    <span role="cell" className="sai-td-num sai-num">
                      {price ?? "—"}
                    </span>
                  )}
                  <span role="cell" className="sai-td-act">
                    {test && <RowTestResult test={test} />}
                    {!isCli && m.id && (
                      <button type="button" className="sai-row-btn" onClick={() => onTestRow(m.id)} disabled={test?.state === "testing"} aria-label={tf("测试 {id}", { id: m.id })}>
                        <Zap size={13} strokeWidth={1.9} aria-hidden />
                        {t("测试")}
                      </button>
                    )}
                    {m.id && (
                      <span className="sai-menu-anchor">
                        <button
                          type="button"
                          className="sai-icon-btn"
                          aria-haspopup="menu"
                          aria-expanded={menuFor === m.id}
                          aria-label={tf("{id} 的更多操作", { id: m.id })}
                          data-menu-btn={m.id}
                          onClick={(e) => {
                            if (menuFor === m.id) return setMenuFor(null);
                            const body = (e.currentTarget.closest(".sai-dlg-body") as HTMLElement | null)?.getBoundingClientRect();
                            const r = e.currentTarget.getBoundingClientRect();
                            setMenuUp(!!body && body.bottom - r.bottom < 300 && r.top - body.top > 300);
                            setMenuFor(m.id);
                          }}
                        >
                          <Ellipsis size={15} strokeWidth={1.9} aria-hidden />
                        </button>
                        {menuFor === m.id && (
                          <RowMenu
                            model={m}
                            bound={purposes}
                            imagesOk={imagesOk}
                            removable={removable}
                            up={menuUp}
                            onBind={(p) => (onBind(p, m.id), setMenuFor(null))}
                            onOverride={(v) => (onOverride(m.id, v), setMenuFor(null))}
                            onCopy={() => (void navigator.clipboard?.writeText(m.id), setMenuFor(null))}
                            onRemove={() => (setRemoveFor(m.id), setMenuFor(null))}
                            onClose={(refocus) => {
                              setMenuFor(null);
                              if (refocus) document.querySelector<HTMLButtonElement>(`[data-menu-btn="${CSS.escape(m.id)}"]`)?.focus();
                            }}
                          />
                        )}
                      </span>
                    )}
                  </span>
                </div>
                {removeFor === m.id && (
                  <div className="sai-tr-confirm" role="row">
                    <span role="cell" aria-colspan={4} className="sai-tr-confirm-cell">
                      <span>{tf("从这个服务移除「{id}」？", { id: m.id })}</span>
                      <button
                        type="button"
                        className="sai-btn"
                        data-size="sm"
                        onClick={() => {
                          setRemoveFor(null);
                          focusMenuButton(m.id);
                        }}
                        autoFocus
                      >
                        {t("取消")}
                      </button>
                      <button type="button" className="sai-btn" data-size="sm" data-variant="danger" onClick={() => removeAndRefocus(m.id)}>
                        {t("移除")}
                      </button>
                    </span>
                  </div>
                )}
              </div>
            );
          })}
          {filtered.length > limit && (
            <div role="row" className="sai-table-more-row">
              <span role="cell" aria-colspan={4}>
                <button type="button" className="sai-table-more" onClick={() => setLimit((n) => n + PAGE)}>
                  {tf("再显示 {n} 个（共 {m} 个）", { n: Math.min(PAGE, filtered.length - limit), m: filtered.length })}
                </button>
              </span>
            </div>
          )}
          {filtered.length === 0 && (
            <div role="row">
              <span role="cell" aria-colspan={4} className="sai-table-empty">
                {t("没有匹配的模型")}
              </span>
            </div>
          )}
        </div>
      )}
      {isCli && draft.models === undefined && !loading && !listError && (
        <div className="sai-empty-box sai-empty-pull">
          <span>{tf("还没有从 {cli} 拉取模型：现在只能用「跟随 {cli} 配置」。", { cli: brand })}</span>
          <button type="button" className="sai-btn" onClick={onRefetch} disabled={!canFetchNow} title={pullTitle(draft, true)}>
            <RefreshCw size={13} strokeWidth={1.9} aria-hidden />
            {t("拉取模型")}
          </button>
        </div>
      )}
      {!isCli && models.length > 0 && <p className="sai-models-foot">{t("能力、上下文和价格来自 models.dev 与上游声明，仅供参考；认不出的显示「—」，不按名字猜。")}</p>}
      {isCli && (
        <p className="sai-models-foot">
          {draft.provider === "codex-cli"
            ? t("列表来自 Codex：「拉取模型」直接问 Codex（用你的 ChatGPT 登录，不消耗额度）；平时读 Codex 在本机缓存的列表。")
            : t("列表来自 Claude Code CLI 自己报告的模型（不发消息、不消耗额度）。")}
        </p>
      )}
    </section>
  );
}

function RowTestResult({ test }: { test: RowTest }) {
  if (test.state === "testing") {
    return (
      <span className="sai-row-test">
        <Spinner size={12} />
        {t("测试中…")}
      </span>
    );
  }
  const r = test.result;
  if (r.ok) {
    return (
      <span className="sai-row-test" data-tone="ok">
        <CircleCheck size={13} strokeWidth={2} aria-hidden />
        {tf("可用 {s}", { s: secondsLabel(r.ms) })}
      </span>
    );
  }
  return (
    <span className="sai-row-test" data-tone="danger" title={[errorText(r.error), r.error.upstream].filter(Boolean).join("\n")}>
      <CircleX size={13} strokeWidth={2} aria-hidden />
      {t(TEST_SHORT[r.error.kind] ?? healthLabel(r.error))}
    </span>
  );
}

