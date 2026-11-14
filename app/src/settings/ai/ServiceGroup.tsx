/**
 * 模型服务：一行一个服务（点开编辑），行上写着它被哪些用途用着、健康状态、模型数量。
 * 一个服务都没有时显示首次引导：本机检测到的 CLI 一键添加 + 六个常用服务商。
 */
import { useSyncExternalStore } from "react";
import { ChevronRight, CircleAlert, Plus } from "lucide-react";
import { t, tf, useT } from "../../i18n";
import { Group } from "../parts";
import { Button } from "../../ui/Button";
import { AiAssistantIcon } from "../../shell/AiIcon";
import { POPULAR_CARD_IDS, PRESET_CARDS, cardOf, presetOf, regionOf } from "../../ai/presets";
import { hostOf } from "../../ai/endpoint";
import { purposesUsing } from "../../ai/choices";
import { getListState, healthOf, useModelStoreVersion } from "../../ai/modelStore";
import { protocolOf, type AiSettings, type ProviderEntry } from "../../ai/provider";
import { isV2 } from "../../ai/settingsStore";
import type { CliAgentInfo } from "../../ai/cliModel";
import { cliMetaRevision, subscribeCliMeta } from "../../ai/cliInfo";
import { ProviderMark } from "./ProviderMark";
import { Badge, PurposeBadge, cardName, cliVersionFor, effortLabel, fmtDate, healthText, shortPath, versionOnly } from "./util";
import { healthLabel } from "../../ai/providerErrors";

const WEEK = 7 * 24 * 3600 * 1000;

export function ServiceGroup({
  settings,
  loading,
  cli,
  status,
  onOpen,
  onAdd,
  onAddCard,
  onAddCli,
}: {
  settings: AiSettings | null;
  loading: boolean;
  cli: CliAgentInfo[] | null;
  status: string | null;
  onOpen: (id: string, opener: HTMLElement) => void;
  onAdd: (opener: HTMLElement) => void;
  onAddCard: (cardId: string, opener: HTMLElement) => void;
  onAddCli: (info: CliAgentInfo) => void;
}) {
  useT();
  useModelStoreVersion();
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const providers = settings?.providers ?? [];
  const empty = !loading && providers.length === 0;
  const foot = (
    <>
      {t("密钥只保存在本机；截图和对话只会发给上面为各功能选择的服务。")}
      {settings && !isV2() && (
        <>
          <br />
          <span className="sai-legacy-note">{t("重启 ScreenMemo 后，拉取到的模型列表才会保存")}</span>
        </>
      )}
    </>
  );
  return (
    <Group
      id="set-b-ai-services"
      className="sai-services"
      label={
        <>
          {t("模型服务")}
          {providers.length > 0 && <span className="sai-count">{providers.length}</span>}
        </>
      }
      aside={
        <span className="sai-group-aside">
          {/* 播报区一直挂着、只换文字：随文字一起挂载的 role=status 常常不被读出来 */}
          <span className="sai-status-note" role="status" data-empty={status ? undefined : ""}>
            {status ?? ""}
          </span>
          {!empty && !loading && (
            <button type="button" className="sai-add" onClick={(e) => onAdd(e.currentTarget)}>
              <Plus size={14} strokeWidth={2} aria-hidden />
              {t("新增服务")}
            </button>
          )}
        </span>
      }
      foot={foot}
    >
      {loading ? (
        <>
          <ServiceSkeleton />
          <ServiceSkeleton />
        </>
      ) : empty ? (
        <FirstRun cli={cli} onAdd={onAdd} onAddCard={onAddCard} onAddCli={onAddCli} />
      ) : (
        providers.map((p) => <ServiceRow key={p.id} entry={p} settings={settings!} cli={cli} onOpen={onOpen} />)
      )}
    </Group>
  );
}

export function ServiceSkeleton() {
  return (
    <div className="sai-svc sai-svc-skel" aria-hidden>
      <span className="sai-skel" style={{ width: 28, height: 28 }} />
      <span className="sai-svc-main">
        <span className="sai-skel" style={{ width: 120, height: 12 }} />
        <span className="sai-skel" style={{ width: 220, height: 10, marginTop: 8 }} />
      </span>
    </div>
  );
}

function ServiceRow({
  entry,
  settings,
  cli,
  onOpen,
}: {
  entry: ProviderEntry;
  settings: AiSettings;
  cli: CliAgentInfo[] | null;
  onOpen: (id: string, opener: HTMLElement) => void;
}) {
  const isCli = protocolOf(entry) === "cli";
  const card = cardOf(entry);
  const purposes = purposesUsing(settings, entry.id);
  const health = healthOf(entry);
  const list = getListState(entry.id);
  const bad = health && !health.ok && health.kind && health.kind !== "noList" ? health : null;
  // CLI 和 API 一样：数的是从上游拉到（加手动添加）的模型；没拉过就是 undefined
  const count = entry.models?.length;
  const subId = `sai-svc-sub-${entry.id}`;

  const sub: string[] = [];
  if (isCli) {
    sub.push(t("本机 CLI"));
    const v = cliVersionFor(entry.baseUrl, cli);
    if (v) sub.push(v);
    sub.push(tf("推理档位 {e}", { e: effortLabel(entry.effort, entry) }));
  } else {
    const region = regionOf(entry);
    sub.push(region ? `${cardName(card)} · ${t(region.name)}` : t(card.caption));
    const host = hostOf(entry.baseUrl || presetOf(entry.provider).baseUrl);
    if (host) sub.push(host);
    if (entry.modelsAt && (bad || Date.now() - entry.modelsAt > WEEK)) sub.push(tf("上次拉取 {d}", { d: fmtDate(entry.modelsAt) }));
  }

  const healthBadge = (() => {
    if (bad) {
      const label = t(healthLabel({ kind: bad.kind!, local: bad.local }));
      // CLI 列表拉不到不影响对话照常跑：黄色
      const warn = bad.kind === "needsV1" || (bad.kind === "refused" && bad.local) || bad.kind === "rateLimit" || bad.kind === "cli";
      return (
        <Badge tone={warn ? "warn" : "danger"} icon={warn ? undefined : CircleAlert} title={healthText(bad)}>
          {label}
        </Badge>
      );
    }
    if (entry.noList) return <Badge>{t("无模型列表")}</Badge>;
    if (entry.models === undefined && list?.status !== "loading") return <Badge>{t("未拉取模型")}</Badge>;
    return null;
  })();

  return (
    <button
      type="button"
      className="sai-svc"
      id={`sai-svc-${entry.id}`}
      aria-describedby={subId}
      onClick={(e) => onOpen(entry.id, e.currentTarget)}
    >
      <ProviderMark card={card} size={28} />
      <span className="sai-svc-main">
        <span className="sai-svc-l1">
          <span className="sai-svc-name">{entry.name || cardName(card)}</span>
          {purposes.map((p) => (
            <PurposeBadge key={p} purpose={p} />
          ))}
          {healthBadge}
        </span>
        <span className="sai-svc-l2" id={subId}>
          {sub.join(" · ")}
        </span>
      </span>
      <span className="sai-svc-count sai-num">
        {list?.status === "loading" && count === undefined ? t("拉取中…") : count ? tf("{n} 个模型", { n: count }) : "—"}
      </span>
      <ChevronRight size={16} strokeWidth={1.75} className="sai-faint" aria-hidden />
    </button>
  );
}

function FirstRun({
  cli,
  onAdd,
  onAddCard,
  onAddCli,
}: {
  cli: CliAgentInfo[] | null;
  onAdd: (opener: HTMLElement) => void;
  onAddCard: (cardId: string, opener: HTMLElement) => void;
  onAddCli: (info: CliAgentInfo) => void;
}) {
  const popular = POPULAR_CARD_IDS.map((id) => PRESET_CARDS.find((c) => c.cardId === id)!).filter(Boolean);
  return (
    <div className="sai-first">
      <div className="sai-first-hero">
        <span className="sai-first-icon" aria-hidden>
          <AiAssistantIcon size={22} strokeWidth={1.75} />
        </span>
        <h3>{t("连接第一个模型服务")}</h3>
        <p>{t("选一个服务商、填好密钥，就会自动拉取它的全部模型；也可以直接用本机已经登录的命令行工具。")}</p>
        <Button variant="primary" onClick={(e) => onAdd(e.currentTarget)}>
          <Plus size={14} strokeWidth={2} aria-hidden />
          {t("新增服务")}
        </Button>
      </div>
      {cli && cli.length > 0 && (
        <div className="sai-first-sec">
          <h4>{t("在本机检测到")}</h4>
          {cli.map((a) => {
            const card = PRESET_CARDS.find((c) => c.preset.cliKind === a.kind);
            return (
              <div key={a.path} className="sai-first-cli">
                {card && <ProviderMark card={card} size={28} />}
                <span className="sai-svc-main">
                  <span className="sai-svc-l1">
                    <span className="sai-svc-name">{card?.name ?? a.name}</span>
                    {a.version && <Badge>{versionOnly(a.version)}</Badge>}
                  </span>
                  <span className="sai-svc-l2">
                    <span className="sai-mono">{shortPath(a.path)}</span>
                    {" · "}
                    {t("用它自己的登录，不需要密钥")}
                  </span>
                </span>
                <Button size="sm" onClick={() => onAddCli(a)} aria-label={tf("添加 {name}", { name: card?.name ?? a.name })}>
                  <Plus size={13} strokeWidth={2} aria-hidden />
                  {t("添加")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <div className="sai-first-sec">
        <h4>{t("常用服务商")}</h4>
        <div className="sai-first-grid">
          {popular.map((c) => (
            <button key={c.cardId} type="button" className="sai-first-card" onClick={(e) => onAddCard(c.cardId, e.currentTarget)}>
              <ProviderMark card={c} size={24} />
              <span>{c.name}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
