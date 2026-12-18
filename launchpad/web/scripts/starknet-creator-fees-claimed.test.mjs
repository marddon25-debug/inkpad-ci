// 2026-12-07 audit M3: after a creator-fee claim landed, the card's re-read was served from the 20 s memo with the
// PRE-claim amounts, so "Claim" (and "Claim all") came back live on old numbers and a second click paid nothing for
// gas. Now the post-claim reads ask `fresh=1` (the server drops what it read before), and the card keeps the button
// disabled ("Reading…") until a read with different amounts arrives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const WEB = new URL("../", import.meta.url).pathname;
const CWD = mkdtempSync(path.join(tmpdir(), "sn-cfees-"));
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: CWD, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://127.0.0.1:9/rpc" }, timeout: 90_000 }).trim().split("\n").at(-1));

test("server: after a claim, a fresh read (or an invalidation) answers the post-claim amounts, never the memo", () => {
  const r = run(`
const { hash } = await import(${JSON.stringify(WEB + "node_modules/starknet/dist/index.mjs")});
const sel = (n) => BigInt(hash.getSelectorFromName(n));
const TRANSFER = "0x" + sel("Transfer").toString(16);
const TOKEN = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd", ACCOUNT = "0x0aaa";
let owed = 5n * 10n ** 18n;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("http://127.0.0.1:9/")) return new Response("", { status: 404 }); // price hosts: no price (amounts still exact)
  const b = JSON.parse(init.body), p = b.params;
  let result;
  if (b.method === "starknet_call") {
    const s = BigInt(p.request.entry_point_selector);
    result = s === sel("is_memecoin") ? ["0x1"] : s === sel("creator") ? [ACCOUNT] : s === sel("decimals") ? ["0x12"] : s === sel("symbol") ? ["0x544f4b"] : ["0x0"];
  } else if (b.method === "starknet_getNonce") result = "0x1";
  else if (b.method === "starknet_simulateTransactions") result = [{ fee_estimation: { overall_fee: "0x1" }, transaction_trace: { execute_invocation: { contract_address: ACCOUNT, calls: [{ contract_address: TOKEN, events: owed ? [{ keys: [TRANSFER, "0x999", ACCOUNT], data: ["0x" + owed.toString(16), "0x0"] }] : [] }] } } }];
  else return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: 20, message: "Contract not found" } }), { status: 200 });
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result }), { status: 200 });
};
const C = await import(${JSON.stringify(WEB + "lib/server/starknet/creatorFees.ts")});
const amounts = (f) => f?.pending ? "pending" : JSON.stringify(f?.receive?.map((x) => x.raw) ?? null);
const before = amounts(await C.creatorFees(TOKEN, ACCOUNT));
owed = 0n; // the claim landed
const plain = amounts(await C.creatorFees(TOKEN, ACCOUNT));
await new Promise((ok) => setTimeout(ok, C.CREATOR_FEES_FRESH_FLOOR_MS + 100));
const fresh = amounts(await C.creatorFees(TOKEN, ACCOUNT, { fresh: true }));
owed = 7n;
C.invalidateCreatorFees(TOKEN, ACCOUNT);
const invalidated = amounts(await C.creatorFees(TOKEN, ACCOUNT));
console.log(JSON.stringify({ before, plain, fresh, invalidated }));
process.exit(0);
`);
  assert.equal(r.before, '["5000000000000000000"]');
  assert.equal(r.plain, r.before, "a plain read inside 20 s is the memo (why the card needs fresh=1)");
  assert.equal(r.fresh, "[]", "the fresh read after the claim: nothing waiting");
  assert.equal(r.invalidated, '["7"]');
});

test("client: the claimed card stays disabled until amounts differ (or 30 s pass with a read in hand)", async () => {
  const { claimView, markClaimed, CLAIM_SETTLE_MS } = await import("../components/starknet/creatorFeesClaimState.ts");
  const claimable = (f) => !!f && f.eligible && !f.pending && !(f.receive !== null && !f.receive.length);
  const pre = { eligible: true, receive: [{ address: "0xT", raw: "5000" }] };
  const c = markClaimed(pre, 1_000);
  // the post-claim re-read served the old numbers: still shown, but pending (Claim disabled)
  let v = claimView({ ...pre }, c, 2_000);
  assert.equal(v.settled, false);
  assert.equal(claimable(v.f), false);
  assert.equal(v.f.pending, true);
  // no answer yet (the URL changed): the old reading, pending, so the card does not vanish
  v = claimView(null, c, 2_000);
  assert.equal(v.f.pending, true);
  assert.deepEqual(v.f.receive, pre.receive);
  // a dry run that could not answer (receive null) never re-enables it inside the window
  assert.equal(claimView({ eligible: true, receive: null }, c, 2_000).settled, false);
  // the fresh read: nothing waiting
  v = claimView({ eligible: true, receive: [] }, c, 3_000);
  assert.equal(v.settled, true);
  assert.equal(claimable(v.f), false);
  // new fees accrued meanwhile (different amounts): claimable again
  v = claimView({ eligible: true, receive: [{ address: "0xT", raw: "12" }] }, c, 3_000);
  assert.equal(v.settled, true);
  assert.equal(claimable(v.f), true);
  // the same numbers 30 s on: trusted (fees that really are unchanged)
  assert.equal(claimView({ ...pre }, c, 1_000 + CLAIM_SETTLE_MS).settled, true);
});

test("wiring: the hook reads fresh=1 after a claim and marks it claimed; the route passes `fresh`", () => {
  const H = readFileSync(WEB + "components/starknet/useCreatorFees.ts", "utf8");
  assert.match(H, /\$\{after \? "&fresh=1" : ""\}/);
  assert.match(H, /setClaimed\(markClaimed\(f, Date\.now\(\)\)\);\n\s+setBump/);
  assert.match(H, /setClaimed\(markClaimed\(shownRef\.current, Date\.now\(\)\)\);/, "Claim all (bumpOuter) marks every row too");
  assert.match(readFileSync(WEB + "app/api/starknet/creator-fees/route.ts", "utf8"), /creatorFees\(token, account, \{ fresh: u\.searchParams\.get\("fresh"\) === "1" \}\)/);
});
