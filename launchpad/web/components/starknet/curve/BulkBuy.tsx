"use client";
import { useMemo, useState } from "react";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { planBatch, type PlanBatchLeg } from "@/lib/client/starknetPlanBatch";
import { isVirtualConnection, useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, postJson, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
import { snAuthHeaders } from "@/lib/client/starknetConditions";
import { runSnip9Bundle, SNIP9_PER_TX, type BundleLeg } from "@/lib/client/starknetBundle";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { shortAddr } from "@/lib/format";
import { snAddress } from "@/lib/starknet/encode";
import { SN_LAUNCH_BUNDLE_FEE_BPS, SN_SWAP_FEE_BPS, voyager } from "@/lib/starknet/constants";
import { STARKPAD_FEES } from "@/lib/starknet/feeSchedule";
import { CURVE, MAX_BUNDLE_WALLETS, premiumBps, sellGross, tokensForInput, type CurveState } from "@/lib/starknet/curvePad";
import { onPremiumFreeList } from "@/lib/starknet/curveQuote";
import { BundleEditor, projectBundle, type BundleEntry } from "./BundleEditor";
import { appFeeOf, bpsLabel } from "@/lib/appFee";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { StarknetConnect } from "../StarknetConnect";
import { LearnMore } from "@/components/LearnMore";
import { MaxWalletTokenLine } from "./MaxWallet";
import { maxWalletRevertText, maxWalletView, tokens6, type MaxWalletWire } from "@/lib/starknet/maxWallet";
import { useT } from "@/lib/i18n/client";

// Imported-wallet mode (each wallet signs its own buy in the page): shown once fork-proven.
const IMPORTED_READY = true;
type Call = { contract_address: string; entry_point: string; calldata: string[] };
interface ChunkPlan { route: "curve" | "ekubo"; calls: Call[]; rows: { to: string; strk: string; tokens: string; minOut: string }[]; done: number; remaining: number; total: number; perTx: number; appFee?: { bps: number; amount: string; on: "top" | "input" } | null; sim: { ok: boolean; revertReason?: string; feeStrk: number } }
interface Chunk { i: number; wallets: number; state: "planning" | "sign" | "landing" | "done" | "failed"; tx?: string; exact?: number; under?: number; note?: string; feeStrk?: number; appFee?: ChunkPlan["appFee"] }
interface PageLite { token: string; symbol: string; curve: { virtualQuoteReserves: string; virtualTokenReserves: string; realQuoteReserves: string; realTokenReserves: string; complete: boolean; migrated: boolean }; launch: { launchFeeBps: number; launchFeeWindow: number; createdAt: number; protocolFeeBps: number; creatorFeeBps: number }; pool?: { fee: string } | null; onchainFee?: { platformBps: number } | null; premiumFree?: { list: string[] | null } | null; strkUsd?: number; chainNow?: number; maxWallet?: MaxWalletWire | null }
/** The pad's slippage range (planBundle / planCurveTrade refuse anything outside it). */
const clampSlip = (b: number) => Math.min(2_000, Math.max(10, Math.round(b)));

/**
 * Bundle buy for a token that already trades: up to 200 wallets, either
 *  - funded by the connected wallet (it pays, each wallet receives): bonding-curve tokens in one
 *    buy_exact_in_bundle per transaction (200 fit), graduated / Ekubo tokens in chunks of 24
 *    swap+payouts; each chunk is planned against live state right before it is signed, carries
 *    every wallet's own floor, and a failure stops everything after it; or
 *  - imported wallets, each signing its OWN buy in this page (keys stay in this browser, in memory).
 */
export function BulkBuy({ token: fixed }: { token?: string }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const { t } = useT();
  const [tokenIn, setTokenIn] = useState(fixed ?? "");
  const token = snAddress(tokenIn);
  const page = usePoll<PageLite>(token ? withBase(`/api/starknet/curve?token=${token}`) : null, { every: 15_000 });
  const onCurve = !!page.data && !page.data.curve.migrated;
  const [mode, setMode] = useState<"funded" | "imported">("funded");
  const [entries, setEntries] = useState<BundleEntry[]>([]);
  const [slip, setSlip] = useState(300);
  const [chunks, setChunks] = useState<Chunk[]>([]);
  const [running, setRunning] = useState(false);
  const [keysText, setKeysText] = useState("");
  const [perWallet, setPerWallet] = useState<{ addr: string; state: string; tx?: string }[]>([]);

  // Curve pad v4: the premium is the PAYER's. A payer on the launch's premium-free list pays none in its own transaction;
  // a STARKPad account may send through the paymaster (outside execution), so it is planned with the premium.
  const ownTx = !isVirtualConnection(conn);
  const projection = useMemo(() => {
    const d = page.data;
    if (!d || d.curve.migrated) return null;
    const state: CurveState = { virtualQuoteReserves: BigInt(d.curve.virtualQuoteReserves), virtualTokenReserves: BigInt(d.curve.virtualTokenReserves), realQuoteReserves: BigInt(d.curve.realQuoteReserves), realTokenReserves: BigInt(d.curve.realTokenReserves), tokenTotalSupply: 10n ** 15n, complete: false, migrated: false };
    const exempt = ownTx && onPremiumFreeList({ premiumExempt: d.premiumFree?.list ?? null }, address ?? undefined);
    const prem = exempt ? 0 : premiumBps(d.launch.launchFeeBps, d.launch.launchFeeWindow, d.launch.createdAt, Math.floor(Date.now() / 1000));
    return { state, fees: { protocolBps: d.launch.protocolFeeBps, creatorBps: d.launch.creatorFeeBps, premiumBps: prem } };
  }, [page.data, address, ownTx]);

  async function runFunded() {
    if (!conn || !address || !token) return;
    setRunning(true);
    setChunks([]);
    let done = 0;
    for (let i = 0; done < entries.length; i++) {
      const upd = (c: Partial<Chunk>) => setChunks((x) => { const y = [...x]; y[i] = { ...y[i], ...c } as Chunk; return y; });
      setChunks((x) => [...x, { i, wallets: 0, state: "planning" }]);
      try {
        const p = await postJson<ChunkPlan>("/api/starknet/curve", { action: "bundle", payer: address, token, entries, done, slippageBps: slip, ...(ownTx ? {} : { ownTx: false }) }, snAuthHeaders(address));
        upd({ wallets: p.rows.length, feeStrk: p.sim.feeStrk, appFee: p.appFee ?? null });
        if (!p.sim.ok) throw new Error(`dry run failed: ${p.sim.revertReason ?? "unknown"}`);
        upd({ state: "sign" });
        const tx = await executeStarknet(conn, p.calls);
        upd({ state: "landing", tx });
        const r = await waitStarknetTx(tx);
        if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `reverted${r.reason ? `: ${r.reason}` : ""}` : "still pending");
        // what each wallet really got, from the receipt, against its quote and floor
        const f = await fetch(withBase(`/api/starknet/curve?fills=${tx}&ftoken=${token}`)).then((x) => x.json()) as { fills: Record<string, string> };
        let exact = 0, under = 0;
        for (const row of p.rows) {
          const got = BigInt(f.fills[snAddress(row.to)] ?? "0");
          if (got === BigInt(row.tokens)) exact++;
          if (got < BigInt(row.minOut)) under++;
        }
        upd({ state: "done", exact, under });
        done += p.rows.length;
      } catch (e) {
        const m0 = walletError(e);
        const mt = maxWalletRevertText(m0);
        const m = mt ? t(mt) : m0;
        upd({ state: "failed", note: /reject|denied|cancel|abort/i.test(m) ? "cancelled in the wallet" : m });
        toast({ kind: "err", text: `Bundle stopped: ${done} of ${entries.length} wallets filled; nothing further was signed.` });
        break;
      }
    }
    setRunning(false);
  }

  // Imported wallets: "address, private key[, STRK]" per line; each signs its own buy here.
  const imported = useMemo(() => keysText.split(/\r?\n/).map((l) => l.split(/[\s,;\t]+/).filter(Boolean)).filter((x) => x.length >= 2).slice(0, MAX_BUNDLE_WALLETS)
    .map(([a, k, amt]) => ({ addr: snAddress(a), key: /^0x[0-9a-fA-F]{1,64}$/.test(k ?? "") ? k : "", amt: (amt ?? "").replace(/[^\d.]/g, "") })), [keysText]);
  const [importAmt, setImportAmt] = useState("10");
  const [importSide, setImportSide] = useState<"buy" | "sell">("buy");
  const [sellPct, setSellPct] = useState(100);
  const [via, setVia] = useState("");
  // Imported wallets: every wallet's trade planned at once, then signed in this tab and sent as ONE
  // transaction per 20 wallets (SNIP-9, lib/client/starknetBundle); per-wallet transactions, all at once, where
  // an account can't. In one transaction the trades fill one after another, so each wallet's floor allows for
  // the bundle's own price move before it (projected on the curve) on top of the slippage picked.
  async function runImported() {
    if (!token) return;
    setRunning(true);
    setVia("");
    const list = imported.filter((w) => w.addr && w.key);
    setPerWallet(list.map((w) => ({ addr: w.addr, state: "planning" })));
    const set = (i: number, state: string, tx?: string) => setPerWallet((x) => x.map((y, k) => (k === i ? { ...y, state, tx: tx ?? y.tx } : y)));
    const sell = importSide === "sell";
    try {
      // sizes: STRK per wallet (buy) or a share of each wallet's bag (sell, read now)
      const sizes = await Promise.all(list.map(async (w) => {
        if (!sell) return w.amt || importAmt;
        // one wallet's failed read sizes only that wallet to nothing (it is skipped), never the whole run
        const b = await fetch(withBase(`/api/starknet/balances?owner=${w.addr}&extra=${token}`), { cache: "no-store" }).then((r) => r.json()).catch(() => ({})) as { holdings?: { address: string; raw: string }[] };
        const raw = BigInt(b.holdings?.find((h) => BigInt(h.address) === BigInt(token))?.raw ?? "0") * BigInt(sellPct) / 100n;
        return raw > 0n ? rawToDecimal(raw, 6) : "";
      }));
      // the bundle's own sequential move, per wallet, in bps (curve only: the pad's x*y=k)
      const extra: number[] = [];
      if (onCurve && projection) {
        let vq = projection.state.virtualQuoteReserves, vt = projection.state.virtualTokenReserves;
        const q0 = Number(vq) / Number(vt);
        for (const z of sizes) {
          const n = Number(z) || 0;
          extra.push(Math.ceil(Math.abs(Number(vq) / Number(vt) / q0 - 1) * 10_000));
          if (sell) { const t = BigInt(Math.round(n * 1e6)); const g = sellGross(vq, vt, t); vq -= g; vt += t; }
          else { const q = BigInt(Math.round(n * 1e6)) * 10n ** 12n; const t = tokensForInput(vq, vt, q); vq += q; vt -= t; }
        }
      }
      // every wallet's plan in a few batch requests (one per wallet hit the 60-a-minute limit at wallet 61); each is
      // still that wallet's own quote, minimum and dry run
      type Plan = { calls: Call[]; out?: string; amountIn?: string; sim?: { ok: boolean; revertReason?: string } };
      const want = list.map((w, i) => ({ w, i, leg: clampSlip(slip + (extra[i] ?? 0)) })).filter(({ i }) => {
        if (!sizes[i] || !(Number(sizes[i]) > 0)) { set(i, "failed: nothing to sell"); return false; }
        return true;
      });
      const planned = await planBatch<Plan>(want.map(({ w, i, leg }): PlanBatchLeg => onCurve
        // (a SNIP-9 group carries these: on a curve pad v4 launch a premium-free wallet is quoted with the premium)
        ? { kind: "curve", taker: w.addr, token, side: importSide, amount: sizes[i], slippageBps: leg, ownTx: false }
        : sell
          ? { kind: "swap", taker: w.addr, sell: token, buy: CURVE.quote, amount: sizes[i], slippageBps: leg }
          : { kind: "swap", taker: w.addr, sell: CURVE.quote, buy: token, amount: sizes[i], slippageBps: leg }));
      const plans: (BundleLeg | null)[] = list.map(() => null);
      want.forEach(({ w, i }, k) => {
        try {
          const r = planned[k];
          if (!r?.ok) throw new Error(r?.error ?? "couldn't plan this wallet's trade - try again");
          const plan = r.plan;
          if (plan.sim && !plan.sim.ok) throw new Error(plan.sim.revertReason ?? "dry run failed");
          set(i, "ready");
          const n = Number(sizes[i]), out = Number(plan.out ?? 0);
          plans[i] = { addr: w.addr, key: w.key, calls: plan.calls, strk: sell ? out / 1e18 : n, tokens: sell ? n : out / 1e6 } satisfies BundleLeg;
        } catch (e) {
          { const mt = maxWalletRevertText(walletError(e)); set(i, `failed: ${(mt ? t(mt) : walletError(e)).slice(0, 120)}`); }
        }
      });
      const ready = plans.map((p, i) => ({ p, i })).filter((x): x is { p: BundleLeg; i: number } => !!x.p);
      if (!ready.length) throw new Error("no wallet could be planned");
      const r = await runSnip9Bundle(token, importSide, ready.map((x) => x.p), (k, state, tx) => set(ready[k].i, state, tx));
      const txs = Math.ceil(r.oneTx / SNIP9_PER_TX) + r.single;
      setVia(`${r.oneTx + r.single} of ${list.length} wallets filled in ${txs} transaction${txs === 1 ? "" : "s"}${r.single ? ` (${r.single} sent on their own)` : ""}${r.failed ? ` · ${r.failed} failed` : ""}`);
      if (r.failed) toast({ kind: "err", text: `${r.failed} wallet${r.failed > 1 ? "s" : ""} did not fill; the others did.` });
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    }
    setRunning(false);
  }

  const totalChunks = onCurve ? 1 : Math.ceil(entries.length / 24);
  const spendRaw = entries.reduce((a, e) => a + BigInt(Math.round(Number(e.strk || 0) * 1e6)) * 10n ** 12n, 0n);
  // STARKPad's swap fee (1% on Starknet) on a bundle: on the curve, ON TOP of the buys (one transfer per
  // transaction); on Ekubo, out of each wallet's STRK before its swap. The server's plan has the
  // exact figure.
  const appFee = { bps: onCurve ? SN_LAUNCH_BUNDLE_FEE_BPS : !STARKPAD_FEES.swapOnOnchainFeeTokens && (page.data?.onchainFee?.platformBps ?? 0) > 0 ? 0 : SN_SWAP_FEE_BPS };
  const appFeeEst = appFeeOf(spendRaw, appFee.bps);
  const filled = chunks.filter((c) => c.state === "done").reduce((a, c) => a + c.wallets, 0);
  // Every fee on these buys. On the curve: this launch's platform + creator fee and any anti-snipe
  // premium (in the pad), plus the app fee on a funded bundle only (imported wallets buy on the pad
  // directly: no app fee). Graduated: the app fee plus the Ekubo pool's fee (STARKPad's on-chain
  // fee, when the launch has one, is inside it).
  const fees: FeePart[] | null = (() => {
    const d = page.data;
    if (!d) return null;
    const app: FeePart = { label: "App fee", bps: appFee.bps, ...(onCurve && mode === "funded" ? { amount: `${fmtUnits(appFeeEst, 18, 4)} STRK` } : {}) };
    if (onCurve) {
      const prem = projection?.fees.premiumBps ?? 0;
      return [
        ...(mode === "funded" ? [app] : []),
        { label: "Platform fee", bps: d.launch.protocolFeeBps },
        { label: "Creator fee", bps: d.launch.creatorFeeBps },
        ...(prem > 0 ? [{ label: "Anti-snipe premium", bps: prem }] : []),
      ];
    }
    const poolBps = d.pool?.fee ? Math.round((Number(BigInt(d.pool.fee)) / 2 ** 128) * 10_000) : null;
    const onchain = d.onchainFee?.platformBps ?? 0;
    return [
      app,
      ...(onchain > 0 ? [{ label: "On-chain token fee", bps: onchain }] : []),
      { label: "Pool fee", bps: poolBps === null ? null : Math.max(0, poolBps - onchain) },
    ];
  })();
  const projected = mode === "funded" && projection && entries.length ? projectBundle(projection.state, projection.fees, entries).rows.reduce((a, r) => a + r.tokens, 0n) : null;
  // v4 max per wallet (on-chain read via the page): every wallet's buys must fit the cap. Unread = the run waits. The
  // planner re-checks each chunk against each wallet's live balance before anything is signed.
  const mwRule = onCurve && !!page.data && "maxWallet" in page.data;
  const mwv = maxWalletView(mwRule ? page.data?.maxWallet : undefined, 0n, page.data?.strkUsd ?? 0, page.data?.chainNow);
  const mwOverRow = (() => {
    if (!mwRule || !projection || !mwv.active || (mwv.cap === null && mwv.txCap === null) || mode !== "funded") return null;
    const per = new Map<string, bigint>();
    for (const r of projectBundle(projection.state, projection.fees, entries).rows) {
      const k = snAddress(r.to);
      // max per buy: every entry is its own buy
      if (k && mwv.txCap !== null && r.tokens > mwv.txCap) return { to: k, n: r.tokens, perBuy: true };
      if (k) per.set(k, (per.get(k) ?? 0n) + r.tokens);
    }
    if (mwv.cap !== null) for (const [to, n] of per) if (n > mwv.cap) return { to, n, perBuy: false };
    return null;
  })();
  const mwBlocked = mwRule && (!mwv.known || !!mwOverRow);
  const summary = (
    <TradeSummary
      receive={projected !== null && projected > 0n && page.data ? `${fmtUnits(projected, 6, 2)} $${page.data.symbol}` : null}
      fees={fees}
      details={page.data && mode === "funded" && entries.length ? [
        { label: "Spend", value: `${fmtUnits(spendRaw, 18, 2)} STRK` },
        ...(onCurve ? [{ label: "Total from your wallet", value: `≈ ${fmtUnits(spendRaw + appFeeEst, 18, 4)} STRK + gas` }] : []),
      ] : []}
      slippage={{ bps: slip, onChange: (b) => setSlip(clampSlip(b)), presets: [100, 300, 500, 1000] }}
      via={page.data ? (onCurve ? "bonding curve" : "Ekubo") : undefined} />
  );
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4">
      <h3 className="font-display text-base font-semibold">{mode === "imported" && importSide === "sell" ? "Bundle sell" : "Bundle buy"}</h3>
      <p className="mb-2 text-[11px] text-mut">Up to {MAX_BUNDLE_WALLETS} wallets, {onCurve ? "200" : "24"} per transaction. <LearnMore to="bundles" /></p>
      {!fixed && <input className="input mb-2 py-1.5 font-mono text-xs" placeholder="Token address (Starknet)" aria-label="Token address" value={tokenIn} onChange={(e) => setTokenIn(e.target.value.trim())} />}
      <div className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-black/20 p-1 text-xs font-semibold" role="tablist" aria-label="Who pays">
        {([["funded", "My wallet pays"], ...(IMPORTED_READY ? [["imported", "Imported wallets"]] : [])] as [("funded" | "imported"), string][]).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={clsx("rounded-lg py-1.5", mode === k ? "bg-[#EC796B]/15 text-[#EC796B]" : "text-mut")}>{l}</button>
        ))}
      </div>
      {mode === "funded" ? (
        <>
          <BundleEditor value={entries} onChange={(v) => { setEntries(v); setChunks([]); }} projection={projection} />
          {projection && projection.fees.premiumBps > 0 && <p className="mt-1 text-[11px] text-warn">The launch&apos;s anti-snipe premium is on ({projection.fees.premiumBps / 100}% now): your wallet pays it on every bundle buy.</p>}
          {summary}
          {mwRule && <div className="mt-2"><MaxWalletTokenLine wire={page.data?.maxWallet} strkUsd={page.data?.strkUsd ?? 0} /></div>}
          {mwRule && !mwv.known && <p className="mt-1 text-[11px] text-warn" role="status">{t("Max per wallet: -. It could not be read, so buying waits until it loads.")}</p>}
          {mwOverRow && <p className="mt-1 text-[11px] text-danger" role="alert" data-max-wallet-bulk>{mwOverRow.perBuy
            ? t("Over the max per buy: one buy can get up to {room} {symbol}.", { room: tokens6(mwv.txCap ?? 0n), symbol: `$${page.data?.symbol ?? ""}` })
            : t("Over the max a wallet can buy from the curve: this wallet can buy up to {room} more {symbol}.", { room: tokens6(mwv.cap ?? 0n), symbol: `$${page.data?.symbol ?? ""}` })} {shortAddr(mwOverRow.to)}</p>}
          <div className="mt-3">
            {!conn ? <StarknetConnect /> : (
              <button type="button" disabled={!token || !entries.length || running || mwBlocked} onClick={runFunded} className="w-full rounded-xl bg-[#3ee08f] py-2.5 text-sm font-bold text-[#04210f] disabled:opacity-40">
                {running ? `Buying… ${filled}/${entries.length}` : `Bundle buy for ${entries.length || "…"} wallets${entries.length ? ` · ${totalChunks} transaction${totalChunks > 1 ? "s" : ""}` : ""}`}
              </button>
            )}
          </div>
          {chunks.length > 0 && (
            <ol className="mt-2 space-y-1 text-[11px]" aria-label="Bundle progress">
              {chunks.map((c) => (
                <li key={c.i} className="flex flex-wrap justify-between gap-2 rounded-lg border border-white/[0.07] px-2 py-1">
                  <span>Transaction {c.i + 1} · {c.wallets || "…"} wallets{c.appFee && BigInt(c.appFee.amount) > 0n ? ` · App fee ${bpsLabel(c.appFee.bps)} ${fmtUnits(c.appFee.amount, 18, 4)} STRK` : ""}</span>
                  <span className={clsx(c.state === "failed" ? "text-danger" : c.state === "done" ? "text-[#3ee08f]" : "text-mut")}>
                    {c.state === "done" ? `filled ${c.exact}/${c.wallets} exactly as quoted${c.under ? ` · ${c.under} under floor` : ""}` : c.state === "failed" ? c.note : c.state}
                    {c.tx && <> · <a href={voyager("tx", c.tx)} target="_blank" rel="noreferrer" className="underline">tx</a></>}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </>
      ) : (
        <>
          <div className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-black/20 p-1 text-xs font-semibold" role="tablist" aria-label="Buy or sell from every wallet">
            {(["buy", "sell"] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={importSide === k} onClick={() => setImportSide(k)} className={clsx("rounded-lg py-1.5 capitalize", importSide === k ? (k === "buy" ? "bg-[#3ee08f]/15 text-[#3ee08f]" : "bg-danger/15 text-danger") : "text-mut")}>{k}</button>
            ))}
          </div>
          <textarea className="input min-h-[80px] resize-y font-mono text-[11px]" aria-label="Imported wallets" value={keysText} onChange={(e) => setKeysText(e.target.value)} placeholder={"One wallet per line: address, private key[, STRK]\n(keys stay in this page's memory, never sent or saved)"} />
          <div className="mt-1.5 flex items-center gap-2 text-[11px] text-mut">
            <span>{imported.filter((w) => w.addr && w.key).length} wallets ready</span>
            {importSide === "buy" ? (
              <label className="ml-auto flex items-center gap-1">default <input className="input w-16 py-0.5 text-right font-mono text-xs" inputMode="decimal" value={importAmt} onChange={(e) => setImportAmt(e.target.value.replace(/[^\d.]/g, ""))} aria-label="STRK per wallet" /> STRK each</label>
            ) : (
              <span className="ml-auto flex gap-1" role="group" aria-label="Share of each wallet's tokens">
                {[25, 50, 75, 100].map((pc) => (
                  <button key={pc} type="button" aria-pressed={sellPct === pc} onClick={() => setSellPct(pc)} className={clsx("rounded-md border px-2 py-0.5 font-semibold", sellPct === pc ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] hover:text-fg")}>{pc === 100 ? "Max" : `${pc}%`}</button>
                ))}
              </span>
            )}
          </div>
          {summary}
          <button type="button" disabled={!token || running || !imported.some((w) => w.addr && w.key)} onClick={runImported} className={clsx("mt-2 w-full rounded-xl py-2.5 text-sm font-bold disabled:opacity-40", importSide === "buy" ? "bg-[#3ee08f] text-[#04210f]" : "bg-danger text-white")}>
            {running ? (importSide === "buy" ? "Buying…" : "Selling…") : importSide === "buy" ? "Buy from every wallet" : `Sell ${sellPct === 100 ? "everything" : `${sellPct}%`} from every wallet`}
          </button>
          <p className="mt-1 text-[10.5px] text-mut">One transaction per {SNIP9_PER_TX} wallets: each wallet signs its own trade here, the first wallet of each group sends the group and pays its gas.{via ? <> <span className="text-fg">{via}.</span></> : null}</p>
          {perWallet.length > 0 && (
            <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto text-[11px]">
              {perWallet.map((w, i) => <li key={i} className="flex justify-between gap-2"><span className="num">{shortAddr(w.addr)}</span><span className={w.state.startsWith("failed") ? "text-danger" : w.state === "done" ? "text-[#3ee08f]" : "text-mut"}>{w.state}{w.tx && <> · <a href={voyager("tx", w.tx)} target="_blank" rel="noreferrer" className="underline">tx</a></>}</span></li>)}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
