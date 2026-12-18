"use client";
import { Close } from "@/components/icons";
import { walletError } from "@/lib/client/walletError";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { SN_SWAP_FEE_BPS, MAX_DEV_BUY_PCT, MAX_TAX_BURN_BPS, MEME_TAX_CAP_BPS, MIN_START_MCAP_USD, OWNER_MIN_START_MCAP_USD, UTILITY_TAX_CAP_BPS, voyager } from "@/lib/starknet/constants";
import { LAUNCH_PAIRS } from "@/lib/starknet/launchPairs";
import { TAX_STEPS, MEME_TAX_MAX_PCT, holderStepOf, kindForTax, mcapStops, pairRows, stopIndexOf, taxChoice, v6Buckets } from "@/lib/starknet/launchSimple";
import { STARKPAD_TOKEN } from "@/lib/starknet/featuredScrub";
import { HOLDER_SHARES, PROTECTION, V5, type ProtectionKey } from "@/lib/starknet/v2";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, executeStarknet, signCommunity } from "@/lib/client/communityWallets";
import { cleanProfile, profileTypedData, type TokenProfile } from "@/lib/starknet/profile";
import { fmtUnits, postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { fmtBps, fmtInt, fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { snAddress } from "@/lib/starknet/encode";
import { bpsLabel } from "@/lib/appFee";
import { StarknetConnect } from "./StarknetConnect";
import { usePairingPrice, usePairingReport } from "@/components/PairingPicker";
import { THIN_WARNING, depthTier, type DepthTier } from "@/lib/pairing";
import { LearnMore } from "@/components/LearnMore";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { TokenBasics } from "./TokenBasics";
import { LaunchSuccess } from "./LaunchSuccess";
import { COPY, firstBuyMath, floorSig, humanizeLaunchError, nameError, startCapError, supplyError, tickerError } from "@/lib/starknet/launchRules";
import { BUYBACK_UI_ON, V7, EARLY_PRESET } from "@/lib/starknet/v7";
import { protectedLookalike } from "@/lib/starknet/tokenSearch";
import { DEFAULT_PRESET, bpsPct, buybackPctFor, presetOnModeChange, presetParams, tradeSplit, v7UiOn, tradeSummary, type PresetParams, DEFAULT_SPLIT_PRESET, readSplit, setSplitBucket, splitErrors, splitFromPreset, splitPayload, splitSummary, type SplitKey } from "@/lib/starknet/launchPresets";
import { BuybackSplitPreview } from "./BuybackSplitPreview";
import { PairSelect } from "./PairSelect";
import { FeeSplitPicker } from "./FeeSplitPicker";
import { SnipeTaxControls } from "./SnipeTax";
import { SNIPE_FORM_DEFAULT, snipeFormOut, type SnipeForm } from "@/lib/starknet/snipeTax";
import { type FeeSplit as SplitValue } from "@/lib/starknet/feeSplit";
import { directReview } from "@/lib/starknet/launcherFlow";
import { LaunchReview } from "./LaunchReview";
import { X_LAUNCH_ON, X_NOTICE, directPrefillFromSearch } from "@/lib/starknet/xLaunch";
import { STARKPAD_FEES, STARKPAD_FEES_V2_ON } from "@/lib/starknet/feeSchedule";
import { XLaunchHelper } from "./curve/XLaunchHelper";
import { SECTION_TITLE, changedCounts, openSections, sectionErrors, sectionSummaries, type LaunchKnobs, type SectionKey } from "@/lib/starknet/launchSections";

// (moved to the shared basics; still exported here for the pages that import it from this file)
export { toLogo } from "./TokenBasics";

interface Plan {
  calls: { contract_address: string; entry_point: string; calldata: string[] }[];
  token: string;
  quote: { symbol: string; decimals: number };
  price: { startMcapUsd: number; startPriceQuote: number; tokenIsToken0: boolean };
  supplyRaw: string;
  pooledRaw: string;
  devBuyRaw: string;
  quoteUsd: number;
  version?: 1 | 2;
  v2?: { protection: ProtectionKey; holdersBps: number; platformBps: number };
  /** Tokens the opening buy gets (the server's figure: dry run, or exact math for a new account). */
  devBuyOut?: string;
  /** STARKPad's fee in this launch, raw: tokens (share of supply) + quote (share of the opening buy). */
  /** quote/buyBps: the app swap fee on the opening buy (a swap); tokens/bps: the launch fee on the supply. */
  platformFee?: { bps: number; tokens: string; quote: string; buyBps?: number } | null;
  serverTime?: number;
  /** Locker v5: the platform can reassign the creator share / tax receiver (disclosed below). */
  takeover?: boolean;
  /** Allocations past the launch transaction's capacity: transfer multicalls signed after it lands. */
  allocFollowUps?: { contract_address: string; entry_point: string; calldata: string[] }[][];
  /** Allocation wallets in the launch transaction itself (follow-up batch i starts after allocInTx + i * 100). */
  allocInTx?: number;
  /** Fee locker + a marketing wallet: set in a SECOND transaction once the launch lands (its id is only known then). */
  feeWalletFollowUp?: { locker: string; feeWallet: string } | null;
  /** Fee-locker launches: the pool fee, and on v7 the buyback share of the base the launch really got. */
  onchainFee?: { poolFeeBps: number; buybackBps?: number } | null;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number; tokensToCreator: string; quoteSpent: string };
}

type Stage = "" | "preview" | "sign" | "landing" | "listing";
const STAGE_LABEL: Record<Exclude<Stage, "">, string> = { preview: "Checking…", sign: "Confirm in your wallet…", landing: "Landing on Starknet…", listing: "Listing…" };
const MAX_ALLOC_WALLETS = 200;

/**
 * Launch on Starknet in three steps: name it, pick a reward preset (Rewards / Community / Creator / Utility,
 * lib/starknet/launchPresets.ts), review and launch; every other knob sits in Advanced, collapsed. ONE transaction from the creator's wallet
 * deploys the OpenZeppelin token (renounced), opens the Ekubo pool at the chosen cap with the
 * pooled supply locked forever, and runs the optional opening buy. Dry-run before the wallet opens.
 */
export function LaunchForm({ onLaunched, feeBps = 0, swapBps, supplyBps = 0, v2 = false, platformBps = 2000, owner = "", onchainFee = null }: { onLaunched?: () => void; feeBps?: number; /** the server's Starknet swap rate (board stats); the default until it lands */ swapBps?: number; supplyBps?: number; v2?: boolean; platformBps?: number; owner?: string; onchainFee?: { minBps: number; maxBps: number; defaultBps: number; buyback?: boolean } | null }) {
  const { conn, address } = useStarknetWallet();
  // STARKPad's own wallet: may open lower, pool less (a reserve in its multisig), buy more.
  const isOwner = !!address && !!owner && BigInt(address) === BigInt(owner);
  const minMcap = isOwner ? OWNER_MIN_START_MCAP_USD : MIN_START_MCAP_USD;
  const minPool = isOwner ? 10 : 80;
  const [reserve, setReserve] = useState({ to: "", pct: "" });
  const [feeWallet, setFeeWallet] = useState("");
  // v7 only: the anti-snipe buy tax (lib/starknet/snipeTax.ts; off by default, sent only on a v7 launch)
  const [snipe, setSnipe] = useState<SnipeForm>(SNIPE_FORM_DEFAULT);
  const toast = useToast();
  // STARKPad v7 (holders + buyback-and-burn): only with NEXT_PUBLIC_STARKPAD_BUYBACK=1 AND the server saying v7 is live
  // (onchainFee.buyback); otherwise exactly v6 (audit M1: the flag alone sent v7-only shares a v6 server refuses).
  const v7ui = v7UiOn(BUYBACK_UI_ON, v2, onchainFee);
  const [buybackPct, setBuybackPct] = useState(() => presetParams(DEFAULT_PRESET, v7ui, HOLDER_SHARES).buybackPct);
  // v7: the four-bucket fee split (holders / buyback / marketing / creator, lib/starknet/feeSplit.ts), Balanced by
  // default (= the Rewards preset's 30/30). Its holders and buyback shares also drive holdersPct / buybackPct.
  const [split, setSplitState] = useState<SplitValue>(() => splitFromPreset(DEFAULT_SPLIT_PRESET));
  const setSplit = (s: SplitValue) => {
    setSplitState(s);
    setF((x) => ({ ...x, holdersPct: s.holdersBps / 100 }));
    setBuybackPct(s.buybackBps / 100);
    setPlan(null);
    setErr("");
  };
  const splitBucket = (k: SplitKey, pct: number) => setSplit(setSplitBucket(split, k, pct * 100));
  // The Customize sections the creator opened (lib/starknet/launchSections.ts); a section holding a blocking reason
  // opens by itself (openSections), never closed by it.
  const [userOpen, setUserOpen] = useState<Partial<Record<SectionKey, boolean>>>({});
  const openSec = (k: SectionKey) => setUserOpen((o) => ({ ...o, [k]: true }));
  const [details, setDetails] = useState<TokenProfile>({});
  const [allocs, setAllocs] = useState<{ to: string; pct: string }[]>([]);
  // The fee locker (once live): STARKPad's fee on every trade ON CHAIN, at the rate picked in Advanced.
  // Defaults to the LOWEST rate: a creator has no reason to raise the platform's fee.
  const [platPick] = useState<number | null>(null); // fixed (owner 2026-12-13: "starkpad fees are stable"): no picker
  const onBps = onchainFee ? Math.min(onchainFee.maxBps, Math.max(onchainFee.minBps, platPick ?? onchainFee.minBps)) : 0;
  const onPct = onBps / 100;
  const [f, setF] = useState({ name: "", symbol: "", supply: "1000000000", poolPct: 100, quote: "STRK", startMcapUsd: "5000", devBuy: "", tier: "1" as "1" | "0.3", protection: "standard" as ProtectionKey, ...rewardFields(presetParams(DEFAULT_PRESET, v7ui, HOLDER_SHARES)) });
  // The pairing asset, its live USD price (for "≈ X STRK at $Y" under the dollar cap) and the
  // depth report the picker labels Deep / Medium / Thin.
  // LAUNCH_PAIRS: STRK, $STARKPAD (open since 2026-12-14), then the other quotes (lib/starknet/launchPairs.ts).
  const quoteToken = LAUNCH_PAIRS.find((q) => q.symbol === f.quote) ?? LAUNCH_PAIRS[0];
  const quotePrice = usePairingPrice("starknet", quoteToken.address);
  const pairing = usePairingReport("starknet");
  // Deep / Medium / Thin beside each pair (the depth report: five-minute cache).
  const tierOf = (addr: string): Exclude<DepthTier, "unknown"> | null => {
    const a = pairing.report?.assets.find((x) => { try { return BigInt(x.address) === BigInt(addr); } catch { return false; } });
    if (!a || a.depthSource === "reference") return null;
    const t = depthTier(a.depth2Usd);
    return t === "unknown" ? null : t;
  };
  const [profileFailed, setProfileFailed] = useState<null | { token: string; prof: TokenProfile; at: number; sig: unknown }>(null);
  const [retrying, setRetrying] = useState(false);
  const [fwBusy, setFwBusy] = useState(false);
  const [allocProgress, setAllocProgress] = useState("");
  const [allocPaste, setAllocPaste] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planAt, setPlanAt] = useState(0);
  const [stage, setStage] = useState<Stage>("");
  // The review step (lib/starknet/launcherFlow.ts directReview): shown after the dry run, before any wallet prompt.
  const [reviewing, setReviewing] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<{ token: string; tx: string; symbol: string; listed: boolean; version: 1 | 2; name?: string; image?: string; boughtTokens?: string; feeWallet?: { to: string; set: boolean }; rewards?: { holdersPct: number; buyback: boolean; quote: string }; split?: Pick<SplitValue, SplitKey> | null } | null>(null);
  const skew = useRef(0); // server clock - this device's clock (profile timestamps)
  const set = (k: keyof typeof f, v: string | number) => {
    setF((x) => ({ ...x, [k]: v }));
    setPlan(null);
    setErr("");
  };
  // Fees V2 (NEXT_PUBLIC_STARKPAD_FEES_V2, off by default; docs/STARKPAD_FEES_V2_PLAN.md diff A): the default pool-fee
  // tier from the schedule, set once on mount before any input. Flag off: no update, the initial state stays as it is.
  useEffect(() => {
    if (!STARKPAD_FEES_V2_ON) return;
    setF((x) => ({ ...x, tier: STARKPAD_FEES.defaultTier }));
  }, []);
  // Launch from X (NEXT_PUBLIC_STARKPAD_X_LAUNCH, off by default): ?name=&ticker=&buy= prefills the fields ONCE on
  // mount; never submits, never opens the wallet (Launch -> Review -> Confirm stays the only path). "N STRK" fills the
  // first buy as written (the form's own cap check judges it); "N% of supply" is left empty and the notice says why.
  const [xNote, setXNote] = useState<string | null>(null);
  useEffect(() => {
    if (!X_LAUNCH_ON) return;
    const p = directPrefillFromSearch(window.location.search);
    if (!p) return;
    setF((x) => ({ ...x, name: p.name, symbol: p.symbol, devBuy: x.quote === "STRK" ? p.devBuy : "" }));
    setXNote(p.note);
  }, []);
  // The board answered after the form opened and v7 turned on (or off): an untouched default preset follows the mode.
  useEffect(() => {
    const next = presetOnModeChange({ holdersPct: f.holdersPct, buybackPct, kind: f.kind, taxPct: f.taxPct, burnPct: f.burnPct }, v7ui, HOLDER_SHARES);
    if (!next) return;
    setF((x) => ({ ...x, ...rewardFields(next) }));
    setBuybackPct(next.buybackPct);
    setPlan(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v7ui]);
  /** "No tax" / "Tax" (lib/starknet/launchSimple.ts taxChoice): on starts at 1%, off clears the tax and its burn. */
  const chooseTax = (on: boolean) => {
    setF((x) => ({ ...x, ...taxChoice(on, x) }));
    setPlan(null);
    setErr("");
  };
  /** A tax step; over 2% the token must be a utility token (the server's cap), so the type follows. */
  const setTax = (pct: number) => {
    setF((x) => ({ ...x, taxPct: pct, kind: kindForTax(pct, x.kind) }));
    setPlan(null);
    setErr("");
  };
  // (the cap the pool really opens at once a plan exists: rounded UP to the tick grid)
  const curve = useMemo(() => ({ startMcapUsd: plan?.price.startMcapUsd || Math.max(Number(f.startMcapUsd) || 0, minMcap), pooledPct: Math.min(f.poolPct, 100 - (isOwner ? 0 : Math.ceil(supplyBps / 100))), poolFee: (f.tier === "0.3" ? 0.003 : 0.01) + (v2 ? f.taxPct / 100 : 0) + onPct / 100 }), [plan, f.startMcapUsd, f.poolPct, f.tier, f.taxPct, v2, supplyBps, minMcap, isOwner, onPct]);
  // The pool fee (tier + the creator's tax + the on-chain platform fee), e.g. 0.3 / 7 / 2.3, and
  // the tier's share of it.
  const poolFeePct = Number((Number(f.tier) + f.taxPct + onPct).toFixed(2));
  const mcapOk = !startCapError(f.startMcapUsd, minMcap);
  // Checked while typing, in plain words (lib/starknet/launchRules.ts), before any wallet: the server checks again.
  const outside = 100 - f.poolPct;
  const allocated = (isOwner ? Number(reserve.pct) || 0 : 0) + allocs.reduce((t, a) => t + (Number(a.pct) || 0), 0);
  const badAddr = (a: string) => !!a.trim() && !snAddress(a.trim());
  const badAlloc = allocs.findIndex((a) => badAddr(a.to));
  // the look-alike ticker block, said while typing (the server refuses it too; STARKPad's own wallet is exempt)
  const lookalike = !isOwner && (f.symbol || f.name.trim()) ? protectedLookalike(f.symbol, f.name) : "";
  const basicsErr = nameError(f.name) || tickerError(f.symbol) || (lookalike ? COPY.lookalike(lookalike) : "");
  // Who gets what of every trade (bps of the trade), for the chosen values and for each preset card.
  const tierBps = f.tier === "0.3" ? 30 : 100;
  const splitFor = (q: PresetParams) => {
    const taxBps = v2 ? Math.round(q.taxPct * 100) : 0;
    return tradeSplit({ tierBps, taxBps, holdersPct: q.holdersPct, buybackPct: v7ui ? buybackPctFor(q.holdersPct, tierBps + taxBps + onBps, q.buybackPct) : 0, v2, onchainPlatformBps: onchainFee ? onBps : null, legacyPlatformShareBps: platformBps });
  };
  const chosen: PresetParams = { holdersPct: f.holdersPct, buybackPct, kind: f.kind, taxPct: f.taxPct, burnPct: f.burnPct };
  const effBuyback = v7ui ? buybackPctFor(f.holdersPct, tierBps + Math.round(f.taxPct * 100) + onBps, buybackPct) : 0;
  const splitNow = splitFor(chosen);
  // v7: the marketing wallet's part of every trade (tradeSplit counts it in "you")
  const mktBps = v7ui ? (tierBps * split.marketingBps) / 10_000 : 0;
  const snipeOut = snipeFormOut(snipe, address ?? undefined);
  const snipeErr = v7ui ? snipeOut.error : "";
  const advErr = supplyError(f.supply) || startCapError(f.startMcapUsd, minMcap)
    || (allocated > outside + 1e-9 ? COPY.teamOver(Number(allocated.toFixed(2)), outside) : "")
    || (isOwner && badAddr(reserve.to) ? "The reserve address isn't a valid Starknet address." : "")
    || (badAlloc >= 0 ? COPY.wallet(badAlloc + 1) : "")
    || (v2 && badAddr(feeWallet) ? COPY.feeWallet : "")
    || snipeErr;
  // The first buy against the 5% cap, on the same fresh-pool math the price path uses (the pair's live USD price).
  const px = plan?.quoteUsd && plan.quote.symbol === f.quote ? plan.quoteUsd : quotePrice.usd;
  const appBps = feeBps ? Math.min(swapBps ?? SN_SWAP_FEE_BPS, feeBps) : 0;
  const appBuyBps = isOwner ? 0 : appBps;
  const buy = useMemo(() => firstBuyMath({ capQuote: px ? curve.startMcapUsd / px : 0, pooledPct: curve.pooledPct, poolFee: curve.poolFee, appFeeBps: appBuyBps, maxPct: MAX_DEV_BUY_PCT }), [px, curve, appBuyBps]);
  const devBuyNum = Number(f.devBuy) || 0;
  const buyPct = px && devBuyNum > 0 ? buy.pctOf(devBuyNum) : null;
  const buyErr = !isOwner && px && devBuyNum > buy.maxTyped ? COPY.firstBuy(MAX_DEV_BUY_PCT, floorSig(buy.maxTyped), f.quote) : "";
  // v7 fee split: validateSplit (lib/starknet/feeSplit.ts), shown inline in step 2; the first error blocks the button
  const splitErr = v7ui ? splitErrors(split)[0] ?? "" : "";
  const formErr = basicsErr || advErr || buyErr || splitErr;
  const ready = !!conn && !!f.name.trim() && !!f.symbol && !formErr && !stage;
  // Each blocking reason in the section it belongs to; that section opens by itself (never closes), so no blocking
  // reason is ever out of sight. The same reasons as advErr / splitErr, only placed.
  const teamErr = (allocated > outside + 1e-9 ? COPY.teamOver(Number(allocated.toFixed(2)), outside) : "") || (isOwner && badAddr(reserve.to) ? "The reserve address isn't a valid Starknet address." : "") || (badAlloc >= 0 ? COPY.wallet(badAlloc + 1) : "");
  const secErr = sectionErrors({
    supply: supplyError(f.supply), cap: startCapError(f.startMcapUsd, minMcap),
    team: allocated > outside + 1e-9 ? COPY.teamOver(Number(allocated.toFixed(2)), outside) : "",
    reserve: isOwner && badAddr(reserve.to) ? "The reserve address isn't a valid Starknet address." : "",
    wallet: badAlloc >= 0 ? COPY.wallet(badAlloc + 1) : "",
    feeWallet: v2 && badAddr(feeWallet) ? COPY.feeWallet : "", split: splitErr, snipe: snipeErr, firstBuy: buyErr,
  });
  const open = openSections(userOpen, secErr);

  async function preview(): Promise<Plan | null> {
    setErr("");
    setStage("preview");
    try {
      const allocations = [
        ...(isOwner && reserve.to.trim() && Number(reserve.pct) > 0 ? [{ to: reserve.to.trim(), pct: Number(reserve.pct), reserve: true }] : []),
        ...allocs.filter((a) => a.to.trim() && Number(a.pct) > 0).map((a) => ({ to: a.to.trim(), pct: Number(a.pct) })),
      ];
      // expectV2: the server refuses rather than silently building the other kind of launch.
      const p = await postJson<Plan>("/api/starknet/launch", { creator: address, ...f, supply: Number(f.supply), startMcapUsd: Number(f.startMcapUsd), allocations, expectV2: v2, ...(v2 && feeWallet.trim() ? { feeWallet: feeWallet.trim(), feeWalletAfter: true } : {}), ...(v2 && onchainFee ? { platformFeePct: onPct } : {}), ...(v7ui ? { buybackPct: effBuyback } : {}), ...(v7ui ? { split: splitPayload(split) } : {}), ...(v7ui && snipeOut.payload ? { snipe: snipeOut.payload } : {}), ...(v2 ? {} : { protection: undefined, holdersPct: undefined, kind: undefined, taxPct: undefined, burnPct: undefined }) });
      setPlan(p);
      setPlanAt(Date.now());
      if (p.serverTime) skew.current = p.serverTime - Date.now();
      if (!p.sim.ok) setErr(`Check failed: ${p.sim.revertReason ?? "unknown reason"}`);
      return p;
    } catch (e) {
      setErr((e as Error).message);
      return null;
    } finally {
      setStage("");
    }
  }

  /** Lists a landed launch; true once listed (retried; a refusal is reported, never thrown). */
  async function list(tx: string): Promise<boolean> {
    // (a pre-confirmed launch lists once it is ACCEPTED_ON_L2: a few seconds; ask every second)
    for (let i = 0; i < 60; i++) {
      try {
        const reg = await postJson<{ launch?: { token: string }; pending?: boolean }>("/api/starknet/launches", { txHash: tx });
        if (reg.launch) return true;
      } catch (e) {
        if (i >= 8) {
          toast({ kind: "err", text: `Your token is live, but listing it failed: ${(e as Error).message}` });
          return false;
        }
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    return false;
  }

  /** Saves the signed logo/links; true once saved. */
  async function saveProfile(token: string, s: { prof: TokenProfile; at: number; sig: unknown }): Promise<boolean> {
    for (let i = 0; i < 4; i++) {
      try {
        await postJson("/api/starknet/launches", { token, profile: s.prof, at: s.at, signature: s.sig });
        return true;
      } catch {
        if (i < 3) await new Promise((res) => setTimeout(res, 2500));
      }
    }
    return false;
  }

  /** The Launch button: the dry run (a fresh plan), then the review step. Nothing is signed here. */
  async function launch() {
    if (!conn) return;
    try {
      cleanProfile(details);
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    const p = !plan || Date.now() - planAt > 45_000 ? await preview() : plan;
    if (!p || !p.sim.ok) return;
    setReviewing(true);
  }

  /** The review's Confirm: sign the logo and links (no gas), then the launch transaction. */
  async function confirmLaunch() {
    if (!conn) return;
    // The profile exactly as the server will store and check it (links normalised, @handles
    // expanded): signing the raw form made every profile with a link fail its check.
    let prof: TokenProfile = {};
    try {
      prof = cleanProfile(details);
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    // A preview older than 45 s is rebuilt: the position id and the quote price must be current.
    const p = !plan || Date.now() - planAt > 45_000 ? await preview() : plan;
    if (!p || !p.sim.ok) return;
    // The logo and links are signed FIRST (one message, no gas), so nothing is left to do after
    // the launch: a second prompt after the transaction was easy to miss, and the logo was lost.
    const hasProfile = Object.values(prof).some((v) => v && String(v).trim());
    let signed: { prof: TokenProfile; at: number; sig: unknown } | null = null;
    if (hasProfile) {
      try {
        setStage("sign");
        await ensureStarknetMainnet(conn);
        const at = Date.now() + skew.current; // the server's clock, not this device's
        signed = { prof, at, sig: await signCommunity(conn, "", { typed: profileTypedData(p.token, prof, at), nonce: "" }) };
      } catch (e) {
        const m = walletError(e);
        if (/reject|denied|cancel|abort/i.test(m)) {
          toast({ kind: "err", text: "Launch cancelled - nothing was sent." });
          setStage("");
          return;
        }
        toast({ kind: "err", text: `Your wallet couldn't sign the logo and links (${m}). Launching without them; you can add them after.` });
      }
    }
    let tx = "";
    try {
      setStage("sign");
      tx = await executeStarknet(conn, p.calls);
      setStage("landing");
      const r = await waitStarknetTx(tx);
      if (r.state === "reverted") throw new Error(`Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was created.`);
      if (r.state === "timeout") throw new Error(`Still pending. Track it: ${voyager("tx", tx)}`);
    } catch (e) {
      const m = walletError(e);
      const cancelled = /reject|denied|cancel|abort/i.test(m);
      toast({ kind: "err", text: cancelled ? "Launch cancelled - nothing was sent." : m });
      setErr(cancelled ? "" : m);
      setStage("");
      return;
    }
    // Landed: from here on it is a success, whatever listing or the profile do.
    setStage("listing");
    const listed = await list(tx);
    // Allocations past the launch transaction: one transfer multicall per chunk, in order; a
    // failure stops here (nothing further is signed) and says how far it got.
    const ups = p.allocFollowUps ?? [];
    for (let i = 0; i < ups.length; i++) {
      try {
        setAllocProgress(`Allocations ${i + 1}/${ups.length}: confirm in your wallet…`);
        const h = await executeStarknet(conn, ups[i]);
        setAllocProgress(`Allocations ${i + 1}/${ups.length}: landing…`);
        const r2 = await waitStarknetTx(h);
        if (r2.state !== "succeeded") throw new Error(r2.state === "reverted" ? `reverted${r2.reason ? `: ${r2.reason}` : ""}` : "still pending");
      } catch (e) {
        toast({ kind: "err", text: `Allocations stopped at batch ${i + 1} of ${ups.length} (${walletError(e)}). The launch and the first ${(p.allocInTx ?? 60) + i * 100} wallets are done; the rest still hold nothing.` });
        break;
      }
    }
    setAllocProgress("");
    const saved = signed && listed ? await saveProfile(p.token, signed) : !signed;
    if (signed && !saved) setProfileFailed({ token: p.token, ...signed });
    const bought = p.devBuyOut ? BigInt(p.devBuyOut) : 0n;
    setDone({ token: p.token, tx, symbol: f.symbol.toUpperCase(), listed, version: p.version ?? 1, name: f.name, image: prof.image, boughtTokens: bought >= 10n ** 18n ? fmtUnits(bought, 18, 0) : undefined, ...(p.feeWalletFollowUp ? { feeWallet: { to: p.feeWalletFollowUp.feeWallet, set: false } } : {}), ...(p.version === 2 ? { rewards: { holdersPct: f.holdersPct, buyback: !!p.onchainFee?.buybackBps, quote: p.quote.symbol } } : {}), split: readSplit((p as { split?: unknown }).split) ?? (v7ui ? split : undefined) });
    toast({ kind: "ok", text: `$${f.symbol.toUpperCase()} is live on Starknet` });
    onLaunched?.();
    setStage("");
  }

  /** Step 2 of a fee-locker launch with a marketing wallet: the set_creator call (built from the landed receipt), signed now. */
  async function setFeeWalletNow() {
    if (!conn || !done?.feeWallet || fwBusy) return;
    setFwBusy(true);
    try {
      let r: { pending?: true; calls?: Plan["calls"]; sim?: { ok: boolean; revertReason?: string } } = { pending: true };
      for (let i = 0; i < 20 && r.pending; i++) {
        r = await postJson<typeof r>("/api/starknet/launch", { action: "feeWallet", txHash: done.tx, feeWallet: done.feeWallet.to });
        if (r.pending) await new Promise((res) => setTimeout(res, 1500));
      }
      if (r.pending || !r.calls) throw new Error("The launch isn't readable yet. Try again in a minute.");
      if (r.sim && !r.sim.ok) throw new Error(humanizeLaunchError(`Check failed: ${r.sim.revertReason ?? "unknown reason"}`));
      const h = await executeStarknet(conn, r.calls);
      const w = await waitStarknetTx(h);
      if (w.state !== "succeeded") throw new Error(w.state === "reverted" ? `Reverted${w.reason ? `: ${w.reason}` : ""}.` : `Still pending. Track it: ${voyager("tx", h)}`);
      setDone({ ...done, feeWallet: { ...done.feeWallet, set: true } });
      toast({ kind: "ok", text: "Fee wallet set" });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - your fees go to your creator wallet until you set it." : humanizeLaunchError(m) });
    } finally {
      setFwBusy(false);
    }
  }

  if (done)
    return (
      <LaunchSuccess token={done.token} tx={done.tx} symbol={done.symbol} name={done.name} image={done.image} href={`/terminal/${done.token}?chain=starknet`} rewards={done.rewards} split={done.split} bundleHref={`/starknet/bundle?token=${done.token}`}
        subtitle={done.version === 2 ? "No owner · pool open · liquidity locked forever · holders earn from every trade" : "Renounced · pool open · liquidity locked forever"}
        onAnother={() => { setDone(null); setPlan(null); setReviewing(false); setDetails({}); setF((x) => ({ ...x, name: "", symbol: "", devBuy: "" })); }}>
        {done.boughtTokens && <p className="mt-2 text-xs text-fg/90">Your first buy: {done.boughtTokens} ${done.symbol}</p>}
        {done.feeWallet && (
          <div className="mt-3 rounded-xl border border-[#EC796B]/30 bg-[#EC796B]/[0.06] p-3 text-left text-xs" data-fee-wallet-step>
            {done.feeWallet.set ? (
              <p className="text-fg/90">Step 2 done: your fees go to {shortAddr(done.feeWallet.to)}.</p>
            ) : (
              <>
                <p className="font-semibold text-fg">Step 2: Set your fee wallet</p>
                <p className="mt-1 text-mut">One more transaction sends your fee share to {shortAddr(done.feeWallet.to)}. Until you set it, your fees go to your creator wallet.</p>
                <button type="button" disabled={fwBusy || !conn} className="btn-primary btn-sm mt-2 w-full justify-center" onClick={setFeeWalletNow}>{fwBusy ? "Confirm in your wallet…" : "Set your fee wallet"}</button>
              </>
            )}
          </div>
        )}
        {!done.listed && (
          <button type="button" disabled={retrying} className="mt-3 block w-full text-xs text-[#EC796B] hover:underline disabled:opacity-50" onClick={async () => {
            setRetrying(true);
            const ok = await list(done.tx);
            if (ok) {
              setDone({ ...done, listed: true });
              if (profileFailed && (await saveProfile(profileFailed.token, profileFailed))) setProfileFailed(null);
            }
            setRetrying(false);
          }}>{retrying ? "Listing…" : "It's live on chain but not listed yet: list it now"}</button>
        )}
        {profileFailed && done.listed && (
          <button type="button" disabled={retrying} className="mt-3 block w-full text-xs text-[#EC796B] hover:underline disabled:opacity-50" onClick={async () => {
            setRetrying(true);
            try {
              if (await saveProfile(profileFailed.token, profileFailed)) {
                setProfileFailed(null);
                toast({ kind: "ok", text: "Logo and links saved" });
                return;
              }
              // The saved signature was refused (too old): sign again, now.
              await ensureStarknetMainnet(conn!);
              const at = Date.now() + skew.current;
              const sig = await signCommunity(conn!, "", { typed: profileTypedData(profileFailed.token, profileFailed.prof, at), nonce: "" });
              if (await saveProfile(profileFailed.token, { prof: profileFailed.prof, at, sig })) {
                setProfileFailed(null);
                toast({ kind: "ok", text: "Logo and links saved" });
              } else toast({ kind: "err", text: "The logo couldn't be saved. Try again in a minute." });
            } catch (e) {
              toast({ kind: "err", text: walletError(e) });
            } finally {
              setRetrying(false);
            }
          }}>{retrying ? "Saving…" : "Save the logo and links now"}</button>
        )}
      </LaunchSuccess>
    );

  const devBuyOut = plan?.devBuyOut ? BigInt(plan.devBuyOut) : 0n;
  // no pool-depth note for $STARKPAD (owner 2026-12-14: "no need to show for starkpad thin pool")
  const quoteTier = tierOf(quoteToken.address);
  const capUsd = Number(f.startMcapUsd);
  // The starting cap is a slider on fixed stops (owner 2026-12-13: "a slider, rather than typing numbers").
  const stops = mcapStops(minMcap);
  const mcapIdx = stopIndexOf(f.startMcapUsd, stops);
  const taxIdx = Math.max(0, (TAX_STEPS as readonly number[]).indexOf(f.taxPct));
  // The trading fee, one name everywhere: the whole pool fee and who gets what of it (v2 launches).
  const r2 = (v: number) => Number(v.toFixed(2));
  const tradeLine = splitNow.holders !== null ? `${poolFeePct}% trading fee: ${[splitNow.platform && `${bpsPct(splitNow.platform)} STARKPad`, splitNow.you - mktBps && `${bpsPct(splitNow.you - mktBps)} you`, mktBps && `${bpsPct(mktBps)} marketing`, splitNow.holders && `${bpsPct(splitNow.holders)} holders`, splitNow.buyback && `${bpsPct(splitNow.buyback)} buyback and burn`].filter(Boolean).join(", ")}` : `${f.tier}% trading fee`;
  const supplyShare = plan?.platformFee?.bps ? plan.platformFee.bps / 100 : !isOwner && supplyBps ? supplyBps / 100 : 0;
  const fundsLine = plan?.sim.ok ? (plan.sim.simulated ? `Network fee only, about ${plan.sim.feeStrk.toFixed(3)} STRK` : "Network fee only, set by your wallet") : "Network fee only: -";
  // The two toggles: settings changed from the default and the line each shows while closed (lib/starknet/launchSections.ts).
  const defParams = presetParams(DEFAULT_PRESET, v7ui, HOLDER_SHARES);
  const defSplit = splitFromPreset(DEFAULT_SPLIT_PRESET);
  const walletsN = allocs.filter((a) => a.to.trim() || a.pct).length + (isOwner && reserve.to.trim() ? 1 : 0);
  const knobs: LaunchKnobs = { holdersPct: f.holdersPct, buybackPct: v7ui ? effBuyback : 0, marketingBps: v7ui ? split.marketingBps : 0, feeWallet, platformBps: onBps, supply: f.supply, customPrice: Number(f.startMcapUsd) !== 5000, wallets: walletsN, kind: f.kind, taxPct: f.taxPct, burnPct: f.burnPct, protection: f.protection, startPreset: "pump", tier: f.tier, firstBuy: f.devBuy };
  const defKnobs: LaunchKnobs = { holdersPct: v7ui ? defSplit.holdersBps / 100 : defParams.holdersPct, buybackPct: v7ui ? defSplit.buybackBps / 100 : 0, marketingBps: v7ui ? defSplit.marketingBps : 0, feeWallet: "", platformBps: onchainFee ? onchainFee.minBps : 0, supply: "1000000000", customPrice: false, wallets: 0, kind: defParams.kind, taxPct: defParams.taxPct, burnPct: defParams.burnPct, protection: "standard", startPreset: "pump", tier: "1", firstBuy: "" };
  const changed = changedCounts(knobs, defKnobs);
  const summary = sectionSummaries(knobs, { startUsd: mcapOk ? capUsd : 0, quote: f.quote, protectMins: v2 && f.protection !== "off" ? PROTECTION[f.protection].secs / 60 : 0, v2 });
  const toggle = (k: SectionKey) => setUserOpen((o) => ({ ...o, [k]: !open[k] }));
  /** Opens a toggle and moves focus into it. */
  const goTo = (k: SectionKey, focusId?: string) => { openSec(k); requestAnimationFrame(() => (focusId ? document.getElementById(focusId) : document.getElementById(`sp-sec-${k}`))?.focus()); };
  // What you get from the optional first buy: the plan's exact figure once read, else the share of supply.
  const getLine = devBuyNum > 0 ? (devBuyOut >= 10n ** 18n ? `${fmtUnits(devBuyOut, 18, 0)} $${(f.symbol || "TICKER").toUpperCase()}` : buyPct === null ? "-" : `About ${buyPct < 0.01 ? "<0.01" : r2(buyPct)}% of supply`) : "No first buy";
  // The summary card (what you pay, what you get): beside the form on desktop, above the button on phones. No charts.
  const summaryCard = (
    <CostBox title="Summary" rows={[
      ["Opens at", mcapOk && capUsd > 0 ? fmtUsd(capUsd) : "-"],
      ["To launch", fundsLine, plan?.sim.ok ? undefined : "Read when you connect your wallet"],
      ...(devBuyNum > 0 ? [["Your first buy", `${f.devBuy} ${f.quote}${appBuyBps ? ` + ${bpsLabel(appBuyBps)} app fee` : ""}`] as Row] : []),
      ["You get", getLine],
      ...(supplyShare ? [["STARKPad share", `${supplyShare}% of supply`] as Row] : []),
      ["Every trade", tradeLine],
      ...(v7ui && snipeOut.payload ? [["Anti-snipe tax", `${fmtBps(snipeOut.payload.bps)} on buys, falling to 0% over ${snipeOut.payload.secs / 60} min${snipeOut.payload.whitelist.length ? ` · ${snipeOut.payload.whitelist.length} tax-free` : ""}`] as Row] : []),
    ]}>
      <p className="text-[11px] text-mut">Liquidity locked forever · {v2 ? "no owner, no mint" : "ownership renounced"} · 1 transaction</p>
      {/* Locker v5 launches: the platform's takeover power, disclosed before anything is signed. */}
      {v2 && (!!V5 || plan?.takeover) && <p className="text-[11px] text-mut"><span className="font-semibold text-fg">Heads up:</span> STARKPad can move this token&apos;s creator fees (for example to holders if the creator leaves). <LearnMore to="takeover" /></p>}
    </CostBox>
  );
  // The review step's model once a plan is checked (lib/starknet/launcherFlow.ts).
  const prot = v2 ? { secs: PROTECTION[f.protection].secs, maxWalletBps: PROTECTION[f.protection].maxWalletBps, maxTxBps: PROTECTION[f.protection].maxTxBps } : null;
  const reviewModel = reviewing && plan?.sim.ok ? directReview({
    name: f.name, symbol: f.symbol, quote: plan.quote.symbol, opensAt: plan.price.startMcapUsd > 0 ? fmtUsd(plan.price.startMcapUsd) : "-", supply: fmtInt(f.supply), poolPct: f.poolPct, tier: f.tier,
    firstBuy: devBuyNum > 0 ? `${f.devBuy} ${f.quote}` : "", youGet: getLine, toLaunch: fundsLine, supplyShare: supplyShare ? `${supplyShare}% of supply` : "", tradeLine,
    v2, protection: prot, kind: f.kind, taxPct: v2 ? f.taxPct : 0, burnPct: v2 ? f.burnPct : 0,
    holders: v2 && !v7ui ? `${f.holdersPct}% of the ${f.tier}% base fee, paid in ${f.quote}` : "", split: v7ui ? splitSummary(split) : "",
    feeWallet: plan.feeWalletFollowUp?.feeWallet ?? "", platformFee: onchainFee ? `${fmtBps(onBps)} of every trade, on chain` : "",
    snipe: v7ui && snipeOut.payload ? { bps: snipeOut.payload.bps, secs: snipeOut.payload.secs, whitelist: snipeOut.payload.whitelist.length } : null,
    wallets: walletsN, walletsPct: allocated, takeover: v2 && (!!V5 || !!plan.takeover), appFee: devBuyNum > 0 && appBuyBps ? `${bpsLabel(appBuyBps)} on your first buy` : "",
    warn: { taxBps: v2 ? Math.round(f.taxPct * 100) : 0, snipeTax: v7ui ? snipeOut.payload : null, limits: prot, openingPct: buyPct, outsidePoolPct: 100 - f.poolPct, creatorSideBps: v7ui ? split.creatorBps + split.marketingBps : undefined, ...(onchainFee ? { platformBps: onBps, platformMinBps: onchainFee.minBps } : {}) },
  }) : null;
  return (
    <div className="sp-form grid gap-5 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
      <div className="min-w-0 space-y-5">
        {/* The simplest path (owner 2026-12-13: "make things even simpler"): image, name, ticker, pair, tax or no tax,
            a starting-cap slider, Fees (tier, STARKPad's fixed fee, your split), Launch. The rest is in one closed
            Advanced toggle with good defaults; the launch style follows from these choices (no separate picker). */}
        <Step n={1} title="Your token">
          {X_LAUNCH_ON && xNote !== null && <p role="status" data-x-prefill className="mb-2 rounded-xl border border-warn/40 bg-warn/[0.06] px-3 py-2 text-xs text-warn">{X_NOTICE}{xNote ? ` ${xNote}` : ""}</p>}
          <TokenBasics id="sp-direct" name={f.name} symbol={f.symbol} onName={(v) => set("name", v)} onSymbol={(v) => set("symbol", v)} profile={details} onProfile={(fn) => { setDetails(fn); setPlan(null); }} />
          {lookalike && <p role="alert" className="mt-1.5 text-[11.5px] text-danger" data-lookalike>{COPY.lookalike(lookalike)}</p>}
        </Step>

        {X_LAUNCH_ON && <XLaunchHelper name={f.name} symbol={f.symbol} mode="direct" />}

        {/* The pair. STRK stays the default; $STARKPAD second (open since 2026-12-14; greyed only if closed by its flag). */}
        <section aria-label="Paired with" data-pair-row>
          <span id="sp-pair-label" className="text-[12px] font-medium text-mut">Paired with</span>
          <PairSelect id="sp-pair" labelledBy="sp-pair-label" value={quoteToken.address} onChange={(a) => { const q = LAUNCH_PAIRS.find((x) => x.address === a); if (q) set("quote", q.symbol); }}
            options={pairRows(LAUNCH_PAIRS, STARKPAD_TOKEN).map((q) => ({ ...q, depth: q.disabled || q.symbol.toUpperCase() === "STARKPAD" ? null : tierOf(q.address) }))} />
          {quoteTier === "thin" && quoteToken.symbol.toUpperCase() !== "STARKPAD" && <p className="mt-1.5 text-[11px] text-warn">{THIN_WARNING}</p>}
        </section>

        {/* Tax or no tax (v2 tokens only: the token itself charges it). */}
        {v2 && (
          <section aria-label="Tax" data-tax-choice>
            <span className="text-[12px] font-medium text-mut">Tax on buys and sells</span>
            <div className="mt-1 grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Tax">
              {([false, true] as const).map((on) => (
                <button key={String(on)} type="button" role="radio" aria-checked={(f.taxPct > 0) === on} onClick={() => chooseTax(on)}
                  className={clsx("min-h-[44px] rounded-lg border px-2 py-2 text-[13px] font-bold", (f.taxPct > 0) === on ? "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] text-fg hover:border-white/20")}>{on ? "Tax" : "No tax"}</button>
              ))}
            </div>
            {f.taxPct > 0 && (
              <div className="mt-2 grid grid-cols-[auto_1fr_auto] items-center gap-2 text-[11.5px]">
                <span className="text-mut">Tax</span>
                <input type="range" min={0} max={TAX_STEPS.length - 1} step={1} value={taxIdx} onChange={(e) => setTax(TAX_STEPS[Number(e.target.value)])} className="h-11 w-full accent-[#EC796B]" aria-label="Buy/sell tax" aria-valuetext={`${f.taxPct}%`} />
                <span className="num w-10 text-right">{f.taxPct}%</span>
                <span className="text-mut">Burn</span>
                <input type="range" min={0} max={MAX_TAX_BURN_BPS / 100} step={10} value={f.burnPct} onChange={(e) => set("burnPct", Number(e.target.value))} className="h-11 w-full accent-[#EC796B]" aria-label="Share of the tax burned" aria-valuetext={`${f.burnPct}%`} />
                <span className="num w-10 text-right">{f.burnPct}%</span>
              </div>
            )}
            {f.taxPct > 0 && <p className="mt-1 text-[10.5px] text-mut">Paid to you on every trade in the launch pool{f.burnPct ? `, ${f.burnPct}% of its token side burned` : ""}.{f.taxPct > MEME_TAX_MAX_PCT ? " Over 2% lists it as a utility token." : ""}</p>}
          </section>
        )}

        {/* The starting market cap: a slider on fixed stops, never a typed number. */}
        <section aria-label="Starting market cap" data-mcap-slider>
          <div className="flex items-baseline justify-between gap-2">
            <span id="sp-mcap-label" className="text-[12px] font-medium text-mut">Starting market cap</span>
            <span className="num text-[15px] font-bold text-fg">{mcapOk && capUsd > 0 ? fmtUsd(capUsd) : "-"}</span>
          </div>
          <input type="range" min={0} max={Math.max(0, stops.length - 1)} step={1} value={mcapIdx} onChange={(e) => set("startMcapUsd", String(stops[Number(e.target.value)] ?? stops[0]))}
            className="mt-1 h-11 w-full accent-[#EC796B]" aria-labelledby="sp-mcap-label" aria-valuetext={mcapOk && capUsd > 0 ? fmtUsd(capUsd) : "-"} />
          <div className="flex justify-between text-[10.5px] text-mut">
            <span className="num">{stops.length ? fmtUsdCompact(stops[0]) : "-"}</span>
            <span className="num">{capUsd > 0 && px && !quoteToken.symbol.startsWith("USD") ? `About ${(capUsd / px).toLocaleString("en-US", { maximumSignificantDigits: 4 })} ${quoteToken.symbol}` : ""}</span>
            <span className="num">{stops.length ? fmtUsdCompact(stops[stops.length - 1]) : "-"}</span>
          </div>
          {!mcapOk && <p className="mt-1 text-[11px] text-danger">{startCapError(f.startMcapUsd, minMcap)}</p>}
        </section>

        {/* Fees: the tier, STARKPad's fixed fee, and how the creator side is split (only what the deployed locker takes). */}
        <section id="sp-fees" tabIndex={-1} aria-label="Fees" data-fees-step className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.015] p-3 outline-none">
          <h3 className="text-[13.5px] font-semibold text-fg">Fees</h3>
          <Field label="Fee tier" group>
            <div className="mt-1 flex gap-1.5">
              {(["1", "0.3"] as const).map((t) => (
                <button key={t} type="button" onClick={() => set("tier", t)} aria-pressed={f.tier === t} className={clsx("min-h-[44px] flex-1 rounded-lg border px-2 py-2 text-xs font-semibold", f.tier === t ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut")}>{t}%{t === "0.3" ? " · cheaper" : ""}</button>
              ))}
            </div>
          </Field>
          {onchainFee ? <p className="flex items-baseline justify-between text-[12px]" data-platform-fee-fixed><span className="text-mut">STARKPad fee</span><span className="num text-fg">{fmtBps(onBps)} of every trade · fixed</span></p> : null}

          {v7ui ? (
            <div role="group" aria-label="Your fee share" data-fee-split>
              <FeeSplitPicker value={split} onChange={setSplit} buybackOff={poolFeePct < 1} />
              <BuybackSplitPreview baseBps={f.tier === "0.3" ? 30 : 100} platformBps={onchainFee ? Math.round(onPct * 100) : 0} taxBps={v2 ? Math.round(f.taxPct * 100) : 0} holdersBps={f.holdersPct * 100} buybackBps={effBuyback * 100} marketingBps={split.marketingBps} />
              {V7?.earlySigner && <p className="mt-1 text-[10.5px] text-mut">Early buy: $STARKPAD holders (0.1%+) get {EARLY_PRESET.secs / 60} min first, up to {EARLY_PRESET.walletBps / 100}% each.</p>}
            </div>
          ) : v2 ? (
            <div role="group" aria-label="Your fee share" data-fee-split data-rewarding-users>
              <div className="flex items-baseline justify-between text-[11.5px]">
                <span className="text-mut">Share of the {f.tier}% fee paid to holders</span>
                <span className="num text-fg">{f.holdersPct}%</span>
              </div>
              <div aria-hidden data-holder-split-bar className="mt-1.5 flex h-2 gap-0.5 overflow-hidden rounded-full">
                <span className="rounded-full bg-[#14F195] transition-[width] duration-150" style={{ width: `${f.holdersPct}%` }} />
                <span className="flex-1 rounded-full bg-[#EC796B]" />
              </div>
              <input type="range" min={0} max={100} step={25} value={f.holdersPct} onChange={(e) => set("holdersPct", holderStepOf(Number(e.target.value)))} className="h-11 w-full accent-[#EC796B]" aria-label="Holder rewards" aria-valuetext={`${f.holdersPct}% to holders`} />
              <ul className="space-y-1 text-[12px]">
                {v6Buckets(f.holdersPct).map((b) => (
                  <li key={b.key} className={clsx("flex items-baseline justify-between gap-2", b.off && "opacity-50")} aria-disabled={b.off ? "true" : undefined} title={b.off || undefined}>
                    <span className="min-w-0"><span className="text-fg">{b.label}</span> <span className="text-[10.5px] text-mut">{b.off ? "" : b.note}</span></span>
                    <span className="num shrink-0 text-fg">{b.pct === null ? "Soon" : `${b.pct}%`}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-[12px] text-mut">Reward splits need STARKPad&apos;s fee locker, which isn&apos;t available right now.</p>
          )}
          {/* read out, not drawn: the rows above already show every share (the review step shows the per-trade figures) */}
          {v2 && <p className="sr-only" aria-live="polite" data-trade-summary>{tradeSummary(splitNow)}</p>}
          {v2 && (
            <label className="block">
              <span className="text-[12px] font-medium text-mut">Your share goes to (optional)</span>
              <input className={clsx("input mt-1 py-1.5 font-mono text-xs", badAddr(feeWallet) && "border-danger/60")} placeholder="Your wallet or a marketing wallet" aria-label="Wallet your fees go to" value={feeWallet} onChange={(e) => { setFeeWallet(e.target.value.trim()); setPlan(null); }} />
              {badAddr(feeWallet) && <span className="mt-1 block text-[11px] text-danger">{COPY.feeWallet}</span>}
              {onchainFee && feeWallet.trim() && <span className="mt-1 block text-[10.5px] text-mut">Set in a second transaction right after the launch.</span>}
            </label>
          )}
          {feeBps ? <p className="flex items-baseline justify-between gap-2 text-[12px]" data-app-fee-row><span className="text-mut">App fee on trades here <LearnMore to="onchain-fee" className="text-[11px]">Why</LearnMore></span><span className="num shrink-0 text-fg">{bpsLabel(appBps)}</span></p> : null}
        </section>

        {/* Phones: one line above the button (desktop: the card beside the form; the review step shows every figure before signing). */}
        <p className="text-center text-[11.5px] text-mut lg:hidden" data-phone-summary>Opens at <span className="num text-fg">{mcapOk && capUsd > 0 ? fmtUsd(capUsd) : "-"}</span> · {fundsLine}</p>

        {/* Above the button: on a phone the button sits at the bottom edge, and a message under it is off screen. */}
        {err && <p role="alert" className="text-center text-xs text-danger">{humanizeLaunchError(err)}</p>}
        {!err && (advErr || buyErr || splitErr) && (
          <p role="alert" className="text-center text-xs text-warn">
            {advErr || buyErr || splitErr}{" "}<button type="button" className="underline decoration-dotted" onClick={() => (secErr.advanced ? goTo("advanced") : document.getElementById("sp-fees")?.focus())}>Show it</button>
          </p>
        )}
        {!conn ? (
          <div className="text-center">
            <ConnectNetworkButton network="starknet" label={COPY.connect} fullWidth className="min-h-[52px] !text-[15px]" />
            <p className="mt-1.5 text-[11px] text-mut">{COPY.connectSub}</p>
          </div>
        ) : reviewModel ? (
          <LaunchReview model={reviewModel} onBack={() => setReviewing(false)} onConfirm={confirmLaunch} busy={allocProgress || (stage ? STAGE_LABEL[stage] : "")} confirmLabel={`Confirm and launch $${f.symbol.toUpperCase()}`} />
        ) : (
          <button type="button" id="sp-launch-go" className="min-h-[56px] w-full rounded-xl py-3 text-[16px] font-bold text-[#1a0b08] shadow-[0_14px_32px_-16px_rgba(236,121,107,.95)] transition enabled:hover:-translate-y-px enabled:hover:brightness-110 enabled:active:translate-y-0 disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} disabled={!ready} onClick={launch}>
            {allocProgress || (stage ? STAGE_LABEL[stage] : f.name.trim() && f.symbol ? `Launch $${f.symbol.toUpperCase()}` : COPY.needName)}
          </button>
        )}
        {plan?.sim.ok && <p className="text-center text-[11px] text-mut">Token {shortAddr(plan.token)} · checked, ready to sign</p>}
        <p className="text-center text-[10.5px] text-mut">Liquidity can&apos;t be withdrawn. Most new tokens lose their value. <Link href="/starknet/terms" className="underline decoration-dotted hover:text-fg">Terms</Link></p>

        {/* Advanced, closed by default: first buy, supply, team wallets, token type, bot protection, the anti-snipe tax.
            Always mounted (hidden); it opens by itself when something in it blocks the launch. */}
        <Section k="advanced" open={open.advanced} onToggle={toggle} summary={summary.advanced} changed={changed.advanced} attention={!!secErr.advanced}>
          <div id="sp-launch-advanced" className="space-y-4">
            {/* The optional opening buy: in the launch transaction itself, capped at MAX_DEV_BUY_PCT of supply. */}
            <div role="group" aria-label="First buy" data-adv-buy>
              <h4 className="mb-1.5 text-[11.5px] font-semibold text-fg">Buy some yourself (optional)</h4>
              <div className="amount-box">
                <input className="amount-input" inputMode="decimal" autoComplete="off" placeholder="0" value={f.devBuy} onChange={(e) => set("devBuy", e.target.value.replace(/[^\d.]/g, ""))} aria-label="First buy" aria-invalid={!!buyErr} aria-describedby="sp-direct-buy-msg" />
                <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{f.quote}</span>
              </div>
              <p id="sp-direct-buy-msg" className="mt-1.5 text-[11.5px] leading-snug" aria-live="polite">
                {buyErr ? (
                  <span className="text-danger">{buyErr} <button type="button" className="font-semibold underline" onClick={() => set("devBuy", floorSig(buy.maxTyped))}>Use max</button></span>
                ) : (
                  <span className="text-mut">{devBuyNum > 0 ? <>About <span className="num text-fg">{buyPct === null ? "-" : `${buyPct < 0.01 ? "<0.01" : r2(buyPct)}%`}</span> of supply</> : isOwner ? "No cap for STARKPad's own launches." : `Up to ${MAX_DEV_BUY_PCT}% of supply.`}</span>
                )}
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Supply">
                <input className={clsx("input mt-1 font-mono", supplyError(f.supply) && "border-danger/60")} inputMode="numeric" value={f.supply} onChange={(e) => set("supply", e.target.value.replace(/\D/g, ""))} aria-invalid={!!supplyError(f.supply)} />
                {supplyError(f.supply) && <span className="mt-1 block text-[11px] text-danger">{supplyError(f.supply)}</span>}
              </Field>
              <div className="sm:col-span-2">
                <Field label={`In the pool: ${f.poolPct}% (the rest goes to your wallet)`}>
                  <input type="range" min={minPool} max={100} value={f.poolPct} onChange={(e) => { set("poolPct", Number(e.target.value)); }} className="mt-1 h-11 w-full accent-[#EC796B]" />
                </Field>
              </div>
            </div>

            {f.poolPct < 100 && (
              <div className="space-y-2" data-team-wallets>
                {isOwner && (
                  <div>
                    <span className="text-[11px] text-mut">Reserve · your multisig (earns no holder rewards)</span>
                    <div className="mt-1 flex gap-1.5">
                      <input className={clsx("input min-w-0 flex-1 py-1.5 font-mono text-xs", badAddr(reserve.to) && "border-danger/60")} placeholder="Multisig address" aria-label="Reserve multisig address" value={reserve.to} onChange={(e) => { setReserve((r) => ({ ...r, to: e.target.value.trim() })); setPlan(null); }} />
                      <input className="input w-20 py-1.5 text-right font-mono text-xs" placeholder="%" inputMode="decimal" aria-label="Reserve, percent of supply" value={reserve.pct} onChange={(e) => { setReserve((r) => ({ ...r, pct: e.target.value.replace(/[^\d.]/g, "") })); setPlan(null); }} />
                      <button type="button" className="rounded-lg border border-white/[0.08] px-2 text-[11px] text-mut hover:text-fg" onClick={() => { setReserve((r) => ({ ...r, pct: String(100 - f.poolPct) })); setPlan(null); }}>All {100 - f.poolPct}%</button>
                    </div>
                  </div>
                )}
                <div className="flex items-baseline justify-between">
                  <span className="text-[11px] text-mut">Team and airdrop wallets</span>
                  <span className="num text-[11px] text-mut">{(100 - f.poolPct - (isOwner ? Number(reserve.pct) || 0 : 0) - allocs.reduce((t, a) => t + (Number(a.pct) || 0), 0)).toFixed(2).replace(/\.00$/, "")}% stays with you</span>
                </div>
                {allocs.map((a, i) => (
                  <div key={i} className="flex gap-1.5">
                    <input className={clsx("input min-w-0 flex-1 py-1.5 font-mono text-xs", badAddr(a.to) && "border-danger/60")} placeholder="Starknet address" aria-label={`Wallet ${i + 1} address`} value={a.to} onChange={(e) => { const v = e.target.value.trim(); setAllocs((x) => x.map((y, k) => (k === i ? { ...y, to: v } : y))); setPlan(null); }} />
                    <input className="input w-20 py-1.5 text-right font-mono text-xs" placeholder="%" inputMode="decimal" aria-label={`Wallet ${i + 1}, percent of supply`} value={a.pct} onChange={(e) => { const v = e.target.value.replace(/[^\d.]/g, ""); setAllocs((x) => x.map((y, k) => (k === i ? { ...y, pct: v } : y))); setPlan(null); }} />
                    <button type="button" className="px-1 text-mut hover:text-danger" onClick={() => { setAllocs((x) => x.filter((_, k) => k !== i)); setPlan(null); }} aria-label={`Remove wallet ${i + 1}`}><Close size={14} /></button>
                  </div>
                ))}
                {allocs.length < MAX_ALLOC_WALLETS && <button type="button" className="text-xs text-[#EC796B] hover:underline" onClick={() => setAllocs((x) => [...x, { to: "", pct: "" }])}>+ Add a wallet</button>}
                {/* Up to 200 wallets: paste "address, percent" lines (CSV works). */}
                <textarea className="input min-h-[44px] resize-y font-mono text-[11px]" placeholder={"Or paste up to 200 lines: address, % of supply"} aria-label="Paste team wallets" value={allocPaste} onChange={(e) => setAllocPaste(e.target.value)} />
                {allocPaste.trim() && <button type="button" className="text-xs text-[#EC796B] hover:underline" onClick={() => {
                  const rows = allocPaste.split(/\r?\n/).map((l) => l.split(/[\s,;\t]+/).filter(Boolean)).filter((x) => x.length >= 2).map(([to, pct]) => ({ to: to.trim(), pct: pct.replace(/[^\d.]/g, "") }));
                  setAllocs((x) => [...x.filter((y) => y.to || y.pct), ...rows].slice(0, MAX_ALLOC_WALLETS));
                  setAllocPaste("");
                  setPlan(null);
                }}>Add {Math.min(MAX_ALLOC_WALLETS, allocPaste.split(/\r?\n/).filter((l) => l.trim()).length)} pasted wallets</button>}
                {allocs.length > 60 && <p className="text-[10.5px] text-mut">{allocs.length} wallets: the first 60 go in the launch transaction, the rest in {Math.ceil((allocs.length - 60) / 100)} more right after.</p>}
                {teamErr ? <p role="alert" className="text-[11px] text-danger">{teamErr}</p> : null}
              </div>
            )}
            {f.poolPct >= 100 && <p className="text-[11px] text-mut">Team or airdrop wallets: keep part of the supply out of the pool first. <button type="button" className="text-[#EC796B] hover:underline" onClick={() => { set("poolPct", Math.max(minPool, 95)); }}>Set aside 5%</button></p>}

            {v2 && (
              <div>
                <div className="flex items-baseline justify-between">
                  <span className="text-[11px] text-mut">Token type (the tax itself is chosen above)</span>
                  <span className="num text-[11px] text-mut">trading fee {poolFeePct}%</span>
                </div>
                <div className="mt-1 grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Token type">
                  {(["meme", "utility"] as const).map((k) => (
                    <button key={k} type="button" role="radio" aria-checked={f.kind === k} onClick={() => { set("kind", k); if (f.taxPct > (k === "utility" ? UTILITY_TAX_CAP_BPS : MEME_TAX_CAP_BPS) / 100) set("taxPct", 0); }}
                      className={clsx("min-h-[36px] rounded-lg border px-2 py-1.5 text-xs font-bold", f.kind === k ? "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] text-fg hover:border-white/20")}>
                      <span className="capitalize">{k}</span> <span className="font-normal text-mut">· tax up to {(k === "utility" ? UTILITY_TAX_CAP_BPS : MEME_TAX_CAP_BPS) / 100}%</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {v2 && (
              <div>
                <span className="text-[11px] text-mut">Bot protection: max wallet and max transaction</span>
                <div className="mt-1 grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Bot protection">
                  {(Object.keys(PROTECTION) as ProtectionKey[]).map((k) => (
                    <button key={k} type="button" role="radio" aria-checked={f.protection === k} onClick={() => set("protection", k)} title={k === "off" ? "No limits" : PROTECTION[k].label}
                      className={clsx("min-h-[36px] rounded-lg border px-2 py-1.5 text-center", f.protection === k ? "border-[#EC796B]/60 bg-[#EC796B]/10" : "border-white/[0.08] hover:border-white/20")}>
                      <span className={clsx("block text-xs font-bold", f.protection === k ? "text-[#EC796B]" : "text-fg")}>{PROTECTION_NAME[k]}</span>
                      <span className="block text-[10.5px] text-mut">{k === "off" ? "no limits" : `wallet ${PROTECTION[k].maxWalletBps / 100}% · tx ${PROTECTION[k].maxTxBps / 100}% · ${PROTECTION[k].secs / 60} min`}</span>
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[10.5px] text-mut">The token enforces these on chain for the first minutes: no wallet holds more than the max wallet, and no wallet gets more than the max transaction in one block. Fixed at launch.</p>
              </div>
            )}

            {/* v7 launches only: the anti-snipe buy tax (StarkPadTokenV7; inert while v7 isn't deployed) */}
            {v7ui && <SnipeTaxControls value={snipe} onChange={(v) => { setSnipe(v); setPlan(null); }} creator={address ?? undefined} />}
          </div>
        </Section>
      </div>

      {/* Desktop: a compact summary card beside the form (what you pay, what you get). No charts. */}
      <aside className="hidden self-start lg:sticky lg:top-24 lg:block" aria-label="Launch summary" data-launch-preview>
        <div className="mb-3 flex items-center gap-3">
          <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-white/[0.1] bg-[#EC796B]/10 text-lg font-black text-[#EC796B]">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {details.image ? <img src={details.image} alt="" className="h-full w-full object-cover" /> : (f.symbol || f.name).slice(0, 1).toUpperCase() || "?"}
          </span>
          <span className="min-w-0 flex-1">
            <span className={clsx("block truncate font-display text-[16px] font-bold", !f.name && "text-mut")}>{f.name || "Your token"}</span>
            <span className="block truncate font-mono text-[12px] text-mut">${(f.symbol || "TICKER").toUpperCase()} · {f.quote} pair</span>
          </span>
        </div>
        {summaryCard}
      </aside>
    </div>
  );
}

/** The form fields a reward preset sets (buybackPct is its own state: sent only on v7). */
const rewardFields = (q: PresetParams) => ({ holdersPct: q.holdersPct, kind: q.kind, taxPct: q.taxPct, burnPct: q.burnPct });
/** The launch protection presets by name (lib/starknet/v2.ts PROTECTION keeps the numbers the token enforces: max wallet,
 *  max transaction per block, for how long). Same names as the curve's anti-snipe presets. */
const PROTECTION_NAME: Record<ProtectionKey, string> = { off: "Off", standard: "Light", strict: "Strong" };


type Row = [string, string, string?];
/** "What it costs": label / value rows, "-" for anything not read yet. */
export function CostBox({ rows, children, title = "What it costs" }: { rows: Row[]; children?: React.ReactNode; title?: string }) {
  return (
    <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3" aria-label={title} data-cost-box>
      <h3 className="text-[13px] font-semibold text-fg">{title}</h3>
      <dl className="mt-2 space-y-1.5 text-[12.5px]">
        {rows.map(([k, v, title]) => (
          <div key={k} className="flex items-baseline justify-between gap-3">
            <dt className="shrink-0 text-mut">{k}</dt>
            <dd className="min-w-0 text-right text-fg" title={title}>{v}</dd>
          </div>
        ))}
      </dl>
      {children && <div className="mt-2 space-y-1 border-t border-white/[0.06] pt-2">{children}</div>}
    </section>
  );
}

/** A share as shown: whole when it is one, else to 0.1 (a taxed pool's base shares are fractions). */
const pct = (v: number) => (Math.abs(v - Math.round(v)) < 0.05 ? Math.round(v).toFixed(0) : v.toFixed(1));


/** A labelled control; `group` for a row of buttons (a <label> around buttons passes every click on
 *  its text to the first button: clicking "Pair with" picked STRK). */
function Step({ n, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#EC796B]/15 text-[11px] font-bold text-[#EC796B]">{n}</span>
        <h3 className="text-[13.5px] font-semibold text-fg">{title}</h3>
        {hint && <span className="ml-auto truncate text-[11px] text-mut">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

/** One Customize section: a header button with the current value while closed, "N changed" and "Needs attention"
 *  (as on the Arc launcher); the body stays mounted when closed (hidden), so its state and checks keep running. */
function Section({ k, open, onToggle, summary, changed, attention, children }: { k: SectionKey; open: boolean; onToggle: (k: SectionKey) => void; summary: string; changed: number; attention: boolean; children: React.ReactNode }) {
  return (
    <section className={clsx("rounded-xl border bg-white/[0.015]", attention ? "border-warn/40" : "border-white/[0.08]")} aria-label={SECTION_TITLE[k]} data-launch-section={k}>
      <button type="button" id={`sp-sec-${k}`} className="flex min-h-[48px] w-full items-center gap-2 px-3 py-2 text-left" onClick={() => onToggle(k)} aria-expanded={open} aria-controls={`sp-sec-${k}-body`}>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-semibold text-fg">{SECTION_TITLE[k]}</span>
          {!open && <span className="block truncate text-[11.5px] text-mut">{summary}</span>}
        </span>
        {attention ? <span className="shrink-0 rounded-full bg-warn/15 px-2 py-0.5 text-[10.5px] font-semibold text-warn">Needs attention</span>
          : changed > 0 ? <span className="shrink-0 rounded-full bg-[#EC796B]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#EC796B]">{changed} changed</span> : null}
        <span aria-hidden className={clsx("shrink-0 text-mut transition-transform", open && "rotate-180")}>▾</span>
      </button>
      <div id={`sp-sec-${k}-body`} hidden={!open} className="border-t border-white/[0.06] p-3">{children}</div>
    </section>
  );
}

function Field({ label, children, group = false }: { label: string; children: React.ReactNode; group?: boolean }) {
  if (group)
    return (
      <div role="group" aria-label={label}>
        <span className="text-[12px] font-medium text-mut">{label}</span>
        {children}
      </div>
    );
  return (
    <label className="block">
      <span className="text-[12px] font-medium text-mut">{label}</span>
      {children}
    </label>
  );
}
