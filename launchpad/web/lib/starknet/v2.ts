// STARKPad v2 launches: the StarkPadToken (launch protection + holder rewards) and the LP fee
// locker (cairo/starkpad). Shared by the browser and the server; addresses and class hashes come
// from v2.json, which cairo/scripts/deploy.mjs checks against the build before deploying.
import V2JSON from "./v2.json";
import { STARKPAD_FEES, STARKPAD_FEES_V2_ON } from "./feeSchedule";
import { byteArray, hexFelt, sameAddress, u256 } from "./encode";
import { V7, isV7Locker, type EarlyOptions } from "./v7";
import { snipeCalldata, type SnipeInput } from "./snipeTax";
import type { FeeSplit } from "./feeSplit";

export const V2 = { ...V2JSON, positions: () => V2JSON.ekubo.positions } as {
  positions: () => string;
  deployer: string; tokenClass: string; lockerClass: string; locker: string; lockerSalt: string;
  platformRecipient: string; platformBps: number; udc: string; avnuExchange: string;
  vault: string; vaultClass: string; vaultSalt: string;
  /** The Ekubo extension of taxed launch pools (cairo/starkpad/src/tax_pool.cairo). */
  taxPool: string; taxPoolClass: string; taxPoolSalt: string;
  ekubo: { core: string; positions: string; positionsNft: string; router: string };
};

/** Launch protection presets (anti-snipe): how long, and the per-wallet / per-buy caps. */
export const PROTECTION = {
  off: { secs: 0, maxWalletBps: 0, maxTxBps: 0, label: "Off" },
  standard: { secs: 300, maxWalletBps: 200, maxTxBps: 100, label: "5 min: max 2% per wallet, 1% per buy" },
  strict: { secs: 900, maxWalletBps: 100, maxTxBps: 50, label: "15 min: max 1% per wallet, 0.5% per buy" },
} as const;
export type ProtectionKey = keyof typeof PROTECTION;

/** Share of the creator's part of the trading fees that goes to holders. */
export const HOLDER_SHARES = [0, 25, 50, 75, 100] as const;

export interface V2Options {
  protectSecs: number; maxWalletBps: number; maxTxBps: number; holdersBps: number;
  /** Recipients never limited by the launch protection (STARKPad's fee wallet when fees are on). */
  exempt?: string[];
  /** Holders that earn no rewards (and are never limited): the platform owner's reserve wallet. */
  noRewards?: string[];
  /** The creator's tax inside the pool fee (bps), and the burned share of its token side. */
  taxBps?: number;
  burnBps?: number;
  /** The fee locker the token is made for (default V2.locker, v4; V5.locker for new launches once
   *  locker v5 is live; V6.locker - the on-chain platform fee - once that is live). */
  locker?: string;
  /** Fee-locker launches: the platform fee chosen for this launch (bps of every trade) and the
   *  launch id the locker will give it (launch_count + 1, read just before). */
  platformFeeBps?: number;
  feeLockerId?: bigint;
  /** STARKPad v7 (buyback locker, only when lib/starknet/v7.ts V7 is active): the per-launch split of the base fee
   *  (holders / buyback / marketing / creator, validated by ./feeSplit validateSplit; holdersBps above must equal
   *  split.holdersBps) and the token's early-buy window (StarkPadTokenV7 constructor tail). */
  split?: FeeSplit;
  early?: EarlyOptions;
  /** STARKPad v7 only: the anti-snipe buy tax (StarkPadTokenV7 constructor tail after the early window; checked with
   *  ./snipeTax checkSnipeInput). Absent = off (0, 0, no whitelist). */
  snipe?: SnipeInput;
}

/** The v7 LaunchParamsV7 split fields after holders_bps. Throws when a v7 launch carries no split, or one whose
 *  holders share differs from `holdersBps` (the calldata's holders_bps). */
export function v7SplitOf(o: V2Options): { buybackBps: number; marketingBps: number; creatorBps: number; marketingWallet: string } {
  const s = o.split;
  if (!s) throw new Error("a v7 launch needs its fee split");
  if (s.holdersBps !== o.holdersBps) throw new Error("v7 fee split: holders share mismatch");
  return { buybackBps: s.buybackBps, marketingBps: s.marketingBps, creatorBps: s.creatorBps, marketingWallet: s.marketingWallet || "0x0" };
}

/** The token class a launch on `locker` deploys: StarkPadTokenV7 on the v7 locker, else StarkPadToken. */
export const tokenClassFor = (locker: string | undefined | null) => (isV7Locker(locker) ? V7!.tokenClass : V2.tokenClass);

/** StarkPadTokenV7 constructor calldata (audit H-1/H-2): no core / positions / router / exemption lists, the token
 *  reads them from the v7 locker; then protection, the early window and the anti-snipe buy tax (snipe_bps,
 *  snipe_secs, whitelist length, entries: 0, 0, 0 when off). Exported for the tests (V7 is off in a checkout). */
export const tokenCtorV7 = (name: string, symbol: string, supplyRaw: bigint, creator: string, quote: string, o: V2Options) => [
  ...byteArray(name), ...byteArray(symbol), ...u256(supplyRaw),
  hexFelt(BigInt(creator)), hexFelt(BigInt(quote)), hexFelt(BigInt(o.locker!)),
  hexFelt(o.protectSecs), hexFelt(o.maxWalletBps), hexFelt(o.maxTxBps),
  hexFelt(o.early?.secs ?? 0), hexFelt(BigInt(o.early?.signer || "0x0")), hexFelt(o.early?.capBps ?? 0), hexFelt(o.early?.walletBps ?? 0),
  ...snipeCalldata(o.snipe?.bps ?? 0, o.snipe?.secs ?? 0, o.snipe?.whitelist ?? []),
];

/** StarkPadToken constructor calldata (StarkPadTokenV7's on the v7 locker). */
export const tokenCtorV2 = (name: string, symbol: string, supplyRaw: bigint, creator: string, quote: string, o: V2Options) => isV7Locker(o.locker) ? tokenCtorV7(name, symbol, supplyRaw, creator, quote, o) : [
  ...byteArray(name), ...byteArray(symbol), ...u256(supplyRaw),
  hexFelt(BigInt(creator)), hexFelt(BigInt(quote)), hexFelt(BigInt(o.locker ?? V2.locker)),
  hexFelt(BigInt(V2.ekubo.core)), hexFelt(BigInt(V2.ekubo.positions)), hexFelt(BigInt(V2.ekubo.router)),
  hexFelt(o.protectSecs), hexFelt(o.maxWalletBps), hexFelt(o.maxTxBps),
  // pass_through: aggregator exchanges (AVNU) - pass-through hops, earn no rewards
  hexFelt(1 + (o.noRewards ?? []).length), hexFelt(BigInt(V2.avnuExchange)), ...(o.noRewards ?? []).map((a) => hexFelt(BigInt(a))),
  // exempt recipients
  hexFelt((o.exempt ?? []).length), ...(o.exempt ?? []).map((a) => hexFelt(BigInt(a))),
];

/**
 * Locker v5 (cairo/starkpad/src/locker_v5.cairo): v4 plus the platform owner's takeover powers
 * (reassign a launch's creator share / tax receiver, or send either to the token's holders). Its
 * own tax-pool extension instance (the v4 one only accepts tokens made for v4). Present in
 * v2.json only once deployed (cairo/scripts/deploy-v5.mjs writes lockerV5*), so nothing changes
 * before that. Fork tests may set STARKPAD_V5_TEST_JSON outside production (server only).
 */
export interface V5Config { locker: string; lockerClass: string; taxPool: string; owner: string }
const v5Json = V2JSON as { lockerV5?: string; lockerV5Class?: string; taxPoolV5?: string; lockerV5Owner?: string };
function v5TestOverride(): V5Config | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production") return null;
  const raw = process.env.STARKPAD_V5_TEST_JSON;
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as V5Config;
    return j.locker && j.lockerClass && j.taxPool ? j : null;
  } catch {
    return null;
  }
}
export const V5: V5Config | null =
  v5Json.lockerV5 && v5Json.lockerV5Class && v5Json.taxPoolV5
    ? { locker: v5Json.lockerV5, lockerClass: v5Json.lockerV5Class, taxPool: v5Json.taxPoolV5, owner: v5Json.lockerV5Owner ?? V2JSON.platformRecipient }
    : v5TestOverride();
export const isV5Locker = (a: string | undefined | null) => !!a && !!V5 && sameAddress(V5.locker, a);

/**
 * The fee locker (cairo/starkpad/src/fee_locker.cairo): STARKPad's platform fee ON CHAIN, on every
 * trade of a launch on any app, router or aggregator. One contract is the pool's Ekubo extension
 * (nobody else can open, add to or remove from a launch pool), its only liquidity (held in Ekubo
 * Core, locked forever) and the fee splitter: pool fee = tier + creator tax + platform fee, the
 * platform fee chosen per launch (0-6%, inside the locker's range) and only ever lowered.
 * Present in v2.json only once deployed (cairo/scripts/deploy-fee.mjs writes feeLocker*), so
 * nothing changes before that. Fork tests may set STARKPAD_V6_TEST_JSON outside production.
 */
export interface V6Config { locker: string; lockerClass: string; owner: string; minBps: number; maxBps: number; defaultBps: number }
const v6Json = V2JSON as { feeLocker?: string; feeLockerClass?: string; feeLockerOwner?: string; feeLockerMinBps?: number; feeLockerMaxBps?: number; feeLockerDefaultBps?: number };
function v6TestOverride(): V6Config | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production") return null;
  const raw = process.env.STARKPAD_V6_TEST_JSON;
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<V6Config>;
    return j.locker && j.lockerClass ? { locker: j.locker, lockerClass: j.lockerClass, owner: j.owner ?? V2JSON.platformRecipient, minBps: j.minBps ?? 0, maxBps: j.maxBps ?? 600, defaultBps: j.defaultBps ?? 100 } : null;
  } catch {
    return null;
  }
}
// V2 fee schedule (lib/starknet/feeSchedule.ts): the range and default the app shows and proposes for NEW launches are
// the schedule's (after the owner's set_fee_range on chain); off, exactly v2.json's. The chain's own range still decides.
const v6Fees = STARKPAD_FEES_V2_ON ? STARKPAD_FEES.onchainPlatform : null;
export const V6: V6Config | null =
  v6Json.feeLocker && v6Json.feeLockerClass
    ? { locker: v6Json.feeLocker, lockerClass: v6Json.feeLockerClass, owner: v6Json.feeLockerOwner ?? V2JSON.platformRecipient, minBps: v6Fees?.minBps ?? v6Json.feeLockerMinBps ?? 0, maxBps: v6Fees?.maxBps ?? v6Json.feeLockerMaxBps ?? 600, defaultBps: v6Fees?.defaultBps ?? v6Json.feeLockerDefaultBps ?? 100 }
    : v6TestOverride();
/** A fee-locker-family contract (v6, or v7 when active): same launch / collect / terms / position_state ABI. */
export const isFeeLocker = (a: string | undefined | null) => !!a && ((!!V6 && sameAddress(V6.locker, a)) || isV7Locker(a));
/** Every STARKPad fee locker a v2 token can be pinned to, newest first: the fee locker (once
 *  live), v5 (once live), v4, v3, and the first v2 one. */
export const STARKPAD_LOCKERS = [...(V7 ? [V7.locker] : []), ...(V6 ? [V6.locker] : []), ...(V5 ? [V5.locker] : []), V2.locker, "0x02ac4d26a516f14550b81d57b4b6390ff1366fb0706accf547d397136885911", "0x040c31d53c1e517c13cca0caf5f4fe4ad2e64de0f0c11016ea0eaf4ef628daf1"];
/** The tax-pool extension that accepts tokens made for `locker`. */
export const taxPoolFor = (locker: string | undefined | null) => (isV5Locker(locker) ? V5!.taxPool : V2.taxPool);
