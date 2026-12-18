"use client";
// The routing wallet (one per chain, derived from your signature) is the go-between a "1 → many" send funds first.
// When a run stops after funding it, what it holds is shown here and can be sent back in one click.
import { useEffect, useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { stageKeyAt } from "@/lib/bulk/route";
import { WITHIN_CHAINS, bulkChain } from "@/lib/bulk/chains";
import { evmBalances, returnRouting } from "@/lib/client/bulk";
import { usdcText } from "@/lib/solarc/plan";
import { ChainPicker } from "./ChainPicker";
import { recipientBlockReason } from "@/lib/recipientSafety";

export function RoutingReturn({ seed, defaultTo, locked = false }: { seed: Hex; defaultTo?: string; locked?: boolean }) {
  const [chainKey, setChainKey] = useState("arc");
  const c = bulkChain(chainKey);
  const key = stageKeyAt(seed, c.key), address = privateKeyToAddress(key);
  const [held, setHeld] = useState<{ usdc: bigint; gas: bigint } | null>(null);
  const [to, setTo] = useState(defaultTo ?? "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => { if (defaultTo && !to) setTo(defaultTo); }, [defaultTo, to]);
  useEffect(() => {
    let live = true; setHeld(null);
    evmBalances(c, [address]).then((m) => { if (live) setHeld(m.get(address.toLowerCase()) ?? { usdc: 0n, gas: 0n }); }).catch(() => live && setHeld(null));
    return () => { live = false; };
  }, [address, c, tick]);
  const has = !!held && (held.usdc > 0n || held.gas > 0n);
  const amount = held ? (c.gasInUsdc ? `${usdcText(held.usdc)} USDC` : `${usdcText(held.usdc)} USDC · ${(Number(held.gas) / 1e18).toFixed(6)} ${c.gasSymbol}`) : "reading…";
  // never back to a published-key wallet, burn address or sweeper (lib/recipientSafety.ts; audit r5-ops-2)
  const toBlocked = to ? recipientBlockReason(to) : null;
  const send = async () => {
    setBusy(true); setNote("");
    try {
      const hashes = await returnRouting(c, key, to as Address, (h) => setNote(`sent ${h.slice(0, 10)}… · confirming`));
      setNote(`returned ✓ ${hashes.map((h) => h.slice(0, 10) + "…").join(", ")}`); setTick((v) => v + 1);
    } catch (e) { setNote((e as Error).message.split("\n")[0]); }
    finally { setBusy(false); }
  };
  return (
    <div className="tile space-y-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-fg">Routing wallet</div>
          <div className="truncate font-mono text-[12px] text-mut" title={address}>{address}</div>
        </div>
        <div className="w-48"><ChainPicker label="Chain" value={chainKey} onChange={setChainKey} chains={WITHIN_CHAINS.filter((x) => x.family === "evm")} /></div>
      </div>
      <p className="text-[12px] text-mut">A 1 → many send from your wallet funds this wallet first, then it pays everyone. If a run stopped after funding it, what it still holds is here. Holds: <b className="text-fg">{amount}</b></p>
      {has && (
        <div className="flex flex-wrap gap-2">
          <input className="input min-w-0 flex-1 py-1.5 font-mono text-[12px]" placeholder="0x… send it back to" value={to} onChange={(e) => setTo(e.target.value.trim())} spellCheck={false} />
          <button type="button" className="btn-primary btn-sm" disabled={busy || locked || !isAddress(to) || !!toBlocked} onClick={() => void send()}>{busy ? "sending…" : "Send it all back"}</button>
        </div>
      )}
      {has && toBlocked && <p className="text-[12px] text-danger">{toBlocked}</p>}
      {has && locked && <p className="text-[12px] text-warn">A send is running and paying out of this wallet: wait until it finishes, or it stops part-way.</p>}
      {note && <p className="text-[12px] text-mut">{note}</p>}
    </div>
  );
}
