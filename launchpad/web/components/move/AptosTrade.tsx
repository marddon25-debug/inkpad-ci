"use client";
import { AptosRewards } from "./MoveRewards";
import { AptosCreatorFees } from "@/components/fees/AptosCreatorFees";
import { AptosBulkBuy } from "./AptosBulkBuy";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { AptosWalletAdapterProvider, useWallet } from "@aptos-labs/wallet-adapter-react";
import { AptosHubBridge } from "@/components/wallet/AptosHubBridge";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";
import { Network } from "@aptos-labs/ts-sdk";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { Spinner } from "./shared";
import {
  AptosUnconfirmedError, aptosAddress, aptosBuyBlocked, aptosBuyTerms, aptosCalls, aptosGraduatedIn, aptosMarket, aptosModulesOf, aptosQuoteBuy, aptosQuoteBuyFor,
  aptosAppFeeBps, aptosAppFeeEntry, aptosPlatformShareBps, aptosQuoteBuyApp, aptosQuoteSellApp,
  aptosQuoteSell, confirmAptosTx, explainAptosAbort, formatAmount, parseAmount, withSlippage,
  type AptosBuyQuote, type AptosBuyTerms, type AptosLaunchpadConfig, type AptosMarketView, type AptosSellQuote,
} from "@/lib/move/aptosLaunchpad";
import { realFundsNote, usdText, useMoveUsd } from "./useMoveUsd";
import { bpsPct, moveFeeSplit, type MoveFeeSplit } from "@/lib/move/feeDisclosure";
import { TradeSummary, type FeeExtra, type FeePart } from "@/components/TradeSummary";
import { aptosDropPending, aptosShowCommitted, aptosShowPending, useAptosLive } from "@/lib/client/aptosLive";
import { aptosPresimulate, type AptosPrep } from "@/lib/client/aptosPrep";
import { AptosOrders } from "./AptosOrders";
import { AptosWalletBundle } from "./AptosWalletBundle";
import { bpsOf, calibrated, curveQuoteBuy, curveQuoteSell, inferPremiumBps, type CurveCalibration, type CurveState } from "@/lib/move/curveQuote";
import type { AptosMarketState } from "@/lib/move/aptosLive";

const APTOS_NET: Record<string, Network> = { devnet: Network.DEVNET, testnet: Network.TESTNET, mainnet: Network.MAINNET };
const SLIPPAGE = [50, 100, 200, 500];
/** The gear's custom field stays within the panel's own presets (0.5% to 5%). */
const clampSlip = (b: number) => Math.min(SLIPPAGE[SLIPPAGE.length - 1], Math.max(SLIPPAGE[0], b));
/** APT kept back on "max" for gas: a buy that spends the whole balance cannot pay to be sent. */
const GAS_RESERVE_OCTAS = 2_000_000n; // 0.02 APT
/** Quotes and balances go stale while the page sits open; both are re-read on this cadence. */
const REFRESH_MS = 15_000;
/** A quote prepared when the pointer reached the button is signed as is for this long. */
const PREP_FRESH_MS = 3_000;
const indexerOf = (m: NonNullable<LaunchpadChain["move"]>) => m.indexerUrl ?? `https://api.${m.network}.aptoslabs.com/v1/graphql`;

/** The launchpad module this market belongs to (current or legacy) and its ABI, or null when the
 *  market names a module this chain does not configure (never trade it through another one). */
function configOf(cfg: LaunchpadChain, moveModule?: string): AptosLaunchpadConfig | null {
  const m = cfg.move!;
  const modules = aptosModulesOf(m);
  const mod = moveModule ? modules.find((x) => x.moduleAddress === aptosAddress(moveModule)) : modules[0];
  if (!mod) return null;
  return {
    rpcUrl: m.rpcUrl, moduleAddress: mod.moduleAddress, module: m.module, decimals: m.decimals, nativeDecimals: m.nativeDecimals, abi: mod.abi,
    // The current mainnet module takes the app fee inside the trade call; legacy modules never do.
    appFeeEntry: aptosAppFeeEntry(m, mod.abi, mod.moduleAddress === modules[0].moduleAddress),
  };
}

type BuyQuote = AptosBuyQuote & { premium?: bigint };

/** The market's fixed curve parameters (read once with the fee split) for the local quote. */
type CurveParams = { feeBps: bigint; virtualNative: bigint; curveOffset: bigint; view: AptosMarketView };
const big = (v: unknown) => { try { return BigInt(String(v ?? "0")); } catch { return 0n; } };

/** Pricing state for the local quote: the live market read when there is one (v_n = virtual_native
 *  + real_n, v_t = (virtual_token - curve_supply) + real_t on the curve), else the one-time view. */
function curveStateOf(p: CurveParams, live: AptosMarketState | null): CurveState {
  const graduated = live ? live.graduated : p.view.graduated;
  if (graduated) {
    const n = live ? live.poolNative : big(p.view.pool_native);
    const t = live ? live.poolTokens : big(p.view.pool_tokens);
    return { vN: n, vT: t, realN: n, realT: t, graduated: true };
  }
  const vN = live ? live.vN : big(p.view.v_n);
  const vT = live ? live.vT : big(p.view.v_t);
  return { vN, vT, realN: vN - p.virtualNative, realT: vT - p.curveOffset, graduated: false };
}
type Built = { side: "buy" | "sell"; raw: bigint; fresh: { buy?: BuyQuote; sell?: AptosSellQuote }; freshOut: bigint; freshMin: bigint; nativeIn: bigint | undefined; data: ReturnType<typeof aptosCalls.buy> };

async function balanceOf(rpcUrl: string, fn: string, typeArgs: string[], args: string[]): Promise<bigint | null> {
  try {
    const r = await fetch(`${rpcUrl.replace(/\/$/, "")}/view`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ function: fn, type_arguments: typeArgs, arguments: args }), signal: AbortSignal.timeout(8000),
    });
    const j = await r.json();
    return r.ok && Array.isArray(j) ? BigInt(String(j[0])) : null;
  } catch {
    return null; // unread is not zero: the page shows "-"
  }
}

function Inner({ cfg, lp, token, symbol, onDone }: { cfg: LaunchpadChain; lp: AptosLaunchpadConfig; token: string; symbol: string; onDone?: () => void }) {
  const m = cfg.move!;
  const v3 = lp.abi === "v3";
  const price = useMoveUsd(cfg);
  const { account, connected, connect, disconnect, wallets, notDetectedWallets, network, signAndSubmitTransaction } = useWallet();
  const toast = useToast();
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState("");
  const [quote, setQuote] = useState<{ key: string; buy?: BuyQuote; sell?: AptosSellQuote; error?: string } | null>(null);
  // v3: this wallet's launch-rule terms now (premium, allowlist, max buy), re-read with the quote.
  const [terms, setTerms] = useState<{ addr: string; value: AptosBuyTerms } | null>(null);
  const [bal, setBal] = useState<{ apt: bigint | null; token: bigint | null }>({ apt: null, token: null });
  const [tick, setTick] = useState(0);
  // A signed transaction whose outcome the network has not shown yet: nothing is re-signed until
  // the page knows what happened to it.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  // This market's on-chain fee split (the fee parts). A failed read shows "Unread", never a guessed rate.
  const [feeSplit, setFeeSplit] = useState<MoveFeeSplit | "unread" | null>(null);
  // The same one-time market read, kept for the local (network-free) quote.
  const [curve, setCurve] = useState<CurveParams | null>(null);
  // Per side: the last chain quote next to the local number for the same amount (chain / local
  // scales the local one), and the premium rate the last chain buy quote implied.
  const calRef = useRef<{ buy?: CurveCalibration; sell?: CurveCalibration; premiumBps: bigint }>({ premiumBps: 0n });
  // Live market (1 s, 2 s when quiet, 500 ms while an order is armed): other wallets' trades land on the chart as they happen.
  const [armed, setArmed] = useState(false);
  const live = useAptosLive(lp, token, { indexerUrl: indexerOf(m), fast: armed });
  const liveStateRef = useRef(live.state);
  liveStateRef.current = live.state;
  // Prepared when the pointer reaches Buy/Sell: a fresh quote, the exact call, and its simulation.
  const [prep, setPrep] = useState<{ key: string; built: Built; sim: AptosPrep | null; at: number } | null>(null);
  useEffect(() => {
    let live = true;
    aptosMarket(lp, token).then((mk) => {
      if (!live) return;
      setFeeSplit(moveFeeSplit(mk.fee_bps, mk.creator_share_bps));
      if (mk.virtual_native !== undefined && mk.virtual_token !== undefined && mk.curve_supply !== undefined) {
        setCurve({ feeBps: big(mk.fee_bps), virtualNative: big(mk.virtual_native), curveOffset: big(mk.virtual_token) - big(mk.curve_supply), view: mk });
      }
    }).catch(() => { if (live) setFeeSplit("unread"); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lp is rebuilt every render; its identity is module + RPC
  }, [lp.moduleAddress, lp.rpcUrl, token]);

  // Quotes and balances refresh on their own: a quote signed minutes later must be current.
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setTick((t) => t + 1); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const decimals = side === "buy" ? m.nativeDecimals : m.decimals;
  const raw = parseAmount(amt, decimals);
  const key = `${side}:${raw ?? ""}:${tick}`;
  const addr = account?.address ? String(account.address) : "";
  const walletNet = (network?.name ?? "").toLowerCase();
  // Fail CLOSED: a wallet that does not positively report our network is not trusted to sign
  // for it, because waitForTransaction below only polls the configured network.
  const wrongNetwork = connected && (walletNet === "" || walletNet !== m.network);

  useEffect(() => {
    if (!v3 || !addr) { setTerms(null); return; }
    let live = true;
    aptosBuyTerms(lp, token, addr).then((value) => { if (live) setTerms({ addr, value }); }).catch(() => { if (live) setTerms(null); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v3, addr, token, lp.moduleAddress, tick]);

  /** The chain's buy quote for THIS wallet: v3 prices the anti-snipe premium per buyer; a module
   *  with the app-fee entries prices `buy_app` (app fee inside nativeUsed) at the app's rate. */
  const appBps = aptosAppFeeBps(lp);
  const quoteBuyNow = (amount: bigint): Promise<BuyQuote> => (appBps > 0
    ? aptosQuoteBuyApp(lp, token, addr || "0x0", amount, appBps)
    : v3 && addr ? aptosQuoteBuyFor(lp, token, addr, amount) : aptosQuoteBuy(lp, token, amount));
  /** The premium rate for the local quote: this wallet's v3 terms when read, else what the last chain buy quote implied. */
  const premiumNow = () => (terms && terms.addr === addr ? terms.value.premiumBps : calRef.current.premiumBps);
  const quoteSellNow = (amount: bigint): Promise<AptosSellQuote> => (appBps > 0 ? aptosQuoteSellApp(lp, token, amount, appBps) : aptosQuoteSell(lp, token, amount));
  // The platform's live share of creator fees (modules with it; null otherwise).
  const [share, setShare] = useState<bigint | null>(null);
  useEffect(() => {
    if (!lp.appFeeEntry) return;
    let live = true;
    aptosPlatformShareBps(lp).then((v) => { if (live) setShare(v); }, () => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lp is rebuilt every render; its identity is module + RPC
  }, [lp.moduleAddress, lp.rpcUrl, lp.appFeeEntry]);

  useEffect(() => {
    if (!addr) { setBal({ apt: null, token: null }); return; }
    let live = true;
    void (async () => {
      const [apt, tok] = await Promise.all([
        balanceOf(m.rpcUrl, "0x1::coin::balance", ["0x1::aptos_coin::AptosCoin"], [addr]),
        balanceOf(m.rpcUrl, "0x1::primary_fungible_store::balance", ["0x1::fungible_asset::Metadata"], [addr, token]),
      ]);
      if (live) setBal({ apt, token: tok });
    })();
    return () => { live = false; };
  }, [addr, token, m.rpcUrl, tick]);

  // Quote from the chain's own quote function, debounced, and again every REFRESH_MS. A quote
  // belongs to the amount it priced; while a refresh is in flight the last one stays on screen.
  const amountKey = `${side}:${raw ?? ""}`;
  useEffect(() => {
    if (raw === null) { setQuote(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const q = side === "buy" ? { buy: await quoteBuyNow(raw) } : { sell: await quoteSellNow(raw) };
          if (!live) return;
          // Calibrate the local quote on this one (same amount; the live state as of now).
          if (curve) {
            try {
              const st = curveStateOf(curve, liveStateRef.current);
              const app = BigInt(appBps);
              if (q.buy) {
                const b = q.buy;
                // The premium's basis: the trade part of native_in (app fee max split off) after the fee.
                const graduates = b.nativeUsed < raw && !st.graduated;
                if (b.premium !== undefined && !graduates) calRef.current.premiumBps = inferPremiumBps(raw - bpsOf(raw, app) - b.fee, b.premium) ?? calRef.current.premiumBps;
                const l = curveQuoteBuy(st, curve.feeBps, raw, { premiumBps: premiumNow(), appFeeBps: app });
                calRef.current.buy = { chain: b.tokensOut, local: l.tokensOut };
              } else if (q.sell) {
                const l = curveQuoteSell(st, curve.feeBps, raw, { appFeeBps: app });
                calRef.current.sell = { chain: q.sell.nativeOut, local: l.out };
              }
            } catch { /* the local port could not price it; the chain quote stands */ }
          }
          setQuote({ key: amountKey, ...q });
        } catch (e) {
          if (live) setQuote({ key: amountKey, error: explainAptosAbort(e) });
        }
      })();
    }, 150);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, token]);

  const current = quote && quote.key === amountKey ? quote : null;
  const out = side === "buy" ? current?.buy?.tokensOut : current?.sell?.nativeOut;
  // Display only: the local port of the curve for THIS amount on the live market read, no network,
  // shown until the chain's quote for the same amount lands. Never the minimum.
  const localOut = useMemo(() => {
    if (raw === null || raw <= 0n || !curve) return undefined;
    try {
      const st = curveStateOf(curve, live.state);
      const app = BigInt(appBps);
      return side === "buy"
        ? calibrated(curveQuoteBuy(st, curve.feeBps, raw, { premiumBps: premiumNow(), appFeeBps: app }).tokensOut, calRef.current.buy)
        : calibrated(curveQuoteSell(st, curve.feeBps, raw, { appFeeBps: app }).out, calRef.current.sell);
    } catch {
      return undefined;
    }
    // quote / terms: a new chain quote or this wallet's terms move the calibration or the premium
  }, [raw, side, curve, live.state, appBps, quote, terms]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownOut = current ? (current.error ? undefined : out) : localOut;
  const minOut = out !== undefined ? withSlippage(out, slip) : undefined;
  const spend = side === "buy" ? current?.buy?.nativeUsed : raw ?? undefined;
  const held = side === "buy" ? bal.apt : bal.token;
  // A buy is charged its QUOTED spend (less than the typed amount when it sells out the curve).
  const need = side === "buy" ? (spend ?? raw) : raw;
  const short = held !== null && need !== null && need !== undefined && need > (side === "buy" ? held - GAS_RESERVE_OCTAS : held);
  // v3 launch rules for this wallet: the allowlist window or the max-buy cap stop the buy here
  // (the chain would abort it) and say why.
  const myTerms = terms && terms.addr === addr ? terms.value : null;
  const rulesBlock = side === "buy" ? aptosBuyBlocked(myTerms, current?.buy?.tokensOut, m.decimals, symbol) : null;

  async function onConnect(name: string) {
    setConnecting(name);
    try { await connect(name); } catch (e) { toast({ kind: "err", text: String((e as Error)?.message ?? e).slice(0, 120) }); } finally { setConnecting(""); }
  }

  function setPortion(pct: number) {
    if (held === null) return;
    const room = side === "buy" ? (held > GAS_RESERVE_OCTAS ? held - GAS_RESERVE_OCTAS : 0n) : held;
    const part = (room * BigInt(pct)) / 100n;
    setAmt(part > 0n ? formatAmount(part, decimals).replace(/,/g, "") : "");
  }

  /** A fresh quote and the exact call it prices (throws with a plain reason). */
  async function build(): Promise<Built> {
    if (raw === null || minOut === undefined) throw new Error("Enter an amount.");
    {
      // A FRESH quote right before signing: the bounds below come from the chain's state now, not
      // from whenever the amount was typed. If the output fell below the minimum on screen, the
      // price has moved past the slippage the user saw, so stop and show the new quote.
      if (side === "buy" && v3) {
        // The rules are re-read at click time too: a window may have opened or closed meanwhile.
        const now = await aptosBuyTerms(lp, token, addr);
        setTerms({ addr, value: now });
        const quoted = await quoteBuyNow(raw);
        const blockedNow = aptosBuyBlocked(now, quoted.tokensOut, m.decimals, symbol);
        if (blockedNow) throw new Error(blockedNow);
      }
      const fresh = side === "buy" ? { buy: await quoteBuyNow(raw) } : { sell: await quoteSellNow(raw) };
      const freshOut = side === "buy" ? fresh.buy!.tokensOut : fresh.sell!.nativeOut;
      setQuote({ key: amountKey, ...fresh });
      if (freshOut < minOut) throw new Error("The price moved since your quote. Review the new quote and try again.");
      const freshMin = withSlippage(freshOut, slip);
      // A buy sends the QUOTED spend as its maximum, never the typed budget. The contract treats
      // native_in as what it may spend, and a buy sized to sell the curve out would spend the
      // whole budget in the pool if someone else graduated the market first (reproduced by the
      // review: quoted 10 APT, spent 100). For an ordinary buy the two are the same number.
      const nativeIn = side === "buy" ? fresh.buy!.nativeUsed : undefined;
      if (side === "buy" && (nativeIn === undefined || nativeIn <= 0n || nativeIn > raw)) throw new Error("Get a fresh quote before buying.");
      if (freshMin <= 0n) throw new Error("That amount is too small to trade at this slippage setting.");
      // With the app-fee entries, native_in = the quoted total (app fee included) reproduces the
      // quote exactly, sell-out included, and the sell minimum is on what the seller receives.
      const feeBps = side === "buy" ? fresh.buy!.appFeeBps ?? 0 : fresh.sell!.appFeeBps ?? 0;
      const data = feeBps > 0
        ? (side === "buy" ? aptosCalls.buyApp(lp, token, nativeIn!, freshMin, feeBps) : aptosCalls.sellApp(lp, token, raw, freshMin, feeBps))
        : side === "buy" ? aptosCalls.buy(lp, token, nativeIn!, freshMin) : aptosCalls.sell(lp, token, raw, freshMin);
      return { side, raw, fresh, freshOut, freshMin, nativeIn, data };
    }
  }

  /** Pointer reached the button: quote and simulate now, so the click goes straight to the wallet. */
  async function prepare() {
    if (busy || unconfirmed || raw === null || !connected || wrongNetwork || minOut === undefined || minOut <= 0n || rulesBlock) return;
    if (prep && prep.key === amountKey && Date.now() - prep.at < PREP_FRESH_MS) return;
    try {
      const built = await build();
      const sim = addr ? await aptosPresimulate(m.network as "mainnet" | "testnet" | "devnet", addr, account?.publicKey, built.data) : null;
      setPrep({ key: amountKey, built, sim, at: Date.now() });
    } catch { /* the click re-quotes and reports */ }
  }

  async function submit() {
    if (busy || unconfirmed || raw === null || !connected || wrongNetwork || !APTOS_NET[m.network] || minOut === undefined || minOut <= 0n || rulesBlock) return;
    setBusy(true);
    let hash = "";
    try {
      const ready = prep && prep.key === amountKey && Date.now() - prep.at < PREP_FRESH_MS && prep.sim?.ok !== false ? prep : null;
      const { fresh, freshOut, nativeIn, data } = ready ? ready.built : await build();
      setPrep(null);
      const res = await signAndSubmitTransaction({ data, ...(ready?.sim?.ok ? { options: { maxGasAmount: ready.sim.maxGas } } : {}) });
      hash = res.hash;
      // On the chart at broadcast; replaced by the committed rows below, taken back on a revert.
      aptosShowPending(lp, token, side === "buy"
        ? { side, native: nativeIn!, tokens: freshOut, trader: addr, hash, graduated: !!live.state?.graduated }
        : { side, native: freshOut, tokens: raw, trader: addr, hash, graduated: !!live.state?.graduated });
      void fresh;
      // Resolves on SUBMIT, not confirmation: wait for the chain's verdict before saying it worked.
      const tx = await confirmAptosTx(m.rpcUrl, res.hash);
      aptosShowCommitted(lp, token, tx);
      toast({ kind: "ok", text: side === "sell" ? `Sold ${symbol}` : aptosGraduatedIn(lp, tx) ? `Bought ${symbol} · the market graduated` : `Bought ${symbol}` });
      setAmt("");
      setTimeout(() => onDone?.(), 1200);
    } catch (e) {
      if (hash && !(e instanceof AptosUnconfirmedError)) aptosDropPending(token, hash);
      if (e instanceof AptosUnconfirmedError) {
        // Sent, outcome unknown: clear the form so a second click cannot repeat it blindly.
        setUnconfirmed(e.hash);
        setAmt("");
      }
      toast({ kind: "err", text: explainAptosAbort(e) });
    } finally {
      setBusy(false);
      setTick((t) => t + 1); // fresh balances and quote after any attempt
    }
  }

  // The unconfirmed transaction is looked up again every refresh until the network answers.
  useEffect(() => {
    if (!unconfirmed) return;
    let live = true;
    confirmAptosTx(m.rpcUrl, unconfirmed, { timeoutMs: 10_000 }).then(
      () => { if (live) { setUnconfirmed(null); toast({ kind: "ok", text: "Your earlier transaction went through." }); onDone?.(); } },
      (e) => { if (live && !(e instanceof AptosUnconfirmedError)) { setUnconfirmed(null); toast({ kind: "err", text: `Your earlier transaction failed: ${explainAptosAbort(e)}` }); } },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unconfirmed, tick]);

  /** An order that fired: fresh quote at its slippage, the wallet signs, the chart shows it at broadcast. */
  async function executeOrder(oside: "buy" | "sell", amount: string, slipBps: number): Promise<void> {
    if (unconfirmed || wrongNetwork || !addr) throw new Error("The wallet is not ready to trade.");
    const amt = parseAmount(amount, oside === "buy" ? m.nativeDecimals : m.decimals);
    if (amt === null || amt <= 0n) throw new Error("Bad order amount.");
    let hash = "";
    try {
      if (oside === "buy") {
        const q = await quoteBuyNow(amt);
        const min = withSlippage(q.tokensOut, slipBps);
        if (min <= 0n) throw new Error("Too small to trade.");
        const data = q.appFeeBps ? aptosCalls.buyApp(lp, token, q.nativeUsed, min, q.appFeeBps) : aptosCalls.buy(lp, token, q.nativeUsed, min);
        hash = (await signAndSubmitTransaction({ data })).hash;
        aptosShowPending(lp, token, { side: "buy", native: q.nativeUsed, tokens: q.tokensOut, trader: addr, hash, graduated: !!live.state?.graduated });
      } else {
        const have = bal.token ?? 0n;
        const sell = amt > have ? have : amt; // a stop-loss sells what is held, at most the order's size
        if (sell <= 0n) throw new Error(`No ${symbol} to sell.`);
        const q = await quoteSellNow(sell);
        const min = withSlippage(q.nativeOut, slipBps);
        if (min <= 0n) throw new Error("Too small to trade.");
        const data = q.appFeeBps ? aptosCalls.sellApp(lp, token, sell, min, q.appFeeBps) : aptosCalls.sell(lp, token, sell, min);
        hash = (await signAndSubmitTransaction({ data })).hash;
        aptosShowPending(lp, token, { side: "sell", native: q.nativeOut, tokens: sell, trader: addr, hash, graduated: !!live.state?.graduated });
      }
      aptosShowCommitted(lp, token, await confirmAptosTx(m.rpcUrl, hash));
    } catch (e) {
      if (hash && !(e instanceof AptosUnconfirmedError)) aptosDropPending(token, hash);
      if (e instanceof AptosUnconfirmedError) setUnconfirmed(e.hash);
      throw new Error(explainAptosAbort(e));
    } finally {
      setTick((t) => t + 1);
    }
  }

  // Not connected: one button into the shared wallet sheet, filtered to Aptos wallets; the
  // AptosHubBridge in this provider then connects the adapter to the same wallet.
  if (!connected) return <NetworkConnectPrompt network="aptos" title="Connect an Aptos wallet" />;

  const unit = side === "buy" ? cfg.nativeSymbol : symbol;
  const locked = busy || !!unconfirmed;
  const txUrl = (h: string) => `${m.explorer}/txn/${h}${m.explorerSuffix ?? ""}`;
  // The summary's fee parts, from the same figures the quote and the transaction use: the market's
  // on-chain fee split (read from the market) and the app fee at the quote's rate.
  const outUnit = side === "buy" ? symbol : cfg.nativeSymbol;
  const outDecimals = side === "buy" ? m.decimals : m.nativeDecimals;
  const priced = side === "buy" ? current?.buy : current?.sell;
  const apt = (v: bigint) => `${formatAmount(v, m.nativeDecimals, 6)} ${cfg.nativeSymbol}`;
  const split = feeSplit === "unread" ? { platformBps: null, creatorBps: null } : feeSplit;
  const feeParts: FeePart[] | null = priced && split ? [
    { label: "Creator fee", bps: split.creatorBps },
    { label: "Platform fee", bps: split.platformBps },
    ...(priced.appFeeBps ? [{ label: "App fee", bps: priced.appFeeBps, amount: apt(priced.appFee ?? 0n) }] : []),
  ] : null;
  const premium = side === "buy" ? current?.buy?.premium ?? 0n : 0n;
  const feeExtras: FeeExtra[] = premium > 0n
    ? [{ label: myTerms ? `Anti-snipe premium (${bpsPct(Number(myTerms.premiumBps))}% now)` : "Anti-snipe premium", text: apt(premium) }]
    : [];
  const details = priced ? [
    { label: "On-chain fee", value: apt(priced.fee) },
    ...(lp.appFeeEntry ? [{ label: "Platform share of creator fee", value: share === null ? "up to 50%" : `${bpsPct(Number(share))}%` }] : []),
    ...(side === "buy" && spend !== undefined ? [{ label: "You pay", value: `${apt(spend)}${price ? ` ${usdText(Number(spend) / 10 ** m.nativeDecimals, price)}` : ""}` }] : []),
    ...(side === "sell" && out !== undefined && price ? [{ label: "Value", value: usdText(Number(out) / 10 ** m.nativeDecimals, price) }] : []),
  ] : [];
  const inputError = raw === null && amt !== "" ? `Enter a ${unit} amount like 1 or 0.5.` : null;
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between text-[11px] text-mut">
        <span className="truncate">{addr ? `${addr.slice(0, 8)}…${addr.slice(-4)}` : "connected"}</span>
        <button onClick={() => disconnect()} disabled={busy} className="text-acc hover:underline disabled:opacity-60">Disconnect</button>
      </div>
      {unconfirmed && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
          Your last transaction was sent, but the network has not confirmed it yet, so trading is paused here until it does.{" "}
          <a href={txUrl(unconfirmed)} target="_blank" rel="noreferrer" className="font-semibold underline">Check it on the explorer ↗</a>
        </p>
      )}
      {wrongNetwork ? (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
          {walletNet === ""
            ? <>Your wallet didn&apos;t report its network. Set it to <b>Aptos {m.network}</b> (and reconnect) to trade.</>
            : <>Your wallet is on <b>{walletNet}</b>. Switch it to <b>Aptos {m.network}</b> to trade.</>}
        </p>
      ) : (
        <>
          <div className="flex rounded-xl border border-white/[0.06] bg-black/20 p-1">
            {(["buy", "sell"] as const).map((s) => (
              <button key={s} onClick={() => { setSide(s); setAmt(""); }} aria-pressed={side === s} disabled={locked}
                className={clsx("flex-1 rounded-lg py-1.5 text-sm font-bold capitalize transition disabled:opacity-60", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut hover:text-fg")}>
                {s}
              </button>
            ))}
          </div>
          <label className="block">
            <span className="flex items-center justify-between">
              <span className="label">{side === "buy" ? `You pay (${cfg.nativeSymbol})` : `You sell (${symbol})`}</span>
              <span className="text-[11px] text-mut">{held === null ? "balance -" : `${formatAmount(held, decimals, 4)} ${unit}`}</span>
            </span>
            <input className="input mt-1" inputMode="decimal" autoComplete="off" maxLength={40} disabled={locked} value={amt} onChange={(e) => setAmt(e.target.value.trim())} placeholder="0.0" aria-invalid={amt !== "" && raw === null} />
          </label>
          <div className="grid grid-cols-4 gap-1">
            {[25, 50, 75, 100].map((p) => (
              <button key={p} onClick={() => setPortion(p)} disabled={held === null || locked} className="rounded-md border border-white/10 py-1 text-[11px] text-mut transition hover:text-fg disabled:opacity-40">{p === 100 ? "Max" : `${p}%`}</button>
            ))}
          </div>
          <TradeSummary
            receive={shownOut !== undefined ? `${formatAmount(shownOut, outDecimals, 6)} ${outUnit}` : null}
            loading={raw !== null && !current && shownOut === undefined}
            fees={feeParts}
            extras={feeExtras}
            minReceived={minOut !== undefined ? `${formatAmount(minOut, outDecimals, 6)} ${outUnit}` : null}
            details={details}
            slippage={{ bps: slip, presets: SLIPPAGE, onChange: (b) => { if (!locked) setSlip(clampSlip(b)); } }}
            error={current?.error ?? inputError}
          >
            {side === "buy" && spend !== undefined && raw !== null && spend < raw && (
              <p className="text-[11px] text-acc">Sells out the curve: only {apt(spend)} is charged, and the market graduates.</p>
            )}
          </TradeSummary>
          {short && <p className="text-[11px] text-warn">{side === "buy" ? "Not enough APT for that amount plus gas." : `You hold less ${symbol} than that.`}</p>}
          {rulesBlock && <p className="text-[11px] text-warn">{rulesBlock}</p>}
          {side === "buy" && !rulesBlock && myTerms && !myTerms.unlimited && <p className="text-[11px] text-mut">Launch window: one transaction may buy at most {formatAmount(myTerms.maxBuyTokens, m.decimals, 2)} {symbol}.</p>}
          {realFundsNote(cfg) && <p className="text-[11px] text-mut">{realFundsNote(cfg)}</p>}
          {out !== undefined && minOut !== undefined && minOut <= 0n && <p className="text-[11px] text-warn">That amount is too small to trade at this slippage setting.</p>}
          {prep?.key === amountKey && prep.sim && !prep.sim.ok && <p className="text-[11px] text-warn">Simulation: {explainAptosAbort(new Error(prep.sim.error))}</p>}
          <button onClick={submit} onPointerEnter={() => void prepare()} onFocus={() => void prepare()} disabled={locked || raw === null || minOut === undefined || minOut <= 0n || short || !!rulesBlock}
            className={clsx("flex w-full items-center justify-center gap-2", side === "buy" ? "btn-primary" : "btn-danger")}>
            {busy && <Spinner />}
            {busy ? "Confirming…" : side === "buy" ? `Buy ${symbol}` : `Sell ${symbol}`}
          </button>
          {live.readMs > 0 && <p className="text-right text-[10px] text-mut">live · market read {live.readMs} ms</p>}
          <AptosOrders maker={addr} chain={cfg.key} token={aptosAddress(token)} symbol={symbol} spot={live.spot} decimals={m.decimals} setArmed={setArmed} execute={executeOrder} />
        </>
      )}
    </div>
  );
}

export function AptosTrade(props: { cfg: LaunchpadChain; token: string; symbol: string; onDone?: () => void; moveModule?: string }) {
  const net = APTOS_NET[props.cfg.move!.network];
  // Stable per chain + module: children key their reads on it (a new object every render re-ran them every render).
  const lp = useMemo(() => (net && props.cfg.move?.moduleAddress ? configOf(props.cfg, props.moveModule) : null), [props.cfg.key, props.moveModule]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!net || !props.cfg.move?.moduleAddress) return <p className="text-sm text-warn">This Aptos launchpad is not configured for trading.</p>;
  if (!lp) return <p className="text-sm text-warn">This market belongs to a launchpad module this page does not serve, so it cannot be traded here.</p>;
  // NO optInWallets: the adapter treats it as an allowlist over DETECTED wallets too, which hid
  // installed Phantom/Pontem/Martian. Default = every detected wallet renders.
  return (
    <AptosWalletAdapterProvider autoConnect dappConfig={{ network: net }}>
      <AptosHubBridge />
      <Inner cfg={props.cfg} lp={lp} token={props.token} symbol={props.symbol} onDone={props.onDone} />
      <AptosBulkBuy cfg={props.cfg} lp={lp} token={props.token} symbol={props.symbol} onDone={props.onDone} />
      <AptosWalletBundle cfg={props.cfg} lp={lp} token={props.token} symbol={props.symbol} />
      <AptosRewards cfg={props.cfg} lp={lp} token={props.token} />
      <AptosCreatorFees cfg={props.cfg} lp={lp} token={props.token} symbol={props.symbol} />
    </AptosWalletAdapterProvider>
  );
}
