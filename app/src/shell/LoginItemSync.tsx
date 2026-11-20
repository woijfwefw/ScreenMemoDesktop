/**
 * 登录时后台录制：主界面（已完成引导）挂载后对齐一次登录项，并把界面语言告诉主进程。
 *
 * - 启动时 engine_settings 一次：
 *   - openAtLoginAck 为 false 且 openAtLogin 为 true（= 老用户升级，config 里没写过这个键，缺省视为开）：
 *     调 set_open_at_login({ enabled: true }) 把它确认下来，按返回的登录项状态在右下角提示一次
 *     （ok → 已开启；被系统拦下 / 注册失败 → 对应的说明 + 〔设置〕）。成功之后 ack 为 true，下次启动不会再提示；
 *     开发版 / 不支持的系统（engine_settings 的 loginItem 是 dev / unsupported）上什么都不做：登录项不会生效，
 *     set_open_at_login 却会顺带把「关闭时停止录制」改成关、把 ack 写成 true，而这时没有提示可弹——用户关掉窗口录制照样继续，
 *     dev 版和打包版又共用数据目录，之后装上打包版也不会再提示就注册了登录项；
 *   - 其余情况调 sync_login_item()：主进程按 config 对齐注册（路径变了就改写；用户在系统里关掉的不会被重新打开）。
 * - 引导「权限」那一步的复选框：点「进入 ScreenMemo」时 Onboarding 调 saveOnboardingLoginChoice()；
 *   那次调用失败（或超时）时选择记进 localStorage，主界面挂载后再写一次（写成功才删，失败留到下次启动），
 *   有待补写的选择时不走升级分支、不弹提示（用户刚刚已经看到过这个选择，不能被缺省的「开」推翻）。
 * - 界面语言（zh / en，跟随系统时是解析后的值）写进 config.ui_lang，录制图标的菜单文案按它显示：启动时一次 + 语言偏好变化时。
 * - dev / 旧主进程里这些命令可能不存在：一律吞掉错误，不影响主界面。
 *
 * 一次性的启动流程放在模块级（StrictMode 下 effect 会跑两遍，组件也可能重挂），提示「知道了」后本次运行不再出现。
 */
import { useEffect, useState } from "react";
import { invoke } from "../platform";
import { currentLang, t, tf, useT } from "../i18n";
import { Button } from "../ui/Button";
import { openSettingsSection } from "../settings/model";
import type { EngineSettings, LoginItemState } from "../pages/Settings";
import "./loginItemSync.css";

const IS_MAC = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

const NOTICE_WIN =
  "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从通知区域的录制图标停止。";
const NOTICE_MAC =
  "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从菜单栏的录制图标停止。";

/* 登录项没生效时的说明（中文即 key，英文在 i18n.ts）；设置页那一行和升级提示共用 */
const LOGIN_OFF_IN_STARTUP_APPS_WIN = "已在 Windows「启动应用」中关闭，要恢复请在那里重新打开。";
const LOGIN_NEEDS_APPROVAL_MAC = "需要在「系统设置 › 通用 › 登录项」中允许 ScreenMemo。";
const LOGIN_FAILED = "没能设置开机启动：{reason}";
/** not-found 而主进程没给原因（旧主进程）时的说明 */
const LOGIN_NOT_FOUND_REASON = "找不到 ScreenMemo 的登录项，请重新安装 ScreenMemo。";

/**
 * 主进程自己生成的失败原因是稳定的代码（desktop/login-item.ts 的 LOGIN_ITEM_REASON，loginItem.reason 和
 * open_login_item_settings 抛出的错误里会出现），在这里翻成人话；系统抛出的原始错误信息不在表里，原样显示。
 */
const LOGIN_REASON_TEXT: Record<string, string> = {
  "not-visible-after-register": "写入了开机启动，但系统里找不到它（可能被安全软件或策略拦截）",
  "not-found-after-register": "系统找不到 ScreenMemo 的登录项（安装包可能不完整），请重新安装 ScreenMemo。",
  "register-failed": "系统没有接受 ScreenMemo 的登录项。如果 ScreenMemo 不是从「应用程序」文件夹打开的，请把它移到那里，重新打开后再试。",
  "no-system-settings": "这个系统没有登录项设置",
};

/** 登录项失败原因（reason 或错误信息）→ 给用户看的一句话（已翻译）；不认识的原样返回，空的返回 null */
export function loginItemReasonText(reason: string | undefined | null): string | null {
  const code = reason?.trim();
  if (!code) return null;
  const known = Object.prototype.hasOwnProperty.call(LOGIN_REASON_TEXT, code) ? LOGIN_REASON_TEXT[code] : undefined;
  return known ? t(known) : reason!;
}

/**
 * 登录项没生效时给用户看的一句话（已翻译）：在系统里被关掉 / 需要批准 / 注册失败 / 找不到登录项。
 * ok、off、dev、unsupported（以及旧主进程没有 loginItem）返回 null。
 */
export function loginItemProblemText(item: LoginItemState | undefined, isMac = IS_MAC): string | null {
  switch (item?.status) {
    case "disabled-by-system":
      return t(isMac ? LOGIN_NEEDS_APPROVAL_MAC : LOGIN_OFF_IN_STARTUP_APPS_WIN);
    case "requires-approval":
      return t(LOGIN_NEEDS_APPROVAL_MAC);
    case "error":
      return tf(LOGIN_FAILED, { reason: loginItemReasonText(item.reason) ?? t("未知错误") });
    case "not-found":
      return tf(LOGIN_FAILED, { reason: loginItemReasonText(item.reason) ?? t(LOGIN_NOT_FOUND_REASON) });
    default:
      return null;
  }
}

/** 能在系统设置里处理的状态：给一个跳转按钮的文字（open_login_item_settings 打开对应的系统设置页），否则 null */
export function loginItemActionLabel(item: LoginItemState | undefined, isMac = IS_MAC): string | null {
  const s = item?.status;
  if (s === "disabled-by-system" || s === "requires-approval" || s === "not-found") {
    return t(isMac ? "打开系统设置" : "打开启动应用设置");
  }
  return null;
}

/** 设置页里「登录系统时在后台开始录制」那一行的锚点（Row 的 id 是 set-row-{id}） */
export const OPEN_AT_LOGIN_ANCHOR = "set-row-openAtLogin";

/** 引导里还没写进主进程的选择（"1" / "0"）：渲染进程重载、本次补写失败都不能丢 */
const PENDING_KEY = "sm_login_choice_pending";
/** localStorage 不可用时的退路（只在本次运行内有效） */
let pendingMem: boolean | null = null;

function readPending(): boolean | null {
  try {
    const v = localStorage.getItem(PENDING_KEY);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {
    /* 隐私模式 / 被禁用：用内存里的 */
  }
  return pendingMem;
}

function writePending(v: boolean | null) {
  pendingMem = v;
  try {
    if (v === null) localStorage.removeItem(PENDING_KEY);
    else localStorage.setItem(PENDING_KEY, v ? "1" : "0");
  } catch {
    /* 同上 */
  }
}

/** 引导的选择写进去了：还是这个值才删（期间用户又改了的话留着新值） */
function clearPendingIf(v: boolean) {
  if (readPending() === v) writePending(null);
}

/** 升级提示：ok = 已开启；problem = 登录项没生效，显示对应说明 */
type Notice = { kind: "ok" } | { kind: "problem"; text: string };

let startup: Promise<Notice | null> | null = null;
let noticeDismissed = false;
let savedLang: string | null = null;

/** 等主进程回话的上限：引导的「进入 ScreenMemo」不该被一个卡住的调用挡住 */
const CHOICE_TIMEOUT_MS = 4000;

/**
 * 引导最后一步「进入 ScreenMemo」时调用：把复选框的值写进 config（open_at_login + ack）并注册登录项。
 * 不抛错；失败或超时时选择留在 localStorage，由 LoginItemSync 挂载后（或下次启动）再写一次。
 */
export async function saveOnboardingLoginChoice(enabled: boolean, timeoutMs = CHOICE_TIMEOUT_MS): Promise<void> {
  writePending(enabled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      invoke("set_open_at_login", { enabled }).then(
        () => clearPendingIf(enabled),
        () => {},
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 启动时的对齐流程（每次运行只跑一次）；结果不为 null = 刚替老用户确认了缺省开，要按结果提示一次 */
export function startLoginItemSync(): Promise<Notice | null> {
  return (startup ??= runStartup());
}

/** 登录项在这里根本不会生效（开发版不注册、系统不支持）：不替用户确认缺省的「开」 */
function loginItemUnavailable(item: LoginItemState | undefined): boolean {
  return !!item && (item.supported === false || item.status === "dev" || item.status === "unsupported");
}

/** 升级时 set_open_at_login 返回的登录项状态 → 提示什么（dev / 不支持 / 没有状态时不提示） */
function upgradeNotice(s: EngineSettings | null | undefined): Notice | null {
  const item = s?.loginItem;
  if (item?.status === "ok") return { kind: "ok" };
  const text = loginItemProblemText(item);
  return text ? { kind: "problem", text } : null;
}

async function runStartup(): Promise<Notice | null> {
  const choice = readPending();
  if (choice !== null) {
    // 引导里的选择补写：成功才删，失败留到下次启动；无论如何都不走升级分支
    await invoke("set_open_at_login", { enabled: choice }).then(
      () => clearPendingIf(choice),
      () => {},
    );
    return null;
  }
  let settings: EngineSettings;
  try {
    settings = await invoke<EngineSettings>("engine_settings");
  } catch {
    return null;
  }
  // 旧主进程不认登录项：什么都不做
  if (!settings || settings.openAtLogin === undefined) return null;
  if (settings.openAtLoginAck !== true && settings.openAtLogin === true) {
    // 开发版 / 不支持：不调 set_open_at_login，不写 ack、不动 stop_on_quit（见文件头）；也不用对齐（还没 ack，主进程本来就不动系统）
    if (loginItemUnavailable(settings.loginItem)) return null;
    try {
      return upgradeNotice(await invoke<EngineSettings>("set_open_at_login", { enabled: true }));
    } catch {
      return null;
    }
  }
  await invoke("sync_login_item").catch(() => {});
  return null;
}

function saveUiLang(lang: "zh" | "en") {
  if (savedLang === lang) return;
  savedLang = lang;
  invoke("save_ui_lang", { lang }).catch(() => {
    if (savedLang === lang) savedLang = null;
  });
}

/** 测试用：把模块级状态复位 */
export function resetLoginItemSyncForTests() {
  writePending(null);
  startup = null;
  noticeDismissed = false;
  savedLang = null;
}

export default function LoginItemSync({ onOpenSettings }: { onOpenSettings: () => void }) {
  const t = useT();
  const lang = currentLang();
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    saveUiLang(lang);
  }, [lang]);

  useEffect(() => {
    let alive = true;
    void startLoginItemSync().then((n) => {
      if (alive && n && !noticeDismissed) setNotice(n);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!notice) return null;

  const dismiss = () => {
    noticeDismissed = true;
    setNotice(null);
  };

  return (
    <div className="lis-card" role="status">
      {notice.kind === "ok" ? (
        <p className="lis-text">{t(IS_MAC ? NOTICE_MAC : NOTICE_WIN)}</p>
      ) : (
        <>
          <p className="lis-title">{t("登录系统时在后台开始录制")}</p>
          <p className="lis-text">{notice.text}</p>
        </>
      )}
      <div className="lis-actions">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            dismiss();
            openSettingsSection("recording", OPEN_AT_LOGIN_ANCHOR);
            onOpenSettings();
          }}
        >
          {t("设置")}
        </Button>
        <Button size="sm" onClick={dismiss}>
          {t("知道了")}
        </Button>
      </div>
    </div>
  );
}
