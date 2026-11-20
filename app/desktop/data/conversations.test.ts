/**
 * AI 助手页的会话栏（设计 R · P0）：升到 17 加的 pinned / source / deleted_at，list_conversations 的置顶和软删除、
 * search_conversations（标题 + 消息正文）、置顶、软删除 + 撤销 + 真正删除、整段导出的 Markdown。
 * 用临时数据目录里的新库（不碰真实的 %APPDATA%）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => ({ dir: "" }));
vi.mock("../shared/paths.js", () => ({ dataDir: () => tmp.dir, resourcesDir: () => tmp.dir }));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, SCHEMA_VERSION } from "../shared/db.js";
import { conversationMarkdown, exportFileName, exportMessageText, queryCommands } from "./queries.js";

const q = queryCommands;
const T = (d: number, h: number, m: number) => new Date(2026, 10, d, h, m).getTime();

beforeAll(() => {
  tmp.dir = mkdtempSync(join(tmpdir(), "sm-conv-test-"));
});

afterAll(() => {
  try {
    rmSync(tmp.dir, { recursive: true, force: true });
  } catch {
    /* Windows 上库文件可能还被占着 */
  }
});

/** 清空对话三张表，按给的顺序建对话（updated_at 依次变大），返回 id */
function seed(rows: { title: string; updatedAt: number; pinned?: boolean; source?: string | null; messages?: [string, string][] }[]): number[] {
  const db = openDatabase();
  try {
    db.exec("DELETE FROM ai_messages; DELETE FROM ai_tool_calls; DELETE FROM ai_conversations;");
    const conv = db.prepare("INSERT INTO ai_conversations (title, model, created_at, updated_at, pinned, source, context_json) VALUES (?, 'm', ?, ?, ?, ?, ?)");
    const msg = db.prepare("INSERT INTO ai_messages (conversation_id, role, content, parts_json, created_at) VALUES (?, ?, ?, ?, ?)");
    return rows.map((row) => {
      // 带一大段 context_json：新列排在它后面，列表要是回表就得顺着溢出页读
      const id = Number(conv.run(row.title, row.updatedAt - 1000, row.updatedAt, row.pinned ? 1 : 0, row.source ?? null, "x".repeat(20_000)).lastInsertRowid);
      (row.messages ?? []).forEach(([role, content], i) => msg.run(id, role, content, JSON.stringify([{ type: "tool-x", output: "秘密的工具结果 needle" }]), row.updatedAt - 900 + i));
      return id;
    });
  } finally {
    db.close();
  }
}

const titles = (page: any) => page.items.map((item: any) => item.title);

describe("升到 17：ai_conversations 加 pinned / source / deleted_at", () => {
  it("v16 的库（还没有这三列）：加上列和两个部分索引，老对话按没置顶、手动、没删除读；再开一次不重复做", () => {
    const path = join(tmp.dir, "v16.db");
    const raw = new DatabaseSync(path);
    raw.exec(`CREATE TABLE ai_conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL DEFAULT '', provider_id TEXT, model TEXT,
      summary TEXT, summary_tokens INTEGER NOT NULL DEFAULT 0, compaction_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, context_json TEXT);
      INSERT INTO ai_conversations (title, created_at, updated_at, context_json) VALUES ('老对话', 1, 2, '[]');
      PRAGMA user_version = 16;`);
    raw.close();
    for (let i = 0; i < 2; i++) {
      const db = openDatabase(path);
      try {
        expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(SCHEMA_VERSION);
        expect(db.prepare("SELECT pinned, source, deleted_at FROM ai_conversations").get()).toEqual({ pinned: 0, source: null, deleted_at: null });
        const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ai_conversations' ORDER BY name").all().map((r) => r.name);
        expect(indexes).toEqual(expect.arrayContaining(["idx_ai_conv_deleted", "idx_ai_conv_list"]));
      } finally {
        db.close();
      }
    }
  });

  it("老进程把版本写回 16 后再开库：照样空转、版本回到最新", () => {
    const path = join(tmp.dir, "pingpong.db");
    openDatabase(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 16");
    raw.close();
    const db = openDatabase(path);
    try {
      expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });
});

describe("list_conversations", () => {
  let ids: number[];
  beforeEach(() => {
    ids = seed([
      { title: "最早", updatedAt: T(10, 9, 0), pinned: true },
      { title: "第二", updatedAt: T(11, 9, 0) },
      { title: "第三", updatedAt: T(12, 9, 0), source: "ask:timeline" },
      { title: "第四", updatedAt: T(13, 9, 0) },
      { title: "最新", updatedAt: T(14, 9, 0), pinned: true },
    ]);
  });

  it("行带 pinned / source；第一页另带全部置顶的（按 updated_at 倒序）", () => {
    const page = q.list_conversations({ limit: 2 });
    expect(titles(page)).toEqual(["最新", "第四"]);
    expect(page.items[0]).toMatchObject({ pinned: true, source: null, messageCount: 0 });
    expect(page.pinned.map((item: any) => item.title)).toEqual(["最新", "最早"]);
    expect(page.hasMore).toBe(true);
    const next = q.list_conversations({ limit: 2, beforeUpdatedAt: page.nextCursor.updatedAt, beforeId: page.nextCursor.id });
    expect(titles(next)).toEqual(["第三", "第二"]);
    expect(next.items[0].source).toBe("ask:timeline");
    // 翻页、按标题筛的不再带置顶数组
    expect(next.pinned).toBeUndefined();
    expect(q.list_conversations({ query: "第" }).pinned).toBeUndefined();
  });

  it("软删除的不返回（列表、置顶数组、按 id 恢复上次打开的对话）", () => {
    q.soft_delete_conversation({ conversationId: ids[4] });
    q.soft_delete_conversation({ conversationId: ids[1] });
    const page = q.list_conversations({});
    expect(titles(page)).toEqual(["第四", "第三", "最早"]);
    expect(page.pinned.map((item: any) => item.title)).toEqual(["最早"]);
    expect(q.list_conversations({ conversationId: ids[4] }).items).toEqual([]);
    expect(q.list_conversations({ conversationId: ids[0] }).items.map((item: any) => item.title)).toEqual(["最早"]);
  });

  it("同一毫秒更新的对话按 id 接着翻，不丢不重", () => {
    seed(Array.from({ length: 5 }, (_, i) => ({ title: `同时${i}`, updatedAt: T(14, 10, 0) })));
    const seen: string[] = [];
    let page = q.list_conversations({ limit: 2 });
    seen.push(...titles(page));
    while (page.nextCursor) {
      page = q.list_conversations({ limit: 2, beforeUpdatedAt: page.nextCursor.updatedAt, beforeId: page.nextCursor.id });
      seen.push(...titles(page));
    }
    expect(seen).toEqual(["同时4", "同时3", "同时2", "同时1", "同时0"]);
  });

  it("列表、置顶、翻页、按标题搜只读覆盖索引 idx_ai_conv_list：不回表读 context_json 后面的列，也不另外排序", () => {
    // 和 queries.ts 的 CONVERSATION_COLUMNS 同样的写法
    const columns = `c.id, c.title, c.model, c.updated_at, c.pinned, c.source,
      (SELECT count(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS message_count`;
    const order = "ORDER BY c.updated_at DESC, c.id DESC LIMIT 31";
    const db = openDatabase();
    try {
      const plans = [
        `WHERE c.deleted_at IS NULL ${order}`,
        `WHERE c.deleted_at IS NULL AND (c.updated_at, c.id) < (5, 5) ${order}`,
        `WHERE c.deleted_at IS NULL AND c.pinned <> 0 ${order}`,
        `WHERE c.deleted_at IS NULL AND instr(lower(c.title), 'x') > 0 ${order}`,
      ].map((where) => db.prepare(`EXPLAIN QUERY PLAN SELECT ${columns} FROM ai_conversations c ${where}`).all().map((row) => String(row.detail)));
      for (const plan of plans) {
        const text = plan.join(" | ");
        expect(text).toMatch(/SCAN c USING COVERING INDEX idx_ai_conv_list|SEARCH c USING COVERING INDEX idx_ai_conv_list/);
        expect(text).toMatch(/SEARCH m USING COVERING INDEX idx_ai_msg_conv/);
        // 「USING INDEX」（不带 COVERING）= 要回表
        expect(text).not.toMatch(/TEMP B-TREE|USING INDEX idx_ai_conv_list|USING INDEX idx_ai_conv_updated/);
      }
    } finally {
      db.close();
    }
  });
});

describe("search_conversations", () => {
  let ids: number[];
  beforeEach(() => {
    ids = seed([
      { title: "周报", updatedAt: T(10, 9, 0), messages: [["user", "帮我写周报"], ["assistant", "好的，[frame:12] 里有 Figma"]] },
      { title: "Coursera 测验", updatedAt: T(11, 9, 0), messages: [["user", "Week 4 eigenvalues quiz"]] },
      { title: "Москва", updatedAt: T(12, 9, 0), messages: [["user", "ПРИВЕТ мир"]] },
      { title: "百分比", updatedAt: T(13, 9, 0), messages: [["user", "增长 50% 左右"], ["assistant", "snake_case 写法"]] },
      { title: "别的", updatedAt: T(14, 9, 0), messages: [["assistant", "无关"]] },
    ]);
  });

  it("标题或消息正文里有这个词；ASCII 不分大小写；最新的在前", () => {
    expect(titles(q.search_conversations({ query: "周报" }))).toEqual(["周报"]);
    expect(titles(q.search_conversations({ query: "figma" }))).toEqual(["周报"]);
    expect(titles(q.search_conversations({ query: "EIGENVALUES" }))).toEqual(["Coursera 测验"]);
    expect(titles(q.search_conversations({ query: "coursera" }))).toEqual(["Coursera 测验"]);
  });

  it("非 ASCII 的大小写也折叠（西里尔字母）", () => {
    expect(titles(q.search_conversations({ query: "привет" }))).toEqual(["Москва"]);
    expect(titles(q.search_conversations({ query: "МОСКВА" }))).toEqual(["Москва"]);
  });

  it("% 和 _ 按字面匹配", () => {
    expect(titles(q.search_conversations({ query: "50%" }))).toEqual(["百分比"]);
    expect(titles(q.search_conversations({ query: "%" }))).toEqual(["百分比"]);
    expect(titles(q.search_conversations({ query: "e_c" }))).toEqual(["百分比"]);
  });

  it("不搜工具调用和结果（parts_json），不返回软删除的", () => {
    expect(titles(q.search_conversations({ query: "needle" }))).toEqual([]);
    q.soft_delete_conversation({ conversationId: ids[0] });
    expect(titles(q.search_conversations({ query: "周报" }))).toEqual([]);
  });

  it("按 updated_at 翻页；空词等于列表", () => {
    const first = q.search_conversations({ query: "", limit: 2 });
    expect(titles(first)).toEqual(["别的", "百分比"]);
    const page = q.search_conversations({ query: "o", limit: 1 });
    expect(titles(page)).toEqual(["Coursera 测验"]);
    expect(page.hasMore).toBe(false);
    const many = q.search_conversations({ query: "的", limit: 1 });
    expect(titles(many)).toEqual(["别的"]);
    const rest = q.search_conversations({ query: "的", limit: 5, beforeUpdatedAt: many.nextCursor.updatedAt, beforeId: many.nextCursor.id });
    expect(titles(rest)).toEqual(["周报"]);
  });
});

describe("置顶、软删除、撤销、真正删除", () => {
  it("置顶不改 updated_at；对话不存在 / 已删除时报错", () => {
    const [id] = seed([{ title: "a", updatedAt: T(14, 9, 0) }]);
    q.set_conversation_pinned({ conversationId: id, pinned: true });
    expect(q.list_conversations({}).items[0]).toMatchObject({ pinned: true, updatedAt: T(14, 9, 0) });
    q.set_conversation_pinned({ conversationId: id, pinned: false });
    expect(q.list_conversations({}).items[0].pinned).toBe(false);
    expect(() => q.set_conversation_pinned({ conversationId: 9999, pinned: true })).toThrow("会话不存在");
    q.soft_delete_conversation({ conversationId: id });
    expect(() => q.set_conversation_pinned({ conversationId: id, pinned: true })).toThrow("会话不存在");
  });

  it("软删除可以撤销；删两次不报错；不存在的报错", () => {
    const [id] = seed([{ title: "a", updatedAt: T(14, 9, 0), messages: [["user", "hi"]] }]);
    q.soft_delete_conversation({ conversationId: id });
    q.soft_delete_conversation({ conversationId: id });
    expect(q.list_conversations({}).items).toEqual([]);
    expect(q.undo_delete_conversation({ conversationId: id })).toEqual({ restored: true });
    expect(q.list_conversations({}).items.map((item: any) => item.id)).toEqual([id]);
    expect(q.undo_delete_conversation({ conversationId: id })).toEqual({ restored: false });
    expect(() => q.soft_delete_conversation({ conversationId: 9999 })).toThrow("会话不存在");
  });

  it("purge 按 id：只删还在软删除状态的，连消息和工具调用留痕；撤销过的、没删的不动", () => {
    const [a, b, c] = seed([
      { title: "a", updatedAt: T(14, 9, 0), messages: [["user", "1"]] },
      { title: "b", updatedAt: T(14, 9, 1), messages: [["user", "2"]] },
      { title: "c", updatedAt: T(14, 9, 2), messages: [["user", "3"]] },
    ]);
    q.save_tool_call({ conversationId: a, call: { toolName: "search", argumentsJson: '{"q":"秘密"}' } });
    q.save_tool_call({ conversationId: b, call: { toolName: "search", argumentsJson: "{}" } });
    q.soft_delete_conversation({ conversationId: a });
    q.soft_delete_conversation({ conversationId: b });
    q.undo_delete_conversation({ conversationId: b });
    expect(q.purge_deleted_conversations({ ids: [a, b, c] })).toEqual({ purged: 1 });
    const db = openDatabase();
    try {
      expect(db.prepare("SELECT id FROM ai_conversations ORDER BY id").all().map((r) => Number(r.id))).toEqual([b, c]);
      expect(db.prepare("SELECT count(*) AS n FROM ai_messages WHERE conversation_id = ?").get(a)!.n).toBe(0);
      expect(db.prepare("SELECT count(*) AS n FROM ai_tool_calls WHERE conversation_id = ?").get(a)!.n).toBe(0);
      expect(db.prepare("SELECT count(*) AS n FROM ai_tool_calls WHERE conversation_id = ?").get(b)!.n).toBe(1);
    } finally {
      db.close();
    }
    expect(q.purge_deleted_conversations({ ids: [] })).toEqual({ purged: 0 });
  });

  it("purge 不给 id：全部软删除的；deletedBefore 只清那之前删的（启动时不碰这次刚删、还能撤销的）", () => {
    const [a, b] = seed([{ title: "a", updatedAt: T(14, 9, 0) }, { title: "b", updatedAt: T(14, 9, 1) }]);
    const db = openDatabase();
    try {
      db.prepare("UPDATE ai_conversations SET deleted_at = ? WHERE id = ?").run(1_000, a);
      db.prepare("UPDATE ai_conversations SET deleted_at = ? WHERE id = ?").run(5_000, b);
    } finally {
      db.close();
    }
    expect(q.purge_deleted_conversations({ deletedBefore: 2_000 })).toEqual({ purged: 1 });
    expect(q.undo_delete_conversation({ conversationId: a })).toEqual({ restored: false });
    expect(q.purge_deleted_conversations({})).toEqual({ purged: 1 });
    expect(q.list_conversations({}).items).toEqual([]);
  });

  it("delete_conversation（立即删）也删工具调用留痕", () => {
    const [id] = seed([{ title: "a", updatedAt: T(14, 9, 0), messages: [["user", "1"]] }]);
    q.save_tool_call({ conversationId: id, call: { toolName: "search", argumentsJson: '{"q":"秘密"}' } });
    q.delete_conversation({ conversationId: id });
    const db = openDatabase();
    try {
      expect(db.prepare("SELECT count(*) AS n FROM ai_tool_calls").get()!.n).toBe(0);
      expect(db.prepare("SELECT count(*) AS n FROM ai_messages").get()!.n).toBe(0);
    } finally {
      db.close();
    }
  });

  it("create_conversation 只收短的来源标记", () => {
    seed([]);
    const asked = q.create_conversation({ title: "", source: "ask:timeline" });
    const odd = q.create_conversation({ title: "", source: "<script>" });
    const plain = q.create_conversation({ title: "" });
    const sources = Object.fromEntries(q.list_conversations({}).items.map((item: any) => [item.id, item.source]));
    expect(sources).toEqual({ [asked]: "ask:timeline", [odd]: null, [plain]: null });
  });
});

describe("整段导出", () => {
  it("conversation_export：标题、起止时间和模型，每条消息一节（换天写日期），按界面语言的小标题；文件名去掉非法字符", () => {
    const [id] = seed([{
      title: "周报: v2/v3?",
      updatedAt: T(16, 16, 0),
      messages: [["user", "本周 [app: Figma|com.figma] 做了什么？"], ["assistant", "看了 [frame:12]。\n\n```followups-v1\n[\"再问\"]\n```\n"]],
    }]);
    const db = openDatabase();
    try {
      db.prepare("UPDATE ai_messages SET created_at = ? WHERE content LIKE '本周%'").run(T(15, 23, 50));
      db.prepare("UPDATE ai_messages SET created_at = ? WHERE role = 'assistant'").run(T(16, 0, 5));
    } finally {
      db.close();
    }
    const doc = q.conversation_export({ conversationId: id, labels: { user: "You", assistant: "AI", untitled: "New chat" } });
    expect(doc.fileName).toBe("周报 v2 v3.md");
    expect(doc.markdown).toBe([
      "# 周报: v2/v3?",
      "",
      "2026-11-15 23:50 – 2026-11-16 00:05 · m",
      "",
      "## You · 23:50",
      "",
      "本周 Figma 做了什么？",
      "",
      "## AI · 2026-11-16 00:05",
      "",
      "看了 [frame:12]。",
      "",
    ].join("\n"));
  });

  it("软删除的、不存在的不导出", () => {
    const [id] = seed([{ title: "a", updatedAt: T(14, 9, 0) }]);
    q.soft_delete_conversation({ conversationId: id });
    expect(() => q.conversation_export({ conversationId: id })).toThrow("会话不存在");
    expect(() => q.conversation_export({ conversationId: "x" })).toThrow("会话不存在");
  });

  it("正文：去掉 followups-v1（含没写完的），应用标记只留名字，代码块里的不动", () => {
    expect(exportMessageText("答案\n\n```followups-v1\n[\"a\"]")).toBe("答案");
    expect(exportMessageText("[app: 微信] 和 [app:Chrome|chrome.exe]\n\n```js\nconst x = \"[app: keep]\";\n```")).toBe(
      "微信 和 Chrome\n\n```js\nconst x = \"[app: keep]\";\n```",
    );
  });

  it("正文：timeline-v1（时间带的范围 JSON）也去掉，和复制 / 单条导出一致；名字只是像的代码块不动", () => {
    expect(exportMessageText('结论。\n\n```timeline-v1\n{"start":"2026-11-09","end":"2026-11-15"}\n```\n\n后文。')).toBe("结论。\n\n后文。");
    expect(exportMessageText('结论。\n\n~~~ Timeline-V1\n{}\n~~~')).toBe("结论。");
    expect(exportMessageText("结论。\n\n```timeline-v1-notes\nkeep\n```")).toBe("结论。\n\n```timeline-v1-notes\nkeep\n```");
  });

  it("没有标题用「新对话」，没有正文的消息（只有工具调用）不写", () => {
    const md = conversationMarkdown({ title: " ", model: null, createdAt: T(16, 9, 0) }, [
      { role: "user", content: "hi", createdAt: T(16, 9, 0) },
      { role: "assistant", content: "", createdAt: T(16, 9, 1) },
      { role: "assistant", content: "ok", createdAt: T(16, 9, 2) },
    ]);
    expect(md).toBe("# 新对话\n\n2026-11-16 09:00–09:02\n\n## 你 · 09:00\n\nhi\n\n## AI · 09:02\n\nok\n");
  });

  it("文件名：保留名、结尾的点、过长", () => {
    expect(exportFileName("CON")).toBe("_CON.md");
    expect(exportFileName("报告...")).toBe("报告.md");
    expect(exportFileName("")).toBe("chat.md");
    expect(exportFileName("长".repeat(200))).toBe(`${"长".repeat(80)}.md`);
  });
});

describe("「模型上下文」的原文（ai_context_texts，升到 18）", () => {
  /** 合法的 hash：14 位十六进制 + "-" + body 的 UTF-8 字节数（同 src/ai/contextManifest.ts textHash 的写法） */
  const hashOf = (body: string, seed = "0123456789abcd") => `${seed}-${Buffer.byteLength(body, "utf8")}`;
  const rows = (id?: number) => {
    const db = openDatabase();
    try {
      return db.prepare(`SELECT conversation_id AS c, hash, kind, body FROM ai_context_texts${id == null ? "" : " WHERE conversation_id = ?"} ORDER BY id`)
        .all(...(id == null ? [] : [id]))
        .map((r) => ({ c: Number(r.c), hash: r.hash, kind: r.kind, body: r.body }));
    } finally {
      db.close();
    }
  };
  beforeEach(() => {
    const db = openDatabase();
    try {
      db.exec("DELETE FROM ai_context_texts");
    } finally {
      db.close();
    }
  });

  it("存了再读：按对话、按 hash；同一个 hash 再存一次不重复（INSERT OR IGNORE）；别的对话读不到", () => {
    const [a, b] = seed([{ title: "a", updatedAt: T(14, 9, 0) }, { title: "b", updatedAt: T(14, 9, 1) }]);
    const system = { hash: hashOf("给 AI 的说明"), kind: "system", body: "给 AI 的说明" };
    const tools = { hash: hashOf('[{"name":"x"}]', "fedcba98765432"), kind: "tools", body: '[{"name":"x"}]' };
    q.save_context_texts({ conversationId: a, texts: [system, tools] });
    q.save_context_texts({ conversationId: a, texts: [system] });
    expect(rows(a)).toHaveLength(2);
    expect(q.load_context_texts({ conversationId: a, hashes: [system.hash, tools.hash, "ffffffffffffff-1", "bad"] })).toEqual(
      expect.arrayContaining([system, tools]),
    );
    expect(q.load_context_texts({ conversationId: a, hashes: [system.hash] })).toEqual([system]);
    expect(q.load_context_texts({ conversationId: b, hashes: [system.hash] })).toEqual([]);
    expect(q.load_context_texts({ conversationId: a, hashes: [] })).toEqual([]);
  });

  it("拒收：对话不存在、kind 不在白名单、hash 写法不对或字节数对不上、超过 256 KB、一次超过 16 条（整批不写）", () => {
    const [a] = seed([{ title: "a", updatedAt: T(14, 9, 0) }]);
    const ok = { hash: hashOf("x"), kind: "system", body: "x" };
    expect(() => q.save_context_texts({ conversationId: 9999, texts: [ok] })).toThrow("会话不存在");
    expect(() => q.save_context_texts({ conversationId: a, texts: [ok, { ...ok, kind: "summary" }] })).toThrow();
    expect(() => q.save_context_texts({ conversationId: a, texts: [{ ...ok, hash: "XYZ-1" }] })).toThrow();
    expect(() => q.save_context_texts({ conversationId: a, texts: [{ ...ok, hash: hashOf("xy") }] })).toThrow();
    const big = "中".repeat(90_000); // 270,000 字节
    expect(() => q.save_context_texts({ conversationId: a, texts: [{ hash: hashOf(big), kind: "tools", body: big }] })).toThrow("原文太长");
    const many = Array.from({ length: 17 }, (_, i) => ({ hash: hashOf(`t${i}`, `${String(i).padStart(2, "0")}0000000000aa`), kind: "tools", body: `t${i}` }));
    expect(() => q.save_context_texts({ conversationId: a, texts: many })).toThrow();
    expect(rows()).toEqual([]);
    // 正好 256 KB 的收
    const edge = "a".repeat(256 * 1024);
    q.save_context_texts({ conversationId: a, texts: [{ hash: hashOf(edge), kind: "cli-base", body: edge }] });
    expect(rows(a)).toHaveLength(1);
    expect(() => q.load_context_texts({ conversationId: a, hashes: Array.from({ length: 33 }, (_, i) => hashOf("x", `${String(i).padStart(2, "0")}000000000000`)) })).toThrow();
  });

  it("立即删除、purge 都把这个对话的原文一起删掉，别的对话的不动", () => {
    const [a, b, c] = seed([
      { title: "a", updatedAt: T(14, 9, 0) },
      { title: "b", updatedAt: T(14, 9, 1) },
      { title: "c", updatedAt: T(14, 9, 2) },
    ]);
    for (const id of [a, b, c]) q.save_context_texts({ conversationId: id, texts: [{ hash: hashOf(`s${id}`), kind: "system", body: `s${id}` }] });
    q.delete_conversation({ conversationId: a });
    q.soft_delete_conversation({ conversationId: b });
    expect(rows(b)).toHaveLength(1);
    expect(q.purge_deleted_conversations({ ids: [b] })).toEqual({ purged: 1 });
    expect(rows().map((r) => r.c)).toEqual([c]);
  });
});
