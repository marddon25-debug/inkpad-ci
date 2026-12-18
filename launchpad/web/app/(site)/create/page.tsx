"use client";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { useState, useEffect, useMemo, useRef, useId, useContext } from "react";
import { ProStudio } from "@/lib/client/proStudio";
import styles from "./create.module.css";
import { useAccount, useChainId, useSwitchChain } from "wagmi";
import { readContract, getBalance, getPublicClient, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { isAddress, formatUnits, parseUnits, parseEther, getAddress, erc20Abi, type Address } from "viem";
import { getArcContracts } from "@/lib/client/arcContractsClient";
import { parseAllowlist, chunkWallets, runAllowlistChunks, setAllowlistedClient, ALLOWLIST_MAX, type ChunkStatus } from "@/lib/client/allowlist";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import clsx from "clsx";
import { measureQuoteCapacity } from "@/lib/client/arcSwap";
import { launchDlmmClient } from "@/lib/client/dlmmLaunch";
import { BIG_BLOCKS_DOCS, bigBlocksReason, needsBigBlocks, readUsingBigBlocks, type JsonRpcRequester } from "@/lib/client/bigBlocks";
import {
  launchClient, launchV4Client, launchV2Client, v2QuoteRules, V2_CARRIES_DIVIDEND_TOKEN, LOGO_MAX_CHARS,
  V2_MAX_BURN_BPS, V2_MAX_QUOTE_SKIM_BPS, bundleBuyCurveClient, bundleBuyV3LPClient,
  launchAndBuyClient, padSupportsAtomicBundle, DEFAULT_SLIPPAGE_BPS,
  launchAndBuyV3Client, padSupportsAtomicV3, padCapUnitOf, v2LauncherCompatible,
} from "@/lib/client/exec";
import { v3AllowedQuotes, dlmmAllowedQuotes } from "@/lib/client/quoteEligibility";
import {
  capUnitFor, readCap, defaultCapInput, formatCap, formatCapChip, formatQuoteAmount, isUsdStable,
  MIN_OPEN_MCAP, MAX_OPEN_MCAP,
} from "@/lib/capUnits";
import capTable from "@/lib/generated/capUnits.json";
import { ArcV3LaunchError, launchArcV3Client } from "@/lib/client/arcLaunch";
import { launchArcV4Client, ARC_V4_MIN_OPEN_MCAP_USDC, ARC_V4_MAX_OPEN_MCAP_USDC } from "@/lib/client/arcV4Launch";
import { launchArcV4SplitClient } from "@/lib/client/arcV4SplitLaunch";
import { launchArcV4DynClient } from "@/lib/client/arcV4DynLaunch";
import { launchArcV4PairClient } from "@/lib/client/arcV4PairLaunch";
import { mirrorByAddress } from "@/lib/mirrors";
import { ARC_TAX_SPLIT_ON } from "@/lib/arcTaxSplit";
import { ARC_DYN_FEE_ON, ARC_MAX_FEE_BPS_SIDE, arcDirectionalFeesError } from "@/lib/arcDynFee";
import { arcAntiSnipeError, type ArcAntiSnipeInput } from "@/lib/arcAntiSnipe";
import { arcV4LauncherDynAbi } from "@/lib/generated/arcV4LauncherDyn.abi";
import { arcV4LauncherAbi } from "@/lib/generated/arcV4Launcher.abi";
import { useArcV3WalletReview } from "@/components/arc/ArcV3WalletReview";
import { SUPPLY_ASIDE_WALLETS } from "@/lib/supplyAsideWallets";
import { KeepSupplyAside, SupplyAsideSummary, fetchSupplyAsidePermit } from "@/components/arc/KeepSupplyAside";
import { arcAllocationError, arcAllocationsFromDrafts, arcAllocTotalBps, fmtAllocPct, ARC_ALLOC_DEFAULT_CAP_BPS, ARC_ALLOC_HARD_CAP_BPS, type ArcAllocation, type ArcAllocationDraft } from "@/lib/arcAllocations";
import { withBase } from "@/lib/basePath";
import { Avatar, ProgressBar } from "@/components/ui";
import { useToast } from "@/components/Toast";
import { useChain } from "@/components/ChainProvider";
import { usePadCaps, setPremiumExemptClient, publishExempt } from "@/lib/client/padAntiSnipe";
import { LIVE_NETWORKS } from "@/lib/networks";
import { ARC_ONLY, ARC_KEY, isLaunchChain } from "@/lib/arcOnly";
import { v3lpBlocked } from "@/lib/v3lpExposure";
import { NetworkGrid } from "@/components/NetworkPicker";
import { Bolt, Trending, ShieldCheck, Lock, Rocket, Check, CaretDown, XLogo, Telegram, Discord, Globe } from "@/components/icons";
import { SECTORS, type SectorId, sectorCategory } from "@/lib/sectors";
import {
  getChain, quotesFor, v2QuotesFor, requiresConnectedWallet, hasV3, hasArcV3, hasArcV4, arcNewLaunchLauncherFor, arcPairLauncherFor, ARC_AS_ON, hasV4, hasV2, hasCurve, launchOnlyChain, v2UnavailableReason, v4UnavailableReason,
  v2Readiness, v4Readiness, hasCustomDividends,
  hasDlmm, dlmmUnavailableReason, dlmmFor,
  hasV2DividendRouter, v2SkimUnavailableReason, v2DexName, v2DexLabel, v3DexLabel, curveGraduatesToV2,
  bundlerFor, isDeployed, notDeployedReason,
  curveUnavailableReason,
  MAX_IMPACT_BPS, quoterFor,
  arcLaunchGate, ARC_LAUNCHES_PAUSED, ARC_V4_ONLY, CHAINS,
  type LaunchpadChain } from "@/lib/chains";
import { type DividendChoice } from "@/components/DividendPicker";
import { V2FeePreview, SkimLine } from "@/components/V2Fees";
import { logoFromFile } from "@/lib/client/img";
import { uploadTokenImage } from "@/lib/client/tokenImage";
import { withStandardMeta } from "@/lib/launchMeta";
import { clientReachable } from "@/lib/client/reach";
import { parseAddressList } from "@/lib/addressList";
import { createPresaleClient, setWhitelistClient, whitelistChunkFor } from "@/lib/client/presale";
import { presaleHardcapWei } from "@/lib/client/curveSim";
import { type BundleProjection } from "@/components/bundle/BundleWallets";
import { arcBundleSplit, arcBundleTotal, arcBundleUsdc, type ArcBundleFee, type ArcBundleLeg, type ArcBundleRow, arcBundleFee } from "@/lib/arcBundle";
import { quoteArcBundleFee, sendArcBundle, type LegStatus } from "@/lib/client/arcBundleSend";
import { formatAmount, initialProgress, planBundle, runBundleChunks, supplyShares, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { TOTAL_SUPPLY as CURVE_TOTAL_SUPPLY, freshCurve, quoteCurveChunk, type EvmBundleCapacity } from "@/lib/bundle/evmCapacity";
import { bundleBundlerFor, bundlerPullsBase, curveChunkExec, evmCapacityFor, v3ChunkExec } from "@/lib/client/evmBundle";
import { submitPrelaunch } from "@/lib/client/prelaunch";
import { LaunchCostLine } from "@/components/FeePanel";
import { PairAssetLogo, PairingPicker, usePairingReport, usePairingPrice } from "@/components/PairingPicker";
import {
  readUsdCap, usdToRaw, rawToUsd, usdPlain, usdUnitPrice, usdChip, USD_CAP_PRESETS, DEFAULT_USD_CAP,
  priceMovedBps, PRICE_MOVE_STOP_BPS, pairingGroupOf, launchPairOffered, DEPTH_MOVE_BPS, type PairingGroup,
} from "@/lib/pairing";
import { RECEIVER_POWERS_DISCLOSURE } from "@/lib/communityRewards";
import { bundleFeeBpsFor, bundleFeeBpsShown, bundleFeeBpsTotal, bundleFeeRemainder, onchainFeeDisclosure, padLaunchInfo } from "@/lib/client/padFee";
import { elysiumHypeLabel } from "@/lib/elysium/launchLabels";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { APP_SWAP_FEE_BPS, APP_SWAP_FEE_LABEL, appFeeOf } from "@/lib/appFee";
import { EVM_LOCK_DAYS, EVM_LOCK_SECONDS, EVM_LP_MODE, lpAfterLock, lpLineFor, v2LaunchLpMode } from "@/lib/lpPolicy";
import { graduatorLocksForPlatform, v2LauncherLocksForPlatform } from "@/lib/client/padCustody";
import { PlatformSupplyLine } from "@/components/PlatformSupplyLine";
import { EvmLpLine } from "@/components/LpPolicyLine";
import { LearnMore } from "@/components/LearnMore";
import { CT_DEFAULT_CONFIG, CT_ON, ctBundleRecipients, ctDisclosureError, ctDisclosureTrim, ctInsiders, ctUsdcUnits, type CtDisclosure } from "@/lib/communityTreasury";
import { bindTreasury, createPendingTreasury } from "@/lib/client/communityTreasury";
import { ChainsPicker, type ChainsChoice } from "@/components/multichain/ChainsPicker";
import { LzCreateOption, commitLzChoice } from "@/components/multichain/LzCreateOption";
import { hasMarketFee, marketFeeProblem } from "@/lib/multichain/marketFee";
// Multi-chain launch stays off on the public page until it's live on mainnet (owner, 2026-11-01): "Multi-chain: soon".
// NEXT_PUBLIC_MULTICHAIN_LAUNCH=1 turns the picker back on (testing builds).
const MULTICHAIN_LAUNCH_ON = process.env.NEXT_PUBLIC_MULTICHAIN_LAUNCH === "1";
import { visibleInterval } from "@/lib/client/visibleInterval";

// 200-wallet bundles: a fresh EVM burner for the shared BundleWallets editor (stable: module level).
const genEvmBurner = () => {
  const k = generatePrivateKey();
  return { address: privateKeyToAccount(k).address, secret: k };
};
const isEvmAddr = (a: string) => isAddress(a, { strict: false });

// Live pad v3 LaunchBundlers with the two curve-bundle bugs (see legacyBundlerBlock).
const LEGACY_CURVE_BUNDLERS = new Set([
  "0x826dc2574381a8470b429bb75a327e452d7be4bc", // base-mainnet
  "0x2a4d0aa92e7bc3226fd5aaac5d369097256677ee", // bsc-mainnet
  "0x4b8ea933a3ba283d2a3b1fcb2368b961d502a83f", // monad-mainnet
  "0x376accd8d57a5b8eb91c71129efd7487aba7dcaf", // robinhood
]);

const SOCIAL_FIELDS = [
  { key: "website", Icon: Globe, label: "Website", ph: "https://yourproject.xyz" },
  { key: "twitter", Icon: XLogo, label: "X / Twitter", ph: "https://x.com/yourhandle" },
  { key: "telegram", Icon: Telegram, label: "Telegram", ph: "https://t.me/yourgroup" },
  { key: "discord", Icon: Discord, label: "Discord", ph: "https://discord.gg/invite" },
] as const;
type SocialKey = (typeof SOCIAL_FIELDS)[number]["key"];

/** Curve supply for a DLMM launch, in WHOLE tokens. Matches the v3 pad's TOTAL_SUPPLY so a
 *  creator reading "1,000,000,000" on one venue sees the same number on the other. The
 *  contract mints a few wei LESS - deriveCurve rounds liquidity down so the minted supply can
 *  never exceed what was asked for. */
/** Short human amount from a raw bigint. create/page.tsx has no shared formatter; swap's
 *  `pretty` lives in that file, and importing a page from a page is worse than six lines. */
function amt(v: bigint, d: number): string {
  const n = Number(formatUnits(v, d));
  if (n === 0) return "0";
  if (n < 0.01) return "<0.01";
  return n.toLocaleString("en-US", { maximumFractionDigits: n < 1000 ? 2 : 0 });
}

/** Pairing assets named after a company or fund. Listed because they are real contracts with
 *  real pools; flagged because nothing on chain shows an asset behind them and a single key
 *  can pause all of them. Circle's own EURC and cirBTC are deliberately absent from this set. */
const EQUITY_NAMED = new Set(["NVDA", "AAPL", "TSLA", "GME", "AMC", "SPY", "CRCL", "SPCX", "OPENAI", "ANTHROPIC"]);
/** The investigation behind that warning was of ARC's equity-named tokens (one EOA owns all
 *  ten and can pause them). It says nothing about another chain's tokens of the same ticker,
 *  so the warning is shown only where it was established. */
const EQUITY_WARNING_CHAINS = new Set(["arc-mainnet"]);

/** Measured USD price of a pairing asset, from the table the deploy used. Only for the legacy
 *  pads' fixed opening price, where "one whole token" has to be put in dollars to be judged. */
function tablePriceUsd(chainKey: string, address: string): number | null {
  const row = (capTable as { chains: Record<string, Record<string, { priceUsd?: number }>> }).chains[chainKey]?.[address.toLowerCase()];
  return typeof row?.priceUsd === "number" && row.priceUsd > 0 ? row.priceUsd : null;
}
/** Below this, a pool that opens at one whole token of FDV is one a few dollars can mostly buy. */
const LEGACY_MIN_OPEN_FDV_USD = 1_000;

const DLMM_SUPPLY_UNITS = 1_000_000_000n;

/** launchDlmmClient in the shape the other venues return, so submit()'s success path is
 *  shared rather than forked. A DLMM launch is two transactions; the one a creator cares
 *  about - and the one the explorer link should point at - is the LAUNCH, not the config. */
async function launchDlmmAdapted(
  chainKey: string,
  p: Parameters<typeof launchDlmmClient>[1],
): Promise<{ token: `0x${string}`; txHash: `0x${string}`; logoStripped: boolean }> {
  const r = await launchDlmmClient(chainKey, p);
  return { token: r.token, txHash: r.launchTx, logoStripped: false };
}

type Mode = "V3LP" | "CURVE" | "V4HOOK" | "V2PAIR" | "DLMM";
type IconC = (p: { size?: number }) => JSX.Element;

// Four venues, one line each. Two of them exist for the same reason: on v3 the sell tax is
// skimmed by OUR router, so a sell through Uniswap / Universal Router / an aggregator pays
// zero. The v4 hook charges inside the pool. The v2 pair tolerates a fee-on-transfer token,
// so the token itself charges the tax and no router is involved at all - which is why v2 is
// the venue where an unavoidable sell tax works TODAY, while v4 waits on its audit.
// `cost` is the tradeoff line: a creator picking v2 for the tax is giving something up and
// should read what before they pick, not after.
const VENUES: { id: Mode; title: string; Icon: IconC; blurb: string; cost?: string; accent: "acc" | "acc2" }[] = [
  { id: "V3LP", Icon: Bolt, title: "V3 pool", blurb: "Tradeable the moment it lands.", accent: "acc" },
  { id: "CURVE", Icon: Trending, title: "Bonding curve", blurb: "Price climbs per buy, then graduates to a pool.", accent: "acc2" },
  {
    id: "V2PAIR",
    Icon: Lock,
    title: "v2 pair",
    // Says "this pool" rather than "every route" deliberately. A fork test against real
    // mainnet Uniswap proved the tax is armed at ONE pair (setPair is one-shot), so anyone
    // can spin up a rival pair and trade there untaxed. That is inherent to every
    // token-level fee-on-transfer design, and a creator who reads "every route" and then
    // finds an untaxed pool would rightly call it a lie.
    blurb: "Token-level tax on trades through this pool.",
    cost: "You fund both sides. Other pools are untaxed; swaps need fee-on-transfer-compatible routes.",
    accent: "acc2",
  },
  {
    id: "DLMM",
    Icon: Trending,
    title: "DLMM curve",
    // Meteora's shape, on our own contracts. Two things are true at once and both belong on
    // the card: liquidity sits in discrete price BINS, and inside one bin a trade moves the
    // price by exactly nothing. That is the headline. The fee is the other half - it scales
    // with realised volatility, so a quiet market pays the base rate and a violent one pays
    // more, which is what pays LPs for the risk they are actually carrying.
    blurb: "Zero slippage inside a bin, fee that rises with volatility.",
    cost: "Graduation mints every bin in one transaction, so the opening range is capped by the chain's gas limit.",
    accent: "acc2",
  },
  // V4 IS NOT OFFERED. It is audit-frozen (V4_HOOK_FROZEN.md, three open findings,
  // `V4_MAINNET_RELEASED = false`) and, since the chain list narrowed to Arc plus the three
  // with live tokens, NO SERVED CHAIN HAS A V4 LAUNCHER - the only ones ever configured were
  // four testnets that are no longer served. Rendering it as a permanently-disabled card
  // taught a creator nothing except that we ship dead controls. The venue stays fully built
  // behind `hasV4`/`launchV4Client`; put the entry back here when a served chain has one AND
  // the audit closes.
];

// The venue a chain STARTS on. Where the chain has a real v2 graduation venue (a bonding curve
// migrates into a deep v2 PAIR - BNB Chain on PancakeSwap v2, Monad on Uniswap v2), default to
// the curve so the launch lands where the retail liquidity is. On a v3-only chain the instant
// single-sided v3 pool stays the default. Keyed on the venue, not the DEX brand, so it is right
// on Uniswap and PancakeSwap alike. A creator can still pick any available venue.
function preferredMode(cfg: LaunchpadChain): Mode {
  if (hasArcV3(cfg) || hasArcV4(cfg)) return "V3LP";
  if (hasV3(cfg)) return curveGraduatesToV2(cfg) && hasCurve(cfg) ? "CURVE" : "V3LP";
  if (hasV2(cfg)) return "V2PAIR";
  if (hasV4(cfg)) return "V4HOOK";
  return "V3LP";
}


// Hard ceiling for a logo that actually survives to the chain. lib/client/exec.ts strips
// any logo longer than this from the launch metadata (RPC gas-cap guard), so every path
// that sets `logo` has to respect the same number or the creator loses it without warning.
// IMPORTED, never re-declared: a local copy drifted to 4000 against exec.ts's 4200 and
// silently dropped prefilled logos the chain would have accepted.
const LOGO_STRIP_MAX = LOGO_MAX_CHARS;

/** The opening market cap, written in the pairing asset. Presets are counts of the pad's
 *  opening-cap unit (1k / 5k / 25k / 69k units), which is a dollar amount for a stable and a
 *  proportionate amount of anything else - 0.5 / 2.5 / 12.5 / 34.5 WETH with WETH's unit. */
function CapField({ id, value, onChange, presets, q, error, reading, usd }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  presets: bigint[];
  q: { symbol: string; decimals: number };
  error: string;
  reading: ReturnType<typeof readCap>;
  /** The cap is typed in DOLLARS when the pairing asset has a live USD price. `price: null`
   *  while it is being read; `unavailable` when no live price answered (then it is typed in the
   *  asset, and says so). */
  usd: { value: string; onChange: (v: string) => void; price: number | null; status: "loading" | "live" | "unavailable" };
}) {
  if (usd.status !== "unavailable") return <UsdCapField id={id} q={q} error={error} reading={reading} usd={usd} />;
  const current = reading.ok ? reading.raw : null;
  return (
    <>
      <label className="text-[11px] font-medium text-fg" htmlFor={id}>
        Opening market cap · {q.symbol}
      </label>
      <p className="mt-1 text-[11px] leading-relaxed text-warn">
        USD price unavailable for {q.symbol} right now, so this cap is entered in {q.symbol}. It switches back to dollars when a live price answers.
      </p>
      <div className="amount-box mt-2">
        <input
          id={id}
          className="amount-input"
          inputMode="decimal"
          autoComplete="off"
          value={value}
          onChange={(e) => { const v = e.target.value.replace(/,/g, ""); if (/^\d*\.?\d*$/.test(v)) onChange(v); }}
          aria-label={`Opening market cap in ${q.symbol}`}
        />
        <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{q.symbol}</span>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">
        {presets.map((raw) => (
          <button
            key={raw.toString()}
            type="button"
            onClick={() => onChange(formatQuoteAmount(raw, q.decimals).replace(/,/g, ""))}
            aria-pressed={current === raw}
            className={clsx(
              "rounded-lg border px-0 py-1.5 text-[12px] font-semibold transition",
              current === raw ? "border-acc/60 bg-acc/15 text-acc" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-white",
            )}
          >
            {formatCapChip(raw, q)}
          </button>
        ))}
      </div>
      {error ? (
        <p className="mt-2 text-[11px] leading-relaxed text-warn">{error}</p>
      ) : reading.ok ? (
        <p className="mt-2 text-[11px] leading-relaxed text-mut">
          The pool opens at <span className="font-mono text-fg">{formatCap(reading.raw, q)}</span> fully diluted, across all
          1B tokens{reading.rounded ? ", rounded down to the launcher's step" : ""}. Allowed range{" "}
          {formatCap(MIN_OPEN_MCAP * (reading.raw / reading.units), q)} to {formatCap(MAX_OPEN_MCAP * (reading.raw / reading.units), q)}.
          Set it too low and a few dollars buys most of the supply.
        </p>
      ) : null}
    </>
  );
}

/** The opening cap in DOLLARS. What the pad gets is the same count of its units as before -
 *  the dollars are converted at the live price of the pairing asset, shown underneath as
 *  "≈ 2.03 WETH at $2,458.15", and re-read when the launch is signed. */
function UsdCapField({ id, q, error, reading, usd }: {
  id: string;
  q: { symbol: string; decimals: number };
  error: string;
  reading: ReturnType<typeof readCap>;
  usd: { value: string; onChange: (v: string) => void; price: number | null; status: "loading" | "live" | "unavailable" };
}) {
  const typed = Number(usd.value.replace(/,/g, ""));
  return (
    <>
      <label className="text-[11px] font-medium text-fg" htmlFor={id}>
        Opening market cap · USD
      </label>
      <div className="amount-box mt-2">
        <span aria-hidden className="font-mono text-[26px] font-medium leading-none text-mut">$</span>
        <input
          id={id}
          className="amount-input"
          inputMode="decimal"
          autoComplete="off"
          value={usd.value}
          onChange={(e) => { const v = e.target.value.replace(/[,$]/g, ""); if (/^\d*\.?\d*$/.test(v)) usd.onChange(v); }}
          aria-label="Opening market cap in US dollars"
        />
        <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">USD</span>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">
        {USD_CAP_PRESETS.map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => usd.onChange(String(n))}
            aria-pressed={typed === n}
            className={clsx(
              "rounded-lg border px-0 py-1.5 text-[12px] font-semibold transition",
              typed === n ? "border-acc/60 bg-acc/15 text-acc" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-white",
            )}
          >
            {usdChip(n)}
          </button>
        ))}
      </div>
      {usd.status === "loading" || usd.price === null ? (
        <p className="mt-2 text-[11px] leading-relaxed text-mut">Reading the {q.symbol} price…</p>
      ) : error ? (
        <p className="mt-2 text-[11px] leading-relaxed text-warn">{error}</p>
      ) : reading.ok ? (
        <p className="mt-2 text-[11px] leading-relaxed text-mut">
          {isUsdStable(q.symbol) ? (
            <span className="font-mono text-fg">= {formatQuoteAmount(reading.raw, q.decimals)} {q.symbol}</span>
          ) : (
            <><span className="font-mono text-fg">≈ {formatCap(reading.raw, q)}</span> at {usdUnitPrice(usd.price)} per {q.symbol} (re-read when you sign)</>
          )}
          . The pool opens at{" "}
          {usdPlain(rawToUsd(reading.raw, usd.price, q.decimals))} fully diluted, across all 1B tokens
          {reading.rounded ? ", rounded to the launcher's step" : ""}. Allowed range about{" "}
          {usdPlain(rawToUsd(MIN_OPEN_MCAP * (reading.raw / reading.units), usd.price, q.decimals))} to{" "}
          {usdPlain(rawToUsd(MAX_OPEN_MCAP * (reading.raw / reading.units), usd.price, q.decimals))}. Set it too low and a few dollars buys most of the supply.
        </p>
      ) : null}
    </>
  );
}

/** One collapsible advanced setting. The right-hand summary is what makes the disclosure
 *  discoverable: the row states its current value without being opened. */
function AdvRow({ title, summary, icon, open, onToggle, children }: { title: string; summary: string; icon?: React.ReactNode; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  const contentId = useId();
  return (
    <div className={styles.disclosure}>
      <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={contentId} aria-label={`${title} - ${summary}`} className={styles.disclosureButton}>
        <span className="text-sm font-semibold">{title}</span>
        <span className={clsx(styles.disclosureValue, icon && "inline-flex items-center gap-1.5")}>{icon}{summary}</span>
        <span className={clsx("shrink-0 text-mut transition-transform duration-150", open && "rotate-180")}><CaretDown size={12} /></span>
      </button>
      <div id={contentId} hidden={!open} className="pb-4">{open && children}</div>
    </div>
  );
}

const MoveCreate = dynamic(() => import("@/components/move/MoveCreate").then((m) => m.MoveCreate), {
  ssr: false,
  loading: () => <div className="glass p-4 text-sm text-mut">Loading the launch form…</div>,
});

// Heavy, toggle-gated panels are split out of the create page's initial bundle: they only ever
// render once the user opts into a bundle (ArcBundle / BundleWallets) or a V2 holder dividend
// (DividendPicker), so loading their JS lazily keeps first paint and time-to-interactive fast.
const PANEL_LOADING = () => <div className="skeleton h-24 rounded-xl" />;
const DividendPicker = dynamic(() => import("@/components/DividendPicker"), { ssr: false, loading: PANEL_LOADING });
const BundleWallets = dynamic(() => import("@/components/bundle/BundleWallets").then((m) => m.BundleWallets), { ssr: false, loading: PANEL_LOADING });
const ArcBundle = dynamic(() => import("@/components/bundle/ArcBundle").then((m) => m.ArcBundle), { ssr: false, loading: PANEL_LOADING });

// The Network step shows when there is a choice: every chain, or Arc-only with Elysium deployed beside Arc.
const PICK_NETWORK = !ARC_ONLY || LIVE_NETWORKS.filter((n) => n.mainnet).length > 1;
// Section numbers: with no Network step (Arc-only) the rest count from 01.
const stepNo = (n: number) => String(PICK_NETWORK ? n : n - 1).padStart(2, "0");

// (V3/LP exposure to audit A-1 is decided per pad in lib/v3lpExposure.ts: hidden on the old pads, offered on
// Robinhood / BNB Chain once the pad switch makes the fixed pad active and the listing switch lists the chain.)

const PAD_FEE_TO_ABI = [{ type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

export default function Create() {
  const router = useRouter();
  const toast = useToast();
  const { chain, cfg, setChain, pickChain } = useChain();
  // Launches are mainnet only: a testnet carried over from another page switches to the first
  // live mainnet the grid below offers. ARC-ONLY: the only launch network is Arc, so any other
  // active chain (even a mainnet carried over from the bridge/swap) snaps to arc-mainnet.
  useEffect(() => {
    if (ARC_ONLY) {
      if (!isLaunchChain(cfg) && CHAINS.some((c) => c.key === ARC_KEY)) setChain(ARC_KEY);
      return;
    }
    if (cfg.mainnet) return;
    const first = LIVE_NETWORKS.find((n) => n.mainnet && CHAINS.some((c) => c.key === n.key));
    if (first) setChain(first.key);
  }, [cfg.mainnet, chain, setChain]);
  const isMove = cfg.kind === "move"; // Move chains launch through MoveCreate; the EVM form doesn't apply
  const { address, isConnected } = useAccount();
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [logo, setLogo] = useState(""); // creator-uploaded token logo (small data-URI)
  const [logoUrl, setLogoUrl] = useState(""); // the same logo at up to 512 px, hosted (https): what indexers read
  const [logoErr, setLogoErr] = useState("");
  const [mode, setMode] = useState<Mode>(() => preferredMode(cfg));
  // Once a creator picks a venue themselves, the chain-default effect below stops overriding
  // it - switching chains should not silently undo an explicit choice.
  const userPickedMode = useRef(false);
  // Pad v3.2 (2026-10-16): the per-launch ON-CHAIN platform fee and the one-way V3LP switch, read
  // off this chain's pad. `null` until read (and on chains without a core pad).
  const [padFee, setPadFee] = useState<{ key: string; v32: boolean; v3lpOff: boolean; rateBps: number | null; v4: boolean } | null>(null);
  const [sector, setSector] = useState<SectorId>("meme");
  // Multi-chain: the network above is home; these chains get the same token after launch (components/multichain).
  const [chainsChoice, setChainsChoice] = useState<ChainsChoice>({ on: false, extra: [], poolUsd: {} });
  // Circle's CCTP (lib/client/cctpx.ts): also put the new Arc token on OP, Base and Arbitrum. The creator confirms (and
  // pays Circle's setup fee) on the token page right after launch, where the panel opens with these chains picked.
  const [circleChains, setCircleChains] = useState(false);
  useEffect(() => { setChainsChoice({ on: false, extra: [], poolUsd: {} }); }, [chain]);
  const [utilityUrl, setUtilityUrl] = useState("");
  const [pitch, setPitch] = useState(""); // utility "presentation" copy
  const [taxBps, setTaxBps] = useState(0);
  const [quote, setQuote] = useState(""); // "" = canonical base
  const [quoteFilter, setQuoteFilter] = useState(""); // search box for a long pairing list (stocks etc)
  // Live 5% depth for the pairing asset actually chosen. The chips paint from the snapshot in
  // chains.ts so the list is instant; this is the reading the decision should rest on.
  const [quoteCap, setQuoteCap] = useState<{ maxIn: bigint | null; poolFee: number; buyIn: bigint | null; sellBack: bigint | null; oneSided: boolean } | null>(null);
  const [quoteCapBusy, setQuoteCapBusy] = useState(false);
  const [socials, setSocials] = useState<Record<SocialKey, string>>({ website: "", twitter: "", telegram: "", discord: "" });
  const [holdersPct, setHoldersPct] = useState(0); // % of the creator tax → holder dividends
  const [marketingPct, setMarketingPct] = useState(0); // % of the creator tax → marketing wallet
  const [marketing, setMarketing] = useState("");
  // Which ERC-20 holders are paid in. "" = the pairing asset; `blocked` is true while the
  // creator is mid-choice, and the launch button stays disabled until it clears.
  const [dividend, setDividend] = useState<DividendChoice>({ token: "", blocked: false });
  // ── the two v2-only levers, both IMMUTABLE on the token once launched ──
  // Kept in bps (not percent) because that is what the chain takes and what the caps are
  // expressed in - converting at the boundary is one place for a rounding bug to live.
  const [burnBps, setBurnBps] = useState(0); // share of the CREATOR LEVY sent to 0x…dEaD
  const [skimBps, setSkimBps] = useState(0); // V2DividendRouter's cut of a buy's incoming quote
  const [v2Liq, setV2Liq] = useState(""); // v2 opening liquidity, in quote units, creator-funded
  // Arc's experimental launcher has a bounded token-only range, not ARGUS economics.
  // Keep the three numbers compact and Arc-only so the
  // normal create form does not gain controls that mean nothing on other chains.
  const [arcStartCap, setArcStartCap] = useState("5000"); // owner 2026-11-02: $5k default (launcher floor is 1,000)
  const [arcEndCap, setArcEndCap] = useState("69000");
  const [arcOpeningBuy, setArcOpeningBuy] = useState("40");
  // Arc v4 bundle: one opening buy (the sum) in the launch tx, then token.transfer to each wallet.
  const [arcBundleOn, setArcBundleOn] = useState(false);
  const [arcBundleRows, setArcBundleRows] = useState<ArcBundleRow[]>([{ address: "", amount: "" }]);
  const [arcBundlePct, setArcBundlePct] = useState(false);
  const [arcBundleTotalIn, setArcBundleTotalIn] = useState("100");
  const [arcBundleRun, setArcBundleRun] = useState<{ token: Address; legs: ArcBundleLeg[]; status: LegStatus[]; fee: ArcBundleFee | null } | null>(null);
  // NEXT_PUBLIC_ARC_DYN_FEE=1 only (off by default): the combined dynamic-fee launcher's DIRECTIONAL
  // creator tax (a separate buy and sell rate, bps per side, fixed at launch). The platform fee per
  // side is read live from the launcher (arcDynPlat) and only displayed - the creator sets the tax.
  const [arcDynBuyBps, setArcDynBuyBps] = useState(0);
  const [arcDynSellBps, setArcDynSellBps] = useState(0);
  const [arcDynPlat, setArcDynPlat] = useState<{ buy: number; sell: number } | null>(null);
  // NEXT_PUBLIC_ARC_AS=1 only: optional anti-snipe overrides for the AS launcher (blank = the on-chain owner default).
  const [asPremiumPct, setAsPremiumPct] = useState("");
  const [asWindowSecs, setAsWindowSecs] = useState("");
  const [asMinBuy, setAsMinBuy] = useState("");
  // Opt-in COMMUNITY TREASURY (flag NEXT_PUBLIC_ARC_COMMUNITY_TREASURY=1 + factory, atomic AS/Dyn bundle only): part of
  // the bundle goes to a holder-governed CommunityTreasury instead of burner wallets. Created (pending) right before
  // the launch, passed as the first launchAndBundle recipient, bound to the token right after.
  const [ctOn, setCtOn] = useState(false);
  const [ctUsdcIn, setCtUsdcIn] = useState("50");
  const [ctDisc, setCtDisc] = useState<CtDisclosure>({ creatorName: "", creatorRole: "", bundleNote: "", uri: "" });
  const ctPending = useRef<{ creator: string; treasury: Address } | null>(null);
  const arcBundle = useMemo(() => {
    if (!arcBundleOn) return null;
    try {
      const ct = CT_ON && ctOn;
      // With a treasury, burner rows are optional (a treasury-only bundle leaves the one empty row blank).
      const noRows = ct && arcBundleRows.length === 1 && !arcBundleRows[0].address.trim();
      const legs = noRows ? [] : arcBundleUsdc(arcBundleRows, arcBundlePct, arcBundleTotalIn);
      const ctUsdc = ct ? ctUsdcUnits(ctUsdcIn) : 0n;
      if (ct && ctUsdc === 0n) return { legs, sum: null, ctUsdc, error: "The treasury share must be above zero." };
      const ctErr = ct ? ctDisclosureError(ctDisc) : null;
      if (ctErr) return { legs, sum: null, ctUsdc, error: ctErr };
      const sum = arcBundleTotal(legs) + ctUsdc;
      return sum > 0n ? { legs, sum, ctUsdc, error: null } : { legs, sum, ctUsdc, error: "The bundle total is zero." };
    } catch (e: any) { return { legs: [], sum: null, ctUsdc: 0n, error: String(e?.message ?? e) }; }
  }, [arcBundleOn, arcBundleRows, arcBundlePct, arcBundleTotalIn, ctOn, ctUsdcIn, ctDisc]);
  const arcBuyIn = arcBundle?.sum ? formatUnits(arcBundle.sum, 6) : arcOpeningBuy;
  // Bundle fee shown live (the owner's launch-bundle rate, 3% default, minus the fee router's in-tx rate); re-quoted at launch.
  const [arcBundleInTxBps, setArcBundleInTxBps] = useState<number | null>(null);
  useEffect(() => {
    if (!arcBundleOn || !hasArcV4(getChain(chain))) return;
    let live = true;
    quoteArcBundleFee(chain, 0n).then((q) => { if (live) setArcBundleInTxBps(q.inTxBps); }).catch(() => { if (live) setArcBundleInTxBps(null); });
    return () => { live = false; };
  }, [arcBundleOn, chain]);
  const arcBundleFeeShown = arcBundle?.sum && arcBundleInTxBps !== null ? arcBundleFee(arcBundle.sum, arcBundleInTxBps) : null;
  const runArcBundle = async (token: Address, legs: ArcBundleLeg[], status: LegStatus[], fee: ArcBundleFee | null) => {
    setArcBundleRun({ token, legs, status, fee });
    const st = await sendArcBundle(token, legs, status, (s) => setArcBundleRun({ token, legs, status: s, fee }), fee)
      .catch((e: any) => { toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "transfer failed" }); return status.map((x) => (x === "sent" ? x : "failed" as LegStatus)); });
    setArcBundleRun({ token, legs, status: st, fee });
    return st.every((x) => x === "sent");
  };
  // Advanced → Keep supply aside (Arc launcher). The passkey stays in memory only, to fetch the
  // permit right before signing; the allocations themselves are always disclosed.
  const [allocDrafts, setAllocDrafts] = useState<ArcAllocationDraft[]>([]);
  const [allocUnlocked, setAllocUnlocked] = useState(false);
  const allocPasskey = useRef("");
  // The creator's own opening buy on a V3LP launch, made IN THE SAME TRANSACTION as the
  // launch. Empty/0 launches without buying. Only offered where the deployed pad actually
  // has `launchAndBuyV3` - pad v1 is still live on Arc and does not.
  const [devBuy, setDevBuy] = useState("");
  const [atomicV3, setAtomicV3] = useState(false);
  // Whether the probe above has answered for THIS chain. Until it has, the page cannot know
  // which pad it is launching on - the legacy one opens at a fixed price, the current one at
  // the creator's cap - so the V3 launch waits rather than guessing.
  const [atomicV3Probed, setAtomicV3Probed] = useState(false);
  // Which pairing assets the venue's own contract accepts, read live (quoteEligibility.ts).
  const [eligible, setEligible] = useState<{ key: string; allowed: Set<string> } | { key: string; error: string } | null>(null);
  // The pad's own opening-cap unit for the chosen pairing asset.
  const [padUnit, setPadUnit] = useState<{ key: string; unit: bigint } | null>(null);
  // Is this chain's V2Launcher the version this build launches through? null = not read.
  const [v2Compat, setV2Compat] = useState<{ key: string; ok: boolean; mismatch?: string } | null>(null);
  const [quoteBal, setQuoteBal] = useState<{ key: string; token: bigint; native: bigint | null } | null>(null);
  // Opening fully-diluted market cap, in WHOLE quote units. This is the number that used to
  // be hardcoded at ~1, which opened real launches at a $2 cap where a single dollar bought
  // 45% of the supply. 5,000 is roughly where pump.fun opens.
  const [openMcap, setOpenMcap] = useState("");
  // The same cap in US DOLLARS - what the creator types whenever the pairing asset has a live
  // USD price. Dollars mean the same money against every asset, so switching asset keeps it.
  const [openMcapUsd, setOpenMcapUsd] = useState(DEFAULT_USD_CAP);
  // The (chain, asset, unit) the input was last defaulted for. A cap is written in the pairing
  // asset, so "5000" means $5,000 against USDC and $13.4M against WETH: switching the asset
  // has to reset the number, and nothing else may.
  const capDefaultedFor = useRef("");
  // Graduation multiple for a DLMM launch: the curve runs from the opening price to this
  // many times it, then migrates into the bin pool. 10x by default.
  const [dlmmMultiple, setDlmmMultiple] = useState(10);
  // Minutes during which only allowlisted wallets may BUY. Selling is never gated.
  const [allowMins, setAllowMins] = useState("0");
  const [alText, setAlText] = useState("");
  const al = useMemo(() => parseAllowlist(alText), [alText]);
  // The launcher's own minimum for this pair, read live. Kept as the RAW bigint alongside the
  // display string: comparing formatted decimal strings as floats can land an exactly-minimum
  // amount a hair under and block a launch that the contract would have accepted.
  const [v2Min, setV2Min] = useState<{ text: string; raw: bigint; dec: number } | null>(null);
  // Tri-state ON PURPOSE. The v2 launcher keeps its own allowlist of pairing assets, and
  // "we read it and this asset is not on it" must block, while "the read did not come back"
  // must not - an RPC hiccup should never stop a launch the chain would have accepted.
  // null = unknown / not asked.
  const [v2QuoteOk, setV2QuoteOk] = useState<boolean | null>(null);
  const pro = useContext(ProStudio); // Pro launch: every setting starts open
  const [open, setOpen] = useState<Record<string, boolean>>((): Record<string, boolean> => pro ? { bundle: true, burn: true, gate: true, quote: true, skim: true, snipe: true, split: true, supplyAside: true } : {}); // which advanced rows are expanded
  const [advOpen, setAdvOpen] = useState(pro); // the one Advanced disclosure (collapsed by default; open on Pro launch)
  const [launchTaxBps, setLaunchTaxBps] = useState(0); // 0 = off
  const [launchMin, setLaunchMin] = useState(10); // window in minutes
  const [busy, setBusy] = useState(false);
  const [arcRecovery, setArcRecovery] = useState("");
  const { review: reviewArcTransaction, cancel: cancelArcReview, dialog: arcTransactionDialog } = useArcV3WalletReview();
  const arcInFlight = useRef(false);
  const arcDraftGeneration = useRef(0);
  const arcFormMounted = useRef(false);
  const arcOperation = useRef<AbortController | null>(null);
  const [step, setStep] = useState(""); // progress text for the multi-tx gated path
  const [prelaunchId, setPrelaunchId] = useState(""); // set when arriving from an Upcoming prelaunch
  // ── optional PAID multi-wallet opening bundle (CURVE-only, where a LaunchBundler exists) ──
  const [bundleOn, setBundleOn] = useState(false);
  useAppFeeBps(); // re-render when the live app + bundle fees arrive (/api/fee-model?app=1)
  // Up to 200 wallets (lib/bundle/plan.ts): burners generated in this tab (keys downloadable) or
  // pasted / CSV addresses, edited in the shared BundleWallets component.
  const [bundleList, setBundleList] = useState<BundleWallet[]>([]);
  const [bundleProgress, setBundleProgress] = useState<ChunkProgress[] | null>(null);
  const [bundleCap, setBundleCap] = useState<EvmBundleCapacity | null>(null);
  const [savedKeys, setSavedKeys] = useState(false); // creator confirmed they downloaded the keys
  // Bundle a CURVE launch, or a V3LP launch paired against the BASE (the native-wrap path the
  // bundler's V3LP entrypoint requires - a stock/stable-quoted v3 launch can't bundle here).
  // Arc (USDC base = the gas token, no wrapper): the bundler PULLS the base (bundleBuyV3LPFrom) after
  // the pad v3 launch; not behind the separate Arc v3 launcher, whose router this bundler is not wired to.
  const erc20Bundle = bundlerPullsBase(cfg) && !!bundleBundlerFor(cfg) && !hasArcV3(cfg) && !hasArcV4(cfg);
  const canBundle = (mode === "CURVE" || (mode === "V3LP" && !quote)) && (!!bundlerFor(cfg) || erc20Bundle);
  const bundleDecimals = cfg.baseDecimals ?? 18;
  const burners = useMemo(() => bundleList.map((w) => ({ address: w.address, key: w.secret ?? "" })), [bundleList]);
  const bundleWallets = bundleList.length;
  // This chain's measured capacity (legs in the launch tx, legs per follow-up), from the deployed
  // pad (launchAndBuy) and bundler (floored entry points) - lib/bundle/evmCapacity.ts.
  useEffect(() => {
    if (!bundleOn || !canBundle) { setBundleCap(null); return; }
    let live = true;
    evmCapacityFor(chain, mode === "CURVE" ? "curve" : "v3lp", { account: address as Address | undefined })
      .then((c) => { if (live) setBundleCap(c); })
      .catch(() => { if (live) setBundleCap(null); });
    return () => { live = false; };
  }, [bundleOn, canBundle, chain, mode, address]);
  // ---- optional allowlist window (CURVE only) ----
  // A launch that lets ONLY the wallets you upload buy first. It runs through the audited
  // PresaleVault: allowlisted wallets deposit during a short window, then the token
  // launches and their pooled buy fills at ONE average price before the public can trade.
  const [gated, setGated] = useState(false);
  const [gateMin, setGateMin] = useState(30); // allowlist window, minutes
  const [gateReservedPct, setGateReservedPct] = useState(10); // % of supply for the allowlist
  const [gateCap, setGateCap] = useState(""); // per-wallet cap ("" = none)
  const [gateVestMin, setGateVestMin] = useState(0); // contributor unlock ramp (anti-dump), minutes; 0 = instant
  const [gateMaxBuyPct, setGateMaxBuyPct] = useState(0); // post-launch per-tx public buy cap, % of supply; 0 = off
  const [wlText, setWlText] = useState("");
  const [uploaded, setUploaded] = useState<Set<string>>(new Set()); // wallets already on-chain (a retry skips these)
  const [gatedDeadline, setGatedDeadline] = useState(0); // fixed once, so a retry can't drift
  const [gatedPresaleId, setGatedPresaleId] = useState(""); // reuse on retry, no orphan presales

  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));

  // Reset only optional fee configuration. Never touch a bundle's generated keys or
  // a partially uploaded presale; those cannot be recreated by resetting a draft.
  const hasFeeExtras = holdersPct > 0 || marketingPct > 0 || !!marketing || !!dividend.token || dividend.blocked || burnBps > 0 || skimBps > 0 || launchTaxBps > 0 || launchMin !== 10;
  function resetFeeExtras() {
    if (busy || gatedPresaleId || !hasFeeExtras) return;
    setHoldersPct(0);
    setMarketingPct(0);
    setMarketing("");
    setDividend({ token: "", blocked: false });
    setBurnBps(0);
    setSkimBps(0);
    setLaunchTaxBps(0);
    setLaunchMin(10);
    toast({ kind: "ok", text: "Fee extras reset. Base tax, liquidity and wallet settings are unchanged." });
  }

  // Prefill from an Upcoming prelaunch ("Launch now") - the detail page stashed the
  // marketing metadata in localStorage; hydrate the form + remember the id so we can
  // link the deployed token back to the prelaunch after launch.
  useEffect(() => {
    try {
      const raw = localStorage.getItem("0xvault.prefill");
      if (!raw) return;
      localStorage.removeItem("0xvault.prefill");
      const d = JSON.parse(raw);
      if (d.prelaunchId) setPrelaunchId(String(d.prelaunchId));
      // Slice to each field's OWN input cap (maxLength only blocks typed keys, not a
      // programmatic set-state), so a long prelaunch name can't reach the chain over-length.
      if (d.name) setName(String(d.name).slice(0, 32));
      if (d.symbol) setSymbol(String(d.symbol).toUpperCase().slice(0, 10));
      // SANITIZE the prefill logo client-side (defense-in-depth): only accept a base64
      // raster image data-URI - never svg+xml / javascript: / text/html, which could ride
      // in via a tampered localStorage value and reach the <img src> preview.
      // Size it against LOGO_STRIP_MAX, not a looser ceiling: anything above that is
      // deleted from the metadata at launch (lib/client/exec.ts gas guard), so accepting
      // it here would show the creator a logo that silently vanishes on-chain. Drop
      // rather than truncate - a sliced base64 payload is a corrupt image, not a smaller one.
      const preLogo = d.logo ? String(d.logo).trim() : "";
      if (preLogo && preLogo.length <= LOGO_STRIP_MAX && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(preLogo)) {
        setLogo(preLogo);
      }
      if (d.description) setDescription(String(d.description).slice(0, 160));
      if (d.pitch) setPitch(String(d.pitch).slice(0, 1500));
      if (d.sector) setSector(d.sector);
      if (d.socials) setSocials((s) => ({ ...s, ...d.socials }));
    } catch {
      /* ignore malformed prefill */
    }
  }, []);

  const walletChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const wrongChain = isConnected && walletChainId !== cfg.chainId; // wallet on a different network than the picker
  // The unconnected path deploys from a SHARED SERVER key, which makes the platform the
  // creator: the user can never own the token, claim its tax stream, or unlock its LP.
  // That is only tolerable on a local dev node, so anywhere else a wallet is mandatory.
  const needsWallet = requiresConnectedWallet(cfg);
  const walletBlocks = needsWallet && !isConnected;
  // HyperEVM: a launch only fits a big block, and only for a wallet that turned them on
  // (lib/client/bigBlocks.ts). Read the connected wallet's flag before the form is filled, and
  // again every 15 s so turning it on elsewhere clears the block here. A failed refresh keeps the
  // last definite answer; the launch itself asks again right before anything is sent.
  const bigBlocksChain = needsBigBlocks(cfg.chainId) && isDeployed(cfg);
  const [bigBlocks, setBigBlocks] = useState<"checking" | "on" | "off" | "unread">("checking");
  useEffect(() => {
    if (!bigBlocksChain || !address) return;
    let live = true;
    setBigBlocks("checking");
    const client = getPublicClient(wagmiConfig, { chainId: cfg.chainId });
    const read = async () => {
      try {
        if (!client) throw new Error("no RPC");
        const on = await readUsingBigBlocks(client as unknown as JsonRpcRequester, address);
        if (live) setBigBlocks(on ? "on" : "off");
      } catch {
        if (live) setBigBlocks((was) => (was === "on" || was === "off" ? was : "unread"));
      }
    };
    void read();
    const timer = visibleInterval(read, 15_000);
    return () => { live = false; clearInterval(timer); };
  }, [bigBlocksChain, address, cfg.chainId]);
  // Memoized: `quotes` below and the depth effects that depend on it must keep one identity per chain/mode. A fresh array
  // every render re-ran those effects every render, and each one sets state, so picking any NON-base pair (USDC on
  // Elysium, 2026-11-05 fork run) spun the page in a render loop that froze the tab.
  const listedQuotes = useMemo(() => (mode === "V2PAIR" ? v2QuotesFor(cfg) : quotesFor(cfg)).filter((q) => launchPairOffered(chain, q.symbol)), [mode, cfg, chain]);
  // WHAT THE VENUE'S CONTRACT ACTUALLY TAKES. The chain list is every asset worth pairing
  // against; the v3 pad and the DLMM factory each keep their own allow-list, and they had
  // drifted far apart (Arc's pad took 1 of 14). V3: filter once the read is in - the launch
  // guard re-checks before signing, so a stale list costs a refusal, never funds. DLMM: show
  // only the base until the factory has answered, because the first DLMM launchpad let a curve
  // sell out against an asset it could never graduate into.
  const eligKey = `${chain}:${mode === "DLMM" ? "dlmm" : "v3"}`;
  const elig = eligible && eligible.key === eligKey ? eligible : null;
  const quotes = useMemo(() => {
    if (mode === "V3LP" && elig && "allowed" in elig) return listedQuotes.filter((q) => elig.allowed.has(q.address.toLowerCase()));
    if (mode === "DLMM") {
      if (elig && "allowed" in elig) return listedQuotes.filter((q) => elig.allowed.has(q.address.toLowerCase()));
      return listedQuotes.slice(0, 1);
    }
    return listedQuotes;
  }, [mode, elig, listedQuotes]);
  const hiddenQuotes = listedQuotes.length - quotes.length;
  const isUtility = sectorCategory(sector) === "utility";
  // ArcV4Launcher (Uniswap v4, on-chain platform fee) supersedes the v3
  // prototype: every Arc gate below covers both, and `arcV4` picks the v4 form and launch.
  const arcV4 = hasArcV4(cfg);
  // NEXT_PUBLIC_ARC_TAX_SPLIT=1 only (off by default): the Arc creator tax split (ArcV4LauncherSplit).
  const arcSplit = ARC_TAX_SPLIT_ON && arcV4;
  // NEXT_PUBLIC_ARC_DYN_FEE=1 only (off by default): the combined dynamic-fee launcher. When on, the
  // Arc v4 launch routes through arcV4DynLaunch with a directional buy/sell creator tax, and the
  // holders/creator/marketing split still applies (the dyn launcher keeps the split vault).
  const arcDyn = ARC_DYN_FEE_ON && arcV4 && mode === "V3LP";
  // The anti-snipe launcher takes the new launches (NEXT_PUBLIC_ARC_AS=1, on top of NEXT_PUBLIC_ARC_DYN_FEE=1: it is a
  // directional-fee launcher with the same create form); its overrides are parsed + checked here.
  const arcAs = ARC_AS_ON && arcDyn;
  // The treasury needs the atomic launchAndBundle (AS / Dyn): off anywhere else so no other path buys its share.
  useEffect(() => { if (!arcDyn && ctOn) setCtOn(false); }, [arcDyn, ctOn]);
  const { asInput, asError } = useMemo((): { asInput: ArcAntiSnipeInput | undefined; asError: string | null } => {
    if (!arcAs) return { asInput: undefined, asError: null };
    const pctS = asPremiumPct.trim(), winS = asWindowSecs.trim(), minS = asMinBuy.trim();
    if (pctS && !/^\d{1,2}(?:\.\d{0,2})?$/.test(pctS)) return { asInput: undefined, asError: "Opening premium must be a percent, 0-50." };
    if (winS && !/^\d{1,6}$/.test(winS)) return { asInput: undefined, asError: "Opening window must be whole seconds." };
    let minRaw = 0n;
    try { minRaw = minS ? parseUnits(minS, 6) : 0n; } catch { return { asInput: undefined, asError: "Minimum opening buy must be a USDC amount (6 dp)." }; }
    const input: ArcAntiSnipeInput = {
      openingPremiumBps: pctS ? Math.round(Number(pctS) * 100) : 0,
      openingWindowSecs: winS ? Number(winS) : 0,
      minOpeningBuyUsdc: minRaw,
    };
    return { asInput: input, asError: arcAntiSnipeError(input) };
  }, [arcAs, asPremiumPct, asWindowSecs, asMinBuy]);
  // "Is there a creator tax" and "show the split controls", side-agnostic. With both flags off these
  // collapse to the existing taxBps / arcSplit behaviour, so nothing changes.
  const arcCreatorTaxOn = arcDynBuyBps > 0 || arcDynSellBps > 0;
  const taxOn = arcDyn ? arcCreatorTaxOn : taxBps > 0;
  const arcSplitUi = arcSplit || arcDyn;
  // Directional fee validation (platform default + creator tax <= 10% per side), null = OK.
  const arcDynFeeErr = arcDyn
    ? arcDirectionalFeesError({ creatorBuyBps: arcDynBuyBps, creatorSellBps: arcDynSellBps }, arcDynPlat?.buy ?? 0, arcDynPlat?.sell ?? 0)
    : null;
  // Total (platform + creator) fee per side the dyn token will carry, for disclosure.
  const arcDynTotal = arcDynPlat ? { buy: arcDynPlat.buy + arcDynBuyBps, sell: arcDynPlat.sell + arcDynSellBps } : null;
  const arcV3Ok = hasArcV3(cfg) || arcV4;
  // Arc mainnet launches ONLY through ArcV4Launcher; paused until it is configured (lib/chains.ts).
  const arcGate = arcLaunchGate(cfg);
  // ArcV3Launcher deliberately keeps the 2% token-tax ceiling for every category.
  const cap = arcV3Ok ? 200 : isUtility ? 600 : 200;
  const allowlistWindow = (() => {
    const n = Math.round(Number(allowMins.trim()) * 60);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 3600) : 0;
  })();
  // The v4 venue only exists where V4Launcher is deployed. No address on this chain =>
  // the option is shown disabled rather than dead-ending a creator mid-flow.
  const v4Ok = hasV4(cfg);
  const genericV3Ok = hasV3(cfg);
  const v3Ok = genericV3Ok || arcV3Ok;
  // A v3.2 pad refuses V3LP on-chain: a v3 pool cannot charge the platform fee on a sell.
  // ...unless its router is a Uniswap-v4 venue, which opens the direct launch in a v4 pool WITH the fee hook.
  const padV4 = !arcV3Ok && !!padFee && padFee.key === chain && padFee.v4;
  const v3lpOff = !arcV3Ok && !!padFee && padFee.key === chain && padFee.v3lpOff && !padFee.v4;
  // The curve additionally needs an 18-dp base - see hasCurve / Launchpad.BASE_IS_18. On a
  // stablecoin-gas chain (Arc pairs against 6-dp USDC) the pad is V3LP-only and would revert
  // Base18() on a curve launch, so the option must not be offered there.
  const curveOk = hasCurve(cfg);
  // WHO CAN WITHDRAW THE LP AFTER THE 90 DAYS, for a launch opened now on this chain's pad: the
  // platform only where the pad registers platform custody (lib/lpPolicy.ts lpAfterLock), the
  // creator on every pad live today. Platform custody needs BOTH a graduator that calls
  // `registerPlatform` (bytecode probe, once per chain) and the pad's v3.2 switch (`v3lpOff`).
  const v2Graduation = curveGraduatesToV2(cfg);
  const [padCustody, setPadCustody] = useState<{ key: string; v: boolean | null } | null>(null);
  useEffect(() => {
    if (cfg.kind === "move" || !v2Graduation) return;
    let dead = false;
    graduatorLocksForPlatform(cfg).then((v) => { if (!dead) setPadCustody({ key: cfg.key, v }); });
    return () => { dead = true; };
  }, [cfg, v2Graduation]);
  // The direct v2 venue: lpMode 3 (platform after 90 days) only on a V2Launcher that supports it.
  const [v2LauncherPlatform, setV2LauncherPlatform] = useState<{ key: string; v: boolean | null } | null>(null);
  useEffect(() => {
    if (cfg.kind === "move" || !cfg.contracts.v2Launcher) return;
    let dead = false;
    v2LauncherLocksForPlatform(cfg).then((v) => { if (!dead) setV2LauncherPlatform({ key: cfg.key, v }); });
    return () => { dead = true; };
  }, [cfg]);
  const lpAfter = lpAfterLock({
    mode, v2Graduation, arcV4,
    v2LauncherPlatform: v2LauncherPlatform?.key === cfg.key ? v2LauncherPlatform.v : null,
    padPlatformCustody: padCustody?.key === cfg.key && padCustody.v !== null
      ? padCustody.v && !!padFee && padFee.key === chain && padFee.v3lpOff
      : null,
  });
  const curveWhy = curveUnavailableReason(cfg);
  const v4Ready = v4Readiness(cfg);
  const v4Why = v4UnavailableReason(cfg);
  // Same rule for v2, with one extra honesty: the reason differs. A chain can lack the venue
  // because we have not deployed there, or because the chain has no Uniswap v2 at all (Plasma
  // is the live example), and those are not the same promise to a creator.
  // DLMM is all-or-nothing by construction: hasDlmm demands factory, router, quoter AND
  // launchpad, because a factory without a router mints pools nobody can trade and the
  // failure would land on the first buyer rather than here.
  const dlmmOk = hasDlmm(cfg);
  const dlmmWhy = dlmmUnavailableReason(cfg);
  const dlmm = dlmmFor(cfg);
  const v2Stale = !!(v2Compat && v2Compat.key === chain && !v2Compat.ok);
  const v2Ok = hasV2(cfg) && !v2Stale;
  const v2Ready = v2Readiness(cfg);
  const v2Why = v2Stale
    ? `The v2 launcher on ${cfg.label} is an older version this app no longer launches through (${v2Compat?.mismatch}). New v2 launches reopen once the current version is deployed.`
    : v2UnavailableReason(cfg);
  // The allowlist runs through PresaleVault; a chain without one (arc, an undeployed target)
  // must hide the control rather than let a creator fill it out and dead-end at submit.
  const presaleOk = !!(cfg.contracts.presaleVault && cfg.contracts.presaleVault.trim());
  // BOTH halves have to be true or the choice cannot reach the chain: the converter has to
  // exist here, and the launcher's LaunchParams has to carry the field. Gating on only the
  // first would offer a control whose value exec.ts then refuses to sign.
  const divOk = hasCustomDividends(cfg) && V2_CARRIES_DIVIDEND_TOKEN;
  // The buy-side skim is only ever collected by V2DividendRouter, and the rate is baked into
  // the token for ever. So the control is offered only where that router is deployed -
  // otherwise a creator would ship an immutable dividend that nothing on the chain collects.
  const skimOk = hasV2DividendRouter(cfg);
  const skimWhy = v2SkimUnavailableReason(cfg);
  const dexName = v2DexName(cfg);
  const v3Name = v3DexLabel(cfg);
  // Until the creator picks a venue themselves, follow the chain's default (preferredMode): a
  // chain with a working curve graduator (BNB Chain, Base) opens on the bonding curve, one
  // without it on the instant v3 pool.
  useEffect(() => {
    if (!userPickedMode.current) setMode(preferredMode(cfg));
  }, [cfg]);
  useEffect(() => {
    let dead = false;
    const pad = cfg.contracts.launchpad?.trim();
    if (!pad || hasArcV3(cfg) || hasArcV4(cfg)) { setPadFee(null); return; }
    padLaunchInfo(cfg.chainId, getAddress(pad))
      .then((r) => { if (!dead) setPadFee({ key: chain, ...r }); })
      .catch(() => { if (!dead) setPadFee(null); });
    return () => { dead = true; };
  }, [chain, cfg]);
  useEffect(() => {
    if (v3lpOff) setMode((m) => (m === "V3LP" ? (curveOk ? "CURVE" : m) : m));
  }, [v3lpOff, curveOk]);
  // Venue cards, chain-aware: the v2 pair and a graduating curve name the chain's REAL dex, so
  // a BSC creator reads "PancakeSwap", not a bare "v2 pair" or a pool that looks like Uniswap.
  const venues = useMemo(
    () =>
      VENUES.map((v) =>
        v.id === "V3LP"
          ? padV4 || arcV4
            ? { ...v, title: "Uniswap v4 pool", blurb: "Tradeable the moment it lands; the pool's fee hook charges every trade." }
            : { ...v, title: `${v3Name} pool` }
          : v.id === "V2PAIR"
          ? { ...v, title: `${v2DexLabel(cfg)} pair` }
          : v.id === "V4HOOK"
            ? { ...v, title: `${v4Ready.label} tax hook` }
          : v.id === "CURVE" && curveGraduatesToV2(cfg)
            ? { ...v, blurb: `Price climbs per buy, then graduates to a ${dexName} pool.` }
            : v,
      ),
    [cfg, dexName, v3Name, v4Ready.label, padV4, arcV4],
  );
  // A market type this network cannot launch right now (not deployed, paused, or switched off).
  const venueOff = (id: string) =>
    arcGate === "paused" || (arcGate === "v4" && id !== "V3LP")
    || (id === "V3LP" && (!v3Ok || v3lpOff || v3lpBlocked(cfg))) || (id === "CURVE" && !curveOk) || (id === "V4HOOK" && !v4Ok)
    || (id === "V2PAIR" && !v2Ok) || (id === "DLMM" && !dlmmOk);
  const liveVenues = venues.filter((m) => !venueOff(m.id));
  // A hidden market type can't stay selected: fall back to the first one this network offers.
  const liveIds = liveVenues.map((m) => m.id).join(",");
  useEffect(() => {
    const ids = liveIds ? liveIds.split(",") : [];
    if (ids.length && !ids.includes(mode)) setMode(ids[0] as Mode);
  }, [liveIds, mode]);
  // Switching to a chain without v4 / v2 must not leave a launch pointed at a venue that
  // cannot complete there.
  useEffect(() => {
    if (!v4Ok) setMode((m) => (m === "V4HOOK" ? "V3LP" : m));
  }, [v4Ok]);
  useEffect(() => {
    if (!v2Ok) setMode((m) => (m === "V2PAIR" ? "V3LP" : m));
  }, [v2Ok]);
  useEffect(() => {
    if (!dlmmOk) setMode((m) => (m === "DLMM" ? "V3LP" : m));
  }, [dlmmOk]);
  useEffect(() => {
    if (!v3Ok) {
      setMode((m) => (m === "V3LP" || m === "CURVE" ? (v2Ok ? "V2PAIR" : v4Ok ? "V4HOOK" : m) : m));
    } else if (!curveOk) {
      setMode((m) => (m === "CURVE" ? "V3LP" : m));
    }
  }, [curveOk, v2Ok, v3Ok, v4Ok]);
  // Arc's launcher has no RewardsVault split; every creator-tax unit goes to the creator.
  // Clear form state carried from another chain so the preview cannot promise an ignored split.
  useEffect(() => {
    let dead = false;
    setAtomicV3(false);
    setAtomicV3Probed(false);
    padSupportsAtomicV3(chain)
      .then((ok) => { if (!dead) setAtomicV3(ok); })
      .catch(() => {})
      .finally(() => { if (!dead) setAtomicV3Probed(true); });
    if (hasV2(getChain(chain))) {
      v2LauncherCompatible(chain)
        .then((r) => { if (!dead && r) setV2Compat({ key: chain, ok: r.ok, mismatch: r.mismatch }); })
        .catch(() => {});
    }
    return () => { dead = true; };
  }, [chain]);

  useEffect(() => {
    if (!arcV3Ok) return;
    setHoldersPct(0);
    setMarketingPct(0);
    setMarketing("");
    setDividend({ token: "", blocked: false });
  }, [arcV3Ok]);
  // The allowlist control hides on a chain with no PresaleVault; clear a carried-over `gated`
  // so a chain switch can't leave submit() routing into a presale that isn't there.
  useEffect(() => {
    if (!presaleOk) setGated(false);
  }, [presaleOk]);
  // A chain switch can take the router away underneath a chosen skim. Clear it rather than
  // carry it into a launch exec.ts would refuse (or, worse, one the chain would accept and
  // nothing would collect).
  useEffect(() => {
    if (!skimOk) setSkimBps(0);
  }, [skimOk]);
  // marketing wallet: optional, but if set (with a fee split) it must be a valid address -
  // otherwise the server path silently drops it to the zero address (fees → burn).
  const marketingBad = marketingPct > 0 && marketing.trim() !== "" && !isAddress(marketing.trim());
  // curve is base-only; a chosen quote applies to the pool venues (v3 and v4)
  // Arc's live v4 launchers pair every launch with USDC (their LaunchParams carry no quote): the other pairs show,
  // greyed, until the pair launcher is live, so nobody signs a USDC launch believing it is paired with a Uni stock.
  // NEXT_PUBLIC_ARC_PAIR_LAUNCHER set: the Uni stock pairs open (through ArcV4LauncherPair); any other non-USDC
  // asset stays greyed on Arc.
  // The owner may register the pair launcher from /owner (no rebuild): the registry read sets it, this re-renders.
  const [, setPairSeen] = useState("");
  useEffect(() => { void getArcContracts().then((c) => setPairSeen(c.pairLauncher)); }, []);
  const arcPairOn = arcGate === "v4" && !!arcPairLauncherFor(cfg);
  const arcUsdcOnly = arcGate === "v4" && !arcPairOn;
  const arcPairable = (a: string) => !!mirrorByAddress(a);
  const activeQuote = mode !== "CURVE" && !arcUsdcOnly && quote && (!arcPairOn || arcPairable(quote)) ? quote : "";
  // A non-USDC Arc launch: routed through the pair launcher (opening buy in the Uni stock).
  const arcPairQuote = arcPairOn && mode === "V3LP" && activeQuote ? activeQuote : "";
  // Uni stock pair tokens pay no holder dividends (plain ERC-20), so the holders share is off while a stock is picked.
  useEffect(() => { if (arcPairQuote) setHoldersPct(0); }, [arcPairQuote]);
  const arcPairSym = arcPairQuote ? (mirrorByAddress(arcPairQuote)?.mirrorSymbol ?? "the pair") : "";

  // Read the venue's allow-list for this chain (see `quotes` above).
  useEffect(() => {
    const venueV3 = mode === "V3LP" && v3Ok && !arcV3Ok;
    const venueDlmm = mode === "DLMM" && dlmmOk;
    if (!venueV3 && !venueDlmm) return;
    let dead = false;
    const key = eligKey;
    (venueDlmm ? dlmmAllowedQuotes(chain) : v3AllowedQuotes(chain))
      .then((r) => { if (!dead) setEligible({ key, allowed: r.allowed }); })
      .catch((e) => { if (!dead) setEligible({ key, error: e instanceof Error ? e.message : "The allow-list could not be read." }); });
    return () => { dead = true; };
  }, [chain, mode, v3Ok, arcV3Ok, dlmmOk, eligKey]);

  // ── THE OPENING CAP AND THE OPENING BUY, BOTH IN THE PAIRING ASSET ─────────────────────
  // The pad pulls the opening buy in `L.quote` and prices the pool in units of it. Both were
  // parsed in the BASE's decimals and labelled in the base's symbol, which only happened to be
  // right on Arc because Arc's pad allows nothing but its base. Against an 18-dp asset on a 6-dp
  // base, "1" became 1e-12 of it: a silent dust buy, and the anti-front-run buy gone.
  const capQuote = quotes.find((q) => q.address.toLowerCase() === (activeQuote || quotes[0].address).toLowerCase()) ?? quotes[0];
  const capKey = `${chain}:${capQuote.address.toLowerCase()}`;
  useEffect(() => {
    if (!(mode === "V3LP" && atomicV3)) return;
    let dead = false;
    padCapUnitOf(chain, capQuote.address, capQuote.decimals)
      .then((u) => { if (!dead && u && u > 0n) setPadUnit({ key: capKey, unit: u }); })
      .catch(() => {});
    return () => { dead = true; };
  }, [chain, mode, atomicV3, capQuote.address, capQuote.decimals, capKey]);
  // The pad's own answer when it has given one; the deploy's table until then. The launch
  // re-reads the pad at signing time, so the two can never disagree about the pool it opens.
  const capUnit = mode === "V3LP" && atomicV3 && padUnit?.key === capKey ? padUnit.unit : capUnitFor(chain, capQuote);
  // The pad's opening-cap widget is the pad's: an Arc launcher launch has its own (Arc opening) box.
  const capOn = (mode === "V3LP" && atomicV3 && !arcV3Ok) || mode === "DLMM";
  useEffect(() => {
    const k = `${capKey}:${capUnit}`;
    if (capDefaultedFor.current === k) return;
    capDefaultedFor.current = k;
    setOpenMcap(defaultCapInput(capQuote, capUnit));
  }, [capKey, capUnit, capQuote]);
  // The cap is typed in dollars and converted at the asset's LIVE price (refreshed every minute
  // and re-read at signing time). No live price -> it is typed in the asset, and the field says
  // why; it never converts at 0 or at a constant.
  const capPrice = usePairingPrice(chain, capQuote.address);
  const capInUsd = capPrice.status === "live" && capPrice.usd !== null;
  const capReading: ReturnType<typeof readCap> = capInUsd
    ? readUsdCap(openMcapUsd, capQuote, capUnit, capPrice.usd!)
    : capPrice.status === "loading"
      ? { ok: false, error: `Reading the USD price of ${capQuote.symbol}…` }
      : readCap(openMcap, capQuote, capUnit);
  const openMcapError = capOn && !capReading.ok ? capReading.error : "";
  const capUsdField = { value: openMcapUsd, onChange: setOpenMcapUsd, price: capPrice.usd, status: capPrice.status };
  const capPresets = [1_000n, 5_000n, 25_000n, 69_000n].map((n) => n * capUnit);

  // Arc's USDC is the gas coin AND the pairing asset; WETH/WBNB/WMON are wrappers the launch
  // can top up from the native balance; anything else the wallet has to hold already.
  const baseAddrLc = (cfg.contracts.weth ?? "").toLowerCase();
  const quoteIsGas = cfg.baseIsWrappedNative === false && capQuote.address.toLowerCase() === baseAddrLc;
  const quoteWrapsNative = cfg.baseIsWrappedNative !== false && capQuote.address.toLowerCase() === baseAddrLc;
  // Elysium: the wrapped base (WHYPE) reads as HYPE everywhere the creator sees it (owner 2026-11-04: "can pay with hype,
  // doesn't need to be whype"): the launch wraps whatever HYPE it needs. Logic keeps the real symbol and address.
  const shownSym = (sym: string, addr: string) => (elysiumHypeLabel(cfg.key, cfg.baseIsWrappedNative !== false, addr, baseAddrLc) ? cfg.nativeSymbol : sym);
  const capQuoteShown = { ...capQuote, symbol: shownSym(capQuote.symbol, capQuote.address) };
  useEffect(() => {
    if (!address || !atomicV3 || mode !== "V3LP") { setQuoteBal(null); return; }
    let dead = false;
    const k = `${capKey}:${address.toLowerCase()}`;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: capQuote.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      quoteWrapsNative ? getBalance(wagmiConfig, { chainId: cfg.chainId, address }).then((b) => b.value) : Promise.resolve(null),
    ])
      .then(([t, n]) => { if (!dead) setQuoteBal({ key: k, token: t as bigint, native: n }); })
      .catch(() => { if (!dead) setQuoteBal(null); });
    return () => { dead = true; };
  }, [address, atomicV3, mode, capKey, capQuote.address, cfg.chainId, quoteWrapsNative]);
  const bal = quoteBal && address && quoteBal.key === `${capKey}:${address.toLowerCase()}` ? quoteBal : null;
  const devBuyWei = (() => {
    const t = devBuy.trim();
    if (!t) return 0n;
    try { return parseUnits(t, capQuote.decimals); } catch { return 0n; }
  })();
  const fmtBal = (v: bigint, d: number) => Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: 6 });
  const devBuyError = !(atomicV3 && mode === "V3LP") || devBuyWei === 0n || !bal
    ? ""
    : quoteIsGas
      ? devBuyWei >= bal.token ? `You hold ${fmtBal(bal.token, capQuote.decimals)} ${capQuote.symbol}; the opening buy must leave enough for gas.` : ""
      : quoteWrapsNative
        ? devBuyWei > bal.token && devBuyWei - bal.token >= (bal.native ?? 0n)
          ? `You hold ${fmtBal(bal.token, capQuote.decimals)} ${capQuote.symbol} and ${fmtBal(bal.native ?? 0n, 18)} ${cfg.nativeSymbol}; the opening buy needs more than both, with gas left over.`
          : ""
        : devBuyWei > bal.token ? `You hold ${fmtBal(bal.token, capQuote.decimals)} ${capQuote.symbol}.` : "";

  // ── THE LEGACY PADS' FIXED OPENING PRICE ────────────────────────────────────────────────
  // A pad without `launchAt` opens every pool at a fully diluted value of ONE whole unit of the
  // pairing asset, with no way to change it. Against WETH that is about $2,700 - a real market;
  // against a dollar stable it is $1, where a few dollars buys most of the supply. Say the number,
  // and refuse the assets where that number is not a market.
  const legacyV3 = mode === "V3LP" && v3Ok && !arcV3Ok && atomicV3Probed && !atomicV3;
  const legacyFdvUsd = legacyV3 ? tablePriceUsd(chain, capQuote.address) : null;
  const legacyOk = quotes.filter((q) => (tablePriceUsd(chain, q.address) ?? 0) >= LEGACY_MIN_OPEN_FDV_USD).map((q) => q.symbol);
  const usdText = (n: number) => (n < 1 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString("en-US")}`);
  // Only name alternatives that exist here: suggesting the curve on a chain where it is off
  // sends the creator to a venue the page itself refuses.
  const legacyAlternative = legacyOk.length
    ? ` Pair against ${legacyOk.slice(0, 4).join(", ")} instead${curveOk ? ", or use the bonding curve" : ""}.`
    : curveOk ? " Use the bonding curve instead." : "";
  const legacyBlock = legacyV3 && (legacyFdvUsd === null || legacyFdvUsd < LEGACY_MIN_OPEN_FDV_USD)
    ? `On ${cfg.label} this launcher opens every pool at a fully diluted value of one ${capQuote.symbol}${legacyFdvUsd !== null ? ` (about ${usdText(legacyFdvUsd)})` : ""}, and that price cannot be changed. That is too low to be a market: a few dollars would buy most of the supply.${legacyAlternative}`
    : "";

  // Re-measure the chosen pairing asset's 5% depth against the chain's base. Only for a
  // NON-base quote: the base is what depth is denominated in, so the question is circular.
  useEffect(() => {
    // A Uni stock pair is priced by UniPad's oracle and bought through the instant route: no pool depth to read.
    if (!activeQuote || mode === "CURVE" || mirrorByAddress(activeQuote)) { setQuoteCap(null); setQuoteCapBusy(false); return; }
    let dead = false;
    setQuoteCapBusy(true);
    setQuoteCap(null);
    const qd = quotes.find((x) => x.address.toLowerCase() === activeQuote.toLowerCase())?.decimals;
    measureQuoteCapacity(chain, quotes[0].address as `0x${string}`, activeQuote as `0x${string}`, quotes[0].decimals, qd)
      .then((r) => { if (!dead) setQuoteCap(r ? { maxIn: r.maxIn, poolFee: r.poolFee, buyIn: r.buyIn, sellBack: r.sellBack, oneSided: r.oneSided } : null); })
      .catch(() => { if (!dead) setQuoteCap(null); })
      .finally(() => { if (!dead) setQuoteCapBusy(false); });
    return () => { dead = true; };
  }, [activeQuote, mode, chain, quotes]);
  // ── PAIRING DEPTH, IN DOLLARS ─────────────────────────────────────────────────────────
  // The list-wide report (deepest USDC/ETH pool + ± 2% depth per asset, five-minute cache) and,
  // for the chosen asset, the same ± 2% figure measured live through this chain's quoter.
  const pairing = usePairingReport(isMove ? null : chain);
  const basePrice = usePairingPrice(chain, quotes[0].address);
  const [quoteDepth2, setQuoteDepth2] = useState<{ depth2Usd: number | null; busy: boolean; source: string } | null>(null);
  useEffect(() => {
    if (!activeQuote || mode === "CURVE" || mirrorByAddress(activeQuote) || !quoterFor(cfg) || !(basePrice.usd && basePrice.usd > 0)) { setQuoteDepth2(null); return; }
    let dead = false;
    const px = basePrice.usd;
    setQuoteDepth2({ depth2Usd: null, busy: true, source: "" });
    const qd = quotes.find((x) => x.address.toLowerCase() === activeQuote.toLowerCase())?.decimals;
    measureQuoteCapacity(chain, quotes[0].address as `0x${string}`, activeQuote as `0x${string}`, quotes[0].decimals, qd, DEPTH_MOVE_BPS)
      .then((r) => {
        if (dead) return;
        // null = not measured (fall back to the estimate); maxIn null = nothing fits inside 2%.
        setQuoteDepth2(r ? { depth2Usd: r.maxIn ? Number(formatUnits(r.maxIn, quotes[0].decimals)) * px : 0, busy: false, source: `this chain's quoter (${(r.poolFee / 10000).toFixed(2)}% pool)` } : null);
      })
      .catch(() => { if (!dead) setQuoteDepth2(null); });
    return () => { dead = true; };
  }, [activeQuote, mode, chain, quotes, cfg, basePrice.usd]);
  // A group that is LISTED for this chain but filtered out by the venue's allow-list says so,
  // rather than reading as "this chain has none".
  const pairingGroupReasons = useMemo(() => {
    const out: Partial<Record<PairingGroup, string>> = {};
    const offered = new Set(quotes.map((q) => q.address.toLowerCase()));
    for (const q of listedQuotes) {
      if (offered.has(q.address.toLowerCase())) continue;
      const g = pairingGroupOf(chain, q.symbol);
      out[g] = mode === "DLMM"
        ? "listed for this chain, but the DLMM factory does not accept them as quote assets (a curve against them could never graduate)."
        : mode === "V2PAIR"
          ? "listed for this chain, but the v2 launcher does not accept them."
          : "listed for this chain, but this chain's launcher does not accept them as quote assets.";
    }
    return out;
  }, [quotes, listedQuotes, chain, mode]);
  // live parse of the pasted/uploaded allowlist so the count is visible before signing.
  // Memoised: this runs on every keystroke in the form otherwise, on a list that can be
  // thousands of lines long.
  const wl = useMemo(() => parseAddressList(wlText), [wlText]);
  const wlChunk = whitelistChunkFor(cfg.chainId);
  const wlBatches = Math.ceil(wl.valid.length / wlChunk);
  const quoteSym = (quotes.find((q) => q.address.toLowerCase() === (activeQuote || quotes[0].address).toLowerCase()) ?? quotes[0]).symbol;
  const quoteSymShown = shownSym(quoteSym, activeQuote || quotes[0].address);
  const previewAddr = "0x" + (symbol || "token").padEnd(12, "0");
  // only an ELEVATED launch tax with a window is valid (matches the contract check)
  const antiSnipeOn = launchTaxBps > taxBps;
  // THE ANTI-SNIPE PAD (quote-side tax). The caps are READ OFF the chain's current pad, never assumed: a pad
  // without them answers nothing and the form keeps the old 30% token-side control. On a curve launch from that
  // pad the tax is taken in the chain's coin, up to the pad's cap, for at most the pad's window, with an optional
  // tax-free whitelist that has to be on-chain before the first buy.
  const padCaps = usePadCaps(cfg.kind === "move" ? undefined : cfg.chainId, cfg.contracts?.launchpad);
  const quoteSnipe = !!padCaps && mode === "CURVE";
  const snipeMax = quoteSnipe ? padCaps!.taxBps : 3000;
  const snipeMaxMin = quoteSnipe ? Math.max(1, Math.floor(padCaps!.windowSec / 60)) : 10080;
  const [exemptText, setExemptText] = useState("");
  const exempt = useMemo(() => parseAllowlist(exemptText), [exemptText]);
  const exemptCap = padCaps?.exemptCap ?? ALLOWLIST_MAX;
  const exemptOn = quoteSnipe && antiSnipeOn && exempt.wallets.length > 0;
  useEffect(() => {
    if (launchTaxBps > snipeMax) setLaunchTaxBps(snipeMax);
    if (launchMin > snipeMaxMin) setLaunchMin(snipeMaxMin);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snipeMax, snipeMaxMin]);
  // The reserve % implies a base HARD-CAP (PresaleVault._baseForTokens), and it is small because
  // the curve is cheap at the start - a 10% reserve fills at ~0.22 base. Shown live so the
  // reserve knob stops being a footgun, and the per-wallet cap is validated against it (a cap
  // bigger than the whole hard-cap does nothing; one buyer fills the presale and the rest revert).
  const gateHardcapBase = gated && mode === "CURVE" ? Number(presaleHardcapWei(gateReservedPct * 100, 10)) / 1e18 : 0;
  const gateCapNum = Number(gateCap) || 0;
  const gateCapTooBig = gateCapNum > 0 && gateHardcapBase > 0 && gateCapNum >= gateHardcapBase;

  // Per-wallet bundle amounts (wei), exactly as the editor split them.
  const bundleAmtsWei = useMemo(() => bundleList.map((w) => w.amount), [bundleList]);
  const bundleTotalWei = bundleAmtsWei.reduce((a, b) => a + b, 0n);
  /** Elysium: the launch-bundle fee past the bundler's in-transaction 1%, up to Arc's live rate (lib/client/padFee.ts
   *  bundleFeeRemainder), on what the bundle bought, as one HYPE transfer to the pad's fee recipient. After the buys, so a
   *  wallet that didn't fill is never charged; a refusal leaves the bundle as it is and says so. */
  async function payBundleFeeRest(spentWei: bigint) {
    const fee = bundleFeeRemainder(Number(cfg.chainId), spentWei);
    if (fee <= 0n || !address) return;
    try {
      setStep(`Bundle fee: ${formatAmount(fee, bundleDecimals, 6)} ${cfg.nativeSymbol}…`);
      const to = await readContract(wagmiConfig, { chainId: cfg.chainId, address: getAddress(cfg.contracts.launchpad), abi: PAD_FEE_TO_ABI, functionName: "feeRecipient" });
      const { ensureElysiumNetwork } = await import("@/lib/client/elysiumNetwork");
      await ensureElysiumNetwork();
      const hash = await sendTransaction(wagmiConfig, { chainId: cfg.chainId, account: getAddress(address), to, value: fee } as never);
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: cfg.chainId, hash, timeout: 300_000 });
      if (rc.status !== "success") throw new Error("reverted");
    } catch (e: any) {
      toast({ kind: "err", text: `The bundle bought, but its ${formatAmount(fee, bundleDecimals, 6)} ${cfg.nativeSymbol} fee transfer didn't go through: ${e?.shortMessage ?? e?.message ?? "refused"}.` });
    }
  }
  // What the bundle does to the curve, leg by leg, with the pad's own math (evmCapacity.ts):
  // the legs in the launch tx pay the BASE tax only (the creator's opening bundle); the follow-ups
  // are bundler legs and pay the launch's current tax, premium included. Later wallets get fewer
  // tokens (the price walks up). Curve launches only; follow-ups are re-quoted when signed.
  const bundleSim = useMemo(() => {
    if (!bundleOn || mode !== "CURVE" || !bundleAmtsWei.some((a) => a > 0n)) return null;
    const nL = Math.min(bundleCap?.atLaunch ?? 0, bundleAmtsWei.length);
    const opening = quoteCurveChunk(freshCurve(), bundleAmtsWei.slice(0, nL), 10, taxBps);
    const rest = quoteCurveChunk(opening.after, bundleAmtsWei.slice(nL), 10, antiSnipeOn ? launchTaxBps : taxBps);
    const legs = [...opening.legs, ...rest.legs];
    const shares = supplyShares(legs.map((l) => l.net), CURVE_TOTAL_SUPPLY);
    const gradAt = opening.graduatesAt ?? (rest.graduatesAt === null ? null : nL + rest.graduatesAt);
    const end = rest.after;
    return {
      shares,
      filledCurve: end.graduated,
      endMcapWei: (end.virtualBase * CURVE_TOTAL_SUPPLY) / end.virtualToken,
      problem: gradAt !== null && gradAt < legs.length - 1
        ? `Wallet ${gradAt + 1} would fill the whole curve (the token graduates), so wallets after it could not buy on the curve - lower the amounts.`
        : null,
    };
  }, [bundleOn, mode, bundleAmtsWei, bundleCap, antiSnipeOn, launchTaxBps, taxBps]);
  const bundleProjection: BundleProjection | null = bundleSim
    ? { pct: bundleSim.shares.pct, totalPct: bundleSim.shares.totalPct, note: `Mcap after: ${basePrice.usd ? `${usdPlain((Number(bundleSim.endMcapWei) / 1e18) * basePrice.usd)} (${(Number(bundleSim.endMcapWei) / 1e18).toFixed(2)} ${cfg.nativeSymbol})` : `${(Number(bundleSim.endMcapWei) / 1e18).toFixed(2)} ${cfg.nativeSymbol} (USD price unavailable)`}${bundleSim.filledCurve ? " - this fills the curve, the token graduates immediately" : ""}.`, error: bundleSim.problem }
    : null;

  const socialCount = Object.values(socials).filter((v) => v.trim()).length;
  const splitPct = holdersPct + marketingPct;
  // The v2 levers only mean anything on the v2 venue and only with a levy to carve out of,
  // so EVERY surface below reads these rather than the raw sliders - a collapsed row that
  // still summarises "25% burned" while the launch sends 0 is a lie the creator cannot see.
  const burnOn = mode === "V2PAIR" && taxBps > 0 ? burnBps : 0;
  const skimOn = mode === "V2PAIR" && taxBps > 0 && holdersPct > 0 ? skimBps : 0;
  // How many advanced settings are off their defaults - shown on the disclosure so a
  // creator can tell at a glance that there is something in there.
  const tweaked = [splitPct > 0, antiSnipeOn, gated, bundleOn && canBundle, !!pitch.trim(), !!dividend.token, burnOn > 0, skimOn > 0,
    // Everything else that lives under Advanced, against its starting value.
    userPickedMode.current && mode !== preferredMode(cfg), mode === "DLMM" && dlmmMultiple !== 10, !!description.trim(), socialCount > 0,
    sector !== "meme", taxBps > 0, allowlistWindow > 0].filter(Boolean).length;
  // V2Launcher.SkimWithoutVault, mirrored: a skim with no holders' share has no vault to be
  // paid into. The slider is disabled in that state and clears itself, so this is the
  // backstop for a form that got there some other way (holders dragged to 0 mid-edit).
  const skimNeedsVault = mode === "V2PAIR" && skimBps > 0 && holdersPct === 0;

  // v2 only: a v2 mint is sqrt(a0*a1), which is zero with one leg empty, so unlike the
  // single-sided v3 seed the CREATOR funds the opening pool. Read the launcher's own
  // per-quote minimum rather than hard-coding one - it is denominated in the quote, so
  // "1 unit" is 1e18 for WETH and 1e6 for USDC and only the chain knows which.
  const v2Quote = activeQuote || quotes[0].address;
  // The payout asset was priced on one chain, against one pairing asset, and the vault pins
  // it the moment a holder has earned in it - so a switch of either invalidates the choice.
  // DividendPicker does this for itself while it is on screen; this covers the window where
  // a collapsed advanced row has unmounted it and the choice it left behind is still what
  // submit() would send.
  useEffect(() => {
    setDividend({ token: "", blocked: false });
  }, [chain, v2Quote]);
  // The pairing asset (quote) is a per-chain allow-listed address; carrying chain A's
  // selection into chain B makes the preview say "paired in <base>" (quoteSym falls back to
  // quotes[0]) while submit() would hand launchClient the stale foreign address. Reset to the
  // canonical base on any chain switch so preview and launch agree. The Nav switch keeps this
  // page mounted, so without this the state survives.
  useEffect(() => {
    setQuote("");
    setQuoteFilter("");
  }, [chain]);
  // V2 may deliberately expose fewer quotes than V3. If the creator selects a V3-only
  // asset and then changes venue, reset to the V2 settlement asset before any simulation.
  useEffect(() => {
    if (quote && !quotes.some((q) => q.address.toLowerCase() === quote.toLowerCase())) {
      setQuote("");
      setQuoteFilter("");
    }
  }, [mode, quote, quotes]);
  useEffect(() => {
    if (mode !== "V2PAIR" || !v2Ok) return;
    let alive = true;
    setV2Min(null);
    setV2QuoteOk(null);
    v2QuoteRules(chain, v2Quote)
      .then((r) => {
        if (!alive) return;
        setV2QuoteOk(r.allowed);
        setV2Min(r.allowed ? { text: formatUnits(r.minLiquidity, r.decimals), raw: r.minLiquidity, dec: r.decimals } : null);
      })
      .catch(() => {
        // Unknown, not "no". Leave both null so the launcher stays the one that decides.
        if (alive) setV2Min(null);
      });
    return () => { alive = false; };
  }, [chain, mode, v2Ok, v2Quote]);
  const v2QuoteBad = mode === "V2PAIR" && v2QuoteOk === false;
  // The typed amount at the quote's OWN precision. null when it is not a number the chain
  // could accept at all (empty, ".", "0"), which is the same thing as "not entered yet".
  const v2Raw = useMemo(() => {
    const s = v2Liq.trim();
    if (!s || !/^\d*\.?\d*$/.test(s) || Number(s) <= 0) return null;
    try {
      return parseUnits(s, v2Min?.dec ?? 18);
    } catch {
      return null;
    }
  }, [v2Liq, v2Min]);
  const v2Blocks = mode === "V2PAIR" && (v2QuoteBad || v2Raw === null || (!!v2Min && v2Raw < v2Min.raw));
  const arcConfigError = useMemo(() => {
    if (!arcV3Ok || mode !== "V3LP") return "";
    try {
      const start = parseUnits(arcStartCap.trim(), 6);
      const end = parseUnits(arcEndCap.trim(), 6);
      const opening = parseUnits(arcBuyIn.trim() || "0", 6);
      if (arcV4) {
        // ArcV4Launcher: one opening market cap, no end of range (the pool is the whole curve).
        if (start < BigInt(ARC_V4_MIN_OPEN_MCAP_USDC) * 1_000_000n || start > BigInt(ARC_V4_MAX_OPEN_MCAP_USDC) * 1_000_000n) {
          return `Arc opening market cap must be ${ARC_V4_MIN_OPEN_MCAP_USDC.toLocaleString("en-US")} to ${ARC_V4_MAX_OPEN_MCAP_USDC.toLocaleString("en-US")} USDC.`;
        }
        if (arcBundle?.error) return `Bundle: ${arcBundle.error}`;
        return opening < 0n ? "Arc opening buy cannot be negative." : "";
      }
      if (start < 100_000_000n) return "Arc start market cap must be at least 100 USDC.";
      if (end <= start) return "Arc end market cap must be above the start.";
      if (end > 10_000_000_000_000_000n) return "Arc end market cap exceeds the launcher limit.";
      if (opening < 0n) return "Arc opening buy cannot be negative.";
      return "";
    } catch {
      return "Use valid USDC amounts with at most 6 decimals for the Arc range and opening buy.";
    }
  }, [arcEndCap, arcBuyIn, arcBundle, arcStartCap, arcV3Ok, arcV4, mode]);
  // The platform fee an ArcV4Launcher launch is stamped with, read live (0..6%, default 1%).
  const [arcV4FeeBps, setArcV4FeeBps] = useState<number | null>(null);
  useEffect(() => {
    const launcher = arcV4 ? arcNewLaunchLauncherFor(cfg) : null;
    if (!launcher) { setArcV4FeeBps(null); return; }
    let dead = false;
    readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: arcV4LauncherAbi, functionName: "platformFeeBps" })
      .then((v) => { if (!dead) setArcV4FeeBps(Number(v)); })
      .catch(() => { if (!dead) setArcV4FeeBps(null); });
    return () => { dead = true; };
  }, [arcV4, cfg]);
  // Dyn launcher only: the DEFAULT platform fee per side the token will be stamped with (read live).
  useEffect(() => {
    const launcher = arcDyn ? arcNewLaunchLauncherFor(cfg) : null;
    if (!launcher) { setArcDynPlat(null); return; }
    let dead = false;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: arcV4LauncherDynAbi, functionName: "defaultPlatformBuyBps" }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: arcV4LauncherDynAbi, functionName: "defaultPlatformSellBps" }),
    ])
      .then(([b, s]) => { if (!dead) setArcDynPlat({ buy: Number(b), sell: Number(s) }); })
      .catch(() => { if (!dead) setArcDynPlat(null); });
    return () => { dead = true; };
  }, [arcDyn, cfg]);
  // Supply kept aside, parsed and checked with the contract's own rules (the launcher re-checks
  // its live cap at signing; the owner's own launches may use up to the hard cap there).
  const allocNowSec = BigInt(Math.floor(Date.now() / 60_000) * 60);
  const { allocs, allocError } = useMemo((): { allocs: ArcAllocation[]; allocError: string } => {
    if (!arcV3Ok || mode !== "V3LP" || !allocDrafts.length) return { allocs: [], allocError: "" };
    try {
      const list = arcAllocationsFromDrafts(allocDrafts);
      // Blocks only past the hard cap: between the default and the hard cap only the platform
      // owner's launch is accepted, which the launch flow checks against the chain before signing.
      return { allocs: list, allocError: arcAllocationError(list, allocNowSec, ARC_ALLOC_HARD_CAP_BPS) };
    } catch (e) {
      return { allocs: [], allocError: e instanceof Error ? e.message : "Check the allocations under Advanced." };
    }
  }, [allocDrafts, allocNowSec, arcV3Ok, mode]);

  // Read the picked logo, resize/compress it client-side, and keep the result small
  // enough to ride inside the on-chain metadata (progressively downscale if needed).
  async function onLogoFile(file?: File) {
    setLogoErr("");
    if (!file) return;
    if (!file.type.startsWith("image/")) return setLogoErr("Pick an image (PNG, JPG, WebP, GIF).");
    if (file.size > 8 * 1024 * 1024) return setLogoErr("Image too large - under 8MB please.");
    try {
      // The logo rides inside the on-chain launch metadata, and every byte costs ~730 gas.
      // Public RPCs cap gas estimation (~16.7M seen), so a big logo makes the launch
      // un-estimatable and the wallet errors. Keep it TINY (a logo only shows as a small
      // avatar): resize to ≤64px and hard-cap the data-URI at ~3KB → launch stays ~8.5M gas.
      const CAP = 2400; // ~1.8KB → launch stays ~8M gas, well under RPC caps (Infura 16.77M)
      const out = await logoFromFile(file, CAP); // shared downscale ladder (lib/client/img)
      if (out.length > CAP + 400) return setLogoErr("Couldn't shrink that logo small enough - try a simpler / flatter image.");
      if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(out)) return setLogoErr("Unsupported image format.");
      setLogo(out);
      // Best effort: a full-size hosted copy for pump.fun / DEX sites / wallets (metadata `image`).
      setLogoUrl("");
      uploadTokenImage(file).then(setLogoUrl, () => setLogoUrl(""));
    } catch {
      setLogoErr("Couldn't read that image.");
    }
  }

  // live-check the utility link (debounced) - utility tokens can only launch with a reachable product
  const [linkCheck, setLinkCheck] = useState<"idle" | "checking" | "live" | "down" | "none">("idle");
  const validUrl = /^https?:\/\/.+/i.test(utilityUrl.trim());
  useEffect(() => {
    if (!isUtility || !validUrl) {
      setLinkCheck("idle");
      return;
    }
    setLinkCheck("checking");
    let cancelled = false;
    const t = setTimeout(async () => {
      const url = utilityUrl.trim();
      let state: "live" | "down" | "none" = "none";
      try {
        const d = await fetch(withBase(`/api/utility?url=${encodeURIComponent(url)}`), { cache: "no-store" }).then((r) => r.json());
        state = d.state ?? (d.live ? "live" : "none"); // never collapse "none" (up, refused us) to "down"
      } catch {
        state = "none"; // OUR call failed - not proof the link is down
      }
      // "down" is the site's own 404/5xx and stands. "none" is "we couldn't tell from the
      // server" - ask the user's own browser before calling a live product offline.
      if (state === "none" && (await clientReachable(url))) state = "live";
      if (!cancelled) setLinkCheck(state);
    }, 700);
    return () => { cancelled = true; clearTimeout(t); };
  }, [utilityUrl, isUtility, validUrl]);

  const utilityBlocks = isUtility && linkCheck !== "live";

  // ── ONE SOURCE OF TRUTH FOR "THE LAUNCH BUTTON IS OFF, AND WHY" ────────────────────
  // The button's `disabled` prop and the caption under it used to be two separate
  // expressions listing the blockers in two different orders, and they had already
  // drifted: `marketingBad` was in the disabled list and in NEITHER branch of the
  // caption, so a half-typed marketing address greyed the button out while the caption
  // still read "Your wallet signs and pays gas." With the Tax split row collapsed - its
  // default - the inline red error was unmounted too and the page said nothing at all.
  // Deriving both from this one value is what makes that class of bug unrepresentable:
  // a blocker with no message here cannot disable the button, because the button is
  // disabled BY the message.
  //
  // `walletBlocks` is the single deliberate exception and is handled outside this chain:
  // it has its own warn panel above the button, so duplicating it here would say the same
  // thing twice.
  //
  // Launch focus: when one chain is named as THE launch chain, every other chain is still a
  // first-class place to trade, view a lock and claim - it just cannot mint something new.
  // `launchOnlyChain()` returns null until that chain is actually deployed, so this can never
  // be the reason nobody can launch anywhere.
  const onlyLaunch = launchOnlyChain();
  // The pad v3 LaunchBundlers live on Base, BSC, Monad and Robinhood (2026-09) forward the
  // PRE-tax amount (every taxed curve bundle reverts) and keep the change of a leg that fills
  // the curve (~0.99 base stranded for good; later legs revert). Proven on forks 2026-10-15.
  // The v3.1 bundler fixes both; rewiring a chain to it changes the address and lifts this.
  const legacyBundler = LEGACY_CURVE_BUNDLERS.has(bundlerFor(cfg).toLowerCase());
  const legacyBundlerBlock = bundleOn && canBundle && mode === "CURVE" && legacyBundler
    ? taxBps > 0 || (antiSnipeOn && launchTaxBps > 0)
      ? `Bundles can't be combined with a token tax on ${cfg.label}'s current bundler - turn the tax or the bundle off under Advanced.`
      : bundleSim?.filledCurve
        ? `This bundle would fill the whole curve, which ${cfg.label}'s current bundler can't settle safely - lower the bundle total under Advanced.`
        : ""
    : "";
  const bundleBlock = bundleOn && canBundle
    ? !bundleList.length
      ? "Add your bundle wallets and amounts under Advanced, or turn the bundle off."
      : !bundleCap
        ? `Reading ${cfg.label}'s bundle capacity…`
        : bundleList.length > bundleCap.maxWallets
          ? `${cfg.label}'s bundler takes at most ${bundleCap.maxWallets} wallets. Remove some under Advanced.`
          : bundleSim?.problem ?? ""
    : "";
  const blockReason: string = onlyLaunch && onlyLaunch.key !== cfg.key
    ? `New launches go on ${onlyLaunch.label}. ${cfg.label} stays open for trading, locks and claims - switch the network above to launch.`
    : cfg.kind === "move"
    ? `Launches on ${cfg.label} use the ${cfg.label} form above.`
    : arcGate === "paused"
    ? ARC_LAUNCHES_PAUSED
    : arcGate === "v4" && mode !== "V3LP"
    ? ARC_V4_ONLY
    : !isDeployed(cfg)
    ? notDeployedReason(cfg)
    : bigBlocksChain && isConnected && !(gated && mode === "CURVE") && bigBlocks !== "on"
    ? bigBlocks === "checking"
      ? "Checking whether big blocks are on for this wallet…"
      : bigBlocksReason(cfg.label, bigBlocks === "off" ? false : null)
    : !name.trim() || !symbol.trim()
    ? "Add a token name and ticker to continue."
    : utilityBlocks
    ? !validUrl
      ? "Utility tokens need a reachable project link under Advanced."
      : linkCheck === "checking"
        ? "Checking your project link…"
        : linkCheck === "down"
          ? "Project link (under Advanced) returned an error - it must be live to launch."
          : "Couldn't reach the project link under Advanced - open it in a new tab to confirm it's live."
    : mode === "V3LP" && v3Ok && !arcV3Ok && !atomicV3Probed
      ? `Checking ${cfg.label}'s launcher…`
    : padV4 && mode === "V3LP" && launchTaxBps > 0
      ? "On a Uniswap v4 pool the platform and creator fees are fixed for the launch's life - the anti-snipe launch tax only exists on the bonding curve. Set it to Off under Advanced, or launch on the curve."
    : padV4 && mode === "V3LP" && allowlistWindow > 0
      ? "The allowlist window only exists on the bonding curve - set it to 0 under Advanced for a Uniswap v4 launch."
    : legacyBlock
      ? legacyBlock
    : legacyBundlerBlock
      ? legacyBundlerBlock
    : bundleBlock
      ? bundleBlock
    : mode === "DLMM" && !(elig && "allowed" in elig)
      ? elig && "error" in elig
        ? `Could not read which pairing assets can graduate on ${cfg.label} (${elig.error}). Refresh to try again; nothing is sent until it answers.`
        : "Checking which pairing assets can graduate…"
    : arcConfigError
      ? arcConfigError
    : allocError
      ? `${allocError} (Advanced → Keep supply aside)`
    : allocs.length > 0 && !allocUnlocked
      ? "Unlock Keep supply aside with the passkey, or remove the allocations."
    : arcV4 && mode === "V3LP" && antiSnipeOn
      ? "Arc's Uniswap v4 pool charges one fixed fee on every trade - the anti-snipe launch tax isn't available there. Set it to Off under Advanced."
    : arcDynFeeErr
      ? arcDynFeeErr
    : asError
      ? `${asError} (Anti-snipe (advanced))`
    : marketingBad
      ? "The marketing wallet isn't a valid 0x… address - fix it under Advanced → Tax split, or clear it."
      : v2Blocks
        ? v2QuoteBad
          ? `${quoteSym} cannot be paired on v2 here - choose another pairing asset.`
          : v2Min
            ? `A v2 pair needs at least ${v2Min.text} ${quoteSym} of opening liquidity.`
            : "Enter opening liquidity - a v2 pair needs both sides."
        : dividend.blocked
          ? `Finish choosing what backs the dividend under Advanced → Tax split, or switch it back to ${quoteSym}.`
          : skimNeedsVault
            ? "Buy-side skim needs a holders' share (under Advanced → Tax split)."
            : "";
  // The pad's own bounds, enforced before the wallet opens. A BadMcap() revert or a failed
  // transferFrom costs gas and tells the user nothing they could have acted on.
  const settingsError = capOn ? (openMcapError || devBuyError) : "";
  // the markets' extra fee (Chains picker: Robinhood, Starknet): the contracts refuse a bad one, so refuse it before the launch too
  // (against the real home fee: a dynamic-fee Arc launch can carry up to 10% a side, and home + extra may not pass it)
  const homeSideBps = arcDynTotal ? Math.max(arcDynTotal.buy, arcDynTotal.sell) : 100;
  const chainsFeeError = chainsChoice.on && chainsChoice.fee && chainsChoice.extra.some(hasMarketFee) ? marketFeeProblem(chainsChoice.fee, homeSideBps) ?? "" : "";
  const launchBlocked = busy || walletBlocks || blockReason !== "" || !!arcRecovery || settingsError !== "" || chainsFeeError !== "";

  function pickSector(s: SectorId) {
    setSector(s);
    const newCap = arcV3Ok ? 200 : sectorCategory(s) === "utility" ? 600 : 200;
    if (taxBps > newCap) setTaxBps(newCap);
  }

  function pickMode(m: Mode) {
    // unavailable venue: never enter a flow that can't finish
    if ((m === "V3LP" && (!v3Ok || v3lpOff)) || (m === "CURVE" && !curveOk) || (m === "V4HOOK" && !v4Ok) || (m === "V2PAIR" && !v2Ok) || (m === "DLMM" && !dlmmOk)) return;
    userPickedMode.current = true; // an explicit choice; stop following the chain default
    setMode(m);
    if (m !== "CURVE") setGated(false); // the allowlist is a bonding-curve mechanic
    // v4 routes the creator tax to a single treasury; a holders/marketing split needs a
    // RewardsVault the v4 launcher does not deploy, so it is not offered there.
    if (m === "V4HOOK") {
      setHoldersPct(0);
      setMarketingPct(0);
    }
    // The dividend asset is only selectable on v2, so leaving a chosen one set while the
    // creator moves to another venue would show a setting that no longer applies. Same for
    // the burn and the buy-side skim: both are V2LaunchToken fields and no other venue has
    // anywhere to put them.
    if (m !== "V2PAIR") {
      setDividend({ token: "", blocked: false });
      setBurnBps(0);
      setSkimBps(0);
    }
  }

  useEffect(() => { arcFormMounted.current = true; return () => { arcFormMounted.current = false; arcOperation.current?.abort(); }; }, []);
  useEffect(() => {
    arcDraftGeneration.current++;
    arcOperation.current?.abort();
    cancelArcReview();
  }, [chain, mode, name, symbol, description, logo, sector, utilityUrl, pitch, taxBps,
    socials, launchTaxBps, launchMin, arcStartCap, arcEndCap, arcOpeningBuy, arcBuyIn, arcBundle, cancelArcReview]);

  async function submit() {
    if (arcInFlight.current) return;
    if (arcRecovery) { toast({ kind: "err", text: arcRecovery }); return; }
    if (!name.trim() || !symbol.trim()) {
      toast({ kind: "err", text: "Name and symbol are required." });
      return;
    }
    // Defense-in-depth for a served-but-undeployed chain (a staged mainnet target named in
    // NEXT_PUBLIC_CHAINS): the button is already disabled by blockReason, but never let the
    // value path reach a writeContract at "" - viem would throw an opaque "invalid address".
    if (cfg.kind !== "move" && !isDeployed(cfg)) {
      toast({ kind: "err", text: notDeployedReason(cfg) });
      return;
    }
    // Same for Arc: never let a launch reach the live pad v3 (A-1) or any other Arc venue.
    if (arcGate === "paused" || (arcGate === "v4" && (mode !== "V3LP" || !arcV4))) {
      toast({ kind: "err", text: arcGate === "paused" ? ARC_LAUNCHES_PAUSED : ARC_V4_ONLY });
      return;
    }
    if (bundleOn && canBundle && bundleList.some((w) => w.secret) && !savedKeys) {
      toast({ kind: "err", text: "Download and confirm your bundle keys first - they can't be recovered later." });
      return;
    }
    if (utilityBlocks) {
      toast({
        kind: "err",
        text: !validUrl
          ? "Utility tokens need a project link."
          : linkCheck === "checking"
            ? "Checking your link - one sec…"
            : linkCheck === "down"
              ? "Link returned an error - utility tokens must be live."
              : "Couldn't reach the link - open it in a new tab to confirm it's live.",
      });
      return;
    }
    if (marketingBad) {
      toast({ kind: "err", text: "Marketing wallet isn't a valid 0x… address (leave it blank to skip)." });
      return;
    }
    if (v2Blocks) {
      toast({
        kind: "err",
        text: v2QuoteBad
          ? `${quoteSym} is not an allowed pairing asset for v2 here.`
          : v2Min
            ? `A v2 pair needs at least ${v2Min.text} ${quoteSym} of opening liquidity.`
            : "A v2 pair needs opening liquidity - you fund both sides.",
      });
      return;
    }
    if (dividend.blocked) {
      toast({ kind: "err", text: `Pick an asset that checks out, or back the dividend with ${quoteSym}.` });
      return;
    }
    if (skimNeedsVault) {
      toast({ kind: "err", text: "Buy-side skim needs a holders' share - give holders a slice, or set skim to 0." });
      return;
    }
    if (walletBlocks) {
      toast({ kind: "err", text: `Connect a wallet to launch on ${cfg.label} - the launcher becomes the token's owner.` });
      return;
    }
    if (exemptOn) {
      // The whitelist is written right after the launch and is frozen by the first buy, so nothing may buy first.
      if (exempt.badCount > 0 || exempt.wallets.length > exemptCap || exempt.overMax) {
        toast({ kind: "err", text: exempt.badCount > 0 ? `The tax-free whitelist has ${exempt.badCount} invalid address${exempt.badCount === 1 ? "" : "es"}.` : `The tax-free whitelist is capped at ${exemptCap} wallets.` });
        return;
      }
      if (!isConnected || !address) { toast({ kind: "err", text: "Connect the creator wallet: it signs the whitelist right after the launch." }); return; }
      if (gated || (bundleOn && canBundle && bundleTotalWei > 0n)) {
        toast({ kind: "err", text: "With a tax-free whitelist the launch opens with no buy: the whitelist must be on-chain before the first one. Turn off the bundle and the presale; you are added to the whitelist and can buy right after." });
        return;
      }
    } else if (quoteSnipe && antiSnipeOn && bundleOn && canBundle && bundleCap && bundleList.length && bundleTotalWei > 0n) {
      // Only the buys INSIDE the launch transaction skip the anti-snipe tax. A follow-up bundle buy would pay it.
      const plan0 = planBundle(bundleList.length, bundleCap);
      if (plan0.chunks.length > 0 || plan0.launch.length === 0) {
        toast({ kind: "err", text: `With the anti-snipe tax on, the opening bundle must fit in the launch transaction (${plan0.launch.length} wallet${plan0.launch.length === 1 ? "" : "s"} here): later bundle buys would pay the tax. Use fewer wallets or turn the tax off.` });
        return;
      }
    }
    if (quoteSnipe && antiSnipeOn && gated) {
      // The presale's own opening buy is an ordinary buy on this pad, so the anti-snipe tax would be taken from the
      // money the presale raised. Refused here; a presale launch has no snipers to tax in its first block anyway.
      toast({ kind: "err", text: `A presale cannot be combined with the anti-snipe tax on ${cfg.label}: the presale's own opening buy would pay that tax out of the money raised. Turn the anti-snipe tax off, or launch without the presale.` });
      return;
    }
    if (gated && mode === "CURVE") {
      if (!isConnected || !address) {
        toast({ kind: "err", text: "An allowlisted launch needs a connected wallet - it signs the presale." });
        return;
      }
      if (wl.valid.length === 0) {
        toast({ kind: "err", text: "Add at least one wallet to the allowlist (or switch it off)." });
        return;
      }
      if (gateCapTooBig) {
        toast({ kind: "err", text: `Per-wallet cap must be below the ${gateHardcapBase.toFixed(3)} ${cfg.nativeSymbol} hard-cap, or one wallet fills the presale.` });
        return;
      }
    }
    // Backstop for the button's own gate: never send a cap the form could not read.
    if (capOn && !capReading.ok) {
      toast({ kind: "err", text: capReading.error });
      return;
    }
    if (legacyBlock) {
      toast({ kind: "err", text: legacyBlock });
      return;
    }
    // The dollars were converted at the price on screen; re-read it now. A move past 1% stops
    // here (the field re-renders at the new price) rather than opening the pool at a cap the
    // creator did not see.
    if (capOn && capInUsd && !isUsdStable(capQuote.symbol)) {
      const shown = capPrice.usd!;
      const fresh = await capPrice.refresh();
      if (!fresh) {
        toast({ kind: "err", text: `USD price unavailable for ${capQuote.symbol} right now, so the dollar cap cannot be converted. Try again in a moment.` });
        return;
      }
      if (priceMovedBps(shown, fresh) > PRICE_MOVE_STOP_BPS) {
        const now = usdToRaw(openMcapUsd, fresh, capQuote.decimals);
        toast({
          kind: "err",
          text: `${capQuote.symbol} moved from ${usdUnitPrice(shown)} to ${usdUnitPrice(fresh)}. Your ${usdPlain(Number(openMcapUsd))} cap is now ≈ ${now !== null ? formatCap(now, capQuote) : "?"} - check it and launch again.`,
        });
        return;
      }
    }
    const isArcAttempt = arcV3Ok && mode === "V3LP";
    const arcGeneration = arcDraftGeneration.current;
    const arcController = isArcAttempt ? new AbortController() : null;
    if (isArcAttempt) { arcInFlight.current = true; arcOperation.current = arcController; }
    setBusy(true);
    // only an ELEVATED launch tax with a window is valid (matches the contract check)
    const lb = antiSnipeOn ? Math.min(snipeMax, launchTaxBps) : 0;
    const ld = lb > 0 ? Math.min(launchMin, snipeMaxMin) * 60 : 0;
    const cleanSoc = Object.fromEntries(Object.entries(socials).map(([k, v]) => [k, v.trim()]).filter(([, v]) => /^https?:\/\//i.test(v)));
    try {
      // ---- gated launch: allowlist window, then the token goes live ----
      // Routed through PresaleVault so "only these wallets buy first" is enforced
      // ON-CHAIN, not by the UI - and everyone in the window pays one pooled price.
      // Mode is re-checked here: the vault is CURVE-only, so a stale `gated` flag must
      // never reroute a V3-LP or v4 launch into a bonding-curve presale.
      if (gated && mode === "CURVE") {
        // same metadata the plain launch writes - dropping socials/pitch here would make
        // an allowlisted token render bare on its own page
        const meta: Record<string, unknown> = { description: description.trim(), sector, utilityUrl: isUtility ? utilityUrl.trim() : "" };
        if (Object.keys(cleanSoc).length) meta.socials = cleanSoc;
        if (isUtility && pitch.trim()) meta.pitch = pitch.trim();
        if (logo) meta.logo = logo;
        Object.assign(meta, withStandardMeta(meta, { name: name.trim(), symbol: symbol.trim().toUpperCase(), image: logo ? logoUrl : "" }));
        let pid = gatedPresaleId;
        // Recomputing this on a retry would publish a countdown that disagrees with the
        // deadline already written into the vault, so it is captured once and reused.
        const closesAt = gatedDeadline || Math.floor(Date.now() / 1000) + gateMin * 60;
        if (!pid) {
          setGatedDeadline(closesAt);
          setStep("Confirm the allowlisted launch in your wallet…");
          const { id } = await createPresaleClient(
            chain,
            {
              name: name.trim(), symbol: symbol.trim().toUpperCase(),
              metadataURI: `data:application/json;utf8,${JSON.stringify(meta)}`,
              taxBps, lpMode: EVM_LP_MODE,
              launchTaxBps: lb, launchTaxDuration: ld,
              lockDuration: EVM_LOCK_SECONDS,
              category: isUtility ? 1 : 0,
            },
            {
              reservedBps: gateReservedPct * 100,
              perWalletCap: gateCap.trim() || "0",
              deadline: closesAt,
              // anti-dump vest + post-launch public buy cap, now creator-set (were hardcoded 0)
              unlockRamp: gateVestMin * 60,
              maxBuyWindow: gateMaxBuyPct > 0 ? 3600 : 0,
              maxBuyBps: gateMaxBuyPct > 0 ? Math.max(10, Math.round(gateMaxBuyPct * 100)) : 0,
              whitelistOnly: true,
            },
          );
          pid = id.toString();
          setGatedPresaleId(pid);
        }
        // Resume by ADDRESS, not by index: the list is editable between attempts, so a
        // numeric offset would skip wallets it had already reported as uploaded.
        const pending = wl.valid.filter((w) => !uploaded.has(w.toLowerCase()));
        if (pending.length) {
          await setWhitelistClient(chain, pid, pending, true, (done, total, batch, batches) => {
            setUploaded((prev) => {
              const next = new Set(prev);
              pending.slice(0, done).forEach((w) => next.add(w.toLowerCase()));
              return next;
            });
            setStep(`Uploading wallets - batch ${batch}/${batches} (${done}/${total})…`);
          });
        }
        // publish a page so the allowlisted wallets have somewhere to buy
        setStep("Sign the listing…");
        const p = await submitPrelaunch({
          chain, creator: address!, name: name.trim(), symbol: symbol.trim().toUpperCase(), logo,
          description: description.trim(), pitch: isUtility ? pitch.trim() : "", sector,
          socials: cleanSoc as Record<string, string>, launchAt: closesAt, presaleId: pid,
        });
        toast({ kind: "ok", text: `Allowlist open for ${wl.valid.length} wallets.` });
        router.push(`/upcoming/${p.id}`);
        return;
      }

      let launchedToken: string;
      if (isConnected) {
        // The connected-wallet path launches straight on-chain and bypasses the
        // server /api/launch route, so re-check the utility link freshly here (the
        // debounced state can be stale) - utility tokens must be live to launch.
        if (isUtility) {
          const url = utilityUrl.trim();
          const fresh = await fetch(withBase(`/api/utility?url=${encodeURIComponent(url)}`), { cache: "no-store" })
            .then((r) => r.json())
            .catch(() => ({ state: "none" as const }));
          const state = fresh.state ?? (fresh.live ? "live" : "none");
          // Accept the site's own "live", or a server "none" the user's own browser can reach.
          // Only a real "down" (their 404/5xx) blocks - never our failure to reach a live site.
          const ok = state === "live" || (state === "none" && (await clientReachable(url)));
          if (!ok) {
            toast({
              kind: "err",
              text: state === "down" ? "Link returned an error - utility tokens must be live." : "Couldn't reach the link - open it in a new tab to confirm it's live.",
            });
            setBusy(false);
            return;
          }
        }
        // sign the launch with the user's connected wallet
        const meta: Record<string, unknown> = { description: description.trim(), sector, utilityUrl: isUtility ? utilityUrl.trim() : "" };
        if (Object.keys(cleanSoc).length) meta.socials = cleanSoc;
        if (isUtility && pitch.trim()) meta.pitch = pitch.trim();
        if (logo) meta.logo = logo;
        Object.assign(meta, withStandardMeta(meta, { name: name.trim(), symbol: symbol.trim().toUpperCase(), image: logo ? logoUrl : "" }));
        const metadataURI = `data:application/json;utf8,${JSON.stringify(meta)}`;
        const common = {
          name: name.trim(),
          symbol: symbol.trim().toUpperCase(),
          metadataURI,
          category: (isUtility ? 1 : 0) as 0 | 1,
          taxBps,
          lpMode: EVM_LP_MODE as 0 | 1, // always LOCK: no burn, no choice
          launchTaxBps: lb,
          launchTaxDuration: ld,
          quote: activeQuote,
          lockDuration: EVM_LOCK_SECONDS, // always 90 days (every live pad's MIN_LOCK)
        };
        // ATOMIC OPENING BUNDLE. When this is a curve launch WITH a bundle, and this chain's
        // pad is new enough to carry `launchAndBuy`, the launch and every opening leg go in
        // ONE transaction. The two-step path below leaves the token live and buyable between
        // the launch receipt and the bundle tx, which is the exact window a bundle exists to
        // close. Pads deployed before launchAndBuy existed fall back to the two-step path, so
        // this reads the deployed bytecode rather than assuming.
        // 200-wallet bundles: the first `atLaunch` wallets go into the launch tx, the rest into
        // re-quoted, floored follow-up chunks (bundleCap, measured per chain).
        const bundlePlan = bundleOn && canBundle && bundleCap && bundleList.length && bundleTotalWei > 0n
          ? planBundle(bundleList.length, bundleCap)
          : null;
        const useAtomicBundle =
          mode === "CURVE" && bundlePlan !== null && bundlePlan.launch.length > 0
            ? await padSupportsAtomicBundle(chain)
            : false;

        // v4 (tax charged inside the pool) and v2 (tax charged by the token) are each their
        // own launcher contract; everything else goes through the v3 Launchpad with mode 0
        // (instant LP) or 1 (bonding curve).
        // Arc bundle: quote the bundle fee and check USDC for buy + creation fee + bundle fee first.
        const arcFee = !arcDyn && arcV4 && mode === "V3LP" && arcBundle?.sum
          ? await quoteArcBundleFee(chain, arcBundle.sum, address ? getAddress(address) : undefined)
          : null;
        // Community treasury (opt-in): the PENDING treasury is created first (one tx, reused on a retry by the same
        // creator), with every bundle wallet declared as an insider that can never vote.
        let ctTreasury: Address | null = null;
        if (CT_ON && ctOn && arcDyn && arcBundle?.ctUsdc) {
          const launcherAddr = arcNewLaunchLauncherFor(cfg);
          if (!launcherAddr || !address) throw new Error("Connect the creator wallet (community treasury).");
          const me = getAddress(address);
          if (ctPending.current?.creator === me) ctTreasury = ctPending.current.treasury;
          else {
            setStep("Creating the community treasury…");
            ctTreasury = await createPendingTreasury(getAddress(launcherAddr), CT_DEFAULT_CONFIG, ctDisclosureTrim(ctDisc), ctInsiders(arcBundle.legs, me));
            ctPending.current = { creator: me, treasury: ctTreasury };
          }
        }
        const r = useAtomicBundle
          ? await launchAndBuyClient(chain, {
              name: common.name,
              symbol: common.symbol,
              metadataURI: common.metadataURI,
              category: common.category,
              taxBps: common.taxBps,
              lpMode: common.lpMode,
              launchTaxBps: common.launchTaxBps,
              launchTaxDuration: common.launchTaxDuration,
              lockDuration: common.lockDuration,
              holdersBps: taxBps > 0 ? holdersPct * 100 : 0,
              marketingBps: taxBps > 0 ? marketingPct * 100 : 0,
              marketing: marketing.trim(),
              recipients: bundlePlan!.launch.map((i) => getAddress(bundleList[i].address)),
              amounts: bundlePlan!.launch.map((i) => bundleAmtsWei[i]),
            })
          : mode === "DLMM"
          ? await launchDlmmAdapted(chain, {
              name: common.name,
              symbol: common.symbol,
              openMcapUnits: 0n,
              openMcapQuoteRaw: capReading.ok ? capReading.raw : 0n,
              supplyUnits: DLMM_SUPPLY_UNITS,
              graduateAtMultiple: BigInt(dlmmMultiple),
              quote: (activeQuote || quotes[0].address) as `0x${string}`,
            })
          : mode === "V4HOOK"
          ? await launchV4Client(chain, common)
          : mode === "V2PAIR"
            ? await launchV2Client(chain, {
                ...common,
                // V2Launcher only: lpMode 3 (TIMED_PLATFORM, 90 days then the platform) where this
                // launcher supports it, re-read here so the call matches the line shown above.
                lpMode: v2LaunchLpMode(await v2LauncherLocksForPlatform(cfg)),
                lockDuration: EVM_LOCK_SECONDS,
                // The one field no other venue has: the creator's own opening liquidity.
                // Sent as typed, and parsed against the quote's real decimals inside
                // launchV2Client - a float here would round a 6-dp stable wrong.
                quoteAmount: v2Liq.trim(),
                holdersBps: taxBps > 0 ? holdersPct * 100 : 0,
                marketingBps: taxBps > 0 ? marketingPct * 100 : 0,
                marketing: marketing.trim(),
                dividendToken: taxBps > 0 && holdersPct > 0 ? dividend.token : "",
                // Both gated on there being a levy to carve them out of / a vault to pay
                // into, exactly as the sliders are - the form and the call must agree, or a
                // collapsed advanced row could still ship a setting the creator cannot see.
                burnBps: burnOn,
                quoteSkimBps: skimOn,
              })
            : arcPairQuote
              // ArcV4LauncherPair (NEXT_PUBLIC_ARC_PAIR_LAUNCHER): the pool opens against the chosen Uni stock.
              ? await (async () => {
                  // Bundle wallets: typed in USDC; the stock is bought once for the total, then split pro rata (one launch tx).
                  if (arcBundle?.ctUsdc) throw new Error("A community treasury share isn't available on Uni stock pairs yet.");
                  return launchArcV4PairClient(chain, {
                    name: common.name,
                    symbol: common.symbol,
                    metadataURI: common.metadataURI,
                    quote: getAddress(arcPairQuote),
                    openMarketCapUsdc: arcStartCap.trim(),
                    creatorBuyBps: arcDyn ? arcDynBuyBps : 0,
                    creatorSellBps: arcDyn ? arcDynSellBps : 0,
                    initialBuyUsdc: arcBundle?.sum ? "0" : (arcOpeningBuy.trim() || "0"),
                    bundleUsdc: arcBundle?.legs?.length ? { recipients: arcBundle.legs.map((l) => l.to), usdcAmounts: arcBundle.legs.map((l) => l.usdc) } : undefined,
                    allocations: allocs,
                    onStep: setStep,
                    // Uni stock pair tokens are plain ERC-20s (scanner-clean): no holder dividends, so the holders share goes to the creator.
                    split: {
                      holdersPct: 0,
                      marketingPct: arcCreatorTaxOn ? marketingPct : 0,
                      creatorPct: arcCreatorTaxOn ? 100 - marketingPct : 100,
                      marketing: arcCreatorTaxOn && marketingPct > 0 ? marketing : "",
                    },
                    antiSnipe: arcAs ? asInput : undefined,
                  });
                })()
            : arcDyn
              // ArcV4LauncherDyn: directional buy/sell creator tax, fixed at launch. When bundle
              // wallets are present the launch, the opening buy and the per-recipient transfer all
              // go in ONE transaction (launchAndBundle) - one on-chain buyer, split pro-rata.
              ? await launchArcV4DynClient(chain, {
                  name: common.name,
                  symbol: common.symbol,
                  metadataURI: common.metadataURI,
                  openMarketCapUsdc: arcStartCap.trim(),
                  creatorBuyBps: arcDynBuyBps,
                  creatorSellBps: arcDynSellBps,
                  initialBuyUsdc: arcBundle?.sum ? "0" : (arcOpeningBuy.trim() || "0"),
                  allocations: allocs,
                  fetchAllocationPermit: (q) => fetchSupplyAsidePermit(allocPasskey.current, q),
                  onStep: setStep,
                  split: {
                    holdersPct: arcCreatorTaxOn ? holdersPct : 0,
                    marketingPct: arcCreatorTaxOn ? marketingPct : 0,
                    creatorPct: arcCreatorTaxOn ? 100 - holdersPct - marketingPct : 100,
                    marketing: arcCreatorTaxOn && marketingPct > 0 ? marketing : "",
                  },
                  bundle: ctTreasury && arcBundle?.ctUsdc
                    ? ctBundleRecipients(arcBundle.legs, ctTreasury, arcBundle.ctUsdc)
                    : arcBundle?.legs?.length
                    ? { recipients: arcBundle.legs.map((l) => l.to), usdcAmounts: arcBundle.legs.map((l) => l.usdc) }
                    : undefined,
                  antiSnipe: arcAs ? asInput : undefined,
                })
            : arcV4 && mode === "V3LP"
              // ArcV4Launcher: Uniswap v4 pool, on-chain platform fee; the
              // allocation permit is fetched inside, right before the launch is signed.
              ? arcSplit
                ? await launchArcV4SplitClient(chain, {
                  name: common.name,
                  symbol: common.symbol,
                  metadataURI: common.metadataURI,
                  taxBps: common.taxBps,
                  openMarketCapUsdc: arcStartCap.trim(),
                  initialBuyUsdc: arcBuyIn.trim() || "0",
                  allocations: allocs,
                  fetchAllocationPermit: (q) => fetchSupplyAsidePermit(allocPasskey.current, q),
                  onStep: setStep,
                  split: {
                    holdersPct: taxBps > 0 ? holdersPct : 0,
                    marketingPct: taxBps > 0 ? marketingPct : 0,
                    creatorPct: taxBps > 0 ? 100 - holdersPct - marketingPct : 100,
                    marketing: taxBps > 0 && marketingPct > 0 ? marketing : "",
                  },
                })
                : await launchArcV4Client(chain, {
                  name: common.name,
                  symbol: common.symbol,
                  metadataURI: common.metadataURI,
                  taxBps: common.taxBps,
                  openMarketCapUsdc: arcStartCap.trim(),
                  initialBuyUsdc: arcBuyIn.trim() || "0",
                  allocations: allocs,
                  fetchAllocationPermit: (q) => fetchSupplyAsidePermit(allocPasskey.current, q),
                  onStep: setStep,
                })
            : arcV3Ok && mode === "V3LP"
              ? await launchArcV3Client(chain, {
                  name: common.name,
                  symbol: common.symbol,
                  metadataURI: common.metadataURI,
                  taxBps: common.taxBps,
                  lpMode: common.lpMode,
                  launchTaxBps: common.launchTaxBps,
                  launchTaxDuration: common.launchTaxDuration,
                  lockDuration: common.lockDuration,
                  startMarketCapUsdc: arcStartCap,
                  endMarketCapUsdc: arcEndCap,
                  initialBuyUsdc: arcOpeningBuy,
                  allocations: allocs,
                  fetchAllocationPermit: (q) => fetchSupplyAsidePermit(allocPasskey.current, q),
                }, async request => {
                  if (!arcFormMounted.current || arcGeneration !== arcDraftGeneration.current) return false;
                  const accepted = await reviewArcTransaction(request);
                  return accepted && arcFormMounted.current && arcGeneration === arcDraftGeneration.current;
                }, arcController?.signal)
            : atomicV3 && mode === "V3LP"
              // ONE transaction: the token does not exist until the call that also buys it,
              // so there is no block in which the pool is open and the creator has not bought.
              // That gap is not theoretical - a bot took 86% of a 5 USDC canary through it.
              ? await launchAndBuyV3Client(chain, {
                  name: common.name,
                  symbol: common.symbol,
                  metadataURI: common.metadataURI,
                  category: common.category,
                  taxBps: common.taxBps,
                  lpMode: common.lpMode,
                  launchTaxBps: common.launchTaxBps,
                  launchTaxDuration: common.launchTaxDuration,
                  quote: common.quote,
                  lockDuration: common.lockDuration,
                  holdersBps: taxBps > 0 ? holdersPct * 100 : 0,
                  marketingBps: taxBps > 0 ? marketingPct * 100 : 0,
                  marketing: marketing.trim(),
                  baseIn: devBuyWei,
                  openMcapRaw: capReading.ok ? capReading.raw : undefined,
                  allowlistWindow,
                })
            : await launchClient(chain, {
                ...common,
                mode: mode === "CURVE" ? 1 : 0,
                holdersBps: taxBps > 0 ? holdersPct * 100 : 0,
                marketingBps: taxBps > 0 ? marketingPct * 100 : 0,
                marketing: marketing.trim(),
              });
        launchedToken = r.token;
        // EXEMPTION STAGING (anti-snipe pad): the tax-free whitelist, in ONE transaction, before anyone has bought.
        // The creator is added so their own first buy is tax-free too. If it fails the token is still live and
        // fully taxed for everyone; it can be retried only while no buy has landed.
        if (exemptOn && address) {
          setStep(`Confirm the tax-free whitelist (${exempt.wallets.length} wallets) in your wallet…`);
          const who = [...new Map([getAddress(address), ...exempt.wallets].map((w) => [w.toLowerCase(), w as Address])).values()].slice(0, exemptCap);
          const send = () => setPremiumExemptClient(chain, cfg.contracts.launchpad, r.token as Address, who, true);
          try {
            try { await send(); } catch (e1) { if (/reject|denied|cancel/i.test(String((e1 as Error)?.message))) throw e1; await send(); }
            void publishExempt(chain, cfg.contracts.launchpad, r.token as Address, who);
            toast({ kind: "ok", text: `Tax-free whitelist set: ${who.length} wallets. It is now frozen by the first buy.` });
          } catch {
            toast({ kind: "err", text: "Token is live, but the whitelist was NOT set: every buyer pays the anti-snipe tax. You can still set it from the creator wallet until the first buy lands." });
          }
        }
        if (ctTreasury) {
          setStep("Binding the community treasury to the token…");
          const bind = () => bindTreasury(ctTreasury as Address, r.token as Address);
          try { await bind(); } catch { try { await bind(); } catch {
            toast({ kind: "err", text: `Token is live, but binding treasury ${ctTreasury} failed. Call bind(${r.token}) on it from the creator wallet.` });
          } }
          ctPending.current = null;
        }
        // Allowlist the pasted wallets while the window is open (creator-only, chunked).
        // A failed chunk is retried once; anything still failed can be added on the token page.
        if (atomicV3 && mode === "V3LP" && allowlistWindow > 0 && al.wallets.length) {
          const chunks = chunkWallets(al.wallets);
          const send = (who: Address[]) => setAllowlistedClient(chain, r.token as Address, who, true);
          let st: ChunkStatus[] = chunks.map(() => "pending");
          const prog = (x: ChunkStatus[]) => setStep(`Allowlist: ${x.filter((v) => v === "done").length}/${chunks.length} tx…`);
          st = await runAllowlistChunks(chunks, st, send, prog);
          if (st.includes("failed")) st = await runAllowlistChunks(chunks, st, send, prog);
          const n = chunks.reduce((a, c, i) => a + (st[i] === "done" ? c.length : 0), 0);
          toast(n === al.wallets.length
            ? { kind: "ok", text: `Allowlist set: ${n} wallets` }
            : { kind: "err", text: `Allowlist set: ${n} of ${al.wallets.length} wallets. Add the rest on the token page.` });
        }
        if (!arcDyn && arcV4 && mode === "V3LP" && arcBundle?.sum) {
          const tokensOut = (r as { initialTokensOut?: bigint }).initialTokensOut ?? 0n;
          const { legs } = arcBundleSplit(arcBundle.legs, tokensOut);
          setStep("Sending the bundle to its wallets…");
          if (!(await runArcBundle(r.token as Address, legs, [...legs.map(() => "pending" as LegStatus), arcFee?.amount ? "pending" : "sent"], arcFee))) {
            toast({ kind: "err", text: "Token is live. Some bundle transfers failed; retry them below (nothing is re-bought)." });
            setBusy(false); setStep("");
            return;
          }
        }
        // Optional PAID multi-wallet opening bundle (CURVE or base-quoted V3LP). Best-effort: the
        // launch already landed, so a bundle failure never rolls it back - the creator is told.
        if (bundlePlan && bundleCap?.floors && (useAtomicBundle || bundlePlan.launch.length === 0)) {
          // Follow-ups: in order, each re-quoted on live state right before signing, a floor
          // per wallet on chain; the first that fails stops the run (nothing after it is sent).
          const rows = initialProgress(bundlePlan, useAtomicBundle);
          setBundleProgress(rows);
          if (bundlePlan.chunks.length) {
            setStep(`Bundling: ${bundlePlan.chunks.length} follow-up transaction${bundlePlan.chunks.length === 1 ? "" : "s"}…`);
            const addrs = bundleList.map((w) => getAddress(w.address));
            const exec = mode === "CURVE"
              ? curveChunkExec(chain, launchedToken as Address, addrs, bundleAmtsWei, DEFAULT_SLIPPAGE_BPS)
              : v3ChunkExec(chain, launchedToken as Address, addrs, bundleAmtsWei, DEFAULT_SLIPPAGE_BPS);
            const res = await runBundleChunks(rows, exec, setBundleProgress);
            const filled = res.progress.filter((r) => r.status === "done").reduce((a, r) => a + r.wallets.length, 0);
            await payBundleFeeRest(res.progress.filter((r) => r.status === "done").flatMap((r) => r.wallets).reduce((a, i) => a + (bundleAmtsWei[i] ?? 0n), 0n));
            toast(res.ok
              ? { kind: "ok", text: `Launched and bundled across ${filled} wallets in ${res.progress.length} transaction${res.progress.length === 1 ? "" : "s"}` }
              : { kind: "err", text: `Token is live. Bundle stopped after ${filled} of ${bundleList.length} wallets - the failed transaction and everything after it were not bought (see the list).` });
          } else {
            toast({ kind: "ok", text: `Launched and bundled across ${bundlePlan.launch.length} wallets in one transaction` });
          }
        } else if (useAtomicBundle) {
          toast({ kind: "ok", text: `Launched and bundled across ${burners.length} wallets in one transaction` });
        } else if (bundleOn && canBundle && !bundleCap?.floors && burners.length && bundleTotalWei > 0n) {
          try {
            setStep(`Bundling opening buy across ${burners.length} wallets…`);
            const run = mode === "CURVE" ? bundleBuyCurveClient : bundleBuyV3LPClient;
            // The app's bundle fee on top of the token's on-chain fee: 0.3% (lib/appFee.ts) on EVM pads, Arc's 3% on Elysium.
            const bundleFee = await bundleFeeBpsFor(cfg.chainId, getAddress(cfg.contracts.launchpad), APP_SWAP_FEE_BPS);
            await run(chain, { token: launchedToken as Address, recipients: burners.map((b) => getAddress(b.address)), amounts: bundleAmtsWei, feeBps: bundleFee });
            toast({ kind: "ok", text: `Bundled the opening buy across ${burners.length} wallets` });
            await payBundleFeeRest(bundleTotalWei);
          } catch (e: any) {
            toast({ kind: "err", text: `Bundle buy failed: ${e?.shortMessage ?? e?.message ?? "reverted"}. Token is live - buy manually.` });
          }
        }
        if (r.logoStripped) toast({ kind: "err", text: "Logo was too large to store on-chain, launched with the generated icon." });
        // READ BACK THE FEE CONTRACT FROM THE CHAIN'S OWN EVENT. A tuple is encoded
        // positionally, so an ABI in this app that drifts from V2Launcher.LaunchParams does
        // not revert - it lands a token with settings nobody chose, immutably. This costs
        // nothing (the receipt is already here) and is the only moment the mismatch is still
        // cheap to notice.
        const landed = (r as { fees?: { burnBps: number; quoteSkimBps: number } }).fees;
        if (mode === "V2PAIR" && landed && (landed.burnBps !== burnOn || landed.quoteSkimBps !== skimOn)) {
          toast({
            kind: "err",
            text: `Chain recorded ${(landed.burnBps / 100).toFixed(0)}% burn / ${(landed.quoteSkimBps / 100).toFixed(2)}% skim, not ${(burnOn / 100).toFixed(0)}% / ${(skimOn / 100).toFixed(2)}%. Immutable - check before promoting.`,
          });
        }
      } else {
        // Fall back to the server-side dev wallet. Re-checked here and not just at the
        // top of submit(): this is the one call that hands ownership to the platform, so
        // it must be impossible to reach on a chain where that matters, whatever state
        // the form got into between the guard and here (wallet disconnected mid-flow,
        // chain switched under us).
        if (requiresConnectedWallet(cfg)) throw new Error(`Connect a wallet to launch on ${cfg.label}.`);
        // The server route only speaks to the v3 Launchpad.
        if (mode === "V4HOOK") throw new Error("Connect a wallet to launch on Uniswap v4.");
        // v2 also pulls the creator's own opening liquidity, which the shared dev wallet
        // does not have and must never be asked to spend.
        if (mode === "V2PAIR") throw new Error("Connect a wallet to launch a v2 pair - you fund its opening liquidity.");
        const res = await fetch(withBase("/api/launch"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chain,
            name: name.trim(),
            symbol: symbol.trim().toUpperCase(),
            description: description.trim(),
            mode,
            sector,
            utilityUrl: isUtility ? utilityUrl.trim() : "",
            taxBps,
            lpMode: "lock",
            lockDays: EVM_LOCK_DAYS,
            quote: activeQuote,
            socials: cleanSoc,
            launchTaxBps: lb, // already normalized (elevated-with-window only) - same as the connected path
            launchTaxDurationSec: ld,
            holdersBps: taxBps > 0 ? holdersPct * 100 : 0,
            marketingBps: taxBps > 0 ? marketingPct * 100 : 0,
            marketing: marketing.trim(),
            pitch: isUtility ? pitch.trim() : "",
            logo,
          }),
        }).then((r) => r.json());
        if (res.error) throw new Error(res.error);
        launchedToken = res.token;
      }
      // If this came from an Upcoming prelaunch, link the deployed token so its
      // countdown page flips to "Live" and points buyers at the real token.
      if (prelaunchId && launchedToken) {
        try {
          const { launchPrelaunch } = await import("@/lib/client/prelaunch");
          await launchPrelaunch(prelaunchId, launchedToken);
        } catch {
          /* linking is best-effort - the launch already succeeded */
        }
      }
      toast({ kind: "ok", text: `$${symbol.toUpperCase()} launched` });
      // Fire-and-forget: kick off Sourcify source-verification for the new Arc token right now (the /api/arc/verify
      // route submits it off the launcher's verified build), so wallet scanners see verified source without waiting
      // for the first token-page viewer to trigger it. Best-effort; the route also self-heals on first view.
      if (cfg.key === "arc-mainnet" && launchedToken) void fetch(`/api/arc/verify?token=${launchedToken}`).catch(() => {});
      // multi-chain: the creator's token page picks the chosen chains up (through storage: the token page rewrites its
      // URL on load) and walks every chain through route -> seed tokens -> its own pool, resuming on its own
      if (chainsChoice.on && chainsChoice.extra.length) {
        const { savePending } = await import("@/lib/multichain/rollout");
        savePending({ net: cfg.mainnet ? "mainnet" : "testnet", home: Number(cfg.chainId), evm: chainsChoice.extra, poolUsd: chainsChoice.poolUsd, fee: chainsChoice.fee, name: name.trim(), symbol: symbol.trim().toUpperCase(), at: Date.now() });
      }
      if (circleChains && cfg.key === "arc-mainnet" && launchedToken) {
        const { savePendingCircle } = await import("@/components/cctpx/CircleChainsPanel");
        savePendingCircle(launchedToken);
      }
      if (launchedToken) commitLzChoice(launchedToken, chainsChoice.on || circleChains);
      // ?chain=: the token page reads the right network at once (without it, it first asks the all-networks feed, which
      // can't know a token launched seconds ago, and only then falls back to the active chain)
      router.push(`/token/${launchedToken}${cfg.key === "elysium-mainnet" ? `?chain=${cfg.key}` : ""}`);
    } catch (e: any) {
      if (e instanceof ArcV3LaunchError) setArcRecovery(e.message);
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "launch failed" });
      setBusy(false);
      setStep("");
    } finally {
      arcInFlight.current = false;
      if (arcOperation.current === arcController) arcOperation.current = null;
    }
  }

  // The tax timer: step DOWN 5% at a time from the launch tax to the base tax.
  const levels: number[] = [];
  if (antiSnipeOn) {
    for (let v = launchTaxBps; v > taxBps; v -= 500) levels.push(v);
    levels.push(taxBps);
  }
  const perStep = levels.length > 1 ? launchMin / (levels.length - 1) : 0;
  const fmtStep = (m: number) => (m >= 1 ? `${m % 1 === 0 ? m : m.toFixed(1)}m` : `${Math.round(m * 60)}s`);
  const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
  const selectedVenue = venues.find((m) => m.id === mode);
  const selectedVenueReady = mode === "V3LP" ? v3Ok : mode === "CURVE" ? curveOk : mode === "V2PAIR" ? v2Ok : mode === "DLMM" ? dlmmOk : v4Ok;
  // Advanced starts collapsed, but never over a problem: anything inside it that blocks the
  // launch (every one of these is also a `blockReason` or an unusable venue) opens it, and it
  // stays open after the problem clears. Collapsed, its content stays MOUNTED (`hidden`), so
  // state, effects and validation run either way.
  const advAttention = !isMove && ((isDeployed(cfg) && !selectedVenueReady) || dividend.blocked || marketingBad || utilityBlocks || skimNeedsVault
    || (padV4 && mode === "V3LP" && (launchTaxBps > 0 || allowlistWindow > 0))
    || legacyBundlerBlock !== "" || bundleBlock !== ""
    || (arcV3Ok && mode === "V3LP" && (!!arcDynFeeErr || !!asError || !!arcBundle?.error)));
  useEffect(() => { if (advAttention) setAdvOpen(true); }, [advAttention]);
  const advShown = advOpen || advAttention;
  /** the opening-buy card's bundle shortcut: the bundle row lives under Advanced, one click from the buy it extends */
  function openBundle() {
    setBundleOn(true); setOpen((o) => ({ ...o, bundle: true })); setAdvOpen(true);
    requestAnimationFrame(() => document.getElementById("adv-bundle")?.scrollIntoView({ block: "center", behavior: "smooth" }));
  }
  function openMarketType() {
    setAdvOpen(true);
    requestAnimationFrame(() => document.getElementById("adv-market-type")?.scrollIntoView({ block: "start" }));
  }

  return (
    <div className={styles.studio} tabIndex={-1} data-arc-v3-focus-target="">
      {arcTransactionDialog}
      {arcRecovery && <div role="alert" className="mb-5 rounded-xl border border-warn/30 p-4 text-sm"><p className="break-words">{arcRecovery}</p><p className="mt-2 text-mut">Retry is disabled. Verify these transactions and any unused allowance before starting another launch.</p></div>}
      <header className={styles.header}>
        <div>
          <div className={styles.eyebrow}>Launch studio</div>
          <h1>{pro ? "Pro launch" : "Create a token"}</h1>
        </div>
        <span className={styles.network}><span aria-hidden="true" />{cfg.label}</span>
      </header>
      {arcGate === "paused" && <div role="status" className="mb-5 rounded-xl border border-warn/30 p-4 text-sm"><p className="font-medium text-white">{ARC_LAUNCHES_PAUSED} {!ARC_ONLY && <span className="font-normal text-mut">Pick another network to launch now.</span>}</p></div>}

      {!isMove && <nav className={styles.sectionNav} aria-label="Create token sections">
        {PICK_NETWORK && <a href="#token-network"><span aria-hidden="true">01</span> Network</a>}
        <a href="#token-details"><span aria-hidden="true">{stepNo(2)}</span> Token</a>
        <a href="#token-market"><span aria-hidden="true">{stepNo(3)}</span> Market</a>
        <a href="#token-advanced" onClick={() => setAdvOpen(true)}><span aria-hidden="true">{stepNo(4)}</span> Advanced</a>
        <a href="#launch-review" className={styles.reviewLink}>Review <span aria-hidden="true">↗</span></a>
      </nav>}

      {/* Deployers: share your launch and earn 20% of the fees from everyone who trades it. */}

      <div className={clsx(styles.layout, isMove && styles.moveLayout)}>
        <div className={styles.formColumn}>
          {/* network: every chain as a logo tile. Live first; Coming soon chains follow, muted. */}
          {/* Arc-only (lib/arcOnly.ts): one network, so no picker and no multi-chain row. */}
          {PICK_NETWORK && <section id="token-network" tabIndex={-1} className={styles.panel} aria-labelledby="token-network-heading">
            <div className={styles.sectionHeading}><span>01</span><h2 id="token-network-heading">Network</h2></div>
            <NetworkGrid selected={chain} onPick={(n) => pickChain(n.key)} mainnetOnly showSoon={false} />
          </section>}
          {!ARC_ONLY && !isMove && cfg.chainId != null && (
            <section id="token-chains" tabIndex={-1} className={styles.panel} aria-labelledby="token-chains-heading">
              <div className={styles.sectionHeading}><span>01b</span><h2 id="token-chains-heading">Chains</h2></div>
              {MULTICHAIN_LAUNCH_ON
                ? <ChainsPicker homeChainId={Number(cfg.chainId)} value={chainsChoice} onChange={setChainsChoice} homeFeeBps={homeSideBps} />
                : <p className="text-[12px] text-mut">Multi-chain: soon</p>}
            </section>
          )}
          {/* LayerZero (dark behind NEXT_PUBLIC_MULTICHAIN_LZ): never offered beside another bridge for the same token */}
          {cfg.key === "arc-mainnet" && !isMove && <LzCreateOption hyperlaneOn={chainsChoice.on || circleChains} />}
          {cfg.key === "arc-mainnet" && !isMove && (
            <section id="token-circle-chains" tabIndex={-1} className={styles.panel} aria-labelledby="token-circle-chains-heading">
              <div className={styles.sectionHeading}><span>01c</span><h2 id="token-circle-chains-heading">Other chains</h2></div>
              <label className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" checked={circleChains} onChange={(e) => setCircleChains(e.target.checked)} className="mt-0.5" />
                <span>Also on OP, Base and Arbitrum, through Circle. <span className="text-mut">Holders can move it there and back 1:1; you confirm right after launch and pay Circle&apos;s setup fee (about 0.35 USDC in all).</span></span>
              </label>
            </section>
          )}
          {isMove && <MoveCreate cfg={cfg} />}
          {!isMove && (<>
          {/* identity */}
          <section id="token-details" tabIndex={-1} className={styles.panel} aria-labelledby="token-details-heading">
            <div className={styles.sectionHeading}><span>{stepNo(2)}</span><h2 id="token-details-heading">Token</h2></div>
            <div className={styles.uploadRow}>
              <label className={styles.uploadTile}>
                {logo ? <Image src={logo} alt="Your token image" width={80} height={80} unoptimized className="h-20 w-20 rounded-xl object-cover" /> : <span aria-hidden="true" className={styles.uploadGlyph}>+</span>}
                <input aria-label="Upload token logo" type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ""; void onLogoFile(file); }} />
              </label>
              <div>
                <div className="text-sm font-semibold">{logo ? "Token image added" : "Add a token image"}</div>
                <p className={styles.helper}>PNG, JPG, WebP or GIF</p>
                {logo && <button type="button" onClick={() => { setLogo(""); setLogoUrl(""); setLogoErr(""); }} className={styles.textButton}>Remove image</button>}
              </div>
            </div>
            {logoErr && <p role="alert" className="mb-4 text-sm text-danger">{logoErr}</p>}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="token-name" className="label">Name</label>
                <input id="token-name" className="input mt-1.5" placeholder="Your token name" autoComplete="off" required value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
              </div>
              <div>
                <label htmlFor="token-symbol" className="label">Ticker</label>
                <input id="token-symbol" className="input mt-1.5 uppercase" placeholder="TOKEN" autoComplete="off" required spellCheck={false} value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} maxLength={10} />
              </div>
            </div>
          </section>

          {/* market essentials: what it pairs with, where it opens, your opening buy. The venue
              itself is chosen under Advanced (the chain default suits most launches). */}
          <section id="token-market" tabIndex={-1} className={styles.panel} aria-labelledby="market-heading">
            <div className={styles.sectionHeading}><span>{stepNo(3)}</span><h2 id="market-heading">Market</h2></div>
            {/* Arc-only: one venue (Uniswap v4), so there is nothing to name or change up front. */}
            {!(ARC_ONLY && selectedVenueReady) && <div className={styles.venueSummary}>
              <span className="label">Market type</span>
              <span className={styles.venueSummaryValue}>{selectedVenueReady ? (arcV4 && mode === "V3LP" ? "Uniswap v4 pool" : selectedVenue?.title) : "Not available on this network"}</span>
              <button type="button" onClick={openMarketType} className={styles.textButton}>Change</button>
            </div>}
            {selectedVenueReady && selectedVenue?.cost && <p className="mt-2 text-sm text-warn">{selectedVenue.cost}</p>}
            <AdvRow title="Pair with" summary={quoteSymShown} icon={<PairAssetLogo chain={chain} address={activeQuote || quotes[0].address} symbol={quoteSymShown} size={18} />} open={!!open.quote || !!legacyBlock} onToggle={() => toggle("quote")}>
              {/* A long list (a stock-chain like Robinhood carries dozens of pairing assets)
                  gets a filter box + a scroll cap so it stays usable; a short one is just chips.
                  The base asset (index 0) is always shown so it can never be filtered away. */}
              {quotes.length > 10 && (
                <input
                  value={quoteFilter}
                  onChange={(e) => setQuoteFilter(e.target.value)}
                  placeholder={`Search ${quotes.length} pairing assets…`}
                  aria-label="Search pairing assets"
                  className="input mb-2 text-xs"
                  disabled={mode === "CURVE"}
                />
              )}
              {/* Grouped (stables / majors / stocks / memes) with each asset's deepest USDC/ETH
                  pool and ± 2% depth. Only `quotes` - what this venue's contract accepts - are
                  selectable; a group the chain cannot offer says why. */}
              <PairingPicker
                chain={chain}
                chainLabel={cfg.label}
                options={quotes.map((q, i) => ({ address: q.address, symbol: shownSym(q.symbol, q.address), disabled: (mode === "CURVE" || arcUsdcOnly || (arcPairOn && !arcPairable(q.address))) && i !== 0 }))}
                selected={activeQuote || quotes[0].address}
                onSelect={(a) => setQuote(a.toLowerCase() === quotes[0].address.toLowerCase() ? "" : a)}
                report={pairing.report}
                reportError={pairing.error}
                groupReasons={pairingGroupReasons}
                measured={activeQuote && mode !== "CURVE" ? quoteDepth2 : null}
                filter={quoteFilter}
              />
              {activeQuote && mode !== "CURVE" && quoteCap?.oneSided && (
                <p role="alert" className="mt-2 text-[12px] font-semibold text-danger">One-sided pool: money goes in and doesn&rsquo;t come back out. Don&rsquo;t pair against {quoteSym}.</p>
              )}
              {elig && "error" in elig && mode === "V3LP" && (
                <p className="mt-2 text-[12px] text-warn">Couldn&rsquo;t read the allowed pairs. Your pick is checked again before you sign.</p>
              )}
              {legacyBlock && <p className="mt-2 text-[11px] leading-relaxed text-warn">{legacyBlock}</p>}
              {legacyV3 && !legacyBlock && legacyFdvUsd !== null && (
                <p className="mt-2 text-[11px] leading-relaxed text-mut">
                  This chain&rsquo;s launcher opens the pool at a fully diluted value of one {capQuote.symbol}, about $
                  {Math.round(legacyFdvUsd).toLocaleString("en-US")}, and cannot set another price.
                </p>
              )}
              {activeQuote && EQUITY_NAMED.has(quoteSym) && EQUITY_WARNING_CHAINS.has(cfg.key) && (
                <p className="mt-2 text-[11px] leading-relaxed text-warn">
                  {quoteSym} is a third-party token named after a company. Nothing on chain shows an
                  asset behind it, and one key can pause it. You are pairing against that contract, not
                  against the company.
                </p>
              )}
              {mode === "V2PAIR" && <p className="mt-2 text-[12px] text-mut">You deposit this side of the pair.</p>}
            </AdvRow>
            {capOn && (
              <div className="mt-4">
                <CapField id={mode === "DLMM" ? "dlmm-open-mcap" : "open-mcap"} value={openMcap} onChange={setOpenMcap} presets={capPresets} q={capQuoteShown} error={openMcapError} reading={capReading} usd={capUsdField} />
              </div>
            )}
            {atomicV3 && mode === "V3LP" && !arcV3Ok && (
              <div className="mt-4 border-t border-white/[0.08] pt-4">
                <label className="text-[11px] font-medium text-fg" htmlFor="dev-buy">
                  Your opening buy · {capQuoteShown.symbol} <span className="text-mut">(optional)</span>
                </label>
                <div className="amount-box mt-2">
                  <input
                    id="dev-buy"
                    className="amount-input"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0"
                    value={devBuy}
                    onChange={(e) => { const v = e.target.value; if (/^\d*\.?\d*$/.test(v)) setDevBuy(v); }}
                    aria-label={`Your opening buy in ${capQuoteShown.symbol}`}
                  />
                  <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{capQuoteShown.symbol}</span>
                </div>
                {devBuyError && <p className="mt-2 text-[11px] leading-relaxed text-warn">{devBuyError}</p>}
                <p className="mt-2 text-[11px] leading-relaxed text-mut">
                  Bought <strong className="text-fg">in the launch transaction</strong>, so nobody buys ahead of you
                  {quoteWrapsNative ? (capQuoteShown.symbol === cfg.nativeSymbol ? `; paid in ${cfg.nativeSymbol} (wrapped for the pool in the same flow)` : `; missing ${capQuote.symbol} is wrapped from your ${cfg.nativeSymbol}`) : ""}. Leave empty to skip.
                  {devBuyWei > 0n && launchTaxBps > taxBps && (
                    <> You are exempt from your own {(launchTaxBps / 100).toFixed(0)}% anti-snipe tax on this buy.</>
                  )}
                </p>
                {canBundle && (
                  <button type="button" onClick={openBundle} className="mt-2 text-[12px] font-semibold text-acc hover:underline">
                    {bundleOn ? `Bundle: ${bundleWallets} wallets · ${formatAmount(bundleTotalWei, bundleDecimals, 3)} ${cfg.nativeSymbol} →` : "Bundle the opening buy across your wallets →"}
                  </button>
                )}
              </div>
            )}
            {/* Starting cap and first buy live in the Market card (one card, not two). */}
            {arcV3Ok && mode === "V3LP" && (
              <div className="mt-4 border-t border-white/[0.06] pt-4">
                {!ARC_ONLY && <div className="label mb-2">{arcV4 ? "Arc opening" : "Arc opening range"}</div>}
                <div className={clsx("grid gap-2", arcV4 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
                  <label className="text-[11px] text-mut">
                    {arcV4 ? "Starting market cap · $" : "Start cap · USD (USDC)"}
                    <input className="input mt-1 font-mono" inputMode="decimal" value={arcStartCap} onChange={(e) => setArcStartCap(e.target.value)} aria-label={arcV4 ? "Arc opening market cap in USDC" : "Arc start market cap in USDC"} />
                  </label>
                  {!arcV4 && (
                  <label className="text-[11px] text-mut">
                    End cap · USD (USDC)
                    <input className="input mt-1 font-mono" inputMode="decimal" value={arcEndCap} onChange={(e) => setArcEndCap(e.target.value)} aria-label="Arc end market cap in USDC" />
                  </label>
                  )}
                  <label className="text-[11px] text-mut">
                    Your first buy · USDC
                    <input className="input mt-1 font-mono" inputMode="decimal" value={arcBuyIn} readOnly={!!arcBundle?.sum} onChange={(e) => setArcOpeningBuy(e.target.value)} aria-label="Arc atomic opening buy in USDC" />
                  </label>
                </div>
                <p className={clsx("mt-2 text-[11px]", arcConfigError ? "text-danger" : "text-mut")}>
                  {arcV4
                    ? arcConfigError || (ARC_ONLY ? "" : `Uniswap v4 pool from ${ARC_V4_MIN_OPEN_MCAP_USDC.toLocaleString("en-US")} USDC.`)
                    : "Token-only 1% Uniswap V3 range; opening buy executes atomically."}
                </p>
              </div>
            )}
          </section>

          {/* WHAT A CURVE BECOMES WHEN IT GRADUATES, on a chain wired to a v2 venue. Stated
              here because it is not a detail of the graduation, it is a different asset: the
              token starts charging its tax on the leg INTO the pair as well as out of it, so
              the tax finally applies on every route - and the same property makes a plain
              swapExactTokensForTokens sell revert, which most aggregators default to. A
              creator who finds that out from a holder's failed transaction has been told too
              late. Chain-level, so it is honest to show BEFORE the launch; the token page
              shows the same thing per-token off `getLaunch(token).gradV2`. */}
          {mode === "CURVE" && curveGraduatesToV2(cfg) && (
            <div className="glass border-acc2/40 p-4">
              <div className="label mb-1.5">At graduation · {v2DexName(cfg)}</div>
              {/* Cut from two paragraphs to two lines. The fee-on-transfer half is NOT decoration
                  and does not get deleted: a plain swapExactTokensForTokens sell REVERTS on this
                  token, and a holder who finds that out from a failed transaction was told too
                  late. The reasoning behind both facts moved to /terms. */}
              <p className="text-[11px] text-mut">Tax applies on every route, not just this app.</p>
              <p className="mt-1 text-[11px] text-mut">Fee-on-transfer: plain swaps revert, aggregators must use the fee-on-transfer route.</p>
            </div>
          )}

          {/* v2 opening liquidity - REQUIRED, not advanced. A v2 mint is sqrt(a0*a1), so the
              pair opens at the ratio of its two legs and the creator funds one of them. The
              v3 path seeds single-sided and costs nothing, which is exactly why this has to
              be stated on the way in rather than discovered in the wallet popup. */}
          {mode === "V2PAIR" && (
            <div className="glass p-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="label">Opening liquidity · required</span>
                {v2Min && <span className="font-mono text-[11px] text-mut">min {v2Min.text} {quoteSym}</span>}
              </div>
              <div className={clsx("amount-box", v2Liq.trim() && v2Blocks && "!border-danger/60")}>
                <input
                  className="amount-input"
                  inputMode="decimal"
                  autoComplete="off"
                  value={v2Liq}
                  onChange={(e) => setV2Liq(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
                  placeholder="0.0"
                  aria-label={`Opening liquidity in ${quoteSym}`}
                />
                <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[13px] font-semibold text-white">{quoteSym}</span>
              </div>
              {v2QuoteBad ? (
                <p className="mt-1.5 text-sm text-danger">{quoteSym} is not allowed for V2 here. Choose another paired asset under Market.</p>
              ) : (
                <p className="mt-1.5 text-[11px] text-mut">
                  Sets the opening price.
                  {v2Liq.trim() && Number(v2Liq) > 0
                    ? capInUsd
                      ? ` ≈ ${usdPlain(Number(v2Liq) * capPrice.usd!)} of ${quoteSym} at ${usdUnitPrice(capPrice.usd!)}.`
                      : capPrice.status === "unavailable" ? ` USD price unavailable for ${quoteSym}.` : ""
                    : ""}
                </p>
              )}
            </div>
          )}


          {/* ---------------- advanced: ONE disclosure, collapsed by default ----------------
              Hidden, never unmounted, so every setting's state, effects and validation keep
              running. `advAttention` opens it whenever something inside blocks the launch. */}
          <section id="token-advanced" tabIndex={-1} className={styles.panel} aria-labelledby="advanced-heading">
            <h2 id="advanced-heading" className={styles.advancedHeading}>
              <button type="button" onClick={() => setAdvOpen(!advShown)} aria-expanded={advShown} aria-controls="advanced-body" className={styles.advancedToggle}>
                <span className={styles.stepNo}>{stepNo(4)}</span>
                <span>Advanced</span>
                {tweaked > 0 && <span className={styles.settingCount}>{tweaked} changed</span>}
                {advAttention && <span className={styles.attention}>Needs attention</span>}
                <span className={styles.advancedOptional}>{advShown ? "Hide" : "Show"}</span>
                <span className={clsx("shrink-0 text-mut transition-transform duration-150", advShown && "rotate-180")}><CaretDown size={12} /></span>
              </button>
            </h2>
            <div id="advanced-body" hidden={!advShown}>
              {/* Arc launcher: creator tax, anti-snipe and the opening bundle, moved here from the Arc opening box
                  (owner 2026-11-02: name, ticker, image and Launch up front; the rest under Advanced). */}
              {arcV3Ok && mode === "V3LP" && (arcDyn || arcAs || arcV4) && (
              <div className={styles.advGroup}>
                <div className={styles.groupLabel}>Taxes and bundle</div>
              {/* Dynamic-fee launcher: a SEPARATE buy and sell creator tax, set at launch and then
                  immutable. The platform fee per side is the launcher's live default (shown, not set
                  here). Both are capped so platform + creator <= 10% on each side. */}
              {arcDyn && (
                <div className="mt-3 rounded-xl border border-white/[0.08] p-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="label">Creator tax · buy / sell</span>
                    <span className="chip border-warn/30 bg-warn/10 text-[10px] text-warn">fixed at launch</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {([["buy", arcDynBuyBps, setArcDynBuyBps], ["sell", arcDynSellBps, setArcDynSellBps]] as const).map(([side, bps, set]) => (
                      <div key={side}>
                        <label className="text-[11px] capitalize text-mut">
                          {side} · %
                          <input
                            className="input mt-1 w-full font-mono" inputMode="decimal"
                            value={bps ? String(bps / 100) : ""}
                            placeholder="0"
                            onChange={(e) => {
                              const v = e.target.value.trim();
                              if (v === "") { set(0); return; }
                              if (!/^\d{0,2}(?:\.\d{0,2})?$/.test(v)) return;
                              set(Math.min(Math.round(Number(v) * 100), ARC_MAX_FEE_BPS_SIDE));
                            }}
                            aria-label={`Creator ${side} tax percent`}
                          />
                        </label>
                      </div>
                    ))}
                  </div>
                  {arcDynFeeErr && <p className="mt-2 text-[11px] text-danger">{arcDynFeeErr}</p>}
                </div>
              )}
              {/* Anti-snipe launcher (NEXT_PUBLIC_ARC_AS=1): optional per-launch overrides, collapsed. Blank = the
                  on-chain owner default (an opening premium on buys that decays to 0, paid to the platform). */}
              {arcAs && (
                <details className="mt-3 rounded-xl border border-white/[0.08] p-3" open={!!asError}>
                  <summary className="label cursor-pointer select-none">Anti-snipe (advanced)</summary>
                  <p className="mt-2 text-[11px] text-mut">
                    Early buys pay an extra opening premium that falls to 0 over the window, then only the normal fee applies.
                    Leave blank for the platform default (30% over 5 minutes). Paid to the platform.
                  </p>
                  <div className="mt-2 grid grid-cols-3 gap-3">
                    <label className="text-[11px] text-mut">
                      Opening premium · %
                      <input className="input mt-1 w-full font-mono" inputMode="decimal" placeholder="default" value={asPremiumPct}
                        onChange={(e) => setAsPremiumPct(e.target.value)} aria-label="Anti-snipe opening premium percent (0-50)" />
                    </label>
                    <label className="text-[11px] text-mut">
                      Window · seconds
                      <input className="input mt-1 w-full font-mono" inputMode="numeric" placeholder="default" value={asWindowSecs}
                        onChange={(e) => setAsWindowSecs(e.target.value)} aria-label="Anti-snipe opening window in seconds (30-259200)" />
                    </label>
                    <label className="text-[11px] text-mut">
                      Min opening buy · USDC
                      <input className="input mt-1 w-full font-mono" inputMode="decimal" placeholder="off" value={asMinBuy}
                        onChange={(e) => setAsMinBuy(e.target.value)} aria-label="Minimum opening buy in USDC" />
                    </label>
                  </div>
                  <p className="mt-1 text-[10px] text-mut">Premium 0-50% · window 30 s to 3 days · fixed at launch.</p>
                  {asError && <p className="mt-2 text-[11px] text-danger">{asError}</p>}
                </details>
              )}
              {arcV4 && (
                <label className="mt-2 flex items-center gap-2 text-[11px] text-mut">
                  <input type="checkbox" checked={arcBundleOn} disabled={!!arcBundleRun} onChange={(e) => setArcBundleOn(e.target.checked)} /> Bundle
                </label>
              )}
              {CT_ON && arcDyn && arcBundleOn && (
                <div className="mt-2 rounded-lg border border-line p-2.5" data-testid="ct-optin">
                  <label className="flex items-center gap-2 text-[11px] text-fg">
                    <input type="checkbox" checked={ctOn} disabled={busy} onChange={(e) => setCtOn(e.target.checked)} />
                    Put part of the bundle in a community treasury (holders vote on every sale)
                  </label>
                  {ctOn && (
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <label className="text-[11px] text-mut">Treasury share · USDC of the opening buy
                        <input className="input mt-1 w-full font-mono" inputMode="decimal" value={ctUsdcIn} onChange={(e) => setCtUsdcIn(e.target.value)} aria-label="Community treasury share in USDC" />
                      </label>
                      <label className="text-[11px] text-mut">Your name or initials (optional, public)
                        <input className="input mt-1 w-full" value={ctDisc.creatorName} onChange={(e) => setCtDisc({ ...ctDisc, creatorName: e.target.value })} />
                      </label>
                      <label className="text-[11px] text-mut">Your role (optional, public)
                        <input className="input mt-1 w-full" value={ctDisc.creatorRole} onChange={(e) => setCtDisc({ ...ctDisc, creatorRole: e.target.value })} placeholder="founder, dev, …" />
                      </label>
                      <label className="text-[11px] text-mut">Link to a longer statement (optional)
                        <input className="input mt-1 w-full" value={ctDisc.uri} onChange={(e) => setCtDisc({ ...ctDisc, uri: e.target.value })} placeholder="https:// or ipfs://" />
                      </label>
                      <label className="text-[11px] text-mut sm:col-span-2">What the treasury is for (optional, public)
                        <input className="input mt-1 w-full" value={ctDisc.bundleNote} onChange={(e) => setCtDisc({ ...ctDisc, bundleNote: e.target.value })} placeholder="listings, audits, marketing…" />
                      </label>
                      <p className="text-[10px] leading-snug text-mut sm:col-span-2">
                        Adds one transaction before the launch. The treasury&apos;s tokens can only be sold or sent when holders vote for it
                        (3% of supply FOR, 1-day delay, 3-day vote, 2-day timelock, max 25% per proposal); proceeds go only to the payee named in
                        the proposal. You and your bundle wallets cannot vote. It is shown on the token page as creator-funded; bundle wallets
                        keep their DEV label. Everything above is recorded on-chain.
                      </p>
                    </div>
                  )}
                </div>
              )}
              {arcV4 && (arcBundleOn || arcBundleRun) && (
                <ArcBundle rows={arcBundleRows} setRows={setArcBundleRows} pct={arcBundlePct} setPct={setArcBundlePct}
                  total={arcBundleTotalIn} setTotal={setArcBundleTotalIn} sum={arcBundle?.sum ?? null} error={arcBundle?.error ?? null} fee={arcBundleRun?.fee?.amount ?? arcBundleFeeShown}
                  atomic={arcDyn}
                  disabled={busy || !!arcBundleRun} run={arcBundleRun}
                  onRetry={() => arcBundleRun && runArcBundle(arcBundleRun.token, arcBundleRun.legs, arcBundleRun.status, arcBundleRun.fee).then((ok) => ok && router.push(`/token/${arcBundleRun.token}`))} />
              )}
              </div>
              )}
              <div id="adv-market-type" className={styles.advGroup}>
                <div className={styles.groupLabel}>Market type</div>
            {/* Only the market types this network can launch right now; nothing greyed out. */}
            {liveVenues.length === 0 && <p className={styles.helper}>{arcGate === "paused" ? ARC_LAUNCHES_PAUSED : `No market type is available on ${cfg.label} yet.`}</p>}
            {liveVenues.length > 0 && <div className="grid grid-cols-2 gap-2">
              {liveVenues.map((m) => {
                const arcOff = venueOff(m.id) && (arcGate === "paused" || arcGate === "v4");
                const off = venueOff(m.id);
                const on = mode === m.id;
                const readiness = m.id === "V2PAIR" ? v2Ready : m.id === "V4HOOK" ? v4Ready : null;
                const why = arcOff
                  ? (arcGate === "paused" ? ARC_LAUNCHES_PAUSED : ARC_V4_ONLY)
                  : m.id === "V2PAIR"
                  ? v2Why
                  : m.id === "DLMM"
                    ? dlmmWhy
                  : m.id === "V4HOOK"
                    ? v4Why
                    : m.id === "CURVE" && !curveOk
                      ? curveWhy
                      : m.id === "V3LP" && v3lpOff
                        ? `Off on ${cfg.label}: every trade of a new token here pays the platform fee on-chain, on any app, and a v3 pool cannot charge it on sells. Launch on the bonding curve, which graduates to a ${dexName} pair.`
                      : v3Ok
                        ? ""
                        : `The v3 launchpad is not deployed on ${cfg.label}.`;
                const status = readiness?.state === "audit-blocked"
                  ? "audit"
                  : readiness?.state === "deployable"
                    ? "deploy"
                    : "n/a";
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={off}
                    onClick={() => pickMode(m.id)}
                    aria-pressed={on}
                    aria-label={off ? `${m.title} - ${why}` : m.title}
                    className={clsx(
                      styles.venue,
                      off ? styles.venueDisabled : on ? styles.venueSelected : "hover:border-white/20",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span className="flex items-center gap-2 text-sm font-semibold"><m.Icon size={16} /> {m.title}</span>
                      {on && !off && <span className={clsx("ml-auto grid h-4 w-4 shrink-0 place-items-center rounded-full", m.accent === "acc" ? "bg-acc text-ink" : "bg-acc2 text-white")}><Check size={10} /></span>}
                      {off && <span className="chip ml-auto border-white/10 bg-white/[0.04] text-mut">{status}</span>}
                    </div>
                  </button>
                );
              })}
            </div>}
            {liveVenues.length > 0 && <p className={styles.helper}>{selectedVenueReady ? selectedVenue?.blurb : "Pick a market type."}</p>}
            {mode === "DLMM" && (
              <div className="mt-3 rounded-xl border border-white/[0.07] bg-white/[0.015] px-3 py-2.5">
                <div className="label mb-2">Graduate at</div>
                <div className="flex items-center gap-1.5">
                  {[2, 4, 10, 25, 50].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setDlmmMultiple(m)}
                      aria-pressed={dlmmMultiple === m}
                      className={clsx(
                        "flex-1 rounded-lg border py-1.5 text-[13px] font-semibold transition",
                        dlmmMultiple === m ? "border-acc/60 bg-acc/10 text-acc" : "border-white/[0.08] text-mut hover:border-white/20",
                      )}
                    >
                      {m}x
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-[10px] leading-relaxed text-mut">
                  The curve runs from your opening cap to{" "}
                  <span className="font-mono text-fg">
                    {capReading.ok
                      ? capInUsd
                        ? `${usdPlain(rawToUsd(capReading.raw * BigInt(dlmmMultiple), capPrice.usd!, capQuote.decimals))} (≈ ${formatCap(capReading.raw * BigInt(dlmmMultiple), capQuote)})`
                        : formatCap(capReading.raw * BigInt(dlmmMultiple), capQuote)
                      : `${dlmmMultiple}x`}
                  </span>
                  , then migrates into the bin pool. Buy fee: 3% falling to 0.25% over ten minutes. <LearnMore to="dlmm" />
                </p>
              </div>
            )}
              </div>
              <div className={styles.advGroup}>
                <div className={styles.groupLabel}>Description and links</div>
            <div className="mb-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="token-description" className="label">Description <span className={styles.optional}>optional</span></label>
                <span className={styles.counter}>{description.length}/160</span>
              </div>
              <textarea id="token-description" className="input mt-2 resize-y" rows={2} placeholder="A little about your token." value={description} onChange={(e) => setDescription(e.target.value)} maxLength={160} />
            </div>
            <AdvRow title="Add links" summary={socialCount ? `${socialCount} added` : "optional"} open={!!open.socials} onToggle={() => toggle("socials")}>
              <div className="grid gap-3 sm:grid-cols-2">
                {SOCIAL_FIELDS.map((f) => (
                  <label key={f.key} className="flex items-center gap-2 rounded-xl border border-white/[0.08] px-3 focus-within:border-acc/50">
                    <f.Icon size={16} />
                    <input className="min-w-0 w-full bg-transparent py-3 text-sm outline-none placeholder:text-mut/60" inputMode="url" autoCapitalize="none" spellCheck={false} placeholder={f.ph} value={socials[f.key]} onChange={(e) => setSocials((s) => ({ ...s, [f.key]: e.target.value }))} maxLength={200} aria-label={f.label} />
                  </label>
                ))}
              </div>
            </AdvRow>
              </div>
              <div className={styles.advGroup}>
            <label className="label" htmlFor="token-sector">Category</label>
            <select id="token-sector" value={sector} onChange={(e) => pickSector(e.target.value as SectorId)} className="input mt-2">
              {SECTORS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>

            {isUtility && (
              <div className="mt-3">
                <div className="flex items-center justify-between">
                  <label htmlFor="project-link" className="label">Project link · required</label>
                  {validUrl && (
                    <span
                      className={clsx(
                        "chip",
                        linkCheck === "live" ? "border-up/40 bg-up/10 text-up" : linkCheck === "down" ? "border-down/40 bg-down/10 text-down" : "border-white/10 bg-white/[0.04] text-mut",
                      )}
                    >
                      <span className={clsx("h-1.5 w-1.5 rounded-full", linkCheck === "live" ? "bg-up" : linkCheck === "down" ? "bg-down" : "bg-mut")} />
                      {linkCheck === "checking" ? "checking…" : linkCheck === "live" ? "live" : linkCheck === "down" ? "offline" : "unconfirmed"}
                    </span>
                  )}
                </div>
                <input id="project-link" className="input mt-1.5" inputMode="url" autoCapitalize="none" spellCheck={false} required placeholder="https://yourapp.xyz" value={utilityUrl} onChange={(e) => setUtilityUrl(e.target.value)} maxLength={200} />
              </div>
            )}

            {/* Dyn launcher: the single symmetric slider is replaced by the directional buy/sell
                creator-tax controls in the Arc opening box above. */}
            {!arcDyn && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="label">Creator tax</span>
                <span className="font-mono text-sm font-bold text-acc">{(taxBps / 100).toFixed(2)}%</span>
              </div>
              <input type="range" min={0} max={cap} step={25} value={taxBps} onChange={(e) => setTaxBps(Number(e.target.value))} aria-label="Creator tax percent" aria-valuetext={pct(taxBps)} className="w-full accent-acc" />
              <div className="mt-1 flex justify-between text-[10px] text-mut">
                <span>0%</span>
                <span>max {cap / 100}%</span>
              </div>
              {/* The one line a creator loses money by not reading: on v3 the sell tax is
                  ours to skim only when the sell comes through this app. */}
              {taxBps > 0 && (
                mode === "V4HOOK" ? (
                  <p className="mt-2 text-[11px] text-acc">Charged inside the pool - every buy and every sell pays, on any route.</p>
                ) : mode === "V2PAIR" ? (
                  <p className="mt-2 text-sm text-acc">Charged on buys and sells in this pool. Other pools are not taxed.</p>
                ) : (
                  <p className="mt-2 text-[11px] text-warn">Every buy pays. Sells pay only in-app - Uniswap/aggregators pay 0%.</p>
                )
              )}
            </div>
            )}
              </div>
              {/* No LP choice: every EVM launch locks its LP for 90 days, then the platform holds it.
                  Stated once, beside the launch button (EVM_LP_LINE). */}
              {atomicV3 && mode === "V3LP" && (
                <div className={styles.advGroup}>
                <label className="block text-[11px] font-medium text-fg" htmlFor="allow-mins">
                  Allowlist window · minutes <span className="text-mut">(optional)</span>
                </label>
                <input
                  id="allow-mins"
                  className="input mt-1.5 w-full font-mono"
                  inputMode="decimal"
                  placeholder="0"
                  value={allowMins}
                  onChange={(e) => { const v = e.target.value; if (/^\d*$/.test(v)) setAllowMins(v); }}
                  aria-label="Allowlist window in minutes"
                />
                <p className="mt-2 text-[11px] leading-relaxed text-mut">
                  {allowlistWindow > 0
                    ? `Only wallets you allowlist (you included) may buy for the first ${Math.round(allowlistWindow / 60)} min; selling is never blocked. Max 60 min, can be ended early, never extended.`
                    : "Open to everyone from the first block."}
                </p>
                {allowlistWindow > 0 && (
                  <>
                    <label className="mt-3 block text-[11px] font-medium text-fg" htmlFor="allow-wallets">
                      Allowlisted wallets <span className="text-mut">({al.wallets.length}{al.overMax ? `, max ${ALLOWLIST_MAX}` : ""})</span>
                    </label>
                    <textarea id="allow-wallets" className="input mt-1.5 h-24 w-full font-mono text-[11px]" placeholder="0x… one per line" value={alText} onChange={(e) => setAlText(e.target.value)} />
                    {al.badCount > 0 && <p className="mt-1 text-[11px] text-warn">Skipped {al.badCount}: {al.bad.join(", ")}</p>}
                  </>
                )}
                </div>
              )}
              <div className={styles.advGroup}>
            <div className={styles.advancedToolbar}>
              <span>Tax and launch extras</span>
              <button type="button" onClick={resetFeeExtras} disabled={!hasFeeExtras || busy || !!gatedPresaleId} title="Reset tax allocation, dividend asset, burn, skim and launch tax only. Keeps your base tax, bundle wallets and allowlist." className={styles.resetButton}>Reset fee extras</button>
            </div>
            <AdvRow
              title="Tax split"
              summary={!taxOn ? "no tax" : mode === "V4HOOK" || (arcV3Ok && !arcSplitUi) ? "you 100%" : `you ${100 - splitPct}%${holdersPct ? ` · holders ${holdersPct}%` : ""}${marketingPct ? ` · mkt ${marketingPct}%` : ""}`}
              // Force-open while a dividend choice is unresolved OR the marketing wallet is
              // malformed. The launch button is disabled until either clears, and collapsing
              // the row would unmount the only control that can clear it - a dead end with no
              // way back but a page reload. `marketingBad` was the live version of that bug:
              // type half an address, collapse this row, and the launch button greys out with
              // its own caption still reading "Your wallet signs and pays gas", the red inline
              // error unmounted with the input, and nothing anywhere on the page naming the
              // problem. The caption below now names it too - both halves are needed, since a
              // reason you cannot act on is only half a fix.
              open={!!open.split || dividend.blocked || marketingBad}
              onToggle={() => toggle("split")}
            >
              {!taxOn ? (
                <p className="text-[11px] text-mut">Set a creator tax first.</p>
              ) : mode === "V4HOOK" ? (
                <p className="text-[11px] text-mut">v4 pays the whole tax to one treasury.</p>
              ) : arcV3Ok && !arcSplitUi ? (
                <p className="text-[11px] text-mut">Arc pays the whole creator tax to your wallet.</p>
              ) : (
                <>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-xl border border-white/[0.08] p-2.5">
                      <div className="text-[11px] text-mut">Creator (you)</div>
                      <div className="font-mono text-lg font-bold text-acc">{100 - splitPct}%</div>
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between text-[11px]"><span className="text-mut">Holders</span><span className="font-mono font-bold text-acc2">{holdersPct}%</span></div>
                      <input
                        type="range" min={0} max={arcPairQuote ? 0 : 100 - marketingPct} step={5} value={holdersPct} disabled={!!arcPairQuote}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setHoldersPct(v);
                          // Dropping holders to 0 turns dividends off entirely, so any
                          // half-made choice of asset goes with it - otherwise the picker
                          // unmounts still holding `blocked` and freezes the launch button.
                          // The buy-side skim goes with it for a harder reason: with no
                          // holders' share the launcher creates no vault, and it reverts
                          // (SkimWithoutVault) rather than launch a dividend that cannot pay.
                          if (v === 0) {
                            setDividend({ token: "", blocked: false });
                            setSkimBps(0);
                          }
                        }}
                        aria-label="Holders dividend share" aria-valuetext={`${holdersPct}% of creator tax`} className="w-full accent-acc2"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between text-[11px]"><span className="text-mut">Marketing</span><span className="font-mono font-bold text-warn">{marketingPct}%</span></div>
                      <input type="range" min={0} max={100 - holdersPct} step={5} value={marketingPct} onChange={(e) => setMarketingPct(Number(e.target.value))} aria-label="Marketing share" aria-valuetext={`${marketingPct}% of creator tax`} className="w-full accent-warn" />
                    </div>
                  </div>
                  {arcAs && holdersPct > 0 && (
                    <p className="mt-2 text-[11px] text-mut">Holders claim their dividends on /dividends. Dividends left unclaimed for 90 days after a holder&apos;s last claim can be sent to the platform wallet; this is shown on the token page.</p>
                  )}
                  {marketingPct > 0 && (
                    <>
                      <input className={clsx("input mt-3", marketingBad && "border-danger/60")} placeholder="Marketing wallet (0x… - blank = none)" value={marketing} onChange={(e) => setMarketing(e.target.value)} maxLength={42} aria-label="Marketing wallet" autoCapitalize="none" spellCheck={false} aria-invalid={marketingBad} aria-describedby={marketingBad ? "marketing-wallet-error" : undefined} />
                      {marketingBad && <p id="marketing-wallet-error" className="mt-1 text-[11px] text-danger">Enter a valid 0x… address, or leave blank.</p>}
                    </>
                  )}
                  {/* ── WHAT A NON-V2 LAUNCH ACTUALLY PAYS ITS HOLDERS IN ──────────────
                      `DividendPicker` renders under V2PAIR ONLY, and that is not an oversight
                      to be closed by rendering it everywhere: `launchClient` - the v3
                      Launchpad path that CURVE and V3LP both take - has no payout-asset field
                      at all, so a picker here would collect a choice the launch transaction
                      cannot carry. The choice is real, it is just POST-launch, on the vault.

                      What used to be here was one line about sells routed outside the app,
                      which is true of V3LP and says nothing about the two things a CURVE
                      creator has to know. Both are measured in
                      contracts/test/CurvePayoutAsset.t.sol against the live pad:
                        • pre-graduation the money arrives on the QUOTE side (the sell tax is
                          taken in base), post-graduation it arrives on the TOKEN side only -
                          and `distribute()` pays the token side only when `taxTokenToHolders`
                          is on. Off, the dividend stops at graduation, silently;
                        • post-graduation the conversion starts from the LAUNCH TOKEN, whose
                          only pool is the pair against the quote. An asset with no plain v2
                          route from there is unreachable for ever - on BNB Chain that is
                          NVDAB, AAPLB, GOOGLB, MSFTB, METAB and QQQB, six of the ten curated
                          equities, every one of which the v3 adapter reaches BEFORE
                          graduation and none of which it can reach after. */}
                  {arcSplitUi && (
                    <p className="mt-2 text-[11px] text-mut">
                      Enforced on-chain by the launch&apos;s split vault: holders earn a balance-weighted share (USDC and token), claimable on the token page. A marketing share needs a marketing wallet. A blocked payee&apos;s share is held for it, never lost.
                    </p>
                  )}
                  {holdersPct > 0 && mode !== "V2PAIR" && !arcSplitUi && (
                    <div className="mt-2 space-y-1 text-[11px] text-mut">
                      <p className="text-warn">
                        {mode === "CURVE"
                          ? `Holders are paid in ${quoteSym}. A different payout asset is not a launch-time choice on this venue.`
                          : `Holders are paid in ${quoteSym}. Sells routed outside this app pay nothing in.`}
                      </p>
                      <p>
                        Another payout asset can be set after launch (RewardsVault <span className="font-mono text-fg/70">setSwapper</span>, <span className="font-mono text-fg/70">setRewardToken</span>)
                        {mode === "CURVE" ? <>; on a curve it needs <span className="font-mono text-fg/70">includeTokenTax: true</span> or payouts stop at graduation</> : null}. <LearnMore to="tax" />
                      </p>
                    </div>
                  )}
                  {holdersPct > 0 && mode === "V2PAIR" && (
                    <div className="mt-3 border-t border-white/[0.06] pt-3">
                      <DividendPicker
                        chain={chain}
                        quoteSymbol={quoteSym}
                        quoteAddress={v2Quote}
                        available={divOk}
                        unavailableReason={`Only ${quoteSym} on ${cfg.label}.`}
                        value={dividend}
                        onChange={setDividend}
                      />
                    </div>
                  )}
                  
                </>
              )}
            </AdvRow>

            {/* ── the two v2-only levers ────────────────────────────────────────────────
                Only rendered on the v2 venue, because only V2LaunchToken has anywhere to
                put them: the burn rides the same transfer hook as the tax, and the skim is
                read off the token by V2DividendRouter. Both are fixed at construction and
                have no setter anywhere, so what a creator picks here is what the token
                charges for the rest of its life. */}
            {mode === "V2PAIR" && (
              <AdvRow
                title="Burn a share of your tax"
                summary={burnOn > 0 ? `${(burnOn / 100).toFixed(0)}% of your tax burned` : "off"}
                open={!!open.burn}
                onToggle={() => toggle("burn")}
              >
                {taxBps === 0 ? (
                  <p className="text-[11px] text-mut">Set a creator tax first - the burn is carved out of it.</p>
                ) : (
                  <>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-sm text-mut">Of every levy collected</span>
                      <span className="font-mono text-sm font-bold text-warn">{burnBps > 0 ? `${(burnBps / 100).toFixed(0)}%` : "off"}</span>
                    </div>
                    <input
                      type="range" min={0} max={V2_MAX_BURN_BPS} step={250} value={burnBps}
                      onChange={(e) => setBurnBps(Number(e.target.value))}
                      aria-label="Share of the creator tax burned" aria-valuetext={`${pct(burnBps)} of creator tax`} className="w-full accent-warn"
                    />
                    <div className="mt-1 flex justify-between text-[10px] text-mut">
                      <span>off</span>
                      <span>max {V2_MAX_BURN_BPS / 100}%</span>
                    </div>
                    {/* Two paragraphs became one line. The load-bearing half is that the burn
                        comes out of the CREATOR's share, not the trader's - everything else
                        (where it goes, why the cap exists, how to burn harder) was reasoning a
                        creator does not need at the moment they move a slider. */}
                    <p className="mt-2 text-[11px] text-mut">
                      Burned from <b>your</b> share on every taxed trade. Traders pay the same either way.
                      {splitPct > 0 && " Holders and marketing take what is left."}
                    </p>
                  </>
                )}
              </AdvRow>
            )}

            {mode === "V2PAIR" && (
              <AdvRow
                title="Buy-side dividend skim"
                summary={!skimOk ? "unavailable" : skimOn > 0 ? `${(skimOn / 100).toFixed(2)}% of each buy` : "off"}
                open={!!open.skim || skimNeedsVault}
                onToggle={() => toggle("skim")}
              >
                {!skimOk ? (
                  <p className="text-[11px] text-mut">{skimWhy}</p>
                ) : holdersPct === 0 ? (
                  <p className="text-[11px] text-mut">Give holders a share of the tax first.</p>
                ) : (
                  <>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-sm text-mut">Of the {quoteSym} each buy brings in</span>
                      <span className="font-mono text-sm font-bold text-acc2">{skimBps > 0 ? `${(skimBps / 100).toFixed(2)}%` : "off"}</span>
                    </div>
                    <input
                      type="range" min={0} max={V2_MAX_QUOTE_SKIM_BPS} step={25} value={skimBps}
                      onChange={(e) => setSkimBps(Number(e.target.value))}
                      aria-label="Buy-side dividend skim percent" aria-valuetext={`${pct(skimBps)} of each buy`} className="w-full accent-acc2"
                    />
                    <div className="mt-1 flex justify-between text-[10px] text-mut">
                      <span>off</span>
                      <span>max {V2_MAX_QUOTE_SKIM_BPS / 100}%</span>
                    </div>
                    <p className="mt-2 text-[11px] text-mut">All of it goes to holders. Cannot be redirected.</p>
                    {/* The tradeoff, at the control, not in a FAQ. This is the honest half of
                        the pitch: it is the only dividend that never sells the token, and it
                        is the only lever here that a route can dodge. */}
                    <SkimLine skimBps={skimBps} quoteSymbol={quoteSym} dex={dexName} />

                  </>
                )}
              </AdvRow>
            )}

            <AdvRow
              title="Anti-snipe launch tax"
              summary={antiSnipeOn ? `${pct(launchTaxBps)} → ${pct(taxBps)} · ${launchMin}m` : "off"}
              open={!!open.snipe || (padV4 && mode === "V3LP" && launchTaxBps > 0)}
              onToggle={() => toggle("snipe")}
            >
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-sm text-mut">Starting tax</span>
                <span className="font-mono text-sm font-bold text-warn">{antiSnipeOn ? pct(launchTaxBps) : "off"}</span>
              </div>
              <input type="range" min={0} max={snipeMax} step={quoteSnipe ? 10 : 100} value={Math.min(launchTaxBps, snipeMax)} onChange={(e) => setLaunchTaxBps(Number(e.target.value))} aria-label="Anti-snipe launch tax percent" aria-valuetext={antiSnipeOn ? pct(launchTaxBps) : "Off"} className="w-full accent-warn" />
              <div className="mt-1 flex justify-between text-[10px] text-mut">
                <span>off</span>
                <span>max {snipeMax / 100}%{quoteSnipe ? `, paid in ${cfg.nativeSymbol}` : ""}</span>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-sm text-mut">Decays over</span>
                <div className="flex items-center gap-2">
                  <input type="number" min={1} max={snipeMaxMin} value={launchMin} onChange={(e) => setLaunchMin(Math.min(snipeMaxMin, Math.max(1, Number(e.target.value) || 1)))} className="input w-20 text-right" aria-label="Launch tax window in minutes" />
                  <span className="text-sm text-mut">min</span>
                </div>
              </div>
              {levels.length > 1 && (
                <div className="mt-3">
                  {/* NOT the .label class here: it uppercases, which turns "2.5m" (minutes)
                      into "2.5M" and reads as millions. */}
                  <div className="mb-1.5 text-[11px] text-mut">Steps down every {fmtStep(perStep)}</div>
                  <div className="flex flex-wrap items-center gap-1">
                    {levels.map((v, i) => (
                      <span key={i} className="flex items-center gap-1">
                        <span className={`chip ${i === levels.length - 1 ? "border-up/40 bg-up/10 text-up" : "border-warn/40 bg-warn/10 text-warn"}`}>{(v / 100).toFixed(0)}%</span>
                        {i < levels.length - 1 && <span className="text-mut">→</span>}
                      </span>
                    ))}
                  </div>
                  {!quoteSnipe && <p className="mt-2 text-[11px] text-mut">Also holds through the first 2% of volume.</p>}
                </div>
              )}
              {quoteSnipe && antiSnipeOn && (
                <div className="mt-3 border-t border-white/[0.06] pt-2" data-form="anti-snipe-quote">
                  <p className="text-[11px] leading-snug text-mut">
                    Taken in {cfg.nativeSymbol} from each buy, not in the token: a buyer at {pct(launchTaxBps)} keeps about {pct(10000 - launchTaxBps)} of what they pay in.
                    It steps down to your normal {pct(taxBps)} tax within {Math.min(launchMin, snipeMaxMin)} minute{Math.min(launchMin, snipeMaxMin) === 1 ? "" : "s"} (the pad allows at most {snipeMaxMin}) and
                    can never be raised, extended or restarted. Buys only: selling is never blocked and never pays it. Shown on the token page with a live countdown.
                  </p>
                  <label className="mt-2 block text-sm text-mut" htmlFor="exempt-list">Tax-free whitelist (optional)</label>
                  <textarea id="exempt-list" value={exemptText} onChange={(e) => setExemptText(e.target.value)} rows={3} spellCheck={false}
                    placeholder="Paste wallet addresses or a CSV, one per line or comma separated" className="input mt-1 w-full font-mono text-[12px]" aria-label="Tax-free whitelist addresses" />
                  <p className={`mt-1 text-[11px] leading-snug ${exempt.badCount > 0 || exempt.wallets.length > exemptCap || exempt.overMax ? "text-down" : "text-mut"}`}>
                    {exempt.wallets.length} of {exemptCap} wallets{exempt.badCount > 0 ? `, ${exempt.badCount} invalid` : ""}{exempt.wallets.length > exemptCap || exempt.overMax ? `, over the cap of ${exemptCap}` : ""}.
                    {exempt.wallets.length > 0 && " These wallets buy without the anti-snipe tax. You sign the list in a second transaction right after the launch; it is on-chain, shown on the token page, can only shrink, and is frozen by the first buy. Your own wallet is added. The launch opens with no bundle or presale."}
                  </p>
                </div>
              )}
              {antiSnipeOn && (
                <p className="mt-3 border-t border-white/[0.06] pt-2 text-[11px] leading-snug text-mut">
                  {mode === "V4HOOK"
                    ? "The elevated rate follows the pool's creator-tax policy. Platform fees are separate; V4 mainnet remains blocked."
                    : "The temporary premium goes to the platform; platform trading fees are additional."} <LearnMore to="anti-snipe" />
                </p>
              )}
            </AdvRow>

            {canBundle && (
              <div id="adv-bundle"><AdvRow
                title="Bundle opening buy"
                summary={bundleOn ? `${bundleWallets} wallets · ${formatAmount(bundleTotalWei, bundleDecimals, 3)} ${cfg.nativeSymbol}` : "off"}
                open={!!open.bundle || legacyBundlerBlock !== "" || bundleBlock !== ""}
                onToggle={() => toggle("bundle")}
              >
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" checked={bundleOn} onChange={(e) => setBundleOn(e.target.checked)} className="mt-0.5 accent-acc" />
                  <span>Buy the opening supply across your wallets, before the public.</span>
                </label>
                {bundleOn && (
                  <div className="mt-3 space-y-3">
                    <BundleWallets
                      chainLabel={cfg.label}
                      native={cfg.nativeSymbol}
                      decimals={bundleDecimals}
                      isAddress={isEvmAddr}
                      addressHint="0x…"
                      generate={genEvmBurner}
                      capacity={bundleCap ?? { atLaunch: 0, perChunk: 1 }}
                      maxWallets={bundleCap?.maxWallets ?? 200}
                      onChange={setBundleList}
                      projection={bundleProjection}
                      progress={bundleProgress}
                      keysSaved={savedKeys}
                      onKeysSaved={setSavedKeys}
                      disabled={busy}
                      fileStem={`${(symbol || "token").toLowerCase()}-${cfg.key}`}
                    />
                    {(() => {
                      const id = Number(cfg.chainId), inTx = bundleFeeBpsShown(id, APP_SWAP_FEE_BPS), all = bundleFeeBpsTotal(id, APP_SWAP_FEE_BPS);
                      const pct = (b: number) => (b === APP_SWAP_FEE_BPS ? APP_SWAP_FEE_LABEL : `${b / 100}%`);
                      return (
                        <p className="text-[11px] text-mut">
                          {mode === "CURVE" ? "Follow-up transactions add a" : "Every bundle transaction adds a"} <b className="text-fg">{pct(inTx)}</b> {inTx === APP_SWAP_FEE_BPS ? "app" : "bundle"} fee on top
                          {all > inTx ? <>, and one transfer after the buys adds <b className="text-fg">{(all - inTx) / 100}%</b> ({pct(all)} in all, as on Arc; {formatAmount((bundleTotalWei * BigInt(all)) / 10000n, bundleDecimals, 6)} {cfg.nativeSymbol} at most)</> : <> ({formatAmount((bundleTotalWei * BigInt(inTx)) / 10000n, bundleDecimals, 6)} {cfg.nativeSymbol} at most)</>}, plus the token&apos;s on-chain fee. Each buy raises the price for the next. <LearnMore to="bundles" />
                        </p>
                      );
                    })()}
                    {bundleCap?.note && <p className="text-[11px] text-warn">{bundleCap.note}</p>}
                    {mode !== "CURVE" && <p className="text-[11px] text-mut">Supply estimate is shown for bonding-curve launches.</p>}
                  </div>
                )}
              </AdvRow></div>
            )}

            {arcV3Ok && mode === "V3LP" && !arcPairQuote && !!address && SUPPLY_ASIDE_WALLETS.includes(address.toLowerCase()) && (
              <AdvRow
                title="Keep supply aside"
                summary={allocs.length ? `${fmtAllocPct(arcAllocTotalBps(allocs))} · ${allocs.length} wallet${allocs.length === 1 ? "" : "s"}` : allocUnlocked ? "none" : "passkey"}
                open={!!open.supplyAside || !!allocError}
                onToggle={() => toggle("supplyAside")}
              >
                <KeepSupplyAside
                  drafts={allocDrafts}
                  setDrafts={setAllocDrafts}
                  unlocked={allocUnlocked}
                  onUnlocked={(k) => { allocPasskey.current = k; setAllocUnlocked(true); if (!allocDrafts.length) setAllocDrafts([{ recipient: "", pct: "", lock: "none", cliffDate: "", durationDays: "" }]); }}
                  creator={address}
                  error={allocError}
                />
                {arcAllocTotalBps(allocs) > ARC_ALLOC_DEFAULT_CAP_BPS && !allocError && (
                  <p className="mt-2 text-[11px] text-warn">Over {fmtAllocPct(ARC_ALLOC_DEFAULT_CAP_BPS)}: only the platform owner&apos;s own launch can keep this much aside; the launcher checks before your wallet opens.</p>
                )}
              </AdvRow>
            )}

            {presaleOk && (
            <AdvRow
              title="Allowlist first buyers"
              summary={gated ? `${wl.valid.length} wallets · ${gateMin}m` : "off"}
              open={!!open.gate}
              onToggle={() => toggle("gate")}
            >
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  checked={gated}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setGated(on);
                    // The allowlist is a bonding-curve mechanic (PresaleVault). Rather than dead-end the
                    // user on a disabled control, turning it on just moves the launch onto the curve.
                    if (on && mode !== "CURVE") {
                      setMode("CURVE");
                      toast({ kind: "ok", text: "Switched to a bonding curve - that is what the allowlist runs on." });
                    }
                  }}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[color:var(--acc)]"
                />
                <span className="text-sm leading-snug">
                  Only your wallets buy first, all at one pooled price.{" "}
                  {mode !== "CURVE" && <span className="chip border-acc/30 bg-acc/10 text-acc align-middle">switches to the curve</span>}
                </span>
              </label>

              {gated && mode === "CURVE" && (
                <div className="mt-3 space-y-3 border-t border-white/[0.06] pt-3">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="block">
                      <span className="label">Window · {gateMin} min</span>
                      <input type="range" min={5} max={180} step={5} value={gateMin} onChange={(e) => setGateMin(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                    </label>
                    <label className="block">
                      <span className="label">Reserved · {gateReservedPct}%</span>
                      <input type="range" min={1} max={25} value={gateReservedPct} onChange={(e) => setGateReservedPct(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                      <span className="text-[11px] text-mut">hard-cap ≈ <b className="text-fg">{gateHardcapBase < 0.001 ? "<0.001" : gateHardcapBase.toFixed(3)} {cfg.nativeSymbol}</b></span>
                    </label>
                    <label className="block">
                      <span className="label">Per-wallet cap</span>
                      <input className={clsx("input mt-1 font-mono", gateCapTooBig && "border-warn/60")} inputMode="decimal" value={gateCap}
                        onChange={(e) => setGateCap(e.target.value.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"))}
                        placeholder="0 = no cap" />
                      <span className={clsx("text-[11px]", gateCapTooBig ? "text-warn" : "text-mut")}>
                        {gateCapTooBig ? `above the ${gateHardcapBase.toFixed(3)} cap - one wallet fills it` : `${cfg.nativeSymbol} per wallet`}
                      </span>
                    </label>
                  </div>

                  {/* anti-dump: vest contributor tokens, and cap the public open. Both were
                      hardcoded off; the contract supports them (PresaleVault unlockRamp / armMaxBuy). */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="label">Vest · {gateVestMin ? `${gateVestMin}m` : "instant"}</span>
                      <input type="range" min={0} max={10080} step={30} value={gateVestMin} onChange={(e) => setGateVestMin(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                      <span className="text-[11px] text-mut">buyers unlock over this, so they can&apos;t dump at open</span>
                    </label>
                    <label className="block">
                      <span className="label">Open buy cap · {gateMaxBuyPct ? `${gateMaxBuyPct}%` : "off"}</span>
                      <input type="range" min={0} max={5} step={0.1} value={gateMaxBuyPct} onChange={(e) => setGateMaxBuyPct(+e.target.value)} className="mt-2 w-full accent-[color:var(--acc)]" />
                      <span className="text-[11px] text-mut">max per public buy for 1h after launch (anti-snipe)</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <label className={clsx("btn-ghost cursor-pointer text-xs", styles.fileButton)}>
                      Upload CSV / TXT
                      <input aria-label="Upload presale wallet list" type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only"
                        onChange={async (e) => {
                          const f = e.target.files?.[0]; e.currentTarget.value = "";
                          if (!f) return;
                          if (f.size > 2 * 1024 * 1024) return toast({ kind: "err", text: "Wallet list too large - keep it under 2MB." });
                          const text = await f.text();
                          setWlText((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text));
                        }} />
                    </label>
                    {wlText.trim() && <button type="button" className="btn-ghost text-xs text-danger" onClick={() => { setWlText(""); setUploaded(new Set()); }}>Clear</button>}
                    <span className="ml-auto font-mono text-xs"><b className={wl.valid.length ? "text-acc" : "text-mut"}>{wl.valid.length}</b> <span className="text-mut">wallets</span></span>
                  </div>
                  <textarea className="input min-h-[92px] font-mono text-[11px]" value={wlText} onChange={(e) => setWlText(e.target.value)} aria-label="Presale wallet addresses" autoCapitalize="none" spellCheck={false}
                    placeholder={"0xAbC…  (one per line, or a CSV column)\n0xDeF…"} />
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-mut">
                    {wl.duplicates > 0 && <span>{wl.duplicates} duplicate{wl.duplicates > 1 ? "s" : ""} dropped</span>}
                    {wl.invalidCount > 0 && <span className="text-danger" title={wl.invalid.join("\n")}>{wl.invalidCount} invalid line{wl.invalidCount > 1 ? "s" : ""} skipped</span>}
                    {wl.valid.length > 0 && <span className="ml-auto">{wlBatches > 1 ? `${wlBatches} wallet transactions (${wlChunk} per batch)` : "1 wallet transaction"}</span>}
                  </div>
                  {uploaded.size > 0 && uploaded.size < wl.valid.length && (
                    <p className="text-[11px] text-warn">{uploaded.size} already uploaded, a retry sends only the rest.</p>
                  )}
                  <p className="text-[11px] text-mut">Opens the window. Anyone can finalize when it closes.</p>
                </div>
              )}
            </AdvRow>
            )}


            {isUtility && (
              <AdvRow title="Pitch" summary={pitch.trim() ? `${pitch.trim().length} chars` : "none"} open={!!open.pitch} onToggle={() => toggle("pitch")}>
                <textarea
                  className="input h-24 resize-none"
                  placeholder="What it does - shown on your token page."
                  value={pitch}
                  onChange={(e) => setPitch(e.target.value)}
                  maxLength={1500}
                  aria-label="Project presentation"
                />
              </AdvRow>
            )}
              </div>
            </div>
          </section>
          </>)}
        </div>

        {/* Preview stays informational: no fabricated price, volume, or live status. */}
        {!isMove && <aside id="launch-review" tabIndex={-1} aria-label="Launch preview and review" className={styles.review}>
          <div className={clsx(styles.panel, styles.tokenPreview)}>
            <div className={styles.previewHeader}><h2>Token preview</h2><span>Draft</span></div>
            <div className={styles.tokenIdentity}>
              <Avatar address={previewAddr} symbol={symbol || "?"} size={64} logo={logo} />
              <div className="min-w-0">
                <div className={styles.ticker}>${symbol || "TOKEN"}</div>
                <h3>{name || "Your token"}</h3>
                <span className={styles.category}>{SECTORS.find((s) => s.id === sector)?.label}</span>
              </div>
            </div>
            {description.trim() && <p className={styles.previewDescription}>{description}</p>}
            <dl className={styles.previewFacts}>
              <div><dt>Network</dt><dd>{cfg.label}</dd></div>
              {!ARC_ONLY && <div><dt>Market</dt><dd>{arcV4 && mode === "V3LP" ? "Uniswap v4 pool" : selectedVenue?.title}</dd></div>}
              <div><dt>Paired with</dt><dd>{quoteSymShown}</dd></div>
              {capOn && capReading.ok && (
                <div>
                  <dt>Opening cap</dt>
                  <dd>{capInUsd ? `${usdPlain(rawToUsd(capReading.raw, capPrice.usd!, capQuote.decimals))} (≈ ${formatCap(capReading.raw, capQuoteShown)})` : `${formatCap(capReading.raw, capQuoteShown)} · USD price unavailable`}</dd>
                </div>
              )}
              <div><dt>You earn</dt><dd>{arcDyn ? `${pct(arcDynBuyBps)} of buys · ${pct(arcDynSellBps)} of sells` : `${pct(taxBps)} of trades`}</dd></div>
              {/* Owner 2026-11-02: no platform fee on the launch page; the creator tax row above is what you earn. */}
              {mode === "V2PAIR" && v2Liq.trim() && !v2Blocks && <div><dt>Opening liquidity</dt><dd>{v2Liq} {quoteSym}</dd></div>}
              {arcV3Ok && mode === "V3LP" && <div><dt>Opening buy</dt><dd>{arcBuyIn || "0"} USDC</dd></div>}
              {/* the same row for the pad's atomic opening buy (Elysium and the other v3 pads), as Arc shows its own */}
              {atomicV3 && mode === "V3LP" && !arcV3Ok && devBuyWei > 0n && !(bundleOn && canBundle) && <div><dt>Opening buy</dt><dd>{devBuy} {capQuoteShown.symbol}</dd></div>}
              {arcV3Ok && mode === "V3LP" && allocs.length > 0 && <div><dt>Kept aside</dt><dd>{fmtAllocPct(arcAllocTotalBps(allocs))} · {allocs.length} wallet{allocs.length === 1 ? "" : "s"}</dd></div>}
              {antiSnipeOn && <div><dt>Launch tax</dt><dd>{pct(launchTaxBps)} → {pct(taxBps)} · {launchMin}m</dd></div>}
              {taxBps > 0 && splitPct > 0 && mode !== "V4HOOK" && !arcV3Ok && <div><dt>Tax allocation</dt><dd>You {100 - splitPct}%{holdersPct > 0 && ` · holders ${holdersPct}%`}{marketingPct > 0 && ` · marketing ${marketingPct}%`}</dd></div>}
              {burnOn > 0 && <div><dt>Tax burned</dt><dd>{(burnOn / 100).toFixed(0)}% of creator levy</dd></div>}
              {skimOn > 0 && <div><dt>Buy → holders</dt><dd>{(skimOn / 100).toFixed(2)}%</dd></div>}
              {!!dividend.token && <div><dt>Dividend asset</dt><dd>{dividend.symbol || "Custom token"}{dividend.permissioned && <span className="block text-warn">Permissioned payout</span>}</dd></div>}
              {bundleOn && canBundle && <div><dt>Opening bundle</dt><dd>{bundleWallets} wallets · {formatAmount(bundleTotalWei, bundleDecimals, 3)} {cfg.nativeSymbol}</dd></div>}
              {gated && mode === "CURVE" && <div><dt>Allowlist</dt><dd>{gateMin}m · {wl.valid.length} wallets</dd></div>}
            </dl>
            {mode === "CURVE" && (
              <div className={styles.curvePreview}>
                <div><span>Starting curve</span><span>0% to graduation</span></div>
                <ProgressBar bps={0} />
              </div>
            )}
          </div>
          <div className={clsx(styles.panel, styles.launchReview)}>
            <h2 className="text-sm font-semibold">Review & launch</h2>
            <ul className={styles.reviewChecklist} aria-label="Draft checks">
              <li><a href="#token-details"><span className={clsx(styles.checkDot, !!name.trim() && !!symbol.trim() && styles.checkComplete)} aria-hidden="true">{name.trim() && symbol.trim() ? <Check size={10} /> : "1"}</span><span>Token details</span><span>{name.trim() && symbol.trim() ? "Added" : "Required"}</span></a></li>
              <li><a href="#token-market"><span className={clsx(styles.checkDot, selectedVenueReady && styles.checkComplete)} aria-hidden="true">{selectedVenueReady ? <Check size={10} /> : "2"}</span><span>Market setup</span><span>{selectedVenueReady ? "Configured" : "Unavailable"}</span></a></li>
            </ul>

          {wrongChain && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[11px] text-warn">
              <span>Wallet is on another network - it’ll switch to {cfg.label}.</span>
              <button type="button" onClick={() => switchChain({ chainId: cfg.chainId }, { onError: (e: any) => toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Couldn't switch network" }) })} className="shrink-0 rounded-lg border border-warn/40 px-2 py-1 font-medium transition hover:bg-warn/10">Switch</button>
            </div>
          )}
          {walletBlocks && (
            <div className="rounded-xl border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[11px] leading-relaxed text-warn">
              Connect a wallet to launch on {cfg.label}.
            </div>
          )}
          {bigBlocksChain && isConnected && (
            // An allowlist presale opens in regular blocks (its batches are sized for them); only
            // the finalize that launches the token needs big blocks, from whichever wallet sends it.
            <div className={clsx("rounded-xl border px-3 py-2 text-[11px] leading-relaxed", bigBlocks === "on" || (gated && mode === "CURVE") ? "border-line text-mut" : "border-warn/30 bg-warn/[0.06] text-warn")}>
              <span className="font-medium">
                {bigBlocks === "on" ? "Big blocks are on for this wallet." : bigBlocks === "off" ? "Big blocks are off for this wallet." : bigBlocks === "checking" ? "Checking big blocks for this wallet…" : "Big blocks unread; retrying every 15 seconds."}
              </span>{" "}
              {gated && mode === "CURVE"
                ? "Opening the allowlist fits a regular block. The token launches when the presale is finalized, which needs over 7M gas, so the wallet that finalizes (anyone can) needs big blocks on. "
                : bigBlocks === "on" && "The launch lands in the next big block, within about a minute. "}
              While big blocks are on, every transaction from this address waits for one, so turn them off after launching.{" "}
              <a href={BIG_BLOCKS_DOCS} target="_blank" rel="noreferrer" className="underline underline-offset-2">How big blocks work</a>
            </div>
          )}
          {/* What this launch costs, before the wallet popup says it. Gas-only today (the
              launchpad's creationFee is 0), but the number is read live so a future
              creation fee shows up here instead of surprising someone at signing. */}
          {/* LaunchCostLine models the v3 Launchpad's two mechanics. The v2 venue is a
              different contract, so ask it for the closest honest number (V3LP) rather than
              inventing a v2 one - and note that on v2 the gas is the SMALLER cost anyway,
              since the opening liquidity above comes out of the same wallet. */}
          {arcV3Ok && mode === "V3LP" ? (
            // The preview already lists the opening buy; Arc-only shows nothing more here.
            ARC_ONLY ? null : <div className="glass px-3 py-2 text-[11px] text-mut">
              First buy: <span className="font-mono text-fg">{arcBuyIn || "0"} USDC</span>.
            </div>
          ) : mode === "DLMM" ? (
            /* NOT LaunchCostLine. That component reads the v3 Launchpad's own creationFee, and
               a DLMM launch goes through HoodLaunchpad - a different contract with a different
               fee, set per config by whoever registered the template. Rendering one contract's
               number for the other contract's launch is exactly the kind of wrong-but-plausible
               figure someone signs without checking. */
            <div className="glass px-3 py-2 text-[11px] text-mut">
              Fees come from the DLMM config you launch under, and are read from{" "}
              <span className="font-mono text-fg">HoodLaunchpad</span> before approval. Graduation mints up to{" "}
              <span className="font-mono text-fg">{dlmm ? dlmm.maxBinsPerSide * 2 + 1 : "?"}</span> bins in one
              transaction on {cfg.label}.
            </div>
          ) : (
            <LaunchCostLine chain={chain} mode={mode === "V2PAIR" ? "V3LP" : mode} />
          )}
          {/* 1% of supply to the platform: read from the contract this launch goes through (lib/feeRouter.ts). */}
          <PlatformSupplyLine chainKey={chain} mode={mode} arcV4={arcV4} />
          {/* What every trade on this token will cost and where it goes, split three ways,
              BEFORE it is signed. Every number in it is immutable after the launch, which is
              precisely why it belongs on this side of the wallet popup. */}
          {mode === "V2PAIR" && v2Ok && (
            <V2FeePreview
              chain={chain}
              baseTaxBps={taxBps}
              launchTaxBps={antiSnipeOn ? Math.min(3000, launchTaxBps) : 0}
              burnBps={burnOn}
              quoteSkimBps={skimOn}
              quoteSymbol={quoteSym}
              dex={dexName}
            />
          )}
          {/* Pad v3.1 platform receiver powers (its pads carry `curveCustom`): disclosed before signing. */}
          {(mode === "CURVE" || mode === "V3LP") && cfg.curveCustom && (
            <p className="text-[11px] leading-relaxed text-mut">{RECEIVER_POWERS_DISCLOSURE}</p>
          )}
          {/* The trade-fee note (platform + creator) is off the launch page (owner 2026-11-02: "no need to show
              platform fee there"); the preview's "You earn" row is the creator's share. The fee is on /whitepaper. */}
          {/* Supply kept aside: every wallet, share and lock, before signing - never gated. */}
          {arcV3Ok && mode === "V3LP" && <SupplyAsideSummary allocations={allocs} nowSec={allocNowSec} />}
          {/* THE LP POLICY, before signing: the one line, no options (lib/lpPolicy.ts). */}
          <button type="button" onClick={submit} disabled={launchBlocked} aria-describedby="launch-status" className={clsx(styles.launchButton, "w-full text-base", mode === "CURVE" ? "btn-violet" : "btn-primary")}>
            {busy ? (
              <span className="flex items-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> {step || "Launching…"}
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2">
                <Rocket size={16} /> {gated && mode === "CURVE" ? `Open allowlist for ${symbol ? "$" + symbol : "token"}` : `Launch ${symbol ? "$" + symbol : "token"}`}
              </span>
            )}
          </button>
          {/* The summary line beside the button, from the same values the preview and the launch read. */}
          <div className="-mt-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[12px] text-mut" aria-label="Launch summary">
            {/* Creator's share only; no platform fee on the launch page (owner 2026-11-02). */}
            {arcDyn
              ? <span>You earn <b className="font-mono font-semibold text-fg">{pct(arcDynBuyBps)}</b> / <b className="font-mono font-semibold text-fg">{pct(arcDynSellBps)}</b></span>
              : <span>Creator tax <b className="font-mono font-semibold text-fg">{pct(taxBps)}</b></span>}
            {antiSnipeOn && <><span aria-hidden className="text-white/20">·</span><span>Launch tax <b className="font-mono font-semibold text-warn">{pct(launchTaxBps)}</b> for {launchMin}m</span></>}
            <span aria-hidden className="text-white/20">·</span>
            <span>Paired with {quoteSymShown}</span>
          </div>
          {/* Every reason the button is disabled has to be readable HERE, because the button
              itself only goes grey. `blockReason` is the same value that disabled it (see
              its definition above), so this can never fall out of step with the button. The
              wallet case is the one exception - it gets its own warn panel above - so it
              resolves to "" rather than repeating itself. */}
          <p id="launch-status" role="status" className={clsx("text-[13px] leading-relaxed", blockReason ? "text-warn" : "text-mut")}>
            {blockReason
              ? blockReason
              : walletBlocks
                ? ""
                : isConnected
                  ? mode === "V2PAIR"
                    ? "Your wallet signs, pays gas and deposits the liquidity. You own the token."
                    : arcV3Ok && mode === "V3LP"
                      ? "Your wallet signs, pays gas and funds the atomic USDC opening buy. You own the token."
                    : "Your wallet signs and pays gas. You own the token."
                  : "Deployed by the shared dev wallet - you will not own this token."}
          </p>
          </div>
        </aside>}
      </div>
      {!isMove && <a className={styles.mobileReview} href="#launch-review"><span>{symbol.trim() ? `$${symbol.trim()}` : "Your draft"}<small>{ARC_ONLY ? `${quoteSymShown} pair` : selectedVenue?.title} · {cfg.label}</small></span><span>Review launch <span aria-hidden="true">↗</span></span></a>}
    </div>
  );
}
