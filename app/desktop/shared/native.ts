import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { resourcesDir } from "./paths.js";

export interface FrontmostApp {
  appId: string | null;
  windowTitle: string | null;
  pid?: number;
}

export interface InstalledApp {
  id: string;
  name: string;
  path?: string;
}

interface NativeSession {
  child: ChildProcess;
  lines: Interface;
  pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
}

let session: NativeSession | undefined;
let nextRequestId = 0;

function helperPath(): string {
  if (process.platform !== "win32" && process.platform !== "darwin") {
    throw new Error(`Native screen capture is unavailable on ${process.platform}.`);
  }
  const name = process.platform === "win32" ? "screenmemo-native.exe" : "screenmemo-native";
  const resources = resourcesDir();
  const candidates = [join(resources, "native", name), join(resources, "native", "bin", name)];
  const binary = candidates.find((path) => existsSync(path));
  if (!binary) throw new Error("Native helper is missing. Build the native helper before starting ScreenMemo.");
  return binary;
}

function rejectPending(current: NativeSession, error: Error): void {
  for (const pending of current.pending.values()) pending.reject(error);
  current.pending.clear();
  if (session === current) session = undefined;
}

function nativeSession(): NativeSession {
  if (session) return session;
  const child = spawn(helperPath(), [], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const lines = createInterface({ input: child.stdout! });
  const current: NativeSession = { child, lines, pending: new Map() };
  session = current;
  lines.on("line", (line) => {
    try {
      const response = JSON.parse(line) as { id: number; result?: unknown; error?: string };
      const pending = current.pending.get(response.id);
      if (!pending) return;
      current.pending.delete(response.id);
      if (response.error !== undefined) pending.reject(new Error(response.error));
      else pending.resolve(response.result);
    } catch {
      rejectPending(current, new Error("Native helper returned an invalid response."));
      child.kill();
    }
  });
  child.once("error", (error) => rejectPending(current, error));
  child.stdin!.on("error", (error) => rejectPending(current, error));
  child.once("exit", (code, signal) => {
    lines.close();
    rejectPending(current, new Error(`Native helper exited (${signal ?? code ?? "unknown"}).`));
  });
  return current;
}

async function callNative<T>(operation: string, args: Record<string, unknown> = {}): Promise<T> {
  const current = nativeSession();
  const id = ++nextRequestId;
  return new Promise<T>((resolve, reject) => {
    current.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    current.child.stdin!.write(`${JSON.stringify({ id, operation, args })}\n`, (error) => {
      if (!error) return;
      current.pending.delete(id);
      reject(error);
    });
  });
}

export function frontmost(): Promise<FrontmostApp> {
  return callNative("frontmost");
}

export async function capture(): Promise<{ bytes: Buffer; width: number; height: number }> {
  const result = await callNative<{ bytes: string; width: number; height: number }>("capture");
  return { ...result, bytes: Buffer.from(result.bytes, "base64") };
}

export function screenPermissionGranted(): Promise<boolean> {
  return callNative("screenPermissionGranted");
}

export function requestScreenPermission(): Promise<boolean> {
  return callNative("requestPermission");
}

export function listInstalledApps(): Promise<InstalledApp[]> {
  return callNative("listInstalledApps");
}

export function appIcon(id: string, path: string): Promise<string | null> {
  return callNative("appIcon", { id, path });
}

export function visionRecognize(imagePath: string): Promise<string> {
  return callNative("visionRecognize", { imagePath });
}

export function disposeNative(): void {
  const current = session;
  if (!current) return;
  rejectPending(current, new Error("Native helper has been disposed."));
  current.lines.close();
  current.child.stdin?.end();
  current.child.kill();
}
