// Market marks for the Up / Down markets: drawn here, one neutral monogram tile per market.
// Deliberately NOT the companies' or index providers' logos (those are trademarks we have no
// licence for; an index name on a wagering product is exactly what their owners police).
import type { BinaryMarketInfo } from "@/lib/binary/config";

const TONE: Record<BinaryMarketInfo["kind"], [string, string]> = {
  index: ["#2a3f8f", "#9db4ff"],
  stock: ["#1f4f4a", "#8fe3d4"],
  crypto: ["#5a3a12", "#ffcf7a"],
};

export function MarketLogo({ market, size = 32 }: { market: BinaryMarketInfo; size?: number }) {
  const [bg, fg] = TONE[market.kind];
  const text = market.key.length > 4 ? market.key.slice(0, 4) : market.key;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={market.name} className="shrink-0">
      <rect width="32" height="32" rx={market.kind === "crypto" ? 16 : 8} fill={bg} />
      {market.kind === "index" && <path d="M5 23l6-6 4 3 6-8 6 5" fill="none" stroke={fg} strokeOpacity=".35" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />}
      <text x="16" y="17" textAnchor="middle" dominantBaseline="middle" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace" fontWeight="700" fontSize={text.length >= 4 ? 9 : text.length === 3 ? 11 : 13} fill={fg}>
        {text}
      </text>
    </svg>
  );
}
