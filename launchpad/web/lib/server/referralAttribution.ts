import "server-only";
import { getAddress, parseAbiItem, type Address } from "viem";
import { arcHistory } from "./arcHistory";
import { clientsFor } from "./client";
import { kvLoad, kvSave } from "./kv";
import { isRateLimitError, logGate, rateLimitBackoffMs } from "./logSweep";
import { APP_FEE_TAKEN_ABI, HOOK_FEE_TAKEN_ABI, decodeAppFeeTaken, decodeHookFeeTaken, pairTrader, platformFeeInUsdc } from "@/lib/referralTrade";
import { recordFeeShare } from "./referrals";
import { PAD_FEE_ROUTER_ABI } from "@/lib/feeRouter";
import { isFeeOwner } from "@/lib/platformFees";
import { padFeeRouterFor, arcLaunchersFor } from "@/lib/chains";

/**
 * TRADE + LAUNCH REFERRAL ATTRIBUTION READER (Arc). Scans the PadFeeRouter(s)' `AppFeeTaken(asset,
 * trader, amount)` events - the app fee taken atomically on every launchpad buy/sell - and credits
 * the trader's bound referrer 20% of that fee (lib/server/referrals.recordFeeShare). It also scans
 * the launcher's `ArcLaunched` so a LAUNCH's opening-buy fee (whose trader is the launcher contract)
 * is re-attributed to the token's creator - launching earns the creator's referrer just like a buy.
 * No panel is touched: the credit is derived entirely from the chain's own events.
 *
 * It reuses the trade store's doctrine for Arc's rate-limited log RPC: windowed getLogs through the
 * chain's shared `logGate` (one paced slot, 250 ms apart), a KV checkpoint so a restart resumes
 * where it left off, and ONE sweep at a time process-wide. A refused window is retried, never
 * skipped - a skipped window would silently drop a referrer's credit forever.
 *
 * SAFETY: only a router whose on-chain `feeRecipient()` IS the platform owner is scanned (a fee
 * that did not go to the platform is not the platform's to share), and only an asset in the chain's
 * quote table is credited (an unknown unit is not guessed). Both known Arc routers were verified to
 * pay the owner 0xa627…4444 (2026-10-22).
 */

const CHAIN = "arc-mainnet";
// v2 (2026-10-25): re-scan from the dyn-fee launcher's deploy block, so the trades and launches the
// missing routers / launch topic dropped are credited now. Every credit is deduped per fee event
// (recordFeeShare: SET NX + seenFees), so re-reading already-credited windows credits nothing twice.
const CKPT_KEY = `referrals:feescan:v2:${CHAIN}`;
const RESCAN_FROM = 27_347_424n;

// The two live Arc PadFeeRouters (owner decision 2026-10-17): the dyn-fee launcher's and the first
// v4's. The configured padFeeRouter (env NEXT_PUBLIC_PAD_FEE_ROUTER_ARC_MAINNET), if any, is added
// and de-duplicated. Each is accepted only after its feeRecipient is confirmed to be the owner.
const KNOWN_ROUTERS = [
  "0x1846B10291c0FC833f804b720336bd712b5D9bea",
  "0xc832cD4a4CD6D5f3e117fb9816Dc14973aD602FB",
  "0x2F6653b0FC7174a0c934631680D3ec4f6748E55D", // anti-snipe launcher (AS) venue's router
  "0x3eC3D0b5d30611F8BDB918c4c15A9F978C8360e1", // 90-day claim-window launcher (ASX) venue's router
];

// The Arc v4 launcher emits ArcLaunched(token, creator, …) and, when a launch includes an opening
// buy, calls the venue's PadFeeRouter itself - so that buy's AppFeeTaken carries trader = the
// LAUNCHER contract, not the creator. We scan ArcLaunched in the same window and re-attribute any
// launcher-as-trader fee to the token's creator, so LAUNCHING earns the creator's referrer exactly
// as a normal buy earns the buyer's. (Both events are in the one launch tx, so the same window.)
// ArcLaunched topic0 of the dyn-fee launcher, and of the anti-snipe launcher (its event carries
// strings, so a different signature/topic). creator = topics[2] in both.
const ARC_LAUNCHED_TOPICS = new Set([
  "0x29878b0cd1eca7f8725ee6a4d31fff9424535560d6c6c74fac64b3fd7fc24a29", // dyn-fee launcher 0x99c0 (ArcV4LauncherDyn) - was missing (audit 2026-10-25)
  "0x614b62fd09611ff6fb616e98d6e890f3880dd9c34a75eff652ba8d0e1dfcf5d3", // the first v4 launcher
  "0x2398784bc824513b9e503a9064bf158051813710913e402a6ffc7a739d767adf",
]);
const KNOWN_LAUNCHERS = [
  "0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34", // dyn-fee launcher (env adds any override)
  "0x39A8F2ca509596e60C10bE200c98a87E4484A52e", // anti-snipe launcher ArcV4LauncherAS (env NEXT_PUBLIC_ARC_AS_LAUNCHER_MAINNET adds any override)
  "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40", // 90-day claim-window AS launcher (2026-10-24)
];

/** A receipt, from the fast node or - when it answers null for an old tx (it prunes) - the full-history one. */
async function receiptOf(tx: string) {
  const h = tx as `0x${string}`;
  try { const r = await clientsFor(CHAIN).publicClient.getTransactionReceipt({ hash: h }); if (r) return r; } catch { /* fall through */ }
  return arcHistory().getTransactionReceipt({ hash: h });
}

const SLICE_WINDOWS = 40; // windows advanced per kick, then the checkpoint is persisted
const WINDOW_RETRIES_RL = 6;
const WINDOW_RETRIES_OTHER = 2;

type Checkpoint = { next: string; start: string };

let working = false;
let acceptedRouters: Address[] | null = null; // cached, owner-verified
let launcherSet: Set<string> | null = null;   // cached, lowercased

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** The Arc v4 launchers whose opening-buy fees belong to the token's creator: the known dyn-fee
 *  launcher plus the configured one. Lowercased for membership tests. */
function launcherAddrs(): Address[] {
  if (!launcherSet) {
    const s = new Set<string>(KNOWN_LAUNCHERS.filter((a) => ADDR.test(a)).map((a) => a.toLowerCase()));
    try { for (const l of arcLaunchersFor(clientsFor(CHAIN).cfg)) if (ADDR.test(l)) s.add(l.toLowerCase()); } catch { /* none configured */ }
    launcherSet = s;
  }
  return [...launcherSet].map((a) => getAddress(a));
}

/** The owner-paying routers to scan, verified once per process. A router whose feeRecipient is not
 *  the platform owner (or which does not answer) is dropped. */
async function resolveRouters(): Promise<Address[]> {
  if (acceptedRouters) return acceptedRouters;
  const c = clientsFor(CHAIN);
  const raw = new Set<string>();
  for (const a of KNOWN_ROUTERS) if (ADDR.test(a)) raw.add(a.toLowerCase());
  try {
    const cfgRouter = padFeeRouterFor(c.cfg);
    if (ADDR.test(cfgRouter)) raw.add(cfgRouter.toLowerCase());
  } catch { /* no configured router */ }
  const ok: Address[] = [];
  for (const a of raw) {
    try {
      const rec = (await c.publicClient.readContract({
        address: getAddress(a),
        abi: PAD_FEE_ROUTER_ABI,
        functionName: "feeRecipient",
      })) as string;
      if (isFeeOwner(rec)) ok.push(getAddress(a));
    } catch { /* unreadable / not a PadFeeRouter - drop it */ }
  }
  if (ok.length) acceptedRouters = ok; // cache only a confirmed set; retry next time otherwise
  return ok;
}

/** Credit every AppFeeTaken in a window's logs, re-attributing a launch's opening-buy fee (trader =
 *  the launcher) to the token's creator. Returns how many were newly credited. */
async function creditLogs(logs: readonly { data: `0x${string}`; topics: string[]; transactionHash?: `0x${string}` | null; logIndex?: number | null }[], quotes: { address: string; symbol: string; decimals: number }[]): Promise<number> {
  const launchers = new Set(launcherAddrs().map((a) => a.toLowerCase()));
  const c = clientsFor(CHAIN);
  // A launch's opening-buy fee carries trader = the launcher. Resolve that tx's creator from its
  // receipt (the ArcLaunched log). Cached per tx; receipt reads aren't on the gated log slot.
  const creatorCache = new Map<string, Address | null>();
  const creatorFor = async (txHash: string): Promise<Address | null> => {
    const k = txHash.toLowerCase();
    if (creatorCache.has(k)) return creatorCache.get(k) ?? null;
    let creator: Address | null = null;
    try {
      const rc = await receiptOf(txHash);
      const ll = rc.logs.find((l) => ARC_LAUNCHED_TOPICS.has((l.topics?.[0] ?? "").toLowerCase()) && typeof l.topics?.[2] === "string");
      if (ll?.topics?.[2]) creator = getAddress("0x" + ll.topics[2].slice(-40));
    } catch { /* unreadable receipt - skip */ }
    creatorCache.set(k, creator);
    return creator;
  };
  let credited = 0;
  for (const log of logs) {
    const dec = decodeAppFeeTaken(log as { data: `0x${string}`; topics: string[] });
    if (!dec) continue;
    const q = quotes.find((x) => x.address.toLowerCase() === dec.asset);
    if (!q) continue; // an asset we cannot scale is not credited (untested is not clean)
    const txHash = String(log.transactionHash ?? "");
    const logIndex = Number(log.logIndex ?? -1);
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash) || logIndex < 0) continue;
    let trader = dec.trader as Address;
    if (launchers.has(trader.toLowerCase())) {
      const creator = await creatorFor(txHash);
      if (!creator) continue; // couldn't resolve the creator - don't mis-credit the launcher
      trader = creator;
    }
    const r = await recordFeeShare({ trader, txHash, logIndex, amount: dec.amount, symbol: q.symbol, decimals: q.decimals });
    if (r.ok) credited += 1;
  }
  return credited;
}

/** Read one window with the same retry-not-skip policy as the trade store. Just the routers'
 *  AppFeeTaken - a launch's creator is resolved per-tx from its receipt in creditLogs (ArcLaunched
 *  over a window carries large string data that Arc's RPC refuses). */
async function readWindow(from: bigint, to: bigint, routers: Address[]) {
  const c = clientsFor(CHAIN);
  const gate = logGate(c.cfg);
  for (let attempt = 0; ; attempt++) {
    try {
      return await gate(() => c.logClient.getLogs({ address: routers, events: APP_FEE_TAKEN_ABI, fromBlock: from, toBlock: to }));
    } catch (e) {
      if (attempt >= (isRateLimitError(e) ? WINDOW_RETRIES_RL : WINDOW_RETRIES_OTHER)) throw e;
      await new Promise((r) => setTimeout(r, rateLimitBackoffMs(attempt)));
    }
  }
}

// The Arc dyn-fee hooks whose FeeTaken (the platform's fee on a trade) is shared with referrers:
// ArcDynFeeHook (launcher 0x99c0…) and ArcDynFeeHookAS (launcher 0x39A8…). Both pools sit on this
// PoolManager, whose Swap log prices a fee taken in the launch token.
const KNOWN_HOOKS: Address[] = [
  getAddress("0x043eFE7c1f5F20e87f7b01ba6068029a018e6044"),
  getAddress("0x8b752B43cD08Be78757CF90589e7A91C7b582044"),
  getAddress("0x31091B325fC8675A03bB8B4e3302f93005792044"), // hook of the 90-day launcher 0x9D8d…
];
const POOL_MANAGER = getAddress("0x8366a39CC670B4001A1121B8F6A443A643e40951");
const V4_SWAP = parseAbiItem("event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)");

async function gatedLogs<T>(fn: () => Promise<T>): Promise<T> {
  const gate = logGate(clientsFor(CHAIN).cfg);
  for (let attempt = 0; ; attempt++) {
    try {
      return await gate(fn);
    } catch (e) {
      if (attempt >= (isRateLimitError(e) ? WINDOW_RETRIES_RL : WINDOW_RETRIES_OTHER)) throw e;
      await new Promise((r) => setTimeout(r, rateLimitBackoffMs(attempt)));
    }
  }
}

/** Credit the referrer 20% of the PLATFORM fee each referee trade paid the hook (on top of the app
 *  fee creditLogs already handled). The trader comes from the same tx's AppFeeTaken (a launch's
 *  launcher-trader is re-attributed to the creator, as there); a token-paid fee is priced at that
 *  swap's own USDC/token deltas. Only runs for windows that already hold router fee logs. */
async function creditPlatformFees(
  from: bigint,
  to: bigint,
  appLogs: readonly { data: `0x${string}`; topics: string[]; transactionHash?: `0x${string}` | null; logIndex?: number | null }[],
  quotes: { address: string; symbol: string; decimals: number }[],
): Promise<number> {
  const usdc = quotes.find((q) => q.address.toLowerCase() === "0x3600000000000000000000000000000000000000");
  if (!usdc) return 0;
  const c = clientsFor(CHAIN);
  const byTx = new Map<string, { logIndex: number; trader: string }[]>();
  for (const l of appLogs) {
    const d = decodeAppFeeTaken(l as { data: `0x${string}`; topics: string[] });
    const tx = String(l.transactionHash ?? "").toLowerCase();
    if (!d || !tx) continue;
    (byTx.get(tx) ?? byTx.set(tx, []).get(tx)!).push({ logIndex: Number(l.logIndex ?? -1), trader: d.trader });
  }
  if (!byTx.size) return 0;
  const hookLogs = await gatedLogs(() => c.logClient.getLogs({ address: KNOWN_HOOKS, events: HOOK_FEE_TAKEN_ABI, fromBlock: from, toBlock: to }));
  const fees = hookLogs
    .map((l) => ({ l, d: decodeHookFeeTaken(l as never), tx: String(l.transactionHash ?? "").toLowerCase(), idx: Number(l.logIndex ?? -1) }))
    .filter((x) => x.d && byTx.has(x.tx) && x.idx >= 0 && x.d.toPlatform > 0n);
  if (!fees.length) return 0;
  // Price token-paid fees from the pool's own Swap in the same tx.
  const ids = [...new Set(fees.filter((f) => f.d!.currency === f.d!.token).map((f) => f.d!.poolId as `0x${string}`))];
  const abs = (v: bigint) => (v < 0n ? -v : v);
  const swaps = new Map<string, { idx: number; a0: bigint; a1: bigint }[]>();
  if (ids.length) {
    const sl = await gatedLogs(() => c.logClient.getLogs({ address: POOL_MANAGER, event: V4_SWAP, args: { id: ids }, fromBlock: from, toBlock: to }));
    for (const s of sl) {
      const k = `${String(s.transactionHash).toLowerCase()}:${String(s.args.id).toLowerCase()}`;
      (swaps.get(k) ?? swaps.set(k, []).get(k)!).push({ idx: Number(s.logIndex ?? -1), a0: abs(s.args.amount0 ?? 0n), a1: abs(s.args.amount1 ?? 0n) });
    }
  }
  const launchers = new Set(launcherAddrs().map((a) => a.toLowerCase()));
  let credited = 0;
  for (const f of fees) {
    const d = f.d!;
    let swap: { usdcAbs: bigint; tokenAbs: bigint } | null = null;
    if (d.currency === d.token) {
      // Nearest Swap of this pool in this tx; currency0 is the lower address (USDC 0x3600… vs token).
      const s = [...(swaps.get(`${f.tx}:${d.poolId}`) ?? [])].sort((x, y) => Math.abs(x.idx - f.idx) - Math.abs(y.idx - f.idx))[0];
      if (s) {
        const usdcIs0 = usdc.address.toLowerCase() < d.token;
        swap = usdcIs0 ? { usdcAbs: s.a0, tokenAbs: s.a1 } : { usdcAbs: s.a1, tokenAbs: s.a0 };
      }
    }
    const amount = platformFeeInUsdc(d, swap);
    if (amount <= 0n) continue;
    let trader = pairTrader(f.idx, byTx.get(f.tx)!);
    if (!trader) continue;
    if (launchers.has(trader)) {
      try {
        const rc = await receiptOf(f.tx);
        const ll = rc.logs.find((l) => ARC_LAUNCHED_TOPICS.has((l.topics?.[0] ?? "").toLowerCase()) && typeof l.topics?.[2] === "string");
        trader = ll?.topics?.[2] ? getAddress("0x" + ll.topics[2].slice(-40)) : null;
      } catch { trader = null; }
      if (!trader) continue;
    }
    // Dedup key = the FeeTaken log itself (distinct from the AppFeeTaken log creditLogs used).
    const r = await recordFeeShare({ trader, txHash: f.tx, logIndex: f.idx, amount, symbol: usdc.symbol, decimals: usdc.decimals, countTrade: false });
    if (r.ok) credited += 1;
  }
  return credited;
}

/**
 * Advance the scan by up to SLICE_WINDOWS windows, crediting as it goes, and persist the checkpoint.
 * Returns a small summary. Safe to call concurrently - a second caller returns {busy:true} while the
 * first holds the process-wide lock.
 */
export async function runArcAttribution(): Promise<{ ok: boolean; busy?: boolean; reason?: string; scanned?: number; credited?: number; next?: string; head?: string; complete?: boolean }> {
  if (working) return { ok: true, busy: true };
  working = true;
  try {
    const routers = await resolveRouters();
    if (!routers.length) return { ok: false, reason: "no owner-paying router" };
    const c = clientsFor(CHAIN);
    const head = await c.publicClient.getBlockNumber();
    // Resume from the checkpoint, else start at the oldest pad block (the fee routers are far
    // later, so the backfill clears the empty early history quickly in paced slices).
    const ck = await kvLoad<Checkpoint | null>(CKPT_KEY, null);
    const start = ck?.start && /^\d+$/.test(ck.start) ? BigInt(ck.start) : RESCAN_FROM;
    let next = ck?.next && /^\d+$/.test(ck.next) ? BigInt(ck.next) : start;
    if (next < start) next = start;
    const step = c.logStep > 0n ? c.logStep : 2_000n;
    let scanned = 0;
    let credited = 0;
    let windows = 0;
    while (next <= head && windows < SLICE_WINDOWS) {
      const to = next + step > head ? head : next + step;
      const logs = await readWindow(next, to, routers);
      credited += await creditLogs(logs as never, c.quotes);
      if (logs.length) credited += await creditPlatformFees(next, to, logs as never, c.quotes);
      scanned += Number(to - next) + 1;
      next = to + 1n;
      windows += 1;
      // Persist after every window: a credit is already durable (its own CAS), and the checkpoint
      // must never run ahead of a window that has not actually been read.
      await kvSave(CKPT_KEY, { start: start.toString(), next: next.toString() }).catch(() => {});
    }
    const complete = next > head;
    return { ok: true, scanned, credited, next: next.toString(), head: head.toString(), complete };
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message ?? "scan failed" };
  } finally {
    working = false;
  }
}

/** Fire-and-forget: advance the scan without blocking the caller. Safe to call from high-traffic
 *  read paths (token views) - the `working` guard serialises runs and a 20s throttle keeps a busy
 *  site from scanning back-to-back, so buyer/deployer referrals stay current on normal traffic
 *  without any cron. */
let lastKick = 0;
export function kickArcAttribution(): void {
  if (working) return;
  const now = Date.now();
  if (now - lastKick < 20_000) return;
  lastKick = now;
  void runArcAttribution().catch(() => {});
}
