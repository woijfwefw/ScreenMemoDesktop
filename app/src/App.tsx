import { useState } from "react";
import Onboarding from "./onboarding/Onboarding";
import logoUrl from "./assets/logo.png";

const ONBOARD_KEY = "sm_onboarded";

export default function App() {
  const [onboarded, setOnboarded] = useState(
    () => localStorage.getItem(ONBOARD_KEY) === "1",
  );

  if (!onboarded) {
    return (
      <Onboarding
        onDone={() => {
          localStorage.setItem(ONBOARD_KEY, "1");
          setOnboarded(true);
        }}
      />
    );
  }

  return (
    <div className="shell">
      <header className="shell-header">
        <img src={logoUrl} className="shell-logo" alt="" />
        <span style={{ fontWeight: 600, fontSize: 15 }}>ScreenMemo</span>
        <span className="tag tag-accent">今天</span>
        <input className="shell-search" placeholder="搜索屏幕记忆…" />
      </header>

      <main className="shell-main">
        <div style={{ textAlign: "center", maxWidth: 420 }}>
          <p style={{ fontSize: 15, fontWeight: 500, margin: "0 0 6px" }}>
            时间线还是空的
          </p>
          <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: 0 }}>
            开始录制桌面，或导入手机端的 ScreenMemo 备份，
            这里会出现你的屏幕记忆。
          </p>
        </div>
      </main>

      <footer className="shell-footer">
        <span style={{ color: "var(--accent)" }}>●</span>
        <span>引擎未连接</span>
        <button
          className="link-quiet"
          onClick={() => {
            localStorage.removeItem(ONBOARD_KEY);
            location.reload();
          }}
        >
          重新查看引导
        </button>
      </footer>
    </div>
  );
}
