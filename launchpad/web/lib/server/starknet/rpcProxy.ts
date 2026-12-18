// The browser's Starknet JSON-RPC door (app/api/starknet/rpc): which methods pass, what each costs, and the door's
// OWN concurrency lane (audit 2026-12-07 MED-1). Every call still goes through snRpc's global slot pool (rpc.ts,
// 20 slots shared with every quote, swap plan and page read); this lane lets the door hold at most RPC_PROXY_LANE
// of them, so a flood of slow reads queues HERE and can't starve swaps and quotes. Pure (no Next imports): tested
// in scripts/server-audit-1207.test.mjs.

/** Reads: no state change anywhere. */
export const RPC_PROXY_READ = new Set([
  "starknet_chainId", "starknet_specVersion", "starknet_blockNumber", "starknet_getNonce", "starknet_getClassHashAt",
  "starknet_getClassAt", "starknet_call", "starknet_estimateFee", "starknet_simulateTransactions",
  "starknet_getTransactionReceipt", "starknet_getTransactionStatus", "starknet_getBlockWithTxHashes", "starknet_getBlockWithTxs",
]);
/** Broadcasts of a transaction the USER's browser already signed (bundle wallets imported into the page, the tools'
 *  derived wallets): the server signs nothing and only forwards. Kept because those features send through this door;
 *  their own, tighter limit. */
export const RPC_PROXY_BROADCAST = new Set(["starknet_addInvokeTransaction", "starknet_addDeployAccountTransaction"]);
/** Reads that are slow or large upstream (whole blocks, whole classes, simulations): their own, tighter limit. */
export const RPC_PROXY_HEAVY = new Set(["starknet_getBlockWithTxs", "starknet_getClassAt", "starknet_simulateTransactions"]);

/** Per IP per minute. */
export const RPC_PROXY_LIMITS = { all: 600, heavy: 60, broadcast: 240 } as const; // all + broadcast as before (a 100-wallet bundle needs them)
export const RPC_PROXY_MAX_BODY = 400_000;
/** At most this many door calls in snRpc at once (of its 20 slots), this many waiting, this long each waits. */
export const RPC_PROXY_LANE = 8;
export const RPC_PROXY_QUEUE = 300;
export const RPC_PROXY_WAIT_MS = 20_000;

export type RpcMethodClass = "read" | "heavy" | "broadcast" | null;
export function classifyRpcMethod(method: string): RpcMethodClass {
  if (RPC_PROXY_BROADCAST.has(method)) return "broadcast";
  if (!RPC_PROXY_READ.has(method)) return null;
  return RPC_PROXY_HEAVY.has(method) ? "heavy" : "read";
}

/** A small FIFO lane: `run(f)` waits for one of `max` places (null when the queue is full or the wait times out). */
export function createLane(max: number, queueMax: number, waitMs: number) {
  let active = 0;
  const waiting: { go: () => void; timer: ReturnType<typeof setTimeout> }[] = [];
  const next = () => {
    while (active < max && waiting.length) {
      const w = waiting.shift()!;
      clearTimeout(w.timer);
      active++;
      w.go();
    }
  };
  async function run<T>(f: () => Promise<T>): Promise<{ ok: true; v: T } | { ok: false }> {
    if (active >= max) {
      if (waiting.length >= queueMax) return { ok: false };
      const got = await new Promise<boolean>((resolve) => {
        const w = { go: () => resolve(true), timer: setTimeout(() => { const i = waiting.indexOf(w); if (i >= 0) waiting.splice(i, 1); resolve(false); }, waitMs) };
        waiting.push(w);
      });
      if (!got) return { ok: false };
    } else {
      active++;
    }
    try {
      return { ok: true, v: await f() };
    } finally {
      active--;
      next();
    }
  }
  return { run, stats: () => ({ active, waiting: waiting.length }) };
}

/** Per caller (IP bucket) and method class: at most this many of its calls in the shared lanes at once; the rest wait
 *  in the caller's OWN queue (audit 2026-12-07 #4: one IP within its rate limits could hold all 8 places, and every other
 *  user's broadcast and receipt poll got 503). */
// 2026-12-12 (owner: bundles must load and confirm faster; a paid node is first in line): reads 3 -> 6, broadcasts 2 -> 8
export const RPC_PROXY_PER_IP = { read: 6, heavy: 2, broadcast: 8 } as const;
export const RPC_PROXY_PER_IP_QUEUE = 60;
/** Broadcasts get their own lane: reads (however slow) never stand between a signed transaction and the network. */
export const RPC_PROXY_BROADCAST_LANE = 16;

/** One small lane per key, made on first use and dropped when idle (so a flood of keys holds no memory). */
export function createKeyedLanes(max: number, queueMax: number, waitMs: number) {
  const lanes = new Map<string, { lane: ReturnType<typeof createLane>; users: number }>();
  async function run<T>(key: string, f: () => Promise<T>): Promise<{ ok: true; v: T } | { ok: false }> {
    let e = lanes.get(key);
    if (!e) { e = { lane: createLane(max, queueMax, waitMs), users: 0 }; lanes.set(key, e); }
    e.users++;
    try {
      return await e.lane.run(f);
    } finally {
      if (--e.users === 0 && lanes.get(key) === e) lanes.delete(key);
    }
  }
  return { run, stats: (key: string) => lanes.get(key)?.lane.stats() ?? { active: 0, waiting: 0 }, size: () => lanes.size };
}

const g = globalThis as unknown as {
  __snRpcProxyLane?: ReturnType<typeof createLane>;
  __snRpcBroadcastLane?: ReturnType<typeof createLane>;
  __snRpcIpLanes?: Record<Exclude<RpcMethodClass, null>, ReturnType<typeof createKeyedLanes>>;
};
export const rpcProxyLane = (g.__snRpcProxyLane ??= createLane(RPC_PROXY_LANE, RPC_PROXY_QUEUE, RPC_PROXY_WAIT_MS));
export const rpcBroadcastLane = (g.__snRpcBroadcastLane ??= createLane(RPC_PROXY_BROADCAST_LANE, RPC_PROXY_QUEUE, RPC_PROXY_WAIT_MS));
const ipLanes = (g.__snRpcIpLanes ??= {
  read: createKeyedLanes(RPC_PROXY_PER_IP.read, RPC_PROXY_PER_IP_QUEUE, RPC_PROXY_WAIT_MS),
  heavy: createKeyedLanes(RPC_PROXY_PER_IP.heavy, RPC_PROXY_PER_IP_QUEUE, RPC_PROXY_WAIT_MS),
  broadcast: createKeyedLanes(RPC_PROXY_PER_IP.broadcast, RPC_PROXY_PER_IP_QUEUE, RPC_PROXY_WAIT_MS),
});

/** Runs one door call: first a place in the caller's own per-class lane, then one in the shared lane (broadcasts in
 *  theirs). `{ ok: false }` = busy (a queue full or a wait timed out). */
export async function runRpcProxyCall<T>(ip: string, kind: Exclude<RpcMethodClass, null>, f: () => Promise<T>, lanes = { ip: ipLanes, shared: rpcProxyLane, broadcast: rpcBroadcastLane }): Promise<{ ok: true; v: T } | { ok: false }> {
  const shared = kind === "broadcast" ? lanes.broadcast : lanes.shared;
  const r = await lanes.ip[kind].run(ip, () => shared.run(f));
  return r.ok ? r.v : { ok: false };
}
