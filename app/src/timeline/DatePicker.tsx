import { useEffect, useMemo, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { useT } from "../i18n";

/**
 * 标题栏日期按钮组（‹ | 📅 今天 · 11月10日 周二 | ›）+ 日期弹层。
 * 弹层左栏是「有记录的日期」清单，右栏是周一起始的月历（有记录的日子下方打点，
 * 今天加一圈细环，选中是实心）。旧版弹层里的「当日时段」直方图删掉了 ——
 * 时间线页常驻的活动条做的是同一件事。
 *
 * 弹层的开关状态由 App 统一持有（同一时间只开一个菜单，Esc / 点外部关闭也在 App 里）。
 */

export type DatePickerProps = {
  day: string;
  today: string;
  /** stats.days：有记录的日期与帧数 */
  days: { day: string; count: number }[];
  dayCount: number;
  totalCount: number;
  prevDay: string | null;
  nextDay: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (day: string) => void;
};

const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const CAL_WD = ["一", "二", "三", "四", "五", "六", "日"];
const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dateOf = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};

/** 相对日（今天 / 昨天）+ 月日 + 星期；跨年时月日前补年份 */
export function dayParts(day: string, today: string) {
  const d = dateOf(day);
  const t = dateOf(today);
  // Math.round 吃掉夏令时那天的 23 / 25 小时
  const diff = Math.round((t.getTime() - d.getTime()) / 864e5);
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return {
    rel: diff === 0 ? "今天" : diff === 1 ? "昨天" : "",
    md: d.getFullYear() === t.getFullYear() ? md : `${d.getFullYear()}年${md}`,
    wd: WD[d.getDay()],
  };
}

const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

export default function DatePicker({
  day,
  today,
  days,
  dayCount,
  totalCount,
  prevDay,
  nextDay,
  open,
  onOpenChange,
  onPick,
}: DatePickerProps) {
  const t = useT();
  const counts = useMemo(() => new Map(days.map((d) => [d.day, d.count])), [days]);
  const newestFirst = useMemo(() => [...days].sort((a, b) => (a.day < b.day ? 1 : -1)), [days]);

  // 月历显示的月份：每次打开、或者选中日变化时回到选中日所在的月
  const [month, setMonth] = useState(() => day.slice(0, 7));
  useEffect(() => {
    if (open) setMonth(day.slice(0, 7));
  }, [open, day]);

  // 翻月范围：最早有记录的月 … 今天所在的月（以及更晚的数据月，防御时钟回拨）
  const minMonth = useMemo(() => {
    const first = newestFirst.length ? newestFirst[newestFirst.length - 1].day.slice(0, 7) : today.slice(0, 7);
    return first < today.slice(0, 7) ? first : today.slice(0, 7);
  }, [newestFirst, today]);
  const maxMonth = useMemo(() => {
    const last = newestFirst.length ? newestFirst[0].day.slice(0, 7) : today.slice(0, 7);
    return last > today.slice(0, 7) ? last : today.slice(0, 7);
  }, [newestFirst, today]);

  const cells = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7; // 周一起始
    // 固定 6 行 42 格：翻月时弹层高度不跳
    return Array.from({ length: 42 }, (_, k) => {
      const d = new Date(y, m - 1, 1 - lead + k);
      return { key: keyOf(d), date: d.getDate(), outside: d.getMonth() !== m - 1 };
    });
  }, [month]);

  const shiftMonth = (delta: number) => {
    const [y, m] = month.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    setMonth(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  };
  const [calY, calM] = month.split("-").map(Number);

  const p = dayParts(day, today);
  const pick = (d: string) => {
    onPick(d);
    onOpenChange(false);
  };

  return (
    <div className="sh-popwrap" data-menu-root="date">
      <div className="sh-btn-group">
        <button
          type="button"
          className="sh-square"
          disabled={!prevDay}
          onClick={() => prevDay && onPick(prevDay)}
          title="前一天"
          aria-label="前一天"
        >
          <ChevronLeft {...ICON} />
        </button>
        <button
          type="button"
          className={`sh-date-btn${open ? " open" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={`${p.md} ${p.wd} · ${counts.get(day) ?? 0} 帧`}
          onClick={() => onOpenChange(!open)}
        >
          <Calendar {...ICON} />
          <span className="sh-date-label">
            {p.rel ? (
              <>
                <span>{t(p.rel)}</span>
                <span className="sh-dot-sep">·</span>
                <span className="sh-sub">
                  {p.md}
                  <span className="sh-wd"> {p.wd}</span>
                </span>
              </>
            ) : (
              <>
                <span>{p.md}</span>
                <span className="sh-sub sh-wd">{p.wd}</span>
              </>
            )}
          </span>
        </button>
        <button
          type="button"
          className="sh-square"
          disabled={!nextDay}
          onClick={() => nextDay && onPick(nextDay)}
          title="后一天"
          aria-label="后一天"
        >
          <ChevronRight {...ICON} />
        </button>
      </div>

      {open && (
        <div className="sh-pop sh-pop-end sh-pop-date" role="dialog" aria-label="选择日期">
          <div className="sh-pd-top">
            <div className="sh-pd-presets">
              <div className="sh-pop-label">有记录的日期</div>
              <div className="sh-pd-list">
                {newestFirst.length === 0 && <div className="sh-pd-empty">还没有任何记录</div>}
                {newestFirst.map((d) => {
                  const dp = dayParts(d.day, today);
                  return (
                    <button
                      type="button"
                      key={d.day}
                      className={`sh-preset${d.day === day ? " selected" : ""}`}
                      onClick={() => pick(d.day)}
                    >
                      <span className="sh-preset-name">
                        {dp.rel ? (
                          <>
                            {t(dp.rel)} <span className="sh-preset-wd">{dp.md}</span>
                          </>
                        ) : (
                          <>
                            {dp.md} <span className="sh-preset-wd">{dp.wd}</span>
                          </>
                        )}
                      </span>
                      <span className="sh-preset-cnt">{d.count.toLocaleString("en-US")}</span>
                    </button>
                  );
                })}
              </div>
              <div className="sh-pd-total">
                共 {dayCount} 天 · {totalCount.toLocaleString("en-US")} 帧
              </div>
            </div>
            <div className="sh-pd-cal">
              <div className="sh-cal-head">
                <button
                  type="button"
                  className="sh-btn-icon sm sh-outline"
                  disabled={month <= minMonth}
                  onClick={() => shiftMonth(-1)}
                  aria-label="上个月"
                  title="上个月"
                >
                  <ChevronLeft {...ICON} />
                </button>
                <span className="sh-cal-title">
                  {calY} 年 {calM} 月
                </span>
                <button
                  type="button"
                  className="sh-btn-icon sm sh-outline"
                  disabled={month >= maxMonth}
                  onClick={() => shiftMonth(1)}
                  aria-label="下个月"
                  title="下个月"
                >
                  <ChevronRight {...ICON} />
                </button>
              </div>
              <div className="sh-cal-grid">
                {CAL_WD.map((w) => (
                  <span className="sh-cal-wd" key={w}>
                    {w}
                  </span>
                ))}
                {cells.map((c) => {
                  const n = counts.get(c.key);
                  const has = n != null;
                  const cls = [
                    "sh-cal-day",
                    c.outside ? "outside" : "",
                    has ? "has" : "",
                    c.key === today ? "today" : "",
                    c.key === day ? "selected" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <button
                      type="button"
                      key={c.key}
                      className={cls}
                      disabled={!has && c.key !== today}
                      title={has ? `${n} 帧` : c.key === today ? "今天 · 无记录" : "无记录"}
                      aria-current={c.key === day ? "date" : undefined}
                      onClick={() => pick(c.key)}
                    >
                      {c.date}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
