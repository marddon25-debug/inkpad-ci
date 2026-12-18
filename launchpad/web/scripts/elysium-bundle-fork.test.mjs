// ELYSIUM BUNDLE ON A MAINNET FORK (opt-in: ELYSIUM_FORK=1; anvil + network). The REAL Elysium bundle stack
// (lib/client/bundle/elysiumAdapter.ts → evmAdapter.ts, elysiumEngine.ts resumeFromHub, holderRewards.ts claims) runs
// against `anvil --fork-url https://boxa.club/api/rpc` behind the same simulated relay as elysium-bundle-send.test.mjs
// (relay accept rules, -32005, nonce gap, direct path). Token data comes from ElysPad's live indexer (GET only). Nothing
// is ever sent anywhere but the local fork: any other POST throws. Prints timings per phase (FORK_N wallets, default 20).
//   ELYSIUM_FORK=1 node --experimental-strip-types --test scripts/elysium-bundle-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import net from "node:net";
import { keccak256, parseTransaction, recoverTransactionAddress, numberToHex, erc20Abi, encodeFunctionData, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const skip = process.env.ELYSIUM_FORK === "1" ? false : "set ELYSIUM_FORK=1 (forks Elysium mainnet with anvil)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`
const W = "const s=async()=>{throw new Error('no browser wallet in this test')};export const sendTransaction=s,waitForTransactionReceipt=s,switchChain=s,readContract=s,signMessage=s,writeContract=s,getBalance=s,simulateContract=s;export const getAccount=()=>({});";
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};" };
export async function resolve(spec, ctx, next) {
  if (STUB[spec]) return { url: "data:text/javascript," + encodeURIComponent(STUB[spec]), shortCircuit: true };
  return next(spec, ctx);
}`));

const ELYSPAD = "0x75fd3a84395a642597447126846ae00d58f10d57";
const EACC = "0xedb963ed6efe231f6327c87a42ed49abe2447afa"; // a v3 pool against WHYPE
const RELAY = "https://elyspad-api.fly.dev/rpc";
const E18 = 10n ** 18n;
const N = Number(process.env.FORK_N || 20);
/** How long a relay post takes to land (mainnet ~12 s; FORK_POST_MS=12000 for real timings). 0 = per-tx 250 ms (old sim). */
const POST_MS = Number(process.env.FORK_POST_MS ?? 3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil, ANVIL;
const origFetch = globalThis.fetch;
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
  return j.result;
}
const count = async (a) => Number(BigInt(await raw("eth_getTransactionCount", [a, "latest"])));
const balance = async (a) => BigInt(await raw("eth_getBalance", [a, "latest"]));
const tokensOf = async (t, a) => BigInt(await raw("eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const rpcErr = (code, message, data) => Object.assign(new Error(message), { rpc: { code, message, ...(data ? { data } : {}) } });
class Sim {
  reset() {
    this.relayMs = 250; this.directMs = 900; this.relayOk = true;
    this.busy = 0; this.directFail = 0; this.unreachable = false;
    this.held = new Map(); this.bySender = new Map(); this.log = []; this.post = null; this.posts = 0; this.lastAccept = 0; this.holding = 0;
  }
  constructor() { this.reset(); this.q = Promise.resolve(); }
  async check(raw0, tx, from) {
    const fee = (tx.maxFeePerGas ?? tx.gasPrice ?? 0n) * (tx.gas ?? 0n);
    return (await balance(from)) >= (tx.value ?? 0n) + fee;
  }
  /** ElysPad's relay: relay.mjs submit(), the parts a client can hit. */
  async relay(r, seq) {
    const tx = parseTransaction(r), from = (await recoverTransactionAddress({ serializedTransaction: r })).toLowerCase(), hash = keccak256(r);
    if (this.held.has(hash)) return hash;
    if (this.busy > 0) { this.busy--; throw rpcErr(-32005, "The Elysium relay is busy. Try again in a minute.", { retryable: true, retryAfterMs: 120 }); }
    if (!this.relayOk) throw rpcErr(-32005, "Elysium relay unavailable right now. Nothing was sent; try again shortly.", { retryable: true, retryAfterMs: 5000 });
    const onChain = await count(from);
    const nextOf = () => { const mine = this.bySender.get(from); return mine != null && mine >= onChain ? mine + 1 : onChain; };
    let next = nextOf();
    // as lib/relay.mjs (2026-11-08): a burst's nonce N+1 may arrive a moment before N; wait briefly for N
    for (const until = Date.now() + 3_000; tx.nonce > next && Date.now() < until; next = nextOf()) await sleep(25);
    const mine = this.bySender.get(from);
    if (tx.nonce > next) throw rpcErr(-32000, `nonce gap: your wallet numbered this transaction ${tx.nonce}, but Elysium's next for this address is ${next} - it was numbered after transactions that never landed. In MetaMask: Settings → Advanced → Clear activity tab data, then send again.`);
    if (!(await this.check(r, tx, from))) throw rpcErr(-32000, "Not enough HYPE on Elysium for this transaction and its gas.");
    this.bySender.set(from, Math.max(mine ?? -1, tx.nonce));
    return this.hold(r, hash, from, tx.nonce, this.relayMs, "relay", seq);
  }
  /** The public node (boxa's rpc-live through unipad.club's /api/elysium/rpc?direct=1): geth-like pool checks. */
  async direct(r) {
    if (this.directFail > 0) { this.directFail--; throw Object.assign(rpcErr(-32603, "Elysium RPC request failed."), { status: 502 }); }
    const tx = parseTransaction(r), from = (await recoverTransactionAddress({ serializedTransaction: r })).toLowerCase(), hash = keccak256(r);
    if (this.held.has(hash)) throw rpcErr(-32000, "already known");
    if (tx.nonce < (await count(from))) throw rpcErr(-32000, "nonce too low");
    if ([...this.held.values()].some((h) => h.from === from && h.nonce === tx.nonce)) throw rpcErr(-32000, "replacement transaction underpriced");
    if (!(await this.check(r, tx, from))) throw rpcErr(-32000, "insufficient funds for gas * price + value");
    return this.hold(r, hash, from, tx.nonce, this.directMs, "direct");
  }
  hold(r, hash, from, nonce, ms, via, seq) {
    const rec = { raw: r, hash, from, nonce, via, seq, status: "held", at: Date.now() };
    this.held.set(hash, rec); this.log.push(rec);
    this.lastAccept = Date.now();
    if (via === "relay" && POST_MS) {
      // the real relay (lib/relay.mjs): sends within 120 ms go out as ONE inbox post, which lands ~POST_MS later with its
      // txs executed in the order they were enqueued (a later nonce ahead of an earlier one is dropped)
      // ...and, as lib/relay.mjs since 2026-11-08, a burst request is HELD until all of it is in, then closed as one post
      if (!this.post) {
        const post = (this.post = { recs: [] });
        if (!this.holding) setTimeout(() => this.closePost(post), 120);
      }
      this.post.recs.push(rec);
      return hash;
    }
    setTimeout(() => { this.q = this.q.then(() => this.deliver(rec)); }, ms);
    return hash;
  }
  /** One inbox post as Elysium runs it: its txs in order in ONE block. A tx whose nonce isn't its sender's next at that
   *  point of the post is dropped. (Delivering them one block each took ~1 s per tx on a fork: a 300-tx post outlasted the
   *  page's 300 s receipt wait, a harness artifact.) */
  async deliverPost(recs0) {
    // as lib/relay.mjs planPosts: each sender's first tx before anyone's second, ties in the order the client sent them
    const rank = new Map(), by = new Map();
    for (const r of recs0) { const l = by.get(r.from) ?? []; l.push(r); by.set(r.from, l); }
    for (const l of by.values()) [...l].sort((a, b) => a.nonce - b.nonce).forEach((r, i) => rank.set(r, i));
    const seq = (r) => (Number.isFinite(r.seq) ? r.seq : 1e15);
    const recs = recs0.map((r, i) => ({ r, i })).sort((a, b) => rank.get(a.r) - rank.get(b.r) || seq(a.r) - seq(b.r) || a.i - b.i).map((x) => x.r);
    const next = new Map(), ok = [];
    try {
      await raw("evm_setAutomine", [false]);
      for (const rec of recs) {
        if (!next.has(rec.from)) next.set(rec.from, await count(rec.from));
        if (next.get(rec.from) !== rec.nonce) { rec.status = "dropped"; this.held.delete(rec.hash); continue; }
        for (let i = 0; ; i++) {
          try { await raw("eth_sendRawTransaction", [rec.raw]); break; }
          catch (e) { if (i < 10 && /429|rate limit|Transport/i.test(e.message)) { await sleep(2_000 * (i + 1)); continue; } rec.status = "dropped"; rec.error = e.message; break; }
        }
        if (rec.status === "dropped") { this.held.delete(rec.hash); continue; }
        next.set(rec.from, rec.nonce + 1);
        ok.push(rec);
      }
      if (ok.length) await raw("evm_mine", []);
    } finally { await raw("evm_setAutomine", [true]).catch(() => {}); }
    for (const rec of ok) {
      for (let i = 0; i < 400 && !(await raw("eth_getTransactionReceipt", [rec.hash])); i++) await sleep(25);
      rec.status = "landed";
      const rc = await raw("eth_getTransactionReceipt", [rec.hash]).catch(() => null);
      if (rc && rc.status !== "0x1") { rec.reverted = true; this.reverted = (this.reverted ?? 0) + 1; }
      this.held.delete(rec.hash);
    }
  }
  closePost(post) {
    if (this.post !== post || this.holding) return; // mid-burst: the burst's end closes it
    this.post = null; this.posts++;
    setTimeout(() => { this.q = this.q.then(() => this.deliverPost(post.recs)); }, POST_MS);
  }
  async deliver(rec) {
    try {
      if ((await count(rec.from)) !== rec.nonce) { rec.status = "dropped"; return; } // Elysium drops it
      // the fork's upstream (boxa.club's public read API) rate-limits anvil's state reads: a 429 there is the harness's
      // own source failing, not Elysium refusing the tx, so the delivery is tried again
      for (let i = 0; ; i++) {
        try { await raw("eth_sendRawTransaction", [rec.raw]); break; }
        catch (e) { if (i < 10 && /429|rate limit|Transport/i.test(e.message)) { await sleep(2_000 * (i + 1)); continue; } throw e; }
      }
      // anvil answers the send before its automined block is visible (on a fork especially): wait for the receipt, so
      // the next delivery's nonce check doesn't read a stale count and drop a tx Elysium would run (harness artifact)
      for (let i = 0; i < 200 && !(await raw("eth_getTransactionReceipt", [rec.hash])); i++) await sleep(25);
      rec.status = "landed";
    } catch (e) { rec.status = "dropped"; rec.error = e.message; }
    finally { this.held.delete(rec.hash); }
  }
  /** The relay's /rpc reads: everything from the chain, except a pending count that adds what the RELAY holds. */
  async read(req) {
    if (req.method === "eth_getTransactionCount" && req.params[1] === "pending") {
      const onChain = await count(req.params[0]), mine = this.bySender.get(String(req.params[0]).toLowerCase());
      return "0x" + Math.max(onChain, mine != null ? mine + 1 : 0).toString(16);
    }
    return raw(req.method, req.params);
  }
  sent(from) { return this.log.filter((r) => r.from === from.toLowerCase()); }
  async idle() { while (this.held.size) await sleep(50); await this.q; }
}
const sim = new Sim();
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
async function answer(req, fn) {
  try { return { jsonrpc: "2.0", id: req.id ?? null, result: await fn(req) }; }
  catch (e) { return { jsonrpc: "2.0", id: req.id ?? null, error: e.rpc ?? { code: e.code ?? -32000, message: e.message } }; }
}
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  if (u === RELAY) {
    const body = JSON.parse(init.body);
    const one = (q, i) => answer(q, (x) => (x.method === "eth_sendRawTransaction" ? sim.relay(x.params[0], i) : sim.read(x)));
    // as lib/relay.mjs handle(): at most 20 entries per batch
    // as lib/relay.mjs handle(): a sends-only batch (a burst, up to 500) is held and posted together; other batches max 20
    if (Array.isArray(body) && body.length > 1 && body.length <= 500 && body.every((q) => q.method === "eth_sendRawTransaction")) {
      sim.holding++;
      try { return reply(await Promise.all(body.map((q, i) => one(q, i)))); }
      finally { if (--sim.holding === 0 && sim.post) sim.closePost(sim.post); }
    }
    return reply(Array.isArray(body) ? await Promise.all(body.map((q, i) => (i < 20 ? one(q) : { jsonrpc: "2.0", id: q.id ?? null, error: { code: -32600, message: "Batch too large (max 20)." } }))) : await one(body));
  }
  if (u.includes("/api/elysium/rpc?direct=1")) {
    const a = await answer(JSON.parse(init.body), (x) => sim.direct(x.params[0]));
    return reply(a, a.error?.code === -32603 ? 502 : 200);
  }
  if (u.endsWith("/api/elysium/market/config")) return reply({ relay: sim.relayOk ? "relayer" : "wallet-posts", routerV2: null });
  if (u.includes("/api/fee-model")) return reply({ appFeeBps: 30 });
  const m = u.match(/\/api\/elysium\/market\/(.+)$/);
  if (m) return origFetch(`https://elyspad-api.fly.dev/api/${m[1]}`); // the live indexer, read only
  if (u.startsWith("http://127.0.0.1")) return origFetch(url, init);
  if (init?.method && init.method !== "GET") throw new Error(`refused: a ${init.method} to ${u} would leave the fork`);
  return origFetch(url, init);
};

globalThis.__BURST_DEBUG = !!process.env.BURST_DEBUG;
const ea = await import("../lib/client/bundle/elysiumAdapter.ts");
// FORK_LEGACY=1: the pre-2026-11-08 adapter (24-wallet waves, one tx accepted before the next is signed), for before/after
const ad = process.env.FORK_LEGACY ? (await import("../lib/client/bundle/evmAdapter.ts")).makeEvmAdapter("elysium-mainnet", { ...ea.elysiumAdapterOpts, sendBatch: undefined, maxParallel: 24 }) : ea.elysiumAdapter;
const { ELYSIUM_ENGINE } = await import("../lib/client/bundle/elysiumEngine.ts");
const rewards = await import("../lib/elysium/holderRewards.ts");
const { elysiumSendRaw, elysiumSendBatch } = await import("../lib/elysium/market.ts");

before(async () => {
  if (skip) return;
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
  ANVIL = `http://127.0.0.1:${port}`;
  anvil = spawn("anvil", ["--fork-url", process.env.ELYSIUM_FORK_URL || "https://boxa.club/api/rpc", "--chain-id", "99901", "--port", String(port), "--silent",
    // boxa.club's public read API answers a burst with 429 ("Read API rate limit exceeded"): pace the fork's state reads
    "--compute-units-per-second", "200", "--retries", "12", "--fork-retry-backoff", "1500"], { stdio: "ignore" });
  for (let i = 0; i < 1200; i++) { try { await raw("eth_chainId"); break; } catch { await sleep(100); } } // a fork can take a while to come up
});
// anvil dies with this process, also when the run is interrupted (after() then never runs)
process.on("exit", () => anvil?.kill());
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { anvil?.kill(); process.exit(130); });
after(() => { anvil?.kill(); globalThis.fetch = origFetch; });

const wallets = Array.from({ length: N }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
const legs = (amount) => wallets.map((w) => ({ wallet: w, amount }));
const done = (st) => st.filter((s) => s.phase === "done").length;
const why = (st) => [...new Set(st.filter((s) => s.phase !== "done").map((s) => s.note))].join(" | ");
const T = {};
async function timed(k, fn) {
  const t0 = Date.now(), posts0 = sim.posts, n0 = sim.log.length;
  const r = await fn();
  T[k] = Date.now() - t0;
  // all-sent = the phase's last tx accepted by the relay; all-landed = the phase returned (every receipt in)
  console.log(`[fork] ${k}: all sent ${sim.lastAccept >= t0 ? sim.lastAccept - t0 : "-"} ms, all landed ${T[k]} ms, ${sim.log.length - n0} txs, ${sim.posts - posts0} posts`);
  return r;
}

test(`fork: fund ${N} wallets (hub disperse, busy relay), buy, sell all, re-buy on the direct path, sweep; ELYSPAD + e/acc`, { skip, timeout: Number(process.env.FORK_TIMEOUT_MS || 2_400_000) }, async () => {
  const hub = { ...wallets[0], amount: 0n };
  await raw("anvil_setBalance", [hub.address, numberToHex(BigInt(N) * 6n * E18 / 100n)]);
  sim.busy = 3;
  const f = await timed("fund (resumeFromHub, 1 disperse tx)", () => ELYSIUM_ENGINE.resumeFromHub(hub, wallets.slice(1).map((w) => ({ address: w.address, balance: 0n }))));
  assert.equal(f.ok, N - 1, JSON.stringify(f.states.filter((s) => s.phase !== "done")));
  console.log(`[fork] each wallet got ${Number(f.each) / 1e18} HYPE`);

  for (const token of process.env.FORK_QUICK ? [] : [ELYSPAD, EACC]) {
    sim.busy = 10;
    const b = await timed(`buy ${token.slice(0, 8)} x${N}`, () => ad.trade({ token, side: "buy", feeBps: 300, legs: legs(E18 / 100n) }));
    assert.equal(done(b), N, why(b));
    await sleep(500); await sim.idle();
    const held = await Promise.all(wallets.map((w) => tokensOf(token, w.address)));
    assert.ok(held.every((h) => h > 0n));
    // sell all, sized a hair over (an optimistic row): every wallet sells what it holds
    const s = await timed(`sell all ${token.slice(0, 8)} x${N}`, () => ad.trade({ token, side: "sell", feeBps: 300, legs: wallets.map((w, i) => ({ wallet: w, amount: held[i] + 1n })) }));
    assert.equal(done(s), N, why(s));
    const left = await Promise.all(wallets.map((w) => tokensOf(token, w.address)));
    assert.ok(left.every((x) => x === 0n), `left: ${left}`);
  }
  // the relayer goes dry mid-session: the same bundle keeps working on the direct path
  sim.relayOk = false; sim.directMs = 1_500;
  const b2 = await timed(`buy ELYSPAD x${N} (direct path)`, () => ad.trade({ token: ELYSPAD, side: "buy", feeBps: 300, legs: legs(E18 / 200n) }));
  assert.equal(done(b2), N, why(b2));
  sim.relayOk = true;
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const sw = await timed(`sweep x${N} (pressed right after the buys)`, () => ad.sweep({ token: ELYSPAD, to: owner, wallets }));
  await sleep(500); await sim.idle();
  if (done(sw) !== N) for (const r of sim.log.filter((x) => x.status !== "landed")) console.log(`[fork] not landed: ${r.via} ${r.from} n${r.nonce} ${r.status} ${r.error ?? ""} (chain count now ${await count(r.from)}) history ${JSON.stringify(sim.sent(r.from).map((x) => [x.via, x.nonce, x.status, x.at % 1000000, parseTransaction(x.raw).to?.slice(0, 8), String(parseTransaction(x.raw).data).slice(0, 10)]))}`);
  assert.equal(done(sw), N, why(sw));
  const dropped = sim.log.filter((r) => r.status !== "landed");
  assert.deepEqual(dropped.map((r) => `${r.via} ${r.from} n${r.nonce} ${r.error ?? r.status}`), [], "no tx dropped");
  console.log(`[fork] owner received ${Number(await balance(owner)) / 1e18} HYPE + ${await tokensOf(ELYSPAD, owner)} ELYSPAD wei; ${sim.log.length} txs relayed/sent, 0 dropped`);
  console.log(`[fork] timings ${JSON.stringify(T)}`);
});

test("fork: ELYSPAD Boxa holder rewards: read + claim for every bundle wallet that is owed", { skip, timeout: 300_000 }, async () => {
  const hr = await rewards.holderRewardsOf(RELAY, rewards.ELYSPAD_LAUNCHPAD, getAddress(ELYSPAD));
  assert.equal(hr?.kind, "boxa");
  // a wallet holding ELYSPAD while others trade accrues rewards: buy, let the rest trade, read
  const w = wallets.slice(1, 6);
  for (const x of w) await raw("anvil_setBalance", [x.address, numberToHex(E18 / 10n)]);
  const b = await ad.trade({ token: ELYSPAD, side: "buy", feeBps: 300, legs: w.map((x) => ({ wallet: x, amount: E18 / 50n })) });
  assert.equal(done(b), w.length, why(b));
  const churn = wallets.slice(6);
  for (const x of churn) await raw("anvil_setBalance", [x.address, numberToHex(E18 / 10n)]);
  await ad.trade({ token: ELYSPAD, side: "buy", feeBps: 300, legs: churn.map((x) => ({ wallet: x, amount: E18 / 50n })) });
  const owed = (await rewards.readHolderOwed(RELAY, hr, w)).filter((x) => x.amount > 0n);
  console.log(`[fork] ${owed.length}/${w.length} wallets owed ELYSPAD holder rewards (${owed.map((o) => Number(o.amount) / 1e18).join(", ")} HYPE)`);
  if (!owed.length) return; // nothing accrued on this fork state: reported, not faked
  sim.busy = 2;
  const t0 = Date.now();
  const r = await rewards.claimHolderMany(RELAY, hr, owed, 24, (x) => elysiumSendRaw(RELAY, x));
  console.log(`[fork] claimed ${r.ok.length}/${owed.length} in ${Date.now() - t0} ms`);
  assert.equal(r.ok.length, owed.length, String(r.failed.map((f) => f.error?.message)));
  const after = (await rewards.readHolderOwed(RELAY, hr, owed)).map((x) => x.amount);
  assert.ok(after.every((a) => a === 0n));
});


// ── 2026-11-08: a bundle on a SMALL pool lands in ONE block (owner: "the buys they don't land at once .. like maybe 5 or 10").
// Live, block 2507187 held a 42-wallet sell of $UNIPAD with 8 OK and 34 REVERTED: every wallet was floored at its output
// alone, so the bundle's own price impact pushed the later ones under their floors; they went again ~12 s later, block
// after block. FORK_IMPACT_OFF=1 runs the old flooring for the before figure.
const UNIPAD = "0x1a47c4b439d1c7a17df56b4aebf2ffece809811e";
test(`fork: ${process.env.FORK_SMALL_N || 40} wallets buy then sell $UNIPAD (small Boxa pool) - each side ONE round, nothing reverted`, { skip: skip || !process.env.FORK_SMALL, timeout: 1_200_000 }, async () => {
  globalThis.__BURST_NO_IMPACT = !!process.env.FORK_IMPACT_OFF;
  const n = Number(process.env.FORK_SMALL_N || 40), each = BigInt(Math.round(Number(process.env.FORK_SMALL_EACH || 0.3) * 1e4)) * E18 / 10_000n;
  const ws = Array.from({ length: n }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
  for (const w of ws) await raw("anvil_setBalance", [w.address, numberToHex(each + E18 / 20n)]);
  for (const side of ["buy", "sell"]) {
    const rev0 = sim.reverted ?? 0, p0 = sim.posts, n0 = sim.log.length;
    let legs = ws.map((w) => ({ wallet: w, amount: each }));
    if (side === "sell") legs = await Promise.all(ws.map(async (w) => ({ wallet: w, amount: await tokensOf(UNIPAD, w.address) })));
    const st = await timed(`${side} $UNIPAD x${n} (${process.env.FORK_IMPACT_OFF ? "floors alone" : "floors at their place"})`, () => ad.trade({ token: UNIPAD, side, feeBps: 300, legs }));
    await sleep(500); await sim.idle();
    const swaps = sim.log.slice(n0).filter((r) => !r.raw.includes("095ea7b3")); // (approvals aside)
    console.log(`[fork] ${side}: ${done(st)}/${n} done, ${(sim.reverted ?? 0) - rev0} reverted txs, ${sim.posts - p0} posts, ${swaps.length} txs sent`);
    if (!process.env.FORK_IMPACT_OFF) {
      assert.equal(done(st), n, why(st));
      assert.equal((sim.reverted ?? 0) - rev0, 0, "no swap reverted on its own bundle's price impact");
    }
  }
});


// ── 2026-11-09: COLLECT EVERYTHING (owner: "i need to claim all fees and everything and balance in each of the wallets").
// lib/elysium/collectEverything.ts with the page's own pieces: every claim of every wallet in ONE burst (ELYSPAD's Boxa
// holder rewards, accrued for real by trading; the hook's creator-fee ledger, credited on the fork), then (keep) every
// token and all HYPE to the owner in ONE burst, or (sell) the bundle's sell burst first. Every wallet must end with 0
// tokens and only the unused part of its own transfers' gas: left = Σ(gas limit × max fee) - Σ(gas used × price paid).
//   ELYSIUM_FORK=1 FORK_COLLECT=1 node --experimental-strip-types --test --test-name-pattern "Collect everything" scripts/elysium-bundle-fork.test.mjs
test(`fork: Collect everything x${process.env.FORK_COLLECT_N || 10} - claims in one burst, keep then sell, every token and all HYPE home, no dust past gas`, { skip: skip || !process.env.FORK_COLLECT, timeout: 1_800_000 }, async () => {
  const ce = await import("../lib/elysium/collectEverything.ts");
  const cl = await import("../lib/elysium/bundleClaims.ts");
  const { encodeAbiParameters, decodeFunctionData } = await import("viem");
  const n = Number(process.env.FORK_COLLECT_N || 10);
  const ws = Array.from({ length: n }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const NATIVE = "0x0000000000000000000000000000000000000000";
  for (const w of ws) await raw("anvil_setBalance", [w.address, numberToHex(E18 / 10n)]);
  const holders = ws.slice(0, n - 3), churn = ws.slice(n - 3);
  const b1 = await ad.trade({ token: ELYSPAD, side: "buy", feeBps: 100, legs: holders.map((w) => ({ wallet: w, amount: E18 / 50n })) });
  assert.equal(done(b1), holders.length, why(b1));
  const b2 = await ad.trade({ token: ELYSPAD, side: "buy", feeBps: 100, legs: churn.map((w) => ({ wallet: w, amount: E18 / 50n })) });
  assert.equal(done(b2), churn.length, why(b2));
  await sleep(500); await sim.idle();

  // the hook's creator-fee ledger (claimable[who][currency], slot base 4): credit 3 holders on the fork, fund the hook
  const hr = await rewards.holderRewardsOf(RELAY, rewards.ELYSPAD_LAUNCHPAD, getAddress(ELYSPAD));
  assert.equal(hr?.kind, "boxa");
  const hook = getAddress(hr.vault);
  assert.ok(await cl.hasLedger(RELAY, hook), "ELYSPAD's hook keeps the claimable ledger");
  const credited = holders.slice(0, 3), CREDIT = E18 / 1000n;
  for (const w of credited) {
    const inner = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [w.address, 4n]));
    await raw("anvil_setStorageAt", [hook, keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [NATIVE, inner])), numberToHex(CREDIT, { size: 32 })]);
  }
  await raw("anvil_setBalance", [hook, numberToHex((await balance(hook)) + 3n * CREDIT)]);

  const tokenOwed = async (wallets) => {
    const [rw, fees] = await Promise.all([rewards.readHolderOwed(RELAY, hr, wallets), cl.readOwed(RELAY, hook, getAddress(ELYSPAD), wallets)]);
    return { rewards: rw.filter((x) => x.amount > 0n), fees: fees.filter((f) => f.hype > 0n || f.token > 0n) };
  };
  const sweepCheck = async (label, wallets, n0) => {
    // each wallet's sweep txs (to the owner) from this run, and what is left in it
    let worst = 0n;
    for (const w of wallets) {
      const mine = sim.log.slice(n0).filter((r) => r.from === w.address.toLowerCase() && r.status === "landed").map((r) => ({ r, tx: parseTransaction(r.raw) }));
      const sw = mine.filter(({ tx }) => (tx.to?.toLowerCase() === owner.toLowerCase()) || (tx.data?.startsWith("0xa9059cbb") && decodeFunctionData({ abi: erc20Abi, data: tx.data }).args[0].toLowerCase() === owner.toLowerCase()));
      let reserve = 0n, paid = 0n;
      const detail = [];
      for (const { r, tx } of sw) {
        const rc = await raw("eth_getTransactionReceipt", [r.hash]);
        reserve += tx.gas * tx.maxFeePerGas; paid += BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice);
        detail.push(`${!tx.data || tx.data === "0x" ? "HYPE" : "token"} gas ${tx.gas}/${BigInt(rc.gasUsed)} used, max fee ${tx.maxFeePerGas}, paid ${BigInt(rc.effectiveGasPrice)}`);
      }
      if (process.env.FORK_COLLECT_DEBUG) console.log(`[fork]   ${w.address.slice(0, 8)} ${detail.join(" | ")}`);
      const left = await balance(w.address);
      assert.equal(await tokensOf(ELYSPAD, w.address), 0n, `${label}: ${w.address} still holds ELYSPAD`);
      if (sw.some(({ tx }) => tx.to?.toLowerCase() === owner.toLowerCase())) assert.equal(left, reserve - paid, `${label}: ${w.address} left ${left} wei, its transfers' unused gas is ${reserve - paid}`);
      else assert.ok(left <= reserve || reserve === 0n, `${label}: ${w.address} kept ${left} wei without sending its HYPE`);
      if (left > worst) worst = left;
    }
    console.log(`[fork] ${label}: most HYPE left in a wallet ${Number(worst) / 1e18} (its own unused transfer gas)`);
  };

  // ── run 1: keep tokens ──
  const before = await tokenOwed(ws);
  console.log(`[fork] owed before: ${before.rewards.length} wallets holder rewards (${before.rewards.reduce((s, x) => s + x.amount, 0n)} wei), ${before.fees.length} wallets creator fees`);
  assert.equal(before.fees.length, 3, "the 3 credited wallets read as owed");
  const claims = ce.launchClaimRows({ token: getAddress(ELYSPAD), hr, rewards: before.rewards, hook, fees: before.fees, volta: null });
  const pieces = (sell) => ({
    to: owner, wallets: ws, tokens: [getAddress(ELYSPAD)], sell, feeBps: 100,
    claim: (items) => cl.claimBurst(RELAY, items, (raws) => elysiumSendBatch(RELAY, raws), (x) => elysiumSendRaw(RELAY, x)),
    holdings: (w, t) => ce.readHoldings(cl.elysiumClient(RELAY), w, t),
    trade: (p) => ad.trade(p), sweep: (p) => ad.sweep(p), onStep: (s) => console.log(`[fork]   ${s}`),
  });
  const posts0 = sim.posts, n0 = sim.log.length, held0 = await Promise.all(ws.map((w) => tokensOf(ELYSPAD, w.address)));
  const t0 = Date.now();
  const rep = await ce.collectEverything({ ...pieces(false), claims });
  await sleep(500); await sim.idle();
  console.log(`[fork] keep: ${Date.now() - t0} ms, ${sim.log.length - n0} txs in ${sim.posts - posts0} posts; claimed ${Number(rep.claimedHype) / 1e18} HYPE, sent ${Number(rep.sweptHype) / 1e18} HYPE + ${JSON.stringify(Object.fromEntries(Object.entries(rep.sweptTokens).map(([k, v]) => [k.slice(0, 8), String(v)])))}`);
  const bad = rep.rows.filter((r) => r.claimError || r.sweepError || r.sold.some((x) => !x.ok));
  assert.deepEqual(bad.map((r) => `${r.address}: ${r.claimError?.message ?? ""} ${r.sweepError ?? ""}`), [], "every wallet claimed and swept");
  assert.equal(rep.rows.filter((r) => r.claimed > 0n).length, new Set(claims.map((c) => c.address)).size, "every owed wallet claimed");
  const after = await tokenOwed(ws);
  assert.equal(after.fees.length, 0, "creator fees all claimed");
  assert.ok(after.rewards.every((x) => x.amount < E18 / 10n ** 9n), "holder rewards all claimed (dust accrued after the claim aside)");
  assert.equal(await tokensOf(ELYSPAD, owner), held0.reduce((s, x) => s + x, 0n), "the owner got every token");
  assert.equal(await balance(owner), rep.sweptHype, "the owner got exactly what the report says");
  await sweepCheck("keep", ws, n0);

  // ── run 2: sell tokens: half the wallets buy again, then collect with sell on ──
  const again = ws.slice(0, Math.ceil(n / 2));
  for (const w of again) await raw("anvil_setBalance", [w.address, numberToHex(E18 / 20n)]);
  const b3 = await ad.trade({ token: ELYSPAD, side: "buy", feeBps: 100, legs: again.map((w) => ({ wallet: w, amount: E18 / 100n })) });
  assert.equal(done(b3), again.length, why(b3));
  await sleep(500); await sim.idle();
  const ownerTok = await tokensOf(ELYSPAD, owner), ownerHype = await balance(owner);
  const later = await tokenOwed(ws);
  const n1 = sim.log.length, t1 = Date.now();
  const rep2 = await ce.collectEverything({ ...pieces(true), claims: ce.launchClaimRows({ token: getAddress(ELYSPAD), hr, rewards: later.rewards, hook, fees: later.fees, volta: null }) });
  await sleep(500); await sim.idle();
  console.log(`[fork] sell: ${Date.now() - t1} ms, ${sim.log.length - n1} txs; sold from ${rep2.rows.filter((r) => r.sold.length).length} wallets, sent ${Number(rep2.sweptHype) / 1e18} HYPE`);
  const bad2 = rep2.rows.filter((r) => r.claimError || r.sweepError || r.sold.some((x) => !x.ok));
  assert.deepEqual(bad2.map((r) => `${r.address}: ${r.claimError?.message ?? ""} ${r.sweepError ?? ""} ${r.sold.map((x) => x.note).join(",")}`), [], "every wallet sold and swept");
  assert.equal(rep2.rows.filter((r) => r.sold.some((x) => x.ok)).length, again.length, "every re-bought wallet sold");
  assert.equal(await tokensOf(ELYSPAD, owner), ownerTok, "sell mode sends no token (all sold)");
  assert.equal((await balance(owner)) - ownerHype, rep2.sweptHype, "the owner got exactly what the report says");
  await sweepCheck("sell", ws, n1);
});
