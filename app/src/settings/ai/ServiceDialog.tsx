/**
 * 新增 / 编辑模型服务的对话框（原生模态 <dialog>：顶层渲染、背景不可交互、Tab 不会跑出去）。
 *
 * 两个视图：选择服务商（PresetPicker）→ 编辑（连接 + 模型）。
 * Esc 逐级退：关菜单 / 行确认 → 从「更换服务商」回到编辑 → 有未保存修改时先问 → 关闭。
 * 获取模型、测试连接都用草稿里当前填写的值，不必先保存；保存时一次写入服务、行菜单里选的用途和自动绑定。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowLeft, Check, ChevronRight, CircleCheck, CircleX, ExternalLink, Eye, EyeOff, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { PRESET_CARDS, cardOf, keysUrlOf, presetOf, protocolOf, regionOf, type PresetCard } from "../../ai/presets";
import { apiBase, cleanBase, endpointHints, hostOf, isHttpUrl, isPrivateHost } from "../../ai/endpoint";
import type { AiSettings, ProviderEntry, Purpose } from "../../ai/provider";
import { cliBrand, cliMetaOf, cliMetaRevision, effortChoices, effortMismatch, subscribeCliMeta } from "../../ai/cliInfo";
import { boundModelIds, effectiveModels, mergeModels, purposesUsing, recommend, withManualModel, PURPOSES } from "../../ai/choices";
import {
  abortDraft,
  adoptDraftHealth,
  cancel as cancelList,
  canFetch,
  ensureCli,
  forgetService,
  getListState,
  isFresh,
  markTestOk,
  refresh,
  signatureOf,
  useListState,
} from "../../ai/modelStore";
import { bindPurpose, isV2, removeProvider, upsertProvider } from "../../ai/settingsStore";
import { checkCli, testModel, type TestResult } from "../../ai/testConnection";
import { resolveContext } from "../../ai/provider";
import type { CliAgentInfo } from "../../ai/cliModel";
import { errorTone, type ProviderError } from "../../ai/providerErrors";
import { PresetPicker } from "./PresetPicker";
import { ModelsGroup, type RowTest } from "./ModelsGroup";
import { ProviderMark } from "./ProviderMark";
import { autoFetchHold, bindingsToClear, canBindNow, providerChanged, renameOnChange } from "./dialogLogic";
import {
  PURPOSE_LABEL,
  Spinner,
  cardName,
  detectCliOnce,
  effortLabel,
  effortValueLabel,
  errorMeta,
  errorText,
  newServiceId,
  openExternal,
  secondsLabel,
  shortPath,
  versionOnly,
} from "./util";

export type DialogRequest = { mode: "new"; cardId?: string } | { mode: "edit"; id: string; focus?: "key" };
export type DialogResult = { saved?: { id: string; name: string; bound: Purpose[] }; deleted?: { id: string; name: string } };

type TestState =
  | { state: "idle" }
  | { state: "testing"; model: string; controller: AbortController }
  | { state: "done"; result: TestResult }
  | { state: "cli"; ok: boolean; text: string }
  | { state: "cli-testing" };

function draftFromCard(card: PresetCard, cli: CliAgentInfo[] | null): ProviderEntry {
  const p = card.preset;
  const entry: ProviderEntry = { id: newServiceId(), name: cardName(card), provider: p.id, apiKey: "", baseUrl: p.baseUrl, effort: "" };
  if (card.protocol === "anthropic") entry.protocol = "anthropic";
  if (p.protocol === "cli") {
    const hit = cli?.find((a) => a.kind === p.cliKind);
    if (hit) entry.baseUrl = hit.path;
  }
  return entry;
}

/** 只比较用户能改的东西（获取到的上游列表不算修改） */
function fingerprint(e: ProviderEntry): string {
  return JSON.stringify([
    e.name.trim(),
    e.provider,
    e.provider === "custom" ? (e.protocol ?? "openai-compatible") : "",
    protocolOf(e) === "cli" ? e.baseUrl.trim() : cleanBase(e.baseUrl),
    e.apiKey,
    e.effort ?? "",
    (e.models ?? []).filter((m) => m.manual || m.override).map((m) => [m.id, m.manual ?? false, m.override?.vision ?? null]),
  ]);
}

function dedupName(name: string, others: string[]): string {
  if (!others.includes(name)) return name;
  for (let i = 2; i < 100; i += 1) if (!others.includes(`${name} ${i}`)) return `${name} ${i}`;
  return name;
}

export function ServiceDialog({
  request,
  settings,
  cli,
  onClose,
}: {
  request: DialogRequest;
  settings: AiSettings;
  cli: CliAgentInfo[] | null;
  onClose: (result?: DialogResult) => void;
}) {
  useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const manualRef = useRef<HTMLInputElement>(null);
  const noListRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const deleteBtnRef = useRef<HTMLButtonElement>(null);
  /** 内联确认出现前焦点所在：「继续编辑 / 取消」后回到那里 */
  const confirmReturn = useRef<HTMLElement | null>(null);
  const closedRef = useRef(false);
  const downOnBackdrop = useRef(false);

  const original = request.mode === "edit" ? (settings.providers.find((p) => p.id === request.id) ?? null) : null;
  const initialCard = request.mode === "new" && request.cardId ? PRESET_CARDS.find((c) => c.cardId === request.cardId) : undefined;
  const [view, setView] = useState<"picker" | "editor">(original || initialCard ? "editor" : "picker");
  const [pickerMode, setPickerMode] = useState<"new" | "change">("new");
  const [draft, setDraft] = useState<ProviderEntry | null>(() => (original ? structuredClone(original) : initialCard ? draftFromCard(initialCard, cli) : null));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** 当前服务商的默认名称（更换服务商时，名字还是它就跟着换；编辑已保存的服务时 = 那个服务商的默认名） */
  const [defaultName, setDefaultName] = useState(() => (original ? cardName(cardOf(original)) : initialCard ? cardName(initialCard) : ""));
  const [showKey, setShowKey] = useState(false);
  const [notice, setNotice] = useState<{ kind: "v1fixed" | "needsV1"; base: string } | { kind: "changed" } | null>(null);
  /** back = 新服务有未保存的修改时按了「返回选择服务商」 */
  const [confirm, setConfirm] = useState<null | "discard" | "delete" | "back">(null);
  /** 自动获取暂停的原因（明文 http 公网地址 / 已保存的密钥要发给新主机）：等用户点「拉取模型」 */
  const [held, setHeld] = useState<"plainHttp" | "hostChanged" | null>(null);
  const [test, setTest] = useState<TestState>({ state: "idle" });
  const [rowTests, setRowTests] = useState<Record<string, RowTest>>({});
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [removeFor, setRemoveFor] = useState<string | null>(null);
  const [pendingBinds, setPendingBinds] = useState<Partial<Record<Purpose, string>>>({});
  const [live, setLive] = useState("");
  const [cliList, setCliList] = useState<CliAgentInfo[] | null>(cli);
  const [detailsOpen, setDetailsOpen] = useState(false);
  /** 最近一次发出的列表请求的签名：用来判断列表状态是不是属于现在的草稿；失焦时签名没变就不重复获取 */
  const reqSig = useRef(original ? signatureOf(original) : "");
  /** /v1 自动改写后，新地址的签名也算「已经获取过」 */
  const aliasSig = useRef("");
  const listStateRaw = useListState(draft?.id);
  const listState = listStateRaw && listStateRaw.signature === reqSig.current ? listStateRaw : undefined;

  /* ---------------- 打开 / 关闭 ---------------- */

  // 开发模式下 StrictMode 会把这个 effect 跑两遍：自己关掉的那一次不当成「用户关闭」
  const suppressClose = useRef(false);
  useEffect(() => {
    const d = dialogRef.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (d?.open) {
        suppressClose.current = true;
        d.close();
      }
    };
  }, []);

  const finish = useCallback(
    (result?: DialogResult) => {
      if (closedRef.current) return;
      closedRef.current = true;
      if (test.state === "testing") test.controller.abort();
      // 编辑框自己发出的列表请求没人要了：中止；从没保存过的草稿连状态一起丢掉
      const id = draftRef.current?.id;
      if (id) abortDraft(id, { forget: !original && !result?.saved });
      onClose(result);
    },
    [onClose, test, original],
  );

  // 编辑已保存的服务：列表超过 10 分钟就静默刷新一次（先显示已保存的列表）；CLI 这一轮会话没问过就问一次
  useEffect(() => {
    if (!original || !draft) return;
    if (request.mode === "edit" && request.focus === "key") {
      requestAnimationFrame(() => {
        keyRef.current?.focus();
        keyRef.current?.select();
      });
    }
    if (protocolOf(original) === "cli") void fetchDraft(original, { silent: true });
    else if (!original.noList && !isFresh(original) && canFetch(original)) void fetchDraft(original, { silent: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 新增：直接带着卡片打开时，本地服务立刻获取；需要密钥的把焦点放到密钥框
  useEffect(() => {
    if (!initialCard || !draft) return;
    afterPick(draft, initialCard);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------- 获取模型 ---------------- */

  const boundFor = (d: ProviderEntry) => {
    const ids = original ? boundModelIds(settings, d.id) : new Set<string>();
    for (const m of Object.values(pendingBinds)) if (m) ids.add(m);
    return ids;
  };

  async function fetchDraft(d: ProviderEntry, opts: { force?: boolean; silent?: boolean } = {}) {
    if (!canFetch(d)) return;
    const cliDraft = protocolOf(d) === "cli";
    const sig = signatureOf(d);
    reqSig.current = sig;
    aliasSig.current = "";
    setHeld(null);
    if (!opts.silent) setNotice((n) => (n?.kind === "changed" ? n : null));
    // CLI：不是用户点的「拉取模型」时，一轮会话只问一次（Codex 先读本机缓存，不会每次打开都起进程）
    const out = cliDraft && !opts.force ? await ensureCli(d) : await refresh(d, { force: opts.force });
    const cur = draftRef.current;
    if (!cur || cur.id !== d.id || signatureOf(cur) !== sig || closedRef.current) return;
    if (out.kind === "ok") {
      const r = out.result;
      const rewrite = r.rewrittenBase && !opts.silent ? r.rewrittenBase : undefined;
      setDraft((c) =>
        c && {
          ...c,
          baseUrl: rewrite ?? c.baseUrl,
          models: mergeModels(c.models, r.models, boundFor(c)),
          modelsAt: r.at,
          noList: undefined,
        },
      );
      if (rewrite) {
        setNotice({ kind: "v1fixed", base: rewrite });
        // 改写后的地址就是这次请求实际用的地址：失焦时不再重复获取
        aliasSig.current = signatureOf({ ...d, baseUrl: rewrite });
      } else if (r.rewrittenBase) {
        setNotice({ kind: "needsV1", base: r.rewrittenBase });
      }
      // 进度 / 结果都走对话框唯一的一个礼貌播报区
      if (!opts.silent) {
        // CLI 拉取失败、先给了缓存 / 上次拉到的列表：念出失败，而不是「已拉取」
        const cliWarn = cliDraft ? getListState(d.id)?.error : undefined;
        const fellBack = cliWarn && (cliWarn.kind === "cliFallback" || cliWarn.kind === "cliStale") ? cliWarn : undefined;
        const parts = [
          fellBack
            ? errorText(fellBack)
            : r.models.length
              ? cliDraft
                ? r.cli?.source === "cache"
                  ? tf("来自 {cli} 在本机缓存的列表：{n} 个模型", { cli: cliBrand(d), n: r.models.length })
                  : tf("已向 {cli} 拉取 {n} 个模型", { cli: cliBrand(d), n: r.models.length })
                : tf("已从 {host} 拉取 {n} 个模型", { host: r.host, n: r.models.length })
              : t("上游没有返回可用模型，可以在下面手动添加"),
          rewrite ? tf("已改为 {url}：列表和对话接口都在 /v1 下", { url: rewrite }) : "",
        ];
        setLive(parts.filter(Boolean).join("；"));
      }
    } else if (out.kind === "error") {
      if (out.error.kind === "noList") {
        setDraft((c) => c && { ...c, noList: true });
        if (!opts.silent) requestAnimationFrame(() => noListRef.current?.focus());
      }
      // 红色错误是 role=alert，自己会播报；黄色提示走播报区
      if (!opts.silent && out.error.kind !== "canceled" && errorTone(out.error) === "warn") setLive(errorText(out.error));
    }
  }

  /** 失焦 / 改地区 / 切换接口类型时的自动获取（签名没变不重复发；风险地址先停一下，等用户点「拉取模型」） */
  const maybeFetch = (d: ProviderEntry) => {
    const sig = signatureOf(d);
    if (sig === reqSig.current || sig === aliasSig.current) return;
    const hold = autoFetchHold(d, original);
    if (hold) {
      setHeld(hold);
      return;
    }
    setHeld(null);
    if (d.noList) setDraft((c) => c && { ...c, noList: undefined });
    void fetchDraft({ ...d, noList: undefined });
  };

  /* ---------------- 选择 / 更换服务商 ---------------- */

  /** 选好服务商之后：本地服务立刻获取；焦点放到下一步要填的地方（不会掉到 <body>） */
  function afterPick(d: ProviderEntry, card: PresetCard) {
    const p = card.preset;
    const focus = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());
    if (p.protocol === "cli") {
      if (!cliList) void detectCliOnce().then(setCliList);
      focus(d.baseUrl.trim() ? "sai-f-name" : "sai-f-exe");
      // 选好就从 CLI 拿模型（Codex 先读本机缓存；Claude 问一次 CLI 自己）
      if (d.baseUrl.trim()) void fetchDraft(d, { silent: true });
      return;
    }
    if (p.local) {
      void fetchDraft(d);
      focus("sai-f-url");
    } else if (!p.keyOptional) focus("sai-f-key");
    else focus("sai-f-url");
  }

  const resetDraftUi = () => {
    setPendingBinds({});
    setRowTests({});
    setTest({ state: "idle" });
    setHeld(null);
    setConfirm(null);
    reqSig.current = "";
    aliasSig.current = "";
  };

  const pickCard = (card: PresetCard) => {
    if (pickerMode === "change" && draft) {
      const prevCard = cardOf(draft);
      const nextName = cardName(card);
      const next: ProviderEntry = {
        ...draft,
        provider: card.preset.id,
        protocol: card.protocol === "anthropic" ? "anthropic" : undefined,
        baseUrl: card.preset.protocol === "cli" ? (cliList?.find((a) => a.kind === card.preset.cliKind)?.path ?? "") : card.preset.baseUrl,
        apiKey: "",
        models: undefined,
        modelsAt: undefined,
        noList: undefined,
        // 只有名字还是上一个服务商的默认名（或空着）才跟着换；用户自己起的名字保留
        name: renameOnChange(draft.name, [prevCard.name, cardName(prevCard), defaultName], nextName),
      };
      // 换了服务商，旧服务商那边还在跑的列表请求不要了
      abortDraft(draft.id);
      setDraft(next);
      setDefaultName(nextName);
      resetDraftUi();
      setNotice(original ? { kind: "changed" } : null);
      if (original) setLive(t("已更换服务商：密钥和模型列表已清空，保存前原配置不变。"));
      setView("editor");
      afterPick(next, card);
      return;
    }
    if (draft) abortDraft(draft.id, { forget: !original });
    const d = draftFromCard(card, cliList);
    setDraft(d);
    setDefaultName(cardName(card));
    resetDraftUi();
    setNotice(null);
    setView("editor");
    afterPick(d, card);
  };

  /* ---------------- 派生 ---------------- */

  const isCli = draft ? protocolOf(draft) === "cli" : false;
  const card = draft ? cardOf(draft) : undefined;
  const preset = draft ? presetOf(draft.provider) : undefined;
  const base = draft ? apiBase(draft) : "";
  const host = hostOf(base);
  const listError: ProviderError | null =
    listState?.error && (listState.status === "error" || listState.status === "warn") ? listState.error : null;
  const authBad = listError?.kind === "auth";
  const keysUrl = draft ? keysUrlOf(draft) : undefined;
  const keyMissing = !!draft && !isCli && !preset?.keyOptional && !draft.apiKey.trim();
  /** 编辑已保存的服务时换了服务商：原来的用途绑定不再适用（保存时清掉新服务商没有的模型，再自动挑） */
  const changed = !!draft && providerChanged(original, draft);
  const legacyAnthropic = !!draft && !isV2() && draft.provider === "custom" && draft.protocol === "anthropic";

  // 不看当前是哪个视图：在「更换服务商」里点关闭也要先问
  const dirty = (() => {
    if (!draft) return false;
    if (Object.keys(pendingBinds).length) return true;
    if (original) return fingerprint(draft) !== fingerprint(original);
    const p = presetOf(draft.provider);
    return (
      !!draft.apiKey.trim() ||
      draft.name.trim() !== defaultName ||
      (!isCli && cleanBase(draft.baseUrl) !== cleanBase(p.baseUrl)) ||
      (draft.models ?? []).some((m) => m.manual || m.override)
    );
  })();

  const bound = useMemo(() => {
    const map = new Map<string, Purpose[]>();
    if (!draft) return map;
    const add = (id: string, p: Purpose) => map.set(id, [...(map.get(id) ?? []).filter((x) => x !== p), p]);
    if (original && !changed) {
      for (const p of PURPOSES) {
        if (pendingBinds[p]) continue;
        const r = resolveContext(settings, p);
        if (r && r.entry.id === draft.id && (p !== "images" || settings.contexts.images?.providerId)) {
          if (r.model || isCli) add(r.model, p);
        }
      }
    }
    for (const [p, m] of Object.entries(pendingBinds) as [Purpose, string][]) add(m, p);
    return map;
  }, [draft, original, settings, pendingBinds, isCli, changed]);

  const testTarget = (): string | undefined => {
    if (!draft) return undefined;
    const list = effectiveModels(draft);
    const byPurpose = (p: Purpose) => [...bound.entries()].find(([, ps]) => ps.includes(p))?.[0];
    return byPurpose("chat") || byPurpose("segments") || recommend("chat", list)?.id;
  };

  const saveReason = (): string | null => {
    if (!draft) return t("先选择服务商");
    if (!draft.name.trim()) return t("请填写名称");
    if (isCli) return draft.baseUrl.trim() ? null : t("请填写可执行文件路径");
    if (legacyAnthropic) return t("重启 ScreenMemo 后才能保存「Anthropic 兼容」这个选项");
    if (!isHttpUrl(base)) return t("API 地址需要以 http:// 或 https:// 开头");
    if (!(draft.models ?? []).length) return t("至少需要一个模型：拉取模型列表或手动添加");
    return null;
  };

  /* ---------------- 动作 ---------------- */

  const patch = (p: Partial<ProviderEntry>) => setDraft((d) => d && { ...d, ...p });

  const runTest = async (model: string | undefined, row = false) => {
    if (!draft || !model) return;
    const d = { ...draft, baseUrl: cleanBase(draft.baseUrl) };
    if (row) {
      setRowTests((r) => ({ ...r, [model]: { state: "testing" } }));
      const result = await testModel(d, model);
      if (closedRef.current) return;
      setRowTests((r) => ({ ...r, [model]: { state: "done", result } }));
      if (result.ok) markTestOk(d);
      setLive(result.ok ? tf("{model} 可用，用时 {s}", { model, s: secondsLabel(result.ms) }) : errorText(result.error));
      return;
    }
    const controller = new AbortController();
    setTest({ state: "testing", model, controller });
    setDetailsOpen(false);
    const result = await testModel(d, model, { signal: controller.signal });
    if (closedRef.current) return;
    if (!result.ok && result.error.kind === "canceled") {
      setTest({ state: "idle" });
      setLive(t("已取消"));
      return;
    }
    setTest({ state: "done", result });
    setLive(testSummary(result));
    if (result.ok) markTestOk(d);
  };

  const runCliCheck = async () => {
    if (!draft) return;
    setTest({ state: "cli-testing" });
    const r = await checkCli(draft);
    if (closedRef.current) return;
    const text = r.ok ? tf("已找到 {name}", { name: r.text }) : r.text;
    setTest({ state: "cli", ok: r.ok, text });
    setLive(text);
  };

  const save = async () => {
    if (!draft || saveReason()) return;
    const others = settings.providers.filter((p) => p.id !== draft.id).map((p) => p.name);
    const name = dedupName(draft.name.trim(), others);
    const entry: ProviderEntry = { ...draft, name, baseUrl: isCli ? draft.baseUrl.trim() : cleanBase(draft.baseUrl), effort: draft.effort ?? "" };
    if (entry.provider !== "custom") delete entry.protocol;
    if (isCli) delete entry.noList;
    // 自动绑定只在「这个服务第一次有模型列表」时跑：新服务、换了服务商、以前从没获取过的旧服务。
    // 之后的普通保存不会再替用户把清掉的用途（例如不使用图片生成）选回来。
    const firstList = !original || changed || (original.models === undefined && (entry.models?.length ?? 0) > 0);
    const clear = original ? bindingsToClear(settings, original, entry, Object.keys(pendingBinds) as Purpose[]) : [];
    const boundNow = await upsertProvider(entry, { autoBind: firstList, binds: pendingBinds, clear });
    adoptDraftHealth(entry);
    finish({ saved: { id: entry.id, name, bound: boundNow } });
  };

  const doDelete = async () => {
    if (!original) return;
    await removeProvider(original.id);
    forgetService(original.id);
    finish({ deleted: { id: original.id, name: original.name } });
  };

  /**
   * 行菜单「用于 …」：已保存的服务、草稿和它是同一份配置、模型也在已保存的列表里 → 立刻生效（一次保存）；
   * 否则（新服务、换了服务商 / 地址 / 密钥、草稿里刚加的模型或刚改的能力标记）推迟到「保存」时一起写，
   * 放弃修改就不生效，不会留下指向草稿里才有的模型的绑定。
   */
  const bindFromMenu = (purpose: Purpose, model: string) => {
    if (!draft) return;
    if (original && canBindNow(original, draft, model)) {
      void bindPurpose(purpose, { providerId: draft.id, model });
      setPendingBinds((b) => {
        const next = { ...b };
        delete next[purpose];
        return next;
      });
      setLive(tf("已用于 {p}", { p: t(PURPOSE_LABEL[purpose]) }));
    } else {
      setPendingBinds((b) => ({ ...b, [purpose]: model }));
      setLive(tf("保存后用于 {p}", { p: t(PURPOSE_LABEL[purpose]) }));
    }
  };

  /* ---------------- Esc / 关闭 ---------------- */

  /** 打开内联确认：记下焦点，确认条里的「取消 / 继续编辑」获得焦点 */
  const openConfirm = (kind: "discard" | "delete" | "back") => {
    const active = document.activeElement as HTMLElement | null;
    confirmReturn.current = active && dialogRef.current?.contains(active) && !active.closest(".sai-confirm") ? active : null;
    setConfirm(kind);
    requestAnimationFrame(() => confirmRef.current?.focus());
  };
  /** 收起内联确认：焦点回到打开它之前的位置（删除确认回到「删除服务」） */
  const dismissConfirm = () => {
    const kind = confirm;
    setConfirm(null);
    requestAnimationFrame(() => {
      const back = confirmReturn.current;
      if (kind === "delete" && deleteBtnRef.current) deleteBtnRef.current.focus();
      else if (back && back.isConnected) back.focus();
      else document.getElementById("sai-f-name")?.focus();
    });
  };
  const requestClose = () => {
    if (dirty && confirm !== "discard") {
      openConfirm("discard");
      return;
    }
    finish();
  };
  /** 新服务的「返回选择服务商」：填过东西先问一句，放弃后草稿清空 */
  const goBackToPicker = () => {
    if (dirty && confirm !== "back") {
      openConfirm("back");
      return;
    }
    leaveToPicker();
  };
  const leaveToPicker = () => {
    if (draft) abortDraft(draft.id, { forget: true });
    setConfirm(null);
    setDraft(null);
    resetDraftUi();
    setNotice(null);
    setPickerMode("new");
    setView("picker");
  };
  const escape = () => {
    if (menuFor) {
      const id = menuFor;
      setMenuFor(null);
      document.querySelector<HTMLButtonElement>(`[data-menu-btn="${CSS.escape(id)}"]`)?.focus();
      return;
    }
    if (removeFor) {
      const id = removeFor;
      setRemoveFor(null);
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-menu-btn="${CSS.escape(id)}"]`)?.focus());
      return;
    }
    if (confirm) return dismissConfirm();
    if (view === "picker" && pickerMode === "change") {
      setView("editor");
      requestAnimationFrame(() => document.querySelector<HTMLElement>(".sai-provider-btn")?.focus());
      return;
    }
    requestClose();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== "Escape") return;
    // 自己处理 Esc：浏览器的 cancel 在连按时不可取消，会跳过「放弃修改？」
    e.preventDefault();
    e.stopPropagation();
    escape();
  };
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    downOnBackdrop.current = e.target === dialogRef.current;
  };
  const onPointerUp = (e: PointerEvent<HTMLDialogElement>) => {
    if (downOnBackdrop.current && e.target === dialogRef.current) requestClose();
    downOnBackdrop.current = false;
  };

  /* ---------------- 渲染 ---------------- */

  const title =
    view === "picker" ? (pickerMode === "change" ? t("更换服务商") : t("选择服务商")) : original ? t("编辑模型服务") : t("新增模型服务");
  const subtitle =
    view === "picker"
      ? t("选好后填写密钥，就会自动拉取它的全部模型；找不到的服务可以用「自定义」连接。")
      : draft
        ? [draft.name || (card ? cardName(card) : ""), isCli ? t("本机 CLI") : host].filter(Boolean).join(" · ")
        : "";
  const added = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of settings.providers) {
      const c = cardOf(p).cardId;
      m.set(c, (m.get(c) ?? 0) + 1);
    }
    return m;
  }, [settings.providers]);
  const detected = useMemo(() => new Set((cliList ?? []).map((a) => (a.kind === "claude" ? "claude-cli" : "codex-cli"))), [cliList]);
  const reason = saveReason();
  const usedBy = original ? purposesUsing(settings, original.id) : [];

  const discardConfirm = (onDiscard: () => void, label = t("放弃未保存的修改？")) => (
    <div className="sai-confirm" role="group" aria-label={label}>
      <span>{label}</span>
      <button ref={confirmRef} type="button" className="sai-btn" onClick={dismissConfirm}>
        {t("继续编辑")}
      </button>
      <button type="button" className="sai-btn" data-variant="danger" onClick={onDiscard}>
        {t("放弃")}
      </button>
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      className="sai sai-dlg"
      aria-labelledby="sai-dlg-title"
      aria-describedby="sai-dlg-sub"
      onKeyDown={onKeyDown}
      onCancel={(e) => {
        e.preventDefault();
        escape();
      }}
      onClose={() => {
        // 浏览器自己关掉了（连按 Esc 时 cancel 不可取消）：跟着收起；StrictMode 的那次关闭则重新打开
        if (suppressClose.current) {
          suppressClose.current = false;
          if (dialogRef.current && !dialogRef.current.open && !closedRef.current) dialogRef.current.showModal();
          return;
        }
        finish();
      }}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      <div className="sai-dlg-inner">
        <header className="sai-dlg-head">
          {view === "editor" && !original && (
            <button type="button" className="sai-icon-btn sai-dlg-back" aria-label={t("返回选择服务商")} title={t("返回选择服务商")} onClick={goBackToPicker}>
              <ArrowLeft size={16} strokeWidth={1.9} aria-hidden />
            </button>
          )}
          <div className="sai-dlg-titles">
            <h2 id="sai-dlg-title">{title}</h2>
            <p id="sai-dlg-sub">{subtitle}</p>
          </div>
          <button type="button" className="sai-icon-btn sai-dlg-x" aria-label={t("关闭")} title={t("关闭")} onClick={requestClose}>
            <X size={16} strokeWidth={1.9} aria-hidden />
          </button>
        </header>

        {view === "picker" ? (
          <PresetPicker
            mode={pickerMode}
            currentCardId={draft ? cardOf(draft).cardId : undefined}
            added={added}
            detected={detected}
            legacy={!isV2()}
            onPick={pickCard}
            footer={({ count, searching }) => (
              <footer className="sai-dlg-foot">
                {confirm === "discard" ? (
                  discardConfirm(() => finish())
                ) : (
                  <>
                    <span className="sai-dlg-hint">
                      {searching
                        ? tf("找到 {n} 个 · 按 ↑↓ 选择，Enter 确认", { n: count })
                        : tf("共 {n} 个服务商 · 已添加的服务商也可以再加一份（例如不同的密钥或地区）", { n: PRESET_CARDS.length })}
                    </span>
                    <button
                      type="button"
                      className="sai-btn"
                      onClick={() => {
                        if (pickerMode !== "change") return requestClose();
                        setView("editor");
                        requestAnimationFrame(() => document.querySelector<HTMLElement>(".sai-provider-btn")?.focus());
                      }}
                    >
                      {t("取消")}
                    </button>
                  </>
                )}
              </footer>
            )}
          />
        ) : (
          draft &&
          card &&
          preset && (
            <>
              <div className="sai-dlg-body" ref={bodyRef}>
                {notice?.kind === "changed" && (
                  <p className="sai-inline-note">
                    <TriangleAlert size={13} strokeWidth={2} aria-hidden />
                    {t("已更换服务商：密钥和模型列表已清空，保存前原配置不变。")}
                  </p>
                )}
                <section className="sai-dlg-group" aria-labelledby="sai-conn-title">
                  <h3 id="sai-conn-title" className="sai-dlg-group-title">
                    {t("连接")}
                    <span className="sai-faint">{isCli ? t("用 CLI 自己的登录，不需要密钥") : t("密钥只保存在本机")}</span>
                  </h3>
                  <div className="sai-form">
                    <div className="sai-field">
                      <span className="sai-label" id="sai-l-provider">
                        {t("服务商")}
                      </span>
                      <button type="button" className="sai-provider-btn" aria-describedby="sai-l-provider" onClick={() => (setPickerMode("change"), setView("picker"))}>
                        <ProviderMark card={card} size={24} />
                        <span className="sai-provider-name">{cardName(card)}</span>
                        <span className="sai-provider-cap">{t(card.caption)}</span>
                        <span className="sai-provider-change">
                          {t("更换")}
                          <ChevronRight size={14} strokeWidth={1.9} aria-hidden />
                        </span>
                      </button>
                    </div>
                    <div className="sai-field">
                      <label className="sai-label" htmlFor="sai-f-name">
                        {t("名称")}
                      </label>
                      <input
                        id="sai-f-name"
                        ref={nameRef}
                        className="sai-input"
                        value={draft.name}
                        maxLength={80}
                        required
                        aria-invalid={!draft.name.trim() || undefined}
                        onChange={(e) => patch({ name: e.target.value })}
                        placeholder={cardName(card)}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </div>

                    {isCli ? (
                      <CliFields
                        draft={draft}
                        cli={cliList}
                        onPatch={patch}
                        onPath={(path) => {
                          const next = { ...draft, baseUrl: path };
                          if (path !== draft.baseUrl) setDraft(next);
                          // 路径换了：这是另一个 CLI，重新问它的模型
                          if (path.trim() && signatureOf(next) !== reqSig.current) void fetchDraft(next, { silent: true });
                        }}
                        onRedetect={() => void detectCliOnce(true).then(setCliList)}
                        test={test}
                        boundModels={[...bound.keys()]}
                      />
                    ) : (
                      <>
                        {preset.regions && (
                          <div className="sai-field">
                            <label className="sai-label" htmlFor="sai-f-region">
                              {t("地区")}
                            </label>
                            <select
                              id="sai-f-region"
                              className="sai-select"
                              value={regionOf(draft)?.id ?? ""}
                              onChange={(e) => {
                                const r = preset.regions!.find((x) => x.id === e.target.value);
                                if (!r) return;
                                const next = { ...draft, baseUrl: r.baseUrl, noList: undefined };
                                setDraft(next);
                                maybeFetch(next);
                              }}
                            >
                              {!regionOf(draft) && <option value="">{t("自定义地址")}</option>}
                              {preset.regions.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {t(r.name)}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        {draft.provider === "custom" && (
                          <ProtocolField
                            value={draft.protocol === "anthropic" ? "anthropic" : "openai-compatible"}
                            legacy={!isV2()}
                            onChange={(v) => {
                              const next = { ...draft, protocol: v === "anthropic" ? ("anthropic" as const) : undefined, noList: undefined };
                              setDraft(next);
                              maybeFetch(next);
                            }}
                          />
                        )}
                        <div className="sai-field">
                          <label className="sai-label" htmlFor="sai-f-url">
                            {t("API 地址")}
                          </label>
                          <div className="sai-control">
                            <input
                              id="sai-f-url"
                              className="sai-input sai-mono"
                              value={draft.baseUrl}
                              aria-invalid={(!!draft.baseUrl.trim() && !isHttpUrl(cleanBase(draft.baseUrl))) || undefined}
                              aria-describedby="sai-f-url-hint"
                              onChange={(e) => {
                                patch({ baseUrl: e.target.value });
                                // 「已改为 …/v1」「改用 …/v1」说的是之前的地址：地址一改就收起来
                                if (notice && notice.kind !== "changed") setNotice(null);
                                if (held) setHeld(null);
                              }}
                              onBlur={(e) => {
                                const cleaned = cleanBase(e.target.value);
                                const next = { ...draft, baseUrl: cleaned };
                                if (cleaned !== draft.baseUrl) setDraft(next);
                                // 正要去填密钥：等密钥框失焦再获取，省掉一次必然 401 的请求
                                if (!next.apiKey.trim() && e.relatedTarget === keyRef.current) return;
                                maybeFetch(next);
                              }}
                              placeholder={preset.baseUrl || "https://…/v1"}
                              spellCheck={false}
                              autoComplete="off"
                            />
                            <UrlHints
                              draft={draft}
                              notice={notice}
                              held={held}
                              onRestore={() => {
                                const next = { ...draft, baseUrl: preset.baseUrl, noList: undefined };
                                setDraft(next);
                                maybeFetch(next);
                              }}
                              onUseV1={(b) => {
                                const next = { ...draft, baseUrl: b };
                                setDraft(next);
                                setNotice(null);
                                maybeFetch(next);
                              }}
                            />
                          </div>
                        </div>
                        <div className="sai-field">
                          <label className="sai-label" htmlFor="sai-f-key">
                            {t("API 密钥")}
                          </label>
                          <div className="sai-control">
                            <span className="sai-key" data-invalid={authBad ? "" : undefined}>
                              <input
                                id="sai-f-key"
                                ref={keyRef}
                                className="sai-mono"
                                type={showKey ? "text" : "password"}
                                value={draft.apiKey}
                                aria-invalid={authBad || undefined}
                                aria-describedby="sai-f-key-hint"
                                onChange={(e) => patch({ apiKey: e.target.value })}
                                onBlur={() => maybeFetch(draftRef.current!)}
                                placeholder={preset.keyOptional ? t("可以不填") : "sk-…"}
                                spellCheck={false}
                                autoComplete="off"
                              />
                              {original && draft.apiKey && draft.apiKey === original.apiKey && (
                                <span className="sai-saved-tag">
                                  <Check size={12} strokeWidth={2.2} aria-hidden />
                                  {t("已保存")}
                                </span>
                              )}
                              <button
                                type="button"
                                className="sai-icon-btn"
                                aria-pressed={showKey}
                                aria-label={showKey ? t("隐藏密钥") : t("显示密钥")}
                                title={showKey ? t("隐藏密钥") : t("显示密钥")}
                                onClick={() => setShowKey((v) => !v)}
                              >
                                {showKey ? <EyeOff size={15} strokeWidth={1.8} aria-hidden /> : <Eye size={15} strokeWidth={1.8} aria-hidden />}
                              </button>
                            </span>
                            <span className="sai-hint" id="sai-f-key-hint">
                              {authBad && (
                                <span className="sai-hint-danger">
                                  <CircleX size={13} strokeWidth={2} aria-hidden />
                                  {tf("{name} 拒绝了这个密钥：检查是否复制完整，或到控制台重新生成后粘贴进来", { name: draft.name.trim() || cardName(card) })}
                                </span>
                              )}
                              {keysUrl && (
                                <button type="button" className="sai-link" onClick={() => openExternal(keysUrl)}>
                                  {t("获取 API 密钥")}
                                  <ExternalLink size={12} strokeWidth={1.9} aria-hidden />
                                </button>
                              )}
                              {preset.local && <span>{t("本机服务没开鉴权时可以不填")}</span>}
                            </span>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </section>

                <ModelsGroup
                  draft={draft}
                  host={host}
                  isCli={isCli}
                  imagesOk={protocolOf(draft) === "openai" || protocolOf(draft) === "openai-compatible"}
                  listState={listState}
                  listError={listError}
                  keysUrl={keysUrl}
                  local={!!preset.local}
                  keyMissing={keyMissing}
                  canFetchNow={canFetch(draft)}
                  bound={bound}
                  rowTests={rowTests}
                  menuFor={menuFor}
                  setMenuFor={setMenuFor}
                  removeFor={removeFor}
                  setRemoveFor={setRemoveFor}
                  manualRef={manualRef}
                  noListRef={noListRef}
                  onRefetch={() => {
                    const next = { ...draft, baseUrl: isCli ? draft.baseUrl.trim() : cleanBase(draft.baseUrl), noList: undefined };
                    setDraft(next);
                    void fetchDraft(next, { force: true });
                  }}
                  onCancelFetch={() => {
                    cancelList(draft.id);
                    setLive(t("已取消"));
                  }}
                  onAddManual={(id) => {
                    patch({ models: withManualModel(draft.models, id) });
                    setLive(tf("已添加 {id}", { id }));
                  }}
                  onRemove={(id) => {
                    patch({ models: (draft.models ?? []).filter((m) => m.id !== id) });
                    setLive(tf("已移除 {id}", { id }));
                  }}
                  onOverride={(id, vision) =>
                    patch({
                      models: (draft.models ?? []).map((m) => {
                        if (m.id !== id) return m;
                        const next = { ...m };
                        if (vision === undefined) delete next.override;
                        else next.override = { vision };
                        return next;
                      }),
                    })
                  }
                  onBind={bindFromMenu}
                  onTestRow={(id) => void runTest(id, true)}
                />
              </div>

              <TestStrip
                test={test}
                detailsOpen={detailsOpen}
                onToggleDetails={() => setDetailsOpen((v) => !v)}
                onCancel={() => test.state === "testing" && test.controller.abort()}
              />

              <footer className="sai-dlg-foot">
                {confirm === "discard" ? (
                  discardConfirm(() => finish())
                ) : confirm === "back" ? (
                  discardConfirm(leaveToPicker, t("放弃填写的内容，重新选择服务商？"))
                ) : confirm === "delete" && original ? (
                  <div className="sai-confirm" role="group" aria-label={t("删除服务")}>
                    <span>
                      {usedBy.length
                        ? tf("删除「{name}」？{uses} 正在用它，删除后这些功能需要重新选择模型。", {
                            name: original.name,
                            uses: usedBy.map((p) => t(PURPOSE_LABEL[p])).join("、"),
                          })
                        : tf("删除「{name}」？", { name: original.name })}
                    </span>
                    <button ref={confirmRef} type="button" className="sai-btn" onClick={dismissConfirm}>
                      {t("取消")}
                    </button>
                    <button type="button" className="sai-btn" data-variant="danger" onClick={() => void doDelete()}>
                      {t("删除")}
                    </button>
                  </div>
                ) : (
                  <>
                    {original && (
                      <button ref={deleteBtnRef} type="button" className="sai-link sai-link-danger" onClick={() => openConfirm("delete")}>
                        <Trash2 size={14} strokeWidth={1.9} aria-hidden />
                        {t("删除服务")}
                      </button>
                    )}
                    <span className="sai-dlg-hint" id="sai-save-hint">
                      {reason ?? (isCli ? t("检测只运行 --version，不会调用模型") : t("测试会发送一次很短的请求，可能产生少量费用；拉取模型列表不产生费用"))}
                    </span>
                    {isCli ? (
                      <button type="button" className="sai-btn" onClick={() => void runCliCheck()} disabled={!draft.baseUrl.trim() || test.state === "cli-testing"}>
                        {t("检测")}
                      </button>
                    ) : (
                      (() => {
                        const target = testTarget();
                        return (
                          <button
                            type="button"
                            className="sai-btn"
                            onClick={() => void runTest(target)}
                            disabled={!target || test.state === "testing" || !isHttpUrl(base)}
                            title={target ? tf("用 {model} 测试", { model: target }) : t("先拉取或手动添加一个模型")}
                          >
                            {t("测试连接")}
                          </button>
                        );
                      })()
                    )}
                    <button
                      type="button"
                      className="sai-btn"
                      data-variant="primary"
                      onClick={() => void save()}
                      disabled={!!reason}
                      title={reason ?? undefined}
                      aria-describedby="sai-save-hint"
                    >
                      <Check size={14} strokeWidth={2.2} aria-hidden />
                      {t("保存")}
                    </button>
                  </>
                )}
              </footer>
            </>
          )
        )}
        <div className="sai-sr" role="status" aria-live="polite">
          {live}
        </div>
      </div>
    </dialog>
  );
}

/* ---------------- 子组件 ---------------- */

function ProtocolField({ value, legacy, onChange }: { value: "openai-compatible" | "anthropic"; legacy: boolean; onChange: (v: "openai-compatible" | "anthropic") => void }) {
  // 旧版主进程存不下 protocol：「Anthropic 兼容」整个不可选（已经选上的也保存不了，保存按钮会说明原因）
  const opts: { v: "openai-compatible" | "anthropic"; label: string; disabled?: boolean }[] = [
    { v: "openai-compatible", label: "OpenAI 兼容" },
    { v: "anthropic", label: "Anthropic 兼容", disabled: legacy },
  ];
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    // React 合成事件的 currentTarget 在回调结束后就清空了：先存下来，下一帧再移动焦点
    const group = e.currentTarget;
    const enabled = opts.filter((o) => !o.disabled);
    const i = enabled.findIndex((o) => o.v === value);
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
    const next = enabled[(i + d + enabled.length) % enabled.length];
    if (next && next.v !== value) {
      onChange(next.v);
      requestAnimationFrame(() => group.querySelector<HTMLElement>(`[data-v="${next.v}"]`)?.focus());
    }
  };
  return (
    <div className="sai-field">
      <span className="sai-label" id="sai-l-protocol">
        {t("接口类型")}
      </span>
      <div className="sai-control">
        <div className="sai-seg sai-seg-lg" role="radiogroup" aria-labelledby="sai-l-protocol" onKeyDown={onKey}>
          {opts.map((o) => (
            <button
              key={o.v}
              type="button"
              role="radio"
              data-v={o.v}
              aria-checked={value === o.v}
              tabIndex={value === o.v ? 0 : -1}
              disabled={o.disabled}
              onClick={() => value !== o.v && onChange(o.v)}
            >
              {t(o.label)}
            </button>
          ))}
        </div>
        {legacy && <span className="sai-hint">{t("重启 ScreenMemo 后才能保存「Anthropic 兼容」这个选项")}</span>}
      </div>
    </div>
  );
}

function UrlHints({
  draft,
  notice,
  held,
  onRestore,
  onUseV1,
}: {
  draft: ProviderEntry;
  notice: { kind: "v1fixed" | "needsV1"; base: string } | { kind: "changed" } | null;
  held: "plainHttp" | "hostChanged" | null;
  onRestore: () => void;
  onUseV1: (base: string) => void;
}) {
  const preset = presetOf(draft.provider);
  const hints = endpointHints(draft);
  const cleaned = cleanBase(draft.baseUrl);
  const host = hostOf(apiBase(draft));
  const plainHttp = /^http:\/\//i.test(apiBase(draft)) && !!host && !isPrivateHost(host);
  const canRestore = !preset.regions && !!preset.baseUrl && draft.provider !== "custom" && cleaned !== cleanBase(preset.baseUrl);
  const invalid = !!draft.baseUrl.trim() && !isHttpUrl(cleaned);
  return (
    <span className="sai-hint sai-hint-col" id="sai-f-url-hint">
      {invalid ? (
        <span className="sai-hint-danger">
          <CircleX size={13} strokeWidth={2} aria-hidden />
          {t("请输入以 http:// 或 https:// 开头的地址")}
        </span>
      ) : (
        hints && (
          <span className="sai-endpoints">
            <span className="sai-faint">{t("实际请求")}</span>
            <span className="sai-mono" title={hints.chat.url}>
              {hints.chat.method} {hints.chat.short}
            </span>
            <span className="sai-mono" title={hints.list.url}>
              {hints.list.method} {hints.list.short}
            </span>
          </span>
        )
      )}
      {canRestore && (
        <button type="button" className="sai-link" onClick={onRestore}>
          <RefreshCw size={12} strokeWidth={1.9} aria-hidden />
          {t("恢复默认地址")}
        </button>
      )}
      {notice?.kind === "v1fixed" && !invalid && (
        <span className="sai-hint-ok">
          <CircleCheck size={13} strokeWidth={2} aria-hidden />
          {tf("已改为 {url}：列表和对话接口都在 /v1 下", { url: notice.base })}
        </span>
      )}
      {notice?.kind === "needsV1" && !invalid && (
        <span className="sai-hint-warn">
          <TriangleAlert size={13} strokeWidth={2} aria-hidden />
          {t("这个地址下没有接口，加上 /v1 才能用")}
          <button type="button" className="sai-link" onClick={() => onUseV1(notice.base)}>
            {tf("改用 {url}", { url: notice.base })}
          </button>
        </span>
      )}
      {plainHttp && (
        <span className="sai-hint-warn">
          <TriangleAlert size={13} strokeWidth={2} aria-hidden />
          {t("明文 HTTP 会让密钥和截图内容不加密传输")}
          {held === "plainHttp" && ` · ${t("已暂停自动拉取，确认地址无误后点「拉取模型」")}`}
        </span>
      )}
      {held === "hostChanged" && (
        <span className="sai-hint-warn">
          <TriangleAlert size={13} strokeWidth={2} aria-hidden />
          {tf("地址换到了 {host}：没有自动把已保存的密钥发过去，确认无误后点「拉取模型」", { host })}
        </span>
      )}
    </span>
  );
}

function CliFields({
  draft,
  cli,
  onPatch,
  onPath,
  onRedetect,
  test,
  boundModels,
}: {
  draft: ProviderEntry;
  cli: CliAgentInfo[] | null;
  onPatch: (p: Partial<ProviderEntry>) => void;
  /** 路径定下来了（失焦 / 点了检测到的路径）：问这个 CLI 要模型 */
  onPath: (path: string) => void;
  onRedetect: () => void;
  test: TestState;
  /** 被用途用着的模型（"" = 跟随 CLI 配置） */
  boundModels: string[];
}) {
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const kind = presetOf(draft.provider).cliKind;
  const found = (cli ?? []).filter((a) => a.kind === kind);
  const meta = cliMetaOf(draft);
  const current = draft.effort?.trim() ?? "";
  const choices = effortChoices(meta, current);
  const declared = effortChoices(meta);
  // 用着的模型不支持选的档位：说清楚运行时会改用哪一档
  const mismatches = [...new Set(boundModels)]
    .map((id) => effortMismatch(meta, id, current))
    .filter((m): m is NonNullable<typeof m> => !!m)
    .filter((m, i, all) => all.findIndex((x) => x.model === m.model) === i);
  const optionText = (v: string) => {
    const label = effortValueLabel(v);
    const tag = label === v ? v : `${label} · ${v}`;
    return current === v && !declared.includes(v) ? tf("{e}（CLI 没有报告这一档）", { e: tag }) : tag;
  };
  return (
    <>
      <div className="sai-field">
        <label className="sai-label" htmlFor="sai-f-exe">
          {t("可执行文件")}
        </label>
        <div className="sai-control">
          <input
            id="sai-f-exe"
            className="sai-input sai-mono"
            value={draft.baseUrl}
            onChange={(e) => onPatch({ baseUrl: e.target.value })}
            onBlur={(e) => onPath(e.target.value.trim())}
            placeholder={kind === "claude" ? "C:\\Users\\…\\npm\\claude.cmd" : "C:\\Users\\…\\npm\\codex.cmd"}
            spellCheck={false}
            autoComplete="off"
          />
          <span className="sai-hint">
            {cli == null ? (
              <span>
                <Spinner size={12} /> {t("正在检测本机 CLI…")}
              </span>
            ) : found.length ? (
              found.map((a) => (
                <button key={a.path} type="button" className="sai-link sai-link-muted" onClick={() => onPath(a.path)}>
                  {tf("使用 {path} · {v}", { path: shortPath(a.path), v: versionOnly(a.version) ?? "" })}
                </button>
              ))
            ) : (
              <span>{t("没有检测到，可以手动填写可执行文件路径")}</span>
            )}
            <button type="button" className="sai-link" onClick={onRedetect}>
              {t("重新检测")}
            </button>
            {test.state === "cli" && (
              <span className={test.ok ? "sai-hint-ok" : "sai-hint-danger"}>
                {test.ok ? <CircleCheck size={13} strokeWidth={2} aria-hidden /> : <CircleX size={13} strokeWidth={2} aria-hidden />}
                {test.text}
              </span>
            )}
          </span>
        </div>
      </div>
      <div className="sai-field">
        <label className="sai-label" htmlFor="sai-f-effort">
          {t("推理档位")}
        </label>
        <div className="sai-control">
          <select id="sai-f-effort" className="sai-select" value={current} onChange={(e) => onPatch({ effort: e.target.value })} aria-describedby="sai-f-effort-hint">
            <option value="">{effortLabel("", draft)}</option>
            {choices.map((v) => (
              <option key={v} value={v}>
                {optionText(v)}
              </option>
            ))}
          </select>
          <span className="sai-hint" id="sai-f-effort-hint">
            {declared.length
              ? tf("可选的档位是 {cli} 自己报告的；档位越高回答越慢、越仔细", { cli: cliBrand(draft) })
              : tf("拉取模型后才知道 {cli} 支持哪些档位；不选就用 {cli} 自己的配置", { cli: cliBrand(draft) })}
            {mismatches.map((m) => (
              <span key={m.model} className="sai-hint-warn">
                <TriangleAlert size={13} strokeWidth={2} aria-hidden />
                {tf("{model} 不支持「{e}」，用它时会改用 {d}", {
                  model: m.model,
                  e: effortValueLabel(m.effort),
                  d: m.fallback ? effortValueLabel(m.fallback) : t("CLI 的默认档位"),
                })}
              </span>
            ))}
          </span>
        </div>
      </div>
    </>
  );
}

/** 测试结果的一句话（测试条和播报区共用） */
function testSummary(r: TestResult): string {
  if (!r.ok) return tf("连接失败：{reason}", { reason: errorText(r.error) });
  const text = r.text.replace(/\s+/g, " ").slice(0, 40);
  return text
    ? tf("连接成功：{model} 回复「{text}」，用时 {s}", { model: r.model, text, s: secondsLabel(r.ms) })
    : tf("连接成功：{model} 已响应（没有输出文字），用时 {s}", { model: r.model, s: secondsLabel(r.ms) });
}

/** 测试条：只负责显示；结果由对话框唯一的播报区念出来（这里不再挂 role=status，免得随内容一起挂载而漏读） */
function TestStrip({ test, detailsOpen, onToggleDetails, onCancel }: { test: TestState; detailsOpen: boolean; onToggleDetails: () => void; onCancel: () => void }) {
  if (test.state === "idle") return null;
  let body;
  if (test.state === "testing") {
    body = (
      <div className="sai-pill" data-tone="neutral">
        <Spinner size={13} />
        <span>{tf("正在用 {model} 测试…", { model: test.model })}</span>
        <button type="button" className="sai-link" onClick={onCancel}>
          {t("取消")}
        </button>
      </div>
    );
  } else if (test.state === "cli-testing") {
    body = (
      <div className="sai-pill" data-tone="neutral">
        <Spinner size={13} />
        <span>{t("正在检测 --version…")}</span>
      </div>
    );
  } else if (test.state === "cli") {
    body = (
      <div className="sai-pill" data-tone={test.ok ? "ok" : "danger"}>
        {test.ok ? <CircleCheck size={14} strokeWidth={2} aria-hidden /> : <CircleX size={14} strokeWidth={2} aria-hidden />}
        <span>{test.text}</span>
      </div>
    );
  } else {
    const r = test.result;
    if (r.ok) {
      body = (
        <div className="sai-pill" data-tone="ok">
          <CircleCheck size={14} strokeWidth={2} aria-hidden />
          <span>{testSummary(r)}</span>
          <span className="sai-pill-meta">{t("使用当前填写的配置")}</span>
        </div>
      );
    } else {
      body = (
        <div className="sai-pill" data-tone="danger">
          <CircleX size={14} strokeWidth={2} aria-hidden />
          <span>{testSummary(r)}</span>
          {(r.error.upstream || r.error.url) && (
            <button type="button" className="sai-link" aria-expanded={detailsOpen} onClick={onToggleDetails}>
              {t("详情")}
            </button>
          )}
          {detailsOpen && (
            <span className="sai-pill-details">
              {r.error.upstream && <blockquote className="sai-quote sai-mono">{r.error.upstream}</blockquote>}
              <span className="sai-notice-meta">{errorMeta(r.error)}</span>
            </span>
          )}
        </div>
      );
    }
  }
  return <div className="sai-dlg-strip">{body}</div>;
}

