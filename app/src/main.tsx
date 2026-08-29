import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "misans/lib/Normal/MiSans-Regular.min.css";
import "misans/lib/Normal/MiSans-Demibold.min.css";
import "./theme.css";
// beui.css 必须夹在中间：它要读 theme.css 的 token 做桥接，
// 又必须排在 ui.css 前面 —— ui.css 是无层级样式，压得住 Tailwind 的 utilities 层。
import "./beui.css";
import "./ui.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
