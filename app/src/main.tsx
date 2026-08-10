import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "misans/lib/Normal/MiSans-Regular.min.css";
import "misans/lib/Normal/MiSans-Demibold.min.css";
import "./theme.css";
import "./ui.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
