"use client";
// INK Launcher's launch form: 1 Your token, 2 Starting price, 3 Opening buys (yours, plus an optional bundle for other
// wallets, all in the launch transaction), Advanced (closed), and one summary card beside the Launch button.
//
// No money logic lives here. The form turns what was typed into the app's own launch calls (lib/client/exec.ts:
// launchClient / launchCurveClient / launchAndBuyClient / launchCurveAndBuyClient), which carry the chain switch, the
// launch guard, the wrap and approval for a first buy, and the receipt. What is sent is decided by the pure
// lib/inkpad/launch.ts (tested offline in scripts/inkpad-launch.test.mjs and driven on an Ink mainnet fork by ci/inkpad-e2e.mjs).
// The token is shown as launched only after its transaction's receipt came back with the Launched event.
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useAccount } from "wagmi";
import { getAddress, type Address, type Hex, type TransactionReceipt } from "viem";
import clsx from "clsx";
import { InkCoin } from "./InkCoin";
import { InkSpin } from "./InkToken";
import { inkCoinName, inkCoinToUsdText, inkCoinUsdRef, inkUsdToCoinText } from "@/lib/inkpad/coins";
import { loadArcSwap, loadExec } from "@/lib/client/tradeConsts";
import { simulateBundle } from "@/lib/client/curveSim";
import { inkCopy } from "@/lib/inkpad/copy";
import { inkLogoFromFile } from "@/lib/inkpad/logoFile";
import { formatWei, DEFAULT_CURVE_VIRTUAL_BASE } from "@/lib/curveCustom";
import { fmtBps, fmtPct, fmtUsdCompact, fmtWei, shortAddr } from "@/lib/format";
import { quotesFor, v2DexName } from "@/lib/chains";
import { capUnitFor, formatCap } from "@/lib/capUnits";
import { inkCreatorTaxNote, inkPoolVenue } from "@/lib/inkpad/venue";
import { liveUsd, useNativeUsd } from "@/components/dev/devUi";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { CaretDown, Check, Close, Copy, ImagePlus } from "@/components/icons";
import { INKPAD, inkTokenHref } from "@/lib/inkpad/site";
import {
  INK_BUNDLE_MAX, INK_DESCRIPTION_MAX, INK_DRAFT, INK_LOGO_CAP, INK_NAME_MAX, INK_TICKER_MAX, inkBuyLegs, inkLaunchCommon, inkLaunchPreview, inkLaunchProblem, inkNeeds, inkWei,
  type InkBundleLeg, type InkLaunchDraft, inkTaxCap,
} from "@/lib/inkpad/launch";
import { INK_POOL_DRAFT, INK_POOL_WALLETS_MAX, inkBuyForShare, inkShareOfBuy, inkTidyAmount, inkPoolLaunchArgs, inkPoolPreview, inkPoolProblem, type InkPair, type InkPoolDraft } from "@/lib/inkpad/pool";
import { INK_DEV_SHARE_BPS, inkDevShareBps } from "@/lib/inkpad/devShare";
import { InkLate } from "./InkLate";
import { InkPairWith } from "./InkPairWith";
import { useInkPurse } from "./useInkPurse";
import { useTradeStep } from "./useTradeStep";
import { inkBlock, inkLookFor, inkOutcome, inkRefused, inkUnnamed } from "@/lib/inkpad/sent";
import { inkUnpayable } from "@/lib/inkpad/payable";
import { isNotSeenYet, TurnedBack } from "@/lib/inkpad/swap/receipt";
import { newTrade, tellPlan, type Step } from "@/lib/inkpad/tradeStep";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import { inkKeepLaunch, inkKeptLaunches, inkLaunchFound, type InkUnderway } from "@/lib/inkpad/underway";
import type { InkSharePlan } from "@/lib/inkpad/pool";
import { inkChain, inkTxUrl } from "./inkChain";
import { useInkPadFacts, inkLimitsFrom } from "./useInkPad";

const InkLaunchedShare = dynamic(() => import("./InkShareBuys").then((m) => m.InkLaunchedShare), { ssr: false });
const InkUnwrap = dynamic(() => import("./InkUnwrap").then((m) => m.InkUnwrap), { ssr: false });
/** What only sending needs. It is no part of the page's start: it is fetched once the form stands, and one that did not come is
 *  asked for again at the next need. */
const loadSending = async () => {
  const [exec, { explainWriteError }, hand, { inkTellRoute }] = await Promise.all([loadExec(), loadArcSwap(), import("./inkDistribute"), import("@/lib/inkpad/oneStepClient")]);
  return { exec, explainWriteError, hand, inkTellRoute };
};
const NOT_LOADED = "The page could not load what a launch needs. Check your connection, then press again.";
/** Stays in the wallet when all of it is meant for the first buys: a launch and what comes before it cost a small part of this. */
const LAUNCH_GAS = 100_000_000_000_000n;
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Ink has said what became of it: turned back, or another transaction went in its place. */
const over = (e: unknown) => isNotSeenYet(e) || (e as Error | null)?.name === "TurnedBack";

const SECTION = "card space-y-4 p-5 sm:p-6";
const STEP = "ink-step grid h-8 w-8 shrink-0 place-items-center rounded-full text-[13.5px] font-extrabold";
const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 text-[11.5px] leading-relaxed text-mut";

const sameAddress = (a: string | undefined, b: string | undefined) => !!a && a.toLowerCase() === b?.toLowerCase();
const eth = (w: bigint) => Number(formatWei(w));
const ethText = (w: bigint) => `${eth(w).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;

/** What a row that opens more of a card shows: its name, what is behind it, and an arrow that turns when it is open. */
function Fold({ title, note }: { title: string; note: string }) {
  return (<>
    <span className="min-w-0 flex-1"><b className="block text-[14px] font-bold leading-snug text-fg">{title}</b><span className="block text-[12px] font-normal leading-snug text-mut">{note}</span></span>
    <span className="ink-fold-dot" aria-hidden><CaretDown size={17} /></span>
  </>);
}

/** One-tap values for the field they belong to. The one that is in the field is lit. */
function Picks({ label, items, on, off, pick }: { label: string; items: readonly (readonly [value: string, text: string])[]; on: string; off?: boolean; pick: (v: string) => void }) {
  return (<>
    {items.map(([v, text]) => (
      <button key={text} type="button" className="ink-pick" aria-label={`${label}: ${text}`} aria-pressed={on === v} disabled={off} onClick={() => pick(v)}>{text}</button>
    ))}
  </>);
}
const SHARE_PICKS = [["", "None"], ["1", "1%"], ["2", "2%"], ["5", "5%"]] as const;
const CAP_PICKS = [["5000", "$5K"], ["10000", "$10K"], ["25000", "$25K"], ["50000", "$50K"]] as const;

function Head({ n, title, note }: { n: number; title: string; note?: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className={STEP} aria-hidden>{n}</span>
      <h2 className="lq-h3 !text-[21px]">{title}</h2>
      {note && <span className="text-[12px] text-mut">{note}</span>}
    </div>
  );
}

function Row({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[13px]" title={title}>
      <dt className="min-w-0 text-mut">{k}</dt>
      <dd className="num max-w-[75%] shrink-0 truncate text-right font-semibold text-fg">{v}</dd>
    </div>
  );
}

type Done = {
  token: Address; txHash: Hex; logoStripped: boolean; symbol: string; kept?: bigint;
  /** paired with another coin than ETH: the Bundler does not trade it */
  otherPair?: boolean;
  sentTo?: number; sendTx?: Hex | null; sendProblem?: string; plan?: InkSharePlan; owner?: Address; sending?: boolean;
  /** the hand-over is on its way, and Ink has not answered for a while */
  late?: Hex | null;
  /** the shares are not in the creator's wallet any more: nothing is offered to be sent again */
  gone?: boolean;
  /** holders share the creator tax: that the tax of buys is theirs too is the launch's last question, or a button */
  share?: "ask" | "offer";
};
const HERE = "The tokens for the other wallets are still in your wallet.", GONE = "The tokens for the other wallets are not in your wallet any more.";

export function InkLaunchForm() {
  const cfg = inkChain();
  const { address, isConnected } = useAccount();
  const { facts } = useInkPadFacts();
  const limits = useMemo(() => inkLimitsFrom(facts), [facts]);
  const price = useNativeUsd("ETH");
  const px = liveUsd(price); // 0 unless a live price answered: no dollar figure is drawn from a stale one
  const [d, setD] = useState<InkLaunchDraft>(INK_DRAFT);
  const [custom, setCustom] = useState(false);
  const [logoErr, setLogoErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const [late, setLate] = useState<Hex | null>(null); // sent, and Ink has not answered for a while
  const [held, setHeld] = useState(false); // (a launch that was sent before this page was loaded, and is not known yet)
  const running = useRef(false);
  const says = useTradeStep(busy || !!done?.sending, "Getting ready…"); // what the launch waits for, on its button
  const [addrCopied, setAddrCopied] = useState(false);
  // the launch button is at the end of a long form: once it has landed, bring the result to the top of the screen
  const landed = done?.token;
  useEffect(() => { if (landed) window.scrollTo({ top: 0 }); }, [landed]);
  const fileRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof InkLaunchDraft>(k: K, v: InkLaunchDraft[K]) => setD((s) => ({ ...s, [k]: v }));
  const setLeg = (i: number, v: Partial<InkBundleLeg>) => setD((s) => ({ ...s, bundle: s.bundle.map((l, j) => (j === i ? { ...l, ...v } : l)) }));

  // Two ways to open a market. "curve": a bonding curve in ETH that graduates to the pool. "pool": straight onto the
  // token's own pool, paired with a coin the creator picks (the pad's pairing coins, lib/chains.ts quotes).
  // owner 2026-12-18: "pool only now". Every launch opens straight on the token's own pool; the curve path stays in
  // the code, unreachable from the form.
  const market = "pool" as "curve" | "pool";
  const [pool, setPool] = useState<InkPoolDraft>(INK_POOL_DRAFT);
  const pairs: InkPair[] = useMemo(() => (cfg ? quotesFor(cfg).map((q) => ({ address: q.address, symbol: inkCoinName(q.symbol), decimals: q.decimals, unit: capUnitFor(cfg.key, q) })) : []), [cfg]);
  const [pairAddr, setPairAddr] = useState("");
  const pair = pairs.find((q) => q.address.toLowerCase() === pairAddr.toLowerCase()) ?? null;
  // the simple form pairs with wrapped ETH unless another coin is picked under Advanced
  useEffect(() => {
    if (pairAddr || !pairs.length) return;
    setPairAddr((pairs.find((q) => q.symbol === "WETH" || q.symbol === "ETH") ?? pairs[0]).address);
  }, [pairAddr, pairs]);
  // The opening market cap is typed in dollars wherever a dollar price is known for the pair coin (a dollar coin is
  // about $1; WETH and kBTC use the live ETH and BTC price). What the pad receives is still an amount of the pair
  // coin: the dollars are converted at the price shown under the field. No price read = the field is in the coin.
  const usdRef = inkCoinUsdRef(pair?.address);
  const refPrice = useNativeUsd(typeof usdRef === "string" ? usdRef : "ETH");
  const pairUsd = usdRef === 1 ? 1 : typeof usdRef === "string" ? liveUsd(refPrice) : 0;
  // The simple form asks for the token and a first buy. Everything else sits behind Advanced with these starting
  // values: paired with the chain's wrapped ETH, opening market cap $5,000 (typed in the pair coin when no dollar
  // price is read, in which case Advanced opens by itself because the cap has no default there).
  const [capUsd, setCapUsd] = useState("5000");
  const [adv, setAdv] = useState(false);
  useEffect(() => { if (pair && inkCoinUsdRef(pair.address) === null) setAdv(true); }, [pair]);
  const capInUsd = !!pair && pairUsd > 0;
  const pairDecimals = pair?.decimals ?? 18;
  // No dollar price came back: the cap has no default then and has to be typed in the coin, so its field is brought out.
  const capAsked = !!pair && !capInUsd && refPrice !== null && !pool.capText;
  useEffect(() => { if (!capAsked) return; const t = setTimeout(() => setAdv(true), 5_000); return () => clearTimeout(t); }, [capAsked]);
  // A cap typed in the coin stays that cap once a dollar price does arrive (it is not put back to $5,000).
  const inCoin = useRef({ pair: "", first: "", cap: "" });
  useEffect(() => {
    if (!capInUsd) {
      const c = inCoin.current;
      inCoin.current = c.pair === pairAddr ? { ...c, cap: pool.capText } : { pair: pairAddr, first: pool.capText, cap: pool.capText };
      return;
    }
    const was = inCoin.current;
    inCoin.current = { pair: "", first: "", cap: "" };
    const kept = was.pair === pairAddr && was.cap !== was.first ? inkCoinToUsdText(was.cap, pairUsd) : "";
    if (kept) { setCapUsd(kept); return; }
    const capText = inkUsdToCoinText(capUsd, pairUsd, pairDecimals);
    setPool((s) => (s.capText === capText ? s : { ...s, capText }));
  }, [capInUsd, capUsd, pairUsd, pairDecimals, pairAddr, pool.capText]);

  const me = address ?? "";
  const isPool = market === "pool";
  const poolTerms = isPool ? inkPoolPreview(d, pool, pair, limits, me) : null;
  // the other wallets that the launch pays: whether they can be paid is asked as soon as they are typed
  const paid = poolTerms ? [...(poolTerms.marketing && poolTerms.taxBps > 0 && poolTerms.marketingBps > 0 ? [{ who: "The marketing wallet", wallet: poolTerms.marketing }] : []), ...poolTerms.legs.map((l, i) => ({ who: `Wallet ${i + 1}`, wallet: l.wallet }))] : [];
  const paidKey = [pairAddr, ...paid.map((p) => p.wallet)].join(" ");
  const [unpayable, setUnpayable] = useState({ key: "", why: "" });
  useEffect(() => {
    if (!paid.length || !pair) return;
    let live = true;
    void inkUnpayable(paid, pair).then((why) => { if (live) setUnpayable({ key: paidKey, why }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- (`paidKey` is these)
  }, [paidKey, !pair]);
  const problem = (isPool ? inkPoolProblem(d, pool, pair, limits, me) : inkLaunchProblem(d, limits, me)) || (unpayable.key === paidKey ? unpayable.why : "");
  const built = problem || isPool ? null : inkLaunchCommon(d, limits, me);
  const poolBuilt = problem || !isPool ? null : inkPoolLaunchArgs(d, pool, pair, limits, me);
  // The summary's numbers come from the numbers alone, so they show while the token is still unnamed. What is sent is
  // `built`, which exists only once the whole form is valid, and its terms are these same ones (lib/inkpad/launch.ts).
  const terms = inkLaunchPreview(d, limits, me);
  // How much of the supply the opening buy gets, and the buy a chosen share needs: estimates from the pool's own
  // formula (lib/inkpad/pool.ts), shown only once the pad's fee and the platform's share of supply were read.
  // (the pool takes the pad's fee and the creator's own tax off every buy, the opening one too)
  // (a first buy as large as the whole opening is no opening at all: the shares are worked out without it, and one of them takes its place)
  const opening = poolTerms ?? (isPool && pool.buyText ? inkPoolPreview(d, { ...pool, buyText: "" }, pair, limits, me) : null);
  const feeForShare = facts.tokenFeeBps === null || !opening ? null : facts.tokenFeeBps + opening.taxBps;
  // what the dev's own launches keep in his wallet (0 for everybody else, and on a pad without that rule): those tokens
  // are not in the pool, so the estimates count them out like the platform's share
  const keptBps = isPool ? inkDevShareBps(cfg?.contracts.launchpad, address) : 0;
  const cutForShare = facts.platformSupplyBps === null ? null : facts.platformSupplyBps + keptBps;
  const shareKnown = feeForShare !== null && cutForShare !== null;
  const sharePct = poolTerms && shareKnown ? inkShareOfBuy(poolTerms.capRaw, poolTerms.buyRaw, feeForShare as number, cutForShare as number) : null;
  // The typed share stays while the estimate beside it still says about the same. Once the buy, the cap or another
  // wallet's amount makes it something else, the field empties instead of contradicting the estimate. (Not "any change":
  // a cap typed in dollars moves a little with every ETH price read.)
  const [share, setShare] = useState({ text: "", buy: "", filled: false, typed: false });
  const typedShare = Number(share.text);
  const shareHolds = share.filled ? sharePct !== null && Math.abs(sharePct - typedShare) <= Math.max(0.05, typedShare * 0.05) : share.buy === pool.buyText;
  const shareText = shareHolds ? share.text : "";
  const pickShare = (txt: string, typed: boolean) => {
    const t = txt.replace(/[^\d.]/g, "").slice(0, 6);
    if (!typed && !t) { // "None"
      setShare({ text: "", buy: "", filled: false, typed: false });
      setPool((s) => ({ ...s, buyText: "" }));
      return;
    }
    if (!opening || !pair || !shareKnown) return;
    // the share is of the whole opening buy, so what the other wallets already spend comes off your own part
    const raw = inkBuyForShare(opening.capRaw, Number(t) * 100, feeForShare as number, cutForShare as number) - (opening.buyRaw - opening.ownRaw);
    const buy = raw > 0n ? inkTidyAmount(raw, pair.decimals) : pool.buyText;
    setShare({ text: t, buy, filled: raw > 0n, typed });
    if (raw > 0n) setPool((s) => ({ ...s, buyText: buy }));
  };
  const canShare = !!opening && shareKnown;
  // what the wallet can pay the first buys with. (ETH that is wrapped already is used first)
  const { purse, again: readPurse } = useInkPurse((pair?.address ?? "0x") as Address, pair ? address : undefined);
  const ethPair = !!pair && sameAddress(pair.address, cfg?.contracts.weth);
  const money = !purse ? null : ethPair ? purse.eth + purse.weth : purse.held;
  const lacks = money !== null && !!poolTerms && poolTerms.buyRaw > 0n && poolTerms.buyRaw + (ethPair ? LAUNCH_GAS : 0n) > money;
  // wrapped ETH that is still there: a launch that was refused half way, or that bought less than was wrapped, leaves it behind
  const wrapped = purse ? inkUnwrapAmount(purse.weth) : 0n, [unwraps, setUnwraps] = useState(false);
  useEffect(() => { if (wrapped > 0n) setUnwraps(true); }, [wrapped]);
  const unwrap = unwraps && cfg && purse && !busy && !done?.sending ? <InkUnwrap chainId={cfg.chainId} weth={cfg.contracts.weth as Address} held={purse.weth} again={readPurse} /> : null;
  // the typed buy in dollars, beside it: only at a price that was read
  const buyUsd = pairUsd > 0 && Number(pool.buyText) > 0 ? fmtUsdCompact(Number(pool.buyText) * pairUsd) : "";
  // the tax and its split, from whichever market is picked
  const split = isPool ? poolTerms : terms;
  const sharesTax = !!split && split.holdersBps > 0 && split.taxBps > 0;
  const vbTyped = inkWei(d.startText);
  const lowest = limits.minVirtualBase;
  const feeBps = facts.tradeFeeBps;
  const venue = cfg ? inkPoolVenue(facts.v4Venue, v2DexName(cfg)) : "the pool";
  // The opening buys, on the app's curve model: only once the pad's fee was read (it is part of the math). An
  // estimate: the creator's own leg is shown whole (a creator tax on it is paid to the creator); every other wallet
  // is shown less the creator tax, which is token-side and does not move the curve. "-" until it can be worked out.
  const legsWei = terms ? [...(terms.buyWei > 0n ? [terms.buyWei] : []), ...terms.legs.map((l) => l.wei)] : [];
  const sim = terms && legsWei.length && feeBps !== null ? simulateBundle(legsWei, feeBps, 0, terms.virtualBase) : null;
  const taxCut = (pct: number) => (terms ? pct * (1 - terms.taxBps / 10_000) : pct);
  const minePct = sim && terms && terms.buyWei > 0n ? sim.legs[0].pctOfSupply : null;
  const bundlePct = sim && terms ? sim.legs.slice(terms.buyWei > 0n ? 1 : 0).reduce((a, l) => a + taxCut(l.pctOfSupply), 0) : null;
  const mine = minePct === null ? null : { totalPctOfSupply: minePct };
  const usdOf = (w: bigint) => (px > 0 ? fmtUsdCompact(eth(w) * px) : null);
  const withUsd = (w: bigint) => { const u = usdOf(w); return u ? `${ethText(w)} (${u})` : ethText(w); };

  // what every launch needs, and the way to the one that is still missing
  const root = useRef<HTMLDivElement>(null);
  const needs = inkNeeds(d);
  const next = needs.find((n) => !n.done);
  const go = (k: string) => {
    if (k === "logo") return void fileRef.current?.click();
    const el = root.current?.querySelector<HTMLInputElement>(`[data-ink-f="${k}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
  };

  async function pickLogo(file: File | undefined) {
    setLogoErr("");
    if (!file) return;
    if (!file.type.startsWith("image/")) return setLogoErr("Pick an image (PNG, JPG, WebP or GIF).");
    if (file.size > 25 * 1024 * 1024) return setLogoErr("That image is too large. Keep it under 25 MB."); // (it never leaves this device: a phone's largest photos fit)
    try {
      const out = await inkLogoFromFile(file, INK_LOGO_CAP);
      if (out.length > INK_LOGO_CAP + 400) return setLogoErr("That image could not be made small enough. Try a simpler one.");
      if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(out)) return setLogoErr("That image format is not supported.");
      set("logo", out);
    } catch {
      setLogoErr("That image could not be read.");
    }
  }

  /** What the page says about shares that were not sent. Where the tokens are is read, not taken for granted: a send may have
   *  landed although it ended in an error. */
  async function unsent(d: Done, owner: Address, plan: InkSharePlan | undefined, e?: unknown): Promise<Done> {
    const { hand, explainWriteError } = await loadSending();
    const here = !cfg || !plan ? null : inkRefused(e) ? true : await hand.inkStillHeld(cfg.chainId, owner, d.token, plan);
    const said = e ? explainWriteError(e, cfg?.key ?? "").trim().replace(/([^.!?…])$/, "$1.") : "";
    const why = [said, here ? HERE : here === false && !/holds fewer of these/.test(said) ? GONE : ""].filter(Boolean).join(" "); // (inkSendGuard's own words say it already)
    return { ...d, plan, owner, sending: false, late: null, gone: here === false, sendProblem: why || "The tokens for the other wallets were not sent yet." };
  }
  /** Hands each other wallet its share of a launch that has landed (shown only after its receipt). `since`: the block of a launch
   *  that this page has only found again: the hand-over may have been sent already, and the wallet is not asked by itself. */
  async function finish(done0: Done, owner: Address, got: bigint, own: bigint, legs: readonly { wallet: string; raw: bigint }[], since?: number): Promise<Done> {
    if (!cfg) return done0;
    const pad = getAddress(cfg.contracts.launchpad), { hand } = await loadSending();
    const readKept = async () => (inkDevShareBps(pad, owner) > 0 ? hand.inkKeptAtLaunch(pad, done0.token, owner, done0.txHash) : 0n);
    if (!legs.length) {
      const kept = await readKept().catch(() => 0n);
      return kept > 0n ? { ...done0, kept } : done0;
    }
    let plan: InkSharePlan | undefined;
    const slow = (hash: Hex | null) => { setLate(null); setDone({ ...done0, plan, owner, sending: true, late: hash }); };
    try {
      const kept = await readKept(); // never shared out: only the bought tokens are
      if (kept > 0n) done0 = { ...done0, kept };
      plan = await hand.inkSharePlan(cfg.chainId, owner, done0.token, own, legs, kept, got);
      const s = since === undefined ? await hand.inkSendShares(cfg.chainId, owner, done0.token, done0.symbol, plan, { planned: true, late: slow }) : await hand.inkSharesSent(cfg.chainId, owner, done0.token, plan, since, slow);
      return s ? { ...done0, sentTo: s.wallets, sendTx: s.txHash } : await unsent(done0, owner, plan);
    } catch (e) {
      return unsent(done0, owner, plan, e);
    }
  }

  /** The result of a launch that was on its way when the page was left, that the wallet gave no answer about, or that it sped up. null:
   *  there is no such launch. `fresh`: it is this page's own, so nobody was handed anything yet, and it goes on like any other. */
  async function takeUp(k: InkUnderway, owner: Address, fresh = false): Promise<Done | null> {
    if (!cfg) return null;
    const { exec } = await loadSending(), pad = getAddress(cfg.contracts.launchpad), { hash } = k;
    const look = () => inkLaunchFound(pad, owner, k, (r) => exec.launchedIn(r, owner).symbol);
    let receipt: TransactionReceipt | null = null, gone: unknown = null;
    if (hash) receipt = await inkOutcome(hash, { from: owner, count: k.count, onLate: (l) => setLate(l ? hash : null) }).catch((e) => { if (!isNotSeenYet(e)) throw e; gone = e; return null; });
    receipt ??= fresh || gone ? await inkLookFor(look) : await look();
    if (!receipt) { if (gone) throw gone; return null; }
    if (receipt.status !== "success") throw new TurnedBack(receipt.transactionHash, "The launch was turned back on Ink. Only the network fee was spent.");
    const { token, symbol, tokensOut } = exec.launchedIn(receipt, owner);
    return finish({ token, txHash: receipt.transactionHash, logoStripped: false, symbol, otherPair: k.otherPair, share: k.share ? (fresh ? "ask" : "offer") : undefined }, owner, tokensOut, BigInt(k.own), k.legs.map((l) => ({ wallet: l.wallet, raw: BigInt(l.raw) })), fresh ? undefined : Number(receipt.blockNumber));
  }

  // The page was reloaded (or left) while a launch was on its way: what became of it is found out before another one is sent.
  useEffect(() => {
    const all = cfg && address && !running.current ? inkKeptLaunches(address) : [];
    if (!cfg || !address || !all.length) return;
    let live = true;
    const owner = getAddress(address), sent = all.find((k) => k.hash);
    if (sent) { setHeld(true); setLate(sent.hash); }
    // (a wallet may have named a hash that Ink will never see: after ten minutes the button does not wait for it any more)
    const open = setTimeout(() => setHeld(false), Math.max(0, (sent?.at ?? 0) + 600_000 - Date.now()));
    void (async () => {
      let code: Awaited<ReturnType<typeof loadSending>> | null = null, d: Done | null = null, why = "", known = sent;
      while (live && !code) code = await loadSending().catch(() => nap(4_000).then(() => null));
      if (!code) return;
      const { explainWriteError } = code;
      if (sent) d = await takeUp(sent, owner).catch((e) => { why = explainWriteError(e, cfg.key); if (!over(e)) known = undefined; return null; });
      // (the page was gone before the wallet answered, and nobody knows whether it was sent: looked for during two minutes, and before the next launch)
      else for (const end = Date.now() + 120_000; live && !d && Date.now() < end; await nap(4_000)) for (const k of inkKeptLaunches(owner)) if (live && !d && !running.current && (d = await takeUp(k, owner).catch(() => null))) known = k;
      if (!live || running.current || (!d && !sent)) return;
      if (known) inkKeepLaunch(owner, null, known);
      setLate(null); setHeld(false); setError(why);
      if (d) setDone(d);
    })();
    return () => { live = false; clearTimeout(open); setLate(null); setHeld(false); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- (once for each wallet)
  }, [cfg, address]);

  // the form is complete: what the launch asks the chain first is asked now
  const quote = poolBuilt?.args.quote, lpMode = poolBuilt?.args.lpMode;
  const ready = () => { if (cfg && address && quote && lpMode !== undefined && !running.current) void loadSending().then(({ exec }) => { if (!running.current) exec.readyLaunch(cfg.key, { quote, lpMode }); }, () => { /* the press asks for it again */ }); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- (`ready` is these)
  useEffect(ready, [cfg, address, quote, lpMode]);
  useEffect(() => { const t = setTimeout(() => void loadSending().catch(() => { /* the press asks for it again */ }), 300); return () => clearTimeout(t); }, []);

  async function launch() {
    if (!cfg || !(built || poolBuilt) || !address || busy || held) return;
    setBusy(true);
    setError("");
    newTrade();
    running.current = true;
    const owner = getAddress(address), mine = { launch: null as InkUnderway | null };
    const keep = (now: InkUnderway) => { mine.launch = now; inkKeepLaunch(owner, now); };
    let code: Awaited<ReturnType<typeof loadSending>> | null = null, unknown = false; // (nobody can say yet what became of it)
    try {
      code = await loadSending();
      const { exec } = code;
      if (poolBuilt) {
        const a = poolBuilt.args, { ownRaw, legs } = poolBuilt.terms;
        // (this token, from before the page was opened or from another tab, and its end was not seen: it is not launched a second time)
        for (const k of inkKeptLaunches(owner).filter((x) => x.symbol === a.symbol && (!x.hash || Date.now() - x.at < 600_000))) {
          const was = await takeUp(k, owner).catch((e) => { if (over(e)) inkKeepLaunch(owner, null, k); throw e; });
          inkKeepLaunch(owner, null, k);
          if (was) { setDone(was); return; }
        }
        const otherPair = !sameAddress(a.quote, cfg.contracts.weth);
        const shared = a.holdersBps > 0 && a.taxBps > 0;
        const u = { symbol: a.symbol, otherPair, share: shared, own: String(ownRaw), legs: legs.map((l) => ({ wallet: l.wallet, raw: String(l.raw) })) };
        const then: Step[] = [...(legs.length ? ["allow", "trade"] as const : []), ...(shared ? ["trade"] as const : [])];
        const before = Promise.all([
          paid.length && pair ? inkUnpayable(paid, pair).then((why) => { if (why) throw new Error(why); }) : null,
          inkBlock().then((since) => keep({ ...u, at: Date.now(), hash: null, count: null, since })),
          // (how many questions the wallet will be asked, for the button's "1 of 3")
          a.baseIn > 0n ? code.inkTellRoute({ chainId: cfg.chainId, owner, side: "buy", amount: a.baseIn, coin: getAddress(a.quote || cfg.contracts.weth), spender: getAddress(cfg.contracts.launchpad), then }) : tellPlan(["trade", ...then]),
        ]).then(() => {});
        before.catch(() => {}); // (it is said below, when the launch waits for it)
        const r = await exec.launchAndBuyV3Client(cfg.key, { ...a, before, onLate: setLate, onSent: (hash, count) => { if (mine.launch) keep({ ...mine.launch, hash, count }); } });
        // reached only after the receipt: the launch landed and the pad's Launched event named the token
        setDone(await finish({ token: r.token, txHash: r.txHash, logoStripped: r.logoStripped, symbol: a.symbol, otherPair, share: shared ? "ask" : undefined }, owner, r.tokensOut, ownRaw, legs));
        return;
      }
      if (!built) return;
      const { terms: t, kind, common } = built;
      const legs = inkBuyLegs(t, owner);
      const recipients = legs.recipients.map((w) => getAddress(w));
      const r = kind === "launch" ? await exec.launchClient(cfg.key, { ...common, mode: 1, quote: "" })
        : kind === "launchCurve" ? await exec.launchCurveClient(cfg.key, { ...common, virtualBase: t.virtualBase })
          : kind === "launchAndBuy" ? await exec.launchAndBuyClient(cfg.key, { ...common, recipients, amounts: legs.amounts })
            : await exec.launchCurveAndBuyClient(cfg.key, { ...common, virtualBase: t.virtualBase, recipients, amounts: legs.amounts });
      // reached only after the receipt: the launch landed and the pad's Launched event named the token
      setDone({ ...r, symbol: common.symbol });
    } catch (e) {
      // An error that is no refusal, and no name of what was sent: a phone's wallet app may have sent it all the same, or do so
      // yet. One that was sped up in the wallet has landed under another name. Both are looked for at once by the pad's own event,
      // and what is not there now is looked for again before the next launch.
      const k = mine.launch, replaced = isNotSeenYet(e);
      const d = k && (replaced || inkUnnamed(e)) ? await takeUp({ ...k, hash: null }, owner, true).catch(() => null) : null;
      unknown = !d && !!k && !inkRefused(e) && (!k.hash || replaced);
      if (unknown && k) keep({ ...k, hash: null });
      if (d) setDone(d);
      else setError(code ? code.explainWriteError(e, cfg.key) : NOT_LOADED);
    } finally {
      // (its result is on the page)
      if (!unknown) inkKeepLaunch(owner, null, mine.launch);
      running.current = false;
      setLate(null);
      setBusy(false);
      readPurse();
    }
  }

  if (!cfg) return null;

  // the hand-over again after a rejected or failed step: the same fixed plan, guarded against a second send
  const resend = async () => {
    if (!cfg || !done?.plan || !done.owner || done.sending) return;
    const d = done, plan = done.plan, owner = done.owner;
    if (!sameAddress(address, owner)) return setDone({ ...d, sendProblem: `Switch your wallet back to ${shortAddr(owner)} first. ${HERE}` });
    setDone({ ...d, sending: true });
    newTrade();
    const code = await loadSending().catch(() => null);
    if (!code) return setDone({ ...d, sending: false, sendProblem: `The page could not load what this needs. Check your connection, then press again. ${HERE}` });
    try {
      const s = await code.hand.inkSendShares(cfg.chainId, owner, d.token, d.symbol, plan, { late: (hash) => setDone({ ...d, sending: true, late: hash }) });
      setDone({ ...d, sending: false, sendProblem: undefined, plan: undefined, sentTo: s.wallets, sendTx: s.txHash });
    } catch (e) {
      setDone(await unsent(d, owner, plan, e));
    }
  };

  if (done) {
    const href = inkTokenHref(done.token);
    const tx = inkTxUrl(cfg, done.txHash);
    return (
      <div className="card mx-auto max-w-xl space-y-4 p-6 text-center" role="status" data-ink-launched>
        <div className="lq-won" aria-hidden><InkSpin address={done.token} symbol={done.symbol} logo={done.logoStripped ? null : d.logo} size={104} /></div>
        <h2 className="lq-h3 !text-[30px]">${done.symbol} is live on {INKPAD.chainLabel}</h2>
        <p className="num">
          <button type="button" className="lq-addr" title="Copy the token address" aria-label={`Copy the token address ${done.token}`} data-ink-copy-launched
            onClick={() => void inkCopy(done.token).then((ok) => { if (ok) { setAddrCopied(true); setTimeout(() => setAddrCopied(false), 1_500); } })}>
            {done.token}{addrCopied ? <Check size={14} className="shrink-0" aria-hidden /> : <Copy size={14} className="shrink-0" aria-hidden />}
          </button>
        </p>
        {done.kept ? <p className="num text-[13px] text-fg/90" data-ink-kept>{Number(done.kept / 10n ** 18n).toLocaleString("en-US")} ${done.symbol} ({fmtBps(INK_DEV_SHARE_BPS)} of the supply) stayed in your wallet.</p> : null}
        {done.sentTo ? <p className="text-[13px] text-fg/90" data-ink-sent>Sent to {done.sentTo} other {done.sentTo === 1 ? "wallet" : "wallets"}.</p> : null}
        {done.sendProblem && !done.sending ? <p className="text-[12.5px] text-warn" role="alert" data-ink-send-problem>{done.sendProblem}</p> : null}
        <InkLate hash={done.late} />
        {(done.sendProblem || done.sending) && done.plan && done.owner && !done.gone ? (
          <div className="space-y-2">
            <button type="button" disabled={done.sending} onClick={() => void resend()} className="btn-primary min-h-[44px] px-5 text-[14px]" data-ink-send-retry>
              {done.sending ? says ?? "Getting ready…" : `Send to the ${done.plan.rows.length} ${done.plan.rows.length === 1 ? "wallet" : "wallets"} now`}
            </button>
            <p className="text-[11.5px] leading-relaxed text-mut">Sends each wallet the share fixed at launch. It will not send twice: if tokens have already left your wallet it stops and says so. You can also send them from the Multisender page.</p>
          </div>
        ) : done.sendProblem && !done.gone ? <p className="text-[11.5px] leading-relaxed text-mut">Send them from the Multisender page.</p> : null}
        {done.share ? <InkLaunchedShare token={done.token} ask={done.share === "ask" && !done.sendProblem && !done.sending} /> : null}
        {unwrap}
        {done.logoStripped && <p className="text-[12.5px] text-warn">The logo was too large for the launch transaction and was left out. A token&apos;s details cannot be changed after launch.</p>}
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {href && <Link href={href} prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Open its page</Link>}
          {done.otherPair ? null : <Link href={`${INKPAD.home}/bundle?token=${done.token}`} prefetch={false} className="btn-ghost min-h-[44px] px-5 text-[14px]" data-ink-launched-bundle>Bundle it</Link>}
          {tx && <a href={tx} target="_blank" rel="noopener noreferrer" className="btn-ghost min-h-[44px] px-5 text-[14px]">View the transaction</a>}
        </div>
      </div>
    );
  }

  const startChoice = !custom && vbTyped === DEFAULT_CURVE_VIRTUAL_BASE ? "standard" : !custom && vbTyped === lowest ? "lowest" : "custom";
  const pickStart = (k: "standard" | "lowest" | "custom") => {
    setCustom(k === "custom");
    if (k === "standard") set("startText", formatWei(DEFAULT_CURVE_VIRTUAL_BASE));
    if (k === "lowest") set("startText", formatWei(lowest));
  };
  const startOptions = [
    { k: "standard" as const, title: "Standard", wei: DEFAULT_CURVE_VIRTUAL_BASE },
    { k: "lowest" as const, title: "Lowest", wei: lowest },
  ];

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]" data-ink-launch ref={root}>
      <div className="space-y-5">
        <section className={SECTION} aria-label="Your token">
          <Head n={1} title="Your token" />
          <div className="flex items-start gap-4">
            <div className="shrink-0">
              <button type="button" onClick={() => fileRef.current?.click()} aria-label={d.logo ? "Change the logo" : "Add a logo"}
                className="lq-drop-in grid h-[84px] w-[84px] place-items-center overflow-hidden rounded-full text-white">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {d.logo ? <img src={d.logo} alt="" width={84} height={84} className="h-full w-full object-cover" /> : <ImagePlus size={24} />}
              </button>
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { void pickLogo(e.target.files?.[0]); e.target.value = ""; }} />
              {d.logo && <button type="button" onClick={() => set("logo", "")} className="ink-pick mt-2 block w-full" aria-label="Remove the logo">Remove</button>}
              {!d.logo && <span className="mt-1.5 block text-center text-[12.5px] font-medium text-fg/90" aria-hidden>Logo</span>}
            </div>
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
              <label className="block min-w-0"><span className={LABEL}>Name</span>
                <input className="input mt-1 w-full" maxLength={INK_NAME_MAX} autoComplete="off" value={d.name} onChange={(e) => set("name", e.target.value)} placeholder="Token name" data-ink-f="name" />
              </label>
              <label className="block min-w-0"><span className={LABEL}>Ticker</span>
                <input className="input mt-1 w-full uppercase" maxLength={INK_TICKER_MAX} autoComplete="off" spellCheck={false} value={d.symbol} onChange={(e) => set("symbol", e.target.value.replace(/[^A-Za-z0-9]/g, ""))} placeholder="TICKER" data-ink-f="symbol" />
              </label>
            </div>
          </div>
          {logoErr && <p className="text-[12px] text-warn" role="alert">{logoErr}</p>}
          <label className="block"><span className={LABEL}>Description <span className="font-normal text-mut">(optional)</span></span>
            <textarea className="input mt-1 h-20 w-full text-sm" maxLength={INK_DESCRIPTION_MAX} value={d.description} onChange={(e) => set("description", e.target.value)} />
          </label>
          <div role="group" aria-label="Links, at least one">
            <p className={LABEL}>Links <span className="font-normal text-mut">(at least one)</span></p>
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="block min-w-0"><span className={LABEL}>Website</span><input className="input mt-1 w-full" inputMode="url" autoComplete="off" spellCheck={false} maxLength={200} value={d.website} onChange={(e) => set("website", e.target.value)} placeholder="example.com" data-ink-f="link" /></label>
              <label className="block min-w-0"><span className={LABEL}>X</span><input className="input mt-1 w-full" autoComplete="off" spellCheck={false} maxLength={200} value={d.twitter} onChange={(e) => set("twitter", e.target.value)} placeholder="@handle" /></label>
              <label className="block min-w-0"><span className={LABEL}>Telegram</span><input className="input mt-1 w-full" autoComplete="off" spellCheck={false} maxLength={200} value={d.telegram} onChange={(e) => set("telegram", e.target.value)} placeholder="@group" /></label>
            </div>
          </div>
        </section>

        {isPool && (
          <section className={SECTION} aria-label="Pool" data-ink-pool>
            <Head n={2} title="First buy" />
            <label className="block"><span className="flex items-baseline justify-between gap-3"><span className={LABEL}>Your first buy{pair ? ` (${inkCoinName(pair.symbol)})` : ""}</span>
              {address && pair ? <span className="num shrink-0 text-[12px] text-mut" title="In your wallet" data-ink-has>{money === null ? "-" : fmtWei(money, pair.decimals, inkCoinName(pair.symbol))}</span> : null}</span>
              <span className="relative mt-1 block">
                {pair ? <InkCoin address={pair.address} symbol={pair.symbol} size={20} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" /> : null}
                <input className={clsx("input w-full", pair && "!pl-10", buyUsd && "!pr-24")} inputMode="decimal" autoComplete="off" disabled={!pair} value={pool.buyText} onChange={(e) => setPool((s) => ({ ...s, buyText: e.target.value.replace(/[^\d.]/g, "") }))} placeholder="0" data-ink-pool-buy />
                {buyUsd ? <span className="num pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-[13px] text-mut" data-ink-buy-usd>{buyUsd}</span> : null}
              </span>
            </label>
            {pair ? (
              <div data-ink-share>
                <p className="flex items-baseline justify-between gap-3"><span className={LABEL}>Share of the supply</span>{sharePct !== null ? <span className="num text-[12.5px] font-semibold text-fg">About {sharePct.toFixed(sharePct < 10 ? 2 : 1)}%</span> : null}</p>
                <div className="ink-picks mt-1" role="group" aria-label="Share of the supply">
                  <Picks label="Share of the supply" items={SHARE_PICKS} on={!pool.buyText ? "" : share.filled && shareText ? shareText : "-"} off={!canShare} pick={(v) => pickShare(v, false)} />
                  <label className="relative block"><span className="sr-only">Another share of the supply (%)</span>
                    <input className="input w-full" inputMode="decimal" autoComplete="off" disabled={!canShare} value={share.typed ? shareText : ""} onChange={(e) => pickShare(e.target.value, true)} placeholder="Other" data-ink-share-pct />
                    <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-mut">%</span>
                  </label>
                </div>
              </div>
            ) : null}
            <button type="button" className="ink-fold" aria-expanded={adv} onClick={() => setAdv((v) => !v)} data-ink-adv-toggle><Fold title="Advanced" note="Pair, opening market cap, other wallets, taxes" /></button>
            {adv && (<>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div><span className={LABEL}>Pair with</span>
                <InkPairWith coins={pairs} value={pairAddr} onPick={(a) => { setPairAddr(a); setPool(INK_POOL_DRAFT); }} />
              </div>
              <label className="block"><span className={LABEL}>Opening market cap{capInUsd ? " (USD)" : pair ? ` (${inkCoinName(pair.symbol)})` : ""}</span>
                {capInUsd ? (
                  <span className="relative mt-1 block">
                    <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[14px] text-mut">$</span>
                    <input className="input w-full !pl-7" inputMode="decimal" autoComplete="off" value={capUsd} onChange={(e) => setCapUsd(e.target.value.replace(/[^\d.]/g, "").slice(0, 16))} placeholder="0" data-ink-cap data-ink-cap-unit="usd" />
                  </span>
                ) : (
                  <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" disabled={!pair} value={pool.capText} onChange={(e) => setPool((s) => ({ ...s, capText: e.target.value.replace(/[^\d.]/g, "") }))} placeholder="0" data-ink-cap data-ink-cap-unit="coin" />
                )}
                {poolTerms ? <span className={clsx(HINT, "block")} data-ink-cap-note>Opens at {formatCap(poolTerms.capRaw, poolTerms.pair)}</span> : null}
              </label>
              {capInUsd ? <div className="ink-picks -mt-1 sm:col-start-2" role="group" aria-label="Opening market cap"><Picks label="Opening market cap" items={CAP_PICKS} on={capUsd} pick={setCapUsd} /></div> : null}
            </div>
            <details open={d.bundle.length > 0} data-ink-bundle>
              <summary className="ink-fold"><Fold title="Buy for other wallets" note={`Up to ${INK_POOL_WALLETS_MAX}, bought in the launch transaction`} /></summary>
              <div className="mt-3 space-y-2.5">
                {d.bundle.map((l, i) => (
                  <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_110px_auto]">
                    <label className="col-span-2 block min-w-0 sm:col-span-1"><span className="sr-only">Wallet {i + 1}</span>
                      <input className="input w-full font-mono text-[12.5px]" autoComplete="off" spellCheck={false} maxLength={42} placeholder="0x wallet" value={l.wallet} onChange={(e) => setLeg(i, { wallet: e.target.value.trim() })} />
                    </label>
                    <label className="block"><span className="sr-only">{pair ? inkCoinName(pair.symbol) : "Amount"} for wallet {i + 1}</span>
                      <input className="input w-full" inputMode="decimal" autoComplete="off" disabled={!pair} placeholder={pair ? inkCoinName(pair.symbol) : "Amount"} value={l.amountText} onChange={(e) => setLeg(i, { amountText: e.target.value.replace(/[^\d.]/g, "") })} data-ink-wallet-amount />
                    </label>
                    <button type="button" onClick={() => set("bundle", d.bundle.filter((_, j) => j !== i))} className="ink-x" aria-label={`Remove wallet ${i + 1}`}><Close size={14} /></button>
                  </div>
                ))}
                {d.bundle.length < INK_POOL_WALLETS_MAX && (
                  <button type="button" disabled={d.bundle.length >= INK_POOL_WALLETS_MAX} onClick={() => set("bundle", [...d.bundle, { wallet: "", amountText: "" }])} className="btn-ghost min-h-[40px] !px-4 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]">Add a wallet</button>
                )}
                <p className={HINT} data-ink-bundle-steps>Up to {(ethPair ? 5 : 4) + (sharesTax ? 1 : 0)} confirmations, {sharesTax ? "three" : "two"} of them after the launch. Each wallet receives its tokens from yours.</p>
              </div>
            </details>
            </>)}
          </section>
        )}

        {!isPool && (<>
        <section className={SECTION} aria-label="Starting price">
          <Head n={2} title="Starting price" />
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3" role="radiogroup" aria-label="Starting liquidity">
            {startOptions.map((o) => (
              <button key={o.k} type="button" role="radio" aria-checked={startChoice === o.k} onClick={() => pickStart(o.k)}
                className={clsx("rounded-xl border p-3 text-left transition", startChoice === o.k ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.08] hover:border-white/20")}>
                <div className="text-[13.5px] font-semibold text-fg">{o.title}</div>
                <div className="num mt-0.5 text-[12px] text-mut">Opens at {withUsd(o.wei)}</div>
                <div className="num mt-0.5 text-[12px] text-mut">Graduates after {ethText(o.wei * 4n)}</div>
              </button>
            ))}
            <button type="button" role="radio" aria-checked={startChoice === "custom"} onClick={() => pickStart("custom")}
              className={clsx("rounded-xl border p-3 text-left transition", startChoice === "custom" ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.08] hover:border-white/20")}>
              <div className="text-[13.5px] font-semibold text-fg">Custom</div>
              <div className="mt-0.5 text-[12px] text-mut">Pick the opening market cap yourself.</div>
            </button>
          </div>
          {startChoice === "custom" && (
            <label className="block max-w-xs"><span className={LABEL}>Opening market cap (ETH)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.startText} onChange={(e) => set("startText", e.target.value.replace(/[^\d.]/g, ""))} placeholder={formatWei(lowest)} />
              <span className={clsx(HINT, "block")}>At least {formatWei(lowest)} ETH, read from the pad.</span>
            </label>
          )}
          <p className={HINT}>
            This is virtual liquidity: no ETH leaves your wallet for it. A lower start means each buy moves the price more.
            The curve sells 80% of the supply; once it has raised four times the opening amount, the market moves to {venue}.
          </p>
        </section>

        <section className={SECTION} aria-label="Opening buys">
          <Head n={3} title="Buy some yourself" note="optional" />
          <label className="block max-w-xs"><span className={LABEL}>Amount (ETH)</span>
            <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.buyText} onChange={(e) => set("buyText", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" data-ink-buy />
          </label>
          <p className={HINT}>
            Bought for you in the same transaction as the launch, so nobody can buy before you.
            {mine ? ` You get about ${fmtPct(mine.totalPctOfSupply, { dp: 2 })} of the supply.` : ""}
          </p>
          <details open={d.bundle.length > 0} data-ink-bundle>
            <summary className="ink-fold"><Fold title="Bundle" note={`Buy for up to ${INK_BUNDLE_MAX} other wallets in the same transaction`} /></summary>
            <div className="mt-3 space-y-2.5">
              {d.bundle.map((l, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_110px_auto]">
                  <label className="col-span-2 block min-w-0 sm:col-span-1"><span className="sr-only">Wallet {i + 1}</span>
                    <input className="input w-full font-mono text-[12.5px]" autoComplete="off" spellCheck={false} maxLength={42} placeholder="0x wallet" value={l.wallet} onChange={(e) => setLeg(i, { wallet: e.target.value.trim() })} />
                  </label>
                  <label className="block"><span className="sr-only">ETH for wallet {i + 1}</span>
                    <input className="input w-full" inputMode="decimal" autoComplete="off" placeholder="ETH" value={l.amountText} onChange={(e) => setLeg(i, { amountText: e.target.value.replace(/[^\d.]/g, "") })} />
                  </label>
                  <button type="button" onClick={() => set("bundle", d.bundle.filter((_, j) => j !== i))} className="ink-x" aria-label={`Remove wallet ${i + 1}`}><Close size={14} /></button>
                </div>
              ))}
              {d.bundle.length < INK_BUNDLE_MAX && (
                <button type="button" onClick={() => set("bundle", [...d.bundle, { wallet: "", amountText: "" }])} className="btn-ghost min-h-[40px] !px-4 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]">Add a wallet</button>
              )}
              <p className={HINT}>
                You pay for every wallet from your own wallet. Each one receives its tokens directly, less the creator tax if you set one.
                {bundlePct !== null && d.bundle.length ? ` Together they get about ${fmtPct(bundlePct, { dp: 2 })} of the supply.` : ""}
              </p>
            </div>
          </details>
        </section>
        </>)}

        {(adv || !isPool) && <section className={SECTION} aria-label="Taxes and rewards" data-ink-advanced>
          <div className="flex flex-wrap items-center gap-2.5">
            <span className={STEP} aria-hidden>%</span>
            <h2 className="lq-h3 !text-[21px]">Taxes and rewards</h2>
            <span className="text-[12px] text-mut">optional</span>
          </div>
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Token type" data-ink-type>
            {([[false, "Meme", `Creator tax up to ${limits.taxCapBps / 100}%`], [true, "Utility", `Creator tax up to ${inkTaxCap({ utility: true }, limits) / 100}%`]] as const).map(([u, title, note]) => (
              <button key={title} type="button" role="radio" aria-checked={!!d.utility === u} onClick={() => { set("utility", u); setError(""); }}
                className={clsx("ink-choice min-h-[44px] rounded-xl border px-3 py-2.5 text-left transition", !!d.utility === u ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.08] hover:border-white/15")}>
                <span className="block text-[13.5px] font-semibold text-fg">{title}</span>
                <span className="block text-[12px] text-mut">{note}</span>
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-3">
            <label className="block"><span className={LABEL}>Creator tax (%)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.taxPct} onChange={(e) => set("taxPct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" data-ink-tax />
            </label>
            <div className="ink-picks self-end sm:col-span-2" role="group" aria-label="Creator tax">
              <Picks label="Creator tax" items={[0, 1, 2].map((k) => { const v = String((inkTaxCap(d, limits) * k) / 200); return [v, `${v}%`] as const; })} on={d.taxPct || "0"} pick={(v) => set("taxPct", v)} />
            </div>
            <p className={clsx(HINT, "!mt-0 sm:col-span-3")}>Up to {inkTaxCap(d, limits) / 100}%. {inkCreatorTaxNote(facts.creatorTaxPlatformBps)}</p>
            {!isPool && (<>
            <label className="block"><span className={LABEL}>Anti-snipe tax (%)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.antiSnipePct} onChange={(e) => set("antiSnipePct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
              <span className={clsx(HINT, "block")}>Up to {limits.launchTaxCapBps / 100}% at launch, falling to the creator tax by the end of the window. Off unless above it. The part above your creator tax goes to the platform, not to you.</span>
            </label>
            <label className="block"><span className={LABEL}>Over (minutes)</span>
              <input className="input mt-1 w-full" inputMode="numeric" autoComplete="off" value={d.antiSnipeMinutes} onChange={(e) => set("antiSnipeMinutes", e.target.value.replace(/\D/g, ""))} placeholder="10" />
              <span className={clsx(HINT, "block")}>1 to {Math.floor(limits.launchTaxMaxSec / 60).toLocaleString("en-US")}.</span>
            </label>
            </>)}
          </div>
          <div className="mt-5 border-t border-white/[0.06] pt-4" data-ink-split>
            <p className="text-[13.5px] font-semibold text-fg">Share the creator tax</p>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-3">
              <label className="block"><span className={LABEL}>To holders (% of the tax)</span>
                <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.holdersPct} onChange={(e) => set("holdersPct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
              </label>
              <label className="block"><span className={LABEL}>To marketing (% of the tax)</span>
                <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.marketingPct} onChange={(e) => set("marketingPct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
              </label>
              <label className="block"><span className={LABEL}>Marketing wallet</span>
                <input className="input num mt-1 w-full" autoComplete="off" spellCheck={false} value={d.marketingWallet} onChange={(e) => set("marketingWallet", e.target.value.trim())} placeholder="0x wallet" />
                <span className={clsx(HINT, "block")}>Empty uses your own wallet.</span>
              </label>
            </div>
          </div>
        </section>}
      </div>

      <aside className="lg:sticky lg:top-20 lg:self-start" aria-label="Launch summary">
        <div className="card space-y-4 p-5">
          {/* the token as it will look: it turns while the form is filled in */}
          <div className="lq-mint" aria-hidden>
            <InkSpin address="0x000000" symbol={d.symbol} logo={d.logo || null} size={88} />
            <span className="min-w-0"><b className="lq-h3" data-long={d.name.length > 20 ? "" : undefined}>{d.name || "Your token"}</b><span className="lq-soft block truncate text-[14px]">${d.symbol ? d.symbol.toUpperCase() : "TICKER"}</span></span>
          </div>
          <h2 className="sr-only">Summary</h2>
          <dl className="space-y-2.5">
            <Row k="Network" v={INKPAD.chainLabel} />
            {isPool ? (<>
              <Row k="Pair" v={pair ? inkCoinName(pair.symbol) : "-"} />
              <Row k="Opens at" v={poolTerms ? (pairUsd > 0 ? `${fmtUsdCompact((Number(poolTerms.capRaw) / 10 ** poolTerms.pair.decimals) * pairUsd)} (${formatCap(poolTerms.capRaw, poolTerms.pair)})` : formatCap(poolTerms.capRaw, poolTerms.pair)) : "-"} title="Market cap at the first trade: the amount of the pair coin the pool opens at, and its dollar value at the price read now" />
              <Row k="Your first buy" v={poolTerms ? (poolTerms.ownRaw > 0n ? formatCap(poolTerms.ownRaw, poolTerms.pair) : "None") : "-"} />
              {sharePct !== null ? <Row k="Supply the opening buy gets" v={`About ${sharePct.toFixed(sharePct < 10 ? 2 : 1)}%`} title="An estimate from the pool's formula, for the whole opening buy (yours and the other wallets'). The real amount is read from the chain after the launch lands" /> : null}
              {poolTerms && poolTerms.legs.length > 0 && <Row k={`For ${poolTerms.legs.length} other ${poolTerms.legs.length === 1 ? "wallet" : "wallets"}`} v={formatCap(poolTerms.buyRaw - poolTerms.ownRaw, poolTerms.pair)} />}
            </>) : (<>
            <Row k="Opens at" v={terms ? withUsd(terms.virtualBase) : "-"} title="Market cap at the first trade" />
            <Row k="Graduates after" v={terms ? withUsd(terms.gradTarget) : "-"} title="ETH raised on the curve before the market moves to a pool" />
            <Row k="Your first buy" v={terms ? (terms.buyWei > 0n ? ethText(terms.buyWei) : "None") : "-"} />
            <Row k="You get" v={mine ? `${fmtPct(mine.totalPctOfSupply, { dp: 2 })} of supply` : terms && terms.buyWei === 0n ? "None" : "-"} />
            <Row k="Bundle" v={terms ? (terms.legs.length ? `${terms.legs.length} ${terms.legs.length === 1 ? "wallet" : "wallets"}, ${ethText(terms.totalWei - terms.buyWei)}` : "None") : "-"} />
            <Row k="Paid in the launch" v={terms ? (terms.totalWei > 0n ? withUsd(terms.totalWei) : "None") : "-"} title="Your first buy plus every bundle wallet, before the network fee" />
            </>)}
            {split && split.holdersBps + split.marketingBps > 0 && (
              <Row k="Creator tax shared" v={`${fmtBps(split.holdersBps)} holders, ${fmtBps(split.marketingBps)} marketing`} title="Shares of the creator tax, not of the trade" />
            )}
            {keptBps > 0 && <Row k="Kept in your wallet" v={`${fmtBps(keptBps)} of supply`} title="Your own launches keep this share. It arrives in the launch transaction, and the pool opens at the same price on the rest" />}
            <Row k="Platform share of supply" v={fmtBps(facts.platformSupplyBps)} title="Handed to the platform at launch. Read from the pad contract" />
            <Row k="Launch fee" v={facts.creationFee === null ? "-" : facts.creationFee === 0n ? "None" : ethText(facts.creationFee)} title="Read from the pad contract" />
            {!isPool && <Row k="Trade fee on the curve" v={fmtBps(feeBps)} title="Read from the pad contract" />}
            <Row k="Platform fee on the pool" v={fmtBps(facts.tokenFeeBps)} title="Taken by the pad's contract on the pool. The pool's own fee is 0. Read from the pad contract" />
            <Row k="Creator tax" v={split ? fmtBps(split.taxBps) : "-"} />
            {!isPool && <Row k="Anti-snipe" v={terms ? (terms.launchTaxBps > 0 ? `${fmtBps(terms.launchTaxBps)} for ${terms.launchTaxDuration / 60} min` : "Off") : "-"} />}
          </dl>
          <p className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px] leading-relaxed text-mut" data-ink-lp-line>
            You also pay the network fee for the transaction. Name, ticker, logo, links and tax cannot be changed after the launch.
          </p>
          <ul className="ink-todo" aria-label="Needed for a launch" data-ink-todo>
            {needs.map((n) => (
              <li key={n.k}><button type="button" data-done={n.done ? "" : undefined} aria-label={`${n.label}: ${n.done ? "done" : "missing"}`} onClick={() => go(n.k)}><i aria-hidden><Check size={13} /></i>{n.label}</button></li>
            ))}
          </ul>
          {logoErr ? <p className="text-[12.5px] text-warn lg:hidden">{logoErr}</p> : null}
          {problem && !needs.some((n) => n.why === problem) && (d.name || d.symbol) ? <p className="rounded-xl border border-warn/40 px-3 py-2.5 text-[12.5px] text-warn" role="alert">{problem}</p> : null}
          {error && <p className="rounded-xl border border-down/40 px-3 py-2.5 text-[12.5px] text-down" role="alert">{error}</p>}
          <InkLate hash={late} />
          {unwrap}
          {isConnected && address && next ? (
            <button type="button" className="btn-primary btn-lg w-full" onClick={() => go(next.k)} data-ink-next={next.k}>{next.ask}</button>
          ) : isConnected && address ? (
            <button type="button" className="btn-primary btn-lg w-full" disabled={!!problem || busy || held || lacks} onPointerEnter={ready} onFocus={ready} onClick={launch}>
              {busy ? says ?? "Getting ready…" : held ? "Landing on Ink…" : lacks && !problem && pair ? `Not enough ${inkCoinName(pair.symbol)}` : `Launch on ${INKPAD.chainLabel}`}
            </button>
          ) : (
            <ConnectNetworkButton network="evm" label="Connect a wallet to launch" fullWidth />
          )}
          <p className="text-[11.5px] leading-relaxed text-mut">
            {isConnected && address ? <>Launching from <span className="num text-fg/90">{shortAddr(address)}</span>. </> : null}
            {isPool ? (poolTerms && poolTerms.buyRaw > 0n ? `Your wallet ${ethPair ? "wraps and approves" : "approves"} the ${inkCoinName(poolTerms.pair.symbol)} for the opening buy if needed, then signs one launch transaction.${poolTerms.legs.length ? " Two more confirmations send the other wallets their tokens." : ""}` : "Your wallet signs one launch transaction.") + (poolTerms && poolTerms.holdersBps > 0 && poolTerms.taxBps > 0 ? " One more confirmation lets holders share the tax of buys too." : "")
              : terms && terms.totalWei > 0n ? "Your wallet wraps and approves the ETH for the opening buys if needed, then signs one launch transaction." : "Your wallet signs one launch transaction."}
          </p>
        </div>
      </aside>
    </div>
  );
}
