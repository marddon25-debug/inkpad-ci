"use client";
// Create page, "Chains": launch on the selected network only (default), or on it AND other chains. The network picked
// above is HOME (the launch pool lives there and the supply is anchored there). Every chain ticked gets the same token
// at the home price (no liquidity on other chains: trades there fill at the home pool's price), kept in line with
// one price by the oracle-anchored market. Shows what each chain costs. Nothing is sent from here: after the launch,
// the creator's token page turns each chain on, resuming on its own.
import { useEffect, useMemo, useState } from "react";
import { formatUnits } from "viem";
import { withBase } from "@/lib/basePath";
import { ChainLogo } from "@/components/ChainLogo";
import { memberCost, specProblem, weakestLink, type MemberCost } from "@/lib/multichain/core";
import { hubOf, walletKnows, gasPriceOn } from "@/lib/client/multichain";
import { SOLANA_WARP, isSolanaDomain, solanaCanSendTo, solanaRouteProblem, solanaSetupCost } from "@/lib/multichain/solana";
import { STARKNET_ENABLED, STARKNET_OFF_REASON, STARKNET_OUT_FEE_STRK, STARKNET_SETUP_STRK, STARKNET_WARP, isStarknetDomain, starknetPlanProblem, starknetRouteProblem } from "@/lib/multichain/starknet";
import { strkUsd } from "@/lib/client/multichainStarknet";
import { StarknetSetupCost } from "@/components/multichain/StarknetSetupCost";
import { MAX_SIDE_BPS, NO_EXTRA_FEE, hasMarketFee, marketFeeProblem, type MarketFee } from "@/lib/multichain/marketFee";

const fmtUsd = (n: number | null) => (n == null ? "-" : n < 0.01 ? "< $0.01" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
const nativePrice = new Map<string, Promise<number | null>>();
export function nativeUsdOf(symbol: string): Promise<number | null> {
  if (/^USDC$/i.test(symbol)) return Promise.resolve(1);
  const s = symbol.replace(/^t/, "");
  if (!nativePrice.has(s)) {
    nativePrice.set(s, fetch(withBase(`/api/dev/price?symbol=${encodeURIComponent(s)}`)).then((r) => r.json()).then((j) => (j?.usd > 0 ? Number(j.usd) : null)).catch(() => null));
  }
  return nativePrice.get(s)!;
}

/** Default depth of each extra chain's pool, USD per side. */

/** Owner 2026-10-29: "we just need robinhood, bsc, sol, starknet for now" - the EVM chains offered next to home
 *  (testnet keys keep the testnet hub usable). Solana and Starknet have their own tiles below. */
const MULTICHAIN_EVM_KEYS = new Set(["robinhood", "arc-mainnet", "base-sepolia", "arbitrum-sepolia", "op-sepolia", "ethereum-sepolia"]);
/** Owner 2026-10-29 (later): "let's do robinhood, and starknet for now" - BSC and Solana are parked (code kept). */
const SOLANA_OFFERED = false;

/** `fee`: the extra the token's markets on other chains (Robinhood, Starknet) charge on top of the home pool's fee, and the
 *  creator's share of it. */
export interface ChainsChoice { on: boolean; extra: number[]; poolUsd: Record<number, number>; fee?: MarketFee }

/** `homeFeeBps`: the home pool's larger side fee (the floor of every other chain's market). */
export function ChainsPicker({ homeChainId, value, onChange, homeFeeBps = 100 }: { homeChainId: number; value: ChainsChoice; onChange: (v: ChainsChoice) => void; homeFeeBps?: number }) {
  const hub = hubOf(homeChainId);
  const chains = useMemo(() => (hub ? hub.chains : []), [hub]);
  const [costs, setCosts] = useState<Record<number, MemberCost & { seedWei: bigint | null }>>({});
  // a ticked Solana rides in `extra` (as its Hyperlane domain) but is not an EVM member: no hub there, and no pool of
  // its own yet (the oracle-anchored pool is being designed by the keeper session)
  const evm = useMemo(() => [homeChainId, ...value.extra.filter((d) => !isSolanaDomain(d) && !isStarknetDomain(d))], [homeChainId, value.extra]);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [snUsd, setSnUsd] = useState<number | null>(null);
  useEffect(() => { void nativeUsdOf("SOL").then(setSolUsd); void strkUsd().then(setSnUsd); }, []);

  // live gas price x measured gas, per chain (home's anchor is one transaction; remotes also create their pool)
  useEffect(() => {
    if (!hub || !value.on) return;
    let off = false;
    for (const d of evm) {
      const c = chains.find((x) => x.domain === d);
      if (!c) continue;
      Promise.all([gasPriceOn(d), nativeUsdOf(c.native)]).then(([gp, usd]) => {
        if (off) return;
        const base = memberCost(d, d === homeChainId, evm.length, gp, usd);
        setCosts((m) => ({ ...m, [d]: { ...base, seedWei: 0n } })); // no pool to create off home
      });
    }
    return () => { off = true; };
  }, [hub, chains, evm, homeChainId, value.on]);

  if (!hub) return null; // the home chain has no hub (Move chains, Solana, Stellar...): single-chain only
  const solNet = SOLANA_WARP[hub.net];
  const solOn = value.extra.some(isSolanaDomain);
  const snNet = STARKNET_WARP[hub.net];
  const snOn = value.extra.some(isStarknetDomain);
  // the chains whose market charges the creator's fee (one fee for all of them)
  const marketNames = [...new Set(value.extra.filter(hasMarketFee).map((d) => (isStarknetDomain(d) ? "Starknet" : "Robinhood")))];
  const ext = [...(solOn ? [{ domain: solNet.domain, router: "0x" as const, gas: 0n }] : []), ...(snOn ? [{ domain: snNet.domain, router: "0x" as const, gas: 0n }] : [])];
  const problem = value.on
    ? specProblem({ home: homeChainId, evm, ext: ext.map((x) => x.domain) }, chains.map((c) => c.domain))
      ?? (solOn ? solanaRouteProblem(hub.net, evm) : null)
      ?? (snOn ? starknetRouteProblem(hub.net, evm, ext.map((x) => x.domain)) : null)
    : null;
  // why Starknet can't join these chains (shown on the tile, never hidden): the lane, then what Starknet's ISM accepts
  const snWhy = STARKNET_ENABLED ? starknetPlanProblem(hub.net, homeChainId, evm, solOn ? [solNet.domain] : [], chains.map((c) => c.domain)) : STARKNET_OFF_REASON;
  const solNoExit = solOn ? evm.filter((d) => !solanaCanSendTo(hub.net, d)) : [];
  const weak = value.on && value.extra.length ? weakestLink({ evm, ext }) : null;
  // measured live on devnet: the program's rent dominates (2.05 SOL of ≈2.09)
  const solCost = solanaSetupCost({ members: evm.length, name: "x".repeat(16), symbol: "XXXXX" });
  const solLamports = solCost.total;
  const solCostUsd = solUsd == null ? null : (Number(solLamports) / 1e9) * solUsd;
  const chainName = (d: number) => (isSolanaDomain(d) ? "Solana" : isStarknetDomain(d) ? snNet.name : chains.find((x) => x.domain === d)?.name ?? String(d));
  const weakName = weak ? chainName(weak.domain) : "";
  const snCostUsd = snUsd == null ? null : STARKNET_SETUP_STRK * snUsd;
  const home = chains.find((c) => c.domain === homeChainId)!;
  const gasEvm = evm.reduce((s, d) => (costs[d]?.usd == null || s == null ? null : s + costs[d].usd!), (solOn ? solCostUsd : 0) as number | null);
  const gasTotal = gasEvm == null || !snOn ? gasEvm : snCostUsd == null ? null : gasEvm + snCostUsd;
  const toggle = (d: number) => {
    const on = value.extra.includes(d);
    const poolUsd = { ...value.poolUsd };
    delete poolUsd[d]; // owner 2026-10-29: no LP is added on any other chain (they trade at the home price)
    onChange({ on: true, extra: on ? value.extra.filter((x) => x !== d) : [...value.extra, d], poolUsd });
  };

  return (
    <div className="space-y-3" data-testid="chains-picker">
      <div className="flex gap-2" role="radiogroup" aria-label="Chains">
        <button type="button" role="radio" aria-checked={!value.on} onClick={() => onChange({ on: false, extra: [], poolUsd: {} })} className={`chip ${!value.on ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>
          {home.name} only
        </button>
        <button type="button" role="radio" aria-checked={value.on} onClick={() => onChange({ ...value, on: true })} className={`chip ${value.on ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>
          {home.name} + more chains
        </button>
      </div>

      {value.on && (<>
        <p className="text-xs text-mut">
          The same token trades on every chain you tick, at one price: the {home.name} pool&apos;s. No liquidity to add on the other chains. One supply: anchored on {home.name}, each other chain holds a 1:1 copy.
        </p>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          {chains.filter((c) => c.domain === homeChainId || MULTICHAIN_EVM_KEYS.has(c.key)).map((c) => {
            const isHome = c.domain === homeChainId;
            const known = walletKnows(c.domain);
            const on = isHome || value.extra.includes(c.domain);
            const blocked = !known;
            return (
              <button key={c.domain} type="button" disabled={isHome || blocked} onClick={() => toggle(c.domain)} aria-pressed={on}
                title={!known ? "Not enabled in this build" : undefined}
                className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs ${on ? "border-acc/40 bg-acc/10" : "border-white/[0.07] bg-black/20"} disabled:cursor-default ${blocked && !isHome ? "opacity-40" : ""}`}>
                <ChainLogo chainKey={c.key} size={16} />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <span className="text-[10px] text-mut">{isHome ? "home" : on ? "✓" : ""}</span>
              </button>
            );
          })}
{SOLANA_OFFERED && (          <button type="button" onClick={() => toggle(solNet.domain)} aria-pressed={solOn}
            title="Hyperlane's own synthetic program, deployed for this token from your Solana wallet: immutable and ownerless once set up"
            className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs ${solOn ? "border-acc/40 bg-acc/10" : "border-white/[0.07] bg-black/20"}`}>
            <ChainLogo chainKey="solana-mainnet" size={16} />
            <span className="min-w-0 flex-1 truncate">Solana{solNet.cluster === "devnet" ? " devnet" : ""}</span>
            <span className="text-[10px] text-mut">{solOn ? "✓" : `≈${(Number(solCost.total) / 1e9).toFixed(2)} SOL`}</span>
          </button>)}
          <button type="button" onClick={() => toggle(snNet.domain)} aria-pressed={snOn} disabled={!snOn && !!snWhy}
            title={snWhy ?? "Hyperlane's own Cairo synthetic, deployed for this token from your Starknet wallet in one transaction and made ownerless in it"}
            className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-left text-xs ${snOn ? "border-acc/40 bg-acc/10" : "border-white/[0.07] bg-black/20"} disabled:cursor-default ${!snOn && snWhy ? "opacity-40" : ""}`}>
            <ChainLogo chainKey="starknet-mainnet" size={16} />
            <span className="min-w-0 flex-1 truncate">{snNet.name}</span>
            <span className="text-[10px] text-mut">{snOn ? "✓" : !STARKNET_ENABLED ? "soon" : snWhy ? "n/a" : `≈${STARKNET_SETUP_STRK} STRK`}</span>
          </button>
        </div>

        {value.extra.length > 0 && (
          <div className="space-y-2 rounded-lg border border-white/[0.07] bg-black/20 p-2 text-[11px]">
            <div className="text-mut">Setup cost (gas only; no liquidity on other chains)</div>
            <div className="border-t border-white/[0.07] pt-1">
              {evm.map((d) => {
                const c = chains.find((x) => x.domain === d)!;
                const k = costs[d];
                return (
                  <div key={d} className="flex justify-between font-mono">
                    <span className="font-sans">{c.name} gas{d === homeChainId ? " (home anchor)" : " (copy)"}</span>
                    <span>{k?.nativeWei != null ? `${Number(formatUnits(k.nativeWei, 18)).toLocaleString("en-US", { maximumSignificantDigits: 3 })} ${c.native} · ${fmtUsd(k.usd)}` : "reading…"}</span>
                  </div>
                );
              })}
              {solOn && (
                <div className="flex justify-between font-mono">
                  <span className="font-sans">Solana program (rent, kept)</span>
                  <span>{(Number(solLamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 3 })} SOL · {fmtUsd(solCostUsd)}</span>
                </div>
              )}
              {snOn && (
                <div className="flex justify-between font-mono">
                  <span className="font-sans">Starknet copy (gas)</span>
                  <span>≈{STARKNET_SETUP_STRK} STRK · {fmtUsd(snCostUsd)}</span>
                </div>
              )}
              <div className="mt-1 flex justify-between"><span>Gas, all chains</span><span className="font-mono">{fmtUsd(gasTotal)}</span></div>
            </div>
            {solOn && (
              <p className="text-mut">
                Solana runs first, from your Solana wallet: ≈{(Number(solCost.total) / 1e9).toFixed(2)} SOL stays as the program&apos;s rent (nobody can close an immutable program;
                it is written through a buffer whose rent comes back in the deploy, so the wallet needs no more than that). Holders move tokens in and out; trading on Solana
                itself comes with UniPad&apos;s home-priced pool, not yet.
                {solNoExit.length > 0 && ` From Solana, tokens can't go straight to ${solNoExit.map((d) => chains.find((c) => c.domain === d)?.name ?? d).join(" or ")} yet (Hyperlane has no gas price for it there): they go through another chain of the route.`}
              </p>
            )}
          </div>
        )}
        {snOn && (
          <p className="text-[11px] text-mut">
            Starknet runs first, from your Starknet wallet (you connect it on the token page after the launch): one transaction deploys the token&apos;s copy, connects it to the
            other chains and leaves it with no owner. Holders move tokens in and out; trading on Starknet itself comes with UniPad&apos;s home-priced pool, not yet.
            Moving tokens out of Starknet pays Hyperlane&apos;s flat fee, about {STARKNET_OUT_FEE_STRK.toFixed(0)} STRK per move.
          </p>
        )}
        {marketNames.length > 0 && <MarketFeeControl chains={marketNames.join(" and ")} fee={value.fee ?? NO_EXTRA_FEE} homeFeeBps={homeFeeBps} onChange={(fee) => onChange({ ...value, fee })} />}
        {snOn && <StarknetSetupCost />}
        {!snOn && snWhy && <p className="text-[11px] text-mut">Starknet: {snWhy}</p>}
        {problem && <p role="alert" className="text-xs text-warn">{problem}</p>}
        {weak && (
          <p className="text-[11px] text-mut">
            Prices stay in line through arbitrage: UniPad&apos;s keeper buys where it&apos;s cheaper and sells where it&apos;s dearer, so the chains sit within the pools&apos; fees of each other
            (about 1-2% with a 1% launch fee, measured). Moves between chains are secured by Hyperlane&apos;s validators; the weakest here is {weakName} ({weak.m}-of-{weak.n}). The routes have no owner.
          </p>
        )}
      </>)}
    </div>
  );
}

/** The fee of the token's markets on other chains: the home pool's fee always applies (the floor), plus the creator's
 *  extra per side, split with the platform. After launch it can only go down. */
function MarketFeeControl({ chains, fee, homeFeeBps, onChange }: { chains: string; fee: MarketFee; homeFeeBps: number; onChange: (f: MarketFee) => void }) {
  const room = Math.max(MAX_SIDE_BPS - homeFeeBps, 0);
  const pct = (bps: number) => (bps / 100).toFixed(2);
  // what the creator typed, shown as typed; never clamped into range (a bad value is refused with a reason instead)
  const [text, setText] = useState({ buyBps: pct(fee.buyBps), sellBps: pct(fee.sellBps), creatorShareBps: String(fee.creatorShareBps / 100) });
  const toBps = (v: string) => { const t = v.trim(); if (!/^\d+(\.\d+)?$/.test(t)) return NaN; return Math.round(Number(t) * 100); };
  const set = (k: keyof MarketFee, v: string) => { setText((x) => ({ ...x, [k]: v })); onChange({ ...fee, [k]: toBps(v) }); };
  const why = marketFeeProblem(fee, homeFeeBps);
  return (
    <div className="space-y-1.5 rounded-lg border border-white/[0.07] bg-black/20 p-2 text-[11px]">
      <div className="text-mut">Fee on {chains}: the home fee ({pct(homeFeeBps)}%) + your extra</div>
      {(["buyBps", "sellBps"] as const).map((k) => (
        <label key={k} className="flex items-center justify-between gap-2">
          <span>{k === "buyBps" ? "Buys" : "Sells"}: {pct(homeFeeBps)}% +</span>
          <span className="flex items-center gap-1">
            <input className="input w-20 py-0.5 text-right font-mono" inputMode="decimal" value={text[k]} aria-label={`Extra fee on ${chains} ${k === "buyBps" ? "buys" : "sells"}, percent`}
              onChange={(x) => set(k, x.target.value)} />%
          </span>
        </label>
      ))}
      <label className="flex items-center justify-between gap-2">
        <span>Your share of the extra (the rest goes to UniPad)</span>
        <span className="flex items-center gap-1">
          <input className="input w-20 py-0.5 text-right font-mono" inputMode="decimal" value={text.creatorShareBps} aria-label="Creator share of the extra fee, percent"
            onChange={(x) => set("creatorShareBps", x.target.value)} />%
        </span>
      </label>
      <p className="text-mut">A trade on {chains} never costs less than the same trade on the home pool. Up to +{pct(room)}% a side; after launch it can only be lowered.</p>
      {why && <p role="alert" className="text-warn">{why}</p>}
    </div>
  );
}
