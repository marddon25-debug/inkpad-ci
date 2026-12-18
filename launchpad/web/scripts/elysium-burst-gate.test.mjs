// burstSend's gate (lib/elysium/bundleClaims.ts), no chain: a stub client whose reads take as long as we say.
// 2026-11-08, owner's 200-wallet runs on Elysium: the gate opened at a flat 2 s, so the wallets still signing went out
// one by one AFTER the burst, behind swaps their floors hadn't counted, and up to half of them reverted. Now the gate
// waits for every wallet that is reading or signing, opens early only for wallets parked behind a busy key, and the
// swap gas pad lands on estimated txs only.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { burstSend, signAndSend } = await import("../lib/elysium/bundleClaims.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { parseTransaction, keccak256 } = await import("viem");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (i) => `0x${(i + 1).toString(16).padStart(64, "0")}`;
/** A client whose nonce read takes `delay(address)` ms. */
const client = (delay = () => 0) => ({
  estimateFeesPerGas: async () => ({ maxFeePerGas: 200_000_000n, maxPriorityFeePerGas: 0n }),
  getTransactionCount: async ({ address }) => { await sleep(delay(address)); return 0; },
  getBalance: async () => 10n ** 18n,
  estimateGas: async () => 300_000n,
});
const tx = { to: "0x000000000000000000000000000000000000dEaD", data: "0x", value: 1n };
/** sendBatch stub: records each call's raws, answers each with its hash. */
const recorder = () => {
  const calls = [];
  const sendBatch = async (raws) => { calls.push({ at: Date.now(), raws }); return raws.map((r) => ({ hash: keccak256(r) })); };
  return { calls, sendBatch };
};
const fromOf = (raw) => parseTransaction(raw); // (no from in an EIP-1559 serialization: match by signer below)

test("slow signers (0-3.5 s reads): every wallet goes in ONE sendBatch, in item order", async () => {
  const n = 40;
  const accts = Array.from({ length: n }, (_, i) => privateKeyToAccount(key(i)));
  const slow = new Map(accts.map((a, i) => [a.address, (i * 7919) % 3500])); // spread up to 3.5 s, not in item order
  const r = recorder();
  const t0 = Date.now();
  const res = await burstSend(client((a) => slow.get(a)), { chainId: 99901, items: accts.map((account) => ({ account, txs: [tx] })), sendBatch: r.sendBatch, send: async () => { throw new Error("no single sends expected"); } });
  assert.equal(r.calls.length, 1, `one batch, got ${r.calls.map((c) => c.raws.length)}`);
  assert.equal(r.calls[0].raws.length, n);
  assert.ok(res.every((x) => x.ok));
  // item order: the batch's i-th raw is item i's (its hash is what item i got back)
  res.forEach((x, i) => assert.equal(x.hashes[0], keccak256(r.calls[0].raws[i])));
  assert.ok(Date.now() - t0 >= 3_000, "waited for the slowest signer");
});

test("a wallet parked behind a busy key: the gate opens ~1.5 s after the rest signed (not at the 20 s cap), it joins alone", async () => {
  const accts = Array.from({ length: 6 }, (_, i) => privateKeyToAccount(key(100 + i)));
  // wallet 5's key is busy: an earlier send holds its lock for 6 s
  const busy = accts[5];
  let release;
  const held = new Promise((r) => { release = r; });
  const pBusy = client();
  const earlier = signAndSend(pBusy, { account: busy, chainId: 99901, txs: [tx], send: async (raw) => { await held; return keccak256(raw); } });
  const r = recorder();
  const t0 = Date.now();
  setTimeout(() => release(), 6_000);
  const res = await burstSend(client(), { chainId: 99901, items: accts.map((account) => ({ account, txs: [tx] })), sendBatch: r.sendBatch, send: async () => { throw new Error("no single sends expected"); } });
  await earlier;
  assert.ok(res.every((x) => x.ok));
  assert.equal(r.calls.length, 2, "the burst, then the late wallet alone");
  assert.equal(r.calls[0].raws.length, 5);
  const gateAt = r.calls[0].at - t0;
  assert.ok(gateAt >= 1_400 && gateAt < 4_000, `gate opened at ${gateAt} ms`);
  assert.equal(r.calls[1].raws.length, 1);
  assert.ok(r.calls[1].at - t0 >= 5_900, "the busy wallet went once its key was free");
  assert.equal(res[5].nonces[0], 1, "after its earlier send's nonce");
});

test("gasPad: added to estimated txs only, a tx with its own gas keeps it", async () => {
  const account = privateKeyToAccount(key(200));
  const r = recorder();
  await burstSend(client(), { chainId: 99901, items: [{ account, txs: [tx, { ...tx, gas: 80_000n }] }], sendBatch: r.sendBatch, send: async () => { throw new Error("x"); }, gasPad: 200_000n });
  const [a, b] = r.calls[0].raws.map(fromOf);
  assert.equal(a.gas, (300_000n * 13n) / 10n + 200_000n);
  assert.equal(b.gas, 80_000n);
});

// ── 2026-11-08 "still stuck": 48 wallets numbered past a nonce Elysium never ran (each run added txs past the hole) ──
const { waitReceipt, forgetNonce, DroppedError } = await import("../lib/elysium/bundleClaims.ts");

test("waitReceipt: the relay's 'dropped' push ends the wait in ~1 s with DroppedError (was the whole 5 min)", async () => {
  const p = { getTransactionReceipt: async () => null };
  const t0 = Date.now();
  await assert.rejects(waitReceipt(p, "0x" + "ab".repeat(32), { timeoutMs: 300_000, pollMs: 1_000, pushed: sleep(50).then(() => ({ status: "dropped" })) }), (e) => e instanceof DroppedError && e.dropped === true);
  assert.ok(Date.now() - t0 < 3_000, `took ${Date.now() - t0} ms`);
});

test("nonce: a dropped wallet's resend takes the nonce that never ran (forgetNonce), and the page's own count expires after 90 s", async () => {
  const account = privateKeyToAccount(key(300));
  const r = recorder();
  const p = client(); // the relay says pending = 0: the tx below never landed and its nonce is free again
  const go = async () => { const res = await burstSend(p, { chainId: 99901, items: [{ account, txs: [tx] }], sendBatch: r.sendBatch, send: async () => { throw new Error("x"); } }); return res[0].nonces[0]; };
  assert.equal(await go(), 0);
  assert.equal(await go(), 1, "within the window the page numbers past its own accepted tx (the direct path's lag)");
  forgetNonce(99901, account.address);
  assert.equal(await go(), 0, "after a drop: back to the nonce that never ran");
  const now = Date.now;
  try {
    Date.now = () => now() + 91_000; // the page's own count is 91 s old: landed or dropped by now
    assert.equal(await go(), 0);
  } finally { Date.now = now; }
});
