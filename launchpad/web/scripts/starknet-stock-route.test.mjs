// Direct Uni stocks on Starknet (lib/starknet/stockRoute.ts). The order hash and clone address are the vector
// contracts/test/StarknetStockBox.t.sol (StarknetStockBoxVector) pins, so TypeScript and the box agree on every box.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256 } from "viem";
import { BOX_MAX_CCTP_FEE_BPS, boxAddress, buyBurn, buyCalls, buySeconds, buyStage, cctpInFee, orderHash, sellCalls, sellSeconds, snBytes32 } from "../lib/starknet/stockRoute.ts";

const ORDER = {
  snUser: `0x${"123".padStart(64, "0")}`, buy: true, stock: "0x0000000000000000000000000000000000001111", warp: "0x0000000000000000000000000000000000002222",
  relayTo: "0x0729E2a4716d9f7dD17858d5d504426D228697f7", relayHash: keccak256("0xabcd"), relayValue: 10n * 10n ** 18n,
  deadline: 1_800_000_000n, cctpFeeBps: 3, salt: `0x${"2a".padStart(64, "0")}`,
};

test("order hash + clone address equal the Solidity vector", () => {
  assert.equal(orderHash(ORDER), "0xd1b6a03051ff70d0ed31cd56aaa13cb96e929db14d94f8ccdb2a50d41ab0d10f");
  assert.equal(boxAddress("0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f", "0x104fBc016F4bb334D775a19E8A6510109AC63E00", ORDER), "0x7b01d1d9B125E8cC0293e7efb0aCb2ABE64bb6A3");
  // any change to the order moves the box
  assert.notEqual(boxAddress("0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f", "0x104fBc016F4bb334D775a19E8A6510109AC63E00", { ...ORDER, snUser: snBytes32("0x124") }), "0x7b01d1d9B125E8cC0293e7efb0aCb2ABE64bb6A3");
});

test("Starknet address as bytes32: refuses zero, non-hex and out-of-field", () => {
  assert.equal(snBytes32("0x5"), `0x${"5".padStart(64, "0")}`);
  assert.throws(() => snBytes32("0x0"));
  assert.throws(() => snBytes32("abc"));
  assert.throws(() => snBytes32(`0x${"f".repeat(64)}`));
});

test("buy burn covers the Relay deposit + the Hyperlane reserve after Circle's fee", () => {
  const relay6 = 10_000_000n, hypReserve6 = 20_000n, delivery = 15_000n;
  const { burn, maxFee } = buyBurn({ relay6, hypReserve6, bps: 3, delivery });
  assert.equal(burn - maxFee, relay6 + hypReserve6);
  assert.ok(maxFee >= cctpInFee(burn, 3, delivery), "maxFee covers Circle's fee on the whole burn");
  assert.ok(maxFee < delivery + 5_000n, "3 bps of $10 is ~0.3 cents");
});

test("buy calls: approve exactly the burn, burn to Arc (26) for the box, fast, forwarding hook", () => {
  const box = "0x7b01d1d9B125E8cC0293e7efb0aCb2ABE64bb6A3";
  const [ap, burn] = buyCalls({ burn: 10_050_000n, maxFee: 30_000n, box });
  assert.equal(ap.entry_point, "approve");
  assert.deepEqual(ap.calldata.slice(1), ["0x9959d0", "0x0"]);
  assert.equal(burn.entry_point, "deposit_for_burn_with_hook");
  assert.equal(burn.calldata[2], "0x1a"); // Arc's CCTP domain
  assert.equal(BigInt(burn.calldata[3]) + (BigInt(burn.calldata[4]) << 128n), BigInt(box));
  assert.equal(burn.calldata[10], "0x3e8"); // fast finality
  assert.ok(burn.calldata.length > 11, "hook data follows");
  assert.throws(() => buyCalls({ burn: 10n, maxFee: 10n, box }));
});

test("sell calls: approve the STRK fee to the copy, transfer_remote to the box on Arc (5042)", () => {
  const [ap, tr] = sellCalls({ copy: "0x0abc", box: "0x7b01d1d9B125E8cC0293e7efb0aCb2ABE64bb6A3", amount: 2n * 10n ** 18n, fee: 10n ** 19n });
  assert.equal(ap.calldata[0], "0x0abc");
  assert.equal(tr.entry_point, "transfer_remote");
  assert.equal(tr.calldata[0], "0x13b2");
  assert.deepEqual(tr.calldata.slice(-2), ["0x1", "0x1"]);
  assert.throws(() => sellCalls({ copy: "0x0abc", box: "0x7b01d1d9B125E8cC0293e7efb0aCb2ABE64bb6A3", amount: 0n, fee: 1n }));
});

test("stages and timing", () => {
  const base = { usdcOnBox: 0n, relayValue6: 10_000_000n, ran: false, uniOnBox: 0n, forwarded: false, expired: false, homed: false };
  assert.equal(buyStage(base), "paying");
  assert.equal(buyStage({ ...base, usdcOnBox: 10_020_000n }), "buying");
  assert.equal(buyStage({ ...base, ran: true }), "buying");
  assert.equal(buyStage({ ...base, ran: true, uniOnBox: 1n }), "delivering");
  assert.equal(buyStage({ ...base, ran: true, forwarded: true }), "done");
  assert.equal(buyStage({ ...base, usdcOnBox: 10_020_000n, expired: true }), "refunding");
  assert.equal(buyStage({ ...base, ran: true, usdcOnBox: 10_000_000n, expired: true }), "refunding");
  assert.ok(buySeconds() <= 120 && sellSeconds() <= 90);
  assert.equal(BOX_MAX_CCTP_FEE_BPS, 50);
});
