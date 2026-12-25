"use client";
// INK Launcher's launch form: 1 Your token, 2 First buy, with an airdrop to up to 500 wallets that is bought in the launch
// transaction as well (closed; lib/inkpad/drop.ts), Advanced (closed), and one summary card beside the Launch button.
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
import { INK_DROP_NOTICE, INK_GROUP_NOTICE } from "@/lib/inkpad/groupBuy";
import { withBase } from "@/lib/basePath";
import { inkTakeMade } from "@/lib/inkpad/made";
import type { InkDoubt } from "@/lib/inkpad/receivers";
import { inkListRead } from "@/lib/inkpad/walletList";
import { INK_POOL_DRAFT, INK_POOL_WALLETS_MAX, INK_SHARES_GONE, inkShareOfBuy, inkTidyAmount, inkPoolLaunchArgs, inkPoolPreview, inkPoolProblem, type InkPair, type InkPoolDraft } from "@/lib/inkpad/pool";
import { INK_DROP, INK_LAUNCH_SUPPLY, inkDropCost, inkDropCure, inkDropLegs, inkDropParts, inkDropPlan, inkOwnBuyFor, type InkDrop, type InkOpening } from "@/lib/inkpad/drop";
import { INK_DEV_SHARE_BPS, INK_DEV_WALLET, inkDevShareBps } from "@/lib/inkpad/devShare";
import { dollars } from "@/lib/inkpad/dollars";
import { inkOpeningDoubt, inkShareWords } from "@/lib/inkpad/opening";
import { InkLate } from "./InkLate";
import { InkPairWith } from "./InkPairWith";
import { InkWalletList } from "./InkWalletList";
import type { InkShares } from "./inkDistribute";
import { useInkLeft } from "./useInkLeft";
import { useInkPurse } from "./useInkPurse";
import { useTradeStep } from "./useTradeStep";
import { inkBlock, INK_GIVE_UP_MS, inkLookFor, inkOutcome, inkRefused, inkUnnamed, type InkRead } from "@/lib/inkpad/sent";
import { inkUnpaid, inkUnpayable } from "@/lib/inkpad/payable";
import { isNotSeenYet, TurnedBack } from "@/lib/inkpad/swap/receipt";
import { newTrade, tellPlan, type Step } from "@/lib/inkpad/tradeStep";
import { tooSoon } from "@/lib/inkpad/twice";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import { inkKeepLaunch, inkKeptLaunches, inkLaunchedAs, inkLaunchFound, inkLaunchNamed, inkLaunchOpen, inkLaunchShown, INK_PAGE, type InkUnderway } from "@/lib/inkpad/underway";
import { part } from "@/lib/inkpad/parts";
import { inkChain, inkTxUrl } from "./inkChain";
import { InkDoubts } from "./InkDoubts";
import { useInkPadFacts, inkLimitsFrom } from "./useInkPad";

const InkLaunchedShare = dynamic(() => part(() => import("./InkShareBuys")).then((m) => m.InkLaunchedShare), { ssr: false });
const InkUnwrap = dynamic(() => part(() => import("./InkUnwrap")).then((m) => m.InkUnwrap), { ssr: false });
/** What only sending needs. It is no part of the page's start: it is fetched once the form stands, and one that did not come is
 *  asked for again at the next need. */
const loadSending = async () => {
  const [exec, { explainWriteError }, hand, { inkTellRoute }, who] = await Promise.all([loadExec(), loadArcSwap(), import("./inkDistribute"), import("@/lib/inkpad/oneStepClient"), import("@/lib/inkpad/receivers")]);
  return { exec, explainWriteError, hand, inkTellRoute, who };
};
/** The ways on from a launch that has landed. */
const WAY = "min-h-[44px] px-5 text-[14px] max-sm:whitespace-normal max-sm:px-2 max-sm:text-[13.5px] max-sm:leading-tight";
const NOT_LOADED = "The page could not load what a launch needs. Check your connection, then press again.";
/** Stays in the wallet when all of it is meant for the first buys: a launch and what comes before it cost a small part of this. */
const LAUNCH_GAS = 100_000_000_000_000n;
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** How long until the next look for something that may land yet: often at first, and never while nobody sees the page. */
const lap = (began: number) => (Date.now() - began < 120_000 ? 4_000 : 20_000);
/** A request that was confirmed a moment ago has landed by then. */
const SOON_MS = 4_000;
const turnedBack = (e: unknown) => (e as Error | null)?.name === "TurnedBack";
/** Ink has said what became of it: turned back, or another transaction went in its place. */
const over = (e: unknown) => isNotSeenYet(e) || turnedBack(e);
const OLDER = "Your wallet may still show this launch from before. Reject it there first, then press again.";
const BUSY_TAB = "This token is being launched in another tab. Wait for it, then press again.";
const MOVED = "Your wallet's account changed, so nothing was sent. Press again.";
const SILENT = "Ink did not answer, so the launch was not sent. Press again in a moment.";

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
const DROP_PICKS = [["1", "1%"], ["2", "2%"], ["5", "5%"], ["10", "10%"]] as const;
/** A part of the supply, from raw tokens. */
const partText = (raw: bigint) => { const n = Number((raw * 1_000_000n) / INK_LAUNCH_SUPPLY) / 10_000; return n >= 0.01 ? `${Number(n.toFixed(2))}%` : "under 0.01%"; };
const tokensText = (raw: bigint) => Number(formatWei(raw)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const walletsText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "wallet" : "wallets"}`;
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
      <dd className="num max-w-[75%] shrink-0 text-right font-semibold text-fg [overflow-wrap:anywhere]">{v}</dd>
    </div>
  );
}

type Done = {
  token: Address; txHash: Hex; logoStripped: boolean; symbol: string; kept?: bigint;
  /** paired with another coin than ETH: the Bundler does not trade it */
  otherPair?: boolean;
  sentTo?: number; sendTx?: Hex | null; sendProblem?: string; sending?: boolean;
  /** the shares of the other wallets, as long as they are not all paid */
  shares?: InkShares;
  /** it was not asked for with what stands in the form now, but before, or in another tab */
  before?: boolean;
  /** the hand-over is on its way, and Ink has not answered for a while */
  late?: Hex | null;
  /** the shares are not in the creator's wallet any more: nothing is offered to be sent again */
  gone?: boolean;
  /** holders share the creator tax: that the tax of buys is theirs too is the launch's last question, or a button */
  share?: "ask" | "offer";
};
const HERE = "The tokens for the other wallets are still in your wallet.";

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
  const [twice, setTwice] = useState(false); // (the wallet may show an older request beside this one)
  const [owed, setOwed] = useState<{ symbol: string; wallets: number } | null>(null); // (the shares of an earlier launch that are not sent yet)
  const [round, setRound] = useState(0);
  const running = useRef(false), taps = useRef(0), opened = useRef(Date.now()), { left, gone } = useInkLeft();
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
  const [drop, setDrop] = useState<InkDrop>(INK_DROP), [dropOpen, setDropOpen] = useState(false);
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
  // How much of the supply the opening buy gets, and the buy a chosen share needs: estimates from the pool's own
  // formula (lib/inkpad/pool.ts), shown only once the pad's fee and the platform's share of supply were read.
  // (the pool takes the pad's fee and the creator's own tax off every buy, the opening one too)
  // (a first buy as large as the whole opening is no opening at all: the shares are worked out without it, and one of them takes its place)
  const bare = isPool ? inkPoolPreview(d, pool, pair, limits, me) : null;
  const opening = bare ?? (isPool && pool.buyText ? inkPoolPreview(d, { ...pool, buyText: "" }, pair, limits, me) : null);
  // what the dev's own launches keep in his wallet (0 for everybody else, and on a pad without that rule): those tokens
  // are not in the pool, so the estimates count them out like the platform's share
  const keptBps = isPool ? inkDevShareBps(cfg?.contracts.launchpad, address) : 0;
  const shareKnown = facts.tokenFeeBps !== null && facts.platformSupplyBps !== null;
  const opens: InkOpening | null = opening && shareKnown ? { capRaw: opening.capRaw, feeBps: (facts.tokenFeeBps as number) + opening.taxBps, cutBps: (facts.platformSupplyBps as number) + keptBps } : null;
  // The airdrop: what each wallet on its list gets, and what the opening buy costs for them beside the creator's own part.
  const plan = useMemo(() => inkDropPlan(drop, me), [drop, me]);
  const dropCost = opens && opening ? inkDropCost(plan.total, opens, opening.ownRaw) : 0n;
  const legs = useMemo(() => inkDropLegs(plan, dropCost, pairDecimals), [plan, dropCost, pairDecimals]);
  const draft = useMemo(() => ({ ...d, bundle: legs }), [d, legs]);
  const poolTerms = legs.length ? inkPoolPreview(draft, pool, pair, limits, me) : bare;
  // the other wallets that the launch pays: whether they can be paid is asked as soon as they are typed
  const paid = poolTerms ? [...(poolTerms.marketing && poolTerms.taxBps > 0 && poolTerms.marketingBps > 0 ? [{ who: "The marketing wallet", wallet: poolTerms.marketing }] : []), ...poolTerms.legs.map((l, i) => ({ who: `Line ${plan.rows[i]?.line ?? i + 1}`, wallet: l.wallet }))] : [];
  const paidKey = [pairAddr, ...paid.map((p) => p.wallet)].join(" ");
  const [unpayable, setUnpayable] = useState<{ key: string; why: string; no: ReadonlySet<string> }>({ key: "", why: "", no: new Set() });
  useEffect(() => {
    if (!paid.length || !pair) return;
    let live = true;
    void inkUnpaid(paid, pair).then((r) => { if (live) setUnpayable({ key: paidKey, ...r }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- (`paidKey` is these)
  }, [paidKey, !pair]);
  const unpaid = unpayable.key === paidKey ? unpayable : null;
  // (nothing is launched without the airdrop that stands in the form)
  const dropWhy = plan.problem || (plan.rows.length && opens && !legs.length ? "No opening buy gets these wallets that much. Use smaller amounts." : "");
  const problem = dropWhy || (isPool ? inkPoolProblem(draft, pool, pair, limits, me) : inkLaunchProblem(d, limits, me)) || unpaid?.why || (plan.rows.length && !legs.length ? "One moment: the pool's fee is being read." : "");
  const listWhy = plan.problem || (unpaid?.why.startsWith("Line ") ? unpaid.why : "");
  const cures = useMemo(() => inkDropCure(drop.text), [drop.text]);
  const built = problem || isPool ? null : inkLaunchCommon(d, limits, me);
  const poolBuilt = problem || !isPool ? null : inkPoolLaunchArgs(draft, pool, pair, limits, me);
  // The summary's numbers come from the numbers alone, so they show while the token is still unnamed. What is sent is
  // `built`, which exists only once the whole form is valid, and its terms are these same ones (lib/inkpad/launch.ts).
  const terms = inkLaunchPreview(d, limits, me);
  // the creator's own part of it (the airdrop's is spent in the same buy, at the same price)
  const sharePct = poolTerms && opens ? inkShareOfBuy(poolTerms.capRaw, poolTerms.ownRaw, opens.feeBps, opens.cutBps, poolTerms.buyRaw - poolTerms.ownRaw) : null;
  // The typed share stays while the estimate beside it still says about the same. Once the buy or the cap makes it
  // something else, the field empties instead of contradicting the estimate. (Not "any change": a cap typed in dollars
  // moves a little with every ETH price read.)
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
    if (!opens || !pair) return;
    const raw = inkOwnBuyFor(Number(t) * 100, plan.total, opens), buy = raw > 0n ? inkTidyAmount(raw, pair.decimals) : pool.buyText;
    setShare({ text: t, buy, filled: raw > 0n, typed });
    if (raw > 0n) setPool((s) => ({ ...s, buyText: buy }));
  };
  const canShare = !!opens;
  // what speaks against this opening is said at the first press; the second one launches all the same. (The whole opening buy counts,
  // the airdrop's part of it too)
  const coins = (raw: bigint) => Number(raw) / 10 ** (poolTerms?.pair.decimals ?? 18), bought = sharePct === null && !plan.rows.length ? null : (sharePct ?? 0) + Number(plan.total) / 1e25;
  const doubt = poolTerms ? inkOpeningDoubt({ cap: coins(poolTerms.capRaw), symbol: inkCoinName(poolTerms.pair.symbol), usd: pairUsd, buy: coins(poolTerms.buyRaw), share: bought }) : "";
  const [agreed, setAgreed] = useState({ to: "", at: 0 }), asks = !!doubt && agreed.to === doubt;
  // and so are the airdrop's receivers that are no wallets, by the list they stand on: their tokens would be bought, and lost
  const [odd, setOdd] = useState<{ text: string; of: InkDoubt[]; rest: string; at: number } | null>(null), noWallets = odd && drop.text === odd.text && plan.rows.length ? odd : null;
  // and so is a token with this ticker that this wallet has launched already: a second tab may have had the same one filled in
  const [met, setMet] = useState<{ owner: string; symbol: string; token: string; at: number } | null>(null), ticker = (poolBuilt?.args ?? built?.common)?.symbol ?? "", twin = met && met.symbol === ticker && sameAddress(met.owner, address) ? met : null, twinPage = inkTokenHref(twin?.token);
  /** What is paid in the opening buy: in the pair's coin with its dollars beside it. (A dollar coin is its own dollars) */
  const spent = (raw: bigint) => (!poolTerms ? "-" : usdRef === 1 ? dollars(coins(raw)) : `${formatCap(raw, poolTerms.pair)}${pairUsd > 0 ? ` (about ${dollars(coins(raw) * pairUsd)})` : ""}`);
  /** The airdrop is another one: a first buy that was picked as a share of the supply stays that share. */
  const changeDrop = (next: InkDrop) => {
    setDrop(next);
    const raw = share.filled && shareText && opens && pair ? inkOwnBuyFor(Number(shareText) * 100, inkDropPlan(next, me).total, opens) : 0n;
    if (raw <= 0n || !pair) return;
    const buy = inkTidyAmount(raw, pair.decimals);
    setShare((s) => ({ ...s, buy })); setPool((s) => ({ ...s, buyText: buy }));
  };
  // INK Launcher's own wallet can have new wallets made, on a page of their own (./InkWalletMaker.tsx): their addresses come over here
  const maker = sameAddress(address, INK_DEV_WALLET), [brought, setBrought] = useState(0), form = useRef({ drop, changeDrop, shut: true });
  form.current = { drop, changeDrop, shut: busy || held || !!done };
  useEffect(() => {
    setBrought(0);
    if (!maker) return;
    const take = () => {
      const f = form.current, got = f.shut ? [] : inkTakeMade(INK_DEV_WALLET);
      if (!got.length) return;
      f.changeDrop({ ...f.drop, text: inkListRead(`${f.drop.text}\n${got.join("\n")}`, f.drop.text).text });
      setDropOpen(true); setBrought(got.length);
    };
    take();
    window.addEventListener("storage", take); window.addEventListener("focus", take);
    return () => { window.removeEventListener("storage", take); window.removeEventListener("focus", take); };
  }, [maker]);
  // what the wallet can pay the first buys with. (ETH that is wrapped already is used first)
  const { purse, again: readPurse } = useInkPurse((pair?.address ?? "0x") as Address, pair ? address : undefined);
  const ethPair = !!pair && sameAddress(pair.address, cfg?.contracts.weth);
  const money = !purse ? null : ethPair ? purse.eth + purse.weth : purse.held;
  const lacks = money !== null && !!poolTerms && poolTerms.buyRaw > 0n && poolTerms.buyRaw + (ethPair ? LAUNCH_GAS : 0n) > money;
  // wrapped ETH that is still there: a launch that was refused half way, or that bought less than was wrapped, leaves it behind
  const wrapped = purse ? inkUnwrapAmount(purse.weth) : 0n, [unwraps, setUnwraps] = useState(false);
  useEffect(() => { if (wrapped > 0n) setUnwraps(true); }, [wrapped]);
  const unwrap = unwraps && cfg && purse && !busy && !done?.sending ? <InkUnwrap held={purse.weth} again={readPurse} /> : null;
  // the typed buy in dollars, beside it: only at a price that was read
  const buyUsd = pairUsd > 0 && Number(pool.buyText) > 0 ? fmtUsdCompact(Number(pool.buyText) * pairUsd) : "";
  // the tax and its split, from whichever market is picked
  const split = isPool ? poolTerms : terms;
  const sharesTax = !!split && split.holdersBps > 0 && split.taxBps > 0;
  // what the wallet is asked after the launch: the airdrop's approval and its sends, and that holders share the tax of buys too
  const sends = inkDropParts(plan.wallets || 1, sharesTax), later = 1 + sends + (sharesTax ? 1 : 0);
  const dropPaid = poolTerms ? poolTerms.buyRaw - poolTerms.ownRaw : 0n;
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

  /** What the page says about shares that were not sent. Where the tokens are is read, not taken for granted. */
  async function unsent(d: Done, shares: InkShares | undefined, e?: unknown): Promise<Done> {
    const { hand, explainWriteError } = await loadSending();
    const here = !cfg || !shares ? null : inkRefused(e) ? true : await hand.inkStillHeld(cfg.chainId, shares);
    const said = e ? explainWriteError(e, cfg?.key ?? "").trim().replace(/([^.!?…])$/, "$1.") : "";
    const why = [said, here ? HERE : here === false && !said.includes(INK_SHARES_GONE) ? INK_SHARES_GONE : ""].filter(Boolean).join(" ");
    return { ...d, shares, sending: false, late: null, gone: here === false, sendProblem: why || "The tokens for the other wallets were not sent yet." };
  }
  /** Hands each other wallet its share: those that are not paid yet. */
  async function handOver(d: Done, shares: InkShares, planned = false): Promise<Done> {
    if (!cfg) return d;
    const { exec, hand } = await loadSending();
    try {
      const s = await hand.inkSendShares(cfg.chainId, shares, {
        planned, left: () => left.current, gone: gone.current, twice: () => setTwice(true),
        // (a page that was left asks for nothing more: its launch is shown by the next one, and the Multisender has the list)
        ready: async () => { if (left.current) throw new Error("left"); await exec.ensureChain(cfg.chainId); },
        late: (hash) => { setLate(null); setDone({ ...d, shares, sending: true, late: hash }); },
      });
      return { ...d, sending: false, late: null, sendProblem: undefined, shares: undefined, sentTo: s.wallets, sendTx: s.hash };
    } catch (e) {
      return unsent(d, shares, e);
    } finally { setTwice(false); }
  }
  /** What comes after a launch that has landed (shown only after its receipt): the shares of the other wallets. `from`: a block before
   *  any of them could be sent. `fresh`: this page has just asked for the launch, so it goes on. With one that it has only found again
   *  somebody may have gone on already, and the wallet is not asked by itself. */
  async function finish(d: Done, owner: Address, got: bigint, k: Pick<InkUnderway, "own" | "legs">, from: number, fresh: boolean): Promise<Done> {
    if (!cfg) return d;
    const pad = getAddress(cfg.contracts.launchpad), { hand } = await loadSending();
    const readKept = async () => (inkDevShareBps(pad, owner) > 0 ? hand.inkKeptAtLaunch(pad, d.token, owner, d.txHash) : 0n);
    if (!k.legs.length) {
      const kept = await readKept().catch(() => 0n);
      return kept > 0n ? { ...d, kept } : d;
    }
    let shares: InkShares | undefined;
    try {
      const kept = await readKept(); // never shared out: only the bought tokens are
      if (kept > 0n) d = { ...d, kept };
      shares = await hand.inkSharesOf({ chainId: cfg.chainId, owner, token: d.token, symbol: d.symbol, own: BigInt(k.own), legs: k.legs.map((l) => ({ wallet: l.wallet, raw: BigInt(l.raw), ...(l.tokens ? { tokens: BigInt(l.tokens) } : {}) })), kept, got, from });
      if (fresh) { hand.inkKeepShares(shares); return await handOver(d, shares, true); }
      const now = await hand.inkSharesNow(shares, { late: (hash) => { setLate(null); setDone({ ...d, shares, sending: true, late: hash }); } }).catch(() => null);
      if (now) shares = now.shares;
      if (now && !shares.left) return { ...d, sentTo: shares.wallets, sendTx: now.hash };
      hand.inkKeepShares(shares);
      return await unsent(d, shares);
    } catch (e) {
      return unsent(d, shares, e);
    }
  }

  /** A launch by what is remembered of it and its receipt. */
  async function landedAs(k: InkUnderway, receipt: TransactionReceipt, owner: Address, fresh: boolean): Promise<Done> {
    const { exec } = await loadSending(), hash = receipt.transactionHash;
    if (receipt.status !== "success") throw new TurnedBack(hash, "The launch was turned back on Ink. Only the network fee was spent.");
    let made: ReturnType<typeof exec.launchedIn>;
    try { made = exec.launchedIn(receipt, owner); } catch (e) { throw new TurnedBack(hash, (e as Error).message); }
    return finish({ token: made.token, txHash: hash, logoStripped: false, symbol: made.symbol, otherPair: k.otherPair, share: k.share ? (fresh ? "ask" : "offer") : undefined, before: !fresh }, owner, made.tokensOut, k, Number(receipt.blockNumber), fresh);
  }
  const lookFor = async (all: readonly InkUnderway[], owner: Address, read?: InkRead, least?: number) => { const { exec } = await loadSending(); return inkLaunchFound(getAddress(cfg?.contracts.launchpad ?? ""), owner, all, (r) => exec.launchedIn(r, owner).symbol, read, least); };
  /** Looks for launches that the wallet gave no answer about, or sped up. null: none of them has landed. `mine`: this page's own. */
  async function found(all: readonly InkUnderway[], owner: Address, forMs: number, mine?: InkUnderway | null, read: InkRead = { since: Infinity, to: 0, logs: [] }): Promise<Done | null> {
    const hit = all.length ? await inkLookFor(() => lookFor(all, owner, read), forMs) : null;
    return hit && landedAs(hit.launch, hit.receipt, owner, hit.launch.at === mine?.at);
  }
  /** What became of one that has a name, for as long as Ink takes to say it. */
  async function outcome(k: InkUnderway & { hash: Hex }, owner: Address, say: (late: Hex | null) => void = setLate): Promise<Done> {
    const receipt = await inkOutcome(k.hash, { from: owner, count: k.count, onLate: (l) => say(l ? k.hash : null), sign: async () => (await lookFor([k], owner)) !== null })
      .catch((e) => { if (!isNotSeenYet(e)) throw e; return e; });
    if (!isNotSeenYet(receipt)) return landedAs(k, receipt, owner, false);
    const d = await found([k], owner, 6_000);
    if (!d) throw receipt;
    return d;
  }
  /** It is on the page now, and nothing of it has to be remembered any more. (A page that was left shows nothing: the next one does.) */
  function show(d: Done, owner: Address) {
    if (left.current) return;
    inkKeepLaunch(owner, null, ...inkKeptLaunches(owner).filter((k) => k.symbol === d.symbol));
    inkLaunchShown(owner, d.symbol, d.token);
    setError(""); setDone(d);
  }
  /** What became of this token's launches from before the page was opened, or from another tab, comes first: it is not launched a second
   *  time. null: none has landed. One that the wallet never answered may still stand open there. Where its opening buy and this one
   *  cannot both be paid only one of them can land; otherwise he is told to reject it first, once. */
  async function earlier(all: readonly InkUnderway[], owner: Address, coin: Address, buy: bigint): Promise<Done | null> {
    const named = all.find(inkLaunchNamed), open = all.filter(inkLaunchOpen);
    if (named) return outcome(named, owner).catch((e) => { if (over(e)) inkKeepLaunch(owner, null, named); throw e; });
    const d = await found(all, owner, open.length ? SOON_MS : 0);
    if (d || !cfg) return d;
    const { hand } = await loadSending(), alone = await Promise.all(open.map((k) => k.told || hand.inkOnlyOne(cfg.chainId, owner, getAddress(cfg.contracts.launchpad), coin, k, buy)));
    if (alone.every(Boolean)) { setTwice(open.some((k) => !k.told)); return null; }
    for (const k of open) inkKeepLaunch(owner, { ...k, told: true });
    throw new Error(OLDER);
  }

  // The page was reloaded (or left) while a launch was on its way: what became of it is found out before another one is sent. One that
  // the wallet never answered lands as soon as it is confirmed there: it is looked for as long as this page is open. (What another tab
  // has asked for since then is that tab's.)
  const shown = !!done;
  useEffect(() => {
    if (!cfg || !address || busy || shown) return;
    let live = true, told = false, old: ReturnType<typeof setTimeout> | undefined;
    const owner = getAddress(address), began = Date.now(), read: InkRead = { since: Infinity, to: 0, logs: [] };
    void (async () => {
      for (; live; await nap(lap(began))) {
        const all = inkKeptLaunches(owner).filter((k) => k.page === INK_PAGE || k.at < opened.current), sent = all.find(inkLaunchNamed);
        if (sent) {
          setHeld(true); setLate(sent.hash);
          clearTimeout(old); old = setTimeout(() => setRound((n) => n + 1), sent.at + INK_GIVE_UP_MS - Date.now());
        }
        if (told && (!all.length || (document.hidden && !sent))) continue;
        const code = await loadSending().catch(() => null);
        if (!live) return;
        if (!code) continue;
        if (!told) { told = true; setOwed(code.hand.inkSharesOwed(owner)); }
        if (!all.length) continue;
        let why: unknown = null;
        const d = await (sent ? outcome(sent, owner, (hash) => { if (live) setLate(hash); }) : found(all, owner, 0, null, read)).catch((e) => { why = e; return null; });
        if (!live) return;
        if (d) return show(d, owner);
        if (sent && over(why)) { inkKeepLaunch(owner, null, sent); setLate(null); setHeld(false); setError(code.explainWriteError(why, cfg.key)); }
      }
    })();
    return () => { live = false; clearTimeout(old); setLate(null); setHeld(false); setOwed(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- (the rest is read as it is at that moment)
  }, [cfg, address, busy, shown, round]);
  // Shares that were not sent may have been all the same, after an error of the wallet's, or from the Multisender: looked for as long as
  // the page offers to send them.
  const offered = done?.sendProblem && !done.sending ? done.shares : undefined;
  useEffect(() => {
    if (!offered) return;
    let live = true;
    const began = Date.now(), read: InkRead = { since: Infinity, to: 0, logs: [] };
    void (async () => {
      const { hand } = await loadSending();
      for (; live; await nap(lap(began))) {
        if (document.hidden || !hand.inkSharesMoved(offered)) continue;
        const now = await hand.inkSharesNow(offered, { read }).catch(() => null);
        if (!live || !now || now.shares.left === offered.left) continue;
        setDone((d) => d && (now.shares.left ? { ...d, shares: now.shares } : { ...d, shares: undefined, sendProblem: undefined, gone: false, sentTo: now.shares.wallets, sendTx: now.hash }));
        return;
      }
    })().catch(() => { /* the press asks for the code again */ });
    return () => { live = false; };
  }, [offered]);

  // the form is complete: what the launch asks the chain first is asked now
  const quote = poolBuilt?.args.quote, lpMode = poolBuilt?.args.lpMode;
  const ready = () => { if (cfg && address && quote && lpMode !== undefined && !running.current) void loadSending().then(({ exec }) => { if (!running.current) exec.readyLaunch(cfg.key, { quote, lpMode }); }, () => { /* the press asks for it again */ }); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- (`ready` is these)
  useEffect(ready, [cfg, address, quote, lpMode]);
  useEffect(() => { const t = setTimeout(() => void loadSending().catch(() => { /* the press asks for it again */ }), 300); return () => clearTimeout(t); }, []);

  async function launch() {
    if (!cfg || !(built || poolBuilt) || !address || busy || held || running.current) return;
    const first = inkLaunchedAs(address, ticker), unsaid = !!first && twin?.token !== first;
    if (unsaid) setMet({ owner: address, symbol: ticker, token: first, at: Date.now() });
    if (doubt && !asks) return setAgreed({ to: doubt, at: Date.now() });
    if (unsaid || ((asks || noWallets || twin) && tooSoon(taps, Math.max(asks ? agreed.at : 0, noWallets?.at ?? 0, twin?.at ?? 0)))) return;
    setBusy(true);
    setError("");
    newTrade();
    running.current = true;
    const owner = getAddress(address), mine = { launch: null as InkUnderway | null, stopped: null as string | null };
    const keep = (now: InkUnderway) => { mine.launch = now; inkKeepLaunch(owner, now); };
    let code: Awaited<ReturnType<typeof loadSending>> | null = null, olds: InkUnderway[] = [];
    /** The page itself goes no further, and has sent nothing: as if he had refused it in the wallet. */
    const stop = (why: string) => { mine.stopped = why; return Object.assign(new Error(why), { code: 4001 }); };
    /** Looked at once more before the wallet is asked for anything, and before it is asked for the launch: one that stood open there may
     *  have landed since the press (it has used up what both were to be paid with, and this one would be paid anew), and another tab may
     *  have launched this token meanwhile, or be about to. */
    const still = async (least = 0) => {
      const there = olds.length ? await inkLookFor(() => lookFor(olds, owner, undefined, least), 0).catch(() => { throw stop(SILENT); }) : null;
      if (there) throw stop(OLDER); // (it is shown below)
      const now = inkLaunchedAs(owner, ticker);
      if (now && now !== first) { setMet({ owner, symbol: ticker, token: now, at: Date.now() }); throw stop(""); }
      if (inkKeptLaunches(owner).some((k) => k.symbol === ticker && !olds.some((o) => o.at === k.at))) throw stop(BUSY_TAB);
    };
    try {
      code = await loadSending().catch(loadSending); // (it may have met a look of the page's own that was failing just now)
      const { exec, who } = code;
      if (poolBuilt) {
        const of = noWallets ? [] : await who.inkNoWallets(plan.rows);
        if (of.length) return setOdd({ text: drop.text, of, rest: who.inkWithout(drop.text, of.map((x) => x.line)), at: Date.now() });
        const a = poolBuilt.args, { ownRaw, legs } = poolBuilt.terms, coin = getAddress(a.quote || cfg.contracts.weth);
        const kept = inkKeptLaunches(owner).filter((k) => k.symbol === a.symbol), was = await earlier(kept, owner, coin, a.baseIn);
        if (was) return show(was, owner);
        olds = kept;
        const otherPair = !sameAddress(coin, cfg.contracts.weth), shared = a.holdersBps > 0 && a.taxBps > 0;
        const u = { symbol: a.symbol, coin, otherPair, share: shared, own: String(ownRaw), legs: legs.map((l) => ({ wallet: l.wallet, raw: String(l.raw), ...(l.tokens ? { tokens: String(l.tokens) } : {}) })), page: INK_PAGE };
        const then: Step[] = [...(legs.length ? ["allow" as const, ...Array.from({ length: inkDropParts(legs.length, shared) }, () => "trade" as const)] : []), ...(shared ? ["trade"] as const : [])];
        let since = 0;
        const before = Promise.all([
          still(),
          paid.length && pair ? inkUnpayable(paid, pair).then((why) => { if (why) throw new Error(why); }) : null,
          inkBlock().then((n) => { since = n; }),
          // (how many questions the wallet will be asked, for the button's "1 of 3")
          a.baseIn > 0n ? code.inkTellRoute({ chainId: cfg.chainId, owner, side: "buy", amount: a.baseIn, coin, spender: getAddress(cfg.contracts.launchpad), then }) : tellPlan(["trade", ...then]),
        ]).then(() => {});
        before.catch(() => {}); // (it is said below, when the launch waits for it)
        // (what is sent from here on is sent by the account that the wallet is on now)
        if (!sameAddress(exec.requireAccount(), owner)) throw stop(MOVED);
        const r = await exec.launchAndBuyV3Client(cfg.key, {
          ...a, before, onLate: setLate,
          // (an older one that had landed before this one was paid for is seen by a node that has all the blocks up to now)
          onAsk: async () => { await still(olds.length ? (await inkBlock()) + 2 : 0); keep({ ...u, at: Date.now(), hash: null, count: null, since }); },
          onSent: (hash, count) => { if (mine.launch) keep({ ...mine.launch, hash, count }); },
          sign: async () => !!mine.launch && (await lookFor([mine.launch], owner)) !== null,
        });
        // reached only after the receipt: the launch landed and the pad's Launched event named the token
        show(await finish({ token: r.token, txHash: r.txHash, logoStripped: r.logoStripped, symbol: a.symbol, otherPair, share: shared ? "ask" : undefined }, owner, r.tokensOut, u, since, true), owner);
        return;
      }
      if (!built) return;
      const { terms: t, kind, common } = built;
      const legs = inkBuyLegs(t, owner);
      const recipients = legs.recipients.map((w) => getAddress(w));
      olds = inkKeptLaunches(owner).filter((k) => k.symbol === common.symbol);
      await still();
      if (!sameAddress(exec.requireAccount(), owner)) throw stop(MOVED);
      const r = kind === "launch" ? await exec.launchClient(cfg.key, { ...common, mode: 1, quote: "" })
        : kind === "launchCurve" ? await exec.launchCurveClient(cfg.key, { ...common, virtualBase: t.virtualBase })
          : kind === "launchAndBuy" ? await exec.launchAndBuyClient(cfg.key, { ...common, recipients, amounts: legs.amounts })
            : await exec.launchCurveAndBuyClient(cfg.key, { ...common, virtualBase: t.virtualBase, recipients, amounts: legs.amounts });
      // reached only after the receipt: the launch landed and the pad's Launched event named the token
      inkLaunchShown(owner, common.symbol, r.token); setDone({ ...r, symbol: common.symbol });
    } catch (e) {
      // An error that is no refusal, and no name of what was sent: a phone's wallet app may have sent it all the same, or do so
      // yet. One that was sped up in the wallet has landed under another name. Both are looked for at once by the pad's own event,
      // and as long as they are not there, before the next launch. So is an older one: it may have gone out in place of this one.
      const k = mine.launch, no = inkRefused(e) || turnedBack(e), replaced = isNotSeenYet(e);
      const maybe = k && !no && (!k.hash || replaced) ? { ...k, hash: null, answered: true } : null;
      if (k) inkKeepLaunch(owner, maybe, ...(maybe ? [] : [k]));
      if (left.current) return;
      const own = !!maybe && (replaced || inkUnnamed(e)), forMs = own ? 6_000 : olds.some(inkLaunchOpen) ? SOON_MS : 0;
      const d = own || olds.length ? await found([...olds, ...(maybe ? [maybe] : [])], owner, forMs, maybe).catch(() => null) : null;
      if (d) show(d, owner);
      else setError(mine.stopped ?? (code ? code.explainWriteError(e, cfg.key) : NOT_LOADED));
    } finally {
      running.current = false;
      setLate(null); setTwice(false);
      setBusy(false);
      readPurse();
    }
  }

  if (!cfg) return null;

  // the hand-over again after a rejected or failed step: whoever is not paid yet, and nobody twice
  const resend = async () => {
    if (!cfg || !done?.shares || done.sending) return;
    const d = done, shares = done.shares;
    if (!sameAddress(address, shares.owner)) return setDone({ ...d, sendProblem: `Switch your wallet back to ${shortAddr(shares.owner)} first. ${HERE}` });
    setDone({ ...d, sending: true });
    newTrade();
    setDone(await handOver(d, shares).catch(() => ({ ...d, sending: false, sendProblem: `The page could not load what this needs. Check your connection, then press again. ${HERE}` })));
  };
  /** Back to the form: empty after its own launch, and as it was left where another one was shown over it. */
  const another = () => {
    if (!done?.before) { setD(INK_DRAFT); setPool(INK_POOL_DRAFT); setDrop(INK_DROP); setDropOpen(false); setBrought(0); setCapUsd("5000"); setAdv(false); setCustom(false); setShare({ text: "", buy: "", filled: false, typed: false }); }
    setDone(null);
    window.scrollTo({ top: 0 });
  };
  const twiceNote = twice ? <p className="text-[12.5px] text-fg/90" role="status" data-ink-twice>Your wallet may show this request twice. Confirm one of them.</p> : null;

  if (done) {
    const href = inkTokenHref(done.token);
    const tx = inkTxUrl(cfg, done.txHash);
    return (
      <div className="card mx-auto max-w-[680px] space-y-4 p-6 text-center" role="status" data-ink-launched>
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
        {twiceNote}
        {(done.sendProblem || done.sending) && done.shares && !done.gone ? (
          <div className="space-y-2">
            <button type="button" disabled={done.sending} onClick={() => void resend()} className="btn-primary min-h-[44px] px-5 text-[14px]" data-ink-send-retry>
              {done.sending ? says ?? "Getting ready…" : `Send to the ${done.shares.left} ${done.shares.left === 1 ? "wallet" : "wallets"} now`}
            </button>
            <p className="text-[11.5px] leading-relaxed text-mut">Sends each wallet the share fixed at launch, once. You can also send them from the Multisender page.</p>
          </div>
        ) : done.sendProblem && !done.gone ? <p className="text-[11.5px] leading-relaxed text-mut">Send them from the Multisender page.</p> : null}
        {done.share ? <InkLaunchedShare token={done.token} ask={done.share === "ask" && !done.sendProblem && !done.sending} /> : null}
        {unwrap}
        {done.logoStripped && <p className="text-[12.5px] text-warn">The logo was too large for the launch transaction and was left out. A token&apos;s details cannot be changed after launch.</p>}
        {/* (two and two on a phone, one row where there is room) */}
        <div className="mx-auto grid max-w-[340px] grid-cols-2 gap-2.5 sm:flex sm:max-w-none sm:flex-wrap sm:items-center sm:justify-center [&>:last-child:nth-child(odd)]:col-span-2">
          {href && <Link href={href} prefetch={false} className={`btn-primary ${WAY}`}>Open its page</Link>}
          {done.otherPair ? null : <Link href={`${INKPAD.home}/bundle?token=${done.token}`} prefetch={false} className={`btn-ghost ${WAY}`} data-ink-launched-bundle>Bundle it</Link>}
          {tx && <a href={tx} target="_blank" rel="noopener noreferrer" className={`btn-ghost ${WAY}`}><span className="sm:hidden">Transaction</span><span className="max-sm:hidden">View the transaction</span></a>}
          {done.sending ? null : <button type="button" onClick={another} className={`btn-ghost ${WAY}`} data-ink-launch-another>Launch another</button>}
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
            <textarea className="input mt-1 h-20 w-full text-sm" data-ink-prose maxLength={INK_DESCRIPTION_MAX} value={d.description} onChange={(e) => set("description", e.target.value)} />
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
                <p className="flex items-baseline justify-between gap-3"><span className={LABEL}>Share of the supply</span>{sharePct !== null ? <span className="num text-[12.5px] font-semibold text-fg">{inkShareWords(sharePct)}</span> : null}</p>
                <div className="ink-picks mt-1" role="group" aria-label="Share of the supply">
                  <Picks label="Share of the supply" items={SHARE_PICKS} on={!pool.buyText ? "" : share.filled && shareText ? shareText : "-"} off={!canShare} pick={(v) => pickShare(v, false)} />
                  <label className="relative block"><span className="sr-only">Another share of the supply (%)</span>
                    <input className="input w-full" inputMode="decimal" autoComplete="off" disabled={!canShare} value={share.typed ? shareText : ""} onChange={(e) => pickShare(e.target.value, true)} placeholder="Other" data-ink-share-pct />
                    <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-mut">%</span>
                  </label>
                </div>
              </div>
            ) : null}
            <details open={dropOpen} onToggle={(e) => setDropOpen(e.currentTarget.open)} data-ink-bundle>
              <summary className="ink-fold"><Fold title="Airdrop" note={plan.rows.length ? `${walletsText(plan.wallets)}, ${partText(plan.total)} of the supply` : `Up to ${INK_POOL_WALLETS_MAX} wallets, bought in the launch transaction`} /></summary>
              <div className="mt-3 space-y-3">
                <InkWalletList label="Wallets" hint="One wallet per line. Write an amount of tokens after it, or give everybody the same." field={{ "data-ink-drop-list": "" }} value={drop.text} onChange={(text) => changeDrop({ ...drop, text })}
                  readOnly={busy} count={plan.wallets || null} problem={plan.unpicked ? "" : listWhy} cures={cures} own={me} no={unpaid?.no} />
                {maker ? (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <a href={withBase(`${INKPAD.home}/wallets`)} target="_blank" rel="noopener" className="ink-pick inline-flex items-center px-4" data-ink-drop-make>Make new wallets</a>
                    {brought && drop.text ? <span className="text-[12.5px] text-mut" role="status" data-ink-drop-brought>{walletsText(brought)} added.</span> : null}
                  </div>
                ) : null}
                {plan.wallets > 0 && !plan.named ? (
                  <div data-ink-drop-share>
                    <p className={LABEL}>Share of the supply for {plan.wallets === 1 ? "it" : "all of them"}</p>
                    <div className="ink-picks mt-1" role="group" aria-label="Airdrop">
                      <Picks label="Airdrop" items={DROP_PICKS} on={drop.pct} off={busy} pick={(pct) => changeDrop({ ...drop, pct })} />
                      <label className="relative block"><span className="sr-only">Another share of the supply for the airdrop (%)</span>
                        <input className="input w-full" inputMode="decimal" autoComplete="off" readOnly={busy} value={DROP_PICKS.some(([v]) => v === drop.pct) ? "" : drop.pct} onChange={(e) => changeDrop({ ...drop, pct: e.target.value.replace(/[^\d.]/g, "").slice(0, 5) })} placeholder="Other" data-ink-drop-pct />
                        <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-mut">%</span>
                      </label>
                    </div>
                  </div>
                ) : null}
                {plan.rows.length ? <p className="num text-[12.5px] font-semibold text-fg" role="status" data-ink-drop-says>{walletsText(plan.wallets)} {plan.wallets === 1 ? "gets" : "get"} {plan.named || plan.wallets === 1 ? tokensText(plan.total) : `${tokensText(plan.rows[0].tokens)} each`}, {partText(plan.total)} of the supply{dropPaid > 0n ? `, for ${spent(dropPaid)}` : ""}.</p> : null}
                <p className={HINT} data-ink-bundle-steps>Up to {(ethPair ? 3 : 2) + later} confirmations, {later} of them after the launch. Each wallet receives its tokens from yours.</p>
                {plan.wallets > 0 && <p className="mt-1 text-[11.5px] leading-relaxed text-warn" data-ink-group>{INK_DROP_NOTICE}</p>}
              </div>
            </details>
            <button type="button" className="ink-fold" aria-expanded={adv} onClick={() => setAdv((v) => !v)} data-ink-adv-toggle><Fold title="Advanced" note="Pair, opening market cap, taxes" /></button>
            {adv && (<>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div><span className={LABEL}>Pair with</span>
                <InkPairWith coins={pairs} value={pairAddr} onPick={(a) => { setPairAddr(a); setPool(INK_POOL_DRAFT); /* (the airdrop counts tokens: its amounts stay, and its cost is worked out in the new coin) */ }} />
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
                    <input className="input w-full font-mono text-[12.5px]" autoComplete="off" spellCheck={false} placeholder="0x wallet" data-ink-leg-wallet={i} value={l.wallet} onChange={(e) => setLeg(i, { wallet: e.target.value.trim() })} />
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
              {d.bundle.length > 0 && <p className="mt-1 text-[11.5px] leading-relaxed text-warn" data-ink-group>{INK_GROUP_NOTICE}</p>}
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
              <Row k="Your first buy" v={poolTerms ? (poolTerms.ownRaw > 0n ? spent(poolTerms.ownRaw) : "None") : "-"} />
              {sharePct !== null ? <Row k="Supply you get" v={inkShareWords(sharePct)} title="An estimate from the pool's formula, for your first buy. The real amount is read from the chain after the launch lands" /> : null}
              {poolTerms && poolTerms.legs.length > 0 && <Row k="Airdrop" v={`${walletsText(poolTerms.legs.length)}, ${partText(plan.total)}`} title="Exactly the tokens on your list. A little more is bought, so that no rounding leaves a wallet short; that stays with you" />}
              {poolTerms && poolTerms.legs.length > 0 && <Row k="Airdrop costs" v={spent(dropPaid)} title="Its tokens are bought in the launch itself" />}
              {poolTerms && poolTerms.legs.length > 0 && poolTerms.ownRaw > 0n && <Row k="Paid in the launch" v={spent(poolTerms.buyRaw)} title="Your first buy and the airdrop, before the network fee" />}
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
          {asks && !busy ? <p className="rounded-xl border border-warn/40 px-3 py-2.5 text-[12.5px] text-warn" role="alert" data-ink-opening>{doubt}</p> : null}
          {twin && !busy ? <p className="rounded-xl border border-warn/40 px-3 py-2.5 text-[12.5px] text-warn" role="alert" data-ink-twin>You already launched ${twin.symbol} from this wallet. This would make a second token with the same ticker. {twinPage ? <Link href={twinPage} prefetch={false} className="underline">See the first one</Link> : null}</p> : null}
          {noWallets && !busy ? <InkDoubts place="drop" who="airdrop receiver" of={noWallets.of} onWithout={noWallets.of.length < plan.rows.length ? () => changeDrop({ ...drop, text: noWallets.rest }) : null} /> : null}
          {error && <p className="rounded-xl border border-down/40 px-3 py-2.5 text-[12.5px] text-down" role="alert">{error}</p>}
          <InkLate hash={late} />
          {twiceNote}
          {owed && !busy ? <p className="text-[12.5px] text-fg/90" role="status" data-ink-owed>{owed.wallets} {owed.wallets === 1 ? "wallet" : "wallets"} of your ${owed.symbol} launch {owed.wallets === 1 ? "is" : "are"} not paid yet. <Link href={`${INKPAD.home}/airdrop`} prefetch={false} className="underline">Send now</Link></p> : null}
          {unwrap}
          {isConnected && address && next ? (
            <button type="button" className="btn-primary btn-lg w-full" onClick={() => go(next.k)} data-ink-next={next.k}>{next.ask}</button>
          ) : isConnected && address ? (
            <button type="button" className="btn-primary btn-lg w-full" disabled={!!problem || busy || held || lacks} onPointerEnter={ready} onFocus={ready} onClick={launch}>
              {busy ? says ?? "Getting ready…" : held ? "Landing on Ink…" : lacks && !problem && pair ? `Not enough ${inkCoinName(pair.symbol)}` : asks || noWallets || twin ? "Launch it anyway" : `Launch on ${INKPAD.chainLabel}`}
            </button>
          ) : (
            <ConnectNetworkButton network="evm" label="Connect a wallet to launch" fullWidth />
          )}
          <p className="text-[11.5px] leading-relaxed text-mut">
            {isConnected && address ? <>Launching from <span className="num text-fg/90">{shortAddr(address)}</span>. </> : null}
            {isPool ? (poolTerms && poolTerms.buyRaw > 0n ? `Your wallet first allows the ${inkCoinName(poolTerms.pair.symbol)} for the opening buy where that is needed, then signs one launch transaction.${poolTerms.legs.length ? ` ${1 + sends} more confirmations send the airdrop.` : ""}` : "Your wallet signs one launch transaction.") + (poolTerms && poolTerms.holdersBps > 0 && poolTerms.taxBps > 0 ? " One more confirmation lets holders share the tax of buys too." : "")
              : terms && terms.totalWei > 0n ? "Your wallet first allows the ETH for the opening buys where that is needed, then signs one launch transaction." : "Your wallet signs one launch transaction."}
          </p>
        </div>
      </aside>
    </div>
  );
}
