/**
 * 测试用：把 server.ts + protocol.ts 用 typescript.transpileModule 转成 ESM，放进一个临时目录，返回 server.js 的绝对路径，
 * 给 configureCliBridge({ nodePath: process.execPath, scriptPath }) 或直接 spawn 用。只转语法、不做类型检查（约 100 ms），
 * 不碰 dist-desktop（正在跑的开发版用它）。
 *
 * 目录结构和 dist-desktop / 发行版一致：<dir>/package.json（{type:"module"}，带版本号）+ <dir>/desktop/cli-bridge/{server,protocol}.js，
 * 所以 server.js 按 ../../package.json 读到的版本是 0.0.0-test。只能在源码目录里用（编译后的这个文件旁边没有 .ts）。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const TEST_BRIDGE_VERSION = "0.0.0-test";

/** 转好的 server.js 的绝对路径。outDir 不给时新建一个临时目录（调用方负责删） */
export function transpileBridgeScript(outDir: string = mkdtempSync(join(tmpdir(), "smcli-script-"))): string {
  const source = dirname(fileURLToPath(import.meta.url));
  const target = join(outDir, "desktop", "cli-bridge");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify({ type: "module", version: TEST_BRIDGE_VERSION })}\n`);
  for (const name of ["protocol", "server"]) {
    const { outputText } = ts.transpileModule(readFileSync(join(source, `${name}.ts`), "utf8"), {
      fileName: `${name}.ts`,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(target, `${name}.js`), outputText);
  }
  return join(target, "server.js");
}
