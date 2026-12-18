// The owner-run Starknet market (lib/multichain/ownerMarket.ts, /owner/starknet-market): the same constructor as the
// automatic setup job, the owner in every platform role, deployed PAUSED at the address the page saves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const OM = await import("../lib/multichain/ownerMarket.ts");
const SN = await import("../lib/multichain/starknet.ts");
const SS = await import("../lib/multichain/starknetSetup.ts");
const W = SN.STARKNET_WARP.mainnet;
const plan = (o = {}) => ({
  net: W, classHash: "0x38e7221c281cf0bf811f67a841b34fd1f3d20840e64a816e746680d71e40082", copy: "0x029155a390947e436d10bd60e1f28e4d0aa1b269fc5bda7cfaa849a48b929b87",
  owner: "0x111", pusher: "0x222", guardian: "0x333", limits: OM.ownerLimits({ maxFillUsd: 10, windowUsd: 50, tokenUsd: 0.001, strkUsd: 0.1 }),
  fee: { buyBps: 100, sellBps: 50, creatorShareBps: 5000 }, salt: "0x5", ...o,
});

test("limits: $10 max fill and $50 an hour, in tokens and STRK at the given prices", () => {
  const l = OM.ownerLimits({ maxFillUsd: 10, windowUsd: 50, tokenUsd: 0.001, strkUsd: 0.1 });
  assert.equal(l.maxFillTokens, 10_000n * 10n ** 18n);
  assert.equal(l.maxFillQuote, 100n * 10n ** 18n);
  assert.equal(l.windowTokensOut, 50_000n * 10n ** 18n);
  assert.equal(l.windowQuoteOut, 500n * 10n ** 18n);
  assert.equal(l.window, 3600n);
  assert.throws(() => OM.ownerLimits({ maxFillUsd: 10, windowUsd: 5, tokenUsd: 1, strkUsd: 1 }), /window/);
  assert.throws(() => OM.ownerLimits({ maxFillUsd: 10, windowUsd: 50, tokenUsd: 0, strkUsd: 1 }), /price/);
});

test("constructor = the setup job's shape with the owner as owner, treasury, platform and creator", () => {
  const p = plan();
  const c = OM.ownerMarketCtor(p).map((x) => BigInt(x));
  assert.deepEqual(c.slice(0, 8), [W.ekubo.core, p.copy, W.strk, "0x111", "0x222", "0x333", "0x333", "0x111"].map((x) => BigInt(x)));
  assert.deepEqual(c.slice(8, 17), SS.limitsWords(p.limits));
  assert.deepEqual(c.slice(17), [100n, 50n, 5000n, 0x111n, 0x111n]);
});

test("deploy is ONE transaction: UDC deploy (unique, owner-salted) then pause the address it lands at", () => {
  const p = plan();
  const calls = OM.deployCalls(p);
  assert.deepEqual(calls.map((c) => c.entry_point), ["deploy_contract", "set_paused"]);
  assert.equal(calls[0].contract_address, W.udc);
  assert.equal(calls[0].calldata[2], "0x1");
  assert.equal(BigInt(calls[1].contract_address), BigInt(OM.ownerMarketAddress(p)));
  assert.notEqual(OM.ownerMarketAddress(p), OM.ownerMarketAddress(plan({ owner: "0x112" })), "the owner is in the address");
  assert.throws(() => OM.deployCalls(plan({ pusher: "0x111" })), /pusher/);
  assert.throws(() => OM.deployCalls(plan({ guardian: "" })), /guardian/);
});

test("open uses the setup job's path A fee; unpause only flips the flag", () => {
  const o = OM.openCalls("0xabc", 120, { buyBps: 100, sellBps: 50, creatorShareBps: 0 });
  assert.equal(o[0].entry_point, "open");
  assert.equal(BigInt(o[0].calldata[0]), BigInt(SS.pathAFeeBps(120, { buyBps: 100, sellBps: 50, creatorShareBps: 0 })));
  assert.deepEqual(OM.unpauseCalls("0xabc")[0].calldata, ["0x0"]);
  assert.throws(() => OM.strkInventoryCalls(W, "0xabc", 0n), /STRK/);
});
