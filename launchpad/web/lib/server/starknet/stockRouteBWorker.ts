import "server-only";
// STARKPad stock route B, the two standing processes (web audit M9 "Ops specs"). Neither is started by the app:
//   the KEEPER   scripts/stock-route-b-keeper.mjs   -> runKeeper: the order loop (stockRouteBLoop) with no page open,
//                under the store lease "keeper:leader" (15 s, renewed every pass), a heartbeat row every pass, a kill
//                switch read every pass (store row, env flag, kill file), back-off when the loop fails, clean stop on
//                SIGTERM / SIGINT. It coexists with the web process through the store leases the sends already take.
//   the WATCHDOG scripts/stock-route-b-watchdog.mjs -> runWatchdog: watchPass (stockRouteBWatch.ts) once a minute.
// Env (names only; values are never printed): STOCK_ROUTE_B_KEEPER_KEY, MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET,
// MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET, STOCK_ROUTE_B_RH_RPC, STOCK_ROUTE_B_KEEPER_KILL (1 = stopped),
// STOCK_ROUTE_B_KILL_FILE (a path; the file existing = stopped), STOCK_ROUTE_B_PAUSER_KEY (watchdog only; absent =
// alarm only), STOCK_ROUTE_B_ALERT_URL (optional webhook, POST {text}).
import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, decodeAbiParameters, decodeFunctionData, fallback, getAbiItem, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { kvRead, kvSave } from "../kv";
import { snCall, snRpc } from "./rpc";
import { logRelayerStatus, rhClient } from "./stockRouteBRelay";
import { dropLease, takeLease, LEASE_OWNER } from "./stockRouteBLease";
import { deadManCheck, laneReader, liveKilled, referenceReady, routeBRole, readBeat, readHold, setHold, setKill, writeBeat, WATCH_BEAT_KEY, type KeeperBeat, type WatchBeat } from "./stockRouteBGuard";
import { loadRouteBOrder, pendingRouteBOrders, setRouteBHalt, stockRouteBConfig, stockRouteBEnabled, stockRouteBLoop } from "./stockRouteB";
import { boundedWatchIo, emptyWatchState, watchPass, VENUE_IDS, WATCH_EVERY_MS, type Alarm, type ConfigSnapshot, type RescueEvent, type SnRescue, type WatchIo, type WatchOrder, type WatchState, type WatchTicker } from "./stockRouteBWatch";
import { STARKNET_WARP } from "../../multichain/starknet";
import { decodeMessage, messageId } from "../../multichain/starknetRelay";
import { STRK } from "../../starknet/constants";
import { hexFelt } from "../../starknet/encode";
import { FINAL_STATES, RH_CHAIN_ID, RH_MAILBOX, SN_SELECTOR, USDG, snDispatchMessage, valueAtBox, type RouteBConfig } from "../../starknet/stockRouteB";
import { guardIsmAbi, mailboxAbi, routeAbi, rescueBodyParams } from "../../starknet/stockRouteBAbi";
import { instantKeeperTick, instantWatch } from "./stockMintFirstHooks";

// ───────────────────────────── the keeper ─────────────────────────────

export const LEADER_LEASE = "keeper:leader", LEADER_TTL_MS = 15_000, KEEPER_PASS_MS = 1_000;
export const BACKOFF_MIN_MS = 1_000, BACKOFF_MAX_MS = 60_000;
/** The wait before the loop is started again after its n-th failure in a row. */
export const backoffMs = (fails: number) => (fails <= 0 ? 0 : Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(fails - 1, 16)));

export interface KeeperDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The leader lease: take = take or renew (false = another live keeper holds it; a throw = the store can't say). */
  lease: { take(): Promise<boolean>; drop(): Promise<void> };
  /** The kill switch, read every pass: a reason = stopped. A throw counts as stopped (fail closed). */
  killed(): Promise<string | null>;
  /** The order loop; resolves when its signal aborts, rejects when it fails. */
  loop(signal: AbortSignal): Promise<void>;
  /** What the heartbeat reports besides the time (each null = unread). */
  stats(): Promise<Pick<KeeperBeat, "pending" | "ethWei" | "strkRaw" | "lanes" | "rhKeeper" | "snRelayer">>;
  beat(b: KeeperBeat): Promise<void>;
  /** Tells the sender (stockRouteB.ts `fire`) to send nothing while a reason is set. */
  setHalt(reason: string | null): void;
  log(line: string): void;
  owner: string;
  passMs?: number;
  /** The dead-man check on the WATCHDOG (stockRouteBGuard.ts deadManCheck): the keeper alarms when the watchdog's
   *  heartbeat is older than 3 minutes. Asked every WATCHDOG_CHECK_PASSES passes; absent = not checked (tests). */
  watchdog?(): Promise<unknown>;
  /** Once, when this keeper becomes the leader: logs the Starknet relayer's public status (address, deployed, STRK).
   *  Never awaited by the loop and never throws into it. */
  onLeader?(): void;
}
/** The keeper reads the watchdog's heartbeat every this many passes (30 s at 1 s passes). */
export const WATCHDOG_CHECK_PASSES = 30;
export type KeeperExit = "stopped" | "not_leader";

/** Run the keeper until `signal` aborts. Exits at once with "not_leader" when another keeper holds the lease at start
 *  (a second instance never runs). After that, losing the lease or a set kill switch stops the loop (not the process):
 *  it starts again when the lease is back and the switch is off. */
export async function runKeeper(d: KeeperDeps, signal: AbortSignal): Promise<KeeperExit> {
  const passMs = d.passMs ?? KEEPER_PASS_MS;
  let inner: AbortController | null = null, running: Promise<void> | null = null;
  let fails = 0, restartAt = 0, startedAt = 0, pass = 0, lastMs: number | null = null;
  let stats: Awaited<ReturnType<KeeperDeps["stats"]>> = { pending: null, ethWei: null, strkRaw: null, lanes: { rhsn: null, snrh: null }, rhKeeper: null, snRelayer: null };
  const stop = async () => {
    if (!inner) return;
    inner.abort();
    await Promise.race([running?.catch(() => {}), d.sleep(5_000)]);
    inner = null; running = null;
  };
  const first = await d.lease.take().catch(() => false);
  if (!first) { d.log("another keeper holds the lease (or the store can't say): exiting"); return "not_leader"; }
  d.log(`keeper ${d.owner} is the leader`);
  try { d.onLeader?.(); } catch { /* a status line never stops the keeper */ }
  while (!signal.aborted) {
    const t0 = d.now();
    pass++;
    // 1. the kill switch, every pass
    const kill = await d.killed().catch(() => "the kill switch couldn't be read");
    d.setHalt(kill);
    // 2. the lease, every pass (15 s lease, 1 s passes: a dead keeper is replaced within 15 s)
    const leader = await d.lease.take().catch(() => false);
    // 3. the loop
    if ((kill || !leader) && inner) { d.log(kill ? `kill switch on (${kill}): order loop stopped` : "lease lost: order loop stopped"); await stop(); }
    if (!kill && leader && !inner && t0 >= restartAt) {
      const ac = new AbortController();
      inner = ac; startedAt = t0;
      running = d.loop(ac.signal).then(
        () => { if (inner === ac) { inner = null; running = null; } },
        (e) => {
          if (inner !== ac) return;
          inner = null; running = null;
          fails = d.now() - startedAt > BACKOFF_MAX_MS ? 1 : fails + 1; // a loop that ran a minute starts the count again
          restartAt = d.now() + backoffMs(fails);
          d.log(`order loop failed (${String((e as Error)?.message ?? e).slice(0, 160)}): next start in ${Math.round(backoffMs(fails) / 1000)} s`);
        },
      );
    }
    // 4. the heartbeat (gas and lanes every 10th pass: they are chain reads)
    if (pass % 10 === 1) stats = await d.stats().catch(() => stats);
    const backoff = !inner && restartAt > t0 ? restartAt - t0 : 0;
    await d.beat({ at: d.now(), by: d.owner, pass, passMs: lastMs, ...stats, killed: kill, backoffMs: backoff }).catch(() => {});
    // 5. the watchdog's own silence (it watches the keeper; this is the other direction)
    if (d.watchdog && pass % WATCHDOG_CHECK_PASSES === 1) await d.watchdog().catch(() => {});
    // 6. STARKStock instant buys (off unless STARKNET_STOCK_MINT_FIRST=1 and this process is the minter): never awaited,
    //    never throws, throttled inside; stops with the kill switch and the lease like the order loop
    if (!kill && leader) void instantKeeperTick(() => signal.aborted || !inner).catch(() => {});
    lastMs = d.now() - t0;
    await d.sleep(Math.max(0, passMs - lastMs));
  }
  // graceful stop: no new sends, the loop ends, the lease is released, the last heartbeat says so
  d.setHalt("the keeper is shutting down");
  await stop();
  await d.lease.drop().catch(() => {});
  await d.beat({ at: d.now(), by: d.owner, pass, passMs: lastMs, ...stats, killed: "stopped", backoffMs: 0 }).catch(() => {});
  d.log("keeper stopped");
  return "stopped";
}

/** The three kill switches (env flag, kill file, store row): one definition, in stockRouteBGuard.ts (every sender
 *  reads it there too: audit round 2 M-7). */
export { liveKilled };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(0, 19);
const u256 = (r: string[]) => BigInt(r[0]) + (BigInt(r[1] ?? "0x0") << 128n);

/** The live keeper's parts. Refuses to exist unless the flag is on, the contracts are configured and the keeper key
 *  is set (the key is only ever turned into its address here, for the gas read). */
export function liveKeeperDeps(): KeeperDeps {
  if (!stockRouteBEnabled()) throw new Error("STOCK_ROUTE_B is off: the keeper does not run.");
  const c = stockRouteBConfig();
  if (!c) throw new Error("Route B is not deployed (no config): the keeper does not run.");
  const k = (process.env.STOCK_ROUTE_B_KEEPER_KEY || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error("STOCK_ROUTE_B_KEEPER_KEY is not set: the keeper does not run.");
  // audit round 2 M-7: the keeper is only ever a process told so (unset = web)
  if (routeBRole() !== "keeper") throw new Error("STOCK_ROUTE_B_ROLE is not keeper: this process may not be the keeper.");
  const rhKeeper = privateKeyToAccount(k as Hex).address;
  const snRelayer = (process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET || "").trim() || null;
  const silenceSeen = new Map<string, number>();
  return {
    watchdog: () => deadManCheck("keeper", silenceSeen),
    onLeader: () => { void logRelayerStatus().catch(() => {}); },
    now: () => Date.now(), sleep, owner: LEASE_OWNER,
    lease: { take: () => takeLease(LEADER_LEASE, LEADER_TTL_MS), drop: () => dropLease(LEADER_LEASE) },
    killed: liveKilled,
    loop: (signal) => stockRouteBLoop({ signal }),
    stats: async () => ({
      pending: await pendingRouteBOrders().then((x) => x.length, () => null),
      ethWei: await rhClient().getBalance({ address: rhKeeper }).then((x) => x.toString(), () => null),
      strkRaw: snRelayer ? await snCall(STRK.address, "balance_of", [snRelayer]).then((r) => u256(r).toString(), () => null) : null,
      lanes: { rhsn: await laneReader(c).read("rhsn").catch(() => null), snrh: await laneReader(c).read("snrh").catch(() => null) },
      rhKeeper, snRelayer,
    }),
    beat: writeBeat,
    setHalt: (reason) => setRouteBHalt(reason ? () => reason : null),
    // audit ops spec 9: nothing here logs a key, a signature or an RPC URL
    log: (line) => console.log(`${stamp()} [route-b keeper] ${line}`),
  };
}

// ───────────────────────────── the watchdog ─────────────────────────────

const STATE_KEY = "snb:watch:state";
const watchAbi = parseAbi([
  "function owner() view returns (address)", "function pendingOwner() view returns (address)", "function guardian() view returns (address)",
  "function keepers() view returns (address[])", "function routeCount() view returns (uint256)", "function backing(address token) view returns (uint256)",
  "function pauser() view returns (address)", "function paused() view returns (bool)", "function MAX_PAUSE() view returns (uint64)",
  "function pause(uint64 until)", "function vetoRescue(address box)",
  "function maxLsDeposit() view returns (uint256)", "function feeBps() view returns (uint16)", "function laneOn(uint8 lane) view returns (bool)",
  "function buyImplOf(uint8 lane) view returns (address)", "function sellImplOf(uint8 lane) view returns (address)",
  "function bucket(address router) view returns (uint128 capacity, uint128 level, uint64 window, uint64 updated)",
  "function saleBucket(address router) view returns (uint128 capacity, uint128 level, uint64 window, uint64 updated)",
  "function saleShareBps(address router) view returns (uint16)",
  "function pending(address router) view returns (uint128 capacity, uint64 window, uint64 notBefore)",
  "event Consumed(address indexed router, uint256 amount, uint256 left)", "event ConsumedSale(address indexed router, uint256 amount, uint256 left)",
  "event ProcessId(bytes32 indexed messageId)",
]);
/** Audit round 2 M-3f: blocks per rescue-log query (an RPC caps the range; Robinhood Chain makes ~4 blocks a second). */
export const RESCUE_LOG_CHUNK = 2_000n;
const RESCUE_REQUESTED = getAbiItem({ abi: routeAbi, name: "RescueRequested" });
/** Venue slots read for the drift check: every id the route can hold (audit round 2 M-3e; was 16). */
export const VENUE_SLOTS = VENUE_IDS;
const pauserKey = () => { const k = (process.env.STOCK_ROUTE_B_PAUSER_KEY || "").trim(); return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null; };
const RH_RPC = () => [process.env.STOCK_ROUTE_B_RH_RPC, "https://rpc.mainnet.chain.robinhood.com"].filter((x): x is string => !!x);

export const watchTickers = (c: RouteBConfig): WatchTicker[] => [
  { ticker: "USDG", token: USDG, router: c.usdg.router, sToken: c.usdg.sToken, decimals: 6 },
  ...Object.entries(c.stocks).map(([ticker, s]) => ({ ticker, token: s.token, router: s.router, sToken: s.sToken, decimals: s.decimals })),
];

/** Log, plus the optional webhook (POST {text}). The URL is never logged. */
export async function liveNotify(a: Alarm): Promise<void> {
  console.log(`${stamp()} [route-b watchdog] ${a.level.toUpperCase()} ${a.text}`);
  const url = (process.env.STOCK_ROUTE_B_ALERT_URL || "").trim();
  if (!/^https:\/\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `[STARKPad stocks] ${a.level.toUpperCase()}: ${a.text}` }), signal: AbortSignal.timeout(5_000) })
    .then((r) => { if (!r.ok) console.log(`${stamp()} [route-b watchdog] the alert webhook answered ${r.status}`); }, () => console.log(`${stamp()} [route-b watchdog] the alert webhook couldn't be reached`));
}

/** The watchdog's own read client (2026-12-14 live): one pass reads ~1,000 values (every venue and lane id). The public
 *  stock-chain RPC rate-limits per IP and counts each call (a JSON-RPC batch of 10 already answers 429), so that burst
 *  starved the keeper's reads on the same machine and came back as unread checks. Here concurrent reads are folded into
 *  Multicall3 aggregate calls (deployed on the chain), so a pass is a few dozen eth_calls, each retried. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
let watchPc: ReturnType<typeof createPublicClient> | null = null;
export const watchClient = () => (watchPc ??= createPublicClient({
  chain: { id: 4663, name: "stock chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RH_RPC() } }, contracts: { multicall3: { address: MULTICALL3 } } },
  batch: { multicall: { batchSize: 16_384, wait: 25 } },
  transport: fallback(RH_RPC().map((u) => http(u, { retryCount: 3, retryDelay: 1_500, timeout: 15_000 }))),
}));
/** buyImplOf/sellImplOf revert (custom error 0xfcaa1601) for a lane id that was never set (2026-12-14 live: the
 *  config read failed on every pass, so drift was never checked). A contract revert reads as "no implementation"; a
 *  network failure still throws, so the read stays unread, never assumed clean. */
export const implOrNone = (p: Promise<string>): Promise<string> =>
  p.catch((e: unknown) => {
    const reverted = e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (reverted) return "0x0000000000000000000000000000000000000000";
    throw e;
  });
export function liveWatchIo(c: RouteBConfig): WatchIo {
  const pc = watchClient();
  const mailbox = STARKNET_WARP.mainnet.mailbox;
  const route32 = BigInt(c.route);
  const read = <T,>(address: Address, functionName: string, args: readonly unknown[] = []) => pc.readContract({ address, abi: watchAbi, functionName, args } as never) as Promise<T>;
  return {
    now: () => Date.now(),
    priceReady: (ticker, token) => referenceReady(ticker, token),
    rhHead: async () => { const b = await pc.getBlock(); return { block: b.number, timeS: Number(b.timestamp) }; },
    snHead: async () => {
      const b = await snRpc<{ block_number: number; timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" });
      if (!Number.isSafeInteger(b?.block_number) || !Number.isSafeInteger(b?.timestamp)) throw new Error("no Starknet head");
      return { block: b.block_number, timeS: b.timestamp };
    },
    supply: async (sToken) => u256(await snCall(sToken, "total_supply")),
    backing: (token) => read<bigint>(c.route, "backing", [token]),
    // audit round 2 M-3a: pinned reads (supply at Starknet block S, backing at a Robinhood block at or after S's time)
    supplyAt: async (sToken, block) => u256(await snCall(sToken, "total_supply", [], { block_number: block })),
    backingAt: (token, blockNumber) => pc.readContract({ address: c.route, abi: watchAbi, functionName: "backing", args: [token], blockNumber }) as Promise<bigint>,
    snBlockTime: async (block) => {
      const b = await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: block } });
      if (!Number.isSafeInteger(b?.timestamp)) throw new Error("no Starknet block time");
      return b.timestamp;
    },
    // audit round 2 M-3c: each release with the message id it delivered (the mailbox's ProcessId in the same tx)
    releases: async (router, windowS, head) => {
      // the window in blocks, from the chain's own recent block time (never fewer blocks than the window needs)
      const span = head > 2_000n ? 2_000n : head;
      const [a, b] = await Promise.all([pc.getBlock({ blockNumber: head }), pc.getBlock({ blockNumber: head - span })]);
      const perBlock = span > 0n ? Math.max(0.05, Number(a.timestamp - b.timestamp) / Number(span)) : 1;
      const blocks = BigInt(Math.min(50_000, Math.ceil(windowS / perBlock) + 10));
      const from = head > blocks ? head - blocks : 0n;
      const [a1, a2, ids] = await Promise.all([
        pc.getLogs({ address: c.ism, event: getAbiItem({ abi: watchAbi, name: "Consumed" }), args: { router }, fromBlock: from, toBlock: head }),
        pc.getLogs({ address: c.ism, event: getAbiItem({ abi: watchAbi, name: "ConsumedSale" }), args: { router }, fromBlock: from, toBlock: head }),
        pc.getLogs({ address: RH_MAILBOX, event: getAbiItem({ abi: watchAbi, name: "ProcessId" }), fromBlock: from, toBlock: head }),
      ]);
      const byTx = new Map(ids.map((l) => [String(l.transactionHash).toLowerCase(), String(l.args.messageId)]));
      return [...a1, ...a2].map((l) => ({ amount: l.args.amount ?? 0n, id: byTx.get(String(l.transactionHash).toLowerCase()) ?? null }));
    },
    dispatchedAfter: async (want, snBlock) => {
      // every Dispatch from Starknet's mailbox after block S up to the head, by message id
      const set = new Set(want.map((x) => BigInt(x).toString(16)));
      const out = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < 40; page++) {
        const r = await snRpc<{ events: { keys: string[]; data: string[] }[]; continuation_token?: string }>("starknet_getEvents", {
          filter: { address: hexFelt(BigInt(mailbox)), keys: [[SN_SELECTOR.Dispatch]], from_block: { block_number: snBlock + 1 }, to_block: "latest", chunk_size: 500, ...(token ? { continuation_token: token } : {}) },
        });
        for (const ev of r.events ?? []) {
          const m = snDispatchMessage({ from_address: mailbox, keys: ev.keys, data: ev.data });
          if (!m || m.destination !== RH_CHAIN_ID) continue;
          const id = messageId(m);
          if (set.has(BigInt(id).toString(16))) out.add(want.find((x) => BigInt(x) === BigInt(id))!);
        }
        token = r.continuation_token;
        if (!token) return out;
      }
      throw new Error("too many Starknet events for one pass"); // unread: nothing is allowed for
    },
    lane: (lane) => laneReader(c).read(lane),
    beat: readBeat,
    gas: async (b) => ({
      ethWei: b.rhKeeper ? await pc.getBalance({ address: b.rhKeeper as Address }).catch(() => null) : null,
      strkRaw: b.snRelayer ? await snCall(STRK.address, "balance_of", [b.snRelayer]).then(u256, () => null) : null,
    }),
    orders: async () => {
      const out: WatchOrder[] = [];
      // audit round 2 M-3: every pending order (was the newest 500)
      for (const h of await pendingRouteBOrders()) {
        const o = await loadRouteBOrder(h);
        if (!o) continue;
        const d = o.side === "buy" ? Number(o.buy?.deadline ?? 0) : Math.min(Number(o.sell?.deadline ?? 0), Number(o.sell?.lsExpiry ?? o.sell?.deadline ?? 0));
        out.push({ hash: o.hash, side: o.side, state: o.state, final: FINAL_STATES.has(o.state), deadlineS: d, atBox: valueAtBox(o) });
      }
      return out;
    },
    rescueRequests: async (from, to) => {
      // audit round 2 M-3f: chunked (one query over a long downtime exceeds an RPC's range cap and the scan stays dead)
      const logs = [], ids = [];
      for (let a = from; a <= to; a += RESCUE_LOG_CHUNK) {
        const b = a + RESCUE_LOG_CHUNK - 1n < to ? a + RESCUE_LOG_CHUNK - 1n : to;
        const [l1, l2] = await Promise.all([
          pc.getLogs({ address: c.route, event: RESCUE_REQUESTED, fromBlock: a, toBlock: b }),
          pc.getLogs({ address: RH_MAILBOX, event: getAbiItem({ abi: watchAbi, name: "ProcessId" }), fromBlock: a, toBlock: b }),
        ]);
        logs.push(...l1); ids.push(...l2);
      }
      // the request's message id (M-3d: matched to Starknet by id, which covers every byte of the request)
      const byTx = new Map(ids.map((l) => [String(l.transactionHash).toLowerCase(), String(l.args.messageId)]));
      return logs.map((l): RescueEvent => ({ box: String(l.args.box), snUser: String(l.args.snUser), action: Number(l.args.action ?? 0), payTo: String(l.args.payTo), lsId: String(l.args.lsId), seq: String(l.args.seq ?? 0), block: l.blockNumber ?? 0n, tx: String(l.transactionHash), id: byTx.get(String(l.transactionHash).toLowerCase()), notBefore: Number(l.args.notBefore ?? 0) }));
    },
    // audit round 3 R3-4: the request's own message (from its Mailbox.process transaction) looked up on Starknet by
    // nonce: past the mailbox's count = never dispatched; else the block where the count passed it holds the Dispatch
    // with that nonce, and its id decides. Anything unreadable = null (no veto, a person is paged).
    snDispatched: async (ev) => {
      const tx = await pc.getTransaction({ hash: ev.tx as Hex }).catch(() => null);
      if (!tx) return null;
      let msg;
      try {
        const d = decodeFunctionData({ abi: mailboxAbi, data: tx.input });
        if (d.functionName !== "process") return null;
        msg = decodeMessage(d.args[1] as Hex);
      } catch { return null; }
      const id = messageId(msg);
      if (ev.id && BigInt(ev.id) !== BigInt(id)) return null;
      const n = msg.nonce;
      const nonceAt = async (block?: number) => {
        try { return Number(BigInt((await snCall(mailbox, "nonce", [], block === undefined ? "latest" : { block_number: block }))[0])); }
        catch (e) { if (block !== undefined && /not found|ContractNotFound|20\b/i.test(String((e as Error)?.message ?? e))) return 0; throw e; }
      };
      try {
        if (n >= (await nonceAt())) return false;
        const head = (await snRpc<{ block_number: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" })).block_number;
        let lo = 0, hi = head;
        while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if ((await nonceAt(mid)) > n) hi = mid; else lo = mid + 1; }
        let token: string | undefined;
        for (let page = 0; page < 20; page++) {
          const r = await snRpc<{ events: { keys: string[]; data: string[] }[]; continuation_token?: string }>("starknet_getEvents", {
            filter: { address: hexFelt(BigInt(mailbox)), keys: [[SN_SELECTOR.Dispatch]], from_block: { block_number: lo }, to_block: { block_number: lo }, chunk_size: 500, ...(token ? { continuation_token: token } : {}) },
          });
          for (const e of r.events ?? []) {
            const m = snDispatchMessage({ from_address: mailbox, keys: e.keys, data: e.data });
            if (m && m.nonce === n) return BigInt(messageId(m)) === BigInt(id);
          }
          token = r.continuation_token;
          if (!token) break;
        }
        return null;
      } catch { return null; }
    },
    snRescues: async (from, to) => {
      const out: SnRescue[] = [];
      let token: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await snRpc<{ events: { keys: string[]; data: string[] }[]; continuation_token?: string }>("starknet_getEvents", {
          filter: { address: hexFelt(BigInt(mailbox)), keys: [[SN_SELECTOR.Dispatch]], from_block: { block_number: from }, to_block: { block_number: to }, chunk_size: 500, ...(token ? { continuation_token: token } : {}) },
        });
        for (const ev of r.events ?? []) {
          const m = snDispatchMessage({ from_address: mailbox, keys: ev.keys, data: ev.data });
          if (!m || m.destination !== RH_CHAIN_ID || BigInt(m.recipient) !== route32) continue;
          try {
            const [, , action, payTo, lsId, , , , seq] = decodeAbiParameters(rescueBodyParams, m.body as Hex);
            out.push({ sender: m.sender, action: Number(action), payTo, lsId, seq: seq.toString(), id: messageId(m) });
          } catch { /* not a rescue body: not a match for anything */ }
        }
        token = r.continuation_token;
        if (!token) return out;
      }
      throw new Error("too many Starknet events for one pass"); // unread: the scan starts from the same block again
    },
    config: async (): Promise<ConfigSnapshot> => {
      const [routeOwner, routePendingOwner, routeGuardian, keepers, routeCount, guardOwner, guardPendingOwner, guardGuardian, guardPauser] = await Promise.all([
        read<string>(c.route, "owner"), read<string>(c.route, "pendingOwner"), read<string>(c.route, "guardian"), read<string[]>(c.route, "keepers"), read<bigint>(c.route, "routeCount"),
        read<string>(c.ism, "owner"), read<string>(c.ism, "pendingOwner"), read<string>(c.ism, "guardian"), read<string>(c.ism, "pauser"),
      ]);
      const venues: string[] = [];
      // audit round 2 M-3e: all 256 venue ids, 32 at a time
      for (let id = 0; id < VENUE_IDS; id += 32) {
        const vs = await Promise.all(Array.from({ length: 32 }, (_, k) => pc.readContract({ address: c.route, abi: routeAbi, functionName: "venue", args: [id + k] }) as Promise<{ router: string; approveTarget: string; kind: number; enabled: boolean }>));
        vs.forEach((v, k) => { if (BigInt(v.router) !== 0n) venues.push(`${id + k}:${v.router}:${v.approveTarget}:${v.kind}:${v.enabled}`); });
      }
      // audit round 2 M-3e: what else changes what can leave the route
      const params: Record<string, string> = {
        maxLsDeposit: String(await read<bigint>(c.route, "maxLsDeposit")), feeBps: String(await read<number>(c.route, "feeBps")),
      };
      // audit round 3 R3-4: every lane id (uint8; the owner can add any of them), 32 at a time: "on:buyImpl:sellImpl"
      for (let id = 0; id < 256; id += 32) {
        const ls = await Promise.all(Array.from({ length: 32 }, (_, k) => Promise.all([
          read<boolean>(c.route, "laneOn", [id + k]), implOrNone(read<string>(c.route, "buyImplOf", [id + k])), implOrNone(read<string>(c.route, "sellImplOf", [id + k])),
        ])));
        ls.forEach(([on, b, sl], k) => { if (on || BigInt(b) !== 0n || BigInt(sl) !== 0n) params[`lane ${id + k}`] = `${on}:${b}:${sl}`; });
      }
      for (const t of watchTickers(c)) {
        const [b, sb, share, q] = await Promise.all([read<readonly bigint[]>(c.ism, "bucket", [t.router]), read<readonly bigint[]>(c.ism, "saleBucket", [t.router]), read<number>(c.ism, "saleShareBps", [t.router]), read<readonly bigint[]>(c.ism, "pending", [t.router])]);
        params[`${t.ticker} bucket`] = `${b[0]}:${b[2]}`;
        params[`${t.ticker} reserve`] = `${sb[0]}:${share}`;
        params[`${t.ticker} queued loosen`] = `${q[0]}:${q[1]}:${q[2]}`;
      }
      return { routeOwner, routePendingOwner, routeGuardian, keepers: [...keepers], routeCount: Number(routeCount), venues, guardOwner, guardPendingOwner, guardGuardian, guardPauser, params };
    },
    paused: () => read<boolean>(c.ism, "paused"),
    reserveOpen: () => pc.readContract({ address: c.ism, abi: guardIsmAbi, functionName: "reserveOpen" }) as Promise<boolean>,
    pause: async (untilS) => {
      const k = pauserKey();
      if (!k) return null;
      const max = await read<bigint>(c.ism, "MAX_PAUSE");
      const head = await pc.getBlock();
      const cap = head.timestamp + max - 60n, until = untilS < cap ? untilS : cap;
      const w = createWalletClient({ account: privateKeyToAccount(k), transport: fallback(RH_RPC().map((u) => http(u))) });
      return w.writeContract({ chain: null, address: c.ism, abi: watchAbi, functionName: "pause", args: [until] } as never);
    },
    // audit round 2 M-3: the alarm says PAUSED / VETOED only on the receipt
    txReceipt: async (hash) => {
      try { return (await pc.waitForTransactionReceipt({ hash, timeout: 60_000 })).status === "success" ? "success" : "reverted"; } catch { return null; }
    },
    // audit round 2 M-3d: the pause key may veto a rescue (RhStockRoute.vetoRescue: guardian or the guard's pauser)
    veto: async (box) => {
      const k = pauserKey();
      if (!k) return null;
      const w = createWalletClient({ account: privateKeyToAccount(k), transport: fallback(RH_RPC().map((u) => http(u))) });
      return w.writeContract({ chain: null, address: c.route, abi: watchAbi, functionName: "vetoRescue", args: [box] } as never);
    },
    // audit round 2 M-3b: config drift switches the keeper off (the kill row) instead of pausing
    kill: async (reason) => { await setKill(`watchdog: ${reason}`); },
    // the hold row is the watchdog's only while it wrote it: a hold a person set is never cleared here
    setHold: async (reason) => {
      const cur = await readHold();
      if (!cur.read) throw new Error("hold row unread");
      if (reason) { if (!cur.v || cur.v.by === "watchdog") await setHold(reason, "watchdog"); }
      else if (cur.v?.by === "watchdog") await setHold(null, "watchdog");
    },
    notify: liveNotify,
  };
}

/** Audit round 2 M-3e: a state row the store can't read is NOT an empty state (a fresh baseline would accept whatever
 *  config is live now): the watchdog refuses to start. A row that was never written is. */
export const loadWatchState = async (): Promise<WatchState> => {
  const r = await kvRead<Partial<WatchState> | null>(STATE_KEY, null);
  if (!r.read) throw new Error("the watchdog's state row couldn't be read: not starting (a fresh baseline would trust today's config)");
  return { ...emptyWatchState(), ...(r.v ?? {}) };
};
export const saveWatchState = (s: WatchState) => kvSave(STATE_KEY, s);

/** A person's --ack-baseline / --ack-drift writes the state row while the watchdog runs; the loop kept its own copy in
 *  memory and saved it over the ack every pass (2026-12-14 live: the ack never took). Before each pass the loop adopts a
 *  stored baseline a person CONFIRMED; nothing else from the row (an unconfirmed or missing one never loosens it). */
export function adoptOperatorAck(mem: WatchState, stored: WatchState | null): WatchState {
  if (!stored || stored.baselineAcked !== true || !stored.baseline) return mem;
  if (mem.baselineAcked === true && JSON.stringify(mem.baseline) === JSON.stringify(stored.baseline)) return mem;
  return { ...mem, baseline: stored.baseline, baselineAcked: true };
}
export interface WatchdogDeps { io: WatchIo; tickers: readonly WatchTicker[]; load(): Promise<WatchState>; save(s: WatchState): Promise<void>; beat(b: WatchBeat): Promise<void>; sleep(ms: number): Promise<void>; log(line: string): void; everyMs?: number }
/** Run the watchdog until `signal` aborts. `once`: one pass (for a dry check by hand). */
export async function runWatchdog(d: WatchdogDeps, signal: AbortSignal, once = false): Promise<void> {
  let state: WatchState;
  try { state = await d.load(); } catch (e) { d.log(`not started: ${String((e as Error)?.message ?? e).slice(0, 200)}`); return; } // round 2 M-3e
  while (!signal.aborted) {
    const t0 = d.io.now();
    try {
      state = adoptOperatorAck(state, await d.load().catch(() => null));
      const r = await watchPass(boundedWatchIo(d.io, Date.now()), d.tickers, state);
      state = r.state;
      await d.save(state).catch(() => d.log("the watchdog's state couldn't be saved"));
      await d.beat({ at: d.io.now(), alarms: r.alarms.length, unread: r.unread.length, paused: r.paused, hold: r.hold }).catch(() => {});
      d.log(`pass: ${r.alarms.length} alarm(s), ${r.unread.length} unread${r.unread.length ? ` (${r.unread.slice(0, 3).join(", ")})` : ""}${r.hold ? ", new orders held" : ""}${r.paused ? ", PAUSED" : ""}`);
      void instantWatch().catch(() => {}); // STARKStock instant buys: off unless its flag is on; never throws, 30 s inside
    } catch (e) {
      d.log(`pass failed (${String((e as Error)?.message ?? e).slice(0, 160)})`);
    }
    if (once) return;
    const wait = Math.max(1_000, (d.everyMs ?? WATCH_EVERY_MS) - (d.io.now() - t0));
    for (let left = wait; left > 0 && !signal.aborted; left -= 1_000) await d.sleep(Math.min(1_000, left));
  }
  d.log("watchdog stopped");
}
export function liveWatchdogDeps(): WatchdogDeps {
  if (!stockRouteBEnabled()) throw new Error("STOCK_ROUTE_B is off: the watchdog does not run.");
  const c = stockRouteBConfig();
  if (!c) throw new Error("Route B is not deployed (no config): the watchdog does not run.");
  return {
    io: liveWatchIo(c), tickers: watchTickers(c), load: loadWatchState, save: saveWatchState,
    beat: (b) => kvSave(WATCH_BEAT_KEY, b, 3_600), sleep,
    log: (line) => console.log(`${stamp()} [route-b watchdog] ${line}`),
  };
}
