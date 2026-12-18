// Also finishes every instant SELL that couldn't run at once (past the vault's fast cap, no route for a moment): scans
// the hub's Redeemed events on Arc naming the sell router and asks /api/mirror/route-sell to sell each unsold burn
// (fast while the vault still can, else once its CCIP release has landed at the router).
// v6: also runs every queued buy the app hasn't (MirrorQueueRouter Enqueued still pending: the app executes it, or
// refunds it to its buyer once it can't) and delivers every executed deposit the batch courier hasn't (Locked).
// Delivers every instant buy that wasn't delivered at once (past the hub's fast cap the CCIP mint lands at the
// courier ~40 min later; or the buyer closed the page): scans MirrorBuyRouter's Routed events on Robinhood Chain and
// asks the app's /api/mirror/route-deliver (idempotent, it re-checks everything) for each one the courier hasn't
// delivered. Holds no key.
//   node script/mirror-courier-sweeper.mjs [--once]
// env: MIRROR_APP_FILE (default web/lib/generated/mirrors-mainnet.json), DELIVER_URL
//      (default https://starkpad-fun.fly.dev/launchpad/api/mirror/route-deliver), STATE_FILE, TICK_S (60)
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, http, fallback, parseAbi, getAddress } = req("viem");

const app = JSON.parse(readFileSync(process.env.MIRROR_APP_FILE || path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8"));
const URL_ = process.env.DELIVER_URL || "https://starkpad-fun.fly.dev/launchpad/api/mirror/route-deliver";
const STATE = process.env.STATE_FILE || path.join(contracts, "ops/mirrors-mainnet-2026-10-27/sweeper-state.json");
const TICK = Number(process.env.TICK_S || 60) * 1000;
const rh = createPublicClient({ transport: fallback(["https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com", "https://rpc.mainnet.chain.robinhood.com"].map((h) => http(h, { retryCount: 2 }))) });
const arc = createPublicClient({ transport: fallback(["https://arc.drpc.org", "https://rpc.mainnet.arc.io"].map((h) => http(h, { retryCount: 3 }))) });
// log scans: the official RPCs take 2,000-block ranges; drpc's free plan refuses them ("ranges over 10000 blocks")
const rhLogs = createPublicClient({ transport: fallback(["https://rpc.mainnet.chain.robinhood.com", "https://4663.rpc.thirdweb.com"].map((h) => http(h, { retryCount: 2 }))) });
const arcLogs = createPublicClient({ transport: fallback(["https://rpc.mainnet.arc.io", "https://arc.drpc.org"].map((h) => http(h, { retryCount: 3, retryDelay: 800 }))) });
const routed = parseAbi(["event Routed(uint64 indexed depositId, address indexed stock, address indexed arcTo, uint256 usdgIn, uint256 stockOut, address ref)"])[0];
const courierAbi = parseAbi(["function delivered(uint64) view returns (bool)"]);
const ROUTER = getAddress(app.buyRouter), COURIER = getAddress(app.courier);
const SELLER = getAddress(app.sellRouter), HUB = getAddress(app.hubs.robinhood), VAULT = getAddress(app.reserves.robinhood.vault);
const SELL_URL = URL_.replace(/route-deliver$/, "route-sell");
const redeemed = parseAbi(["event Redeemed(address indexed token, address indexed from, bytes32 dest, uint256 amount, uint64 nonce, bytes32 messageId)"])[0];
const QUEUE = app.queueRouter ? getAddress(app.queueRouter) : null, BATCH = app.batchCourier ? getAddress(app.batchCourier) : null;
const enqueuedEv = parseAbi(["event Enqueued(uint64 indexed id, bytes32 indexed tag, address indexed arcTo, address stock, address refundTo, address ref, uint96 usdgIn, uint96 minStock, uint96 maxCost, uint64 deadline)"])[0];
const lockedEv = parseAbi(["event Locked(uint64 indexed depositId, address indexed stock, uint256 amount, uint256 legs, uint256 ccipFee)"])[0];
const queueAbi = parseAbi(["function pending(uint64) view returns (bytes32)"]);
const ZERO32 = "0x" + "0".repeat(64);
const sellAbi = parseAbi(["function sold(uint64) view returns (bool)", "function ccipReleased(uint64) view returns (bool)"]);
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { from: null, open: {} });

async function tick() {
  const st = load();
  // heads from the SAME host the logs are read from, 3 blocks back: a host a block behind another refuses a range that
  // ends past its own head ("requested data not available"), which failed ~1 tick in 3 (measured 2026-10-31)
  const head = (await rhLogs.getBlockNumber()) - 3n;
  let from = st.from === null ? BigInt(process.env.FROM_BLOCK || app.buyRouterBlock || head - 20_000n) : BigInt(st.from);
  for (; from <= head; from += 2_000n) { // RPC log-range limits
    const to = from + 1_999n > head ? head : from + 1_999n;
    for (const l of await rhLogs.getLogs({ address: ROUTER, event: routed, fromBlock: from, toBlock: to })) st.open[l.args.depositId.toString()] = l.transactionHash;
  }
  st.from = (head + 1n).toString();
  for (const [id, tx] of Object.entries(st.open)) {
    if (await arc.readContract({ address: COURIER, abi: courierAbi, functionName: "delivered", args: [BigInt(id)] })) { delete st.open[id]; continue; }
    const r = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rhTx: tx, depositId: id }) }).then((x) => x.json()).catch((e) => ({ error: e.message }));
    log(`deposit ${id} (${tx}): ${r.status ?? r.error}${r.arcTx ? ` ${r.arcTx}` : ""}`);
    if (r.status === "delivered" && r.depositId === id) delete st.open[id];
  }
  // v6: queued buys still pending, executed deposits not yet delivered
  if (QUEUE && BATCH) {
    st.q ??= { from: null, enq: {}, locked: {} };
    for (let f = st.q.from === null ? head - 20_000n : BigInt(st.q.from); f <= head; f += 2_000n) {
      const to = f + 1_999n > head ? head : f + 1_999n;
      for (const l of await rhLogs.getLogs({ address: QUEUE, event: enqueuedEv, fromBlock: f, toBlock: to })) st.q.enq[l.args.id.toString()] = l.transactionHash;
      for (const l of await rhLogs.getLogs({ address: QUEUE, event: lockedEv, fromBlock: f, toBlock: to })) st.q.locked[l.args.depositId.toString()] = l.transactionHash;
      st.q.from = (to + 1n).toString();
    }
    for (const [id, tx] of Object.entries(st.q.enq)) {
      if ((await rh.readContract({ address: QUEUE, abi: queueAbi, functionName: "pending", args: [BigInt(id)] })) === ZERO32) { delete st.q.enq[id]; continue; }
      const r = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rhTx: tx }) }).then((x) => x.json()).catch((e) => ({ error: e.message }));
      log(`queued buy ${id} (${tx}): ${r.status ?? r.error}${r.arcTx ? ` ${r.arcTx}` : ""}`);
    }
    for (const [d, tx] of Object.entries(st.q.locked)) {
      if (await arc.readContract({ address: BATCH, abi: courierAbi, functionName: "delivered", args: [BigInt(d)] })) { delete st.q.locked[d]; continue; }
      const r = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rhTx: tx }) }).then((x) => x.json()).catch((e) => ({ error: e.message }));
      log(`batch deposit ${d} (${tx}): ${r.status ?? r.error}${r.arcTx ? ` ${r.arcTx}` : ""}`);
    }
  }
  // sells
  st.sells ??= {};
  const ahead = (await arcLogs.getBlockNumber()) - 3n;
  let af = st.arcFrom === undefined ? ahead - 20_000n : BigInt(st.arcFrom);
  // 100-block steps: arc.io rate-limits this machine and its fallback (dRPC free plan) takes ~100-block ranges only
  // (measured 2026-10-31); progress is saved per step, so a failed tick resumes where it stopped
  for (; af <= ahead; af += 100n) {
    const to = af + 99n > ahead ? ahead : af + 99n;
    for (const l of await arcLogs.getLogs({ address: HUB, event: redeemed, fromBlock: af, toBlock: to })) {
      if (BigInt(l.args.dest) === BigInt(SELLER)) st.sells[l.args.nonce.toString()] = l.transactionHash;
    }
    st.arcFrom = (to + 1n).toString();
    writeFileSync(STATE, JSON.stringify(st, null, 1));
  }
  for (const [n, tx] of Object.entries(st.sells)) {
    if (await rh.readContract({ address: SELLER, abi: sellAbi, functionName: "sold", args: [BigInt(n)] })) { delete st.sells[n]; continue; }
    const landed = await rh.readContract({ address: VAULT, abi: sellAbi, functionName: "ccipReleased", args: [BigInt(n)] });
    const r = await fetch(SELL_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ arcTx: tx, nonce: n, landed }) }).then((x) => x.json()).catch((e) => ({ error: e.message }));
    log(`sale ${n} (${tx}${landed ? ", landed" : ""}): ${r.status ?? r.error}${r.rhTx ? ` ${r.rhTx}` : ""}`);
    if (r.status === "sold" && r.nonce === n) delete st.sells[n];
  }
  writeFileSync(STATE, JSON.stringify(st, null, 1));
}

log(`courier sweeper: router ${ROUTER}, courier ${COURIER}, via ${URL_}`);
for (;;) {
  await tick().catch((e) => log("tick failed:", e.shortMessage || e.message, String(e.details ?? "").slice(0, 120), String(e.metaMessages?.[1] ?? "").slice(0, 160)));
  if (process.argv.includes("--once")) break;
  await new Promise((r) => setTimeout(r, TICK));
}
