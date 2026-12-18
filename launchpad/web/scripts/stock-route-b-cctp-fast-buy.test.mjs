// Stock route B fast buy via Arbitrum (lib/server/starknet/cctpFastBuy.ts): the Starknet multicall that burns USDC with
// Circle CCTP V2 to the ArbDollarForwarder. Pure, no network. The hook layout must match ArbDollarForwarder.relay.
import test from "node:test";
import assert from "node:assert/strict";
const F = await import("../lib/server/starknet/cctpFastBuy.ts");

const FWD = "0x1111111111111111111111111111111111111111";
const BOX = "0x00000000000000000000000000000000000b0c5a";
const SN = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde";
const NOW = 1_800_000_000;
const base = (o = {}) => ({ amount6: 1_000_000_000n, box: BOX, minOut6: 997_000_000n, starknetUser: SN, forwarder: FWD, nowS: NOW, ...o });

test("builds approve + deposit_for_burn_with_hook with the forwarder as recipient AND caller", () => {
  const r = F.buildFastBuyCalls(base());
  assert.equal(r.calls.length, 2);
  const [ap, burn] = r.calls;
  assert.equal(ap.contractAddress, F.STARKNET_USDC);
  assert.deepEqual(ap.calldata, [F.STARKNET_TOKEN_MESSENGER, "0x3b9aca00", "0x0"]);
  assert.equal(burn.contractAddress, F.STARKNET_TOKEN_MESSENGER);
  assert.equal(burn.entrypoint, "deposit_for_burn_with_hook");
  const c = burn.calldata;
  assert.deepEqual(c.slice(0, 2), ["0x3b9aca00", "0x0"], "amount u256");
  assert.equal(c[2], "0x3", "Arbitrum domain");
  const FWD256 = ["0x" + (BigInt(FWD) & ((1n << 128n) - 1n)).toString(16), "0x" + (BigInt(FWD) >> 128n).toString(16)];
  assert.deepEqual(c.slice(3, 5), FWD256, "mint_recipient = forwarder (u256 low, high)");
  assert.equal(c[5], F.STARKNET_USDC);
  assert.deepEqual(c.slice(6, 8), FWD256, "destination_caller = forwarder (never 0)");
  assert.equal(r.maxFee6, 1_200_000n, "12 bps of $1,000");
  assert.deepEqual(c.slice(8, 10), ["0x124f80", "0x0"]);
  assert.equal(c[10], "0x3e8", "fast finality 1000");
  // ByteArray of the 128-byte hook: 4 full words + pending 4 bytes
  assert.equal(c[11], "0x4");
  assert.equal(c.length, 12 + 4 + 2);
  assert.equal(c.at(-1), "0x4");
});

test("hook is exactly abi.encode(bytes32 box, minOut, deadline, bytes32 refundTo) as the forwarder decodes it", () => {
  const r = F.buildFastBuyCalls(base());
  const h = Buffer.from(r.hook).toString("hex");
  assert.equal(h.length, 256);
  assert.equal(BigInt("0x" + h.slice(0, 64)), BigInt(BOX));
  assert.equal(BigInt("0x" + h.slice(64, 128)), 997_000_000n);
  assert.equal(BigInt("0x" + h.slice(128, 192)), BigInt(NOW + 1800));
  assert.equal(BigInt("0x" + h.slice(192, 256)), BigInt(SN), "refunds go to the signer");
  assert.equal(r.deadlineS, NOW + 1800);
});

test("ByteArray round-trips for awkward lengths", () => {
  for (const n of [0, 1, 30, 31, 32, 62, 128]) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 1) & 0xff);
    const cd = F.byteArrayCalldata(b);
    const full = Number(BigInt(cd[0]));
    let back = "";
    for (let i = 0; i < full; i++) back += BigInt(cd[1 + i]).toString(16).padStart(62, "0");
    const plen = Number(BigInt(cd.at(-1)));
    if (plen) back += BigInt(cd.at(-2)).toString(16).padStart(plen * 2, "0");
    assert.equal(back, Buffer.from(b).toString("hex"), `len ${n}`);
  }
});

test("refuses anything that would strand or misroute the money", () => {
  const bad = [
    [{ forwarder: "0x0000000000000000000000000000000000000000" }, /forwarder is zero/],
    [{ forwarder: "0x1234" }, /forwarder is not an EVM address/],
    [{ box: "0x" + "00".repeat(20) }, /box is zero/],
    [{ starknetUser: "0x0" }, /out of range/],
    [{ starknetUser: "0x" + "f".repeat(64) }, /out of range/],
    [{ minOut6: 998_800_001n }, /minimum out exceeds/],
    [{ minOut6: 0n }, /positive/],
    [{ amount6: 999_999n }, /below 1 USDC/],
    [{ fillWindowS: 59 }, /fill window/],
    [{ fillWindowS: 21_600 }, /fill window/],
    [{ feeBps: 31 }, /fast fee/],
    [{ nowS: 0 }, /bad clock/],
  ];
  for (const [o, re] of bad) assert.throws(() => F.buildFastBuyCalls(base(o)), re, JSON.stringify(o, (_, v) => typeof v === "bigint" ? v.toString() : v));
  // the exact edge passes: minOut = amount - fee
  assert.doesNotThrow(() => F.buildFastBuyCalls(base({ minOut6: 998_800_000n })));
});

test("fee rounds up, never under-pays Circle into a slow transfer", () => {
  assert.equal(F.fastFee6(1_000_001n), 1_201n);
  assert.equal(F.fastFee6(10_000_000n, 0), 0n);
});
