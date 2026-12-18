// lib/tron/grid.ts with a mocked fetch and a virtual clock: the token bucket holds keyless
// TronGrid's 3 req/s, a 429 ("suspended for 4s") pauses EVERY caller for the stated time,
// timeouts abort and retry, 5xx retries with backoff, 4xx does not, and triggerconstantcontract
// answers (success / FAILED with hex message) are read correctly.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const g = await import("../lib/tron/grid.ts");
const pad = await import("../lib/tron/pad.ts");
const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
const { encodeAbiParameters, encodeErrorResult } = await import("viem");

function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; }, get t() { return t; } };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("token bucket: a burst of 3, then ~3 per second", async () => {
  const c = clock();
  const b = new g.Bucket(3, 3, c.now, c.sleep);
  const t0 = c.t;
  const at = [];
  for (let i = 0; i < 9; i++) { await b.take(); at.push(c.t - t0); }
  assert.deepEqual(at.slice(0, 3), [0, 0, 0]);
  assert.ok(at[8] >= 1900 && at[8] <= 2100, `9th request at ${at[8]} ms`);
  for (let i = 4; i < 9; i++) assert.ok(at[i] - at[i - 1] >= 330, `spacing ${at[i] - at[i - 1]}`);
});

test("429 suspends the whole bucket for the stated time, then the request succeeds", async () => {
  const c = clock();
  const calls = [];
  const replies = [
    new Response('{"Error":"request rate exceeded the allowed_rps(3), and the query server is suspended for 4s"}', { status: 429 }),
    json({ ok: 1 }),
  ];
  const grid = g.createGrid({ fullHost: "https://x/", fetch: async (u) => { calls.push([u, c.t]); return replies.shift(); }, now: c.now, sleep: c.sleep });
  const r = await grid.post("/wallet/getnowblock", {});
  assert.deepEqual(r, { ok: 1 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "https://x/wallet/getnowblock");
  assert.ok(calls[1][1] - calls[0][1] >= 4500, `retried after ${calls[1][1] - calls[0][1]} ms`);
  assert.equal(g.suspensionMs("suspended for 9s"), 9500);
  assert.equal(g.suspensionMs("?"), 4500);
});

test("a rate-limit message inside an HTTP 200 is treated as a 429", async () => {
  const c = clock();
  const replies = [json({ Error: "request rate exceeded the allowed_rps(3), and the query server is suspended for 2s" }), json({ fine: true })];
  const grid = g.createGrid({ fullHost: "https://x", fetch: async () => replies.shift(), now: c.now, sleep: c.sleep });
  const t0 = c.t;
  assert.deepEqual(await grid.get("/v1/accounts/T"), { fine: true });
  assert.ok(c.t - t0 >= 2500);
});

test("5xx retries with backoff and gives up after the retry budget; 4xx fails at once", async () => {
  const c = clock();
  let n = 0;
  const grid = g.createGrid({ fullHost: "https://x", fetch: async () => { n++; return new Response("bad gateway", { status: 502 }); }, now: c.now, sleep: c.sleep, retries: 2 });
  await assert.rejects(grid.post("/a", {}), (e) => e instanceof g.TronGridError && e.status === 502);
  assert.equal(n, 3);
  n = 0;
  const g4 = g.createGrid({ fullHost: "https://x", fetch: async () => { n++; return new Response("no", { status: 400 }); }, now: c.now, sleep: c.sleep });
  await assert.rejects(g4.post("/a", {}), /HTTP 400/);
  assert.equal(n, 1);
});

test("per-request timeout aborts a hung request and retries it", async () => {
  let n = 0;
  const hang = (u, init) => new Promise((resolve, reject) => {
    n++;
    if (n === 2) return resolve(json({ late: false }));
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  const grid = g.createGrid({ fullHost: "https://x", fetch: hang, timeoutMs: 30, backoffMs: 1 });
  assert.deepEqual(await grid.post("/a", {}), { late: false });
  assert.equal(n, 2);
  const never = g.createGrid({ fullHost: "https://x", fetch: (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("x"), { name: "AbortError" })))), timeoutMs: 20, retries: 1, backoffMs: 1 });
  await assert.rejects(never.post("/a", {}), (e) => e.code === "TIMEOUT");
});

test("only addresses go in URLs: bodies are POSTed as JSON", async () => {
  let seen;
  const grid = g.createGrid({ fullHost: "https://x", fetch: async (u, init) => { seen = { u, init }; return json({ result: { result: true }, constant_result: [encodeAbiParameters([{ type: "uint256" }], [7n]).slice(2)], energy_used: 321 }); } });
  const v = await pad.readView(grid, "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a", tronLaunchpadAbi, "creationFee");
  assert.equal(v, 7n);
  assert.equal(seen.u, "https://x/wallet/triggerconstantcontract");
  assert.equal(seen.init.method, "POST");
  const body = JSON.parse(seen.init.body);
  assert.equal(body.function_selector, "creationFee()");
  assert.equal(body.contract_address, "41fb3b3134f13ccd2c81f4012e53024e8135d58fee");
  assert.equal(body.visible, false);
});

test("triggerconstantcontract: FAILED answers become revert sentences", async () => {
  const revert = encodeErrorResult({ abi: tronLaunchpadAbi, errorName: "NotCurve" }).slice(2);
  const grid = g.createGrid({ fullHost: "https://x", fetch: async () => json({ result: { result: true, message: "524556455254206f70636f6465206578656375746564" }, transaction: { ret: [{ ret: "FAILED" }] }, constant_result: [revert], energy_used: 900 }) });
  const r = await pad.triggerConstant(grid, { contract: "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a", call: pad.encodeCall(tronLaunchpadAbi, "curveState", ["0x0000000000000000000000000000000000000001"]) });
  assert.equal(r.ok, false);
  assert.match(r.revert, /not trading on the curve/);
  await assert.rejects(pad.readView(grid, "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a", tronLaunchpadAbi, "curveState", ["0x0000000000000000000000000000000000000001"]), /not trading on the curve/);
  assert.equal(g.gridMessage("524556455254206f70636f6465206578656375746564"), "REVERT opcode executed");
});
