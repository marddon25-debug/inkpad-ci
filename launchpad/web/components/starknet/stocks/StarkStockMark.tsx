// The STARKStock mark (owner 2026-12-19: option B Candles; the brand kit is copied to
// public/starkstock). Used on the stocks side only; STARKPad keeps its own logo everywhere else.
import { withBase } from "@/lib/basePath";

export const STARKSTOCK_MARK = "/starkpad/starkstock/starkstock-mark.svg";

/** The three candles on STARKStock's navy tile. `size` in px; decorative unless `label` is given. */
export function StarkStockMark({ size = 16, tile = false, label, className }: { size?: number; tile?: boolean; label?: string; className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  const img = <img src={withBase(STARKSTOCK_MARK)} width={size} height={size} alt={label ?? ""} aria-hidden={label ? undefined : true} draggable={false} className={tile ? "h-full w-full" : className} />;
  if (!tile) return img;
  return (
    <span className={`grid shrink-0 place-items-center rounded-[28%] bg-[#12123F] p-[14%] ring-1 ring-white/10 ${className ?? ""}`} style={{ width: size, height: size }}>
      {img}
    </span>
  );
}
