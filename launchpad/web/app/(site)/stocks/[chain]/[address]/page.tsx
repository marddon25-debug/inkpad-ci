"use client";
// /stocks/<chain>/<address> - one tokenized stock: live price, chart, issuer facts and the trade panel.
import Link from "next/link";
import { useParams } from "next/navigation";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { findStock, ISSUERS, STOCK_CHAINS } from "@/lib/stocks";
import type { StockMarket } from "@/lib/server/stocks";
import { StockLogo, ChainTag, Change, usd, compact } from "@/components/stocks/StockBits";
import { StockChart } from "@/components/stocks/StockChart";
import { StockTrade } from "@/components/stocks/StockTrade";
import { MIRROR_ASSETS, mirrorDeployments } from "@/lib/mirrors";
import { MirrorLogo } from "@/components/mirrors/MirrorBits";
import { BetaTag } from "@/components/ui";

export default function StockPage() {
  const p = useParams<{ chain: string; address: string }>();
  const stock = findStock(String(p.chain ?? ""), decodeURIComponent(String(p.address ?? "")));
  const q = usePoll<{ market: StockMarket }>(stock ? withBase(`/api/stocks?chain=${stock.chain}&address=${stock.address}`) : null, { every: 10_000, persist: true });

  if (!stock) {
    return (
      <div className="mx-auto w-full max-w-[900px]">
        <div className="glass p-6 text-[13px] text-mut">
          This isn&apos;t a listed tokenized stock. <Link href="/stocks/tokens" className="text-white underline underline-offset-2">Back to stock tokens</Link>
        </div>
      </div>
    );
  }
  const m = q.data?.market;
  const iss = ISSUERS[stock.issuer];
  const ch = STOCK_CHAINS[stock.chain];
  const tokenUrl = `${ch.explorer}/token/${stock.address}`;

  return (
    <div className="mx-auto w-full max-w-[1100px]">
      <Link href="/stocks/tokens" className="mb-4 inline-block text-[12px] text-mut hover:text-white">← All stock tokens</Link>
      <header className="mb-5 flex flex-wrap items-center gap-4">
        <StockLogo s={stock} size={44} />
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">{stock.symbol} <span className="text-[15px] font-normal text-mut">{stock.name}</span> <BetaTag className="ml-1" /></h1>
          <div className="flex flex-wrap items-center gap-x-2"><ChainTag chain={stock.chain} /><span className="text-[11px] text-mut">· {iss.label}</span></div>
        </div>
        <div className="ml-auto text-right">
          <div className="font-mono text-2xl text-white">{usd(m?.priceUsd)}</div>
          <div className="font-mono text-[12px]"><Change v={m?.change24h} /> <span className="text-mut">24h</span></div>
        </div>
      </header>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <div className="glass h-[380px] overflow-hidden p-2 sm:h-[440px]">
            {q.loading && !m ? <div className="grid h-full place-items-center text-[12px] text-mut">Loading chart…</div>
              : <StockChart stock={stock} pool={m?.pool} priceUsd={m?.priceUsd ?? null} />}
          </div>
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Market">
            <Stat k="Liquidity" v={compact(m?.liquidityUsd)} />
            <Stat k="Volume 24h" v={compact(m?.volume24hUsd)} />
            <Stat k="Decimals" v={String(stock.decimals)} />
            <Stat k="Route" v={ch.route} />
          </section>
          <section className="glass p-4 text-[12px] leading-relaxed text-mut" aria-labelledby="issuer-h">
            <h2 id="issuer-h" className="mb-2 font-display text-[15px] font-semibold text-white">Issuer and restrictions</h2>
            <p><span className="text-white/85">{iss.label}.</span> {iss.terms}</p>
            <p className="mt-1.5">{iss.onchain} UniPad checks this before every trade, so a blocked trade is never sent.</p>
            <p className="mt-1.5">Tracks the share, is not the share: no voting rights.</p>
            <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              <a href={tokenUrl} target="_blank" rel="noopener noreferrer" className="text-white/80 underline underline-offset-2 hover:text-white">Token on {stock.chain === "robinhood" ? "Blockscout" : "Solscan"}</a>
              <a href={iss.url} target="_blank" rel="noopener noreferrer" className="text-white/80 underline underline-offset-2 hover:text-white">Issuer site</a>
              <span className="break-all font-mono text-[10px]">{stock.address}</span>
            </p>
          </section>
        </div>
        <aside className="lg:sticky lg:top-20 lg:self-start">
          <StockTrade stock={stock} priceUsd={m?.priceUsd ?? null} />
          <UniOnArc address={stock.address} />
        </aside>
      </div>
    </div>
  );
}

/** This exact token has a Uni mirror on Arc (backed 1:1 by it): say so and link there. */
function UniOnArc({ address }: { address: string }) {
  // Where mirrors are live, the backing each one actually deployed with; before that, the catalog's.
  const dep = mirrorDeployments()[0];
  const pool = dep ? dep.stocks : MIRROR_ASSETS;
  const a = pool.find((x) => x.underlying.toLowerCase() === address.toLowerCase());
  if (!a) return null;
  return (
    <Link href={`/stocks?a=${encodeURIComponent(a.symbol)}`} className="glass mt-3 flex items-center gap-3 p-3 transition hover:bg-white/[0.04]">
      <MirrorLogo a={a} size={32} />
      <span className="min-w-0 text-[12px] leading-snug text-mut">
        <span className="block text-[13px] font-semibold text-white">{a.mirrorSymbol} on Arc →</span>
        Backed 1:1 by this token. Trade it with USDC on Arc.
      </span>
    </Link>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="glass p-3">
      <div className="text-[10px] uppercase tracking-wider text-mut">{k}</div>
      <div className="mt-1 font-mono text-[14px] text-white">{v}</div>
    </div>
  );
}
