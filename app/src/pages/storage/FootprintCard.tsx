/**
 * 「每一个字节」：ScreenMemo 在数据目录里的每一样东西各占多少（SPEC.md「Every byte」）。
 *
 * - 一行一项，按大小排；截图拆成原图 / 已压缩两行（和刻度尺同两档墨色），两行永远挨着；
 * - 每行：色键 · 名字 + 弱化说明 · 4px 占比条（占合计，从 0 开始，线性）· 大小 · 百分比（最大余数法，加起来正好 100.0%）；
 * - 能清的三项就地动作：缩略图缓存 / 应用缓存【清空】马上执行；旧数据库备份【删除…】先在行内展开确认（列出每个文件）；
 *   做完在行里写「已腾出 X」，并 onChanged() 让整页重取；不给「全部清理」一键按钮；
 * - 页脚：可以马上腾出多少（只在 > 0 时出现）；
 * - 目录还没扫完（footprint = null）：截图两行照常（来自 overview），其余是骨架；overview 也没到：整张骨架。
 *
 * 悬停 / 键盘：整张列表一个 Tab 停靠点，←/→/↑/↓/Home/End 换行，提示框（ChartTip，在行的上方）跟着走，写精确字节数。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Check, Sparkles } from "lucide-react";
import { invoke } from "../../platform";
import { currentLang, tf, useT } from "../../i18n";
import { Button } from "../../ui/Button";
import { ChartTip } from "./ChartTip";
import { fmtSize } from "./model";
import type { BackupFile } from "./useStorage";
import type { FootprintCardProps } from "./types";
import {
  backupSummary,
  barPercent,
  fmtShare,
  footprintRows,
  freeable,
  freeableActions,
  largestRemainder,
  sortBackups,
  type ClearableKey,
  type FpKey,
  type FpRow,
} from "./footprintModel";
import "./footprint.css";

const TIP_ID = "sg-fp-tip";

type ActState = {
  busy?: boolean;
  freed?: number;
  failed?: number;
  error?: string;
};

const NAME: Record<FpKey, string> = {
  raw: "截图 · 原图",
  compressed: "截图 · 已压缩",
  database: "数据库",
  databaseWal: "数据库日志",
  thumbnails: "缩略图缓存",
  backups: "旧数据库备份",
  appCache: "应用缓存",
  models: "OCR 模型",
  other: "其他",
};

const DESC: Partial<Record<FpKey, string>> = {
  database: "OCR 文字、全文索引、应用和窗口信息",
  databaseWal: "WAL，会自动写回数据库",
  thumbnails: "列表里的小图，清空后按需重建",
  appCache: "界面和网页内核的缓存",
  models: "在本机识别文字用",
  other: "日志、设置等",
};

const locale = () => (currentLang() === "zh" ? "zh-CN" : "en");
/** 说明里的日期：今年的只写月日（行里地方紧），往年的带年份 */
const fmtDate = (ms: number) =>
  new Date(ms).toLocaleDateString(
    locale(),
    new Date(ms).getFullYear() === new Date().getFullYear()
      ? { month: "numeric", day: "numeric" }
      : { year: "numeric", month: "numeric", day: "numeric" },
  );
const fmtDateTime = (ms: number) =>
  new Date(ms).toLocaleString(locale(), {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function FootprintCard({ overview, footprint, total, onChanged }: FootprintCardProps) {
  const t = useT();
  const fp = footprint?.footprint ?? null;
  const backupFiles = useMemo(() => sortBackups(footprint?.backupFiles ?? []), [footprint]);

  const rows = useMemo(() => footprintRows(overview?.frames ?? null, fp), [overview, fp]);
  const rowsTotal = rows.reduce((s, r) => s + r.bytes, 0);
  const tenths = useMemo(() => largestRemainder(rows.map((r) => r.bytes)), [rows]);
  const ready = !!fp; // 合计和占比要等目录扫完才算数

  const [acts, setActs] = useState<Partial<Record<ClearableKey, ActState>>>({});
  const [confirming, setConfirming] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const setAct = (key: ClearableKey, value: ActState) => live.current && setActs((a) => ({ ...a, [key]: value }));

  const clear = async (key: "thumbnails" | "appCache") => {
    setAct(key, { busy: true });
    try {
      const r = await invoke<{ bytesFreed?: number; failed?: number }>(
        key === "thumbnails" ? "storage_clear_thumbnails" : "storage_clear_app_cache",
      );
      setAct(key, {
        freed: Math.max(0, Number(r?.bytesFreed) || 0),
        failed: Math.max(0, Number(r?.failed) || 0),
      });
    } catch (reason) {
      setAct(key, { error: String(reason) });
    } finally {
      onChanged();
    }
  };

  const deleteBackups = async (files: readonly BackupFile[]) => {
    setAct("backups", { busy: true });
    try {
      const r = await invoke<{
        deleted?: number;
        bytesFreed?: number;
        failed?: string[];
      }>("storage_delete_backups", {
        names: files.map((f) => f.name),
      });
      setAct("backups", {
        freed: Math.max(0, Number(r?.bytesFreed) || 0),
        failed: Array.isArray(r?.failed) ? r.failed.length : 0,
      });
      if (live.current) setConfirming(false);
    } catch (reason) {
      setAct("backups", { error: String(reason) });
    } finally {
      onChanged();
    }
  };

  /* ---------- 提示框：悬停 / 键盘 ---------- */
  const bodyRef = useRef<HTMLDivElement>(null); // 定位容器：提示框挂在这里（ul 里只能放 li）
  const [hover, setHover] = useState<number | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [kbd, setKbd] = useState(false);
  const shown = kbd ? active : hover;
  const [anchor, setAnchor] = useState<{
    x: number;
    y: number;
    width: number;
  } | null>(null);

  const measure = useCallback((i: number | null) => {
    const body = bodyRef.current;
    if (i === null || !body) return setAnchor(null);
    const li = body.querySelector<HTMLElement>(`[data-i="${i}"]`);
    const bar = li?.querySelector<HTMLElement>(".sg-fp-bar");
    if (!li || !bar) return setAnchor(null);
    // offsetLeft / offsetTop 都相对 .sg-fp-body（最近的定位祖先）
    setAnchor({
      x: bar.offsetLeft + bar.offsetWidth / 2,
      y: li.offsetTop + 2,
      width: body.clientWidth,
    });
  }, []);

  useEffect(() => measure(ready ? shown : null), [measure, shown, ready, rows, confirming]);

  // 卡片宽度变了（窗口缩放、两栏叠成一栏）：提示框跟着条的新位置走
  const shownRef = useRef<number | null>(null);
  shownRef.current = ready ? shown : null;
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (shownRef.current !== null) measure(shownRef.current);
    });
    ro.observe(body);
    return () => ro.disconnect();
  }, [measure]);

  const onMove = (e: MouseEvent<HTMLUListElement>) => {
    const target = e.target as HTMLElement;
    const li = target.closest<HTMLElement>("[data-i]");
    if (!li || target.closest(".ui-btn, .sg-fp-confirm, .sg-fp-done")) return setHover(null);
    const i = Number(li.dataset.i);
    if (i !== hover) setHover(i);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.target !== e.currentTarget || !rows.length) return;
    const last = rows.length - 1;
    let next: number | null = null;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = active === null ? 0 : Math.min(last, active + 1);
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = active === null ? last : Math.max(0, active - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    if (next === null) return;
    e.preventDefault();
    setKbd(true);
    setActive(next);
  };

  /* ---------- 文字 ---------- */
  const describe = (row: FpRow): string => {
    if (row.key === "raw") return tf("{n} 帧，原画质", { n: (row.count ?? 0).toLocaleString() });
    if (row.key === "compressed") {
      const n = row.count ?? 0;
      return n > 0
        ? tf("{n} 帧，平均每帧 {size}", {
            n: n.toLocaleString(),
            size: fmtSize(row.bytes / n),
          })
        : tf("{n} 帧", { n: n.toLocaleString() });
    }
    if (row.key === "backups") {
      const b = backupSummary(backupFiles);
      if (row.bytes <= 0 && !b.count) return t("没有旧备份");
      if (b.count && b.earliest !== null)
        return tf("升级前自动留的副本，{n} 个，最早 {date}", {
          n: b.count,
          date: fmtDate(b.earliest),
        });
      return t("升级前自动留的副本");
    }
    return t(DESC[row.key] ?? "");
  };

  const tone = (row: FpRow) => (row.key === "raw" ? "raw" : row.key === "compressed" ? "cmp" : "dir");

  const action = (row: FpRow): ReactNode => {
    if (row.key !== "thumbnails" && row.key !== "appCache" && row.key !== "backups") return null;
    const st = acts[row.key];
    if (st?.busy) {
      return (
        <Button variant="ghost" size="sm" disabled>
          {row.key === "backups" ? t("正在删除…") : t("正在清空…")}
        </Button>
      );
    }
    if (st && st.freed !== undefined && !st.error) {
      return (
        <span className="sg-fp-done" role="status">
          <Check size={13} strokeWidth={2} aria-hidden />
          {st.freed > 0 ? tf("已腾出 {size}", { size: fmtSize(st.freed) }) : t("已清空")}
        </span>
      );
    }
    if (row.bytes <= 0) return null;
    if (row.key === "backups") {
      if (!backupFiles.length) return null; // 列不出是哪几个文件就不给删
      return (
        <Button variant="ghost" size="sm" aria-expanded={confirming} onClick={() => setConfirming((v) => !v)}>
          {t("删除…")}
        </Button>
      );
    }
    const key = row.key;
    return (
      <Button variant="ghost" size="sm" onClick={() => void clear(key)}>
        {t("清空")}
      </Button>
    );
  };

  const confirmBox = () => {
    const files = backupFiles;
    const sum = backupSummary(files);
    const busy = !!acts.backups?.busy;
    return (
      <div
        className="sg-fp-confirm"
        role="group"
        aria-label={t("确认删除旧数据库备份")}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !busy) {
            e.stopPropagation();
            setConfirming(false);
          }
        }}
      >
        <p className="sg-fp-confirm-q">
          {tf("删除 {n} 个升级前的数据库备份（{size}）？当前数据库不受影响，删除后无法恢复。", {
            n: sum.count.toLocaleString(),
            size: fmtSize(sum.bytes),
          })}
        </p>
        <ul className="sg-fp-files">
          {files.map((f) => (
            <li key={f.name}>
              <span className="sg-fp-file-date">{f.modifiedAt > 0 ? fmtDateTime(f.modifiedAt) : "—"}</span>
              <span className="sg-fp-file-name">{f.name}</span>
              <span className="sg-fp-file-size">{fmtSize(f.bytes)}</span>
            </li>
          ))}
        </ul>
        <div className="sg-fp-confirm-btns">
          <Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>
            {t("取消")}
          </Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void deleteBackups(files)}>
            {busy ? t("正在删除…") : t("删除")}
          </Button>
        </div>
      </div>
    );
  };

  const failNote = (key: ClearableKey): string | null => {
    const st = acts[key];
    if (!st?.failed) return null;
    return key === "backups"
      ? tf("{n} 个备份正在使用，没能删除", { n: st.failed.toLocaleString() })
      : tf("{n} 个文件正在使用，先跳过了", { n: st.failed.toLocaleString() });
  };

  const errors = (["thumbnails", "appCache", "backups"] as const).filter((k) => acts[k]?.error);
  const free = freeable(fp);
  const what = freeableActions(fp).map((a) =>
    a === "caches"
      ? t("清空缩略图缓存和应用缓存")
      : a === "thumbnails"
        ? t("清空缩略图缓存")
        : a === "appCache"
          ? t("清空应用缓存")
          : t("删除旧数据库备份"),
  );
  const whatText = what.length === 2 ? tf("{a}、{b}", { a: what[0], b: what[1] }) : (what[0] ?? "");
  // {x} 留着不替换，拆开后把数字单独加粗
  const [footPre, footPost = ""] = tf("可以马上腾出 {x}：{what}。不影响任何截图和文字记录。", { what: whatText }).split("{x}");

  const tipRow = shown !== null && ready ? rows[shown] : null;

  return (
    <section className="card st-card sg-fp" aria-labelledby="sg-fp-title">
      <div className="sg-card-head">
        <h2 className="sg-card-title" id="sg-fp-title">
          {t("每一个字节")}
        </h2>
        {ready ? (
          <span className="sg-card-sub">
            {tf("ScreenMemo 一共 {total} · 条长按占比，从 0 开始", {
              total: fmtSize(total),
            })}
          </span>
        ) : (
          <span className="sg-skel sg-fp-skel-sub" aria-hidden />
        )}
      </div>

      <div className="sg-fp-body" ref={bodyRef}>
        <ul
          className="sg-fp-list"
          tabIndex={rows.length && ready ? 0 : -1}
          aria-label={t("每一项占用（←/→ 切换，Home / End 到第一项 / 最后一项）")}
          aria-describedby={tipRow ? TIP_ID : undefined}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          onKeyDown={onKeyDown}
          onFocus={(e) => {
            if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible")) {
              setKbd(true);
              setActive((a) => a ?? 0);
            }
          }}
          onBlur={(e) => {
            if (e.target === e.currentTarget) setKbd(false);
          }}
        >
          {rows.map((row, i) => {
            const pct = ready ? barPercent(row.bytes, rowsTotal) : 0;
            const note = row.key === "thumbnails" || row.key === "appCache" || row.key === "backups" ? failNote(row.key) : null;
            const open = row.key === "backups" && confirming && backupFiles.length > 0;
            return (
              <li
                key={row.key}
                data-i={i}
                className={`sg-fp-row${row.bytes > 0 ? "" : " zero"}${shown === i && ready ? " on" : ""}${open ? " open" : ""}`}
              >
                <i className={`sg-fp-key ${tone(row)}`} aria-hidden />
                <span className="sg-fp-name">
                  <span className="sg-fp-nm">{t(NAME[row.key])}</span>
                  <span className="sg-fp-desc">{describe(row)}</span>
                </span>
                {ready ? (
                  <span className={`sg-fp-bar ${tone(row)}`} aria-hidden>
                    {pct > 0 && <i style={{ width: `max(2px, ${pct.toFixed(3)}%)` }} />}
                  </span>
                ) : (
                  <span className="sg-fp-bar sg-fp-bar-skel" aria-hidden />
                )}
                <span className="sg-fp-size">{fmtSize(row.bytes)}</span>
                <span className="sg-fp-pct">
                  {ready ? fmtShare(row.bytes, rowsTotal, tenths[i]) : <span className="sg-skel sg-fp-skel-pct" aria-hidden />}
                </span>
                <span className="sg-fp-act">{action(row)}</span>
                {note && <span className="sg-fp-note">{note}</span>}
                {open && confirmBox()}
              </li>
            );
          })}
          {!ready &&
            Array.from({ length: overview ? 4 : 6 }, (_, i) => (
              <li key={`skel-${i}`} className="sg-fp-row sg-fp-skel-row" aria-hidden>
                <i className="sg-fp-key skel" />
                <span className="sg-fp-name">
                  <span className="sg-skel" style={{ width: 56 + ((i * 37) % 48), height: 12 }} />
                  <span className="sg-skel" style={{ width: 96 + ((i * 53) % 80), height: 10 }} />
                </span>
                <span className="sg-fp-bar sg-fp-bar-skel" />
                <span className="sg-fp-size">
                  <span className="sg-skel sg-fp-skel-size" />
                </span>
                <span className="sg-fp-pct">
                  <span className="sg-skel sg-fp-skel-pct" />
                </span>
                <span className="sg-fp-act" />
              </li>
            ))}
        </ul>
        {tipRow && anchor && (
          <ChartTip id={TIP_ID} x={anchor.x} y={anchor.y} width={anchor.width}>
            <div className="sc-tip-head">
              <span className="sc-tip-t1">{t(NAME[tipRow.key])}</span>
              <span className="sc-tip-total">
                {fmtSize(tipRow.bytes)} · {fmtShare(tipRow.bytes, rowsTotal, tenths[shown!])}
              </span>
            </div>
            <div className="sg-fp-tip-note">{tf("共 {n} 字节", { n: tipRow.bytes.toLocaleString() })}</div>
            <div className="sg-fp-tip-desc">{describe(tipRow)}</div>
          </ChartTip>
        )}
      </div>

      {errors.map((k) => (
        <p key={k} className="st-error">
          {k === "backups" ? t("没能删除旧数据库备份：") : k === "thumbnails" ? t("没能清空缩略图缓存：") : t("没能清空应用缓存：")}
          {acts[k]?.error}
        </p>
      ))}

      {ready && free > 0 && whatText && (
        <div className="sg-fp-foot">
          <Sparkles size={14} strokeWidth={1.75} aria-hidden />
          <span>
            {footPre}
            <b>{fmtSize(free)}</b>
            {footPost}
          </span>
        </div>
      )}
    </section>
  );
}
