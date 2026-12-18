// Uni stock v2, phase 1 (/owner card): the plan is deterministic, binds every new contract to the right peers, reuses the
// unchanged v5 lane bytecode, lists on Arc under its per-tx gas cap, and keeps the owner's step order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

test("v2 plan: fixed addresses, right constructor peers, owner step order", async () => {
  const { mirrorsV2Plan, mirrorsV2Steps, V1, ARC_LIST_CHUNK, OWNER } = await import("../lib/mirrorsV2Deploy.ts");
  const { mirrorsPlan, CREATE2_DEPLOYER } = await import("../lib/mirrorsDeploy.ts");
  const arts = (await import("../lib/generated/mirrorArtifacts.json", { with: { type: "json" } })).default;
  const v2arts = (await import("../lib/generated/mirrorV2Artifacts.json", { with: { type: "json" } })).default;
  const a = mirrorsV2Plan(), b = mirrorsV2Plan();
  for (const k of Object.keys(a)) assert.equal(a[k].address, b[k].address, `${k} is deterministic`);
  const v5 = mirrorsPlan();
  const all = Object.values(a).map((d) => d.address.toLowerCase());
  assert.equal(new Set(all).size, all.length, "distinct addresses");
  for (const d of [v5.hub.robinhood, v5.relay.robinhood, v5.vault.robinhood, v5.courier, v5.buyRouter, v5.sellRouter]) assert.ok(!all.includes(d.address.toLowerCase()), "never collides with v5");
  const has = (d, addr) => d.initcode.toLowerCase().includes(addr.slice(2).toLowerCase());
  assert.ok(has(a.hub, V1.hub) && has(a.hub, a.tokenDeployer.address) && has(a.hub, OWNER), "hub v6 knows hub v5, its token deployer and the owner");
  assert.ok(has(a.courier, a.hub.address) && has(a.courier, V1.quorumArc), "courier v6 -> hub v6 + Arc quorum");
  assert.ok(has(a.sellRouter, a.vault.address) && has(a.sellRouter, V1.quorumRh), "sell router v6 -> vault v6 + RH quorum");
  assert.ok(has(a.buyRouter, a.vault.address) && has(a.buyRouter, a.courier.address), "buy router v6 -> vault v6 + courier v6");
  // unchanged lane contracts: exactly the live v5 creation code
  for (const [d, n] of [[a.vault, "MirrorVaultEvm"], [a.relay, "MirrorRelay"], [a.sellRouter, "MirrorSellRouter"], [a.buyRouter, "MirrorBuyRouter"], [a.courier, "MirrorCourier"]]) {
    assert.ok(d.initcode.startsWith(arts[n].bytecode), `${n} reuses the v5 bytecode`);
  }
  assert.ok(a.hub.initcode.startsWith(v2arts.MirrorHubEvmV2.bytecode));
  // hub v6 runtime fits EIP-170 (initcode carries it)
  assert.ok((v2arts.MirrorHubEvmV2.bytecode.length - 2) / 2 < 24_576 + 2_000);
  assert.equal(CREATE2_DEPLOYER, "0x4e59b44847b379578588920cA78FbF26c0B4956C");
  // Arc listing: 9 per transaction (~1.16M gas each) stays under 2^24
  assert.ok(ARC_LIST_CHUNK * 1_160_000 < 16_777_216);
  // no v2 token ABI surface a scanner flags
  const names = v2arts.MirrorTokenV2.abi.filter((x) => x.type === "function").map((x) => `${x.name}(${x.inputs.map((i) => i.type).join(",")})`);
  for (const bad of ["burn(address,uint256)", "transfersAllowed(address,address,address)", "owner()", "pause()", "setFrozen(address,bool)"]) assert.ok(!names.includes(bad), `no ${bad}`);
  assert.ok(names.includes("burnFrom(address,uint256)") && names.includes("permit(address,address,uint256,uint256,uint8,bytes32,bytes32)"));
  // the owner's order: (a) pause v1 deposits, (b) deploy, (c) list/wire, (d) cut v1 minting, (e) migrate
  const ids = mirrorsV2Steps(a).map((s) => s.id);
  assert.deepEqual(ids, ["v2-rh-pause-v1", "v2-arc-deploy", "v2-base-deploy", "v2-rh-deploy", "v2-arc-list", "v2-base-wire", "v2-rh-list", "v2-arc-cut-v1", "v2-arc-migrate", "v2-arc-prices", "v2-arc-desk-halt", "v2-base-dust", "v2-rh-dust"]);
  for (const s of mirrorsV2Steps(a)) assert.ok(s.desc && !s.desc.includes("\n") && s.gas, `${s.id} has a one-line description + gas`);
  assert.deepEqual([...new Set(mirrorsV2Steps(a).map((s) => s.chainId))].sort(), [4663, 5042, 8453]);
});
