/**
 * 服务商标记：中性底板（不透明 --sai-chip + 1px 细线）里放预设的 logo；没有 logo 的用 1–3 个字的字标。
 * 不用品牌色铺底，只有 SVG 自己带颜色；单色 SVG 用 mask + currentColor，深色主题下不发黑。
 * 16px 不画底板，只画图形（选择器小节头、用途按钮里）。
 */
import { Cable, Plug } from "lucide-react";
import { cardOf, type PresetCard } from "../../ai/presets";

export function ProviderMark({
  card,
  entry,
  size = 28,
}: {
  card?: PresetCard;
  entry?: { provider: string; protocol?: string };
  size?: 28 | 24 | 16;
}) {
  const c = card ?? cardOf(entry ?? { provider: "custom" });
  const p = c.preset;
  const glyph = size === 16 ? 16 : size === 24 ? 16 : 18;
  const src = p.logo ? `${import.meta.env.BASE_URL}ai-icons/${p.logo}` : null;
  let inner;
  if (c.cardId === "custom" || c.cardId === "custom-anthropic") {
    const Icon = c.cardId === "custom" ? Plug : Cable;
    inner = <Icon size={size === 16 ? 14 : 15} strokeWidth={1.75} aria-hidden />;
  } else if (src && p.logoMono) {
    inner = (
      <span
        className="sai-mark-mask"
        style={{ width: glyph, height: glyph, WebkitMaskImage: `url("${src}")`, maskImage: `url("${src}")` }}
        aria-hidden
      />
    );
  } else if (src) {
    inner = <img src={src} alt="" width={glyph} height={glyph} draggable={false} aria-hidden />;
  } else {
    const text = p.monogram ?? p.name.slice(0, 1);
    inner = (
      <span className="sai-mark-mono" data-len={text.length} aria-hidden>
        {text}
      </span>
    );
  }
  return (
    <span className="sai-mark" data-size={size} aria-hidden>
      {inner}
    </span>
  );
}
