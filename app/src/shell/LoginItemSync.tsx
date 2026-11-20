/**
 * 登录时后台录制：主界面（已完成引导）挂载后对齐一次登录项，并把界面语言告诉主进程。
 *
 * - 启动时 engine_settings 一次：
 *   - openAtLoginAck 为 false 且 openAtLogin 为 true（= 老用户升级，config 里没写过这个键，缺省视为开）：
 *     调 set_open_at_login({ enabled: true }) 把它确认下来，并在右下角提示一次（成功之后 ack 为 true，下次启动不会再提示）；
 *   - 其余情况调 sync_login_item()：主进程按 config 对齐注册（路径变了就改写；用户在系统里关掉的不会被重新打开）。
 * - 引导「权限」那一步的复选框：点「进入 ScreenMemo」时 Onboarding 调 saveOnboardingLoginChoice()；
 *   那次调用失败（或超时）时选择先记在这里，主界面挂载后再写一次，且不弹升级提示（用户刚刚已经看到过这个选择）。
 * - 界面语言（zh / en，跟随系统时是解析后的值）写进 config.ui_lang，录制图标的菜单文案按它显示：启动时一次 + 语言偏好变化时。
 * - dev / 旧主进程里这些命令可能不存在：一律吞掉错误，不影响主界面。
 *
 * 一次性的启动流程放在模块级（StrictMode 下 effect 会跑两遍，组件也可能重挂），提示「知道了」后本次运行不再出现。
 */
import { useEffect, useState } from "react";
import { invoke } from "../platform";
import { currentLang, useT } from "../i18n";
import { Button } from "../ui/Button";
import { openSettingsSection } from "../settings/model";
import type { EngineSettings } from "../pages/Settings";
import "./loginItemSync.css";

const IS_MAC = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

const NOTICE_WIN =
  "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从通知区域的录制图标停止。";
const NOTICE_MAC =
  "已开启登录时后台录制：开机后只录制、不打开窗口；关掉窗口也会继续录制，可从菜单栏的录制图标停止。";

/** 设置页里「登录系统时在后台开始录制」那一行的锚点（Row 的 id 是 set-row-{id}） */
export const OPEN_AT_LOGIN_ANCHOR = "set-row-openAtLogin";

/** 引导里的选择还没写进主进程（调用失败 / 超时）：主界面挂载后补写 */
let pendingChoice: boolean | null = null;
let startup: Promise<boolean> | null = null;
let noticeDismissed = false;
let savedLang: string | null = null;

/** 等主进程回话的上限：引导的「进入 ScreenMemo」不该被一个卡住的调用挡住 */
const CHOICE_TIMEOUT_MS = 4000;

/**
 * 引导最后一步「进入 ScreenMemo」时调用：把复选框的值写进 config（open_at_login + ack）并注册登录项。
 * 不抛错；失败或超时时记下选择，由 LoginItemSync 挂载后再写一次。
 */
export async function saveOnboardingLoginChoice(enabled: boolean, timeoutMs = CHOICE_TIMEOUT_MS): Promise<void> {
  pendingChoice = enabled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ok = await Promise.race([
      invoke("set_open_at_login", { enabled }).then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    if (ok && pendingChoice === enabled) pendingChoice = null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 启动时的对齐流程（每次运行只跑一次）；结果 true = 刚替老用户确认了缺省开，要提示一次 */
export function startLoginItemSync(): Promise<boolean> {
  return (startup ??= runStartup());
}

async function runStartup(): Promise<boolean> {
  const choice = pendingChoice;
  pendingChoice = null;
  if (choice !== null) {
    await invoke("set_open_at_login", { enabled: choice }).catch(() => {});
    return false;
  }
  let settings: EngineSettings;
  try {
    settings = await invoke<EngineSettings>("engine_settings");
  } catch {
    return false;
  }
  // 旧主进程不认登录项：什么都不做
  if (!settings || settings.openAtLogin === undefined) return false;
  if (settings.openAtLoginAck !== true && settings.openAtLogin === true) {
    try {
      await invoke("set_open_at_login", { enabled: true });
      return true;
    } catch {
      return false;
    }
  }
  await invoke("sync_login_item").catch(() => {});
  return false;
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
  pendingChoice = null;
  startup = null;
  noticeDismissed = false;
  savedLang = null;
}

export default function LoginItemSync({ onOpenSettings }: { onOpenSettings: () => void }) {
  const t = useT();
  const lang = currentLang();
  const [notice, setNotice] = useState(false);

  useEffect(() => {
    saveUiLang(lang);
  }, [lang]);

  useEffect(() => {
    let alive = true;
    void startLoginItemSync().then((show) => {
      if (alive && show && !noticeDismissed) setNotice(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!notice) return null;

  const dismiss = () => {
    noticeDismissed = true;
    setNotice(false);
  };

  return (
    <div className="lis-card" role="status">
      <p className="lis-text">{t(IS_MAC ? NOTICE_MAC : NOTICE_WIN)}</p>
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
