// Multi-wallet bundle buys on the UniPad Stellar pad (contracts/stellar/pad_launch):
// `create_bundle` = create + dev buy + up to AT_LAUNCH legs in the launch transaction, then
// `bundle_buy` follow-ups of up to PER_CHUNK legs. A Soroban transaction carries ONE contract call,
// so the pad delivers each leg's tokens to its recipient itself (recipients need no XLM and no
// trustline: a token balance is a contract-data entry). Pure (curve math only), node-tested in
// scripts/stellar-bundle.test.mjs.
//
// Capacity, measured (pad/src/test.rs `bundle_capacity_under_mainnet_limits`, the SDK's mainnet
// limits = the live mainnet ConfigSetting entries read 2026-10-15, and the testnet proof
// scripts/e2e-bundle.mjs): CONTRACT EVENTS bind at 16,384 bytes per transaction. A leg emits a
// Trade event + the token's transfer event (~692 B); a bundle adds one XLM pull + one Bundled
// event (~490 B). bundle_buy fits 22 legs (23 = 16,408 B), create_bundle with the longest
// metadata and a dev buy fits 20. Instructions (~0.9M/leg of 400M), write entries (1/leg of 200)
// and tx size (~250 B/leg of 132 KB) are far away. Chosen with >= 15% headroom on every limit:
import { applyBuy, freshCurve, quoteBuy, type CurveState } from "./curve";

export const STELLAR_BUNDLE_CAPACITY = { atLaunch: 16, perChunk: 19 } as const;
/** The measured hard limits (events), for reference only: plans use the capacity above. */
export const STELLAR_BUNDLE_MEASURED_MAX = { atLaunch: 20, perChunk: 22 } as const;
/** Atomic-app-fee pads (2026-10-17+): each call also carries one XLM transfer + one app_fee_taken
 *  event (~544 B more), measured with the fee on: bundle_buy fits 21 legs, create_bundle (longest
 *  metadata + opening buy) 19 (18 once the launch also sends the platform's 1% supply cut: one more
 *  token transfer + supply_cut_taken; 15 legs = 13,872 B, 84.7%); >= 15% headroom kept at 18 / 15
 *  (testnet: 200 wallets = 12 txs). */
export const STELLAR_BUNDLE_CAPACITY_APP_FEE = { atLaunch: 15, perChunk: 18 } as const;
export const STELLAR_BUNDLE_MEASURED_MAX_APP_FEE = { atLaunch: 18, perChunk: 21 } as const;
/** The plan capacity for a pad (atomic app fee or not). */
export const stellarBundleCapacity = (atomicAppFee: boolean) => (atomicAppFee ? STELLAR_BUNDLE_CAPACITY_APP_FEE : STELLAR_BUNDLE_CAPACITY);

export interface LegQuotes {
  /** Tokens each leg receives, in order (only up to `graduatesAt` when a leg sells out the curve). */
  tokens: bigint[];
  /** XLM each leg spends (= its offer unless it completes the curve). */
  spent: bigint[];
  /** The curve after the last quoted leg. */
  after: CurveState;
  /** Index of the leg that would complete the curve, or null. */
  graduatesAt: number | null;
}

/** Quote legs one after another on `m`, exactly as the pad runs them (each on the curve the
 *  previous leg left; `appBps` = the app fee each leg pays on atomic-app-fee pads). Stops at the
 *  leg that would complete the curve. */
export function quoteLegs(m: CurveState, amounts: bigint[], appBps: bigint = 0n): LegQuotes {
  let st = m;
  const tokens: bigint[] = [];
  const spent: bigint[] = [];
  for (let i = 0; i < amounts.length; i++) {
    const q = quoteBuy(st, amounts[i], appBps);
    tokens.push(q.tokensOut);
    spent.push(q.xlmSpent);
    st = applyBuy(st, q);
    if (q.graduates) return { tokens, spent, after: st, graduatesAt: i };
  }
  return { tokens, spent, after: st, graduatesAt: null };
}

/** What a launch bundle buys: the dev buy first (it runs inside `create` before the legs), then
 *  every wallet in order, all on the fresh curve. `devTokens` 0 when there is no dev buy. */
export function launchBundleQuotes(virtualXlm: bigint, feeBps: bigint, devBuy: bigint, amounts: bigint[], appBps: bigint = 0n, cutBps: bigint = 0n): LegQuotes & { devTokens: bigint } {
  let m = freshCurve(virtualXlm, feeBps, cutBps);
  let devTokens = 0n;
  if (devBuy > 0n) {
    const q = quoteBuy(m, devBuy, appBps);
    if (q.graduates) return { tokens: [], spent: [], after: applyBuy(m, q), graduatesAt: -1, devTokens: q.tokensOut };
    devTokens = q.tokensOut;
    m = applyBuy(m, q);
  }
  return { ...quoteLegs(m, amounts, appBps), devTokens };
}

/** Why a bundle cannot be sent as it stands, or null. Bundles never complete the curve: the
 *  graduating leg's extra events would not fit a full chunk, and a leg after it would revert. */
export function bundleProblem(q: LegQuotes, n: number): string | null {
  if (q.graduatesAt === -1) return "The opening buy alone would buy the whole curve. Buy less.";
  if (q.graduatesAt !== null) return `Wallet ${q.graduatesAt + 1} of ${n} would buy the rest of the curve. Lower the amounts: a bundle never completes the curve (use a single buy for that).`;
  if (q.tokens.some((t) => t <= 0n)) return `Wallet ${q.tokens.findIndex((t) => t <= 0n) + 1}'s amount is too small to buy any token.`;
  return null;
}

/** Addresses the pad accepts as recipients: G… accounts and C… contracts (not M… muxed, not the
 *  pad itself; the token's own pool is refused by the token until graduation). Shape only: the
 *  editor's isAddress adds the checksum. */
export function recipientProblem(addr: string, padId: string, pair?: string | null): string | null {
  if (!/^[GC][A-Z2-7]{55}$/.test(addr)) return `${addr.slice(0, 12)}… is not a Stellar account (G…) or contract (C…).`;
  if (addr === padId) return "The pad itself cannot receive a bundle leg.";
  if (pair && addr === pair) return "The token's pool cannot receive tokens before graduation.";
  return null;
}
