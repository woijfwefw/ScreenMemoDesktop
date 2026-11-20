// 比较识别文字：bench-ocr.mjs 的 --out 结果之间互相比，或者和数据库里引擎实际存下的文字比。
// 相似度 = 1 - 编辑距离 / 较长一方的字数（先去掉所有空白）；字符召回 = 基准里的字符（按多重集）有多少在对方里出现，
// 衡量「还能不能搜到」。数据库只读打开。
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { args, fail, openReadOnly, round } from "./lib.mjs";

const usage = `
用法：node scripts/perf/compare-ocr.mjs [--base <基准.json>] [--db <screenmemo.db>] <结果.json>...

  <结果.json>       bench-ocr.mjs --out 写出的文件，可以给多个
  --base <file>     基准结果（例如改代码前跑的那份）；每个结果都和它比
  --db <file>       和数据库里存的 OCR 文字比（只读打开）。样本帧文件名要是「帧 id.扩展名」（例如 12718.webp），
                    这样才能对上 screenshots.id；只比 ocr_engine 和结果里引擎名相同的行
  --any-engine      和数据库比时不管 ocr_engine 是什么
--base 和 --db 至少给一个。
`;

const { values, positionals } = args({
  base: { type: "string" }, db: { type: "string" }, "any-engine": { type: "boolean" },
}, usage, { positionals: true });
if (!values.base && !values.db) fail("--base 和 --db 至少给一个（--help 看用法）");
if (positionals.length === 0 && !values.base) fail("至少给一个结果文件");

const strip = (text) => (text ?? "").replace(/\s+/g, "");

function distance(a, b) {
  if (a === b) return 0;
  const A = [...a];
  const B = [...b];
  let previous = new Uint32Array(B.length + 1);
  let current = new Uint32Array(B.length + 1);
  for (let j = 0; j <= B.length; j++) previous[j] = j;
  for (let i = 1; i <= A.length; i++) {
    current[0] = i;
    for (let j = 1; j <= B.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    [previous, current] = [current, previous];
  }
  return previous[B.length];
}

function similarity(a, b) {
  a = strip(a);
  b = strip(b);
  const longest = Math.max([...a].length, [...b].length);
  return longest === 0 ? 1 : 1 - distance(a, b) / longest;
}

function recall(reference, other) {
  const counts = new Map();
  for (const ch of strip(other)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let hit = 0;
  let total = 0;
  for (const ch of strip(reference)) {
    total += 1;
    const left = counts.get(ch) ?? 0;
    if (left > 0) {
      hit += 1;
      counts.set(ch, left - 1);
    }
  }
  return total ? hit / total : 1;
}

function load(path) {
  const full = resolve(path);
  if (!existsSync(full)) fail(`结果文件不存在：${full}`);
  const data = JSON.parse(readFileSync(full, "utf8").replace(/^﻿/, ""));
  if (!Array.isArray(data.texts)) fail(`${full} 不是 bench-ocr.mjs 的输出（没有 texts）`);
  return { label: data.summary?.name ? `${data.summary.name} (${basename(full)})` : basename(full), engine: data.summary?.engine, texts: new Map(data.texts.map((t) => [t.file, t.text])) };
}

/** reference 和 other 都是 Map<文件名, 文字>；只比两边都有的帧 */
function row(label, reference, other) {
  const sims = [];
  const recalls = [];
  for (const [file, text] of reference) {
    if (!other.has(file)) continue;
    sims.push(similarity(text, other.get(file)));
    recalls.push(recall(text, other.get(file)));
  }
  if (sims.length === 0) return { compare: label, frames: 0 };
  return {
    compare: label,
    frames: sims.length,
    identical: `${sims.filter((s) => s === 1).length}/${sims.length}`,
    meanSim: round(sims.reduce((a, b) => a + b, 0) / sims.length, 4),
    minSim: round(Math.min(...sims), 4),
    charRecall: round(recalls.reduce((a, b) => a + b, 0) / recalls.length, 4),
  };
}

const rows = [];
const runs = positionals.map(load);
if (values.base) {
  const base = load(values.base);
  for (const run of runs) rows.push(row(`${run.label} vs 基准 ${base.label}`, base.texts, run.texts));
  if (values.db) runs.unshift(base);
}
if (values.db) {
  const dbPath = resolve(values.db);
  if (!existsSync(dbPath)) fail(`数据库不存在：${dbPath}`);
  const db = openReadOnly(dbPath);
  try {
    const select = db.prepare("SELECT ocr_text, ocr_engine FROM screenshots WHERE id = ?");
    for (const run of runs) {
      const stored = new Map();
      for (const file of run.texts.keys()) {
        const id = Number(file.replace(/\.[^.]+$/, ""));
        if (!Number.isInteger(id)) continue;
        const found = select.get(id);
        if (!found || found.ocr_text == null) continue;
        if (!values["any-engine"] && run.engine && found.ocr_engine !== run.engine) continue;
        stored.set(file, found.ocr_text);
      }
      // 以数据库为基准：数据库里存的是引擎当时识别的结果
      rows.push(row(`${run.label} vs 数据库`, stored, run.texts));
    }
  } finally {
    db.close();
  }
}
console.table(rows);
