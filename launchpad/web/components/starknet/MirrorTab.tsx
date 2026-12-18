"use client";
// STARKPad "Mirror" tab: any Arc token on Starknet. One token, one supply: moving it here locks it on Arc (Hyperlane +
// UniPad's Arc security module, proven on mainnet 2026-11-03) and mints the same amount of its Starknet copy; moving back
// burns the copy and releases it on Arc. Lists every mirror that checks out on chain (lib/server/starknet/mirrors.ts);
// for an Arc token without one, ANY wallet can create it (its own route: Starknet wallet deploys the copy, Arc wallet
// turns the route on). Copies trade only on their Arc-tied market (same price and mcap as Arc; sells funnel to Arc).
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, getAddress, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { MultiChainPanel } from "@/components/multichain/MultiChainPanel";
import { StarknetMember } from "@/components/multichain/StarknetMember";
import { MirrorHoldings } from "@/components/mirror/MirrorHoldings";
import { MC_PENDING_EVENT, savePending } from "@/lib/multichain/rollout";
import { STARKNET_SETUP_STRK, STARKNET_WARP, starknetArcReady } from "@/lib/multichain/starknet";
import type { RouteSpec } from "@/lib/multichain/core";
import { arcTokenUrl } from "@/lib/starknet/links";
import { ExternalLink } from "@/components/icons";

const ARC = 5042;
export interface Mirror {
  copy: string; arcToken: string; name: string; symbol: string; decimals: number; arcRouter: string; deployer: string; locked: string; supply: string;
  spec: { home: number; homeToken: `0x${string}`; deployer: Address; name: string; symbol: string; decimals: number; evm: number[]; ext: { domain: number; router: `0x${string}`; gas: string }[] };
}
const specOf = (m: Mirror): RouteSpec => ({ ...m.spec, evm: [...m.spec.evm], ext: m.spec.ext.map((x) => ({ ...x, gas: BigInt(x.gas) })) });
const amt = (v: string, d: number) => Number(formatUnits(BigInt(v), d)).toLocaleString("en-US", { maximumFractionDigits: 4 });
const isArcToken = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s.trim());

export function MirrorTab() {
  const [list, setList] = useState<Mirror[] | null>(null);
  const [q, setQ] = useState("");
  const [pick, setPick] = useState<Address | null>(null);
  useEffect(() => {
    fetch(withBase("/api/starknet/mirrors")).then((r) => r.json()).then((j) => setList(Array.isArray(j?.mirrors) ? j.mirrors : [])).catch(() => setList([]));
    try {
      const t = new URLSearchParams(window.location.search).get("mirror");
      if (t && isArcToken(t)) setPick(getAddress(t));
    } catch { /* no URL */ }
  }, []);

  if (!starknetArcReady()) return <p className="py-8 text-center text-sm text-mut">Mirroring Arc tokens on Starknet opens soon.</p>;
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <div className="space-y-1">
        <h2 className="font-display text-lg font-bold">Mirror an Arc token on Starknet</h2>
        <p className="text-sm text-mut">Same token, same supply: what you move here is locked on Arc and arrives as its Starknet copy, 1 for 1. Moving back burns the copy and releases it on Arc. No owner on either side; Hyperlane carries it, checked by Arc&apos;s validators.</p>
      </div>
      <MirrorHoldings dest="starknet" />
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (isArcToken(q)) setPick(getAddress(q.trim() as Address)); }}>
        <input className="input min-w-0 flex-1 font-mono text-xs" placeholder="Arc token address (0x…)" aria-label="Arc token address" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" className="btn-primary btn-sm" disabled={!isArcToken(q)}>Open</button>
      </form>
      {pick && <MirrorPanel key={pick} arcToken={pick} />}
      <div className="space-y-2">
        <div className="label">Mirrors on Starknet {list ? `(${list.length})` : ""}</div>
        {list === null ? <p className="text-sm text-mut">Reading…</p> : list.length === 0 ? <p className="text-sm text-mut">None yet: open an Arc token above to mirror it.</p> : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {list.map((m) => (
              <div key={m.copy} className="space-y-2 rounded-2xl border border-white/[0.07] bg-white/[0.015] p-3 text-sm">
                <div className="flex items-center justify-between gap-2"><b>${m.symbol}</b><span className="truncate text-[11px] text-mut">{m.name}</span></div>
                <div className="text-[11px] text-mut">{amt(m.supply, m.decimals)} on Starknet · locked on Arc 1:1</div>
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" className="btn-ghost btn-sm" onClick={() => setPick(getAddress(m.arcToken as Address))}>Move</button>
                  <Link prefetch={false} href={`/terminal/${m.copy}?chain=starknet`} className="btn-primary btn-sm text-center">Trade</Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function MirrorPanel({ arcToken }: { arcToken: Address }) {
  const { address } = useAccount();
  // this token's own mirror (the public list leaves out test tokens: never offer to create a second one for those)
  const [mirror, setMirror] = useState<Mirror | null | undefined>(undefined);
  useEffect(() => {
    // "none" only when the server could check every route: an unread check is not "no mirror" (no second copy offered)
    fetch(withBase(`/api/starknet/mirrors?arc=${arcToken}`)).then((r) => r.json())
      .then((j) => { if (j?.mirror) setMirror(j.mirror); else if (j?.complete) setMirror(null); else setUnread(true); })
      .catch(() => setUnread(true));
  }, [arcToken]);
  const [unread, setUnread] = useState(false);
  const loading = mirror === undefined && !unread;
  const [meta, setMeta] = useState<{ name: string; symbol: string; decimals: number } | null | undefined>(undefined);
  const [locked, setLocked] = useState<bigint | null>(null);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    Promise.all((["name", "symbol", "decimals"] as const).map((f) => readContract(wagmiConfig, { chainId: ARC, address: arcToken, abi: erc20Abi, functionName: f })))
      .then(([name, symbol, decimals]) => setMeta({ name: String(name), symbol: String(symbol), decimals: Number(decimals) }))
      .catch(() => setMeta(null));
  }, [arcToken]);
  const readLocked = useCallback(() => {
    if (!mirror) return;
    readContract(wagmiConfig, { chainId: ARC, address: arcToken, abi: erc20Abi, functionName: "balanceOf", args: [mirror.arcRouter as Address] }).then(setLocked).catch(() => setLocked(null));
  }, [arcToken, mirror]);
  useEffect(() => { readLocked(); }, [readLocked]);
  const spec = useMemo(() => (mirror ? specOf(mirror) : null), [mirror]);

  if (unread && mirror === undefined) return <p role="alert" className="text-sm text-warn">Couldn&apos;t check Starknet for this token&apos;s copy right now. Try again in a minute.</p>;
  if (meta === undefined || loading) return <p className="text-sm text-mut">Reading the token on Arc…</p>;
  if (meta === null) return <p role="alert" className="text-sm text-warn">That address isn&apos;t an ERC-20 token on Arc.</p>;
  function create() {
    savePending({ net: "mainnet", home: ARC, evm: [STARKNET_WARP.mainnet.domain], poolUsd: {}, name: meta!.name, symbol: meta!.symbol, at: Date.now(), moveOnly: true });
    window.dispatchEvent(new Event(MC_PENDING_EVENT));
    setAsked(true);
  }
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="font-display font-bold">${meta.symbol} <span className="text-sm font-normal text-mut">{meta.name}</span></div>
        <a className="text-[11px] text-mut" href={arcTokenUrl(arcToken)} target="_blank" rel="noreferrer">On Arc<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>
      </div>
      {mirror && spec ? (
        <>
          <StarknetMember spec={spec} homeChainId={ARC} routers={{ [ARC]: mirror.arcRouter as Address }} live={[ARC]} evmAddress={address} manager={false}
            onVerified={() => {}} rollout={null} saveRo={() => {}} locked={locked} />
          <p className="hint">On Starknet it trades only on its Arc-tied market: Arc&apos;s price and market cap, and every sell there is a sell on Arc&apos;s pool. Its owner stocks that market at /owner/starknet-market.</p>
          <Link prefetch={false} href={`/terminal/${mirror.copy}?chain=starknet`} className="btn-ghost btn-sm block text-center">Its Starknet page</Link>
        </>
      ) : (
        <>
          <p className="text-sm text-mut">No Starknet copy of ${meta.symbol} yet. Create it: your Starknet wallet (Argent or Braavos) deploys the copy (≈{STARKNET_SETUP_STRK} STRK), then your Arc wallet turns the route on (Arc gas). Anyone can; it is listed here once it checks out on chain.</p>
          <button type="button" className="btn-primary btn-sm" disabled={asked || !address} onClick={create}>{!address ? "Connect your Arc wallet" : asked ? "Continue below" : `Create the Starknet copy of $${meta.symbol}`}</button>
          {asked && <MultiChainPanel token={arcToken} homeChainId={ARC} creator={null} openToAll />}
        </>
      )}
    </div>
  );
}
