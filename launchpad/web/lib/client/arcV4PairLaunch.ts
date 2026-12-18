// Arc launch PAIRED WITH A UNI STOCK (contracts/src/arc/v2/ArcV4LauncherPair.sol): the anti-snipe launcher's flow
// (lib/client/arcV4DynLaunch.ts launchAs) with a per-launch quote. The creator states the opening market cap in USD;
// the launcher converts it into the Uni stock at the MirrorOracle price at launch (a stale price refuses the launch).
// The creation fee stays USDC. The opening buy is typed in USDC: when the wallet doesn't already hold that much of the Uni
// stock, it is bought first through UniPad's instant route (lib/client/mirrorRoute.ts buyInstant), then spent on the
// launch. A bundle is paid in the Uni stock.
//
// Gated on NEXT_PUBLIC_ARC_PAIR_LAUNCHER (lib/chains.ts arcPairLauncherFor): unset = nothing here is reachable.
import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcPairLauncherFor, requireChain } from "@/lib/chains";
import { arcV4LauncherPairAbi } from "@/lib/generated/arcV4LauncherPair.abi";
import { arcAntiSnipeParams, arcAsBundleShares, type ArcAntiSnipeInput } from "@/lib/arcAntiSnipe";
import { stripOversizeLogo } from "@/lib/client/exec";
import { arcAllocTotalBps, type ArcAllocation } from "@/lib/arcAllocations";
import { arcUsdcUnits, ARC_V4_MIN_OPEN_MCAP_USDC, ARC_V4_MAX_OPEN_MCAP_USDC } from "@/lib/client/arcV4Launch";
import { ARC_MAX_FEE_BPS_SIDE, arcDirectionalFeesError, arcDynLaunchParams } from "@/lib/arcDynFee";
import { ARC_TAX_SPLIT_DEFAULT, type ArcTaxSplit } from "@/lib/arcTaxSplit";
import type { ArcV4DynLaunchResult } from "@/lib/client/arcV4DynLaunch";
import { mirrorByAddress, mirrorDeploymentFor } from "@/lib/mirrors";

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
]);
const MAX_LAUNCH_GAS = 20_000_000n;
const BPS = 10_000n;
const ZERO = /^0x0{40}$/i;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ArcV4PairLaunchParams {
  name: string;
  symbol: string;
  metadataURI: string;
  /** The Uni stock the pool is quoted in (must be enabled on the launcher). USDC is refused here (use the USDC path). */
  quote: Address;
  openMarketCapUsdc: string; // whole USD, 1,000 .. 10,000,000 (converted to the quote on chain)
  creatorBuyBps: number;
  creatorSellBps: number;
  /** Opening buy in USDC (whole units, up to 6 dp); "0" = none. Ignored when `bundle` is set. */
  initialBuyUsdc: string;
  slippageBps?: number;
  split: ArcTaxSplit;
  /** Supply aside: owner launches only on this launcher (no passkey permit domain for it yet). */
  allocations?: ArcAllocation[];
  /** Atomic bundle: amounts in RAW quote units. */
  bundle?: { recipients: Address[]; quoteAmounts: bigint[] };
  /** The same bundle typed in USDC (6 dp) per wallet: the stock is bought ONCE for the total through the instant route,
   *  then split pro rata into `quoteAmounts` (what the UI sends; `bundle` wins when both are set). */
  bundleUsdc?: { recipients: Address[]; usdcAmounts: bigint[] };
  antiSnipe?: ArcAntiSnipeInput;
  onStep?: (s: string) => void;
}

/** Ask the server to bring Arc's on-chain price for `token` up to date (never throws: the launch simulation below is
 *  what decides, and it names a stale price). */
export async function refreshStockPrice(token: Address): Promise<void> {
  await fetch(withBase("/api/mirror/oracle"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: [token] }) }).catch(() => null);
}

/** Instant Uni-stock buys start here (lib/server/mirrorBuyRoute.ts ROUTE_BUY_MIN_USDC). */
const INSTANT_MIN_USDC = 5_000_000n;
/** USDC kept back for the approvals + launch gas (Arc pays gas in USDC). */
const GAS_RESERVE_USDC = 500_000n;

/** The opening buy, typed in USDC, as raw Uni-stock units the wallet holds. Uses what the wallet already has when it
 *  covers ~90% of the USD amount at the oracle price (so a retry after a slow delivery doesn't buy twice); otherwise
 *  buys it now with one USDC signature and spends exactly what arrived. */
async function openingBuyInQuote(launcher: Address, quote: Address, owner: Address, usdcText: string, creationFee: bigint, step: (s: string) => void): Promise<bigint> {
  const usd6 = arcUsdcUnits(usdcText || "0", "Opening buy");
  if (usd6 === 0n) return 0n;
  const stock = mirrorByAddress(quote);
  const dep = stock ? mirrorDeploymentFor(stock.chainId) : null;
  if (!stock || !dep) throw new Error("This pair can't be bought with USDC.");
  const sym = stock.mirrorSymbol;
  const need = await arcPairOpenQuote(launcher, quote, usd6);
  const bal = () => readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: quote, abi: ERC20, functionName: "balanceOf", args: [owner] });
  const before = await bal();
  if (before * 10n >= need * 9n) return before < need ? before : need;
  if (usd6 < INSTANT_MIN_USDC) throw new Error(`Opening buy starts at ${Number(INSTANT_MIN_USDC) / 1e6} USDC on ${sym} pairs.`);
  // USDC is also Arc's gas: keep the creation fee and a little gas back before buying.
  const usdcBal = await readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: getAddress(ARC_MAINNET_USDC), abi: ERC20, functionName: "balanceOf", args: [owner] });
  if (usdcBal < usd6 + creationFee + GAS_RESERVE_USDC) throw new Error(`Not enough USDC: the opening buy, the creation fee and ~${Number(GAS_RESERVE_USDC) / 1e6} USDC of gas.`);
  step(`Buying ${sym} with USDC…`);
  const { buyInstant } = await import("@/lib/client/mirrorRoute");
  const r = await buyInstant({ dep, stock, usdcIn: usd6 });
  if (r.status !== "delivered") throw new Error(`Your ${sym} is on its way. Press Launch again once it lands.`);
  for (let i = 0; i < 15; i++) {
    const now = await bal().catch(() => before);
    if (now > before) return now - before;
    await new Promise((res) => setTimeout(res, 400));
  }
  throw new Error(`Your ${sym} is on its way. Press Launch again once it lands.`);
}

/** Whole-unit string -> raw units of a `dec`-decimal token (no float). */
export function quoteUnits(v: string, dec: number, label: string): bigint {
  const s = (v || "0").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${label} must be a number.`);
  const [w, f = ""] = s.split(".");
  if (f.length > dec) throw new Error(`${label} has more than ${dec} decimals.`);
  return BigInt(w) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
}

/** The USD cap (6 dp) in raw quote units at the launcher's live oracle price, or a plain-words error. */
export async function arcPairOpenQuote(launcher: Address, quote: Address, usd6: bigint): Promise<bigint> {
  try {
    return await readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: launcher, abi: arcV4LauncherPairAbi, functionName: "openQuoteAmount", args: [quote, usd6] });
  } catch (e) {
    pairRevert(e);
  }
}

export async function launchArcV4PairClient(chainKey: string, p: ArcV4PairLaunchParams): Promise<ArcV4DynLaunchResult> {
  const step = (s: string) => p.onStep?.(s);
  const cfg = requireChain(chainKey);
  const launcherStr = arcPairLauncherFor(cfg);
  if (!launcherStr) throw new Error("Uni stock pairs are not enabled in this build.");
  const launcher = getAddress(launcherStr);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const usdc = getAddress(ARC_MAINNET_USDC);
  const quote = getAddress(p.quote);
  if (same(quote, usdc)) throw new Error("USDC launches use the standard Arc launcher.");
  if (!p.name.trim() || !p.symbol.trim()) throw new Error("Add a token name and ticker.");
  for (const [k, v] of [["Buy", p.creatorBuyBps], ["Sell", p.creatorSellBps]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > ARC_MAX_FEE_BPS_SIDE) throw new Error(`${k} creator tax must be a whole number of bps, 0-${ARC_MAX_FEE_BPS_SIDE}.`);
  }
  const mcap = arcUsdcUnits(p.openMarketCapUsdc, "Opening market cap");
  if (mcap < BigInt(ARC_V4_MIN_OPEN_MCAP_USDC) * 1_000_000n || mcap > BigInt(ARC_V4_MAX_OPEN_MCAP_USDC) * 1_000_000n) {
    throw new Error(`Opening market cap must be $${ARC_V4_MIN_OPEN_MCAP_USDC.toLocaleString()} to $${ARC_V4_MAX_OPEN_MCAP_USDC.toLocaleString()}.`);
  }
  const slippageBps = BigInt(p.slippageBps ?? 200);
  if (slippageBps < 0n || slippageBps > 5_000n) throw new Error("Slippage must be 0-50%.");
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);

  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  const owner = getAddress(acct.address);
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("Arc has no configured public client.");

  // the launcher converts the cap at Arc's oracle price and refuses a stale one: make it current first (on demand,
  // lib/server/oracleOnDemand.ts; a fresh price costs nothing, a stale one is pushed and this waits for it)
  step("Checking the stock's price…");
  await refreshStockPrice(quote);
  step("Reading the Arc launcher…");
  const abi = arcV4LauncherPairAbi;
  const r = <F extends "venue" | "defaultPlatformBuyBps" | "defaultPlatformSellBps" | "creationFeeUsdc" | "owner" | "defaultOpeningPremiumBps" | "defaultOpeningWindowSecs" | "MAX_BUNDLE_RECIPIENTS">(functionName: F) =>
    readContract(wagmiConfig, { chainId, address: launcher, abi, functionName });
  const [venueV, platBuy, platSell, creationFee, ownerV, defPrem, defWin, maxBundle, feed] = await Promise.all([
    r("venue"), r("defaultPlatformBuyBps"), r("defaultPlatformSellBps"), r("creationFeeUsdc"), r("owner"),
    r("defaultOpeningPremiumBps"), r("defaultOpeningWindowSecs"), r("MAX_BUNDLE_RECIPIENTS"),
    readContract(wagmiConfig, { chainId, address: launcher, abi, functionName: "quoteFeedOf", args: [quote] }),
  ]).catch(() => { throw new Error("The configured Uni stock pair launcher could not be read; refusing to launch."); });
  if (ZERO.test(venueV)) throw new Error("The pair launcher has no venue wired yet.");
  if (!feed[3]) throw new Error("This Uni stock is not enabled as a launch pair.");

  const feeErr = arcDirectionalFeesError({ creatorBuyBps: p.creatorBuyBps, creatorSellBps: p.creatorSellBps }, Number(platBuy), Number(platSell));
  if (feeErr) throw new Error(feeErr);
  // The oracle's freshness is proven by the launch simulation below (it converts the cap and reverts StaleOracle).

  const base = arcDynLaunchParams({ name: p.name, symbol: p.symbol, metadataURI, openMarketCapUsdc: mcap }, { creatorBuyBps: p.creatorBuyBps, creatorSellBps: p.creatorSellBps }, p.split ?? ARC_TAX_SPLIT_DEFAULT);
  const params = { ...base, ...arcAntiSnipeParams(p.antiSnipe, { premiumBps: Number(defPrem), windowSecs: Number(defWin) }), quote };

  let bundle = p.bundle && p.bundle.recipients.length > 0 ? p.bundle : null;
  if (bundle) {
    if (bundle.recipients.length !== bundle.quoteAmounts.length) throw new Error("Each bundle wallet needs an amount.");
    if (bundle.recipients.length > Number(maxBundle)) throw new Error(`At most ${Number(maxBundle)} bundle wallets in one launch.`);
    if (bundle.quoteAmounts.some((a) => a <= 0n)) throw new Error("Every bundle wallet needs a positive amount.");
  }
  const bu = !bundle && p.bundleUsdc && p.bundleUsdc.recipients.length > 0 ? p.bundleUsdc : null;
  if (bu) {
    if (bu.recipients.length !== bu.usdcAmounts.length) throw new Error("Each bundle wallet needs an amount.");
    if (bu.recipients.length > Number(maxBundle)) throw new Error(`At most ${Number(maxBundle)} bundle wallets in one launch.`);
    if (bu.usdcAmounts.some((a) => a <= 0n)) throw new Error("Every bundle wallet needs a positive amount.");
  }
  // Every refusal BEFORE the opening buy converts USDC into the stock (nothing is spent on a launch that can't go).
  const allocs = p.allocations ?? [];
  // The clean (scanner-safe) pair launcher drops supply-aside to fit EIP-170 and reverts on any allocation: refused for everyone here.
  if (allocs.length) throw new Error("Keeping supply aside is not available on Uni stock pairs.");
  // The form's floor is USD (6 dp); the launcher compares it with the opening buy in raw quote units.
  const minUsd6 = params.minOpeningBuyUsdc;
  if (minUsd6 > 0n) {
    if (!bundle && !bu && arcUsdcUnits(p.initialBuyUsdc || "0", "Opening buy") < minUsd6) throw new Error("The opening buy is below the minimum opening buy you set.");
    params.minOpeningBuyUsdc = await arcPairOpenQuote(launcher, quote, minUsd6);
  }
  // A USDC bundle: buy the stock ONCE for the whole bundle, then split what arrived pro rata (dust to the last wallet).
  if (bu) {
    const usdTotal = bu.usdcAmounts.reduce((a, b) => a + b, 0n);
    const got = await openingBuyInQuote(launcher, quote, owner, (Number(usdTotal) / 1e6).toFixed(6), creationFee, step);
    if (got === 0n) throw new Error("The bundle's stock buy returned nothing.");
    const parts = bu.usdcAmounts.map((u) => (got * u) / usdTotal);
    parts[parts.length - 1] += got - parts.reduce((a, b) => a + b, 0n);
    bundle = { recipients: bu.recipients, quoteAmounts: parts };
  }
  const buyTotal = bundle ? bundle.quoteAmounts.reduce((a, b) => a + b, 0n) : await openingBuyInQuote(launcher, quote, owner, p.initialBuyUsdc, creationFee, step);
  // A USD floor met in USD can land a hair under in the stock after the instant route's fee: hold it to what arrived.
  if (!bundle && params.minOpeningBuyUsdc > buyTotal) params.minOpeningBuyUsdc = buyTotal;
  if (params.minOpeningBuyUsdc > 0n && buyTotal < params.minOpeningBuyUsdc) throw new Error("The opening buy is below the minimum opening buy you set.");

  // Approvals: the quote for the opening buy, USDC for the creation fee (straight to the fee wallet).
  const approve = async (asset: Address, amount: bigint, label: string) => {
    if (amount === 0n) return;
    const [bal, allowance] = await Promise.all([
      readContract(wagmiConfig, { chainId, address: asset, abi: ERC20, functionName: "balanceOf", args: [owner] }),
      readContract(wagmiConfig, { chainId, address: asset, abi: ERC20, functionName: "allowance", args: [owner, launcher] }),
    ]);
    if (bal < amount) throw new Error(`Not enough ${label} on Arc.`);
    if (allowance >= amount) return;
    step(`Approve ${label} in your wallet…`);
    const h = await writeContract(wagmiConfig, { chainId, account: owner, address: asset, abi: ERC20, functionName: "approve", args: [launcher, amount] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
    if (rc.status !== "success") throw new Error(`${label} approval failed.`);
  };
  await approve(quote, buyTotal, "the Uni stock");
  await approve(usdc, creationFee, "USDC (creation fee)");

  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 20n * 60n;
  const permit = { salt: `0x${"0".repeat(64)}` as Hex, nonce: 0n, deadline: 0n, signature: "0x" as Hex };
  const allowlist: Address[] = [];
  const gasFor = async (data: Hex) => {
    const est = await client.estimateGas({ account: owner, to: launcher, data }).catch(pairRevert);
    const gas = (est * 125n + 99n) / 100n;
    if (gas > MAX_LAUNCH_GAS) throw new Error("The launch needs more gas than its safety budget; refusing to sign.");
    return gas;
  };

  let hash: Hex;
  if (bundle) {
    step("Quoting the bundle…");
    const zeros = bundle.recipients.map(() => 0n);
    const q = await simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args: [params, allocs, permit, bundle.recipients, bundle.quoteAmounts, zeros, deadline] }).catch(pairRevert);
    const total = q.result[1];
    if (total === 0n) throw new Error("The bundle buy would fill nothing.");
    const mins = bundle.quoteAmounts.map((u) => ((total * u) / buyTotal) * (BPS - slippageBps) / BPS);
    const args = [params, allocs, permit, bundle.recipients, bundle.quoteAmounts, mins, deadline] as const;
    await simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args }).catch(pairRevert);
    const gas = await gasFor(encodeFunctionData({ abi, functionName: "launchAndBundle", args }));
    step("Confirm the launch in your wallet…");
    hash = await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args, gas });
  } else {
    const withAllocs = allocs.length > 0;
    const sim = (minOut: bigint) => withAllocs
      ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist] }).catch(pairRevert)
      : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist] }).catch(pairRevert);
    step("Quoting the launch…");
    const quoted = (await sim(0n)).result[1];
    if (buyTotal > 0n && quoted === 0n) throw new Error("The opening buy would fill nothing.");
    const minOut = buyTotal > 0n ? (quoted * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
    // estimateGas below executes the launch with minOut (a revert surfaces there), so no second simulation.
    const data = withAllocs
      ? encodeFunctionData({ abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist] })
      : encodeFunctionData({ abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist] });
    const gas = await gasFor(data);
    step("Confirm the launch in your wallet…");
    hash = withAllocs
      ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist], gas })
      : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist], gas });
  }

  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const mine = receipt.logs.filter((l) => same(l.address, launcher));
  const launched = parseEventLogs({ abi, eventName: "ArcLaunched", logs: mine });
  const split = parseEventLogs({ abi, eventName: "TaxSplitSet", logs: mine });
  if (launched.length !== 1 || split.length !== 1) throw new Error("The launch landed without its fee config; check it on the explorer.");
  const ev = launched[0].args;
  const sp = split[0].args;
  if (!same(ev.creator, owner)) throw new Error("Launch landed but its event does not match; check it on the explorer.");
  if (Number(sp.holdersBps) !== params.holdersBps || Number(sp.creatorBps) !== params.creatorBps || Number(sp.marketingBps) !== params.marketingBps) {
    throw new Error("Launch landed with a different split; check it on the explorer.");
  }
  const L = await readContract(wagmiConfig, { chainId, address: launcher, abi, functionName: "getLaunch", args: [ev.token] });
  if (!same(L.quote, quote)) throw new Error("Launch landed with a different pair; check it on the explorer.");
  if (Number(L.creatorBuyBps) !== params.creatorBuyBps || Number(L.creatorSellBps) !== params.creatorSellBps) {
    throw new Error("Launch landed with different buy/sell fees; check it on the explorer.");
  }
  if (allocs.length) {
    const kept = parseEventLogs({ abi, eventName: "SupplyKeptAside", logs: mine });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were set; check it on the explorer.`);
  }
  let bundled: ArcV4DynLaunchResult["bundled"] = null;
  if (bundle) {
    const shares = arcAsBundleShares(bundle.quoteAmounts, ev.initialTokensOut);
    const fin = bundle;
    bundled = fin.recipients.map((x, i) => ({ recipient: getAddress(x), usdcIn: bu ? bu.usdcAmounts[i] : fin.quoteAmounts[i], tokensOut: shares[i] }));
  }
  return {
    token: getAddress(ev.token), vault: getAddress(sp.vault), txHash: hash, initialTokensOut: ev.initialTokensOut,
    platformBuyBps: Number(L.platformBuyBps), platformSellBps: Number(L.platformSellBps),
    creatorBuyBps: Number(L.creatorBuyBps), creatorSellBps: Number(L.creatorSellBps), logoStripped, bundled,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pairRevert(e: any): never {
  const s = String(e?.shortMessage ?? e?.message ?? e ?? "");
  if (/StaleOracle/.test(s)) throw new Error("The stock's price isn't updating right now (market closed?). Try again when it trades.");
  if (/QuoteNotAllowed/.test(s)) throw new Error("This Uni stock is not enabled as a launch pair.");
  if (/MinOpeningBuy/.test(s)) throw new Error("The opening buy is below the minimum opening buy you set.");
  if (/BadOpening/.test(s)) throw new Error("The anti-snipe opening premium (0-50%) or window (30 s - 3 days) is out of range.");
  if (/RecipientExceedsMaxWallet/.test(s)) throw new Error("A bundle wallet would exceed the token's max-wallet cap.");
  if (/BadBundle/.test(s)) throw new Error("The bundle is invalid (empty, mismatched or over the recipient cap).");
  throw e;
}
