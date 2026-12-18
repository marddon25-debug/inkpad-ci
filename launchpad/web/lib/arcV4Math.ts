// Pure maths for ArcV4Launcher tokens (Uniswap v4 pool owned by pad v3.2's PadV4Venue): price from
// the pool's sqrtPriceX96, the venue's seeded range, the pool's token/USDC amounts, and Swap-event
// decoding. No I/O: lib/server/arcLauncherRead.ts does the reads, the tests check these numbers.
import { arcV3EncodeSqrtPrice, arcV3TickAtSqrtPrice } from "./arcV3Preparation";
import { arcCandidateSqrtPriceAtTick } from "./arcCandidatePreparation";

export const ARC_V4_TICK_SPACING = 60; // PadV4Venue.TICK_SPACING
export const ARC_V4_MAX_USABLE_TICK = 887220; // TickMath.maxUsableTick(60)
export const ARC_V4_SUPPLY = 1_000_000_000n * 10n ** 18n;
const Q96 = 1n << 96n;

/** USDC (6 dp) per whole token (18 dp) at `sqrtPriceX96`. */
export function arcV4Price(sqrtPriceX96: bigint, tokenIsCurrency0: boolean, quoteDecimals = 6): number {
  if (sqrtPriceX96 <= 0n) return 0;
  const p = Number(sqrtPriceX96) / 2 ** 96;
  const raw = p * p; // currency1 per currency0, raw units
  const perToken = tokenIsCurrency0 ? raw : 1 / raw; // raw quote per raw token
  return perToken * 10 ** (18 - quoteDecimals);
}

const alignDown = (t: number) => {
  const r = t % ARC_V4_TICK_SPACING;
  return r < 0 ? t - r - ARC_V4_TICK_SPACING : t - r;
};
const alignUp = (t: number) => {
  const d = alignDown(t);
  return d === t ? t : d + ARC_V4_TICK_SPACING;
};

/** The single-sided range PadV4Venue.openDirect seeded for an opening FDV of `openMcapRaw` USDC. */
export function arcV4SeedRange(openMcapRaw: bigint, tokenIsCurrency0: boolean): { lower: number; upper: number } {
  const target = tokenIsCurrency0 ? arcV3EncodeSqrtPrice(openMcapRaw, ARC_V4_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V4_SUPPLY, openMcapRaw);
  const floor = arcV3TickAtSqrtPrice(target);
  if (tokenIsCurrency0) return { lower: alignDown(floor), upper: ARC_V4_MAX_USABLE_TICK };
  // ArcV4Launcher.encodeSqrtPrice rounds a token-is-currency1 target UP to the next tick boundary
  // (internal audit B-3), so the venue's upper edge is alignUp(ceil tick), never one tick short.
  const ceil = arcCandidateSqrtPriceAtTick(floor) === target ? floor : floor + 1;
  return { lower: -ARC_V4_MAX_USABLE_TICK, upper: alignUp(ceil) };
}

/** sqrtPriceX96 clamped into the seeded range [lower, upper]. Outside it the pool holds no liquidity
 *  at all, and before the first buy anyone can park slot0 at the swap price limit for free with a
 *  zero-amount swap (internal audit B-2): read raw, the token would show a 0 or astronomical price
 *  while it still trades at the seeded edge. Every price the app shows goes through this. */
export function arcV4ClampSqrt(sqrtPriceX96: bigint, lower: number, upper: number): bigint {
  const sa = arcCandidateSqrtPriceAtTick(lower);
  const sb = arcCandidateSqrtPriceAtTick(upper);
  return sqrtPriceX96 < sa ? sa : sqrtPriceX96 > sb ? sb : sqrtPriceX96;
}

/** Token and USDC (raw) held by liquidity `L` over [lower, upper] at `sqrtPriceX96`. */
export function arcV4PositionAmounts(L: bigint, sqrtPriceX96: bigint, lower: number, upper: number, tokenIsCurrency0: boolean): { token: bigint; quote: bigint } {
  if (L <= 0n || sqrtPriceX96 <= 0n) return { token: 0n, quote: 0n };
  const sa = arcCandidateSqrtPriceAtTick(lower);
  const sb = arcCandidateSqrtPriceAtTick(upper);
  const sp = sqrtPriceX96 < sa ? sa : sqrtPriceX96 > sb ? sb : sqrtPriceX96;
  const amount0 = sp >= sb ? 0n : (L * Q96 * (sb - sp)) / sb / sp;
  const amount1 = sp <= sa ? 0n : (L * (sp - sa)) / Q96;
  return tokenIsCurrency0 ? { token: amount0, quote: amount1 } : { token: amount1, quote: amount0 };
}

/** A v4 Swap event's deltas are the SWAPPER's (positive = received), before the hook's fee. */
export function arcV4DecodeSwap(amount0: bigint, amount1: bigint, tokenIsCurrency0: boolean) {
  const t = tokenIsCurrency0 ? amount0 : amount1;
  const q = tokenIsCurrency0 ? amount1 : amount0;
  return { side: (t > 0n ? "buy" : "sell") as "buy" | "sell", tokenRaw: t < 0n ? -t : t, quoteRaw: q < 0n ? -q : q };
}

/** Fold Transfer logs (in chain order) into balances. */
export function arcFoldTransfers(balances: Map<string, bigint>, logs: { from: string; to: string; value: bigint }[]): Map<string, bigint> {
  for (const l of logs) {
    const f = l.from.toLowerCase();
    const t = l.to.toLowerCase();
    if (f !== "0x0000000000000000000000000000000000000000") balances.set(f, (balances.get(f) ?? 0n) - l.value);
    balances.set(t, (balances.get(t) ?? 0n) + l.value);
  }
  return balances;
}

/** What a tx's receipt says the PoolManager paid out (raw token / quote), NET of the pool's fees: Transfer logs FROM the
 *  PoolManager, minus those to the platform / vault / hook (where the launcher's fees go). The Swap event's amounts are
 *  gross (pre-hook), so a UNIPAD buy showed 47.1M tokens where the trader got 44.8M (audit R5T-3). */
const ARC_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export function arcPaidOut(
  logs: readonly { address: string; topics: readonly (string | null)[]; data: string }[],
  f: { pm: string; token: string; quote: string; feeTo: readonly string[] },
): { token: bigint; quote: bigint } {
  const pm = f.pm.toLowerCase(), tok = f.token.toLowerCase(), q = f.quote.toLowerCase();
  const skip = new Set(f.feeTo.map((a) => a.toLowerCase()));
  let token = 0n, quote = 0n;
  for (const lg of logs) {
    if (lg.topics[0] !== ARC_TRANSFER_TOPIC || lg.topics.length < 3 || !lg.topics[1] || !lg.topics[2]) continue;
    if (`0x${lg.topics[1].slice(26)}`.toLowerCase() !== pm || skip.has(`0x${lg.topics[2].slice(26)}`.toLowerCase())) continue;
    const a = lg.address.toLowerCase();
    if (a === tok) token += BigInt(lg.data);
    else if (a === q) quote += BigInt(lg.data);
  }
  return { token, quote };
}
