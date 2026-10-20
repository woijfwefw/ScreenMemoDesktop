import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],

  resolve: {
    // beUI（beui.dev）的组件源码按 shadcn 约定用 `@/` 引自己人，原样搬进来就不改它们的 import。
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },

  base: "./",
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    watch: {
      ignored: ["**/desktop/**", "**/dist-desktop/**", "**/runtime-stage/**"],
    },
  },
}));
