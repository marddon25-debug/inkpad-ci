import "server-only";
import { getAddress } from "viem";
import { kvClaim, kvLoad, kvMutate, kvUnclaim } from "./kv";
import { bridgeReferralBps, tradeReferralBps } from "@/lib/bridge/fee";
import { APP_SWAP_FEE_BPS } from "@/lib/appFee";
import { buildReferralTree } from "@/lib/referralMerkle";
import { canBind, feeEventKey, feeHumanUnits, tradeReferralShare } from "@/lib/referralTrade";
import { isFeeOwner } from "@/lib/platformFees";

// Off-chain referral program. Referrers share a link (?ref=<their address>); the first
// referrer a trader arrives with is bound to them permanently (first-touch). Every trade
// that trader makes through the UI accrues 20% of the app fee it paid to the referrer as a
// claimable reward: as bps of the traded quote volume that is 20% of the LIVE app fee (6 bps at
// 0.3%, 20 bps at 1%). Zero on-chain gas - it is paid out of the platform's fee, never added on.
// (It was a fixed 0.1% of volume, which at a 0.3% fee paid 33% instead of the promised 20%.)
export const referralTradeBps = (): number => tradeReferralBps(APP_SWAP_FEE_BPS);
/** Bridge referrals. 20% of the bridge fee (bridgeReferralBps() = 22 bps = 0.22% of the amount at
 *  the live 1.1% fee), paid OUT of that fee - so the platform keeps the other 80% (0.88% of the
 *  amount) and the person who sent the user earns a fifth of the fee. The user pays the same fee
 *  either way; nothing is added on top of the quote. Derived from the live fee in lib/bridge/fee.ts
 *  so the browser's quote to the referrer and the credit here can never drift. */
export { bridgeReferralBps };

/** Canonical message a TRADER signs to authorize binding to `referrer` (must match the
 *  client). Verified server-side before any first-touch binding, so a referrer can't be
 *  attributed to a trader who didn't choose it. */
export function referralBindMessage(trader: string, referrer: string, label: ReferralLabel = "0xvault.fun"): string {
  return `${label} referral\ntrader: ${getAddress(trader)}\nreferrer: ${getAddress(referrer)}`;
}
/** The site name a bind message opens with: the wallet prompt names the site the person is on (INK Launcher on INK Launcher,
 *  owner 2026-12-18). The program is one; the server accepts each label, and nothing else. */
export const REFERRAL_LABELS = ["0xvault.fun", "INK Launcher"] as const;
export type ReferralLabel = (typeof REFERRAL_LABELS)[number];
/** Every message a trader may have signed to bind `referrer` (one per label). */
export const referralBindMessages = (trader: string, referrer: string): string[] =>
  REFERRAL_LABELS.map((l) => referralBindMessage(trader, referrer, l));

type Ledger = {
  referred: string[]; // unique trader addresses (lowercase) attributed to this referrer
  trades: number;
  rewards: Record<string, number>; // per quote asset: accrued reward OWED (bridge 20% + trade 20%)
  volume: Record<string, number>; // per quote asset: total referred bridge volume
  /** per quote asset: total APP FEE the referees generated on trades (the base the 20% is of).
   *  Optional so a blob written before trade attribution existed still loads. */
  fees?: Record<string, number>;
  /** per quote asset: how much of `rewards` the owner has marked paid out (off-chain). */
  paid?: Record<string, number>;
};
/** One recorded payout (the owner marking a referrer settled), for an honest paid/owed history. */
type Payout = { referrer: string; by: string; at: number; amounts: Record<string, number> };
type Store = {
  bindings: Record<string, string>; // trader(lc) -> referrer(lc), first-touch
  ledger: Record<string, Ledger>; // referrer(lc) -> ledger
  seen: Record<string, 1>; // processed txHashes (dedup, bridge + legacy)
  /** processed fee events, keyed `tx:logIndex` (trade attribution dedup). */
  seenFees?: Record<string, 1>;
  /** owner payout records, newest last. */
  payouts?: Payout[];
  /** fee events of traders not bound YET (trader(lc) -> events), credited if they bind within 24 h. */
  pending?: Record<string, PendingFee[]>;
};
type PendingFee = { txHash: string; logIndex: number; amount: string; symbol: string; decimals: number; at: number; countTrade?: boolean };
const PENDING_TTL_MS = 24 * 3600_000;

const KEY = "referrals";
const empty = (): Store => ({ bindings: {}, ledger: {}, seen: {}, seenFees: {}, payouts: [] });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());
/** One key per credited tx, taken with SET NX. Rewards are paid out of the platform fee, so
 *  a double credit is a real loss: the old check read `seen` out of the blob, which two
 *  concurrent lambdas both pass before either has written. The claim is the mutex. */
const seenKey = (txHash: string) => `referrals:seen:${lc(txHash)}`;
/** One key per credited FEE event (tx + log index), same mutex doctrine as `seenKey`. */
const feeSeenKey = (eventKey: string) => `referrals:feeseen:${eventKey}`;

const lc = (a: string) => a.toLowerCase();
function isAddr(a: unknown): a is string {
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
}
function emptyLedger(): Ledger {
  return { referred: [], trades: 0, rewards: {}, volume: {}, fees: {}, paid: {} };
}

/** Bind a trader to a referrer (first-touch, permanent) INTO an already-loaded store, using the
 *  single shared rule set (lib/referralTrade.canBind): no self-referral, first-touch wins.
 *  Mutates `s`; the caller persists. */
function bindInto(s: Store, trader: string, referrer: string): void {
  if (!canBind(trader, referrer, s.bindings[lc(trader)])) return;
  const t = lc(trader);
  const r = lc(referrer);
  s.bindings[t] = r;
  const led = (s.ledger[r] ||= emptyLedger());
  if (!led.referred.includes(t)) led.referred.push(t);
}

/** Record a referred trade. Reward = 20% of the app fee on the quote volume, credited to the referrer
 *  the trader is bound to. Dedups by txHash. `referrer` (from the link) binds first-touch. */
export async function record(input: {
  trader: string;
  referrer?: string;
  quoteSymbol: string;
  volume: number;
  txHash: string;
  /** Rate for THIS credit. Trades use referralTradeBps(); bridge burns use bridgeReferralBps().
   *  Never taken from a request body - the caller is a route that picked it by action. */
  bps?: number;
  /** A reward already computed from a VERIFIED on-chain fee (record-fee: 20% of what the tx paid
   *  our fee wallets). When set it is the credit, and `volume` is that fee. Server-side only. */
  reward?: number;
}): Promise<{ ok: boolean; reason?: string }> {
  const { trader, referrer, quoteSymbol, volume, txHash } = input;
  // Honor ONLY the known bridge rate (derived live from the fee); anything else falls to the
  // trade rate. The rate is never taken from the request body, so a caller can't inflate it.
  const rate = input.bps === bridgeReferralBps() ? input.bps : referralTradeBps();
  if (!isAddr(trader)) return { ok: false, reason: "bad trader" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash || "")) return { ok: false, reason: "bad tx" };
  // Bound the volume: > 0, finite, and sane. A single trade of >1e9 quote units is
  // impossible on these markets - reject it so a spoofed value can't inflate rewards.
  if (!(volume > 0) || !isFinite(volume) || volume > 1e9) return { ok: false, reason: "bad volume" };
  const sym = String(quoteSymbol || "").slice(0, 8) || "?";

  // Take the tx BEFORE touching the ledger. Whoever wins the claim is the only caller that
  // can credit this trade, however many lambdas are handling it at once.
  const key = seenKey(txHash);
  if (!(await kvClaim(key, lc(trader)))) return { ok: false, reason: "duplicate" };

  let credited = false;
  try {
    const reason = await kvMutate<Store, string | null>(KEY, empty, (s) => {
      if (s.seen[lc(txHash)]) return { result: "duplicate" }; // credited before claim keys existed

      // establish/resolve the binding (first-touch if a referrer link was used)
      if (referrer && isAddr(referrer)) bindInto(s, trader, referrer);
      const r = s.bindings[lc(trader)];
      if (!r) return { result: "no referrer" };

      s.seen[lc(txHash)] = 1;
      const led = (s.ledger[r] ||= emptyLedger());
      led.trades += 1;
      const reward = input.reward !== undefined && input.reward > 0 && Number.isFinite(input.reward) ? input.reward : (volume * rate) / 10000;
      led.rewards[sym] = (led.rewards[sym] || 0) + reward;
      led.volume[sym] = (led.volume[sym] || 0) + volume;
      return { next: s, result: null };
    });
    credited = reason === null;
    return credited ? { ok: true } : { ok: false, reason: reason! };
  } finally {
    // Nothing was credited (no referrer yet, or the store write failed), so the tx must stay
    // claimable - the same trade should still count once the trader signs a bind.
    if (!credited) await kvUnclaim(key, lc(trader));
  }
}

/**
 * Bind a trader to a referrer and NOTHING else - no reward credit. This is what the client
 * "record"/"bind" actions do now: a bind carries no value, so the trader's signature (checked by
 * the route) is the whole authorization. Trade REWARDS are credited on-chain by recordFeeShare,
 * so binding and crediting are separate and a trade is never double-counted.
 */
export async function bindTrader(trader: string, referrer: string): Promise<{ ok: boolean }> {
  if (!isAddr(trader) || !isAddr(referrer)) return { ok: false };
  let held: PendingFee[] = [];
  await kvMutate<Store, void>(KEY, empty, (s) => {
    bindInto(s, trader, referrer);
    held = (s.pending?.[lc(trader)] ?? []).filter((p) => Date.now() - p.at < PENDING_TTL_MS);
    if (s.pending) delete s.pending[lc(trader)];
    return { next: s, result: undefined };
  });
  // Trades made shortly BEFORE the bind (the signature came after the first trade) still earn the referrer.
  for (const p of held) {
    await recordFeeShare({ trader, txHash: p.txHash, logIndex: p.logIndex, amount: BigInt(p.amount), symbol: p.symbol, decimals: p.decimals, countTrade: p.countTrade }).catch(() => null);
  }
  return { ok: true };
}

/**
 * Credit one PadFeeRouter AppFeeTaken event: the referrer the TRADER is bound to earns 20% of the
 * app fee that trade paid (buys AND sells). The fee amount and its asset come from the chain's own
 * event, never a caller - a referral reward is value. Deduped by tx+logIndex; a trade by an unbound
 * trader credits nothing and is not consumed (so a later bind-then-trade still earns normally).
 *
 * `amount` is the fee in the asset's raw units; `decimals`/`symbol` name that asset (from the
 * chain's quote table - an asset we cannot scale is not credited, never guessed at 0 either way).
 */
export async function recordFeeShare(input: {
  trader: string;
  txHash: string;
  logIndex: number;
  amount: bigint;
  symbol: string;
  decimals: number;
  /** false for the platform-fee credit of a trade whose app fee was already counted (one trade, not two). */
  countTrade?: boolean;
}): Promise<{ ok: boolean; reason?: string }> {
  const { trader, txHash, logIndex, amount, decimals } = input;
  if (!isAddr(trader)) return { ok: false, reason: "bad trader" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash || "")) return { ok: false, reason: "bad tx" };
  if (!Number.isInteger(logIndex) || logIndex < 0) return { ok: false, reason: "bad log" };
  const fee = feeHumanUnits(amount, decimals);
  if (!(fee > 0) || !isFinite(fee) || fee > 1e9) return { ok: false, reason: "bad fee" };
  const sym = String(input.symbol || "").slice(0, 8) || "?";
  const share = tradeReferralShare(fee);
  if (!(share > 0)) return { ok: false, reason: "zero share" };

  const eventKey = feeEventKey(txHash, logIndex);
  const key = feeSeenKey(eventKey);
  if (!(await kvClaim(key, lc(trader)))) return { ok: false, reason: "duplicate" };

  let credited = false;
  try {
    const reason = await kvMutate<Store, string | null>(KEY, empty, (s) => {
      s.seenFees ||= {};
      if (s.seenFees[eventKey]) return { result: "duplicate" };
      const r = s.bindings[lc(trader)];
      if (!r) {
        // Not bound yet: hold the event for 24 h, credited if this trader binds (bindTrader). The claim key is
        // released below, so the held credit can still go through exactly once.
        s.pending ||= {};
        const list = (s.pending[lc(trader)] ||= []).filter((p) => Date.now() - p.at < PENDING_TTL_MS);
        if (!list.some((p) => p.txHash === txHash && p.logIndex === logIndex) && list.length < 50) {
          list.push({ txHash, logIndex, amount: amount.toString(), symbol: sym, decimals, at: Date.now(), countTrade: input.countTrade });
        }
        s.pending[lc(trader)] = list;
        return { next: s, result: "no referrer" };
      }
      s.seenFees[eventKey] = 1;
      const led = (s.ledger[r] ||= emptyLedger());
      if (input.countTrade !== false) led.trades += 1;
      led.rewards[sym] = (led.rewards[sym] || 0) + share;
      (led.fees ||= {})[sym] = (led.fees[sym] || 0) + fee;
      return { next: s, result: null };
    });
    credited = reason === null;
    return credited ? { ok: true } : { ok: false, reason: reason! };
  } finally {
    // No binding yet (or the write failed): keep the event claimable so a bind-then-rescan credits it.
    if (!credited) await kvUnclaim(key, lc(trader));
  }
}

/** The referrer a trader is bound to (first touch), or null. The bundle pays that referrer its 20% share of each
 *  bundle fee straight from the bundle wallets (lib/client/arcWalletBundle.ts), so it asks who it is. */
export async function referrerOf(trader: string): Promise<string | null> {
  if (!isAddr(trader)) return null;
  return (await load()).bindings[lc(trader)] ?? null;
}

/** A referrer's stats (safe empty if none), with `owed` = rewards still unpaid, per asset. */
export async function stats(referrer: string): Promise<Ledger & { address: string; owed: Record<string, number> }> {
  const led = (isAddr(referrer) ? (await load()).ledger[lc(referrer)] : null) || emptyLedger();
  return { address: isAddr(referrer) ? getAddress(referrer) : "", ...led, owed: owedOf(led) };
}

/** What a ledger still owes per asset: the accrued reward minus whatever the owner marked paid,
 *  floored at 0. An unread/absent paid map is treated as nothing paid (owed = full reward). */
function owedOf(led: Ledger): Record<string, number> {
  const owed: Record<string, number> = {};
  for (const sym of Object.keys(led.rewards || {})) {
    const net = (led.rewards[sym] || 0) - (led.paid?.[sym] || 0);
    if (net > 1e-12) owed[sym] = net;
  }
  return owed;
}

/**
 * OWNER PAYOUT VIEW: every referrer who is owed something, with what they earned, what was paid,
 * and what is still owed, per asset. Off-chain accounting - the owner pays out from the platform
 * fee wallet and marks it here. The caller (route) must already have proven the owner's signature.
 */
export async function ownerSummary(): Promise<{
  referrers: { address: string; referred: number; trades: number; rewards: Record<string, number>; paid: Record<string, number>; owed: Record<string, number> }[];
  payouts: Payout[];
}> {
  const s = await load();
  const referrers = Object.entries(s.ledger)
    .map(([addr, l]) => ({
      address: getAddress(addr),
      referred: l.referred.length,
      trades: l.trades,
      rewards: l.rewards || {},
      paid: l.paid || {},
      owed: owedOf(l),
    }))
    .filter((r) => Object.keys(r.owed).length > 0 || Object.keys(r.paid).length > 0)
    .sort((a, b) => sumOf(b.owed) - sumOf(a.owed));
  return { referrers, payouts: (s.payouts || []).slice(-100).reverse() };
}

function sumOf(m: Record<string, number>): number {
  return Object.values(m).reduce((t, n) => t + (n || 0), 0);
}

/**
 * OWNER marks a referrer settled: records the amount paid (the full current owed, per asset) so
 * `owed` drops to 0 and a dated payout lands in the history. Does NOT move funds - the on-chain
 * send is the owner's own wallet action. `by` must be the platform-owner wallet (the route proved
 * the signature; this re-checks, fail closed).
 */
export async function markPaid(referrer: string, by: string): Promise<{ ok: boolean; reason?: string; paid?: Record<string, number> }> {
  if (!isAddr(referrer)) return { ok: false, reason: "bad referrer" };
  if (!isFeeOwner(by)) return { ok: false, reason: "not owner" };
  // With the on-chain claim pool live, referrers claim from the pool: paying by hand too would pay twice
  // (and then lock the referrer out of the pool). Manual mark-paid is off once a pool is set.
  if (await poolAddress()) return { ok: false, reason: "Referrers are paid through the claim pool now; manual mark-paid is off so nobody is paid twice." };
  let out: Record<string, number> = {};
  const reason = await kvMutate<Store, string | null>(KEY, empty, (s) => {
    const led = s.ledger[lc(referrer)];
    if (!led) return { result: "no such referrer" };
    const owed = owedOf(led);
    if (Object.keys(owed).length === 0) return { result: "nothing owed" };
    led.paid ||= {};
    for (const sym of Object.keys(owed)) led.paid[sym] = (led.paid[sym] || 0) + owed[sym];
    s.payouts ||= [];
    s.payouts.push({ referrer: getAddress(referrer), by: getAddress(by), at: Date.now(), amounts: owed });
    if (s.payouts.length > 1000) s.payouts = s.payouts.slice(-1000);
    out = owed;
    return { next: s, result: null };
  });
  return reason === null ? { ok: true, paid: out } : { ok: false, reason: reason! };
}

/** Top referrers by number of referred traders (for a small leaderboard). */
export async function leaderboard(limit = 20): Promise<{ address: string; referred: number; trades: number }[]> {
  const s = await load();
  return Object.entries(s.ledger)
    .map(([addr, l]) => ({ address: getAddress(addr), referred: l.referred.length, trades: l.trades }))
    .filter((x) => x.referred > 0)
    .sort((a, b) => b.referred - a.referred || b.trades - a.trades)
    .slice(0, limit);
}

// ── referral payout POOL (Merkle) ─────────────────────────────────────────────────────────────
// The owner funds an on-chain ReferralPool and publishes a Merkle root of each referrer's
// CUMULATIVE USDC earned; referrers withdraw their own share (lib/referralMerkle.ts builds the
// identical tree the contract verifies). We snapshot the tree when the owner publishes, so the
// proof a referrer later fetches matches the root that is actually live on-chain (the ledger keeps
// moving; the published snapshot does not until the next publish).
const MERKLE_KEY = "referrals:merkle";
const ZERO_ROOT = "0x" + "00".repeat(32);
interface MerkleSnapshot { root: string; at: number; entries: Record<string, { cumulative: string; proof: string[] }> }
const emptySnapshot = (): MerkleSnapshot => ({ root: ZERO_ROOT, at: 0, entries: {} });
/** A USDC float from the ledger to 6-dp base units, floored so a published amount never rounds UP
 *  past what was earned (the pool pays exactly the leaf). */
const usdc6 = (n: number): bigint => (n > 0 && isFinite(n) ? BigInt(Math.floor(n * 1e6)) : 0n);

/** Rebuild the tree from the CURRENT ledger and store it as the published snapshot. Returns the
 *  root the owner then sets on-chain with ReferralPool.setRoot. Owner-gated by the route. */
export async function publishReferralRoot(): Promise<{ root: string; at: number; count: number }> {
  const s = await load();
  // Cumulative = USDC EARNED minus anything already paid off-chain (the legacy "mark paid"), so a
  // referrer settled through the old manual flow is never also paid by the pool. `claimed` on-chain
  // then tracks pool withdrawals on top of that. Floored at 0.
  const leaves = Object.entries(s.ledger)
    .map(([addr, led]) => ({ address: addr, cumulative: usdc6((led.rewards?.USDC || 0) - (led.paid?.USDC || 0)) }))
    .filter((l) => l.cumulative > 0n);
  const tree = buildReferralTree(leaves);
  const at = Date.now();
  const snap: MerkleSnapshot = { root: tree.root, at, entries: {} };
  for (const [k, e] of Object.entries(tree.entries)) snap.entries[k] = { cumulative: e.cumulative.toString(), proof: e.proof };
  await kvMutate<MerkleSnapshot, void>(MERKLE_KEY, emptySnapshot, () => ({ next: snap, result: undefined }));
  return { root: tree.root, at, count: leaves.length };
}

/** The currently published root (what should be live on-chain). Public. */
export async function referralRoot(): Promise<{ root: string; at: number }> {
  const snap = await kvLoad<MerkleSnapshot>(MERKLE_KEY, emptySnapshot());
  return { root: snap.root, at: snap.at };
}

/** A referrer's cumulative amount + proof against the published root, or null if they aren't in it. */
export async function referralProof(address: string): Promise<{ cumulative: string; proof: string[]; root: string; at: number } | null> {
  if (!isAddr(address)) return null;
  const snap = await kvLoad<MerkleSnapshot>(MERKLE_KEY, emptySnapshot());
  const e = snap.entries[lc(address)];
  return e ? { cumulative: e.cumulative, proof: e.proof, root: snap.root, at: snap.at } : null;
}

// ── pool contract ADDRESS (set at runtime after a browser deploy, so no rebuild is needed) ──────
const POOL_ADDR_KEY = "referrals:pooladdr";
const isEvmAddr = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/i.test(s);

/** The live ReferralPool address: the owner-set runtime value (KV), else the build-time env. */
export async function poolAddress(): Promise<string | null> {
  const kv = await kvLoad<string>(POOL_ADDR_KEY, "");
  if (isEvmAddr(kv)) return getAddress(kv);
  const env = (process.env.NEXT_PUBLIC_REFERRAL_POOL ?? "").trim();
  return isEvmAddr(env) ? getAddress(env) : null;
}

/** Record the deployed pool address (owner-gated by the route). Lets the owner deploy from the
 *  browser and have the app use it immediately, without baking NEXT_PUBLIC_REFERRAL_POOL. */
export async function setPoolAddress(addr: string): Promise<{ ok: boolean; address?: string }> {
  if (!isEvmAddr(addr)) return { ok: false };
  const a = getAddress(addr);
  await kvMutate<string, void>(POOL_ADDR_KEY, () => "", () => ({ next: a, result: undefined }));
  return { ok: true, address: a };
}
