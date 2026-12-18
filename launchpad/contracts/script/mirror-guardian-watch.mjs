// The GUARDIAN watchdog (owner's call 2026-10-30: a separate key that can only narrow, run here). Every minute:
//   1. anything the OWNER key queued that would widen an instant path (a new guardian, signer quorum, sell router or a
//      cap raise on the hub, the vault or a quorum) is VETOED, unless ops/.../run-live/approve-queued exists (touch it
//      to let your own planned change through, delete it after) - a stolen owner key can't widen anything;
//   3. (v6) every batch delivery on Arc (MirrorBatchCourier.Delivered) must be a leg the queue router executed on
//      Robinhood (MirrorQueueRouter.Executed: same deposit, buy id and buyer, the stock it bought less at most the
//      hub's instant fee). One that isn't (a hijacked signer pair paying someone else) revokes the cosigner;
//   2. every instant SALE's payout is checked on Arc: the USDC must have reached the seller. If one didn't (a hijacked
//      cosigner fed a bad payout id), the cosigner is revoked on both quorums at once - instant trading stops safely,
//      nothing else does - and you are alerted.
// The key can only pause/revoke/lower/cancel: stolen, the worst it does is stop instant trading.
//   node script/mirror-guardian-watch.mjs [--once]
// env: GUARDIAN_KEY_FILE (.secrets/mirrors-guardian.key), MIRROR_APP_FILE, STATE_FILE, TICK_S (60)
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, fallback, http, getAddress, parseAbi, parseEventLogs } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const app = JSON.parse(readFileSync(process.env.MIRROR_APP_FILE || path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8"));
const ops = path.join(contracts, "ops/mirrors-mainnet-2026-10-27/run-live");
const STATE = process.env.STATE_FILE || path.join(ops, "guardian-state.json");
const key = readFileSync(process.env.GUARDIAN_KEY_FILE || path.join(contracts, ".secrets/mirrors-guardian.key"), "utf8").match(/0x[0-9a-fA-F]{64}/)[0];
const me = privateKeyToAccount(key);
const COSIGNER = getAddress("0x46e9Eebb191B9b4a040D463DC3248142e5E0eEC7");
const ARC_HOSTS = ["https://arc.drpc.org", "https://rpc.mainnet.arc.io"];
const RH_RPC = process.env.RH_RPC_URL || "https://robinhood.drpc.org";
const arcChain = { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: ARC_HOSTS } } };
const rhChain = { id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RH_RPC] } } };
const arc = createPublicClient({ chain: arcChain, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 3 }))) });
const rh = createPublicClient({ chain: rhChain, transport: fallback([RH_RPC, "https://4663.rpc.thirdweb.com", "https://rpc.mainnet.chain.robinhood.com"].map((h) => http(h, { retryCount: 2 }))) });
// log scans: the official RPC takes 2,000-block ranges; drpc's free plan refuses them ("ranges over 10000 blocks")
const rhLogs = createPublicClient({ chain: rhChain, transport: fallback(["https://rpc.mainnet.chain.robinhood.com", "https://4663.rpc.thirdweb.com"].map((h) => http(h, { retryCount: 2 }))) });
const arcW = createWalletClient({ account: me, chain: arcChain, transport: fallback(ARC_HOSTS.map((h) => http(h))) });
const rhW = createWalletClient({ account: me, chain: rhChain, transport: fallback([http(RH_RPC)]) });

const HUB = getAddress(app.hubs.robinhood), VAULT = getAddress(app.reserves.robinhood.vault), SELLR = getAddress(app.sellRouter);
const QARC = getAddress(app.quorum.arc), QRH = getAddress(app.quorum.robinhood);
const tokens = Object.values(app.assets).map((a) => ({ token: getAddress(a.token), underlying: getAddress(a.underlying) }));
const hubAbi = parseAbi(["function pendingGuardianAt() view returns (uint256)", "function pendingFastSignerAt() view returns (uint256)", "function pendingFastFeeAt() view returns (uint256)", "function pendingFastCapAt(address) view returns (uint256)", "function cancelQueued(address token)", "function guardian() view returns (address)"]);
const vaultAbi = parseAbi(["function pendingGuardianAt() view returns (uint256)", "function pendingFastSignerAt() view returns (uint256)", "function pendingFastToAt() view returns (uint256)", "function pendingFastCapAt(address) view returns (uint256)", "function cancelQueued(address token)", "function guardian() view returns (address)"]);
const qAbi = parseAbi(["function pendingAt() view returns (uint256)", "function pendingGuardianAt() view returns (uint256)", "function cancelPending()", "function revoke(address signer)", "function isSigner(address) view returns (bool)"]);
const sweptEv = parseAbi(["event Swept(address token, address to, uint256 amount)"])[0];
const FEE_TO = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444"); // the only wallet the sell fees may be swept to
const SWEEP_FROM = 101_900_000n; // before the v5 sell router existed
/** Fees the sell router earned (its Sold events: usdgOut above the signed payout) vs USDG it paid out (Swept). */
async function feeLedger() {
  const head = await rhLogs.getBlockNumber();
  let earned = 0n, swept = 0n;
  for (let f = SWEEP_FROM; f <= head; f += 250_000n) {
    const t = f + 249_999n > head ? head : f + 249_999n;
    for (const l of await rhLogs.getLogs({ address: SELLR, event: soldEv, fromBlock: f, toBlock: t })) earned += l.args.usdgOut - l.args.minUsdg;
    for (const l of await rhLogs.getLogs({ address: SELLR, event: sweptEv, fromBlock: f, toBlock: t })) if (getAddress(l.args.to) === FEE_TO) swept += l.args.amount;
  }
  return { earned, swept };
}
const soldEv = parseAbi(["event Sold(uint64 indexed nonce, address indexed token, address indexed payee, uint256 amount, uint256 usdgOut, uint256 minUsdg, bytes32 relayId, bool fast)"])[0];
const USDC_ARC = getAddress("0x3600000000000000000000000000000000000000");
const transferEv = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const alert = (msg) => { log("ALERT:", msg); execFile("osascript", ["-e", `display notification ${JSON.stringify(msg)} with title "UniPad guardian"`], () => {}); };
const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { rhFrom: null, sales: {} });

async function send(w, c, address, abi, functionName, args, what) {
  const { request } = await c.simulateContract({ account: me, address, abi, functionName, args });
  const h = await w.writeContract(request);
  const rc = await c.waitForTransactionReceipt({ hash: h });
  log(`${what}: ${rc.status} ${h}`);
}

async function vetoQueued() {
  if (existsSync(path.join(ops, "approve-queued"))) return;
  const safe = async (what, f) => { try { await f(); } catch (e) { log(`${what} check failed:`, e.shortMessage || e.message); } };
  await safe("hub", vetoHub);
  await safe("vault", vetoVault);
  await safe("quorums", vetoQuorums);
  await safe("limits", vetoLimits);
}

async function vetoHub() {
  const hubQ = await Promise.all(["pendingGuardianAt", "pendingFastSignerAt", "pendingFastFeeAt"].map((f) => arc.readContract({ address: HUB, abi: hubAbi, functionName: f })));
  for (const t of tokens) {
    const caps = await arc.readContract({ address: HUB, abi: hubAbi, functionName: "pendingFastCapAt", args: [t.token] });
    if (hubQ.some((x) => x > 0n) || caps > 0n) { alert(`owner change queued on the hub (${t.token}): vetoed`); await send(arcW, arc, HUB, hubAbi, "cancelQueued", [t.token], "hub veto"); hubQ.fill(0n); }
  }
}

async function vetoVault() {
  const vQ = await Promise.all(["pendingGuardianAt", "pendingFastSignerAt", "pendingFastToAt"].map((f) => rh.readContract({ address: VAULT, abi: vaultAbi, functionName: f })));
  for (const t of tokens) {
    const caps = await rh.readContract({ address: VAULT, abi: vaultAbi, functionName: "pendingFastCapAt", args: [t.underlying] });
    if (vQ.some((x) => x > 0n) || caps > 0n) { alert(`owner change queued on the vault (${t.underlying}): vetoed`); await send(rhW, rh, VAULT, vaultAbi, "cancelQueued", [t.underlying], "vault veto"); vQ.fill(0n); }
  }
}

const bucketAbi = parseAbi([
  "function mintLimit(address) view returns (uint128 capacity, uint128 tokens, uint96 rate, uint64 last, bool set, uint128 pendingCapacity, uint96 pendingRate, uint64 pendingAt)",
  "function releaseLimit(address) view returns (uint128 capacity, uint128 tokens, uint96 rate, uint64 last, bool set, uint128 pendingCapacity, uint96 pendingRate, uint64 pendingAt)",
  "function payoutLimit() view returns (uint128 capacity, uint128 tokens, uint96 rate, uint64 last, bool set, uint128 pendingCapacity, uint96 pendingRate, uint64 pendingAt)",
  "function tightenMintLimit(address token, uint128 capacity, uint96 ratePerSec)",
  "function tightenReleaseLimit(address token, uint128 capacity, uint96 ratePerSec)",
  "function cancelPayoutLimitRaise()",
]);

/** Queued LOOSENINGS of the hub mint limit, vault release limit and sell payout limit: vetoed (audit F3). */
async function vetoLimits() {
  for (const t of tokens) {
    const m = await arc.readContract({ address: HUB, abi: bucketAbi, functionName: "mintLimit", args: [t.token] });
    if (m[7] > 0n) { alert(`mint-limit raise queued for ${t.token}: vetoed`); await send(arcW, arc, HUB, bucketAbi, "tightenMintLimit", [t.token, m[0], m[2]], "mint-limit veto"); }
    const v = await rh.readContract({ address: VAULT, abi: bucketAbi, functionName: "releaseLimit", args: [t.underlying] });
    if (v[7] > 0n) { alert(`release-limit raise queued for ${t.underlying}: vetoed`); await send(rhW, rh, VAULT, bucketAbi, "tightenReleaseLimit", [t.underlying, v[0], v[2]], "release-limit veto"); }
  }
  const p = await rh.readContract({ address: SELLR, abi: bucketAbi, functionName: "payoutLimit" });
  if (p[7] > 0n) { alert("sell payout-limit raise queued: vetoed"); await send(rhW, rh, SELLR, bucketAbi, "cancelPayoutLimitRaise", [], "payout-limit veto"); }
}

// The ONE signer change let through: restoring exactly the known pair (this cosigner + the server's fast signer, 2 of 2)
// after a revoke (2026-10-30: a rule mismatch made this watchdog revoke the cosigner over a $0.40 sale). Read from the
// SignersQueued event whose pendingAt is the one pending now; anything else queued is vetoed as before.
const RESTORE_PAIR = [COSIGNER, getAddress("0xB824570c64F0364020b105C2E74fd3889140629c")].map((x) => x.toLowerCase()).sort().join(",");
const queuedEv = parseAbi(["event SignersQueued(address[] signers, uint256 threshold, uint256 at)"])[0];
const arcLogs = createPublicClient({ chain: arcChain, transport: fallback(["https://rpc.mainnet.arc.io", "https://arc.drpc.org"].map((h) => http(h, { retryCount: 2 }))) });
async function isRestore(c0, q, at) {
  const c = c0 === arc ? arcLogs : rhLogs; // official RPCs take 1,000-block log ranges
  const head = await c.getBlockNumber();
  for (let to = head, n = 0; n < 60; n++, to -= 1_000n) { // ~2 days of Arc blocks would be far more; the queue is fresh when first seen
    const ls = await c.getLogs({ address: q, event: queuedEv, fromBlock: to - 999n, toBlock: to });
    const l = ls[ls.length - 1];
    if (l) return l.args.at === at && l.args.threshold === 2n && l.args.signers.map((x) => x.toLowerCase()).sort().join(",") === RESTORE_PAIR;
  }
  return false;
}
async function vetoQuorums() {
  for (const [c, w, q] of [[arc, arcW, QARC], [rh, rhW, QRH]]) {
    const [a, g] = await Promise.all([c.readContract({ address: q, abi: qAbi, functionName: "pendingAt" }), c.readContract({ address: q, abi: qAbi, functionName: "pendingGuardianAt" })]);
    // the restore: let it apply. An RPC failure skips this tick (never cancels it): a bad queue is still vetoed next tick,
    // well inside its 2-day wait
    if (a > 0n && g === 0n) { const r = await isRestore(c, q, a).catch(() => null); if (r === null || r) continue; }
    if (a > 0n || g > 0n) { alert(`signer-set change queued on quorum ${q}: vetoed`); await send(w, c, q, qAbi, "cancelPending", [], "quorum veto"); }
  }
}

async function checkSales(st) {
  const head = (await rhLogs.getBlockNumber()) - 3n; // the log host's own head, a margin back (a lagging host refuses ranges past it)
  let from = st.rhFrom === null ? head - 20_000n : BigInt(st.rhFrom);
  for (; from <= head; from += 2_000n) { // RPC log-range limits
    const to = from + 1_999n > head ? head : from + 1_999n;
    // a fee sweep (2-of-2 payout to the owner wallet) may never take more than the sales earned: more = sellers' money
    for (const l of await rhLogs.getLogs({ address: SELLR, event: sweptEv, fromBlock: from, toBlock: to })) {
      const k = `sweep:${l.transactionHash}:${l.logIndex}`;
      if ((st.sweeps ??= {})[k] || getAddress(l.args.to) !== FEE_TO) continue;
      const { earned, swept } = await feeLedger(); // an RPC error throws: the tick is retried, never read as a breach
      if (swept > earned) await revoke(`fee sweep ${l.transactionHash} took ${swept} of ${earned} earned`);
      st.sweeps[k] = Date.now(); // kept apart from st.sales (those are payouts being checked)
    }
    for (const l of await rhLogs.getLogs({ address: SELLR, event: soldEv, fromBlock: from, toBlock: to })) {
      const k = `${l.transactionHash}:${l.logIndex}`;
      if (st.sales[k]) continue;
      // a Relay request may pay ONE sale: a repeat means a payout id was reused (audit F4)
      if ((st.seenRids ??= {})[l.args.relayId]) { await revoke(`payout id reused by sale ${l.transactionHash}`); continue; }
      st.seenRids[l.args.relayId] = Date.now();
      // the signed minimum must be (nearly) what the sale fetched: a tiny minimum would leave the proceeds behind (F2)
      // (owner 2026-10-31: the 4% sell fee is signed into it, so 95% = 4% fee + 0.2% slippage room + slack)
      if (l.args.minUsdg * 100n < l.args.usdgOut * 95n) { await revoke(`sale ${l.transactionHash} signed a minimum far below what it fetched`); }
      st.sales[k] = { rid: l.args.relayId, payee: l.args.payee, usdg: l.args.minUsdg.toString(), at: Date.now(), tx: l.transactionHash };
    }
  }
  st.rhFrom = (head + 1n).toString();
  for (const [k, s] of Object.entries(st.sales)) {
    const rid = s.rid;
    // the Sold event carries Relay's DEPOSIT id, which the status API doesn't know: the request is found by the sale's
    // own transaction (the deposit), then read like any status (status + destination tx hashes)
    const q = await fetch(`https://api.relay.link/requests/v2?hash=${s.tx}`).then((x) => x.json()).catch(() => null);
    const req = q?.requests?.[0];
    const r = req ? { status: req.status, txHashes: (req.data?.outTxs ?? []).map((t) => t.hash) } : null;
    void rid;
    // a refund or failure is never trusted (its refund address came with the payout id): treated as a misdirected payout
    if (r?.status === "refund" || r?.status === "failure") { if (await revoke(`sale ${s.tx}: Relay reports ${r.status}`)) delete st.sales[k]; continue; }
    if (r?.status !== "success") {
      if (Date.now() - s.at > 30 * 60_000) alert(`sale ${s.tx}: Relay payout still ${r?.status ?? "unknown"} after 30 min`);
      continue;
    }
    const dest = r.txHashes?.[r.txHashes.length - 1];
    if (!dest) continue; // no destination tx yet: retried next tick
    const rc = await arc.getTransactionReceipt({ hash: dest }).catch(() => null);
    const tx = await arc.getTransaction({ hash: dest }).catch(() => null);
    if (!rc || !tx) continue; // an RPC hiccup is never read as "unpaid" (audit F5): retried next tick
    // only REAL USDC: Transfer logs from the USDC contract itself (anyone can emit a lookalike event), or a native
    // transfer straight to the seller; the larger of the two (a native transfer may also log one)
    let erc = 0n;
    if (rc) for (const t of parseEventLogs({ abi: transferEv, logs: rc.logs.filter((l) => getAddress(l.address) === USDC_ARC), eventName: "Transfer" })) if (getAddress(t.args.to) === getAddress(s.payee)) erc += t.args.value;
    const native = tx && tx.to && getAddress(tx.to) === getAddress(s.payee) ? tx.value / 10n ** 12n : 0n; // 18 dp -> 6 dp
    const paid = erc > native ? erc : native;
    // due = the signed minimum the router deposited, less Relay's fee (<= 3%)
    // the SAME floor the cosigner signs to (99%, or 0.05 USDC on a small sale), with 2 points / 0.01 USDC of slack
    if (paid * 100n >= BigInt(s.usdg) * 97n || BigInt(s.usdg) - paid <= 60_000n) { delete st.sales[k]; continue; }
    if (await revoke(`SALE PAYOUT MISMATCH ${s.tx} (paid ${paid}, due ~${s.usdg})`)) delete st.sales[k];
  }
}

/** The seller wasn't (provably) paid: whoever supplied that payout id is not trusted -> revoke the cosigner everywhere. */
/** @returns true once the cosigner is out of BOTH quorums (the sale is only dropped then: a failed revoke is retried). */
async function revoke(why) {
  alert(`${why}: revoking the cosigner; instant trading stops until you review`);
  let ok = true;
  for (const [c, w, q] of [[arc, arcW, QARC], [rh, rhW, QRH]]) {
    try {
      if (await c.readContract({ address: q, abi: qAbi, functionName: "isSigner", args: [COSIGNER] })) await send(w, c, q, qAbi, "revoke", [COSIGNER], "revoke cosigner");
      if (await c.readContract({ address: q, abi: qAbi, functionName: "isSigner", args: [COSIGNER] })) ok = false;
    } catch (e) { ok = false; alert(`REVOKE FAILED on ${q}: ${e.shortMessage || e.message} - retrying; revoke by hand if it persists`); }
  }
  return ok;
}

// ---- v6: batch deliveries against the router's executions
const QUEUE = app.queueRouter ? getAddress(app.queueRouter) : null, BATCH = app.batchCourier ? getAddress(app.batchCourier) : null;
const executedEv = parseAbi(["event Executed(uint64 indexed id, uint64 indexed depositId, address indexed arcTo, address stock, address ref, uint256 usdgIn, uint256 cost, uint256 stockOut)"])[0];
const deliveredEv = parseAbi(["event Delivered(uint64 indexed depositId, uint64 indexed buyId, address indexed to, address token, uint256 amount, bool fast)"])[0];
const rescuedEv = parseAbi(["event Rescued(uint64 indexed depositId, address token, address to, uint256 amount)"])[0];
async function checkBatches(st) {
  if (!QUEUE || !BATCH) return;
  st.q ??= { rhFrom: null, arcFrom: null, legs: {}, open: {} };
  const q = st.q;
  // Robinhood first: every executed leg, by deposit
  const rhHead = (await rhLogs.getBlockNumber()) - 3n;
  for (let f = q.rhFrom === null ? rhHead - 20_000n : BigInt(q.rhFrom); f <= rhHead; f += 2_000n) {
    const t = f + 1_999n > rhHead ? rhHead : f + 1_999n;
    for (const l of await rhLogs.getLogs({ address: QUEUE, event: executedEv, fromBlock: f, toBlock: t })) {
      (q.legs[l.args.depositId.toString()] ??= {})[l.args.id.toString()] = { to: l.args.arcTo, out: l.args.stockOut.toString() };
    }
    q.rhFrom = (t + 1n).toString();
  }
  // then Arc: each delivered leg must be one of them
  const arcHead = (await arcLogs.getBlockNumber()) - 2n;
  for (let f = q.arcFrom === null ? arcHead - 20_000n : BigInt(q.arcFrom); f <= arcHead; f += 1_000n) {
    const t = f + 999n > arcHead ? arcHead : f + 999n;
    for (const l of await arcLogs.getLogs({ address: BATCH, event: deliveredEv, fromBlock: f, toBlock: t })) q.open[`${l.transactionHash}:${l.logIndex}`] = { d: l.args.depositId.toString(), b: l.args.buyId.toString(), to: l.args.to, amount: l.args.amount.toString(), at: Date.now() };
    for (const l of await arcLogs.getLogs({ address: BATCH, event: rescuedEv, fromBlock: f, toBlock: t })) alert(`batch courier rescue of deposit ${l.args.depositId} to ${l.args.to} (quorum-signed): check it`);
    q.arcFrom = (t + 1n).toString();
  }
  for (const [k, v] of Object.entries(q.open)) {
    const leg = q.legs[v.d]?.[v.b];
    if (!leg) {
      // the Robinhood scan runs first, so a missing leg is a delivery nobody executed; 15 min of slack for RPC lag
      if (Date.now() - v.at > 15 * 60_000 && (await revoke(`batch delivery ${k} (deposit ${v.d}, buy ${v.b}) has no execution on Robinhood`))) delete q.open[k];
      continue;
    }
    const out = BigInt(leg.out), amt = BigInt(v.amount);
    // the hub's instant fee (<= 1%) may come off; never more than the leg bought, never to anyone else
    if (getAddress(leg.to) !== getAddress(v.to) || amt > out || amt * 100n < out * 99n) {
      if (await revoke(`BATCH DELIVERY MISMATCH ${k}: paid ${amt} to ${v.to}, executed ${out} for ${leg.to}`)) delete q.open[k];
      continue;
    }
    delete q.open[k];
  }
}

async function tick() {
  const st = load();
  await vetoQueued().catch((e) => log("veto check failed:", e.shortMessage || e.message));
  await checkSales(st).catch((e) => log("sale check failed:", e.shortMessage || e.message));
  await checkBatches(st).catch((e) => log("batch check failed:", e.shortMessage || e.message));
  writeFileSync(STATE, JSON.stringify(st, null, 1));
}

log(`guardian watchdog ${me.address}: hub ${HUB}, vault ${VAULT}, quorums ${QARC} / ${QRH}`);
for (;;) {
  await tick();
  if (process.argv.includes("--once")) break;
  await new Promise((r) => setTimeout(r, Number(process.env.TICK_S || 60) * 1000));
}
