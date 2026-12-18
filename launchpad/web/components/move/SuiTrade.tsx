"use client";
import { SuiRewards } from "./MoveRewards";
import { SuiCreatorFees } from "@/components/fees/SuiCreatorFees";
import { SuiBulkBuy } from "./SuiBulkBuy";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  SuiClientProvider, WalletProvider, useConnectWallet, useCurrentAccount, useCurrentWallet, useDisconnectWallet,
  useSignTransaction, useSuiClientContext, useWallets,
} from "@mysten/dapp-kit";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { Spinner } from "./shared";
import {
  SUI_GAS_RESERVE, assertSignedMatches, buildBuyTx, buildSellTx, executeSuiTx, explainSuiError, formatSuiAmount,
  parseSuiAmount, plainSuiAmount, prepareSuiTx, quoteBuy, quoteSell, quotedSpend, suiAppFeeBps, suiBalances, suiBuyBounds,
  suiGraduatedIn, suiLaunchpadConfig, suiPlatformShareBps, suiSellMin, suiTradeContext, waitForGasCoin, withSlippage,
  type SuiBuyQuote, type SuiExecuted, type SuiLaunchpadConfig, type SuiSellQuote, type SuiTradeContext,
} from "@/lib/move/suiLaunchpad";
import { bpsPct, moveFeeSplit } from "@/lib/move/feeDisclosure";
import { SuiHubBridge } from "@/components/wallet/SuiHubBridge";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";
import { TradeSummary, type FeeExtra, type FeePart } from "@/components/TradeSummary";
import { dropOptimisticTx, kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";
import { freshPrepared, suiOptimisticRow, type Prepared } from "@/lib/sui/fastTrade";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { calibrated, curveQuoteBuy, curveQuoteSell, inferPremiumBps, type CurveCalibration, type CurveState } from "@/lib/move/curveQuote";

const SLIPPAGE = [50, 100, 200, 500];
/** The gear's custom field stays within the panel's own presets (0.5% to 5%). */
const clampSlip = (b: number) => Math.min(SLIPPAGE[SLIPPAGE.length - 1], Math.max(SLIPPAGE[0], b));
// Popular Sui wallets to offer an install link for when they are not detected in this browser.
export const SUI_WALLET_INSTALLS = [
  { name: "Slush", url: "https://slush.app" },
  { name: "Phantom", url: "https://phantom.app/download" },
  { name: "Suiet", url: "https://suiet.app" },
  { name: "Backpack", url: "https://backpack.app" },
  { name: "Nightly", url: "https://nightly.app" },
];

/** The dapp-kit providers for one Sui network. The wallet adapter still speaks JSON-RPC (served by
 *  `rpcUrl`), but nothing here uses it: every read, build and execution goes through GraphQL in
 *  lib/move/suiLaunchpad.ts, and the wallet only ever receives a fully built transaction to sign. */
export function SuiWalletProviders({ lp, children }: { lp: SuiLaunchpadConfig; children: React.ReactNode }) {
  const networks = useMemo(() => ({ [lp.network]: { url: lp.rpcUrl, network: lp.network } }), [lp.network, lp.rpcUrl]);
  return (
    <SuiClientProvider key={lp.network} networks={networks} defaultNetwork={lp.network}>
      <WalletProvider autoConnect theme={null}>
        {/* Follows the shared wallet sheet (and tells it about connects made here). */}
        <SuiHubBridge />
        {children}
      </WalletProvider>
    </SuiClientProvider>
  );
}

/** Not connected on this page: one button into the shared wallet sheet, filtered to Sui wallets.
 *  The sheet connects the same Wallet Standard wallet, and SuiHubBridge (inside this provider)
 *  connects dapp-kit to it silently, so every signing hook below sees the account. */
export function SuiConnectList({ title }: { title: string }) {
  return <NetworkConnectPrompt network="sui" title={title} />;
}

/** Wallet state every signing path re-checks after each await: a wallet, account or network change
 *  while a read or a wallet prompt is open cancels the action instead of signing for someone else. */
export function useSuiSigner(lp: SuiLaunchpadConfig) {
  const account = useCurrentAccount();
  const { currentWallet } = useCurrentWallet();
  const { network } = useSuiClientContext();
  const { mutateAsync: signTransaction } = useSignTransaction();
  const suiChain = `sui:${lp.network}` as `${string}:${string}`;
  const latest = useRef({ account, wallet: currentWallet, network, generation: 0 });
  useEffect(() => {
    latest.current = { account, wallet: currentWallet, network, generation: latest.current.generation + 1 };
    const off = currentWallet?.features["standard:events"]?.on("change", () => { latest.current.generation++; });
    return () => { latest.current.generation++; off?.(); };
  }, [account, currentWallet, network]);
  // The wallet must offer this network for the account, and the adapter must be on it, or signing
  // fails ("invalid chain") or, worse, signs for another network.
  const wrongNetwork = !!account && (!account.chains.includes(suiChain) || network !== lp.network);
  return { account, currentWallet, suiChain, wrongNetwork, latest, signTransaction };
}

export type SuiSigner = ReturnType<typeof useSuiSigner>;

/** Freeze who signs; `check()` throws if anything about the wallet moved since. */
export function captureSigner(s: SuiSigner) {
  const snap = s.latest.current;
  if (!snap.account || !snap.wallet) throw new Error("Connect a Sui wallet first.");
  if (s.wrongNetwork) throw new Error("Switch your wallet to this Sui network first.");
  const account = snap.account;
  const wallet = snap.wallet;
  const generation = snap.generation;
  const check = () => {
    const now = s.latest.current;
    if (now.generation !== generation || now.account?.address !== account.address || now.wallet !== wallet) {
      throw new Error("Your Sui wallet or account changed. Nothing was sent; review and try again.");
    }
  };
  return { account, check };
}

/** Sign a prepared transaction with the captured account for `sui:<network>` explicitly, verify the
 *  wallet signed OUR transaction for THAT account, then execute it; an on-chain abort throws.
 *  `onExecuted` sees successful effects before the wait for the index (see executeSuiTx). */
export async function signAndExecute(lp: SuiLaunchpadConfig, s: SuiSigner, who: ReturnType<typeof captureSigner>, prepared: { bytes: Uint8Array; json: string }, onExecuted?: (done: SuiExecuted) => void) {
  who.check();
  const signed = await s.signTransaction({ transaction: prepared.json, account: who.account, chain: s.suiChain });
  who.check();
  assertSignedMatches(prepared.bytes, signed.bytes, who.account.address);
  return executeSuiTx(lp, signed.bytes, signed.signature, undefined, undefined, onExecuted);
}

/** The pricing state the local quote needs, from the market the panel already reads. */
function curveStateOf(ctx: SuiTradeContext): CurveState {
  const m = ctx.market;
  return { vN: m.vN, vT: m.vT, realN: m.realN, realT: m.realT, graduated: m.graduated, sellCap: m.circulating };
}

function Inner({ cfg, lp, market, coinType, symbol, onDone }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig; market: string; coinType: string; symbol: string; onDone?: () => void }) {
  const signer = useSuiSigner(lp);
  const { account, wrongNetwork } = signer;
  const { mutate: disconnect } = useDisconnectWallet();
  const toast = useToast();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(false);
  const [ctx, setCtx] = useState<{ value?: SuiTradeContext; error?: string } | null>(null);
  const [quote, setQuote] = useState<{ key: string; buy?: SuiBuyQuote; sell?: SuiSellQuote; error?: string } | null>(null);
  const [bal, setBal] = useState<{ sui: bigint | null; token: bigint | null }>({ sui: null, token: null });
  const [tick, setTick] = useState(0);
  // The platform's share of this market's creator fees (packages with the share; null otherwise).
  const [share, setShare] = useState<bigint | null>(null);
  const busyRef = useRef(false);
  // The transaction prepared when the pointer reached the button (see warm()): the click signs at once.
  const preparedRef = useRef<Prepared<{ prepared: Awaited<ReturnType<typeof prepareSuiTx>>; payment: bigint; who: string }> | null>(null);
  const warmingRef = useRef("");
  // Preset chips quote at once; typing waits 150 ms (the local quote below shows meanwhile).
  const instantRef = useRef(false);
  // Per side: the last chain quote next to the local port's number for the same amount and state
  // (chain / local scales the local number, so a fee the port misses is carried), and the anti-snipe
  // premium rate the last chain buy quote implies (decays slowly; re-read with every chain quote).
  const calRef = useRef<{ buy?: CurveCalibration; sell?: CurveCalibration; premiumBps: bigint }>({ premiumBps: 0n });

  const decimals = side === "buy" ? lp.nativeDecimals : lp.decimals;
  const raw = parseSuiAmount(amt, decimals);
  const key = `${market}:${side}:${raw ?? ""}:${tick}:${account?.address ?? ""}`;
  const addr = account?.address ?? "";

  // The market (the only shared object a trade touches) and the coin's registered currency, re-read
  // after every trade and every 20s: quotes are priced from these references (the transaction itself
  // re-reads them at click time). While a trade is being signed the figures on screen stay those of
  // the transaction in the wallet, and a failed refresh keeps the last good read on screen.
  useEffect(() => {
    let live = true;
    const read = () => {
      if (busyRef.current) return;
      suiTradeContext(lp, market, coinType).then(
        (value) => { if (live && !busyRef.current) setCtx({ value }); },
        (e) => { if (live) setCtx((prev) => (prev?.value ? { value: prev.value, error: explainSuiError(e) } : { error: explainSuiError(e) })); },
      );
    };
    read();
    const timer = visibleInterval(read, 20_000);
    return () => { live = false; clearInterval(timer); };
  }, [lp, market, coinType, tick]);

  useEffect(() => {
    if (!addr) { setBal({ sui: null, token: null }); return; }
    let live = true;
    suiBalances(lp, addr, coinType).then((b) => { if (live) setBal(b); }, () => { if (live) setBal({ sui: null, token: null }); }); // unread is not zero: "-"
    return () => { live = false; };
  }, [lp, addr, coinType, tick]);

  // The chain's own quote_buy / quote_sell, simulated, debounced. A quote belongs to the amount it priced.
  const context = ctx?.value;
  useEffect(() => {
    if (!context || !lp.appFeeEntry) { setShare(null); return; }
    let live = true;
    suiPlatformShareBps(lp, context).then((v) => { if (live) setShare(v); }, () => { if (live) setShare(null); });
    return () => { live = false; };
  }, [lp, context]);
  useEffect(() => {
    if (raw === null || !context) { setQuote(null); return; }
    let live = true;
    const wait = instantRef.current ? 0 : 150;
    instantRef.current = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const q = side === "buy" ? { buy: await quoteBuy(lp, context, raw, undefined, addr || undefined) } : { sell: await quoteSell(lp, context, raw) };
          if (!live) return;
          // Calibrate the local quote on this one (same amount, the state this context read).
          try {
            const st = curveStateOf(context);
            if (q.buy) {
              const b = q.buy;
              // The premium's basis: the trade payment (payment - app fee, no refund off the curve's end) after the fee.
              const basis = b.payment - (b.appFee ?? 0n) - b.fee;
              if (!b.graduates) calRef.current.premiumBps = inferPremiumBps(basis, b.premium ?? 0n) ?? calRef.current.premiumBps;
              const l = curveQuoteBuy(st, context.market.feeBps, raw, { premiumBps: calRef.current.premiumBps, appFeeBps: BigInt(b.appFeeBps ?? 0) });
              calRef.current.buy = { chain: b.tokensOut, local: l.tokensOut };
            } else if (q.sell) {
              const l = curveQuoteSell(st, context.market.feeBps, raw, { appFeeBps: BigInt(q.sell.appFeeBps ?? 0) });
              calRef.current.sell = { chain: q.sell.suiOut, local: l.out };
            }
          } catch { /* the local port could not price it; the chain quote stands */ }
          setQuote({ key, ...q });
        } catch (e) {
          if (live) setQuote({ key, error: explainSuiError(e) });
        }
      })();
    }, wait);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, context]);

  const current = quote && quote.key === key ? quote : null;
  const out = side === "buy" ? current?.buy?.tokensOut : current?.sell?.suiOut;
  // Display only: the local port of the curve for THIS amount, priced on the last market read with
  // no network, shown until the chain's quote for the same amount lands. Never the minimum.
  const appBps = BigInt(suiAppFeeBps(lp));
  const localOut = useMemo(() => {
    if (raw === null || raw <= 0n || !context) return undefined;
    try {
      const st = curveStateOf(context);
      const cal = calRef.current;
      return side === "buy"
        ? calibrated(curveQuoteBuy(st, context.market.feeBps, raw, { premiumBps: cal.premiumBps, appFeeBps: appBps }).tokensOut, cal.buy)
        : calibrated(curveQuoteSell(st, context.market.feeBps, raw, { appFeeBps: appBps }).out, cal.sell);
    } catch {
      return undefined;
    }
    // quote: a new chain quote moves the calibration
  }, [raw, side, context, appBps, quote]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownOut = current ? (current.error ? undefined : out) : localOut;
  // The minimum comes from the chain's quote and the chosen slippage, and is never 0.
  const minOut = out !== undefined ? withSlippage(out, slip) : undefined;
  const spend = side === "buy" && current?.buy ? quotedSpend(current.buy) : undefined;
  // What a buy may spend (max_sui_in): the payment, or the quoted spend plus slippage when it completes the curve.
  const maxSpend = side === "buy" && current?.buy && minOut !== undefined && minOut > 0n ? suiBuyBounds(current.buy, slip).maxSuiIn : undefined;
  const held = side === "buy" ? bal.sui : bal.token;
  // A buy splits the whole payment from gas (the unspent part comes back) and needs room for gas.
  const room = held === null ? null : side === "buy" ? (held > SUI_GAS_RESERVE ? held - SUI_GAS_RESERVE : 0n) : held;
  const short = room !== null && raw !== null && raw > room;
  const tooSmall = out !== undefined && (out === 0n || (minOut !== undefined && minOut <= 0n));
  const graduates = side === "buy" && current?.buy?.graduates === true;

  function setPortion(pct: number) {
    if (room === null) return;
    instantRef.current = true;
    setAmt(plainSuiAmount((room * BigInt(pct)) / 100n, decimals));
  }

  const prepKey = `${key}:${slip}`;
  /** Fresh market read + build + gas/dry-run for the current quote: the slow half of a trade. */
  async function build(who: ReturnType<typeof captureSigner>) {
    if (raw === null || !current || current.error) throw new Error("Get a fresh quote first.");
    {
      // Fresh object references (and the registered currency) for the transaction itself.
      const fresh = await suiTradeContext(lp, market, coinType);
      who.check();
      const marketRef = { objectId: fresh.market.id, initialSharedVersion: fresh.market.initialSharedVersion };
      let tx;
      let payment = 0n;
      if (side === "buy") {
        const q = current.buy!;
        if (q.payment !== raw) throw new Error("Get a fresh quote before buying.");
        // min_out from the chain's quote and the slippage; max_sui_in = the QUOTED spend (plus the
        // slippage when this buy completes the curve), never the typed budget: if someone else
        // graduates the market first, the chain refuses (EMaxSuiIn) instead of spending it in the pool.
        const bounds = suiBuyBounds(q, slip);
        payment = bounds.payment;
        const burn = (q.graduates || fresh.market.burnPending > 0n) ? fresh.currency : null;
        // The app fee (when the package takes it in the call) at the rate the quote priced.
        tx = buildBuyTx(lp, { coinType: fresh.market.coinType, sender: who.account.address, market: marketRef, payment, minTokensOut: bounds.minTokensOut, maxSuiIn: bounds.maxSuiIn, burnRemainder: burn, appFeeBps: q.appFeeBps ?? 0 });
      } else {
        tx = await buildSellTx(lp, { coinType: fresh.market.coinType, sender: who.account.address, market: marketRef, amount: raw, minSuiOut: suiSellMin(current.sell!, slip), appFeeBps: current.sell!.appFeeBps ?? 0 });
      }
      who.check();
      // Gas from the account's SUI coins, simulated at the current state: a trade the chain would
      // refuse (price past the slippage limit, not enough SUI) stops here, before the wallet opens.
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: payment });
      return { prepared, payment, who: who.account.address };
    }
  }

  /** Pointer reached Buy/Sell: prepare the transaction now (fresh read, build, dry run), silently. */
  function warm() {
    if (busyRef.current || raw === null || !current || current.error || minOut === undefined || minOut <= 0n || short) return;
    if (freshPrepared(preparedRef.current, prepKey) || warmingRef.current === prepKey) return;
    let who;
    try { who = captureSigner(signer); } catch { return; }
    const k = prepKey;
    warmingRef.current = k;
    build(who).then((value) => { preparedRef.current = { key: k, at: Date.now(), value }; }, () => undefined).finally(() => { if (warmingRef.current === k) warmingRef.current = ""; });
  }

  async function submit() {
    if (busyRef.current || raw === null || !context || !current || current.error || minOut === undefined || minOut <= 0n) return;
    busyRef.current = true;
    setBusy(true);
    const token = market;
    let posted = "";
    try {
      const who = captureSigner(signer);
      const ready = freshPrepared(preparedRef.current, prepKey);
      const { prepared } = ready && ready.who === who.account.address ? ready : await build(who);
      preparedRef.current = null;
      const q = current;
      // The chart and tape move the moment the effects are in (the index lags 1-5 s behind).
      const executed = await signAndExecute(lp, signer, who, prepared, (done) => {
        const row = suiOptimisticRow(context.market, side === "buy"
          ? { side, suiIn: q.buy!.suiIn, fee: q.buy!.fee, appFee: q.buy!.appFee, premium: q.buy!.premium, tokens: q.buy!.tokensOut }
          : { side, fee: q.sell!.fee, appFee: q.sell!.appFee, tokens: q.sell!.amount, suiOut: q.sell!.suiOut }, lp.decimals, lp.nativeDecimals, who.account.address, done.digest);
        if (row) { posted = done.digest; postOptimisticTrades(token, [row]); }
        kickTrades();
      });
      toast({ kind: "ok", text: side === "sell" ? `Sold ${symbol}` : suiGraduatedIn(lp, executed) ? `Bought ${symbol} · the market graduated` : `Bought ${symbol}` });
      setAmt("");
      // The next trade is built from coin listings: wait until they show this one's gas coin.
      setSettling(true);
      await waitForGasCoin(lp, who.account.address, executed).catch(() => undefined);
      kickTrades();
      setTimeout(() => onDone?.(), 300);
    } catch (e) {
      if (posted) dropOptimisticTx(token, posted);
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      busyRef.current = false;
      setBusy(false);
      setSettling(false);
      setTick((t) => t + 1); // fresh market, balances and quote after any attempt
    }
  }

  if (!account) return <SuiConnectList title="Connect a Sui wallet" />;

  const unit = side === "buy" ? cfg.nativeSymbol : symbol;
  // The summary's fee parts, from the same figures the quote and the transaction use: the market's
  // on-chain fee (platform + creator, read with the context) and the app fee at the quote's rate.
  const outUnit = side === "buy" ? symbol : cfg.nativeSymbol;
  const outDecimals = side === "buy" ? lp.decimals : lp.nativeDecimals;
  const priced = side === "buy" ? current?.buy : current?.sell;
  const split = context ? moveFeeSplit(context.market.feeBps, context.market.creatorShareBps) : null;
  const sui = (v: bigint) => `${formatSuiAmount(v, lp.nativeDecimals, 6)} ${cfg.nativeSymbol}`;
  const feeParts: FeePart[] | null = priced && split ? [
    { label: "Creator fee", bps: split.creatorBps },
    { label: "Platform fee", bps: split.platformBps },
    ...(priced.appFeeBps ? [{ label: "App fee", bps: priced.appFeeBps, amount: sui(priced.appFee ?? 0n) }] : []),
  ] : null;
  const premium = side === "buy" ? current?.buy?.premium ?? 0n : 0n;
  const feeExtras: FeeExtra[] = premium > 0n ? [{ label: "Anti-snipe premium", text: sui(premium) }] : [];
  const details = priced ? [
    { label: "On-chain fee", value: sui(priced.fee) },
    ...(lp.appFeeEntry ? [{ label: "Platform share of creator fee", value: share === null ? "up to 50%" : `${bpsPct(Number(share))}%` }] : []),
    ...(side === "buy" && maxSpend !== undefined ? [{ label: "Spends at most", value: sui(maxSpend) }] : []),
  ] : [];
  const inputError = raw === null && amt !== "" ? `Enter a ${unit} amount like 1 or 0.5.` : null;
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between text-[11px] text-mut">
        <span className="truncate">{`${account.address.slice(0, 8)}…${account.address.slice(-4)}`}</span>
        <button type="button" onClick={() => disconnect()} className="text-acc hover:underline">Disconnect</button>
      </div>
      {wrongNetwork ? (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
          Your wallet doesn&apos;t have <b>Sui {lp.network}</b> enabled for this account. Switch it to {lp.network} in the wallet&apos;s network settings (and reconnect) to trade.
        </p>
      ) : ctx?.error && !context ? (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">{ctx.error}</p>
      ) : (
        <>
          <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
            {(["buy", "sell"] as const).map((s) => (
              <button key={s} type="button" disabled={busy} onClick={() => { setSide(s); setAmt(""); }} aria-pressed={side === s}
                className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>
                {s}
              </button>
            ))}
          </div>
          <label className="block">
            <span className="flex items-center justify-between">
              <span className="label">{side === "buy" ? `You pay (${cfg.nativeSymbol})` : `You sell (${symbol})`}</span>
              <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatSuiAmount(held, decimals, 4)} ${unit}`}</span>
            </span>
            <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={40} disabled={busy} value={amt}
              onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
          </label>
          <div className="grid grid-cols-4 gap-1">
            {[25, 50, 75, 100].map((p) => (
              <button key={p} type="button" onClick={() => setPortion(p)} disabled={held === null || busy} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
            ))}
          </div>
          <TradeSummary
            receive={shownOut !== undefined ? `${formatSuiAmount(shownOut, outDecimals, 6)} ${outUnit}` : null}
            loading={raw !== null && !current && shownOut === undefined}
            fees={feeParts}
            extras={feeExtras}
            minReceived={minOut !== undefined ? `${formatSuiAmount(minOut, outDecimals, 6)} ${outUnit}` : null}
            details={details}
            // Locked while signing: the figures stay those of the transaction in the wallet.
            slippage={{ bps: slip, presets: SLIPPAGE, onChange: (b) => { if (!busy) setSlip(clampSlip(b)); } }}
            error={current?.error ?? inputError}
          >
            {graduates && spend !== undefined && raw !== null && (
              <p className="text-[11px] text-acc">Sells out the curve: spends {sui(spend)}{spend < raw ? ", the rest is refunded" : ""}, and the market graduates.</p>
            )}
            {tooSmall && <p className="text-[11px] text-warn">That amount is too small to trade at this slippage setting.</p>}
          </TradeSummary>
          {ctx?.error && context && !busy && <p className="text-[11px] text-mut">Couldn&apos;t refresh the market ({ctx.error}); showing the last read.</p>}
          {short && <p className="text-[11px] text-warn">{side === "buy" ? `Not enough ${cfg.nativeSymbol} for that amount plus gas.` : `You hold less ${symbol} than that.`}</p>}
          <button type="button" onClick={submit} onPointerEnter={warm} onFocus={warm} onTouchStart={warm} disabled={busy || raw === null || !current || !!current.error || minOut === undefined || minOut <= 0n || short}
            className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
            {busy && <Spinner />}
            {settling ? "Updating balances…" : busy ? "Confirm in your wallet…" : side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`}
          </button>
        </>
      )}
    </div>
  );
}

export function SuiTrade(props: { cfg: LaunchpadChain; market: string; coinType: string; symbol: string; onDone?: () => void }) {
  const lp = useMemo(() => suiLaunchpadConfig(props.cfg.move), [props.cfg.move]);
  if (!lp || !props.market || !props.coinType) return <p className="text-sm text-warn">This Sui market is not configured for trading.</p>;
  return (
    <SuiWalletProviders lp={lp}>
      <Inner cfg={props.cfg} lp={lp} market={props.market} coinType={props.coinType} symbol={props.symbol} onDone={props.onDone} />
      <SuiBulkBuy cfg={props.cfg} lp={lp} market={props.market} coinType={props.coinType} symbol={props.symbol} onDone={props.onDone} />
      <SuiRewards cfg={props.cfg} lp={lp} market={props.market} coinType={props.coinType} />
      <SuiCreatorFees cfg={props.cfg} lp={lp} market={props.market} coinType={props.coinType} symbol={props.symbol} />
    </SuiWalletProviders>
  );
}
