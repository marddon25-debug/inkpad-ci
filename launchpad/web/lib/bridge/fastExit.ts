// UniPad's zero-fee Elysium fast exit (contracts: launchpad/contracts/elysium-fastexit; design: the shared notes
// "elysium-fast-exit-design.md"). A user leaving Elysium locks HYPE or USDC in an escrow there as an ORDER: "pay this
// amount to this address on HyperEVM before this deadline". Whoever pays it on HyperEVM (UniFastExitReceiver.fill) gets
// the locked amount on Elysium, delivered by Elysium's own L1 -> L2 message. Two kinds of payer, same contracts:
//   - UniPad's own reserve (lib/server/fastExitFiller.ts): an owner-funded wallet that pays orders within seconds and
//     brings its money home through Elysium's own exit. It takes no fee; the contracts have none to take.
//   - anyone bridging HYPE INTO Elysium through UniPad: their deposit pays open orders on the way (HYPE only).
// An order nobody paid is cancelled on HyperEVM after its deadline and refunded on Elysium about a minute later.
// Owner 2026-11-10: "make it zero fees"; 2026-11-12: "build me the bridge from elysium to other chains for zero fees".
// PURE: no wallet, no network. Whether a pair is deployed is chain state: lib/server/fastExitChain.ts, /api/elysium/fastexit.
import { encodeAbiParameters, keccak256, parseAbi, type Address, type Hex } from "viem";

export type FastAsset = "HYPE" | "USDC";
/** UniFastExitDeployer: one address on HyperEVM and Elysium (lib/generated/fastExitDeploy.ts; a test compares). */
export const FAST_EXIT_DEPLOYER: Address = "0x7e3A9f6409167c765bE4d99f3729F0BAf948285D";
export interface FastPair {
  asset: FastAsset;
  /** Both halves sit at this ONE address: the escrow on Elysium, the receiver on HyperEVM. */
  address: Address;
  /** keccak256 of the code that must be at `address`, per chain id: the reviewed contracts as the deployer creates them
   *  (logged by contracts/elysium-fastexit test/Deployer.t.sol from the real deploy path; the fork rehearsal compares).
   *  The reserve pays nothing, and the browser sends nothing, unless both chains' code hashes to exactly these. */
  codeHash: Record<999 | 99901, Hex>;
  decimals: number;
  /** null = the chain's native HYPE */
  l1Token: Address | null;
  l2Token: Address | null;
  /** the escrow's own ceiling per order (UniFastExitDeployer.CAP_*) */
  contractMax: bigint;
  /** Up to this, an order is paid as soon as Elysium shows it. Above it, the reserve waits until Elysium's batch with
   *  that order is on HyperEVM (about 15 minutes), so a sequencer rewrite can't cost it the payout. Also the largest
   *  order a depositor's match pays. */
  instantMax: bigint;
}
export const FAST_EXIT_PAIRS: Record<FastAsset, FastPair> = {
  HYPE: { asset: "HYPE", address: "0x7820f91A77B1Ad54e833728BebD8e8975fa95DEd", codeHash: { 999: "0xe2bee909727c2b022eca334eb888f654a47f24e14962874c295e7944f7810f0c", 99901: "0x7ada2fd56a4850b711a9cd14bac7809bf827192d3cdc03dc8a6d42d7a36d02de" }, decimals: 18, l1Token: null, l2Token: null, contractMax: 1_000n * 10n ** 18n, instantMax: 10n * 10n ** 18n },
  USDC: { asset: "USDC", address: "0x5a105bf0ac979A5D8962Ff4d6cD575eF98D0f6f5", codeHash: { 999: "0x6438c278f7bac71157b5531ded98218f28da8a9bb91f045c9dc0a13bffb0ad4a", 99901: "0x6863f7ab83b8243e54164a54401534bd1e6616833c37ebea5bff33d587bc6101" }, decimals: 6, l1Token: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", l2Token: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", contractMax: 100_000n * 10n ** 6n, instantMax: 1_000n * 10n ** 6n },
};
export const fastPair = (symbol: string): FastPair | null => FAST_EXIT_PAIRS[symbol.toUpperCase() as FastAsset] ?? null;

/** The largest order a depositor's match pays (HYPE). */
export const FAST_EXIT_MAX_WEI = FAST_EXIT_PAIRS.HYPE.instantMax;
export const FAST_EXIT_WINDOW_S = 300;
/** The waits a leaving user can pick (the contract allows 1 min to 1 h; an order can't be cancelled before its wait
 *  ends). With the reserve covering an order it is paid in seconds whatever the wait; without it, longer = far more
 *  likely matched: replaying the 2026-11-09/10 flows with 10% of deposits going through UniPad, exits of up to 10 HYPE
 *  fully matched 47% of the time at 5 min, 64% at 15 min, 93% at 1 h (25% share: 67 / 83 / 99%). */
export const FAST_EXIT_WINDOWS_S = [300, 900, 3600] as const;
/** UniFastExitL2.RECLAIM_DELAY: when the user can take an uncancelled order back on Elysium by themselves. */
export const FAST_EXIT_RECLAIM_DELAY_S = 2 * 86400;
/** UniFastExitReceiver.MAX_BATCH. */
export const FAST_EXIT_MAX_BATCH = 20;
/** Nobody pays an order this close to its deadline (signing + one HyperEVM block must fit inside it). */
export const FILL_MARGIN_S = 45;
/** Below this, a partial fill isn't worth an order line. */
export const MIN_FILL_WEI = 10n ** 15n;

/** The USDC escrow: the same contract with the amount as an argument (approve it first) instead of msg.value. */
export const FAST_EXIT_TOKEN_L2_ABI = parseAbi([
  "function open(address recipient, uint256 amount, uint256 deadline) returns (uint256 id)",
  "function reclaim(uint256 id)",
  "function withdrawOwed()",
  "function owed(address) view returns (uint256)",
  "function orders(uint256) view returns (address user, uint40 deadline, bool closed, address recipient, uint96 amount, uint96 credited, uint96 finalFilled)",
  "function nextId() view returns (uint256)",
  "event Opened(uint256 indexed id, address indexed user, address recipient, uint256 amount, uint256 deadline)",
  "event Closed(uint256 indexed id, uint256 filled, uint256 refunded, bool reclaimed)",
]);
export const FAST_EXIT_L2_ABI = parseAbi([
  "function open(address recipient, uint256 deadline) payable returns (uint256 id)",
  "function reclaim(uint256 id)",
  "function withdrawOwed()",
  "function owed(address) view returns (uint256)",
  "function orders(uint256) view returns (address user, uint40 deadline, bool closed, address recipient, uint96 amount, uint96 credited, uint96 finalFilled)",
  "function nextId() view returns (uint256)",
  "event Opened(uint256 indexed id, address indexed user, address recipient, uint256 amount, uint256 deadline)",
  "event Closed(uint256 indexed id, uint256 filled, uint256 refunded, bool reclaimed)",
]);
export const FAST_EXIT_RX_ABI = parseAbi([
  "struct Ref { uint256 id; address recipient; uint256 amount; uint256 deadline; }",
  "struct Ticket { uint256 maxSubmissionCost; uint256 gasLimit; uint256 maxFeePerGas; }",
  "function fill(Ref[] refs, uint256[] amounts, address filler, Ticket t) payable returns (uint256)",
  "function cancel(Ref[] refs, Ticket t, address refundTo) payable returns (uint256)",
  "function filled(bytes32) view returns (uint256)",
  "function cancelled(bytes32) view returns (bool)",
]);
export const INBOX_FEE_ABI = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);

export interface FastOrder { id: bigint; recipient: Address; amount: bigint; deadline: bigint }
/** An open order as a depositor sees it: `remaining` is what HyperEVM still lets anyone pay into it. */
export interface OpenOrder extends FastOrder { remaining: bigint }

/** The key both contracts bind an order to: keccak256(abi.encode(l2, id, recipient, amount, deadline)). */
export function orderKey(l2: Address, o: FastOrder): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
    // lowercased: viem refuses a mixed-case address whose checksum is off, and the bytes are the same
    [l2.toLowerCase() as Address, o.id, o.recipient.toLowerCase() as Address, o.amount, o.deadline],
  ));
}

export interface FillPlan { refs: FastOrder[]; amounts: bigint[]; paid: bigint; carry: bigint }
/**
 * Which open orders a deposit of `deposit` wei pays out: oldest first, partial on the last one, only orders of up to
 * FAST_EXIT_MAX_WEI (a depositor never carries a larger order's rewrite risk), never an order inside
 * FILL_MARGIN_S of its deadline, at most FAST_EXIT_MAX_BATCH lines, none below MIN_FILL_WEI. `carry` is the rest of the
 * deposit, delivered to the depositor on Elysium in the same message. Null when nothing is fillable (deposit as usual).
 */
export function planFill(deposit: bigint, open: OpenOrder[], nowS: number): FillPlan | null {
  if (deposit <= 0n) return null;
  const live = open
    .filter((o) => o.remaining >= MIN_FILL_WEI && o.remaining <= o.amount && o.amount <= FAST_EXIT_MAX_WEI && Number(o.deadline) - nowS >= FILL_MARGIN_S)
    .sort((a, b) => (a.deadline === b.deadline ? (a.id < b.id ? -1 : 1) : a.deadline < b.deadline ? -1 : 1));
  const refs: FastOrder[] = [], amounts: bigint[] = [];
  let left = deposit;
  for (const o of live) {
    if (refs.length >= FAST_EXIT_MAX_BATCH || left < MIN_FILL_WEI) break;
    const amt = o.remaining <= left ? o.remaining : left;
    refs.push({ id: o.id, recipient: o.recipient, amount: o.amount, deadline: o.deadline });
    amounts.push(amt);
    left -= amt;
  }
  if (!refs.length) return null;
  return { refs, amounts, paid: deposit - left, carry: left };
}

/** onFills calldata size for n lines (4-byte selector + 4 head words + 3 arrays of n), for the submission fee. */
export const fillDataLen = (n: number): number => 4 + 32 * 4 + 3 * (32 + 32 * n);
export const cancelDataLen = (n: number): number => 4 + 32 * 3 + 3 * (32 + 32 * n);
/** Elysium gas for the retryable's redeem: measured on forks 2026-11-10 (onFills 112k for 3 lines, 513k for 20),
 *  doubled - unused gas is refunded to the filler / canceller on Elysium. */
export const fillGasLimit = (n: number): bigint => BigInt(2 * (60_000 + 23_000 * n));
export const cancelGasLimit = (n: number): bigint => BigInt(2 * (50_000 + 20_000 * n));

export interface TicketTerms { maxSubmissionCost: bigint; gasLimit: bigint; maxFeePerGas: bigint }
/** Ticket terms from the live submission fee (Inbox.calculateRetryableSubmissionFee) and Elysium's gas price. */
export function ticketTerms(submissionFee: bigint, gasLimit: bigint, elysiumGasPrice: bigint): TicketTerms {
  const floor = 10n ** 8n; // 0.1 gwei
  const fee = elysiumGasPrice * 2n > floor ? elysiumGasPrice * 2n : floor;
  return { maxSubmissionCost: submissionFee * 2n + 1n, gasLimit, maxFeePerGas: fee };
}
export const ticketCost = (t: TicketTerms): bigint => t.maxSubmissionCost + t.gasLimit * t.maxFeePerGas;

export type OrderPhase = "waiting" | "paid" | "partly-paid" | "unmatched" | "refunded" | "reclaimable";
/** Where the exiting user's order is, from both chains' records. `paidL1` = HyperEVM's filled(key). */
export function orderPhase(o: { amount: bigint; deadline: bigint; closed: boolean }, paidL1: bigint, nowS: number): OrderPhase {
  if (paidL1 >= o.amount) return "paid";
  if (o.closed) return "refunded";
  if (BigInt(nowS) <= o.deadline) return paidL1 > 0n ? "partly-paid" : "waiting";
  if (BigInt(nowS) > o.deadline + BigInt(FAST_EXIT_RECLAIM_DELAY_S)) return "reclaimable";
  return "unmatched";
}

// ── UniPad's own reserve ────────────────────────────────────────────────────────────────────────────────────────────
/** The reserve's limits for one asset, all in the asset's smallest unit (env on the server, lib/server/fastExitFiller.ts). */
export interface FillerCaps {
  /** largest order it pays */
  perOrder: bigint;
  /** most it pays out in any 24 h */
  daily: bigint;
  /** most that may be away at once: paid on HyperEVM and not yet claimed back. What the owner is exposed to if Elysium breaks. */
  maxAway: bigint;
  /** most one recipient gets per 24 h */
  perRecipient: bigint;
}
export interface FillLedgerRow { t: number; recipient: string; amount: bigint }
/** An open order as the reserve sees it. `safe` = Elysium's batch holding it is already on HyperEVM. */
export interface FillCandidate extends OpenOrder { safe: boolean }
export interface FillPick { refs: FastOrder[]; amounts: bigint[]; paid: bigint }

const sum = (rows: FillLedgerRow[]) => rows.reduce((a, r) => a + r.amount, 0n);
const min = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const pos = (x: bigint) => (x > 0n ? x : 0n);

/** If the way home can't be read, the reserve assumes it takes this long (a week): the cautious side. */
export const CYCLE_UNREAD_S = 7 * 86_400;
/**
 * The reserve's limits once the way home is taken into account. What it pays out comes back only after `cycleS`
 * (Elysium's challenge period as read from the rollup, plus its own withdrawal batching), so over time it can't pay
 * more than maxAway per cycle: the 24 h limit becomes min(daily, maxAway × 24 h / cycle). If the rollup's owner
 * lengthens the period, this shrinks with it at the next hourly read; null (unread) counts as CYCLE_UNREAD_S.
 */
export function effectiveCaps(caps: FillerCaps, cycleS: number | null): FillerCaps {
  const cycle = BigInt(Math.max(1, Math.round(cycleS && cycleS > 0 ? cycleS : CYCLE_UNREAD_S)));
  const perDay = (caps.maxAway * 86_400n) / cycle;
  return { ...caps, daily: perDay < caps.daily ? perDay : caps.daily };
}

/** What the reserve can still pay right now: the smallest of its spendable balance and what its 24 h and "away" caps leave. */
export function fillerRoom(caps: FillerCaps, ledger24h: FillLedgerRow[], away: bigint, spendable: bigint): bigint {
  return pos(min(spendable, caps.daily - sum(ledger24h), caps.maxAway - away));
}

/**
 * Which open orders the reserve pays now. Whole remaining amounts only, smallest first (so one large order can't starve
 * many small ones), never an order near its deadline, above the per-order cap, above the pair's instant size before its
 * batch is posted, or past any of the 24 h / away / per-recipient / balance limits. At most `maxLines` per call.
 */
export function pickFills(open: FillCandidate[], pair: FastPair, caps: FillerCaps, ledger24h: FillLedgerRow[], away: bigint, spendable: bigint, nowS: number, maxLines = FAST_EXIT_MAX_BATCH): FillPick {
  let room = fillerRoom(caps, ledger24h, away, spendable);
  const perRec = new Map<string, bigint>();
  for (const r of ledger24h) perRec.set(r.recipient.toLowerCase(), (perRec.get(r.recipient.toLowerCase()) ?? 0n) + r.amount);
  const live = open
    .filter((o) => o.remaining > 0n && o.remaining <= o.amount && o.amount <= caps.perOrder && o.amount <= pair.contractMax
      && Number(o.deadline) - nowS >= FILL_MARGIN_S && (o.amount <= pair.instantMax || o.safe))
    .sort((a, b) => (a.remaining === b.remaining ? (a.id < b.id ? -1 : 1) : a.remaining < b.remaining ? -1 : 1));
  const refs: FastOrder[] = [], amounts: bigint[] = [];
  let paid = 0n;
  for (const o of live) {
    if (refs.length >= maxLines) break;
    if (o.remaining > room) break; // sorted ascending: nothing after it fits either
    const key = o.recipient.toLowerCase(), had = perRec.get(key) ?? 0n;
    if (had + o.remaining > caps.perRecipient) continue;
    perRec.set(key, had + o.remaining);
    refs.push({ id: o.id, recipient: o.recipient, amount: o.amount, deadline: o.deadline });
    amounts.push(o.remaining);
    paid += o.remaining;
    room -= o.remaining;
  }
  return { refs, amounts, paid };
}

/** What /api/elysium/fastexit says about one asset: is its pair deployed, and what the reserve can pay right now. */
export interface FastAssetStatus {
  live: boolean;
  /** null = no reserve is running for this asset */
  reserve: { perOrder: string; room: string; perRecipient: string } | null;
}
export type FastExitStatus = Record<FastAsset, FastAssetStatus>;
export const FAST_EXIT_OFF: FastExitStatus = { HYPE: { live: false, reserve: null }, USDC: { live: false, reserve: null } };

/** How the reserve would treat an exit of `amount` right now. "instant": paid within seconds. "soon": paid once Elysium's
 *  batch is posted (about 15 minutes; pick a wait of 30 minutes or more). "no": not covered, with the reason and the
 *  most it would cover, so the page can say so and offer the other routes instead of a silent wait. */
export function reserveCover(amount: bigint, pair: FastPair, st: FastAssetStatus | null | undefined): { cover: "instant" | "soon" | "no"; max: bigint; why?: "off" | "size" | "busy" } {
  if (!st?.live || !st.reserve) return { cover: "no", max: 0n, why: "off" };
  const perOrder = BigInt(st.reserve.perOrder), room = BigInt(st.reserve.room), perRec = BigInt(st.reserve.perRecipient);
  const max = min(perOrder, room, perRec, pair.contractMax);
  if (amount <= 0n) return { cover: "no", max, why: "size" };
  if (amount > perOrder || amount > perRec || amount > pair.contractMax) return { cover: "no", max, why: "size" };
  if (amount > room) return { cover: "no", max, why: "busy" };
  return { cover: amount <= pair.instantMax ? "instant" : "soon", max };
}
