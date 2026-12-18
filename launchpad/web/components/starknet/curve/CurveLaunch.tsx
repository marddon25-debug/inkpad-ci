"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, executeStarknet, signCommunity } from "@/lib/client/communityWallets";
import { fmtUnits, postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { snAuthHeaders } from "@/lib/client/starknetConditions";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { snAddress } from "@/lib/starknet/encode";
import { SN_LAUNCH_BUNDLE_FEE_BPS, voyager } from "@/lib/starknet/constants";
import {
  CURVE, CURVE_PRESETS, MAX_ALLOWLIST, MAX_BUNDLE_WALLETS, MAX_OPENING_PCT, MAX_PLATFORM_SUPPLY_BPS, TOTAL_SUPPLY,
  afterBuy, buyExactInBreakdown, capsFor, fmtTokens, initialCurve, mcapQuote, supplySplit,
} from "@/lib/starknet/curvePad";
import { StarknetConnect } from "../StarknetConnect";
import { BundleEditor } from "./BundleEditor";
import { bpsLabel } from "@/lib/appFee";
import { LearnMore } from "@/components/LearnMore";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { cleanProfile, profileTypedData, type TokenProfile } from "@/lib/starknet/profile";
import { COPY, allowlistMinutesError, clampAllowlistMinutes, floorSig, humanizeLaunchError, nameError, tickerError } from "@/lib/starknet/launchRules";
import { premiumFreeFormOut } from "@/lib/starknet/curveV4";
import { DEFAULT_TIERS_USD, MW_FORM_TEXT, curveMcapRaw, maxWalletFormOut, openingBuysProblem, tierSummary, tokens6, type TierRowUsd } from "@/lib/starknet/maxWallet";
import { fill } from "@/lib/i18n/langs";
import { MaxWalletBox } from "./MaxWallet";
import { PremiumFreeBox } from "./PremiumFree";
import { TokenBasics } from "../TokenBasics";
import { LaunchSuccess } from "../LaunchSuccess";
import { CostBox } from "../LaunchForm";
import { LaunchReview, LaunchStylePicker, TaxTimeline } from "../LaunchReview";
import { X_LAUNCH_ON, X_NOTICE, prefillFromSearch } from "@/lib/starknet/xLaunch";
import { XLaunchHelper } from "./XLaunchHelper";
import { CURVE_MAXBUY, CURVE_SNIPE, CURVE_STYLE, CURVE_STYLES, checkCurveMaxBuy, checkCurvePremium, curveLaunchBody, curveReview, curveStyleOf, type LaunchStyle, type Timed } from "@/lib/starknet/launcherFlow";

export interface CurveConfig {
  pad: string; owner: string; floor: string; defaultVirtualQuote: string; protocolFeeBps: number; creatorFeeBps: number; lpCreatorShareBps: number;
  /** Pad v2 (once live): the platform fee is charged ON CHAIN on every trade, chosen per launch. */
  v2?: { pad: string; defaultPlatformBps: number; minPlatformBps: number; maxPlatformBps: number; lpBaseBps: number } | null;
  floorOpenUsd: number; defaultOpenUsd: number; defaultGradUsd: number; strkUsd: number;
  /** Pad v3 (once live): the share of supply a launch made now pays the platform at create (bps; 0 off v3). */
  platformSupplyBps?: number;
  v3?: { pad: string; platformSupplyBps: number; maxPlatformSupplyBps: number } | null;
  /** Pad v4 (once live; new launches go to it): the premium-free list (up to `maxPremiumExempt` payers who pay no
   *  anti-snipe premium in their own transactions) and its caps (premium <= 30%, window <= 300 s). Null / absent: off. */
  v4?: { pad: string; maxLaunchFeeBps: number; maxLaunchFeeWindow: number; maxPremiumExempt: number } | null;
}
export interface CurveBoardData { live: boolean; strkUsd: number; config: CurveConfig; launches: CurveCardData[] }
export interface CurveCardData { token: string; creator: string; name: string; symbol: string; createdAt: number; progress: number; mcapUsd: number; migrated: boolean; antiSnipe: boolean; allowlist: boolean; realQuote: string; supplyBps?: number; /** v4: the max per wallet in force (bps; null unread; absent none) */ maxWalletBps?: number | null }

interface Plan {
  calls: { contract_address: string; entry_point: string; calldata: string[] }[];
  token: string;
  buys: { to: string; strk: string; tokens: string; pct: number }[];
  openingPct: number;
  inTx: number;
  followUps: { to: string; strk: string }[];
  /** The app fee on the bundle wallets' buys (ON TOP of them; not on your dev buy): `amount` in the
   *  launch transaction, `later` with the follow-up chunks. */
  appFee?: { bps: number; amount: string; later: string } | null;
  caps: { openUsd: number; gradUsd: number; raiseStrk: number; strkUsd: number };
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
  serverTime?: number;
  /** The name and ticker as deployed (the server's cleaned copy). */
  name?: string;
  symbol?: string;
}

// The anti-snipe premium and max-buy presets (Off / Light / Strong; Off / 1% / 0.5%) and their custom inputs live in
// lib/starknet/launcherFlow.ts with the pad's exact bounds; the preset numbers are the ones this form has always sent.
const SNIPE = CURVE_SNIPE;
const MAXBUY = CURVE_MAXBUY;
const STEPS = 60;
const strk = (raw: bigint) => Number(raw) / 1e18;

/**
 * "Bonding curve" launch mode: pump.fun's curve on STARKPad's own pad. The creator picks the curve
 * (starting virtual STRK, never below the pad's immutable floor), an optional dev buy and bundle,
 * anti-snipe, max buy and allowlist; ONE transaction creates the token and runs the opening buys.
 * The curve graduates by itself into a locked Ekubo pool when its last token is bought.
 */
export function CurveLaunch({ onLaunched }: { onLaunched?: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const q = usePoll<CurveBoardData>(withBase("/api/starknet/curve?board=1"), { every: 60_000 });
  const cfg = q.data?.config;
  const floor = BigInt(CURVE.virtualQuoteFloor);
  const isOwner = !!address && BigInt(address) === BigInt(CURVE.owner);
  // slider position -> virtual quote, log scale from the floor to 40x the floor
  const vqAt = (i: number) => { const x = floor * BigInt(Math.round(1000 * 40 ** (i / STEPS))); return x / 1000n; };
  const posOf = (vq: bigint) => Math.round((Math.log(Number(vq) / Number(floor)) / Math.log(40)) * STEPS);
  const [vq, setVq] = useState<bigint>(BigInt(CURVE.defaultVirtualQuote));
  const [preset, setPreset] = useState<string>("pump");
  const [f, setF] = useState({ name: "", symbol: "", devBuy: "", snipe: "soft" as keyof typeof SNIPE, maxBuy: "one" as keyof typeof MAXBUY, allowSecs: "10" });
  const [bundle, setBundle] = useState<{ to: string; strk: string }[]>([]);
  const [allowText, setAllowText] = useState("");
  // v4 only: the premium-free list (the box shows only when the launch goes to v4 with the premium on)
  const [premiumText, setPremiumText] = useState("");
  // v4 only: the tiered max wallet (owner 2026-12-11: 2% to $10K, 1.5% to $50K, then no limit; on by default)
  const [mw, setMw] = useState<{ on: boolean; rows: TierRowUsd[] }>(() => ({ on: true, rows: DEFAULT_TIERS_USD.map((r) => ({ ...r })) }));
  const [showMore, setShowMore] = useState(false);
  // Custom anti-snipe premium / max buy (typed as text, checked like the pad: lib/starknet/launcherFlow.ts); off = the presets
  const [custom, setCustom] = useState({ premium: false, pPct: "10", pMin: "2", maxBuy: false, mPct: "1", mMin: "5" });
  const [reviewing, setReviewing] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [stage, setStage] = useState<"" | "preview" | "sign" | "landing">("");
  const [err, setErr] = useState("");
  const [follow, setFollow] = useState("");
  const [done, setDone] = useState<{ token: string; tx: string; symbol: string; name?: string; image?: string } | null>(null);
  // Image, description, links: the curve's signed off-chain profile (lib/server/starknet/curveProfile.ts), the same
  // signed message the direct launches use. The pad contract stores none of them.
  const [details, setDetails] = useState<TokenProfile>({});
  const [profileFailed, setProfileFailed] = useState<null | { token: string; prof: TokenProfile; at: number; sig: unknown }>(null);
  const [retrying, setRetrying] = useState(false);
  const skew = useRef(0); // server clock - this device's clock (profile timestamps)
  // Pad v2: STARKPad's fee on every trade, on chain, at the rate picked here (inside the pad's range)
  const v2 = cfg?.v2 ?? null;
  const [platformBps, setPlatformBps] = useState<number | null>(null);
  const protocolBps = v2 ? Math.min(v2.maxPlatformBps, Math.max(v2.minPlatformBps, platformBps ?? v2.minPlatformBps)) : CURVE.protocolFeeBps;
  // Launch from X (flag NEXT_PUBLIC_STARKPAD_X_LAUNCH, off by default): ?name=&ticker=&buy= prefills the fields ONCE on
  // mount; never submits, never opens the wallet (Launch -> Review -> Confirm stays the only path). Flag off: no read.
  const [xPrefilled, setXPrefilled] = useState(false);
  useEffect(() => {
    if (!X_LAUNCH_ON) return;
    const p = prefillFromSearch(window.location.search, { vq, protocolBps });
    if (!p) return;
    setF((x) => ({ ...x, name: p.name, symbol: p.symbol, devBuy: p.devBuy }));
    setXPrefilled(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount, against the form's opening curve
  }, []);
  const set = (k: keyof typeof f, v: string) => { setF((x) => ({ ...x, [k]: v })); setPlan(null); setErr(""); };
  /** A launch style: the anti-snipe and max-buy presets, and for a fair launch no opening buy (dev buy and bundle). */
  const pickStyle = (st: LaunchStyle) => {
    const d = CURVE_STYLE[st === "fair" ? "fair" : "standard"];
    setCustom((x) => ({ ...x, premium: false, maxBuy: false }));
    setF((x) => ({ ...x, snipe: d.snipe, maxBuy: d.maxBuy, ...(d.noOpeningBuy ? { devBuy: "" } : {}) }));
    if (d.noOpeningBuy) setBundle([]);
    setPlan(null);
    setErr("");
  };
  const setC = (c: Partial<typeof custom>) => { setCustom((x) => ({ ...x, ...c })); setPlan(null); setErr(""); };
  // The premium and max buy this launch sends: a preset, or the custom values once they pass the pad's own checks
  // (a new launch goes to v4 when it is live: its window cap is 300 s; v1-v3 keep 3600 s).
  const premiumCk = custom.premium ? checkCurvePremium(custom.pPct, custom.pMin, cfg?.v4 ? { maxBps: cfg.v4.maxLaunchFeeBps, maxSecs: cfg.v4.maxLaunchFeeWindow } : undefined) : null;
  const maxBuyCk = custom.maxBuy ? checkCurveMaxBuy(custom.mPct, custom.mMin) : null;
  const premium: Timed = premiumCk ? premiumCk.value ?? { bps: 0, secs: 0 } : { bps: SNIPE[f.snipe].bps, secs: SNIPE[f.snipe].secs };
  const maxBuy: Timed = maxBuyCk ? maxBuyCk.value ?? { bps: 0, secs: 0 } : { bps: MAXBUY[f.maxBuy].bps, secs: MAXBUY[f.maxBuy].secs };
  const customErr = premiumCk?.error ?? maxBuyCk?.error ?? "";

  const allowlist = useMemo(() => [...new Set(allowText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))], [allowText]);
  const badAllow = allowlist.filter((a) => !snAddress(a));
  const liveStrkUsd = cfg?.strkUsd || q.data?.strkUsd || 0;
  // unread: the pad's reference price keeps the sliders usable, and the copy says those USD figures are estimates
  const strkUsd = liveStrkUsd || CURVE.referenceStrkUsd;
  // v3: the platform's share of supply (paid at create, counted as sold): every launch number scales with it
  const supplyBps = cfg?.v3 ? (cfg.platformSupplyBps ?? 0) : 0;
  const caps = capsFor(vq, supplyBps);
  // exact projection of the opening buys (no premium for the launcher, in multicall order)
  const proj = useMemo(() => {
    const fees = { protocolBps, creatorBps: CURVE.creatorFeeBps, premiumBps: 0 };
    let c = initialCurve(vq, supplyBps);
    const rows: { to: string; strk: bigint; tokens: bigint }[] = [];
    const toRaw = (s: string) => { const m = /^(\d*)(?:\.(\d{0,18}))?$/.exec(s.trim()); return m && (m[1] || m[2]) ? BigInt(m[1] || "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0") : 0n; };
    const list = [...(toRaw(f.devBuy) > 0n ? [{ to: address || "you", strk: toRaw(f.devBuy) }] : []), ...bundle.filter((b) => toRaw(b.strk) > 0n).map((b) => ({ to: b.to, strk: toRaw(b.strk) }))];
    for (const x of list) {
      const b = buyExactInBreakdown(c, x.strk, fees);
      if (b.tokens >= c.realTokenReserves) { rows.push({ ...x, tokens: c.realTokenReserves }); break; }
      c = afterBuy(c, b);
      rows.push({ ...x, tokens: b.tokens });
    }
    const tokens = rows.reduce((a, r) => a + r.tokens, 0n);
    return { rows, pct: Number((tokens * 10_000n) / TOTAL_SUPPLY) / 100, spend: list.reduce((a, r) => a + r.strk, 0n), after: c };
  }, [vq, f.devBuy, bundle, address, protocolBps, supplyBps]);
  const tooMuch = !isOwner && proj.pct > MAX_OPENING_PCT;
  // The largest dev buy alone under the cap (same exact curve math, bisection), for "Use max".
  const maxDev = useMemo(() => {
    const fees = { protocolBps, creatorBps: CURVE.creatorFeeBps, premiumBps: 0 };
    const c0 = initialCurve(vq, supplyBps);
    const under = (x: bigint) => { const b = buyExactInBreakdown(c0, x, fees); return b.tokens < c0.realTokenReserves && Number((b.tokens * 10_000n) / TOTAL_SUPPLY) / 100 <= MAX_OPENING_PCT; };
    let lo = 0n, hi = 10n ** 18n * 100_000_000n;
    for (let i = 0; i < 90 && hi - lo > 10n ** 14n; i++) { const m = (lo + hi) / 2n; if (under(m)) lo = m; else hi = m; }
    return strk(lo) * 0.99;
  }, [vq, protocolBps, supplyBps]);
  const bundleOn = bundle.some((b) => Number(b.strk) > 0);
  const styleNow = curveStyleOf({ snipe: f.snipe, maxBuy: f.maxBuy, opening: Number(f.devBuy) > 0 || bundleOn, custom: custom.premium || custom.maxBuy });
  const afterDev = useMemo(() => {
    const fees = { protocolBps, creatorBps: CURVE.creatorFeeBps, premiumBps: 0 };
    const c0 = initialCurve(vq, supplyBps);
    const m = /^(\d*)(?:\.(\d{0,18}))?$/.exec(f.devBuy.trim());
    const dev = m && (m[1] || m[2]) ? BigInt(m[1] || "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0") : 0n;
    if (dev <= 0n) return { state: c0, fees };
    const b = buyExactInBreakdown(c0, dev, fees);
    return { state: b.tokens > 0n && b.tokens < c0.realTokenReserves ? afterBuy(c0, b) : c0, fees };
  }, [vq, f.devBuy, protocolBps, supplyBps]);
  // the dev-buy cap is the pad's constant and the curve math is local: said even before the board answers
  const buyErr = tooMuch ? (bundleOn ? `Your buy and the bundle get ${proj.pct}% of supply; the most is ${MAX_OPENING_PCT}%.` : COPY.firstBuy(MAX_OPENING_PCT, floorSig(maxDev), "STRK")) : "";
  // the allowlist window in the box's unit (minutes), before the request: the server would refuse it in seconds
  const allowMinErr = allowlistMinutesError(f.allowSecs, allowlist.length > 0);
  // v4: the premium-free list, refused exactly as the pad refuses it (nothing of it exists off v4 or with the premium off)
  const pf = premiumFreeFormOut(premiumText, address ?? undefined, !!cfg?.v4 && premium.bps > 0);
  // v4: the max-wallet rows (thresholds from the LIVE STRK price only) and every opening buy against the first tier
  const mcap0 = curveMcapRaw(vq, initialCurve(vq, supplyBps).virtualTokenReserves);
  const mwOut = cfg?.v4 ? maxWalletFormOut(mw.on, mw.rows, liveStrkUsd, mcap0) : null;
  const mwOver = mwOut && mwOut.parsed.length && !mwOut.error
    ? openingBuysProblem(mwOut.parsed, mcap0, proj.rows.map((r) => ({ to: snAddress(r.to === "you" ? address ?? "" : r.to) || "0x0", tokens: r.tokens })).filter((r) => r.to !== "0x0"))
    : null;
  const mwErr = mwOut?.error ? fill(mwOut.error.key, mwOut.error.vars) : mwOver ? fill(mwOver.perBuy ? MW_FORM_TEXT.openingTx : MW_FORM_TEXT.opening, { tokens: tokens6(mwOver.tokens), cap: tokens6(mwOver.cap) }) : "";
  const formErr = mwErr ? mwErr : !cfg ? buyErr : badAllow.length ? `Not a Starknet address: ${badAllow[0].slice(0, 14)}…` : allowlist.length > MAX_ALLOWLIST ? `Allowlist: at most ${MAX_ALLOWLIST} wallets` : allowMinErr ? allowMinErr : bundle.some((b) => b.to && !snAddress(b.to)) ? "A bundle wallet isn't a Starknet address" : pf.error ? pf.error : customErr ? customErr : buyErr;
  const basicsErr = nameError(f.name) || tickerError(f.symbol);
  const live = !!q.data?.live;
  const ready = live && !!conn && !!f.name.trim() && !!f.symbol.trim() && !formErr && !basicsErr && !stage;
  // A reason that lives in Advanced (allowlist, bundle; not a dev buy alone over the cap) opens it
  // (never closes it), so no blocking reason is out of sight. (State adjusted while rendering.)
  const advErr = formErr && !(tooMuch && !bundle.some((b) => Number(b.strk) > 0)) ? formErr : "";
  const [seenErr, setSeenErr] = useState("");
  if (advErr !== seenErr) {
    setSeenErr(advErr);
    if (advErr) setShowMore(true);
  }

  async function preview(): Promise<Plan | null> {
    setErr("");
    setStage("preview");
    try {
      // lib/starknet/launcherFlow.ts curveLaunchBody: the same fields and values this form always sent (fixture-pinned)
      const p = await postJson<Plan>("/api/starknet/curve", curveLaunchBody({
        creator: address, name: f.name, symbol: f.symbol, virtualQuote: vq, devBuy: f.devBuy, bundle, premium, maxBuy,
        allowlist, allowMinutes: f.allowSecs, platformFeePct: v2 ? protocolBps / 100 : null,
        ...(cfg?.v4 && pf.list.length ? { premiumFree: pf.list } : {}),
        ...(mwOut?.rows.length ? { maxWallet: mwOut.rows } : {}),
      }));
      setPlan(p);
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

  /** Saves the signed logo/links once the curve is readable (it can lag the receipt by a few seconds); true once saved. */
  async function saveProfile(token: string, s: { prof: TokenProfile; at: number; sig: unknown }): Promise<boolean> {
    for (let i = 0; i < 6; i++) {
      try {
        await postJson("/api/starknet/curve", { action: "profile", token, profile: s.prof, at: s.at, signature: s.sig });
        return true;
      } catch {
        if (i < 5) await new Promise((res) => setTimeout(res, 2500));
      }
    }
    return false;
  }

  /** The Launch button: the dry run, then the review step. Nothing is signed here. */
  async function launch() {
    if (!conn) return;
    try {
      cleanProfile(details);
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    const p = plan ?? (await preview());
    if (!p || !p.sim.ok) return;
    setReviewing(true);
  }

  /** The review's Confirm: sign the image and links (no gas), then the launch transaction. */
  async function confirmLaunch() {
    if (!conn) return;
    // The profile exactly as the server stores and checks it (links normalised, @handles expanded).
    let prof: TokenProfile = {};
    try {
      prof = cleanProfile(details);
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    const p = plan ?? (await preview());
    if (!p || !p.sim.ok) return;
    // Signed FIRST (one message, no gas), so nothing is left to do after the launch.
    let signed: { prof: TokenProfile; at: number; sig: unknown } | null = null;
    if (Object.values(prof).some((v) => v && String(v).trim())) {
      try {
        setStage("sign");
        await ensureStarknetMainnet(conn);
        const at = Date.now() + skew.current;
        signed = { prof, at, sig: await signCommunity(conn, "", { typed: profileTypedData(p.token, prof, at), nonce: "" }) };
      } catch (e) {
        const m = walletError(e);
        if (/reject|denied|cancel|abort/i.test(m)) {
          toast({ kind: "err", text: "Launch cancelled - nothing was sent." });
          setStage("");
          return;
        }
        toast({ kind: "err", text: `Your wallet couldn't sign the image and links (${m}). Launching without them; you can add them on the token page.` });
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
    rememberStarknetToken(address, p.token);
    // Bundle wallets that didn't fit the launch transaction: each chunk planned live, then signed;
    // a failure stops (nothing further is signed).
    let done = 0;
    while (done < p.followUps.length) {
      try {
        setFollow(`Bundle: ${done}/${p.followUps.length} more wallets…`);
        const c = await postJson<{ calls: Plan["calls"]; rows: unknown[]; sim: { ok: boolean; revertReason?: string } }>("/api/starknet/curve", { action: "bundle", payer: address, token: p.token, entries: p.followUps, done, slippageBps: 300 }, snAuthHeaders(address));
        if (!c.sim.ok) throw new Error(c.sim.revertReason ?? "dry run failed");
        const h = await executeStarknet(conn, c.calls);
        const r2 = await waitStarknetTx(h);
        if (r2.state !== "succeeded") throw new Error(r2.reason ?? r2.state);
        done += c.rows.length;
      } catch (e) {
        toast({ kind: "err", text: `Launched; bundle stopped after ${p.inTx + done} wallets (${walletError(e)}). Use Bundle buy on the token page for the rest.` });
        break;
      }
    }
    setFollow("");
    if (signed && !(await saveProfile(p.token, signed))) setProfileFailed({ token: p.token, ...signed });
    // the name and ticker as deployed (the plan carries the server's cleaned copy)
    const sym = (p.symbol || f.symbol).toUpperCase();
    setDone({ token: p.token, tx, symbol: sym, name: p.name || f.name, image: prof.image });
    toast({ kind: "ok", text: `${p.name || f.name} ($${sym}) is live on its bonding curve` });
    onLaunched?.();
    setStage("");
  }

  if (done)
    return (
      <LaunchSuccess token={done.token} tx={done.tx} symbol={done.symbol} name={done.name} image={done.image} href={`/starknet/curve/${done.token}`} bundleHref={`/starknet/bundle?token=${done.token}`}
        subtitle={`On its bonding curve · graduates to a locked Ekubo pool at ${fmtUsdCompact(caps.gradQuote * strkUsd)} · no owner, no mint`}
        onAnother={() => { setDone(null); setPlan(null); setReviewing(false); setDetails({}); setProfileFailed(null); setF((x) => ({ ...x, name: "", symbol: "", devBuy: "" })); setBundle([]); }}>
        {profileFailed && (
          <button type="button" disabled={retrying} className="mt-3 block w-full text-xs text-[#EC796B] hover:underline disabled:opacity-50" onClick={async () => {
            setRetrying(true);
            try {
              if (await saveProfile(profileFailed.token, profileFailed)) { setProfileFailed(null); toast({ kind: "ok", text: "Image and links saved" }); return; }
              // The saved signature was refused (too old): sign again, now.
              await ensureStarknetMainnet(conn!);
              const at = Date.now() + skew.current;
              const sig = await signCommunity(conn!, "", { typed: profileTypedData(profileFailed.token, profileFailed.prof, at), nonce: "" });
              if (await saveProfile(profileFailed.token, { prof: profileFailed.prof, at, sig })) { setProfileFailed(null); toast({ kind: "ok", text: "Image and links saved" }); }
              else toast({ kind: "err", text: "The image couldn't be saved. Try again in a minute, or add it on the token page." });
            } catch (e) {
              toast({ kind: "err", text: walletError(e) });
            } finally {
              setRetrying(false);
            }
          }}>{retrying ? "Saving…" : "Save the image and links now"}</button>
        )}
      </LaunchSuccess>
    );

  const devNum = Number(f.devBuy) || 0;
  const devPct = proj.rows.length && devNum > 0 ? Number(((proj.rows[0].tokens * 10_000n) / TOTAL_SUPPLY)) / 100 : 0;
  const creatorPct = CURVE.creatorFeeBps / 100, platPct = protocolBps / 100;
  // the pad's floor in dollars, computed (the copy said "$1,000" while the floor read $931)
  const floorUsd = capsFor(floor, supplyBps).openQuote * strkUsd;
  const fundsLine = plan?.sim.ok ? (plan.sim.simulated ? `Network fee only, about ${plan.sim.feeStrk.toFixed(3)} STRK` : "Network fee only, set by your wallet") : "Network fee only: -";
  // The review step (lib/starknet/launcherFlow.ts curveReview), from the checked plan and the form's own numbers.
  const bundleRows = bundle.filter((b) => b.to.trim() && Number(b.strk) > 0);
  const bundleStrk = bundleRows.reduce((t, b) => t + (Number(b.strk) || 0), 0);
  const reviewModel = reviewing && plan?.sim.ok ? curveReview({
    name: plan.name || f.name, symbol: plan.symbol || f.symbol, opensAt: fmtUsd(plan.caps.openUsd), graduatesAt: fmtUsdCompact(plan.caps.gradUsd),
    firstBuy: devNum > 0 ? `${f.devBuy} STRK` : "", bundleWallets: bundleRows.length, bundleStrk: String(Number(bundleStrk.toFixed(6))), openingPct: plan.openingPct,
    toLaunch: fundsLine, tradeLine: `${Number((platPct + creatorPct).toFixed(2))}% trading fee: ${platPct}% STARKPad, ${creatorPct}% you`,
    afterGrad: v2 ? `${(protocolBps + v2.lpBaseBps) / 100}% trading fee: ${platPct}% STARKPad, ${v2.lpBaseBps / 100}% you` : cfg ? `Ekubo pool, ${cfg.lpCreatorShareBps / 100}% of its fee to you` : "-",
    supplyShare: cfg?.v3 && supplyBps ? `${supplyBps / 100}% of supply` : "", premium, maxBuy, allowlist: allowlist.length, allowlistSecs: allowlist.length ? Math.round(Number(f.allowSecs || "0") * 60) : 0,
    premiumFree: cfg?.v4 ? pf.list.length : null,
    ...(cfg?.v4 ? { maxWallet: mwOut?.parsed.length && !mwOut.error ? tierSummary(mwOut.parsed, liveStrkUsd) : "Off" } : {}),
    appFee: plan.appFee && BigInt(plan.appFee.amount) + BigInt(plan.appFee.later) > 0n ? `${bpsLabel(plan.appFee.bps)} on the bundle, ${fmtUnits(BigInt(plan.appFee.amount) + BigInt(plan.appFee.later), 18, 4)} STRK` : "",
    warn: { premium, maxBuyBps: maxBuy.bps, openingPct: plan.openingPct, allowlistCount: allowlist.length, allowlistSecs: allowlist.length ? Math.round(Number(f.allowSecs || "0") * 60) : 0, ...(v2 ? { platformBps: protocolBps, platformMinBps: v2.minPlatformBps } : {}) },
  }) : null;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-5">
        {!live && q.data && <p className="rounded-xl border border-warn/40 bg-warn/[0.06] px-3 py-2 text-center text-xs text-warn">Bonding-curve launches open as soon as STARKPad&apos;s curve contract is on Starknet.</p>}

        <section aria-label="Your token">
          <h3 className="mb-2 text-[13.5px] font-semibold text-fg">Your token</h3>
          {X_LAUNCH_ON && xPrefilled && <p role="status" data-x-prefill className="mb-2 rounded-xl border border-warn/40 bg-warn/[0.06] px-3 py-2 text-xs text-warn">{X_NOTICE}</p>}
          <TokenBasics id="sp-curve" name={f.name} symbol={f.symbol} onName={(v) => set("name", v)} onSymbol={(v) => set("symbol", v)} profile={details} onProfile={setDetails} />
        </section>

        {X_LAUNCH_ON && <XLaunchHelper name={f.name} symbol={f.symbol} curve={{ vq, protocolBps, supplyBps }} />}

        {/* One choice for most launches: Standard (the defaults) or Fair launch (Strong anti-snipe, 0.5% max buy, no
            opening buy). Custom values stay in Advanced. */}
        <LaunchStylePicker id="sp-curve" styles={CURVE_STYLES} value={styleNow} onPick={pickStyle} />

        {/* Starting price: the presets (the curve slider is in Advanced). */}
        <section aria-label="Starting price">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2">
            <h3 className="text-[13.5px] font-semibold text-fg">Starting price <span className="num text-[#EC796B]">{fmtUsdCompact(caps.openQuote * strkUsd)}</span></h3>
            <span className="text-[11px] text-mut">price rises as people buy · graduates at {fmtUsdCompact(caps.gradQuote * strkUsd)}</span>
          </div>
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Starting price">
            {CURVE_PRESETS.map((p) => (
              <button key={p.key} type="button" role="radio" aria-checked={preset === p.key} onClick={() => { setPreset(p.key); setVq(p.vq); setPlan(null); }}
                className={clsx("rounded-xl border px-2.5 py-2.5 text-left transition sm:px-3", preset === p.key ? "border-[#EC796B]/60 bg-[#EC796B]/10" : "border-white/[0.08] hover:border-white/20")}>
                <span className={clsx("block text-[13px] font-bold sm:text-sm", preset === p.key ? "text-[#EC796B]" : "text-fg")}>{CURVE_PRESET_NAME[p.key] ?? p.label} <span className="num">{fmtUsdCompact(capsFor(p.vq, supplyBps).openQuote * strkUsd)}</span></span>
                <span className="block text-[11px] leading-snug text-mut">graduates {fmtUsdCompact(capsFor(p.vq, supplyBps).gradQuote * strkUsd)}</span>
              </button>
            ))}
          </div>
        </section>

        <section aria-label="Buy some yourself">
          <h3 className="mb-2 text-[13.5px] font-semibold text-fg">Buy some yourself <span className="font-normal text-mut">(optional)</span></h3>
          <div className="amount-box">
            <input className="amount-input" inputMode="decimal" autoComplete="off" placeholder="0" value={f.devBuy} onChange={(e) => set("devBuy", e.target.value.replace(/[^\d.]/g, ""))} aria-label="Your first buy, STRK" aria-invalid={tooMuch} aria-describedby="sp-curve-buy-msg" />
            <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">STRK</span>
          </div>
          <p id="sp-curve-buy-msg" className="mt-1.5 text-[11.5px]" aria-live="polite">
            {tooMuch ? (
              <span className="text-danger">{buyErr}{!bundleOn && <> <button type="button" className="font-semibold underline" onClick={() => set("devBuy", floorSig(maxDev))}>Use max</button></>}</span>
            ) : (
              <span className="text-mut">{devNum > 0 ? <>You get about <span className="num text-fg">{devPct < 0.01 ? "<0.01" : devPct}%</span> of supply</> : isOwner ? "No cap for STARKPad's own launches." : `Up to ${MAX_OPENING_PCT}% of supply.`}</span>
            )}
          </p>
        </section>

        {/* What it costs: one box, before the button, readable without a wallet ("-" until read). */}
        <CostBox rows={[
          ["To launch", fundsLine, plan?.sim.ok ? undefined : "Read when you connect your wallet"],
          ...(devNum > 0 ? [["Your first buy", `${f.devBuy} STRK`] as [string, string]] : []),
          ...(cfg?.v3 && supplyBps ? [["STARKPad share", `${supplyBps / 100}% of supply`] as [string, string]] : []),
          ["Every trade", `${Number((platPct + creatorPct).toFixed(2))}% trading fee: ${platPct}% STARKPad, ${creatorPct}% you`],
          ["After graduation", v2 ? `${(protocolBps + v2.lpBaseBps) / 100}% trading fee: ${platPct}% STARKPad, ${v2.lpBaseBps / 100}% you` : cfg ? `Ekubo pool, ${cfg.lpCreatorShareBps / 100}% of its fee to you` : "-"],
        ]}>
          <p className="text-[11px] text-mut"><span className="font-semibold text-fg">Heads up:</span> STARKPad can move this token&apos;s creator fees (for example to holders if the creator leaves). Liquidity stays locked forever. <LearnMore to="takeover" /></p>
        </CostBox>

        {err && <p role="alert" className="text-center text-xs text-danger">{humanizeLaunchError(err)}</p>}
        {!err && formErr && !tooMuch && (
          <p role="alert" className="text-center text-xs text-warn">
            {formErr}
            {advErr && !showMore && <> <button type="button" className="underline decoration-dotted" onClick={() => setShowMore(true)}>Show in Advanced</button></>}
          </p>
        )}
        {!conn ? (
          <div className="text-center">
            <ConnectNetworkButton network="starknet" label={COPY.connect} fullWidth className="min-h-[52px] !text-[15px]" />
            <p className="mt-1.5 text-[11px] text-mut">{COPY.connectSub}</p>
          </div>
        ) : reviewModel ? (
          <LaunchReview model={reviewModel} onBack={() => setReviewing(false)} onConfirm={confirmLaunch} busy={follow || (stage === "preview" ? "Checking…" : stage === "sign" ? "Confirm in your wallet…" : stage === "landing" ? "Landing on Starknet…" : "")} confirmLabel={`Confirm and launch $${f.symbol.toUpperCase()}`} />
        ) : (
          <button type="button" className="min-h-[52px] w-full rounded-xl py-3 text-[15px] font-bold text-[#1a0b08] transition enabled:hover:brightness-110 disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }} disabled={!ready} onClick={launch}>
            {follow || (stage === "preview" ? "Checking…" : stage === "sign" ? "Confirm in your wallet…" : stage === "landing" ? "Landing on Starknet…" : f.name.trim() && f.symbol ? `Launch $${f.symbol.toUpperCase()}` : COPY.needName)}
          </button>
        )}
        {plan?.sim.ok && (
          <p className="text-center text-[11px] text-mut">
            Token {shortAddr(plan.token)} · opens at {fmtUsd(plan.caps.openUsd)}{plan.openingPct > 0 && <> · launch buys {plan.openingPct}% ({plan.inTx} in the launch transaction{plan.followUps.length ? `, ${plan.followUps.length} right after` : ""})</>}
            {plan.appFee && BigInt(plan.appFee.amount) + BigInt(plan.appFee.later) > 0n && <> · App fee {bpsLabel(plan.appFee.bps)} on the bundle {fmtUnits(BigInt(plan.appFee.amount) + BigInt(plan.appFee.later), 18, 4)} STRK</>}
          </p>
        )}
        <p className="text-center text-[10.5px] text-mut">Liquidity can&apos;t be withdrawn, by you or anyone. Most new tokens lose their value. <Link href="/starknet/terms" className="underline decoration-dotted hover:text-fg">Terms</Link></p>

        {/* Advanced, BELOW the button: defaults are fine for most launches. */}
        <button type="button" className="flex min-h-[44px] w-full items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.015] px-3 text-left text-[13px] transition hover:border-white/20" onClick={() => setShowMore((a) => !a)} aria-expanded={showMore} aria-controls="sp-curve-advanced">
          <span className="font-semibold text-fg">Advanced settings <span className="font-normal text-mut">(optional)</span></span>
          <span className="ml-auto hidden truncate text-[12px] text-mut sm:inline">Defaults are fine for most launches</span>
          <span aria-hidden className={clsx("ml-auto shrink-0 text-mut transition-transform sm:ml-0", showMore && "rotate-180")}>▾</span>
        </button>

        {/* Advanced: always mounted (hidden, never unmounted); it opens by itself when something in it blocks the launch. */}
        <div id="sp-curve-advanced" hidden={!showMore} className="space-y-3 rounded-xl border border-white/[0.07] p-3">
          {v2 && (
            <label className="block">
              <span className="text-[10.5px] uppercase tracking-wide text-mut">STARKPad&apos;s part of the trading fee</span>
              <select className="input mt-1 w-full font-mono text-xs" aria-label="STARKPad's part of the trading fee" value={protocolBps} onChange={(e) => { setPlatformBps(Number(e.target.value)); setPlan(null); }}>
                {Array.from({ length: Math.floor((v2.maxPlatformBps - v2.minPlatformBps) / 50) + 1 }, (_, i) => v2.minPlatformBps + i * 50).concat(v2.defaultPlatformBps).filter((x, i, a) => a.indexOf(x) === i).sort((a, b) => a - b).map((b) => <option key={b} value={b}>{(b / 100).toFixed(b % 100 ? 1 : 0)}%{b === v2.minPlatformBps ? " (lowest)" : ""}</option>)}
              </select>
              <span className="mt-1 block text-[10.5px] text-mut">Lowest by default. Fixed at launch: the platform can only lower it, never raise it.</span>
            </label>
          )}
          <div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="text-[10.5px] uppercase tracking-wide text-mut">Curve · starts at {fmtUsdCompact(caps.openQuote * strkUsd)}</span>
              <span className="num text-[10.5px] text-mut">{Math.round(strk(vq)).toLocaleString("en-US")} STRK virtual · lowest start {fmtUsdCompact(floorUsd)}</span>
            </div>
            <input type="range" min={0} max={STEPS} value={Math.max(0, Math.min(STEPS, posOf(vq)))} aria-label="Starting market cap"
              onChange={(e) => { setPreset(""); setVq(vqAt(Number(e.target.value))); setPlan(null); }} className="mt-1 h-11 w-full accent-[#EC796B]" />
            <p className="mt-1 text-[10.5px] text-mut">{liveStrkUsd ? "" : `USD figures use a reference STRK price ($${CURVE.referenceStrkUsd}) until the live one loads. `}Lowest start: {fmtUsdCompact(floorUsd)}. Graduates after {Math.round(caps.raiseQuote).toLocaleString("en-US")} STRK of buys. <LearnMore to="curve" /></p>
          </div>
          <Choice label="Bot protection: early buyers pay extra" value={custom.premium ? "custom" : f.snipe} options={{ ...SNIPE, custom: CUSTOM_OPT }} onPick={(k) => { if (k === "custom") setC({ premium: true }); else { setC({ premium: false }); set("snipe", k); } }} />
          {custom.premium && (
            <TimedInputs id="sp-curve-premium" pct={custom.pPct} min={custom.pMin} pctLabel="Premium at the open, %" minLabel="Falls to 0 over, minutes" maxMin={Math.floor((cfg?.v4?.maxLaunchFeeWindow ?? 3600) / 60)} error={premiumCk?.error ?? ""}
              onPct={(v) => setC({ pPct: v })} onMin={(v) => setC({ pMin: v })} />
          )}
          {premium.bps > 0 && <TaxTimeline t={premium} label="Anti-snipe premium" />}
          {cfg?.v4 && premium.bps > 0 && <PremiumFreeBox text={premiumText} creator={address ?? undefined} onChange={(v) => { setPremiumText(v); setPlan(null); setErr(""); }} />}
          <Choice label="Max buy per wallet" value={custom.maxBuy ? "custom" : f.maxBuy} options={{ ...MAXBUY, custom: CUSTOM_OPT }} onPick={(k) => { if (k === "custom") setC({ maxBuy: true }); else { setC({ maxBuy: false }); set("maxBuy", k); } }} />
          {custom.maxBuy && (
            <TimedInputs id="sp-curve-maxbuy" pct={custom.mPct} min={custom.mMin} pctLabel="Max per wallet, % of supply" minLabel="For, minutes" maxMin={60} error={maxBuyCk?.error ?? ""}
              onPct={(v) => setC({ mPct: v })} onMin={(v) => setC({ mMin: v })} />
          )}
          <p className="text-[10.5px] text-mut">Max buy counts every buy a wallet pays for during the window (its own and any bundle it pays for). The launch transaction itself is exempt.</p>
          {cfg?.v4 && <MaxWalletBox on={mw.on} rows={mw.rows} strkUsd={liveStrkUsd} mcap0={mcap0} onChange={(on, rows) => { setMw({ on, rows }); setPlan(null); setErr(""); }} />}
          <div>
            <div className="flex items-baseline justify-between">
              <span className="text-[10.5px] uppercase tracking-wide text-mut">Bundle · up to {MAX_BUNDLE_WALLETS} wallets, in the launch transaction</span>
              <span className="num text-[10.5px] text-mut">{bundle.length}/{MAX_BUNDLE_WALLETS}</span>
            </div>
            <div className="mt-1.5"><BundleEditor value={bundle} onChange={(v) => { setBundle(v); setPlan(null); }} projection={afterDev} /></div>
            <p className="mt-1 text-[10.5px] text-mut">You pay for each wallet&apos;s buy, plus the app fee ({bpsLabel(SN_LAUNCH_BUNDLE_FEE_BPS)}) on top. Your buy + bundle: at most {MAX_OPENING_PCT}% of the supply. <LearnMore to="bundles" /></p>
          </div>
          <div>
            <div className="flex items-baseline justify-between">
              <span className="text-[10.5px] uppercase tracking-wide text-mut">Allowlist · only these wallets buy at first</span>
              <span className="num text-[10.5px] text-mut">{allowlist.length}/{MAX_ALLOWLIST}</span>
            </div>
            <textarea className={clsx("input mt-1 min-h-[60px] resize-y font-mono text-[11px]", (badAllow.length > 0 || allowlist.length > MAX_ALLOWLIST) && "border-danger/60")} placeholder="Starknet addresses, one per line (empty = off)" aria-label="Allowlist addresses" value={allowText} onChange={(e) => { setAllowText(e.target.value); setPlan(null); }} />
            {allowlist.length > 0 && (
              <label className="mt-1.5 flex items-center gap-2 text-[11px] text-mut">for
                <input className={clsx("input w-16 py-1 text-right font-mono text-xs", allowMinErr && "border-danger/60")} inputMode="numeric" value={f.allowSecs} onChange={(e) => set("allowSecs", e.target.value.replace(/\D/g, "").slice(0, 2))} onBlur={(e) => { const v = clampAllowlistMinutes(e.target.value); if (v !== f.allowSecs) set("allowSecs", v); }} aria-invalid={!!allowMinErr} aria-label="Allowlist minutes" />
                min (max 60), then everyone</label>
            )}
          </div>
        </div>
        {isOwner && cfg?.v3 && <SupplyOwner current={supplyBps} max={cfg.v3.maxPlatformSupplyBps ?? MAX_PLATFORM_SUPPLY_BPS} onDone={() => void q.refresh()} />}
      </div>

      <div className="self-start rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4">
        <div className="mb-1 flex items-baseline justify-between">
          <span className="text-[11px] uppercase tracking-wide text-mut">Bonding curve</span>
          <span className="num text-xs text-mut">{fmtUsdCompact(caps.openQuote * strkUsd)} → {fmtUsdCompact(caps.gradQuote * strkUsd)}</span>
        </div>
        <CurvePath vq={vq} strkUsd={strkUsd} opening={proj.after} supplyBps={supplyBps} />
        <dl className="mt-3 grid grid-cols-2 gap-1.5 text-[11px]">
          <Kv k="Opens at" v={fmtUsdCompact(caps.openQuote * strkUsd)} />
          <Kv k="Graduates at" v={fmtUsdCompact(caps.gradQuote * strkUsd)} />
          <Kv k="Raised at graduation" v={`${Math.round(caps.raiseQuote).toLocaleString("en-US")} STRK`} />
          <Kv k="Locked in Ekubo" v={`${(Number(supplySplit(supplyBps).pool) / 1e12).toFixed(1)}M tokens + all STRK`} />
          {supplyBps > 0 && <Kv k="To STARKPad at launch" v={`${supplyBps / 100}% · ${fmtTokens(supplySplit(supplyBps).cut)} tokens`} />}
          {proj.rows.length > 0 && <Kv k="Launch buys" v={`${proj.pct}% for ${Math.round(strk(proj.spend)).toLocaleString("en-US")} STRK`} warn={tooMuch} />}
          {proj.rows.length > 0 && <Kv k="Cap after them" v={fmtUsdCompact(mcapQuote(proj.after) * strkUsd)} />}
        </dl>
        <ul className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
          {["1 transaction", "1B supply · no owner, no mint", "Graduates to a locked Ekubo pool", ...(premium.bps ? [`Bot protection: up to ${premium.bps / 100}% extra, 0 after ${premium.secs / 60} min`] : []), ...(maxBuy.bps ? [`Max buy ${maxBuy.bps / 100}% per wallet, ${maxBuy.secs / 60} min`] : []), ...(allowlist.length ? [`Allowlist ${f.allowSecs || 0} min`] : [])].map((t) => (
            <li key={t} className="rounded-full border border-white/[0.08] px-2.5 py-1 text-mut">{t}</li>
          ))}
        </ul>
        <p className="mt-3 text-[10.5px] text-mut">The last buy moves the pool share and every STRK raised into a locked Ekubo pool. <LearnMore to="graduation" /></p>
      </div>
    </div>
  );
}

const CUSTOM_OPT = { label: "Custom", hint: "set your own" };

/** A custom percentage + minutes pair (premium or max buy), typed freely and checked as typed. */
function TimedInputs({ id, pct, min, pctLabel, minLabel, maxMin, error, onPct, onMin }: { id: string; pct: string; min: string; pctLabel: string; minLabel: string; maxMin: number; error: string; onPct: (v: string) => void; onMin: (v: string) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2" data-custom-timed={id}>
      <label className="block text-[11px] text-mut">{pctLabel}
        <input className={clsx("input mt-1 py-1.5 text-right font-mono text-xs", error && "border-danger/60")} inputMode="decimal" value={pct} onChange={(e) => onPct(e.target.value.replace(/[^\d.]/g, "").slice(0, 7))} aria-invalid={!!error} aria-describedby={`${id}-msg`} />
      </label>
      <label className="block text-[11px] text-mut">{minLabel} (max {maxMin})
        <input className={clsx("input mt-1 py-1.5 text-right font-mono text-xs", error && "border-danger/60")} inputMode="numeric" value={min} onChange={(e) => onMin(e.target.value.replace(/\D/g, "").slice(0, 4))} aria-invalid={!!error} aria-describedby={`${id}-msg`} />
      </label>
      <p id={`${id}-msg`} className="col-span-2 min-h-[1rem] text-[11px] text-danger" role="alert">{error}</p>
    </div>
  );
}

/** Plain names for the curve presets (lib/starknet/curvePad.ts CURVE_PRESETS keeps the numbers). */
const CURVE_PRESET_NAME: Record<string, string> = { pump: "Standard", micro: "Small start", deep: "Big start" };

/** The platform owner (curve pad v3): the share of supply FUTURE launches pay STARKPad at create, 0-1%.
 *  Launches already made keep the share they were created with. */
function SupplyOwner({ current, max, onDone }: { current: number; max: number; onDone: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bps, setBps] = useState(current);
  const [busy, setBusy] = useState(false);
  async function apply() {
    if (!conn) return;
    setBusy(true);
    try {
      const p = await postJson<{ calls: Plan["calls"]; sim: { ok: boolean; revertReason?: string } }>("/api/starknet/curve", { action: "admin", op: "supply", sender: address, bps });
      if (!p.sim.ok) throw new Error(`Check failed: ${p.sim.revertReason ?? "unknown"}`);
      const tx = await executeStarknet(conn, p.calls);
      const r = await waitStarknetTx(tx);
      if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `Reverted: ${r.reason ?? ""}` : `Still pending: ${voyager("tx", tx)}`);
      toast({ kind: "ok", text: `New launches now pay ${bps / 100}% of supply to STARKPad` });
      onDone();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-xl border border-white/[0.07] p-3 text-[12px]">
      <summary className="cursor-pointer text-xs font-semibold">Platform owner: share of supply at launch</summary>
      <p className="mt-1.5 text-[11px] text-mut">Now {current / 100}% of every new launch&apos;s supply goes to STARKPad in the launch transaction. Changing it applies to future launches only.</p>
      <div className="mt-2 flex items-center gap-2">
        <select className="input py-1.5 text-xs" aria-label="Share of supply to STARKPad at launch" value={bps} onChange={(e) => setBps(Number(e.target.value))}>
          {Array.from({ length: Math.floor(max / 10) + 1 }, (_, i) => i * 10).concat(current).filter((x, i, a) => a.indexOf(x) === i).sort((a, b) => a - b).map((b) => <option key={b} value={b}>{(b / 100).toFixed(b % 100 ? (b % 10 ? 2 : 1) : 0)}%</option>)}
        </select>
        <button type="button" className="btn-ghost btn-sm" disabled={busy || bps === current || !conn} onClick={apply}>{busy ? "Setting…" : "Set"}</button>
      </div>
    </details>
  );
}

function Choice<K extends string>({ label, value, options, onPick }: { label: string; value: K; options: Record<K, { label: string; hint: string }>; onPick: (k: K) => void }) {
  return (
    <div role="group" aria-label={label}>
      <span className="text-[10.5px] uppercase tracking-wide text-mut">{label}</span>
      <div className={clsx("mt-1.5 grid gap-1.5", Object.keys(options).length > 3 ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3")} role="radiogroup" aria-label={label}>
        {(Object.keys(options) as K[]).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={value === k} onClick={() => onPick(k)}
            className={clsx("rounded-lg border px-2 py-1.5 text-center", value === k ? "border-[#EC796B]/60 bg-[#EC796B]/10" : "border-white/[0.08] hover:border-white/20")}>
            <span className={clsx("block text-xs font-bold", value === k ? "text-[#EC796B]" : "text-fg")}>{options[k].label}</span>
            <span className="block text-[10px] text-mut">{options[k].hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Kv({ k, v, warn }: { k: string; v: string; warn?: boolean }) {
  return (
    <div className="rounded-lg border border-white/[0.07] px-2.5 py-1.5">
      <dt className="text-mut">{k}</dt>
      <dd className={clsx("num font-semibold", warn ? "text-warn" : "text-fg")}>{v}</dd>
    </div>
  );
}

/** Market cap (log) against STRK raised, from the opening to graduation; the launch buys marked. */
function CurvePath({ vq, strkUsd, opening, supplyBps = 0 }: { vq: bigint; strkUsd: number; opening: { virtualQuoteReserves: bigint; realTokenReserves: bigint }; supplyBps?: number }) {
  const W = 360, H = 170, P = { l: 6, r: 6, t: 12, b: 18 };
  const c0 = capsFor(vq, supplyBps);
  const raise = c0.raiseQuote;
  const v0 = strk(vq);
  const m = (q: number) => c0.openQuote * (1 + q / v0) ** 2 * strkUsd;
  const pts = Array.from({ length: 49 }, (_, i) => (raise * i) / 48);
  const lo = Math.log10(m(0)), hi = Math.log10(m(raise));
  const x = (q: number) => P.l + (q / raise) * (W - P.l - P.r);
  const y = (q: number) => H - P.b - ((Math.log10(m(q)) - lo) / (hi - lo || 1)) * (H - P.t - P.b);
  const line = pts.map((q, i) => `${i ? "L" : "M"}${x(q).toFixed(1)},${y(q).toFixed(1)}`).join("");
  const openQ = strk(opening.virtualQuoteReserves) - v0;
  const sold = 1 - Number(opening.realTokenReserves) / Number(supplySplit(supplyBps).curve);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Market cap against STRK raised, up to graduation">
      <defs>
        <linearGradient id="spc-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#EC796B" stopOpacity=".35" />
          <stop offset="1" stopColor="#EC796B" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line}L${x(raise)},${H - P.b}L${x(0)},${H - P.b}Z`} fill="url(#spc-area)" />
      <path d={line} fill="none" stroke="#EC796B" strokeWidth="2" strokeLinejoin="round" />
      {openQ > 0 && <line x1={x(openQ)} x2={x(openQ)} y1={P.t} y2={H - P.b} stroke="#F4A48B" strokeDasharray="3 3" strokeOpacity=".7" />}
      {openQ > 0 && <text x={Math.min(x(openQ) + 4, W - 70)} y={P.t + 8} fontSize="9" fill="currentColor" fillOpacity=".7">launch buys {(sold * 100).toFixed(1)}%</text>}
      <circle cx={x(0)} cy={y(0)} r="3.5" fill="#EC796B" />
      <circle cx={x(raise)} cy={y(raise)} r="4" fill="#070727" stroke="#EC796B" strokeWidth="1.5" />
      <text x={x(raise) - 6} y={y(raise) + 14} fontSize="9.5" fill="currentColor" fillOpacity=".8" textAnchor="end">graduation {fmtUsdCompact(m(raise))}</text>
      <text x={P.l} y={H - 4} fontSize="9" fill="currentColor" fillOpacity=".5">0 STRK raised</text>
      <text x={W - P.r} y={H - 4} fontSize="9" fill="currentColor" fillOpacity=".5" textAnchor="end">{Math.round(raise).toLocaleString("en-US")} STRK</text>
    </svg>
  );
}
