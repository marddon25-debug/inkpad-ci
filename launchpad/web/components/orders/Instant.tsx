"use client";
// Instant mode UI: the opt-in bar on the order ticket (open / fund / withdraw the in-tab trading wallet) and the runner
// that executes the trading wallet's fired orders the moment they fire, on every page, while this tab is open.
// The default stays alert-and-sign; nothing here holds a key outside this tab (lib/client/instant.ts).
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { sendTransaction, switchChain, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, getChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { loadAppFeeBps } from "@/lib/client/appFeeLive";
import { closeExecuted, consumeCondition, dcaRoundDue, ensureConditionAuth, isExecutable, refreshConditions, skipSlice, useConditions } from "@/lib/client/conditions";
import { TWAP_LATE_MS, sliceDecision } from "@/lib/live/twap";
import { withBase } from "@/lib/basePath";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import {
  INSTANT_CHAIN, INSTANT_EVENT, INSTANT_TWAP_CHAINS, alreadyExecuted, busyAttempts, instantRouteCheck, isNoRoute, isRouteBusy, sliceBusy, closeInstantWallet, execKey, executeInstant, executeSliceInstant, instantSigner, instantWallet, openInstantWallet, sliceFailed,
  type InstantWallet,
} from "@/lib/client/instant";
import { Bolt } from "@/components/icons";

const USDC = getAddress(ARC_MAINNET_USDC);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmt = (v: bigint | null, d: number) => (v == null ? "-" : Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: d === 6 ? 2 : 4 }));

/** The connected wallet's open trading wallet (null while locked), re-rendered when it opens or closes. */
export function useInstantWallet(): InstantWallet | null {
  const { address } = useAccount();
  const [, bump] = useState(0);
  useEffect(() => {
    const on = () => bump((n) => n + 1);
    window.addEventListener(INSTANT_EVENT, on);
    return () => window.removeEventListener(INSTANT_EVENT, on);
  }, []);
  return instantWallet(address);
}

/** Site-wide: executes the trading wallet's fired orders (server event, or this tab's own check of a pushed price). */
export function InstantRunner() {
  const w = useInstantWallet();
  const toast = useToast();
  const conds = useConditions(w?.address, 15000);
  const fee = useRef<number | null>(null);
  const inflight = useRef(new Set<string>());
  // A slice whose route provider was busy waits until this time before trying again (key → ms).
  const retryAt = useRef(new Map<string, number>());
  // Slices come due on the clock, not on a feed update: re-check every few seconds while the wallet is open.
  const [clock, setClock] = useState(0);
  useEffect(() => { if (!w) return; const i = setInterval(() => setClock((n) => n + 1), 3_000); return () => clearInterval(i); }, [w]);
  useEffect(() => {
    if (!w || !conds.data) return;
    for (const o of conds.data.open) {
      // TWAP slices (a DCA order with a fills list): price limit, then the chain's one-wallet trade, then the receipt.
      if (o.dca && Array.isArray(o.dca.fills)) {
        if (!INSTANT_TWAP_CHAINS.has(o.chain) || !dcaRoundDue(o)) continue;
        const key = execKey(o);
        if (inflight.current.has(key) || alreadyExecuted(key) || Date.now() < (retryAt.current.get(key) ?? 0)) continue;
        inflight.current.add(key);
        void runSlice(w, o, key).finally(() => inflight.current.delete(key));
        continue;
      }
      if (o.chain !== INSTANT_CHAIN || !isExecutable(o)) continue;
      const key = execKey(o);
      if (inflight.current.has(key) || alreadyExecuted(key)) continue;
      inflight.current.add(key);
      const firedAt = o.triggeredAt || Date.now();
      void (async () => {
        try {
          fee.current ??= await loadAppFeeBps().catch(() => 30);
          const r = await executeInstant(w, o, fee.current, firedAt);
          if (!r) return; // another tab has it
          if (r.ok) {
            await consumeCondition(w.address, o.chain, o.id).catch(() => {});
            refreshConditions();
            toast({ kind: "ok", text: `${r.note} · ${(r.ms / 1000).toFixed(1)} s after it hit` });
          } else {
            toast({ kind: "err", text: `Instant order not filled: ${r.note}` });
          }
        } finally {
          inflight.current.delete(key);
        }
      })();
    }
  }, [w, conds.data, toast, clock]); // eslint-disable-line react-hooks/exhaustive-deps

  async function runSlice(w: InstantWallet, o: ConditionOrder, key: string) {
    const d = o.dca!;
    const round = d.done;
    const label = `TWAP ${round + 1}/${d.rounds} $${o.symbol}`;
    // Missed while the tab was closed: skipped, never fired late in a burst.
    if (Date.now() - d.nextAt > TWAP_LATE_MS(d.everyMs)) {
      const why = busyAttempts(key) ? `Route provider busy: it refused every try (${busyAttempts(key)}) until the slice's window closed.` : "Missed: the tab was closed when it was due.";
      await skipSlice(w.address, o.chain, o.id, round, why).catch(() => {});
      refreshConditions();
      return;
    }
    const price = await fetch(withBase(`/api/live/conditions?quote=${o.token}&chain=${encodeURIComponent(o.chain)}`), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null)).then((j) => Number(j?.quote?.priceUsd) || 0).catch(() => 0);
    const dec = sliceDecision(o, price);
    if (!dec.run) {
      await skipSlice(w.address, o.chain, o.id, round, dec.reason).catch(() => {});
      refreshConditions();
      toast({ kind: "info", text: `${label} skipped: ${dec.reason}` });
      return;
    }
    fee.current ??= await loadAppFeeBps().catch(() => 30);
    const r = await executeSliceInstant(w, o, fee.current, d.nextAt);
    if (!r) return; // another tab has this slice
    if (r.ok) {
      await closeExecuted(w.address, o.chain, o.id, r.hash); // counted only after the server reads its receipt
      toast({ kind: "ok", text: `${label} filled` });
    } else if (isRouteBusy(r.note)) {
      // The route provider (KyberSwap's public API) refused, not the swap: back off and try again within the late window;
      // an immediate retry would only hit the same limit. Nothing was sent.
      retryAt.current.set(key, sliceBusy(key));
      if (busyAttempts(key) === 1) toast({ kind: "info", text: `${label}: route provider busy, retrying shortly` });
    } else if (isNoRoute(r.note)) {
      // No route for this token at all: a retry would fail the same way. Skipped once, with the reason; nothing was sent.
      await skipSlice(w.address, o.chain, o.id, round, "No route for this token through the trading wallet's route provider. Sign the next slices from the alert instead.").catch(() => {});
      refreshConditions();
      toast({ kind: "err", text: `${label} skipped: no route for this token through Instant` });
    } else if (sliceFailed(key)) {
      await skipSlice(w.address, o.chain, o.id, round, `Failed twice: ${r.note}`).catch(() => {});
      refreshConditions();
      toast({ kind: "err", text: `${label} skipped: ${r.note}` });
    }
  }
  // Leaving with armed Instant orders: say they stop executing (they keep firing as alerts).
  const armed = (conds.data?.open || []).some((o) => o.status === "armed");
  useEffect(() => {
    if (!w || !armed) return;
    const on = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", on);
    return () => window.removeEventListener("beforeunload", on);
  }, [w, armed]);
  return null;
}

/** The ticket's Instant switch. `onMaker` gets the address orders are placed from: the trading wallet, or null.
 *  `chain`: Arc (USDC, launcher tokens: the price-order path) or any chain with a one-wallet adapter trade (TWAP slices:
 *  INSTANT_TWAP_CHAINS). One EVM trading wallet serves every EVM chain. */
export function InstantBar({ token, symbol, onMaker, chain = "arc-mainnet", blurb = "executes the moment it hits, no signing" }: { token: string; symbol: string; onMaker: (maker: string | null) => void; chain?: string; blurb?: string }) {
  const { address } = useAccount();
  const toast = useToast();
  const w = useInstantWallet();
  const isArc = chain === "arc-mainnet";
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState("");
  const [fund, setFund] = useState("");
  const [bal, setBal] = useState<{ quote: bigint; tok: bigint; dec: number } | null>(null);
  const [unit, setUnit] = useState<{ symbol: string; decimals: number }>({ symbol: "USDC", decimals: 6 });
  // Arc: the launcher venue's money path (UniPad's Arc launcher tokens). Elsewhere: the chain's bundle adapter resolves it.
  const [eligible, setEligible] = useState<boolean | null>(null);
  // no route for this token through the trading wallet's route provider (said in the ticket), and the busy-retry state
  const [noRoute, setNoRoute] = useState(false);
  const [routeTry, setRouteTry] = useState(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    let dead = false;
    setEligible(null);
    setNoRoute(false);
    const check = isArc
      ? import("@/lib/client/arcWalletBundle").then((m) => m.resolveVenue(getAddress(token))).then(() => true)
      : import("@/lib/client/bundle/registry").then((m) => m.loadAdapter(chain)).then(async (ad) => {
        if (!dead) setUnit({ symbol: ad.limits.quoteSymbol, decimals: ad.limits.quoteDecimals });
        const t = await ad.resolveToken(token);
        if ("error" in t) return false;
        // The trading wallet's route must actually trade this token (KyberSwap chains: probed, both directions).
        const route = await instantRouteCheck(chain, token, t.decimals);
        if (route === "busy") { if (!dead) retry.current = setTimeout(() => setRouteTry((n) => n + 1), Math.min(10_000 * 2 ** routeTry, 120_000)); return null; }
        if (route === "none") { if (!dead) setNoRoute(true); return false; }
        return true;
      });
    check.then((ok) => { if (!dead && ok !== null) setEligible(ok); }, () => !dead && setEligible(false));
    return () => { dead = true; clearTimeout(retry.current); };
  }, [token, chain, isArc, routeTry]);
  const live = on && !!w && eligible === true;
  useEffect(() => { onMaker(live ? w!.address : null); }, [live, w, onMaker]);
  useEffect(() => () => onMaker(null), [onMaker]);

  // The trading wallet's orders here: with nothing left running, money still in it is called out (never left stranded).
  const mine = useConditions(w?.address, 15000);
  const running = (mine.data?.open ?? []).some((o) => o.chain === chain && (o.status === "armed" || o.status === "triggered"));
  // Balances whenever the wallet is open (not only while Instant is on): funds from an earlier TWAP must stay visible.
  useEffect(() => {
    if (!w) return;
    let dead = false;
    const read = async () => {
      if (isArc) {
        const { walletBalance } = await import("@/lib/client/arcWalletBundle");
        const { readContract } = await import("wagmi/actions");
        const [usdc, tok, dec] = await Promise.all([
          walletBalance(USDC, w.address),
          walletBalance(getAddress(token), w.address),
          readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: getAddress(token), abi: erc20Abi, functionName: "decimals" }),
        ]).catch(() => [null, null, null] as const);
        if (!dead && usdc != null && tok != null && dec != null) setBal({ quote: usdc, tok, dec: Number(dec) });
        return;
      }
      const ad = await (await import("@/lib/client/bundle/registry")).loadAdapter(chain);
      const [[b], t] = await Promise.all([ad.readBalances(token, [w.address]), ad.resolveToken(token)]);
      if (!dead && b?.ok) setBal({ quote: b.quote, tok: b.tokens, dec: "error" in t ? 18 : t.decimals });
    };
    void read().catch(() => {});
    const i = setInterval(() => void read().catch(() => {}), 5000);
    return () => { dead = true; clearInterval(i); };
  }, [w, token, chain, isArc]);

  async function open() {
    if (!address) return;
    setBusy("Opening…");
    try {
      const tw = await openInstantWallet(address, getChain(chain).chainId as number);
      await ensureConditionAuth(tw.address, instantSigner(tw)); // the trading wallet's own order capability, no popup
      setOn(true);
    } catch (e) {
      toast({ kind: "err", text: (e as Error)?.message?.slice(0, 320) || "Couldn't open the trading wallet." });
    } finally { setBusy(""); }
  }
  async function doFund() {
    if (!w || !address || !(Number(fund) > 0)) return;
    setBusy("Funding…");
    try {
      if (isArc) {
        const hash = await writeContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID as number, account: address, address: USDC, abi: erc20Abi, functionName: "transfer", args: [w.address, parseUnits(fund, 6)] });
        await waitForTransactionReceipt(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, hash });
      } else {
        // The chain's native coin (HYPE on Elysium): a plain transfer from the connected wallet, no fee.
        const cfg = getChain(chain);
        // the wallet must be on that chain first (wagmi refuses a send on another network)
        if (chain === "elysium-mainnet") await (await import("@/lib/client/elysiumNetwork")).ensureElysiumNetwork();
        else await switchChain(wagmiConfig, { chainId: cfg.chainId as number });
        const hash = await sendTransaction(wagmiConfig, { chainId: cfg.chainId as number, account: address, to: w.address, value: parseUnits(fund, unit.decimals) });
        await waitForTransactionReceipt(wagmiConfig, { chainId: cfg.chainId as number, hash });
      }
      setFund("");
      toast({ kind: "ok", text: `Trading wallet funded with ${fund} ${unit.symbol}` });
    } catch (e) {
      toast({ kind: "err", text: (e as Error)?.message?.slice(0, 140) || "Funding failed." });
    } finally { setBusy(""); }
  }
  async function withdraw() {
    if (!w) return;
    setBusy("Withdrawing…");
    try {
      if (isArc) {
        const { walletTransfer, walletBalance } = await import("@/lib/client/arcWalletBundle");
        const t = getAddress(token);
        const tok = await walletBalance(t, w.address);
        if (tok > 0n) await walletTransfer(w.secret, t, w.owner, tok);
        // USDC last, less what that transfer's gas costs (Arc pays gas in USDC).
        const usdc = await walletBalance(USDC, w.address);
        const keep = 20_000n; // 0.02 USDC for the transfer's own gas
        if (usdc > keep) await walletTransfer(w.secret, USDC, w.owner, usdc - keep);
      } else {
        // The adapter's sweep: the token and the native coin back to the owner, each transfer's gas kept, no fee.
        const ad = await (await import("@/lib/client/bundle/registry")).loadAdapter(chain);
        const [r] = await ad.sweep({ token, to: w.owner, wallets: [{ address: w.address, secret: w.secret }], exact: true });
        if (r && r.phase === "failed") throw new Error(r.note || "Withdraw failed.");
      }
      toast({ kind: "ok", text: `Sent $${symbol} and ${unit.symbol} back to ${short(w.owner)}` });
    } catch (e) {
      toast({ kind: "err", text: (e as Error)?.message?.slice(0, 140) || "Withdraw failed." });
    } finally { setBusy(""); }
  }

  if (noRoute) return <p className="rounded-xl border border-white/[0.07] bg-black/20 p-3 text-[12px] text-mut" role="note">Instant can&rsquo;t trade this token on this chain: the trading wallet&rsquo;s route has no route for it. Each slice asks you to sign instead, through this page&rsquo;s own trade.</p>;
  if (eligible !== true) return null;
  return (
    <div className={`rounded-xl border p-3 text-[12px] ${live ? "border-acc/50 bg-acc/[0.06]" : "border-white/[0.07] bg-black/20"}`}>
      <label className="flex cursor-pointer items-center justify-between gap-3">
        <span>
          <b className="inline-flex items-center gap-1 text-white"><Bolt size={13} className="text-acc" aria-hidden />Instant</b>
          <span className="text-mut"> · {blurb}</span>
        </span>
        <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--acc-rgb))]" checked={on} disabled={!address || !!busy}
          onChange={(e) => { if (!e.target.checked) { setOn(false); return; } if (w) setOn(true); else void open(); }} aria-label="Instant mode" />
      </label>
      {on && w && (
        <div className="mt-2.5 space-y-2">
          <p className="text-mut">
            Orders placed now trade from your in-tab trading wallet <span className="num text-white">{short(w.address)}</span>. It runs
            <b className="text-warn"> only while this tab is open</b>; closed, the order still fires and alerts you.
          </p>
          <div className="flex justify-between"><span className="text-mut">Holds</span><span className="num text-white">{fmt(bal?.quote ?? null, unit.decimals)} {unit.symbol} · {fmt(bal?.tok ?? null, bal?.dec ?? 18)} ${symbol}</span></div>
          <div className="flex gap-2">
            <input className="amount-input min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/30 px-2 py-1.5 text-[13px]" inputMode="decimal" placeholder={unit.symbol} aria-label={`${unit.symbol} to fund the trading wallet`} value={fund} onChange={(e) => /^\d*\.?\d*$/.test(e.target.value) && setFund(e.target.value)} />
            <button type="button" className="btn-primary btn-sm" disabled={!!busy || !(Number(fund) > 0)} onClick={() => void doFund()}>Fund</button>
            <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => void withdraw()}>Withdraw all to my wallet</button>
          </div>
          <div className="flex justify-between text-[11px] text-mut">
            <span>{busy || `A sell sells the trading wallet's tokens; a buy spends its ${unit.symbol} (a little kept for gas).`}</span>
            <button type="button" className="hover:text-white" onClick={() => { if (address) closeInstantWallet(address); setOn(false); }}>Lock</button>
          </div>
        </div>
      )}
      {!on && !w && <p className="mt-1.5 text-[11px] text-mut">Same signature, same wallet: after a reload or on another device, turning this on again reopens the same trading wallet and everything in it.</p>}
      {w && !running && bal && (bal.tok > 0n || bal.quote > (isArc ? 20_000n : 10n ** 15n)) && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-warn/40 bg-warn/[0.06] p-2 text-[11px]" role="status">
          <span className="text-warn">Nothing is running, and the trading wallet still holds {fmt(bal.quote, unit.decimals)} {unit.symbol} · {fmt(bal.tok, bal.dec)} ${symbol}.</span>
          <button type="button" className="btn-primary btn-sm shrink-0 text-[11px]" disabled={!!busy} onClick={() => void withdraw()}>Withdraw all</button>
        </div>
      )}
      {busy && !w && <p className="mt-2 text-mut">{busy} sign twice in your wallet (the second checks your wallet signs the same way every time, so a reload reopens the same trading wallet)</p>}
    </div>
  );
}

export type { Address };
