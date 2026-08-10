//! 临时审查用测试（审查结束后删除）
use rusqlite::Connection;
use std::time::Instant;

fn tmp(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join("sm-merge-review");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    let _ = std::fs::remove_file(&p);
    let _ = std::fs::remove_file(dir.join(format!("{name}-wal")));
    let _ = std::fs::remove_file(dir.join(format!("{name}-shm")));
    p
}

fn cols(conn: &Connection, table: &str) -> Vec<String> {
    conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// T1: v10 老库（有 v8 合并列，没有 v11 列）→ 升级
#[test]
fn t1_migrate_v10_to_v11() {
    let p = tmp("v10.db");
    {
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            r#"
            CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL);
            CREATE TABLE screenshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
                captured_at INTEGER NOT NULL, file_path TEXT NOT NULL, content_hash TEXT NOT NULL,
                app_id TEXT, window_title TEXT, ocr_text TEXT,
                starred INTEGER NOT NULL DEFAULT 0, note TEXT, ocr_engine TEXT,
                file_size INTEGER NOT NULL DEFAULT 0, ocr_regions TEXT);
            CREATE TABLE segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
                start_time INTEGER NOT NULL, end_time INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending', error TEXT,
                created_at INTEGER, updated_at INTEGER,
                merge_attempted INTEGER NOT NULL DEFAULT 0, merged_into_id INTEGER,
                merge_prev_id INTEGER, merge_decision_reason TEXT,
                merge_forced INTEGER NOT NULL DEFAULT 0, merge_decision_at INTEGER);
            CREATE TABLE segment_samples (segment_id INTEGER NOT NULL, screenshot_id INTEGER NOT NULL,
                position_index INTEGER NOT NULL, PRIMARY KEY (segment_id, screenshot_id));
            CREATE TABLE segment_results (segment_id INTEGER PRIMARY KEY, ai_provider TEXT,
                ai_model TEXT, output_text TEXT, structured_json TEXT, categories TEXT, created_at INTEGER);
            INSERT INTO devices VALUES ('d1','old','macos');
            INSERT INTO segments (device_id,start_time,end_time,status) VALUES ('d1',0,1000,'completed');
            PRAGMA user_version = 10;
            "#,
        )
        .unwrap();
    }
    let c = memo_core::db::open(&p).unwrap();
    let cs = cols(&c, "segments");
    println!("[T1] v10→v11 segments cols = {cs:?}");
    assert!(cs.contains(&"merged_flag".to_string()), "缺 merged_flag");
    assert!(cs.contains(&"merge_decision_json".to_string()), "缺 merge_decision_json");
    let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    println!("[T1] user_version = {v}");
    let idx: i64 = c
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type='index' AND name='idx_segments_merged_into'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    println!("[T1] idx_segments_merged_into 存在 = {idx}");
    // 新旧路径列集合是否一致
    let p2 = tmp("fresh.db");
    let c2 = memo_core::db::open(&p2).unwrap();
    let mut a = cols(&c2, "segments");
    let mut b = cs.clone();
    a.sort();
    b.sort();
    println!("[T1] 新建库 vs 升级库 列集合一致 = {}", a == b);
    assert_eq!(a, b, "新建库与补列路径的列集合不一致");
}

/// T1b: v4~v7 老库（segments 表存在但完全没有任何 merge 列）
#[test]
fn t1b_migrate_v4_to_v11() {
    let p = tmp("v4.db");
    {
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            r#"
            CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL);
            CREATE TABLE screenshots (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
                captured_at INTEGER NOT NULL, file_path TEXT NOT NULL, content_hash TEXT NOT NULL,
                app_id TEXT, window_title TEXT, ocr_text TEXT,
                starred INTEGER NOT NULL DEFAULT 0, note TEXT);
            CREATE TABLE segments (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
                start_time INTEGER NOT NULL, end_time INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending', error TEXT,
                created_at INTEGER, updated_at INTEGER);
            PRAGMA user_version = 4;
            "#,
        )
        .unwrap();
    }
    let c = memo_core::db::open(&p).unwrap();
    let cs = cols(&c, "segments");
    println!("[T1b] v4→v11 segments cols = {cs:?}");
    assert!(cs.contains(&"merged_flag".to_string()));
    assert!(cs.contains(&"merged_into_id".to_string()));
}

/* ---------- 复刻 apply_merge 的 SQL 与算法，验证行为 ---------- */

fn seed(c: &Connection, frames: &[(i64, i64)]) {
    c.execute("INSERT OR IGNORE INTO devices VALUES ('d1','t','macos')", []).unwrap();
    for (id, at) in frames {
        c.execute(
            "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash)
             VALUES (?1,'d1',?2,?3,?4)",
            rusqlite::params![id, at, format!("f{id}.webp"), format!("h{id}")],
        )
        .unwrap();
    }
}

fn mk_segment(c: &Connection, start: i64, end: i64) -> i64 {
    c.execute(
        "INSERT INTO segments (device_id,start_time,end_time,status,created_at,updated_at)
         VALUES ('d1',?1,?2,'completed',0,0)",
        rusqlite::params![start, end],
    )
    .unwrap();
    c.last_insert_rowid()
}

fn add_samples(c: &Connection, seg: i64, ids: &[i64]) {
    for (i, id) in ids.iter().enumerate() {
        c.execute(
            "INSERT OR IGNORE INTO segment_samples (segment_id,screenshot_id,position_index) VALUES (?1,?2,?3)",
            rusqlite::params![seg, id, i as i64],
        )
        .unwrap();
    }
}

/// 复刻 lib.rs apply_merge 的第 1、2 步（采样重扫），返回 (最终样本数, 循环耗时)
fn rescan(
    c: &Connection,
    cur: i64,
    prev: i64,
    merged_start: i64,
    merged_end: i64,
    duration_ms: i64,
    interval_ms: i64,
) -> (usize, std::time::Duration, i64, usize) {
    let mut ids: Vec<(i64, i64)> = c
        .prepare(
            "SELECT DISTINCT sh.id, sh.captured_at FROM screenshots sh
             JOIN segment_samples m ON m.screenshot_id = sh.id
             WHERE m.segment_id IN (?1, ?2)",
        )
        .unwrap()
        .query_map(rusqlite::params![cur, prev], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let union_len = ids.len();
    let in_window: Vec<(i64, i64)> = c
        .prepare("SELECT id, captured_at FROM screenshots WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC")
        .unwrap()
        .query_map(rusqlite::params![merged_start, merged_end], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let t0 = Instant::now();
    let mut slots = 0i64;
    if !in_window.is_empty() {
        let span = (merged_end - merged_start).max(duration_ms);
        slots = (span / interval_ms).max(1);
        let known: std::collections::HashSet<i64> = ids.iter().map(|(id, _)| *id).collect();
        let mut added: std::collections::HashSet<i64> = std::collections::HashSet::new();
        for i in 0..slots {
            let target = merged_start + i * interval_ms;
            if let Some((sid, at)) = in_window.iter().min_by_key(|(_, t)| (t - target).abs()).copied() {
                if !known.contains(&sid) && added.insert(sid) {
                    ids.push((sid, at));
                }
            }
        }
    }
    (ids.len(), t0.elapsed(), slots, union_len)
}

/// T2: 采样重扫会把合并窗口里的帧几乎全部吸进来（合并 max_images 只在合并前生效）
#[test]
fn t2_rescan_sample_explosion() {
    let p = tmp("rescan.db");
    let c = memo_core::db::open(&p).unwrap();
    // 5 秒一帧，共 20 分钟
    let frames: Vec<(i64, i64)> = (0..240).map(|i| (i + 1, i * 5_000)).collect();
    seed(&c, &frames);
    // 两段各 5 分钟，中间空 10 分钟（用户离开又回来 → 触发不了 gap 限制的常见形态）
    let prev = mk_segment(&c, 0, 300_000);
    let cur = mk_segment(&c, 900_000, 1_200_000);
    // 每段按 20s 间隔采样 = 15 张
    let ps: Vec<i64> = (0..15).map(|i| i * 4 + 1).collect();
    let cs: Vec<i64> = (0..15).map(|i| 180 + i * 4 + 1).collect();
    add_samples(&c, prev, &ps);
    add_samples(&c, cur, &cs);
    let (n, dt, slots, union) = rescan(&c, cur, prev, 0, 1_200_000, 300_000, 20_000);
    println!("[T2] 合并前两段样本并集={union} 张；重扫 slots={slots}；合并后样本={n} 张；循环耗时={dt:?}");
    assert!(n > union);
}

/// T3: 连锁合并时样本如何增长（跨度限制 3h，采样 20s）
#[test]
fn t3_chain_growth() {
    let p = tmp("chain.db");
    let c = memo_core::db::open(&p).unwrap();
    // 5 秒一帧，共 3 小时
    let total = 3 * 3600 / 5;
    let frames: Vec<(i64, i64)> = (0..total).map(|i| (i + 1, i * 5_000)).collect();
    seed(&c, &frames);
    // 36 个 5 分钟窗口，窗口之间留 0 空隙 → 相邻紧挨
    let mut segs = Vec::new();
    for k in 0..36i64 {
        let s = k * 300_000;
        segs.push(mk_segment(&c, s, s + 300_000));
        let ids: Vec<i64> = (0..15).map(|i| (s + i * 20_000) / 5_000 + 1).collect();
        add_samples(&c, *segs.last().unwrap(), &ids);
    }
    // 从最后一段向前连锁合并
    let cur = segs[35];
    let mut merged_start = 35 * 300_000;
    let merged_end = 36 * 300_000;
    let mut total_dt = std::time::Duration::ZERO;
    for k in (0..35).rev() {
        let prev = segs[k as usize];
        let (_n, dt, _slots, _u) = rescan(&c, cur, prev, k * 300_000, merged_end, 300_000, 20_000);
        total_dt += dt;
        // 把重扫结果写回 cur（模拟 apply_merge 落库）
        let ids: Vec<(i64, i64)> = {
            let mut v: Vec<(i64, i64)> = c
                .prepare(
                    "SELECT DISTINCT sh.id, sh.captured_at FROM screenshots sh
                     JOIN segment_samples m ON m.screenshot_id = sh.id WHERE m.segment_id IN (?1,?2)",
                )
                .unwrap()
                .query_map(rusqlite::params![cur, prev], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let in_window: Vec<(i64, i64)> = c
                .prepare("SELECT id, captured_at FROM screenshots WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC")
                .unwrap()
                .query_map(rusqlite::params![k * 300_000, merged_end], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let span = (merged_end - k * 300_000).max(300_000);
            let slots = (span / 20_000).max(1);
            let known: std::collections::HashSet<i64> = v.iter().map(|(i, _)| *i).collect();
            let mut added = std::collections::HashSet::new();
            for i in 0..slots {
                let target = k * 300_000 + i * 20_000;
                if let Some((sid, at)) = in_window.iter().min_by_key(|(_, t)| (t - target).abs()).copied() {
                    if !known.contains(&sid) && added.insert(sid) {
                        v.push((sid, at));
                    }
                }
            }
            v
        };
        c.execute("DELETE FROM segment_samples WHERE segment_id IN (?1,?2)", rusqlite::params![cur, prev]).unwrap();
        c.execute("DELETE FROM segments WHERE id = ?1", [prev]).unwrap();
        for (pos, (sid, _)) in ids.iter().enumerate() {
            c.execute(
                "INSERT OR IGNORE INTO segment_samples (segment_id,screenshot_id,position_index) VALUES (?1,?2,?3)",
                rusqlite::params![cur, sid, pos as i64],
            )
            .unwrap();
        }
        merged_start = k * 300_000;
        c.execute(
            "UPDATE segments SET start_time=?2, end_time=?3 WHERE id=?1",
            rusqlite::params![cur, merged_start, merged_end],
        )
        .unwrap();
        let cnt: i64 = c
            .query_row("SELECT count(*) FROM segment_samples WHERE segment_id=?1", [cur], |r| r.get(0))
            .unwrap();
        if k % 5 == 0 || k > 30 {
            println!(
                "[T3] 第 {} 轮合并后：跨度={} 分钟，样本={} 张",
                35 - k,
                (merged_end - merged_start) / 60_000,
                cnt
            );
        }
    }
    let cnt: i64 = c
        .query_row("SELECT count(*) FROM segment_samples WHERE segment_id=?1", [cur], |r| r.get(0))
        .unwrap();
    println!("[T3] 最终：跨度 3 小时，样本 {cnt} 张，重扫循环总耗时 {total_dt:?}");
}

/// T4: 大窗口 + 高频采集下重扫循环的耗时（min_by_key 是 O(slots × frames)）
#[test]
fn t4_rescan_cost() {
    for (span_h, cap_ms, interval_s) in [(3i64, 5_000i64, 20i64), (3, 500, 5), (24, 500, 5)] {
        let p = tmp(&format!("cost{span_h}-{cap_ms}.db"));
        let c = memo_core::db::open(&p).unwrap();
        let n = span_h * 3600 * 1000 / cap_ms;
        c.execute("INSERT OR IGNORE INTO devices VALUES ('d1','t','macos')", []).unwrap();
        let tx = c.unchecked_transaction().unwrap();
        for i in 0..n {
            tx.execute(
                "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash)
                 VALUES (?1,'d1',?2,?3,?4)",
                rusqlite::params![i + 1, i * cap_ms, format!("f{i}.webp"), format!("h{i}")],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        let end = span_h * 3600 * 1000;
        let prev = mk_segment(&c, 0, 300_000);
        let cur = mk_segment(&c, end - 300_000, end);
        add_samples(&c, prev, &[1, 2, 3]);
        add_samples(&c, cur, &[n - 2, n - 1, n]);
        let (cnt, dt, slots, _u) = rescan(&c, cur, prev, 0, end, 300_000, interval_s * 1000);
        println!(
            "[T4] 跨度 {span_h}h / 采集 {cap_ms}ms / 采样间隔 {interval_s}s → frames={n} slots={slots} 比较次数={} 耗时={dt:?} 最终样本={cnt}",
            slots * n
        );
    }
}

/// T5: 唯一索引 uniq_segments_window 在 apply_merge 的 UPDATE 上是否会撞
#[test]
fn t5_unique_window_conflict() {
    let p = tmp("uniq.db");
    let c = memo_core::db::open(&p).unwrap();
    seed(&c, &[(1, 0), (2, 100_000), (3, 400_000)]);
    let prev = mk_segment(&c, 0, 300_000);
    let cur = mk_segment(&c, 300_000, 600_000);
    let _other = mk_segment(&c, 0, 600_000); // 恰好等于合并后窗口的第三段
    add_samples(&c, prev, &[1]);
    add_samples(&c, cur, &[3]);
    // 复刻 apply_merge：先删 prev，再 UPDATE cur
    let tx = c.unchecked_transaction().unwrap();
    tx.execute("DELETE FROM segment_samples WHERE segment_id=?1", [prev]).unwrap();
    tx.execute("DELETE FROM segments WHERE id=?1", [prev]).unwrap();
    let r = tx.execute(
        "UPDATE segments SET start_time=?2, end_time=?3 WHERE id=?1",
        rusqlite::params![cur, 0i64, 600_000i64],
    );
    println!("[T5] UPDATE 结果 = {:?}", r.as_ref().err().map(|e| e.to_string()));
    assert!(r.is_err(), "预期唯一索引冲突");
}

/// T6: 跨午夜合并后，动态在 day_segments 里从「今天」消失
#[test]
fn t6_cross_midnight_disappears() {
    let p = tmp("midnight.db");
    let c = memo_core::db::open(&p).unwrap();
    // 昨天 23:40 - 23:45（prev）与今天 00:05 - 00:10（cur），日界 = 86_400_000
    let day = 86_400_000i64;
    seed(&c, &[(1, day - 1_200_000), (2, day + 300_000)]);
    let prev = mk_segment(&c, day - 1_200_000, day - 900_000);
    let cur = mk_segment(&c, day + 300_000, day + 600_000);
    add_samples(&c, prev, &[1]);
    add_samples(&c, cur, &[2]);
    let today_before: i64 = c
        .query_row(
            "SELECT count(*) FROM segments WHERE start_time >= ?1 AND start_time < ?2",
            rusqlite::params![day, day * 2],
            |r| r.get(0),
        )
        .unwrap();
    // 合并
    c.execute("DELETE FROM segment_samples WHERE segment_id=?1", [prev]).unwrap();
    c.execute("DELETE FROM segments WHERE id=?1", [prev]).unwrap();
    c.execute(
        "UPDATE segments SET start_time=?2, end_time=?3, merged_flag=1 WHERE id=?1",
        rusqlite::params![cur, day - 1_200_000, day + 600_000],
    )
    .unwrap();
    let today_after: i64 = c
        .query_row(
            "SELECT count(*) FROM segments WHERE start_time >= ?1 AND start_time < ?2",
            rusqlite::params![day, day * 2],
            |r| r.get(0),
        )
        .unwrap();
    println!("[T6] 合并前今天有 {today_before} 条动态，合并后 {today_after} 条（合并后的那条跑到昨天去了）");
    assert_eq!(today_after, 0);
}

/// T7: rusqlite 打开的连接默认是否启用外键
#[test]
fn t7_foreign_keys_pragma() {
    let p = tmp("fk.db");
    let c = memo_core::db::open(&p).unwrap();
    let fk: i64 = c.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
    println!("[T7] PRAGMA foreign_keys = {fk}");
}

/// T8: merge_prev_candidate 的 overlap 分支会不会选中「后面」的段落
#[test]
fn t8_overlap_picks_later_segment() {
    let p = tmp("overlap.db");
    let c = memo_core::db::open(&p).unwrap();
    seed(&c, &[(1, 0), (2, 400_000)]);
    let cur = mk_segment(&c, 300_000, 600_000);
    let later = mk_segment(&c, 500_000, 900_000); // 起点在 cur 之后，但窗口相交
    for s in [cur, later] {
        c.execute(
            "INSERT INTO segment_results (segment_id, output_text, created_at) VALUES (?1,'x',0)",
            [s],
        )
        .unwrap();
    }
    let root = "(s.merged_into_id IS NULL OR s.merged_into_id <= 0
         OR NOT EXISTS (SELECT 1 FROM segments root WHERE root.id = s.merged_into_id))";
    let sql = format!(
        "SELECT s.id FROM segments s JOIN segment_results r ON r.segment_id = s.id
         WHERE {root} AND s.id <> ?1 AND s.status = 'completed'
           AND s.start_time < ?3 AND s.end_time > ?2
         ORDER BY s.start_time ASC, s.end_time ASC, s.id ASC LIMIT 1"
    );
    let got: i64 = c
        .query_row(&sql, rusqlite::params![cur, 300_000i64, 600_000i64], |r| r.get(0))
        .unwrap();
    println!("[T8] cur=[300s,600s] 选中的「上一事件」= #{got}（later=#{later}，它的起点在 cur 之后）");
    assert_eq!(got, later);
}

/// T9: 合并窗口重扫不按 device_id 过滤 —— 别的设备的帧会被吸进来
#[test]
fn t9_rescan_ignores_device() {
    let p = tmp("dev.db");
    let c = memo_core::db::open(&p).unwrap();
    c.execute("INSERT INTO devices VALUES ('d1','mac','macos')", []).unwrap();
    c.execute("INSERT INTO devices VALUES ('d2','win','windows')", []).unwrap();
    for i in 0..40i64 {
        let dev = if i % 2 == 0 { "d1" } else { "d2" };
        c.execute(
            "INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash)
             VALUES (?1,?2,?3,?4,?5)",
            rusqlite::params![i + 1, dev, i * 15_000, format!("f{i}"), format!("h{i}")],
        )
        .unwrap();
    }
    let prev = mk_segment(&c, 0, 300_000);
    let cur = mk_segment(&c, 300_000, 600_000);
    add_samples(&c, prev, &[1, 3, 5]);
    add_samples(&c, cur, &[21, 23, 25]);
    let (n, _, _, u) = rescan(&c, cur, prev, 0, 600_000, 300_000, 20_000);
    let foreign: i64 = c
        .query_row(
            "SELECT count(*) FROM screenshots WHERE device_id='d2' AND captured_at >= 0 AND captured_at < 600000",
            [],
            |r| r.get(0),
        )
        .unwrap();
    println!("[T9] 并集={u} 重扫后={n}；窗口内属于另一台设备(d2)的帧共 {foreign} 张，重扫没有按 device_id 过滤");
}

/// T10: apply_merge 用的是 DEFERRED 事务（rusqlite Connection::transaction 的默认行为），
/// 先读后写。WAL 下若两次之间别的连接（memo-engine 采集进程）提交过写入，
/// 写入语句会拿到 SQLITE_BUSY_SNAPSHOT —— busy_timeout 对它无效，直接失败。
#[test]
fn t10_deferred_tx_busy_snapshot() {
    let p = tmp("snapshot.db");
    let a = memo_core::db::open(&p).unwrap();
    let b = memo_core::db::open(&p).unwrap();
    seed(&a, &[(1, 0), (2, 1000)]);
    let prev = mk_segment(&a, 0, 300_000);
    let cur = mk_segment(&a, 300_000, 600_000);
    add_samples(&a, prev, &[1]);
    add_samples(&a, cur, &[2]);

    let mut a = a;
    let tx = a.transaction().unwrap(); // 与 apply_merge 一模一样：DEFERRED
    // 1) 先读（apply_merge 的第 1、2 步）
    let n: i64 = tx
        .query_row("SELECT count(*) FROM screenshots", [], |r| r.get(0))
        .unwrap();
    println!("[T10] 事务内读到 {n} 张截图（此时已持有读快照）");

    // 2) 另一个连接（采集引擎）在这中间写了一帧
    b.execute(
        "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash)
         VALUES ('d1', 2000, 'new.webp', 'hnew')",
        [],
    )
    .unwrap();
    println!("[T10] 另一个连接提交了一次写入");

    // 3) apply_merge 的第 3 步：第一条写语句
    let r = tx.execute("DELETE FROM segment_samples WHERE segment_id = ?1", [prev]);
    match &r {
        Ok(_) => println!("[T10] 写入成功（没有冲突）"),
        Err(e) => println!("[T10] 写入失败 = {e:?}"),
    }
    assert!(r.is_err(), "预期 SQLITE_BUSY_SNAPSHOT");
}

/// T10b: 换成 IMMEDIATE 事务后同样的时序是否还会失败
#[test]
fn t10b_immediate_tx_ok() {
    let p = tmp("snapshot2.db");
    let a = memo_core::db::open(&p).unwrap();
    let b = memo_core::db::open(&p).unwrap();
    seed(&a, &[(1, 0), (2, 1000)]);
    let prev = mk_segment(&a, 0, 300_000);
    add_samples(&a, prev, &[1]);
    // 先让 b 写一次，再开 IMMEDIATE
    b.execute(
        "INSERT INTO screenshots (device_id, captured_at, file_path, content_hash)
         VALUES ('d1', 2000, 'n.webp', 'hn')",
        [],
    )
    .unwrap();
    let mut a = a;
    let tx = a
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    let _n: i64 = tx.query_row("SELECT count(*) FROM screenshots", [], |r| r.get(0)).unwrap();
    let r = tx.execute("DELETE FROM segment_samples WHERE segment_id = ?1", [prev]);
    println!("[T10b] IMMEDIATE 事务写入结果 = {:?}", r.as_ref().err().map(|e| e.to_string()));
    assert!(r.is_ok());
}

/// T11: apply_merge 的窗口帧查询能不能用上 idx_screenshots_time（该索引首列是 device_id）
#[test]
fn t11_window_scan_query_plan() {
    let p = tmp("plan.db");
    let c = memo_core::db::open(&p).unwrap();
    c.execute("INSERT INTO devices VALUES ('d1','t','macos')", []).unwrap();
    // 30 天 × 5 秒一帧 ≈ 51.8 万行
    let n = 30i64 * 24 * 3600 / 5;
    let tx = c.unchecked_transaction().unwrap();
    {
        let mut st = tx
            .prepare("INSERT INTO screenshots (id, device_id, captured_at, file_path, content_hash) VALUES (?1,'d1',?2,?3,?4)")
            .unwrap();
        for i in 0..n {
            st.execute(rusqlite::params![i + 1, i * 5000, format!("f{i}"), format!("h{i}")]).unwrap();
        }
    }
    tx.commit().unwrap();
    c.execute("ANALYZE", []).unwrap();
    let plan: Vec<String> = c
        .prepare("EXPLAIN QUERY PLAN SELECT id, captured_at FROM screenshots WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC")
        .unwrap()
        .query_map(rusqlite::params![0i64, 10_800_000i64], |r| r.get::<_, String>(3))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    println!("[T11] 行数={n}；查询计划 = {plan:?}");
    let t0 = Instant::now();
    let rows: Vec<(i64, i64)> = c
        .prepare("SELECT id, captured_at FROM screenshots WHERE captured_at >= ?1 AND captured_at < ?2 ORDER BY captured_at ASC")
        .unwrap()
        .query_map(rusqlite::params![0i64, 10_800_000i64], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    println!("[T11] 取 3 小时窗口（{} 行）耗时 = {:?}", rows.len(), t0.elapsed());
    // 对照：带上 device_id 谓词
    let plan2: Vec<String> = c
        .prepare("EXPLAIN QUERY PLAN SELECT id, captured_at FROM screenshots WHERE device_id = ?1 AND captured_at >= ?2 AND captured_at < ?3 ORDER BY captured_at ASC")
        .unwrap()
        .query_map(rusqlite::params!["d1", 0i64, 10_800_000i64], |r| r.get::<_, String>(3))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    println!("[T11] 带 device_id 的查询计划 = {plan2:?}");
    let t1 = Instant::now();
    let rows2: Vec<(i64, i64)> = c
        .prepare("SELECT id, captured_at FROM screenshots WHERE device_id = ?1 AND captured_at >= ?2 AND captured_at < ?3 ORDER BY captured_at ASC")
        .unwrap()
        .query_map(rusqlite::params!["d1", 0i64, 10_800_000i64], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    println!("[T11] 带 device_id 取同一窗口（{} 行）耗时 = {:?}", rows2.len(), t1.elapsed());
}
