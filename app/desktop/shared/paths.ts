import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function dataDir(): string {
  const root = process.env.SCREENMEMO_DATA_DIR ?? (
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "ScreenMemoDesktop")
      : process.platform === "win32"
        ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ScreenMemoDesktop")
        : join(homedir(), ".local", "share", "ScreenMemoDesktop")
  );
  mkdirSync(root, { recursive: true });
  return root;
}

export function resourcesDir(): string {
  return process.env.SCREENMEMO_RESOURCES ?? resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}
