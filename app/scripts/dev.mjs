import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { buildDesktop } from "./build-desktop.mjs";
import { buildNative } from "./build-native.mjs";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await buildDesktop();
await buildNative();

const server = await createServer({ root: appDir, configFile: join(appDir, "vite.config.ts") });
let electron;
const stop = () => electron?.kill();

try {
  await server.listen();
  server.printUrls();
  const devUrl = server.resolvedUrls?.local[0] ?? server.resolvedUrls?.network[0];
  if (!devUrl) throw new Error("Vite did not expose a development URL");
  const require = createRequire(join(appDir, "package.json"));
  const env = {
    ...process.env,
    SCREENMEMO_DEV_URL: devUrl,
    SCREENMEMO_RESOURCES: appDir,
    SCREENMEMO_NODE: process.execPath,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  electron = spawn(require("electron"), [appDir], { cwd: appDir, stdio: "inherit", env });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.exitCode = await new Promise((accept, reject) => {
    electron.once("error", reject);
    electron.once("exit", (code) => accept(code ?? 0));
  });
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  await server.close();
}
