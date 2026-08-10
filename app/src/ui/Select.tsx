/**
 * 自定义下拉组件（替代系统原生 <select>，风格与 hm-menu 一致）：
 * - Select：固定选项单选
 * - Combo：自由输入 + 建议列表（模型 ID 这类既要下拉又要可自定义的场景）
 */
import { useEffect, useRef, useState } from "react";

export type SelectOpt = { value: string; label: string };

function useOutsideClose(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

export function Select({
  value,
  options,
  onChange,
  className,
}: {
  value: string;
  options: SelectOpt[];
  onChange: (v: string) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useOutsideClose(open, () => setOpen(false));
  const cur = options.find((o) => o.value === value);

  return (
    <div className={`cs ${className ?? ""}`} ref={ref}>
      <button type="button" className={`cs-btn${open ? " open" : ""}`} onClick={() => setOpen((v) => !v)}>
        <span className="cs-label">{cur?.label ?? value ?? ""}</span>
        <svg className="cs-caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M2 3.5 L5 6.5 L8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="cs-menu">
          {options.map((o) => (
            <button
              type="button"
              key={o.value}
              className={`cs-item${o.value === value ? " on" : ""}`}
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              <span className="cs-item-label">{o.label}</span>
              {o.value === value && <span className="cs-check">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Combo({
  value,
  onChange,
  suggestions,
  placeholder,
  loading,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  suggestions: string[];
  placeholder?: string;
  loading?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useOutsideClose(open, () => setOpen(false));

  const q = value.trim().toLowerCase();
  const exact = suggestions.some((s) => s.toLowerCase() === q);
  // 已选中列表项时展示全部（方便换选）；输入中按子串过滤
  const shown = (q && !exact ? suggestions.filter((s) => s.toLowerCase().includes(q)) : suggestions).slice(0, 200);

  return (
    <div className={`cs cs-combo ${className ?? ""}`} ref={ref}>
      <input
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
      />
      {(loading || suggestions.length > 0) && (
        <svg className="cs-caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden onMouseDown={(e) => { e.preventDefault(); setOpen((v) => !v); }}>
          <path d="M2 3.5 L5 6.5 L8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      {open && (loading || shown.length > 0) && (
        <div className="cs-menu">
          {loading && <div className="cs-empty">正在拉取模型列表…</div>}
          {shown.map((s) => (
            <button
              type="button"
              key={s}
              className={`cs-item${s === value ? " on" : ""}`}
              onClick={() => {
                onChange(s);
                setOpen(false);
              }}
            >
              <span className="cs-item-label">{s}</span>
              {s === value && <span className="cs-check">✓</span>}
            </button>
          ))}
          {!loading && shown.length === 0 && <div className="cs-empty">无匹配，可直接输入</div>}
        </div>
      )}
    </div>
  );
}
