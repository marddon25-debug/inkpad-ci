"use client";
// The body of MirrorCard: everything that needs the Arc-tied market (and so starknet.js through StarknetOracleTrade).
// Loaded by MirrorCard with next/dynamic ONLY once the mirrors answer names a mirror, so a Starknet token that is not
// a mirror (nearly all of them) never downloads it.
import Link from "next/link";
import { useMarketList } from "@/lib/client/registeredMarkets";
import { oraclePoolsFor } from "@/lib/multichain/oraclePools";
import { STARKNET_DOMAIN } from "@/lib/multichain/core";
import { StarknetOracleTrade } from "@/components/multichain/StarknetOracleTrade";
import { arcTokenUrl } from "@/lib/starknet/links";
import { ExternalLink } from "@/components/icons";

export interface MirrorInfo { copy: string; arcToken: string; name: string; symbol: string; decimals: number }

export function Mirror({ m }: { m: MirrorInfo }) {
  const markets = useMarketList(5042, m.arcToken);
  const tied = oraclePoolsFor(5042, m.arcToken, markets).find((p) => p.chainId === STARKNET_DOMAIN && BigInt(p.copy) === BigInt(m.copy)) ?? null;
  return (
    <div className="glass space-y-2 p-4" data-testid="mirror-card">
      <div className="flex items-center justify-between gap-2 text-sm font-bold">
        <span>Mirror of ${m.symbol} on Arc</span>
        <a className="text-[11px] font-normal text-mut" href={arcTokenUrl(m.arcToken)} target="_blank" rel="noreferrer">Arc<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>
      </div>
      {tied ? (
        <>
          <p className="text-[12px] text-mut">This copy has a market tied to Arc&apos;s price: it fills at the same price as on Arc.</p>
          <StarknetOracleTrade e={tied} homeToken={m.arcToken} symbol={m.symbol} decimals={m.decimals} homeName="Arc" />
        </>
      ) : null}
      <p className="text-[12px] text-mut">
        1 copy here = 1 ${m.symbol} locked on Arc (Hyperlane, no owner). {tied ? "It trades at Arc's price and market cap: every buy and sell here is replayed on Arc's pool, so Arc's chart stays the one price." : "No Arc-tied market for it on Starknet yet: it can be moved to and from Arc, and trades once its market is stocked."}
      </p>
      <Link prefetch={false} href={`/starknet?mirror=${m.arcToken}#mirror`} className="btn-ghost btn-sm block text-center">Move from or to Arc</Link>
    </div>
  );
}
