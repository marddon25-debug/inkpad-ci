import { encodePacked, formatUnits, getAddress, keccak256, type Address } from "viem";
import { lockerAbi } from "../generated/locker.abi";
import { poolAbi } from "../generated/pool.abi";

/**
 * WHAT A LOCK PROOF SAYS, READ FROM THE CHAIN. The whole of `/lock`'s evidence, with no
 * React and no wallet in it.
 *
 * It lives apart from `components/LockPanel.tsx` for one reason: a proof page is only worth
 * what somebody has checked, and checking it needs the reads to run OUTSIDE a browser -
 * against a graduated launch on a local fork, from a script, with the answers printed
 * verbatim. `contracts/script/prove-lock-page.mjs` compiles THIS file with the app's own tsc
 * and calls these functions; the panel calls the same ones through wagmi. Nothing between the
 * source and the proof is retyped, which is what the last three rounds' bugs needed and did
 * not have.
 *
 * The reader is injected for the same reason (`ChainRead`): wagmi's `readContract` is bound
 * to a module-level config the driver cannot point at anvil. Everything else - which locker
 * answers, what the copy says, what counts as custody - is here and is what runs in both.
 *
 * The relative imports (`../generated/...` rather than `@/lib/generated/...`) are deliberate:
 * tsc does not rewrite path aliases, so a `@/` here would compile to a specifier node cannot
 * resolve and the proof would have to hand-copy the ABI it is proving.
 */

export const ZERO = "0x0000000000000000000000000000000000000000";
export const DEAD = "0x000000000000000000000000000000000000dEaD";
export const DAY = 86_400;
export const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a.trim());

/** One `eth_call`, as the panel's wagmi config and the fork driver's viem client both make
 *  it. `chainId` is carried rather than assumed so a caller bound to one chain can refuse a
 *  read aimed at another instead of answering it off the wrong network. */
export type ChainRead = (args: {
  chainId: number;
  address: string;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}) => Promise<unknown>;

/** The slice of a chain config a lock proof needs. Structural on purpose: `LaunchpadChain`
 *  satisfies it, and a driver can hand over four fields without importing the chain table
 *  (which pulls in every generated deployment JSON). */
export interface LockChain {
  chainId: number;
  label: string;
  explorer?: string;
  contracts: {
    /** the v3 `TimelockLocker` the pad deploys - a V3LP launch and a v3-graduated curve */
    locker: string;
    /** the `CurveGraduator`. Its `locker()` is the authority on where a graduated v2 curve's
     *  LP went, which is why it is asked before the configured address below. */
    curveGraduator?: string;
    /** the `V2LpLocker`, as recorded by the deploy. A fallback for a chain whose graduator
     *  address is not configured, and the reason this field exists at all. */
    curveV2Locker?: string;
    /** THE STANDALONE `PlatformLocker`, as THIS PLATFORM deployed it. The whole allow-list:
     *  a `?id=` proof resolved against any other address is a stranger's contract answering
     *  a stranger's link, and `isKnownLocker` below is the only thing that tells the two
     *  apart. Absent on a chain where the product is not live, which makes every `?id=`
     *  lookup there unverified - correctly, because there is nothing of ours to verify it
     *  against. */
    lpLocker?: string;
    /** Prior pads this platform replaced. A token launched on a legacy pad has its LP in THAT
     *  pad's own locker, not the current one - so the proof page must look there before it can
     *  say "no lock" (BSC's first launch, $0XVAULT, lives in the legacy pad's locker). */
    legacyLaunchpads?: string[];
  };
}

// A pad exposes its locker via `locker()`; a legacy pad's tokens are held in ITS locker.
const PAD_LOCKER_ABI = [
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/** Is this the standalone locker this platform deployed on this chain.
 *
 *  THE PREDICATE BEHIND THE UNVERIFIED BANNER, and deliberately a comparison against config
 *  rather than anything read off the contract. Nothing a contract SAYS can establish this:
 *  an attacker's 40-line locker answers `custodial() -> false` and `owner() -> anything` as
 *  readily as ours does, so "it behaves like a locker" is not evidence and never becomes
 *  evidence. The only fact that separates them is whether this platform put the address in
 *  its own deployment record, which is a fact the chain cannot forge.
 *
 *  Widening it (a second locker, a third-party one this platform vouches for) is a config
 *  change, not a code change. */
export function isKnownLocker(cfg: LockChain, locker: string): boolean {
  const known = (cfg.contracts.lpLocker ?? "").trim();
  if (!isAddr(known) || !isAddr(locker)) return false;
  return getAddress(known) === getAddress(locker.trim());
}

// ── the standalone public locker ────────────────────────────────────────────────────
// `contracts/src/PlatformLocker.sol`, TRANSCRIBED FROM THE CONTRACT, not from a plan for
// one. What stood here before was a five-field `lockInfo(uint256)` returning
// `(lp, beneficiary, amount, unlockTime, withdrawn)` plus a contract-level `custodial()`,
// and the shipped locker has neither. The mismatch does not fail loudly, which is the whole
// problem: a real, live, NON-custodial 1,000 LP lock maturing in 2033 decoded as
//
//     lp 0x…0001   beneficiary 0x…0000   amount 1 wei   unlockTime 0   withdrawn false
//
// and the card printed "Unlock date: never" in GREEN over it, with the amount at one wei and
// the depositor unknown. A custodial lock with a platform retrieval already announced decoded
// to the same thing. Reading our own product that wrongly is worse than not reading it, so
// the interface below is now the contract's, field for field.
//
// THE FOUR THINGS THE OLD SHAPE COULD NOT SAY, each of which decides what a reader should do:
//   • `custodial` is PER LOCK and set by the DEPOSITOR at lock time, immutable afterwards in
//     both directions. It is a real guarantee, not a platform-wide default that can be
//     redefined next week, and it cannot be read off the contract as a whole.
//   • `secured` is the locker checking its own books. One pooled ERC-20 balance per asset
//     covers every lock on it, so "the lock exists" and "the locker still holds it" are two
//     questions and only the second is evidence.
//   • `pendingRecipient` / `pendingReadyAt` / `pendingExpiresAt`: platform retrieval is a
//     two-step, and while one is announced the card must say who would be paid and when.
//     That is the single most actionable state a custodial lock can be in.
//   • `kind`: this locker takes an ERC-721 v3 position as readily as an ERC-20 LP token, and
//     an amount is meaningless for the first.
export const PUBLIC_LOCKER_ABI = [
  {
    type: "function", name: "lockInfo", stateMutability: "view",
    inputs: [{ name: "lockId", type: "uint256" }],
    // ONE tuple, named, so a later field cannot shift this file out of positional sync with
    // the contract in silence - which is exactly how the shape above survived.
    outputs: [
      {
        type: "tuple", name: "v",
        components: [
          { name: "locked", type: "bool" },
          { name: "custodial", type: "bool" },
          { name: "secured", type: "bool" },
          { name: "withdrawable", type: "bool" },
          { name: "kind", type: "uint8" },
          { name: "asset", type: "address" },
          { name: "owner", type: "address" },
          { name: "amount", type: "uint256" },
          { name: "tokenId", type: "uint256" },
          { name: "unlockTime", type: "uint64" },
          { name: "pendingRecipient", type: "address" },
          { name: "pendingReadyAt", type: "uint64" },
          { name: "pendingExpiresAt", type: "uint64" },
        ],
      },
    ],
  },
  { type: "function", name: "isCustodial", stateMutability: "view", inputs: [{ name: "lockId", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "lockCountOfOwner", stateMutability: "view", inputs: [{ name: "who", type: "address" }], outputs: [{ type: "uint256" }] },
  // Paged, because the contract's list is paged: a popular pair's list is unbounded and a
  // view that returns all of it breaks precisely once the product is working.
  {
    type: "function", name: "locksOfOwner", stateMutability: "view",
    inputs: [{ name: "who", type: "address" }, { name: "start", type: "uint256" }, { name: "n", type: "uint256" }],
    outputs: [{ type: "uint256[]" }],
  },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "lockFee", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "locksPaused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  // payable, and `custodial` is the depositor's own irreversible choice. There is no
  // `MIN_LOCK`: the contract sets no floor on the duration, so a form that promises one is
  // quoting a rule nothing enforces.
  {
    type: "function", name: "lockERC20", stateMutability: "payable",
    inputs: [
      { name: "asset", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "unlockTime", type: "uint64" },
      { name: "custodial", type: "bool" },
    ],
    outputs: [{ name: "lockId", type: "uint256" }],
  },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "lockId", type: "uint256" }], outputs: [{ name: "paid", type: "uint256" }] },
] as const;

/** `PlatformLocker.LockView`, as viem decodes the tuple above. */
export interface PublicLockInfo {
  locked: boolean;
  custodial: boolean;
  secured: boolean;
  withdrawable: boolean;
  kind: number; // 0 ERC20, 1 ERC721
  asset: string;
  owner: string;
  amount: bigint;
  tokenId: bigint;
  unlockTime: bigint;
  pendingRecipient: string;
  pendingReadyAt: bigint;
  pendingExpiresAt: bigint;
}

// ── the v2 LP locker (contracts/src/v2/V2LpLocker.sol) ──────────────────────────────
// A graduated curve on a v2 chain puts its LP HERE, not in the v3 `TimelockLocker`, and the
// two are different contracts with different powers - so the same tuple cannot be used and
// the same copy would be a lie. Written out rather than generated for the same reason as the
// block above (one place to move if it changes), and kept honest by the fork proof:
// `prove-lock-page.mjs` decodes a REAL `V2LpLocker` with exactly this fragment, so a
// signature that drifts fails a proof rather than degrading a page.
//
// Note `secured` - the last output. The locker holds ONE pooled LP balance per pair covering
// every lock on it, so "the lock exists" and "the locker still holds what it promised" are
// two different questions, and only the second one is evidence.
export const V2_LOCKER_ABI = [
  {
    type: "function", name: "lockInfo", stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [
      { name: "pair", type: "address" },
      { name: "beneficiary", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "unlockTime", type: "uint64" },
      { name: "exists", type: "bool" },
      { name: "withdrawn", type: "bool" },
      { name: "unlockable", type: "bool" },
      { name: "secured", type: "bool" },
    ],
  },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "MIN_LOCK", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
] as const;

/** Just enough of `CurveGraduator` to ask where it put the LP. */
export const GRADUATOR_ABI = [
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const erc20Abi = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

// ── one view model, whichever locker answered ───────────────────────────────────────
export interface LockView {
  kind: "launch" | "public" | "burned";
  ref: string; // the query this lock is reachable at, for the share link
  pair: string; // "PEPE / WETH", best effort
  held: string; // what is held, in words
  amount: string; // "" when the number would be meaningless rather than unknown
  amountUnit: string;
  unlockTime: number;
  beneficiary: string; // who the principal is owed to
  /** Can a party other than the beneficiary take the principal, or send it elsewhere. Never
   *  guessed: an unreadable answer stays true, and `custodyNote` says the check did not come
   *  back. */
  custodial: boolean;
  /** Can a party other than the beneficiary push the unlock date further out. Its own field
   *  because the v2 locker separates the two powers where the v3 one does not: it can only
   *  ever pay the beneficiary, and it can still delay them for ever. A card that folded that
   *  into `custodial` would have to choose between calling it custodial (false - nobody else
   *  can take it) and calling it non-custodial (misleading - the date is not the creator's). */
  extendable: boolean;
  custodian: string; // the address holding those powers, "" when there is none or it is unread
  custodyNote: string;
  locker: string;
  /** THE CONTRACT THAT ANSWERED IS NOT ONE THIS PLATFORM DEPLOYED, so nothing above it is
   *  evidence: every field is a value that contract chose to return. Only ever true on the
   *  `?id=` path, where `?locker=` lets a LINK name the contract the page then quotes - a
   *  proof card is shareable, and a card that reads "Non-custodial lock" over a stranger's
   *  contract is a forgery with our domain on it. A launch proof cannot set it: those
   *  lockers come from this platform's own deployment record or from the graduator that
   *  deployed them. */
  unverified: boolean;
  withdrawn: boolean;
  /** An alarm about the proof ITSELF, not about the lock's terms. "" when there is none. The
   *  v2 locker is the one that can produce it: its custody is an accounting claim over a
   *  pooled balance, so it can be checked and can come back false. */
  warning: string;
}

/** Thousands separators on a bigint's digits. Number().toLocaleString() cannot do this:
 *  v3 liquidity routinely exceeds 2^53 and would come back rounded, which on a page whose
 *  whole point is that the numbers are the chain's is worse than showing no grouping. */
export const groupDigits = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export const fmtAmount = (raw: bigint, decimals: number) => {
  const s = formatUnits(raw, decimals);
  const [i, f = ""] = s.split(".");
  const cut = f.slice(0, 6).replace(/0+$/, "");
  return cut ? `${Number(i).toLocaleString()}.${cut}` : Number(i).toLocaleString();
};

/** symbol() is optional in practice, so a failure must cost the label and nothing else. */
export async function symbolOf(read: ChainRead, chainId: number, token: string): Promise<string> {
  return read({ chainId, address: token, abi: erc20Abi, functionName: "symbol" })
    .then((s) => String(s))
    .catch(() => "");
}

/** Best-effort "A / B" for anything pair-shaped (a v3 pool or a v2 LP token both answer
 *  token0/token1). Purely a label: no decision on this page depends on it. */
export async function pairLabel(read: ChainRead, chainId: number, pairish: string): Promise<string> {
  try {
    const [t0, t1] = (await Promise.all([
      read({ chainId, address: pairish, abi: erc20Abi, functionName: "token0" }),
      read({ chainId, address: pairish, abi: erc20Abi, functionName: "token1" }),
    ])) as [string, string];
    const [s0, s1] = await Promise.all([symbolOf(read, chainId, t0), symbolOf(read, chainId, t1)]);
    return s0 && s1 ? `${s0} / ${s1}` : "";
  } catch {
    return "";
  }
}

/** What a launch's `/lock?token=` proof needs to know that the chain alone does not say.
 *  All of it comes from the feed's own token record; none of it is load-bearing for the
 *  numbers, which are read from the locker. */
export interface LaunchMeta {
  token: string;
  lpMode: string; // "lock" | "burn"
  poolHint: string; // the launch's venue: a v3 pool, or a v2 PAIR
  symbol: string;
  /** "CURVE" or "V3LP", as the feed reports it, and the ONLY field that separates the two
   *  launches this page must never confuse: a curve whose LP does not exist yet, and a V3LP
   *  launch whose LP was burned at launch. Both are `graduated: false`, both carry a real
   *  `poolHint` (`Launchpad` records a pool or a pair for every launch AT LAUNCH), and only
   *  one of them has actually burned anything. "" when the feed did not answer. */
  mode: string;
  /** The launch graduates onto (or has graduated onto) a v2 PAIR rather than a v3 pool.
   *  Claimed at LAUNCH (`Launchpad.sol` sets `gradVenue` there), so it is already true
   *  through the whole bonding phase - which is exactly when somebody reads this page. */
  gradV2: boolean;
  /** Has the migration happened. A curve that has not graduated has no LP ANYWHERE, so
   *  "burned" and "locked" are both false about it and the page must say neither. */
  graduated: boolean;
}

/** Is there no LP position yet - is this a bonding curve that has not migrated.
 *
 *  THE PREDICATE THIS PAGE GETS WRONG IF IT GUESSES. A pre-graduation curve and a V3LP
 *  launch look identical in every other field: `graduated` is false for both (a V3LP launch
 *  never graduates, it opens with its pool), and `poolHint` is a real address for both
 *  (`Launchpad.launch` claims the v2 pair, or opens the v3 pool, in the launch transaction).
 *  `mode` is the only thing that tells them apart, so it is asked first.
 *
 *  The fallback is for a dead metadata API, where every field arrives empty: `gradV2` and
 *  `poolHint` are then both falsy and this answers false, which is the safe direction - the
 *  page falls through to the locker's own answer rather than refusing to render one. It is
 *  NOT a substitute for `mode`: handed a V3LP launch's pool with `mode` blank it would say
 *  "still bonding" about a position that exists, so a caller that has `mode` must pass it.
 *
 *  Exported so the rule has one written-down home, not because anything imports it:
 *  `SafetyPanel.tsx`, `TokenCard.tsx` and `token/[address]/page.tsx` each state the same
 *  predicate inline against their own `TokenSummary` (`mode === "CURVE" && !graduated`).
 *  This page quietly disagreeing with the three of them is how the burned proof card got in
 *  front of a reader, so the disagreement is now one function long. */
export function isPreLp(meta: LaunchMeta): boolean {
  if (meta.graduated) return false;
  if (meta.mode) return meta.mode === "CURVE";
  return meta.gradV2 || isAddr(meta.poolHint);
}

// ── reads ───────────────────────────────────────────────────────────────────────────

/** Where a graduated v2 curve's LP went, resolved chain-first.
 *
 *  The graduator is asked before the configured address because the graduator is the
 *  authority: it DEPLOYS its own `V2LpLocker` in its constructor (its `launchpad` is
 *  immutable and must be the graduator), so `locker()` cannot be stale or point at the
 *  launcher's separate instance. `curveV2Locker` is the fallback for a chain whose deploy
 *  recorded the locker but not the graduator. "" when neither is configured, which reads as
 *  "there is no v2 locker here" and never as "this lock does not exist". */
export async function v2LockerAddress(read: ChainRead, cfg: LockChain): Promise<string> {
  const grad = (cfg.contracts.curveGraduator ?? "").trim();
  if (isAddr(grad)) {
    const onChain = await read({ chainId: cfg.chainId, address: grad, abi: GRADUATOR_ABI, functionName: "locker" })
      .then((a) => String(a))
      .catch(() => "");
    if (isAddr(onChain)) return getAddress(onChain);
  }
  const declared = (cfg.contracts.curveV2Locker ?? "").trim();
  return isAddr(declared) ? getAddress(declared) : "";
}

/** A launch's own LP: the launchpad's v3 `TimelockLocker`, or - for a curve that graduated
 *  onto a v2 pair - the `V2LpLocker` the graduator deployed.
 *
 *  Custody is not read off a flag in either case, it is a property of the contract that
 *  answered, and the two are NOT the same product:
 *
 *   • `TimelockLocker.unlock(token, to)` is onlyOwner and takes the recipient as an
 *     argument, so the platform decides both when the position leaves and where it goes,
 *     and `extendLock` lets it push the date out. Custodial, stated as fact.
 *   • `V2LpLocker.unlock(token)` takes no recipient and pays `l.beneficiary`, and
 *     `setBeneficiary` is the beneficiary's alone - so the platform CANNOT take that LP or
 *     redirect it. `extend` is still onlyOwner, so it can delay the beneficiary for ever.
 *     Two different powers, reported as two.
 *
 *  Both name the account that holds whatever power there is via `owner()`. */
export async function readLaunchLock(read: ChainRead, cfg: LockChain, meta: LaunchMeta): Promise<LockView> {
  const chainId = cfg.chainId;
  const { token, lpMode, poolHint, symbol } = meta;
  const locker = cfg.contracts.locker;
  if (!isAddr(locker)) throw new Error(`The launchpad's locker is not deployed on ${cfg.label}.`);

  const info = (await read({
    chainId, address: locker, abi: lockerAbi, functionName: "lockInfo", args: [token as Address],
  })) as readonly [string, string, bigint, boolean, boolean, boolean];
  const exists = info[3]; // pool/creator/unlockTime/withdrawn are read inside renderV3Lock

  // ── the v2 locker, which the v3 one knows nothing about ────────────────────────────
  // A graduated v2 curve's LP is an ERC-20 balance in a DIFFERENT contract. Asked only when
  // the v3 locker has no record, so an ordinary launch costs no extra round trip, and asked
  // BEFORE the burn/absent branches below because "no lock in the v3 locker" is exactly the
  // shape a v2 lock arrives in - answering it as "not held by the launchpad's locker" is the
  // proof page calling the product a liar about the one disposition that rests on trust.
  //
  // DELIBERATELY NOT GATED ON `meta.gradV2`, even though that flag is right: the metadata
  // comes from an API and the custody answer is the highest-stakes claim on this page, so it
  // must not stop being findable because a feed call failed. The two reads it costs are only
  // ever spent on a token the v3 locker has already disclaimed, which is a page that is
  // otherwise about to say "no lock" or "burned". `lpMode` still short-circuits BURN, where
  // there is genuinely no locker to ask.
  //
  // Its position ahead of the pre-LP guard below is now load-bearing too. `lockOf[token]` is
  // only ever written by the graduator AT graduation, so a lock existing here is proof the
  // launch has migrated - which beats a `graduated: false` from a feed that is cached for two
  // minutes. A launch that graduated a moment ago gets its real lock rather than "still on
  // its bonding curve".
  if (!exists && lpMode !== "burn") {
    const v2 = await readV2LaunchLock(read, cfg, meta);
    if (v2) return v2;
  }

  if (exists) return renderV3Lock(read, cfg, meta, locker, info);

  // Not in the CURRENT locker. Before declaring "no lock", look where else a real lock can be:
  // a legacy pad holds its tokens in its OWN locker (BSC $0XVAULT), which the current locker
  // knows nothing about - reading a false "no lock" there is the proof page calling the product
  // a liar about the one disposition that rests on trust.
  if (lpMode !== "burn") {
    for (const pad of cfg.contracts.legacyLaunchpads ?? []) {
      if (!isAddr(pad)) continue;
      const legLocker = await read({ chainId, address: pad, abi: PAD_LOCKER_ABI, functionName: "locker" })
        .then((a) => String(a))
        .catch(() => "");
      if (!isAddr(legLocker) || legLocker.toLowerCase() === locker.toLowerCase()) continue;
      const li = (await read({ chainId, address: legLocker, abi: lockerAbi, functionName: "lockInfo", args: [token as Address] }).catch(
        () => null,
      )) as readonly [string, string, bigint, boolean, boolean, boolean] | null;
      if (li && li[3]) return renderV3Lock(read, cfg, meta, legLocker, li);
    }
  }

  // FIRST, AHEAD OF THE BURN BRANCH. A curve that has not migrated yet has NO LP anywhere -
  // not burned, not locked, not pullable - so `lpMode` is a statement about the future and
  // the burn card is a statement about the past.
  if (isPreLp(meta)) {
    throw new Error(
      `This launch is still on its bonding curve, so there is no liquidity position yet - nothing is locked and nothing is burned. ` +
        `The LP is created at graduation and ${lpMode === "burn" ? "burned" : "locked"} then.` +
        (meta.gradV2 && isAddr(poolHint)
          ? ` Its pair address is already claimed and anyone may mint LP into it, so whatever that pair holds today was put there by somebody else and is not this launch's.`
          : ""),
    );
  }
  // A burned launch has no lock to look up, and saying "no lock found" about it would read
  // as an alarm about the one disposition nobody can undo. It gets its own proof card.
  if (lpMode === "burn") return readBurnedLock(read, cfg, meta);
  throw new Error("No lock is registered for this token. Its liquidity is not held by the launchpad's locker.");
}

/** Render a v3 launch lock from a specific locker (the current pad's, or a legacy pad's). */
async function renderV3Lock(
  read: ChainRead,
  cfg: LockChain,
  meta: LaunchMeta,
  lockerAddr: string,
  info: readonly [string, string, bigint, boolean, boolean, boolean],
): Promise<LockView> {
  const chainId = cfg.chainId;
  const { token } = meta;
  const [pool, creator, unlockTime, , withdrawn] = info;

  // positionOf carries the ticks, and the ticks are what turn a pool address into THIS
  // position's size. Failing here costs the amount row only, never the custody answer.
  const size = await read({
    chainId, address: lockerAddr, abi: lockerAbi, functionName: "positionOf", args: [token as Address],
  })
    .then(async (p) => {
      const [poolAddr, tickLower, tickUpper] = p as readonly [string, number, number, string, bigint, boolean, boolean];
      const key = keccak256(encodePacked(["address", "int24", "int24"], [lockerAddr as Address, tickLower, tickUpper]));
      const pos = (await read({
        chainId, address: poolAddr, abi: poolAbi, functionName: "positions", args: [key],
      })) as readonly [bigint, bigint, bigint, bigint, bigint];
      return pos[0];
    })
    .catch(() => null);

  const owner = await read({ chainId, address: lockerAddr, abi: lockerAbi, functionName: "owner" })
    .then((o) => getAddress(String(o)))
    .catch(() => "");

  return {
    kind: "launch", ref: `token=${token}`,
    pair: await pairLabel(read, chainId, pool),
    held: "Uniswap v3 position",
    // Liquidity, not a token balance: a v3 position is one number plus a tick range, and
    // rendering it as "tokens" would invent a precision the position does not have.
    amount: size === null ? "" : groupDigits(size.toString()),
    amountUnit: "liquidity units",
    unlockTime: Number(unlockTime),
    beneficiary: creator === ZERO ? "" : getAddress(creator),
    // NON-custodial: the deployed TimelockLocker pays the PRINCIPAL to the beneficiary at unlock
    // and the owner can only EXTEND the date - it can never withdraw or redirect the LP. Marking
    // this custodial:true was a false alarm telling buyers the platform can pull their liquidity.
    custodial: false,
    extendable: true,
    custodian: owner,
    custodyNote:
      "Non-custodial: the principal goes only to the beneficiary at unlock; the platform can only push the date later. Fees split 50/50 creator/platform on chain.",
    locker: getAddress(lockerAddr),
    unverified: false,
    withdrawn: !!withdrawn,
    warning: "",
  };
}

/** The v2 half of `readLaunchLock`. `null` when this chain has no v2 locker, or it has no
 *  record of this token - both of which send the caller back to the ordinary branches rather
 *  than reporting a v2 lock that is not there. */
async function readV2LaunchLock(read: ChainRead, cfg: LockChain, meta: LaunchMeta): Promise<LockView | null> {
  const chainId = cfg.chainId;
  const { token, symbol } = meta;
  const locker = await v2LockerAddress(read, cfg);
  if (!isAddr(locker)) return null;

  const info = (await read({
    chainId, address: locker, abi: V2_LOCKER_ABI, functionName: "lockInfo", args: [token as Address],
  }).catch(() => null)) as readonly [string, string, bigint, bigint, boolean, boolean, boolean, boolean] | null;
  if (!info) return null;
  const [pair, beneficiary, amount, unlockTime, exists, withdrawn, , secured] = info;
  if (!exists) return null;

  // An ERC-20 LP token with an ordinary balance, so it has decimals and the balance means
  // what it says. Nothing like a v3 position, which is one liquidity figure plus a tick range.
  const [decimals, label, owner] = await Promise.all([
    read({ chainId, address: pair, abi: erc20Abi, functionName: "decimals" })
      .then((d) => Number(d))
      .catch(() => 18),
    pairLabel(read, chainId, pair),
    read({ chainId, address: locker, abi: V2_LOCKER_ABI, functionName: "owner" })
      .then((o) => getAddress(String(o)))
      .catch(() => ""),
  ]);

  // A v2 pair is a SHARED position: `mint` is permissionless, so LP minted by somebody else
  // belongs to somebody else and can leave whenever they like. What share of the pool this
  // lock actually covers is therefore part of the proof, not a footnote - the same number
  // `CurveGraduator.lockedLpBps` publishes and for the same reason.
  const supply = (await read({ chainId, address: pair, abi: erc20Abi, functionName: "totalSupply" })
    .then((s) => s as bigint)
    .catch(() => 0n)) as bigint;
  const sharePct = supply > 0n ? (Number((amount * 10000n) / supply) / 100).toFixed(2) : "";
  // Over 100% is not a share, it is a contradiction: the lock records more LP than the pair
  // has ever issued. "The rest was minted by other people" is then arithmetically false, and
  // printing it under an unbacked-lock alarm reads as reassurance about the exact thing that
  // has gone wrong. Kept as its own sentence rather than dropped, because the number is still
  // the clearest statement of by how much. Only observable on a locker whose books do not
  // balance, which is why nothing had ever rendered it.
  const shareNote = !sharePct
    ? ""
    : amount <= supply
      ? ` This lock covers ${sharePct}% of the pair's LP; the rest was minted by other people and they can pull it whenever they like.`
      : ` This lock records ${sharePct}% of the pair's LP - more than the pair has ever issued, so the locker cannot be holding what it says it is.`;

  return {
    kind: "launch", ref: `token=${token}`,
    pair: label || (symbol ? `$${symbol} LP` : ""),
    held: "v2 LP tokens",
    amount: fmtAmount(amount, decimals),
    amountUnit: "LP",
    unlockTime: Number(unlockTime),
    beneficiary: beneficiary === ZERO ? "" : getAddress(beneficiary),
    // NOT custodial in the sense this page means it: `unlock` takes no recipient and pays
    // the beneficiary, and only the beneficiary can repoint that. The platform cannot take
    // this LP.
    custodial: false,
    extendable: true,
    custodian: owner,
    custodyNote:
      "Only the address below can ever receive this LP. The platform can push the unlock date later at any time." +
      shareNote,
    locker: getAddress(locker),
    // Resolved through the graduator that DEPLOYED it, or this platform's own record.
    unverified: false,
    withdrawn: !!withdrawn,
    // `secured` is the locker checking its OWN books: it holds one pooled balance per pair
    // across every lock on it, and this is the assertion that the balance still covers what
    // it has promised. A live lock that fails it is a proof that has stopped being one.
    warning:
      !withdrawn && !secured
        ? "This locker no longer holds the LP it recorded for this launch. The lock is registered but not backed - treat this position as gone until the locker's balance covers it again."
        : "",
  };
}

/** BURN, which is not a lock and must not be rendered as a missing one.
 *
 *  Nothing is read out of a locker here because a burned position never enters one, so the
 *  venue has to come from the launch's own pool address. The two venues then differ in what
 *  can honestly be shown: a v2 burn is an ERC-20 balance at 0x…dEaD and can be COUNTED, a v3
 *  burn is a position nobody can enumerate from the pool alone.
 *
 *  ONLY EVER REACHED ONCE THE LP EXISTS. `readLaunchLock` turns a pre-graduation curve away
 *  before this, and that guard is load-bearing rather than cosmetic: the v2 amount below is
 *  a balance at an address ANYBODY can send LP to, so on a launch that has burned nothing it
 *  is a number a third party chooses, printed as this launch's burned position. */
async function readBurnedLock(read: ChainRead, cfg: LockChain, meta: LaunchMeta): Promise<LockView> {
  const chainId = cfg.chainId;
  const { token, poolHint, symbol, gradV2 } = meta;
  // The locker holds nothing for a burned launch, so its `pool` is the zero address and
  // the pair label has to come from the feed's pool instead. Falling back to the token
  // address would query token0() on an ERC-20 and label the card "LP position". A v2 PAIR
  // answers token0/token1 exactly as a v3 pool does, so the same hint serves both venues -
  // and on a v2 curve `Launchpad` records that pair as `L.pool` at launch.
  const label = isAddr(poolHint) ? await pairLabel(read, chainId, poolHint) : "";
  // A burned v2 position is LP sitting at a dead address, so the amount is a plain balance
  // that anybody can check. Read it rather than saying "whole position", which is v3's
  // answer to a question v2 does not have.
  //
  // IT IS A FLOOR, NOT A CEILING, AND THE CARD NOW SAYS SO. `balanceOf(0x…dEaD)` counts every
  // LP unit anybody has ever burned into this pair, and after graduation `mint` stays
  // permissionless: a stranger can buy through the pair, mint LP on ratio and burn it, and the
  // headline figure moves. Measured on a fork, a launch that burned 39,999.999999 of its own
  // LP printed 87,913.645729 once a stranger burned 47,913.645729 more - 219.8% of this
  // launch's own burn, and the extra part is a number a third party chose on a page a creator
  // sends buyers to as evidence.
  //
  // It is not the same defect as the pre-graduation forgery one guard up, which is why this is
  // a sentence and that is a refusal to render: there, NOTHING of the launch's was burned and
  // the whole figure was the stranger's, so the card was false. Here every unit of this
  // launch's own LP is inside the total and the safety conclusion is unchanged either way -
  // what is wrong is presenting a partly third-party number as this launch's measurement. So
  // the size is qualified rather than withheld, and the share of the pair says how much of the
  // pool the figure actually covers, which is the question the number was standing in for.
  let amount = "";
  let unit = "";
  let floorNote = "";
  if (gradV2 && isAddr(poolHint)) {
    const [bal, decimals, supply] = await Promise.all([
      read({ chainId, address: poolHint, abi: erc20Abi, functionName: "balanceOf", args: [DEAD as Address] })
        .then((b) => b as bigint)
        .catch(() => null),
      read({ chainId, address: poolHint, abi: erc20Abi, functionName: "decimals" })
        .then((d) => Number(d))
        .catch(() => 18),
      read({ chainId, address: poolHint, abi: erc20Abi, functionName: "totalSupply" })
        .then((s) => s as bigint)
        .catch(() => 0n),
    ]);
    if (bal !== null && bal > 0n) {
      amount = fmtAmount(bal, decimals);
      unit = "LP";
      // A balance cannot exceed the supply it is drawn from, so there is no over-100% branch
      // here as there is on the v2 lock card: that one compares a RECORDED promise against the
      // supply and can contradict it, this one is the chain's own subtotal of it.
      const pct = supply > 0n ? (Number((bal * 10000n) / supply) / 100).toFixed(2) : "";
      floorNote =
        ` This counts all LP at that address, including any burned by others later.` +
        (pct ? ` It is ${pct}% of the pair's LP; the rest is not burned.` : "");
    }
  }
  return {
    kind: "burned", ref: `token=${token}`,
    pair: label || (symbol ? `$${symbol} LP` : ""),
    held: gradV2 ? "v2 LP tokens" : "Uniswap v3 position",
    amount, amountUnit: unit,
    unlockTime: 0, beneficiary: DEAD, custodial: false, extendable: false, custodian: "",
    custodyNote:
      (gradV2
        ? "Burned at a dead address: nobody can reach it. Its v2 swap fees stay in the pool."
        : "Burned at a dead address: nobody can reach it.") + floorNote,
    locker: "", unverified: false, withdrawn: false, warning: "",
  };
}

/** A lock in the standalone `PlatformLocker`.
 *
 *  THE ONE PATH ON THIS PAGE WHERE A LINK CHOOSES THE CONTRACT. `?locker=0x…` exists because
 *  the product can be live on a chain before this app's deployment record catches up, and it
 *  is the only way to check such a lock at all - so it is kept, and every card it produces is
 *  stamped. A `?id=` link is shareable, our domain is on it, and "Non-custodial lock" in green
 *  over a contract a stranger wrote and a stranger linked is a forgery this page would be
 *  hosting. Read `isKnownLocker` for why no amount of reading the contract can settle this.
 *
 *  An unverified locker's own answers are never promoted to safe. `custodial` is forced true
 *  by the same rule the rest of this module uses for an unreadable check: a claim that could
 *  not be verified is never a pass. The contract's stated values are still shown, because the
 *  reader's next move is to go and look at that address, and hiding what it says would not
 *  help them do it. */
export async function readPublicLock(read: ChainRead, cfg: LockChain, locker: string, id: string): Promise<LockView> {
  const chainId = cfg.chainId;
  // Said before the call rather than after it fails: "no locker on this chain" and "that
  // lock is not in this locker" send the reader to two different places, and an
  // address-less read would surface as the second.
  if (!isAddr(locker)) {
    throw new Error(
      `No standalone locker is configured on ${cfg.label}, so lock #${id} cannot be resolved. If you have its address, add ?locker=0x… to this link - the result will be marked unverified, because a locker this platform did not deploy cannot be proof of anything.`,
    );
  }
  const known = isKnownLocker(cfg, locker);
  const at = getAddress(locker.trim());

  const info = (await read({
    chainId, address: at, abi: PUBLIC_LOCKER_ABI, functionName: "lockInfo", args: [BigInt(id)],
  })) as PublicLockInfo;
  // `PlatformLocker.lockInfo` zeroes the record for an unknown id rather than reverting, so
  // the asset is the existence test. A contract that answered something undecodable never
  // reaches here: the read throws and the page says it could not read this lock.
  if (!info || info.asset === ZERO) throw new Error(`Lock #${id} does not exist in the locker at ${shortAddr(at)}.`);

  const erc721 = Number(info.kind) === 1;
  const [decimals, pair, owner] = await Promise.all([
    erc721
      ? Promise.resolve(0)
      : read({ chainId, address: info.asset, abi: erc20Abi, functionName: "decimals" })
          .then((d) => Number(d))
          .catch(() => 18),
    pairLabel(read, chainId, info.asset),
    read({ chainId, address: at, abi: PUBLIC_LOCKER_ABI, functionName: "owner" })
      .then((o) => getAddress(String(o)))
      .catch(() => ""),
  ]);

  const beneficiary = info.owner === ZERO ? "" : getAddress(info.owner);
  const custodial = known ? info.custodial : true; // unverified never earns the safe answer
  const live = info.locked;

  // ── the alarms, which are about THIS lock right now rather than about its terms ──────
  const alarms: string[] = [];
  // An announced platform retrieval. The highest-value state this locker has and the one the
  // old shape could not see at all: custody here is a two-step, so between the announcement
  // and the execution there is a public window in which the recipient and the date are both
  // already fixed. A card that omits it is describing the lock as it was last week.
  if (known && live && info.pendingRecipient !== ZERO) {
    const to = getAddress(info.pendingRecipient);
    alarms.push(
      `The platform has announced a retrieval of this lock. From ${dayOf(info.pendingReadyAt)} until ${dayOf(info.pendingExpiresAt)} it can send the principal to ${shortAddr(to)}` +
        (beneficiary && to !== beneficiary ? ", which is not the depositor." : ".") +
        " A depositor whose lock has matured can withdraw it themselves inside that window, which voids the claim.",
    );
  }
  // The locker's own books. Same question, and same wording, as the v2 launch locker's: it
  // holds one pooled balance per asset across every lock on it, so a live lock it no longer
  // covers is a proof that has stopped being one.
  if (known && live && !info.secured) {
    alarms.push(
      "This locker no longer holds what it recorded for this lock. The lock is registered but not backed - treat this position as gone until the locker's balance covers it again.",
    );
  }

  return {
    kind: "public",
    // The share link has to reproduce what is on screen, and on an unverified card that means
    // carrying the address the link chose - including the stamp that goes with it. It buys an
    // attacker nothing (they already hold the full link) and it is the honest path's only way
    // to share a lookup on a chain this app has no record for.
    ref: known ? `id=${id}` : `id=${id}&locker=${at}`,
    pair: pair || (await symbolOf(read, chainId, info.asset)),
    held: erc721 ? "Uniswap v3 position" : "LP tokens",
    // An ERC-721 position is one NFT: a token amount would invent a quantity it does not have,
    // and its id is what identifies it.
    amount: erc721 ? "1" : fmtAmount(info.amount, decimals),
    amountUnit: erc721 ? `position, id ${info.tokenId.toString()}` : pair ? "LP" : "tokens",
    unlockTime: Number(info.unlockTime),
    beneficiary,
    custodial,
    // `PlatformLocker.extend` is the DEPOSITOR's alone, on purpose: an owner who can extend a
    // non-custodial lock can freeze it for ever and rent the key back. So there is no
    // third-party date-pushing power to report here, unlike `V2LpLocker`.
    extendable: false,
    custodian: custodial ? owner : "",
    custodyNote: !known
      ? `Not this platform's locker on ${cfg.label}: every value on this card comes from that contract and proves nothing. Read its code before trusting it.`
      : info.custodial
        ? "Custodial, by the depositor's choice: the platform can retrieve it before the unlock date, after a public announcement and a fixed delay."
        : "Not custodial: nobody can withdraw, redirect or freeze it. Only the depositor can push the unlock date later.",
    locker: at,
    unverified: !known,
    withdrawn: !live,
    warning: alarms.join(" "),
  };
}

/** A calendar day, for a sentence rather than a field. UTC on purpose: an alarm that names a
 *  window is quoting the chain's timestamps, not the reader's timezone. */
function dayOf(unix: bigint): string {
  const n = Number(unix);
  return n > 0 ? new Date(n * 1000).toISOString().slice(0, 10) : "an unset date";
}

/** Local copy of `lib/format`'s shortener. One line, and it keeps this module free of the
 *  app's import graph so a driver can compile it on its own. */
function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
