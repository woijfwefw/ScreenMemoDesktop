import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "./paths.js";

/**
 * 17：ai_conversations 加 pinned / source / deleted_at（AI 助手页的会话栏：置顶、对话从哪来、软删除 + 10 秒撤销）
 * 和两个只收这张小表的部分索引。加列不改写已有行，建索引只读这张表本行的前几列（不碰 context_json 的溢出页），不扫大表。
 * 18：ai_context_texts（「模型上下文」的大段原文：给 AI 的说明、工具目录，同一对话按 hash 去重，跟着对话一起删）。
 * 只建一张新表；升上来时清掉老版本删对话时留下的孤儿行（只读这张小表），不改写已有行。
 * 19：screenshots 加 ocr_failures（OCR 识别失败的次数）和两个索引，见 migrateOcrQueue。
 *
 * 导出给测试用：断言「开库后是最新版本」时写 toBe(SCHEMA_VERSION)，以后升版本不用再改这些测试。
 */
export const SCHEMA_VERSION = 19;

/** 平时等别的连接（引擎、宿主、数据 worker）放开写锁的上限 */
const BUSY_TIMEOUT_MS = 5000;

/**
 * 库版本比 SCHEMA_VERSION 低时，开库等写锁的上限。升级的那次启动，引擎、宿主、数据 worker 谁先开库，谁就在写锁里做一次性迁移，
 * 大库上远不止 5 秒：比如 f333589（11-14）之前写的 v15 库没有 idx_screenshots_app_time（那次加索引没升版本），
 * 建它要把每行带 OCR 全文的 screenshots 整表读一遍，50 万帧冷缓存 8–12 s。别的连接这时开库要等它做完，
 * 不能等满 5 秒就报 database is locked（引擎会在 new Store() 退出，这次启动录不了屏）。
 * 只在升级没做完时用：拿到写锁就改回 BUSY_TIMEOUT_MS，库已是新版本时开库不受影响。
 */
const UPGRADE_BUSY_TIMEOUT_MS = 10 * 60_000;

export function openDatabase(path = join(dataDir(), "screenmemo.db")): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // busy_timeout 要最先设：journal_mode 这一句也要拿锁，别的连接（引擎、宿主、数据 worker）正写着时，
    // 没设忙等就会立刻报 database is locked
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`);
    migrate(db, path);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function hasIndex(db: DatabaseSync, index: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) !== undefined;
}

function userVersion(db: DatabaseSync): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
}

function migrate(db: DatabaseSync, path: string): void {
  // 写锁外读到的版本（WAL 下别的连接正做着升级、还没提交时，读到的还是老版本）
  const seen = userVersion(db);
  prefetchIdGapIndex(db, seen);
  // 还没升级：别的连接可能正占着写锁做这次升级，等它做完（拿到锁后看到已是新版本，下面的步骤都是空转）
  const upgrading = seen < SCHEMA_VERSION;
  if (upgrading) db.exec(`PRAGMA busy_timeout = ${UPGRADE_BUSY_TIMEOUT_MS}`);
  try {
    db.exec("BEGIN IMMEDIATE");
  } finally {
    if (upgrading) db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
  try {
    const version = userVersion(db);
    if (version < 3) {
      db.exec(`
        DROP TRIGGER IF EXISTS screenshots_ai;
        DROP TRIGGER IF EXISTS screenshots_ad;
        DROP TRIGGER IF EXISTS screenshots_au;
        DROP TABLE IF EXISTS screenshots_fts;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        platform TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS screenshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL REFERENCES devices(id),
        captured_at INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        app_id TEXT,
        window_title TEXT,
        ocr_text TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        ocr_engine TEXT,
        file_size INTEGER NOT NULL DEFAULT 0,
        ocr_regions TEXT,
        history_compressed INTEGER NOT NULL DEFAULT 0,
        ocr_failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_screenshots_time ON screenshots(device_id, captured_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshots_hash ON screenshots(content_hash);
    `);

    if (!hasColumn(db, "screenshots", "starred")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE screenshots ADD COLUMN note TEXT;
      `);
    }
    if (!hasColumn(db, "screenshots", "ocr_engine")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN ocr_engine TEXT;
        UPDATE screenshots SET ocr_engine = 'vision' WHERE ocr_text IS NOT NULL;
      `);
    }

    if (hasTable(db, "segments") && !hasColumn(db, "segments", "merged_into_id")) {
      db.exec(`
        ALTER TABLE segments ADD COLUMN merge_attempted INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merged_into_id INTEGER;
        ALTER TABLE segments ADD COLUMN merge_prev_id INTEGER;
        ALTER TABLE segments ADD COLUMN merge_decision_reason TEXT;
        ALTER TABLE segments ADD COLUMN merge_forced INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merge_decision_at INTEGER;
      `);
    }
    if (hasTable(db, "segments") && !hasColumn(db, "segments", "merged_flag")) {
      db.exec(`
        ALTER TABLE segments ADD COLUMN merged_flag INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE segments ADD COLUMN merge_decision_json TEXT;
        CREATE INDEX IF NOT EXISTS idx_segments_merged_into ON segments(merged_into_id);
      `);
    }

    if (!hasColumn(db, "screenshots", "ocr_regions")) {
      db.exec(`
        ALTER TABLE screenshots ADD COLUMN ocr_regions TEXT;
        UPDATE screenshots SET ocr_engine = NULL
        WHERE ocr_engine IS NOT NULL AND ocr_engine != 'failed';
      `);
    }

    if (!hasColumn(db, "screenshots", "file_size")) {
      db.exec("ALTER TABLE screenshots ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0");
      if (path !== ":memory:") {
        const update = db.prepare("UPDATE screenshots SET file_size = ? WHERE id = ?");
        for (const row of db.prepare("SELECT id, file_path FROM screenshots").all()) {
          let size: number;
          try {
            size = statSync(join(dirname(path), String(row.file_path))).size;
          } catch {
            continue;
          }
          update.run(size, row.id);
        }
      }
    }

    if (!hasColumn(db, "screenshots", "history_compressed")) {
      db.exec("ALTER TABLE screenshots ADD COLUMN history_compressed INTEGER NOT NULL DEFAULT 0");
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_screenshots_starred
        ON screenshots(starred) WHERE starred = 1;
      -- 按应用的查询（应用页统计 / 近 30 天 / 最近一帧、app_days、frames_in_range(appId)）原来都是全表扫描。
      -- 带上 file_size 让应用统计变成覆盖索引扫描：30 万帧时 app_stats 从约 1.9 s 降到约 40 ms。
      -- f333589 加它时没升版本：之前写的库第一次用新版本打开时在这里建，整表读一遍，大库冷缓存要 5–12 s，
      -- 别的连接开库等它建完（UPGRADE_BUSY_TIMEOUT_MS）
      CREATE INDEX IF NOT EXISTS idx_screenshots_app_time
        ON screenshots(app_id, captured_at, file_size);
      CREATE VIRTUAL TABLE IF NOT EXISTS screenshots_fts USING fts5(
        ocr_text,
        window_title,
        note,
        content='screenshots',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS screenshots_ai AFTER INSERT ON screenshots BEGIN
        INSERT INTO screenshots_fts(rowid, ocr_text, window_title, note)
        VALUES (new.id, new.ocr_text, new.window_title, new.note);
      END;
      CREATE TRIGGER IF NOT EXISTS screenshots_ad AFTER DELETE ON screenshots BEGIN
        INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title, note)
        VALUES ('delete', old.id, old.ocr_text, old.window_title, old.note);
      END;
      CREATE TRIGGER IF NOT EXISTS screenshots_au AFTER UPDATE ON screenshots BEGIN
        INSERT INTO screenshots_fts(screenshots_fts, rowid, ocr_text, window_title, note)
        VALUES ('delete', old.id, old.ocr_text, old.window_title, old.note);
        INSERT INTO screenshots_fts(rowid, ocr_text, window_title, note)
        VALUES (new.id, new.ocr_text, new.window_title, new.note);
      END;
    `);

    if (version < 3) {
      db.exec("INSERT INTO screenshots_fts(screenshots_fts) VALUES('rebuild')");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL REFERENCES devices(id),
        start_time INTEGER NOT NULL,
        end_time INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        merge_attempted INTEGER NOT NULL DEFAULT 0,
        merged_into_id INTEGER,
        merge_prev_id INTEGER,
        merge_decision_reason TEXT,
        merge_forced INTEGER NOT NULL DEFAULT 0,
        merge_decision_at INTEGER,
        merged_flag INTEGER NOT NULL DEFAULT 0,
        merge_decision_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_segments_window
        ON segments(device_id, start_time, end_time);
      CREATE INDEX IF NOT EXISTS idx_segments_start ON segments(start_time DESC);
      CREATE INDEX IF NOT EXISTS idx_segments_merged_into ON segments(merged_into_id);

      CREATE TABLE IF NOT EXISTS segment_samples (
        segment_id INTEGER NOT NULL REFERENCES segments(id),
        screenshot_id INTEGER NOT NULL REFERENCES screenshots(id),
        position_index INTEGER NOT NULL,
        PRIMARY KEY (segment_id, screenshot_id)
      );
      -- 按截图找样本：删帧时删样本、删截图行时的外键检查（segment_samples.screenshot_id 引用 screenshots）都靠它。
      -- 没有它每删一帧要把 segment_samples 整表扫两遍，删一个浏览器应用的几十万帧要几个小时（desktop/data/media.ts）
      CREATE INDEX IF NOT EXISTS idx_segment_samples_screenshot ON segment_samples(screenshot_id);
      CREATE TABLE IF NOT EXISTS segment_results (
        segment_id INTEGER PRIMARY KEY REFERENCES segments(id),
        ai_provider TEXT,
        ai_model TEXT,
        output_text TEXT,
        structured_json TEXT,
        categories TEXT,
        created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS ai_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL UNIQUE,
        segment_id INTEGER,
        operation TEXT NOT NULL,
        provider_id TEXT,
        provider_name TEXT,
        model TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        cost_kind TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_usage_segment ON ai_usage_events(segment_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_events(created_at);
    `);

    if (version < 13) {
      db.exec(`
        UPDATE segments
           SET merge_decision_reason = trim(json_extract(merge_decision_json, '$.reason'))
         WHERE merged_flag = 1
           AND json_valid(merge_decision_json)
           AND json_extract(merge_decision_json, '$.same_event') = 1
           AND typeof(json_extract(merge_decision_json, '$.reason')) = 'text'
           AND trim(json_extract(merge_decision_json, '$.reason')) <> ''
           AND (
             merge_decision_reason LIKE '%未找到上一事件%'
             OR merge_decision_reason LIKE '已合并 %；触发%系统禁止合并'
           );
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL DEFAULT '',
        provider_id TEXT,
        model TEXT,
        summary TEXT,
        summary_tokens INTEGER NOT NULL DEFAULT 0,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ai_conv_updated ON ai_conversations(updated_at DESC);
      CREATE TABLE IF NOT EXISTS ai_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        parts_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_msg_conv ON ai_messages(conversation_id, id);
      CREATE TABLE IF NOT EXISTS ai_tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        arguments_json TEXT,
        result_summary TEXT,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_tool_conv ON ai_tool_calls(conversation_id, id);
      -- 「模型上下文」的大段原文（desktop/data/queries.ts save_context_texts / load_context_texts）：给 AI 的说明、工具目录，
      -- 以后 ScreenMemo 自己给 CLI 的基础说明。每一轮的清单（只有数字和 hash）跟着消息存在 parts_json 里，原文按 hash 引用这里。
      -- 同一对话里按 hash 去重（UNIQUE 的索引也是按对话删、按对话查用的）；没有外键，删对话时 deleteConversations 一起删。
      -- 压缩摘要不存这里（原文本来就在 context_json / summary 里）
      CREATE TABLE IF NOT EXISTS ai_context_texts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL,
        hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (conversation_id, hash)
      );
    `);
    // 老版本（17 及以前）不认识这张表，删对话时会留下孤儿行；它开库时又把版本写回 17，所以再升回来会走到这里，清掉它们
    if (version < 18) db.exec("DELETE FROM ai_context_texts WHERE conversation_id NOT IN (SELECT id FROM ai_conversations)");

    if (!hasColumn(db, "ai_conversations", "context_json")) {
      db.exec("ALTER TABLE ai_conversations ADD COLUMN context_json TEXT");
    }
    migrateConversationList(db);

    // 可选的浏览器扩展经 Native Messaging 宿主写入（desktop/browser/host.ts）；没装扩展时一直是空表。
    // 和截图按时间 + 前台窗口标题对齐（desktop/shared/browser-align.ts），不和 screenshots 建外键。
    db.exec(`
      CREATE TABLE IF NOT EXISTS browser_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        device_id TEXT,
        source TEXT NOT NULL,
        session_id TEXT NOT NULL,
        browser TEXT,
        kind TEXT NOT NULL,
        window_id INTEGER,
        tab_id INTEGER,
        focused INTEGER,
        url TEXT,
        domain TEXT,
        title TEXT,
        incognito INTEGER NOT NULL DEFAULT 0,
        excluded INTEGER NOT NULL DEFAULT 0,
        audible INTEGER,
        transition TEXT,
        search_engine TEXT,
        search_query TEXT,
        detail_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_browser_events_ts ON browser_events(ts);
      CREATE INDEX IF NOT EXISTS idx_browser_events_domain ON browser_events(domain, ts);
      -- 部分索引，只收标了排除 / 无痕的少数行：删浏览器记录前找「哪些帧可能算排除」、AI 筛帧前判断有没有可能排除时
      -- 不用整表扫描（desktop/data/segments.ts sensitiveEventTimes / exclusionPossible）
      CREATE INDEX IF NOT EXISTS idx_browser_events_excluded ON browser_events(ts) WHERE excluded <> 0;
      CREATE INDEX IF NOT EXISTS idx_browser_events_incognito ON browser_events(ts) WHERE incognito <> 0;
      -- 让窗口有焦点的行（window_focus、focused <> 0），按会话 + 窗口：删浏览器记录前判断后台窗口里停着的排除 / 无痕标签
      -- 附近有没有切到过这个窗口（desktop/data/segments.ts sensitiveEventTimes）。查询的条件要和这里的 WHERE 一字不差才用得上
      CREATE INDEX IF NOT EXISTS idx_browser_events_focus ON browser_events(session_id, window_id, ts)
        WHERE focused <> 0 OR kind = 'window_focus';
      -- 删浏览器记录而截图留着时（desktop/data/segments.ts deleteBrowserEventsKeepingExclusions）：
      -- 删之前对上「排除的网站」、删了就认不出来的帧。只存帧 id，不存网站、网址、标题；读取时这些帧照旧当排除网站处理。
      CREATE TABLE IF NOT EXISTS browser_frame_exclusions (
        screenshot_id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      -- 删掉的截图里，删的那一刻能确认不是排除网站的（不是浏览器的帧；浏览器的帧按当时的规则不算排除、没有记号、
      -- 也不是刚截的），按连续的 id 区间存 [first_id, last_id]，只存 id（desktop/data/media.ts 删帧时记）。
      -- screenshots 的 id 是 AUTOINCREMENT、不会重用，区间里的 id 一定都是这样删掉的帧；和段无关，不是样本的帧也记。
      -- AI 对话筛动态摘要、历史重放时（desktop/data/aiFrames.ts），看过的截图删了而落在这里的照常算干净；
      -- 不在这里的（删的时候可能是排除的网站、这张表出现之前删的）看不出是不是排除的网站，按无法确认。
      CREATE TABLE IF NOT EXISTS deleted_clean_frames (
        first_id INTEGER PRIMARY KEY,
        last_id INTEGER NOT NULL
      );
      -- 删网页记录时删掉的、每个来源最近一次 hello 的 detail_json（扩展 / 浏览器版本、incognitoAllowed、guardOnly，
      -- 不带网址、标题）：清除「今天」「全部」、历史过期会把正在用的会话的 hello 也删掉，browser_sources 拿它兜底，
      -- 不然只写守卫要用的行的浏览器之后新录的段也被抽屉说成「扩展未连接」（desktop/data/segments.ts、queries.ts）
      CREATE TABLE IF NOT EXISTS browser_source_hello (
        source TEXT PRIMARY KEY,
        hello_id INTEGER NOT NULL,
        browser TEXT,
        detail_json TEXT
      ) WITHOUT ROWID;
      -- 按时间清除过网页记录的时间段 [start_ts, end_ts]（只存时间，合并重叠的）：动态抽屉对这些时间的段不说
      -- 「这段时间浏览器扩展未连接」（记录是用户删的，不是没连上；day_segments 的 browserCleared）
      CREATE TABLE IF NOT EXISTS browser_events_cleared (
        start_ts INTEGER PRIMARY KEY,
        end_ts INTEGER NOT NULL
      );
    `);
    if (version < 16) migrateDeletedFrames(db);
    migrateOcrQueue(db);
    if (version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 库里有没有过网页记录（浏览器扩展写过 browser_events）：sqlite_sequence 记着 AUTOINCREMENT 用到过的最大 id，
 * 行删光了也还在。从来没有过时，任何截图都不可能对上排除的网站（对齐只靠这些行，删记录前的记号也是从它们算的）。
 */
export function everHadBrowserEvents(db: DatabaseSync): boolean {
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'browser_events'").get();
  return (seq !== undefined && Number(seq.seq) > 0) || db.prepare("SELECT 1 AS x FROM browser_events LIMIT 1").get() !== undefined;
}

/** 一批 id（顺序、重复不限）→ 连续 id 合成的区间 [first, last]，升序 */
export function idRuns(ids: Iterable<number>): [number, number][] {
  const sorted = Float64Array.from(new Set(ids)).sort();
  const out: [number, number][] = [];
  for (const id of sorted) {
    const last = out[out.length - 1];
    if (last && id === last[1] + 1) last[1] = id;
    else out.push([id, id]);
  }
  return out;
}

/**
 * 把这些 id 区间（升序、互不重叠）记进 deleted_clean_frames，和已有的相邻 / 重叠区间合成一个。
 * 调用方保证区间里的 id 都是刚删掉、删的时候确认不是排除网站的帧（或者从来没用过的 id），在调用方的事务里跑。
 */
export function addCleanFrameRanges(db: DatabaseSync, ranges: readonly (readonly [number, number])[]): void {
  if (ranges.length === 0) return;
  const before = db.prepare("SELECT first_id, last_id FROM deleted_clean_frames WHERE first_id <= ? ORDER BY first_id DESC LIMIT 1");
  const after = db.prepare("SELECT first_id, last_id FROM deleted_clean_frames WHERE first_id > ? AND first_id <= ? ORDER BY first_id");
  const remove = db.prepare("DELETE FROM deleted_clean_frames WHERE first_id = ?");
  const insert = db.prepare("INSERT INTO deleted_clean_frames (first_id, last_id) VALUES (?, ?)");
  for (const [lo, hi] of ranges) {
    let first = Math.trunc(lo);
    let last = Math.trunc(hi);
    if (last < first) continue;
    const prev = before.get(first);
    if (prev && Number(prev.last_id) >= first - 1) {
      first = Number(prev.first_id);
      last = Math.max(last, Number(prev.last_id));
      remove.run(first);
    }
    for (const next of after.all(first, last + 1)) {
      last = Math.max(last, Number(next.last_id));
      remove.run(Number(next.first_id));
    }
    insert.run(first, last);
  }
}

/**
 * 全部截图的 id，只读覆盖索引 idx_screenshots_time（每帧几十字节，不回表），顺序不定，一次取回成一个 JSON 数组
 * （逐行取几十万行、让 SQLite 按 id 排序都要多花几百毫秒）。
 * 不按 id 顺序读 screenshots 表本身：它每行带 OCR 全文和区域坐标，30 万帧的表 1 GB 多，冷缓存整表读一遍要 5–10 秒。
 */
const SCREENSHOT_IDS_SQL = "SELECT json_group_array(id) AS ids FROM screenshots INDEXED BY idx_screenshots_time";

/**
 * screenshots 里的 id 空洞（删掉的帧、没用过的 id），升序，含最大 id 之后、AUTOINCREMENT 已经用过的那一段。
 * 升到 16 时在 openDatabase 的写事务里跑，别的连接（引擎、宿主、数据 worker）这时开库都在等锁（升级没做完时等得比平时的
 * 5 秒久，见 UPGRADE_BUSY_TIMEOUT_MS），这一步要尽量短：只读索引拿 id、在这里排序找空洞（SCREENSHOT_IDS_SQL），
 * 写锁外面还先把这个索引读进系统缓存（prefetchIdGapIndex）。db.migrate.perf.test.ts 实测 30 万帧、冷缓存、库已带
 * idx_screenshots_app_time 时：原来按 id 顺序整表扫描，迁移 4.7–10.8 s；现在整个迁移 0.7 s 左右，同时开库的连接最多等约 0.1 s。
 * f333589 之前写的 v15 库迁移时还要建 idx_screenshots_app_time，整表读一遍，持锁时间主要花在那里。区间和原来一样。
 */
export function screenshotIdGaps(db: DatabaseSync): [number, number][] {
  const json = db.prepare(SCREENSHOT_IDS_SQL).get()?.ids;
  const ids = Float64Array.from(JSON.parse(String(json ?? "[]")) as number[]).sort();
  const out: [number, number][] = [];
  let prev = 0;
  for (const id of ids) {
    if (id > prev + 1) out.push([prev + 1, id - 1]);
    prev = id;
  }
  const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'screenshots'").get()?.seq ?? 0);
  if (seq > prev) out.push([prev + 1, seq]);
  return out;
}

/**
 * 升到 16：删掉的帧改记进 deleted_clean_frames（按 id 区间，和段无关）。
 * - 老表 deleted_nonbrowser_frames（只记了还在的段的样本）里的帧并进来，老表删掉；
 * - 库里从没有过网页记录和记号时，之前删掉的帧（不管是不是浏览器的）都不可能对上排除的网站：
 *   把 screenshots 的 id 空洞全记成干净的，升级前删过截图的动态摘要不会因为「无法确认」被 AI 对话扣下。
 *   有过网页记录的库不补：那时删掉的浏览器帧看不出是不是排除的网站，照旧按无法确认。
 */
function migrateDeletedFrames(db: DatabaseSync): void {
  if (hasTable(db, "deleted_nonbrowser_frames")) {
    const ids = db.prepare(`SELECT DISTINCT screenshot_id AS id FROM deleted_nonbrowser_frames d
      WHERE NOT EXISTS (SELECT 1 FROM screenshots s WHERE s.id = d.screenshot_id) ORDER BY screenshot_id`).all().map((row) => Number(row.id));
    addCleanFrameRanges(db, idRuns(ids));
    db.exec("DROP TABLE deleted_nonbrowser_frames");
  }
  if (neverHadBrowserRecords(db)) addCleanFrameRanges(db, screenshotIdGaps(db));
}

/**
 * 升到 17：AI 助手页的会话栏。幂等（按列 / 索引在不在判断），每次开库都可以重跑：版本更旧的进程（更新期间还在跑的老引擎）
 * 后开库把版本写回 16 时，下次照样空转。
 * - pinned：置顶（0 / 1）；source：对话从哪来（null = 手动；"ask:timeline" 这类 = 从别的页面「问 AI」开的；以后 "automation:<id>"）；
 *   deleted_at：软删除的时刻（毫秒）。删除后 10 秒内可撤销，之后（或下次启动时）purge_deleted_conversations 真正删掉。
 * - 新列排在 context_json（整段模型上下文，常有几百 KB，存在溢出页里）后面：列表直接读这些列，每一行都要顺着溢出页读过去。
 *   所以会话栏要的列全放进只收没删除的对话的覆盖索引 idx_ai_conv_list（按 updated_at, id 排，列表 / 置顶 / 搜索的游标都走它），
 *   列表不回表。deleted_at 在这个索引里永远是 NULL，也得列进去：查询条件里提到的列不在索引里，SQLite 就不把部分索引当覆盖索引用。
 *   软删除的另有一个只收它们的部分索引，清理时不用整表找。
 * - 加列不改写已有行（ALTER TABLE ADD COLUMN 只改表定义）；建索引读一遍这张小表每行的前几列（title、model 在 context_json 前面，
 *   老行里还没有新列），不碰 screenshots 等大表。
 */
function migrateConversationList(db: DatabaseSync): void {
  if (!hasColumn(db, "ai_conversations", "pinned")) {
    db.exec("ALTER TABLE ai_conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "ai_conversations", "source")) db.exec("ALTER TABLE ai_conversations ADD COLUMN source TEXT");
  if (!hasColumn(db, "ai_conversations", "deleted_at")) db.exec("ALTER TABLE ai_conversations ADD COLUMN deleted_at INTEGER");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ai_conv_list
      ON ai_conversations(updated_at, id, pinned, title, model, source, deleted_at) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_ai_conv_deleted
      ON ai_conversations(deleted_at) WHERE deleted_at IS NOT NULL;
  `);
}

/**
 * 升到 19：OCR 队列和按时间取帧。幂等（按列 / 索引在不在判断），每次开库都可以重跑；已是 19 时只查几次 sqlite_master，不写库。
 * - idx_screenshots_ocr_pick(ocr_engine, captured_at)：OCR 工作线程取下一帧（engine/ocr-worker.ts 的 OcrQueue）。
 *   原来的取帧查询带 OR，用不上索引，每次整表扫描再排序（2 万帧 144 ms）；拆开后走这个索引约 0.08 ms。
 * - idx_screenshots_captured(captured_at)：时间线、统计按时间范围取帧，不再随总帧数线性变慢。
 * - ocr_failures：这一帧 OCR 失败过几次。原来一次失败就永久标成 'failed'，系统内存吃紧（onnxruntime 的 bad_alloc）时
 *   一批帧就这样丢了 OCR；现在内存类错误不算失败、过一两分钟重试，别的错误累计 3 次才标 'failed'。
 *   加这一列的那一次把已经标了 'failed' 的帧放回队列（ocr_engine 置 NULL，ocr_failures 从 0 记起），只放这一次：
 *   更新期间还在跑的老引擎后开库会把版本写回 18，但不会删列，再升回来时看到列已经在，不会再放。
 * 建 idx_screenshots_ocr_pick 要把 screenshots 整表读一遍（ocr_engine 排在 OCR 全文后面，大行要顺着溢出页读），
 * 和 f333589 补 idx_screenshots_app_time 那次一样，大库冷缓存要几秒；别的连接开库按 UPGRADE_BUSY_TIMEOUT_MS 等它做完。
 * 先建索引再放回失败帧：UPDATE 走这个索引，不用再扫一遍表。
 */
function migrateOcrQueue(db: DatabaseSync): void {
  db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_ocr_pick ON screenshots(ocr_engine, captured_at)");
  if (!hasColumn(db, "screenshots", "ocr_failures")) {
    db.exec(`
      UPDATE screenshots SET ocr_engine = NULL WHERE ocr_engine = 'failed';
      ALTER TABLE screenshots ADD COLUMN ocr_failures INTEGER NOT NULL DEFAULT 0;
    `);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_screenshots_captured ON screenshots(captured_at)");
}

/** 库里从没有过网页记录，也没有删记录时留下的记号（这两张表还没建时也算没有） */
function neverHadBrowserRecords(db: DatabaseSync): boolean {
  if (hasTable(db, "browser_events") && everHadBrowserEvents(db)) return false;
  return !hasTable(db, "browser_frame_exclusions") || db.prepare("SELECT 1 AS x FROM browser_frame_exclusions LIMIT 1").get() === undefined;
}

/**
 * 升到 16 要补 id 空洞时，先在写锁外面把 idx_screenshots_time 读一遍，只为让系统缓存住它的页：WAL 下读不挡别的连接开库、写库。
 * 随后写事务里 screenshotIdGaps 再读同一个索引就不用等磁盘。索引页散在整个库文件里，冷缓存一页一页读，
 * 30 万帧要 0.6–0.8 s、100 万帧约 2.8 s，不先读就都算在持锁时间里；先读一遍后持锁约 0.1 s、0.3 s。
 * 空洞以写事务里读到的为准，这里的结果丢掉；这期间别的连接先升了级也没关系，写事务里会重新看版本。
 * version 是写锁外读到的 user_version。
 */
function prefetchIdGapIndex(db: DatabaseSync, version: number): void {
  if (version >= 16 || !hasIndex(db, "idx_screenshots_time") || !neverHadBrowserRecords(db)) return;
  db.prepare(SCREENSHOT_IDS_SQL).get();
}

export function searchIds(db: DatabaseSync, query: string, limit: number, offset = 0): number[] {
  const q = query.trim();
  if (!q) return [];
  if ([...q].length >= 3) {
    const phrase = `"${q.replaceAll('"', '""')}"`;
    return db.prepare(`
      SELECT s.id FROM screenshots_fts f
      JOIN screenshots s ON s.id = f.rowid
      WHERE screenshots_fts MATCH ?
      ORDER BY s.captured_at DESC, s.id DESC LIMIT ? OFFSET ?
    `).all(phrase, limit, offset).map((row) => Number(row.id));
  }
  const pattern = `%${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  return db.prepare(`
    SELECT id FROM screenshots
    WHERE ocr_text LIKE ? ESCAPE '\\' OR window_title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\'
    ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(pattern, pattern, pattern, limit, offset).map((row) => Number(row.id));
}
