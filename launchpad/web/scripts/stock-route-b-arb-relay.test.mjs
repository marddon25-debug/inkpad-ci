// Stock route B fast buy relayer (lib/server/starknet/arbRelay.ts): which Circle message gets relayed to the
// ArbDollarForwarder, and the relay step's states. Pure, no network. Message layout = CCTP V2 (header 148 bytes).
import test from "node:test";
import assert from "node:assert/strict";
const R = await import("../lib/server/starknet/arbRelay.ts");

const FWD = R.ARB_FORWARDER;
const w32 = (n) => BigInt(n).toString(16).padStart(64, "0");
const u32 = (n) => Number(n).toString(16).padStart(8, "0");
function msg({ src = 25, dst = 3, caller = FWD, recipient = FWD, nonce = 7n, amount = 1_000_000_000n, fee = 1_200_000n, hook = "aa".repeat(128) } = {}) {
  const header = u32(1) + u32(src) + u32(dst) + w32(nonce) + w32(1) + w32(BigInt("0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d")) + w32(BigInt(caller)) + u32(1000) + u32(1000);
  const body = u32(1) + w32(5) + w32(BigInt(recipient)) + w32(amount) + w32(9) + w32(fee) + w32(fee) + w32(0) + hook;
  return "0x" + header + body;
}
const ATT = "0x" + "11".repeat(65);
const iris = (...messages) => ({ messages });

test("relays exactly our burn once Circle has attested it", () => {
  const m = msg();
  assert.equal((m.length - 2) / 2, 148 + 228 + 128);
  const p = R.pickRelayable(iris({ message: m, attestation: ATT, status: "complete" }));
  assert.equal(p.ok, true);
  assert.equal(p.relay.amount6, 1_000_000_000n);
  assert.equal(p.relay.feeExecuted6, 1_200_000n);
  assert.equal(BigInt(p.relay.nonce), 7n);
});

test("waits while Circle has not seen or not attested the burn", () => {
  assert.deepEqual(R.pickRelayable({ messages: [] }), { ok: false, wait: true, why: "Circle has not seen the burn yet" });
  const p = R.pickRelayable(iris({ message: msg(), attestation: "PENDING", status: "pending_confirmations" }));
  assert.equal(p.ok, false); assert.equal(p.wait, true);
});

test("refuses anything that is not a burn from Starknet to this forwarder with it as the only caller", () => {
  const other = "0x1111111111111111111111111111111111111111";
  for (const o of [{ src: 6 }, { dst: 0 }, { caller: "0x0000000000000000000000000000000000000000" }, { caller: other }, { recipient: other }]) {
    const p = R.pickRelayable(iris({ message: msg(o), attestation: ATT, status: "complete" }));
    assert.equal(p.ok, false, JSON.stringify(o)); assert.equal(p.wait, false);
  }
  const two = R.pickRelayable(iris({ message: msg(), attestation: ATT, status: "complete" }, { message: msg({ nonce: 8n }), attestation: ATT, status: "complete" }));
  assert.equal(two.ok, false); assert.match(two.why, /more than one/);
});

test("relayStep: waits, skips a nonce someone else already relayed, sends once", async () => {
  const sent = [];
  const io = (status, json, used = false) => ({
    fetchJson: async () => ({ status, json }),
    nonceUsed: async () => used,
    sendRelay: async (r) => { sent.push(r); return "0xabc"; },
  });
  const tx = "0x0123abcd";
  assert.equal((await R.relayStep(tx, io(404, null))).state, "waiting");
  assert.equal((await R.relayStep(tx, io(429, null))).state, "waiting");
  const ok = iris({ message: msg(), attestation: ATT, status: "complete" });
  assert.equal((await R.relayStep(tx, io(200, ok, true))).state, "done-elsewhere");
  assert.equal(sent.length, 0);
  const s = await R.relayStep(tx, io(200, ok));
  assert.equal(s.state, "sent"); assert.equal(sent.length, 1);
  assert.equal((await R.relayStep(tx, io(200, iris({ message: msg({ recipient: "0x1111111111111111111111111111111111111111" }), attestation: ATT, status: "complete" })))).state, "refused");
  assert.throws(() => R.irisUrl("0x; drop"), /bad Starknet/);
});
