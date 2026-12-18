"use client";
// Arc wallet bundle on a v4 token page: fund N burner wallets with USDC, each BUYS itself, then
// manage them (buy more / sell any %) from the same panel. a flat 3% on buys and sells, to
// the platform owner. The wallets are real, independent holders - each signs its own trades - so
// this is the Solana-style bundle for Arc. Pure math: lib/arcWalletBundle.ts; money path:
// lib/client/arcWalletBundle.ts.
import { explainTradeError } from "@/lib/client/tradeErrors";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { erc20Abi, getAddress, isAddress, type Address, type Hex } from "viem";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { privateKeyToAccount } from "viem/accounts";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import { getBundleSeed, deriveBundleKeyFor, deriveRecoverySetAsync } from "@/lib/client/bundleDerive";
import { BundleWallets } from "@/components/bundle/BundleWallets";
import { type BundleWallet } from "@/lib/bundle/plan";
import {
  BUNDLE_MAX_WALLETS, bundleBuyError, bundleFeeBps, bundleOpenCost, type BundleLeg,
} from "@/lib/arcWalletBundle";
import {
  fundAndBuy, fundOneTxThenSelfBuy, FUNDER_MAX_WALLETS, sellBundle, readBundlePositions, readBundlePositionsAll, parseUsdc, fmtUsdc, atomicBundleBuy, canAtomic, reportBundleFallback, prewarmBundle, primeTraderApprovals, type LegState,
} from "@/lib/client/arcWalletBundle";
import { getBundleFunder, getBundleRouter } from "@/lib/client/arcContractsClient";
import { kickTrades } from "@/lib/client/liveTrades";
import { bumpLiveTick } from "@/lib/client/useLiveTick";
import { useToast } from "@/components/Toast";
import { Layers, CaretDown } from "@/components/icons";
import { ConnectWallet } from "@/components/ConnectWallet";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const USDC = getAddress(ARC_MAINNET_USDC);
const isEvm = (a: string) => isAddress(a, { strict: false });
const SELL_PCTS = [25, 50, 100];

type Position = { address: Address; secret: Hex; usdc: bigint; tokens: bigint };

export function ArcWalletBundle({ token, symbol, onDone }: { token: string; symbol: string; onDone?: () => void }) {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const tkn = getAddress(token);
  const nav = useRouter();
  // In-app navigation (not a full page load) so the unlocked seed stays in memory and the dashboard
  // opens with every wallet already loaded — no second signature. next/navigation adds the basePath.
  const openDashboard = useCallback(() => nav.push(`/bundle?token=${tkn}`), [nav, tkn]);
  // The header "Bundle" button links to #bundle: open the card when we're jumped to.
  useEffect(() => {
    const onHash = () => { if (window.location.hash === "#bundle") setOpen(true); };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const [open, setOpen] = useState(false);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [bal, setBal] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [legs, setLegs] = useState<LegState[]>([]);
  // The wallets we've funded this session, with their keys, for the manage view.
  const [positions, setPositions] = useState<Position[]>([]);
  const [sellPct, setSellPct] = useState(100);
  // Deterministic, RECOVERABLE wallets: derived from the owner's signature by index, so the exact
  // same wallets (and the tokens in them) come back from the main wallet alone — nothing to save
  // or lose, and the platform stores nothing. Generation is unlocked by one signature.
  const [seed, setSeed] = useState<Hex | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  // ArcBundleFunder — when set, ONE tx pays the fee + funds every wallet, then each wallet buys itself.
  const [funder, setFunder] = useState("");
  useEffect(() => { void getBundleFunder().then(setFunder); }, []);
  const genDet = useMemo(
    // Per-launch keys: this token's OWN wallet set (no reuse across launches, unique per user).
    () => (seed ? (i: number) => { const k = deriveBundleKeyFor(seed, tkn, i); return { address: privateKeyToAccount(k).address, secret: k }; } : undefined),
    [seed, tkn],
  );
  const unlock = useCallback(async () => {
    setUnlocking(true);
    try { setSeed(await getBundleSeed()); setKeysSaved(true); } // recoverable from the wallet, so no "save or lose"
    catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't unlock.") }); }
    finally { setUnlocking(false); }
  }, [toast]);

  const live = useMemo(() => wallets.filter((w) => w.secret && w.amount > 0n), [wallets]);
  const cost = useMemo(() => bundleOpenCost(live.map((w) => w.amount)), [live]);
  const feePct = (bundleFeeBps(live.length) / 100).toFixed(0);

  useEffect(() => {
    if (!open || !address) { setBal(null); return; }
    let dead = false;
    readContract(wagmiConfig, { chainId: CHAIN_ID, address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] })
      .then((b) => { if (!dead) setBal(b as bigint); }).catch(() => { if (!dead) setBal(null); });
    return () => { dead = true; };
  }, [open, address, busy]);

  const refreshPositions = useCallback(async (list: Position[]) => {
    if (!list.length) return;
    const read = await readBundlePositions(tkn, list.map((p) => p.address));
    // a failed read keeps the last good balances (a fake 0 hid holders from the next sell)
    setPositions(list.map((p, i) => (read[i]?.ok ? { ...p, usdc: read[i].usdc, tokens: read[i].tokens } : p)));
  }, [tkn]);

  // Transfer USDC from the connected wallet (one injected-wallet signature per call).
  const fundFromDeployer = useCallback(async (to: Address, amount: bigint) => {
    const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash });
    if (rc.status !== "success") throw new Error("A funding transfer reverted.");
  }, [address]);

  const err = useMemo(() => (live.length ? bundleBuyError(live.map((w) => ({ address: w.address as Address, secret: w.secret as Hex, buyUsdc: w.amount })), bal) : null), [live, bal]);

  const run = useCallback(async () => {
    if (!address || !live.length) return;
    if (!keysSaved) { toast({ kind: "err", text: "Save the wallet keys first - they can't be recovered." }); return; }
    if (err) { toast({ kind: "err", text: err }); return; }
    setBusy(true);
    const bundleLegs: BundleLeg[] = live.map((w) => ({ address: getAddress(w.address), secret: w.secret as Hex, buyUsdc: w.amount }));
    try {
      const next: Position[] = bundleLegs.map((l) => ({ address: l.address, secret: l.secret, usdc: 0n, tokens: 0n }));
      // ONE TRANSACTION (ArcBundleBuyRouter): your wallet pays once; one swap buys for every wallet, each gets its
      // tokens + gas in the same block. Falls back to the funder path only if it stops before being sent.
      const liveRouter = await getBundleRouter().catch(() => "");
      // the one-tx router BUYS as one trader (Dexscreener / Arcscan show its sender): only when the user picked
      // "One transaction" on the dashboard; by default each wallet buys in its own transaction (the funder path below)
      const oneTx = (() => { try { return localStorage.getItem("bundle:txmode") === "one"; } catch { return false; } })();
      if (oneTx && liveRouter && canAtomic(liveRouter, bundleLegs.length)) {
        let sent = false;
        try {
          setLegs(bundleLegs.map((l) => ({ address: l.address, phase: "buying" as const })));
          const r = await atomicBundleBuy({ token: tkn, router: getAddress(liveRouter), owner: address as Address, legs: bundleLegs, onSent: () => { sent = true; } });
          setLegs(bundleLegs.map((l) => ({ address: l.address, phase: "done" as const, hash: r.hash })));
          kickTrades(); bumpLiveTick();
          setPositions(next); void refreshPositions(next);
          toast({ kind: "ok", text: `Bought for ${bundleLegs.length} wallet${bundleLegs.length === 1 ? "" : "s"} in one transaction` });
          if (r.topUpError) toast({ kind: "err", text: `Bundle landed, but ${r.topUpError}. Send the difference to the fee wallet or retry.` });
          onDone?.();
          return;
        } catch (e: any) {
          if (sent || /reject|denied|cancel/i.test(String(e?.message ?? ""))) throw e;
          reportBundleFallback("one-tx fund & buy", e);
          setLegs([]);
        }
      }
      // Resolve the funder AT CLICK TIME, so one registered after this page loaded is used.
      const liveFunder = (await getBundleFunder()) || funder;
      if (liveFunder !== funder) setFunder(liveFunder);
      if (liveFunder && bundleLegs.length <= FUNDER_MAX_WALLETS) {
        // ONE funding tx (fee + every wallet funded), then each wallet signs its OWN buy → real buyers.
        const res = await fundOneTxThenSelfBuy({ token: tkn, funder: getAddress(liveFunder), owner: address as Address, legs: bundleLegs, onLeg: setLegs });
        setPositions(next); await refreshPositions(next);
        toast({ kind: res.filled ? "ok" : "err", text: res.filled ? `Funded in one transaction · ${res.filled} wallet${res.filled === 1 ? "" : "s"} bought, opening your dashboard` : "Funded, but no wallet's buy filled - retry from the dashboard." });
        if (res.topUpError) toast({ kind: "err", text: `Funding landed, but ${res.topUpError}.` });
        onDone?.();
        openDashboard(); // straight to the manager: chart, trades, wallets, sells, rules
        return;
      } else {
        const res = await fundAndBuy({ token: tkn, legs: bundleLegs, fundFromDeployer, onLeg: setLegs });
        setPositions(next); await refreshPositions(next);
        toast({ kind: res.filled ? "ok" : "err", text: res.filled ? `Bought from ${res.filled} wallet${res.filled === 1 ? "" : "s"}` : "No wallet filled - check the funding and try again." });
      }
      onDone?.();
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message.slice(0, 160) : "Bundle failed." });
    } finally { setBusy(false); }
  }, [address, live, keysSaved, err, tkn, funder, fundFromDeployer, refreshPositions, toast, onDone]);

  // RECOVER: re-derive this wallet's bundle wallets (sign), load their balances, and surface any
  // that hold funds — feeding the same manage/sell view below. Read-only + the already-tested sell;
  // the keys can also be exported to move funds from any wallet tool. This is what makes "you can
  // never lose your bundle swaps" real: your main wallet is the only backup you need.
  const recover = useCallback(async () => {
    setBusy(true);
    try {
      const s = await getBundleSeed();
      const derived = await deriveRecoverySetAsync(s, tkn, BUNDLE_MAX_WALLETS); // this launch's set + the legacy set (≤100), without freezing the page
      const read = await readBundlePositionsAll(tkn, derived.map((d) => d.address));
      const withBal: Position[] = derived
        .map((d, i) => ({ address: d.address, secret: d.secret, usdc: read[i]?.usdc ?? 0n, tokens: read[i]?.tokens ?? 0n }))
        .filter((p, i) => read[i]?.ok && (p.usdc > 0n || p.tokens > 0n));
      const unread = read.filter((r) => !r.ok).length;
      setPositions(withBal);
      toast({ kind: unread ? "err" : withBal.length ? "ok" : "info", text: unread
        ? `Recovered ${withBal.length} wallet${withBal.length === 1 ? "" : "s"} · ${unread} couldn't be read (RPC busy) - press Recover again`
        : withBal.length ? `Recovered ${withBal.length} wallet${withBal.length === 1 ? "" : "s"} holding funds, sell or export below.` : "None of your bundle wallets hold a balance for this token." });
    } catch (e: any) { toast({ kind: "err", text: (explainTradeError(e) || "Couldn't recover.") }); }
    finally { setBusy(false); }
  }, [tkn, toast]);

  const exportRecovered = useCallback(() => {
    if (!positions.length) return;
    const body = ["address,privateKey", ...positions.map((p) => `${p.address},${p.secret}`)].join("\n");
    const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `${symbol.toLowerCase()}-bundle-wallets.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [positions, symbol]);

  const doSell = useCallback(async (pct: number) => {
    const holders = positions.filter((p) => p.tokens > 0n);
    if (!holders.length) { toast({ kind: "info", text: "No wallet holds tokens to sell." }); return; }
    setBusy(true);
    try {
      const res = await sellBundle({ token: tkn, wallets: holders.map((h) => ({ address: h.address, secret: h.secret, tokens: h.tokens })), pct, feeBps: bundleFeeBps(positions.length), onLeg: setLegs });
      void refreshPositions(positions);
      toast({ kind: res.sold ? "ok" : "err", text: res.sold ? `Sold from ${res.sold} wallet${res.sold === 1 ? "" : "s"}` : "No wallet sold." });
      onDone?.();
    } catch (e) {
      toast({ kind: "err", text: e instanceof Error ? e.message.slice(0, 160) : "Sell failed." });
    } finally { setBusy(false); }
  }, [positions, tkn, refreshPositions, toast, onDone]);

  // Wallets holding tokens approve the one-tx trade router once, so "Sell" is ONE transaction when clicked.
  const primed = useMemo(() => new Set<string>(), []);
  useEffect(() => {
    const holders = positions.filter((p) => p.tokens > 0n && !primed.has(p.address.toLowerCase()));
    if (!holders.length || busy) return;
    for (const h of holders) primed.add(h.address.toLowerCase());
    void primeTraderApprovals(tkn, holders).catch(() => 0);
  }, [positions, busy, tkn, primed]);

  useEffect(() => { if (open) prewarmBundle(tkn); }, [open, tkn]); // a click goes straight to signing
  const totalTokens = positions.reduce((a, p) => a + p.tokens, 0n);
  const totalUsdc = positions.reduce((a, p) => a + p.usdc, 0n);

  return (
    <div className={`glass overflow-hidden p-0 transition ${open ? "border-acc/30" : "hover:border-acc/30"}`}>
      {/* Header: what it is at a glance. Two one-click entries: open the bundle, or jump straight to
          the full dashboard (always visible, even collapsed). */}
      <div id="bundle" className="flex items-center gap-3 bg-gradient-to-r from-acc/[0.10] via-transparent to-transparent px-4 py-3.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-acc/15 text-acc"><Layers size={17} /></span>
          <span className="min-w-0 flex-1 leading-tight">
            <span className="flex items-center gap-1.5 font-display text-[15px] font-bold text-fg">Bundle buy <CaretDown size={13} className={`text-mut transition ${open ? "rotate-180" : ""}`} /></span>
            <span className="block truncate text-[11px] text-mut">Up to {BUNDLE_MAX_WALLETS} wallets · each wallet buys</span>
          </span>
        </button>
        <button type="button" onClick={openDashboard} className="btn-ghost btn-sm shrink-0 px-3 text-[12px] font-semibold text-acc">Dashboard →</button>
      </div>
      {open && (
        <div className="space-y-3 border-t border-white/[0.06] p-4">
          <div className="flex items-center justify-between text-[11px]">
            <span className="rounded-full border border-white/10 px-2 py-0.5 text-mut">Fee {feePct}%</span>
            <span className="flex items-center gap-3">
              {isConnected && <button onClick={recover} disabled={busy} className="text-mut transition hover:text-acc disabled:opacity-50">{busy ? "…" : "Recover"}</button>}
              {positions.length > 0 && <button onClick={exportRecovered} className="text-mut transition hover:text-acc">Export keys</button>}
            </span>
          </div>

          {!seed ? (
            <div className="space-y-2">
              <p className="text-[11px] text-mut">Wallets come from your own signature, sign again anytime to get them back.</p>
              {!isConnected ? <ConnectWallet fullWidth /> : (
                <button onClick={unlock} disabled={unlocking} className="btn-primary w-full disabled:opacity-50">{unlocking ? "Signing…" : "Unlock wallets (free signature)"}</button>
              )}
            </div>
          ) : (
            <BundleWallets
              chainLabel="Arc" native="USDC" decimals={6} isAddress={isEvm} addressHint="0x…" generate={genDet}
              capacity={{ atLaunch: 0, perChunk: BUNDLE_MAX_WALLETS }} maxWallets={BUNDLE_MAX_WALLETS} onChange={setWallets}
              keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={busy} fileStem={`${symbol.toLowerCase()}-bundle`}
            />
          )}

          {live.length > 0 && (
            <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-2.5 text-[12px]">
              <div className="flex justify-between"><span className="text-mut">Wallets&apos; buys</span><span className="font-mono text-fg">{fmtUsdc(cost.funding)} USDC</span></div>
              <div className="flex justify-between"><span className="text-mut">Bundle fee · {feePct}%</span><span className="font-mono text-fg">{fmtUsdc(cost.fee)} USDC</span></div>
              <div className="flex justify-between border-t border-white/[0.07] pt-1 font-semibold"><span className="text-mut">You pay</span><span className="font-mono text-fg">{fmtUsdc(cost.total)} USDC</span></div>
            </div>
          )}

          {legs.length > 0 && (
            <div className="max-h-28 space-y-0.5 overflow-y-auto text-[11px]">
              {legs.map((l) => (
                <div key={l.address} className="flex justify-between font-mono">
                  <span className="text-mut">{l.address.slice(0, 6)}…{l.address.slice(-4)}</span>
                  <span className={l.phase === "done" ? "text-up" : l.phase === "failed" ? "text-down" : "text-mut"}>{l.phase}{l.note ? ` · ${l.note}` : ""}</span>
                </div>
              ))}
            </div>
          )}

          {!isConnected ? <ConnectWallet /> : (
            <button type="button" className="btn btn-primary w-full" disabled={busy || !live.length || !!err || !keysSaved} onClick={run}>
              {busy ? "Working…" : err ? err : funder && live.length <= FUNDER_MAX_WALLETS ? `Fund ${live.length} wallet${live.length === 1 ? "" : "s"} in one tx · each buys` : `Fund & buy · ${live.length} wallet${live.length === 1 ? "" : "s"}`}
            </button>
          )}

          {positions.length > 0 && (
            <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-semibold text-fg">Your wallets</span>
                <button type="button" className="text-[11px] text-mut hover:text-fg" onClick={() => void refreshPositions(positions)}>refresh</button>
              </div>
              <div className="flex justify-between text-[11px] text-mut">
                <span>{positions.length} wallets · {fmtUsdc(totalUsdc)} USDC left</span>
                <span className="font-mono">{Number(totalTokens / 10n ** 18n).toLocaleString("en-US")} ${symbol}</span>
              </div>
              <div className="max-h-32 space-y-0.5 overflow-y-auto text-[11px]">
                {positions.map((p) => (
                  <div key={p.address} className="flex justify-between font-mono">
                    <span className="text-mut">{p.address.slice(0, 6)}…{p.address.slice(-4)}</span>
                    <span className="text-fg">{Number(p.tokens / 10n ** 18n).toLocaleString("en-US")} · {fmtUsdc(p.usdc)}$</span>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-mut">Sell</span>
                {SELL_PCTS.map((pc) => (
                  <button key={pc} type="button" disabled={busy || totalTokens <= 0n} onClick={() => { setSellPct(pc); void doSell(pc); }}
                    className="btn-ghost btn-sm flex-1 !min-h-8 text-[12px] disabled:opacity-40">{pc === 100 ? "All" : pc + "%"}</button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
