"use client";
// MIRROR MY HOLDINGS (shared; one mount per site, its destination fixed to that site's chain: STARKPad's Mirror tab ->
// Starknet, ElysPad -> Elysium): an Arc wallet's tokens, mirrored 1:1 to the holder's OWN wallet on another chain. The tokens are
// locked on Arc (the token's Hyperlane collateral router: ownerless) and the same amount is minted on the destination;
// bringing them back burns the copies and unlocks them on Arc. Destinations: Starknet (live: STARKPad's Mirror panel,
// any token, a copy created on the fly from your own wallets if it has none) and Elysium (the keeper session's route,
// shown once Elysium mainnet is published). Locked on Arc always equals minted on the other chain, shown per token.
import { useCallback, useEffect, useRef, useState } from "react";
import { ElysiumExitWait } from "@/components/bridge/ElysiumExitWait";
import dynamic from "next/dynamic";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, type Address } from "viem";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { snBalance } from "@/lib/client/multichainStarknet";
import { STARKNET_OUT_FEE_STRK } from "@/lib/multichain/starknet";
import { ELYSIUM, elysiumReady } from "@/lib/multichain/elysium";

// the multi-chain panels pull in the route code: loaded only when a token is opened
const MirrorPanel = dynamic(() => import("@/components/starknet/MirrorTab").then((m) => m.MirrorPanel), { ssr: false });
const ElysiumChainRow = dynamic(() => import("@/components/cctpx/ElysiumChainRow").then((m) => m.ElysiumChainRow), { ssr: false });

interface Holding { token: Address; name: string; symbol: string; decimals: number; balance: string; mirror: { copy: string; arcRouter: string; supply: string; locked: string } | null }
export type MirrorDest = "starknet" | "elysium";
const fmt = (v: string | bigint, d: number) => Number(formatUnits(BigInt(v), d)).toLocaleString("en-US", { maximumFractionDigits: 4 });
const EXTRA_KEY = "unipad:mirror:extra:v1";

export function MirrorHoldings({ dest }: { dest: MirrorDest }) {
  const { address } = useAccount();
  const { address: sn } = useStarknetWallet();
  const [list, setList] = useState<Holding[] | null>(null);
  const [err, setErr] = useState("");
  // pasted tokens, read before the first fetch (a fetch without them must not answer last and drop them)
  const [extra, setExtra] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(EXTRA_KEY) ?? "[]"); } catch { return []; } });
  const [add, setAdd] = useState("");
  const [open, setOpen] = useState<Address | null>(null);
  const [mine, setMine] = useState<Record<string, bigint | null>>({});
  const [partial, setPartial] = useState(false);
  const [mirrorUnknown, setMirrorUnknown] = useState(false);
  const seq = useRef(0);
  // another wallet: nothing of the previous one stays on screen
  useEffect(() => { setList(null); setOpen(null); }, [address]);
  useEffect(() => { setMine({}); }, [sn]);
  const load = useCallback(() => {
    if (!address) { setList(null); return; }
    const id = ++seq.current; // only the newest request may answer
    setErr("");
    fetch(withBase(`/api/mirror/holdings?address=${address}&extra=${extra.join(",")}`)).then(async (r) => {
      const j = await r.json();
      if (id !== seq.current) return;
      if (!r.ok) { setErr(j.error ?? "Couldn't read your wallet."); setList([]); return; }
      setList(j.holdings ?? []); setPartial(!!j.partial); setMirrorUnknown(!!j.mirrorUnknown);
    }).catch(() => { if (id === seq.current) { setErr("Couldn't read your wallet."); setList([]); } });
  }, [address, extra]);
  useEffect(() => { load(); }, [load]);
  // your copies on Starknet, per mirrored token
  useEffect(() => {
    if (!sn || !list) return;
    for (const h of list) if (h.mirror) snBalance("mainnet", h.mirror.copy, sn).then((b) => setMine((x) => ({ ...x, [h.mirror!.copy]: b }))).catch(() => setMine((x) => ({ ...x, [h.mirror!.copy]: null })));
  }, [sn, list]);

  function addToken() {
    if (!/^0x[0-9a-fA-F]{40}$/.test(add.trim())) return;
    const next = [...new Set([...extra, add.trim().toLowerCase()])].slice(-10);
    setExtra(next); setAdd("");
    try { localStorage.setItem(EXTRA_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  }
  const elysOn = elysiumReady(ELYSIUM.mainnet);
  const mirrored = (list ?? []).filter((h) => h.mirror);

  return (
    <section className="space-y-4" data-testid={`mirror-holdings-${dest}`}>
      <div className="space-y-1">
        <h2 className="font-display text-lg font-bold">Mirror my holdings to {dest === "starknet" ? "Starknet" : "Elysium"}</h2>
        <p className="text-sm text-mut">Lock tokens on Arc and get the same amount in your own wallet on {dest === "starknet" ? "Starknet" : "Elysium"}, to trade there at Arc's own price (every sell there is a sell on Arc's pool). Bring them back any time: the copies burn and your tokens unlock on Arc. No owner on either side.</p>
      </div>
      <div className="flex flex-wrap gap-2"><ConnectWallet />{dest === "starknet" && <StarknetConnect compact />}</div>
      <p className="hint">
        {dest === "starknet"
          ? `To Starknet: about a minute, into your Argent or Braavos wallet. Coming back costs Hyperlane's flat fee on Starknet (≈${STARKNET_OUT_FEE_STRK} STRK) and arrives on Arc in seconds.`
          : <>To Elysium: your same EVM address there, through HyperEVM. Leaving Elysium takes <ElysiumExitWait /> (its rollup&apos;s exit window).</>}
      </p>

      {!address ? <p className="text-sm text-mut">Connect your Arc wallet to see your tokens.</p> : (
        <div className="space-y-2">
          <div className="label">Your tokens on Arc</div>
          {err && <p role="alert" className="text-sm text-warn">{err}</p>}
          {partial && <p role="alert" className="text-[12px] text-warn">Some balances couldn&apos;t be read on Arc right now: the list may be missing tokens. Refresh in a minute.</p>}
          {list === null ? <p className="text-sm text-mut">Reading your wallet…</p> : list.length === 0 ? <p className="text-sm text-mut">{partial ? "Nothing could be read yet." : "No tokens found. Add one by address below."}</p> : (
            <div className="space-y-2">
              {list.map((h) => (
                <div key={h.token} className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-3">
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 truncate"><b>${h.symbol}</b> <span className="text-mut">{h.name}</span></span>
                    <span className="shrink-0 font-mono text-[12px]">{fmt(h.balance, h.decimals)}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-mut">
                    <span>{h.mirror ? "Has a Starknet mirror" : mirrorUnknown ? "Couldn't check its mirror right now" : "No mirror yet: you can create it"}</span>
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setOpen(open === h.token ? null : h.token)}>{open === h.token ? "Close" : "Mirror"}</button>
                  </div>
                  {open === h.token && (
                    <div className="mt-2">
                      {dest === "starknet" ? <MirrorPanel arcToken={getAddress(h.token)} />
                        : elysOn ? <ElysiumChainRow token={h.token} symbol={h.symbol} /> : <p className="text-[12px] text-mut">Elysium opens here once its mainnet is published.</p>}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input className="input min-w-0 flex-1 font-mono text-xs" placeholder="Another Arc token address (0x…)" aria-label="Add a token by address" value={add} onChange={(e) => setAdd(e.target.value)} />
            <button type="button" className="btn-ghost btn-sm" disabled={!/^0x[0-9a-fA-F]{40}$/.test(add.trim())} onClick={addToken}>Add</button>
          </div>
        </div>
      )}

      {mirrored.length > 0 && (
        <div className="space-y-2">
          <div className="label">Mirrored: locked on Arc = minted on Starknet</div>
          {mirrored.map((h) => (
            <div key={h.token} className="grid grid-cols-3 gap-2 rounded-xl border border-white/[0.07] p-3 text-[12px]">
              <span><b>${h.symbol}</b></span>
              <span className="text-mut">Locked {fmt(h.mirror!.locked, h.decimals)} · minted {fmt(h.mirror!.supply, h.decimals)} {BigInt(h.mirror!.locked) >= BigInt(h.mirror!.supply) ? "✓" : "!"}</span>
              <span className="text-right">{sn ? `Yours on Starknet: ${mine[h.mirror!.copy] == null ? "-" : fmt(mine[h.mirror!.copy]!, h.decimals)}` : "Connect Starknet to see yours"}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
