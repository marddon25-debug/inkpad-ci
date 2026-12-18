// Starknet L1 explorer prototype (lib/starknet/l1/rpc.ts, dark behind NEXT_PUBLIC_STARKNET_L1=1) against REAL answers
// of a starknet-l1 devnet node (scripts/fixtures/starknet-l1: recorded on GitHub Actions by the private repo
// heroshi877/starknet-l1-devnet, workflow record.yml, `scripts/devnet.sh 3` with the API on the first producer; the
// node is never built on the serving Mac). Each fixture is {name, recorded_at, request, response} with the node's
// whole JSON-RPC envelope. docs: launchpad/docs/STARKNET_L1_NOTES.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const L1 = await import("../lib/starknet/l1/rpc.ts");
const F = await import("../lib/format.ts");

const WEB = fileURLToPath(new URL("../", import.meta.url));
const DIR = join(WEB, "scripts/fixtures/starknet-l1");
const has = (n) => existsSync(join(DIR, `${n}.json`));
const fx = (n) => JSON.parse(readFileSync(join(DIR, `${n}.json`), "utf8"));
const result = (n) => fx(n).response.result;
const src = (p) => readFileSync(join(WEB, p), "utf8");

// A transport that answers from the recordings: a request is matched to a recorded one by method and params.
function replay() {
  const book = [];
  for (const f of readdirSync(DIR).filter((f) => f.endsWith(".json") && f !== "manifest.json")) {
    const j = JSON.parse(readFileSync(join(DIR, f), "utf8"));
    if (j.request && !Array.isArray(j.request) && j.request.method && j.response) book.push([j.request.method, j.request.params ?? null, j.response]);
  }
  const recent = fx("blocks_recent").responses;
  // the client reads a transaction's block by hash with bodies: answer those from the same recorded blocks
  for (const r of [...recent, fx("getBlock_with_txs").response]) {
    if (!r.result) continue;
    book.push(["spq_getBlock", { block_id: r.result.height, bodies: true }, r]);
    book.push(["spq_getBlock", { block_id: r.result.hash, bodies: true }, r]);
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const one = (req) => {
    const hit = book.find(([m, p]) => m === req.method && same(p, req.params ?? null));
    if (!hit) return { jsonrpc: "2.0", id: req.id, error: { code: -1, message: `no recording for ${req.method} ${JSON.stringify(req.params)}` } };
    return { ...hit[2], id: req.id };
  };
  return async (body) => (Array.isArray(body) ? body.map(one).reverse() /* any order, matched by id */ : one(body));
}

test("the recording: manifest names the upstream commit, every read method was recorded", () => {
  const m = fx("manifest");
  assert.match(m.starknet_l1.commit, /^[0-9a-f]{40}$/);
  assert.equal(m.devnet.producers, 3);
  for (const n of ["getNetwork", "getTip", "getBlock_latest", "getBlock_with_txs", "getBlock_genesis", "getAccount_sender", "getAccount_missing", "getTransactionStatus_included", "getTransactionStatus_unknown", "blocks_recent", "health"]) {
    assert.ok(has(n), `${n} recorded`);
  }
  for (const f of m.files) assert.ok(existsSync(join(DIR, f)), f);
});

test("spq_getNetwork: devnet facts, API v0, the scheme the network signs with", () => {
  const n = L1.parseNetwork(result("getNetwork"));
  assert.match(n.apiVersion, /^0\.\d+\.\d+$/);
  assert.equal(Number(n.apiVersion.split(".")[0]), L1.L1_API_MAJOR);
  assert.ok(["SLH-BLAKE2s-128s", "SLH-DSA-SHA2-128s"].includes(n.scheme), n.scheme);
  assert.equal(n.txFormat, "transfer");
  assert.equal(n.blockIntervalSecs, 10);
  assert.equal(n.maxFutureTimestampSecs, 60);
  assert.equal(n.fundedAccounts, 256);
  assert.equal(n.nodeCommit, fx("manifest").starknet_l1.commit.slice(0, 7));
  assert.ok(L1.isHex32(n.genesisHash));
  assert.equal(L1.parseBlock(result("getBlock_genesis")).hash, n.genesisHash);
});

test("spq_getTip and spq_getBlock: the tip and its block agree; amounts stay decimal strings", () => {
  const tip = L1.parseTip(result("getTip"));
  assert.equal(typeof tip.nextBasePrice, "string");
  assert.ok(L1.isU128String(tip.nextBasePrice));
  const byHash = L1.parseBlock(result("getBlock_by_hash"));
  assert.equal(byHash.hash, tip.hash);
  assert.equal(byHash.height, tip.height);
  assert.equal(byHash.timestamp, tip.timestamp);
  assert.equal(byHash.transactions, undefined, "no bodies unless asked");
  const latest = L1.parseBlock(result("getBlock_latest_bodies"));
  assert.ok(Array.isArray(latest.transactions));
  assert.equal(latest.releaseCommitment, null, "the account design's header field is not served yet");
  assert.equal(latest.releases, undefined);
});

test("genesis: height 0, the fixed devnet timestamp, no transactions, no gas", () => {
  const g = L1.parseBlock(result("getBlock_genesis"));
  assert.equal(g.height, 0);
  assert.equal(g.timestamp, 1_762_000_000);
  assert.deepEqual(g.txHashes, []);
  assert.deepEqual(g.transactions, []);
  assert.equal(g.gas, 0);
  assert.equal(g.parentHash, `0x${"0".repeat(64)}`);
});

test("a block the node does not store is null, by hash and by a height ahead of the tip", () => {
  assert.equal(L1.parseBlock(result("getBlock_unknown_hash")), null);
  assert.equal(L1.parseBlock(result("getBlock_height_ahead")), null);
});

test("20 recorded blocks chain: heights step by one, parents link, time moves forward", () => {
  const blocks = fx("blocks_recent").responses.map((r) => L1.parseBlock(r.result));
  assert.ok(blocks.length >= 15, `${blocks.length} blocks`);
  for (let i = 0; i + 1 < blocks.length; i++) {
    assert.equal(blocks[i].height, blocks[i + 1].height + 1);
    assert.equal(blocks[i].parentHash, blocks[i + 1].hash);
    assert.ok(blocks[i].timestamp > blocks[i + 1].timestamp, "timestamps grow (W item 32)");
  }
  assert.ok(blocks.some((b) => b.txHashes.length > 0), "the devnet wallet's payments are in them");
});

test("gas: every recorded block's header gas is its bodies' gas under ledger_core's v0 costs", () => {
  const blocks = [...fx("blocks_recent").responses.map((r) => r.result), result("getBlock_with_txs")].map(L1.parseBlock);
  let checked = 0;
  for (const b of blocks) {
    const g = L1.blockGasBreakdown(b);
    assert.ok(g, `bodies of ${b.height}`);
    assert.ok(g.consistent, `block ${b.height}: gas ${b.gas} within [${g.sumMin}, ${g.sumMax}] in steps of a record`);
    assert.ok(Number.isInteger(g.recordsCreated) && g.recordsCreated >= 0);
    if (b.txHashes.length) checked++;
    // burned is exact from the header
    assert.equal(L1.blockBurned(b), BigInt(b.gas) * BigInt(b.basePrice));
  }
  assert.ok(checked >= 3, `${checked} blocks with transactions checked`);
  // the cheapest transfer: one recipient with a record
  assert.deepEqual(L1.txGasBounds({ transfers: [{ recipient: `0x${"1".repeat(64)}`, amount: "1" }], definition: null }), { min: 53_048, max: 73_048 });
  // a 16-recipient body: 80 + 16 x 48 bytes
  const sixteen = { transfers: Array.from({ length: 16 }, (_, i) => ({ recipient: `0x${i.toString(16).padStart(64, "0")}`, amount: "1" })), definition: null };
  assert.equal(L1.bodyBytes(sixteen), 848);
  assert.deepEqual(L1.txGasBounds(sixteen), { min: 50_000 + 17 * 500 + 848 * 16, max: 50_000 + 17 * 500 + 848 * 16 + 16 * 20_000 });
});

test("fees: base price burned, min(priority, price - base) to the producer", () => {
  const b = L1.parseBlock(result("getBlock_with_txs"));
  const body = b.transactions[0];
  const g = L1.blockGasBreakdown(b);
  const gas = g.exactGas[0] ?? L1.txGasBounds(body).min;
  const fee = L1.txFee(gas, body.price, body.priority, b.basePrice);
  assert.ok(fee);
  assert.equal(fee.burned, BigInt(gas) * BigInt(b.basePrice));
  assert.equal(fee.total, fee.burned + fee.toProducer);
  assert.equal(L1.priorityFeePerGas("10", "3", "1"), 3n);
  assert.equal(L1.priorityFeePerGas("10", "30", "1"), 9n);
  assert.equal(L1.priorityFeePerGas("1", "3", "2"), null, "below the base price: no block includes it");
});

test("spq_getTransactionStatus: included (block, position, depth), unknown", () => {
  const st = L1.parseTxStatus(result("getTransactionStatus_included"));
  assert.equal(st.status, "included");
  const b = L1.parseBlock(result("getBlock_with_txs"));
  assert.equal(st.blockHash, b.hash);
  assert.equal(st.height, b.height);
  assert.equal(b.txHashes[st.position], fx("getTransactionStatus_included").request.params.hash);
  assert.equal(st.depth, st.tip.height - st.height + 1);
  assert.equal(st.priceBelowBase, null);
  const unknown = L1.parseTxStatus(result("getTransactionStatus_unknown"));
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.blockHash, null);
  assert.equal(unknown.depth, null);
});

test("a transaction in the pool and its status", { skip: has("getTransactionStatus_pool") ? false : "no pool transaction was caught in this recording" }, () => {
  const a = L1.parseAccount(result("getAccount_with_pool_tx"));
  assert.ok(a.poolTx);
  const st = L1.parseTxStatus(result("getTransactionStatus_pool"));
  assert.equal(st.status, "pool");
  assert.equal(typeof st.priceBelowBase, "boolean");
  assert.equal(st.blockHash, null);
});

test("spq_getAccount: a funded sender, a new record, a missing record (exists false, zeros)", () => {
  const s = L1.parseAccount(result("getAccount_sender"));
  assert.equal(s.exists, true);
  assert.ok(BigInt(s.balance) > 0n && BigInt(s.balance) < 1_000_000_000_000_000n, "a funded account that has paid fees");
  assert.ok(s.nonce >= 1);
  const m = L1.parseAccount(result("getAccount_missing"));
  assert.deepEqual([m.exists, m.balance, m.nonce, m.poolTx], [false, "0", 0, null]);
  const reward = L1.parseAccount(result("getAccount_reward"));
  assert.equal(reward.exists, true, "the producer's reward address holds its rewards");
  assert.ok(BigInt(reward.balance) >= 1_000_000n);
  const pinned = fx("getAccount_pinned_tip").response;
  if (pinned.result) assert.equal(L1.parseAccount(pinned.result).tip.hash, fx("getAccount_pinned_tip").request.params.at);
  else assert.equal(pinned.error.message, "TIP_MOVED", "the tip moved between the two reads");
});

test("errors: TIP_MOVED with the tip, invalid params, unknown method, malformed submission; [] on spq_getTip is not one", () => {
  const err = (n) => { const e = fx(n).response.error; assert.ok(e, `${n} is an error`); return new L1.L1RpcError(e.code, e.message, e.data); };
  const moved = err("getAccount_tip_moved");
  assert.equal(moved.code, 20);
  assert.equal(moved.kind, "TIP_MOVED");
  assert.ok(L1.isHex32(moved.data.tip.hash));
  assert.equal(err("getTransactionStatus_tip_moved").kind, "TIP_MOVED");
  for (const n of ["error_uppercase_hex", "error_short_hex", "error_unknown_param", "error_bad_block_id"]) assert.equal(err(n).kind, "INVALID_PARAMS", n);
  assert.equal(err("error_unknown_method").kind, "METHOD_NOT_FOUND");
  const mal = err("error_submit_malformed");
  assert.equal(mal.code, 1);
  assert.equal(mal.kind, "MALFORMED_TRANSACTION");
  assert.equal(typeof mal.data.reason, "string");
  // a method without params ignores an empty positional array (recorded: the tip, not an error)
  assert.equal(L1.parseTip(fx("error_positional_params").response.result).height >= 0, true);
  assert.equal(L1.describeL1Error(moved), "The chain moved on; reading again");
});

test("GET /health: 200 ok with the tip height and peers", () => {
  const h = fx("health");
  const p = L1.parseHealth(h.http_status, h.body);
  assert.equal(p.ok, true);
  assert.ok(p.tipHeight >= 15);
  assert.ok(p.peers >= 1);
  assert.equal(L1.healthUrl("http://127.0.0.1:9545/v0"), "http://127.0.0.1:9545/health");
});

test("a batch is answered as an array, matched by id", () => {
  const b = fx("batch_tip_network");
  assert.ok(Array.isArray(b.response));
  const byId = new Map(b.response.map((e) => [e.id, e.result]));
  L1.parseTip(byId.get(1));
  L1.parseNetwork(byId.get(2));
});

test("L1Client over the recordings: reads, batches of blocks, a transaction's body from its block, search", async () => {
  const c = new L1.L1Client(replay());
  const tip = await c.tip();
  assert.equal(tip.hash, result("getTip").hash);
  assert.equal((await c.network()).scheme, result("getNetwork").scheme);
  const top = fx("blocks_recent").request.from_height;
  const recent = await c.recentBlocks(top, 5);
  assert.deepEqual(recent.map((b) => b.height), [top, top - 1, top - 2, top - 3, top - 4]);
  const settled = await c.blocks([top, 999_999], true);
  assert.equal(settled[0].ok, true);
  assert.equal(settled[1].ok, false, "an unrecorded read comes back as that entry's error, not a thrown batch");
  const hash = fx("getTransactionStatus_included").request.params.hash;
  const v = await c.transaction(hash);
  assert.equal(v.status.status, "included");
  assert.equal(v.body.hash, hash);
  assert.equal(v.block.hash, v.status.blockHash);
  const unknownTx = await c.transaction(fx("getTransactionStatus_unknown").request.params.hash);
  assert.deepEqual([unknownTx.body, unknownTx.block], [null, null]);
  assert.deepEqual(await c.find(result("getBlock_by_hash").hash), { kind: "block", value: result("getBlock_by_hash").hash });
  assert.equal((await c.account(result("getAccount_missing").address)).exists, false);
  await assert.rejects(c.account(result("getAccount_sender").address, result("getBlock_genesis").hash), (e) => e instanceof L1.L1RpcError && e.kind === "TIP_MOVED");
  await assert.rejects(c.blocks(Array.from({ length: 51 }, (_, i) => i)), RangeError);
});

test("an account's movements are found by scanning blocks (no node index by account)", () => {
  const blocks = fx("blocks_recent").responses.map((r) => L1.parseBlock(r.result));
  const sender = result("getAccount_sender").address;
  const moves = L1.movementsOf(sender, [...blocks, L1.parseBlock(result("getBlock_with_txs"))]);
  assert.ok(moves.some((m) => m.direction === "out"));
  for (const m of moves) assert.ok(L1.isU128String(m.amount));
  for (let i = 0; i + 1 < moves.length; i++) assert.ok(moves[i].height >= moves[i + 1].height, "newest first");
});

test("strict parsing: the node's hex and decimal forms only; anything else is an error, never a guess", () => {
  const tip = result("getTip");
  assert.throws(() => L1.parseTip({ ...tip, hash: tip.hash.toUpperCase().replace("0X", "0x") }), L1.L1ParseError);
  assert.throws(() => L1.parseTip({ ...tip, next_base_price: 1 }), L1.L1ParseError, "a price as a JSON number");
  assert.throws(() => L1.parseTip({ ...tip, next_base_price: "01" }), L1.L1ParseError);
  assert.throws(() => L1.parseTxStatus({ tip: { hash: tip.hash, height: 1 }, status: "included" }), L1.L1ParseError, "included without its block");
  const b = result("getBlock_with_txs");
  assert.throws(() => L1.parseBlock({ ...b, transactions: b.transactions.slice(1) }), L1.L1ParseError, "bodies out of step");
  assert.equal(L1.parseBlock({ ...b, transactions: null }).transactions, null, "the node lacks a body");
  assert.ok(L1.isU128String((2n ** 128n - 1n).toString()));
  assert.ok(!L1.isU128String((2n ** 128n).toString()));
});

test("what people type: hex normalized to the node's form, heights, nothing else", () => {
  const h = "AB".repeat(32);
  assert.equal(L1.normalizeHex32(h), `0x${"ab".repeat(32)}`);
  assert.equal(L1.normalizeHex32(` 0X${h} `), `0x${"ab".repeat(32)}`);
  assert.equal(L1.normalizeHex32("0x1234"), null);
  assert.equal(L1.normalizeHex32(null), null);
  assert.deepEqual(L1.parseL1Query("1,234"), { kind: "height", height: 1234 });
  assert.deepEqual(L1.parseL1Query(h), { kind: "hex32", value: `0x${"ab".repeat(32)}` });
  assert.equal(L1.parseL1Query("pending"), null);
});

test("design-only fields (ACCOUNT_TX_DESIGN.md 4.4) parse when a node serves them; recorded nodes do not", () => {
  // A recorded block with the account design's fields added by hand: NOT a recording (no node serves them yet).
  const b = result("getBlock_with_txs");
  const tx = b.tx_hashes[0];
  const designed = L1.parseBlock({
    ...b,
    release_commitment: `0x${"0".repeat(63)}1`,
    releases: [{ hash: tx, sender: b.transactions[0].sender, outcome: "dropped", reason: "canceled" }, { hash: tx, sender: b.transactions[0].sender, outcome: "rescheduled", release_time: b.timestamp + 6 }],
    transactions: b.transactions.map((t, i) => (i ? t : { ...t, effect: { kind: "delayed", release_time: b.timestamp + 4 } })),
  });
  assert.equal(designed.releases.length, 2);
  assert.equal(designed.releases[0].reason, "canceled");
  assert.equal(designed.releases[1].releaseTime, b.timestamp + 6);
  assert.deepEqual(designed.transactions[0].effect, { kind: "delayed", releaseTime: b.timestamp + 4 });
  assert.throws(() => L1.parseBlock({ ...b, releases: [{ hash: tx, sender: tx, outcome: "lost" }] }), L1.L1ParseError);
  const st = L1.parseTxStatus({ ...result("getTransactionStatus_included"), delayed: { state: "waiting", release_time: 5 } });
  assert.deepEqual(st.delayed, { state: "waiting", reason: null, releaseTime: 5, blockHash: null });
  // and no recorded answer carries them
  for (const r of fx("blocks_recent").responses) assert.ok(!("releases" in r.result) && !("release_commitment" in r.result));
});

test("fmtInt (lib/format.ts): exact grouping of base units, the unknown mark otherwise", () => {
  assert.equal(F.fmtInt("1000000000000000"), "1,000,000,000,000,000");
  assert.equal(F.fmtInt((2n ** 128n - 1n).toString()), "340,282,366,920,938,463,463,374,607,431,768,211,455");
  assert.equal(F.fmtInt(2n ** 64n), "18,446,744,073,709,551,616");
  assert.equal(F.fmtInt(0), "0");
  assert.equal(F.fmtInt("0"), "0");
  for (const v of [null, undefined, "", "1.5", "-3", "01", NaN, -1, 1.5, -1n]) assert.equal(F.fmtInt(v), F.DASH, String(v));
});

// ---- the prototype stays dark, read-only and STARKPad-branded ----------------------------------------------------

const walk = (d) => readdirSync(join(WEB, d)).flatMap((f) => (statSync(join(WEB, d, f)).isDirectory() ? walk(`${d}/${f}`) : [`${d}/${f}`]));
const PAGES = walk("app/(site)/starknet/l1").filter((f) => f.endsWith("page.tsx"));
const COMPONENTS = walk("components/starknet/l1").filter((f) => f.endsWith(".tsx"));

test("dark: the flag is off unless NEXT_PUBLIC_STARKNET_L1=1; every page and the API refuse when it is off", () => {
  assert.match(src("lib/starknet/l1/flag.ts"), /export const STARKNET_L1 = process\.env\.NEXT_PUBLIC_STARKNET_L1 === "1";/);
  assert.equal(PAGES.length, 5);
  for (const p of PAGES) {
    const s = src(p);
    assert.match(s, /if \(!STARKNET_L1\) notFound\(\);/, p);
    assert.match(s, /robots: \{ index: false, follow: false \}/, p);
  }
  const route = src("app/api/starknet/l1/route.ts");
  assert.match(route, /if \(!STARKNET_L1\) return NextResponse\.json\(\{ error: "not found" \}, \{ status: 404 \}\);/);
  assert.match(route, /process\.env\.STARKNET_L1_RPC_URL/);
  assert.doesNotMatch(route, /export async function (POST|PUT|DELETE|PATCH)/);
});

test("read-only v1: nothing sends a transaction or touches a key", () => {
  const files = ["app/api/starknet/l1/route.ts", "lib/starknet/l1/rpc.ts", ...COMPONENTS, ...PAGES];
  for (const f of files) {
    const s = src(f);
    assert.doesNotMatch(s, /SPQ\.submit\b|\(\s*"spq_submitTransaction"|submitTransaction\(/, `${f} submits`);
    assert.doesNotMatch(s, /privateKey|secretKey|mnemonic|\bseed\b/i, `${f} handles keys`);
  }
  assert.ok(!L1.L1_READ_METHODS.includes(L1.SPQ.submit));
});

test("STARKPad brand only, no emoji, unknowns are '-', every t() literal is a dictionary key", () => {
  const keys = JSON.parse(src("lib/i18n/dict/keys.json"));
  const used = new Set();
  for (const f of COMPONENTS) {
    const s = src(f);
    assert.doesNotMatch(s, /UniPad|Pad|ElysPad/, `${f}: STARKPad pages carry STARKPad's name only`);
    assert.doesNotMatch(s, /[–—]/, `${f}: no en/em dash in UI copy`);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, `${f}: no pictographs`);
    for (const m of s.matchAll(/\bt\("([^"]+)"/g)) used.add(m[1]);
  }
  // labels passed as props and translated inside Card / Field / L1Shell
  for (const f of COMPONENTS) for (const m of src(f).matchAll(/<(?:Card|Field|L1Shell) (?:[^>]*?\s)?(?:title|label)="([^"]+)"/g)) used.add(m[1]);
  // tables translated at render
  for (const k of ["Released", "Rescheduled", "Dropped", "Unknown to this node", "In the pool", "Waiting behind another of its account", "Included", "In", "Out", "To itself", "canceled", "insufficient funds",
    "Could not reach the node", "The chain moved on; reading again", "Not a valid hash, address or height", "This node does not serve that read", "The node is stopping", "The node refused the read", "The node answered in a format this page does not know",
    "No Starknet L1 node is configured", "enter a height, a block or transaction hash, or an address"]) used.add(k);
  const missing = [...used].filter((k) => !keys.includes(k));
  assert.deepEqual(missing, []);
});
