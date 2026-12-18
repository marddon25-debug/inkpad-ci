#!/usr/bin/env node
// lib/near/bundle.ts: NEAR's 200-wallet bundle (launch = one opening buy + delivery chunks,
// post-launch = one buy + transfers per chunk). Limits are the measured ones (sandbox/tests/
// bundle.rs, testnet, EXPERIMENTAL_protocol_config): 100 actions and <= 300 TGas per tx.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const b = await import("../lib/near/bundle.ts");
const n = await import("../lib/near/padNear.ts");
const p = await import("../lib/bundle/plan.ts");
const { newNearBurner } = await import("../lib/near/burner.ts");
const { KeyPair } = await import("@near-js/crypto");

const NEAR = 10n ** 24n;
const MILLI = NEAR / 1000n;
const TGAS = 10n ** 12n;
const hexId = (i) => i.toString(16).padStart(64, "0");
const legs = (k, registered = false) => Array.from({ length: k }, (_, i) => ({ account: hexId(i + 1), amount: 1000n + BigInt(i), registered }));
const gasOf = (tx) => tx.actions.reduce((a, c) => a + c.gas, 0n);

test("200 wallets: 5 chunks of 40, launch and post-launch alike", () => {
  const plan = p.planBundle(200, b.NEAR_BUNDLE_CAPACITY);
  assert.equal(plan.launch.length, 0);
  assert.deepEqual(plan.chunks.map((c) => c.length), [40, 40, 40, 40, 40]);
});

test("a full chunk sits 13-20% under both limits; one leg too many is refused", () => {
  const d = b.deliveryTx("t.f.testnet", legs(40));
  assert.equal(d.actions.length, 80);
  assert.equal(gasOf(d), 240n * TGAS);
  const k = b.bulkBuyTx("t.f.testnet", NEAR, 10n ** 9n, legs(40));
  assert.equal(k.actions.length, 81);
  assert.equal(gasOf(k), 260n * TGAS);
  assert.equal(k.actions[0].methodName, "buy");
  assert.equal(k.actions[0].deposit, NEAR);
  assert.ok(gasOf(k) <= b.NEAR_BUNDLE_TX_GAS * 87n / 100n);
  // 50 fresh legs = 100 actions / 300 TGas is the hard edge; 51 is over.
  b.deliveryTx("t.f.testnet", legs(50));
  assert.throws(() => b.deliveryTx("t.f.testnet", legs(51)), /at most 100/);
  assert.throws(() => b.bulkBuyTx("t.f.testnet", NEAR, 10n ** 9n, legs(50)), /at most 100|TGas/);
});

test("registered wallets skip storage_deposit; every action carries the exact args, gas and deposit", () => {
  const l = [...legs(2, true), ...legs(1)].map((x, i) => ({ ...x, account: hexId(100 + i) }));
  const tx = b.deliveryTx("t.f.testnet", l);
  assert.deepEqual(tx.actions.map((a) => a.methodName), ["ft_transfer", "ft_transfer", "storage_deposit", "ft_transfer"]);
  const sd = tx.actions[2];
  assert.deepEqual(sd.args, { account_id: hexId(102), registration_only: true });
  assert.equal(sd.deposit, n.HOLDER_STORAGE_DEPOSIT);
  assert.equal(sd.gas, 3n * TGAS);
  assert.deepEqual(tx.actions[3].args, { receiver_id: hexId(102), amount: String(l[2].amount) });
  assert.equal(tx.actions[3].deposit, 1n);
  assert.equal(b.legsStorage(l), n.HOLDER_STORAGE_DEPOSIT);
  assert.throws(() => b.deliveryTx("t.f.testnet", [{ account: hexId(1), amount: 0n, registered: true }]), /nothing to send/);
});

test("launch quote: the opening buy's exact output, split pro rata, creator keeps own share + dust", () => {
  const vn = NEAR, fee = 100;
  const amounts = Array.from({ length: 200 }, (_, i) => 2n * MILLI + BigInt(i) * 30_000_000_000_000_000_000n);
  const own = 50n * MILLI;
  const q = b.launchBundleQuote(vn, fee, own, amounts);
  assert.equal(q.devBuy, own + amounts.reduce((a, x) => a + x, 0n));
  assert.equal(q.tokens, n.devBuyTokens(vn, fee, q.devBuy));
  assert.equal(q.perWallet.reduce((a, x) => a + x, 0n) + q.creatorKeeps, q.tokens);
  const ownShare = (q.tokens * own) / q.devBuy;
  assert.ok(q.creatorKeeps >= ownShare && q.creatorKeeps - ownShare <= 201n);
  q.perWallet.forEach((t, i) => assert.equal(t, (q.tokens * amounts[i]) / q.devBuy));
  // More NEAR in, more tokens out.
  assert.ok(q.perWallet[199] > q.perWallet[0]);
});

test("bulk chunk: transfers sum to at most the buy's minimum; zero slippage = exact quote", () => {
  const parts = [3n * MILLI, 1n * MILLI, 7n * MILLI];
  const r = b.bulkChunkAmounts(1_000_000_007n, 100, parts);
  assert.equal(r.minOut, p.withSlippage(1_000_000_007n, 100));
  const sum = r.amounts.reduce((a, x) => a + x, 0n);
  assert.ok(sum <= r.minOut && r.minOut - sum < 3n);
  const exact = b.bulkChunkAmounts(1_100n, 0, [1n, 10n]);
  assert.deepEqual(exact, { minOut: 1_100n, amounts: [100n, 1_000n] });
  assert.throws(() => b.bulkBuyTx("t", NEAR, 10n, [{ account: hexId(1), amount: 11n, registered: true }]), /exceed/);
});

test("recipients: not the payer, the token, Ref, a bad id or a duplicate", () => {
  const ctx = { payer: "alice.testnet", token: "pepe.pad.testnet", refExchange: "ref-finance-101.testnet" };
  assert.equal(b.recipientProblem(hexId(5), ctx), null);
  assert.equal(b.recipientProblem("bob.testnet", ctx), null);
  assert.match(b.recipientProblem("alice.testnet", ctx), /paying account/);
  assert.match(b.recipientProblem("pepe.pad.testnet", ctx), /token's own/);
  assert.match(b.recipientProblem("ref-finance-101.testnet", ctx), /Ref/);
  assert.match(b.recipientProblem("Not An Id", ctx), /not a NEAR account/);
  assert.match(b.recipientsProblem([hexId(1), hexId(2), hexId(1)], ctx), /Wallet 3: listed twice/);
  assert.equal(b.recipientsProblem([hexId(1), hexId(2)], ctx), null);
});

test("burners: implicit id = hex public key, secret imports into near-js to the same key", () => {
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const w = newNearBurner();
    assert.match(w.address, /^[0-9a-f]{64}$/);
    assert.ok(n.isAccountId(w.address));
    assert.match(w.secret, /^ed25519:[1-9A-HJ-NP-Za-km-z]+$/);
    const kp = KeyPair.fromString(w.secret);
    assert.equal(Buffer.from(kp.getPublicKey().data).toString("hex"), w.address);
    seen.add(w.address);
  }
  assert.equal(seen.size, 20);
  assert.throws(() => b.implicitAccountId(new Uint8Array(31)), /32 bytes/);
});

test("logs: transfers per receiver and the buy's own output", () => {
  const ev = (data) => `EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_transfer", data: [data] })}`;
  const logs = [
    ev({ old_owner_id: "tok", new_owner_id: "payer", amount: "500", memo: "buy" }),
    ev({ old_owner_id: "payer", new_owner_id: hexId(1), amount: "200" }),
    ev({ old_owner_id: "payer", new_owner_id: hexId(2), amount: "290" }),
    ev({ old_owner_id: "someone", new_owner_id: hexId(2), amount: "7" }),
    "not an event",
  ];
  const t = b.transfersFromLogs(logs, "payer");
  assert.equal(t.get(hexId(1)), 200n);
  assert.equal(t.get(hexId(2)), 290n);
  assert.equal(b.boughtFromLogs(logs, "tok", "payer"), 500n);
});

// ── exec helpers against a mocked RPC ──────────────────────────────────────────────────────────

function mockRpc(views) {
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const q = body.params;
    const args = JSON.parse(Buffer.from(q.args_base64, "base64").toString());
    calls.push({ method: q.method_name, args });
    const v = views(q.method_name, args);
    return { ok: true, json: async () => ({ jsonrpc: "2.0", id: 1, result: { result: [...Buffer.from(JSON.stringify(v))] } }) };
  };
  return calls;
}
const cfg = { rpcUrls: ["https://rpc.invalid"] };
const evLine = (from, to, amount, memo) => `EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_transfer", data: [{ old_owner_id: from, new_owner_id: to, amount: String(amount), ...(memo ? { memo } : {}) }] })}`;
const outcomeFor = (tok, lines) => ({ transaction: { hash: "HASH" }, status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { executor_id: tok, logs: lines, status: { SuccessValue: "" } } }] });

test("execBulkChunk: re-quotes, sizes the buy and transfers from the quote, checks every wallet in the logs", async () => {
  const accts = [hexId(1), hexId(2), hexId(3)];
  const nearAmts = [MILLI, 2n * MILLI, 3n * MILLI];
  mockRpc((m, a) => m === "quote_buy" ? { tokens_out: "1000000", near_in: "0", fee: "0", premium: "0", refund: "0", storage_fee: "0", graduates: false }
    : m === "buy_terms" ? { premium_bps: 0, allowed: true, max_tokens_per_block: null }
    : m === "storage_balance_of" ? (a.account_id === hexId(2) ? { total: "1", available: "0" } : null) : null);
  let sent;
  const r = await b.execBulkChunk(cfg, "tok", "payer", accts, nearAmts, 100, async (tx) => {
    sent = tx;
    const min = BigInt(tx.actions[0].args.min_tokens_out);
    const lines = [evLine("tok", "payer", 1_000_000, "buy")];
    for (const a of tx.actions) if (a.methodName === "ft_transfer") lines.push(evLine("payer", a.args.receiver_id, a.args.amount));
    assert.equal(min, 990_000n);
    return outcomeFor("tok", lines);
  });
  assert.equal(sent.actions[0].deposit, 6n * MILLI);
  assert.deepEqual(sent.actions.map((a) => a.methodName), ["buy", "storage_deposit", "ft_transfer", "ft_transfer", "storage_deposit", "ft_transfer"]);
  assert.deepEqual(r.received, [165_000n, 330_000n, 495_000n]);
  assert.equal(r.bought, 1_000_000n);
  assert.equal(r.tx, "HASH");
});

test("execBulkChunk refuses before signing: allowlist, max buy for the chunk total, a sell-out", async () => {
  const accts = [hexId(1), hexId(2)];
  const amts = [MILLI, MILLI];
  const never = async () => { throw new Error("must not sign"); };
  const base = { tokens_out: "1000", near_in: "0", fee: "0", premium: "0", refund: "0", storage_fee: "0", graduates: false };
  mockRpc((m) => m === "quote_buy" ? base : m === "buy_terms" ? { premium_bps: 0, allowed: false, max_tokens_per_block: null } : null);
  await assert.rejects(b.execBulkChunk(cfg, "tok", "payer", accts, amts, 100, never), /allowlist/);
  // 1000 tokens over 2 wallets = 500 each, under a 600 cap per wallet, but the ONE buy is 1000 > 600.
  mockRpc((m) => m === "quote_buy" ? base : m === "buy_terms" ? { premium_bps: 0, allowed: true, max_tokens_per_block: "600" } : null);
  await assert.rejects(b.execBulkChunk(cfg, "tok", "payer", accts, amts, 100, never), /max-buy/);
  mockRpc((m) => m === "quote_buy" ? { ...base, graduates: true } : m === "buy_terms" ? { premium_bps: 0, allowed: true, max_tokens_per_block: null } : null);
  await assert.rejects(b.execBulkChunk(cfg, "tok", "payer", accts, amts, 100, never), /sell out/);
});

test("execDeliveryChunk: refuses when the creator holds too little; flags a wallet short in the logs", async () => {
  const accts = [hexId(1), hexId(2)];
  mockRpc((m) => m === "ft_balance_of" ? "10" : null);
  await assert.rejects(b.execDeliveryChunk(cfg, "tok", "creator", accts, [6n, 6n], async () => { throw new Error("must not sign"); }), /holds 10/);
  mockRpc((m) => m === "ft_balance_of" ? "100" : null);
  const ok = await b.execDeliveryChunk(cfg, "tok", "creator", accts, [6n, 7n], async (tx) => {
    assert.equal(tx.actions.length, 4);
    return outcomeFor("tok", [evLine("creator", hexId(1), 6), evLine("creator", hexId(2), 7)]);
  });
  assert.deepEqual(ok.received, [6n, 7n]);
  await assert.rejects(b.execDeliveryChunk(cfg, "tok", "creator", accts, [6n, 7n], async () => outcomeFor("tok", [evLine("creator", hexId(1), 6)])), /0 of 7/);
});

test("runBundleChunks over NEAR chunks stops at the first failure", async () => {
  const plan = p.planBundle(200, b.NEAR_BUNDLE_CAPACITY);
  let calls = 0;
  const r = await p.runBundleChunks(p.initialProgress(plan), async (c) => { calls++; if (c.index === 2) throw new Error("slippage"); return { tx: `t${c.index}` }; }, () => {});
  assert.equal(r.ok, false);
  assert.equal(calls, 3);
  assert.deepEqual(r.progress.map((c) => c.status), ["done", "done", "failed", "not-sent", "not-sent"]);
});

test("projectBulk: chunk by chunk on the market's math; each chunk's buy moves the price for the next", () => {
  const s = { vN: NEAR, vT: n.VIRTUAL_TOKEN, realT: n.CURVE_SUPPLY, realN: 0n };
  const amts = Array.from({ length: 80 }, () => MILLI);
  const pr = b.projectBulk(s, 100, 0, false, amts, 100);
  assert.equal(pr.chunkTokens.length, 2);
  assert.equal(pr.graduates, false);
  const first = n.quoteBuyLocal(s, 100, 40n * MILLI, false, 0);
  assert.equal(pr.chunkTokens[0], first.tokensOut);
  assert.ok(pr.chunkTokens[1] < pr.chunkTokens[0], "later chunk pays a higher price");
  assert.equal(pr.perWallet[0], b.bulkChunkAmounts(first.tokensOut, 100, amts.slice(0, 40)).amounts[0]);
  const big = b.projectBulk(s, 100, 0, true, Array.from({ length: 40 }, () => NEAR), 100);
  assert.equal(big.graduates, true);
  assert.ok(big.perWallet.every((x) => x === 0n));
});
