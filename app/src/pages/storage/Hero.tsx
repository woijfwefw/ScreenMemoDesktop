/**
 * 存储页头条（不进卡片）：
 *   右上角：维护状态（一行弱化字）
 *   第一行：「7 个月的屏幕记忆，共占 40.86 GB」——整页唯一的大数字（只有数字是 36px MiSans，单位小一号、弱化）
 *   第二行：还能记多久（按 runway.kind 分几种说法；磁盘快满了才用红色 + 图标）
 *   第三行：依据（近 w 天的节奏 + 当前维护策略；没有速度时不显示）
 *   整盘分段条：ScreenMemo / 其他文件 / ▨ 90 天后约 +X（从可用里划出来）/ 可用；每段悬停或键盘聚焦给 ChartTip
 * 规格见 docs/redesign/storage/SPEC.md「Hero」。
 */
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { currentLang, tf, useT } from "../../i18n";
import { useGeom } from "../../timeline/Scrubber";
import { ChartTip } from "./ChartTip";
import {
  MIN_HISTORY_DAYS,
  addDays,
  dayStart,
  fmtCount,
  fmtShare,
  fmtSize,
  lastRunTime,
  rawBytesPerDay,
  roughDuration,
  whenParts, inSentence as inSentenceFor } from "./model";
import {
  barKeyTarget,
  compressPhrase,
  diskSegments,
  expirePhrase,
  isLowDisk,
  monthLabel,
  projectGrowth,
  splitBar,
  type DiskSegKey,
  type Phrase,
} from "./heroModel";
import type { HeroProps } from "./types";
import "./hero.css";

const GAP_CSS = 2;
const MIN_SEG_CSS = 2;
/** 净增不到 1 MB 就不提（取整后是 0） */
const NOTABLE = 1 << 20;

/** 模板里的 {name} 换成节点（大数字、加粗的值）；中英文同一组占位符 */
function rich(template: string, vars: Record<string, ReactNode>): ReactNode {
  return template.split(/(\{\w+\})/g).map((part, i) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return <Fragment key={i}>{m && m[1] in vars ? vars[m[1]] : part}</Fragment>;
  });
}

/** 英文句中引用设置下拉的选项名（「Keep forever」）时首字母小写 */
const inSentence = (s: string) => inSentenceFor(s, currentLang());

const phrase = (p: Phrase) => (p.vars ? tf(p.key, p.vars) : tf(p.key, {}));

export function Hero({
  overview,
  footprint,
  total,
  today,
  recordedDays,
  rate,
  runway,
  maintenance,
  now,
  rawPerFrame,
  measuredTargetKb,
}: HeroProps) {
  const t = useT();
  const settings = maintenance.settings;
  const disk = footprint?.disk ?? null;

  const growth = useMemo(() => {
    if (!overview || !settings) return null;
    return projectGrowth({ days: overview.days, frames: overview.frames, today, policy: settings, rate, measuredTargetKb });
  }, [overview, settings, today, rate, measuredTargetKb]);

  const low = isLowDisk(runway, disk);

  /* ---------- 右上角：维护状态 ---------- */
  let status: ReactNode = null;
  if (settings) {
    // 和刻度卡的「上次维护」同一个时刻、同一个时钟（now = overview.generatedAt）、同一种写法
    const last = lastRunTime(settings);
    let when: string | null = null;
    if (last) {
      const w = whenParts(last, now);
      const time = w.kind === "date" ? w.text : inSentence(tf(w.kind === "today" ? "今天 {time}" : "昨天 {time}", { time: w.text }));
      when = tf("上次 {time}", { time });
    }
    const tail = maintenance.running ? t("正在维护…") : when ?? t("还没维护过");
    status = settings.autoMaintenance ? (
      <>
        <i className="sg-hero-dot" aria-hidden />
        {t("每天自动维护")}
        <span className="sg-hero-sep">·</span>
        {tail}
      </>
    ) : (
      <>
        {t("自动维护已关闭")}
        <span className="sg-hero-sep">·</span>
        {tail}
      </>
    );
  }

  /* ---------- 第一行：头条 ---------- */
  let headline: ReactNode;
  if (!overview) {
    headline = <span className="sg-skel sg-hero-skel-hl" />;
  } else {
    const [num, unit] = fmtSize(total).split(" ");
    const size = (
      <span className="sg-hero-size">
        <span className="sg-hero-big">{num}</span>
        <span className="sg-hero-unit">{unit}</span>
      </span>
    );
    const d = roughDuration(recordedDays);
    const template =
      recordedDays <= 0
        ? t("屏幕记忆共占 {size}")
        : d.unit === "day"
          ? t("{n} 天的屏幕记忆，共占 {size}")
          : d.unit === "month"
            ? t("{n} 个月的屏幕记忆，共占 {size}")
            : t("{n} 年的屏幕记忆，共占 {size}");
    headline = rich(template, { n: d.n, size });
  }

  /* ---------- 第二行：还能记多久 ---------- */
  /** null = 还没数据（画骨架） */
  let sentence: ReactNode = null;
  const b = (s: string) => <b>{s}</b>;
  if (!overview) {
    sentence = null;
  } else if (recordedDays < MIN_HISTORY_DAYS || runway?.kind === "insufficient") {
    // 记录天数一律用 recordedDays（整页同一个定义）；不需要磁盘数据也能说
    sentence = (
      <>
        {tf("记录满 {need} 天后开始估算还能记多久（已记录 {n} 天）", { need: MIN_HISTORY_DAYS, n: recordedDays })}
        <span className="sg-hero-pips" aria-hidden>
          {Array.from({ length: MIN_HISTORY_DAYS }, (_, i) => (
            <i key={i} className={i < recordedDays ? "on" : undefined} />
          ))}
        </span>
      </>
    );
  } else if (runway) {
    if (runway.kind === "idle") {
      sentence = tf("最近 {n} 天没有新的记录，占用不会再涨。", { n: rate?.windowDays ?? 30 });
    } else if (runway.kind === "plateau") {
      // 「占用」和头条同一个定义：截图的上限 + 数据库、缓存等其他部分（按现在的大小）
      const rest = Math.max(0, total - overview.frames.bytes);
      sentence = rich(t("按现在的设置，占用会稳定在约 {size}，不会写满磁盘。"), { size: b(fmtSize(runway.ceiling + rest)) });
    } else if (runway.capped) {
      sentence = rich(t("可用的 {free} 够记 5 年以上。"), { free: b(fmtSize(disk?.free ?? 0)) });
    } else {
      const d = roughDuration(runway.days);
      const template =
        d.unit === "day"
          ? t("可用的 {free} 大约还能记 {n} 天，到 {date}左右。")
          : d.unit === "month"
            ? t("可用的 {free} 大约还能记 {n} 个月，到 {date}左右。")
            : t("可用的 {free} 大约还能记 {n} 年，到 {date}左右。");
      sentence = rich(template, {
        free: b(fmtSize(disk?.free ?? 0)),
        n: b(String(d.n)),
        date: monthLabel(dayStart(addDays(today, runway.days)), currentLang()),
      });
    }
  } else if (footprint && !disk) {
    sentence = t("读不到数据所在磁盘的可用空间，暂时没法估算还能记多久。");
  }
  // 磁盘快满了（还能记不到 30 天，或可用不到 5%）：不管哪种说法都在前面加红色的图标 + 一句
  const runwayLine: ReactNode =
    sentence == null ? (
      <span className="sg-skel sg-hero-skel-line" />
    ) : low ? (
      <>
        <TriangleAlert className="sg-hero-alert" size={16} aria-hidden />
        <b>{t("磁盘快满了")}</b>
        <span className="sg-hero-sep">·</span>
        {sentence}
      </>
    ) : (
      sentence
    );

  /* ---------- 第三行：依据 ---------- */
  let basis: ReactNode = null;
  if (overview && rate && settings) {
    const c = compressPhrase(settings.compressAfterDays);
    const e = inSentence(phrase(expirePhrase(settings.expireAfterDays)));
    let policy = c ? tf("{compress}、{expire}", { compress: phrase(c), expire: e }) : tf("不压缩、{expire}", { expire: e });
    if (!settings.autoMaintenance && !maintenance.nothingEnabled) policy += t("（自动维护关着，要手动维护才会这样）");
    // 每天新增按原始大小写（推算假设的写入速度）：窗口里已经压过的日子按原始单帧大小折回去
    const vars = {
      w: rate.windowDays,
      frames: fmtCount(rate.framesPerDay),
      bytes: fmtSize(rawBytesPerDay(rate, rawPerFrame)),
      policy,
    };
    basis =
      recordedDays < MIN_HISTORY_DAYS
        ? tf("近 {w} 天平均每天 {frames} 帧、{bytes}；{policy}。", vars)
        : tf("按近 {w} 天的节奏估算：平均每天 {frames} 帧、{bytes}；{policy}。只算 ScreenMemo 自己的增长。", vars);
  }

  return (
    <section className="sg-hero" aria-busy={!overview}>
      <div className="sg-hero-top">
        <h1 className="sg-hero-hl">{headline}</h1>
        {status && <div className="sg-hero-status">{status}</div>}
      </div>
      <p className={`sg-hero-runway${low ? " low" : ""}`}>{runwayLine}</p>
      {basis && <p className="sg-hero-basis">{basis}</p>}
      <DiskBar
        overview={overview}
        footprint={footprint}
        total={total}
        growth={growth}
        windowDays={rate?.windowDays ?? null}
      />
    </section>
  );
}

/* ---------------- 整盘分段条 ---------------- */

type DiskBarProps = {
  overview: HeroProps["overview"];
  footprint: HeroProps["footprint"];
  total: number;
  growth: number | null;
  windowDays: number | null;
};

function DiskBar({ overview, footprint, total, growth, windowDays }: DiskBarProps) {
  const t = useT();
  const tipId = useId();
  const barRef = useRef<HTMLDivElement>(null);
  const geom = useGeom(barRef);
  const [hover, setHover] = useState<DiskSegKey | null>(null);
  const [kbd, setKbd] = useState<DiskSegKey | null>(null);

  const disk = footprint?.disk ?? null;
  const screenshots = overview?.frames.bytes ?? 0;
  const notable = growth != null && Math.abs(growth) >= NOTABLE;
  // 不到 1 MB 的净增不画（图例里也不提）
  const split = disk ? diskSegments(disk, total, notable ? growth : null) : null;

  const dpr = geom?.dpr ?? 1;
  const widthDev = geom ? Math.round(geom.w * dpr) : 0;
  const gapDev = Math.max(1, Math.round(GAP_CSS * dpr));
  const widths = split ? splitBar(widthDev, gapDev, split.segs.map((s) => s.bytes), Math.max(1, Math.round(MIN_SEG_CSS * dpr))) : [];
  const live = split ? split.segs.map((s, i) => ({ ...s, w: widths[i] })).filter((s) => s.w > 0) : [];
  let x = 0;
  const placed = live.map((s) => {
    const left = x;
    x += s.w + gapDev;
    return { ...s, left };
  });

  const active = hover ?? kbd;
  const activeSeg = placed.find((s) => s.key === active) ?? null;
  // 提示挂在整个头条上（.sg-hero 是定位容器），放在条的上方：条上面有三行字的空间，不会翻到下面盖住卡片
  const [barTop, setBarTop] = useState(0);
  useLayoutEffect(() => {
    if (active && barRef.current) setBarTop(barRef.current.offsetTop);
  }, [active]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = barKeyTarget(e.key, placed.findIndex((s) => s.key === kbd), placed.length);
    if (next === undefined) return;
    if (next === null) {
      // Escape：收起提示（键盘和鼠标悬停的都收）；本来就没有提示就不拦，留给外层
      if (kbd == null && hover == null) return;
      e.preventDefault();
      setKbd(null);
      setHover(null);
      return;
    }
    e.preventDefault();
    setHover(null);
    setKbd(placed[next].key);
  };

  let tip: ReactNode = null;
  if (activeSeg && disk && split) {
    const exact = (bytes: number) => tf("{bytes} 字节 · 占整盘 {pct}", { bytes: fmtCount(bytes), pct: fmtShare(bytes, disk.total) });
    const head = (title: string, value: string) => (
      <div className="sc-tip-head">
        <span className="sc-tip-t1">{title}</span>
        <span className="sc-tip-total">{value}</span>
      </div>
    );
    const k = activeSeg.key;
    tip =
      k === "app" ? (
        <>
          {head("ScreenMemo", fmtSize(total))}
          <ul className="sc-tip-rows sg-hero-tip-rows">
            <li>
              <i className="sc-tip-key sg-hero-k-shots" />
              <span className="sc-tip-name">{t("截图")}</span>
              <span className="sc-tip-n">{fmtSize(screenshots)}</span>
            </li>
            {footprint && total > screenshots && (
              <li>
                <i className="sc-tip-key sg-hero-k-rest" />
                <span className="sc-tip-name">{t("数据库、缓存和其他")}</span>
                <span className="sc-tip-n">{fmtSize(total - screenshots)}</span>
              </li>
            )}
          </ul>
          <div className="sc-tip-note">{exact(total)}</div>
        </>
      ) : k === "other" ? (
        <>
          {head(t("其他文件"), fmtSize(split.other))}
          <div className="sc-tip-note">{t("这块磁盘上 ScreenMemo 以外的文件")}</div>
          <div className="sc-tip-note">{exact(split.other)}</div>
        </>
      ) : k === "growth" ? (
        <>
          {head(t("90 天后约"), `+${fmtSize(growth ?? 0)}`)}
          {split.fillsWithin && <div className="sc-tip-note">{t("超过了现在的可用空间")}</div>}
          <div className="sc-tip-note">{tf("估算：按近 {w} 天的节奏和现在的维护设置", { w: windowDays ?? 30 })}</div>
        </>
      ) : (
        <>
          {head(t("可用"), fmtSize(disk.free))}
          {split.carved > 0 && !split.fillsWithin && (
            <div className="sc-tip-note">{tf("90 天后约剩 {size}", { size: fmtSize(disk.free - split.carved) })}</div>
          )}
          <div className="sc-tip-note">{exact(disk.free)}</div>
        </>
      );
  }

  // 读屏：焦点一直在条上，只换 aria-describedby 的内容读屏不会再念；键盘换段时在 live 区念一下这一段
  const kbdSeg = kbd ? placed.find((s) => s.key === kbd) : undefined;
  let announce = "";
  if (kbdSeg && disk && split) {
    const k = kbdSeg.key;
    announce =
      k === "app"
        ? `ScreenMemo ${fmtSize(total)}`
        : k === "other"
          ? `${t("其他文件")} ${fmtSize(split.other)}`
          : k === "growth"
            ? `${t("90 天后约")} +${fmtSize(growth ?? 0)}`
            : `${t("可用")} ${fmtSize(disk.free)}`;
  }

  const ready = !!overview && !!footprint;

  return (
    <div className="sg-hero-disk">
      <span className="sg-sr" aria-live="polite">
        {announce}
      </span>
      {/* 同一个元素：骨架和真条共用，useGeom 量的一直是它 */}
      <div
        ref={barRef}
        className={!ready ? "sg-hero-bar sg-skel" : disk ? "sg-hero-bar" : "sg-hero-bar empty"}
        tabIndex={ready && disk ? 0 : -1}
        role="group"
        aria-label={t("数据所在磁盘的占用（← → 切换分段）")}
        aria-describedby={tip ? tipId : undefined}
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && placed.length) setKbd(placed[0].key);
        }}
        onBlur={() => setKbd(null)}
        onMouseLeave={() => setHover(null)}
      >
        {ready &&
          placed.map((s) => (
            <i
              key={s.key}
              className={`sg-hero-seg ${s.key}${active === s.key ? " on" : ""}`}
              style={{ left: s.left / dpr, width: s.w / dpr }}
              onMouseEnter={() => setHover(s.key)}
            />
          ))}
      </div>
      {activeSeg && tip && (
        <ChartTip id={tipId} x={(activeSeg.left + activeSeg.w / 2) / dpr} y={barTop} width={geom?.w ?? 0}>
          {tip}
        </ChartTip>
      )}
      <div className="sg-hero-leg">
        {!ready ? (
          <span className="sg-skel sg-hero-skel-leg" />
        ) : (
          <>
            <span className="sg-hero-li">
              <i className="sg-hero-key app" />
              ScreenMemo <b>{fmtSize(total)}</b>
              {footprint && total > screenshots && <span className="sg-hero-muted">{tf("（截图 {size}）", { size: fmtSize(screenshots) })}</span>}
            </span>
            <span className="sg-hero-li">
              <i className="sg-hero-key other" />
              {t("其他文件")} <b>{split ? fmtSize(split.other) : "—"}</b>
            </span>
            {split && notable && growth != null && growth > 0 && (
              <span className="sg-hero-li">
                <i className="sg-hero-key growth" />
                {split.fillsWithin ? t("90 天内会用完可用空间") : tf("90 天后约 +{size}", { size: fmtSize(growth) })}
              </span>
            )}
            {split && notable && growth != null && growth < 0 && (
              <span className="sg-hero-li">{tf("90 天后约 −{size}", { size: fmtSize(-growth) })}</span>
            )}
            {/* 宽的时候「数据所在磁盘 · 共 …」靠右；窄的时候跟在「可用」后面，两个一起折行（hero.css 的容器查询） */}
            <span className="sg-hero-tail">
              <span className="sg-hero-li">
                <i className="sg-hero-key free" />
                {t("可用")} <b>{disk ? fmtSize(disk.free) : "—"}</b>
              </span>
              <span className="sg-hero-li sg-hero-disk-total">{tf("数据所在磁盘 · 共 {size}", { size: disk ? fmtSize(disk.total) : "—" })}</span>
            </span>
          </>
        )}
      </div>
    </div>
  );
}

