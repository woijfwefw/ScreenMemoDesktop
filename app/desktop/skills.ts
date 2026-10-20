import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { dataDir } from './shared/paths.js';

const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SKILL_BODY_CHARS = 20_000;

interface SkillMetadata {
  name: string;
  description: string;
  enabled: boolean;
  files: string[];
  updatedAt: number;
}

interface SkillContent {
  name: string;
  description: string;
  path: string;
  content: string;
  files: string[];
}

export function skillsDir(): string {
  const root = join(dataDir(), 'skills');
  mkdirSync(root, { recursive: true });
  return root;
}

function readState(): Set<string> {
  try {
    const state = JSON.parse(readFileSync(join(skillsDir(), '.screenmemo_skills_state.json'), 'utf8'));
    if (!Array.isArray(state.disabled) || state.disabled.some((name: unknown) => typeof name !== 'string')) {
      return new Set();
    }
    return new Set(state.disabled);
  } catch {
    return new Set();
  }
}

function writePrivate(path: string, content: string): void {
  const tmp = join(dirname(path), `${basename(path, extname(path))}.tmp`);
  writeFileSync(tmp, content, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function writeState(disabled: Set<string>): void {
  writePrivate(
    join(skillsDir(), '.screenmemo_skills_state.json'),
    JSON.stringify({ disabled: [...disabled].sort() }, null, 2),
  );
}

function safeName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 80 || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error('Skill 名称只能包含字母、数字、点、短横线和下划线');
  }
  return name;
}

function skillDirectory(value: string): string {
  const root = resolve(skillsDir());
  const target = resolve(root, safeName(value));
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error('Skill 文件路径越界');
  }
  return target;
}

function safeRelative(value: string): string {
  const path = value.trim();
  if (!path || isAbsolute(path)) throw new Error('Skill 文件路径无效');
  if ((process.platform === 'win32' && /^[A-Za-z]:/.test(path))
    || path.split(process.platform === 'win32' ? /[\\/]/ : /\//).some((part) => part === '.' || part === '..')) {
    throw new Error('Skill 文件路径越界');
  }
  return path;
}

function frontmatter(content: string): { name: string; description: string; body: string } {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') throw new Error('SKILL.md 必须以 YAML frontmatter 开头');
  let name = '';
  let description = '';
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '---') {
      end = i;
      break;
    }
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim().replace(/^['"]+|['"]+$/g, '').trim();
    if (key === 'name') name = value;
    if (key === 'description') description = value;
  }
  if (end < 0) throw new Error('SKILL.md frontmatter 未结束');
  name = safeName(name);
  if (!description) throw new Error('SKILL.md 缺少 description');
  return { name, description, body: lines.slice(end + 1).join('\n').trim() };
}

function compareNames(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

function listFiles(dir: string): string[] {
  const files: string[] = [];
  function visit(current: string, depth: number): void {
    if (depth > 8 || files.length >= 100) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path, depth + 1);
      else if (entry.isFile()) files.push(relative(dir, path).replace(/\\/g, '/'));
    }
  }
  visit(dir, 0);
  return files.sort((a, b) => a === 'SKILL.md' ? -1 : b === 'SKILL.md' ? 1 : compareNames(a, b));
}

function metadataFor(dir: string, disabled: Set<string>): SkillMetadata | undefined {
  try {
    const path = join(dir, 'SKILL.md');
    const { name, description } = frontmatter(readFileSync(path, 'utf8'));
    return {
      name,
      description,
      enabled: !disabled.has(name),
      files: listFiles(dir),
      updatedAt: Math.trunc(statSync(path).mtimeMs),
    };
  } catch {
    return undefined;
  }
}

function listSkills(): SkillMetadata[] {
  const root = skillsDir();
  const disabled = readState();
  const skills: SkillMetadata[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const metadata = metadataFor(join(root, entry.name), disabled);
    if (metadata) skills.push(metadata);
  }
  return skills.sort((a, b) => compareNames(a.name, b.name));
}

function saveSkill(content: string): SkillMetadata {
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) throw new Error('SKILL.md 超过 512 KB');
  const { name } = frontmatter(content);
  const dir = skillDirectory(name);
  mkdirSync(dir, { recursive: true });
  writePrivate(join(dir, 'SKILL.md'), content);
  const metadata = metadataFor(dir, readState());
  if (!metadata) throw new Error('Skill 保存后解析失败');
  return metadata;
}

function setSkillEnabled(value: string, enabled: boolean): void {
  const name = safeName(value);
  const path = join(skillDirectory(name), 'SKILL.md');
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error('Skill 不存在');
  const disabled = readState();
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  writeState(disabled);
}

function deleteSkill(value: string): void {
  const name = safeName(value);
  const dir = skillDirectory(name);
  if (existsSync(dir) && statSync(dir).isDirectory()) rmSync(dir, { recursive: true });
  const disabled = readState();
  disabled.delete(name);
  writeState(disabled);
}

function readSkill(value: string, requestedPath?: string | null): SkillContent {
  const name = safeName(value);
  const dir = skillDirectory(name);
  let raw: string;
  try {
    raw = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  } catch {
    throw new Error('Skill 不存在');
  }
  const { description, body } = frontmatter(raw);
  const requested = requestedPath?.trim() ?? '';
  let shownPath = 'SKILL.md';
  let content = body;
  if (requested && requested !== 'SKILL.md') {
    const rel = safeRelative(requested);
    const target = join(dir, rel);
    let metadata;
    try {
      metadata = statSync(target);
    } catch {
      throw new Error('Skill 文件不存在');
    }
    if (!metadata.isFile() || metadata.size > MAX_SKILL_FILE_BYTES) throw new Error('Skill 文件不可读取或过大');
    shownPath = rel.replace(/\\/g, '/');
    content = readFileSync(target, 'utf8');
  }
  const chars = Array.from(content);
  if (chars.length > MAX_SKILL_BODY_CHARS) content = `${chars.slice(0, MAX_SKILL_BODY_CHARS).join('')}\n…`;
  return { name, description, path: shownPath, content, files: listFiles(dir) };
}

export const skillCommands: Record<string, (args: any) => any> = {
  list_ai_skills: () => listSkills(),
  save_ai_skill: ({ content }) => saveSkill(content),
  set_ai_skill_enabled: ({ name, enabled }) => setSkillEnabled(name, enabled),
  delete_ai_skill: ({ name }) => deleteSkill(name),
  read_ai_skill: ({ name, path }) => readSkill(name, path),
};
