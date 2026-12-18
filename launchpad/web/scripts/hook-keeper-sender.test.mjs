// hook-keeper's transaction sender (contracts/script/hook-keeper.mjs evmSender): one nonce line per key shared by every
// sender of it (concurrent first sends never take one nonce twice), hashes handed out before broadcast, a transaction
// that sits unmined re-signed at the same nonce with a fee 30% higher, a restart's saved replay adopted at its own nonce.
// The live behaviour (a dropped replay, a gas spike, a killed keeper) is proven on forks: hook-keeper-chaos-fork.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
const { parseTransaction, keccak256 } = req("viem");
const { privateKeyToAccount, generatePrivateKey } = req("viem/accounts");
const KM = await import("../../contracts/script/hook-keeper.mjs");

function chain(o = {}) {
  const sent = [];
  let pendingCount = o.pending ?? 7, mined = o.mined ?? 7;
  const c = {
    chain: { id: 5042 },
    pub: {
      estimateFeesPerGas: async () => ({ maxFeePerGas: 100n, maxPriorityFeePerGas: 2n }),
      getTransactionCount: async ({ blockTag }) => { await new Promise((r) => setTimeout(r, 5)); return blockTag === "latest" ? mined : pendingCount; },
      sendRawTransaction: async ({ serializedTransaction }) => { if (o.drop?.()) return keccak256(serializedTransaction); sent.push(parseTransaction(serializedTransaction)); return keccak256(serializedTransaction); },
    },
  };
  return { c, sent, mine: (n) => { mined = n; } };
}
const opts = (x = {}) => ({ log: () => {}, stuckMs: 0, ...x });

test("concurrent first sends take consecutive nonces from one read (never the same nonce twice)", async () => {
  KM._sendersForTests.clear();
  const { c, sent } = chain();
  const s = KM._evmSenderForTests(c, privateKeyToAccount(generatePrivateKey()), opts());
  const r = await Promise.all([1, 2, 3].map((i) => s.send({ to: "0x0000000000000000000000000000000000000001", data: "0x0" + i, gas: 21000n })));
  assert.deepEqual(r.map((x) => x.nonce).sort(), [7, 8, 9]);
  assert.deepEqual(sent.map((t) => t.nonce).sort(), [7, 8, 9]);
});

test("one sender per (chain, key): a second keeper instance shares the nonce line", async () => {
  KM._sendersForTests.clear();
  const { c } = chain();
  const a = privateKeyToAccount(generatePrivateKey());
  const s1 = KM._evmSenderForTests(c, a, opts()), s2 = KM._evmSenderForTests(c, a, opts());
  assert.equal(s1, s2);
  const [x, y] = await Promise.all([s1.send({ to: a.address, data: "0x", gas: 21000n }), s2.send({ to: a.address, data: "0x", gas: 21000n })]);
  assert.notEqual(x.nonce, y.nonce);
});

test("the hash is handed out before the broadcast; an unmined tx is re-signed at its nonce, fee +30%, both hashes kept", async () => {
  KM._sendersForTests.clear();
  const order = [];
  let drops = 1;
  const { c, sent } = chain({ drop: () => drops-- > 0 }); // the first broadcast is lost (a dropped / stuck tx)
  const stuck = [];
  const s = KM._evmSenderForTests(c, privateKeyToAccount(generatePrivateKey()), opts({ onStuck: (id, n) => stuck.push(n) }));
  const r = await s.send({ to: "0x0000000000000000000000000000000000000002", data: "0xab", gas: 50000n }, (h) => order.push(["hash", h, sent.length]));
  assert.equal(order[0][2], 0, "recorded before anything reached the chain");
  assert.equal(sent.length, 0, "the first broadcast was lost");
  await s.service(); // unmined past stuckMs: replaced
  assert.deepEqual(stuck, [r.nonce]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].nonce, r.nonce, "the same nonce: it can never land twice");
  assert.ok(sent[0].maxFeePerGas >= (200n * 13n) / 10n && sent[0].maxPriorityFeePerGas > 2n, "a higher fee on both");
  assert.equal(r.hashes.length, 2, "both hashes kept: whichever lands settles it");
  assert.equal(order.length, 2);
});

test("mined: the sender forgets it; a nonce used elsewhere moves the line past it", async () => {
  KM._sendersForTests.clear();
  const { c, mine } = chain();
  const s = KM._evmSenderForTests(c, privateKeyToAccount(generatePrivateKey()), opts({ stuckMs: 60_000 }));
  await s.send({ to: "0x0000000000000000000000000000000000000003", data: "0x", gas: 21000n });
  assert.equal(s.outstanding(), 1);
  mine(12); // mined, and the key sent 4 more elsewhere
  await s.service();
  assert.equal(s.outstanding(), 0);
  const r = await s.send({ to: "0x0000000000000000000000000000000000000003", data: "0x", gas: 21000n });
  assert.equal(r.nonce, 12);
});

test("a restart adopts the saved replay at ITS nonce (re-broadcast, old hashes kept); new sends go after it", async () => {
  KM._sendersForTests.clear();
  const { c, sent } = chain({ pending: 7, mined: 7 });
  const s = KM._evmSenderForTests(c, privateKeyToAccount(generatePrivateKey()), opts({ stuckMs: 60_000 }));
  const hashes = await s.adopt(7, { to: "0x0000000000000000000000000000000000000004", data: "0xcd", gas: 90000n }, () => {}, ["0xold"]);
  assert.equal(sent[0].nonce, 7);
  assert.equal(hashes[0], "0xold");
  assert.equal(hashes.length, 2);
  const r = await s.send({ to: "0x0000000000000000000000000000000000000004", data: "0x", gas: 21000n });
  assert.equal(r.nonce, 8);
});

test("an Orbit chain with no public sequencer (Elysium): the RPC relay first; refused, the signed tx goes in as Inbox.sendL2Message(0x04 ++ raw) from the parent, same key, own nonce line; the hash is keccak(raw)", async () => {
  KM._sendersForTests.clear();
  const { decodeFunctionData, parseAbi } = req("viem");
  const INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
  let relayUp = true;
  const l2 = chain({ pending: 3, mined: 3 });
  l2.c.chain = { id: 99901 };
  const relay = l2.c.pub.sendRawTransaction;
  l2.c.pub.sendRawTransaction = async (x) => { if (!relayUp) throw new Error("relay down"); return relay(x); };
  const l1 = chain({ pending: 40, mined: 40 });
  l1.c.chain = { id: 999 };
  const a = privateKeyToAccount(generatePrivateKey());
  const parent = KM._evmSenderForTests(l1.c, a, opts());
  const s = KM._evmSenderForTests(l2.c, a, opts({ stuckMs: 60_000, viaStuckMs: 60_000 }), { parent, inbox: INBOX, gas: 300_000 });
  // relay up: straight to the chain, no parent gas
  const r0 = await s.send({ to: a.address, data: "0x00", gas: 90_000n });
  assert.equal(r0.nonce, 3);
  assert.equal(l2.sent.length, 1);
  assert.equal(l1.sent.length, 0, "no Inbox call while the relay takes it");
  // relay down: through the Inbox
  relayUp = false;
  const r = await Promise.all([s.send({ to: a.address, data: "0x01", gas: 90_000n }), s.send({ to: a.address, data: "0x02", gas: 90_000n })]);
  assert.deepEqual(r.map((x) => x.nonce).sort(), [4, 5], "the L2 nonce line");
  assert.deepEqual(l1.sent.map((t) => t.nonce).sort(), [40, 41], "the parent's own nonce line");
  for (const t of l1.sent) {
    assert.equal(t.to.toLowerCase(), INBOX.toLowerCase());
    assert.equal(t.chainId, 999);
    const { functionName, args } = decodeFunctionData({ abi: parseAbi(["function sendL2Message(bytes messageData) returns (uint256)"]), data: t.data });
    assert.equal(functionName, "sendL2Message");
    assert.equal(args[0].slice(0, 4), "0x04", "kind 4: a signed L2 tx");
    const raw = "0x" + args[0].slice(4);
    assert.equal(parseTransaction(raw).chainId, 99901);
    assert.ok(r.some((x) => x.hash === keccak256(raw)), "the tracked hash is the L2 tx's own");
  }
  await s.service(); // (inside viaStuckMs: no re-wrap, no parent gas spent)
  assert.equal(l1.sent.length, 2);
});

test("Elysium: an RPC that REFUSES the tx (no HYPE, fee too low) does not fall back to the Inbox (it would fail there too, after parent gas)", async () => {
  KM._sendersForTests.clear();
  const l2 = chain({ pending: 0, mined: 0 });
  l2.c.chain = { id: 99901 };
  l2.c.pub.sendRawTransaction = async () => { const e = new Error("x"); e.shortMessage = "Not enough HYPE on Elysium for this order and its gas. Nothing was sent."; throw e; };
  const l1 = chain();
  l1.c.chain = { id: 999 };
  const a = privateKeyToAccount(generatePrivateKey());
  const s = KM._evmSenderForTests(l2.c, a, opts({ stuckMs: 60_000 }), { parent: KM._evmSenderForTests(l1.c, a, opts()), inbox: "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff" });
  await s.send({ to: a.address, data: "0x", gas: 21000n });
  assert.equal(l1.sent.length, 0);
});
