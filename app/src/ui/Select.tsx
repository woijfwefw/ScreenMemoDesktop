/**
 * 全站共用的下拉与组合框 —— 现在由 beUI（beui.dev）的 Select / Combobox 驱动。
 *
 * 对外 API 一个字没改（Select: value/options/onChange/className，
 * Combo: value/onChange/suggestions/placeholder/loading/className），
 * 所以 Settings / Dynamics / Apps / HistoryMaintenance / Ai 五个页面的调用点不用动。
 *
 * 换过来白拿的东西：原来这两个组件**没有任何键盘导航**，也没有 ARIA 角色 ——
 * 只能用鼠标点。beUI 版本自带 ↑↓/Home/End/Enter/Esc、role="listbox"/"option"、
 * aria-expanded/aria-activedescendant，以及开合动画。
 *
 * 根节点都挂了 beui-scope：那份作用域 reset 得跟着组件走，不然 beUI 的内部
 * 元素会吃到浏览器默认外观（见 beui.css 的说明）。
 */
import { useMemo } from "react";
import {
  Select as BeSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/motion/select";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/motion/combobox";
import { cn } from "@/lib/utils";

export type SelectOpt = { value: string; label: string };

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
  return (
    <BeSelect value={value} onValueChange={onChange} className={cn("beui-scope cs", className)}>
      <SelectTrigger>
        {/* 值不在 options 里时（比如历史遗留的配置）退回显示原始值，不要显示成空 */}
        <SelectValue placeholder={value || ""} />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </BeSelect>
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
  // 这个框要能填**任意**字符串（模型 ID 常常不在 /models 返回里），
  // 而 beUI 的 Combobox 原本是「选择器」：query 与 value 分离，关闭时清空 query。
  // 三步把它变成自由输入：
  //   1. query 受控绑到 value —— 打开时输入框显示当前值，而不是空；
  //   2. onQueryChange 忽略空串 —— 关闭时那次 updateQuery("") 就不会把值清掉；
  //   3. 把当前值也注册成一个 item —— 否则 labelFor(value) 取不到，收起后显示空。
  const q = value.trim().toLowerCase();
  const exact = suggestions.some((s) => s.toLowerCase() === q);
  // 已经选中列表里的项时展示全部（方便换选）；正在输入时按子串过滤。
  const shown = useMemo(
    () => (q && !exact ? suggestions.filter((s) => s.toLowerCase().includes(q)) : suggestions).slice(0, 200),
    [suggestions, q, exact],
  );
  const items = useMemo(
    () => (value && !suggestions.includes(value) ? [value, ...shown] : shown),
    [value, suggestions, shown],
  );

  return (
    <Combobox
      value={value}
      onValueChange={onChange}
      query={value}
      onQueryChange={(next) => {
        if (next) onChange(next);
      }}
      filter={() => true} /* 过滤已经在上面按老规则做完了 */
      className={cn("beui-scope cs cs-combo", className)}
    >
      <ComboboxTrigger>
        <ComboboxInput
          placeholder={placeholder}
          aria-label={placeholder ?? "输入或选择"}
          spellCheck={false}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </ComboboxTrigger>
      <ComboboxContent>
        <ComboboxList>
          {items.map((s) => (
            <ComboboxItem key={s} value={s}>
              {s}
            </ComboboxItem>
          ))}
          <ComboboxEmpty>{loading ? "正在拉取模型列表…" : "无匹配，可直接输入"}</ComboboxEmpty>
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
