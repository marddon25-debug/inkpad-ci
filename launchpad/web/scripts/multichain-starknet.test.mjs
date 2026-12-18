// lib/multichain/starknet.ts, the Starknet member of a multi-chain route. The pinned address below is not computed by
// this test's own maths: it is where the real Universal Deployer put the copy on a starknet-devnet MAINNET fork
// (scripts/multichain-starknet-fork.mjs, RUN_NONCE=7, 27/27), so "the address matches" means the chain agrees.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const SN = await import("../lib/multichain/starknet.ts");
const C = await import("../lib/multichain/core.ts");
const R = await import("../lib/multichain/rollout.ts");
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");

const W = SN.STARKNET_WARP.mainnet;
const served = G.HUB_MAINNET_CHAINS.map((c) => c.domain);
const ID = { home: 8453, homeToken: "0x1111111111111111111111111111111111111111", deployer: "0x2222222222222222222222222222222222222222", name: "Fork Cat", symbol: "FCAT", decimals: 18, evm: [56, 8453] };
const FORK_ACCOUNT = "0x64b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691"; // devnet --seed 0, account 0
const FORK_COPY_NONCE7 = "0x075f4836f47bf734280a53c825cbbc175021cb827b3061647a0962a3d0cb3d86";

// the fork measurement (address + constructor) was taken with the default ISM (0x0): pinned for these two
const withIsm = (ism, f) => { const was = W.ism; W.ism = ism; try { return f(); } finally { W.ism = was; } };

test("the copy's address is where the real UDC deployed it (mainnet fork)", () => withIsm("0x0", () => {
  const plan = SN.planCopy("mainnet", ID, FORK_ACCOUNT, 7);
  assert.equal(plan.address, FORK_COPY_NONCE7);
  assert.equal(plan.account, SN.normSn(FORK_ACCOUNT));
  // the address depends on the account (unique deploy), the EVM side of the route, and the replan counter
  assert.notEqual(SN.planCopy("mainnet", ID, "0x1234", 7).address, plan.address);
  assert.notEqual(SN.planCopy("mainnet", { ...ID, evm: [1, 8453] }, FORK_ACCOUNT, 7).address, plan.address);
  assert.notEqual(SN.planCopy("mainnet", ID, FORK_ACCOUNT, 8).address, plan.address);
  // ...but not on the order the chains were ticked in
  assert.equal(SN.planCopy("mainnet", { ...ID, evm: [8453, 56] }, FORK_ACCOUNT, 7).address, plan.address);
  assert.ok(BigInt(plan.salt) < 1n << 250n);
}));

test("constructor: decimals, mailbox, zero supply, name, symbol, the mailbox's fee hook, UniPad's ISM, owner", () => {
  const c = SN.copyCtor("mainnet", { name: "Fork Cat", symbol: "FCAT", decimals: 18 }, FORK_ACCOUNT);
  assert.deepEqual(c, ["0x12", W.mailbox.replace(/^0x0+/, "0x"), "0x0", "0x0", "0x0", "0x466f726b20436174", "0x8", "0x0", "0x46434154", "0x4", W.hook.replace(/^0x0+/, "0x"), W.ism.replace(/^0x0+/, "0x"), FORK_ACCOUNT]);
  assert.equal(withIsm("0x0", () => SN.copyCtor("mainnet", { name: "Fork Cat", symbol: "FCAT", decimals: 18 }, FORK_ACCOUNT))[11], "0x0");
  assert.throws(() => SN.copyCtor("mainnet", { name: "x", symbol: "x", decimals: 78 }, FORK_ACCOUNT));
  assert.throws(() => SN.copyCtor("mainnet", { name: "x", symbol: "x", decimals: 1.5 }, FORK_ACCOUNT));
});

test("setup is ONE multicall: deploy, enroll every EVM router, gas, renounce", () => {
  const plan = SN.planCopy("mainnet", ID, FORK_ACCOUNT, 7);
  const spec = C.buildSpec({ home: 8453, token: ID.homeToken, name: ID.name, symbol: ID.symbol, decimals: 18, deployer: ID.deployer }, ID.evm,
    [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], served);
  const routers = C.hubRouterAddresses(spec, G.HUB_MAINNET_CHAINS, G.HUB_MAINNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  const calls = SN.copySetupCalls(plan, 8453, routers);
  assert.deepEqual(calls.map((c) => c.entry_point), ["deploy_contract", "enroll_remote_routers", "set_destination_gas", "renounce_ownership"]);
  assert.equal(calls[0].contract_address, W.udc);
  assert.deepEqual(calls[0].calldata.slice(0, 4), [W.syntheticClass.replace(/^0x0+/, "0x"), plan.salt, "0x1", `0x${plan.ctor.length.toString(16)}`]);
  assert.ok(calls.slice(1).every((c) => c.contract_address === plan.address));
  // enroll: [n, 56, 8453, n, (lo,hi) per router]
  const e = calls[1].calldata;
  assert.deepEqual(e.slice(0, 4), ["0x2", "0x38", "0x2105", "0x2"]);
  assert.equal(BigInt(e[4]) + (BigInt(e[5]) << 128n), BigInt(routers[56]));
  assert.equal(BigInt(e[6]) + (BigInt(e[7]) << 128n), BigInt(routers[8453]));
  // set_destination_gas(Some([(56, 120k), (8453, 250k)]), None, None)
  assert.deepEqual(calls[2].calldata, ["0x0", "0x2", "0x38", "0x1d4c0", "0x0", "0x2105", "0x3d090", "0x0", "0x1", "0x1"]);
  assert.throws(() => SN.copySetupCalls(plan, 8453, {}), /no EVM router/);
  // the EVM side enrolls the copy as a bytes32 with the gas Hyperlane's own Ethereum <-> Starknet route uses
  assert.equal(spec.ext[0].router, `0x${plan.address.slice(2).padStart(64, "0")}`);
  assert.equal(spec.ext[0].gas, 64_000n);
});

const good = () => {
  const plan = SN.planCopy("mainnet", ID, FORK_ACCOUNT, 7);
  const routers = { 56: "0x00000000000000000000000000000000000000aa", 8453: "0x00000000000000000000000000000000000000bb" };
  const read = {
    classHash: W.syntheticClass, owner: "0x0", ism: "0x0", hook: W.hook, mailbox: W.mailbox, decimals: 18, name: ID.name, symbol: ID.symbol,
    domains: [8453, 56], routers: { 56: "0xaa", 8453: "0xbb" }, gas: { 56: 120_000n, 8453: 250_000n }, totalSupply: 0n,
  };
  return { plan, read, expect: { net: "mainnet", home: 8453, name: ID.name, symbol: ID.symbol, decimals: 18, routers, maxSupply: 0n } };
};

test("checkStarknetMember passes the state the fork's setup leaves, and names every unsafe change", () => {
  const { read, expect } = good();
  assert.deepEqual(SN.checkStarknetMember(read, expect), []);
  const bad = (patch, re, e = expect) => {
    const p = SN.checkStarknetMember({ ...read, ...patch }, e);
    assert.ok(p.some((x) => re.test(x)), `${JSON.stringify(patch, (_, v) => (typeof v === "bigint" ? String(v) : v))} -> ${p.join(" | ")}`);
  };
  bad({ classHash: "0x1234" }, /synthetic class/);
  bad({ owner: "0xabc" }, /owner/);
  bad({ owner: null }, /owner could not be read/);
  bad({ ism: "0x00f03447966e8d9b740e0b1a36761df5913ef8320057885b45082e15ab6820e5" }, /security module/);
  bad({ hook: "0x0" }, /hook/);
  bad({ mailbox: "0x1" }, /mailbox/);
  bad({ decimals: 6 }, /decimals/);
  bad({ symbol: "FCAT2" }, /name or symbol/);
  bad({ domains: [56, 8453, 1] }, /other chains/);
  bad({ domains: [8453] }, /other chains/);
  bad({ routers: { 56: "0xaa", 8453: "0xcc" } }, /Chain 8453: not the route's router/);
  bad({ gas: { 56: 120_000n, 8453: 1n } }, /delivery gas/);
  bad({ totalSupply: 1n }, /More copies/);
  bad({ totalSupply: null }, /supply could not be verified/);
  bad({}, /supply could not be verified/, { ...expect, maxSupply: null });
  assert.deepEqual(SN.checkStarknetMember({ ...read, totalSupply: 5n }, { ...expect, maxSupply: 5n }), []);
  assert.deepEqual(SN.checkStarknetMember(null, expect), ["Not deployed on Starknet yet."]);
});

test("an Arc-home copy needs UniPad's ISM: the default one refuses Arc, and no other ISM passes", () => {
  const { read, expect } = good();
  const arc = { ...expect, home: 5042, routers: { 5042: "0x00000000000000000000000000000000000000bb" } };
  const r = { ...read, domains: [5042], routers: { 5042: "0xbb" }, gas: { 5042: 250_000n } };
  const OWN = "0x00e643f844fff55bb23ff3ddcf5843b9afaba151943ad52e70d682b5a1bab2fc";
  assert.ok(SN.checkStarknetMember(r, arc).some((x) => /refuses messages from Arc/.test(x)), "the default ISM in an Arc route");
  const was = W.ism;
  try {
    W.ism = OWN;
    assert.deepEqual(SN.checkStarknetMember({ ...r, ism: OWN }, arc), []);
    assert.ok(SN.checkStarknetMember(r, arc).some((x) => /refuses messages from Arc/.test(x)), "still the default ISM");
    assert.ok(SN.checkStarknetMember({ ...r, ism: "0x1234" }, arc).some((x) => /own security module/.test(x)));
    // a Base route may keep the default ISM or use UniPad's
    assert.deepEqual(SN.checkStarknetMember(read, expect), []);
    assert.deepEqual(SN.checkStarknetMember({ ...read, ism: OWN }, expect), []);
  } finally { W.ism = was; }
});

test("Starknet next to Robinhood is refused; Arc (UniPad's ISM, delivered 2026-11-03) and the other hub chains are allowed", () => {
  assert.equal(C.specProblem({ home: 5042, evm: [5042, 8453], ext: [W.domain] }, served), null);
  assert.equal(C.specProblem({ home: 5042, evm: [5042], ext: [W.domain] }, served), null);
  assert.ok(SN.starknetArcReady());
  assert.match(C.specProblem({ home: 56, evm: [56, 4663], ext: [W.domain] }, served), /Robinhood/);
  for (const d of [1, 10, 56, 137, 143, 8453, 42161, 43114]) assert.equal(C.specProblem({ home: d, evm: [d], ext: [W.domain] }, served), null, `home ${d}`);
  assert.equal(SN.starknetRouteProblem("mainnet", [56, 8453]), null);
  assert.match(SN.starknetRouteProblem("mainnet", [56], [W.domain, 1399811149]), /Solana/);
});

test("testnet: Starknet Sepolia is refused (Hyperlane's relayer doesn't deliver into it), and its ISM refuses Solana devnet", () => {
  assert.match(SN.starknetRouteProblem("testnet", [84532, 421614]), /relayer/);
  const T = SN.STARKNET_WARP.testnet.domain;
  assert.match(C.specProblem({ home: 84532, evm: [84532], ext: [T, 1399811151] }, [84532, 421614, 11155420]), /Solana devnet/);
  assert.equal(C.specProblem({ home: 84532, evm: [84532, 421614], ext: [T] }, [84532, 421614, 11155420]), null);
});

test("moving out: approve the STRK fee to the copy, then transfer_remote(dest, recipient, amount, fee, None, None)", () => {
  const calls = SN.moveOutCalls("mainnet", FORK_COPY_NONCE7, 8453, C.toBytes32(ID.deployer), 5n * 10n ** 18n, 10_178_000_000_000_000_000n);
  assert.equal(calls[0].contract_address, W.feeToken);
  assert.equal(calls[0].entry_point, "approve");
  assert.equal(BigInt(calls[0].calldata[0]), BigInt(FORK_COPY_NONCE7));
  assert.equal(calls[1].entry_point, "transfer_remote");
  // recipient u256 = (low 128 bits, high 128 bits) of the EVM address
  assert.deepEqual(calls[1].calldata, ["0x2105", "0x22222222222222222222222222222222", "0x22222222", "0x4563918244f40000", "0x0", "0x8d3f85131bed0000", "0x0", "0x1", "0x1"]);
  assert.throws(() => SN.moveOutCalls("mainnet", FORK_COPY_NONCE7, 8453, C.toBytes32(ID.deployer), 0n, 1n));
});

test("names and symbols with a multi-byte character across a 31-byte word decode exactly (checker sees home's name)", async () => {
  const E = await import("../lib/starknet/encode.ts");
  for (const name of ["Pepe the Frog Community Token 🐸", "日本語のトークン名前はとても長いです", "x".repeat(30) + "é" + "y".repeat(40), "FCAT", ""]) {
    assert.equal(E.decodeString(E.byteArray(name)), name);
  }
  const { read, expect } = good();
  const name = "Pepe the Frog Community Token 🐸";
  assert.deepEqual(SN.checkStarknetMember({ ...read, name: E.decodeString(E.byteArray(name)) }, { ...expect, name }), []);
});

test("rollout: a Starknet member runs FIRST, its plan survives storage, junk in it is refused", () => {
  const plan = SN.planCopy("mainnet", ID, FORK_ACCOUNT, 7);
  const spec = C.buildSpec({ home: 8453, token: ID.homeToken, name: ID.name, symbol: ID.symbol, decimals: 18, deployer: ID.deployer }, ID.evm,
    [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], served);
  const r = { ...R.newRollout(spec, "mainnet", 1, { 56: 500, [W.domain]: 300 }), starknet: { account: plan.account, nonce: 7 } };
  assert.deepEqual(r.steps.map((s) => s.domain), [W.domain, 8453, 56]);
  assert.deepEqual(R.nextAction(r), { domain: W.domain, kind: "route" });
  assert.equal(r.steps[0].pool.usd, 300);
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  R.saveRollout(r, store);
  const back = R.loadRollout("mainnet", 8453, ID.homeToken, store);
  assert.deepEqual(back.starknet, { account: plan.account, nonce: 7 });
  // setStep / setPool keep the plan
  assert.deepEqual(R.setPool(R.setStep(back, W.domain, { state: "live" }), W.domain, { state: "moved" }).starknet, back.starknet);
  for (const junk of [{ account: 5, nonce: 0 }, { account: "0xzz", nonce: 0 }, { account: plan.account, nonce: -1 }, { account: plan.account, nonce: 1.5 }, null]) {
    R.saveRollout({ ...r, starknet: junk }, store);
    assert.equal(R.loadRollout("mainnet", 8453, ID.homeToken, store), null, JSON.stringify(junk));
  }
});

test("pending choice: `keep` looks without taking (the page waits for the Starknet wallet), then it is taken once", () => {
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  R.savePending({ net: "mainnet", home: 8453, evm: [56, W.domain], poolUsd: {}, name: "A", symbol: "A", at: 1000 }, store);
  const m = { home: 8453, name: "A", symbol: "A" };
  assert.ok(R.takePending(m, store, 2000, true));
  assert.ok(R.takePending(m, store, 2000, true));
  assert.ok(R.takePending(m, store, 2000));
  assert.equal(R.takePending(m, store, 2000), null);
});

test("plan check: Starknet next to Robinhood is left out (picker and token page run the same check), the rest survives", () => {
  assert.match(SN.starknetPlanProblem("mainnet", 8453, [8453, 4663], [], served), /Robinhood/);
  assert.equal(SN.starknetPlanProblem("mainnet", 5042, [5042], [], served), null);
  assert.match(SN.starknetPlanProblem("mainnet", 8453, [8453], [1399811149], served), /Solana/);
  assert.match(SN.starknetPlanProblem("testnet", 84532, [84532, 421614], [], [84532, 421614, 11155420]), /relayer/);
  assert.equal(SN.starknetPlanProblem("mainnet", 8453, [8453, 56], [], served), null);
});

test("no Starknet pool is ever planned, so no EVM pool waits on one", () => {
  assert.deepEqual(SN.dropStarknetPools({ 56: 500, [W.domain]: 300, [SN.STARKNET_WARP.testnet.domain]: 1 }), { 56: 500 });
  const plan = SN.planCopy("mainnet", ID, FORK_ACCOUNT, 7);
  const spec = C.buildSpec({ home: 8453, token: ID.homeToken, name: ID.name, symbol: ID.symbol, decimals: 18, deployer: ID.deployer }, ID.evm,
    [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], served);
  let r = R.newRollout(spec, "mainnet", 0, SN.dropStarknetPools({ 56: 500, [W.domain]: 300 }));
  for (const d of [W.domain, 8453, 56]) r = R.setStep(r, d, { state: "live" });
  assert.deepEqual(R.nextAction(r), { domain: 56, kind: "move" });
});

test("a pending plan waiting on the Starknet wallet is kept fresh past the hour", () => {
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const m = { home: 8453, name: "A", symbol: "A" };
  R.savePending({ net: "mainnet", home: 8453, evm: [56, W.domain], poolUsd: {}, name: "A", symbol: "A", at: 0 }, store);
  for (let t = 0; t <= 61 * 60_000; t += 5 * 60_000) assert.ok(R.keepPendingFresh(m, store, t));
  assert.ok(R.takePending(m, store, 61 * 60_000));
  assert.equal(R.keepPendingFresh(m, store, 61 * 60_000), false);
});

test("Starknet is off for creators unless NEXT_PUBLIC_MULTICHAIN_STARKNET=1 (trading on Starknet isn't live yet)", () => {
  assert.equal(SN.STARKNET_ENABLED, process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET === "1");
  assert.match(SN.STARKNET_OFF_REASON, /trading on Starknet/);
});

test("the token page shows a Starknet market only with NEXT_PUBLIC_MULTICHAIN_STARKNET=1, as a 'starknet' entry", async () => {
  const OP = await import("../lib/multichain/oraclePools.ts");
  const home = 5042002, token = "0x41617d2ae099941eb23f642b40c0e146f138f19a";
  const prev = process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET;
  try {
    process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET = "";
    assert.ok(!OP.oraclePoolsFor(home, token).some((p) => p.chainId === C.STARKNET_SEPOLIA_DOMAIN || p.chainId === C.STARKNET_DOMAIN));
    process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET = "1";
    const sn = OP.oraclePoolsFor(home, token).find((p) => p.chainId === C.STARKNET_SEPOLIA_DOMAIN);
    assert.equal(sn?.kind, "starknet");
    assert.equal(sn?.native, "STRK");
    assert.equal(String(sn?.pool).toLowerCase(), "0x06d8ab2589e783f168e796b9f575a2ba596e4499a854fabcab9347332d9737ce");
  } finally {
    process.env.NEXT_PUBLIC_MULTICHAIN_STARKNET = prev;
  }
});

test("fast lane: a Hyperlane message round-trips, its id is Hyperlane's, and process calldata is Bytes + Message", async () => {
  const FR = await import("../lib/multichain/starknetRelay.ts");
  // the real Arc message the ISM fork proof uses (nonce 898, id signed by both validators)
  const m = { version: 3, nonce: 898, origin: 5042, sender: "0x00000000000000000000000056a255a080584de4433d0fe6587f4c0105715589", destination: 8453, recipient: "0x00000000000000000000000037e637891a558b5b621723cbf8fc771525f280c1",
    body: "0x0000000000000000000000008e3108b540f48758580146107d18004c0c1e84ec00000000000000000000000000000000000000000000000000000000004a7672" };
  const enc = FR.encodeMessage(m);
  assert.deepEqual(FR.decodeMessage(enc), m);
  assert.equal(enc.length, 2 + (77 + 64) * 2);
  assert.throws(() => FR.decodeMessage("0x01"), /Not a Hyperlane message/);
  // Cairo Bytes: 16-byte words, a short last word RIGHT-padded
  assert.deepEqual(FR.cairoBytes("0x0102"), ["2", "1", "0x01020000000000000000000000000000"]);
  const cd = FR.processCalldata("0x0102", m);
  assert.deepEqual(cd.slice(0, 3), ["2", "1", "0x01020000000000000000000000000000"]);
  assert.deepEqual(cd.slice(3, 6), ["3", "898", "5042"]);
  assert.deepEqual(FR.checkpointUrls(5042, 7), ["https://hyperlane-validator-signatures-arc.s3.ap-northeast-2.amazonaws.com/checkpoint_7_with_id.json", "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/arc/checkpoint_7_with_id.json"]);
  assert.deepEqual(FR.checkpointUrls(1, 7), []);
  // a checkpoint for another message never makes metadata
  const cp = { value: { checkpoint: { merkle_tree_hook_address: "0x" + "00".repeat(32), mailbox_domain: 5042, root: "0x" + "11".repeat(32), index: 898 }, message_id: "0x" + "22".repeat(32) }, serialized_signature: "0x" + "33".repeat(65) };
  await assert.rejects(FR.fastMetadata(m, [cp, cp]), /Not signed/);
});
