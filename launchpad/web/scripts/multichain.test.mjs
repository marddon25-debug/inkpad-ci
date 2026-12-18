// lib/multichain must compute exactly what UniWarpHub computes on chain. The expected addresses are the contract's own,
// logged by contracts/test/crosschain/UniWarpHubFork.t.sol on forks of Arc, BNB Chain and Base mainnet (2026-10-28)
// for a live Arc launch. A mismatch would make the app wire a chain nobody can reach.
import test from "node:test";
import assert from "node:assert/strict";

const C = await import("../lib/multichain/core.ts");
const R = await import("../lib/multichain/rollout.ts");
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");

const served = G.HUB_MAINNET_CHAINS.map((c) => c.domain);
// deployer = the fork test contract (forge's default test address), which deployed the home router there
const token = { home: 5042, token: "0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B", name: "Pad", symbol: "PAD", decimals: 18, deployer: "0x7FA9385bE102ac3EAc297483Dd6233D62b3e1496" };
const sol = { domain: C.SOLANA_DOMAIN, router: "0x52c3a247202df4f21d44724eb74e5e2d1162f812ca567ff08baa6b11c605f215", gas: 300_000n };

test("hub address is the one the fork test deployed", () => {
  assert.equal(G.HUB_MAINNET, "0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B");
});

test("salt + router addresses match the contract's on every EVM member", () => {
  const spec = C.buildSpec(token, [8453, 5042, 56], [sol], served);
  assert.deepEqual(spec.evm, [56, 5042, 8453], "sorted like the contract wants");
  assert.equal(C.specSalt(spec), "0xa9a2bc40ad462597e164c1a37316469ab88261c79f5cc7d0e37aa6dc0118375a");
  const r = C.hubRouterAddresses(spec, G.HUB_MAINNET_CHAINS, G.HUB_MAINNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  assert.equal(r[5042], "0xA8827cFC4c183095a7C577dD4082dBd831Fd715a");
  assert.equal(r[56], "0xA2558EB14B5e51118F58407B0108C2b22468B907");
  assert.equal(r[8453], "0xA85DE1dadc49bA3e382cA8b94330d6C20B6ED1ce");
});

test("the route is its spec: another chain set, home, gas or name is another address", () => {
  const base = C.buildSpec(token, [56, 5042, 8453], [sol], served);
  const addr = (s) => C.hubRouterAddresses(s, G.HUB_MAINNET_CHAINS, G.HUB_MAINNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE)[56];
  const a = addr(base);
  assert.notEqual(addr(C.buildSpec(token, [56, 5042], [sol], served)), a);
  assert.notEqual(addr(C.buildSpec(token, [56, 5042, 8453], [], served)), a);
  assert.notEqual(addr(C.buildSpec(token, [56, 5042, 8453], [{ ...sol, gas: 300_001n }], served)), a);
  assert.notEqual(addr(C.buildSpec({ ...token, symbol: "X" }, [56, 5042, 8453], [sol], served)), a);
  // the deployer is in the salt: a squatter naming itself gets another route, never the creator's
  assert.notEqual(addr(C.buildSpec({ ...token, deployer: "0x000000000000000000000000000000000000bEEF" }, [56, 5042, 8453], [sol], served)), a);
});

test("spec rules mirror the contract and the lanes that exist", () => {
  assert.match(C.specProblem({ home: 5042, evm: [5042], ext: [] }, served), /two chains/);
  assert.match(C.specProblem({ home: 1, evm: [56, 5042], ext: [] }, served), /home chain/);
  assert.match(C.specProblem({ home: 5042, evm: [5042, 999], ext: [] }, served), /no UniPad hub/);
  assert.match(C.specProblem({ home: 5042, evm: [5042], ext: [56] }, served), /EVM member/);
  // Starknet's default ISM refuses Robinhood (Arc goes through UniPad's ISM since 2026-11-03)
  assert.equal(C.specProblem({ home: 56, evm: [56, 5042], ext: [C.STARKNET_DOMAIN] }, served), null);
  assert.match(C.specProblem({ home: 56, evm: [56, 4663], ext: [C.STARKNET_DOMAIN] }, served), /Starknet/);
  assert.equal(C.specProblem({ home: 56, evm: [56, 8453], ext: [C.STARKNET_DOMAIN] }, served), null);
  assert.equal(C.specProblem({ home: 5042, evm: [56, 4663, 5042], ext: [] }, served), null);
  assert.throws(() => C.buildSpec(token, [5042, 56], [{ ...sol, gas: 1n }], served), /gas/);
});

test("weakest link is the lowest threshold in the route", () => {
  assert.deepEqual(C.weakestLink({ evm: [56, 8453], ext: [] }), { domain: 8453, m: 3, n: 5 });
  assert.equal(C.weakestLink({ evm: [56, 5042, 8453], ext: [] }).domain, 5042);
  assert.equal(C.weakestLink({ evm: [56, 77777], ext: [] }).m, 0, "an unknown chain counts as the weakest");
});

test("setup cost: measured gas x price, home costs more, Arc stays under its 2^24 cap", () => {
  const home = C.memberCost(5042, true, 4, 20_000_000_000n, 1);
  const remote = C.memberCost(56, false, 4, 1_000_000_000n, 600);
  assert.ok(home.gas > remote.gas);
  assert.equal(home.nativeWei, home.gas * 20_000_000_000n);
  assert.ok(Math.abs(home.usd - Number(home.nativeWei) / 1e18) < 1e-9);
  assert.equal(C.memberCost(56, false, 4, null, 600).usd, null, "no gas price = no USD, never a guess");
  assert.ok(C.deployGas(true, 16) < C.ARC_TX_GAS_CAP);
});

function mem() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test("rollout: home first, chain state wins, resume never double-sends", () => {
  const spec = C.buildSpec(token, [56, 5042, 8453], [], served);
  let r = R.newRollout(spec, "mainnet", 1);
  assert.deepEqual(r.steps.map((s) => s.domain), [5042, 56, 8453]);
  assert.equal(R.nextStep(r).domain, 5042, "home is always first");
  assert.equal(r.token, token.token.toLowerCase());
  r = R.setStep(r, 56, { state: "sending", tx: "0xabc" });
  assert.equal(R.nextStep(r).domain, 5042, "a remote cannot jump the home lock");
  r = R.reconcile(r, { 5042: true, 56: true, 8453: false });
  assert.equal(r.steps[1].state, "live", "landed while the page was closed");
  assert.equal(R.status(r), "partial");
  assert.equal(R.nextStep(r).domain, 8453);
  r = R.setStep(r, 8453, { state: "failed", error: "user rejected" });
  assert.match(R.stepLabel(r.steps[2], false), /Failed: user rejected .*nothing moved/);
  r = R.reconcile(r, { 8453: true });
  assert.equal(R.status(r), "done");
  assert.equal(R.nextStep(r), null);
  // a saved "live" the chain does not show goes back to planned
  assert.equal(R.reconcile(r, { 8453: false }).steps[2].state, "planned");
  // unread chain keeps the saved state
  assert.equal(R.reconcile(r, { 8453: null }).steps[2].state, "live");
});

test("rollout storage round-trips the spec (bigint gas) and survives junk", () => {
  const store = mem();
  const spec = C.buildSpec(token, [56, 5042], [sol], served);
  const r = R.newRollout(spec, "mainnet", 1);
  R.saveRollout(r, store);
  const back = R.loadRollout("mainnet", 5042, token.token, store);
  assert.deepEqual(R.specFromJson(back.spec), spec);
  assert.equal(C.specSalt(R.specFromJson(back.spec)), C.specSalt(spec));
  store.setItem("unipad:multichain:rollout:v1", "{not json");
  assert.equal(R.loadRollout("mainnet", 5042, token.token, store), null);
  R.saveRollout(r, store); // overwrites the junk
  assert.ok(R.loadRollout("mainnet", 5042, token.token, store));
});

test("generated chain lists are ascending and every mainnet member has validators on record", () => {
  for (const list of [G.HUB_MAINNET_CHAINS, G.HUB_TESTNET_CHAINS]) {
    for (let i = 1; i < list.length; i++) assert.ok(list[i].domain > list[i - 1].domain);
  }
  for (const c of G.HUB_MAINNET_CHAINS) assert.ok(C.ORIGIN_VALIDATORS[c.domain], c.name);
});

// ── review 2026-10-29 regressions (each failed before its fix) ──

test("canonical: fake home, squatter ext router and creator-by-spec (review F2, F3)", () => {
  const creator = token.deployer;
  const mk = (over, ext = []) => ({ spec: { ...C.buildSpec(token, [56, 5042], ext, served), ...over } });
  const real = mk({});
  const fakeHome = mk({ home: 56, name: "SCAM" });
  const squatExt = mk({ deployer: "0x000000000000000000000000000000000000bEEF" }, [sol]);
  const squatPlain = mk({ deployer: "0x000000000000000000000000000000000000bEEF" });
  // a spec claiming another home is never shown for this token
  assert.equal(C.pickCanonical([fakeHome], 5042, token.token, creator).route, null);
  // a stranger's route with a supplied (non-EVM) router is never canonical
  assert.equal(C.pickCanonical([squatExt], 5042, token.token, null).route, null);
  // a stranger's all-EVM route is safe to show, but the creator's wins whatever the order
  assert.equal(C.pickCanonical([squatPlain], 5042, token.token, null).route, squatPlain);
  const pick = C.pickCanonical([squatExt, squatPlain, real], 5042, token.token, creator.toUpperCase().replace("0X", "0x"));
  assert.equal(pick.route, real);
  assert.equal(pick.byCreator, true);
  // the platform owner's route (e.g. $UNIPAD's Starknet copy, an /owner step) is trusted like the creator's; the creator's wins
  const owners = mk({ deployer: C.PLATFORM_OWNER }, [sol]);
  assert.deepEqual(C.pickCanonical([squatPlain, owners], 5042, token.token, "0x000000000000000000000000000000000000dEaD"), { route: owners, byCreator: true });
  assert.equal(C.pickCanonical([owners, real], 5042, token.token, creator).route, real);
});

test("buildSpec refuses what the hub refuses (review F6, F7)", () => {
  assert.throws(() => C.buildSpec(token, [56, 5042], [sol, { ...sol, router: "0x" + "11".repeat(32) }], served), /twice/);
  assert.throws(() => C.buildSpec(token, [56, 5042], [{ ...sol, router: "0x" + "00".repeat(32) }], served), /router/);
  assert.throws(() => C.buildSpec({ ...token, token: "0x" + "ff".repeat(12) + token.token.slice(2) }, [56, 5042], [], served), /token address/);
  assert.ok(C.buildSpec({ ...token, token: "0x" + "00".repeat(12) + token.token.slice(2) }, [56, 5042], [], served), "a left-padded address is fine");
  assert.throws(() => C.buildSpec({ ...token, deployer: "0x" + "00".repeat(20) }, [56, 5042], [], served), /creator/);
});

test("storage junk never reaches the panel (review F8, F9)", () => {
  const store = mem();
  const spec = C.buildSpec(token, [56, 5042], [], served);
  store.setItem("unipad:multichain:rollout:v1", JSON.stringify({ [R.rolloutKey("mainnet", 5042, token.token)]: { v: 1, token: token.token, steps: [] } }));
  assert.equal(R.loadRollout("mainnet", 5042, token.token, store), null, "a rollout without a spec is ignored");
  store.setItem("unipad:multichain:rollout:v1", "[]");
  R.saveRollout(R.newRollout(spec, "mainnet", 1), store);
  assert.ok(R.loadRollout("mainnet", 5042, token.token, store), "an array in storage no longer swallows saves");
});

// ── one market, every chain a door (UniDoorArc) ──
const D = await import("../lib/multichain/door.ts");
const { keccak256 } = await import("viem");

test("door order encoding equals the contract's abi (cast abi-encode vector)", () => {
  const o = {
    version: 1, token: "0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B", launcher: "0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34",
    minOut: 123456789n, deadline: 1793300000n, outDomain: 56, outRecipient: D.b32("0xb0b"), homeRouter: "0x00000000000000000000000000000000000000aa",
    arcFallback: "0x0000000000000000000000000000000000000b0b", refundDomain: 6, refundRecipient: D.b32("0xb0b"), relayerFee: 30000n,
  };
  const enc = D.encodeOrder(o);
  assert.equal(keccak256(enc), "0xf517de31270ee13c40ab43ee4e7370eada2a9b507d238adf11614be9cdd75936");
  assert.equal(D.decodeOrder(enc).minOut, 123456789n);
});

test("door price guard: fee and move taken off, no price = no order", () => {
  // review F3: the Hyperlane gas the door holds back for a delivery off Arc comes off the spend before pricing
  assert.equal(D.doorGasUsdc(266_877_809_609_478_069n), 293_566n);
  assert.equal(D.doorSpend(2_000_000n, 0, 30_000n, 293_566n), 2_000_000n - 30_000n - 293_566n);
  // 100 USDC at $0.001 a token, 2% buy fee, 3% move: 100,000 tokens x 0.95
  assert.equal(D.doorMinOut(100_000_000n, 0.001, 200, 300, 18), 95_000n * 10n ** 18n);
  assert.equal(D.doorMinOut(100_000_000n, 0, 200, 300), null);
  assert.equal(D.doorMinOut(100_000_000n, 0.001, 9_000, 1_000), null);
  // 1.3 bps fast fee + 0.03 relayer
  assert.equal(D.doorSpend(100_000_000n, 1.3, 30_000n), 100_000_000n - 13_000n - 30_000n);
  assert.equal(D.doorSpend(10_000n, 1, 30_000n), 0n);
});

test("relayer checks: only messages for the door, with an order paying the fee", () => {
  const door = "0x36e1932D014f96028dE4fBB5Bb437D9C22cC3AB4";
  const order = { version: 1, token: token.token, launcher: token.token, minOut: 1n, deadline: 1n, outDomain: 5042, outRecipient: D.b32("0xb0b"), homeRouter: token.token, arcFallback: token.token, refundDomain: 6, refundRecipient: D.b32("0xb0b"), relayerFee: D.DEFAULT_RELAYER_FEE };
  const msg = (caller, recipient, hook) => "0x" + "00000001" + "00000006" + "0000001a" + "11".repeat(32) + "22".repeat(32) + "22".repeat(32)
    + D.b32(caller).slice(2) + "000007d0" + "000007d0"
    + "00000001" + "33".repeat(32) + D.b32(recipient).slice(2) + (5_000_000n).toString(16).padStart(64, "0") + "44".repeat(32) + "0".repeat(64 * 3) + hook.slice(2);
  assert.equal(D.relayProblem(msg(door, door, D.encodeOrder(order)), door, D.DEFAULT_RELAYER_FEE), null);
  assert.match(D.relayProblem(msg("0xb0b", door, D.encodeOrder(order)), door, 1n), /addressed/);
  assert.equal(D.relayProblem(msg("0x0", door, D.encodeOrder(order)), door, 1n), null, "no caller named: the door fills it (review F2)");
  assert.match(D.relayProblem(msg(door, "0xb0b", D.encodeOrder(order)), door, 1n), /mint/);
  assert.match(D.relayProblem(msg(door, door, D.encodeOrder({ ...order, relayerFee: 0n })), door, 1n), /fee/);
  assert.match(D.relayProblem(msg(door, door, "0xdeadbeef"), door, 1n), /unreadable/);
});

test("HyperEVM member (UniWarpMember): the member contract and the router it names, as the contract computes them on a HyperEVM fork", async () => {
  const M = await import("../lib/generated/uniWarpMember.ts");
  const hy = M.MEMBER_CHAINS.find((c) => c.domain === C.HYPEREVM_DOMAIN);
  // contracts/test/crosschain/UniWarpMemberFork.t.sol test_memberAddressVector (HyperEVM mainnet fork, 2026-11-03)
  assert.equal(hy.member, "0xC627B68DbC5a9E0351e52065BA24643BaB394E7c");
  const spec = {
    home: 5042, homeToken: C.toBytes32("0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B"), deployer: "0x0000000000000000000000000000000000001234",
    name: "Vector", symbol: "VEC", decimals: 18, evm: [5042, 8453],
    ext: [{ domain: C.HYPEREVM_DOMAIN, router: `0x${"0".repeat(64)}`, gas: 120_000n }, sol],
  };
  const r = C.memberRouterAddress(spec, C.HYPEREVM_DOMAIN, hy.member, hy.mailbox, H.HYP_SYNTHETIC_CODE);
  assert.equal(r, "0x5C89D25aFB206b195DEeFc37c5fEE52B88ceBaf2");
  // the salt ignores the router the spec names: naming it doesn't move it
  spec.ext[0].router = C.toBytes32(r);
  assert.equal(C.memberRouterAddress(spec, C.HYPEREVM_DOMAIN, hy.member, hy.mailbox, H.HYP_SYNTHETIC_CODE), r);
  // and the spec with HyperEVM as an external member is one the hub accepts (999 is not a hub chain)
  assert.equal(C.specProblem({ home: 5042, evm: [5042, 8453], ext: [C.HYPEREVM_DOMAIN, C.SOLANA_DOMAIN] }, served), null);
  assert.ok(!served.includes(C.HYPEREVM_DOMAIN));
});

test("a route takes at most one member-deployed chain (UniWarpMember salts cover the other ext routers: two would be circular)", () => {
  assert.equal(C.specProblem({ home: 5042, evm: [5042], ext: [C.HYPEREVM_DOMAIN] }, served), null);
  const twice = C.specProblem({ home: 5042, evm: [5042], ext: [C.HYPEREVM_DOMAIN, C.HYPEREVM_DOMAIN] }, served);
  assert.match(twice, /At most one/);
});
