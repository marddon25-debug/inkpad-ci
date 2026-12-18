// /dev/admin (lib/admin/padAdmin.ts): which chain families the platform-owner page acts on, who may
// take which action, the receiver/fee inputs, and the community snapshot -> proof file -> publish
// checks. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const a = await import("../lib/admin/padAdmin.ts");
const { verifyCommunityProof } = await import("../lib/communityRewards.ts");
const { moveCommunityFeature } = await import("../lib/move/communityRewards.ts");
const { CHAINS } = await import("../lib/chains.ts");
const { getAddress, zeroAddress } = await import("viem");

const addr = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));

const base = {
  evm: [{ key: "base-mainnet", label: "Base", v3: true }, { key: "x", label: "X", v3: false }],
  starknet: 1,
  move: [{ key: "sui", label: "Sui Testnet", vm: "sui", mainnet: false, feature: false }, { key: "aptos", label: "Aptos Testnet", vm: "aptos", mainnet: false, feature: false }],
  near: [{ key: "near-testnet", label: "NEAR Testnet", live: true, mainnet: false }, { key: "near-mainnet", label: "NEAR", live: false, mainnet: true }],
  stellar: [{ key: "stellar-testnet", label: "Stellar Testnet", live: true, mainnet: false }, { key: "stellar-mainnet", label: "Stellar", live: false, mainnet: true }],
  tron: [{ key: "tron-nile", label: "Tron Nile", live: false, mainnet: false }, { key: "tron-mainnet", label: "Tron", live: false, mainnet: true }],
};
const by = (fs) => Object.fromEntries(fs.map((f) => [f.key, f]));

test("only EVM (v3 pads) and Starknet act on the page; every other family is gated off with a reason and its ops tool", () => {
  const f = by(a.adminFamilies(base));
  assert.equal(f.evm.status, "live");
  assert.deepEqual(f.evm.networks.map((n) => n.status), ["live", "off"]);
  assert.equal(f.starknet.status, "live");
  for (const k of ["sui", "aptos", "near", "stellar", "tron"]) {
    assert.notEqual(f[k].status, "live", k);
    assert.ok(f[k].reason.length > 10, k);
    assert.ok(f[k].ops, k);
  }
  assert.equal(f.tron.status, "off");
  assert.equal(f.near.status, "ops"); // testnet live: the ops script drives it
  assert.equal(f.sui.status, "off"); // the testnet package predates the rewards route
  assert.ok(f.sui.networks.some((n) => n.key === "sui-mainnet" && n.status === "off" && /not deployed/i.test(n.reason)));
});

test("no EVM v3 chain and no STARKPad: both families are off", () => {
  const f = by(a.adminFamilies({ ...base, evm: [{ key: "x", label: "X", v3: false }], starknet: 0 }));
  assert.equal(f.evm.status, "off");
  assert.equal(f.starknet.status, "off");
});

test("the real chain table: a Move package gets the rewards route only when it has it (Aptos devnet v3 and Sui testnet r4 do)", () => {
  for (const c of CHAINS.filter((x) => x.kind === "move" && x.mainnet !== true)) {
    // 2026-10-27: Aptos moved to the v3 package on devnet (create_v3, bundle_buy, rewards routes).
    // 2026-10-29: Sui testnet is a fresh publish of the current source (packageId === latestPackageId), so it has them too.
    const has = (c.move?.vm === "aptos" && c.move?.aptosAbi === "v3") || (c.move?.vm === "sui" && !!c.move?.packageId && c.move?.packageId === c.move?.latestPackageId);
    assert.equal(moveCommunityFeature(c.move), has, c.key);
  }
});

test("roles: receiver powers = locker owner, fee lowering = pad admin, case-insensitive, nothing for others", () => {
  const owner = addr(0xa1), admin = addr(0xb2);
  assert.deepEqual(a.evmRoles(owner.toLowerCase(), owner, admin), { receivers: true, fee: false, any: true });
  assert.deepEqual(a.evmRoles(admin, owner, admin), { receivers: false, fee: true, any: true });
  assert.deepEqual(a.evmRoles(addr(0xc3), owner, admin), { receivers: false, fee: false, any: false });
  assert.deepEqual(a.evmRoles(undefined, owner, admin), { receivers: false, fee: false, any: false });
  assert.deepEqual(a.evmRoles(owner, null, null), { receivers: false, fee: false, any: false });
});

test("receiver input: an address, 'creator' / zero restore the default, the locker itself and junk are refused", () => {
  const locker = addr(0x10c);
  assert.deepEqual(a.parseReceiver(addr(0x5).toLowerCase(), locker), { ok: true, address: addr(0x5), restore: false });
  assert.deepEqual(a.parseReceiver("creator", locker), { ok: true, address: zeroAddress, restore: true });
  assert.deepEqual(a.parseReceiver("0x0", locker), { ok: true, address: zeroAddress, restore: true });
  assert.equal(a.parseReceiver(locker, locker).ok, false);
  assert.equal(a.parseReceiver("", locker).ok, false);
  assert.equal(a.parseReceiver("0x1234", locker).ok, false);
});

test("lower-fee options are strictly below the current rate, 0.25% steps, down to 0", () => {
  assert.deepEqual(a.lowerFeeOptions(100), [75, 50, 25, 0]);
  assert.deepEqual(a.lowerFeeOptions(60), [50, 25, 0]);
  assert.deepEqual(a.lowerFeeOptions(1), [0]);
  assert.deepEqual(a.lowerFeeOptions(0), []);
  assert.equal(a.pctBps(150), "1.5%");
});

test("snapshot: balances from transfers, machinery and burn addresses excluded, deterministic order", () => {
  const pool = addr(0x900), x = addr(0x2), y = addr(0x1);
  const logs = [
    { from: zeroAddress, to: pool, value: 1000n },
    { from: pool, to: x, value: 300n },
    { from: pool, to: y, value: 200n },
    { from: x, to: "0x000000000000000000000000000000000000dEaD", value: 100n },
    { from: y, to: x, value: 200n }, // y ends at 0: dropped
  ];
  const h = a.snapshotHolders(a.foldTransfers(logs), [pool]);
  assert.deepEqual(h, [{ address: x, weight: "400" }]);
  const h2 = a.snapshotHolders(a.foldTransfers([...logs.slice(0, 3)]), [pool.toLowerCase()]);
  assert.deepEqual(h2.map((r) => r.address), [y, x]); // sorted by address
});

test("proof file: built files pass, every proof verifies, any tampering is caught", () => {
  const holders = Array.from({ length: 9 }, (_, i) => ({ address: addr(0x100 + i), weight: String(10 + i) }));
  const file = a.buildProofFile({ chainId: 8453, chainKey: "base-mainnet", token: addr(0x7), locker: addr(0x8), epoch: 1, block: 123n, holders, excluded: [addr(0x9)] });
  assert.equal(a.proofFileProblem(file), null);
  assert.equal(file.total, String(holders.reduce((s, h) => s + Number(h.weight), 0)));
  for (const [h, e] of Object.entries(file.holders)) assert.ok(verifyCommunityProof(file.root, h, BigInt(e.weight), e.proof));
  assert.match(file.snapshotRef, /^base-mainnet:0x0+7:block-123:epoch-1$/);
  const k = Object.keys(file.holders)[0];
  const bump = structuredClone(file); bump.holders[k].weight = String(BigInt(bump.holders[k].weight) + 1n);
  assert.match(a.proofFileProblem(bump), /does not fold/);
  const total = structuredClone(file); total.total = "1";
  assert.match(a.proofFileProblem(total), /sum/);
  const drop = structuredClone(file); delete drop.holders[k];
  assert.match(a.proofFileProblem(drop), /sum/);
  assert.equal(a.proofFileProblem({ ...file, version: 2 }), "unknown proof file version");
  assert.equal(a.proofFileProblem({ ...file, holders: {} }), "no holders");
  assert.equal(a.proofFileProblem(null), "not a proof file");
});

test("publish: the signed message binds chain, token, locker, epoch, root and total; signatures go stale", () => {
  const f = { chainId: 1, token: addr(0x7), locker: addr(0x8), epoch: 2, root: "0x" + "ab".repeat(32), total: "99" };
  const m = a.publishMessage(f, Date.UTC(2026, 9, 16));
  assert.match(m, /chain: 1\ntoken: 0x0+7\nlocker: 0x0+8\nepoch: 2\nroot: 0x(ab){32}\ntotal: 99\nissued: 2026-10-16T00:00:00.000Z$/);
  assert.notEqual(a.publishMessage({ ...f, epoch: 3 }, 0), a.publishMessage(f, 0));
  const now = 1_000_000_000;
  assert.equal(a.publishFresh(now - 60_000, now), true);
  assert.equal(a.publishFresh(now - a.PUBLISH_MAX_AGE_MS - 1, now), false);
  assert.equal(a.publishFresh("1", now), false);
  assert.equal(a.nextEpoch(null, 5n), 1);
  assert.equal(a.nextEpoch("0x0000000000000000000000000000000000000000", 5n), 1);
  assert.equal(a.nextEpoch(addr(0x77), 2n), 3);
  assert.equal(a.evmCommunityKey("base-mainnet", addr(0xab), 3), `evm-community:v1:base-mainnet:${addr(0xab).toLowerCase()}:3`);
});

test("the page says plainly that v3.2 liquidity cannot be transferred", () => {
  assert.match(a.LP_STATEMENT, /locked forever/);
  assert.match(a.LP_STATEMENT, /no LP ownership to transfer/);
});
