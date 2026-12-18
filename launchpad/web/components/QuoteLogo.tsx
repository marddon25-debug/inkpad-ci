// A pair's quote asset mark, in the same small round style as USDC: a Uni stock uses UniPad's own
// /api/stock-logo PNG (lib/stockLogo.ts), anything else the pairing logo (lib/pairLogos.ts).
import { TokenAvatar } from "@/components/TokenAvatar";
import { withBase } from "@/lib/basePath";
import { mirrorByAddress } from "@/lib/mirrors";
import { pairLogo } from "@/lib/pairLogos";
import { stockLogoPngPath } from "@/lib/stockLogo";

export function QuoteLogo({ address, symbol, chain = "arc-mainnet", size = 16, className }: {
  address?: string | null; symbol: string; chain?: string; size?: number; className?: string;
}) {
  const m = address && /^0x[0-9a-fA-F]{40}$/.test(address) ? mirrorByAddress(address) : null;
  const src = m ? withBase(stockLogoPngPath(m.symbol)) : pairLogo(symbol, address ? { chain, address } : undefined);
  return <TokenAvatar src={src} symbol={symbol} address={address ?? undefined} size={size} className={className} />;
}
