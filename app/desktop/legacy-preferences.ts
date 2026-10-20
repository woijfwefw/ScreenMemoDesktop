import { app, session, WebContentsView } from "electron";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const APP_ID = "com.fqyw.screenmemo.desktop";
const TEMP_DIRECTORY = "legacy-webview-preferences";
const PREFERENCE_KEYS = [
  "sm_theme",
  "sm_lang",
  "sm_media_protection",
  "sm_onboarded",
  "sm_chat_cid",
] as const;

let migration: Promise<Record<string, string>> | undefined;

function temporaryDirectory(): string {
  return join(resolve(app.getPath("userData")), TEMP_DIRECTORY);
}

function removeTemporaryDirectory(): void {
  const path = temporaryDirectory();
  if (dirname(path) !== resolve(app.getPath("userData")) || basename(path) !== TEMP_DIRECTORY) {
    throw new Error("旧版偏好临时目录无效");
  }
  rmSync(path, { recursive: true, force: true });
}

function prepareTemporaryDirectory(): string {
  removeTemporaryDirectory();
  const path = temporaryDirectory();
  mkdirSync(path, { recursive: true });
  return path;
}

function cleanupTemporaryDirectory(): void {
  try {
    removeTemporaryDirectory();
  } catch {
    // Chromium can retain the copied LevelDB lock until the session shuts down.
    process.once("exit", () => {
      try { removeTemporaryDirectory(); } catch { /* Cleared before the next migration. */ }
    });
  }
}

async function readWindowsPreferences(): Promise<Record<string, string>> {
  // Tauri's default WebView2 user-data directory is LocalData/<identifier>.
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const source = join(localAppData, APP_ID, "EBWebView", "Default", "Local Storage");
  if (!existsSync(join(source, "leveldb"))) return {};

  const temporary = prepareTemporaryDirectory();
  let view: WebContentsView | undefined;
  let readerSession: Electron.Session | undefined;
  try {
    cpSync(source, join(temporary, "Local Storage"), { recursive: true });
    readerSession = session.fromPath(temporary, { cache: false });
    readerSession.protocol.handle("http", (request) => new Response(
      new URL(request.url).origin === "http://tauri.localhost" ? "<!doctype html><meta charset=utf-8>" : "",
      { headers: { "content-type": "text/html; charset=utf-8" } },
    ));
    view = new WebContentsView({
      webPreferences: {
        session: readerSession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    await view.webContents.loadURL("http://tauri.localhost/");
    return await view.webContents.executeJavaScript(
      `Object.fromEntries(${JSON.stringify(PREFERENCE_KEYS)}.flatMap(key => {
        const value = localStorage.getItem(key);
        return value === null ? [] : [[key, value]];
      }))`,
    ) as Record<string, string>;
  } finally {
    view?.webContents.close();
    try {
      if (readerSession) {
        await readerSession.clearStorageData({ storages: ["localstorage"] });
        readerSession.protocol.unhandle("http");
      }
    } finally {
      cleanupTemporaryDirectory();
    }
  }
}

function macDatabasePath(): string | undefined {
  const websiteData = join(homedir(), "Library", "WebKit", APP_ID, "WebsiteData");
  const generalStorage = join(websiteData, "Default");
  const saltPath = join(generalStorage, "salt");
  if (existsSync(saltPath)) {
    // WebKit hashes UTF-8 origin + its eight-byte salt, then uses Base64URL.
    const salt = readFileSync(saltPath);
    if (salt.length !== 8) throw new Error("旧版 WebKit 偏好存储格式无效");
    const origin = createHash("sha256").update("tauri://localhost").update(salt).digest("base64url");
    const path = join(generalStorage, origin, origin, "LocalStorage", "localstorage.sqlite3");
    if (existsSync(path)) return path;
  }
  const legacy = join(websiteData, "LocalStorage", "tauri_localhost_0.localstorage");
  return existsSync(legacy) ? legacy : undefined;
}

function readMacPreferences(): Record<string, string> {
  const source = macDatabasePath();
  if (!source) return {};
  const temporary = prepareTemporaryDirectory();
  const copy = join(temporary, "localstorage.sqlite3");
  let database: DatabaseSync | undefined;
  try {
    copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(source + suffix)) copyFileSync(source + suffix, copy + suffix);
    }
    database = new DatabaseSync(copy, { readOnly: true });
    const rows = database.prepare("SELECT key, value FROM ItemTable WHERE key IN (?, ?, ?, ?, ?)")
      .all(...PREFERENCE_KEYS);
    const values: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row.key === "string" && row.value instanceof Uint8Array) {
        values[row.key] = Buffer.from(row.value).toString("utf16le");
      }
    }
    return values;
  } finally {
    database?.close();
    cleanupTemporaryDirectory();
  }
}

export function migrateLegacyPreferences(): Promise<Record<string, string>> {
  migration ??= (async () => {
    if (process.platform === "win32") return readWindowsPreferences();
    if (process.platform === "darwin") return readMacPreferences();
    return {};
  })();
  return migration;
}
