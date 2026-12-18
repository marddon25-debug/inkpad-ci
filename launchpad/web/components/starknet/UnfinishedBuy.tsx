"use client";
// An unfinished buy from another chain (lib/starknet/unfinishedBuy.ts): the coin a bridge delivered and that was never
// swapped. One line, two finishes signed by the account itself: buy with it now, or send it back to the wallet it came
// from (the existing bridge out, prefilled). No new custody and no server key: STARKPad never holds the coin.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAccount } from "wagmi";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useStarknetWallet, VIRTUAL_WALLET_ID } from "@/lib/client/starknetWallet";
import { getHub, getHubServer, subscribeHub } from "@/lib/client/wallets/hub";
import { useStarknetBalances } from "@/lib/client/liveBalance";
import { isInFlight, readArrivals, subscribeArrivals } from "@/lib/client/arrivals";
import { BRIDGE_COINS, rawText, waitingFallback, waitingFromRecords, waitingLine, type ArrivalRecord, type Waiting } from "@/lib/starknet/unfinishedBuy";
import { starknetTokenHref } from "@/lib/starknet/deployments";

const BridgeOut = dynamic(() => import("./BridgeOut").then((m) => m.BridgeOut), { ssr: false, loading: () => <p className="py-4 text-center text-xs text-mut">Loading…</p> });
const DISMISS_KEY = "starkpad:arrivals:later";
const felt = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
/** Same wallet address (EVM hex compares case-blind; a Solana address is case-sensitive). */
const sameWallet = (a: string, b?: string | null) => !!a && !!b && (/^0x/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

/** `onBuyWith`: the token page fills its swap with this coin and amount (the user presses Buy as usual). */
export function UnfinishedBuy({ onBuyWith, tokenAddress }: { onBuyWith?: (coin: string, amount: string) => void; tokenAddress?: string }) {
  const { conn, address } = useStarknetWallet();
  const [records, setRecords] = useState<ArrivalRecord[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const load = () => { setRecords(readArrivals()); setTick((t) => t + 1); };
    load();
    return subscribeArrivals(load);
  }, []);
  // a STARKPad account knows the wallet that opened it: the fallback's way back
  const [source, setSource] = useState<{ kind: string; address: string } | null>(null);
  const virtual = conn?.wallet.id === VIRTUAL_WALLET_ID;
  useEffect(() => {
    if (!virtual) { setSource(null); return; }
    let off = () => {};
    let gone = false;
    void import("@/lib/client/virtualStarknet").then((v) => {
      if (gone) return;
      const read = () => { const i = v.virtualInfo(); setSource(i ? { kind: i.kind, address: i.source } : null); };
      read();
      off = v.subscribeVirtual(read);
    });
    return () => { gone = true; off(); };
  }, [virtual]);
  const extra = useMemo(() => [...new Set([...records.map((r) => r.sell), ...BRIDGE_COINS.map((c) => c.address)])], [records]);
  const bal = useStarknetBalances(address || null, extra);
  const [later, setLater] = useState<string[]>([]);
  useEffect(() => { try { setLater(JSON.parse(sessionStorage.getItem(DISMISS_KEY) || "[]")); } catch { /* none */ } }, []);
  const [back, setBack] = useState<Waiting | null>(null);
  // The way back is only ever a wallet the user holds NOW: the account's own source wallet, or one connected in this
  // page. The record is a localStorage line (public, and writable by anything that can write there): its address is
  // never a destination by itself.
  const evm = useAccount();
  const hub = useSyncExternalStore(subscribeHub, getHub, getHubServer);
  const mine = (a: string) => sameWallet(a, virtual ? source?.address : null) || sameWallet(a, hub.conns.solana?.address) || sameWallet(a, evm.address);

  const items = useMemo(() => {
    void tick;
    if (!address || !bal.value) return [];
    const holdings = new Map<string, bigint>();
    for (const h of bal.value.holdings) { try { holdings.set(felt(h.address), BigInt(h.raw)); } catch { /* skip */ } }
    const rec = waitingFromRecords(records, address, holdings).filter((w) => !isInFlight(address, w.sell));
    return [...rec, ...waitingFallback(holdings, virtual ? source : null, rec)].filter((w) => !later.includes(`${felt(address)}:${felt(w.sell)}`));
  }, [address, bal.value, records, source, virtual, later, tick]);

  if (!conn || !items.length) return null;
  const w = items[0];
  const amount = rawText(w.raw, w.sellDecimals);
  const dismiss = () => {
    const next = [...later, `${felt(address)}:${felt(w.sell)}`];
    setLater(next);
    try { sessionStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };
  const buyHere = !!onBuyWith && (!w.buy || !tokenAddress || felt(w.buy) === felt(tokenAddress));
  return (
    <div className="mb-2 space-y-2 rounded-xl border border-acc/30 bg-acc/[0.05] px-3 py-2 text-[12px]" data-unfinished-buy role="status">
      <p>{waitingLine(w)}</p>
      <div className="flex flex-wrap items-center gap-2">
        {buyHere ? (
          <button type="button" className="btn-primary btn-sm" onClick={() => onBuyWith!(w.sell, amount)} data-unfinished-buy-now>Buy with it</button>
        ) : w.buy ? (
          <Link href={starknetTokenHref(w.buy)} className="btn-primary btn-sm" data-unfinished-buy-now>Buy {w.buySymbol} with it</Link>
        ) : null}
        {mine(w.sourceAddress) && (
          <button type="button" className="btn-ghost btn-sm" title={w.sourceAddress} onClick={() => setBack(back ? null : w)} data-unfinished-send-back>
            {back ? "Close" : `Send it back to ${short(w.sourceAddress)}`}
          </button>
        )}
        <button type="button" className="text-[11px] text-mut hover:text-fg" onClick={dismiss}>Not now</button>
      </div>
      {back && mine(back.sourceAddress) && (
        <div className="rounded-xl border border-white/[0.07] p-2" data-unfinished-bridge-out>
          <BridgeOut initialNet={back.sourceChain} initialToken={back.sell} initialAmount={rawText(back.raw, back.sellDecimals)} initialDest={back.sourceAddress} onDone={() => setBack(null)} />
        </div>
      )}
    </div>
  );
}
