"use client";
// STARKPad "Stocks" tab (dark: NEXT_PUBLIC_STARKNET_STOCKS=1). Verified-only: lib/starknet/stocks.ts lists the
// issuer-backed stock tokens on Starknet (none today) and refuses the company-named memecoins. A listed one trades
// through the existing STARKPad swap; nothing is deployed, custodied or signed here.
import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { voyager } from "@/lib/starknet/constants";
import { STOCK_IMPOSTORS, listedStocks, snNorm, starknetStockVerdict, MIN_POOL_USD, type VerifiedStarknetStock } from "@/lib/starknet/stocks";
import { fmtUsdCompact, shortAddr } from "@/lib/format";

const SwapBox = dynamic(() => import("./SwapBox").then((m) => m.SwapBox), { ssr: false });
// Uni stocks DIRECT (owner 2026-12-07: no reserve): one Starknet signature, the real stock bought on Robinhood Chain through
// the Arc instant route (lib/starknet/stockRoute.ts). The reserve desk (StockDeskPanel, cairo/stock_desk) is no longer shown.
const StockRoutePanel = dynamic(() => import("./StockRoutePanel").then((m) => m.StockRoutePanel), { ssr: false });
const STOCK_ROUTE_ON = process.env.NEXT_PUBLIC_STARKNET_STOCK_ROUTE === "1";

const ACK_KEY = "starkpad:stocks-ack:v1";

export function StocksTab() {
  const list = useMemo(() => listedStocks(), []);
  const hasDesk = STOCK_ROUTE_ON;
  const [ack, setAck] = useState(false);
  const [pick, setPick] = useState<VerifiedStarknetStock | null>(null);
  useEffect(() => { try { setAck(localStorage.getItem(ACK_KEY) === "1"); } catch { /* private mode: ask each visit */ } }, []);
  const confirm = (v: boolean) => { setAck(v); try { v ? localStorage.setItem(ACK_KEY, "1") : localStorage.removeItem(ACK_KEY); } catch { /* ignore */ } };

  return (
    <div className="mx-auto max-w-xl space-y-4" data-testid="sn-stocks">
      <div>
        <p className="font-display text-lg font-semibold">Stocks on Starknet <span className="ml-1 rounded-full border border-white/10 px-2 py-0.5 align-middle text-[10px] font-normal text-mut">Preview</span></p>
        <p className="text-[12px] text-mut">Only tokenized stocks whose issuer publishes the Starknet address, trading in a pool of at least {fmtUsdCompact(MIN_POOL_USD)}.</p>
      </div>

      <Disclosure />

      {hasDesk && <StockRoutePanel ack={ack} />}

      {list.length === 0 ? (
        <div className="space-y-3 rounded-2xl border border-white/[0.08] p-4" data-testid="sn-stocks-empty">
          <p className="font-semibold">No issuer has listed a stock token on Starknet yet</p>
          <p className="text-[12px] text-mut">
            Issuer-backed stock tokens (xStocks, Ondo, Robinhood) live on other chains today; none has published a Starknet address.
            Tokens on Starknet that carry a company name or ticker are memecoins, not shares. This tab fills in on its own once an issuer lists here.
          </p>
          {/* owner 2026-12-09: everything stays on starkpad.fun; real stocks are bought here through the stock route above */}
          {!hasDesk && <p className="text-[11px] text-mut" data-testid="sn-stocks-soon">Buying real stocks with one Starknet signature opens here soon.</p>}
        </div>
      ) : pick ? (
        <div className="space-y-3">
          <button type="button" className="text-sm text-mut hover:text-fg" onClick={() => setPick(null)}>← All stocks</button>
          <p className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px] text-mut">
            {pick.symbol} tracks {pick.ticker}, issued by {pick.issuer}. <a className="underline" href={pick.attestationUrl} target="_blank" rel="noreferrer">Issuer&apos;s Starknet listing</a> · <a className="underline" href={pick.termsUrl} target="_blank" rel="noreferrer">Who may hold it</a>
          </p>
          {ack ? <SwapBox token={{ address: pick.address, symbol: pick.symbol, name: pick.name, decimals: pick.decimals }} /> : <p className="text-center text-sm text-mut">Confirm the notice above to trade.</p>}
        </div>
      ) : (
        <ul className="grid grid-cols-2 gap-2" data-testid="sn-stocks-list">
          {list.map((s) => (
            <li key={s.address}>
              <button type="button" onClick={() => setPick(s)} className="w-full rounded-xl border border-white/[0.07] px-3 py-2 text-left hover:border-white/20">
                <span className="block text-sm font-semibold">{s.symbol} <span className="font-normal text-mut">· {s.ticker}</span></span>
                <span className="block truncate text-[10px] text-mut">{s.issuer} · pool {fmtUsdCompact(s.poolUsd)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {(list.length > 0 || hasDesk) && (
        <label className="flex items-start gap-2 text-[12px]">
          <input type="checkbox" checked={ack} onChange={(e) => confirm(e.target.checked)} className="mt-0.5" data-testid="sn-stocks-ack" />
          <span>I am not a US person, and not resident in a country where the issuer forbids holding these tokens. I have read the issuer&apos;s terms.</span>
        </label>
      )}

      <Checker />

      <details className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px]">
        <summary className="cursor-pointer font-semibold">Look-alikes we refuse ({STOCK_IMPOSTORS.length})</summary>
        <p className="mt-2 text-mut">Named after a company, with no issuer behind them and no trading volume. Not shares, not redeemable.</p>
        <ul className="mt-2 space-y-1">
          {STOCK_IMPOSTORS.map((x) => (
            <li key={x.address} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate"><span className="font-semibold">{x.symbol}</span> <span className="text-mut">“{x.name}”, poses as {x.poses}</span></span>
              <a href={voyager("contract", x.address)} target="_blank" rel="noreferrer" className="shrink-0 font-mono text-[11px] text-mut hover:text-fg">{shortAddr(x.address)}</a>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function Disclosure() {
  return (
    <div className="space-y-1 rounded-xl border border-amber-400/25 bg-amber-400/[0.05] px-3 py-2 text-[12px]" data-testid="sn-stocks-disclosure">
      <p className="font-semibold text-amber-200">Read before trading</p>
      <ul className="list-disc space-y-0.5 pl-4 text-mut">
        <li>A stock token is the issuer&apos;s promise, not a share: no voting rights, and redemption follows the issuer&apos;s terms only.</li>
        <li>Issuers bar US persons and residents of sanctioned or restricted countries. If that is you, do not buy.</li>
        <li>The pool price can differ from the market price, especially when the market is closed.</li>
        <li>The issuer can freeze or block tokens. STARKPad does not hold them for you and is not a broker. Not investment advice.</li>
      </ul>
    </div>
  );
}

/** Paste a Starknet token: is it a stock we list? (no network call: the lists are in the code) */
function Checker() {
  const [v, setV] = useState("");
  const a = snNorm(v);
  const verdict = a ? starknetStockVerdict({ address: a }) : null;
  return (
    <div className="space-y-1.5">
      <input value={v} onChange={(e) => setV(e.target.value)} placeholder="Check a Starknet token address" aria-label="Check a Starknet token address" className="input w-full font-mono text-[12px]" data-testid="sn-stocks-check" />
      {v.trim() && !a && <p className="text-[12px] text-mut">Not a Starknet address.</p>}
      {verdict && (
        <p className="text-[12px]" data-testid="sn-stocks-verdict">
          {verdict.kind === "verified" ? <span className="text-emerald-300">Verified: {verdict.stock.symbol} by {verdict.stock.issuer}.</span>
            : verdict.kind === "refused" && verdict.reason === "impostor" ? <span className="text-red-300">Refused: a memecoin posing as {verdict.poses}. No issuer, not a share.</span>
            : <span className="text-mut">Not a verified stock: no issuer has attested this address on Starknet.</span>}
        </p>
      )}
    </div>
  );
}
