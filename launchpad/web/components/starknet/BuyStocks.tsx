"use client";
// BUY STOCKS FROM STARKNET. No real tokenized stock exists on Starknet (2026-10-27: the AVNU, Ekubo and StarkGate
// lists hold only meme tokens named after companies), so a Starknet user buys the real, issuer-backed ones where
// they live: (1) the bridge moves USDC (to Solana) or ETH (to Robinhood Chain) out of Starknet (quoted 2026-10-27: ~25 s to Solana, ~7 s to Robinhood),
// (2) the UniPad stock page buys the stock with what arrived. Nothing new is custodied or signed here.
import { LogoImg } from "@/components/CoinLogo";
import { useMemo, useState } from "react";
import Link from "next/link";
import { ISSUERS, STOCK_CHAINS, STOCKS, type Stock, type StockChain } from "@/lib/stocks";
import { BridgeOut } from "./BridgeOut";

const BRIDGE_NET: Record<StockChain, { net: string; pay: string; secs: number }> = {
  solana: { net: "SOLANA_MAINNET", pay: "USDC", secs: 25 },
  robinhood: { net: "ROBINHOOD_MAINNET", pay: "ETH", secs: 7 },
};
const POPULAR = ["TSLA", "NVDA", "AAPL", "SPY", "QQQ", "MSTR", "COIN", "HOOD", "GOOGL", "AMZN", "META", "CRCL"];
// starkpad.fun serves only STARKPad (every other page redirects to /starknet), so the stock page opens on unipad.club
const stockHref = (s: Stock) => {
  const path = `/stocks/${s.chain}/${s.address}`;
  return typeof window !== "undefined" && /^(?:(?:www\.)?starkpad\.fun|starkpad\.unipad\.club)$/i.test(window.location.hostname) ? `https://unipad.club/launchpad${path}` : path;
};
const base = (sym: string) => sym.replace(/(x|on)$/i, "").toUpperCase();

export function BuyStocks() {
  const [q, setQ] = useState("");
  const [pick, setPick] = useState<Stock | null>(null);
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) {
      // one per ticker, popular first
      const seen = new Set<string>();
      return POPULAR.flatMap((t) => STOCKS.filter((x) => base(x.symbol) === t)).filter((x) => !seen.has(x.symbol) && seen.add(x.symbol)).slice(0, 12);
    }
    return STOCKS.filter((x) => x.symbol.toLowerCase().includes(s) || x.name.toLowerCase().includes(s)).slice(0, 24);
  }, [q]);

  if (pick) {
    const via = BRIDGE_NET[pick.chain];
    const issuer = ISSUERS[pick.issuer];
    return (
      <div className="mx-auto max-w-md space-y-4" data-testid="buy-stocks-steps">
        <div className="flex items-center gap-3">
          <button type="button" className="text-sm text-mut hover:text-fg" onClick={() => setPick(null)} aria-label="Back to stocks">←</button>
          <LogoImg src={pick.icon} size={32} />
          <div className="min-w-0">
            <p className="font-display font-semibold">{pick.symbol} <span className="text-mut font-normal">· {pick.name}</span></p>
            <p className="text-[11px] text-mut">{issuer.label} on {STOCK_CHAINS[pick.chain].label}</p>
          </div>
        </div>
        <p className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px] text-mut">{issuer.terms} {issuer.onchain}</p>
        <div>
          <p className="mb-2 text-sm font-semibold">1 · Move {via.pay} to {STOCK_CHAINS[pick.chain].label} <span className="font-normal text-mut">(usually ~{via.secs} s)</span></p>
          <BridgeOut key={via.net} initialNet={via.net} />
        </div>
        <div>
          <p className="mb-2 text-sm font-semibold">2 · Buy {pick.symbol} with it</p>
          <Link href={stockHref(pick)} className="btn-primary flex min-h-[44px] w-full items-center justify-center rounded-xl text-sm font-semibold" data-testid="buy-stocks-open">
            Open the {pick.symbol} stock page →
          </Link>
          <p className="mt-1 text-[11px] text-mut">Trades through {STOCK_CHAINS[pick.chain].route} with your {pick.chain === "solana" ? "Solana" : "EVM"} wallet, the one you bridged to.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md space-y-3" data-testid="buy-stocks">
      <div>
        <p className="font-display text-lg font-semibold">Buy stocks from Starknet</p>
        <p className="text-[12px] text-mut">Real, issuer-backed stock tokens live on Solana and Robinhood Chain. Pick one: we move your funds there and open it.</p>
      </div>
      <input className="w-full rounded-xl border border-white/[0.08] bg-transparent px-3 py-2 text-sm outline-none focus:border-white/20" placeholder={`Search ${STOCKS.length} stocks (TSLA, Nvidia…)`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search stocks" />
      <ul className="grid grid-cols-2 gap-2">
        {list.map((s) => (
          <li key={`${s.chain}:${s.address}`}>
            <button type="button" onClick={() => setPick(s)} className="flex w-full min-w-0 items-center gap-2 rounded-xl border border-white/[0.07] px-2.5 py-2 text-left hover:border-white/20" data-testid="buy-stocks-item">
              <LogoImg src={s.icon} size={24} />
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">{s.symbol}</span>
                <span className="block truncate text-[10px] text-mut">{s.name} · {s.chain === "solana" ? "Solana" : "Robinhood"}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {!list.length && <p className="text-center text-sm text-mut">No stock matches “{q}”.</p>}
    </div>
  );
}

/** The Trade tab's "Buy stocks" button: opens the card in place (the stock catalog loads only then). */
export function BuyStocksButton({ className = "mx-auto mt-4 max-w-md border-t border-white/[0.06] pt-4" }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      {open ? <BuyStocks /> : (
        <button type="button" className="btn-ghost flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl text-sm font-semibold" onClick={() => setOpen(true)} data-testid="buy-stocks-button">
          Buy stocks <span className="text-mut font-normal">· TSLA, NVDA, SPY… from Starknet</span>
        </button>
      )}
    </div>
  );
}
