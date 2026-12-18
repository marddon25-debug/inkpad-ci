// Starknet bundle wallets: fitting a transaction's gas limits into the STRK the wallet really holds, and a failed
// leg's reason in plain words.
//
// Why (2026-12-06, live "Sell: 0 landed · 1 failed" on every retry): the node refuses a v3 transaction before it runs
// when the account's STRK is below its MOST possible fee, Σ max_amount × max_price_per_unit. starknet.js sets both at
// +50% of the estimate, so the limit is 2.25x what the trade really costs. Measured on mainnet the same day: a $STARKPAD
// swap costs 0.34-0.53 STRK, so its limit is 0.77-1.19 STRK, while a bundle wallet that bought at 100% kept only
// 0.5 STRK. Every sell from such a wallet was refused, however often it was retried.
// Pure (no SDK, no network): lib/client/bundle/starknetAdapter.ts uses it, scripts/starknet-bundle-sell-gas.test.mjs pins it.

export type Bound = { max_amount: bigint | string; max_price_per_unit: bigint | string };
export type Bounds = Record<string, Bound>;

/** STRK a bundle buy leaves in each wallet for its later sell's gas: covers the measured worst sell limit (1.19 STRK). */
export const SN_GAS_RESERVE = 15n * 10n ** 17n;
/** STRK a sweep (Collect) can be charged at most: token + STRK transfers, measured well under this. */
export const SN_COLLECT_RESERVE = 5n * 10n ** 17n;
/** What the desk's buys leave in each wallet: its later sell AND its collect (live log 2026-12-12: 7 sells and 3 collects
 *  refused on wallets left with 0.01 STRK). */
export const SN_BUY_KEEP = SN_GAS_RESERVE + SN_COLLECT_RESERVE;

/** The most a v3 transaction can be charged: Σ max_amount × max_price_per_unit over its resources (tip 0). */
export const maxFeeOf = (rb: Bounds): bigint => Object.values(rb).reduce((a, r) => a + BigInt(r.max_amount) * BigInt(r.max_price_per_unit), 0n);

// starknet.js's own margin on an estimate (+50% amount, +50% price), undone to get the estimate back
const SDK_PCT = 150n;
// tighter margins tried in order, as [amount %, price %]: the amount never under +20% (a transaction that runs out of
// gas reverts and still pays), the price never under +10% (a price rise past it only makes the node refuse, at no cost)
const STEPS: [bigint, bigint][] = [[150n, 150n], [150n, 130n], [130n, 120n], [120n, 110n]];

/**
 * The SDK's limits when the wallet can cover them, else the widest tighter margin it can cover, else null (the
 * wallet can't pay this transaction's gas: say so, send nothing). `rb` is what estimateInvokeFee returned.
 */
export function fitBounds<T extends Bounds>(rb: T, balance: bigint): T | null {
  if (maxFeeOf(rb) <= balance) return rb;
  for (const [amt, px] of STEPS.slice(1)) {
    const out = {} as Record<string, Bound>;
    for (const [k, r] of Object.entries(rb)) {
      const a = BigInt(r.max_amount), p = BigInt(r.max_price_per_unit);
      out[k] = { max_amount: (a * amt + SDK_PCT - 1n) / SDK_PCT, max_price_per_unit: (p * px + SDK_PCT - 1n) / SDK_PCT };
    }
    if (maxFeeOf(out) <= balance) return out as T;
  }
  return null;
}

/** "1.19" from 1_190_000_000_000_000_000 (18 decimals, 2 places, rounded up so "needs" is never understated). */
export const strkText = (v: bigint, up = false): string => {
  const c = up ? (v + 10n ** 16n - 1n) / 10n ** 16n : v / 10n ** 16n;
  return `${c / 100n}.${(c % 100n).toString().padStart(2, "0")}`;
};

/** The sentence for a wallet that can't pay its own gas (nothing was sent). */
export const gasShortNote = (need: bigint, have: bigint): string =>
  `not enough STRK for gas: this trade can cost up to ${strkText(need, true)} STRK and the wallet holds ${strkText(have)}. Fund this wallet with STRK, then try again. Nothing was sent`;

/**
 * A failed leg's reason as a plain sentence, never a node's raw text. Our own API's and dry run's messages are
 * already sentences and pass through; anything that looks like RPC output becomes a known sentence or a generic one.
 * `sent`: the failure came from the send itself, so an unknown one may still have reached a node.
 */
export function plainLegError(e: unknown, sent = false): string {
  const m = String((e as Error)?.message ?? e ?? "").replace(/\s+/g, " ").trim();
  // the node refuses these at the door: nothing was sent, whatever step it came from
  if (/balance is smaller than|exceed(s|ed)? (the )?balance|resources? bounds .*exceed|insufficient (max )?fee|max fee .* exceed|fee .*exceeds? .*balance/i.test(m)) return "not enough STRK for gas in this wallet. Fund it with STRK, then try again. Nothing was sent";
  if (/invalid transaction nonce|nonce (is )?(too )?(old|low|high)|InvalidNonce/i.test(m)) return "this wallet's previous transaction is still settling. Wait a few seconds, then try again. Nothing was sent";
  if (/contract not found|is not deployed|undeployed/i.test(m)) return "this wallet's account isn't set up on chain yet and needs STRK for that. Fund it with STRK, then try again. Nothing was sent";
  if (/max price .* (lower|below)|gas price .* (rose|higher|exceed)/i.test(m)) return "network gas went up while sending. Try again. Nothing was sent";
  const maybe = sent ? "It may still land: check the wallet on the explorer before retrying" : "Nothing was sent";
  if (/timed? ?out|timeout|took too long/i.test(m)) return `the network was slow to answer. ${maybe}`;
  const raw = !m || /[{}[\]]|0x[0-9a-f]{12,}|\bRPC\b|jsonrpc|with params|^\d{1,3}:|error code|Transaction execution error|LibraryError|felt|selector/i.test(m);
  if (raw || sent) return `the network refused this trade. ${maybe}`;
  return m.length > 160 ? m.slice(0, 157) + "…" : m;
}

/** A landed-but-reverted transaction's reason in plain words (its gas was paid; the trade itself did not happen). */
export function plainRevert(reason: unknown): string {
  const m = String(reason ?? "");
  if (/u256_sub Overflow|insufficient balance|transfer amount exceeds balance|balance/i.test(m)) return "reverted on chain: the wallet held less than the trade needed when it ran";
  if (/slippage|minimum|insufficient output|min[_ ]?out|limit price|LIMIT|too little received/i.test(m)) return "reverted on chain: the price moved past the slippage limit. Try again or raise slippage";
  if (/out of gas|Out of gas/i.test(m)) return "reverted on chain: it ran out of gas. Try again";
  if (/max (buy|wallet) at launch/i.test(m)) return "reverted on chain: the token's launch protection limits trades in its first minutes. Try a smaller amount";
  return "reverted on chain: the trade did not happen (only its gas was paid)";
}
