/**
 * 用途模型：对话 / 动态归纳 / 图片生成三行，各自绑定「哪个服务的哪个模型」。
 * 绑定坏了（服务密钥失效、服务不再列出这个模型、归纳模型不能看图、图片绑在不支持的协议上）在行说明下面直接说，并给出动作。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AiAssistantIcon } from "../../shell/AiIcon";
import { t, tf, useT } from "../../i18n";
import { Group, Row } from "../parts";
import { Input } from "@/components/motion/input";
import { ModelPicker, currentBinding } from "../../ai/ModelPicker";
import { effectiveModels } from "../../ai/choices";
import { refresh, useHealth } from "../../ai/modelStore";
import { protocolOf, supportsImages, type AiSettings, type Purpose } from "../../ai/provider";
import { setPurposePrices, useAiMeta } from "../../ai/settingsStore";
import { cliMetaOf, cliMetaRevision, effortMismatch, subscribeCliMeta } from "../../ai/cliInfo";
import { effortValueLabel, healthText } from "./util";

const ROWS: { purpose: Purpose; id: string; title: string; desc: string }[] = [
  { purpose: "chat", id: "aiChatModel", title: "对话", desc: "AI 助手的对话、检索记忆与工具调用" },
  { purpose: "segments", id: "aiSegModel", title: "动态归纳", desc: "看截图写动态卡片，动态合并也用它；需要能看图的模型" },
  { purpose: "images", id: "aiImageModel", title: "图片生成", desc: "AI 助手的「生成图片」工具用它，可以不设置" },
];

export function PurposeGroup({
  settings,
  onFix,
  onManage,
}: {
  settings: AiSettings;
  onFix: (entryId: string) => void;
  onManage: () => void;
}) {
  useT();
  return (
    <Group id="set-b-ai-purposes" label={t("用途模型")} aside={t("模型来自下面已连接的服务，可以各不相同")}>
      {ROWS.map((r) => (
        <PurposeRow key={r.purpose} {...r} settings={settings} onFix={onFix} onManage={onManage} />
      ))}
    </Group>
  );
}

function PurposeRow({
  purpose,
  id,
  title,
  desc,
  settings,
  onFix,
  onManage,
}: {
  purpose: Purpose;
  id: string;
  title: string;
  desc: string;
  settings: AiSettings;
  onFix: (entryId: string) => void;
  onManage: () => void;
}) {
  const meta = useAiMeta();
  useSyncExternalStore(subscribeCliMeta, cliMetaRevision);
  const [open, setOpen] = useState(false);
  const [editPrice, setEditPrice] = useState(false);
  const priceLinkRef = useRef<HTMLButtonElement>(null);
  /** 收起单价编辑后焦点回到「修改单价」（编辑器卸载时焦点不能掉到 <body>） */
  const closePrice = () => {
    setEditPrice(false);
    requestAnimationFrame(() => priceLinkRef.current?.focus());
  };
  const cur = currentBinding(settings, purpose);
  const entry = cur.kind === "bound" ? cur.entry : cur.kind === "follow" ? cur.chat?.entry : undefined;
  const health = useHealth(entry);
  const auto = meta.autoTags.includes(purpose) && cur.kind === "bound";

  // —— 绑定出了问题：说清楚，并给一个动作 ——
  const warnings: { tone: "danger" | "warn"; text: string; action: string; run: () => void }[] = [];
  if (entry && health && !health.ok && health.kind === "cli") {
    // 本机 CLI 的模型列表这次没拉到：对话 / 归纳照常能跑（用保存的列表或 CLI 自己的配置），给个黄色提示和重试
    const target = entry;
    warnings.push({
      tone: "warn",
      text: `${target.name}：${healthText(health)}`,
      action: t("重新拉取"),
      run: () => void refresh(target, { force: true, persist: true }),
    });
  } else if (entry && health && !health.ok && health.kind && health.kind !== "noList") {
    warnings.push({
      tone: health.kind === "needsV1" || (health.kind === "refused" && health.local) ? "warn" : "danger",
      text: `${entry.name}：${healthText(health)}`,
      action: t("去修复"),
      run: () => onFix(entry.id),
    });
  }
  // CLI 也一样：拉到过列表、绑定的模型不在里面了（「跟随 CLI 配置」不算）
  if (cur.kind === "bound" && cur.model && cur.entry.models && cur.entry.modelsAt && !cur.entry.noList) {
    const listed = cur.entry.models.find((m) => m.id === cur.model);
    if (!listed || listed.missing) {
      warnings.push({ tone: "warn", text: tf("{name} 已不再列出这个模型", { name: cur.entry.name }), action: t("重新选择"), run: () => setOpen(true) });
    }
  }
  if (purpose === "segments") {
    const target = cur.kind === "bound" ? cur : cur.kind === "follow" ? cur.chat : null;
    if (target) {
      // CLI 跟随配置时看它现在的默认模型（上游明确说了不能看图才提示）
      const id = target.model || (protocolOf(target.entry) === "cli" ? (cliMetaOf(target.entry)?.defaultModel ?? "") : "");
      const m = id ? effectiveModels(target.entry).find((x) => x.id === id) : undefined;
      const vision = m?.vision ?? (protocolOf(target.entry) === "cli" ? cliMetaOf(target.entry)?.models.find((x) => x.id === id)?.vision : undefined);
      if (vision === false) {
        warnings.push({ tone: "warn", text: t("这个模型不支持图片输入，动态归纳会失败"), action: t("选择能看图的模型"), run: () => setOpen(true) });
      }
    }
  }
  // CLI：绑定的模型不支持服务上选的推理档位（运行时会改用它的默认档位）
  if (cur.kind === "bound" && protocolOf(cur.entry) === "cli") {
    const mm = effortMismatch(cliMetaOf(cur.entry), cur.model, cur.entry.effort);
    if (mm) {
      const entryId = cur.entry.id;
      warnings.push({
        tone: "warn",
        text: tf("{model} 不支持推理档位「{e}」，会改用 {d}", {
          model: mm.model,
          e: effortValueLabel(mm.effort),
          d: mm.fallback ? effortValueLabel(mm.fallback) : t("CLI 的默认档位"),
        }),
        action: t("修改档位"),
        run: () => onFix(entryId),
      });
    }
  }
  if (purpose === "images" && cur.kind === "bound" && !supportsImages(cur.entry)) {
    warnings.push({ tone: "danger", text: tf("{name} 不支持图片生成接口", { name: cur.entry.name }), action: t("重新选择"), run: () => setOpen(true) });
  }
  if (cur.kind === "deleted") {
    warnings.push({ tone: "warn", text: t("之前用的服务已删除"), action: t("重新选择"), run: () => setOpen(true) });
  }

  const sel = settings.contexts[purpose];
  const canPrice = purpose !== "images" && cur.kind === "bound" && protocolOf(cur.entry) !== "cli" && !!sel?.providerId;
  const catalogPrice = cur.kind === "bound" ? effectiveModels(cur.entry).find((m) => m.id === cur.model) : undefined;

  return (
    <Row
      id={id}
      title={t(title)}
      desc={
        <>
          {t(desc)}
          {(auto || canPrice) && (
            <span className="sai-row-extras">
              {auto && (
                <span className="sai-auto-tag">
                  <AiAssistantIcon size={13} strokeWidth={1.75} aria-hidden />
                  {t("已自动选择，可随时更换")}
                </span>
              )}
              {canPrice && !editPrice && (
                <button ref={priceLinkRef} type="button" className="sai-link sai-link-quiet" aria-expanded={false} onClick={() => setEditPrice(true)}>
                  {t("修改单价")}
                </button>
              )}
            </span>
          )}
          {/* 警告是行说明的一部分（静态文字，不是播报区：每次进页面都念一遍反而打扰） */}
          {warnings.map((w, i) => (
            <span key={i} className="sai-row-warn" data-tone={w.tone}>
              <span>{w.text}</span>
              <button type="button" className="sai-link" onClick={w.run}>
                {w.action}
              </button>
            </span>
          ))}
          {canPrice && editPrice && sel && (
            <PriceEditor
              input={sel.inputPricePerMillion ?? undefined}
              output={sel.outputPricePerMillion ?? undefined}
              defaults={{ input: catalogPrice?.priceIn, output: catalogPrice?.priceOut }}
              onCommit={(p) => void setPurposePrices(purpose, p)}
              onAuto={() => void setPurposePrices(purpose, "auto")}
              onDone={closePrice}
            />
          )}
        </>
      }
    >
      <ModelPicker purpose={purpose} variant="field" open={open} onOpenChange={setOpen} onFix={onFix} onManage={onManage} />
    </Row>
  );
}

/**
 * 单价输入：可以留空。留空 = 按 models.dev 的价格估算（占位符里写着那个价格；不知道就是「—」），
 * 不再把「不知道」显示成 $0。Enter / 失焦提交，Esc 还原。
 */
function PriceInput({
  value,
  placeholder,
  ariaLabel,
  autoFocus,
  onCommit,
}: {
  value?: number;
  placeholder?: number;
  ariaLabel: string;
  autoFocus?: boolean;
  onCommit: (v: number | undefined) => void;
}) {
  const text = (v?: number) => (v == null ? "" : String(v));
  const [draft, setDraft] = useState(text(value));
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft(text(value)), [value]);
  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => ref.current?.focus());
  }, [autoFocus]);
  const commit = () => {
    const raw = draft.trim();
    const n = raw === "" ? undefined : Number(raw);
    const next = n == null || !Number.isFinite(n) || n < 0 ? undefined : Math.round(n * 10000) / 10000;
    setDraft(text(next));
    if (next !== value) onCommit(next);
  };
  return (
    <span className="beui-scope num-field inline-flex items-center gap-1 set-num sai-price-num">
      <Input
        ref={ref}
        type="number"
        inputMode="decimal"
        min={0}
        step={0.01}
        aria-label={ariaLabel}
        placeholder={placeholder != null ? String(placeholder) : "—"}
        classNames={{
          root: "min-w-0 flex-1 gap-0",
          field: "h-8 rounded-lg border-border bg-transparent",
          input: "px-2 text-right text-[13px] leading-none",
        }}
        value={draft}
        onChange={setDraft}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            // 只还原输入，不让 Esc 冒泡去关别的东西
            event.stopPropagation();
            setDraft(text(value));
            event.currentTarget.blur();
          }
        }}
      />
    </span>
  );
}

export function PriceEditor({
  input,
  output,
  defaults,
  onCommit,
  onAuto,
  onDone,
}: {
  input?: number;
  output?: number;
  /** models.dev 的价格（留空时按它估算） */
  defaults: { input?: number; output?: number };
  onCommit: (p: { input?: number; output?: number }) => void;
  onAuto: () => void;
  onDone: () => void;
}) {
  return (
    <span className="sai-price-edit" role="group" aria-label={t("估算单价")}>
      <label className="sai-price-field">
        <span>{t("输入")}</span>
        <PriceInput autoFocus value={input} placeholder={defaults.input} ariaLabel={t("输入单价（$ / 百万 tokens）")} onCommit={(n) => onCommit({ input: n, output })} />
      </label>
      <label className="sai-price-field">
        <span>{t("输出")}</span>
        <PriceInput value={output} placeholder={defaults.output} ariaLabel={t("输出单价（$ / 百万 tokens）")} onCommit={(n) => onCommit({ input, output: n })} />
      </label>
      <span className="sai-faint">{t("$ / 百万 tokens · 留空按 models.dev 估算")}</span>
      <button type="button" className="sai-link sai-link-quiet" onClick={onAuto}>
        {t("恢复 models.dev 价格")}
      </button>
      <button type="button" className="sai-btn" data-size="sm" onClick={onDone}>
        {t("完成")}
      </button>
    </span>
  );
}
