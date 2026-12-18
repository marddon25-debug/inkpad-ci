import "server-only";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Driver for `contracts/script/Simulate.s.sol`.
 *
 * ============================ THE ONE RULE ============================
 * Nothing in this file computes a tax, a split, a price or a fee. It builds an
 * environment, runs the forge script against a forked chain, and parses the JSON the
 * script printed. Every figure the dashboard shows is a balance delta the EVM produced
 * while executing the real contracts against the real PancakeSwap factory and router.
 *
 * There is deliberately NO interpolation, NO precomputed matrix and NO TypeScript model
 * to fall back on. If the engine cannot run, this module throws and the page says so.
 * A mirrored implementation is exactly the failure this repository keeps getting bitten
 * by, and a simulator that quietly guesses would be the worst possible place for it.
 *
 * The only arithmetic here is (a) decimal-string -> wei, and (b) laying out the seconds
 * of the warp ladder. Both are bookkeeping of OUR OWN INPUT, not of contract behaviour.
 * ======================================================================
 */

// ---------------------------------------------------------------------------
// Where things live. All overridable, because a self-hosted box may differ.
// ---------------------------------------------------------------------------

const FOUNDRY_BIN = process.env.SIM_FOUNDRY_BIN || path.join(homedir(), ".foundry", "bin");
const FORGE = path.join(FOUNDRY_BIN, "forge");
const ANVIL = path.join(FOUNDRY_BIN, "anvil");
const CONTRACTS_DIR = process.env.SIM_CONTRACTS_DIR || path.resolve(process.cwd(), "..", "contracts");
const SCRIPT_REL = "script/Simulate.s.sol";
/** The bonding-curve lifecycle. A SEPARATE script because it is a separate mechanic: a curve
 *  launch is taxed by `Launchpad._effectiveTax` while it is bonding and by
 *  `LaunchToken.currentTaxBps` only after it graduates, and it trades on a pair that does not
 *  exist yet. Nothing in the other script's report shape describes any of that. */
const CURVE_SCRIPT_REL = "script/SimulateCurve.s.sol";
const FORK_RPC = process.env.SIM_FORK_RPC || "https://bsc-rpc.publicnode.com";
const ANVIL_PORT = Math.trunc(Number(process.env.SIM_ANVIL_PORT ?? 8555)) || 8555;
const DISABLED = /^(1|true|yes)$/i.test(process.env.SIM_ENGINE_DISABLED ?? "");

/** First run compiles the whole contracts tree; later runs are ~1-2s against a warm fork. */
const RUN_TIMEOUT_COLD_MS = 240_000;
const RUN_TIMEOUT_WARM_MS = 90_000;
const ANVIL_BOOT_TIMEOUT_MS = 60_000;
/**
 * How long a fork we own is trusted before it is recycled on purpose.
 *
 * This is not tidiness. Every distinct config deploys a DIFFERENT token: V2LaunchToken is
 * CREATE2'd with the tax schedule in its constructor args, so changing a single bps changes
 * the init-code hash, the token address, and therefore the pair address. Those are accounts
 * anvil has never cached, so it goes back to the upstream node for them - and a public BSC
 * node serves only ~128 blocks of state before it answers "Archive requests require a
 * personal token". A fork left warm for ten minutes fails on the next new config, not on the
 * next run. Recycling ahead of that turns a confusing failure into a ten-second wait.
 */
const FORK_MAX_AGE_MS = Math.max(30_000, Number(process.env.SIM_FORK_MAX_AGE_MS ?? 4 * 60_000) || 4 * 60_000);
/** Ports we may spawn our own anvil on when the conventional one is taken or has gone stale. */
const PORT_CANDIDATES = 4;
/** Hard cap on captured stdout so a runaway trace cannot eat the box. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** One forge at a time (it also shares the compilation cache), plus a short queue. */
const MAX_QUEUED = 2;
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX = 48;

// ---------------------------------------------------------------------------
// Input, clamped hard. These bounds exist so a hostile POST cannot pin the box;
// they are NOT a model of what the contracts accept. The launcher's own _validate
// is the authority on legality, and when it rejects a config we surface its error
// verbatim rather than pre-judging it here.
// ---------------------------------------------------------------------------

export interface SimTrade {
  side: "buy" | "sell";
  /** "venue" = PancakeSwap's own router. "platform" = our V2DividendRouter (the only path that can skim). */
  route: "venue" | "platform";
  /** Buy: quote units sent. Sell: quote units of the priming buy that gives the seller a bag. */
  size: string;
  /** Sell only: percent of the seller's balance to sell. */
  sellPct: number;
  /** Seconds after launch at which the modelled trade happens. */
  atSec: number;
}

export interface SimInput {
  seedQuote: string;
  category: 0 | 1;
  taxBps: number;
  launchTaxBps: number;
  launchTaxDurationSec: number;
  maxBuyWindowSec: number;
  maxBuyBps: number;
  platformFeeBps: number;
  burnBps: number;
  holdersBps: number;
  marketingBps: number;
  quoteSkimBps: number;
  lpMode: 0 | 1;
  lockDurationDays: number;
  trade: SimTrade;
}

/** Advertised to the client so the form and the server agree on the box, and so the
 *  page can state plainly what it will not let you ask for. */
export const LIMITS = {
  seedQuote: { min: 0.1, max: 1000 },
  tradeSize: { min: 0.000001, max: 5000 },
  sellPct: { min: 1, max: 100 },
  atSec: { min: 0, max: 7 * 86400 },
  launchTaxDurationSec: { min: 0, max: 7 * 86400 },
  maxBuyWindowSec: { min: 0, max: 86400 },
  lockDurationDays: { min: 90, max: 3650 },
  bps: { min: 0, max: 10000 },
} as const;

export const DEFAULT_INPUT: SimInput = {
  seedQuote: "10",
  category: 1,
  taxBps: 600,
  launchTaxBps: 3000,
  launchTaxDurationSec: 3600,
  maxBuyWindowSec: 3600,
  maxBuyBps: 100,
  platformFeeBps: 100,
  burnBps: 2000,
  holdersBps: 3000,
  marketingBps: 2000,
  quoteSkimBps: 100,
  lpMode: 0,
  lockDurationDays: 90,
  // Deliberately under the default max-buy cap (1% of supply against a 10-quote pool), so a
  // first-time visitor sees a filled trade rather than a rejection. Raise it and the cap
  // bites - which is itself a result worth seeing, and the engine annotates it.
  trade: { side: "buy", route: "venue", size: "0.05", sellPct: 100, atSec: 0 },
};

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};

/** Decimal string -> wei, WITHOUT going through a float. `Number("0.1")*1e18` is
 *  100000000000000001 on some inputs, and a wrong wei amount would silently change
 *  every number downstream. */
function unitsToWei(v: string | number, decimals: number): bigint {
  const s = String(v ?? "").trim();
  if (!/^\d{0,12}(\.\d{0,24})?$/.test(s) || s === "" || s === ".") throw bad(`"${s}" is not a decimal amount`);
  const [whole, frac = ""] = s.split(".");
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

const bad = (msg: string) => Object.assign(new Error(msg), { status: 400 });

function normalize(raw: any): SimInput {
  const t = raw?.trade ?? {};
  const side: "buy" | "sell" = t.side === "sell" ? "sell" : "buy";
  const route: "venue" | "platform" = t.route === "platform" ? "platform" : "venue";
  // Amounts arrive as decimal STRINGS and are range-checked as numbers only for the
  // bound; the value that reaches wei conversion is the string.
  const sizeNum = Number(t.size);
  if (!Number.isFinite(sizeNum) || sizeNum < LIMITS.tradeSize.min || sizeNum > LIMITS.tradeSize.max) {
    throw bad(`trade size must be between ${LIMITS.tradeSize.min} and ${LIMITS.tradeSize.max}`);
  }
  const seedNum = Number(raw?.seedQuote);
  if (!Number.isFinite(seedNum) || seedNum < LIMITS.seedQuote.min || seedNum > LIMITS.seedQuote.max) {
    throw bad(`seed liquidity must be between ${LIMITS.seedQuote.min} and ${LIMITS.seedQuote.max}`);
  }
  return {
    seedQuote: String(raw.seedQuote),
    category: raw?.category === 0 ? 0 : 1,
    taxBps: clampInt(raw?.taxBps, 0, 10000, 600),
    launchTaxBps: clampInt(raw?.launchTaxBps, 0, 10000, 0),
    launchTaxDurationSec: clampInt(raw?.launchTaxDurationSec, 0, LIMITS.launchTaxDurationSec.max, 0),
    maxBuyWindowSec: clampInt(raw?.maxBuyWindowSec, 0, LIMITS.maxBuyWindowSec.max, 0),
    maxBuyBps: clampInt(raw?.maxBuyBps, 0, 10000, 0),
    platformFeeBps: clampInt(raw?.platformFeeBps, 0, 10000, 100),
    burnBps: clampInt(raw?.burnBps, 0, 10000, 0),
    holdersBps: clampInt(raw?.holdersBps, 0, 10000, 0),
    marketingBps: clampInt(raw?.marketingBps, 0, 10000, 0),
    quoteSkimBps: clampInt(raw?.quoteSkimBps, 0, 10000, 0),
    lpMode: raw?.lpMode === 1 ? 1 : 0,
    lockDurationDays: clampInt(raw?.lockDurationDays, LIMITS.lockDurationDays.min, LIMITS.lockDurationDays.max, 90),
    trade: {
      side,
      route,
      size: String(t.size),
      sellPct: clampInt(t.sellPct, LIMITS.sellPct.min, LIMITS.sellPct.max, 100),
      atSec: clampInt(t.atSec, 0, LIMITS.atSec.max, 0),
    },
  };
}

// ---------------------------------------------------------------------------
// The scenario: which trades the engine is asked to run, and what each one is FOR.
// ---------------------------------------------------------------------------

const K_BUY_VENUE = 0;
const K_SELL_VENUE = 1;
const K_BUY_PLATFORM = 2;
const K_SELL_PLATFORM = 3;
const K_WARP = 4;

/** Trader roles. Trader 2 never receives a token, which is what makes it a probe:
 *  a sell of 0 reverts in PancakeSwap's library, so the engine records the rate it read
 *  and asserts the trade moved nothing. */
const A_TRADER = 0;
const A_CLOSER = 1;
const A_PROBE = 2;

export type PlanRole = "prime" | "trade" | "probe" | "close-buy" | "close-sell";
export interface PlanStep {
  /** Index into the engine's `trades[]` array. */
  index: number;
  role: PlanRole;
  /** Seconds after launch at which this step executed. Known because we chose the warps. */
  atSec: number;
}

/**
 * Build the trade script.
 *
 * The decay TIMELINE is not drawn from a formula: it is sampled by executing a probe at
 * each point on a warp ladder. A probe is a sell by a trader who holds nothing - it
 * reverts, moves nothing (the engine asserts that), and on its way in the engine reads
 * `token.currentTaxBps()` plus both decay axes off the live token. So every point on the
 * chart is a rate the deployed bytecode returned at that timestamp.
 *
 * The closing round trip exists because the engine refuses to certify the sell-tax claim
 * without a sell PancakeSwap itself routed (`at_least_one_sell_went_through_pancakes_own_router`).
 * It runs last, after both windows have expired, so it cannot touch anything above it -
 * and it doubles as a real steady-state reference for the sell side.
 */
function buildScenario(inp: SimInput, quoteDecimals: number) {
  const kinds: number[] = [];
  const amounts: string[] = [];
  const actors: number[] = [];
  const plan: PlanStep[] = [];
  let tradeIndex = 0; // engine trade index (warps are not recorded as trades)
  let t = 0; // seconds since launch

  const push = (kind: number, amount: bigint | number, actor: number, role?: PlanRole) => {
    kinds.push(kind);
    amounts.push(String(amount));
    actors.push(actor);
    if (kind === K_WARP) return;
    if (role) plan.push({ index: tradeIndex, role, atSec: t });
    tradeIndex++;
  };
  const warpTo = (target: number) => {
    if (target > t) {
      push(K_WARP, target - t, 0);
      t = target;
    }
  };

  const sizeWei = unitsToWei(inp.trade.size, quoteDecimals);
  const seedWei = unitsToWei(inp.seedQuote, quoteDecimals);

  // A sell needs somebody holding the bag. The priming buy is a real, taxed buy at t=0
  // and is shown to the creator as its own leg rather than hidden.
  if (inp.trade.side === "sell") push(K_BUY_VENUE, sizeWei, A_TRADER, "prime");

  // Sample points for the decay ladder. Fixed count - never client-controlled, so the
  // run length cannot be inflated from outside.
  const antiSnipe = inp.launchTaxBps > inp.taxBps && inp.launchTaxDurationSec > 0;
  const horizon = Math.max(inp.launchTaxDurationSec, inp.maxBuyWindowSec, inp.trade.atSec, 1);
  const steps = antiSnipe ? 9 : 2;
  const pts = new Set<number>([0, inp.trade.atSec]);
  for (let i = 1; i <= steps; i++) pts.add(Math.round((horizon * i) / steps));
  pts.add(Math.round(horizon * 1.15)); // one point past the end, so "it settles at base" is executed too
  const sorted = [...pts].sort((a, b) => a - b);

  for (const p of sorted) {
    warpTo(p);
    if (p === inp.trade.atSec) {
      // At the modelled trade's own timestamp the trade IS the sample: it reads the same
      // rate a probe would, and it is the one point that also moved money.
      const kind =
        inp.trade.side === "buy"
          ? inp.trade.route === "platform"
            ? K_BUY_PLATFORM
            : K_BUY_VENUE
          : inp.trade.route === "platform"
            ? K_SELL_PLATFORM
            : K_SELL_VENUE;
      const amt = inp.trade.side === "buy" ? sizeWei : BigInt(inp.trade.sellPct * 100); // sells are bps of balance
      push(kind, amt, A_TRADER, "trade");
    } else {
      push(K_SELL_VENUE, 10000, A_PROBE, "probe");
    }
  }

  // Past every window, by construction: add both durations again on top of wherever we are.
  warpTo(t + inp.launchTaxDurationSec + inp.maxBuyWindowSec + 600);
  const closeWei = seedWei / 1000n > 0n ? seedWei / 1000n : 1n;
  push(K_BUY_VENUE, closeWei, A_CLOSER, "close-buy");
  push(K_SELL_VENUE, 10000, A_CLOSER, "close-sell");

  return { kinds, amounts, actors, plan, closeWei: String(closeWei) };
}

// ---------------------------------------------------------------------------
// The report, as the engine emits it. Wei-denominated fields are decimal STRINGS on
// purpose (JSON.parse would put 1e27 through a float); they are never widened here.
// ---------------------------------------------------------------------------

export interface SimDest {
  wei: string;
  bpsOfGross: number;
}
export interface SimTradeRec {
  index: number;
  kind: string;
  venue: string;
  isBuy: boolean;
  actor: number;
  trader: string;
  ok: boolean;
  failure: string;
  gas: number;
  configuredBaseTaxBps: number;
  appliedTaxBps: number;
  platformFeeBps: number;
  totalLevyBps: number;
  timeAxisBps: number;
  volumeAxisBps: number;
  axesKnown: boolean;
  bindingAxis: string;
  quotedTreasuryBps: number;
  quotedPlatformBps: number;
  quotedBurnBps: number;
  maxBuyCapLive: boolean;
  quote: { inWei: string; skimToHoldersWei: string; skimBpsOfIn: number; receivedByPairWei: string; outToTraderWei: string };
  grossTokenWei: string;
  destinations: Record<"trader" | "creator" | "holdersVault" | "marketing" | "platform" | "burn" | "pair", SimDest> & { sumWei: string };
  pool: {
    reserveTokenBeforeWei: string;
    reserveQuoteBeforeWei: string;
    reserveTokenAfterWei: string;
    reserveQuoteAfterWei: string;
    spotBeforeWad: string;
    spotAfterWad: string;
    execPriceWad: string;
    traderAllInPriceWad: string;
    priceImpactBps: string;
    midPriceMoveBps: string;
  };
}
export interface SimReport {
  version: number;
  chainId: number;
  blockNumber: string;
  timestamp: string;
  ok: boolean;
  venue: { v2Factory: string; v2Router: string; wnative: string; quote: string; quoteSymbol: string; quoteDecimals: number; swapFeeBps: number };
  config: Record<string, string | number>;
  deploy: { name: string; address: string; gas: number; codeSize: number }[];
  launch: Record<string, string | number>;
  trades: SimTradeRec[];
  dividends: Record<string, any> | null;
  assertions: { name: string; passed: boolean; detail: string }[];
  notes: string[];
}

export interface SimMeta {
  /** ALWAYS true. Kept explicit so the UI can key its "these numbers are real" banner on
   *  a field rather than on a comment, and so any future non-executed path would have to
   *  set it false and light the warning up. */
  executed: true;
  cached: boolean;
  ranAt: number;
  durationMs: number;
  forkHost: string;
  anvilPort: number;
  scriptPath: string;
  engineFingerprint: string;
  plan: PlanStep[];
  scenarioCloseQuoteWei: string;
}

export interface SimRun {
  report: SimReport;
  meta: SimMeta;
  input: SimInput;
}

// ---------------------------------------------------------------------------
// Availability. Probed, never assumed - this page is only honest if it can tell you
// plainly that it cannot run rather than showing you something it made up.
// ---------------------------------------------------------------------------

export interface SimStatus {
  available: boolean;
  reason?: string;
  forkHost: string;
  anvilPort: number;
  forkAlive: boolean;
  forkBlock?: string;
  /** Only known for a fork we started. An adopted one has an age we cannot see. */
  forkAgeSec?: number;
  contractsDir: string;
  limits: typeof LIMITS;
  defaults: SimInput;
  busy: number;
}

/**
 * A cheap identity for "the code that produced this number".
 *
 * It covers BOTH scripts AND the whole of `contracts/src`, because a cached result has to
 * die when the contracts change, not just when the harness does. Fingerprinting only the
 * script would leave a fifteen-minute window where an edited `V2LaunchToken` still showed
 * yesterday's tax, which is precisely the class of quiet wrongness this page exists to
 * avoid. A handful of stat() calls per run is nothing next to a forked EVM.
 *
 * BOTH, and that word is load-bearing: this function stat'ed only `Simulate.s.sol` when the
 * curve engine was added, so an edit to `SimulateCurve.s.sol` produced the same fingerprint
 * and the cache kept serving the OLD curve result for fifteen minutes. It was caught by a
 * run that visibly did not pick up a field added seconds earlier. One shared fingerprint
 * covering every script is also the conservative choice: editing either one evicts both
 * caches, which costs a re-run and can never show a stale number.
 */
function engineFingerprint(): string {
  let acc = "";
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, depth + 1);
      } else if (e.name.endsWith(".sol")) {
        try {
          const st = statSync(p);
          acc += `${e.name}:${st.size}:${Math.trunc(st.mtimeMs)};`;
        } catch {}
      }
    }
  };
  try {
    const st = statSync(path.join(CONTRACTS_DIR, SCRIPT_REL));
    acc += `sim:${st.size}:${Math.trunc(st.mtimeMs)};`;
  } catch {
    return "missing";
  }
  try {
    const st = statSync(path.join(CONTRACTS_DIR, CURVE_SCRIPT_REL));
    acc += `curve:${st.size}:${Math.trunc(st.mtimeMs)};`;
  } catch {
    // Absent is a legitimate state (a deployment that ships only one engine), and
    // `runCurveSimulation` refuses with a 503 of its own. It must not poison the OTHER
    // engine's fingerprint into "missing", which would disable caching for both.
    acc += "curve:absent;";
  }
  walk(path.join(CONTRACTS_DIR, "src"), 0);
  return crypto.createHash("sha256").update(acc).digest("hex").slice(0, 16);
}

function missingReason(): string | null {
  if (DISABLED) return "The simulation engine is switched off on this deployment (SIM_ENGINE_DISABLED).";
  if (!existsSync(FORGE)) return `forge was not found at ${FORGE}. This page runs the real contracts, so it needs a local Foundry.`;
  if (!existsSync(ANVIL)) return `anvil was not found at ${ANVIL}. This page needs a local fork to execute against.`;
  if (!existsSync(path.join(CONTRACTS_DIR, SCRIPT_REL))) return `${SCRIPT_REL} was not found under ${CONTRACTS_DIR}.`;
  return null;
}

export async function simStatus(): Promise<SimStatus> {
  const reason = missingReason();
  const s = state();
  const port = s.fork?.port ?? ANVIL_PORT;
  const block = await forkBlock(port, 1200);
  return {
    available: !reason,
    reason: reason ?? undefined,
    forkHost: hostOf(FORK_RPC),
    anvilPort: port,
    forkAlive: block != null,
    forkBlock: block ?? undefined,
    forkAgeSec: s.fork?.owned ? Math.round((Date.now() - s.fork.startedAt) / 1000) : undefined,
    contractsDir: CONTRACTS_DIR,
    limits: LIMITS,
    defaults: DEFAULT_INPUT,
    busy: s.queued,
  };
}

const hostOf = (u: string): string => {
  try {
    return new URL(u).host;
  } catch {
    return "unknown";
  }
};

// ---------------------------------------------------------------------------
// Warm fork.
//
// HOW IT RUNS, decided: one long-lived anvil, adopted if something is already
// listening, and a strictly serial queue in front of forge. Not a per-request fork
// (8s each and a free DoS), and emphatically not a precomputed matrix with
// interpolation between the cells - an interpolated number is a number no contract
// ever produced, which is the one thing this page must never show.
//
// `forge script` without --broadcast executes in its own local EVM and only READS the
// fork, so anvil's state is never mutated and never needs resetting between runs. What
// it does need is to still be able to fetch state: a public BSC node serves only a
// short window of history, so a fork left pinned at an old block eventually fails on a
// slot it has not cached. That failure is detected and the fork is recycled, once.
// ---------------------------------------------------------------------------

interface Fork {
  port: number;
  owned: boolean;
  proc: ChildProcess | null;
  startedAt: number;
}
interface CacheEntry {
  at: number;
  run: SimRun;
}
interface State {
  fork: Fork | null;
  booting: Promise<Fork> | null;
  tail: Promise<unknown>;
  queued: number;
  cache: Map<string, CacheEntry>;
  warmedUp: boolean;
  /** Ports proven unusable this process: someone else's anvil that has aged out of the
   *  state it needs. We never kill a node we did not start, so we step around it instead. */
  badPorts: Set<number>;
}

/** Next dev reloads this module on edit; a module-local would leak an anvil per reload.
 *  Fields are filled in individually rather than by an `if (!g.x) g.x = {...}`, because a
 *  state object created by an EARLIER version of this file survives the reload and would
 *  otherwise be missing whatever was added since - which shows up as a TypeError deep in a
 *  run rather than as anything legible. */
function state(): State {
  const g = globalThis as any;
  const s: Partial<State> = (g.__igniteSimState ??= {});
  s.fork ??= null;
  s.booting ??= null;
  s.tail ??= Promise.resolve();
  s.queued ??= 0;
  s.cache ??= new Map<string, CacheEntry>();
  s.warmedUp ??= false;
  s.badPorts ??= new Set<number>();
  return s as State;
}

async function forkBlock(port: number, timeoutMs = 1500): Promise<string | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: ctl.signal,
    });
    if (!r.ok) return null;
    const j: any = await r.json();
    return typeof j?.result === "string" ? BigInt(j.result).toString() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureFork(): Promise<Fork> {
  const s = state();
  const cur = s.fork;
  if (cur && !s.badPorts.has(cur.port) && (cur.proc == null || cur.proc.exitCode == null)) {
    // A fork we own gets recycled BEFORE it is old enough to start failing on state it
    // never cached. One we merely adopted has an age we cannot know, so it is used until
    // it proves stale and then stepped around.
    const tooOld = cur.owned && Date.now() - cur.startedAt > FORK_MAX_AGE_MS;
    if (!tooOld && (await forkBlock(cur.port))) return cur;
    await killFork();
  }
  if (s.booting) return s.booting;
  s.booting = (async (): Promise<Fork> => {
    // Adopt an anvil somebody already started (the common case in dev, and it saves the
    // boot). We do not own it, so we never kill it - we only stop using it.
    if (!s.badPorts.has(ANVIL_PORT) && (await forkBlock(ANVIL_PORT, 2000))) {
      return { port: ANVIL_PORT, owned: false, proc: null, startedAt: Date.now() };
    }
    for (let i = 0; i < PORT_CANDIDATES; i++) {
      const port = ANVIL_PORT + i;
      if (s.badPorts.has(port)) continue;
      if (await forkBlock(port, 800)) continue; // something else is on it
      return spawnFork(port);
    }
    throw new Error(`no free port for a fork in ${ANVIL_PORT}..${ANVIL_PORT + PORT_CANDIDATES - 1}`);
  })();
  try {
    const f = await s.booting;
    s.fork = f;
    return f;
  } finally {
    s.booting = null;
  }
}

async function spawnFork(port: number): Promise<Fork> {
  const proc = spawn(ANVIL, ["--fork-url", FORK_RPC, "--port", String(port), "--silent"], {
    cwd: CONTRACTS_DIR,
    stdio: ["ignore", "ignore", "pipe"],
    env: scrubbedEnv(),
  });
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    if (stderr.length < 4000) stderr += String(d);
  });
  proc.on("error", () => {});
  const deadline = Date.now() + ANVIL_BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (proc.exitCode != null) throw new Error(`anvil exited before it was ready. ${stderr.slice(0, 300)}`);
    if (await forkBlock(port, 1500)) {
      // Best effort: do not leave a stray node behind when the dev server stops.
      const bye = () => {
        try {
          proc.kill("SIGKILL");
        } catch {}
      };
      process.once("exit", bye);
      process.once("SIGINT", bye);
      process.once("SIGTERM", bye);
      return { port, owned: true, proc, startedAt: Date.now() };
    }
    await sleep(400);
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
  throw new Error(`the fork of ${hostOf(FORK_RPC)} did not come up within ${ANVIL_BOOT_TIMEOUT_MS / 1000}s. ${stderr.slice(0, 200)}`);
}

async function killFork(): Promise<void> {
  const s = state();
  const f = s.fork;
  s.fork = null;
  if (!f?.owned || !f.proc) return;
  try {
    f.proc.kill("SIGKILL");
  } catch {}
  await sleep(200);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Strip every SIM_* the parent happens to carry, so a stray shell export cannot silently
 *  rewrite somebody's simulation. Only what we set below reaches forge. */
type SpawnEnv = NodeJS.ProcessEnv;
function scrubbedEnv(extra: Record<string, string> = {}): SpawnEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("SIM_")) delete env[k];
  return Object.assign(env, extra);
}

// ---------------------------------------------------------------------------
// Running forge
// ---------------------------------------------------------------------------

interface ProcResult {
  code: number | null;
  out: string;
  timedOut: boolean;
}

function execForge(env: SpawnEnv, port: number, timeoutMs: number, scriptRel: string = SCRIPT_REL): Promise<ProcResult> {
  return new Promise((resolve) => {
    const proc = spawn(FORGE, ["script", scriptRel, "--rpc-url", `http://127.0.0.1:${port}`, "-vv"], {
      cwd: CONTRACTS_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let done = false;
    let timedOut = false;
    const take = (d: Buffer) => {
      if (out.length < MAX_OUTPUT_BYTES) out += d.toString("utf8");
    };
    proc.stdout?.on("data", take);
    proc.stderr?.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    };
    proc.on("error", (e) => {
      out += `\n${e.message}`;
      finish(null);
    });
    proc.on("close", finish);
  });
}

/** The engine prints one JSON line behind a start-of-line marker precisely so it can be
 *  told apart from the escaped copy inside a `console::log` trace frame. */
function extractJson<T>(out: string, marker: string): T | null {
  const m = out.match(new RegExp(String.raw`^[ \t]*${marker}:(\{.*)$`, "m"));
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as T;
  } catch {
    return null;
  }
}
const extractReport = (out: string): SimReport | null => extractJson<SimReport>(out, "LAUNCHSIM_JSON");

/** Pull something a human can act on out of a failed run, without echoing local paths. */
function failureReason(out: string, timedOut: boolean): string {
  if (timedOut) return "the simulation timed out";
  const revert = out.match(/Error:\s*script failed:\s*(.+)/);
  if (revert) return `the contracts rejected this configuration: ${redact(revert[1])}`;
  const compile = out.match(/^Error:\s*(?:Compiler run failed|.*)$/m);
  if (compile) return redact(compile[0].replace(/^Error:\s*/, ""));
  const last = out.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
  return redact(last) || "the simulation did not produce a report";
}

const redact = (s: string): string =>
  s
    .replace(/\/[\w./~-]{6,}/g, "<path>")
    .replace(/https?:\/\/\S+/g, "<rpc>")
    .trim()
    .slice(0, 240);

const isForkStateError = (out: string): boolean =>
  /Archive requests require|missing trie node|error sending request|connection (refused|closed)|failed to get account|Failed to fetch/i.test(out);

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function runSimulation(raw: any): Promise<SimRun> {
  const reason = missingReason();
  if (reason) throw Object.assign(new Error(reason), { status: 503 });

  const input = normalize(raw);
  const fingerprint = engineFingerprint();
  const key = crypto.createHash("sha256").update(JSON.stringify({ input, fingerprint, FORK_RPC })).digest("hex");

  const s = state();
  const hit = s.cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    // Still a real execution - just an earlier one. The UI says when it ran and at which
    // block, so "cached" never means "estimated".
    return { ...hit.run, meta: { ...hit.run.meta, cached: true } };
  }

  if (s.queued >= MAX_QUEUED) {
    throw Object.assign(new Error("the simulator is busy - one run at a time, try again in a few seconds"), { status: 429 });
  }
  s.queued++;
  const mine = s.tail.then(
    () => execute(input, key, fingerprint),
    () => execute(input, key, fingerprint),
  );
  // The queue must not break on a failed run, so the tail swallows the rejection while
  // the caller still gets it.
  s.tail = mine.catch(() => {});
  try {
    return await mine;
  } finally {
    s.queued--;
  }
}

async function execute(input: SimInput, key: string, fingerprint: string): Promise<SimRun> {
  const s = state();
  const started = Date.now();

  let attempt = 0;
  for (;;) {
    attempt++;
    const fork = await ensureFork();
    // WBNB is 18 decimals; the engine reports the quote's real decimals back in the
    // report and the UI formats from THAT, so this is only used to size the inputs.
    const scenario = buildScenario(input, 18);
    const env = scrubbedEnv({
      SIM_SEED_QUOTE: String(unitsToWei(input.seedQuote, 18)),
      SIM_CATEGORY: String(input.category),
      SIM_LP_MODE: String(input.lpMode),
      SIM_LOCK_DURATION: String(input.lockDurationDays * 86400),
      SIM_TAX_BPS: String(input.taxBps),
      SIM_LAUNCH_TAX_BPS: String(input.launchTaxBps),
      SIM_LAUNCH_TAX_DURATION: String(input.launchTaxDurationSec),
      SIM_MAXBUY_WINDOW: String(input.maxBuyWindowSec),
      SIM_MAXBUY_BPS: String(input.maxBuyBps),
      SIM_HOLDERS_BPS: String(input.holdersBps),
      SIM_MARKETING_BPS: String(input.marketingBps),
      SIM_BURN_BPS: String(input.burnBps),
      SIM_QUOTE_SKIM_BPS: String(input.quoteSkimBps),
      SIM_PLATFORM_FEE_BPS: String(input.platformFeeBps),
      SIM_TRADERS: "3",
      SIM_KINDS: scenario.kinds.join(","),
      SIM_AMOUNTS: scenario.amounts.join(","),
      SIM_ACTORS: scenario.actors.join(","),
      FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
    });

    const timeout = s.warmedUp ? RUN_TIMEOUT_WARM_MS : RUN_TIMEOUT_COLD_MS;
    const { code, out, timedOut } = await execForge(env, fork.port, timeout);
    const report = extractReport(out);

    if (!report) {
      // A fork that can no longer serve the state this config needs is the one failure
      // worth retrying: a new config means a new token address, which means accounts the
      // fork has never cached and the upstream node may no longer serve.
      if (attempt <= 2 && isForkStateError(out)) {
        if (fork.owned) {
          await killFork();
        } else {
          // Never kill a node we did not start. Step around it instead - the next
          // ensureFork() will spawn our own on the next free port.
          s.badPorts.add(fork.port);
          s.fork = null;
        }
        continue;
      }
      throw Object.assign(new Error(failureReason(out, timedOut)), { status: timedOut ? 504 : 400 });
    }

    s.warmedUp = true;
    const run: SimRun = {
      report,
      input,
      meta: {
        executed: true,
        cached: false,
        ranAt: Date.now(),
        durationMs: Date.now() - started,
        forkHost: hostOf(FORK_RPC),
        anvilPort: fork.port,
        scriptPath: `contracts/${SCRIPT_REL}`,
        engineFingerprint: fingerprint,
        plan: scenario.plan,
        scenarioCloseQuoteWei: scenario.closeWei,
      },
    };

    // `ok:false` means an assertion failed. That is still a real result and the most
    // important one there is, so it is cached like any other and rendered loudly.
    if (code !== 0 && report.ok) {
      // Report says fine, process says not. Trust neither silently.
      report.ok = false;
      report.assertions = [
        ...report.assertions,
        { name: "engine_exit_status", passed: false, detail: `forge exited ${code} while the report claimed success` },
      ];
    }

    s.cache.set(key, { at: Date.now(), run });
    if (s.cache.size > CACHE_MAX) {
      const oldest = [...s.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) s.cache.delete(oldest[0]);
    }
    return run;
  }
}

// ===========================================================================================
//                     THE BONDING CURVE, AND WHAT HAPPENS WHEN IT GRADUATES
//
// Everything above drives `Simulate.s.sol`, which launches a token straight into a pair. That
// is one of the two mechanics this launchpad offers and it is NOT the one most creators pick.
// The other is a bonding curve that fills to a target and then migrates into PancakeSwap, and
// until now the simulator had no coverage of it at all: no curve, no graduation, no locked LP,
// no post-migration trade, no surplus.
//
// This half drives `SimulateCurve.s.sol`. It shares the fork, the queue, the cache and the
// fingerprint above, and it shares THE ONE RULE at the top of this file without exception:
// nothing here computes a tax, a price, a rate or a share. It lays out a timeline, hands the
// seconds to a forge script, and parses the balance deltas that come back.
// ===========================================================================================

export interface CurveStepIn {
  /** "buy" spends `size` base. "sell" gives back `size` percent of that actor's bag.
   *  "wait" lets `size` seconds pass, which is the only way the premium's timer moves. */
  kind: "buy" | "sell" | "wait";
  /** buy: base units. sell: percent of balance. wait: seconds. Always a decimal STRING for
   *  buys, because a float would change the wei amount and therefore every number downstream. */
  size: string;
  /** Which of the three traders acts. Ignored by "wait". */
  actor: number;
}

export interface CurveInput {
  category: 0 | 1;
  taxBps: number;
  launchTaxBps: number;
  launchTaxDurationSec: number;
  holdersBps: number;
  marketingBps: number;
  tradeFeeBps: number;
  lpMode: 0 | 1;
  lockDurationDays: number;
  /** Base parked in the pair by an incumbent before the launch gets there. 0 = nobody parks. */
  parkQuote: string;
  /** Seconds to wait before the buy that finishes the raise. Set past the premium window and
   *  the run shows what a graduation sniper pays once the clock has already run out. */
  gradAfterSec: number;
  /** Base sent through PancakeSwap's OWN router immediately after the pair opens. */
  postBuy: string;
  /** Percent of that buyer's bag sold straight back through the same router. */
  postSellPct: number;
  steps: CurveStepIn[];
}

export const CURVE_LIMITS = {
  buySize: { min: 0.000001, max: 50 },
  parkQuote: { min: 0, max: 100 },
  postBuy: { min: 0, max: 50 },
  waitSec: { min: 0, max: 7 * 86400 },
  gradAfterSec: { min: 0, max: 7 * 86400 },
  sellPct: { min: 1, max: 100 },
  steps: { min: 1, max: 12 },
  launchTaxDurationSec: { min: 0, max: 7 * 86400 },
  lockDurationDays: { min: 90, max: 3650 },
  bps: { min: 0, max: 10000 },
} as const;

/**
 * The default scenario.
 *
 * Chosen so a first-time visitor sees the whole mechanic in one run: two buys at the premium's
 * ceiling, a wait that steps the timer down, a buy at the lower rate, a partial sell back into
 * the curve, a wait that takes the timer past its end, and a last buy at the steady-state rate.
 * The buy that finishes the raise is added by the engine, not listed here, because it has to be
 * over-sized on purpose (see `_graduate` in the script).
 *
 * `gradAfterSec` is 0 because the last wait has already carried the run past the default
 * one-hour premium window, which is the configuration where the graduation result is most
 * surprising and most worth seeing.
 */
export const DEFAULT_CURVE_INPUT: CurveInput = {
  category: 1,
  taxBps: 600,
  launchTaxBps: 3000,
  launchTaxDurationSec: 3600,
  holdersBps: 3000,
  marketingBps: 2000,
  tradeFeeBps: 100,
  lpMode: 0,
  lockDurationDays: 90,
  parkQuote: "1",
  gradAfterSec: 0,
  postBuy: "0.25",
  postSellPct: 100,
  steps: [
    { kind: "buy", size: "0.05", actor: 0 },
    { kind: "buy", size: "0.25", actor: 1 },
    { kind: "wait", size: "1200", actor: 0 },
    { kind: "buy", size: "0.5", actor: 2 },
    { kind: "sell", size: "40", actor: 0 },
    { kind: "wait", size: "3000", actor: 0 },
    { kind: "buy", size: "0.4", actor: 1 },
  ],
};

function normalizeCurve(raw: any): CurveInput {
  const d = DEFAULT_CURVE_INPUT;
  const rawSteps: any[] = Array.isArray(raw?.steps) && raw.steps.length ? raw.steps : d.steps;
  if (rawSteps.length > CURVE_LIMITS.steps.max) throw bad(`at most ${CURVE_LIMITS.steps.max} timeline steps`);
  const steps: CurveStepIn[] = rawSteps.map((s: any, i: number) => {
    const kind: CurveStepIn["kind"] = s?.kind === "sell" ? "sell" : s?.kind === "wait" ? "wait" : "buy";
    const n = Number(s?.size);
    if (!Number.isFinite(n)) throw bad(`step ${i + 1}: "${s?.size}" is not a number`);
    if (kind === "buy" && (n < CURVE_LIMITS.buySize.min || n > CURVE_LIMITS.buySize.max)) {
      throw bad(`step ${i + 1}: a buy must be between ${CURVE_LIMITS.buySize.min} and ${CURVE_LIMITS.buySize.max}`);
    }
    if (kind === "sell" && (n < CURVE_LIMITS.sellPct.min || n > CURVE_LIMITS.sellPct.max)) {
      throw bad(`step ${i + 1}: a sell must be between ${CURVE_LIMITS.sellPct.min}% and ${CURVE_LIMITS.sellPct.max}%`);
    }
    if (kind === "wait" && (n < 0 || n > CURVE_LIMITS.waitSec.max)) throw bad(`step ${i + 1}: a wait must be under 7 days`);
    return { kind, size: String(s.size), actor: clampInt(s?.actor, 0, 2, 0) };
  });
  const park = Number(raw?.parkQuote ?? d.parkQuote);
  if (!Number.isFinite(park) || park < CURVE_LIMITS.parkQuote.min || park > CURVE_LIMITS.parkQuote.max) {
    throw bad(`the parked position must be between ${CURVE_LIMITS.parkQuote.min} and ${CURVE_LIMITS.parkQuote.max}`);
  }
  const postBuy = Number(raw?.postBuy ?? d.postBuy);
  if (!Number.isFinite(postBuy) || postBuy < CURVE_LIMITS.postBuy.min || postBuy > CURVE_LIMITS.postBuy.max) {
    throw bad(`the post-graduation buy must be between ${CURVE_LIMITS.postBuy.min} and ${CURVE_LIMITS.postBuy.max}`);
  }
  return {
    category: raw?.category === 0 ? 0 : 1,
    taxBps: clampInt(raw?.taxBps, 0, 10000, d.taxBps),
    launchTaxBps: clampInt(raw?.launchTaxBps, 0, 10000, d.launchTaxBps),
    launchTaxDurationSec: clampInt(raw?.launchTaxDurationSec, 0, CURVE_LIMITS.launchTaxDurationSec.max, d.launchTaxDurationSec),
    holdersBps: clampInt(raw?.holdersBps, 0, 10000, d.holdersBps),
    marketingBps: clampInt(raw?.marketingBps, 0, 10000, d.marketingBps),
    tradeFeeBps: clampInt(raw?.tradeFeeBps, 0, 1000, d.tradeFeeBps),
    lpMode: raw?.lpMode === 1 ? 1 : 0,
    lockDurationDays: clampInt(raw?.lockDurationDays, CURVE_LIMITS.lockDurationDays.min, CURVE_LIMITS.lockDurationDays.max, 90),
    parkQuote: String(raw?.parkQuote ?? d.parkQuote),
    gradAfterSec: clampInt(raw?.gradAfterSec, 0, CURVE_LIMITS.gradAfterSec.max, 0),
    postBuy: String(raw?.postBuy ?? d.postBuy),
    postSellPct: clampInt(raw?.postSellPct, 0, 100, d.postSellPct),
    steps,
  };
}

// ── the report, as SimulateCurve.s.sol emits it ────────────────────────────────────────────
// Wei fields are decimal STRINGS. Bps, gas, seconds and counts are numbers. Nothing is widened.

export interface CurveStepRec {
  index: number;
  kind: "buy" | "sell" | "wait" | "gradBuy";
  atSec: number;
  actor: number;
  who: string;
  ok: boolean;
  failure: string;
  gas: number;
  /** What the PAD charged, recovered from balance deltas (or from a reverted probe on a wait). */
  padRateBps: number;
  padRateFromTrade: boolean;
  /** The same rate re-measured after a large buy at the same timestamp, under a reverted
   *  snapshot. Equal to `padRateBps` means the bonding premium has no volume axis. */
  padRateAfterVolumeBps: number;
  padVolumeProbed: boolean;
  platformFeeBps: number;
  /** The TOKEN's own schedule, which is waiting rather than charging until `tokenLevyLive`. */
  tokenRateBps: number;
  tokenTimeAxisBps: number;
  tokenVolumeAxisBps: number;
  tokenAxesKnown: boolean;
  tokenLevyLive: boolean;
  boughtVolumeWei: string;
  baseInWei: string;
  platformFeeWei: string;
  surplusInStepWei: string;
  refundWei: string;
  grossTokenWei: string;
  tokensInWei: string;
  grossBaseWei: string;
  taxWei: string;
  toTraderTokenWei: string;
  toTraderBaseWei: string;
  realBaseBeforeWei: string;
  realBaseAfterWei: string;
  virtualBaseAfterWei: string;
  virtualTokenAfterWei: string;
  priceBeforeWad: string;
  priceAfterWad: string;
  execPriceWad: string;
  progressBps: number;
  graduatedHere: boolean;
}

export interface CurvePostRec {
  index: number;
  kind: "buy" | "sell";
  venue: string;
  atSec: number;
  who: string;
  ok: boolean;
  failure: string;
  gas: number;
  rateBps: number;
  quotedRateBps: number;
  timeAxisBps: number;
  volumeAxisBps: number;
  axesKnown: boolean;
  boughtVolumeBeforeWei: string;
  boughtVolumeAfterWei: string;
  quoteInWei: string;
  quoteOutWei: string;
  grossTokenWei: string;
  toTraderWei: string;
  toVaultWei: string;
  toPairWei: string;
  reserveTokenBeforeWei: string;
  reserveQuoteBeforeWei: string;
  reserveTokenAfterWei: string;
  reserveQuoteAfterWei: string;
  spotBeforeWad: string;
  spotAfterWad: string;
  execPriceWad: string;
}

export interface CurveGradRec {
  happened: boolean;
  deferred: boolean;
  atSec: number;
  gas: number;
  raiseWei: string;
  lpMintedWei: string;
  lpHeldBy: string;
  lpHeldByLabel: string;
  unlockTime: string;
  lockSecured: boolean;
  lpTotalSupplyWei: string;
  lockedLpBps: number;
  parkerLpWei: string;
  openReserveTokenWei: string;
  openReserveQuoteWei: string;
  openPriceWad: string;
  gradSqrt: string;
  pairSqrtAfter: string;
  surplusQuoteWei: string;
  surplusTokenBurnedWei: string;
  surplusTo: string;
  raiseNotInPoolWei: string;
  curveLastPriceWad: string;
  openVsCurveLastBps: number;
}

export interface CurveReport {
  version: number;
  chainId: number;
  blockNumber: string;
  timestamp: string;
  ok: boolean;
  venue: { v2Factory: string; v2Router: string; v3Factory: string; base: string; baseSymbol: string; baseDecimals: number };
  config: Record<string, string | number>;
  deploy: { name: string; address: string; gas: number; codeSize: number }[];
  launch: Record<string, string | number | boolean>;
  curve: CurveStepRec[];
  graduation: CurveGradRec;
  post: CurvePostRec[];
  dividends: {
    distributeGas: number;
    rewardAsset: string;
    taxTokenToHolders: boolean;
    tokenToCreatorWei: string;
    tokenToMarketingWei: string;
    tokenToHoldersWei: string;
    quoteToHoldersWei: string;
    holders: { holder: string; sharesWei: string; claimableWei: string; claimedWei: string; claimableQuoteWei: string; claimedQuoteWei: string }[];
  } | null;
  assertions: { name: string; passed: boolean; detail: string }[];
  notes: string[];
}

export interface CurveRun {
  report: CurveReport;
  meta: SimMeta;
  input: CurveInput;
}

/** The engine's step kinds, which are positional and must not drift from the constants at the
 *  top of SimulateCurve.s.sol. */
const CK_BUY = 0;
const CK_SELL = 1;
const CK_WAIT = 2;

/**
 * Lay out the timeline as three parallel arrays.
 *
 * The ONLY arithmetic is decimal-string to wei and a running sum of the waits, and both are
 * bookkeeping of our own input. In particular nothing here decides what a step will cost, what
 * rate it will pay or whether it will graduate: the engine finds all of that out by executing.
 */
function buildCurveScenario(inp: CurveInput, decimals: number) {
  const kinds: number[] = [];
  const amounts: string[] = [];
  const actors: number[] = [];
  /** Seconds since launch for each recorded step, known because we chose every wait. Used only
   *  to label the timeline; the engine reports its own `atSec` and the UI reads THAT. */
  const atSec: number[] = [];
  let t = 0;
  for (const s of inp.steps) {
    const n = Number(s.size);
    if (s.kind === "wait") {
      t += Math.trunc(n);
      kinds.push(CK_WAIT);
      amounts.push(String(Math.trunc(n)));
    } else if (s.kind === "sell") {
      kinds.push(CK_SELL);
      amounts.push(String(Math.round(n * 100))); // percent -> bps of balance
    } else {
      kinds.push(CK_BUY);
      amounts.push(String(unitsToWei(s.size, decimals)));
    }
    actors.push(s.actor);
    atSec.push(t);
  }
  return { kinds, amounts, actors, atSec };
}

export async function curveStatus(): Promise<{ limits: typeof CURVE_LIMITS; defaults: CurveInput }> {
  return { limits: CURVE_LIMITS, defaults: DEFAULT_CURVE_INPUT };
}

export async function runCurveSimulation(raw: any): Promise<CurveRun> {
  const reason = missingReason();
  if (reason) throw Object.assign(new Error(reason), { status: 503 });
  if (!existsSync(path.join(CONTRACTS_DIR, CURVE_SCRIPT_REL))) {
    throw Object.assign(new Error(`${CURVE_SCRIPT_REL} was not found under ${CONTRACTS_DIR}.`), { status: 503 });
  }

  const input = normalizeCurve(raw);
  const fingerprint = engineFingerprint();
  const key = crypto.createHash("sha256").update(JSON.stringify({ curve: input, fingerprint, FORK_RPC })).digest("hex");

  const s = state();
  const hit = s.cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { ...(hit.run as unknown as CurveRun), meta: { ...hit.run.meta, cached: true } };
  }
  if (s.queued >= MAX_QUEUED) {
    throw Object.assign(new Error("the simulator is busy - one run at a time, try again in a few seconds"), { status: 429 });
  }
  s.queued++;
  const mine = s.tail.then(
    () => executeCurve(input, key, fingerprint),
    () => executeCurve(input, key, fingerprint),
  );
  s.tail = mine.catch(() => {});
  try {
    return await mine;
  } finally {
    s.queued--;
  }
}

async function executeCurve(input: CurveInput, key: string, fingerprint: string): Promise<CurveRun> {
  const s = state();
  const started = Date.now();

  let attempt = 0;
  for (;;) {
    attempt++;
    const fork = await ensureFork();
    // The base on this chain is WBNB, 18 decimals. The engine reports the real decimals back
    // and the UI formats from THAT; this only sizes the inputs.
    const scenario = buildCurveScenario(input, 18);
    const env = scrubbedEnv({
      SIM_CATEGORY: String(input.category),
      SIM_LP_MODE: String(input.lpMode),
      SIM_LOCK_DURATION: String(input.lockDurationDays * 86400),
      SIM_TRADE_FEE_BPS: String(input.tradeFeeBps),
      SIM_TAX_BPS: String(input.taxBps),
      SIM_LAUNCH_TAX_BPS: String(input.launchTaxBps),
      SIM_LAUNCH_TAX_DURATION: String(input.launchTaxDurationSec),
      SIM_HOLDERS_BPS: String(input.holdersBps),
      SIM_MARKETING_BPS: String(input.marketingBps),
      SIM_PARK_QUOTE: String(unitsToWei(input.parkQuote, 18)),
      SIM_GRAD_AFTER: String(input.gradAfterSec),
      SIM_POST_BUY: String(unitsToWei(input.postBuy, 18)),
      SIM_POST_SELL_BPS: String(input.postSellPct * 100),
      SIM_TRADERS: "3",
      SIM_KINDS: scenario.kinds.join(","),
      SIM_AMOUNTS: scenario.amounts.join(","),
      SIM_ACTORS: scenario.actors.join(","),
      FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
    });

    const timeout = s.warmedUp ? RUN_TIMEOUT_WARM_MS : RUN_TIMEOUT_COLD_MS;
    const { code, out, timedOut } = await execForge(env, fork.port, timeout, CURVE_SCRIPT_REL);
    const report = extractJson<CurveReport>(out, "CURVESIM_JSON");

    if (!report) {
      if (attempt <= 2 && isForkStateError(out)) {
        if (fork.owned) {
          await killFork();
        } else {
          s.badPorts.add(fork.port);
          s.fork = null;
        }
        continue;
      }
      throw Object.assign(new Error(failureReason(out, timedOut)), { status: timedOut ? 504 : 400 });
    }

    s.warmedUp = true;
    const run: CurveRun = {
      report,
      input,
      meta: {
        executed: true,
        cached: false,
        ranAt: Date.now(),
        durationMs: Date.now() - started,
        forkHost: hostOf(FORK_RPC),
        anvilPort: fork.port,
        scriptPath: `contracts/${CURVE_SCRIPT_REL}`,
        engineFingerprint: fingerprint,
        plan: [],
        scenarioCloseQuoteWei: "0",
      },
    };

    if (code !== 0 && report.ok) {
      report.ok = false;
      report.assertions = [
        ...report.assertions,
        { name: "engine_exit_status", passed: false, detail: `forge exited ${code} while the report claimed success` },
      ];
    }

    s.cache.set(key, { at: Date.now(), run: run as unknown as SimRun });
    if (s.cache.size > CACHE_MAX) {
      const oldest = [...s.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) s.cache.delete(oldest[0]);
    }
    return run;
  }
}
