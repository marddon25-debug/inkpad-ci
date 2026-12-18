// Creator-fee claim for every creator (owner 2026-12-06: "fix the claim button for other users"). On the live server
// every creator but $STARKPAD's got {"fees":null} after 9.2 s: the answer waited for the claim's dry run plus a price
// for each asset (sequential) plus the launched token's cold market read, and the card hid on a miss. Pinned: the
// creator check answers on its own within ~2.5 s ("pending", amounts never guessed, claim button waits), a
// non-creator is told so at once, the dry-run answer replaces it when it lands, and reads never pile up copies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const WEB = new URL("../", import.meta.url).pathname;
const run = (probe) => JSON.parse(execFileSync(process.execPath, ["--experimental-transform-types", "--no-warnings", "--conditions=react-server", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", probe], { cwd: WEB, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", STARKNET_RPC_URL: "http://127.0.0.1:9" } }).trim().split("\n").at(-1));

test("slow dry run: the creator gets the card at once (pending), a non-creator gets eligible:false, then the real answer", () => {
  const r = run(`
const TOKEN = "0x042ef227cd6f4bf8f22f967b5e1e166415d4bcb69cdd423678aa1da04fb4348b";
const CREATOR = "0x07f9220c20f0b0990d01fbe735b4fa5748297d35e6aebb1af183e5065d0659d2";
let simCalls = 0;
const { hash } = await import("starknet");
const sel = (n) => BigInt(hash.getSelectorFromName(n));
globalThis.fetch = async (url, init) => {
  const b = JSON.parse(init.body);
  const one = async (x) => {
    if (x.method === "starknet_call") {
      const s = BigInt(x.params.request.entry_point_selector);
      if (s === sel("is_memecoin")) return { jsonrpc: "2.0", id: x.id, result: ["0x1"] };
      if (s === sel("creator")) return { jsonrpc: "2.0", id: x.id, result: [CREATOR] };
    }
    if (/simulate|estimate/.test(x.method)) simCalls++;
    await new Promise((r) => setTimeout(r, 4000)); // a busy server: the dry run (and anything else) is slow
    return { jsonrpc: "2.0", id: x.id, error: { code: 40, message: "contract error" } };
  };
  return new Response(JSON.stringify(Array.isArray(b) ? await Promise.all(b.map(one)) : await one(b)), { status: 200 });
};
const C = await import(${JSON.stringify(WEB + "lib/server/starknet/creatorFees.ts")});
let t0 = Date.now();
const first = await C.creatorFees(TOKEN, "0x" + CREATOR.slice(3)); // unpadded address: the same account
const firstMs = Date.now() - t0;
t0 = Date.now();
const other = await C.creatorFees(TOKEN, "0x0123");
const otherMs = Date.now() - t0;
const again = await C.creatorFees(TOKEN, CREATOR); // still reading: pending again, no second read started
await new Promise((r) => setTimeout(r, 12000));
const done = await C.creatorFees(TOKEN, CREATOR);
console.log(JSON.stringify({ firstMs, first, otherMs, other, againPending: again?.pending === true, done, simCalls }));`);
  assert.ok(r.firstMs < 3500, `the creator's first answer within ~2.5 s: ${r.firstMs} ms`);
  assert.equal(r.first.eligible, true);
  assert.equal(r.first.pending, true);
  assert.equal(r.first.receive, null, "no amounts guessed while the dry run reads");
  assert.equal(r.first.call.entry_point, "withdraw_creator_fees");
  assert.equal(BigInt(r.first.call.calldata[1]), BigInt("0x07f9220c20f0b0990d01fbe735b4fa5748297d35e6aebb1af183e5065d0659d2"), "pays the connected wallet");
  assert.equal(r.other.eligible, false);
  assert.equal(r.other.call, null);
  assert.ok(r.otherMs < 3500);
  assert.ok(r.againPending);
  assert.ok(r.done && !r.done.pending, "the dry run's answer replaces the pending one");
  assert.equal(r.done.eligible, true);
});

test("card: pending shows the card, claim waits for the dry run's amounts, polls every 5 s meanwhile", () => {
  const s = readFileSync(WEB + "components/starknet/ClaimCreatorFees.tsx", "utf8");
  const h = readFileSync(WEB + "components/starknet/useCreatorFees.ts", "utf8");
  assert.match(h, /every: pending \|\| claimed \? 5_000 : known \? 60_000 : 15_000/);
  assert.match(s, /disabled=\{busy \|\| !conn \|\| nothing \|\| !!f\.pending\}/);
  assert.match(h, /if \(!conn \|\| busy \|\| !claimable\(f\)\) return;/);
  assert.match(h, /!!f && f\.eligible && !!f\.call && !f\.pending/, "a pending read is never claimable");
  assert.match(h, /f\.pending \? "Reading what a claim pays now…"/);
  assert.match(h, /if \(r\.state === "succeeded"\) \{\s*setDone/, "Claimed only after the receipt");
  const sv = readFileSync(WEB + "lib/server/starknet/creatorFees.ts", "utf8");
  assert.match(sv, /export const CREATOR_FEES_QUICK_MS = 2_500;/);
  assert.match(sv, /receive = await Promise\.all\(/, "assets priced at the same time");
  assert.match(sv, /return \{ token, source: t\.source, creator: t\.creator, eligible: true, receive: null, usd: null, call: t\.call\(account\), \.\.\.\(t\.pre \? \{ pre: t\.pre \} : \{\}\), pending: true \};/);
});
