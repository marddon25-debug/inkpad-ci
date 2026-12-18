"use client";
import { ExternalLink } from "@/components/icons";
import { fmtPrice } from "@/lib/format";
import type { LaunchpadChain } from "@/lib/chains";
import dynamic from "next/dynamic";

// Each chain's wallet SDK loads only on that chain's pages: importing both eagerly ran the Aptos
// wallet adapter (and its devnet network calls) on every Sui page, and the reverse.
const loading = () => <p className="text-sm text-mut">Loading the wallet…</p>;
const SuiTrade = dynamic(() => import("./SuiTrade").then((m) => m.SuiTrade), { ssr: false, loading });
const AptosTrade = dynamic(() => import("./AptosTrade").then((m) => m.AptosTrade), { ssr: false, loading });

/** Trade panel for an UniPad Move market (Sui/Aptos): live figures + a real connect and buy/sell
 *  through the chain's own wallet. Dynamically imported (ssr:false) by the token page, so the
 *  wallet SDKs never load on SSR or on EVM pages. */
export function MoveTrade({
  cfg,
  token,
  coinType,
  symbol,
  priceBase,
  realBase,
  realValue,
  progressBps,
  graduated,
  onDone,
  moveModule,
}: {
  cfg: LaunchpadChain;
  /** Aptos: the token address. Sui: the Market object id. */
  token: string;
  /** Sui only. */
  coinType?: string;
  symbol: string;
  priceBase: number;
  realBase: number;
  /** The same figure through lib/usd.ts (dollars when the quote's USD price is known). */
  realValue?: { text: string; title: string };
  progressBps: number;
  graduated: boolean;
  /** The market's on-chain fee; the panels below show it in their Fees line from a live read. */
  feeBps: number;
  onDone?: () => void;
  /** Aptos: the launchpad module this market belongs to (TokenSummary.moveModule). */
  moveModule?: string;
}) {
  const m = cfg.move!;
  const native = cfg.nativeSymbol;
  const objUrl = m.vm === "sui" ? `${m.explorer}/object/${token}` : `${m.explorer}/fungible_asset/${token}${m.explorerSuffix ?? ""}`;
  const rows: [string, string][] = [
    ["Price", `${fmtPrice(priceBase)} ${native}`],
    [graduated ? "Pool" : "Curve", graduated ? "graduated · liquidity locked forever" : `${(progressBps / 100).toFixed(1)}% to graduation`],
    [graduated ? "Pool reserve" : "Raised", realValue && realValue.text !== "-" && realValue.text !== "…" && realValue.text.startsWith("$") ? `${realValue.text} (${fmtPrice(realBase)} ${native})` : `${fmtPrice(realBase)} ${native}`],
  ];

  return (
    <div className="glass p-4">
      <div className="mb-3 flex items-center justify-between">
        <span className="label">Trade · {cfg.label}</span>
        {!cfg.label.toLowerCase().includes(m.network) && <span className="chip border-acc/40 bg-acc/10 text-acc">{m.network}</span>}
      </div>
      <div className="mb-3 space-y-1.5">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-center justify-between text-sm">
            <span className="text-mut">{k}</span>
            <span className="num text-right">{v}</span>
          </div>
        ))}
      </div>
      {m.vm === "sui"
        ? <SuiTrade cfg={cfg} market={token} coinType={coinType ?? ""} symbol={symbol} onDone={onDone} />
        : <AptosTrade cfg={cfg} token={token} symbol={symbol} onDone={onDone} moveModule={moveModule} />}
      <a href={objUrl} target="_blank" rel="noreferrer" className="btn-ghost mt-2.5 w-full justify-between text-xs">
        <span className="truncate">View on explorer</span>
        <ExternalLink size={14} />
      </a>
    </div>
  );
}
