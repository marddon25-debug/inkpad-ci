"use client";
// /dev, Tron: launch a CURVE token on the UniPad Tron pad (contracts/tron TronLaunchpad) with
// every setting exposed, plus the pad's latest launches. Loaded only on the Tron tab (dynamic,
// ssr:false), so the TronLink adapter never loads elsewhere.
//
// No money logic lives here: parameters, entry-point choice and checks come from lib/tron/pad.ts,
// the opening-buy preview from lib/tron/curve.ts (the pad's math mirrored), simulation / fee
// estimate / build / verify / broadcast from lib/tron/tx.ts. "Review" simulates the exact launch
// as this wallet and shows the energy and TRX it will burn; only then does the wallet open.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { TRON_LIVE, tronExplorerUrl, type TronConfig } from "@/lib/chains";
import { decodeReceiptLogs, LAUNCH_FEE_CAP_SUN, prepareCall, sendTrxTransfer, signSendConfirm, type PreparedCall, TronTxError } from "@/lib/tron/tx";
import { appFeeOf, APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { launchLegsAppFee, tronFeeRecipient } from "@/lib/tron/appFee";
import { appFeeLine, hasFeeRouter, platformShareLine, platformSupplyLine, readAppFeeBps, readFeeRouterPad, readPlatformShareBps, readPlatformSupplyBps, TRON_LP_LOCK_DISCLOSURE } from "@/lib/tron/feeRouter";
import { buildLaunchCall, CATEGORY, deadlineIn, feeDisclosure, launchProblem, LP_MODE, MODE, readPadInfo, RIGHTS_DISCLOSURE, TRON_V3LP_OFF_REASON, type LaunchInput, type PadInfo } from "@/lib/tron/pad";
import { formatUnits, freshCurve, MIN_LOCK, parseUnits, quoteBuy, TOTAL_SUPPLY } from "@/lib/tron/curve";
import { DurationSelect } from "@/components/DurationSelect";
import { resolveDuration, type DurationValue } from "@/lib/duration";
import { gridFor } from "@/lib/tron/grid";
import { hexToTron } from "@/lib/tron/address";
import { useTronWallet } from "@/lib/tron/wallet";
import { tronLaunchpadAbi } from "@/lib/tron/abi/tronLaunchpad";
import { uploadSolTokenMeta, gatewayUrl } from "@/lib/sol/meta";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import { Field, num, usd, useNativeUsd } from "@/components/dev/devUi";
import type { Abi } from "viem";
import { TronAccountBar, TronConnect, TronSpinner, useTrxBalance } from "./TronWallet";
import { TronFeed } from "./TronFeed";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { initialProgress, planBundle, supplyShares, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { isTronAddress } from "@/lib/tron/address";
import { chunkEnergy, launchBundleCall, launchEnergy, launchReceived, quoteLegs, TRON_BUNDLE_CAPACITY, TRON_BUNDLE_FEE_BPS, TRON_LAUNCH_ONLY_CAPACITY } from "@/lib/tron/bundle";
import { BUNDLER_GATE_TEXT, generateTronBurner, runTronFollowUps, TRON_SLIPPAGE, useBundlerReady } from "./TronBundle";
import { ChainLogo } from "@/components/ChainLogo";

const SUN = 1_000_000n;
const validName = (s: string) => s.length >= 1 && s.length <= 32 && /^[\x20-\x7e]+$/.test(s) && s === s.trim() && !s.includes("  ");
const validSymbol = (s: string) => /^[A-Za-z0-9]{1,10}$/.test(s);
const validUri = (s: string) => /^(https|ipfs|ar):\/\/\S+$/i.test(s) && s.length <= 300;
const trx = (sun: bigint, frac = 2) => `${formatUnits(sun, 6, frac)} TRX`;

export function TronLaunch({ onLaunched }: { onLaunched: (token: string, chainKey: string) => void }) {
  const [key, setKey] = useState<string>(TRON_LIVE[0]?.key ?? "");
  const cfg = TRON_LIVE.find((c) => c.key === key) ?? TRON_LIVE[0];
  const [tick, setTick] = useState(0);
  if (!cfg) return null;
  return (
    <div className="space-y-4">
      <TronForm key={cfg.key} cfg={cfg} onChain={setKey} onLaunched={(t) => { setTick((x) => x + 1); onLaunched(t, cfg.key); }} />
      <TronFeed cfg={cfg} tick={tick} />
    </div>
  );
}

function TronForm({ cfg, onChain, onLaunched }: { cfg: TronConfig; onChain: (k: string) => void; onLaunched: (token: string) => void }) {
  const grid = gridFor(cfg.fullHost);
  const w = useTronWallet(cfg);
  const [tick, setTick] = useState(0);
  const balance = useTrxBalance(cfg, w.address, tick);
  const px = useNativeUsd("TRX")?.usd ?? 0;

  const [pad, setPad] = useState<{ value?: PadInfo; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    readPadInfo(grid, cfg.pad).then((value) => { if (live) setPad({ value }); }, (e) => { if (live) setPad((p) => ({ value: p?.value, error: e instanceof Error ? e.message : String(e) })); });
    return () => { live = false; };
  }, [grid, cfg.pad]);
  const info = pad?.value ?? null;
  // Owner decisions 2026-10-17: the fee router's on-chain app fee (atomic path, null = none on this
  // network) and the owner hub's platform share of creator fees, both disclosed before signing.
  const [appBps, setAppBps] = useState<number | null>(null);
  const [shareBps, setShareBps] = useState<number | null>(null);
  const [supplyBps, setSupplyBps] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    if (hasFeeRouter(cfg)) {
      void (async () => {
        try {
          if ((await readFeeRouterPad(grid, cfg.feeRouter)) !== cfg.pad) throw new Error("fee router belongs to another pad");
          const b = await readAppFeeBps(grid, cfg.feeRouter);
          if (live) setAppBps(b);
        } catch { if (live) setAppBps(null); }
      })();
    }
    readPlatformShareBps(grid, cfg.pad).then((v) => { if (live) setShareBps(v); }, () => {});
    readPlatformSupplyBps(grid, cfg.pad).then((v) => { if (live) setSupplyBps(v); }, () => {});
    return () => { live = false; };
  }, [grid, cfg]);
  const atomic = appBps !== null;

  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [image, setImage] = useState("");
  const [uriMode, setUriMode] = useState<"host" | "own">("host");
  const [ownUri, setOwnUri] = useState("");
  const [uploading, setUploading] = useState(false);
  const [category, setCategory] = useState<number>(CATEGORY.MEME);
  const [taxPct, setTaxPct] = useState(0);
  const [launchTaxPct, setLaunchTaxPct] = useState(0);
  const [launchTaxHours, setLaunchTaxHours] = useState(0);
  const [lpMode, setLpMode] = useState<number>(LP_MODE.BURN);
  const [lockPick, setLockPick] = useState<DurationValue>({ kind: "preset", days: 90 });
  const lockRes = resolveDuration(lockPick, { baseSec: 0 });
  const lockDays = Number.isFinite(lockRes.days) ? lockRes.days : 0;
  const [vbText, setVbText] = useState("");
  const [openingBuy, setOpeningBuy] = useState("");
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ key: string; prepared: PreparedCall; fn: string; link: string } | null>(null);
  // The creator-rights disclosure must be acknowledged on every review before signing.
  const [ack, setAck] = useState(false);
  useEffect(() => { setAck(false); }, [review?.key]);
  const fileRef = useRef<HTMLInputElement>(null);
  // Multi-wallet bundle (up to 200): the first TRON_BUNDLE_CAPACITY.atLaunch wallets buy inside
  // the launch transaction, the rest in re-quoted follow-up chunks right after it.
  const [bundleOn, setBundleOn] = useState(false);
  const [bundle, setBundle] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [bundleSlip, setBundleSlip] = useState(300);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [launched, setLaunched] = useState<{ token: string; ok: boolean } | null>(null);
  const bundlerReady = useBundlerReady(cfg);
  const bundleCap = bundlerReady ? TRON_BUNDLE_CAPACITY : TRON_LAUNCH_ONLY_CAPACITY;

  // The default curve's virtual base once the pad is read.
  useEffect(() => { if (info && vbText === "") setVbText(String(info.defaultVirtualBase / SUN)); }, [info, vbText]);

  const vb = parseUnits(vbText, 6);
  const openSun = openingBuy.trim() === "" ? 0n : parseUnits(openingBuy, 6);
  const input: LaunchInput = {
    name: name.trim(), symbol: symbol.trim(), metadataURI: "", mode: MODE.CURVE, category,
    taxBps: Math.round(taxPct * 100), lpMode, launchTaxBps: Math.round(launchTaxPct * 100),
    launchTaxDuration: launchTaxPct > 0 ? Math.round(launchTaxHours * 3600) : 0,
    lockDuration: lpMode === LP_MODE.LOCK ? Math.round(lockDays * 86400) : MIN_LOCK,
  };
  const uri = uriMode === "own" ? ownUri.trim() : "";
  const metaProblem = !validName(input.name) ? "Name: 1 to 32 plain characters, no double spaces."
    : !validSymbol(input.symbol) ? "Ticker: 1 to 10 letters or digits."
      : uriMode === "own" ? (validUri(uri) ? "" : "The metadata link must be an https://, ipfs:// or ar:// URL.")
        : !image ? "Add an image: upload one, or paste an https://, ipfs:// or ar:// link."
          : !/^(https|ipfs|ar):\/\//i.test(image) ? "The image link must be https://, ipfs:// or ar://." : "";
  const vbProblem = vb === null ? "Enter the starting virtual liquidity in whole TRX." : "";
  const paramProblem = vb === null ? "" : launchProblem(input, vb, info);

  const bundlePlan = useMemo(() => {
    if (!bundleOn || !bundle.length) return null;
    try { return { p: planBundle(bundle.length, bundleCap), err: "" }; } catch (e) { return { p: null, err: e instanceof Error ? e.message : String(e) }; }
  }, [bundleOn, bundle.length, bundleCap]);
  const launchLegs = bundleOn && bundlePlan?.p ? bundle.slice(0, bundlePlan.p.launch.length) : [];
  const launchLegSun = launchLegs.reduce((a, b) => a + b.amount, 0n);
  const followSun = bundleOn ? bundle.slice(launchLegs.length).reduce((a, b) => a + b.amount, 0n) : 0n;
  // % of supply per wallet: opening legs at the base tax on the fresh curve, follow-ups after
  // them at the launch tax (what they pay right after launch).
  const bundleProjection = useMemo((): BundleProjection | null => {
    if (!bundleOn || !bundle.length || !info || vb === null || paramProblem) return null;
    try {
      const n0 = Math.min(bundle.length, bundleCap.atLaunch);
      const a = bundle.slice(0, n0).map((x) => x.amount);
      const q0 = quoteLegs(freshCurve(vb), a, info.tradeFeeBps, input.taxBps);
      const followTax = input.launchTaxBps > input.taxBps ? input.launchTaxBps : input.taxBps;
      const q1 = bundle.length > n0 ? quoteLegs(q0.next, bundle.slice(n0).map((x) => x.amount), info.tradeFeeBps, followTax) : { tokens: [], graduatesAt: -1 };
      const all = [...q0.tokens, ...q1.tokens];
      const s = supplyShares(all, TOTAL_SUPPLY);
      const gradAt = q0.graduatesAt >= 0 ? q0.graduatesAt : q1.graduatesAt >= 0 ? n0 + q1.graduatesAt : -1;
      return {
        pct: s.pct, totalPct: s.totalPct,
        note: gradAt >= 0 ? `Wallet ${gradAt + 1} fills the curve: it graduates there.` : `Follow-ups pay the ${followTax / 100}% ${followTax > input.taxBps ? "launch" : "creator"} tax; the launch transaction's wallets pay ${input.taxBps / 100}%.`,
        error: gradAt >= 0 && gradAt < all.length - 1 ? "Wallets after the one that fills the curve could not buy: lower the amounts." : null,
      };
    } catch (e) {
      return { pct: bundle.map(() => null), totalPct: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [bundleOn, bundle, bundleCap.atLaunch, info, vb, paramProblem, input.taxBps, input.launchTaxBps]);
  // The app fee on the launch transaction's bundled legs (other wallets; the creator's own leg is a
  // curve trade): launchAndBuyTrx takes no fee argument, so it is a separate TRX transfer to the
  // pad's feeRecipient once the launch is confirmed. Charged on what each leg spends.
  // ATOMIC (fee router deployed): `launchAndBuyTrxFee` takes appBps of what EVERY leg spends in the
  // launch transaction itself (the creator's own leg included: curve trades pay the app fee too).
  const launchLegFee = useMemo(() => {
    if (!bundleOn || !launchLegs.length) return 0n;
    try {
      if (!info || vb === null || paramProblem) throw new Error("no quote");
      const q = quoteLegs(freshCurve(vb), launchLegs.map((x) => x.amount), info.tradeFeeBps, input.taxBps);
      if (atomic) return appFeeOf(q.spent.reduce((a, x) => a + x, 0n), appBps as number);
      return launchLegsAppFee(q.spent, launchLegs.map((x) => x.address), w.address ?? "").fee;
    } catch {
      if (atomic) return appFeeOf(launchLegSun, appBps as number);
      return appFeeOf(launchLegs.filter((x) => x.address !== w.address).reduce((a, x) => a + x.amount, 0n));
    }
  }, [bundleOn, launchLegs, launchLegSun, info, vb, paramProblem, input.taxBps, w.address, atomic, appBps]);
  /** The app fee on a single-wallet opening buy (atomic path only; none otherwise). */
  const openFee = !bundleOn && atomic && openSun ? appFeeOf(openSun, appBps as number) : 0n;
  const hasSecrets = bundle.some((x) => x.secret);
  const bundleProblem = !bundleOn ? "" : !bundle.length ? "Add the bundle wallets and amounts."
    : bundlePlan?.err ? (bundlerReady === false ? `${bundlePlan.err} ${BUNDLER_GATE_TEXT}` : bundlePlan.err)
      : bundleProjection?.error ? bundleProjection.error : hasSecrets && !keysSaved ? "Download the bundle wallets' keys first." : "";

  const problem = !info ? (pad?.error ? `Couldn't read the pad (${pad.error}).` : "Reading the pad…")
    : vbProblem || paramProblem || (!bundleOn && openSun === null ? "The opening buy is not a valid TRX amount." : "") || bundleProblem || metaProblem || (uploading ? "Wait for the image upload to finish." : "");

  const opening = useMemo(() => {
    if (bundleOn || !info || vb === null || paramProblem || !openSun) return null;
    try { return quoteBuy(freshCurve(vb), openSun, info.tradeFeeBps, input.taxBps); } catch { return null; }
  }, [bundleOn, info, vb, paramProblem, openSun, input.taxBps]);

  const vbTrx = vb !== null && !vbProblem ? Number(vb) / 1e6 : 0;
  const startMcap = vbTrx; // price vb/1e9 x 1e9 supply
  const gradRaise = 4 * vbTrx;
  const gradMcap = 25 * vbTrx; // 5vb / 2e8 tokens x 1e9
  const cost = (info?.creationFee ?? 0n) + (bundleOn ? launchLegSun : (openSun ?? 0n));
  // Follow-ups pay the app's 0.3% bundle fee on top, in-contract (the bundler sends it to the platform).
  const followFee = appFeeOf(followSun, atomic ? (appBps as number) : TRON_BUNDLE_FEE_BPS);
  const followCost = followSun + followFee;
  const short = balance !== null && balance < cost + launchLegFee + openFee;

  // A review belongs to the exact inputs it simulated.
  const inputKey = JSON.stringify({ input, uriMode, uri, image, description, vbText, openingBuy, who: w.address, net: w.chainId, bundle: bundleOn ? bundle.map((x) => `${x.address}:${x.amount}`).join("|") : "" });
  useEffect(() => { if (review && review.key !== inputKey) setReview(null); }, [inputKey, review]);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setError("");
    try { setImage(await uploadTokenImage(file)); } catch (e) { setError(e instanceof Error ? e.message : "The image could not be uploaded."); } finally { setUploading(false); }
  }

  async function prepare(link: string, owner: string): Promise<{ prepared: PreparedCall; fn: string }> {
    const fresh = await readPadInfo(grid, cfg.pad);
    if (info && fresh.creationFee > info.creationFee) throw new TronTxError(`The launch fee rose to ${trx(fresh.creationFee)}. Review it and try again.`);
    // The rate is stamped into the token at launch and can never rise afterwards, so a rise between
    // the preview and the signature is the one moment it could surprise a creator: stop there.
    if (info && fresh.tradeFeeBps > info.tradeFeeBps) throw new TronTxError(`The platform fee for new launches rose to ${fresh.tradeFeeBps / 100}%. Review it and try again.`);
    // The atomic app fee at its LIVE on-chain rate; a rise since the preview stops here too.
    let liveAppBps: number | undefined;
    if (atomic) {
      liveAppBps = await readAppFeeBps(grid, cfg.feeRouter);
      if (liveAppBps > (appBps as number)) throw new TronTxError(`The app fee rose to ${liveAppBps / 100}%. Review it and try again.`);
    }
    const lc = bundleOn
      ? launchBundleCall({ ...input, metadataURI: link }, {
        virtualBase: vb!, defaultVirtualBase: fresh.defaultVirtualBase, creationFee: fresh.creationFee,
        recipients: launchLegs.map((x) => x.address), amounts: launchLegs.map((x) => x.amount), deadline: deadlineIn(600),
        appFeeBps: liveAppBps,
      })
      : buildLaunchCall({ ...input, metadataURI: link }, {
        virtualBase: vb!, defaultVirtualBase: fresh.defaultVirtualBase, creationFee: fresh.creationFee,
        creator: owner, openingBuySun: openSun ?? 0n, deadline: deadlineIn(600), appFeeBps: liveAppBps,
      });
    const prepared = await prepareCall(grid, { owner, contract: cfg.pad, call: lc.call, callValue: lc.callValue }, LAUNCH_FEE_CAP_SUN);
    return { prepared, fn: lc.functionName };
  }

  async function doReview() {
    if (problem || busy) return;
    setBusy(true);
    setError("");
    try {
      const who = w.capture();
      let link = uri;
      if (uriMode === "host") {
        setStage("Saving the token metadata…");
        link = await uploadSolTokenMeta({ name: input.name, symbol: input.symbol, description: description.trim(), image });
        if (!validUri(link)) throw new Error(`The hosted metadata link (${link}) is not https; this server cannot host it. Paste your own link instead.`);
      }
      setStage("Simulating the launch as your wallet…");
      const r = await prepare(link, who.address);
      who.check();
      setReview({ key: inputKey, link, ...r });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage("");
      setBusy(false);
    }
  }

  /** The app fee on the launch transaction's bundled legs, as a TRX transfer to the pad's own
   *  feeRecipient (read live; unreadable = no fee). Returns an error sentence, or "" when paid or
   *  nothing is due. Only called after the launch is confirmed. */
  async function payLaunchLegsFee(who: { address: string; sign: Parameters<typeof sendTrxTransfer>[4] }, received: bigint[]): Promise<string> {
    if (!info || vb === null) return "";
    if (atomic) return ""; // already paid inside the launch transaction (launchAndBuyTrxFee)
    let fee = 0n;
    try {
      const q = quoteLegs(freshCurve(vb), launchLegs.map((x) => x.amount), info.tradeFeeBps, input.taxBps);
      fee = launchLegsAppFee(q.spent, launchLegs.map((x) => x.address), who.address, received).fee;
    } catch {
      fee = 0n;
    }
    if (fee <= 0n) return "";
    let to: string | null = null;
    try { to = tronFeeRecipient((await readPadInfo(grid, cfg.pad)).feeRecipient); } catch { to = null; }
    if (!to) return "";
    try {
      setStage(`Sending the ${APP_SWAP_FEE_LABEL} app fee for the bundled wallets (${trx(fee, 4)}): confirm in TronLink…`);
      await sendTrxTransfer(grid, who.address, to, fee, who.sign);
      return "";
    } catch (e) {
      return `The ${APP_SWAP_FEE_LABEL} app fee for the bundled wallets (${trx(fee, 4)}) was not sent: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  async function doLaunch() {
    if (!review || busy || !ack) return;
    setBusy(true);
    setError("");
    try {
      const who = w.capture();
      let prepared = review.prepared;
      // Tron gives about a minute between build and broadcast: rebuild a stale transaction, and
      // stop for a fresh look if its fee limit moved materially.
      if ((prepared.tx.raw_data.expiration ?? 0) - Date.now() < 30_000) {
        setStage("Rebuilding the transaction…");
        const r = await prepare(review.link, who.address);
        if (r.prepared.fee.feeLimitSun * 4n > prepared.fee.feeLimitSun * 5n) {
          setReview({ ...review, prepared: r.prepared, fn: r.fn });
          throw new TronTxError("The estimated network cost changed. Review the new figure and confirm again.");
        }
        prepared = r.prepared;
      }
      setStage("Confirm in TronLink…");
      const receipt = await signSendConfirm(grid, prepared, who.sign, { onSent: () => setStage("Sent. Waiting for the block…") });
      const ev = decodeReceiptLogs(tronLaunchpadAbi as Abi, receipt.logs, cfg.pad).find((x) => x.eventName === "Launched");
      const token = ev ? hexToTron(String(ev.args.token)) : "";
      if (!token) throw new TronTxError(`Launched (tx ${receipt.txid.slice(0, 10)}…), but the token address could not be read from the receipt. Find it on Tronscan.`, receipt.txid);
      setReview(null);
      const plan = bundleOn && bundlePlan?.p ? bundlePlan.p : null;
      if (!plan || !info) { onLaunched(token); return; }
      // The launch legs are done: show what each wallet received, then run the follow-ups.
      const start = initialProgress(plan, true);
      const legsReceived = launchReceived(receipt.logs, token, cfg.pad, launchLegs.map((x) => x.address));
      start[0] = { ...start[0], tx: receipt.txid, received: legsReceived };
      setProgress(start);
      setLaunched({ token, ok: false });
      let followOk = true;
      if (plan.chunks.length) {
        setStage("Launched. Follow-up transactions: confirm each in TronLink…");
        const r = await runTronFollowUps({
          grid, cfg, token, createdAt: Math.floor(receipt.blockTimeMs / 1000), tradeFeeBps: info.tradeFeeBps, wallets: bundle,
          appFeeBps: appBps, progress: start, slipBps: bundleSlip, signer: who, onUpdate: setProgress,
        });
        followOk = r.ok;
      }
      // The launch transaction's bundled legs pay the app fee now that they are confirmed.
      const feeError = await payLaunchLegsFee(who, legsReceived);
      setLaunched({ token, ok: followOk && !feeError });
      if (!followOk) setError(`Launched, but a follow-up transaction failed: nothing after it was sent. The wallets marked filled hold their tokens; buy the rest from the token page's bulk buy.${feeError ? ` ${feeError}` : ""}`);
      else if (feeError) setError(feeError);
      else onLaunched(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setTick((t) => t + 1);
    } finally {
      setStage("");
      setBusy(false);
    }
  }

  const openPct = opening ? (Number(opening.tokensOutNet * 10000n / TOTAL_SUPPLY) / 100) : 0;
  const f = review?.prepared.fee;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="tron-wallet">
          <h2 id="tron-wallet" className="font-medium">Network and wallet</h2>
          {TRON_LIVE.length > 1 && (
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Tron network">
              {TRON_LIVE.map((c) => (
                <button key={c.key} type="button" role="radio" aria-checked={c.key === cfg.key} onClick={() => onChain(c.key)}
                  className={clsx("inline-flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-3 text-sm", c.key === cfg.key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}><ChainLogo bare chainKey={c.key} label={c.label} size={16} />{c.label}</button>
              ))}
            </div>
          )}
          {w.address ? <TronAccountBar cfg={cfg} w={w} balance={balance} /> : <TronConnect w={w} title="Connect TronLink" onError={setError} />}
          {info && (
            <p className="text-xs text-mut">
              {cfg.label} · platform fee {info.tradeFeeBps / 100}% on every trade (curve and SunSwap v2, any app) · launch fee {trx(info.creationFee)} · graduates into SunSwap v2 at 4x the starting virtual liquidity
            </p>
          )}
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="tron-token">
          <h2 id="tron-token" className="font-medium">Token</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" hint="Up to 32 plain characters."><input className="input mt-1" maxLength={32} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Ticker" hint="Up to 10 letters or digits."><input className="input mt-1 uppercase" maxLength={10} value={symbol} onChange={(e) => setSymbol(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase())} /></Field>
          </div>
          <div className="flex gap-2 text-xs" role="radiogroup" aria-label="Metadata">
            {([["host", "Image + description (hosted here)"], ["own", "My own metadata link"]] as const).map(([m, l]) => (
              <button key={m} type="button" role="radio" aria-checked={uriMode === m} onClick={() => setUriMode(m)}
                className={clsx("rounded-full border px-3 py-1", uriMode === m ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{l}</button>
            ))}
          </div>
          {uriMode === "host" ? (
            <>
              <Field label="Description (optional)"><textarea className="input mt-1 h-16 text-sm" maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {image && /^(https?|ipfs|ar):\/\//i.test(image) ? <img src={gatewayUrl(image)} alt="" className="h-14 w-14 rounded-xl object-cover" /> : <span className="grid h-14 w-14 place-items-center rounded-xl border border-dashed border-white/15 text-mut">+</span>}
                <div className="min-w-0 flex-1 space-y-1">
                  <button type="button" className="btn-ghost btn-sm" disabled={uploading || busy} onClick={() => fileRef.current?.click()}>{uploading ? <><TronSpinner /> Uploading…</> : "Upload image"}</button>
                  <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
                  <input className="input text-xs" placeholder="or paste an https://, ipfs:// or ar:// image link" value={image} onChange={(e) => setImage(e.target.value.trim())} />
                </div>
              </div>
              <p className="text-xs text-mut">The site stores {"{"}name, ticker, description, image{"}"} as a small JSON file; its link is written into the token. Name, ticker and link never change after launch.</p>
            </>
          ) : (
            <Field label="Metadata link (stored in the token)" hint="https://, ipfs:// or ar://: a JSON file with name, symbol, description and image, or an image.">
              <input className="input mt-1 font-mono text-xs" value={ownUri} onChange={(e) => setOwnUri(e.target.value.trim())} />
            </Field>
          )}
          <div className="space-y-1">
            <span className="text-sm text-mut">Category</span>
            <div className="flex gap-2 text-xs" role="radiogroup" aria-label="Category">
              {([[CATEGORY.MEME, "Meme (tax up to 2%)"], [CATEGORY.UTILITY, "Utility (tax up to 6%)"]] as const).map(([c, l]) => (
                <button key={c} type="button" role="radio" aria-checked={category === c} onClick={() => setCategory(c)}
                  className={clsx("rounded-full border px-3 py-1", category === c ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{l}</button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-sm text-mut">Mode</span>
            <div className="flex gap-2 text-xs">
              <span className="rounded-full border border-acc px-3 py-1 text-acc">Bonding curve</span>
              <span className="rounded-full border border-line px-3 py-1 text-mut line-through" title={TRON_V3LP_OFF_REASON} aria-disabled="true">V3 pool</span>
            </div>
            <p className="text-[11px] text-mut">{TRON_V3LP_OFF_REASON}</p>
          </div>
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="tron-tax">
          <h2 id="tron-tax" className="font-medium">Tax and anti-snipe</h2>
          <Field label="Creator tax (%)" hint={`Charged on curve trades and, after graduation, on SunSwap trades. Up to ${category === CATEGORY.UTILITY ? 6 : 2}%. Paid to you.`}>
            <input className="input mt-1" inputMode="decimal" value={taxPct || ""} placeholder="0" onChange={(e) => setTaxPct(Math.max(0, num(e.target.value)) || 0)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Launch tax (%, optional)" hint="Up to 30%, at least the creator tax; steps down to it. The extra goes to the platform treasury.">
              <input className="input mt-1" inputMode="decimal" value={launchTaxPct || ""} placeholder="0" onChange={(e) => setLaunchTaxPct(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
            <Field label="Over (hours)" hint="Up to 168 (7 days). Set both or neither.">
              <input className="input mt-1" inputMode="decimal" value={launchTaxHours || ""} placeholder="0" onChange={(e) => setLaunchTaxHours(Math.max(0, num(e.target.value)) || 0)} />
            </Field>
          </div>
          <p className="text-xs text-mut">Your own opening buy pays only the creator tax, never the launch tax.</p>
        </section>

        <section className="glass space-y-3 p-4" aria-labelledby="tron-liq">
          <h2 id="tron-liq" className="font-medium">Liquidity</h2>
          <Field label="Starting virtual liquidity (TRX)"
            hint={info ? `${(info.minVirtualBase / SUN).toLocaleString("en-US")} to ${(info.maxVirtualBase / SUN).toLocaleString("en-US")} TRX, whole TRX. Default ${(info.defaultVirtualBase / SUN).toLocaleString("en-US")}${px > 0 ? ` (about ${usd(Number(info.defaultVirtualBase / SUN) * px)})` : ""}. Virtual: no TRX leaves your wallet for it.` : "Reading the pad's bounds…"}>
            <input className="input mt-1" inputMode="numeric" value={vbText} onChange={(e) => setVbText(e.target.value.replace(/[^\d]/g, ""))} aria-invalid={!!vbProblem} />
          </Field>
          {!info?.v3lpOff && <div className="space-y-1">
            <span className="text-sm text-mut">LP at graduation</span>
            <div className="flex gap-2 text-xs" role="radiogroup" aria-label="LP mode">
              {([[LP_MODE.BURN, "Burn (forever)"], [LP_MODE.LOCK, "Lock (fees claimable)"]] as const).map(([m, l]) => (
                <button key={m} type="button" role="radio" aria-checked={lpMode === m} onClick={() => setLpMode(m)}
                  className={clsx("rounded-full border px-3 py-1", lpMode === m ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{l}</button>
              ))}
            </div>
          </div>}
          {info?.v3lpOff && <p className="text-[11px] text-mut"><span className="text-sm text-mut">LP at graduation: </span>{TRON_LP_LOCK_DISCLOSURE}. There is no burn or creator-chosen lock on this pad.</p>}
          {lpMode === LP_MODE.LOCK && !info?.v3lpOff && (
            <Field label="Lock for" hint="At least 90 days, counted from graduation.">
              <DurationSelect className="mt-1" label="LP lock length" value={lockPick} onChange={setLockPick} minDays={MIN_LOCK / 86400} custom="days" summary="length" />
            </Field>
          )}
          <div className="flex gap-2 text-xs" role="radiogroup" aria-label="Opening buy">
            {([[false, "Opening buy (my wallet)"], [true, "Bundle: up to 200 wallets"]] as const).map(([v, l]) => (
              <button key={String(v)} type="button" role="radio" aria-checked={bundleOn === v} disabled={busy} onClick={() => setBundleOn(v)}
                className={clsx("rounded-full border px-3 py-1", bundleOn === v ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>{l}</button>
            ))}
          </div>
          {!bundleOn ? (
            <Field label="Opening buy (TRX, optional)" hint="Bought for you in the launch transaction itself, so nobody can buy before you.">
              <input className="input mt-1" inputMode="decimal" value={openingBuy} placeholder="0" onChange={(e) => setOpeningBuy(e.target.value.replace(/[^\d.]/g, ""))} />
            </Field>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-mut">
                The first {bundleCap.atLaunch} wallets buy inside the launch transaction itself (nobody can buy before them; they pay only the creator tax).
                {bundlerReady ? ` The rest follow in transactions of ${bundleCap.perChunk}, each re-quoted right before you sign it, at the token's current tax.` : bundlerReady === false ? ` ${BUNDLER_GATE_TEXT}` : " Checking the bundler…"}
                {atomic
                  ? ` Every bundled wallet pays the ${appFeeLine(appBps as number).toLowerCase()} on top of the token's on-chain platform fee, inside the same transaction as its buy (the launch transaction and each follow-up).`
                  : ` Bundled wallets pay the ${APP_SWAP_FEE_LABEL} app fee on top of the token's on-chain platform fee: in each follow-up transaction, and for the launch transaction's wallets as one TRX transfer right after the launch.`}
              </p>
              <BundleWallets
                chainLabel={cfg.label} native="TRX" decimals={6} isAddress={isTronAddress} addressHint="TXYZ…" caseSensitive
                generate={generateTronBurner} capacity={bundleCap} onChange={setBundle} projection={bundleProjection} progress={progress}
                keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={busy} fileStem={`tron-${symbol.trim() || "launch"}`}
              />
              {bundle.length > (bundlePlan?.p?.launch.length ?? 0) && (
                <div className="flex items-center gap-1 text-[11px] text-mut">
                  <span className="mr-1">Follow-up slippage per wallet</span>
                  {TRON_SLIPPAGE.map((b) => (
                    <button key={b} type="button" disabled={busy} onClick={() => setBundleSlip(b)} aria-pressed={bundleSlip === b}
                      className={clsx("rounded-md border px-1.5 py-0.5", bundleSlip === b ? "border-acc/50 bg-acc/10 text-acc" : "border-white/10 hover:text-fg")}>{b / 100}%</button>
                  ))}
                </div>
              )}
              {bundlePlan?.p && (
                <p className="text-[11px] text-mut">
                  Network cost, roughly: launch {(launchEnergy(bundlePlan.p.launch.length) / 1e6).toFixed(1)}M energy
                  {bundlePlan.p.chunks.length > 0 && ` + follow-ups ${(bundlePlan.p.chunks.reduce((a, c) => a + chunkEnergy(c.length), 0) / 1e6).toFixed(1)}M`}
                  {" "}(100 sun per energy burned if none is staked).
                </p>
              )}
            </div>
          )}
          {opening && <p className="text-xs text-mut">Buys {formatUnits(opening.tokensOutNet, 18, 0)} tokens ({openPct.toFixed(2)}% of supply) for {trx(opening.baseSpent, 4)} incl. the {info ? info.tradeFeeBps / 100 : 1}% platform fee{opening.refund > 0n ? `; ${trx(opening.refund, 4)} comes back` : ""}{opening.graduates ? ", and fills the curve: it graduates in the same transaction" : ""}.</p>}
        </section>
      </div>

      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="tron-preview">
          <h2 id="tron-preview" className="font-medium">What buyers will see</h2>
          {vbTrx > 0 ? (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-mut">Starting market cap</dt><dd className="font-medium tabular-nums">{Math.round(startMcap).toLocaleString("en-US")} TRX{px > 0 && <span className="block text-xs text-mut">{usd(startMcap * px)}</span>}</dd></div>
              <div><dt className="text-mut">Real liquidity at start</dt><dd className="font-medium tabular-nums">0 TRX</dd></div>
              <div><dt className="text-mut">Raise to graduate</dt><dd className="font-medium tabular-nums">{Math.round(gradRaise).toLocaleString("en-US")} TRX{px > 0 && <span className="block text-xs text-mut">{usd(gradRaise * px)}</span>}</dd></div>
              <div><dt className="text-mut">Market cap at graduation</dt><dd className="font-medium tabular-nums">{Math.round(gradMcap).toLocaleString("en-US")} TRX{px > 0 && <span className="block text-xs text-mut">{usd(gradMcap * px)}</span>}</dd></div>
            </dl>
          ) : <p className="text-sm text-mut">Enter the starting virtual liquidity.</p>}
          <p className="text-xs text-mut">
            {supplyBps ? `${platformSupplyLine(supplyBps)}. ` : ""}800M of the 1B supply sells along the curve; when it sells out, the raised TRX and 190M tokens become a SunSwap v2 pool
            whose LP is {info?.v3lpOff ? `locked ${TRON_LP_LOCK_DISCLOSURE.replace(/^LP locked /, "")}` : lpMode === LP_MODE.BURN ? "burned (locked forever)" : `locked for ${lockDays} days`}.
          </p>
          {info && (
            <p className="text-xs font-medium">
              {feeDisclosure(info.tradeFeeBps, input.taxBps)} The token charges both on chain, on the curve and on its SunSwap v2 pair, through any router or aggregator; the platform fee can only ever be lowered.
              {input.launchTaxBps > input.taxBps ? ` During the anti-snipe window the creator tax starts at ${input.launchTaxBps / 100}% and steps down; the extra goes to the platform.` : ""}
              {shareBps !== null ? ` ${platformShareLine(shareBps)}.` : ""}
              {atomic ? ` ${appFeeLine(appBps as number)} on trades made through this app, taken in the same transaction.` : ""}
            </p>
          )}
        </section>

        {w.address && !problem && (
          <p className="text-xs text-mut">This launch sends {trx(cost, 4)}{info && info.creationFee > 0n ? ` (${trx(info.creationFee)} launch fee${openSun ? ` + ${trx(openSun, 4)} opening buy` : ""})` : ""}, plus network fees shown on review.</p>
        )}
        {w.address && !problem && bundleOn && launchLegFee > 0n && (
          <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-xs">
            <div className="flex justify-between"><span className="text-mut">Bundled wallets in the launch transaction</span><span className="num">{trx(launchLegSun, 4)}</span></div>
            <div className="flex justify-between"><span className="text-mut">{atomic ? `${appFeeLine(appBps as number)} (in the launch transaction)` : `App fee ${APP_SWAP_FEE_LABEL} (one TRX transfer after the launch)`}</span><span className="num">{trx(launchLegFee, 4)}</span></div>
          </div>
        )}
        {w.address && !problem && openFee > 0n && (
          <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-xs">
            <div className="flex justify-between"><span className="text-mut">{appFeeLine(appBps as number)} on the opening buy (in the launch transaction)</span><span className="num">{trx(openFee, 4)}</span></div>
          </div>
        )}
        {w.address && !problem && bundleOn && followSun > 0n && (
          <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-xs">
            <div className="flex justify-between"><span className="text-mut">Follow-up buys</span><span className="num">{trx(followSun, 4)}</span></div>
            <div className="flex justify-between"><span className="text-mut">{atomic ? appFeeLine(appBps as number) : `App fee ${APP_SWAP_FEE_LABEL}`} (sent with each follow-up)</span><span className="num">{trx(followFee, 4)}</span></div>
            <div className="flex justify-between font-medium"><span>Follow-ups total</span><span className="num">{trx(followCost, 4)}</span></div>
          </div>
        )}
        {w.address && !problem && bundleOn && (
          <p className="text-[11px] text-mut">The token&apos;s on-chain platform fee and creator tax are paid inside each buy, separately from the app fee.</p>
        )}
        {short && <p className="text-xs text-warn">Your wallet holds less TRX than this launch sends{launchLegFee + openFee > 0n ? " plus the app fee" : ""}.</p>}
        {launched && (
          <div className="space-y-2 rounded-lg border border-white/[0.06] bg-black/20 p-3 text-xs">
            <p className={launched.ok ? "text-acc" : "text-mut"}>{launched.ok ? "Launched and every bundle wallet filled." : "Launched. Follow-up progress is shown in the bundle list."}</p>
            <button type="button" className="btn-ghost btn-sm" onClick={() => onLaunched(launched.token)}>Open the token page</button>
          </div>
        )}
        {problem && <p className="rounded border border-warn/40 p-3 text-sm text-warn" role="alert">{problem}</p>}
        {review && f && (
          <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-3 text-xs" aria-live="polite">
            <p className="font-medium text-fg">Simulated OK as your wallet ({review.fn})</p>
            <div className="flex justify-between"><span className="text-mut">Energy</span><span className="num">{f.energy.toLocaleString("en-US")}</span></div>
            <div className="flex justify-between"><span className="text-mut">TRX burned for it (if you have no staked energy)</span><span className="num">{trx(f.energyBurnSun, 3)}</span></div>
            <div className="flex justify-between"><span className="text-mut">Bandwidth (if the free daily allowance is used)</span><span className="num">≈ {trx(f.bandwidthSun, 3)}</span></div>
            <div className="flex justify-between"><span className="text-mut">Fee limit (most it can burn)</span><span className="num">{trx(f.feeLimitSun, 2)}{f.capped ? " (capped)" : ""}</span></div>
            <div className="flex justify-between"><span className="text-mut">TRX sent with it</span><span className="num">{trx(review.prepared.spec.callValue ?? 0n, 4)}</span></div>
            <div className="mt-2 space-y-1.5 rounded border border-warn/40 bg-warn/10 p-2.5 text-warn" role="note">
              <p className="font-medium">{RIGHTS_DISCLOSURE}</p>
              <p className="text-[11px] leading-relaxed">The pad&apos;s admin can move this launch&apos;s creator tax and LP-lock fee rights to another receiver or to a community vault that pays holders. If the LP lock is reassigned it becomes locked forever.</p>
              {shareBps !== null && <p className="text-[11px] leading-relaxed">{platformShareLine(shareBps)}: it is taken from every creator-tax payout, before the creator (or whoever the platform names) receives the rest.</p>}
              {info?.v3lpOff && <p className="text-[11px] font-medium leading-relaxed">{TRON_LP_LOCK_DISCLOSURE}.</p>}
              {supplyBps ? <p className="text-[11px] leading-relaxed">{platformSupplyLine(supplyBps)}.</p> : null}
              <label className="flex items-center gap-2 text-[11px] text-fg">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand
              </label>
            </div>
          </div>
        )}
        {stage && <p className="flex items-center gap-2 text-xs text-mut"><TronSpinner /> {stage}</p>}
        {error && <p className="rounded border border-danger/40 p-3 text-sm text-danger" role="alert">{error}</p>}
        {!w.address ? (
          <button type="button" className="btn btn-primary w-full" disabled>Connect TronLink to launch</button>
        ) : !review ? (
          <button type="button" className="btn btn-primary w-full" disabled={!!problem || busy || w.wrongNetwork} onClick={doReview}>
            {busy ? <span className="inline-flex items-center gap-2"><TronSpinner /> Reviewing…</span> : `Review launch of ${symbol.trim() || "token"}`}
          </button>
        ) : (
          <button type="button" className="btn btn-primary w-full" disabled={busy || w.wrongNetwork || !ack} onClick={doLaunch}>
            {busy ? <span className="inline-flex items-center gap-2"><TronSpinner /> Launching…</span> : `Sign and launch ${symbol.trim()} on ${cfg.label}`}
          </button>
        )}
        <p className="text-xs text-mut">
          TronLink signs once. The transaction is simulated as your wallet before it opens, and the signed bytes are checked before they are sent.
          {" "}<a className="text-acc hover:underline" href={tronExplorerUrl(cfg, "address", cfg.pad)} target="_blank" rel="noreferrer">Pad ↗</a>
        </p>
      </div>
    </div>
  );
}
