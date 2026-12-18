import "server-only";
import { type Address } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { listTokens, type TokenSummary } from "./read";
import { isUnread, UNREAD_ANTISNIPE, UNREAD_HOLDERS, UNREAD_KYC } from "../unread";
import { marketData } from "./marketdata";
import { scamAddresses } from "./scanner";
import { mapLimited, swrCache } from "./cache";
import { launchpadAbi } from "../generated/launchpad.abi";
import { approvedTokens, isApprovedIn } from "./kycApplications";

/**
 * The live lifecycle board: every launch on a chain, split into the three states this
 * launchpad actually has, with the numbers a trader triages on.
 *
 * ONE round trip serves the whole board. Nothing here is per-card I/O:
 *   - the launch state comes from listTokens (already one batched scan for the feed),
 *   - launch/graduation TIMES come from two log sweeps over the launchpad, memoised
 *     forever (a launch timestamp is immutable) so the steady state costs zero calls,
 *   - market data (volume/txns/holders/change) is enriched in the BACKGROUND for a
 *     bounded slice and served from the last completed pass, so a cold board paints
 *     immediately and the numbers land on the next poll.
 *
 * Safety signals are re-derived here from the same facts the scanner uses, with the
 * scanner's own thresholds (lib/server/scanner.ts buildRows). A card must never state a
 * signal more softly than the scan page states it - so a check we cannot run here is
 * reported as unknown, never as a pass.
 */

export type Lane = "new" | "climbing" | "graduated";
export type RiskLevel = "ok" | "warn" | "bad" | "unknown";

/** A curve token is CLIMBING once it is this far toward graduation. */
const CLIMB_BPS = 2500;
/** A direct V3-LP launch counts as NEW for this long (it never touches a curve). */
const NEW_WINDOW_SEC = 86_400;

/** The rule each lane applies, shipped with the payload so the UI states the real one. */
const LANE_RULE: Record<Lane, string> = {
  new: "On the curve, under 25% of the way to graduation - or a V3-LP pool launched in the last 24h.",
  climbing: "On the curve, 25% or more of the way to graduation.",
  graduated: "Trading on a DEX pool: migrated off the curve, or launched straight into V3-LP.",
};
const LANE_LABEL: Record<Lane, string> = { new: "New", climbing: "Climbing", graduated: "Graduated" };
const LANES: Lane[] = ["new", "climbing", "graduated"];

/** Live market data. Every field is UNKNOWN until `enriched` - the UI must render "-". */
export interface BoardMetrics {
  volume24hUsd: number;
  /** The same two figures in the quote asset's own units. They travel WITH the dollar ones
   *  for the reason `MarketData` publishes them: a card whose USD reference did not read can
   *  then print what it DID read instead of a laundered dollar sign. See lib/usd.ts. */
  volume24hBase: number;
  liquidityBase: number;
  txns24h: number;
  buys24h: number;
  sells24h: number;
  priceChange24hPct: number;
  liquidityUsd: number;
  holders: number;
  /** The chain's holder index did not answer (Arc has none): `holders` is 0 by default, not a
   *  count, and the card renders "-" instead of "0 holders". */
  holdersUnread?: boolean;
  topHolderPct: number;
  youngHolderPct: number;
  sampledHolders: number;
}

export interface BoardFlag {
  key: "blocklist" | "lp" | "dev" | "concentration" | "fresh" | "kyc" | "tax" | "launchtax";
  /** Chip text: a label plus a number, never a sentence. */
  label: string;
  level: RiskLevel;
  /** Hover: what it costs to ignore. */
  note: string;
}

export interface BoardCard {
  address: string;
  /** All-networks board only: the card's network, and the page that opens it there. */
  chain?: string;
  href?: string;
  name: string;
  symbol: string;
  logo: string;
  sector: string;
  mode: "V3LP" | "CURVE" | "V2PAIR";
  graduated: boolean;
  lane: Lane;
  priceUsd: number;
  priceBase: number;
  quoteSymbol: string;
  mcapUsd: number;
  mcapBase: number;
  progressBps: number;
  realBase: number;
  /** Unix seconds from the Launched event. 0 = this chain would not serve the sweep. */
  createdAt: number;
  graduatedAt: number;
  spark: number[];
  kyc: boolean;
  devHoldsBps: number;
  lpMode: "lock" | "burn";
  lockUnlockTime: number;
  taxBps: number;
  currentTaxBps: number;
  utilityUrl: string;
  utilityLive: "live" | "down" | "none";
  /** false = no market data this pass. Its metrics are unknown, NOT zero. */
  enriched: boolean;
  metrics: BoardMetrics | null;
  /** Worst flag except identity - see riskOf for what that covers and why. */
  risk: RiskLevel;
  flags: BoardFlag[];
  /**
   * The reads behind this row that did not come back, carried through from `TokenSummary`
   * (lib/unread.ts). `priceUsd` and `mcapUsd` above are `<quote units> * <the quote asset's
   * USD price>`, and with the reference refused they are multiples of ./server/prices'
   * anchor - a card printed "$600.00", the anchor constant itself, as a market cap. The
   * card and the board header decide what to print off this list, via lib/usd.ts.
   */
  unread: string[];
}

export interface BoardLane {
  id: Lane;
  label: string;
  rule: string;
  count: number;
}

export interface BoardResult {
  chain: string;
  at: number;
  lanes: BoardLane[];
  cards: BoardCard[];
  scanned: number;
  /** Cards carrying live market data this pass. */
  enriched: number;
  /** Cards with a real launch timestamp. 0 = the chain refused the log sweep. */
  aged: number;
  /**
   * All-networks board only: every network asked this pass. `ok: false` = it did not answer;
   * its cards, if any, are its last good copy, and a count of 0 there means UNREAD, never
   * "no launches".
   */
  sources?: { key: string; ok: boolean; count: number }[];
  /** All-networks board only: the keys of the networks that did not answer (`sources` !ok). */
  unread?: string[];
}

const EMPTY_LANES: BoardLane[] = LANES.map((id) => ({ id, label: LANE_LABEL[id], rule: LANE_RULE[id], count: 0 }));
export const emptyBoard = (chain: string): BoardResult => ({ chain, at: Date.now(), lanes: EMPTY_LANES, cards: [], scanned: 0, enriched: 0, aged: 0 });

// ---------------------------------------------------------------------------
// Launch + graduation timestamps
// ---------------------------------------------------------------------------
// getLaunch does not expose a launch time (read.ts sets createdAt: 0 and the feed orders
// by allTokens index instead), but the Launched/Graduated events both carry one. Age is a
// headline column on a lifecycle board, so it is worth exactly two log sweeps - collapsed
// to the WHOLE launchpad at once (the token is the indexed arg, so one sweep buckets every
// token) and memoised, because a launch timestamp never changes.

type Times = {
  launched: Map<string, number>;
  graduated: Map<string, number>;
  /** token -> the transaction that launched it (from the same Launched sweep). The token
   *  stats read the launch tx's transfers to find the wallets the creator funded in it. */
  launchTx: Map<string, string>;
  sweptAt: number;
  job: Promise<void> | null;
  /** True until the first sweep settles - the only case that blocks a response. */
  cold: boolean;
};

const timesBy = new Map<string, Times>();
const SWEEP_GAP = 30_000; // a chain that will not serve logs is retried at most this often
const COLD_WAIT_MS = 4000; // cold start: how long the first board waits for real ages
const TIMES_MAX = 6000; // bound the memo (read.ts enumerates at most 5000 tokens)

function timesFor(key: string): Times {
  let t = timesBy.get(key);
  if (!t) {
    t = { launched: new Map(), graduated: new Map(), launchTx: new Map(), sweptAt: 0, job: null, cold: true };
    timesBy.set(key, t);
  }
  return t;
}

/**
 * Own circuit breaker, deliberately NOT the shared `c.blockscoutDownUntil`.
 *
 * That flag is tripped by whichever log query failed last, and read.ts's sparkline sweep
 * asks Blockscout for an address ARRAY of pools - a shape Blockscout's eth-rpc rejects
 * outright, on a scan that reruns every few seconds. Reading the shared flag here would
 * therefore skip Blockscout permanently for a single-address query that works fine, and
 * fall through to a public RPC that refuses historical getLogs, so no launch would ever
 * have an age. A breaker has to be tripped by the failure of the query it guards.
 */
const bsDownUntil = new Map<string, number>();

/**
 * One event's full history off the launchpad. Blockscout serves keyless full-history
 * getLogs in a single call; a bare public RPC needs the windowed loop and often refuses
 * the range outright, in which case we keep whatever was collected (ages degrade to "-",
 * nothing else on the board depends on this).
 */
async function sweepEvent(c: ChainClients, eventName: "Launched" | "Graduated"): Promise<any[]> {
  const latest = await c.publicClient.getBlockNumber();
  const address = c.addr.launchpad as Address;
  const down = bsDownUntil.get(c.cfg.key) ?? 0;
  if (c.blockscout && Date.now() > down) {
    try {
      const logs = (await c.logClient.getContractEvents({
        address,
        abi: launchpadAbi as any,
        eventName: eventName as any,
        fromBlock: c.fromBlock,
        toBlock: latest,
      })) as any[];
      bsDownUntil.delete(c.cfg.key); // recovered
      return logs;
    } catch {
      bsDownUntil.set(c.cfg.key, Date.now() + 60_000); // stop hammering a dead endpoint
    }
  }
  const client = c.blockscout ? c.publicClient : c.logClient;
  const out: any[] = [];
  for (let from = c.fromBlock; from <= latest; from += c.logStep + 1n) {
    const to = from + c.logStep > latest ? latest : from + c.logStep;
    try {
      out.push(...((await client.getContractEvents({ address, abi: launchpadAbi as any, eventName: eventName as any, fromBlock: from, toBlock: to })) as any[]));
    } catch {
      break; // free RPCs refuse historical getLogs; keep what we have
    }
  }
  return out;
}

function absorb(into: Map<string, number>, logs: any[], txs?: Map<string, string>) {
  for (const l of logs) {
    if (into.size >= TIMES_MAX) return;
    const a = String(l?.args?.token ?? "").toLowerCase();
    const ts = Number(l?.args?.timestamp ?? 0);
    if (/^0x[0-9a-f]{40}$/.test(a) && Number.isFinite(ts) && ts > 0) into.set(a, ts);
    const h = String(l?.transactionHash ?? "");
    if (txs && /^0x[0-9a-f]{40}$/.test(a) && /^0x[0-9a-fA-F]{64}$/.test(h)) txs.set(a, h);
  }
}

async function refreshTimes(c: ChainClients, t: Times): Promise<void> {
  try {
    const [launched, graduated] = await Promise.all([
      sweepEvent(c, "Launched").catch(() => [] as any[]),
      sweepEvent(c, "Graduated").catch(() => [] as any[]),
    ]);
    absorb(t.launched, launched, t.launchTx);
    absorb(t.graduated, graduated);
  } finally {
    // Always stamped, always warm: a chain that cannot serve the sweep must block the
    // first request only once, not every request forever.
    t.sweptAt = Date.now();
    t.cold = false;
  }
}

/** Current times, plus the job to wait on when we have never swept this chain at all. */
function ensureTimes(c: ChainClients, tokens: TokenSummary[]): { times: Times; wait: Promise<void> | null } {
  const t = timesFor(c.cfg.key);
  const missing = tokens.some((x) => {
    const a = x.address.toLowerCase();
    return !t.launched.has(a) || (x.graduated && !t.graduated.has(a));
  });
  if (missing && !t.job && Date.now() - t.sweptAt >= SWEEP_GAP) {
    const job = refreshTimes(c, t);
    t.job = job;
    void job.catch(() => {}).finally(() => {
      if (t.job === job) t.job = null;
    });
  }
  return { times: t, wait: t.cold ? t.job : null };
}

function coldWait(job: Promise<void>): Promise<void> {
  return Promise.race([
    job.catch(() => {}),
    new Promise<void>((resolve) => {
      const id = setTimeout(resolve, COLD_WAIT_MS);
      (id as any)?.unref?.(); // never hold the process open for a cosmetic field
    }),
  ]);
}

/**
 * Launch times and launch transactions for a chain's tokens, off the same memoised Launched sweep
 * the board uses (one sweep per chain, shared). The discover feed reads it because the v3 pad's
 * `getLaunch` carries no timestamp (`createdAt` is 0 there), and the token stats read the launch
 * tx to find the wallets the creator funded in it. A cold chain waits for the first sweep at most
 * COLD_WAIT_MS (unless `wait: false`); a chain that refuses the sweep answers with empty maps
 * (ages render "-").
 */
export async function launchMeta(chainKey: string, tokens: TokenSummary[], opts: { wait?: boolean } = {}): Promise<{ launched: Map<string, number>; launchTx: Map<string, string> }> {
  const c = clientsFor(chainKey);
  const { times, wait } = ensureTimes(c, tokens);
  // `wait: false` (the discover feed, which runs on a hard budget): kick the sweep, answer with what
  // is known now, and let the next refresh pick up the rest.
  if (wait && opts.wait !== false) await coldWait(wait);
  return { launched: times.launched, launchTx: times.launchTx };
}

// ---------------------------------------------------------------------------
// Lanes
// ---------------------------------------------------------------------------

/**
 * Split by the launchpad's OWN state, and by phase-1 data only: the lane must not change
 * when the background enrichment lands, or cards would jump columns under the reader.
 *
 * An unknown launch time (the chain refused the sweep) leaves a V3-LP token in GRADUATED:
 * "trading on a DEX pool" is true whatever its age, "new" would be a claim we cannot make.
 */
function laneOf(t: TokenSummary, createdAt: number, now: number): Lane {
  if (t.graduated) return "graduated";
  if (t.mode === "V3LP" || t.mode === "V2PAIR") return createdAt > 0 && now - createdAt < NEW_WINDOW_SEC ? "new" : "graduated";
  return t.progressBps >= CLIMB_BPS ? "climbing" : "new";
}

// ---------------------------------------------------------------------------
// Safety signals - thresholds mirror scanner.ts buildRows(), row for row
// ---------------------------------------------------------------------------

const pct1 = (n: number) => `${n.toFixed(n >= 10 ? 0 : 1)}%`;

function lpFlag(t: TokenSummary, onCurve: boolean, now: number): BoardFlag {
  // Sui/Aptos markets have no LP token at all: the curve's last sale moves the reserves into the
  // market's own pool, which has no withdrawal function. That is a contract guarantee, not a lock
  // with an unlock date, so it is scored ok in both phases.
  if (t.tradeFee) {
    return onCurve
      ? { key: "lp", level: "ok", label: "pool locks at grad", note: "Reserves sit on the bonding curve. At graduation they become the market's own pool, which has no withdrawal function." }
      : { key: "lp", level: "ok", label: "pool locked", note: "The market's pool has no withdrawal function: its liquidity can never be pulled." };
  }
  // A CURVE that has graduated onto a v2 PAIR is the one shape whose LP is not in the pad's
  // own locker. `gradV2` is claimed at launch and `graduated` is the migration, so both are
  // needed: a bonding v2 curve has no LP anywhere yet, and a V3LP launch never has one here.
  const v2Lock = t.gradV2 && t.graduated;
  // Pre-graduation there is no pool: "LP burned" would be falsely reassuring and "not
  // locked" a false alarm, so say what is true today and score it as unknown (scanner
  // does exactly this).
  if (onCurve) {
    return {
      key: "lp",
      level: "unknown",
      label: t.lpMode === "burn" ? "LP burns at grad" : "LP locks at grad",
      note:
        "No pool yet - reserves sit on the bonding curve. The LP is created when it graduates" +
        (t.lpMode === "burn"
          ? "."
          : t.gradV2
            ? ", and locked to the creator in the graduator's V2LpLocker: that locker releases only to them, so the platform can delay it but cannot take it."
            : ", and handed to the platform's v3 locker, which can release it to any address it names at unlock."),
    };
  }
  // "the pool cannot be pulled" was the note here, and it is one sentence too strong on a
  // v2 pair. A pair is a SHARED position and `mint` is permissionless, so anyone can mint LP
  // into the graduation venue before the launch does and that LP stays theirs - a park placed
  // exactly on the graduation ratio survives the migration and walks out with about half the
  // pool. What burning covers is the launch's OWN position, in full, always. The contract
  // publishes the difference (CurveGraduator.lockedLpBps, and the Migrated event), so the
  // claim can be made exact once the board reads it; until then it is scoped rather than
  // overstated.
  if (t.lpMode === "burn") return { key: "lp", level: "ok", label: "LP burned", note: "The launch's own LP tokens are burned - nobody can pull that liquidity. On a v2 pair the pool is shared, so liquidity a third party minted into it before graduation is theirs and can still be withdrawn." };
  if (t.lockUnlockTime <= 0) return { key: "lp", level: "bad", label: "LP not locked", note: "No timelock on the launch record - the pool can be pulled at any time." };
  if (t.lockUnlockTime <= now) return { key: "lp", level: "bad", label: "LP unlocked", note: `The timelock has expired - ${v2Lock ? "the creator" : "the owner"} can withdraw the pool now.` };
  // ROUNDED, exactly as scanner.ts's `days()` rounds, and that is not a cosmetic choice.
  // The locker's floor is 90 days, so a lock registered at graduation is 90 days minus the
  // few seconds since - which `floor` turns into 89 and grades WARN, while the scan grades
  // the same lock OK. Every honest launch on this platform would carry an amber LP chip for
  // ever, and the board would be contradicting the scan page it links to about a launch
  // neither of them has anything against.
  const left = Math.max(0, Math.round((t.lockUnlockTime - now) / 86400));
  // WHICH LOCKER HOLDS IT DECIDES WHAT THIS SENTENCE MAY SAY. A graduated v2 curve's LP is
  // in the `V2LpLocker` the graduator deployed, whose `unlock` takes no recipient and pays
  // the beneficiary - so "Owner-release timelock" was false there, and it was false in the
  // direction that sends a reader looking for the rug. The v3 `TimelockLocker` really is
  // owner-release, and still says so.
  const release = v2Lock
    ? "Locked to the creator in the graduator's V2LpLocker - its release names no recipient, so the platform cannot take it or redirect it, only push the date out. "
    : "Owner-release timelock. ";
  return {
    key: "lp",
    level: left >= 90 ? "ok" : "warn",
    label: `LP lock ${left}d`,
    note: `${release}${left >= 90 ? `${left}d left. ` : `Only ${left}d left. `}Read from the launch record; the scan re-reads the locker position itself.`,
  };
}

/**
 * Every flag the board can honestly raise, worst first.
 *
 * The roll-up (`risk`) covers only the ways this position loses money: blocklist, LP,
 * dev bag, concentration, tax. Identity and holder-age ride as chips at the scanner's own
 * severity - folding "anonymous" into the light would paint almost every launch amber and
 * leave the light meaning nothing.
 */
function flagsOf(t: TokenSummary, m: BoardMetrics | null, flagged: boolean, onCurve: boolean, now: number): BoardFlag[] {
  const out: BoardFlag[] = [];
  if (flagged) out.push({ key: "blocklist", level: "bad", label: "blocklisted", note: "This token or its creator is on the ScamSniffer public drainer list." });

  out.push(lpFlag(t, onCurve, now));

  const dev = t.devHoldsBps / 100;
  if (dev >= 5) {
    out.push({
      key: "dev",
      level: dev >= 10 ? "bad" : "warn",
      label: `dev ${pct1(dev)}`,
      note: dev >= 10 ? "The creator wallet alone can move the price." : "Large insider bag - it can be sold into your buy.",
    });
  }

  // Tax cap is enforced on-chain (2% meme, 6% utility); over it is a contract that is not
  // what the launchpad advertises.
  const cap = t.category === "utility" ? 6 : 2;
  const tax = t.taxBps / 100;
  if (tax > cap) out.push({ key: "tax", level: "bad", label: `tax ${pct1(tax)}`, note: `Over the ${cap}% cap for this category - every trade is taxed.` });

  // The elevated anti-snipe tax is disclosed and decaying, but a buy pays it right now.
  //
  // AND AN UNREAD RATE IS NOT A DECAYED ONE. `currentTaxBps` arrives as 0 when the token's
  // `antiSnipe()` did not answer (lib/unread.ts), so the comparison below is false and this
  // flag simply vanished - the card went from "30% launch tax" to no flag at all, which reads
  // as a settled launch. If the launch record posts a window, say that it might still be open.
  if (isUnread(t, UNREAD_ANTISNIPE)) {
    if (t.launchTaxBps > t.taxBps) {
      out.push({
        key: "launchtax",
        level: "warn",
        label: "launch tax unknown",
        note: `This launch posts an anti-snipe tax of up to ${(t.launchTaxBps / 100).toFixed(1)}%. The token's live rate did not read, so the ${tax}% base is the floor, not the price.`,
      });
    }
  } else if (t.currentTaxBps > t.taxBps) {
    out.push({
      key: "launchtax",
      level: "warn",
      label: `${(t.currentTaxBps / 100).toFixed(0)}% launch tax`,
      note: `A buy pays ${(t.currentTaxBps / 100).toFixed(1)}% right now, decaying to the ${tax}% base.`,
    });
  }

  if (m && m.topHolderPct >= 10) {
    out.push({
      key: "concentration",
      level: m.topHolderPct >= 20 ? "bad" : "warn",
      label: `top ${pct1(m.topHolderPct)}`,
      note: m.topHolderPct >= 20 ? "One wallet can exit into every bid." : "Concentrated: the largest non-system holder.",
    });
  }

  if (m && m.sampledHolders > 0 && m.youngHolderPct >= 60) {
    out.push({ key: "fresh", level: "warn", label: `fresh ${m.youngHolderPct.toFixed(0)}%`, note: `Most of the ${m.sampledHolders} top holders sampled are wallets under 7 days old.` });
  }

  out.push(
    // "anon" is a claim about a PERSON, and `kyc` is false both for a creator who never
    // attested and for a registry that did not answer. Only the first of those is a fact.
    isUnread(t, UNREAD_KYC)
      ? { key: "kyc", level: "warn", label: "kyc unknown", note: "The attestation registry did not answer - this says nothing either way about the creator." }
      : t.kyc
        ? { key: "kyc", level: "ok", label: "KYC", note: "Creator identity attested by the platform (owner attestation, not on-chain identity)." }
        : { key: "kyc", level: "warn", label: "anon", note: "Creator identity unknown - no recourse if they disappear." },
  );

  const rank: Record<RiskLevel, number> = { bad: 0, warn: 1, unknown: 2, ok: 3 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

/**
 * The roll-up is the worst of every flag EXCEPT identity: blocklist, LP, dev bag, tax,
 * the live anti-snipe tax, concentration and fresh-wallet clustering are all ways this
 * position costs money, and each keeps the scanner's own severity.
 *
 * "anon" is the single exclusion, and it still renders as its own amber chip. It is a
 * statement about recourse rather than about price, and it is true of very nearly every
 * launch - folding it in would paint the whole board amber and leave the dot meaning
 * nothing, which is a worse safety outcome than showing it beside the dot.
 */
function riskOf(flags: BoardFlag[]): RiskLevel {
  const scored = flags.filter((f) => f.key !== "kyc");
  if (scored.some((f) => f.level === "bad")) return "bad";
  if (scored.some((f) => f.level === "warn")) return "warn";
  if (scored.some((f) => f.level === "unknown")) return "unknown";
  return "ok";
}

// ---------------------------------------------------------------------------
// Enrichment (background, bounded)
// ---------------------------------------------------------------------------

interface Enrichment {
  at: number;
  by: Map<string, BoardMetrics>;
  job: Promise<void> | null;
}

const ENRICH_TTL = 30_000; // how old a completed pass may be before another is kicked
const ENRICH_MAX = 36; // hard ceiling on marketData calls per pass
const ENRICH_PER_LANE = 12; // so every column gets real numbers, not just the biggest caps
const enrichBy = new Map<string, Enrichment>();

function enrichmentFor(key: string): Enrichment {
  let e = enrichBy.get(key);
  if (!e) {
    e = { at: 0, by: new Map(), job: null };
    enrichBy.set(key, e);
  }
  return e;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

async function runEnrichment(chainKey: string, targets: TokenSummary[], e: Enrichment): Promise<void> {
  const next = new Map<string, BoardMetrics>();
  await mapLimited(targets, 4, async (t) => {
    const key = t.address.toLowerCase();
    try {
      const md = await marketData(chainKey, t.address);
      next.set(key, {
        volume24hUsd: num(md.volume24hUsd),
        volume24hBase: num(md.volume24hBase),
        liquidityBase: num(md.liquidityBase),
        txns24h: num(md.txns24h),
        buys24h: num(md.buys24h),
        sells24h: num(md.sells24h),
        priceChange24hPct: num(md.priceChange24hPct),
        liquidityUsd: num(md.liquidityUsd),
        holders: num(md.holders),
        holdersUnread: isUnread(md, UNREAD_HOLDERS),
        topHolderPct: num(md.topHolderPct),
        youngHolderPct: num(md.youngHolderPct),
        sampledHolders: num(md.sampledHolders),
      });
    } catch {
      // One unreadable token keeps its last-known numbers rather than flipping the whole
      // card to "-" for a poll. Only tokens in THIS pass are carried, so the map stays
      // bounded by ENRICH_MAX.
      const prev = e.by.get(key);
      if (prev) next.set(key, prev);
    }
  });
  e.by = next;
  e.at = Date.now();
}

/** Bounded, lane-fair target list: the biggest caps in each lane, then the biggest overall. */
function enrichTargets(laned: { t: TokenSummary; lane: Lane }[]): TokenSummary[] {
  const byMcap = [...laned].sort((a, b) => num(b.t.mcapUsd) - num(a.t.mcapUsd) || a.t.address.localeCompare(b.t.address));
  const picked = new Map<string, TokenSummary>();
  for (const lane of LANES) {
    let n = 0;
    for (const x of byMcap) {
      if (x.lane !== lane || n >= ENRICH_PER_LANE) continue;
      picked.set(x.t.address.toLowerCase(), x.t);
      n++;
    }
  }
  for (const x of byMcap) {
    if (picked.size >= ENRICH_MAX) break;
    picked.set(x.t.address.toLowerCase(), x.t);
  }
  return [...picked.values()].slice(0, ENRICH_MAX);
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function buildCard(t: TokenSummary, lane: Lane, createdAt: number, graduatedAt: number, m: BoardMetrics | null, flagged: boolean, now: number): BoardCard {
  const onCurve = t.mode === "CURVE" && !t.graduated;
  const flags = flagsOf(t, m, flagged, onCurve, now);
  return {
    address: t.address,
    name: t.name,
    symbol: t.symbol,
    logo: t.logo,
    sector: t.sector,
    mode: t.mode,
    graduated: t.graduated,
    lane,
    priceUsd: num(t.priceUsd),
    priceBase: num(t.priceBase),
    quoteSymbol: t.quoteSymbol,
    mcapUsd: num(t.mcapUsd),
    mcapBase: num(t.mcapBase),
    progressBps: num(t.progressBps),
    realBase: num(t.realBase),
    createdAt,
    graduatedAt,
    spark: t.spark ?? [],
    kyc: t.kyc,
    devHoldsBps: num(t.devHoldsBps),
    lpMode: t.lpMode,
    lockUnlockTime: num(t.lockUnlockTime),
    taxBps: num(t.taxBps),
    currentTaxBps: num(t.currentTaxBps),
    utilityUrl: t.utilityUrl,
    utilityLive: t.utilityLive,
    enriched: m !== null,
    metrics: m,
    risk: riskOf(flags),
    flags,
    unread: t.unread ?? [],
  };
}

async function compute(chainKey: string): Promise<BoardResult> {
  const c = clientsFor(chainKey);
  const [listed, scam, approved] = await Promise.all([listTokens(chainKey), scamAddresses().catch(() => new Set<string>()), approvedTokens().catch(() => null)]);
  // A token whose paid KYC application the owner approved carries the badge (kycApplications.ts).
  const tokens = listed.map((t) => (!t.kyc && isApprovedIn(approved, c.cfg.key, t.address, t.creator) ? { ...t, kyc: true } : t));

  const { times, wait } = ensureTimes(c, tokens);
  if (wait) await coldWait(wait); // cold start only, and bounded

  const now = Math.floor(Date.now() / 1000);
  const laned = tokens.map((t) => {
    const a = t.address.toLowerCase();
    const createdAt = times.launched.get(a) ?? 0;
    return { t, createdAt, graduatedAt: times.graduated.get(a) ?? 0, lane: laneOf(t, createdAt, now) };
  });

  // Kick the enrichment behind the response and serve the last completed pass. The first
  // board paints with metrics: null (rendered as "-", never as $0) and fills in on the
  // next poll - never a per-card fetch, never a blocked first paint.
  const e = enrichmentFor(c.cfg.key);
  if (!e.job && Date.now() - e.at >= ENRICH_TTL) {
    const job = runEnrichment(chainKey, enrichTargets(laned), e);
    e.job = job;
    void job.catch(() => {}).finally(() => {
      if (e.job === job) e.job = null;
    });
  }

  const cards = laned.map(({ t, lane, createdAt, graduatedAt }) =>
    buildCard(t, lane, createdAt, graduatedAt, e.by.get(t.address.toLowerCase()) ?? null, scam.has(t.creator.toLowerCase()) || scam.has(t.address.toLowerCase()), now),
  );

  return {
    chain: c.cfg.key,
    at: Date.now(),
    lanes: LANES.map((id) => ({ id, label: LANE_LABEL[id], rule: LANE_RULE[id], count: cards.filter((x) => x.lane === id).length })),
    cards,
    scanned: cards.length,
    enriched: cards.filter((x) => x.enriched).length,
    aged: cards.filter((x) => x.createdAt > 0).length,
  };
}

/** Sui/Aptos: the same lanes and cards, built from the Move feed (lib/server/moveRead.ts),
 *  which already carries each market's real launch time, progress and graduation. There is no
 *  market-data enrichment pass for those chains, so every card's metrics stay unknown ("-"). */
export function boardFromTokens(chainKey: string, tokens: TokenSummary[]): BoardResult {
  const now = Math.floor(Date.now() / 1000);
  const cards = tokens.map((t) => buildCard(t, laneOf(t, t.createdAt, now), t.createdAt, 0, null, false, now));
  return {
    chain: chainKey,
    at: Date.now(),
    lanes: LANES.map((id) => ({ id, label: LANE_LABEL[id], rule: LANE_RULE[id], count: cards.filter((x) => x.lane === id).length })),
    cards,
    scanned: cards.length,
    enriched: 0,
    aged: cards.filter((x) => x.createdAt > 0).length,
  };
}

// The board polls every few seconds per viewer and the work above is shared by all of
// them. serveStaleOnError: a board that is a minute old beats an error box on a page whose
// whole job is to be glanceable.
const cached = swrCache<[], BoardResult>((key) => compute(key), { fresh: 4000, stale: 120_000, max: 50, serveStaleOnError: true });

export async function boardFor(chainKey: string): Promise<BoardResult> {
  return cached(clientsFor(chainKey).cfg.key); // STRICT - an unknown chain throws here
}
