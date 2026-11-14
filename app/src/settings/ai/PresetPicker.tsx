/**
 * 选择服务商：搜索 + 左侧分组导航（跟随滚动）+ 三列卡片。方向键在卡片间移动（上下按列对齐，跨分组也一样），Enter 选中。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Search, X } from "lucide-react";
import { t, tf } from "../../i18n";
import { GROUPS, PRESET_CARDS, presetSearchText, type PresetCard, type PresetGroup } from "../../ai/presets";
import { ProviderMark } from "./ProviderMark";
import { Badge, cardName } from "./util";

function highlight(text: string, query: string): ReactNode {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return text;
  const lower = text.toLowerCase();
  const marks: [number, number][] = [];
  for (const term of terms) {
    let i = lower.indexOf(term);
    while (i >= 0) {
      marks.push([i, i + term.length]);
      i = lower.indexOf(term, i + term.length);
    }
  }
  if (!marks.length) return text;
  marks.sort((a, b) => a[0] - b[0]);
  const out: ReactNode[] = [];
  let at = 0;
  for (const [s, e] of marks) {
    if (s < at) continue;
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={s}>{text.slice(s, e)}</mark>);
    at = e;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** 搜索文本：原文（中文名、说明、别名、id）+ 界面语言下显示的名称与说明（英文界面里搜英文说明也能命中） */
const searchText = (c: PresetCard) => `${presetSearchText(c)} ${cardName(c)} ${t(c.caption)}`.toLowerCase();

/**
 * 方向键在网格里走：左右按顺序；上下找上一行 / 下一行里横向位置最接近的那张（跨分组时也按列对齐）。
 */
function nextCard(all: HTMLElement[], i: number, key: string): number {
  if (key === "ArrowRight") return i + 1;
  if (key === "ArrowLeft") return i - 1;
  if (key === "Home") return 0;
  if (key === "End") return all.length - 1;
  const cur = all[i].getBoundingClientRect();
  const cx = cur.left + cur.width / 2;
  const down = key === "ArrowDown";
  const rows = all
    .map((el, idx) => ({ idx, r: el.getBoundingClientRect() }))
    .filter(({ r }) => (down ? r.top > cur.top + cur.height / 2 : r.bottom < cur.bottom - cur.height / 2));
  if (!rows.length) return down ? all.length : -1;
  const rowTop = down ? Math.min(...rows.map((x) => x.r.top)) : Math.max(...rows.map((x) => x.r.top));
  const row = rows.filter((x) => Math.abs(x.r.top - rowTop) < 2);
  row.sort((a, b) => Math.abs(a.r.left + a.r.width / 2 - cx) - Math.abs(b.r.left + b.r.width / 2 - cx));
  return row[0].idx;
}

export function PresetPicker({
  mode,
  currentCardId,
  added,
  detected,
  legacy = false,
  onPick,
  footer,
}: {
  mode: "new" | "change";
  currentCardId?: string;
  added: Map<string, number>;
  detected: Set<string>;
  /** 旧版主进程：存不下 protocol，「自定义 Anthropic 兼容」暂时不能选 */
  legacy?: boolean;
  onPick: (card: PresetCard) => void;
  footer: (info: { count: number; searching: boolean }) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<PresetGroup>("common");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 点了左侧分组：平滑滚动期间不让滚动跟随改掉高亮（最后一组滚不到顶，否则会落在前一组） */
  const lockRef = useRef<{ id: PresetGroup; timer?: number } | null>(null);

  useEffect(() => {
    requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.clearTimeout(lockRef.current?.timer);
  }, []);

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = useMemo(
    () => PRESET_CARDS.filter((c) => terms.every((term) => searchText(c).includes(term))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query],
  );
  const groups = GROUPS.map((g) => ({ ...g, cards: hits.filter((c) => c.preset.group === g.id) })).filter((g) => g.cards.length > 0);
  const disabledCard = (c: PresetCard) => legacy && c.protocol === "anthropic";

  const releaseLockSoon = (ms: number) => {
    const lock = lockRef.current;
    if (!lock) return;
    window.clearTimeout(lock.timer);
    lock.timer = window.setTimeout(() => {
      lockRef.current = null;
    }, ms);
  };

  // 滚动跟随：最后一个顶端已经滚过列表顶部的分组；滚到底时是最后一组
  const onScroll = () => {
    const list = listRef.current;
    // 对话框还没 showModal（display: none）时所有位置都是 0：这时不算，否则会落到最后一组
    if (!list || !list.clientHeight) return;
    if (lockRef.current) {
      // 平滑滚动还在进行：等它停下 150ms 再交还给滚动跟随
      releaseLockSoon(150);
      if (activeGroup !== lockRef.current.id) setActiveGroup(lockRef.current.id);
      return;
    }
    const top = list.getBoundingClientRect().top;
    let current = groups[0]?.id;
    for (const g of groups) {
      const el = list.querySelector<HTMLElement>(`[data-group="${g.id}"]`);
      if (el && el.getBoundingClientRect().top - top <= 12) current = g.id;
    }
    if (list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 2) current = groups[groups.length - 1]?.id;
    if (current && current !== activeGroup) setActiveGroup(current);
  };
  // 只在真正滚动、或搜索结果变了时重算（别的重绘不改高亮：点过的分组在滚动停下后保持高亮）
  useEffect(() => {
    if (lockRef.current) return;
    // 等布局出来（第一次挂载时对话框在父组件的 effect 里才 showModal）
    const raf = requestAnimationFrame(() => {
      if (!lockRef.current) onScroll();
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const jump = (id: PresetGroup) => {
    const list = listRef.current;
    const el = list?.querySelector<HTMLElement>(`[data-group="${id}"]`);
    if (!list || !el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.clearTimeout(lockRef.current?.timer);
    lockRef.current = { id };
    // 已经在那个位置（不会触发滚动）也要按时释放
    releaseLockSoon(reduce ? 50 : 600);
    list.scrollTo({ top: el.offsetTop - list.offsetTop, behavior: reduce ? "auto" : "smooth" });
    setActiveGroup(id);
  };

  const cards = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".sai-card") ?? [])];
  const onCardsKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const all = cards();
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next = nextCard(all, i, e.key);
    if (next < 0 && (e.key === "ArrowUp" || e.key === "ArrowLeft")) {
      searchRef.current?.focus();
      return;
    }
    all[Math.max(0, Math.min(all.length - 1, next))]?.focus();
  };

  return (
    <div className="sai-picker">
      <div className="sai-picker-search">
        <label className="sai-search">
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || (e.key === "Enter" && hits.length > 0)) {
                e.preventDefault();
                const first = hits.find((c) => !disabledCard(c));
                if (e.key === "Enter" && terms.length && first) onPick(first);
                else cards()[0]?.focus();
              }
            }}
            placeholder={t("搜索服务商，例如：千问、火山、本地")}
            aria-label={t("搜索服务商")}
            spellCheck={false}
            autoComplete="off"
          />
          {query && (
            <button type="button" className="sai-icon-btn" aria-label={t("清空搜索")} onClick={() => (setQuery(""), searchRef.current?.focus())}>
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          )}
        </label>
      </div>
      <div className="sai-picker-body">
        {groups.length > 0 && (
          <nav className="sai-picker-nav" aria-label={t("服务商分组")}>
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                className="sai-picker-navitem"
                aria-current={activeGroup === g.id ? "true" : undefined}
                onClick={() => jump(g.id)}
              >
                <span>{t(g.name)}</span>
                <span className="sai-num sai-faint">{g.cards.length}</span>
              </button>
            ))}
          </nav>
        )}
        <div className="sai-picker-list" ref={listRef} onScroll={onScroll} onKeyDown={onCardsKey}>
          {groups.length === 0 ? (
            <div className="sai-picker-empty">
              <p>{t("没有匹配的服务商。")}</p>
              <div>
                <button type="button" className="sai-btn" onClick={() => (setQuery(""), searchRef.current?.focus())}>
                  {t("清空搜索")}
                </button>
                <button type="button" className="sai-btn" onClick={() => onPick(PRESET_CARDS.find((c) => c.cardId === "custom")!)}>
                  {t("用自定义兼容接口连接")}
                </button>
              </div>
            </div>
          ) : (
            groups.map((g) => (
              <section key={g.id} data-group={g.id} className="sai-picker-group" aria-label={t(g.name)}>
                <h3 className="sai-picker-head">
                  {t(g.name)}
                  <span>{t(g.hint)}</span>
                </h3>
                <div className="sai-picker-grid">
                  {g.cards.map((c) => {
                    const n = added.get(c.cardId) ?? 0;
                    const off = disabledCard(c);
                    // 「·」跟着前一段走：折行时不会出现在第二行开头
                    const caption = t(c.caption).replace(/ · /g, " · ");
                    return (
                      <button
                        key={c.cardId}
                        type="button"
                        className="sai-card"
                        onClick={() => !off && onPick(c)}
                        aria-disabled={off || undefined}
                        title={off ? t("重启 ScreenMemo 后才能保存「Anthropic 兼容」这个选项") : `${cardName(c)} · ${caption}`}
                        data-current={mode === "change" && currentCardId === c.cardId ? "" : undefined}
                      >
                        <ProviderMark card={c} size={28} />
                        <span className="sai-card-text">
                          <span className="sai-card-name">
                            <span>{highlight(cardName(c), query)}</span>
                            {mode === "change" && currentCardId === c.cardId && <Badge tone="accent">{t("当前")}</Badge>}
                            {n > 0 && <Badge>{n > 1 ? tf("已添加 {n}", { n }) : t("已添加")}</Badge>}
                            {detected.has(c.cardId) && n === 0 && <Badge tone="success">{t("已检测到")}</Badge>}
                            {off && <Badge tone="warn">{t("需重启")}</Badge>}
                          </span>
                          <span className="sai-card-cap">{highlight(caption, query)}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>
      </div>
      {footer({ count: hits.length, searching: terms.length > 0 })}
    </div>
  );
}
