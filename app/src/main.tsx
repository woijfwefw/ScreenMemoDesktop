// 必须最先执行：在任何组件挂载 / autoFocus 之前接管焦点环策略（见 focusPolicy.ts）
import "./focusPolicy";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "misans/lib/Normal/MiSans-Regular.min.css";
import "misans/lib/Normal/MiSans-Demibold.min.css";
import "./theme.css";
// 自己的控件套件（ui/*.tsx）：读 theme.css 的 token，排在 ui.css 之前 —— 页面规则同优先级时压得住它
import "./ui/kit.css";
import "./ui.css";
// E 版外壳与时间线：排在 ui.css 之后，同优先级时新样式赢
import "./shell.css";
import "./timeline/timeline.css";
import "./timeline/page.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
