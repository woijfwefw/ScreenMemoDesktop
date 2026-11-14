/**
 * 设置 → AI 的主体（也嵌在 AI 页的首次设置里）：用途模型 → 模型服务 → 服务编辑框。
 *
 * - 第一次显示时后台刷新超过 10 分钟的服务列表（每次会话一次），不在启动时请求。
 * - 「去修复」：从别处（AI 页、选择器）发来的编辑请求在这里接住，打开对应服务并聚焦密钥。
 * - 编辑框关闭后焦点回到打开它的元素；保存 / 删除后服务行闪一下，组标题旁说一声「已保存 …」。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t, tf, useT } from "../../i18n";
import { catalogRevision, loadModelsDevCatalog, subscribeCatalog } from "../../ai/catalog";
import { refreshStale } from "../../ai/modelStore";
import { PRESET_CARDS } from "../../ai/presets";
import { retrySave, takeEditRequest, upsertProvider, useAiMeta, useAiSettings } from "../../ai/settingsStore";
import type { CliAgentInfo } from "../../ai/cliModel";
import { PurposeGroup } from "./PurposeGroup";
import { ServiceGroup } from "./ServiceGroup";
import { ServiceDialog, type DialogRequest, type DialogResult } from "./ServiceDialog";
import { PURPOSE_LABEL, newServiceId, useCliAgents } from "./util";
import "../settings.css";
import "./ai-settings.css";

let backgroundDone = false;

const PURPOSE_ROW: Record<string, string> = { chat: "set-row-aiChatModel", segments: "set-row-aiSegModel", images: "set-row-aiImageModel" };

/** 存储层给的错误是中文「保存失败：…」「读取失败：…」：按界面语言换掉前缀 */
function saveErrorText(raw: string): string {
  for (const prefix of ["保存失败：", "读取失败："]) {
    if (raw.startsWith(prefix)) return tf(`${prefix}{msg}`, { msg: t(raw.slice(prefix.length)) });
  }
  return raw;
}

function flash(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("set-flash");
  void el.offsetWidth;
  el.classList.add("set-flash");
  window.setTimeout(() => el.classList.remove("set-flash"), 1400);
}

export function AiServicesSection({ mode }: { mode: "settings" | "setup" }) {
  useT();
  const settings = useAiSettings();
  const meta = useAiMeta();
  useSyncExternalStore(subscribeCatalog, catalogRevision);
  const cli = useCliAgents();
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const statusTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    void loadModelsDevCatalog();
  }, []);
  // 第一次显示：后台刷新过期的列表（整个会话一次）
  useEffect(() => {
    if (!settings || backgroundDone) return;
    backgroundDone = true;
    refreshStale(settings.providers);
  }, [settings]);

  const say = (text: string) => {
    setStatus(text);
    window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => setStatus(null), 4000);
  };
  useEffect(() => () => window.clearTimeout(statusTimer.current), []);

  const open = useCallback((req: DialogRequest, opener: HTMLElement | null) => {
    openerRef.current = opener ?? (document.activeElement as HTMLElement | null);
    setDialog(req);
  }, []);

  // 「去修复」：别处发来的编辑请求
  useEffect(() => {
    if (!meta.editRequest || !settings) return;
    const r = takeEditRequest();
    if (!r || !settings.providers.some((p) => p.id === r.id)) return;
    const row = document.getElementById(`sai-svc-${r.id}`);
    row?.scrollIntoView({ block: "center" });
    open({ mode: "edit", id: r.id, focus: r.focus }, row);
  }, [meta.editRequest, settings, open]);

  // 关闭后的焦点去向：等对话框真正卸载（模态 <dialog> 关掉、背景不再 inert）、新服务行也渲染出来之后再移，
  // 否则第一次从「连接第一个模型服务」保存时，原来的按钮已经随首次引导一起消失，焦点会掉到 <body>
  const [closed, setClosed] = useState<{ result?: DialogResult; opener: HTMLElement | null; n: number } | null>(null);
  useEffect(() => {
    if (!closed || dialog) return;
    const { result, opener } = closed;
    let tries = 0;
    let raf = 0;
    const settle = () => {
      if (result?.saved) {
        const row = document.getElementById(`sai-svc-${result.saved.id}`);
        if (!row && tries++ < 10) {
          raf = requestAnimationFrame(settle);
          return;
        }
        (row ?? (opener && document.contains(opener) ? opener : document.querySelector<HTMLElement>("#set-b-ai-services .sai-add")))?.focus({ preventScroll: false });
        flash(`sai-svc-${result.saved.id}`);
        for (const p of result.saved.bound) flash(PURPOSE_ROW[p]);
      } else if (result?.deleted) {
        (document.querySelector<HTMLElement>("#set-b-ai-services .sai-add") ?? document.querySelector<HTMLElement>("#set-b-ai-services button"))?.focus();
      } else if (opener && document.contains(opener)) {
        opener.focus();
      }
    };
    raf = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(raf);
  }, [closed, dialog]);

  const onClose = (result?: DialogResult) => {
    setDialog(null);
    setClosed((c) => ({ result, opener: openerRef.current, n: (c?.n ?? 0) + 1 }));
    if (result?.saved) {
      say(
        result.saved.bound.length
          ? tf("已保存 {name}，并为 {uses} 选好了模型", { name: result.saved.name, uses: result.saved.bound.map((p) => t(PURPOSE_LABEL[p])).join("、") })
          : tf("已保存 {name}", { name: result.saved.name }),
      );
    } else if (result?.deleted) {
      say(tf("已删除 {name}", { name: result.deleted.name }));
    }
  };

  const addCli = async (info: CliAgentInfo) => {
    const card = PRESET_CARDS.find((c) => c.preset.cliKind === info.kind);
    if (!card) return;
    const id = newServiceId();
    const bound = await upsertProvider({ id, name: card.name, provider: card.preset.id, apiKey: "", baseUrl: info.path, effort: "" }, { autoBind: true });
    requestAnimationFrame(() => {
      flash(`sai-svc-${id}`);
      for (const p of bound) flash(PURPOSE_ROW[p]);
      document.getElementById(`sai-svc-${id}`)?.focus();
    });
    say(tf("已添加 {name}", { name: card.name }));
  };

  const scrollToServices = () => {
    const el = document.getElementById("set-b-ai-services");
    el?.scrollIntoView({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    flash("set-b-ai-services");
  };

  return (
    <div className="sai" data-mode={mode}>
      {meta.saveError && (
        <p className="sai-save-error" role="alert">
          <span>{saveErrorText(meta.saveError)}</span>
          <button type="button" className="sai-link" onClick={() => void retrySave()}>
            {t("重试")}
          </button>
        </p>
      )}
      {settings && (
        <PurposeGroup
          settings={settings}
          onFix={(id) => {
            const row = document.getElementById(`sai-svc-${id}`);
            open({ mode: "edit", id, focus: "key" }, row ?? (document.activeElement as HTMLElement | null));
          }}
          onManage={scrollToServices}
        />
      )}
      <ServiceGroup
        settings={settings}
        loading={!settings}
        cli={cli}
        status={status}
        onOpen={(id, opener) => open({ mode: "edit", id }, opener)}
        onAdd={(opener) => open({ mode: "new" }, opener)}
        onAddCard={(cardId, opener) => open({ mode: "new", cardId }, opener)}
        onAddCli={(info) => void addCli(info)}
      />
      {dialog && settings && <ServiceDialog key={dialog.mode === "edit" ? dialog.id : "new"} request={dialog} settings={settings} cli={cli} onClose={onClose} />}
    </div>
  );
}
