import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildDesktop() {
  const compiler = join(appDir, "node_modules", "typescript", "bin", "tsc");
  await new Promise((accept, reject) => {
    const child = spawn(process.execPath, [compiler, "-p", "tsconfig.desktop.json"], {
      cwd: appDir,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Desktop compilation failed (${signal ?? code})`));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDesktop();
}
