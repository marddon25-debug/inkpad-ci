// Bundle desk speed (2026-12-11, owner: "100 wallets, working instantly"): a send lane used to await its wallet's
// RECEIPT before sending the next wallet, so 100 wallets took 25 x (send + block + receipt poll) just to be submitted.
// Now every trade and collect send hands its receipt wait to a separate bounded lane; "done" still comes only from
// each wallet's own receipt (owner rule: nothing shown as landed before its success receipt).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const A = readFileSync(new URL("../lib/client/bundle/starknetAdapter.ts", import.meta.url), "utf8");
const body = (from, to) => A.slice(A.indexOf(from), A.indexOf(to, A.indexOf(from)));

test("trade: the send lane does not await the receipt; receipts run in their own lane and are all awaited", () => {
  const t = body("await pool(go, stagger ? 1 : SEND_LANES,", "kickTrades();");
  const sent = t.indexOf('put(r.i, { phase: "sent", hash');
  const wait = t.indexOf("await landed(hash");
  assert.ok(sent > 0 && wait > sent, "receipt read after the sent state");
  assert.match(t.slice(sent, wait), /settling\.push\(receipts\(async \(\) => \{/, "the receipt wait is handed to the receipt lane");
  assert.match(t, /await Promise\.all\(settling\);\s*(?:if \(go\.length\) p\.onTiming\?\.\(\{[^\n]*\}\);\s*)?$/, "the run returns only after every receipt lane finished (its timing reported after)");
  assert.match(t, /put\(r\.i, l\.ok \? \{ phase: "done"/, "done only from the receipt");
});

test("collect: same split", () => {
  const t = body("await pool(okP, SEND_LANES,", "return states;");
  assert.match(t, /settling\.push\(receipts\(async \(\) => \{\s*const l = await landed\(sentHash/);
  assert.match(t, /await Promise\.all\(settling\);\s*$/);
});

test("receipts: every wait of a run shares ONE status poll (createTxWatch), the receipt lane only bounds memory", () => {
  assert.equal((A.match(/const receipts = limiter\(RECEIPT_LANES\), settling: Promise<void>\[\] = \[\], watch = createTxWatch\(\);/g) ?? []).length, 4, "trade, sweep, claim and collect-claimed (2026-12-12 fees & rewards)");
  assert.match(A, /LEG_WAIT_MS, watch\);/);
  assert.match(A, /const rc = watch \? await watch\(hash, timeoutMs, fill\) : await waitStarknetTx\(hash, timeoutMs, fill\);/);
  assert.match(A, /function limiter\(n: number\)/);
});

// Fork run 2026-12-11 (100 fresh wallets, the desk's Fund then Buy): the desk funds with fundAsset, which never started
// the accounts' deploys, so the first buy deployed all 100 inside step 3, AFTER the quotes: the confirm came >60 s after
// them and every one of the 100 buys was refused as stale. Deploys now start right after funding and are awaited
// before anything is quoted.
test("fundAsset (the desk's Fund) starts each funded wallet's deploy in the background, as fund() does", () => {
  const f = body("export async function fundAsset(", "function validReferrer(");
  assert.match(f, /if \(same\(asset, STRK\.address\)\) \{[\s\S]*?void pool\(mine, 6, \(w\) => ensureDeployed\(w\)\.catch\(\(\) => 0n\)\);/);
});

test("trade deploys missing accounts BEFORE the balance read and the quotes (the stale clock starts after)", () => {
  const t = body("async trade(p) {", "async fund(p) {");
  const dep = t.indexOf("ensureDeployed(l.wallet)"), pre = t.indexOf("const pre = await balancesMany("), quoted = t.indexOf("const plannedAt = Date.now();");
  assert.ok(dep > 0 && dep < pre && pre < quoted, "deploy -> balances -> quotes");
  assert.match(t.slice(t.lastIndexOf("await pool(", dep), dep), /live\[i\] && !deployed\.has\(l\.wallet\.address\)/);
});
