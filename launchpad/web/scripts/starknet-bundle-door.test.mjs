// Pass 2b (2026-12-11), owner report: "sometimes the bundle is stuck, cannot read and fail and feels like others
// frontrun it". Covers lib/starknet/doorFetch.ts (timeouts, read retries with backoff + jitter, sends re-sent only when the
// door refused them before relaying), the hash-first send (starknet.js signs exactly the hash it sends), a mocked run
// with 429s / busy / timeouts mid-run (no wallet left in limbo, no nonce relayed twice), the batch-impact minimum (every
// landing order passes, outsiders get only the slippage), and the chain reconciliation wiring. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, createRequire } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const require = createRequire(new URL("../package.json", import.meta.url));
const D = await import("../lib/starknet/doorFetch.ts");
const G = await import("../lib/starknet/bundleGuard.ts");
const B = await import("../lib/starknet/bundleBook.ts");
const s = require("starknet");

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const rpc = (method, params = {}) => ({ method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
const hang = (init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
const quick = { sleep: async () => {}, rand: () => 0.5, timeouts: { read: 20, estimate: 20, send: 20 } };

test("reads: 429 / 503 / timeouts are retried with backoff (Retry-After honoured), then answer; a 4xx is not retried", async () => {
  const waits = [];
  let n = 0;
  const f = D.makeDoorFetch({ ...quick, sleep: async (ms) => { waits.push(ms); }, fetchImpl: async (_u, init) => {
    n++;
    if (n === 1) return json({ error: { code: 429, message: "slow down" } }, 429, { "retry-after": "3" });
    if (n === 2) return json({ error: { code: -32005, message: "busy - try again" } }, 503);
    if (n === 3) return hang(init);
    return json({ jsonrpc: "2.0", id: 1, result: "0x5" });
  } });
  const r = await f("http://door", rpc("starknet_getNonce"));
  assert.equal((await r.json()).result, "0x5");
  assert.equal(n, 4);
  assert.equal(waits.length, 3);
  assert.ok(waits[0] >= 3000, "Retry-After is a floor");
  let m = 0;
  const g = D.makeDoorFetch({ ...quick, fetchImpl: async () => { m++; return json({ error: { code: -32602, message: "bad" } }, 400); } });
  assert.equal((await g("http://door", rpc("starknet_call"))).status, 400);
  assert.equal(m, 1);
  const h = D.makeDoorFetch({ ...quick, readTries: 3, fetchImpl: async (_u, init) => hang(init) });
  await assert.rejects(h("http://door", rpc("starknet_call")), /couldn't read Starknet: no answer in .* \(tried 3 times\)/, "a dead door ends in a clear error, never an endless wait");
});

test("backoff: exponential, capped, jittered ±50%", () => {
  assert.equal(D.backoffMs(0, () => 0.5), 400);
  assert.equal(D.backoffMs(3, () => 0.5), 3200);
  assert.equal(D.backoffMs(10, () => 0.5), 8000);
  assert.equal(D.backoffMs(2, () => 0), 800);
  assert.equal(D.backoffMs(2, () => 0.999), Math.round(1600 * 1.499));
  assert.equal(D.backoffMs(0, () => 0.5, 2), 2000);
});

test("sends: re-sent only when the door refused before relaying; a lost answer is never re-sent", async () => {
  const cases = [
    [[json({ error: { code: 429, message: "slow down" } }, 429), json({ result: { transaction_hash: "0x1" } })], 2, "ok"],
    [[json({ error: { code: -32005, message: "busy - try again" } }, 503), json({ result: { transaction_hash: "0x1" } })], 2, "ok"],
    [[json({ error: { code: -32603, message: "couldn't reach Starknet - try again" } }, 503)], 1, "unknown"],
    [[json({ error: "bad gateway" }, 502)], 1, "unknown"],
    [["hang"], 1, "unknown"],
    [["drop"], 1, "unknown"],
    [[json({ jsonrpc: "2.0", id: 1, error: { code: 52, message: "Invalid transaction nonce" } })], 1, "ok"],
  ];
  for (const [answers, calls, want] of cases) {
    let n = 0;
    const f = D.makeDoorFetch({ ...quick, fetchImpl: async (_u, init) => {
      const a = answers[Math.min(n++, answers.length - 1)];
      if (a === "hang") return hang(init);
      if (a === "drop") throw new TypeError("network");
      return a;
    } });
    const out = await f("http://door", rpc("starknet_addInvokeTransaction")).then(() => "ok", (e) => (D.isSendUnknown(e) ? "unknown" : String(e)));
    assert.equal(out, want, JSON.stringify(answers.map((a) => (typeof a === "string" ? a : a.status))));
    assert.equal(n, calls, "relay attempts");
  }
});

test("the hash a wallet signs is the hash it sends (so a lost answer is checked by it)", async () => {
  const pk = "0x" + "12".repeat(31);
  let seen = "";
  let body = null;
  const provider = new s.RpcProvider({ nodeUrl: "http://door", chainId: s.constants.StarknetChainId.SN_MAIN, baseFetch: D.makeDoorFetch({ ...quick, fetchImpl: async (_u, init) => {
    const j = JSON.parse(init.body);
    if (j.method === "starknet_addInvokeTransaction") { body = j.params; return hang(init); }
    return json({ jsonrpc: "2.0", id: j.id, result: "0x1" });
  } }) });
  const signer = new (class extends s.Signer { async signRaw(h) { seen = String(h); return super.signRaw(h); } })(pk);
  const acct = new s.Account({ provider, address: "0x123", signer, cairoVersion: "1" });
  const rb = { l1_gas: { max_amount: 0n, max_price_per_unit: 1n }, l2_gas: { max_amount: 10n ** 6n, max_price_per_unit: 10n ** 9n }, l1_data_gas: { max_amount: 1000n, max_price_per_unit: 1n } };
  await assert.rejects(acct.execute([{ contractAddress: "0x456", entrypoint: "transfer", calldata: ["0x1", "0x2", "0x0"] }], { tip: 0n, nonce: 7n, resourceBounds: rb }), (e) => D.isSendUnknown(e));
  assert.ok(seen && body, "signed and sent once");
  const sig = (body.invoke_transaction ?? body).signature;
  assert.ok(s.ec.starkCurve.verify(new s.ec.starkCurve.Signature(BigInt(sig[0]), BigInt(sig[1])), BigInt(seen).toString(16).padStart(64, "0"), s.ec.starkCurve.getPublicKey(pk, false)), "the signature in the sent body is over the recorded hash");
});

test("mocked run: 429s, busy and timeouts mid-run; every wallet ends landed / failed with a reason / unknown with its hash; no nonce relayed twice", async () => {
  // a model of the desk's send step (pinned against the adapter below): nonce read -> pinned-nonce send through doorFetch
  // -> lost answer = checked by the signed hash, refused before relay = sent again (same nonce)
  let rnd = 7;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const relayed = new Map();
  const door = D.makeDoorFetch({ sleep: async () => {}, rand, timeouts: { read: 15, estimate: 15, send: 15 }, fetchImpl: async (_u, init) => {
    const j = JSON.parse(init.body);
    const x = rand();
    if (x < 0.2) return json({ error: { code: 429, message: "slow down" } }, 429);
    if (x < 0.3) return json({ error: { code: -32005, message: "busy - try again" } }, 503);
    if (j.method === "starknet_getNonce") return x < 0.35 ? hang(init) : json({ jsonrpc: "2.0", id: j.id, result: "0x3" });
    if (j.method === "starknet_addInvokeTransaction") {
      const k = j.params.sender;
      relayed.set(k, (relayed.get(k) ?? 0) + 1);
      if (x < 0.4) return hang(init); // reached the node, answer lost
      return json({ jsonrpc: "2.0", id: j.id, result: { transaction_hash: "0x" + k.slice(2) + "aa" } });
    }
    return json({ jsonrpc: "2.0", id: j.id, result: null });
  } });
  const N = 60;
  const out = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const sender = "0x" + (0x100 + i).toString(16);
    let nonce;
    try { nonce = (await (await door("x", rpc("starknet_getNonce", { contract_address: sender }))).json()).result; } catch (e) { return { phase: "failed", note: String(e.message) }; }
    if (!nonce) return { phase: "failed", note: "couldn't read its nonce" };
    const signedHash = "0xfeed" + i.toString(16);
    try {
      const r = await door("x", rpc("starknet_addInvokeTransaction", { sender, nonce }));
      const j = await r.json();
      if (!r.ok || j.error) return { phase: "failed", note: j.error?.message ?? `HTTP ${r.status}` };
      return { phase: "sent", hash: j.result.transaction_hash };
    } catch (e) {
      if (D.isSendUnknown(e)) return { phase: "sent", hash: signedHash, note: "answer lost: checked by its hash" };
      return { phase: "failed", note: String(e.message) };
    }
  }));
  assert.equal(out.length, N);
  for (const o of out) assert.ok((o.phase === "sent" && /^0x[0-9a-f]+$/.test(o.hash)) || (o.phase === "failed" && o.note), JSON.stringify(o));
  for (const [k, n] of relayed) assert.equal(n, 1, `${k} relayed ${n} times`);
  assert.ok(out.some((o) => o.note === "answer lost: checked by its hash") && out.some((o) => o.phase === "sent" && !o.note), "the mock exercised both paths");
});

test("batch impact: worst-position minimum passes in EVERY landing order; the solo minimum reverts behind its own batch", () => {
  // constant-product curve buy: out(a) on reserves (x, y)
  const X = 10n ** 24n, Y = 8n * 10n ** 26n;
  const outAt = (x, y, a) => y - (x * y) / (x + a);
  const Q = (a) => outAt(X, Y, a);
  const amts = [5n, 20n, 7n, 13n, 40n, 9n].map((v) => v * 10n ** 21n);
  const total = amts.reduce((a, b) => a + b, 0n);
  const solo = amts.map(Q);
  const worst = G.batchWorstExpected(Q(total), amts.map((a) => Q(total - a)), solo);
  const slip = 300;
  const floors = worst.map((w) => G.floorOf(w, slip));
  const soloFloors = solo.map((q) => G.floorOf(q, slip));
  const orders = [[0, 1, 2, 3, 4, 5], [5, 4, 3, 2, 1, 0], [4, 0, 5, 1, 3, 2], [1, 3, 5, 0, 2, 4]];
  let soloFails = 0;
  for (const ord of orders) {
    let x = X, y = Y;
    for (const k of ord) {
      const got = outAt(x, y, amts[k]);
      assert.ok(got >= floors[k], `order ${ord} wallet ${k}`);
      if (got < soloFloors[k]) soloFails++;
      x += amts[k]; y -= got;
    }
  }
  assert.ok(soloFails > 0, "the old solo minimum fails behind a large batch (the 'fail' in the report)");
  // outsiders: an outside buy ahead of the WHOLE batch that moves the price more than the slippage makes the last wallet revert
  const front = 3n * 10n ** 22n;
  let x = X + front, y = Y - Q(front);
  for (const k of [0, 1, 2, 3, 5]) { const g = outAt(x, y, amts[k]); x += amts[k]; y -= g; }
  assert.ok(outAt(x, y, amts[4]) < floors[4], "room for anyone else is bounded by the slippage");
  // calldata rewrite: only the one curve call's minimum changes
  const pad = "0x" + "ab".repeat(16);
  const calls = [{ contract_address: "0x1", entry_point: "approve", calldata: [pad, "0x10", "0x0"] }, { contract_address: pad, entry_point: "buy_exact_in", calldata: ["0x9", "0x10", "0x0", "0x5", "0x0", "0x7"] }];
  const nc = G.withCurveMinimum(calls, { [pad]: "curvePad" }, 300n);
  assert.deepEqual(nc[1].calldata, ["0x9", "0x10", "0x0", "0x12c", "0x0", "0x7"]);
  assert.deepEqual(nc[0], calls[0]);
  assert.equal(G.withCurveMinimum(calls, {}, 300n), null);
  assert.equal(G.withCurveMinimum([...calls, calls[1]], { [pad]: "curvePad" }, 300n), null);
  assert.equal(G.withCurveMinimum(calls, { [pad]: "curvePad" }, 0n), null);
  assert.deepEqual(G.batchWorstExpected(null, [1n]), [null]);
  assert.deepEqual(G.batchWorstExpected(10n, [4n], [5n]), [5n], "never above the solo quote");
});

test("wiring: transport, hash-first send, bounded wait to 'unknown', reconcile by nonce, Check again, progress, Pro gap", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(A, /blockIdentifier: s\.BlockTag\.PRE_CONFIRMED, baseFetch: makeDoorFetch\(\) \}/);
  // pass 3: the trade's hash-first rule lives in sendLeg (a lost answer returns the signed hash, never a second send)
  assert.match(A, /signedHash: \(\) => r\.signed\.h, refusedAtDoor, isUnknown: isSendUnknown, wait,/);
  assert.match(read("lib/starknet/bundleSpeed.ts"), /if \(o\.isUnknown\(e\) && h\) return \{ ok: true, hash: "0x" \+ BigInt\(h\)\.toString\(16\), lost: true, nonce, resynced \};/);
  assert.match(A, /const l = await landed\(hash, \{ token: p\.side === "buy" \? token : STRK\.address, owner \}, LEG_WAIT_MS, watch\);\n\s+if \(l\.unknown\) \{ nonces\.delete\(feltKey\(owner\)\); put\(r\.i, \{ phase: "sent", note: l\.note \}\); return; \}/);
  assert.match(A, /if \(n === null \|\| n !== p\.nonce\) return \{ state: "pending" \};\n\s+nonces\.set\(feltKey\(p\.owner\), p\.nonce\);/);
  assert.match(A, /const calls = \(batchMin\[k\] \? \(curve \? withCurveMinimum\(plan\.calls, contracts, floorOf\(ex, slip\)\) : withSwapMinimum\(plan\.calls, contracts, x\.l\.wallet\.address, p\.side === "buy" \? token : STRK\.address, floorOf\(ex, slip\)\)\) : null\) \?\? plan\.calls;/);
  assert.match(A, /calls, sellRaw: spendOf\(x\), expected: ex,/, "the guard checks the rewritten calls");
  assert.match(A, /const js = \[\.\.\.calls, \.\.\.feeCalls\(g\.fee, referrer\)\]/, "and the rewritten calls are what is signed");
  assert.match(read("lib/client/starknetTx.ts"), /signal: AbortSignal\.timeout\(Math\.max\(1_000, Math\.min\(10_000, end - Date\.now\(\)\)\)\)/);
  const UI = read("components/bundle/StarknetDesk.tsx");
  assert.match(UI, /\{prog\.done\} of \{prog\.total\} wallet/);
  assert.match(UI, /onClick=\{checkAgain\}/);
  assert.match(UI, /nonce: pd\.nonce, at: pd\.at \}/);
  assert.match(UI, /Bundle buys after a Pro launch can be bought ahead of/);
  assert.doesNotMatch(UI.replace(/"unipad\.sn-desk-settings\.v1"/, ""), /UniPad|Launchy/);
});

test("the book remembers each send's nonce (for the reconcile), and nothing else new", () => {
  const p = { address: "0xabc", hash: "0x123", side: "buy", at: Date.now(), spent: 5n, fee: 1n, tokens: 0n, nonce: 9n };
  const t = B.serializeBook({ book: new Map(), pending: [p] });
  assert.match(t, /"n":"9"/);
  assert.deepEqual(B.parseBook(t).pending[0], p);
  const old = t.replace(/,"n":"9"/, "");
  assert.equal(B.parseBook(old).pending[0].nonce, undefined, "books written before this pass still load");
});
