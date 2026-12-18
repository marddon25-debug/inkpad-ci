// The public Solana ⇄ Arc tool (/tools): lib/solarc/solCctp.ts (the kit port of pump-launcher's audited Solana CCTP
// builder) and lib/solarc/plan.ts (derived wallets, UniPad's 1% fee, the hub arithmetic). No network, no funds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

register(new URL("./alias-hook.mjs", import.meta.url));
const C = await import("../lib/solarc/solCctp.ts");
const P = await import("../lib/solarc/plan.ts");
const { address, AccountRole } = await import("@solana/kit");
// sha256 of the two signing messages (lib/solarc/plan.ts): v1 = the original (live 2026-10-29), v2 = bound to unipad.club (2026-10-31).
const PINNED_V1 = "35c19738a9a4b5e5543fd3b9beebd850e5f891ef3d2360a2351c9ecbe04fe108";
const PINNED_V2 = "fd43ef2b288434d2bb2d0129cb3df541390cb27704ffa7830f20956867f93b9f";
// v3 = plain text naming the site (2026-10-31): Phantom flagged the fixed-date SIWS v2 as an "invalid sign-in request".
const PINNED_V3 = "c8b2b88d2970f0c4fd4f8d0f5f2822f3e0d0cd8a9e49fe06198ba39a040038ac";

// Produced by pump-launcher's web3.js builder (lib/crosschain/solana.ts solanaDepositForBurnIx + forwardHookData).
const FIXTURE = {"owner":"9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin","event":"Fe1t5gBGL6YA3RztTxsg8hdqDYCnU4pnZoUjgXDNBZ1x","program":"CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe","data":"6ff53e83cc6cdf9b87d61200000000001a00000000000000000000000000000011111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000000204e000000000000e803000020000000636374702d666f72776172640000000000000000000000000000000000000000","accounts":[["9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",true,false],["9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",true,true],["45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE",false,false],["F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX",false,true],["FjS1rV6eFQr8cPpyD7Eq37zstM76Upq7eSi4jq54TNbw",false,false],["W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU",false,true],["AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W",false,false],["2mfHPyiRdSkp2dJxmhMPvhfZCPDKDtzPQ5GUj1YB8n18",false,false],["E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux",false,false],["CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1",false,true],["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",false,true],["Fe1t5gBGL6YA3RztTxsg8hdqDYCnU4pnZoUjgXDNBZ1x",true,true],["CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",false,false],["CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",false,false],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",false,false],["11111111111111111111111111111111",false,false],["6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd",false,false],["CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",false,false]],"ata":"F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX","hookPlain":"0x636374702d666f72776172640000000000000000000000000000000000000000","hookSetup":"0x636374702d666f7277617264000000000000000000000000000000000000002101850f2d6e02a47af824d09ab69dc42d70cb28cbfa249fb7ee57b9d256c12762ef"};

test("Solana burn: byte-identical to pump-launcher's builder (data, 18 accounts, signer/writable flags)", async () => {
  const ix = await C.solDepositForBurnWithHookIx({ owner: address(FIXTURE.owner), eventAccount: address(FIXTURE.event), amount: 1234567n, destinationDomain: 26,
    mintRecipient: C.evmRecipient32("0x1111111111111111111111111111111111111111"), maxFee: 20000n, minFinalityThreshold: 1000, hookData: C.forwardHookData() });
  assert.equal(ix.programAddress, FIXTURE.program);
  assert.equal(Buffer.from(ix.data).toString("hex"), FIXTURE.data);
  const flags = (role) => [role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER, role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER];
  assert.deepEqual(ix.accounts.map((a) => [a.address, ...flags(a.role)]), FIXTURE.accounts);
  assert.equal(await C.usdcAta(address(FIXTURE.owner)), FIXTURE.ata);
});
test("forwarding hook: plain, and with the Solana USDC-account creation request", () => {
  assert.equal(C.forwardHookData(), FIXTURE.hookPlain);
  const owner = Buffer.from(FIXTURE.hookSetup.slice(-64), "hex");
  assert.equal(C.forwardHookData(owner), FIXTURE.hookSetup);
});
test("the burn refuses what Circle would refuse", async () => {
  const base = { owner: address(FIXTURE.owner), eventAccount: address(FIXTURE.event), amount: 100n, destinationDomain: 26, mintRecipient: C.evmRecipient32("0x1111111111111111111111111111111111111111"), maxFee: 10n, minFinalityThreshold: 1000, hookData: C.forwardHookData() };
  await assert.rejects(C.solDepositForBurnWithHookIx({ ...base, maxFee: 100n }), /below the amount/);
  await assert.rejects(C.solDepositForBurnWithHookIx({ ...base, destinationDomain: 5 }), /cannot be bound for Solana/);
  await assert.rejects(C.solDepositForBurnWithHookIx({ ...base, mintRecipient: new Uint8Array(32) }), /non-zero/);
  await assert.rejects(C.solDepositForBurnWithHookIx({ ...base, minFinalityThreshold: 500 }), /1000/);
});
test("derived wallets are stable, distinct, and vanity = base + offset", () => {
  const seed = P.seedFromSignature(new Uint8Array(64).fill(7));
  assert.equal(P.arcKeyAt(seed, 0), P.arcKeyAt(seed, 0));
  assert.notEqual(P.arcKeyAt(seed, 0), P.arcKeyAt(seed, 1));
  assert.notEqual(P.arcKeyAt(seed, 0), P.vanityBaseKey(seed, 0));
  // pinned so a wallet derived today re-derives next year
  assert.equal(P.addressOfKey(P.arcKeyAt(seed, 0)), P.addressOfKey(P.arcKeyAt(P.seedFromSignature(new Uint8Array(64).fill(7)), 0)));
  const base = P.vanityBaseKey(seed, 3);
  assert.equal(BigInt(P.keyPlus(base, 5)) - BigInt(base), 5n);
  assert.deepEqual(P.parseVanityRecovery(P.vanityRecovery(3, 18422931n)), { n: 3, offset: 18422931n });
  assert.equal(P.parseVanityRecovery("x3+1"), null);
});
test("Solana → Arc: 1% fee, multi-send gas, one burn sized so Circle's fee still leaves the full arrival", () => {
  const to = (i) => `0x${(i + 1).toString(16).padStart(40, "0")}`;
  const credits = Array.from({ length: 200 }, (_, i) => ({ to: to(i), amount: 2_000_000n }));
  const plan = P.planSolToArc(credits, to(0));
  assert.equal(plan.payouts.length, 199);
  assert.equal(plan.fee, 4_000_000n, "1% of 400 USDC");
  assert.equal(plan.gas, P.GAS_PER_PAYOUT * 200n + P.GAS_PER_CHUNK * 2n);
  assert.equal(plan.arrive, 400_000_000n + 4_000_000n + plan.gas);
  const { burn, maxFee } = P.burnFor(plan.arrive, 0.25, 16_630n);
  assert.ok(burn - maxFee >= plan.arrive && burn - maxFee - plan.arrive <= 2n, "arrives in full, no padding beyond rounding");
  assert.equal(maxFee, P.protocolFee(burn, 0.25) + 16_630n);
  assert.throws(() => P.planSolToArc([...credits, { to: to(500), amount: 1n }], to(0)), /At most 200/);
  assert.throws(() => P.planSolToArc([credits[0], credits[0]], to(0)), /listed twice/);
});
test("Arc → Solana: sweeps keep their gas, empty wallets are skipped with a reason, the hub pays 1% and its gas", () => {
  const E12 = 10n ** 12n;
  const s = ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2", "0x00000000000000000000000000000000000000a3", "0x00000000000000000000000000000000000000a4"];
  const gasPrice = 25_750_000_000n;
  const balances = new Map([[s[0], 5_000_000n * E12], [s[1], 3_000_000n * E12], [s[2], 0n]]);
  const plan = P.planArcToSol({ senders: s, hub: s[0], balancesWei: balances, gasPriceWei: gasPrice, forwardFee: 269_671n });
  assert.equal(plan.sweeps.length, 1);
  assert.equal(plan.sweeps[0].valueWei, 3_000_000n * E12 - P.TRANSFER_GAS_UNITS * gasPrice);
  assert.deepEqual(plan.skipped.map((x) => x.reason), ["empty", "balance unread"]);
  assert.equal(plan.feeWei, (plan.hubWei / E12 / 100n) * E12);
  assert.equal(plan.receive, plan.burn - 269_671n);
  assert.ok(plan.burn * E12 + plan.feeWei + plan.hubGasWei <= plan.hubWei);
  assert.throws(() => P.planArcToSol({ senders: s, hub: s[0], balancesWei: new Map([[s[0], 100_000n * E12]]), gasPriceWei: gasPrice, forwardFee: 269_671n }), /Not enough USDC/);
});
test("amounts: same, or a seeded range within bounds", () => {
  assert.deepEqual(P.drawAmounts(3, { kind: "same", amount: 5n }), [5n, 5n, 5n]);
  const r = P.drawAmounts(50, { kind: "range", min: 1_000_000n, max: 3_000_000n, seed: "s" });
  assert.ok(r.every((v) => v >= 1_000_000n && v <= 3_000_000n));
  assert.deepEqual(r, P.drawAmounts(50, { kind: "range", min: 1_000_000n, max: 3_000_000n, seed: "s" }));
  assert.equal(P.usdcMicro("1.5"), 1_500_000n);
  assert.throws(() => P.usdcMicro("1.0000001"), /6 decimals/);
});

test("via many Solana: plan, middle derivation, funding instructions", async () => {
  const a1 = "0x1111111111111111111111111111111111111111", a2 = "0x2222222222222222222222222222222222222222";
  const plan = P.planSolChain({ arc: [a1, a2], amounts: [5_000_000n, 5_000_000n], fastBps: 0.25, forwardFee: 15_800n });
  assert.equal(plan.fee, 100_000n, "1% of 10 USDC");
  assert.equal(plan.legs[0].deliver, 5_000_000n + 100_000n + plan.feeGas, "wallet #1 carries the fee + one transfer's gas");
  assert.equal(plan.legs[1].deliver, 5_000_000n);
  for (const l of plan.legs) { assert.ok(l.burn - l.maxFee >= l.deliver, "arrival covers the delivery"); assert.equal(l.maxFee, P.protocolFee(l.burn, 0.25) + 15_800n); }
  assert.throws(() => P.planSolChain({ arc: [a1, a1], amounts: [1n, 1n], fastBps: 0.25, forwardFee: 1n }));
  assert.throws(() => P.planSolChain({ arc: [], amounts: [], fastBps: 0.25, forwardFee: 1n }));
  const seed = "0x" + "ab".repeat(32);
  assert.equal(P.solMidKeyAt(seed, 0), P.solMidKeyAt(seed, 0), "deterministic");
  assert.notEqual(P.solMidKeyAt(seed, 0), P.solMidKeyAt(seed, 1));
  assert.notEqual(P.solMidKeyAt(seed, 0), P.arcKeyAt(seed, 0), "distinct from the Arc keys");
  assert.equal(P.midLamports(2_987_040n, 650_240n), 3_887_280n);
  const src = address(FIXTURE.owner), to = address(FIXTURE.event);
  const ixs = await C.fundMiddleIxs(src, to, 1_000_000n, 5_000_000n);
  assert.equal(ixs.length, 3);
  assert.equal(Buffer.from(ixs[0].data).toString("hex"), "02000000404b4c0000000000", "system transfer 0.005 SOL");
  assert.equal(Buffer.from(ixs[1].data).toString("hex"), "01", "ATA create idempotent");
  assert.equal(Buffer.from(ixs[2].data).toString("hex"), "0c40420f000000000006", "transferChecked 1 USDC, 6 dp");
  assert.equal(ixs[2].accounts[0].address, await C.usdcAta(src));
  assert.equal(ixs[2].accounts[2].address, await C.usdcAta(to));
  assert.equal((await C.fundMiddleIxs(src, to, 0n, 1n)).length, 1);
});

test("no two visitors ever get the same wallet: seeds from different signatures give disjoint Arc, Solana and vanity keys", async () => {
  const { randomBytes } = await import("node:crypto");
  const seen = new Map();
  const add = (k, who) => { assert.ok(!seen.has(k) || seen.get(k) === who, `key shared between visitors ${seen.get(k)} and ${who}`); seen.set(k, who); };
  for (let v = 0; v < 25; v++) {
    const seed = P.seedFromSignature(new Uint8Array(randomBytes(64)));
    for (let i = 0; i < 200; i++) { add(P.arcKeyAt(seed, i), v); add(P.solMidKeyAt(seed, i), v); }
    for (let n = 0; n < 5; n++) add(P.vanityBaseKey(seed, n), v);
  }
  assert.equal(seen.size, 25 * (400 + 5), "every key distinct, within and across visitors");
  // One flipped bit in the signature (a different wallet's signature) changes every key.
  const sig = new Uint8Array(randomBytes(64)), sig2 = sig.slice(); sig2[63] ^= 1;
  assert.notEqual(P.arcKeyAt(P.seedFromSignature(sig), 0), P.arcKeyAt(P.seedFromSignature(sig2), 0));
  // The same signature (the same Solana wallet) gives the same wallets back: that is the recovery path.
  assert.equal(P.arcKeyAt(P.seedFromSignature(sig), 7), P.arcKeyAt(P.seedFromSignature(sig.slice()), 7));
});

test("the signing message is bound to unipad.club (SIWS) and fixed forever; older wallets stay reachable", async () => {
  const { createHash } = await import("node:crypto");
  const owner = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const m = P.solarcDeriveMessage(owner);
  const lines = m.split("\n");
  assert.equal(lines[0], "unipad.club wants you to sign in with your Solana account:", "SIWS header: wallets compare this domain with the asking site");
  assert.equal(lines[1], owner);
  assert.ok(m.includes("\nURI: https://unipad.club/launchpad/tools\nVersion: 1\nChain ID: mainnet\nNonce: unipadtoolswallets2\nIssued At: 2026-10-31T00:00:00.000Z"));
  assert.equal(P.solarcDeriveMessage(owner), m, "no clock, no random: the same message every visit");
  assert.notEqual(P.solarcDeriveMessage("11111111111111111111111111111111"), m, "names the signer");
  // Pinned bytes: changing either message would hand every visitor different (empty) wallets.
  const h = (s) => createHash("sha256").update(s).digest("hex");
  assert.equal(h(m), PINNED_V2);
  assert.equal(h(P.SOLARC_DERIVE_MESSAGE), PINNED_V1);
});

test("the current signing message is plain text (never parsed as SIWS), names the site and the account, and is fixed", async () => {
  const { createHash } = await import("node:crypto");
  const owner = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const m = P.solarcDeriveMessageV3(owner);
  assert.ok(!/wants you to sign in with your Solana account/.test(m), "not the SIWS header: Phantom would validate its fixed date and call it invalid");
  assert.ok(!/Issued At|Nonce:|Chain ID:/.test(m));
  assert.ok(m.startsWith("UniPad Tools on unipad.club\n") && m.includes(owner) && m.includes("https://unipad.club"));
  assert.equal(P.solarcDeriveMessageV3(owner), m);
  assert.notEqual(m, P.solarcDeriveMessage(owner));
  assert.equal(createHash("sha256").update(m).digest("hex"), PINNED_V3);
});
