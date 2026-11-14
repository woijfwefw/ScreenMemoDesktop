/**
 * 设置 › AI：动态归纳里要不要用浏览器扩展的信息。
 *
 * - 「在归纳中使用浏览器扩展信息」：给浏览器截图附上站点名和标签标题（截图里本来就有，不多发信息）。
 *   扩展连接过就默认开；从没连接过就禁用，状态写「扩展未连接」；「设置 › 浏览器」关了接收时也禁用。
 * - 「包含搜索词和下载」：默认关。搜索词和下载的文件名截图里不一定看得到，打开后会一起发给所选的服务商。
 * 值存在 ai.json 的 browserContext（settingsStore.setBrowserAi）。只在这一组显示着时每 10 秒重读一次连接状态。
 *
 * 由 Settings.tsx 的 AI 分类挂载；这里只导出组件和设置搜索用的条目。
 */
import { useEffect, useState } from "react";
import { t, useT } from "../../i18n";
import { invoke } from "../../platform";
import { effectiveBrowserAi, extensionEverConnected, setBrowserAi, useAiSettings } from "../../ai/settingsStore";
import { Switch } from "../../ui/Switch";
import { Group, Row, Status } from "../parts";
import "../settings.css";

const GROUP_ID = "set-b-ai-browser";
const POLL_MS = 10_000;

/** 设置搜索用的条目：在 Settings.tsx 的条目列表里展开即可（跳到这一组的两行）。文字和下面 JSX 里 t() 的原文一致 */
export const BROWSER_AI_SEARCH_ENTRIES = [
  {
    id: "aiBrowser",
    cat: "ai" as const,
    group: "浏览器信息",
    title: "在归纳中使用浏览器扩展信息",
    desc: "给浏览器的截图附上站点名和标签标题，标题和正文能写得更具体；这些信息截图里本来就有",
    keywords: "浏览器 扩展 网站 站点 网页 标签 标题 归纳 动态 browser extension site website tab title chrome edge summary",
    jump: "set-row-aiBrowser",
  },
  {
    id: "aiBrowserSearches",
    cat: "ai" as const,
    group: "浏览器信息",
    title: "包含搜索词和下载",
    desc: "搜索词和下载的文件名截图里不一定看得到，打开后会和截图一起发给动态归纳所选的服务商；服务商在远程时，这些数据会离开本机。只包含「设置 › 浏览器」里开启了记录的内容",
    keywords: "浏览器 搜索 搜索词 下载 文件名 隐私 服务商 browser search query download file privacy provider",
    jump: "set-row-aiBrowserSearches",
  },
];

type Probe = { connected: boolean; receiving: boolean };

async function probe(): Promise<Probe> {
  const [rows, policy] = await Promise.all([
    invoke<unknown>("browser_sources").catch(() => null),
    invoke<{ enabled?: unknown }>("browser_settings").catch(() => null),
  ]);
  // 读不到策略（旧版主进程）按默认的「接收」算；读不到来源按「未连接」算
  return { connected: extensionEverConnected(rows), receiving: policy?.enabled !== false };
}

/** 连接状态：挂载时读一次，之后只在这一组真的显示着（分类可见、窗口在前台）时轮询 */
function useBrowserProbe(): Probe | null {
  const [state, setState] = useState<Probe | null>(null);
  useEffect(() => {
    let alive = true;
    const run = () => {
      void probe().then((p) => {
        if (!alive) return;
        setState((prev) => (prev && prev.connected === p.connected && prev.receiving === p.receiving ? prev : p));
      });
    };
    run();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      // AI 分类切走后整块是 hidden 的：offsetParent 为 null 时不查
      const el = document.getElementById(GROUP_ID);
      if (!el || el.offsetParent === null) return;
      run();
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);
  return state;
}

export function BrowserAiToggle() {
  useT();
  const settings = useAiSettings();
  const probeState = useBrowserProbe();
  const ready = settings !== null && probeState !== null;
  const connected = probeState?.connected ?? false;
  const receiving = probeState?.receiving ?? true;
  const available = ready && connected && receiving;
  const eff = effectiveBrowserAi(settings, available);

  const status = !ready ? undefined : !receiving ? (
    <Status tone="off">{t("已关闭接收")}</Status>
  ) : !connected ? (
    <Status tone="off">{t("扩展未连接")}</Status>
  ) : undefined;
  const mainDesc =
    !ready || available
      ? t("给浏览器的截图附上站点名和标签标题，标题和正文能写得更具体；这些信息截图里本来就有")
      : !receiving
        ? t("已在「设置 › 浏览器」关闭接收浏览器扩展的网页记录，归纳也不再使用")
        : t("在「设置 › 浏览器」连接浏览器扩展后，可以给浏览器的截图附上站点名和标签标题");

  return (
    <Group
      id={GROUP_ID}
      label={t("浏览器信息")}
      aside={t("用于动态归纳")}
      foot={t("「设置 › 浏览器」里排除的网站：它们的截图不会发给服务商，与这里的开关无关")}
    >
      <Row id="aiBrowser" title={t("在归纳中使用浏览器扩展信息")} desc={mainDesc} status={status}>
        <Switch
          key={ready ? "ready" : "loading"}
          checked={eff.use}
          disabled={!available}
          onChange={(next) => void setBrowserAi({ use: next })}
          ariaLabel={t("在归纳中使用浏览器扩展信息")}
        />
      </Row>
      <Row
        id="aiBrowserSearches"
        title={t("包含搜索词和下载")}
        desc={t(
          "搜索词和下载的文件名截图里不一定看得到，打开后会和截图一起发给动态归纳所选的服务商；服务商在远程时，这些数据会离开本机。只包含「设置 › 浏览器」里开启了记录的内容",
        )}
      >
        <Switch
          key={ready ? "ready" : "loading"}
          checked={eff.searchesAndDownloads}
          disabled={!eff.use}
          onChange={(next) => void setBrowserAi({ searchesAndDownloads: next })}
          ariaLabel={t("包含搜索词和下载")}
        />
      </Row>
    </Group>
  );
}
