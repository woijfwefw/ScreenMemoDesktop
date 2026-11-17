import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  base: "./",
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    watch: {
      ignored: ["**/desktop/**", "**/dist-desktop/**", "**/runtime-stage/**"],
    },
  },
}));
