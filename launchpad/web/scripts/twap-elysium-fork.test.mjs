// TWAP ON AN ELYSIUM MAINNET FORK (opt-in: ELYSIUM_FORK=1). Harness copied from scripts/elysium-bundle-fork.test.mjs (fork +
// simulated relay, nothing leaves this machine); the TWAP test is at the end.
//   ELYSIUM_FORK=1 FORK_N=2 node --experimental-strip-types --test --test-force-exit scripts/twap-elysium-fork.test.mjs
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
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};", "server-only": "export {}" };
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

// ---- TWAP on the Elysium fork (scripts/twap-elysium-fork.test.mjs; the harness above is elysium-bundle-fork.test.mjs's) ----
// The server's receipt check reads the chain through its own RPC client (lib/server/client.ts → boxa.club): on the fork
// that read is answered by anvil, so the check sees exactly the chain the slices landed on.
const harnessFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  const body = typeof init?.body === "string" ? init.body : "";
  if (u !== RELAY && !u.includes("/api/elysium/rpc?direct=1") && !u.startsWith("http://127.0.0.1") && (init?.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"') && ANVIL) {
    return origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body });
  }
  return harnessFetch(url, init);
};
const { checkSliceReceipt } = await import("../lib/server/live/sliceReceipt.ts");
const TW = await import("../lib/live/twap.ts");
const { newCondition } = await import("../lib/live/conditionTypes.ts");

test("fork: a 3-slice buy TWAP then a 2-slice sell on ELYSPAD, each slice recorded only from its success receipt", { skip, timeout: 900_000 }, async () => {
  const tw = wallets[0];
  await raw("anvil_setBalance", [tw.address, numberToHex(E18)]); // 1 HYPE in the trading wallet
  for (const [side, rounds] of [["buy", 3], ["sell", 2]]) {
    const o = newCondition({ maker: tw.address, chain: "elysium-mainnet", token: ELYSPAD, symbol: "ELYSPAD", side, kind: "dca", amount: "0", slippageBps: 500, dca: { everyMs: 60_000, rounds, twap: true } }, Date.now(), 1);
    const held = side === "sell" ? await tokensOf(ELYSPAD, tw.address) : 0n;
    for (let i = 0; i < rounds; i++) {
      const amount = side === "buy" ? E18 / 200n : held / BigInt(rounds);
      const [leg] = await ad.trade({ token: ELYSPAD, side, feeBps: 30, legs: [{ wallet: tw, amount }] });
      assert.equal(leg.phase, "done", `${side} slice ${i + 1}: ${leg.note ?? leg.phase}`);
      await sleep(300); await sim.idle();
      const chk = await checkSliceReceipt("elysium-mainnet", leg.hash, tw.address, ELYSPAD, side);
      assert.equal(chk.ok, true, `receipt check: ${chk.error ?? ""}`);
      assert.deepEqual(TW.applyFill(o, { hash: leg.hash, tokens: chk.tokens, priceUsd: 1 }), { ok: true });
    }
    assert.equal(o.status, "done");
    console.log(`[fork] ${side} TWAP: ${rounds}/${rounds} slices landed via the Elysium relay, ${o.dca.fills.reduce((s, f) => s + Number(f.tokens), 0).toFixed(2)} ELYSPAD recorded from receipts`);
  }
});
