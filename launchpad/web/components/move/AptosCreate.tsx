"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AptosWalletAdapterProvider, useWallet } from "@aptos-labs/wallet-adapter-react";
import { AptosHubBridge } from "@/components/wallet/AptosHubBridge";
import { NetworkConnectPrompt } from "@/components/wallet/WalletButton";
import { Network } from "@aptos-labs/ts-sdk";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { Spinner } from "./shared";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import {
  APTOS_CUSTOM_MIN_VIRTUAL_NATIVE, AptosUnconfirmedError, aptosCalls, aptosConfig, aptosLaunchOptionsProblem, aptosLaunchPlan,
  aptosAppFeeBps, aptosAppFeeEntry, aptosPlatformShareBps,
  aptosLaunchedToken, aptosValidCustomVirtualNative, confirmAptosTx, explainAptosAbort, formatAmount,
  parseAmount, validateAptosLaunch, type AptosCommitted, type AptosLaunchConfigView, type AptosLaunchPlan, type AptosLaunchpadConfig,
} from "@/lib/move/aptosLaunchpad";
import { parseAddressList, parseMinutesSecs, parsePercentBps } from "@/lib/move/launchForm";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { initialProgress, planBundle, runBundleChunks, supplyShares, withSlippage, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import {
  APTOS_TOTAL_SUPPLY, aptosBulkQuote, aptosBundleBuyCall, aptosBundleGasLimit, aptosBundleReceived, aptosFreshMarket, aptosReplayBuys,
} from "@/lib/move/aptosBundle";
import { APTOS_SECRET_LABEL, aptosBurner, isAptosFullAddress, useAptosBundleCapacity } from "./AptosBulkBuy";
import { realFundsNote, usdText, useMoveUsd } from "./useMoveUsd";
import { moveCommunityFeature } from "@/lib/move/communityRewards";
import { APTOS_OTHER_DEXES, moveAppFeeLabel, moveFeeDisclosure, moveFeeSplit, moveShareDisclosure, moveSupplyCutDisclosure } from "@/lib/move/feeDisclosure";

const APTOS_NET: Record<string, Network> = { devnet: Network.DEVNET, testnet: Network.TESTNET, mainnet: Network.MAINNET };
/** APT kept back for the launch transaction's own gas (measured: about 0.04 APT for `create`). */
const CREATE_GAS_RESERVE = 5_000_000n; // 0.05 APT
/** Extra gas kept back per bundled wallet (measured ~5,400 gas units = 0.0054 APT at the 100-octa
 *  minimum price, mostly the recipient's new token store). */
const BUNDLE_LEG_GAS_RESERVE = 700_000n; // 0.007 APT
/** Follow-up chunks: each wallet's minimum is its fresh quote less this (the creator is exempt
 *  from launch rules, so only other traders between chunks can move the price). */
const FOLLOW_UP_SLIPPAGE_BPS = 300;

async function aptBalance(rpcUrl: string, owner: string): Promise<bigint | null> {
  try {
    const r = await fetch(`${rpcUrl.replace(/\/$/, "")}/view`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ function: "0x1::coin::balance", type_arguments: ["0x1::aptos_coin::AptosCoin"], arguments: [owner] }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json();
    return r.ok && Array.isArray(j) ? BigInt(String(j[0])) : null;
  } catch {
    return null; // unread is not zero: the launch is not blocked on a balance we could not read
  }
}

/** The new token's address, from the chain's own Launched event (never a prediction). The event
 *  type is compared normalised: the node prints a leading-zero module address short. */
function launchedToken(lp: AptosLaunchpadConfig, tx: AptosCommitted): string {
  return aptosLaunchedToken(lp, tx);
}

/** The v3 "pro" launch options as typed. */
interface ProText { virtualApt: string; antiSnipePct: string; antiSnipeMin: string; allowlist: string; allowlistMin: string; maxBuyPct: string; maxBuyMin: string }
const NO_PRO: ProText = { virtualApt: "", antiSnipePct: "", antiSnipeMin: "", allowlist: "", allowlistMin: "", maxBuyPct: "", maxBuyMin: "" };

function Inner({ cfg, onCreated }: { cfg: LaunchpadChain; onCreated: (token: string) => void }) {
  const m = cfg.move!;
  const lp: AptosLaunchpadConfig = { rpcUrl: m.rpcUrl, moduleAddress: m.moduleAddress ?? "", module: m.module, decimals: m.decimals, nativeDecimals: m.nativeDecimals, abi: m.aptosAbi ?? "v2", appFeeEntry: aptosAppFeeEntry(m) };
  // The current mainnet module takes the app fee inside create_v3_app (opening buy + legs) and
  // bundle_buy_app (follow-ups); 0 on modules without it.
  const appBps = aptosAppFeeBps(lp);
  // v3 launchpads (create_v3): custom starting liquidity, launch rules and bundled buys.
  const v3 = lp.abi === "v3";
  const price = useMoveUsd(cfg);
  const { account, connected, connect, disconnect, wallets, notDetectedWallets, network, signAndSubmitTransaction } = useWallet();
  const toast = useToast();
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [iconUri, setIconUri] = useState("");
  const [projectUri, setProjectUri] = useState("");
  const [initialBuy, setInitialBuy] = useState("");
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState("");
  const [config, setConfig] = useState<AptosLaunchConfigView | null>(null);
  const [configError, setConfigError] = useState("");
  const [balance, setBalance] = useState<bigint | null>(null);
  // A signed launch the network has not confirmed yet: launching again could create a second token.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [recheck, setRecheck] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const [pro, setPro] = useState<ProText>(NO_PRO);
  const [bundleWallets, setBundleWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  // Follow-up chunks after the launch: the new token, and whether they all went through.
  const [followUp, setFollowUp] = useState<{ token: string; ok: boolean | null } | null>(null);
  const onBundle = useCallback((w: BundleWallet[]) => { setBundleWallets(w); setProgress(null); }, []);
  // Legs per transaction for this module (rule_limits + bundle_buy in its ABI).
  const { capacity } = useAptosBundleCapacity(lp);
  // The chain's own verdict on a custom virtual liquidity (valid_custom_virtual_native).
  const [vnCheck, setVnCheck] = useState<{ raw: string; ok: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    aptosConfig(lp).then((c) => { if (live) setConfig(c); }).catch((e) => { if (live) setConfigError(explainAptosAbort(e)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.moduleAddress, m.rpcUrl]);
  // The platform's live share of creator fees (modules with it), for the disclosure before signing.
  const [share, setShare] = useState<bigint | null>(null);
  useEffect(() => {
    if (!lp.appFeeEntry) return;
    let live = true;
    aptosPlatformShareBps(lp).then((v) => { if (live) setShare(v); }, () => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.moduleAddress, m.rpcUrl, lp.appFeeEntry]);

  const addr = account?.address ? String(account.address) : "";
  useEffect(() => {
    if (!addr) { setBalance(null); return; }
    let live = true;
    aptBalance(m.rpcUrl, addr).then((b) => { if (live) setBalance(b); });
    return () => { live = false; };
  }, [addr, m.rpcUrl, recheck]);

  // Look the unconfirmed launch up again until the network answers.
  useEffect(() => {
    if (!unconfirmed) return;
    let live = true;
    const timer = setTimeout(() => {
      confirmAptosTx(m.rpcUrl, unconfirmed, { timeoutMs: 10_000 }).then(
        (tx) => {
          if (!live) return;
          setUnconfirmed(null);
          try {
            const token = launchedToken(lp, tx);
            toast({ kind: "ok", text: `${symbol || "Your token"} is live on ${cfg.label}` });
            onCreated(token);
          } catch (e) {
            toast({ kind: "err", text: explainAptosAbort(e) });
          }
        },
        (e) => {
          if (!live) return;
          if (e instanceof AptosUnconfirmedError) setRecheck((r) => r + 1);
          else { setUnconfirmed(null); toast({ kind: "err", text: `The launch failed on chain: ${explainAptosAbort(e)}` }); }
        },
      );
    }, 5_000);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unconfirmed, recheck]);

  const walletNet = (network?.name ?? "").toLowerCase();
  const wrongNetwork = connected && (walletNet === "" || walletNet !== m.network);
  const buyRaw = initialBuy.trim() === "" ? 0n : parseAmount(initialBuy, m.nativeDecimals);

  // ── v3 options, parsed exactly (percent -> bps, minutes -> seconds, APT -> octas) ──
  const options = useMemo(() => {
    if (!v3) return { value: null, error: null as string | null, used: false };
    const vn = pro.virtualApt.trim() === "" ? 0n : parseAmount(pro.virtualApt, m.nativeDecimals);
    const antiSnipeBps = parsePercentBps(pro.antiSnipePct);
    const antiSnipeSecs = parseMinutesSecs(pro.antiSnipeMin);
    const allowlist = parseAddressList(pro.allowlist);
    const allowlistSecs = parseMinutesSecs(pro.allowlistMin);
    const maxBuyBps = parsePercentBps(pro.maxBuyPct);
    const maxBuySecs = parseMinutesSecs(pro.maxBuyMin);
    // The first capacity.atLaunch wallets buy inside create_v3; the rest are follow-up chunks.
    let split: { launch: number[]; chunks: number[][] } = { launch: [], chunks: [] };
    let bundleError: string | null = null;
    try { split = planBundle(bundleWallets.length, capacity); } catch (e) { bundleError = (e as Error).message; }
    const launchLegs = split.launch.map((i) => bundleWallets[i]);
    const used = vn !== 0n || !!pro.antiSnipePct.trim() || allowlist.length > 0 || !!pro.maxBuyPct.trim() || bundleWallets.length > 0;
    if (vn === null) return { value: null, error: "The starting virtual liquidity must be an APT amount like 1500.", used };
    if (antiSnipeBps === null || antiSnipeSecs === null || allowlistSecs === null || maxBuyBps === null || maxBuySecs === null) return { value: null, error: "Percentages and minutes must be plain numbers.", used };
    if (bundleError) return { value: null, error: bundleError, used };
    const value = { virtualNative: vn, antiSnipeBps, antiSnipeSecs, allowlist, allowlistSecs, maxBuyBps, maxBuySecs, bundle: launchLegs.map((w) => ({ recipient: w.address, octas: w.amount })), chunks: split.chunks };
    return { value, error: aptosLaunchOptionsProblem(value), used };
  }, [v3, pro, bundleWallets, capacity, m.nativeDecimals]);
  const vnRaw = options.value?.virtualNative ?? 0n;
  useEffect(() => {
    if (!v3 || vnRaw === 0n || vnRaw < APTOS_CUSTOM_MIN_VIRTUAL_NATIVE) { setVnCheck(null); return; }
    let live = true;
    const t = setTimeout(() => {
      aptosValidCustomVirtualNative(lp, vnRaw).then((ok) => { if (live) setVnCheck({ raw: vnRaw.toString(), ok }); }).catch(() => { if (live) setVnCheck(null); });
    }, 400);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v3, vnRaw, lp.moduleAddress]);

  // The opening buy and every bundled buy, priced exactly in order on the fresh market.
  const planned = useMemo((): { plan: AptosLaunchPlan | null; error: string | null } => {
    if (!config || buyRaw === null) return { plan: null, error: null };
    try {
      return { plan: aptosLaunchPlan(config, buyRaw, options.value?.bundle ?? [], vnRaw, appBps), error: null };
    } catch (e) {
      return { plan: null, error: (e as Error).message };
    }
  }, [config, buyRaw, options.value, vnRaw, appBps]);
  const opening = planned.plan?.opening ?? null;
  const createFee = config ? BigInt(config.create_fee) : 0n;
  const touched = !!(name || symbol || iconUri || projectUri || initialBuy || options.used);
  const invalid = validateAptosLaunch({ name, symbol, iconUri, projectUri });
  // What the launch spends besides its gas: the fee, plus every buy's quoted charge.
  const legs = planned.plan?.legs.length ?? 0;
  const followUpWallets = (options.value?.chunks ?? []).flat().map((i) => bundleWallets[i]).filter(Boolean);
  const followUpSpend = followUpWallets.reduce((a, w) => a + w.amount, 0n);
  const needed = createFee + (planned.plan?.totalGross ?? 0n) + followUpSpend + CREATE_GAS_RESERVE + BUNDLE_LEG_GAS_RESERVE * BigInt(legs + followUpWallets.length);
  const keysProblem = bundleWallets.some((w) => w.secret) && !keysSaved ? "Download the bundle wallets' keys (and tick the box) before launching." : null;
  // % of supply per bundle wallet: the opening buy, the launch legs and then the follow-ups,
  // replayed in order on the fresh market (follow-ups are re-quoted live before they are signed).
  const projection: BundleProjection | null = useMemo(() => {
    if (!bundleWallets.length) return null;
    if (!config || buyRaw === null) return { pct: bundleWallets.map(() => null), totalPct: null };
    try {
      const fresh = aptosFreshMarket(config, vnRaw);
      const { legs: replayed } = aptosReplayBuys(fresh, 0n, [...(buyRaw > 0n ? [buyRaw] : []), ...bundleWallets.map((w) => w.amount)], appBps);
      const mine = replayed.slice(buyRaw > 0n ? 1 : 0);
      const sh = supplyShares(mine.map((l) => l.tokensOut), APTOS_TOTAL_SUPPLY);
      const spend = mine.reduce((a, l) => a + l.grossUsed, 0n);
      const later = followUpWallets.length ? ` · ${followUpWallets.length} in follow-up transactions, re-quoted before each is signed` : "";
      return { pct: sh.pct, totalPct: sh.totalPct, note: `Spends ${formatAmount(spend, m.nativeDecimals, 4)} APT after your opening buy${later}.`, error: planned.error };
    } catch (e) {
      return { pct: bundleWallets.map(() => null), totalPct: null, error: (e as Error).message };
    }
  }, [bundleWallets, config, buyRaw, vnRaw, followUpWallets.length, planned.error, m.nativeDecimals, appBps]);
  const vnRejected = vnRaw > 0n && vnCheck && vnCheck.raw === vnRaw.toString() && !vnCheck.ok;
  const blocked = !config ? (configError || "Reading the launchpad…")
    : config.paused ? "New launches are paused right now."
    : invalid ? invalid
    : buyRaw === null ? "The opening buy must be an APT amount like 1 or 0.5."
    : options.error ? options.error
    : keysProblem ? keysProblem
    : vnRejected ? "The launchpad does not accept that starting virtual liquidity (it must give a valid curve). Try a larger amount."
    : planned.error ? planned.error
    : buyRaw > 0n && (!opening || opening.tokensOut <= 0n) ? "The opening buy is too small to receive any tokens."
    : balance !== null && balance < needed ? `Launching needs about ${formatAmount(needed, m.nativeDecimals, 4)} APT (launch fee, opening buy${legs ? ", bundled buys" : ""} and gas); this wallet holds ${formatAmount(balance, m.nativeDecimals, 4)} APT.`
    : "";

  async function onFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try { setIconUri(await uploadTokenImage(file)); } catch (e) { toast({ kind: "err", text: (e as Error).message }); } finally { setUploading(false); }
  }

  async function onConnect(walletName: string) {
    setConnecting(walletName);
    try { await connect(walletName); } catch (e) { toast({ kind: "err", text: String((e as Error)?.message ?? e).slice(0, 120) }); } finally { setConnecting(""); }
  }

  async function launch() {
    if (busy || unconfirmed || blocked || !connected || wrongNetwork || !APTOS_NET[m.network] || buyRaw === null) return;
    setBusy(true);
    try {
      const o = options.value;
      const plan = planned.plan;
      if (v3 && options.used && (!o || !plan)) throw new Error(options.error || planned.error || "Check the launch options.");
      const v3Params = o && plan ? {
        name, symbol, iconUri, projectUri,
        virtualNative: o.virtualNative, antiSnipeBps: o.antiSnipeBps, antiSnipeSecs: o.antiSnipeSecs,
        allowlist: o.allowlist, allowlistSecs: o.allowlistSecs, maxBuyBps: o.maxBuyBps, maxBuySecs: o.maxBuySecs,
        initialBuy: buyRaw,
        minTokensOut: opening ? opening.tokensOut : 0n,
        bundle: plan.legs.map((l) => ({ recipient: l.recipient, octas: l.octas, minTokensOut: l.tokensOut })),
        maxCreateFee: createFee,
      } : null;
      // With the app-fee entries every launch goes through create_v3_app (no options = create's
      // market), so the opening buy and every leg carry the app fee inside the same transaction.
      const data = appBps > 0 && v3Params
        ? aptosCalls.createV3App(lp, v3Params, appBps)
        : v3 && options.used && o && plan
        ? aptosCalls.createV3(lp, {
          name, symbol, iconUri, projectUri,
          virtualNative: o.virtualNative, antiSnipeBps: o.antiSnipeBps, antiSnipeSecs: o.antiSnipeSecs,
          allowlist: o.allowlist, allowlistSecs: o.allowlistSecs, maxBuyBps: o.maxBuyBps, maxBuySecs: o.maxBuySecs,
          initialBuy: buyRaw,
          // Exact, like every bundled leg: these are the market's first trades, in this transaction.
          minTokensOut: opening ? opening.tokensOut : 0n,
          bundle: plan.legs.map((l) => ({ recipient: l.recipient, octas: l.octas, minTokensOut: l.tokensOut })),
          maxCreateFee: createFee,
        })
        : aptosCalls.create(lp, {
          name, symbol, iconUri, projectUri,
          initialBuy: buyRaw,
          // Exact: the opening buy is the market's first trade, inside the same transaction.
          minTokensOut: opening ? opening.tokensOut : 0n,
          // The fee this form displayed; the chain aborts rather than charge more.
          maxCreateFee: createFee,
        });
      const res = await signAndSubmitTransaction(legs > 0 ? { data, options: { maxGasAmount: aptosBundleGasLimit("create", legs) } } : { data });
      const tx = await confirmAptosTx(m.rpcUrl, res.hash);
      const token = launchedToken(lp, tx);
      toast({ kind: "ok", text: `${symbol} is live on ${cfg.label}` });
      const chunks = options.value?.chunks ?? [];
      if (v3 && chunks.length && plan) {
        // Follow-ups: in order, each re-quoted on the live market right before signing; the first
        // failure stops the rest (nothing after it is signed).
        setFollowUp({ token, ok: null });
        const payer = addr;
        const rows = initialProgress({ launch: plan.legs.map((_, k) => k), chunks }, true);
        setProgress(rows);
        const run = await runBundleChunks(rows, async (chunk, setStatus) => {
          const legsIn = chunk.wallets.map((i) => bundleWallets[i]);
          const cq = await aptosBulkQuote(lp, token, payer, legsIn.map((w) => w.amount), undefined, appBps);
          const call = aptosBundleBuyCall(lp, token, legsIn.map((w, k) => ({ recipient: w.address, octas: w.amount, minTokensOut: withSlippage(cq.legs[k].tokensOut, FOLLOW_UP_SLIPPAGE_BPS) })), capacity.perChunk, cq.appFeeBps ?? 0);
          setStatus("signing");
          const sent = await signAndSubmitTransaction({ data: call, options: { maxGasAmount: aptosBundleGasLimit("bulk", legsIn.length) } });
          setStatus("confirming");
          const ctx = await confirmAptosTx(m.rpcUrl, sent.hash);
          return { tx: ctx.hash, received: aptosBundleReceived(lp, ctx, legsIn.map((w) => w.address)) };
        }, setProgress);
        setFollowUp({ token, ok: run.ok });
        if (!run.ok) {
          toast({ kind: "err", text: `Launched, but a follow-up failed: ${explainAptosAbort(run.progress.find((r) => r.status === "failed")?.error ?? "")}` });
          return;
        }
      }
      onCreated(token);
    } catch (e) {
      if (e instanceof AptosUnconfirmedError) setUnconfirmed(e.hash);
      toast({ kind: "err", text: explainAptosAbort(e) });
      setRecheck((r) => r + 1);
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || !!unconfirmed || !!followUp;
  const field = "input mt-1";
  if (unconfirmed) {
    return (
      <div className="glass space-y-3 p-4">
        <h3 className="font-display font-bold text-acc">Checking your launch</h3>
        <p className="text-xs leading-relaxed text-mut">
          Your wallet sent the launch, but the network has not confirmed it yet. Launching again could create a second token, so this page keeps checking and opens the new token as soon as it lands.
        </p>
        <p className="flex items-center gap-2 text-[11px] text-mut"><Spinner /> Looking for it on chain…</p>
        <a href={`${m.explorer}/txn/${unconfirmed}${m.explorerSuffix ?? ""}`} target="_blank" rel="noreferrer" className="text-[11px] font-semibold text-acc hover:underline">View the transaction ↗</a>
      </div>
    );
  }
  const ready = wallets ?? [];
  const toInstall = (notDetectedWallets ?? []).filter((w) => !ready.some((r) => r.name === w.name));
  return (
    <div className="glass space-y-3 p-4">
      <div>
        <h3 className="font-display font-bold text-acc">Launch on {cfg.label}</h3>
        <p className="mt-1 text-xs leading-relaxed text-mut">
          One transaction creates your token (1,000,000,000 supply, fixed forever) and its market. It trades on a bonding curve and graduates into a pool whose liquidity can never be withdrawn.
        </p>
      </div>
      <label className="block"><span className="label">Name</span><input className={field} value={name} maxLength={32} disabled={locked} onChange={(e) => setName(e.target.value)} placeholder="Arc Cat" /></label>
      <label className="block"><span className="label">Symbol</span><input className={field} value={symbol} maxLength={10} disabled={locked} onChange={(e) => setSymbol(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} placeholder="ACAT" /></label>
      <div>
        <span className="label">Image</span>
        <div className="mt-1 flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {iconUri ? <img src={iconUri.replace(/^ipfs:\/\//i, "https://ipfs.io/ipfs/")} alt="" className="h-14 w-14 rounded-xl object-cover" /> : <span className="grid h-14 w-14 place-items-center rounded-xl border border-dashed border-white/15 text-mut">+</span>}
          <div className="flex-1 space-y-1.5">
            <button type="button" className="btn-ghost btn-sm" disabled={uploading || locked} onClick={() => fileRef.current?.click()}>{uploading ? <><Spinner /> Uploading…</> : "Upload image"}</button>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
            <input className="input text-xs" value={iconUri} disabled={locked} onChange={(e) => setIconUri(e.target.value.trim())} placeholder="or paste https:// / ipfs:// link" />
          </div>
        </div>
      </div>
      <label className="block"><span className="label">Website (optional)</span><input className={field} value={projectUri} disabled={locked} onChange={(e) => setProjectUri(e.target.value.trim())} placeholder="https://" /></label>
      <label className="block">
        <span className="label">Your opening buy (APT, optional)</span>
        <input className={field} inputMode="decimal" autoComplete="off" maxLength={40} disabled={locked} value={initialBuy} onChange={(e) => setInitialBuy(e.target.value.trim())} placeholder="0" aria-invalid={buyRaw === null} />
        {opening && opening.tokensOut > 0n && <span className="mt-1 block text-[11px] text-mut">
          You get exactly {formatAmount(opening.tokensOut, m.decimals, 2)} {symbol || "tokens"} for {formatAmount(opening.grossUsed, m.nativeDecimals, 6)} APT{price ? ` (${usdText(Number(opening.grossUsed) / 10 ** m.nativeDecimals, price)})` : ""} at the opening price{opening.graduates ? ", which sells out the curve and graduates the market immediately" : ""}. Nobody can buy before you.
        </span>}
      </label>
      {v3 && (
        <details className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5" open={options.used}>
          <summary className="cursor-pointer text-xs font-semibold">Pro launch options</summary>
          <div className="mt-2 space-y-2.5">
            <label className="block">
              <span className="label">Starting virtual liquidity (APT, optional)</span>
              <input className={field} inputMode="decimal" autoComplete="off" disabled={locked} value={pro.virtualApt} onChange={(e) => setPro({ ...pro, virtualApt: e.target.value.trim() })} placeholder={config ? formatAmount(BigInt(config.virtual_native), m.nativeDecimals, 0).replace(/,/g, "") : "default"} />
              <span className="mt-1 block text-[11px] text-mut">
                Empty = the launchpad&apos;s curve{config ? ` (${formatAmount(BigInt(config.virtual_native), m.nativeDecimals, 0)} APT)` : ""}. Custom: at least {formatAmount(APTOS_CUSTOM_MIN_VIRTUAL_NATIVE, m.nativeDecimals, 0)} APT{price ? ` (${usdText(Number(APTOS_CUSTOM_MIN_VIRTUAL_NATIVE) / 10 ** m.nativeDecimals, price)})` : ""}. Less moves the price more per buy. It is virtual: no APT leaves your wallet for it.
              </span>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block"><span className="label">Anti-snipe premium (%)</span><input className={field} inputMode="decimal" disabled={locked} value={pro.antiSnipePct} onChange={(e) => setPro({ ...pro, antiSnipePct: e.target.value.trim() })} placeholder="0" /></label>
              <label className="block"><span className="label">Falls to 0 over (min)</span><input className={field} inputMode="decimal" disabled={locked} value={pro.antiSnipeMin} onChange={(e) => setPro({ ...pro, antiSnipeMin: e.target.value.trim() })} placeholder="up to 60" /></label>
              <label className="block"><span className="label">Max buy per tx (% of supply)</span><input className={field} inputMode="decimal" disabled={locked} value={pro.maxBuyPct} onChange={(e) => setPro({ ...pro, maxBuyPct: e.target.value.trim() })} placeholder="0" /></label>
              <label className="block"><span className="label">For (min)</span><input className={field} inputMode="decimal" disabled={locked} value={pro.maxBuyMin} onChange={(e) => setPro({ ...pro, maxBuyMin: e.target.value.trim() })} placeholder="up to 1440" /></label>
            </div>
            <p className="text-[11px] text-mut">The premium (up to 30%) is paid by early buyers to the treasury; the max buy is 0.1%-100% of the supply per transaction.</p>
            <label className="block">
              <span className="label">Allowlist (Aptos addresses, one per line)</span>
              <textarea className={`${field} h-16 font-mono text-[11px]`} disabled={locked} spellCheck={false} value={pro.allowlist} onChange={(e) => setPro({ ...pro, allowlist: e.target.value })} />
            </label>
            {parseAddressList(pro.allowlist).length > 0 && (
              <label className="block"><span className="label">Only they (and you) may buy for (min)</span><input className={field} inputMode="decimal" disabled={locked} value={pro.allowlistMin} onChange={(e) => setPro({ ...pro, allowlistMin: e.target.value.trim() })} placeholder="up to 1440" /></label>
            )}
            <div>
              <span className="label">Bundled buys (you pay, they receive)</span>
              <BundleWallets
                chainLabel={cfg.label} native="APT" decimals={m.nativeDecimals} isAddress={isAptosFullAddress} addressHint="0x…(64 hex)"
                generate={aptosBurner} secretLabel={APTOS_SECRET_LABEL} capacity={capacity} onChange={onBundle}
                projection={projection} progress={progress} keysSaved={keysSaved} onKeysSaved={setKeysSaved}
                disabled={locked} fileStem={`aptos-${symbol.toLowerCase() || "launch"}`} defaultCount={5}
              />
              <p className="mt-1 text-[11px] text-mut">Up to {capacity.atLaunch} wallets buy inside the launch transaction, priced in order right after your opening buy: each gets exactly the amount shown. A buy that sells out the curve must be the last one in the launch.</p>
            </div>
            <p className="text-[11px] text-mut">Your own buys (the opening buy and every bundled buy) are never limited. Sells are never taxed or blocked.</p>
          </div>
        </details>
      )}
      {config && <p className="text-[11px] text-mut">
        Launch fee {formatAmount(createFee, m.nativeDecimals)} APT · trade fee {(Number(config.fee_bps) / 100).toFixed(2).replace(/\.?0+$/, "")}% · plus network gas.
      </p>}
      {config && <p className="rounded-lg border border-line/60 p-2 text-[11px] text-mut" data-disclosure="onchain-fee">{moveFeeDisclosure(moveFeeSplit(String(config.fee_bps), String(config.creator_share_bps)), APTOS_OTHER_DEXES)}</p>}
      {config && appBps > 0 && <p className="text-[11px] text-mut" data-fee="app">{moveAppFeeLabel(appBps)} on every buy (your opening buy and the bundled buys), on top of the trade fee, taken from each amount by the pad contract in the same transaction{planned.plan ? `: ${formatAmount([planned.plan.opening, ...planned.plan.legs].reduce((a, b) => a + (b?.appFee ?? 0n), 0n), m.nativeDecimals, 6)} APT` : ""}.</p>}
      {config && lp.appFeeEntry && <p className="rounded-lg border border-line/60 p-2 text-[11px] text-mut" data-disclosure="platform-share">{moveShareDisclosure(share)}</p>}
      {config && config.supply_cut_bps !== undefined && BigInt(String(config.supply_cut_bps)) > 0n && <p className="rounded-lg border border-line/60 p-2 text-[11px] text-mut" data-disclosure="supply-cut">{moveSupplyCutDisclosure(BigInt(String(config.supply_cut_bps)))}</p>}
      {realFundsNote(cfg) && <p className="rounded-lg border border-warn/30 bg-warn/5 p-2 text-[11px] text-warn">{realFundsNote(cfg)}</p>}
      {moveCommunityFeature(cfg.move) && <p className="rounded-lg border border-line/60 p-2 text-[11px] text-mut" data-disclosure="creator-rewards">The platform can reassign this token&apos;s creator rewards and tax receiver (e.g. to the community). It can never move the pool&apos;s liquidity or anyone&apos;s tokens.</p>}
      {!connected ? (
        <NetworkConnectPrompt network="aptos" title="Connect an Aptos wallet" />
      ) : wrongNetwork ? (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] text-warn">Switch your wallet to <b>Aptos {m.network}</b> to launch.</p>
      ) : (
        <>
          {followUp && followUp.ok === false && (
            <div className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
              {symbol || "Your token"} launched, but a follow-up transaction failed, so nothing after it was sent: the wallets marked &quot;failed&quot; or &quot;not sent&quot; above received nothing.{" "}
              <button type="button" className="font-semibold underline" onClick={() => onCreated(followUp.token)}>Open {symbol || "the token"}</button> and use its bulk buy for them.
            </div>
          )}
          {!followUp && blocked && (touched || !config || config.paused || configError) && <p className="text-[11px] text-warn">{blocked}</p>}
          <button className="btn-primary flex w-full items-center justify-center gap-2" disabled={locked || !!blocked} onClick={launch}>
            {busy && <Spinner />}{busy ? "Confirm in your wallet…" : `Launch ${symbol || "token"}`}
          </button>
          <p className="flex items-center justify-between text-[11px] text-mut">
            <span>{addr ? `From ${addr.slice(0, 8)}…${addr.slice(-4)}` : ""}</span>
            <button type="button" disabled={busy} onClick={() => disconnect()} className="text-acc hover:underline disabled:opacity-60">Disconnect</button>
          </p>
        </>
      )}
    </div>
  );
}

export function AptosCreate(props: { cfg: LaunchpadChain; onCreated: (token: string) => void }) {
  const net = APTOS_NET[props.cfg.move!.network];
  if (!net || !props.cfg.move?.moduleAddress) return <p className="text-sm text-warn">This Aptos launchpad is not configured.</p>;
  return (
    <AptosWalletAdapterProvider autoConnect dappConfig={{ network: net }}>
      <AptosHubBridge />
      <Inner {...props} />
    </AptosWalletAdapterProvider>
  );
}
