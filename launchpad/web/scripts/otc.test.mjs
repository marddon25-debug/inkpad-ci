// OTC desk (lib/otc): offline, no network.
//   1. risk scoring: a check that did not run never counts as passed, and too few checks = no grade;
//   2. the price / fee / vesting math matches the escrows (UniOtc.sol, uni_otc) bit for bit;
//   3. merkle roots and proofs: the leaf formats both escrows verify;
//   4. the Solana account layouts and instruction encodings match uni_otc's borsh sizes;
//   5. the deployment table only names deployed escrows, and the desk's fee is the escrows' fee.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const risk = await import("../lib/otc/risk.ts");
const merkle = await import("../lib/otc/merkle.ts");
const lay = await import("../lib/otc/solLayout.ts");
const b58 = await import("../lib/otc/b58.ts");
const fmt = await import("../lib/otc/format.ts");
const cfg = await import("../lib/otc/config.ts");
const { keccak256, encodeAbiParameters, concat } = await import("viem");

const chk = (key, status, critical = false) => ({ key, group: "contract", label: key, status, value: "", detail: "", critical });

// ── 1. scoring ──
test("not-checked never passes: a report of unknowns has no grade", () => {
  const s = risk.summarize([chk("a", "unknown"), chk("b", "unknown"), chk("c", "ok")]);
  assert.equal(s.grade, null);
  assert.equal(s.score, null);
  assert.equal(s.ran, 1);
  assert.match(s.verdict, /Not enough data/);
  assert.deepEqual(s.notChecked, ["a", "b"]);
});

test("an unknown critical check caps the grade at B even when everything else passes", () => {
  const s = risk.summarize([chk("a", "ok"), chk("b", "ok"), chk("c", "unknown", true)]);
  assert.equal(s.score, 100);
  assert.equal(s.grade, "B");
  assert.match(s.verdict, /1 not checked/);
});

test("a failing critical check caps the grade at D; a warning one at C", () => {
  assert.equal(risk.summarize([chk("a", "bad", true), chk("b", "ok"), chk("c", "ok")]).grade, "D");
  assert.equal(risk.summarize([chk("a", "warn", true), chk("b", "ok"), chk("c", "ok")]).grade, "C");
  assert.equal(risk.summarize([chk("a", "ok", true), chk("b", "ok")]).grade, "A");
});

test("rule thresholds: concentration, liquidity, fair price, overhang", () => {
  assert.equal(risk.concentrationCheck(null, 10).status, "unknown");
  assert.equal(risk.concentrationCheck(75, 10).status, "bad");
  assert.equal(risk.concentrationCheck(45, 10).status, "warn");
  assert.equal(risk.concentrationCheck(20, 10).status, "ok");
  assert.equal(risk.liquidityCheck(null).status, "unknown");
  assert.equal(risk.liquidityCheck(0).status, "bad");
  assert.equal(risk.liquidityCheck(50_000).status, "warn");
  assert.equal(risk.fairPriceCheck(2, 1).status, "bad");
  assert.equal(risk.fairPriceCheck(1.2, 1).status, "warn");
  assert.equal(risk.fairPriceCheck(1.05, 1).status, "ok");
  assert.equal(risk.fairPriceCheck(0.3, 1).status, "warn");
  assert.equal(risk.fairPriceCheck(1, null).status, "unknown");
  assert.equal(risk.overhangCheck(20).status, "bad");
  assert.equal(risk.overhangCheck(null).status, "unknown");
});

// ── 2. math mirrors the escrows ──
test("payFor rounds up (seller never below their price); fee rounds down at 0.5%", () => {
  assert.equal(risk.payFor(1n, 10n, 3n), 4n);
  assert.equal(risk.payFor(3n, 10n, 3n), 10n);
  for (let i = 0; i < 500; i++) {
    const total = BigInt(1 + Math.floor(Math.random() * 1e9));
    const amount = 1n + (BigInt(Math.floor(Math.random() * 1e9)) % total);
    const price = BigInt(1 + Math.floor(Math.random() * 1e12));
    const p = risk.payFor(amount, price, total);
    assert.ok(p * total >= amount * price && (p - 1n) * total < amount * price);
    assert.ok(risk.feeOf(p) * 200n <= p);
  }
  assert.equal(risk.feeOf(10_000n), 50n);
});

test("fillCost: any split of fills costs exactly the price and exactly one fill's fee (contracts' _fillCost)", () => {
  for (let k = 0; k < 300; k++) {
    const total = BigInt(1 + Math.floor(Math.random() * 1e6));
    const price = BigInt(1 + Math.floor(Math.random() * 1e9));
    let rem = total, pay = 0n, fee = 0n;
    while (rem > 0n) {
      const n = rem === 1n ? 1n : 1n + (BigInt(Math.floor(Math.random() * 1e6)) % rem);
      const c = risk.fillCost(total, price, rem, n);
      assert.ok(c.fee <= c.pay);
      pay += c.pay; fee += c.fee; rem -= n;
    }
    assert.equal(pay, price);
    assert.equal(fee, risk.feeOf(price));
  }
  // 0-decimal pay token, 199-unit fills: the fee is no longer bypassed
  let rem = 10_000n, fee = 0n;
  while (rem > 0n) { const n = rem < 199n ? rem : 199n; fee += risk.fillCost(10_000n, 10_000n, rem, n).fee; rem -= n; }
  assert.equal(fee, 50n);
});

test("vestedAt: zero before the cliff, linear from start, all at the end", () => {
  assert.equal(risk.vestedAt(1200n, 0, 30, 120, 29), 0n);
  assert.equal(risk.vestedAt(1200n, 0, 30, 120, 60), 600n);
  assert.equal(risk.vestedAt(1200n, 0, 30, 120, 120), 1200n);
  assert.equal(risk.vestedAt(1200n, 0, 30, 120, 1e9), 1200n);
});

// ── 3. merkle ──
test("EVM leaf = OZ StandardMerkleTree leaf; proofs verify; outsiders get none", () => {
  const a = "0x000000000000000000000000000000000000b0b0";
  const want = keccak256(keccak256(encodeAbiParameters([{ type: "address" }], [a])));
  assert.equal(merkle.leafOf("evm", a), want);
  const members = Array.from({ length: 7 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0"));
  const root = merkle.merkleRoot("evm", members);
  for (const m of members) assert.ok(merkle.verifyProof("evm", root, m, merkle.merkleProof("evm", members, m)));
  assert.equal(merkle.merkleProof("evm", members, "0x" + "9".repeat(40)), null);
  // one buyer: the root is its leaf and the proof is empty (what UniOtc.t.sol test_private_single_buyer uses)
  assert.equal(merkle.merkleRoot("evm", [a]), want);
  assert.deepEqual(merkle.merkleProof("evm", [a], a), []);
});

test("Solana leaf = keccak(keccak(pubkey)) with sorted pairs (uni_otc::merkle_ok)", () => {
  const k = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
  assert.equal(merkle.leafOf("solana", k), keccak256(keccak256(b58.b58decode(k))));
  const ms = [k, "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"];
  const root = merkle.merkleRoot("solana", ms);
  for (const m of ms) assert.ok(merkle.verifyProof("solana", root, m, merkle.merkleProof("solana", ms, m)));
});

test("base58 round-trips 32-byte keys, including leading zeros", () => {
  for (const k of ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"]) {
    assert.equal(b58.b58encode(b58.b58decode(k)), k);
    assert.equal(b58.b58decode(k).length, 32);
    assert.ok(b58.isSolAddress(k));
  }
  assert.ok(!b58.isSolAddress("0xabc"));
});

// ── 4. Solana layouts ──
test("Listing / Vest decode at uni_otc's borsh offsets; terms hash covers everything but remaining + fills", () => {
  const b = new Uint8Array(lay.LISTING_LEN);
  b[0] = 1; b[2] = 0; b[3] = 1; b[4] = 6;
  const dv = new DataView(b.buffer);
  dv.setBigUint64(141, 1000n, true); dv.setBigUint64(149, 400n, true); dv.setBigUint64(189, 5_000_000n, true);
  dv.setBigInt64(205, 1_900_000_000n, true); dv.setBigInt64(261, 86_400n, true); dv.setUint32(269, 3, true);
  dv.setBigInt64(281, 86_400n, true); dv.setBigUint64(305, 500n, true); dv.setBigUint64(329, 70n, true);
  const l = lay.decodeListing("x", b);
  assert.equal(l.total, 1000n); assert.equal(l.remaining, 400n); assert.equal(l.price, 5_000_000n);
  assert.equal(l.expiry, 1_900_000_000); assert.equal(l.vestDuration, 86_400); assert.equal(l.fills, 3); assert.equal(l.partialOk, true);
  assert.equal(l.window, 86_400); assert.equal(l.maxPerWindow, 500n); assert.equal(l.windowSold, 70n);
  const h = (x) => keccak256(concat(lay.termsBytes(x)));
  const before = h(b);
  dv.setBigUint64(149, 1n, true); dv.setUint32(269, 9, true); dv.setBigUint64(321, 4n, true); dv.setBigUint64(329, 9n, true);
  assert.equal(h(b), before, "remaining / fills / window counters keep the terms");
  dv.setBigUint64(289, 1n, true);
  assert.notEqual(h(b), before, "a cap change breaks them");
  dv.setBigUint64(289, 0n, true);
  dv.setBigUint64(189, 5_000_001n, true);
  assert.notEqual(h(b), before, "a price change breaks them");
  const v = new Uint8Array(lay.VEST_LEN);
  v[0] = 2; v[2] = 1;
  new DataView(v.buffer).setBigUint64(172, 77n, true);
  const d = lay.decodeVest("v", v);
  assert.equal(d.total, 77n); assert.equal(d.listed, true);
  assert.equal(lay.decodeListing("x", v), null);
  assert.equal(lay.decodeVest("v", b), null);
});

test("instruction encodings have uni_otc's borsh sizes", () => {
  const args = { nonce: 1n, kind: 0, amount: 2n, payMint: lay.SOL_PAY, price: 3n, minFill: 0n, partialOk: true, expiry: 9, buyerRoot: "0x" + "00".repeat(32), vestStart: 0, vestCliff: 0, vestDuration: 0 };
  assert.equal(lay.encodeList(args).length, 1 + 8 + 1 + 8 + 32 + 8 + 8 + 1 + 8 + 32 + 8 + 8 + 8 + 5 * 8);
  assert.equal(lay.encodeReleasePartial(5n).length, 9);
  assert.equal(lay.encodeFill(1n, 2n, 3n, "0x" + "11".repeat(32), ["0x" + "22".repeat(32)]).length, 1 + 24 + 32 + 4 + 32 + 1); // referrer: None
  assert.equal(lay.encodeFill(1n, 2n, 3n, "0x" + "11".repeat(32), [], lay.SYSTEM).length, 1 + 24 + 32 + 4 + 1 + 32); // Some(referrer)
  assert.equal(lay.encodeCreateVest(1n, 2n, lay.SYSTEM, 0, 0, 1).length, 1 + 8 + 8 + 32 + 24);
  assert.equal(lay.encodeTransferVest(lay.SYSTEM).length, 33);
});

// ── 5. config ──
test("deployments name only real-looking escrows, and the desk fee is the escrows' 0.5%", () => {
  const dep = JSON.parse(fs.readFileSync(new URL("../lib/otc/deployments.json", import.meta.url), "utf8"));
  for (const [k, v] of Object.entries(dep.evm)) {
    assert.match(v.otc, /^0x[0-9a-fA-F]{40}$/, k);
    assert.ok(cfg.otcChain(k)?.family === "evm", `${k} is an EVM chain in config.ts`);
  }
  for (const [k, v] of Object.entries(dep.solana)) {
    assert.ok(b58.isSolAddress(v.programId), k);
    assert.ok(cfg.otcChain(k)?.family === "solana", k);
  }
  assert.equal(cfg.OTC_FEE_BPS, 50);
  const sol = fs.readFileSync(new URL("../../contracts/otc/script/DeployOtc.s.sol", import.meta.url), "utf8");
  assert.match(sol, /FEE_BPS = 50;/);
  assert.match(sol, new RegExp(cfg.OTC_FEE_WALLET_EVM));
  const rs = fs.readFileSync(new URL("../../contracts/solana/uni_otc/src/lib.rs", import.meta.url), "utf8");
  assert.match(rs, /pub const FEE_BPS: u64 = 50;/);
  assert.match(rs, new RegExp(cfg.OTC_FEE_WALLET_SOL));
  const mn = fs.readFileSync(new URL("../../contracts/otc/script/DeployOtcMainnet.s.sol", import.meta.url), "utf8");
  assert.match(mn, /FEE_BPS = 50;/);
  assert.match(mn, new RegExp(cfg.OTC_FEE_WALLET_EVM));
  // a mainnet desk is real money: only an escrow the post-deploy verifier confirmed turns it on
  for (const c of cfg.OTC_TRADE_CHAINS) {
    if (c.testnet) continue;
    const d = c.family === "evm" ? dep.evm[c.key] : dep.solana[c.key];
    assert.equal(d?.confirmed, true, `${c.key}: mainnet escrow without "confirmed": true`);
  }
  for (const [k, v] of [...Object.entries(dep.evm), ...Object.entries(dep.solana)]) {
    if (!cfg.otcChain(k)?.testnet && v.confirmed !== true) assert.ok(!cfg.OTC_TRADE_CHAINS.some((c) => c.key === k), `${k} unconfirmed but tradable`);
  }
});

test("format helpers", () => {
  assert.equal(fmt.toRaw("1.5", 6), 1_500_000n);
  assert.equal(fmt.toRaw("0", 6), null);
  assert.equal(fmt.toRaw("1.1234567", 6), null);
  assert.equal(fmt.fromRaw(1_500_000n, 6), "1.5");
  assert.equal(fmt.fromRaw(12_345_000_000n, 6), "12.3K");
  // share-rounding dust never reaches an input or placeholder
  assert.equal(fmt.plainShort(90000000000000000000001n, 18), "90000");
  assert.equal(fmt.plainShort(1234567890n, 6), "1234.56789");
  assert.equal(fmt.plain(1500000n, 6), "1.5");
});

test("buyer counters and listing vest seeds match uni_otc", () => {
  const b = new Uint8Array(lay.BUYER_LEN);
  const v = new DataView(b.buffer);
  b[0] = 3;
  v.setBigUint64(1, 7n, true); v.setBigUint64(9, 2n, true); v.setBigUint64(17, 5n, true); v.setBigInt64(25, 1_800_000_000n, true);
  assert.equal(lay.BUYER_LEN, 33);
  assert.deepEqual(lay.decodeBuyer(b), { bought: 7n, windowIdx: 2n, windowBought: 5n, anchor: 1_800_000_000 });
  assert.equal(lay.decodeBuyer(b.slice(0, 25)), null); // the old 25-byte layout is not read as counters
  // uni_otc::listing_vest_n: anchor in the high 32 bits, the fill number in the low 32
  assert.equal(lay.listingVestN(1_800_000_000, 1), (1_800_000_000n << 32n) | 1n);
  assert.notEqual(lay.listingVestN(1_800_000_000, 1), lay.listingVestN(1_800_000_005, 1));
});
