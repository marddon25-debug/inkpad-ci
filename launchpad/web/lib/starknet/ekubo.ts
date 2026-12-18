// Ekubo math and call builders for launches and swaps (pure: no SDK, no network).
//
// A launch pool holds ONLY the new token, in one range that starts at the launch price and runs
// to the end of the price axis: the first buy moves the price into it, every later buy walks it
// up. That is a bonding curve made of a normal Ekubo pool, so every aggregator can trade it, and
// with the position locked forever the pooled supply can never be pulled.
//
// Ekubo prices are token1 per token0 in raw units; ticks are powers of 1.000001.
import { EKUBO, LAUNCH_TIERS, LAUNCH_TICK_SPACING, LP_LOCK_ADDRESS, launchFeeKey, type LaunchTier, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_START_MCAP_USD, UDC, OZ_ERC20_CLASS } from "./constants";
import { byteArray, hexFelt, i129, u256, type SnCall } from "./encode";
import { tokenClassFor, tokenCtorV2, V2, v7SplitOf, type V2Options } from "./v2";
import { isV7Locker } from "./v7";

export interface PoolKey {
  token0: string;
  token1: string;
  fee: bigint;
  tickSpacing: number;
  extension: string;
}

export const poolKeyFelts = (k: PoolKey): string[] => [hexFelt(BigInt(k.token0)), hexFelt(BigInt(k.token1)), hexFelt(k.fee), hexFelt(k.tickSpacing), hexFelt(BigInt(k.extension))];

/** The launch pool key for (token, quote): tokens sorted by address, the tier's fee (+ any tax).
 *  A taxed pool carries STARKPad's tax-pool extension, which lets it hold ONLY the launch's locked
 *  position (no third-party LP can dilute the creator's tax); an untaxed one has no extension. */
export function launchPoolKey(token: string, quote: string, tier: LaunchTier = "1", taxBps = 0, taxPool: string = V2.taxPool, feeLocker?: { address: string; platformBps: number }): PoolKey {
  const [token0, token1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
  // A fee-locker launch: the locker is the pool's extension (always: no outside liquidity may
  // share the platform fee), and the fee carries tier + tax + platform fee.
  if (feeLocker) {
    const k = launchFeeKey(tier, taxBps, feeLocker.platformBps);
    return { token0, token1, fee: k.fee, tickSpacing: k.tickSpacing, extension: hexFelt(BigInt(feeLocker.address)) };
  }
  const k = launchFeeKey(tier, taxBps);
  return { token0, token1, fee: k.fee, tickSpacing: k.tickSpacing, extension: taxBps > 0 ? hexFelt(BigInt(taxPool)) : "0x0" };
}

const LN_BASE = Math.log(1.000001);
export const tickOfPrice = (p: number) => Math.log(p) / LN_BASE;
export const priceOfTick = (t: number) => Math.exp(t * LN_BASE);
/** The largest tick that is a multiple of a spacing (default: the 1% tier's). */
export const maxAlignedTick = (spacing: number) => Math.floor(MAX_TICK / spacing) * spacing;
export const MAX_ALIGNED_TICK = maxAlignedTick(LAUNCH_TICK_SPACING);

export interface LaunchPrice {
  /** Pool key, and whether the new token sorts first. */
  key: PoolKey;
  tokenIsToken0: boolean;
  /** The tick the pool opens at, and the single-sided range. */
  initialTick: number;
  lower: number;
  upper: number;
  /** The market cap at the opening price after rounding to the tick grid (never below the ask). */
  startMcapUsd: number;
  /** Quote per whole token at the opening price. */
  startPriceQuote: number;
}

/**
 * Where a launch pool opens. The asked market cap is rounded to the tick grid in the direction
 * that keeps it AT OR ABOVE the ask, so the $1,000 floor can never be rounded under.
 */
export function launchPrice(a: { token: string; quote: { address: string; decimals: number }; supplyTokens: number; startMcapUsd: number; quoteUsd: number; tokenDecimals?: number; tier?: LaunchTier; minMcapUsd?: number; taxBps?: number; taxPool?: string; feeLocker?: { address: string; platformBps: number } }): LaunchPrice {
  const dec = a.tokenDecimals ?? 18;
  const floor = a.minMcapUsd ?? MIN_START_MCAP_USD;
  if (!(a.startMcapUsd >= floor)) throw new Error(`the starting market cap must be at least $${floor.toLocaleString("en-US")}`);
  if (!(a.quoteUsd > 0) || !(a.supplyTokens > 0)) throw new Error("price unavailable");
  const key = launchPoolKey(a.token, a.quote.address, a.tier ?? "1", a.taxBps ?? 0, a.taxPool, a.feeLocker);
  const tokenIsToken0 = BigInt(a.token) < BigInt(a.quote.address);
  // Raw price: quote base units per token base unit.
  const quotePerToken = a.startMcapUsd / a.supplyTokens / a.quoteUsd;
  const raw = quotePerToken * 10 ** (a.quote.decimals - dec);
  const s = key.tickSpacing;
  const MAX_ALIGNED = maxAlignedTick(s);
  let initialTick: number, lower: number, upper: number, rawEff: number;
  if (tokenIsToken0) {
    // price = quote/token: round the tick UP (dearer) so the cap stays >= the ask.
    initialTick = Math.ceil(tickOfPrice(raw) / s) * s;
    lower = initialTick;
    upper = MAX_ALIGNED;
    rawEff = priceOfTick(initialTick);
  } else {
    // price = token/quote: round the tick DOWN (fewer tokens per quote = dearer).
    initialTick = Math.floor(tickOfPrice(1 / raw) / s) * s;
    upper = initialTick;
    lower = -MAX_ALIGNED;
    rawEff = 1 / priceOfTick(initialTick);
  }
  if (lower >= upper || Math.abs(initialTick) >= MAX_ALIGNED) throw new Error("that price is outside what a pool can hold");
  const startPriceQuote = rawEff / 10 ** (a.quote.decimals - dec);
  return { key, tokenIsToken0, initialTick, lower, upper, startMcapUsd: startPriceQuote * a.quoteUsd * a.supplyTokens, startPriceQuote };
}

/**
 * Tokens a buy of `quoteIn` (base units, before the 1% fee) takes out of a FRESH launch pool:
 * exact for the single range, used for the creator's opening buy and previews.
 */
export function freshPoolBuyOut(p: LaunchPrice, pooledRaw: bigint, quoteInRaw: bigint): bigint {
  const fee = Number(p.key.fee) / 2 ** 128;
  const dy = Number(quoteInRaw) * (1 - fee);
  if (p.tokenIsToken0) {
    // token0 in range [lower, upper], price token1/token0, sqrt grows with buys.
    const sa = Math.sqrt(priceOfTick(p.lower));
    const sb = Math.sqrt(priceOfTick(p.upper));
    const L = Number(pooledRaw) / (1 / sa - 1 / sb);
    const s1 = sa + dy / L;
    return BigInt(Math.floor(Math.max(0, L * (1 / sa - 1 / s1)) * 0.999999));
  }
  // token1 in range [lower, upper] below the price; buying token1 sells token0 (dy is token0 here).
  const sa = Math.sqrt(priceOfTick(p.lower));
  const sb = Math.sqrt(priceOfTick(p.upper));
  const L = Number(pooledRaw) / (sb - sa);
  const inv1 = 1 / sb + dy / L;
  return BigInt(Math.floor(Math.max(0, L * (sb - 1 / inv1)) * 0.999999));
}

export interface LaunchCallsInput {
  creator: string;
  name: string;
  symbol: string;
  supplyRaw: bigint;
  pooledRaw: bigint;
  salt: string;
  /** The address the UDC will deploy at (computed server-side with the SDK). */
  token: string;
  price: LaunchPrice;
  quote: string;
  /** Id the position NFT will get (Positions NFT `get_next_token_id`, read just before). */
  nftId: bigint;
  /** Optional opening buy by the creator, in quote base units. */
  devBuyRaw?: bigint;
  /** Part of the creator's (non-pooled) share sent on in the same transaction: team, airdrop. */
  allocations?: { to: string; raw: bigint }[];
  /** A v2 launch: the StarkPadToken (launch protection, holder rewards) and the fee locker. */
  v2?: V2Options;
  /** v2: where the creator's share of the trading fees goes (a marketing wallet), if not the creator. */
  feeWallet?: string;
}

/** Every call of a launch, in ONE transaction: if any step fails, nothing happens. */
export function launchCalls(i: LaunchCallsInput): SnCall[] {
  if (i.pooledRaw <= 0n || i.pooledRaw > i.supplyRaw) throw new Error("pooled amount out of range");
  const allocated = (i.allocations ?? []).reduce((s, a) => s + a.raw, 0n);
  if (allocated > i.supplyRaw - i.pooledRaw) throw new Error("allocations exceed the share outside the pool");
  if (i.v2 && i.v2.platformFeeBps !== undefined) return feeLockerLaunchCalls(i);
  const key = poolKeyFelts(i.price.key);
  const bounds = [...i129(i.price.lower), ...i129(i.price.upper)];
  const ctor = i.v2 ? tokenCtorV2(i.name, i.symbol, i.supplyRaw, i.creator, i.quote, i.v2) : [...byteArray(i.name), ...byteArray(i.symbol), ...u256(i.supplyRaw), hexFelt(BigInt(i.creator)), hexFelt(BigInt(i.creator))];
  const calls: SnCall[] = [
    { contract_address: UDC, entry_point: "deploy_contract", calldata: [i.v2 ? hexFelt(BigInt(V2.tokenClass)) : OZ_ERC20_CLASS, hexFelt(BigInt(i.salt)), "0x1", hexFelt(ctor.length), ...ctor] },
    // The preset's only power is `upgrade`; with no owner it can never be used. (A v2 token has
    // no owner and no upgrade at all.)
    ...(i.v2 ? [] : [{ contract_address: i.token, entry_point: "renounce_ownership", calldata: [] }]),
    ...(i.allocations ?? []).map((a) => ({ contract_address: i.token, entry_point: "transfer", calldata: [hexFelt(BigInt(a.to)), ...u256(a.raw)] })),
    // initialize_pool (not maybe_): if anyone opened this pool first, the whole launch reverts.
    { contract_address: EKUBO.core, entry_point: "initialize_pool", calldata: [...key, ...i129(i.price.initialTick)] },
    { contract_address: i.token, entry_point: "transfer", calldata: [EKUBO.positions, ...u256(i.pooledRaw)] },
    { contract_address: EKUBO.positions, entry_point: "mint_and_deposit_and_clear_both", calldata: [...key, ...bounds, "0x0"] },
    // Lock: the position goes where nobody can ever take it out. A different id (someone minted
    // in between) is not ours, so the transfer - and the launch - reverts instead. v1: an address
    // nobody can sign for (its fees are lost too); v2: the locker, which can only collect fees.
    { contract_address: EKUBO.positionsNft, entry_point: "transfer_from", calldata: [hexFelt(BigInt(i.creator)), i.v2 ? hexFelt(BigInt(i.v2.locker ?? V2.locker)) : LP_LOCK_ADDRESS, ...u256(i.nftId)] },
    ...(i.v2 ? [{ contract_address: hexFelt(BigInt(i.v2.locker ?? V2.locker)), entry_point: "register", calldata: [hexFelt(i.nftId), ...key, ...bounds, hexFelt(BigInt(i.token)), hexFelt(i.v2.holdersBps), hexFelt(i.v2.taxBps ?? 0), hexFelt(i.v2.burnBps ?? 0)] }] : []),
    // The creator's fee share to a marketing wallet: set in the same transaction (only the
    // registered creator may, and they just registered).
    ...(i.v2 && i.feeWallet ? [{ contract_address: hexFelt(BigInt(i.v2.locker ?? V2.locker)), entry_point: "set_creator", calldata: [hexFelt(i.nftId), hexFelt(BigInt(i.feeWallet))] }] : []),
  ];
  // Atomic with the pool's creation, so nothing can trade in between: no minimum needed.
  if (i.devBuyRaw && i.devBuyRaw > 0n) calls.push(...swapCalls({ key: i.price.key, tokenIn: i.quote, tokenOut: i.token, amountIn: i.devBuyRaw, minOut: 0n, recipient: i.creator }));
  return calls;
}

/** A direct Ekubo swap through the router: pay in, swap, take at least `minOut`, refund the rest. */
/** `refundIn` (default true): a final clear(tokenIn) that hands back input the pool didn't take.
 *  It sends the router's WHOLE balance of tokenIn to the caller, so anything parked there by
 *  others comes along, and a STARKPad token in its launch window counts that as a buy ("max buy
 *  at launch" reverts the sell): left out when the pool is known to take the whole input. */
export function swapCalls(s: { key: PoolKey; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; recipient: string; refundIn?: boolean }): SnCall[] {
  const sellingToken0 = BigInt(s.tokenIn) === BigInt(s.key.token0);
  const limit = sellingToken0 ? MIN_SQRT_RATIO : MAX_SQRT_RATIO;
  return [
    { contract_address: s.tokenIn, entry_point: "transfer", calldata: [EKUBO.router, ...u256(s.amountIn)] },
    { contract_address: EKUBO.router, entry_point: "swap", calldata: [...poolKeyFelts(s.key), ...u256(limit), "0x0", hexFelt(BigInt(s.tokenIn)), ...i129(s.amountIn)] },
    { contract_address: EKUBO.router, entry_point: "clear_minimum_to_recipient", calldata: [hexFelt(BigInt(s.tokenOut)), ...u256(s.minOut), hexFelt(BigInt(s.recipient))] },
    ...(s.refundIn === false ? [] : [{ contract_address: EKUBO.router, entry_point: "clear", calldata: [hexFelt(BigInt(s.tokenIn))] }]),
  ];
}

/** LaunchParams of the fee locker's `launch` (cairo/starkpad/src/fee_locker.cairo): token, quote,
 *  pool fee, tick spacing, opening tick (i129), holders / tax / burn / platform fee bps. */
/** `split` (STARKPad v7's LaunchParamsV7 only): the rest of the per-launch split of the base fee, right after
 *  holders_bps: buyback_bps, marketing_bps, creator_bps, marketing_wallet (holders_bps is `holdersBps`). */
export function feeLockerLaunchCalldata(p: { token: string; quote: string; key: PoolKey; initialTick: number; holdersBps: number; taxBps: number; burnBps: number; platformFeeBps: number; split?: { buybackBps: number; marketingBps: number; creatorBps: number; marketingWallet: string } }): string[] {
  const s = p.split;
  return [hexFelt(BigInt(p.token)), hexFelt(BigInt(p.quote)), hexFelt(p.key.fee), hexFelt(p.key.tickSpacing), ...i129(p.initialTick), hexFelt(p.holdersBps), ...(s ? [hexFelt(s.buybackBps), hexFelt(s.marketingBps), hexFelt(s.creatorBps), hexFelt(BigInt(s.marketingWallet || "0x0"))] : []), hexFelt(p.taxBps), hexFelt(p.burnBps), hexFelt(p.platformFeeBps)];
}

/**
 * A fee-locker launch, in ONE transaction: the StarkPadToken (made for the fee locker), the
 * allocations, the pooled supply to the locker, `launch` (the locker opens the pool as its
 * extension and deposits the supply into Ekubo Core as the pool's only, locked liquidity), the
 * creator's fee wallet, then the opening buy through Ekubo's router. No Positions NFT anywhere.
 */
function feeLockerLaunchCalls(i: LaunchCallsInput): SnCall[] {
  const v = i.v2!;
  const locker = hexFelt(BigInt(v.locker!));
  if (!sameExt(i.price.key.extension, locker)) throw new Error("a fee-locker launch pool must carry the fee locker as its extension");
  const ctor = tokenCtorV2(i.name, i.symbol, i.supplyRaw, i.creator, i.quote, v);
  const calls: SnCall[] = [
    { contract_address: UDC, entry_point: "deploy_contract", calldata: [hexFelt(BigInt(tokenClassFor(v.locker))), hexFelt(BigInt(i.salt)), "0x1", hexFelt(ctor.length), ...ctor] },
    ...(i.allocations ?? []).map((a) => ({ contract_address: i.token, entry_point: "transfer", calldata: [hexFelt(BigInt(a.to)), ...u256(a.raw)] })),
    { contract_address: i.token, entry_point: "transfer", calldata: [locker, ...u256(i.pooledRaw)] },
    { contract_address: locker, entry_point: "launch", calldata: feeLockerLaunchCalldata({ token: i.token, quote: i.quote, key: i.price.key, initialTick: i.price.initialTick, holdersBps: v.holdersBps, taxBps: v.taxBps ?? 0, burnBps: v.burnBps ?? 0, platformFeeBps: v.platformFeeBps!, ...(isV7Locker(v.locker) ? { split: v7SplitOf(v) } : {}) }) },
    // The creator's fee share to a marketing wallet: the id is the locker's next one (another
    // launch landing first gives this one a different id, and set_creator then reverts it all).
    ...(i.feeWallet && v.feeLockerId ? [{ contract_address: locker, entry_point: "set_creator", calldata: [hexFelt(v.feeLockerId), hexFelt(BigInt(i.feeWallet))] }] : []),
  ];
  if (i.devBuyRaw && i.devBuyRaw > 0n) calls.push(...swapCalls({ key: i.price.key, tokenIn: i.quote, tokenOut: i.token, amountIn: i.devBuyRaw, minOut: 0n, recipient: i.creator }));
  return calls;
}
const sameExt = (a: string, b: string) => BigInt(a) === BigInt(b);

/** What a single-range position of `liquidity` holds at the pool's price (raw units, floats): the
 *  fee locker's positions live in Ekubo Core (no Positions NFT to ask get_token_info). Ekubo:
 *  amount0 = L * (1/sp - 1/su), amount1 = L * (sp - sl), with sp clamped into [sl, su]. */
export function positionAmounts(liquidity: bigint, sqrtRatioX128: bigint, lowerTick: number, upperTick: number): { amount0: number; amount1: number } {
  const L = Number(liquidity);
  const sl = Math.sqrt(priceOfTick(lowerTick)), su = Math.sqrt(priceOfTick(upperTick));
  const sp = Math.min(su, Math.max(sl, Number(sqrtRatioX128) / 2 ** 128));
  return { amount0: Math.max(0, L * (1 / sp - 1 / su)), amount1: Math.max(0, L * (sp - sl)) };
}
