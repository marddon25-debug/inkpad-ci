// v6 instant buy route (contracts/src/mirror/MirrorQueueRouter.sol + MirrorBatchCourier.sol). v5 had Relay's solver run
// the whole buy in the bridge's destination call (two KyberSwap legs + one CCIP message per buy) and Relay charged ~3x the
// real gas for it. v6:
//   1. the buyer's ONE Arc transaction is still a Relay deposit, but its Robinhood call only ENQUEUES (approve + enqueue,
//      ~100k gas): the delivered USDG is committed in MirrorQueueRouter with the buyer, minimum stock and deadline;
//   2. this server's executor (UniPad's relayer key) runs it at once: the swap, then ONE vault deposit per stock for
//      every buy in the transaction (buys landing while one is in flight share the next one, and its CCIP fee). It pays
//      gas + CCIP in ETH and is repaid in USDG, at most the `maxCost` the buyer's own call signed;
//   3. the deposit's legs are delivered on Arc by MirrorBatchCourier on a 2-of-2 voucher (this server + the cosigner,
//      each reading the router's Executed events itself).
// A buy that can't fill is refunded by the executor to the buyer on Robinhood Chain; one nobody runs is refundable by
// anyone after its deadline (the queue keeper does that). Nothing here can send a buyer's USDG anywhere else.
import { createPublicClient, createWalletClient, erc20Abi, fallback, getAddress, http, maxUint256, parseAbi, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MIRROR_EVM_SOURCES, mirrorDeploymentFor } from "@/lib/mirrors";
import { FastError, batchInner, fastInner, fastKey, relayerAccount, relayerKey, relaySend, type BatchLeg } from "@/lib/server/mirrorFast";
import { RH_RPC_HOSTS } from "@/lib/server/mirrors";
import { cosignBatch, once, quorumSig } from "@/lib/server/mirrorCosigner";

const ARC = 5042;
const RH = MIRROR_EVM_SOURCES.robinhood;
const ARC_HOSTS = ["https://arc.drpc.org", "https://rpc.mainnet.arc.io"];
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
// excludeRFQSources: market makers' signed quotes fail when our routers execute them (see mirrorSellRoute.ts)
const KYBER_API = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const RELAY = "https://api.relay.link";
/** How long a queued buy may wait before anyone can refund it (the executor runs it within seconds). */
export const QUEUE_TTL_S = 600;
/** Gas of the executor's transaction, measured on the live Robinhood Chain node 2026-11-01 (contracts/script/
 *  mirror-queue-rehearsal.mjs, real KyberSwap routes, the live vault + CCIP): one $10 buy 777k; $100 + $1,000 in one
 *  deposit 1.96M (Kyber splits big swaps over more pools). Per transaction, per vault deposit (the CCIP send), and per
 *  buy by size. */
export const EXEC_GAS = { base: 60_000n, lock: 250_000n };
const legGas = (usdgIn: bigint) => (usdgIn < 50_000_000n ? 470_000n : usdgIn < 500_000_000n ? 700_000n : 950_000n);
/** Most buys one executor transaction carries (MirrorQueueRouter.MAX_LEGS). */
const MAX_LEGS = 32;
/** The executor keeps at least this much ETH for gas + CCIP; below it, its earned USDG is swapped back to ETH. */
const MIN_ETH = 3n * 10n ** 15n;

export const queueAbi = parseAbi([
  "struct Buy { uint64 id; uint64 deadline; address stock; address arcTo; address refundTo; address ref; uint96 usdgIn; uint96 minStock; uint96 maxCost; bytes32 tag; }",
  "struct Leg { Buy b; uint96 cost; bytes swap; }",
  "function enqueue(address stock, uint256 maxIn, uint96 minStock, uint96 maxCost, address arcTo, address refundTo, address ref, uint32 ttl, bytes32 tag) returns (uint64)",
  "function execute(Leg[] legs) payable",
  "function refund(Buy[] bs)",
  "function pending(uint64) view returns (bytes32)",
  "event Enqueued(uint64 indexed id, bytes32 indexed tag, address indexed arcTo, address stock, address refundTo, address ref, uint96 usdgIn, uint96 minStock, uint96 maxCost, uint64 deadline)",
  "event Executed(uint64 indexed id, uint64 indexed depositId, address indexed arcTo, address stock, address ref, uint256 usdgIn, uint256 cost, uint256 stockOut)",
  "event Locked(uint64 indexed depositId, address indexed stock, uint256 amount, uint256 legs, uint256 ccipFee)",
  "event Refunded(uint64 indexed id, address indexed to, uint256 amount)",
]);
const vaultAbi = parseAbi([
  "function quoteDeposit(address token, uint256 amount, address to) view returns (uint256)",
  "event Deposited(address indexed token, address indexed from, address indexed to, uint256 amount, uint64 depositId, bytes32 messageId)",
]);
const courierAbi = parseAbi([
  "struct Leg { uint64 buyId; address to; address ref; uint256 amount; }",
  "function deliver(address token, uint64 depositId, uint256 total, Leg[] legs, bytes sig, uint64 deadline, bytes hubSig)",
  "function delivered(uint64) view returns (bool)",
]);
const hubAbi = parseAbi(["function landed(uint64) view returns (bool)"]);

/** `arcTo` / `uniToken`: who the courier delivered to and in which Uni stock (set on the v5 path; the pair keeper runs only
 *  an intent whose address is exactly that `arcTo`). */
export interface RouteDelivery { status: "pending" | "delivered" | "ccip" | "refunded"; arcTx?: Hex; rhTx?: Hex; depositId?: string; note?: string; arcTo?: Address; uniToken?: Address }
export interface QBuy { id: bigint; deadline: bigint; stock: Address; arcTo: Address; refundTo: Address; ref: Address; usdgIn: bigint; minStock: bigint; maxCost: bigint; tag: Hex }

const rh = () => createPublicClient({ pollingInterval: 250, transport: fallback(RH_RPC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
// log scans: the official RPC takes 2,000-block ranges (drpc's free plan refuses wide ones)
const rhLogs = () => createPublicClient({ transport: fallback(["https://rpc.mainnet.chain.robinhood.com", "https://4663.rpc.thirdweb.com"].map((h) => http(h, { retryCount: 1, timeout: 5_000 }))) });
const arc = () => createPublicClient({ pollingInterval: 250, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });

/** The v6 contracts, when this deployment has them (null = the v5 route runs). */
export function queueRoute() {
  const dep = mirrorDeploymentFor(ARC);
  const vault = dep?.reserves.robinhood?.vault;
  const hub = dep?.hubs.robinhood;
  if (!dep || !vault || !hub || !dep.queueRouter || !dep.batchCourier) return null;
  return { dep, vault: getAddress(vault), hub: getAddress(hub), router: getAddress(dep.queueRouter), courier: getAddress(dep.batchCourier) };
}

// ---------------------------------------------------------------- KyberSwap (shared with the v5 quote)

/** KyberSwap (aggregates every Robinhood Chain venue: the cheapest fill). Retried briefly: its API throttles shared IPs.
 *  The route pays the router, not the buyer, so it is shared for a few seconds between buyers of the same stock and
 *  amount (many users at once without Kyber throttling the server). */
const kyberHits = new Map<string, { at: number; p: Promise<{ data: Hex; out: bigint }> }>();
export function kyber(tokenOut: string, amountIn: bigint, recipient: Address): Promise<{ data: Hex; out: bigint }> {
  const k = `${tokenOut}:${amountIn}:${recipient}`.toLowerCase();
  const hit = kyberHits.get(k);
  if (hit && Date.now() - hit.at < 5_000) return hit.p;
  const p = kyberFresh(tokenOut, amountIn, recipient);
  kyberHits.set(k, { at: Date.now(), p });
  p.catch(() => kyberHits.delete(k));
  if (kyberHits.size > 2_000) kyberHits.delete(kyberHits.keys().next().value!);
  return p;
}
async function kyberFresh(tokenOut: string, amountIn: bigint, recipient: Address): Promise<{ data: Hex; out: bigint }> {
  for (let i = 0; ; i++) {
    const r = await fetch(`${KYBER_API}/routes?tokenIn=${RH.dollar}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`, { headers: { "x-client-id": "unipad" }, cache: "no-store" }).then((x) => x.json()).catch(() => null);
    const sum = r?.data?.routeSummary;
    const b = sum ? await fetch(`${KYBER_API}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: sum, sender: recipient, recipient, slippageTolerance: 50 }), cache: "no-store" }).then((x) => x.json()).catch(() => null) : null;
    if (b?.data?.data) {
      if (getAddress(b.data.routerAddress) !== KYBER) throw new FastError("The Robinhood Chain route came back malformed: nothing was sent.", 502);
      return { data: b.data.data as Hex, out: BigInt(b.data.amountOut) };
    }
    if (i >= 3) throw new FastError("No Robinhood Chain route for this stock right now: try again in a moment.", 503);
    await new Promise((res) => setTimeout(res, 300 * (i + 1)));
  }
}

// ---------------------------------------------------------------- execution cost

/** wei of ETH per 1 USDG (a route summary only: nothing is built), 5 minutes. */
let rateHit: { v: bigint; at: number } | null = null;
export async function weiPerUsdg(): Promise<bigint> {
  if (rateHit && Date.now() - rateHit.at < 300_000) return rateHit.v;
  const r = await fetch(`${KYBER_API}/routes?tokenIn=${RH.dollar}&tokenOut=${NATIVE}&amountIn=1000000`, { headers: { "x-client-id": "unipad" }, cache: "no-store" }).then((x) => x.json()).catch(() => null);
  const v = BigInt(r?.data?.routeSummary?.amountOut ?? "0");
  if (v <= 0n) { if (rateHit) return rateHit.v; throw new FastError("No ETH price on Robinhood Chain right now: try again shortly.", 503); }
  rateHit = { v, at: Date.now() };
  return v;
}
let gasHit: { v: bigint; at: number } | null = null;
async function gasPrice(): Promise<bigint> {
  if (gasHit && Date.now() - gasHit.at < 30_000) return gasHit.v;
  gasHit = { v: await rh().getGasPrice(), at: Date.now() };
  return gasHit.v;
}
/** The CCIP fee of one vault deposit (wei; it depends on the message, not the amount), 5 minutes per stock. */
const feeHits = new Map<string, { v: bigint; at: number }>();
async function ccipFee(stock: Address): Promise<bigint> {
  const q = queueRoute();
  if (!q) throw new FastError("Instant buys aren't live yet.", 503);
  const hit = feeHits.get(stock);
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  const v = await rh().readContract({ address: q.vault, abi: vaultAbi, functionName: "quoteDeposit", args: [stock, 10n ** 18n, q.courier] });
  feeHits.set(stock, { v, at: Date.now() });
  return v;
}
const toUsdg = (wei: bigint, rate: bigint) => (wei * 1_000_000n + rate - 1n) / rate; // rounded up

/** The most a buy may pay for its execution (signed into its enqueue call): a LONE buy's gas at twice today's price
 *  plus a whole CCIP fee (+7%), rounded up to 0.01 USDG. What it is actually charged is usually far less (below). */
export async function maxExecCost(stock: Address, usdgIn: bigint): Promise<bigint> {
  const [fee, gp, rate] = await Promise.all([ccipFee(stock), gasPrice(), weiPerUsdg()]);
  const wei = (fee * 107n) / 100n + (EXEC_GAS.base + legGas(usdgIn) + EXEC_GAS.lock) * gp * 2n;
  return ((toUsdg(wei, rate) + 9_999n) / 10_000n) * 10_000n;
}

/** What one buy in a transaction is charged: its swap's gas, its share of the transaction's and of its stock's deposit
 *  (gas + CCIP fee), at today's prices (10% headroom on gas), never above its signed maximum. */
function legCost(b: QBuy, nStock: number, nTotal: number, fee: bigint, gp: bigint, rate: bigint): bigint {
  const gas = legGas(b.usdgIn) + EXEC_GAS.lock / BigInt(nStock) + EXEC_GAS.base / BigInt(nTotal);
  const c = toUsdg(fee / BigInt(nStock) + (gas * gp * 11n) / 10n, rate);
  return c < b.maxCost ? c : b.maxCost;
}

// ---------------------------------------------------------------- the executor

const tuple = (b: QBuy) => ({ id: b.id, deadline: b.deadline, stock: b.stock, arcTo: b.arcTo, refundTo: b.refundTo, ref: b.ref, usdgIn: b.usdgIn, minStock: b.minStock, maxCost: b.maxCost, tag: b.tag });
export function buyFromLog(l: { args: { id: bigint; tag: Hex; arcTo: Address; stock: Address; refundTo: Address; ref: Address; usdgIn: bigint; minStock: bigint; maxCost: bigint; deadline: bigint } }): QBuy {
  const a = l.args;
  return { id: a.id, deadline: a.deadline, stock: getAddress(a.stock), arcTo: getAddress(a.arcTo), refundTo: getAddress(a.refundTo), ref: getAddress(a.ref), usdgIn: a.usdgIn, minStock: a.minStock, maxCost: a.maxCost, tag: a.tag };
}

class Refunded extends FastError {}
type Job = { b: QBuy; tries: number; done: (h: Hex) => void; fail: (e: Error) => void };
const jobs = new Map<string, Promise<Hex>>();
let queue: Job[] = [];
let busy = false;

function executor() {
  const k = relayerKey();
  if (!k) throw new FastError("Instant buys are paused right now (no executor key): your USDC is safe and refundable.", 503);
  const account = relayerAccount(k);
  return { account, w: createWalletClient({ account, transport: fallback(RH_RPC_HOSTS.map((h) => http(h))) }) };
}

/** Run a queued buy (joins the next executor transaction); resolves with that transaction's hash. One run per buy per
 *  process; another process running it too only loses a simulation (the router takes each buy once). */
export function executeQueued(b: QBuy): Promise<Hex> {
  const k = b.id.toString();
  const hit = jobs.get(k);
  if (hit) return hit;
  const p = new Promise<Hex>((done, fail) => { queue.push({ b, tries: 0, done, fail }); });
  jobs.set(k, p);
  p.catch(() => {}).finally(() => setTimeout(() => jobs.delete(k), 120_000));
  void pump();
  return p;
}

/** Whatever is queued goes in one transaction; buys arriving while it is in flight form the next one. */
async function pump() {
  if (busy) return;
  busy = true;
  try {
    const win = Number(process.env.MIRROR_QUEUE_WINDOW_MS || 0); // optional extra wait to batch more (0: none)
    if (win > 0) await new Promise((r) => setTimeout(r, Math.min(win, 3_000)));
    while (queue.length) await runBatch(queue.splice(0, MAX_LEGS));
  } finally {
    busy = false;
  }
}

async function runBatch(take: Job[]) {
  const q = queueRoute();
  if (!q) { take.forEach((j) => j.fail(new FastError("Instant buys aren't live.", 503))); return; }
  const now = BigInt(Math.floor(Date.now() / 1000));
  // too close to its deadline to land safely: back to its buyer now
  const late = take.filter((j) => j.b.deadline - now < 20n);
  if (late.length) await cancel(late, "This buy waited too long to run");
  let live = take.filter((j) => !late.includes(j)).sort((a, b) => (a.b.stock < b.b.stock ? -1 : a.b.stock > b.b.stock ? 1 : 0));
  if (!live.length) return;
  const { account, w } = executor();
  const c = rh();
  const [gp, rate] = await Promise.all([gasPrice(), weiPerUsdg()]);
  // audit R4B-2: enqueue is public, so a buy made straight on the router could name an unlisted stock or sign a maxCost
  // below what running it costs (UniPad would pay the gas and the CCIP fee and be repaid less). Such buys are never run
  // and never refunded at our gas: they stay queued until their deadline, when the buyer (or anyone) refunds them.
  const listed = new Set((mirrorDeploymentFor(ARC)?.stocks ?? []).filter((x) => x.source === "robinhood").map((x) => getAddress(x.underlying)));
  const soloFees = new Map(await Promise.all([...new Set(live.map((j) => j.b.stock))].map(async (s) => [s, listed.has(getAddress(s)) ? await ccipFee(s) : null] as const)));
  const unpayable = live.filter((j) => {
    const fee = soloFees.get(j.b.stock);
    if (fee == null) return true;
    const gas = legGas(j.b.usdgIn) + EXEC_GAS.lock + EXEC_GAS.base;
    return j.b.maxCost < toUsdg(fee + gas * gp, rate); // a lone buy's real cost at today's prices, no headroom
  });
  unpayable.forEach((j) => j.fail(new FastError("This buy's stock isn't listed or its signed cost doesn't cover running it: it stays refundable to you after its deadline.", 409)));
  live = live.filter((j) => !unpayable.includes(j));
  if (!live.length) return;
  const stocks = [...new Set(live.map((j) => j.b.stock))];
  const fees = new Map(stocks.map((s) => [s, soloFees.get(s)!] as const));
  const nOf = (s: Address) => live.filter((j) => j.b.stock === s).length;
  // each leg's route, fetched together; a leg with no route right now is retried alone
  const built = await Promise.allSettled(live.map(async (j) => {
    const cost = legCost(j.b, nOf(j.b.stock), live.length, fees.get(j.b.stock)!, gp, rate);
    const r = await kyber(j.b.stock, j.b.usdgIn - cost, q.router);
    return { b: tuple(j.b), cost, swap: r.data };
  }));
  const noRoute = live.filter((_, i) => built[i].status === "rejected");
  const legs = built.flatMap((x) => (x.status === "fulfilled" ? [x.value] : []));
  live = live.filter((j) => !noRoute.includes(j));
  for (const j of noRoute) await retryOrCancel(j);
  if (!live.length) return;
  if (noRoute.length) return runBatch(live); // costs depend on the batch's size: re-priced without them
  // the CCIP fees (the vault refunds nothing: the router pays each deposit exactly; the rest comes back to us)
  const value = stocks.filter((s) => nOf(s) > 0).reduce((a, s) => a + (fees.get(s)! * 105n) / 100n, 0n);
  try {
    await c.simulateContract({ account, address: q.router, abi: queueAbi, functionName: "execute", args: [legs], value });
  } catch (e) {
    if (live.length > 1) { for (const j of live) await runBatch([j]); return; } // find the one that can't fill
    feeHits.clear();
    void e;
    return retryOrCancel(live[0]);
  }
  try {
    const h = await relaySend(account, RH.chainId, () => w.writeContract({ chain: null, address: q.router, abi: queueAbi, functionName: "execute", args: [legs], value }));
    const r = await c.waitForTransactionReceipt({ hash: h, timeout: 60_000 });
    if (r.status !== "success") throw new Error("execute reverted");
    live.forEach((j) => j.done(h));
  } catch {
    // reverted or unconfirmed: whatever is still queued on chain is retried (taken ones resolve through their events)
    for (const j of live) await retryOrCancel(j);
  }
  void topUp();
}

async function retryOrCancel(j: Job) {
  const q = queueRoute()!;
  const still = await rh().readContract({ address: q.router, abi: queueAbi, functionName: "pending", args: [j.b.id] }).catch(() => null);
  if (still === `0x${"0".repeat(64)}`) return j.fail(new FastError("This buy already ran (or was refunded).", 409)); // the caller re-reads its events
  if (++j.tries < 3) {
    setTimeout(() => { queue.push(j); void pump(); }, 1_500 * j.tries);
    return;
  }
  await cancel([j], "The stock couldn't be bought at your price");
}

/** The executor's early refund: each buy's whole USDG back to its buyer on Robinhood Chain. */
async function cancel(js: Job[], why: string) {
  const q = queueRoute()!;
  try {
    const { account, w } = executor();
    const h = await relaySend(account, RH.chainId, () => w.writeContract({ chain: null, address: q.router, abi: queueAbi, functionName: "refund", args: [js.map((j) => tuple(j.b))] }));
    await rh().waitForTransactionReceipt({ hash: h, timeout: 60_000 });
  } catch { /* still refundable by anyone after its deadline (the queue keeper does it) */ }
  js.forEach((j) => j.fail(new Refunded(`${why}: your USDG is refunded to your wallet on Robinhood Chain.`, 409)));
}

/** The executor is repaid in USDG and pays in ETH: when its ETH runs low, its USDG goes back to ETH (one swap for many
 *  buys, instead of one per buy as in v5). */
let topping = false;
async function topUp() {
  if (topping) return;
  topping = true;
  try {
    const { account, w } = executor();
    const c = rh();
    const [eth, usdg] = await Promise.all([c.getBalance({ address: account.address }), c.readContract({ address: RH.dollar, abi: erc20Abi, functionName: "balanceOf", args: [account.address] })]);
    if (eth >= MIN_ETH || usdg < 2_000_000n) return;
    const allow = await c.readContract({ address: RH.dollar, abi: erc20Abi, functionName: "allowance", args: [account.address, KYBER] });
    if (allow < usdg) await c.waitForTransactionReceipt({ hash: await relaySend(account, RH.chainId, () => w.writeContract({ chain: null, address: RH.dollar, abi: erc20Abi, functionName: "approve", args: [KYBER, maxUint256] })) });
    const r = await kyberFresh(NATIVE, usdg, account.address);
    await relaySend(account, RH.chainId, () => w.sendTransaction({ chain: null, to: KYBER, data: r.data }));
  } catch { /* next time */ } finally {
    topping = false;
  }
}

// ---------------------------------------------------------------- finding a buy and its execution

const enqueuedEv = queueAbi.find((x) => x.type === "event" && x.name === "Enqueued")!;
const executedEv = queueAbi.find((x) => x.type === "event" && x.name === "Executed")!;
const refundedEv = queueAbi.find((x) => x.type === "event" && x.name === "Refunded")!;

/** The queued buy: by the quote's tag (recent blocks), or from a Robinhood transaction (Relay's fill). */
async function findBuy(router: Address, p: { tag?: Hex; rhTx?: Hex }): Promise<{ b: QBuy; block: bigint } | null> {
  const c = rhLogs();
  if (p.rhTx) {
    const rc = await rh().getTransactionReceipt({ hash: p.rhTx }).catch(() => null);
    if (!rc || rc.status !== "success") return null;
    const l = parseEventLogs({ abi: queueAbi, logs: rc.logs.filter((x) => getAddress(x.address) === router), eventName: "Enqueued" })[0];
    return l ? { b: buyFromLog(l), block: rc.blockNumber } : null;
  }
  const head = await c.getBlockNumber();
  const ls = await c.getLogs({ address: router, event: enqueuedEv, args: { tag: p.tag }, fromBlock: head - 1_999n, toBlock: head }).catch(() => []);
  const l = ls[0] as unknown as (Log & { args: Parameters<typeof buyFromLog>[0]["args"] }) | undefined;
  return l ? { b: buyFromLog(l), block: l.blockNumber! } : null;
}

/** Where a buy that is no longer queued went: its Executed (tx + deposit) or its Refunded, from its enqueue block on. */
async function findOutcome(router: Address, id: bigint, from: bigint): Promise<{ execTx?: Hex; refunded?: boolean } | null> {
  const c = rhLogs();
  const head = await c.getBlockNumber();
  for (let f = from, n = 0; f <= head && n < 15; f += 2_000n, n++) {
    const to = f + 1_999n > head ? head : f + 1_999n;
    const [ex, rf] = await Promise.all([
      c.getLogs({ address: router, event: executedEv, args: { id }, fromBlock: f, toBlock: to }),
      c.getLogs({ address: router, event: refundedEv, args: { id }, fromBlock: f, toBlock: to }),
    ]);
    if (ex[0]) return { execTx: ex[0].transactionHash! };
    if (rf[0]) return { refunded: true };
  }
  return null;
}

/** Deliver a v6 buy: `tag` (from the quote) or `rhTx` (Relay's fill, or an executor transaction: all its deposits).
 *  Runs it first if it is still queued. Idempotent. null = not a v6 buy (the caller tries v5). */
export async function queueDeliver(p: { tag?: Hex; rhTx?: Hex; requestId?: string }): Promise<RouteDelivery | null> {
  const q = queueRoute();
  if (!q) return null;
  let rhTx = p.rhTx;
  // an executor transaction: deliver every deposit in it (the queue keeper's path)
  if (rhTx) {
    const rc = await rh().getTransactionReceipt({ hash: rhTx }).catch(() => null);
    if (rc?.status === "success") {
      const ex = parseEventLogs({ abi: queueAbi, logs: rc.logs.filter((x) => getAddress(x.address) === q.router), eventName: "Executed" });
      if (ex.length) {
        const ids = [...new Set(ex.map((x) => x.args.depositId))];
        const out = [];
        for (const d of ids) out.push(await deliverBatch(rhTx, d));
        return { ...out[0], rhTx };
      }
    }
  }
  let found = p.tag ? await findBuy(q.router, { tag: p.tag }) : null;
  if (!found && p.requestId && /^0x[0-9a-fA-F]{64}$/.test(p.requestId)) {
    const s = await fetch(`${RELAY}/intents/status/v2?requestId=${p.requestId}`, { cache: "no-store" }).then((x) => x.json()).catch(() => null);
    if (s?.status === "refund" || s?.status === "failure") return { status: "refunded", note: "The bridge couldn't run your buy: it refunds your USDC on Arc." };
    if (s?.status === "success" && s?.txHashes?.length) rhTx = s.txHashes[s.txHashes.length - 1] as Hex;
  }
  if (!found && rhTx) found = await findBuy(q.router, { rhTx });
  if (!found) return p.tag ? { status: "pending" } : null;
  const { b, block } = found;
  const still = await rh().readContract({ address: q.router, abi: queueAbi, functionName: "pending", args: [b.id] });
  let execTx: Hex | undefined;
  if (still !== `0x${"0".repeat(64)}`) {
    try {
      execTx = await executeQueued(b);
    } catch (e) {
      if (e instanceof Refunded) return { status: "refunded", note: e.message };
      // someone else ran it in the meantime: read where it went below
    }
  }
  if (!execTx) {
    const o = await findOutcome(q.router, b.id, block);
    if (o?.refunded) return { status: "refunded", note: "Your buy was refunded in USDG to your wallet on Robinhood Chain." };
    if (!o?.execTx) return { status: "pending" };
    execTx = o.execTx;
  }
  const rc = await rh().getTransactionReceipt({ hash: execTx });
  const mine = parseEventLogs({ abi: queueAbi, logs: rc.logs.filter((x) => getAddress(x.address) === q.router), eventName: "Executed" }).find((x) => x.args.id === b.id);
  if (!mine) return { status: "pending" };
  return { ...(await deliverBatch(execTx, mine.args.depositId)), rhTx: execTx };
}

/** Deliver one deposit of an executor transaction to all its buyers (one Arc transaction), 2-of-2. */
function deliverBatch(rhTx: Hex, depositId: bigint): Promise<RouteDelivery> {
  return once(`deliver6:${depositId}`, () => deliverBatchOnce(rhTx, depositId));
}

async function deliverBatchOnce(rhTx: Hex, depositId: bigint): Promise<RouteDelivery> {
  const q = queueRoute()!;
  const a = arc();
  if (await a.readContract({ address: q.courier, abi: courierAbi, functionName: "delivered", args: [depositId] })) return { status: "delivered", depositId: depositId.toString() };
  const c = rh();
  const rc = await c.getTransactionReceipt({ hash: rhTx });
  // the cosigner signs two blocks deep: wait for them here rather than be refused
  for (let i = 0; i < 20 && (await c.getBlockNumber()) < rc.blockNumber + 2n; i++) await new Promise((r) => setTimeout(r, 250));
  const ex = parseEventLogs({ abi: queueAbi, logs: rc.logs.filter((x) => getAddress(x.address) === q.router), eventName: "Executed" }).filter((x) => x.args.depositId === depositId);
  const dep = parseEventLogs({ abi: vaultAbi, logs: rc.logs.filter((x) => getAddress(x.address) === q.vault), eventName: "Deposited" }).find((x) => x.args.depositId === depositId && getAddress(x.args.to) === q.courier);
  if (!ex.length || !dep) throw new FastError("That transaction isn't a UniPad instant buy.");
  const stock = q.dep.stocks.find((s) => s.source === "robinhood" && getAddress(s.underlying) === getAddress(dep.args.token));
  if (!stock) throw new FastError("Not a listed stock.");
  const token = getAddress(stock.token);
  const total = dep.args.amount;
  const legs: BatchLeg[] = ex.map((x) => ({ buyId: x.args.id, to: getAddress(x.args.arcTo), ref: getAddress(x.args.ref), amount: x.args.stockOut }));
  if (legs.reduce((s, l) => s + l.amount, 0n) !== total) throw new FastError("The deposit doesn't match its buys: delivery held for review.", 409);
  const key = fastKey();
  const rk = relayerKey();
  if (!key || !rk) return { status: "ccip", depositId: depositId.toString(), note: `Your real ${stock.symbol} is locked; ${stock.mirrorSymbol} arrives by Chainlink in about 40 minutes.` };
  const signer = privateKeyToAccount(key);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 15 * 60);
  // the cosigner re-reads the Robinhood transaction itself and must name the same legs and total
  const co = await cosignBatch(rhTx, depositId, deadline);
  const same = co.legs.length === legs.length && co.legs.every((l, i) => BigInt(l.buyId) === legs[i].buyId && getAddress(l.to) === legs[i].to && getAddress(l.ref) === legs[i].ref && BigInt(l.amount) === legs[i].amount);
  if (!same || BigInt(co.total) !== total || getAddress(co.token) !== token || BigInt(co.depositId) !== depositId) throw new FastError("The cosigner's reading of the deposit differs: delivery held for review.", 409);
  const sig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: batchInner(ARC, q.courier, token, depositId, total, legs) } }) }, { signer: co.signer, sig: co.courierSig });
  const hubSig = quorumSig({ signer: signer.address, sig: await signer.signMessage({ message: { raw: fastInner(ARC, q.hub, token, q.courier, total, depositId, deadline) } }) }, { signer: co.signer, sig: co.hubSig });
  const relayer = relayerAccount(rk);
  const w = createWalletClient({ account: relayer, transport: fallback(ARC_HOSTS.map((h) => http(h))) });
  const landed = await a.readContract({ address: q.hub, abi: hubAbi, functionName: "landed", args: [depositId] });
  for (const fast of landed ? [false] : [true, false]) {
    const args = [token, depositId, total, legs, sig, deadline, fast ? hubSig : "0x"] as const;
    try {
      await a.simulateContract({ account: relayer, address: q.courier, abi: courierAbi, functionName: "deliver", args });
    } catch {
      continue;
    }
    const h = await relaySend(relayer, ARC, () => w.writeContract({ chain: null, address: q.courier, abi: courierAbi, functionName: "deliver", args }));
    const r = await a.waitForTransactionReceipt({ hash: h, timeout: 60_000 });
    if (r.status === "success") return { status: "delivered", arcTx: h, depositId: depositId.toString() };
    if (await a.readContract({ address: q.courier, abi: courierAbi, functionName: "delivered", args: [depositId] })) return { status: "delivered", depositId: depositId.toString() };
  }
  return { status: "ccip", depositId: depositId.toString(), note: `Your real ${stock.symbol} is locked; ${stock.mirrorSymbol} arrives by Chainlink in about 40 minutes (the instant limit is in use).` };
}
