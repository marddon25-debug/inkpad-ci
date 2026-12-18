import "server-only";
import { getAddress, toFunctionSelector, type Abi, type Address, type Hex } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { platformAddresses, tokenWiring } from "./padWiring";
import { swrCache, mapLimited, MULTICALL3 } from "./cache";
import { getTokenLookup, getTrades, type TokenSummary, type Trade } from "./read";
// The reads `read.ts` could not make. Named by the same constants its producer uses, so the
// guard below cannot drift from the thing it is guarding against - see lib/unread.ts.
import { UNREAD_ANTISNIPE } from "../unread";
import { marketData, type MarketData } from "./marketdata";
import { checkVerified } from "./verifyContract";
import { lockerAbi } from "../generated/locker.abi";
import { presaleVaultAbi } from "../generated/presaleVault.abi";
// The v2 locker's ABI and the rule for finding it live in the module `/lock` is built on, and
// are imported rather than re-copied: two statements of "where did the graduated LP go" is
// precisely what let /scan and /lock print opposite answers about the same launch.
import { V2_LOCKER_ABI, v2LockerAddress } from "../client/lockRead";

/**
 * Per-token risk scan: every claim the token page makes about safety, re-derived from
 * on-chain evidence and presented with the evidence attached.
 *
 * Nothing here asserts intent. A row either states a FACT we read (LP is burned, the
 * runtime code carries no mint selector) or reports a PATTERN with its confidence
 * ("consistent with bundling") and the raw counts behind it, so a reader can disagree.
 *
 * Keyless throughout, following the approach proven in the sibling drainer-guard app
 * (pushapp/drainer-guard): Blockscout for full-history logs + holder/first-tx REST,
 * Sourcify V2 for source verification (V1 is in permanent brownout), and the MetaMask +
 * ScamSniffer blocklists over raw.githubusercontent. Ported rather than imported - the
 * two apps deploy separately.
 */

const SUPPLY = 1_000_000_000; // fixed 1e9 human units, same constant marketdata.ts uses
const ZERO = "0x0000000000000000000000000000000000000000";

export type Verdict = "ok" | "warn" | "bad" | "unknown";

export interface ScanRow {
  key: string;
  /** Short label. A label plus a number, never a sentence. */
  label: string;
  value: string;
  verdict: Verdict;
  /** Why this row is not ok. Only ever set on a row that costs money if ignored. */
  reason?: string;
  /** Optional hover detail - the evidence behind the value. */
  detail?: string;
}

export interface BundleCluster {
  at: number; // block timestamp the cluster landed in
  wallets: string[];
  buys: number;
  txs: number;
  /** True when one transaction moved tokens to more than one wallet: a single actor. */
  sameTx: boolean;
  supplyPct: number;
  baseAmount: number;
}

export interface BundleReport {
  /** False when there is no decoded trade history to reason over (says so, never "clean"). */
  checked: boolean;
  trades: number;
  firstTradeAt: number;
  windowSec: number;
  clusters: BundleCluster[];
  wallets: number;
  supplyPct: number;
  /** Wallets in the clusters that were first funded by the same address. */
  funding: { funder: string; wallets: string[] }[];
  fundingChecked: number;
  confidence: "none" | "low" | "medium" | "high";
}

export interface PresaleReport {
  available: boolean; // a PresaleVault is deployed on this chain
  found: boolean;
  /** False when the vault is deployed here but did not answer. "no presale" and "we could
   *  not ask" are different sentences, and only the first one is worth a point. */
  read?: boolean;
  id?: string;
  dev?: string;
  reservedBps?: number;
  reservedPct?: number;
  reservedTokens?: number;
  totalRaised?: number;
  perWalletCapPct?: number;
  whitelistOnly?: boolean;
  whitelistCount?: number;
  contributors?: number; // distinct wallets that put money in
  finalizedAt?: number;
}

export interface AuthorityReport {
  codeSize: number;
  proxy: boolean;
  proxyKind: string | null;
  implementation: string | null;
  beacon: string | null;
  admin: string | null;
  /** Dangerous 4-byte selectors found in the deployed runtime code. */
  selectors: string[];
  mint: boolean;
  pause: boolean;
  blacklist: boolean;
  upgrade: boolean;
  taxMutable: boolean;
  owner: string | null;
  /** Raw fact: the token's `pair` matches the pool. Zero until a curve token graduates. */
  pairWired: boolean;
  /** Trading is still on the bonding curve, where the launchpad takes the fee. */
  onCurve: boolean;
  /** Whether the posted tax is actually being charged on the venue this token trades on.
   *  A live curve with no pair set is correct; a POOL-traded token with no pair is not. */
  taxRouted: boolean;
  creatorExempt: boolean;
  /** `LaunchToken.v2Venue()` - the token's own answer to "is my pair a Uniswap-v2 style
   *  pair", and the ONLY thing that decides whether a SELL is taxed. It is raised by
   *  `setV2Pair`, whose only caller is `Launchpad._graduateV2`, so on every v3 path it is a
   *  constant false and the token is the buy-only one it has always been. `null` when the
   *  read did not come back, which the sell row reports as unknown rather than as 0%. */
  v2Venue: boolean | null;
  /** `Launchpad.tradeFeeBps()` - the platform's cut of a bonding-curve trade, charged on
   *  BOTH legs on top of the creator tax. -1 when it could not be read. */
  curveFeeBps: number;
  /**
   * THE READS THAT DID NOT COME BACK, named, so a row can be stopped from grading itself on
   * one of them.
   *
   * Every defect this file has shipped has one shape, and it is not "the wrong branch was
   * written": it is a read that did not answer, handled by a fallback that stated a fact
   * anyway. R5-2 hard-coded the sell leg to "0% / ok". R6-3 found `v2Venue == null` falling
   * back to a venue on the three chains whose tokens predate that function - and the fallback
   * being correct was the only thing standing between them and a free point, because no
   * fixture had ever reverted that call. `probeSelectors` reads NOTHING but the runtime code,
   * so an `eth_getCode` that fails leaves "no mint, pause, blacklist or upgrade selector in 0
   * bytes" - a clean bill of health issued over an empty string.
   *
   * So the fact is carried rather than re-derived at each branch, and `buildRows` forces every
   * row that rests on one of these to `unknown` no matter what its own branch produced. The
   * entries are the prose the row prints, so there is no key-to-label table to fall out of
   * step.
   */
  unread: string[];
}

/** The `unread` entries, as constants, so a producer and a consumer cannot drift apart. */
export const UNREAD_CODE = "the runtime code";
export const UNREAD_PROXY = "the EIP-1967 proxy slots";
export const UNREAD_V2VENUE = "the token's v2Venue()";
export const UNREAD_PAIR = "the token's pair()";
/** Said in one place because it is said twice: by the branch that catches an unread venue,
 *  and by the guard that catches a branch which forgot to. */
const VENUE_UNREAD =
  "LaunchToken.v2Venue() decides whether a sell is taxed. It did not read, and an unread check is never scored.";
/** Both tax rows quote `TokenSummary.currentTaxBps`, which is a READ - not the posted rate.
 *  A launch may sit at MAX_LAUNCH_TAX (30%) for seven days on top of a base at the cap, so
 *  "the base rate" is not a safe stand-in for it: it is the difference between a row that
 *  passes and a row that costs a buyer 28 points of every trade. */
const TAX_UNREAD =
  "LaunchToken.antiSnipe() reports what a trade pays right now, and it did not answer. The launch record's base rate is the floor, not a measurement - the live rate can be up to MAX_LAUNCH_TAX above it during the anti-snipe window.";
/** The pair half of the buy row's guard, so a run where only ONE of the two reads failed does
 *  not print an explanation for the other. */
const PAIR_UNREAD =
  "Whether the posted tax is charged at all depends on the pair the token has wired, and the token did not say.";

export interface LpReport {
  mode: "burn" | "lock";
  /** WHICH LOCKER ANSWERED, because the two are different products with different powers
   *  and a row that does not know which one it is looking at cannot state either honestly.
   *  "v3" = the pad's `TimelockLocker`, "v2" = the `V2LpLocker` a graduated PancakeSwap
   *  curve's LP lives in, "none" = neither holds a position for this launch. */
  kind: "none" | "v3" | "v2";
  unlockTime: number;
  exists: boolean;
  withdrawn: boolean;
  unlockable: boolean;
  /** False when NO locker could be read - reported as unknown, never as safe. */
  read: boolean;
  /** True when a privileged party other than the beneficiary can move the principal out.
   *  A LOCK in the v3 locker always is: `TimelockLocker.unlock` is onlyOwner and takes the
   *  recipient as an argument, so the platform owner decides both when the position leaves
   *  and where it goes. `V2LpLocker.unlock` takes NO recipient and pays `l.beneficiary`,
   *  and only the beneficiary may repoint that - so it is custodial only for a lock the
   *  launcher registered as PLATFORM custody, which that contract records itself. A burn is
   *  never custodial. This is the difference between "the LP cannot be pulled" and "one
   *  named party can pull it", and the score has to keep them apart or a custodial lock
   *  reads as a burn with a date on it. */
  custodial: boolean;
  /** True when a party other than the beneficiary can push the unlock date further out.
   *  Its own field because the v2 locker separates the two powers where the v3 one does
   *  not: it can only ever pay the beneficiary, and it can still delay them for ever. */
  extendable: boolean;
  /** The only address a withdrawal can ever pay, "" when unread or burned. */
  beneficiary: string;
  /** The address that holds whatever power there is (the locker's owner), "" when it could
   *  not be read. A risk you cannot name is a risk a reader cannot check. */
  custodian: string;
  /** The contract holding the position, so the claim above points at something. */
  locker: string;
  /** False ONLY when the locker that answered says its own books no longer cover this lock.
   *  `V2LpLocker` holds one pooled LP balance per pair across every lock on it, so "the
   *  lock exists" and "the locker still holds what it promised" are two questions; the v3
   *  locker holds an ERC-721 position and has no such gap, so it is true there by default. */
  backed: boolean;
}

export interface ScanReport {
  chain: string;
  address: string;
  name: string;
  symbol: string;
  at: number;
  /**
   * `ok` of `total` CHECKS THAT COULD BE DECIDED, plus how many could not.
   *
   * The third number is not decoration. An `unknown` row leaves the denominator, so a chain
   * with no Blockscout reads 8/11 where the same launch elsewhere reads 8/13 - and the two
   * rows that vanish there (top-holder concentration, fresh wallets) are the two most likely
   * to have come back `bad`. Without `unknown` published beside them, an unreadable chain
   * silently flatters every token on it.
   *
   * The alternative was to leave undecided rows IN the denominator, and it is worse: 8/13
   * with five greyed rows says this launch failed five checks, when the truth is that nobody
   * ran them. Both of those are the same mistake - folding "we could not look" into a number
   * that means something else. A denominator can carry "how many questions were answerable"
   * or "how many questions there are", never both, so the count of undecided checks is
   * published as its own figure and the surfaces print it next to the score.
   */
  score: { ok: number; total: number; unknown: number };
  /**
   * EVERY READ THIS SCAN DID NOT GET, from both halves of it: the calls `readAuthorities`
   * makes here, and the calls `lib/server/read.ts` made to build the summary this is graded
   * from. Published as one list because a consumer asking "what could not be established"
   * does not care which module failed to establish it, and because `authorities.unread`
   * silently answering "[]" while the live tax rate was missing is exactly how BLOCKER 7-1
   * stayed invisible to 367 green assertions.
   */
  unread: string[];
  rows: ScanRow[];
  lp: LpReport;
  authorities: AuthorityReport;
  bundle: BundleReport;
  presale: PresaleReport;
  holders: {
    total: number;
    topPct: number;
    youngPct: number;
    avgAgeDays: number;
    sampled: number;
    top: { address: string; pct: number; ageDays: number }[];
  };
  source: { verified: boolean; match: string | null; available: boolean; unsupported: boolean; detail: string };
  /** `listChecked` is false when no blocklist was loaded at all - the difference between
   *  "not on the list" and "there was no list to be on". */
  flagged: { creator: boolean; token: boolean; listChecked: boolean };
}

// ---------------------------------------------------------------------------
// Blocklists (ported from drainer-guard/lib/lists.ts, addresses only)
// ---------------------------------------------------------------------------

const SCAM_ADDRESSES =
  "https://raw.githubusercontent.com/scamsniffer/scam-database/main/blacklist/address.json";
const LIST_TTL = 15 * 60 * 1000;

let listCache: { at: number; set: Set<string> } | null = null;
let listJob: Promise<Set<string>> | null = null;

function collectStrings(x: any, out: string[] = []): string[] {
  if (typeof x === "string") out.push(x);
  else if (Array.isArray(x)) x.forEach((v) => collectStrings(v, out));
  else if (x && typeof x === "object") Object.values(x).forEach((v) => collectStrings(v, out));
  return out;
}

function refreshList(): Promise<Set<string>> {
  if (!listJob) {
    listJob = (async () => {
      const r = await fetch(SCAM_ADDRESSES, { cache: "no-store", signal: AbortSignal.timeout(9000) });
      if (!r.ok) throw new Error(`lists ${r.status}`);
      const set = new Set(
        collectStrings(await r.json())
          .filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s))
          .map((s) => s.toLowerCase()),
      );
      // Never cache an EMPTY list over a good one: a truncated response would silently
      // turn every "known drainer" answer into "clean".
      if (set.size > 0 || !listCache) listCache = { at: Date.now(), set };
      return listCache!.set;
    })()
      .catch(() => listCache?.set ?? new Set<string>())
      .finally(() => {
        listJob = null;
      });
  }
  return listJob;
}

/**
 * Do we actually HOLD the blocklist right now.
 *
 * `scamAddresses()` answers with an empty set when the fetch fails, and an empty set is
 * indistinguishable from "this address is not on the list" at every call site - which turns
 * a third-party outage into a green "clear" row. Same disease as the sell tax that was
 * hard-coded to 0%: a check that did not run must never be scored as a check that came back
 * clean. The list ships with thousands of entries, so "loaded" is "non-empty".
 */
export function scamListLoaded(): boolean {
  return !!listCache && listCache.set.size > 0;
}

/** Known drainer/scam addresses (ScamSniffer). Serves stale while it revalidates. */
export async function scamAddresses(): Promise<Set<string>> {
  if (listCache) {
    if (Date.now() - listCache.at >= LIST_TTL) void refreshList();
    return listCache.set;
  }
  return refreshList();
}

// ---------------------------------------------------------------------------
// Proxy + authority probes (shared with the dApp monitor)
// ---------------------------------------------------------------------------

/** EIP-1967 storage slots. A drainer that upgrades its implementation changes NOTHING
 *  about the proxy's own bytecode, so these three are the only place the swap shows up. */
export const SLOT_IMPLEMENTATION = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;
export const SLOT_BEACON = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex;
export const SLOT_ADMIN = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;
/** Pre-1967 OpenZeppelin (zeppelinos) slots - still live on old deployments. Sepolia USDC
 *  is one: its implementation and admin sit here, not in the 1967 slots. */
export const SLOT_LEGACY_IMPL = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" as Hex;
export const SLOT_LEGACY_ADMIN = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b" as Hex;

const EIP1167 = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;

/** A 32-byte slot word to an address, or null when the slot is empty. */
function slotAddr(word: string | undefined | null): string | null {
  if (!word || word.length < 42) return null;
  const a = `0x${word.slice(-40)}`;
  if (/^0x0+$/.test(a)) return null;
  try {
    return getAddress(a);
  } catch {
    return null;
  }
}

export interface ProxyProbe {
  proxy: boolean;
  kind: string | null;
  implementation: string | null;
  beacon: string | null;
  admin: string | null;
  /** Whether the slots were actually READ. `getStorageAt` is caught per slot, and an empty
   *  slot and a refused request are the same `null` address one line later - so without this
   *  a node that declines `eth_getStorageAt` publishes "Upgradeable: no" over a proxy. True
   *  for the clone and 7702 shapes, which are answered by the runtime code itself. */
  read: boolean;
}

/**
 * Read the proxy slots + the clone/7702 patterns for an address.
 *
 * This is the whole reason the dApp monitor is worth building: hashing a proxy's own
 * runtime code can never notice an implementation swap, because the proxy's code never
 * changes. The implementation address is the thing to pin.
 */
export async function probeProxy(c: ChainClients, addr: Address, code: string): Promise<ProxyProbe> {
  const lower = code.toLowerCase();
  const clone = EIP1167.exec(lower);
  if (clone) {
    return {
      proxy: true,
      // A minimal proxy hard-codes its target in the runtime code, so the target cannot
      // move. Say that plainly rather than filing it next to an upgradeable proxy.
      kind: "EIP-1167 clone (fixed target)",
      implementation: slotAddr(`0x${clone[1]}`),
      beacon: null,
      admin: null,
      read: true,
    };
  }
  if (lower.startsWith("0xef0100") && lower.length === 48) {
    return { proxy: true, kind: "EIP-7702 delegation", implementation: slotAddr(lower), beacon: null, admin: null, read: true };
  }
  const slots = [SLOT_IMPLEMENTATION, SLOT_BEACON, SLOT_ADMIN, SLOT_LEGACY_IMPL, SLOT_LEGACY_ADMIN];
  const words = await Promise.all(
    slots.map((s) => c.publicClient.getStorageAt({ address: addr, slot: s }).catch(() => undefined)),
  );
  const implementation = slotAddr(words[0]) ?? slotAddr(words[3]);
  const beacon = slotAddr(words[1]);
  const admin = slotAddr(words[2]) ?? slotAddr(words[4]);
  const proxy = !!(implementation || beacon);
  return {
    proxy,
    kind: proxy ? (beacon && !implementation ? "EIP-1967 beacon proxy" : "EIP-1967 proxy") : null,
    implementation,
    beacon,
    admin,
    // ALL of them, not some: the five are one `Promise.all` against one node, and a partial
    // answer cannot rule out a proxy any better than no answer can. `getStorageAt` returns a
    // zero word for an empty slot, so `undefined` here only ever means the request failed.
    read: words.every((w) => w !== undefined),
  };
}

// Selectors that give somebody power over holders. Presence in the deployed runtime code
// is EVIDENCE, not proof: Solidity emits each external function's selector as a PUSH4 in
// its dispatch table, so a hit means the entry point is there - it says nothing about who
// may call it. The UI words it that way.
const DANGER: { sig: string; group: "mint" | "pause" | "blacklist" | "upgrade" | "tax" }[] = [
  { sig: "mint(address,uint256)", group: "mint" },
  { sig: "mint(uint256)", group: "mint" },
  { sig: "mint(address)", group: "mint" },
  { sig: "pause()", group: "pause" },
  { sig: "unpause()", group: "pause" },
  { sig: "setPaused(bool)", group: "pause" },
  { sig: "setTradingEnabled(bool)", group: "pause" },
  { sig: "blacklist(address)", group: "blacklist" },
  { sig: "addBlackList(address)", group: "blacklist" },
  { sig: "setBlacklist(address,bool)", group: "blacklist" },
  { sig: "setBlacklisted(address,bool)", group: "blacklist" },
  { sig: "setBots(address[],bool)", group: "blacklist" },
  { sig: "upgradeTo(address)", group: "upgrade" },
  { sig: "upgradeToAndCall(address,bytes)", group: "upgrade" },
  { sig: "setImplementation(address)", group: "upgrade" },
  { sig: "setFee(uint256)", group: "tax" },
  { sig: "setFees(uint256,uint256)", group: "tax" },
  { sig: "setTaxBps(uint16)", group: "tax" },
  { sig: "setBuyTax(uint256)", group: "tax" },
  { sig: "setSellTax(uint256)", group: "tax" },
  { sig: "setMaxWallet(uint256)", group: "tax" },
];

// Computed once: toFunctionSelector is a keccak per call, and this list is static.
const DANGER_SELECTORS = DANGER.map((d) => ({ ...d, sel: toFunctionSelector(d.sig).slice(2).toLowerCase() }));

export interface SelectorProbe {
  selectors: string[];
  mint: boolean;
  pause: boolean;
  blacklist: boolean;
  upgrade: boolean;
  taxMutable: boolean;
}

/** Which power selectors the deployed runtime code carries. Pure string work, no RPC. */
export function probeSelectors(code: string): SelectorProbe {
  const body = code.toLowerCase();
  const hit = DANGER_SELECTORS.filter((d) => body.includes(d.sel));
  const has = (g: string) => hit.some((h) => h.group === g);
  return {
    selectors: hit.map((h) => h.sig),
    mint: has("mint"),
    pause: has("pause"),
    blacklist: has("blacklist"),
    upgrade: has("upgrade"),
    taxMutable: has("tax"),
  };
}

// ---------------------------------------------------------------------------
// Funding lookups (Blockscout, keyless)
// ---------------------------------------------------------------------------

async function bsJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(7000), headers: { accept: "application/json" } });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// A wallet's first funder never changes, so this is cached hard - same shape and the same
// bound as marketdata.ts's first-tx cache.
const FUNDER_MAX = 4000;
const funderCache = new Map<string, string>();

/**
 * Who first sent this wallet value. That is the link between "10 different addresses" and
 * "one actor with 10 keypairs": fresh wallets are funded from somewhere before they buy.
 */
async function firstFunder(bs: string, addr: string): Promise<string> {
  const key = `${bs}|${addr.toLowerCase()}`;
  const hit = funderCache.get(key);
  if (hit !== undefined) return hit;
  const j = await bsJson(`${bs}/api?module=account&action=txlist&address=${addr}&sort=asc&page=1&offset=25`);
  if (j == null) return ""; // transient failure - do not cache, retry on the next scan
  const rows: any[] = Array.isArray(j?.result) ? j.result : [];
  const lc = addr.toLowerCase();
  const inbound = rows.find(
    (t) => String(t?.to ?? "").toLowerCase() === lc && BigInt(String(t?.value ?? "0") || "0") > 0n && t?.isError !== "1",
  );
  const from = inbound?.from ? String(inbound.from) : "";
  if (from) {
    if (funderCache.size >= FUNDER_MAX) {
      const oldest = funderCache.keys().next().value;
      if (oldest !== undefined) funderCache.delete(oldest);
    }
    funderCache.set(key, getAddress(from));
  }
  return from ? getAddress(from) : "";
}

// ---------------------------------------------------------------------------
// Bundle detection
// ---------------------------------------------------------------------------

const BUNDLE_WINDOW = 600; // seconds after the first trade that count as "the launch"
const BUNDLE_TRADES = 500; // hard bound on how much history one scan reasons over
const FUNDING_WALLETS = 12; // hard bound on Blockscout lookups per scan

/**
 * Cluster the launch buys by block. Pure, so the rule can be argued with (and tested)
 * without a chain behind it.
 *
 * Two buyers in one block is coincidence on a busy chain and evidence on a fresh launch;
 * two buyers in one TRANSACTION is one actor by construction, because only one caller
 * could have sent it.
 */
export function clusterLaunchBuys(
  trades: Trade[],
  system: Set<string>,
): { clusters: BundleCluster[]; considered: number; firstTradeAt: number } {
  if (!trades.length) return { clusters: [], considered: 0, firstTradeAt: 0 };
  const first = trades[0].time;
  const buys = trades
    .slice(0, BUNDLE_TRADES)
    .filter((t) => t.side === "buy" && t.time - first <= BUNDLE_WINDOW && !system.has(t.trader.toLowerCase()));

  // Bucket by block timestamp. Every trade mined in one block carries that block's
  // timestamp, so equal timestamps are the same block (or two blocks in the same second,
  // which is the same signal at this granularity).
  const byBlock = new Map<number, Trade[]>();
  for (const t of buys) {
    const arr = byBlock.get(t.time);
    if (arr) arr.push(t);
    else byBlock.set(t.time, [t]);
  }

  const clusters: BundleCluster[] = [];
  for (const [at, group] of byBlock) {
    const wallets = [...new Set(group.map((t) => getAddress(t.trader)))];
    const byTx = new Map<string, Set<string>>();
    for (const g of group) {
      const set = byTx.get(g.txHash) ?? new Set<string>();
      set.add(g.trader.toLowerCase());
      byTx.set(g.txHash, set);
    }
    const sameTx = [...byTx.values()].some((s) => s.size > 1);
    if (wallets.length < 2 && !sameTx) continue;
    clusters.push({
      at,
      wallets,
      buys: group.length,
      txs: byTx.size,
      sameTx,
      supplyPct: (group.reduce((s, t) => s + t.tokenAmount, 0) / SUPPLY) * 100,
      baseAmount: group.reduce((s, t) => s + t.baseAmount, 0),
    });
  }
  clusters.sort((a, b) => b.wallets.length - a.wallets.length || a.at - b.at);
  return { clusters, considered: buys.length, firstTradeAt: first };
}

/** How strongly the evidence points at one actor. Never certainty - see the UI wording. */
export function bundleConfidence(clusters: BundleCluster[], sharedFunderMax: number): BundleReport["confidence"] {
  const biggest = clusters[0]?.wallets.length ?? 0;
  if (clusters.some((cl) => cl.sameTx) || sharedFunderMax >= 3 || (biggest >= 4 && sharedFunderMax >= 2)) return "high";
  if (biggest >= 3 || sharedFunderMax >= 2) return "medium";
  if (biggest >= 2) return "low";
  return "none";
}

/** Cluster the launch buys, then ask whether the wallets in those clusters share a funder. */
async function detectBundle(c: ChainClients, summary: TokenSummary, trades: Trade[]): Promise<BundleReport> {
  const empty: BundleReport = {
    checked: false,
    trades: 0,
    firstTradeAt: 0,
    windowSec: BUNDLE_WINDOW,
    clusters: [],
    wallets: 0,
    supplyPct: 0,
    funding: [],
    fundingChecked: 0,
    confidence: "none",
  };
  if (!trades.length) return empty;

  // Every pad's plumbing, not just the current pad's: an earlier launch trades through the
  // router of the pad that launched it, and that router is not a buyer.
  const infra = await platformAddresses(c).catch(() => [] as string[]);
  const system = new Set(
    [c.addr.launchpad, c.addr.router, c.addr.locker, ...infra, summary.pool, summary.vault, summary.address, ZERO]
      .map((a) => (a || "").toLowerCase())
      .filter(Boolean),
  );
  const { clusters, considered, firstTradeAt } = clusterLaunchBuys(trades, system);

  const walletSet = [...new Set(clusters.flatMap((cl) => cl.wallets))];
  const supplyPct = clusters.reduce((s, cl) => s + cl.supplyPct, 0);

  // Funding: only for wallets already in a cluster, and only up to a fixed budget. The
  // biggest clusters are first, so the budget lands where the evidence is.
  const funding: { funder: string; wallets: string[] }[] = [];
  let fundingChecked = 0;
  if (c.blockscout && walletSet.length >= 2) {
    const probe = walletSet.slice(0, FUNDING_WALLETS);
    const funders = await mapLimited(probe, 4, (w) => firstFunder(c.blockscout!, w).catch(() => ""));
    const groups = new Map<string, string[]>();
    probe.forEach((w, i) => {
      const f = funders[i];
      if (!f) return;
      fundingChecked++;
      if (system.has(f.toLowerCase())) return; // the pool paying out a sell is not a funder
      const arr = groups.get(f);
      if (arr) arr.push(w);
      else groups.set(f, [w]);
    });
    for (const [funder, wallets] of groups) if (wallets.length >= 2) funding.push({ funder, wallets });
    funding.sort((a, b) => b.wallets.length - a.wallets.length);
  }

  return {
    checked: true,
    trades: considered,
    firstTradeAt,
    windowSec: BUNDLE_WINDOW,
    clusters: clusters.slice(0, 6),
    wallets: walletSet.length,
    supplyPct,
    funding: funding.slice(0, 4),
    fundingChecked,
    confidence: bundleConfidence(clusters, funding[0]?.wallets.length ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Presale provenance
// ---------------------------------------------------------------------------

const PRESALE_LOOKBACK = 300n; // how many recent presale ids one scan will enumerate
// A finalized presale never re-points at a different token, so the id is pinned forever.
const presaleIdCache = new Map<string, string | null>();

async function readPresale(c: ChainClients, token: Address): Promise<PresaleReport> {
  const vault = (c.cfg.contracts.presaleVault ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(vault) || /^0x0+$/.test(vault)) return { available: false, found: false };
  const v = getAddress(vault) as Address;
  const key = `${c.cfg.key}:${token.toLowerCase()}`;

  let id = presaleIdCache.get(key);
  if (id === undefined) {
    const next = (await c.publicClient
      .readContract({ address: v, abi: presaleVaultAbi, functionName: "nextId" })
      .catch(() => null)) as bigint | null;
    if (next == null) return { available: true, found: false, read: false };
    const from = next > PRESALE_LOOKBACK ? next - PRESALE_LOOKBACK : 0n;
    const ids: bigint[] = [];
    for (let i = next - 1n; i >= from && ids.length < Number(PRESALE_LOOKBACK); i--) {
      ids.push(i);
      if (i === 0n) break;
    }
    if (!ids.length) {
      presaleIdCache.set(key, null);
      return { available: true, found: false };
    }
    const rows = await c.publicClient
      .multicall({
        contracts: ids.map((i) => ({ address: v, abi: presaleVaultAbi, functionName: "getPresale", args: [i] })),
        multicallAddress: MULTICALL3,
        allowFailure: true,
      })
      .catch(() => null);
    // The whole enumeration failed, so "no round reserved supply for this token" is not
    // something this scan learned - it is something it could not look up.
    if (rows == null) return { available: true, found: false, read: false };
    let match: bigint | null = null;
    (rows ?? []).forEach((r: any, i: number) => {
      if (match != null || r?.status !== "success") return;
      if (String(r.result?.token ?? "").toLowerCase() === token.toLowerCase()) match = ids[i];
    });
    // Only PIN a hit. A miss can just mean the multicall failed or the presale is older
    // than the lookback, and caching that would make the row permanently wrong.
    if (match != null) presaleIdCache.set(key, String(match));
    id = match == null ? null : String(match);
  }
  if (id == null) return { available: true, found: false };

  const p = (await c.publicClient
    .readContract({ address: v, abi: presaleVaultAbi, functionName: "getPresale", args: [BigInt(id)] })
    .catch(() => null)) as any;
  if (!p) return { available: true, found: false, read: false };

  const reservedTokens = Number(p.reservedTokens ?? 0n) / 1e18;
  const contributors = await contributorCount(c, v, BigInt(id));
  return {
    available: true,
    found: true,
    id,
    dev: p.dev && p.dev !== ZERO ? getAddress(p.dev) : undefined,
    reservedBps: Number(p.reservedBps ?? 0),
    reservedPct: Number(p.reservedBps ?? 0) / 100,
    reservedTokens,
    totalRaised: Number(p.totalRaised ?? 0n) / 10 ** c.baseDecimals,
    perWalletCapPct: Number(p.perWalletCap ?? 0n) > 0 ? (Number(p.perWalletCap ?? 0n) / 1e18 / SUPPLY) * 100 : undefined,
    whitelistOnly: !!p.whitelistOnly,
    whitelistCount: Number(p.whitelistCount ?? 0),
    contributors,
    finalizedAt: Number(p.finalizedAt ?? 0),
  };
}

/**
 * Distinct wallets that contributed to a presale, from the indexed `Contributed` log.
 *
 * Mirrors the Blockscout-first strategy in read.ts's (private) getEventsChunked: one
 * full-range call against the keyless archive endpoint, and on failure nothing rather
 * than a partial count that would read as "few contributors".
 */
async function contributorCount(c: ChainClients, vault: Address, id: bigint): Promise<number | undefined> {
  if (!c.blockscout || (c.blockscoutDownUntil && Date.now() < c.blockscoutDownUntil)) return undefined;
  try {
    const logs = (await c.logClient.getContractEvents({
      address: vault,
      abi: presaleVaultAbi,
      eventName: "Contributed",
      args: { id },
      fromBlock: c.fromBlock,
      toBlock: "latest",
    })) as any[];
    return new Set(logs.map((l) => String(l?.args?.wallet ?? "").toLowerCase()).filter(Boolean)).size;
  } catch {
    c.blockscoutDownUntil = Date.now() + 60_000;
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Authorities
// ---------------------------------------------------------------------------

const tokenProbeAbi = [
  { type: "function", name: "pair", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "taxExempt", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  // The venue flag, read off the TOKEN rather than inferred from the feed's `gradV2`. It is
  // what `LaunchToken._update` actually branches on for the sell leg, so it is what the sell
  // row has to state, and it cannot be stale the way a cached launch record can.
  { type: "function", name: "v2Venue", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

const padFeeAbi = [
  { type: "function", name: "tradeFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

async function readAuthorities(c: ChainClients, summary: TokenSummary, token: Address): Promise<AuthorityReport> {
  // KEPT AS `undefined` UNTIL IT IS USED. `?? "0x"` here erased the difference between "this
  // node would not answer eth_getCode" and "there are no bytes to search", and everything
  // downstream is a substring search over those bytes: an empty string contains no mint
  // selector and no proxy pattern, so a refused read published "Authorities: none found" and
  // "Upgradeable: no", both graded `ok`, over a contract nobody had looked at. viem answers a
  // codeless address with `undefined` too, and an address with no code is not a launch, so
  // either way there is nothing here that can be graded.
  const codeRead = await c.publicClient.getCode({ address: token }).catch(() => undefined);
  const code = codeRead ?? "0x";
  const sel = probeSelectors(code);
  const proxy = await probeProxy(c, token, code);
  const [pair, exempt, owner, v2Venue, curveFee] = await Promise.all([
    c.publicClient.readContract({ address: token, abi: tokenProbeAbi, functionName: "pair" }).catch(() => null),
    c.publicClient
      .readContract({ address: token, abi: tokenProbeAbi, functionName: "taxExempt", args: [getAddress(summary.creator)] })
      .catch(() => null),
    c.publicClient.readContract({ address: token, abi: tokenProbeAbi, functionName: "owner" }).catch(() => null),
    c.publicClient.readContract({ address: token, abi: tokenProbeAbi, functionName: "v2Venue" }).catch(() => null),
    c.publicClient.readContract({ address: c.addr.launchpad, abi: padFeeAbi, functionName: "tradeFeeBps" }).catch(() => null),
  ]);
  const pairAddr = String(pair ?? ZERO);
  const pairWired = pairAddr !== ZERO && (!summary.pool || pairAddr.toLowerCase() === summary.pool.toLowerCase());
  // A pre-graduation curve token has no pool trading to tax: the launchpad takes the fee
  // on the curve and wires `pair` at graduation. Reporting that as "tax not charged" would
  // put a false alarm on every live curve, so the venue decides which fact matters.
  const onCurve = summary.mode === "CURVE" && !summary.graduated;
  return {
    codeSize: Math.max(0, (code.length - 2) / 2),
    proxy: proxy.proxy,
    proxyKind: proxy.kind,
    implementation: proxy.implementation,
    beacon: proxy.beacon,
    admin: proxy.admin,
    ...sel,
    owner: owner && String(owner) !== ZERO ? getAddress(String(owner)) : null,
    pairWired,
    onCurve,
    taxRouted: onCurve || pairWired,
    creatorExempt: exempt === true,
    v2Venue: v2Venue == null ? null : v2Venue === true,
    curveFeeBps: curveFee == null ? -1 : Number(curveFee),
    unread: [
      // Order is the order the rows are graded in, so the prose reads the same way twice.
      ...(codeRead && codeRead !== "0x" ? [] : [UNREAD_CODE]),
      ...(proxy.read ? [] : [UNREAD_PROXY]),
      // A LIVE BRANCH ON THREE SHIPPED CHAINS. `v2Venue()` landed after the tokens deployed on
      // ethereum-sepolia, base-sepolia and robinhood-testnet, so on those chains this call
      // reverts on EVERY launch and the sell leg genuinely cannot be priced from the token.
      // It is not a curve concern: a curve's sell leg is charged by the launchpad and the row
      // below never asks the token, which is why this is named rather than made a hard error.
      ...(v2Venue == null ? [UNREAD_V2VENUE] : []),
      // THE SAME CONFLATION IN THE CAUTIOUS DIRECTION, which is not a lesser bug. `String(pair
      // ?? ZERO)` two lines below makes an unanswered read look exactly like a token that has
      // no pair set, and `taxRouted` then publishes "the taxed pair is not wired, so the
      // posted tax is not being charged" - a definite claim about a launch nobody read, on the
      // one row that says what a buy costs. The file's whole doctrine is that an unrun check
      // is not a result, and that has to hold when the unrun check would have been GOOD news
      // as well; a false alarm teaches a reader to ignore the row that is not false.
      ...(pair == null ? [UNREAD_PAIR] : []),
    ],
  };
}

/**
 * `V2LpLocker.platformCustody(token)` - was this lock registered as PLATFORM custody, i.e.
 * is the platform itself the address the LP is released to. Its own mapping on the contract
 * for exactly the reason it is read here: comparing `beneficiary` against `owner()` answers
 * it wrong in both directions (ownership moves, and a creator may nominate any address).
 */
const v2CustodyAbi = [
  { type: "function", name: "platformCustody", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
] as const;

// Where a graduated v2 curve's LP went, resolved once per chain. The graduator DEPLOYS its
// locker in its constructor, so the answer is immutable; only a non-empty one is cached, so
// a chain that simply has no graduator costs zero calls and a transient failure is retried.
const v2LockerByChain = new Map<string, string>();

async function v2LockerFor(c: ChainClients): Promise<string> {
  const hit = v2LockerByChain.get(c.cfg.key);
  if (hit) return hit;
  // The SAME resolver `/lock` uses (graduator first, configured address second), rather than
  // a second copy of the rule. Two implementations of "where is the LP" is how the two pages
  // came to give opposite answers about one launch in the first place.
  const found = await v2LockerAddress(
    (a) =>
      c.publicClient.readContract({
        address: a.address as Address,
        abi: a.abi as Abi,
        functionName: a.functionName,
        args: (a.args ?? []) as readonly unknown[],
      }),
    { chainId: c.cfg.chainId, label: c.cfg.label, contracts: { locker: c.addr.locker, curveGraduator: c.addr.curveGraduator, curveV2Locker: c.addr.curveV2Locker } },
  ).catch(() => "");
  if (found) v2LockerByChain.set(c.cfg.key, found);
  return found;
}

/**
 * IS THIS LAUNCH'S LP IN PLATFORM CUSTODY (the new pads: locked 90 days, then the platform holds
 * it)? `V2LpLocker.platformCustody(token)` on the locker that holds a v2 lock, asked only when that
 * locker has a live record for the token. true / false are chain answers; null = not read (no v2
 * locker, an RPC failure), which the token page treats as "show the lock as read today".
 * Cached 10 minutes per token (the flag is written once, at registration).
 */
const custodyCache = new Map<string, { at: number; v: boolean | null }>();
const v2DispositionAbi = [
  { type: "function", name: "lpDisposition", stateMutability: "view", inputs: [{ type: "address" }],
    outputs: [{ type: "uint8" }, { type: "address" }, { type: "uint64" }, { type: "address" }, { type: "bool" }] },
] as const;
export async function lpPlatformCustody(chainKey: string, summary: Pick<TokenSummary, "address" | "lpMode" | "mode" | "graduated">): Promise<boolean | null> {
  if (summary.lpMode !== "lock" || (summary.mode === "CURVE" && !summary.graduated)) return false;
  const c = clientsFor(chainKey);
  const key = `${c.cfg.key}:${summary.address.toLowerCase()}`;
  const hit = custodyCache.get(key);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  try {
    const token = getAddress(summary.address);
    // A direct v2 launch: the V2Launcher records the disposition itself. Mode 3 = TIMED_PLATFORM
    // (90 days in V2LpLocker via `registerPlatform`, then the platform).
    if (summary.mode === "V2PAIR" && c.addr.v2Launcher) {
      const d = (await c.publicClient
        .readContract({ address: c.addr.v2Launcher, abi: v2DispositionAbi, functionName: "lpDisposition", args: [token] })
        .catch(() => null)) as readonly [number, string, bigint, string, boolean] | null;
      if (d) {
        const v = Number(d[0]) === 3; // the 90-day platform lock; mode 2 (no lock) is not this line
        custodyCache.set(key, { at: Date.now(), v });
        return v;
      }
    }
    const w = await tokenWiring(c, token);
    const v2Locker = w.current ? await v2LockerFor(c) : w.curveV2Locker;
    // No locker to ask is an answer too: kept like the others, or every view of the token re-ran the wiring read
    // and the token page waited out its 400 ms cap each time (measured 2026-11-02, v300: Arc V3LP tokens at 401 ms).
    if (!v2Locker) { custodyCache.set(key, { at: Date.now(), v: null }); return null; }
    const info = (await c.publicClient.readContract({ address: v2Locker as Address, abi: V2_LOCKER_ABI, functionName: "lockInfo", args: [token] })) as readonly unknown[];
    let v = false;
    let at = Date.now();
    if (info[4] === true && info[5] !== true) {
      // An older locker has no `platformCustody` and reverts: not platform custody. Kept for a
      // minute only, so a dropped request cannot hide a real custody flag for long.
      v = await c.publicClient
        .readContract({ address: v2Locker as Address, abi: v2CustodyAbi, functionName: "platformCustody", args: [token] })
        .then((r) => r === true)
        .catch(() => { at = Date.now() - 540_000; return false; });
    }
    custodyCache.set(key, { at, v });
    if (custodyCache.size > 2000) custodyCache.delete(custodyCache.keys().next().value!);
    return v;
  } catch {
    // A locker without `platformCustody` (an older pad) reverts: that is not platform custody. Kept a minute only
    // (as above), so a dropped request cannot hide a real flag for long.
    custodyCache.set(key, { at: Date.now() - 540_000, v: null });
    return null;
  }
}

/**
 * WHO IS HOLDING THIS LAUNCH'S LP, asked of every contract that could be holding it.
 *
 * For four rounds this function read `c.addr.locker` and nothing else. On a chain whose
 * curves graduate onto PancakeSwap that address is the WRONG CONTRACT: `CurveGraduator`
 * transfers the LP into the `V2LpLocker` it deployed and registers it there, so the v3
 * `TimelockLocker` has never heard of the token and answers `exists = false`. The row then
 * printed "not locked - the creator can pull the pool at any time" over a launch whose LP
 * was locked for 90 days to an address the creator cannot change and the platform cannot
 * redirect, while `/lock` on the same page load showed the lock. A scan that calls an honest
 * launch a rug is worse than no scan.
 *
 * The v2 locker is asked only when the v3 one has no record, so an ordinary launch costs no
 * extra round trip - and DELIBERATELY NOT GATED on the feed's `gradV2`, for the reason
 * `lockRead.ts` states at length: the custody answer is the highest-stakes claim on the page
 * and it must not stop being findable because a cached launch record was wrong or stale. A
 * lock existing in the v2 locker is itself proof the launch has migrated, since
 * `CurveGraduator` is the only thing that can write one.
 */
async function readLp(c: ChainClients, summary: TokenSummary, token: Address): Promise<LpReport> {
  const base: LpReport = {
    mode: summary.lpMode,
    kind: "none",
    unlockTime: summary.lockUnlockTime,
    exists: false,
    withdrawn: false,
    unlockable: false,
    read: false,
    custodial: false,
    extendable: false,
    beneficiary: "",
    custodian: "",
    locker: "",
    backed: true,
  };
  // A burned position never enters a locker, so there is nothing to read and nobody to
  // name: 0xdead has no owner. Returning early also keeps the owner() call off the hot path
  // for the one case where it could not change the answer.
  if (summary.lpMode === "burn") return { ...base, read: true };

  // The lockers of the pad that LAUNCHED this token. A pad a redeploy replaced keeps its own
  // v3 locker and its own graduator's v2 locker; the current pair has never heard of those
  // positions, and asking only them printed "not locked" over locked earlier launches.
  const w = await tokenWiring(c, token);

  let v3: readonly [string, string, bigint, boolean, boolean, boolean] | null = null;
  try {
    v3 = (await c.publicClient.readContract({
      address: w.locker,
      abi: lockerAbi,
      functionName: "lockInfo",
      args: [token],
    })) as readonly [string, string, bigint, boolean, boolean, boolean];
  } catch {
    v3 = null;
  }

  if (v3 && v3[3]) {
    // Read separately and tolerate failure: knowing a lock exists is the load-bearing fact,
    // and losing the custodian's ADDRESS must not downgrade the whole row to "unknown" when
    // the custody itself is not in doubt (it is a property of which contract holds it).
    const owner = await c.publicClient
      .readContract({ address: w.locker, abi: lockerAbi, functionName: "owner" })
      .then((o) => getAddress(String(o)))
      .catch(() => "");
    return {
      ...base,
      kind: "v3",
      unlockTime: Number(v3[2]) || summary.lockUnlockTime,
      exists: true,
      withdrawn: !!v3[4],
      unlockable: !!v3[5],
      read: true,
      // The deployed `TimelockLocker.unlock(token)` takes NO recipient and pays only the
      // creator - the platform (owner) can at most `extendLock` to push the date further out,
      // never withdraw or redirect. So the v3 lock is non-custodial, exactly like the v2 one;
      // the owner's extend power is disclosed on its own via `extendable`.
      custodial: false,
      extendable: true,
      beneficiary: v3[1] && v3[1] !== ZERO ? getAddress(v3[1]) : "",
      custodian: owner,
      locker: w.locker,
    };
  }

  // ── the locker the v3 one knows nothing about ──────────────────────────────────────
  const v2Locker = w.current ? await v2LockerFor(c) : w.curveV2Locker;
  if (v2Locker) {
    const info = (await c.publicClient
      .readContract({ address: v2Locker as Address, abi: V2_LOCKER_ABI, functionName: "lockInfo", args: [token] })
      .catch(() => null)) as readonly [string, string, bigint, bigint, boolean, boolean, boolean, boolean] | null;
    if (info && info[4]) {
      const [owner, platform] = await Promise.all([
        c.publicClient
          .readContract({ address: v2Locker as Address, abi: V2_LOCKER_ABI, functionName: "owner" })
          .then((o) => getAddress(String(o)))
          .catch(() => ""),
        c.publicClient
          .readContract({ address: v2Locker as Address, abi: v2CustodyAbi, functionName: "platformCustody", args: [token] })
          .catch(() => null),
      ]);
      const now = Math.floor(Date.now() / 1000);
      return {
        ...base,
        kind: "v2",
        unlockTime: Number(info[3]) || summary.lockUnlockTime,
        exists: true,
        withdrawn: !!info[5],
        // The contract computes this itself, but it is a `block.timestamp` comparison made
        // at the last block: fall back to the date so a stale head cannot read as "locked".
        unlockable: !!info[6] || (!info[5] && Number(info[3]) > 0 && Number(info[3]) <= now),
        read: true,
        // `unlock` takes no recipient and pays `l.beneficiary`; only the beneficiary may
        // repoint that. So this is custodial ONLY where the launcher registered the platform
        // itself as the beneficiary - which the contract records rather than leaving to be
        // guessed from addresses. An unreadable flag stays custodial: fail closed.
        custodial: platform == null ? true : platform === true,
        // `extend` is onlyOwner and can only ever push the date further out. A real power
        // over the creator, and not one that can move the LP: reported as its own fact.
        extendable: true,
        beneficiary: info[1] && info[1] !== ZERO ? getAddress(info[1]) : "",
        custodian: owner,
        locker: getAddress(v2Locker),
        // The locker's own arithmetic over its own books: it holds ONE pooled LP balance per
        // pair covering every lock on it, so "the lock exists" and "the locker still holds
        // what it promised" are two different questions and only the second is evidence.
        backed: !!info[7] || !!info[5],
      };
    }
    if (info) return { ...base, read: true }; // both lockers answered, neither holds it
  }

  // No v2 locker on this chain: the v3 locker's answer is the whole answer, and a clean
  // "no record" is a fact. Only a FAILED read is unknown.
  return v3 ? { ...base, read: true } : base;
}

// ---------------------------------------------------------------------------
// Row assembly
// ---------------------------------------------------------------------------

const pct = (n: number, d = 2) => `${n.toFixed(n >= 100 ? 0 : d)}%`;
const days = (secs: number) => Math.max(0, Math.round(secs / 86400));

function buildRows(
  t: TokenSummary,
  md: MarketData,
  lp: LpReport,
  auth: AuthorityReport,
  bundle: BundleReport,
  presale: PresaleReport,
  source: ScanReport["source"],
  flagged: ScanReport["flagged"],
): ScanRow[] {
  const rows: ScanRow[] = [];
  const now = Math.floor(Date.now() / 1000);

  // ── THE GUARD ────────────────────────────────────────────────────────────────────────
  // Not a fourth handwritten `unknown` branch: a rule that outranks whatever branch a row
  // took. Handwritten ones are what keeps failing. R5-2's sell row said "0% / ok" for every
  // venue; the replacement DID handle the unread case, and the handling was still unproven
  // for a round because no fixture reverted the call - flipping `unknown` to `v3` left all 126
  // assertions green while three shipped chains got a free point. A row is now told which
  // reads it rests on, and if any of them did not answer it cannot be graded at all, however
  // its own branch was written. That is the only version of this rule a mutation cannot walk
  // past by editing one ternary.
  // THE READS THIS FILE MADE, PLUS THE READS ITS INPUT MADE. `auth.unread` only ever knew
  // about the calls `readAuthorities` issues; every number on `t` arrived pre-cooked from
  // `lib/server/read.ts`, so a dropped `antiSnipe()` reached the Buy tax row as a plausible
  // 2.00% and the row scored it a point - the same defect this guard exists to stop, one
  // layer upstream of where the guard could see it. `TokenSummary.unread` is the other half,
  // and it is merged HERE, once, rather than checked by each row that happens to remember.
  const unread = new Set([...auth.unread, ...(t.unread ?? [])]);
  /** `whenUnread` REPLACES the row's own detail rather than prefixing it: a row's detail is
   *  itself a claim ("this venue taxes buys only"), and printing that under a grey tick would
   *  publish the very fact the row is admitting it could not establish.
   *
   *  Pass a RECORD when a row rests on more than one read, and only the sentences for the
   *  reads that actually failed are printed. A single string for two reads explains both
   *  failures whichever one happened, which is a second false claim bolted to the first. */
  const restsOn = (reads: readonly string[], whenUnread: string | Record<string, string>, row: ScanRow): ScanRow => {
    const missing = reads.filter((r) => unread.has(r));
    if (missing.length === 0) return row;
    const detail =
      typeof whenUnread === "string" ? whenUnread : missing.map((r) => whenUnread[r]).filter(Boolean).join(" ");
    return {
      ...row,
      value: "unknown",
      verdict: "unknown",
      reason: `${missing.join(" and ")} did not answer, so this check did not run`,
      detail,
    };
  };

  // ── source ──
  rows.push(
    source.unsupported || !source.available
      ? {
          key: "source",
          label: "Source",
          value: source.unsupported ? "not indexed" : "unavailable",
          verdict: "unknown",
          reason: source.unsupported ? "Sourcify does not index this chain" : "Sourcify is unreachable",
          detail: source.detail,
        }
      : {
          key: "source",
          label: "Source",
          value: source.verified ? (source.match === "exact_match" ? "exact match" : "verified") : "unverified",
          verdict: source.verified ? "ok" : "warn",
          reason: source.verified ? undefined : "the deployed bytecode has never been matched to source",
          detail: source.detail,
        },
  );

  // ── dev holdings ──
  const dev = t.devHoldsBps / 100;
  rows.push({
    key: "dev",
    label: "Dev holds",
    value: pct(dev),
    verdict: dev >= 10 ? "bad" : dev >= 5 ? "warn" : "ok",
    reason: dev >= 10 ? "creator can move the price alone" : dev >= 5 ? "large insider bag" : undefined,
    // Say what this number does NOT cover. It is one address's balance, so a creator who moves
    // the bag to a second wallet, a locker or a vesting contract reads as 0% here while nothing
    // about the risk has changed. A reader who takes a clean row as proof of distribution has
    // been misled by us, not by the chain - so the row states its own scope.
    detail: "The CREATOR ADDRESS's balance as a share of the 1B supply, read on-chain. It does not follow tokens moved to another wallet, a locker or a vesting contract - check the holder list for those.",
  });

  // ── concentration ──
  const top = md.topHolderPct;
  rows.push({
    key: "concentration",
    label: "Top holder",
    value: top > 0 ? pct(top) : "unknown",
    verdict: top === 0 ? "unknown" : top >= 20 ? "bad" : top >= 10 ? "warn" : "ok",
    reason: top >= 20 ? "one wallet can exit into every bid" : top >= 10 ? "concentrated" : undefined,
    detail: `${md.holders} holders, largest non-system wallet excluded of pool/launchpad/vault.`,
  });

  // ── wallet age ──
  rows.push({
    key: "age",
    label: "Fresh wallets",
    value: md.sampledHolders ? pct(md.youngHolderPct, 0) : "unknown",
    verdict: !md.sampledHolders ? "unknown" : md.youngHolderPct >= 60 ? "warn" : "ok",
    reason: md.sampledHolders && md.youngHolderPct >= 60 ? "most top holders are days old" : undefined,
    detail: md.sampledHolders
      ? `${md.sampledHolders} top holders sampled, avg wallet age ${md.avgHolderAgeDays.toFixed(0)}d.`
      : "Blockscout did not answer the holder sample.",
  });

  // ── LP ──
  // A pre-graduation curve token has NO pool: reserves sit on the bonding curve and the LP
  // position is created at graduation. Both of the branches below would state a past-tense
  // fact about a position that does not exist yet - "burned" (falsely reassuring) or "not
  // locked / the pool can be pulled" (a false alarm) - so say what is actually true today
  // and leave the row out of the score.
  //
  // The grade below never gives a custodial lock a pass. "Locked" and "burned" are two
  // different sentences about who holds the money: a burn is a fact about the chain, a
  // custodial lock is a fact about one address's intentions. Scoring them alike would let a
  // launch buy a green LIQUIDITY row from a party that can still empty the pool, which is
  // the exact failure the whole panel exists to catch. Every failing branch names WHO.
  const custodian = lp.custodian ? ` (${lp.custodian})` : "";
  const who = lp.custodial ? `the platform${custodian}` : lp.beneficiary ? `the beneficiary (${lp.beneficiary})` : "whoever holds the position";
  if (auth.onCurve) {
    // WHICH locker it will land in is decided by the venue, and the two grant different
    // powers, so this sentence has to branch on the venue exactly as the graduated row does.
    // It said "handed to the platform's locker, which the platform can withdraw from at
    // unlock" for every curve on earth, which is false on the v2 venue - `V2LpLocker.unlock`
    // takes no recipient and pays the beneficiary - and it is the sentence a buyer reads
    // BEFORE they buy, which is the moment it matters most.
    const willBe =
      lp.mode === "burn"
        ? "burned, which nobody can undo"
        : t.gradV2
          ? "locked to the creator in the graduator's V2LpLocker, which releases only to them - the platform cannot take it or redirect it, and can only push the date further out"
          : "locked to the creator in the v3 TimelockLocker, which releases only to them - the platform cannot take it or redirect it, and can only push the date further out";
    rows.push({
      key: "lp",
      label: "Liquidity",
      value: "on curve",
      verdict: "unknown",
      reason: "no pool yet",
      detail: `Reserves are on the bonding curve, ${(t.progressBps / 100).toFixed(1)}% of the way to graduation. At graduation the LP is ${willBe}.`,
    });
  } else if (!lp.read) {
    rows.push({ key: "lp", label: "Liquidity", value: "unknown", verdict: "unknown", reason: "the locker did not answer" });
  } else if (lp.mode === "burn") {
    rows.push({
      key: "lp",
      label: "Liquidity",
      value: "burned",
      verdict: "ok",
      detail:
        "The launch's LP tokens sit at a dead address - nobody can pull that liquidity, the platform included. On a Uniswap-v2 / PancakeSwap pair the pool itself is shared: LP minted into the pair by a third party before graduation belongs to them and can be withdrawn at any time, which shrinks the pool without touching the burned position.",
    });
  } else if (lp.withdrawn) {
    rows.push({ key: "lp", label: "Liquidity", value: "withdrawn", verdict: "bad", reason: `${who} has already taken the LP position out` });
  } else if (!lp.exists) {
    rows.push({
      key: "lp",
      label: "Liquidity",
      value: "not locked",
      verdict: "bad",
      // NAMES WHAT WAS ASKED. The old line - "no lock is registered - the creator can pull
      // the pool at any time" - was printed over launches whose LP was in the v2 locker this
      // function could not reach, and it was false twice over: there was a lock, and no
      // locker on this platform lets the creator pull anything. A row this severe has to say
      // which contracts answered so a reader can check the claim rather than take it.
      reason: "no lock is registered in either the launchpad's v3 locker or the v2 LP locker",
      detail: "Both lockers were asked for a position on this token and neither holds one, so nothing here restricts who moves the pool.",
    });
  } else if (!lp.backed) {
    // The locker's own books say it no longer holds what it recorded. A registered lock it
    // cannot cover is not a lock, and it is strictly worse news than an expired one.
    rows.push({
      key: "lp",
      label: "Liquidity",
      value: "not backed",
      verdict: "bad",
      reason: `the locker at ${lp.locker} no longer holds the LP it recorded for this launch`,
      detail: "V2LpLocker keeps one pooled LP balance per pair across every lock on it and checks that balance against what it has promised. That check is failing, so treat this position as gone.",
    });
  } else if (lp.unlockable || lp.unlockTime <= now) {
    rows.push({ key: "lp", label: "Liquidity", value: "unlocked", verdict: "bad", reason: `the timelock has expired - ${who} can withdraw it now` });
  } else {
    const left = days(lp.unlockTime - now);
    const on = new Date(lp.unlockTime * 1000).toISOString().slice(0, 10);
    // Never "ok" while it is custodial, however long the timer is: a longer lock delays the
    // holder of that power, it does not remove it.
    //
    // A LOCK IN THE V2 LOCKER IS NOT CUSTODIAL, and scoring it as though it were is the same
    // error as scoring it "not locked", one notch quieter. `V2LpLocker.unlock` takes no
    // recipient and pays `l.beneficiary`; `setBeneficiary` is the beneficiary's alone. So
    // the platform cannot take that LP or redirect it, and the only power it keeps -
    // `extend`, which can ONLY push the date further out - cannot cost a holder anything.
    // It is still disclosed, because it means the date is not a promise the code keeps.
    rows.push({
      key: "lp",
      label: "Liquidity",
      value: lp.custodial ? `platform-held ${left}d` : `locked ${left}d`,
      verdict: lp.custodial ? "warn" : left >= 90 ? "ok" : "warn",
      reason: lp.custodial
        ? `custodial - ${who} can withdraw it on ${on}, and can extend the lock without asking`
        : left >= 90
          ? undefined
          : `unlocks in ${left}d`,
      detail: lp.custodial
        ? `Held by the locker at ${lp.locker || "the platform's locker"} until ${on}. Only a burned position is beyond the platform's reach.`
        : `Held by ${lp.kind === "v2" ? "the graduator's V2LpLocker" : "the locker"} at ${lp.locker} until ${on}, and released to ${lp.beneficiary || "the beneficiary"} - that locker's release names no recipient, so nobody else can take this LP or point it elsewhere.${lp.extendable ? ` Its owner${custodian} can still push the date further out without asking.` : ""}`,
    });
  }

  // ── tax, and whether it is enforceable HERE ──
  const buyTax = t.currentTaxBps / 100;
  const steady = t.taxBps / 100;
  const cap = t.category === "utility" ? 6 : 2;
  // The elevated anti-snipe tax is a disclosed, decaying, on-chain-capped window, so it is
  // scored against the STEADY rate and flagged separately. Scoring the live 25% as a hard
  // fail would mark every honest launch red for its first few minutes; hiding it would let
  // someone buy into a 25% haircut. Both facts are shown.
  const settling = t.launchTaxLeftSec > 0 || t.launchTaxVolumeLeft > 0;
  // The two decay axes are independent: the window stays open while EITHER has road left.
  const left = [
    t.launchTaxLeftSec > 0 ? `${Math.ceil(t.launchTaxLeftSec / 60)}m` : "",
    t.launchTaxVolumeLeft > 0 ? `${((t.launchTaxVolumeLeft / SUPPLY) * 100).toFixed(2)}% of supply to be bought` : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const buyRow: ScanRow = {
    key: "tax-buy",
    label: "Buy tax",
    value: settling ? `${pct(buyTax)} now` : pct(buyTax),
    verdict: !auth.taxRouted ? "warn" : steady > cap ? "bad" : settling ? "warn" : "ok",
    reason: !auth.taxRouted
      ? "the taxed pair is not wired, so the posted tax is not being charged"
      : steady > cap
        ? `settles at ${pct(steady)}, over the ${cap}% cap for this category`
        : settling
          ? `anti-snipe window, settles to ${pct(steady)}`
          : undefined,
    detail: settling
      ? `Decays over time and over buy volume. ${left} left.`
      : `${auth.onCurve ? "Charged by the bonding curve; the pool pair is wired at graduation." : "Charged on transfers out of the pair, so every route pays it."}${auth.creatorExempt ? " The creator wallet is tax-exempt." : ""}`,
  };
  // A LIVE CURVE IS NOT WAITING ON `pair()`. `Launchpad.buy` charges the tax itself and wires
  // the pair at graduation, so `taxRouted` is true from `onCurve` alone and an unread pair
  // changes nothing about what a buyer pays. Guarding it there would grey out an answer this
  // scan really does have, which is the same disease pointed the other way.
  //
  // `UNREAD_ANTISNIPE` applies on EVERY venue, curve included, because it is not a question
  // about the venue: it is the rate itself. `LaunchToken.currentTaxBps` may sit at
  // `MAX_LAUNCH_TAX` (3000 bps) for up to seven days on top of a base at the category cap, so
  // an unread live rate is the difference between a 2% row and a 30% one - measured as 6/8
  // becoming 7/8, a free point, on the one row that says what a buy costs.
  rows.push(
    auth.onCurve
      ? restsOn([UNREAD_ANTISNIPE], TAX_UNREAD, buyRow)
      : restsOn([UNREAD_PAIR, UNREAD_ANTISNIPE], { [UNREAD_PAIR]: PAIR_UNREAD, [UNREAD_ANTISNIPE]: TAX_UNREAD }, buyRow),
  );
  // ── the sell leg, which is a DIFFERENT number on each of the three venues ──
  //
  // This row was `value: "0%", verdict: "ok"`, unconditionally, on every launch. It is only
  // true on one of the three venues this launchpad has, and it was being printed over the
  // other two while the chain charged a seller the full rate:
  //
  //   • BONDING CURVE - `Launchpad.sell` takes `_effectiveTax(L)` off the base proceeds,
  //     exactly mirroring the buy leg, plus the platform's own `tradeFeeBps`.
  //   • GRADUATED v2 PAIR - `LaunchToken._update` levies `currentTaxBps()` on the transfer
  //     INTO the pair whenever `v2Venue` is set. Every route pays it; a plain
  //     `swapExactTokensForTokens` does not even clear, it reverts.
  //   • v3 POOL - genuinely zero at the token level. Taxing the leg into a v3 pool would
  //     leave the pool short of what it computed it was owed and revert the swap, so the
  //     token cannot do it; the sell tax lives in LaunchRouter and an aggregator or a direct
  //     pool swap pays nothing.
  //
  // A free "ok" on a row nobody had checked is the same failure as the LP row above, and it
  // was worth a whole point of the safety score. The venue is read from the TOKEN
  // (`v2Venue()`), so an unreadable answer is UNKNOWN and scores nothing - never 0%.
  const sellVenue: "curve" | "v2" | "v3" | "unknown" = auth.onCurve
    ? "curve"
    : auth.v2Venue == null
      ? "unknown"
      : auth.v2Venue
        ? "v2"
        : "v3";
  const platformCut = auth.curveFeeBps >= 0 ? ` The platform also takes ${pct(auth.curveFeeBps / 100)} of the proceeds on every curve trade.` : "";
  if (sellVenue === "unknown") {
    rows.push({
      key: "tax-sell",
      label: "Sell tax",
      value: "unknown",
      verdict: "unknown",
      reason: "the token did not answer which venue it trades on, so the sell leg cannot be priced",
      detail: VENUE_UNREAD,
    });
  } else if (sellVenue === "v3") {
    // Wrapped, and the branch above kept, ON PURPOSE. They are not the same statement: the
    // branch says "an unread venue is unknown" and the guard says "no row is graded on a read
    // that did not answer". A mutation has to defeat both, and neither is a place a future
    // edit can quietly delete a venue check from.
    rows.push(
      restsOn([UNREAD_V2VENUE], VENUE_UNREAD, {
        key: "tax-sell",
        label: "Sell tax",
        value: "0%",
        verdict: "ok",
        detail:
          "This venue taxes buys only. A fee-on-sell on Uniswap v3 is router-only: an aggregator or a direct pool swap pays zero, so a posted sell tax there is not enforceable.",
      }),
    );
  } else {
    // The CURVE branch reaches here as well, and it does NOT rest on `v2Venue`: a curve's sell
    // leg is charged by `Launchpad.sell` and the token is not consulted at all. Guarding it
    // would grey out an answer this scan really does have, on every pre-graduation launch on
    // the three chains whose tokens predate that function - which is a lie of the opposite
    // sign, and the reason the guard takes the reads a row rests on rather than a blanket.
    const row: ScanRow = {
      key: "tax-sell",
      label: "Sell tax",
      value: settling ? `${pct(buyTax)} now` : pct(buyTax),
      // Scored on the same rule as the buy leg, because it is the same rate: the cap is what
      // decides pass or fail, and the anti-snipe window is a warn while it is open.
      verdict: steady > cap ? "bad" : settling ? "warn" : "ok",
      reason:
        steady > cap
          ? `settles at ${pct(steady)}, over the ${cap}% cap for this category`
          : settling
            ? `anti-snipe window, settles to ${pct(steady)}`
            : undefined,
      detail:
        sellVenue === "curve"
          ? `The bonding curve charges the sell leg at the same rate as the buy leg, taken off the base you receive.${platformCut}`
          : `The token levies it on the transfer into the pair, so every route pays it - including aggregators. A plain swapExactTokensForTokens sell REVERTS here; the fee-on-transfer entry point is mandatory.${auth.creatorExempt ? " The creator wallet is tax-exempt." : ""}`,
    };
    // Both branches quote the same live rate the buy row does, so both rest on the same read.
    // The v3 branch above does NOT: "0%" there is a statement about what a v3 pool can be
    // paid, true at any rate, so guarding it on the rate would grey out an answer this scan
    // really has - the distinction the guard takes reads for, rather than a blanket.
    rows.push(
      sellVenue === "curve"
        ? restsOn([UNREAD_ANTISNIPE], TAX_UNREAD, row)
        : restsOn([UNREAD_V2VENUE, UNREAD_ANTISNIPE], { [UNREAD_V2VENUE]: VENUE_UNREAD, [UNREAD_ANTISNIPE]: TAX_UNREAD }, row),
    );
  }

  // ── authorities ──
  // BOTH ROWS ARE A SEARCH OVER `eth_getCode`'S ANSWER AND NOTHING ELSE, which is why they are
  // guarded together. "No mint, pause, blacklist, upgrade or fee-setter selector in 0 bytes of
  // runtime code" was a sentence this file could print, graded `ok`, about a contract whose
  // code it had failed to fetch - and 0 bytes is not a launch, so it can only ever mean the
  // read failed. The proxy row is worse, because the swap it is looking for leaves the runtime
  // code untouched: its whole evidence is five `eth_getStorageAt` calls, each caught into a
  // `null` address that is indistinguishable from an empty slot.
  const powers = [auth.mint && "mint", auth.pause && "pause", auth.blacklist && "blacklist", auth.upgrade && "upgrade", auth.taxMutable && "tax"].filter(
    Boolean,
  ) as string[];
  rows.push(
    restsOn(
      [UNREAD_CODE],
      "The dangerous entry points are found by searching the deployed runtime code, and that code did not come back. Nothing was searched.",
      {
        key: "authorities",
        label: "Authorities",
        value: powers.length ? powers.join(", ") : "none found",
        verdict: auth.upgrade || auth.mint || auth.blacklist ? "bad" : powers.length ? "warn" : "ok",
        reason: powers.length ? `the deployed code carries ${powers.length === 1 ? "this entry point" : "these entry points"}` : undefined,
        detail: powers.length
          ? `Selectors found in the runtime code: ${auth.selectors.join(", ")}. Presence is evidence the entry point exists, not proof of who may call it.`
          : `No mint, pause, blacklist, upgrade or fee-setter selector in ${auth.codeSize} bytes of runtime code.`,
      },
    ),
  );
  rows.push(
    restsOn(
      [UNREAD_CODE, UNREAD_PROXY],
      "Whether the logic behind this address can be swapped is answered by the EIP-1967 slots and the clone patterns in the runtime code. Neither could be read.",
      {
        key: "proxy",
        label: "Upgradeable",
        value: auth.proxy ? (auth.proxyKind ?? "proxy") : "no",
        verdict: auth.proxy && !auth.proxyKind?.includes("1167") ? "bad" : "ok",
        reason: auth.proxy && !auth.proxyKind?.includes("1167") ? "the logic behind this address can be swapped" : undefined,
        detail: auth.implementation
          ? `Implementation ${auth.implementation}${auth.admin ? `, admin ${auth.admin}` : ""}.`
          : "EIP-1967 implementation, beacon and admin slots are all empty.",
      },
    ),
  );

  // ── bundle ──
  if (!bundle.checked) {
    rows.push({ key: "bundle", label: "Launch buys", value: "no history", verdict: "unknown", reason: "no decoded trades to analyse" });
  } else if (bundle.confidence === "none") {
    rows.push({
      key: "bundle",
      label: "Launch buys",
      value: "no clusters",
      verdict: "ok",
      detail: `${bundle.trades} buys in the first ${bundle.windowSec / 60} minutes, no block with two or more distinct buyers.`,
    });
  } else {
    rows.push({
      key: "bundle",
      label: "Launch buys",
      value: `${bundle.wallets} wallets, ${bundle.clusters.length} block${bundle.clusters.length === 1 ? "" : "s"}`,
      verdict: bundle.confidence === "high" ? "bad" : bundle.confidence === "medium" ? "warn" : "warn",
      reason: `consistent with bundling (${bundle.confidence} confidence)`,
      detail: `${pct(bundle.supplyPct)} of supply bought inside those blocks${bundle.funding.length ? `, ${bundle.funding[0].wallets.length} of them first funded by ${bundle.funding[0].funder}` : ""}.`,
    });
  }

  // ── presale ──
  if (presale.found) {
    const r = presale.reservedPct ?? 0;
    rows.push({
      key: "presale",
      label: "Presale",
      value: `${pct(r, 1)} to ${presale.contributors ?? presale.whitelistCount ?? 0} wallets`,
      verdict: r >= 30 ? "bad" : r >= 15 ? "warn" : "ok",
      reason: r >= 30 ? "most of the float was sold before the market opened" : r >= 15 ? "large reserved allocation" : undefined,
      detail: `PresaleVault #${presale.id}${presale.whitelistOnly ? `, allowlist of ${presale.whitelistCount}` : ", open to all"}, raised ${(presale.totalRaised ?? 0).toFixed(4)}.`,
    });
  } else if (presale.read === false) {
    // The vault is deployed here and did not answer. "No presale" is a finding; this is not.
    rows.push({
      key: "presale",
      label: "Presale",
      value: "unknown",
      verdict: "unknown",
      reason: "the presale vault did not answer",
      detail: "A round could be reserving supply for this token and this scan could not see it.",
    });
  } else {
    rows.push({
      key: "presale",
      label: "Presale",
      value: presale.available ? "none" : "n/a",
      verdict: "ok",
      detail: presale.available ? "No PresaleVault round reserved supply for this token." : "No presale vault on this chain.",
    });
  }

  // ── blocklist ──
  // "clear" and "we do not have the list" are different answers, and only one of them is
  // worth a point. `scamAddresses()` returns an empty set when ScamSniffer is unreachable,
  // which is indistinguishable from "not listed" at the call site - so a third-party outage
  // used to hand every token in the world a green Blocklist row.
  if (!flagged.listChecked) {
    rows.push({
      key: "blocklist",
      label: "Blocklist",
      value: "unknown",
      verdict: "unknown",
      reason: "the ScamSniffer list could not be fetched",
      detail: "No blocklist is loaded, so this token has not been checked against one.",
    });
  } else {
    rows.push({
      key: "blocklist",
      label: "Blocklist",
      value: flagged.creator || flagged.token ? "listed" : "clear",
      verdict: flagged.creator || flagged.token ? "bad" : "ok",
      reason: flagged.creator ? "the creator address is on the ScamSniffer drainer list" : flagged.token ? "this address is on the ScamSniffer drainer list" : undefined,
      detail: "ScamSniffer public drainer/scam address list.",
    });
  }

  // ── KYC ──
  rows.push({
    key: "kyc",
    label: "Creator",
    value: t.kyc ? "KYC verified" : "anonymous",
    verdict: t.kyc ? "ok" : "warn",
    reason: t.kyc ? undefined : "identity unknown - no recourse",
    detail: "Platform owner attestation, not on-chain identity.",
  });

  return rows;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function compute(chainKey: string, address: string): Promise<ScanReport> {
  const c = clientsFor(chainKey);
  const token = getAddress(address) as Address;
  // WHY THE LOOKUP AND NOT `getToken`: this line turns an empty result into a SENTENCE the
  // caller shows a human, and `null` meant two different things - "getLaunch answered and
  // there is no launch" and "eight reads went out and none came back". Flattening them here
  // told the owner of a live launch, verbatim, that their token does not exist, because a
  // public RPC throttled us for a moment. See TokenLookup in ./read.
  const found = await getTokenLookup(chainKey, token);
  if (found.state === "absent") throw Object.assign(new Error("that address is not a token launched here"), { status: 404 });
  if (found.state === "unread") {
    throw Object.assign(new Error("could not read this token from the chain just now - try again in a moment"), {
      status: 503,
      // apiFail genericises 5xx on purpose (no RPC URLs, no revert data). This message is
      // ours, contains nothing but the fact that a read failed, and the route surfaces it.
      expose: true,
    });
  }
  const summary = found.token;

  // Every leg is independent I/O: eth_calls, Blockscout REST, Sourcify, the log scan.
  // Serialising them would make the panel's latency their sum.
  const [md, trades, lp, auth, presale, source, scam] = await Promise.all([
    marketData(chainKey, token).catch(
      () => ({ holders: 0, topHolderPct: 0, youngHolderPct: 0, avgHolderAgeDays: 0, sampledHolders: 0, topHolders: [] }) as unknown as MarketData,
    ),
    getTrades(chainKey, token).catch(() => [] as Trade[]),
    readLp(c, summary, token),
    readAuthorities(c, summary, token),
    readPresale(c, token).catch(() => ({ available: false, found: false }) as PresaleReport),
    checkVerified(chainKey, token).catch(
      () => ({ verified: false, match: null, unsupported: false, available: false, detail: "Sourcify is unreachable right now." }),
    ),
    scamAddresses().catch(() => new Set<string>()),
  ]);
  const bundle = await detectBundle(c, summary, trades).catch(
    () =>
      ({
        checked: false,
        trades: 0,
        firstTradeAt: 0,
        windowSec: BUNDLE_WINDOW,
        clusters: [],
        wallets: 0,
        supplyPct: 0,
        funding: [],
        fundingChecked: 0,
        confidence: "none",
      }) as BundleReport,
  );

  const flagged = {
    creator: scam.has(summary.creator.toLowerCase()),
    token: scam.has(summary.address.toLowerCase()),
    listChecked: scamListLoaded(),
  };
  const rows = buildRows(summary, md, lp, auth, bundle, presale, source, flagged);
  // "unknown" is deliberately NOT counted as a pass: a check we could not run must never
  // inflate the score into looking like a check that came back clean.
  const scorable = rows.filter((r) => r.verdict !== "unknown");

  return {
    chain: c.cfg.key,
    address: summary.address,
    name: summary.name,
    symbol: summary.symbol,
    at: Date.now(),
    score: { ok: scorable.filter((r) => r.verdict === "ok").length, total: scorable.length, unknown: rows.length - scorable.length },
    unread: [...new Set([...auth.unread, ...(summary.unread ?? [])])],
    rows,
    lp,
    authorities: auth,
    bundle,
    presale,
    holders: {
      total: md.holders,
      topPct: md.topHolderPct,
      youngPct: md.youngHolderPct,
      avgAgeDays: md.avgHolderAgeDays,
      sampled: md.sampledHolders,
      top: md.topHolders ?? [],
    },
    source,
    flagged,
  };
}

// This is expensive (Sourcify + a log scan + up to 12 Blockscout funding lookups) and the
// panel polls, so it goes behind the shared SWR cache rather than a hand-rolled one.
// serveStaleOnError: a 60s-old scan beats a red error box for a page whose whole job is
// to be readable.
const cached = swrCache<[string, string], ScanReport>((_key, chainKey, address) => compute(chainKey, address), {
  fresh: 30_000,
  stale: 300_000,
  max: 300,
  serveStaleOnError: true,
});

export async function tokenScan(chainKey: string, address: string): Promise<ScanReport> {
  const c = clientsFor(chainKey);
  return cached(`${c.cfg.key}:${address.toLowerCase()}`, chainKey, address);
}
