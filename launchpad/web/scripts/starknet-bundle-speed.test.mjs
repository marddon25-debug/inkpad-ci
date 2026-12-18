// STARKPad bundle desk pass 3 (2026-12-12, owner: "improve bundles speed and execution"). Covers lib/starknet/bundleSpeed.ts
// (send idempotency + nonce resync, isolating bulk estimates, lane caps, the receipt poll schedule, the timing model),
// the receipt watch's poll pacing (createTxWatch, mocked fetch and clock), and the adapter wiring. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, createRequire } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const require = createRequire(new URL("../package.json", import.meta.url));
const S = await import("../lib/starknet/bundleSpeed.ts");
const sn = require("starknet");

const rpcErr = (code, message, data, params = { request: { nonce: "0x5" } }) => new sn.RpcError({ code, message, data }, "starknet_estimateFee", params);
const doorBusy = () => new Error("RPC: starknet_addInvokeTransaction -32005: busy - try again");
const unknownErr = () => Object.assign(new Error("the send's status is unknown (no answer in 30 s)"), { unknown: true });
const noWait = async () => {};

// ── error reading ──────────────────────────────────────────────────────────────────────────────────────────────────
test("errors are read by the node's answer, never the echoed request (which always has a \"nonce\" key)", () => {
  const refused = rpcErr(41, "Transaction execution error", { transaction_index: 3, execution_error: "Insufficient max L2Gas" });
  assert.match(refused.message, /nonce/, "the message echoes the request");
  assert.equal(S.isNonceError(refused), false, "a gas refusal is not a nonce problem");
  assert.equal(S.failedTxIndex(refused), 3);
  assert.equal(S.isNonceError(rpcErr(52, "Invalid transaction nonce")), true);
  assert.equal(S.isNonceError(rpcErr(41, "Transaction execution error", { transaction_index: 0, execution_error: "Invalid transaction nonce of contract at address 0x1. Account nonce: 0x6; got: 0x5." })), true);
  // a re-thrown copy (class lost, text kept)
  assert.equal(S.isNonceError(new Error(refused.message)), false);
  assert.equal(S.failedTxIndex(new Error(refused.message)), 3);
  assert.equal(S.failedTxIndex(new Error("socket hang up")), null);
});

// ── sends: never two transactions for one click ─────────────────────────────────────────────────────────────────────
function sender(script) {
  const sent = [];
  let signed = "";
  return {
    sent,
    send: async (nonce) => { const k = sent.length; signed = "0x" + (0xabc0 + k).toString(16); sent.push(nonce); const r = script[k]; if (r instanceof Error) throw r; return r ?? "0xh" + k; },
    signedHash: () => signed,
  };
}
const base = (x, extra = {}) => ({ nonce: 5n, send: x.send, signedHash: x.signedHash, refusedAtDoor: (e) => /busy - try again|-32005/.test(String(e?.message)), isUnknown: (e) => !!e?.unknown, chainNonce: async () => 5n, wait: noWait, ...extra });

test("send: door refusals (nothing relayed) are re-sent at the SAME nonce, up to the cap", async () => {
  const x = sender([doorBusy(), doorBusy(), "0xok"]);
  const r = await S.sendLeg(base(x));
  assert.deepEqual(r, { ok: true, hash: "0xok", lost: false, nonce: 5n, resynced: false });
  assert.deepEqual(x.sent, [5n, 5n, 5n]);
  const y = sender([doorBusy(), doorBusy(), doorBusy(), doorBusy(), doorBusy(), doorBusy()]);
  const r2 = await S.sendLeg(base(y));
  assert.equal(r2.ok, false);
  assert.equal(y.sent.length, 5, "1 + 4 retries, then failed");
});

test("send: a lost answer is NEVER sent again; the hash it signed is checked", async () => {
  const x = sender([unknownErr(), "0xnever"]);
  const r = await S.sendLeg(base(x));
  assert.equal(r.ok, true);
  assert.equal(r.lost, true);
  assert.equal(r.hash, "0xabc0");
  assert.equal(x.sent.length, 1);
});

test("send: any other error may have reached a node: not sent again", async () => {
  const x = sender([new Error("RPC: 55: Account validation failed"), "0xnever"]);
  const r = await S.sendLeg(base(x));
  assert.equal(r.ok, false);
  assert.equal(r.nonceStale, false);
  assert.equal(x.sent.length, 1);
});

test("send: nonce used by another transaction -> chain nonce read once, re-signed ONCE at the fresh nonce", async () => {
  let reads = 0;
  const x = sender([rpcErr(52, "Invalid transaction nonce"), "0xok"]);
  const r = await S.sendLeg(base(x, { chainNonce: async () => { reads++; return 7n; } }));
  assert.deepEqual(r, { ok: true, hash: "0xok", lost: false, nonce: 7n, resynced: true });
  assert.deepEqual(x.sent, [5n, 7n]);
  assert.equal(reads, 1);
  // a second nonce rejection in the same click: stop (never a third transaction)
  const y = sender([rpcErr(52, "Invalid transaction nonce"), rpcErr(52, "Invalid transaction nonce"), "0xnever"]);
  const r2 = await S.sendLeg(base(y, { chainNonce: async () => 9n }));
  assert.equal(r2.ok, false);
  assert.equal(r2.nonceStale, true);
  assert.deepEqual(y.sent, [5n, 9n]);
});

test("send: a chain nonce that did NOT move past this one (or can't be read) is not re-sent", async () => {
  for (const chainNonce of [async () => 5n, async () => 4n, async () => null, async () => { throw new Error("down"); }]) {
    const x = sender([rpcErr(52, "Invalid transaction nonce"), "0xnever"]);
    const r = await S.sendLeg(base(x, { chainNonce }));
    assert.equal(r.ok, false);
    assert.equal(r.nonceStale, true);
    assert.equal(x.sent.length, 1);
  }
});

test("send: a mocked 30-wallet run with door refusals, lost answers and stale nonces sends at most one ADMITTED transaction per wallet", async () => {
  const admitted = new Map(); // wallet -> transactions that may land (accepted or unknown)
  const chain = new Map();
  const out = await S.lanes(Array.from({ length: 30 }, (_, i) => i), 16, async (w) => {
    chain.set(w, w % 5 === 0 ? 8n : 5n); // every 5th wallet signed elsewhere: its nonce moved
    let tries = 0, signed = "";
    return S.sendLeg({
      nonce: 5n, wait: noWait, refusedAtDoor: (e) => /busy/.test(String(e?.message)), isUnknown: (e) => !!e?.unknown, signedHash: () => signed,
      chainNonce: async () => chain.get(w),
      send: async (nonce) => {
        tries++; signed = "0x" + (w * 100 + tries).toString(16);
        if (w % 3 === 0 && tries === 1) throw doorBusy();
        if (nonce < chain.get(w)) throw rpcErr(52, "Invalid transaction nonce");
        admitted.set(w, (admitted.get(w) ?? 0) + 1);
        if (w % 7 === 0) throw unknownErr(); // reached the node, answer lost
        return signed;
      },
    });
  });
  assert.ok(out.every((r) => r.ok), "every wallet ends sent (or lost-and-checked by hash)");
  for (const [w, n] of admitted) assert.equal(n, 1, `wallet ${w}: one admitted transaction`);
  assert.equal(admitted.size, 30);
  assert.ok(out.filter((r) => r.resynced).every((r) => r.nonce === 8n));
});

// ── estimates ──────────────────────────────────────────────────────────────────────────────────────────────────────
test("estimates: one refused transaction is isolated (1 single + bulk again), not 25 singles", async () => {
  const items = Array.from({ length: 25 }, (_, i) => i);
  let bulks = 0, singles = 0;
  const res = await S.estimateIsolating(items, {
    bulk: async (xs) => { bulks++; const bad = xs.indexOf(7); if (bad >= 0) throw rpcErr(41, "Transaction execution error", { transaction_index: bad, execution_error: "min out" }); return xs.map((x) => ({ fee: x })); },
    single: async (x) => { singles++; return x === 7 ? new Error("refused") : { fee: x }; },
  });
  assert.equal(bulks, 2);
  assert.equal(singles, 1);
  assert.ok(res[7] instanceof Error);
  assert.deepEqual(res.filter((r) => !(r instanceof Error)).map((r) => r.fee), items.filter((i) => i !== 7));
});

test("estimates: no index in the error (or rounds used up) falls back to singles, capped lanes, in order", async () => {
  let live = 0, peak = 0;
  const res = await S.estimateIsolating(Array.from({ length: 20 }, (_, i) => i), {
    bulk: async () => { throw new Error("bulk estimate shape"); },
    single: async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); live--; return { fee: x }; },
    singleLanes: 6,
  });
  assert.equal(peak, 6);
  assert.deepEqual(res.map((r) => r.fee), Array.from({ length: 20 }, (_, i) => i));
  let bulks = 0;
  await S.estimateIsolating([0, 1, 2, 3, 4, 5], { rounds: 2, bulk: async () => { bulks++; throw rpcErr(41, "x", { transaction_index: 0 }); }, single: async (x) => ({ fee: x }) });
  assert.equal(bulks, 3, "rounds bound the bulk retries");
  // one item: no bulk at all
  let b1 = 0;
  await S.estimateIsolating([1], { bulk: async () => { b1++; return []; }, single: async (x) => ({ fee: x }) });
  assert.equal(b1, 0);
});

test("lanes: never more than n in flight, results in order", async () => {
  let live = 0, peak = 0;
  const out = await S.lanes(Array.from({ length: 50 }, (_, i) => i), 16, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 1 + (x % 3))); live--; return x * 2; });
  assert.equal(peak, 16);
  assert.deepEqual(out, Array.from({ length: 50 }, (_, i) => i * 2));
});

// ── receipt poll ───────────────────────────────────────────────────────────────────────────────────────────────────
test("poll schedule: fast while sends are fresh, timed from the tick's start, Retry-After honoured", () => {
  assert.equal(S.nextPollDelay({ tickMs: 100, sinceLastAddMs: 500, everyMs: 900 }), 300);
  assert.equal(S.nextPollDelay({ tickMs: 100, sinceLastAddMs: 5_000, everyMs: 900 }), 800);
  assert.equal(S.nextPollDelay({ tickMs: 1_200, sinceLastAddMs: 5_000, everyMs: 900 }), 0, "a long poll is followed at once");
  assert.equal(S.nextPollDelay({ tickMs: 0, sinceLastAddMs: 0, everyMs: 900, retryAfterMs: 2_000 }), 2_000);
  // the tx route's limit (120 a minute): a minute with sends added for 10 s, polls of 50 ms
  let t = 0, polls = 0;
  while (t < 60_000) { polls++; t += 50 + S.nextPollDelay({ tickMs: 50, sinceLastAddMs: t < 10_000 ? 0 : t - 10_000, everyMs: 900 }); }
  assert.ok(polls < 100, `${polls} polls in a minute`);
});

test("createTxWatch: one poll at a time, landed only from its own status, 429 waits", async () => {
  const realFetch = globalThis.fetch, realSet = globalThis.setTimeout;
  const calls = [];
  let inFlight = 0, peak = 0, n = 0;
  globalThis.fetch = async (_u, init) => {
    inFlight++; peak = Math.max(peak, inFlight); n++;
    const body = JSON.parse(init.body);
    calls.push(body.txs.map((t) => t.hash));
    await new Promise((r) => realSet(r, 5));
    inFlight--;
    if (n === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0.01" } });
    return new Response(JSON.stringify({ states: body.txs.map((t) => (t.hash === "0x2" && n < 4 ? { state: "pending" } : { state: "succeeded", received: "1" })) }), { status: 200 });
  };
  try {
    const X = await import("../lib/client/starknetTx.ts");
    const watch = X.createTxWatch(20);
    const a = watch("0x1", 5_000), b = watch("0x2", 5_000);
    const c = watch("0x3", 5_000);
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    assert.equal(ra.state, "succeeded"); assert.equal(rb.state, "succeeded"); assert.equal(rc.state, "succeeded");
    assert.equal(peak, 1, "never two polls at once");
    assert.deepEqual(calls[0].sort(), ["0x1", "0x2", "0x3"], "one poll for the whole run");
    assert.ok(calls.length >= 4, "0x2 stayed pending until its own success status");
  } finally { globalThis.fetch = realFetch; }
});

// ── timing model ───────────────────────────────────────────────────────────────────────────────────────────────────
test("timing model: fewer sequential round trips and seconds at 10 / 50 / 100 wallets", () => {
  for (const n of [10, 50, 100]) for (const freshTab of [true, false]) {
    const b = S.roundTrips(n, { pass: "before", freshTab }), a = S.roundTrips(n, { pass: "after", freshTab });
    assert.ok(a.rounds <= b.rounds && a.seconds < b.seconds, `${n} wallets, fresh tab ${freshTab}: ${b.seconds} s -> ${a.seconds} s`);
  }
  const b = S.roundTrips(100, { pass: "before", freshTab: true }), a = S.roundTrips(100, { pass: "after", freshTab: true });
  assert.equal(b.rounds - a.rounds, 17, "100 wallets on a fresh tab: one per-wallet read pass (ceil(100/6)) fewer");
});

// ── adapter wiring ─────────────────────────────────────────────────────────────────────────────────────────────────
test("adapter: nonces primed before the deploy check; sends through sendLeg; 16 lanes; isolating estimates", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  const T = A.slice(A.indexOf("  async trade(p) {"), A.indexOf("  async fund(p) {"));
  const prime = T.indexOf("await primeNonces("), dep = T.indexOf("ensureDeployed(l.wallet)"), pre = T.indexOf("const pre = await balancesMany(");
  assert.ok(prime > 0 && prime < dep && dep < pre, "prime -> deploy -> balances");
  assert.match(A, /if \(n !== null && n > 0n\) \{ deployed\.add\(w\.address\); nonces\.set\(feltKey\(w\.address\), n\); \}/, "only a deployed wallet's chain nonce is cached");
  assert.match(A, /const SEND_LANES = 16;/);
  assert.match(T, /const out = await sendLeg\(\{[\s\S]{0,200}r\.acct\.execute\(r\.js, \{ tip: 0n, nonce, resourceBounds: r\.resourceBounds \}\)/);
  assert.match(T, /if \(out\.nonceStale\) nonces\.delete\(feltKey\(r\.w\.address\)\);/);
  assert.match(T, /r\.nonce = out\.nonce;/, "the receipt's nonce bookkeeping follows the nonce actually sent");
  assert.match(A, /const got = await estimateIsolating\(part, \{ bulk, single, rounds: 3, singleLanes: 6 \}\);/);
  assert.match(A, /if \(!isNonceError\(e\)\) return dryRunRefused\(e\);/);
  assert.doesNotMatch(A, /if \(!\/nonce\/i\.test\(String\(\(e as Error\)\?\.message \?\? e\)\)\) return dryRunRefused\(e\);/);
});
