// What the STARKPad account (lib/client/virtualStarknet.ts) may sign WITHOUT asking (audit 2026-12-07 H1). The account
// has no wallet popup, so before this every call list the app handed it (built by the server) was signed blind. Now
// each call must match a known shape; anything else goes to a confirm sheet that lists it, and is sent only if the
// user accepts. Pure (no imports): node's test runner loads it directly (scripts/starknet-sign-policy.test.mjs).
//
// Auto-signed (2026-12-10: every flow the app builds, so the sheet only shows when something is off):
//  - approve / increase_allowance to a KNOWN spender, below 2^128 (never MAX), used up in the same transaction: the
//    spender's later calls pull at least that much of that token (AVNU, StarkPad Router, the curve pads, the vault,
//    Circle's TokenMessenger);
//  - transfer to the user's own address (or linked ones); to Ekubo's router / Positions when the same transaction takes
//    it all back out (a clear of that token, or a swap of exactly that amount); to STARKPad's fee wallet for at most 2%
//    of what the same transaction spends of that token (or of what a bridge just delivered); Layerswap's deposit (see
//    below); the pooled supply of a token this transaction creates into the STARKPad locker that launches it;
//  - known (contract, function) pairs, any payout going to the user, with a minimum above 0: Ekubo router swaps and
//    clears, AVNU multi_route_swap, the StarkPad Router swap, the curve pads' create / buy / sell / claim / fee
//    collection, Circle CCTP burn (TokenMessenger) and mint (MessageTransmitter, gas only), the launch (UDC deploy of
//    a STARKPad token class + the fee locker's launch), the lockers' collect / claim, the LP time-lock, the vault,
//    Launchy / Qubyt creator-fee claims to the user, and a holder's own zero-argument `claim`;
//  - the $STARKPAD migration v3 (lib/starknet/migration): migrate(amount, entitled, proof, recipient) with the new
//    tokens going to the user, its approve of exactly that amount of the old token in the same transaction;
//  - Layerswap's Starknet deposit, ONLY as its pair in one transaction: one transfer to a known Layerswap deposit
//    wallet AND one watch(sequence number) on Layerswap's watchdog after it. Either one alone goes to the sheet.
//    And only for an amount the user can be taken to have meant (stocks audit, Starknet M3: the pair alone was signed
//    for ANY token and ANY amount, so a server that built the calls could send the whole balance into a swap it
//    chose): either the deposit is exactly the one the page the user confirmed on told this module to expect (same
//    account, token, amount, deposit wallet and sequence number: expectLayerswapDeposit / SignPolicy.layerswapExpect),
//    or it is at most LS_AUTO_CAPS for that token. Above the cap, or in a token with no cap, the sheet asks.
// Everything else (transfer_from, unknown contracts or functions, payouts to other addresses) needs the user's OK.

import { stockFastExpected } from "./stockFastSign";
export interface SnCallLike { contract_address: string; entry_point: string; calldata: string[] }
export type ContractRole =
  | "ekuboRouter" | "avnu" | "router" | "curvePad"
  | "layerswapDeposit" | "layerswapWatchdog"
  | "cctpMessenger" | "cctpTransmitter"
  | "udc" | "launchLocker" | "ekuboPositions" | "lpLock" | "vault" | "creatorFees"
  | "migration"
  // STARKPad launcher v8 (lib/starknet/launcherV8/abi.ts SIGN_ENTRIES; only once lib/starknet/v8.json names them)
  | "lockerV8";
export interface SignPolicy {
  /** the account signing */
  self: string;
  /** the user's other addresses (e.g. bundle wallets derived in this tab) */
  linked?: readonly string[];
  /** STARKPad's fee wallets */
  feeRecipients: readonly string[];
  /** known contracts and what they are */
  contracts: Readonly<Record<string, ContractRole>>;
  /** STARKPad's token classes: a Universal Deployer deploy of one of them is a launch's own new token */
  tokenClasses?: readonly string[];
  /** where a UDC deploy_contract lands, from its calldata and the caller (injected: this file imports nothing) */
  deployAddress?: (calldata: readonly string[], caller: string) => string;
  /** what a bridge delivered to the account outside this transaction, per token: counts as spent under the fee rule */
  arrivals?: Readonly<Record<string, bigint>>;
  /** the Layerswap deposits the user confirmed on screen (besides the ones told to expectLayerswapDeposit) */
  layerswapExpect?: readonly LayerswapExpect[];
  /** Bundle desk wallets only (lib/starknet/bundleGuard.ts, explicit bundle context): when set, the fee rule is "every
   *  transfer to a fee wallet in one token, ALL TOGETHER, at most this many bps of that token's gross in the transaction
   *  (what it spends + its arrivals + the fees themselves)", so the desk's existing bundle fee (plus the app swap fee a
   *  plan carries) passes and nothing above it does. Unset (every other caller): the 2%-per-transfer rule, unchanged. */
  feeCapBps?: number;
}
/** One Layerswap deposit the user confirmed: the token, the exact raw amount, the deposit wallet and the swap's
 *  sequence number (the watch call's argument). */
/** fee: a stock buy's STARKPad fee, exact, paid to a fee wallet in the same token in the same transaction (owner
 *  2026-12-14: 3% a buy, above the 2% rule). Allowed only beside the confirmed deposit, at most 5% of the two. */
export interface LayerswapExpect { token: string; raw: bigint; to: string; sequence: bigint | number | string; fee?: bigint; feeToken?: string }

/** The most a Layerswap deposit may be and still be signed without asking when nothing was told to expect it (raw
 *  units, by token address). A strict per-swap ceiling: roughly $2,000 a swap at 2026-12 prices. A token not listed
 *  here always asks. */
export const LS_AUTO_CAPS: Readonly<Record<string, bigint>> = {
  "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb": 2_000_000_000n, // USDC, 2,000
  "0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8": 2_000_000_000n, // USDC.e, 2,000
  "0x68f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8": 2_000_000_000n, // USDT, 2,000
  "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d": 10_000n * 10n ** 18n, // STRK, 10,000
  "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7": 5n * 10n ** 17n, // ETH, 0.5
  "0x3fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac": 2_000_000n, // WBTC, 0.02
};
/** How long a confirmed deposit stays expected (the user signs right after confirming). */
export const LS_EXPECT_TTL_MS = 10 * 60_000;
/** Stocks audit round 2 M-10: a registration is consumed on use. The first review it passes starts this window (the
 *  same call list is reviewed again at signing); after it the registration is spent and the pair asks. */
export const LS_EXPECT_USE_MS = 60_000;
/** Stocks audit round 2 M-10: the cap path is a rolling 24-hour total per account and token (the per-swap cap is also
 *  the day's total), counted once per swap sequence. Kept in this tab's memory (a reload starts a new total). */
export const LS_AUTO_WINDOW_MS = 24 * 3_600_000;
const lsAutoUsed: { self: string; token: string; seq: bigint; raw: bigint; at: number }[] = [];
const lsExpected: { self: string; token: string; to: string; raw: bigint; seq: bigint; until: number; usedAt?: number; fee?: bigint; feeToken?: string }[] = [];
const keyOf = (a: unknown): string => { try { return "0x" + BigInt(a as string).toString(16); } catch { return ""; } };
/** The page the user just confirmed a swap on says: this account is about to sign exactly this Layerswap deposit.
 *  Only a deposit equal to it in every field is then signed above the cap. Kept in this tab's memory, for 10 minutes. */
export function expectLayerswapDeposit(self: string, e: LayerswapExpect, now: number = Date.now()): void {
  let seq = 0n;
  try { seq = BigInt(e.sequence); } catch { return; }
  const row = { self: keyOf(self), token: keyOf(e.token), to: keyOf(e.to), raw: e.raw, seq, until: now + LS_EXPECT_TTL_MS, ...(e.fee !== undefined && e.fee > 0n ? { fee: e.fee, feeToken: keyOf(e.feeToken ?? e.token) } : {}) };
  if (!row.self || !row.token || !row.to || row.raw <= 0n || seq <= 0n) return;
  for (let i = lsExpected.length - 1; i >= 0; i--) if (lsExpected[i].until <= now) lsExpected.splice(i, 1);
  lsExpected.push(row);
  if (lsExpected.length > 32) lsExpected.shift();
}
/** Tests: forget every expected deposit. */
export const clearLayerswapExpect = (): void => { lsExpected.length = 0; lsAutoUsed.length = 0; };
export interface CallReview { contract: string; entry: string; amounts: { label: string; token?: string; raw: bigint }[]; ok: boolean; why: string }

const U128 = 1n << 128n;
const SEQ_MAX = 1n << 63n;
const MAX_FEE_PCT = 2n;
const AVNU_MAX_FEE_BPS = 100n;
const ALLOWED: Record<ContractRole, ReadonlySet<string>> = {
  ekuboRouter: new Set(["swap", "multihop_swap", "multi_multihop_swap", "clear", "clear_minimum_to_recipient"]),
  avnu: new Set(["multi_route_swap"]),
  router: new Set(["swap"]),
  curvePad: new Set(["buy_exact_in", "sell", "buy_exact_in_bundle", "create", "create_with_exempt", "create_with_limits", "open_max_wallet", "claim", "collect_lp_fees"]),
  layerswapDeposit: new Set(),
  layerswapWatchdog: new Set(["watch"]),
  cctpMessenger: new Set(["deposit_for_burn", "deposit_for_burn_with_hook"]),
  cctpTransmitter: new Set(["receive_message"]),
  udc: new Set(["deploy_contract"]),
  launchLocker: new Set(["launch", "set_creator", "collect", "claim_marketing", "buyback"]),
  ekuboPositions: new Set(["clear"]),
  lpLock: new Set(["mint_and_lock", "claim_fees", "withdraw", "extend"]),
  vault: new Set(["lock_tokens", "lock_nft", "withdraw", "extend", "collect_fees"]),
  creatorFees: new Set(["withdraw_creator_fees", "collect_fees", "claim_creator_fees"]),
  migration: new Set(["migrate"]),
  // v8: exactly the launcher's new entry points (pinned equal to launcherV8/abi.ts SIGN_ENTRIES by the v8 test)
  lockerV8: new Set(["launch", "collect", "buyback", "burn_treasury", "claim_marketing", "set_buyback_burn", "propose_split", "apply_split", "cancel_split", "propose_marketing_wallet", "apply_marketing_wallet", "cancel_marketing_wallet"]),
};

/** 0x + lowercase hex without padding, or "" when it isn't a felt. */
export function feltKey(v: unknown): string {
  try { return "0x" + BigInt(String(v)).toString(16); } catch { return ""; }
}
const big = (v: unknown): bigint => { try { return BigInt(String(v)); } catch { return -1n; } };
const u256At = (d: readonly string[], i: number): bigint => {
  const lo = big(d[i]), hi = big(d[i + 1]);
  return lo < 0n || hi < 0n || lo >= U128 || hi >= U128 ? -1n : lo + (hi << 128n);
};
/** buy_exact_in_bundle(token, n, (to, quote_in u256, min_out u256) x n): its entries, or null when malformed. */
function bundleEntries(d: readonly string[]): { to: string; quoteIn: bigint; minOut: bigint }[] | null {
  const n = big(d[1]);
  if (n < 1n || n > 500n || BigInt(d.length) !== 2n + 5n * n) return null;
  const out: { to: string; quoteIn: bigint; minOut: bigint }[] = [];
  for (let k = 0; k < Number(n); k++) {
    const at = 2 + 5 * k;
    const quoteIn = u256At(d, at + 1), minOut = u256At(d, at + 3);
    if (quoteIn < 0n || minOut < 0n) return null;
    out.push({ to: feltKey(d[at]), quoteIn, minOut });
  }
  return out;
}
/** What each spender's calls pull from the account (an approval must be used up in the same transaction): the token
 *  when the call names it (else any), and how much. */
type Pull = (d: readonly string[]) => { token?: string; raw: bigint };
const burnPull: Pull = (d) => ({ token: feltKey(d[5]), raw: u256At(d, 0) });
const PULLS: Partial<Record<ContractRole, Record<string, Pull>>> = {
  avnu: { multi_route_swap: (d) => ({ token: feltKey(d[0]), raw: u256At(d, 1) }) },
  router: { swap: (d) => ({ token: feltKey(d[0]), raw: u256At(d, 1) }) },
  curvePad: {
    buy_exact_in: (d) => ({ raw: u256At(d, 1) }),
    sell: (d) => ({ token: feltKey(d[0]), raw: u256At(d, 1) }),
    buy_exact_in_bundle: (d) => ({ raw: bundleEntries(d)?.reduce((a, e) => a + e.quoteIn, 0n) ?? -1n }),
  },
  vault: { lock_tokens: (d) => ({ token: feltKey(d[0]), raw: u256At(d, 1) }), lock_nft: (d) => ({ token: feltKey(d[0]), raw: u256At(d, 1) }) },
  cctpMessenger: { deposit_for_burn: burnPull, deposit_for_burn_with_hook: burnPull },
  // migrate(amount u256, entitled u256, proof span, recipient): pulls `amount` of the old token
  migration: { migrate: (d) => ({ raw: u256At(d, 0) }) },
  // v8 launch(params (13 felts + reserve span), opening span): pulls the sum of the legs' quote_in (u128) of the quote (params[1])
  lockerV8: { launch: (d) => ({ token: feltKey(d[1]), raw: v8Launch(d)?.legs.reduce((a, e) => a + e.quoteIn, 0n) ?? -1n }) },
};
/** v8 `launch` calldata's opening legs (recipient, quote_in u128, min_out u256) after the reserve airdrop span
 *  (to, amount u256), or null when malformed. Layout: lib/starknet/launcherV8/abi.ts launchCalldata. */
function v8Launch(d: readonly string[]): { drops: { to: string; amount: bigint }[]; legs: { to: string; quoteIn: bigint; minOut: bigint }[] } | null {
  const r = big(d[13]);
  if (r < 0n || r > 50n) return null;
  const at0 = 14 + 3 * Number(r);
  const n = big(d[at0]);
  if (n < 0n || n > 100n || BigInt(d.length) !== BigInt(at0 + 1) + 4n * n) return null;
  const drops: { to: string; amount: bigint }[] = [];
  for (let k = 0; k < Number(r); k++) {
    const at = 14 + 3 * k, amount = u256At(d, at + 1);
    if (amount <= 0n) return null;
    drops.push({ to: feltKey(d[at]), amount });
  }
  const legs: { to: string; quoteIn: bigint; minOut: bigint }[] = [];
  for (let k = 0; k < Number(n); k++) {
    const at = at0 + 1 + 4 * k, q = big(d[at + 1]), min = u256At(d, at + 2);
    if (q <= 0n || q >= U128 || min < 0n) return null;
    legs.push({ to: feltKey(d[at]), quoteIn: q, minOut: min });
  }
  return { drops, legs };
}

const NOT_YOURS = "Sends tokens to an address that isn't yours or a known STARKPad contract";
const NO_MIN = "No minimum on what you receive, so the price isn't protected";
const PAYS_OTHER = "Pays out to an address that isn't yours";
const UNKNOWN = "Calls a contract or function STARKPad doesn't know";

export function reviewCalls(calls: readonly SnCallLike[], p: SignPolicy): { auto: boolean; reviews: CallReview[] } {
  // STARKPad stocks fast lane (integration point, lib/starknet/stockFastSign.ts): exactly the two calls the trade box showed and registered
  const fastLabel = stockFastExpected(p.self, calls);
  if (fastLabel) return { auto: true, reviews: calls.map((c) => ({ contract: feltKey(c.contract_address), entry: String(c.entry_point), amounts: [], ok: true, why: fastLabel })) };
  const self = feltKey(p.self);
  const own = new Set([self, ...(p.linked ?? []).map(feltKey)].filter(Boolean));
  const fees = new Set(p.feeRecipients.map(feltKey).filter((x) => x && x !== "0x0"));
  const roles = new Map(Object.entries(p.contracts).map(([a, r]) => [feltKey(a), r] as const));
  const classes = new Set((p.tokenClasses ?? []).map(feltKey).filter((x) => x && x !== "0x0"));
  const norm = calls.map((c) => ({ c, to: feltKey(c.contract_address), fn: String(c.entry_point), d: (c.calldata ?? []).map(String) }));
  const role = (a: string) => roles.get(a);

  // What the transaction spends of each token: approvals and transfers to anyone but a fee wallet, plus what a bridge
  // just delivered (STARKPad's fee on an arrival is paid in its own transaction).
  const spend = new Map<string, bigint>();
  for (const [t, v] of Object.entries(p.arrivals ?? {})) if (v > 0n && feltKey(t)) spend.set(feltKey(t), (spend.get(feltKey(t)) ?? 0n) + v);
  for (const x of norm) {
    if ((x.fn === "approve" || x.fn === "increase_allowance" || x.fn === "transfer") && x.d.length === 3 && !fees.has(feltKey(x.d[0]))) {
      const v = u256At(x.d, 1);
      if (v > 0n) spend.set(x.to, (spend.get(x.to) ?? 0n) + v);
    }
  }

  // Approvals left standing once the transaction ends, per token -> spender (approve is counted as adding: an
  // over-estimate of what is left, so never too lenient).
  const left = new Map<string, bigint>();
  for (const x of norm) {
    if ((x.fn === "approve" || x.fn === "increase_allowance") && x.d.length === 3) {
      const k = `${x.to}>${feltKey(x.d[0])}`, v = u256At(x.d, 1);
      left.set(k, (left.get(k) ?? 0n) + (v > 0n ? v : 0n));
      continue;
    }
    const pull = PULLS[role(x.to) as ContractRole]?.[x.fn]?.(x.d);
    if (!pull || pull.raw <= 0n) continue;
    for (const [k, v] of left) {
      const [token, spender] = k.split(">");
      if (spender !== x.to || (pull.token && pull.token !== token) || v <= 0n) continue;
      const take = pull.raw < v ? pull.raw : v;
      left.set(k, v - take);
      break;
    }
  }

  // Tokens this transaction creates (a UDC deploy of a STARKPad token class) and the ones a STARKPad locker launches.
  const deployed = new Set<string>();
  for (const x of norm) {
    if (role(x.to) !== "udc" || x.fn !== "deploy_contract" || x.d.length < 4 || !classes.has(feltKey(x.d[0])) || !p.deployAddress) continue;
    try { const a = feltKey(p.deployAddress(x.d, self)); if (a && a !== "0x0") deployed.add(a); } catch { /* not computable: not trusted */ }
  }
  const launchedAt = new Map<string, number>();
  norm.forEach((x, i) => { if ((role(x.to) === "launchLocker" || role(x.to) === "lockerV8") && x.fn === "launch" && deployed.has(feltKey(x.d[0])) && !launchedAt.has(feltKey(x.d[0]))) launchedAt.set(feltKey(x.d[0]), i); });

  // Layerswap's deposit is safe only as its pair: one transfer to its deposit wallet, then one watch on its watchdog.
  const lsDeposits = norm.map((x, i) => ({ x, i })).filter(({ x }) => x.fn === "transfer" && x.d.length === 3 && role(feltKey(x.d[0])) === "layerswapDeposit");
  const lsWatches = norm.map((x, i) => ({ x, i })).filter(({ x }) => role(x.to) === "layerswapWatchdog");
  const seqOk = (d: readonly string[]) => d.length === 1 && big(d[0]) > 0n && big(d[0]) < SEQ_MAX;
  const lsPair = lsDeposits.length === 1 && lsWatches.length === 1 && lsWatches[0].x.fn === "watch" && seqOk(lsWatches[0].x.d) && lsWatches[0].i > lsDeposits[0].i && u256At(lsDeposits[0].x.d, 1) > 0n
    ? { deposit: lsDeposits[0].i, watch: lsWatches[0].i } : null;
  // stocks audit, Starknet M3: the pair is signed without asking only for the deposit the user confirmed, or under
  // the token's cap. Otherwise both calls go to the sheet, which shows the amount.
  const LS_ASK = "A Layerswap deposit larger than STARKPad signs without asking: check the amount";
  let lsAmountOk = false;
  /** the confirmed deposit's own STARKPad fee (exact, same token), if the page named one */
  let lsFee: { token: string; raw: bigint } | null = null;
  if (lsPair) {
    const dep = lsDeposits[0].x, amt = u256At(dep.d, 1), to = feltKey(dep.d[0]), seq = big(lsWatches[0].x.d[0]), now = Date.now();
    const cap = LS_AUTO_CAPS[dep.to];
    const same = (e: { token: string; to: string; raw: bigint; seq: bigint }) => e.token === dep.to && e.to === to && e.raw === amt && e.seq === seq;
    // a registration first (consumed on use: the first review opens a short window, then it is spent)
    const reg = lsExpected.find((e) => e.until > now && e.self === self && same(e) && (e.usedAt === undefined || now - e.usedAt <= LS_EXPECT_USE_MS));
    // same token as the deposit: at most 5% of the two; another token (the ETH path pays the fee in USDC): exact only
    const feeOf = (f: bigint | undefined, t: string | undefined) => {
      const tok = t ? keyOf(t) : dep.to;
      return f !== undefined && f > 0n && tok && (tok !== dep.to || f * 100n <= (amt + f) * 5n) ? { token: tok, raw: f } : null;
    };
    if (reg) { reg.usedAt ??= now; lsAmountOk = true; lsFee = feeOf(reg.fee, reg.feeToken); }
    else {
      const hit = (p.layerswapExpect ?? []).find((e) => { try { return same({ token: keyOf(e.token), to: keyOf(e.to), raw: e.raw, seq: BigInt(e.sequence) }); } catch { return false; } });
      if (hit) { lsAmountOk = true; lsFee = feeOf(hit.fee, hit.feeToken); }
    }
    if (!lsAmountOk && cap !== undefined && amt <= cap) {
      // the cap path: this swap plus the other swaps auto-signed in the last 24 hours stays within the cap
      for (let k = lsAutoUsed.length - 1; k >= 0; k--) if (now - lsAutoUsed[k].at > LS_AUTO_WINDOW_MS) lsAutoUsed.splice(k, 1);
      const mine = lsAutoUsed.filter((e) => e.self === self && e.token === dep.to);
      const prior = mine.find((e) => e.seq === seq);
      const others = mine.filter((e) => e.seq !== seq).reduce((a, e) => a + e.raw, 0n);
      if (others + amt <= cap) {
        lsAmountOk = true;
        if (prior) prior.raw = amt > prior.raw ? amt : prior.raw;
        else { lsAutoUsed.push({ self, token: dep.to, seq, raw: amt, at: now }); if (lsAutoUsed.length > 256) lsAutoUsed.shift(); }
      }
    }
  }

  const reviews = norm.map((x, i): CallReview => {
    const r = (ok: boolean, why: string, amounts: CallReview["amounts"] = []): CallReview => ({ contract: x.to, entry: x.fn, amounts, ok, why });
    const later = norm.slice(i + 1);
    const ro = role(x.to);
    if (x.fn === "approve" || x.fn === "increase_allowance") {
      if (x.d.length !== 3) return r(false, "Unusual approval");
      const spender = feltKey(x.d[0]);
      const amt = u256At(x.d, 1);
      const amounts = [{ label: `Approve ${spender}`, token: x.to, raw: amt }];
      const sr = role(spender);
      if (amt < 0n || amt >= U128) return r(false, "Unlimited approval: lets a contract take any amount later", amounts);
      if (!sr || !PULLS[sr]) return r(false, "Approval to a contract STARKPad doesn't know", amounts);
      if ((left.get(`${x.to}>${spender}`) ?? 0n) > 0n) return r(false, "Approval larger than this transaction spends", amounts);
      return r(true, "", amounts);
    }
    if (x.fn === "transfer") {
      if (x.d.length !== 3) return r(false, "Unusual transfer");
      const to = feltKey(x.d[0]);
      const amt = u256At(x.d, 1);
      const amounts = [{ label: `Send to ${to}`, token: x.to, raw: amt }];
      if (amt < 0n) return r(false, "Unusual transfer amount", amounts);
      if (own.has(to)) return r(true, "", amounts);
      const newSupply = deployed.has(x.to);
      // paid into Ekubo's router: safe only when the same transaction takes it all back out (a clear of that token,
      // or a swap of exactly this amount); anything left in the router could be cleared by anyone
      if (role(to) === "ekuboRouter") {
        const cleared = later.some((y) => y.to === to && y.fn === "clear" && feltKey(y.d[0]) === x.to);
        const swapped = later.some((y) => y.to === to && y.fn === "swap" && feltKey(y.d[8]) === x.to && big(y.d[9]) === amt && big(y.d[10]) === 0n);
        return cleared || swapped ? r(true, "", amounts) : r(false, "Pays into Ekubo's router without taking it back out", amounts);
      }
      // paid into Ekubo Positions (the LP time-lock's add-and-lock): the same transaction clears that token back
      if (role(to) === "ekuboPositions") {
        return later.some((y) => y.to === to && y.fn === "clear" && feltKey(y.d[0]) === x.to) ? r(true, "", amounts) : r(false, "Pays into Ekubo Positions without taking the rest back", amounts);
      }
      // a launch's pooled supply: the new token, into the locker that launches it later in this transaction
      if (role(to) === "launchLocker" || role(to) === "lockerV8") {
        const at = launchedAt.get(x.to);
        return newSupply && at !== undefined && at > i && norm[at].to === to ? r(true, "", amounts) : r(false, "Sends tokens into a STARKPad locker outside a launch", amounts);
      }
      if (role(to) === "layerswapDeposit") {
        if (lsPair?.deposit === i) return lsAmountOk ? r(true, "", [{ label: "Deposit to Layerswap", token: x.to, raw: amt }]) : r(false, LS_ASK, [{ label: "Deposit to Layerswap", token: x.to, raw: amt }]);
        return r(false, lsDeposits.length > 1 ? "More than one Layerswap deposit in one transaction" : "Pays Layerswap without the call that links it to your bridge", amounts);
      }
      if (fees.has(to)) {
        if (newSupply) return r(true, "", amounts); // STARKPad's share of the new token's supply
        const s = spend.get(x.to) ?? 0n;
        if (p.feeCapBps !== undefined) {
          const cap = Number.isInteger(p.feeCapBps) && p.feeCapBps >= 0 && p.feeCapBps <= 10_000 ? BigInt(p.feeCapBps) : -1n;
          const all = norm.reduce((a, y) => (y.to === x.to && y.fn === "transfer" && y.d.length === 3 && fees.has(feltKey(y.d[0])) && u256At(y.d, 1) > 0n ? a + u256At(y.d, 1) : a), 0n);
          return cap >= 0n && s > 0n && all * 10_000n <= (s + all) * cap ? r(true, "", amounts) : r(false, "STARKPad fees above the bundle fee of this transaction", amounts);
        }
        // a stock buy's fee the user confirmed with its deposit: exactly that amount, once
        if (lsFee && lsFee.token === x.to && lsFee.raw === amt) { lsFee = null; return r(true, "", amounts); }
        return s > 0n && amt * 100n <= s * MAX_FEE_PCT ? r(true, "", amounts) : r(false, "STARKPad fee above 2% of this transaction", amounts);
      }
      return r(false, newSupply ? "Gives part of the new token to an address that isn't yours" : NOT_YOURS, amounts);
    }
    if (!ro || !ALLOWED[ro].has(x.fn)) {
      // a holder's own claim(): no arguments, it pays the caller and moves nothing out of the account
      if (x.fn === "claim" && x.d.length === 0) return r(true, "");
      return r(false, UNKNOWN);
    }
    const d = x.d;
    if (ro === "ekuboRouter" && x.fn === "clear_minimum_to_recipient") {
      const min = u256At(d, 1);
      const token = feltKey(d[0]);
      const amounts = [{ label: "Receive at least", token, raw: min }];
      if (!own.has(feltKey(d[3]))) return r(false, PAYS_OTHER, amounts);
      // a launch's opening buy: the pool is created in this same transaction, so nothing can move its price first
      const launchedHere = (launchedAt.get(token) ?? Infinity) < i;
      return min > 0n || (min === 0n && launchedHere) ? r(true, "", amounts) : r(false, NO_MIN, amounts);
    }
    if (ro === "avnu") {
      const min = u256At(d, 6);
      const amounts = [{ label: "Sell", token: feltKey(d[0]), raw: u256At(d, 1) }, { label: "Receive at least", token: feltKey(d[3]), raw: min }];
      if (d.length < 12 || !own.has(feltKey(d[8]))) return r(false, PAYS_OTHER, amounts);
      if (!(min > 0n)) return r(false, NO_MIN, amounts);
      const bps = big(d[9]);
      if (bps < 0n || bps > AVNU_MAX_FEE_BPS || (bps > 0n && !fees.has(feltKey(d[10])))) return r(false, "Swap fee goes to a wallet that isn't STARKPad's", amounts);
      return r(true, "", amounts);
    }
    if (ro === "router") {
      const min = u256At(d, 4);
      const amounts = [{ label: "Sell", token: feltKey(d[0]), raw: u256At(d, 1) }, { label: "Receive at least", token: feltKey(d[3]), raw: min }];
      if (!own.has(feltKey(d[6]))) return r(false, PAYS_OTHER, amounts);
      return min > 0n ? r(true, "", amounts) : r(false, NO_MIN, amounts);
    }
    if (ro === "curvePad") {
      if (x.fn === "buy_exact_in") {
        const min = u256At(d, 3);
        const amounts = [{ label: "Pay", raw: u256At(d, 1) }, { label: "Receive at least", token: feltKey(d[0]), raw: min }];
        if (!own.has(feltKey(d[5]))) return r(false, PAYS_OTHER, amounts);
        return min > 0n ? r(true, "", amounts) : r(false, NO_MIN, amounts);
      }
      if (x.fn === "sell") {
        const min = u256At(d, 3);
        const amounts = [{ label: "Sell", token: feltKey(d[0]), raw: u256At(d, 1) }, { label: "Receive at least", raw: min }];
        return min > 0n ? r(true, "", amounts) : r(false, NO_MIN, amounts);
      }
      if (x.fn === "buy_exact_in_bundle") {
        const es = bundleEntries(d);
        if (!es) return r(false, "Unusual bundle buy");
        const amounts = es.map((e) => ({ label: `Buy for ${e.to}`, raw: e.quoteIn }));
        if (es.some((e) => !own.has(e.to))) return r(false, "Buys tokens for wallets that aren't yours", amounts);
        return es.every((e) => e.minOut > 0n) ? r(true, "", amounts) : r(false, NO_MIN, amounts);
      }
      if (x.fn === "claim") return own.has(feltKey(d[2])) ? r(true, "") : r(false, "Claims for an address that isn't yours");
      return r(true, ""); // create / create_with_exempt / create_with_limits (no tokens move), open_max_wallet (removes the launch's max per wallet: creator only, on chain), collect_lp_fees (pays the launch's receivers)
    }
    if (ro === "layerswapWatchdog") {
      if (lsPair?.watch === i) return lsAmountOk ? r(true, "") : r(false, LS_ASK);
      if (!seqOk(d)) return r(false, "Unusual Layerswap call");
      return r(false, lsWatches.length > 1 ? "More than one Layerswap tracking call in one transaction" : "Layerswap tracking call without its deposit");
    }
    if (ro === "cctpMessenger") {
      const amt = u256At(d, 0), maxFee = u256At(d, 8);
      const amounts = [{ label: "Bridge with Circle", token: feltKey(d[5]), raw: amt }, { label: "Circle's fee, at most", token: feltKey(d[5]), raw: maxFee }];
      if (d.length < 11 || amt <= 0n || u256At(d, 3) <= 0n) return r(false, "Unusual Circle transfer", amounts);
      return maxFee >= 0n && maxFee < amt ? r(true, "", amounts) : r(false, "Circle's fee would take the whole amount", amounts);
    }
    if (ro === "udc") return classes.has(feltKey(d[0])) ? r(true, "") : r(false, "Deploys a contract STARKPad doesn't know");
    if (ro === "launchLocker") {
      if (x.fn === "launch") return launchedAt.get(feltKey(d[0])) === i ? r(true, "") : r(false, "Starts a launch for a token this transaction doesn't create");
      if (x.fn === "set_creator") return d.length === 2 && own.has(feltKey(d[1])) ? r(true, "") : r(false, "Sends this launch's creator fees to an address that isn't yours");
      return r(true, ""); // collect / claim_marketing / buyback: the locker pays the launch's own receivers; gas only
    }
    if (ro === "lockerV8") {
      if (x.fn === "launch") {
        if (launchedAt.get(feltKey(d[0])) !== i) return r(false, "Starts a launch for a token this transaction doesn't create");
        const v = v8Launch(d);
        if (!v) return r(false, "Unusual launch call");
        const legs = v.legs;
        const amounts = [...legs.map((e) => ({ label: `Buy for ${e.to}`, token: feltKey(d[1]), raw: e.quoteIn })), ...v.drops.map((e) => ({ label: `Airdrop to ${e.to}`, token: feltKey(d[0]), raw: e.amount }))];
        if (legs.some((e) => !own.has(e.to))) return r(false, "Buys tokens for wallets that aren't yours", amounts);
        if (v.drops.some((e) => !own.has(e.to))) return r(false, "Gives part of the new token to an address that isn't yours", amounts);
        return legs.every((e) => e.minOut > 0n) ? r(true, "", amounts) : r(false, NO_MIN, amounts);
      }
      if (x.fn === "propose_marketing_wallet") return d.length === 2 && own.has(feltKey(d[1])) ? r(true, "") : r(false, "Sends this launch's marketing share to an address that isn't yours");
      return r(true, ""); // collect / buyback / burn_treasury / claim_marketing pay the launch's own receivers; the creator's split / burn switches move nothing
    }
    if (ro === "vault" && (x.fn === "lock_tokens" || x.fn === "lock_nft")) {
      const amounts = [{ label: x.fn === "lock_nft" ? "Lock position" : "Lock", token: feltKey(d[0]), raw: u256At(d, 1) }];
      return d.length === 5 && own.has(feltKey(d[4])) ? r(true, "", amounts) : r(false, "Locks tokens for an address that isn't yours", amounts);
    }
    if (ro === "migration") {
      // migrate(amount, entitled, proof (length, items), recipient): exactly that shape, amount within the leaf
      const amt = u256At(d, 0), ent = u256At(d, 2), n = big(d[4]);
      const amounts = [{ label: "Migrate", raw: amt }];
      if (n < 0n || n > 64n || BigInt(d.length) !== 6n + n || amt <= 0n || ent < amt) return r(false, "Unusual migration call", amounts);
      return own.has(feltKey(d[d.length - 1])) ? r(true, "", amounts) : r(false, "Sends the new tokens to an address that isn't yours", amounts);
    }
    if (ro === "creatorFees" && x.fn !== "collect_fees") return d.length === 2 && own.has(feltKey(d[1])) ? r(true, "") : r(false, PAYS_OTHER);
    // Ekubo router swap / multihop / clear (the payout only leaves through clear, to the caller, or
    // clear_minimum_to_recipient, checked above); Positions clear (to the caller); Circle's mint (gas only: it pays the
    // address sealed in Circle's message); the LP lock and vault's owner-checked calls; Qubyt's collect_fees
    return r(true, "");
  });
  return { auto: reviews.length > 0 && reviews.every((x) => x.ok), reviews };
}
