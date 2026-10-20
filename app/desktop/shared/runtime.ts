import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { resourcesDir } from "./paths.js";

export function nativeModule<T>(name: "sharp" | "onnxruntime-node"): T {
  const packaged = join(resourcesDir(), "engine", "package.json");
  const manifest = process.env.SCREENMEMO_RUNTIME_PACKAGE
    ?? (existsSync(packaged) ? packaged : join(resourcesDir(), "package.json"));
  return createRequire(manifest)(name) as T;
}
