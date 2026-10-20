import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./paths.js";

export function readConfig(): Record<string, any> {
  try {
    const value = JSON.parse(readFileSync(join(dataDir(), "config.json"), "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function writeConfig(map: Record<string, any>): void {
  const directory = dataDir();
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "config.json");
  if (existsSync(file)) {
    let valid = false;
    try {
      const value = JSON.parse(readFileSync(file, "utf8"));
      valid = value !== null && typeof value === "object" && !Array.isArray(value);
    } catch {
      // Preserve the original file before replacing an unreadable configuration.
    }
    if (!valid) renameSync(file, `${file}.corrupt`);
  }
  const temporary = `${file}.tmp`;
  const descriptor = openSync(temporary, "w");
  try {
    writeFileSync(descriptor, JSON.stringify(map, null, 2));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, file);
}

export function updateConfig(patch: Record<string, any>): void {
  const map = readConfig();
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete map[key];
    else map[key] = value;
  }
  writeConfig(map);
}
