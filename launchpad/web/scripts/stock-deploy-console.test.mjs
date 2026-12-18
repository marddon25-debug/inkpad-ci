// STARKPad stock route B, owner's web deploy console (/owner/stocks-deploy): the pure step machine and calldata
// parity with the CLI. No network, no wallet. The fixture is the 2026-12-11 fork rehearsal's REAL outputs
// (sn-deploy-plan.mjs TOMLs, routeb-go.mjs `routes` text, forge broadcast inputs, forge `check` labels).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { keccak256, getAddress, concat, getContractAddress } from "viem";
import { buildSnPlan, snTomlName, snTomlFile, walletCalls, collisionCheck } from "../lib/stockDeploy/snPlan.mjs";
import { capacityFromAmountOut, capacityLabel, routeCommand, setKeeperData, KEEPER_FLOAT_WEI, CHAIN_ID, DAY1_USD, USDG_CAPACITY, STOCK_CAP_CEILING } from "../lib/stockDeploy/rhRoute.mjs";
import { stepList, STEP_IDS, validateInputs, canSign, verifyArtifacts, buildTx, deriveState, mayBroadcast, sanitizeRecord, requiredSigner, SN_MAINNET, CREATE2_DEPLOYER, routeSalt, routeAddress, snHeadFact, snItemFact, snBatchIds, chunkIds, buildSnBatch, planAccountFact, provenPlanDeployer } from "../lib/stockDeploy/machine.mjs";
import { routeCheck } from "../lib/stockDeploy/routeCheck.mjs";
import { snVerify, snVerifyLine } from "../lib/stockDeploy/snVerify.mjs";

const FX = JSON.parse(readFileSync(new URL("./fixtures/stock-deploy-rehearsal.json", import.meta.url), "utf8"));
const ART = JSON.parse(readFileSync(new URL("../lib/generated/stockDeployArtifacts.json", import.meta.url), "utf8"));
const R = FX.plan.route;
const SN_OWNER = FX.plan.deployer;
const INPUTS = { ...FX.roles, snOwner: SN_OWNER };
const PLAN = buildSnPlan({ deployer: SN_OWNER, route: R, collateralCode: ART.collateral.code });
const item = (t) => PLAN.items.find((x) => x.ticker === t);
const GUARD = getAddress(FX.tx.routeUSDG[1].to);
const RELAY = getAddress(FX.relay);
const CAPS = { USDG: 1_000_000_000n, SPY: 1_413_500_000_000_000_000n };
const F = { route: getAddress(R), guard: GUARD, plan: PLAN, caps: CAPS, routers: { USDG: item("USDG").router, SPY: item("SPY").router }, relay: RELAY };
const CTX_OWNER = { evmAccount: FX.roles.owner, evmChainId: CHAIN_ID, walletNodeOk: true, snAccount: SN_OWNER, snChainId: SN_MAINNET };

// ───────────────────────── calldata parity with the CLI ─────────────────────────

test("parity: the 19 Starknet multicalls are byte-identical to sn-deploy-plan.mjs's sn-*.toml (fixture plan)", () => {
  assert.equal(PLAN.items.length, 19);
  assert.equal(PLAN.snRhIsm, FX.plan.snRhIsm);
  assert.equal(PLAN.zeroFeeHook, FX.plan.zeroFeeHook);
  PLAN.items.forEach((it, k) => {
    const name = snTomlName(it, k);
    assert.equal(snTomlFile(it, `<OUT>/${name}`), FX.tomls[name], name);
    assert.equal(it.address, FX.plan.items[k].address);
    assert.deepEqual(it.calls, FX.plan.items[k].calls);
    // the page signs the same calls in the wallet's shape
    const tx = buildTx(`sn-${String(k).padStart(2, "0")}`, INPUTS, F, ART);
    assert.deepEqual(tx.calls, walletCalls(it));
    assert.deepEqual(tx.calls.map((c) => [c.contract_address, c.entry_point, c.calldata]), FX.plan.items[k].calls.map((c) => [c.to, c.fn, c.calldata]));
    assert.equal(tx.expect, FX.plan.items[k].address);
  });
  assert.equal(Object.keys(FX.tomls).length, 19);
});

test("parity: the USDG and SPY addRoute lines equal routeb-go.mjs `routes --usd 1000` (rh-wave1.sh) on the fixture plan", () => {
  const usdg = capacityFromAmountOut("USDG", null, 1000);
  const spy = capacityFromAmountOut("SPY", "141350000000000000", 1000); // Kyber amountOut for $100 that gives 1.4135 shares
  assert.equal(usdg, CAPS.USDG);
  assert.equal(spy, CAPS.SPY);
  const body = FX.routesText.split("\n").slice(1).join("\n");
  const mine = `\n${capacityLabel("USDG", usdg, 1000)}\n${routeCommand(FX.plan.route, item("USDG"), usdg)}\n\n${capacityLabel("SPY", spy, 1000)}\n${routeCommand(FX.plan.route, item("SPY"), spy)}\n`;
  assert.equal(mine, body);
  assert.equal(capacityFromAmountOut("SPY", "1" + "0".repeat(30), 1000), 10_000n * 10n ** 18n, "never above the 10,000-share ceiling");
  assert.throws(() => capacityFromAmountOut("SPY", null, 1000), /no Kyber price/);
});

test("parity: every Robinhood transaction equals the forge broadcast of the rehearsal, byte for byte", () => {
  const d = buildTx("deploy", INPUTS, F, ART);
  // 2026-12-13: wallets refuse a 59.5 KB top-level creation, so the route goes through the CREATE2 deployer (a plain call)
  assert.equal(d.to, CREATE2_DEPLOYER);
  assert.equal(keccak256(d.initcode), FX.tx.deploy[0].inputKeccak, "the creation code is the rehearsal's, byte for byte");
  assert.equal((d.initcode.length - 2) / 2, 59_508, "initcode with arguments, over EIP-3860's 49,152 (the real node accepted it)");
  assert.equal(d.salt, routeSalt(INPUTS.owner));
  assert.equal(d.data, concat([d.salt, d.initcode]), "deployer calldata = salt ++ initcode");
  assert.equal(d.expect, getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: d.salt, bytecode: d.initcode }));
  assert.equal(d.expect, routeAddress(INPUTS, ART), "the page's route lookup = where the deploy lands");
  assert.notEqual(routeSalt(INPUTS.owner), routeSalt(INPUTS.guardian), "one salt per owner");
  assert.equal(getAddress(d.from), getAddress(FX.tx.deploy[0].from));
  for (const t of ["USDG", "SPY"]) {
    const fx = FX.tx[`route${t}`];
    const a = buildTx(`route-${t}`, INPUTS, F, ART), b = buildTx(`share-${t}`, INPUTS, F, ART);
    assert.equal(keccak256(a.data), fx[0].inputKeccak, `deployRoute ${t}`);
    assert.equal(a.to.toLowerCase(), fx[0].to);
    assert.equal(b.data, fx[1].input, `setSaleShare ${t}`);
    assert.equal(b.to, GUARD);
  }
  const k = buildTx("wire-keeper", INPUTS, F, ART), v = buildTx("wire-kyber", INPUTS, F, ART);
  assert.equal(k.data, FX.tx.wire[0].input);
  assert.equal(v.data, FX.tx.wire[1].input);
  const fund = buildTx("fund-keeper", INPUTS, F, ART);
  assert.equal(fund.value, KEEPER_FLOAT_WEI);
  assert.equal(fund.value, 10n ** 16n);
  assert.equal(fund.to, getAddress(FX.fundKeeper.to));
  assert.equal(fund.data, "0x");
  const rd = buildTx("relay-deploy", INPUTS, F, ART), ro = buildTx("relay-operator", INPUTS, F, ART);
  assert.equal(keccak256(rd.data), FX.tx.relay[0].inputKeccak, "relay creation");
  assert.equal(getAddress(rd.from), getAddress(FX.tx.relay[0].from), "signed by the relay owner, not the route owner");
  assert.equal(ro.data, FX.tx.relay[1].input);
  assert.equal(ro.to, RELAY);
  const rk = buildTx("relay-keeper", INPUTS, F, ART);
  assert.equal(rk.data, setKeeperData(RELAY, true));
  assert.equal(rk.data, `${FX.tx.wire[0].input.slice(0, 10)}${RELAY.slice(2).toLowerCase().padStart(64, "0")}${"1".padStart(64, "0")}`, "forge's setKeeper(address,bool) selector, the relay as keeper");
});

test("parity: the forge `check` port prints forge's labels, in forge's order, on a healthy rehearsal deployment", async () => {
  const keeper = FX.roles.keeper, Z = "0x0000000000000000000000000000000000000000";
  const routers = { [item("USDG").token.toLowerCase()]: item("USDG").router, [item("SPY").token.toLowerCase()]: item("SPY").router };
  const impls = { buy: "0x00000000000000000000000000000000000000b1", sell: "0x00000000000000000000000000000000000000b2", home: "0x00000000000000000000000000000000000000b3" };
  const r = {
    mailbox: async () => "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7", usdg: async () => "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", collateralCodeHash: async () => ART.collateral.keccak,
    maxFeeBps: async () => 100, maxKeeperFee: async () => 1_000_000n, feeBps: async () => 50, feeRecipient: async () => FX.roles.feeRecipient,
    keeper: async (a) => [keeper, RELAY].some((x) => x.toLowerCase() === a.toLowerCase()), rescueDelay: async () => 7200n, rescueDelayEvm: async () => 43200n, exitGrace: async () => 86400n,
    lsDepository: async () => "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f", maxLsDeposit: async () => 1_000_000_000n, surplusMin: async () => 500_000n, gasToStarknet: async () => 64_000n,
    laneOn: async (id) => id === 0, laneBuyImpl: async () => Z, venue: async (id) => (id === 1 ? { router: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", approveTarget: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", kind: 1, enabled: true } : { router: Z, approveTarget: Z, kind: 0, enabled: false }),
    owner: async () => FX.roles.owner, guardian: async () => FX.roles.guardian, pendingOwner: async () => Z, keepers: async () => [keeper, RELAY],
    buyImpl: async () => impls.buy, sellImpl: async () => impls.sell, homeImpl: async () => impls.home, ism: async () => GUARD,
    routeOf: async (t) => routers[t.toLowerCase()] ?? Z, routeCount: async () => 2n, isRouter: async () => true,
    gFactory: async () => R, gMailbox: async () => "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7", gMaxPause: async () => 259200n, gLoosenDelay: async () => 172800n, gModuleType: async () => 1,
    gPaused: async () => false, gPausedUntil: async () => 0n, gLastExpect: async () => 1n, gReserveOpen: async () => false, gExpectFloor: async () => 0n, gPendingOwner: async () => Z,
    gOwner: async () => FX.roles.owner, gGuardian: async () => FX.roles.guardian, gPauser: async () => FX.roles.pauser,
    gCapacityOf: async (x) => (x === item("USDG").router ? CAPS.USDG : CAPS.SPY), gWindow: async () => 3600n, gSaleShareBps: async () => 8000, gLoosenAt: async () => 0n, gRegistered: async () => true,
    hasCode: async (a) => a.toLowerCase() === RELAY.toLowerCase() || a.toLowerCase() === "0xe226e4825cb215abafad98fdd400583eab6a594f",
    lsPaused: async () => false, lsSolvers: async () => ["0x2Fc617E933a52713247CE25730f6695920B3befe"], implFactory: async () => R, codeIs: async () => true,
    relayRoute: async () => R, relayOwner: async () => FX.roles.relayOwner, relayPendingOwner: async () => Z, relayOperator: async (_k, who) => who.toLowerCase() === keeper.toLowerCase(),
    coll: async (router) => { const it = PLAN.items.find((x) => x.router === router); return { owner: Z, ism: GUARD, snRouter: BigInt(it.address), destinationGas: 64000n, feeRecipient: Z, wrappedToken: it.token, hook: Z }; },
  };
  const out = [];
  const green = await routeCheck(getAddress(R), r, { keepers: [keeper, RELAY], relayOperators: [keeper], expect: "USDG,SPY", plan: FX.plan, planPath: ".rehearsal-tmp/sn-plan.json" }, (e) => out.push(e));
  assert.equal(green, true, out.filter((e) => e.ok === false).map((e) => e.what).join("; "));
  assert.deepEqual(out.filter((e) => e.ok !== null).map((e) => e.what.trim()), FX.checkLabels);
  assert.equal(out.at(-1).what, "ALL GREEN");
  // a red: the relay owned by the route owner fails exactly forge's relay lines, and the verdict is NOT GREEN
  const red = [];
  assert.equal(await routeCheck(getAddress(R), { ...r, relayOwner: async () => FX.roles.owner }, { keepers: [keeper, RELAY], relayOperators: [keeper], expect: "USDG,SPY", plan: FX.plan }, (e) => red.push(e)), false);
  assert.deepEqual(red.filter((e) => e.ok === false).map((e) => e.what.trim()), ["relay for this route; owner its own key; no pending owner", "relay: owner, guardian and pauser are not operators", "relay operator (RELAY_OPERATORS): set, and not owner, guardian or pauser"]);
  // without ROUTEB_EXPECT (all 17) the rehearsal's sheet error is reproduced: 15 "expected, not deployed"
  const all = [];
  await routeCheck(getAddress(R), r, { keepers: [keeper, RELAY], relayOperators: [keeper], plan: FX.plan }, (e) => all.push(e));
  assert.equal(all.filter((e) => e.ok === false && /expected, not deployed/.test(e.what)).length, 15);
  // owner 2026-12-13: $250K/h caps pass the D6 check; 0 and anything above the ceiling are red
  const capped = async (cap) => { const o = []; const g = await routeCheck(getAddress(R), { ...r, gCapacityOf: async (x) => (x === item("USDG").router ? cap.USDG : cap.SPY) }, { keepers: [keeper, RELAY], relayOperators: [keeper], expect: "USDG,SPY", plan: FX.plan }, (e) => o.push(e)); return { g, red: o.filter((e) => e.ok === false).map((e) => e.what.trim()) }; };
  const big = { USDG: 250_000_000_000n, SPY: capacityFromAmountOut("SPY", "140640641728127696", 250_000) };
  assert.deepEqual(await capped(big), { g: true, red: [] });
  assert.deepEqual((await capped({ USDG: 0n, SPY: 0n })).red, ["rate limit (D6) USDG", "rate limit (D6) SPY"]);
  assert.deepEqual((await capped({ USDG: USDG_CAPACITY + 1n, SPY: STOCK_CAP_CEILING + 1n })).red, ["rate limit (D6) USDG", "rate limit (D6) SPY"]);
});

test("$250,000 per hour: USDG 250,000e6 and SPY at Kyber's price, in the calldata and the labels", () => {
  assert.equal(DAY1_USD, 250_000);
  const usdg = capacityFromAmountOut("USDG", null, DAY1_USD);
  assert.equal(usdg, 250_000_000_000n);
  // Kyber 2026-12-13: $100 of USDG -> 0.140640641728127696 SPY (~$711): $250,000 = 351.6016 SPY (rounded down to 1e-4)
  const spy = capacityFromAmountOut("SPY", "140640641728127696", DAY1_USD);
  assert.equal(spy, 3_516_016n * 10n ** 14n);
  assert.ok(spy <= STOCK_CAP_CEILING && usdg <= USDG_CAPACITY, "inside the web check's ceilings");
  const titles = stepList().filter((s) => s.id === "route-USDG" || s.id === "route-SPY").map((s) => s.title);
  assert.deepEqual(titles, ["Robinhood: addRoute USDG, part 1 of 2 (deployRoute, $250,000 per hour)", "Robinhood: addRoute SPY, part 1 of 2 (deployRoute, $250,000 per hour)"]);
  const FU = { ...F, caps: { USDG: usdg, SPY: spy } };
  for (const [t, cap] of [["USDG", usdg], ["SPY", spy]]) {
    const tx = buildTx(`route-${t}`, INPUTS, FU, ART);
    assert.equal(tx.decoded.args.capacity, String(cap));
    assert.equal(tx.decoded.args.window, "3600");
    assert.ok(tx.data.toLowerCase().includes(cap.toString(16).padStart(64, "0")), t);
  }
  assert.equal(capacityLabel("USDG", usdg, DAY1_USD), "# USDG: 250000 USDG per hour");
  assert.equal(capacityLabel("SPY", spy, DAY1_USD), "# SPY: 351.6016 shares per hour");
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /capacityFromAmountOut\("USDG", null, DAY1_USD\)/);
  assert.match(page, /Release cap: \$250,000 per hour/);
  assert.match(page, /raising it takes 2 days/);
  assert.doesNotMatch(page, /UNLIMITED_CAPACITY/);
});

test("sn-verify (shared with the CLI): per-item check on fake reads, CLI line format", async () => {
  const it = item("USDG");
  const ba = (s) => { const h = Buffer.from(s).toString("hex"); return ["0x0", "0x" + h, "0x" + (h.length / 2).toString(16)]; };
  const calls = { owner: ["0x0"], interchain_security_module: [PLAN.snRhIsm], get_hook: ["0x03de4fa3b415b90bd11749f6c0e5fc610a02db2ff903182c446c965975988869"], mailbox: ["0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8"],
    name: ba("S-Global Dollar"), symbol: ba("S-USDG"), decimals: ["0x6"], domains: ["0x1", "0x1237"], routers: ["0x" + (BigInt(it.router) & ((1n << 128n) - 1n)).toString(16), "0x" + (BigInt(it.router) >> 128n).toString(16)], destination_gas: ["0x3d090", "0x0"], total_supply: ["0x0", "0x0"] };
  const io = { classAt: async () => "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d", call: async (_a, fn) => calls[fn], rh: { routeIsm: async () => GUARD, routeOf: async () => "0x0000000000000000000000000000000000000000" } };
  const lines = [];
  assert.equal(await snVerify(PLAN, io, (e) => lines.push(snVerifyLine(e)), { head: false, tickers: new Set(["USDG"]) }), true);
  assert.equal(lines[0], "  ok   S-USDG class = Hyperlane synthetic");
  assert.equal(lines.at(-1), "  (no Robinhood route yet for USDG; supply 0)");
  assert.equal(await snVerify(PLAN, { ...io, call: async (a, fn) => (fn === "owner" ? ["0x1"] : calls[fn]) }, () => {}, { head: false, tickers: new Set(["USDG"]) }), false, "an owner not renounced is red");
});

// ───────────────────────── the step machine ─────────────────────────

const doneUpTo = (n, extra = {}) => Object.fromEntries(STEP_IDS.slice(1, n).map((id) => [id, { done: true, green: true }]).concat(Object.entries(extra)));

test("machine: the steps mirror the Day 1 block in order (19 Starknet multicalls, USDG then SPY, relay by its own key)", () => {
  const ids = STEP_IDS;
  assert.deepEqual(ids.slice(0, 4), ["inputs", "estimate", "deploy", "plan"]);
  assert.equal(ids.filter((x) => /^sn-\d\d$/.test(x)).length, 19);
  assert.deepEqual(ids.slice(23), ["sn-verify", "route-USDG", "share-USDG", "route-SPY", "share-SPY", "routes-verify", "wire-keeper", "wire-kyber", "fund-keeper", "relay-deploy", "relay-operator", "relay-keeper", "final-check", ...["AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "TSLA", "TSM"].flatMap((t) => [`route-${t}`, `share-${t}`]), "wave2-verify", "w3sn-SLV", "w3sn-GLD", "w3sn-ANT", "route-SLV", "share-SLV", "route-GLD", "share-GLD", "route-ANT", "share-ANT", "wave3-verify", "raise-USDG", "raise-SPY", "apply-USDG", "apply-SPY"]);
  const signers = Object.fromEntries(stepList().map((s) => [s.id, s.signer]));
  assert.equal(signers["relay-deploy"], "relayOwner");
  assert.equal(signers["relay-operator"], "relayOwner");
  assert.equal(signers["relay-keeper"], "owner");
  assert.equal(signers["sn-07"], "snOwner");
  assert.equal(stepList().filter((s) => s.signer === "owner").length, 49, "owner signatures: deploy, 2x2 addRoute, 2 wire, fund, setKeeper(relay), 15x2 wave 2, 3x2 wave 3, 2x2 raise (queue + apply)");
});

test("machine: inputs are validated (valid, non-zero, every role its own key, fee recipient not the keeper)", () => {
  assert.deepEqual(validateInputs(INPUTS), []);
  assert.match(validateInputs({ ...INPUTS, relayOwner: FX.roles.owner }).join(), /owner \(connected wallet\) and relay owner are the same/);
  assert.match(validateInputs({ ...INPUTS, keeper: FX.roles.guardian }).join(), /guardian and keeper are the same/);
  assert.match(validateInputs({ ...INPUTS, pauser: "0x0000000000000000000000000000000000000000" }).join(), /pauser: not a valid/);
  assert.match(validateInputs({ ...INPUTS, guardian: "0x1234" }).join(), /guardian: not a valid/);
  assert.match(validateInputs({ ...INPUTS, feeRecipient: FX.roles.keeper }).join(), /fee recipient is the keeper/);
  assert.match(validateInputs({ ...INPUTS, snOwner: "" }).join(), /Starknet owner account/);
  const st = deriveState({ inputs: { ...INPUTS, pauser: FX.roles.guardian }, facts: {}, record: {} });
  assert.equal(st.steps[0].status, "red");
  assert.ok(st.steps.slice(1).every((s) => s.status === "blocked"), "nothing is offered while an input is wrong");
});

test("machine: refuses the wrong chain, the wrong account and a wallet on another node; relay steps refuse the owner and vice versa", () => {
  const step = (id) => stepList().find((s) => s.id === id);
  assert.deepEqual(canSign(step("deploy"), INPUTS, CTX_OWNER), { ok: true });
  assert.match(canSign(step("deploy"), INPUTS, { ...CTX_OWNER, evmChainId: 1 }).reason, /chain 1: switch it to Robinhood Chain \(4663\)/);
  assert.match(canSign(step("deploy"), INPUTS, { ...CTX_OWNER, evmChainId: 46630 }).reason, /4663/);
  assert.match(canSign(step("deploy"), INPUTS, { ...CTX_OWNER, walletNodeOk: false }).reason, /block hashes differ/);
  assert.match(canSign(step("deploy"), INPUTS, { ...CTX_OWNER, evmAccount: FX.roles.relayOwner }).reason, /owner wallet 0x00000000000000000000000000000000000A11cE/);
  assert.match(canSign(step("relay-deploy"), INPUTS, CTX_OWNER).reason, /relay-owner wallet 0x0000000000000000000000000000000000000e1A/);
  assert.deepEqual(canSign(step("relay-deploy"), INPUTS, { ...CTX_OWNER, evmAccount: FX.roles.relayOwner }), { ok: true });
  assert.match(canSign(step("relay-keeper"), INPUTS, { ...CTX_OWNER, evmAccount: FX.roles.relayOwner }).reason, /owner wallet/);
  assert.deepEqual(canSign(step("sn-00"), INPUTS, CTX_OWNER), { ok: true });
  assert.match(canSign(step("sn-00"), INPUTS, { ...CTX_OWNER, snChainId: "0x534e5f5345504f4c4941" }).reason, /not on Starknet mainnet/);
  assert.match(canSign(step("sn-00"), INPUTS, { ...CTX_OWNER, snAccount: "0x1234" }).reason, /connect the Starknet account/);
  assert.match(canSign(step("plan"), INPUTS, CTX_OWNER).reason, /signs nothing/);
  assert.equal(requiredSigner(step("sn-03"), INPUTS), "0x" + BigInt(SN_OWNER).toString(16).padStart(64, "0"));
  assert.throws(() => buildTx("plan", INPUTS, F, ART), /signs nothing/);
});

test("machine: resumes at the right step from every state; a done step is never offered again", () => {
  for (let n = 1; n < STEP_IDS.length; n++) {
    const st = deriveState({ inputs: INPUTS, facts: doneUpTo(n), record: {} });
    assert.equal(st.current, STEP_IDS[n], `after ${STEP_IDS[n - 1]}`);
    assert.equal(st.steps[n].status, "ready");
    assert.ok(st.steps.slice(0, n).every((s) => s.status === "done"));
    assert.ok(st.steps.slice(n + 1).every((s) => s.status === "blocked"), "strict order: nothing after the current step is offered");
  }
  const all = deriveState({ inputs: INPUTS, facts: doneUpTo(STEP_IDS.length), record: {} });
  assert.equal(all.current, null);
  // chain facts win over a lost record: the route is on chain, the record is empty, deploy is done
  const lost = deriveState({ inputs: INPUTS, facts: doneUpTo(3), record: sanitizeRecord(null) });
  assert.equal(lost.steps.find((s) => s.id === "deploy").status, "done");
});

test("machine: never advances on red (done on chain but a check is red blocks everything after it)", () => {
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(5, { "sn-00": { done: true, green: false } }), record: {} });
  assert.equal(st.steps.find((s) => s.id === "sn-00").status, "red");
  assert.ok(st.steps.slice(5).every((s) => s.status === "blocked"));
  const pre = deriveState({ inputs: INPUTS, facts: doneUpTo(1, { estimate: { done: false, green: false, reason: "REFUSED by the node" } }), record: {} });
  assert.equal(pre.steps[1].status, "red");
  assert.equal(pre.steps[2].status, "blocked", "no deploy after a refused estimate");
});

test("machine: no step can be signed twice (a sent hash is waited on; a failed one may be retried; an ok one never)", () => {
  const H = "0x" + "ab".repeat(32);
  const rec = sanitizeRecord({ sent: { deploy: { hash: H, status: "sent", at: 1 } } });
  assert.match(mayBroadcast("deploy", rec).reason, /already sent/);
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(2), record: rec });
  assert.equal(st.steps[2].status, "pending");
  assert.ok(st.steps.slice(3).every((s) => s.status === "blocked"));
  assert.deepEqual(mayBroadcast("deploy", sanitizeRecord({ sent: { deploy: { hash: H, status: "failed" } } })), { ok: true });
  assert.match(mayBroadcast("deploy", sanitizeRecord({ sent: { deploy: { hash: H, status: "ok" } } })).reason, /already succeeded/);
  assert.deepEqual(mayBroadcast("wire-keeper", rec), { ok: true });
});

test("machine: the progress record keeps public facts only (no key, no seed, no unknown field)", () => {
  const r = sanitizeRecord({ route: FX.plan.route, privateKey: "0x" + "11".repeat(32), seed: "abandon abandon", mnemonic: "x", relay: "nope", routeNonce: 7,
    inputs: { guardian: FX.roles.guardian, keeper: FX.roles.keeper, keeperKey: "0x" + "33".repeat(32), pauser: "0x" + "44".repeat(32) },
    sent: { deploy: { hash: "0x" + "cd".repeat(32), status: "ok", at: 5, key: "0x" + "22".repeat(32) }, bogus: { hash: "0x1" } }, blocks: { "relay-deploy": 135636641 } });
  assert.deepEqual(r, { v: 1, sent: { deploy: { hash: "0x" + "cd".repeat(32), status: "ok", at: 5 } }, route: getAddress(FX.plan.route), relay: null, routeNonce: 7, relayNonce: null, blocks: { "relay-deploy": 135636641 }, salt: null, planRoute: null, planDeployer: null,
    inputs: { guardian: getAddress(FX.roles.guardian), keeper: getAddress(FX.roles.keeper) } });
  for (const bad of ["1111", "abandon", "3333", "4444"]) assert.ok(!JSON.stringify(r).includes(bad), `${bad} must not be stored`);
});

test("machine: refuses an artifact whose code does not hash to its printed keccak; the shipped one is the audited build", () => {
  assert.deepEqual(verifyArtifacts(ART), []);
  assert.equal(ART.route.runtime.size, 24_388);
  assert.equal(ART.collateral.keccak, "0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e");
  const bad = { ...ART, route: { ...ART.route, bytecode: ART.route.bytecode.slice(0, -2) + "00" } };
  assert.match(verifyArtifacts(bad).join(), /route creation code does not hash/);
  assert.match(verifyArtifacts({ ...ART, relay: { ...ART.relay, keccak: "0x" + "0".repeat(64) } }).join(), /relay creation code/);
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(5), record: {}, artifactsOk: false });
  assert.equal(st.steps[0].status, "red");
  assert.ok(st.steps.slice(1).every((s) => s.status === "blocked"));
});

test("plan: the browser's collision rule refuses an S- address already wired to another route; one wired to this route counts as done", async () => {
  const usdg = item("USDG");
  const r1 = await collisionCheck(PLAN, { classAt: async (a) => (a === usdg.address ? 1n : 0n), enrolled: async () => 0xdeadn });
  assert.match(r1.refuse, /S-USDG already exists .* not to this route's/);
  const r2 = await collisionCheck(PLAN, { classAt: async (a) => (a === usdg.address || a === PLAN.snRhIsm ? 1n : 0n), enrolled: async () => BigInt(usdg.router) });
  assert.equal(r2.refuse, undefined);
  assert.ok(r2.deployed.has(usdg.address) && r2.deployed.has(PLAN.snRhIsm));
  await assert.rejects(collisionCheck(PLAN, { classAt: async () => { throw new Error("rpc down"); }, enrolled: async () => 0n }), /rpc down/, "an unread address is not free");
});

test("artifacts: the generated JSON matches contracts/out (gen-stock-deploy-artifacts.mjs --check)", async (t) => {
  if (!existsSync(new URL("../../contracts/out/RhStockRoute.sol/RhStockRoute.json", import.meta.url))) return t.skip("contracts/out not built here");
  const { build, compareArtifacts } = await import("./gen-stock-deploy-artifacts.mjs");
  const fresh = JSON.stringify(build(), null, 1) + "\n", disk = readFileSync(new URL("../lib/generated/stockDeployArtifacts.json", import.meta.url), "utf8");
  const how = compareArtifacts(fresh, disk);
  // code and solc version must match everywhere; on a machine whose lib/ tree yields other auto-detected remappings
  // (CI) only the CBOR ipfs metadata digests may differ, and that is said, not hidden. The JSON keeps the audited bytes.
  if (how === "metadata-only") t.diagnostic("stockDeployArtifacts.json: code + solc identical to this build; only the CBOR ipfs metadata digests differ (machine remappings)");
  else assert.equal(fresh, disk);
});

test("dark by default: the page and the owner link need NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE=1; fork mode needs its own build flag", () => {
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(src("lib/stockDeploy/flag.ts"), /export const STOCK_DEPLOY_CONSOLE = process\.env\.NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE === "1";/);
  assert.match(src("lib/stockDeploy/flag.ts"), /export const STOCK_DEPLOY_FORK = process\.env\.NEXT_PUBLIC_STOCK_DEPLOY_FORK === "1";/);
  const page = src("app/(site)/owner/stocks-deploy/page.tsx");
  assert.match(page, /if \(!STOCK_DEPLOY_CONSOLE\) notFound\(\)/);
  // owner-only (2026-12-12): a runtime switch read per request + a wallet list, both off by default
  assert.match(page, /if \(!stockDeployOpen\(\)\) notFound\(\)/);
  assert.match(page, /export const dynamic = "force-dynamic"/);
  assert.match(page, /wallets=\{stockDeployWallets\(\)\}/);
  assert.match(src("components/owner/StockDeployConsoleLoader.tsx"), /const allowed = consoleAllowed\(wallets, address\);[\s\S]*if \(allowed \|\| seen\) return <StockDeployConsole \/>/);
  assert.match(src("app/(site)/owner/page.tsx"), /STOCK_DEPLOY_CONSOLE &&/);
  const ui = src("components/owner/StockDeployConsole.tsx");
  assert.ok(!/UniPad/.test(ui) && !/UniPad/.test(page), "brand on this page is STARKPad only");
  // the one server-side keeper command is shown (the brief keeps it CLI): it writes the key into the server's secrets
  // file and prints only the address; it is the only place the words may appear
  const cmd = ui.match(/^const KEEPER_CMD = .*$/m)?.[0] ?? "";
  assert.match(cmd, />> "\$SECRETS"/); assert.match(cmd, /echo "KEEPER=/); assert.ok(!/echo "\$K"\s*;|cat "\$SECRETS"/.test(cmd), "the command never prints the key");
  assert.ok(!/private.?key|mnemonic|seed phrase/i.test(ui.replace(cmd, "").replace(/never asks for[^\n]*/g, "")), "the page never asks for a key or a seed");
  assert.ok(!/<script/i.test(ui), "no third-party script");
});

test("owner-only switch: on by default (off with STOCK_DEPLOY_CONSOLE_OPEN=0), the console loads only for listed wallets (default: the owner console wallet)", async () => {
  const f = await import("../lib/stockDeploy/flag.ts");
  const save = { o: process.env.STOCK_DEPLOY_CONSOLE_OPEN, w: process.env.STOCK_DEPLOY_CONSOLE_WALLETS };
  try {
    delete process.env.STOCK_DEPLOY_CONSOLE_OPEN; delete process.env.STOCK_DEPLOY_CONSOLE_WALLETS;
    // owner 2026-12-13 "don't want env": on by default in a build that has the page, for the owner's console wallet only
    assert.equal(f.stockDeployOpen(), true, "on by default");
    assert.deepEqual(f.stockDeployWallets(), [f.OWNER_CONSOLE_WALLET.toLowerCase()]);
    assert.equal(f.consoleAllowed(f.stockDeployWallets(), "0x000000000000000000000000000000000000dEaD"), false, "any other wallet: no console");
    process.env.STOCK_DEPLOY_CONSOLE_OPEN = "0"; assert.equal(f.stockDeployOpen(), false, "the server can still switch it off");
    process.env.STOCK_DEPLOY_CONSOLE_OPEN = "1"; assert.equal(f.stockDeployOpen(), true);
    const A = "0xAbCdEf0123456789aBCdef0123456789AbcDEF01";
    process.env.STOCK_DEPLOY_CONSOLE_WALLETS = ` ${A}, nope, 0x12 ,`;
    assert.deepEqual(f.stockDeployWallets(), [A.toLowerCase()]);
    assert.equal(f.consoleAllowed(f.stockDeployWallets(), A.toUpperCase().replace("0X", "0x")), true);
    assert.equal(f.consoleAllowed(f.stockDeployWallets(), "0x" + "1".repeat(40)), false);
    assert.equal(f.consoleAllowed([], A), false, "an empty list loads it for no one");
    assert.equal(f.consoleAllowed([A.toLowerCase()], undefined), false, "not connected");
  } finally {
    if (save.o === undefined) delete process.env.STOCK_DEPLOY_CONSOLE_OPEN; else process.env.STOCK_DEPLOY_CONSOLE_OPEN = save.o;
    if (save.w === undefined) delete process.env.STOCK_DEPLOY_CONSOLE_WALLETS; else process.env.STOCK_DEPLOY_CONSOLE_WALLETS = save.w;
  }
});

test("Starknet steps: a contract not deployed yet (or unreadable) is pending, never red; only a deployed one can go red", () => {
  // 2026-12-13 live: right after SnRhIsm landed, the head check also reported ZeroFeeHook (all FAIL, not deployed yet),
  // and step "Starknet 2 of 19" showed red before the owner could sign it
  const heads = [{ ok: true, what: "SnRhIsm class" }, { ok: false, what: "ZeroFeeHook class" }, { ok: false, what: "ZeroFeeHook fee 0" }];
  assert.deepEqual(snHeadFact(true, heads, "SnRhIsm"), { done: true, green: true, lines: [heads[0]] });
  assert.deepEqual(snHeadFact(false, heads, "ZeroFeeHook"), { done: false, green: true }, "not deployed = pending");
  assert.equal(snHeadFact(null, heads, "ZeroFeeHook").green, true, "unreadable = pending, not red");
  assert.equal(snHeadFact(true, heads, "ZeroFeeHook").green, false, "deployed with a FAIL = red");
  const SYN = 0x30e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7dn;
  assert.equal(snItemFact(0n, SYN, []), null, "not deployed: no fact");
  assert.deepEqual(snItemFact(null, SYN, []).green, true, "a flaky class read is pending, not red");
  assert.equal(snItemFact(SYN, SYN, [{ ok: true, what: "x" }]).green, true);
  assert.equal(snItemFact(SYN + 1n, SYN, [{ ok: true, what: "x" }]).green, false, "wrong class = red");
  assert.equal(snItemFact(SYN, SYN, [{ ok: false, what: "x" }]).green, false);
  // the machine: sn-00 done, sn-01 pending → sn-01 is the current, signable step (ready), not red/blocked
  const facts = {}; for (const id of STEP_IDS.slice(0, STEP_IDS.indexOf("sn-00"))) facts[id] = { done: true, green: true };
  facts["sn-00"] = snHeadFact(true, heads, "SnRhIsm"); facts["sn-01"] = snHeadFact(false, heads, "ZeroFeeHook");
  const st = deriveState({ inputs: INPUTS, facts, record: {} });
  assert.equal(st.current, "sn-01");
  assert.equal(st.steps.find((s) => s.id === "sn-01").status, "ready");
});

test("a confirmed transaction says so while the chain is re-read (never 'waiting for the receipt' after success)", () => {
  const H = "0x" + "ab".repeat(32);
  const facts = {}; for (const id of STEP_IDS.slice(0, STEP_IDS.indexOf("sn-01"))) facts[id] = { done: true, green: true };
  const ok = deriveState({ inputs: INPUTS, facts, record: sanitizeRecord({ sent: { "sn-01": { hash: H, status: "ok", at: 1 } } }) });
  assert.match(ok.steps.find((s) => s.id === "sn-01").reason, /confirmed .*reading the chain/);
  const sent = deriveState({ inputs: INPUTS, facts, record: sanitizeRecord({ sent: { "sn-01": { hash: H, status: "sent", at: 1 } } }) });
  assert.match(sent.steps.find((s) => s.id === "sn-01").reason, /waiting for the success receipt/);
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /sentKey\]\); \/\/ eslint-disable-line/, "the chains are re-read when a sent transaction resolves");
});

test("Starknet batch: only not-yet-deployed items from the current one on, never a pending/confirmed/unread one; calls identical to the single steps", () => {
  const SN = STEP_IDS.filter((id) => /^sn-\d\d$/.test(id));
  const facts = {}; for (const id of STEP_IDS.slice(0, STEP_IDS.indexOf("sn-00"))) facts[id] = { done: true, green: true };
  // sn-00..sn-08 on chain (the owner signed them one by one), sn-09 sent and waiting? no: sn-09 confirmed earlier
  for (const id of SN.slice(0, 9)) facts[id] = { done: true, green: true };
  for (const id of SN.slice(9)) facts[id] = { done: false, green: true };
  facts["sn-14"] = { done: false, green: true, reason: "could not read Starknet just now: reload to check again" };
  const record = sanitizeRecord({ sent: { "sn-16": { hash: "0x" + "cd".repeat(32), status: "sent", at: 1 } } });
  const st = deriveState({ inputs: INPUTS, facts, record });
  assert.equal(st.current, "sn-09");
  const ids = snBatchIds(st, facts, record);
  assert.deepEqual(ids, ["sn-09", "sn-10", "sn-11", "sn-12", "sn-13", "sn-15", "sn-17", "sn-18"], "skips done, unread (sn-14) and already-sent (sn-16)");
  // a red or pending current step: no batch
  assert.deepEqual(snBatchIds(deriveState({ inputs: INPUTS, facts: { ...facts, "sn-09": { done: true, green: false } }, record }), facts, record), []);
  assert.deepEqual(snBatchIds(deriveState({ inputs: INPUTS, facts, record: sanitizeRecord({ sent: { "sn-09": { hash: "0x" + "ab".repeat(32), status: "sent", at: 1 } } }) }), facts, record), []);
  // a step before the Starknet items is current: no batch
  assert.deepEqual(snBatchIds(deriveState({ inputs: INPUTS, facts: {}, record: sanitizeRecord({}) }), {}, sanitizeRecord({})), []);
  // calls = the single steps' calls concatenated in order (same UDC salts, classes, constructor calldata, unique flag)
  const b = buildSnBatch(ids, INPUTS, F, ART);
  assert.deepEqual(b.calls, ids.flatMap((id) => buildTx(id, INPUTS, F, ART).calls));
  assert.deepEqual(b.expect, ids.map((id) => buildTx(id, INPUTS, F, ART).expect));
  assert.equal(BigInt(b.from), BigInt(INPUTS.snOwner));
  // every later token names the SnRhIsm address the plan precomputed (unchanged by batching)
  const all = buildSnBatch(SN, INPUTS, F, ART);
  assert.equal(all.calls.length, 2 + 2 + 17 * 4);
  for (const c of all.calls.filter((c) => c.entry_point === "deploy_contract").slice(2)) assert.ok(c.calldata.map((x) => BigInt(x)).includes(BigInt(PLAN.snRhIsm)));
  assert.throws(() => buildSnBatch([], INPUTS, F, ART));
  assert.throws(() => buildSnBatch(["sn-00", "deploy"], INPUTS, F, ART));
});

test("Starknet batch chunks: fewest even chunks in plan order, nothing lost or repeated", () => {
  const ids = Array.from({ length: 10 }, (_, k) => `sn-${String(k + 9).padStart(2, "0")}`);
  for (let k = 1; k <= 12; k++) {
    const c = chunkIds(ids, k);
    assert.deepEqual(c.flat(), ids);
    assert.equal(c.length, Math.min(k, ids.length));
    assert.ok(Math.max(...c.map((x) => x.length)) - Math.min(...c.map((x) => x.length)) <= 1);
  }
  assert.deepEqual(chunkIds([], 3), []);
  // the page plans with the node's estimate and caps each transaction's L2 gas
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /starknet_estimateFee/);
  assert.match(io, /MAX_SN_BATCH_L2_GAS = 600_000_000n/);
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const sign = \(id: string\)/, "the one-step path stays");
  assert.match(page, /Sign all remaining Starknet steps/);
});

test("Starknet account: a dropped wallet or another account is 'connect the account' (pending), never red; the right one goes on by itself", () => {
  const DEP = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5", OTHER = "0x00396f42" + "1".repeat(56);
  // the pure check
  assert.equal(planAccountFact(DEP, DEP), null);
  assert.equal(planAccountFact(DEP, "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5"), null, "any spelling of the same felt");
  assert.equal(planAccountFact(null, OTHER), null, "nothing proven yet: any connected account");
  for (const [exp, con] of [[DEP, ""], [DEP, OTHER], [null, ""]]) {
    const f = planAccountFact(exp, con);
    assert.equal(f.done, false); assert.equal(f.green, true); assert.equal(f.wait, true);
    assert.match(f.reason, /^connect the Starknet account /);
    if (exp) assert.ok(f.reason.includes(DEP), "names the plan's account");
  }
  // the plan step pending (not red, not ready) and everything after it blocked; with the right account it is done
  const facts = {}; for (const id of STEP_IDS.slice(0, STEP_IDS.indexOf("plan"))) facts[id] = { done: true, green: true };
  const rec = sanitizeRecord({ planDeployer: DEP });
  const st = deriveState({ inputs: { ...INPUTS, snOwner: OTHER }, facts: { ...facts, plan: planAccountFact(rec.planDeployer, OTHER) }, record: rec });
  const plan = st.steps.find((s) => s.id === "plan");
  assert.equal(plan.status, "pending"); assert.match(plan.reason, /connect the Starknet account 0x06c9/);
  assert.ok(st.steps.every((s) => s.status !== "red"));
  assert.equal(st.steps.find((s) => s.id === "sn-00").status, "blocked");
  const ok = deriveState({ inputs: INPUTS, facts: { ...facts, plan: { done: true, green: true } }, record: rec });
  assert.equal(ok.steps.find((s) => s.id === "plan").status, "done");
  // no Starknet wallet at all: the inputs step is pending "connect", not red; a real input problem stays red
  const none = deriveState({ inputs: { ...INPUTS, snOwner: "" }, facts: {}, record: rec });
  assert.equal(none.steps[0].status, "pending"); assert.match(none.steps[0].reason, /connect the Starknet account 0x06c9/);
  assert.ok(none.steps.every((s) => s.status !== "red"));
  const noEvm = deriveState({ inputs: { ...INPUTS, owner: "", snOwner: "" }, facts: {}, record: sanitizeRecord({}) });
  assert.equal(noEvm.steps[0].status, "pending"); assert.match(noEvm.steps[0].reason, /connect the owner wallet/);
  const bad = deriveState({ inputs: { ...INPUTS, snOwner: "", guardian: INPUTS.owner }, facts: {}, record: rec });
  assert.equal(bad.steps[0].status, "red", "a duplicate role is still red");
  // the record keeps the proven account (normalized), drops junk; proof = SnRhIsm on chain at the plan's address
  assert.equal(sanitizeRecord({ planDeployer: "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5" }).planDeployer, DEP);
  assert.equal(sanitizeRecord({ planDeployer: "nope" }).planDeployer, null);
  assert.equal(provenPlanDeployer({ deployer: DEP }, { "sn-00": { done: true, green: true } }), DEP);
  assert.equal(provenPlanDeployer({ deployer: DEP }, { "sn-00": { done: false, green: true } }), null);
  assert.equal(provenPlanDeployer(null, { "sn-00": { done: true } }), null);
  // the page: reads are dropped when inputs are incomplete; the account check runs before the plan lines
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(problems\.length\) \{ setDerived\(null\); return; \}/);
  assert.match(page, /cur\.status === "pending" && rec\.sent\[cur\.id\] && rec\.sent\[cur\.id\]\.status !== "ok" && <button/, "no receipt button without a sent transaction");
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.ok(io.indexOf("planAccountFact(ctx.record") < io.indexOf("the plan's deployer = the Starknet owner account"));
});

test("Robinhood reads fail over: a host answering 429 (or hanging) never stalls a read; the next host answers", async () => {
  const { createServer } = await import("node:http");
  const { createPublicClient } = await import("viem");
  const { rhTransport, RH_CALL_TIMEOUT_MS } = await import("../lib/stockDeploy/rhTransport.mjs");
  const rhClient = (urls) => createPublicClient({ transport: rhTransport(urls) });
  const hits = { bad: 0, good: 0 };
  const serve = (fn) => new Promise((res) => { const s = createServer(fn).listen(0, "127.0.0.1", () => res(s)); });
  const bad = await serve((req, rs) => { hits.bad++; rs.writeHead(429, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"rate limited"}}'); });
  const good = await serve((req, rs) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { hits.good++; const q = JSON.parse(b); const one = (x) => ({ jsonrpc: "2.0", id: x.id, result: "0x82f2663" }); rs.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q))); }); });
  try {
    const c = rhClient([`http://127.0.0.1:${bad.address().port}`, `http://127.0.0.1:${good.address().port}`]);
    const t0 = Date.now();
    assert.equal(await c.getBlockNumber(), 0x82f2663n);
    assert.ok(Date.now() - t0 < 5_000, `answered in ${Date.now() - t0} ms`);
    assert.ok(hits.bad >= 1 && hits.good >= 1);
    assert.equal(RH_CALL_TIMEOUT_MS, 6_000);
  } finally { bad.close(); good.close(); }
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /s\.status === "ok" && !derived\?\.facts\?\.\[id\]\?\.done/, "a confirmed step not yet seen is read again on a timer");
});

test("raise to $250,000/h: queueLoosen calldata, the 2-day wait with its unlock time, apply, and routeCheck's pending-loosen rule", async () => {
  const { raiseFacts, RAISED_MIN } = await import("../lib/stockDeploy/machine.mjs");
  const { decodeFunctionData, parseAbi: pa } = await import("viem");
  const LA = pa(["function queueLoosen(address router, uint128 capacity, uint64 window)", "function applyLoosen(address router)"]);
  const usdg = 250_000_000_000n, spy = 3_516_016n * 10n ** 14n;
  const RU = F.routers.USDG, RS = F.routers.SPY;
  const FR = { ...F, caps: { USDG: usdg, SPY: spy } };
  const q = buildTx("raise-USDG", INPUTS, FR, ART);
  assert.equal(q.to.toLowerCase(), F.guard.toLowerCase());
  assert.deepEqual(decodeFunctionData({ abi: LA, data: q.data }).args, [getAddress(RU), usdg, 3600n]);
  const qs = buildTx("raise-SPY", INPUTS, FR, ART);
  assert.deepEqual(decodeFunctionData({ abi: LA, data: qs.data }).args, [getAddress(RS), spy, 3600n]);
  const a = buildTx("apply-SPY", INPUTS, FR, ART);
  assert.equal(decodeFunctionData({ abi: LA, data: a.data }).functionName, "applyLoosen");
  assert.throws(() => buildTx("raise-SPY", INPUTS, { ...FR, caps: { USDG: usdg } }, ART), /SPY's \$250,000 capacity/);
  const t0 = 1_765_650_000n, nb = t0 + 172_800n;
  // not queued yet, still $1,000: nothing done
  assert.deepEqual(raiseFacts("USDG", 1_000_000_000n, [0n, 0n, 0n], t0, USDG_CAPACITY), {});
  // queued: raise done + green; apply waits with the unlock time
  const w = raiseFacts("USDG", 1_000_000_000n, [usdg, 3600n, nb], t0, USDG_CAPACITY);
  assert.equal(w.raise.green, true);
  assert.equal(w.apply.wait, true);
  assert.match(w.apply.reason, /unlocks at \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  // after the unlock: apply offered
  assert.deepEqual(raiseFacts("USDG", 1_000_000_000n, [usdg, 3600n, nb], nb, USDG_CAPACITY).apply, { done: false, green: true, reason: "unlocked: sign applyLoosen to put the new cap in force" });
  // applied: both done
  assert.deepEqual(raiseFacts("SPY", spy, [0n, 0n, 0n], nb, STOCK_CAP_CEILING), { raise: { done: true, green: true }, apply: { done: true, green: true } });
  assert.ok(RAISED_MIN.SPY <= spy && RAISED_MIN.USDG <= usdg);
  // a queued loosen with the wrong window is red
  assert.equal(raiseFacts("USDG", 1_000_000_000n, [usdg, 60n, nb], t0, USDG_CAPACITY).raise.green, false);
  // the step machine: raise-* waits behind final-check; apply-* is pending (not red) during the wait
  const n = STEP_IDS.indexOf("raise-USDG");
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(n, { "raise-USDG": w.raise, "raise-SPY": { done: true, green: true }, "apply-USDG": w.apply }), record: {} });
  const ap = st.steps.find((s) => s.id === "apply-USDG");
  assert.equal(ap.status, "pending");
  assert.match(ap.reason, /unlocks at/);
});

test("a check that could not read the chain is pending and read again, never red (routes-verify on a rate-limited relay, 2026-12-13)", async () => {
  const { unreadFact } = await import("../lib/stockDeploy/machine.mjs");
  const red = { done: true, green: false, lines: [{ ok: false, what: "S-SPY Robinhood router renounced, ISM = SStockGuardIsm" }] };
  // every read answered and a line still fails: stays red
  assert.equal(unreadFact(red, 0), red);
  // green is green whatever happened
  const green = { done: true, green: true, lines: [] };
  assert.equal(unreadFact(green, 3), green);
  assert.equal(unreadFact(undefined, 2), undefined);
  // a failed read: pending, retried, lines kept
  const p = unreadFact(red, 2);
  assert.deepEqual({ done: p.done, green: p.green, wait: p.wait, retry: p.retry }, { done: false, green: true, wait: true, retry: true });
  assert.match(p.reason, /2 read\(s\) failed just now .*reading again/);
  assert.equal(p.lines, red.lines);
  // in the machine: routes-verify pending (not red) and nothing after it offered
  const n = STEP_IDS.indexOf("routes-verify");
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(n, { "routes-verify": p }), record: {} });
  assert.equal(st.steps.find((s) => s.id === "routes-verify").status, "pending");
  assert.ok(!st.steps.some((s) => s.status === "red"));
  assert.equal(st.steps.find((s) => s.id === "wire-keeper").status, "blocked");
  // io: every sn-verify fact goes through unreadFact with memoized, counted reads; the page re-reads on `retry`
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  for (const k of ['facts["sn-00"] = unreadFact', 'facts["sn-01"] = unreadFact', "const fct = unreadFact(snItemFact", 'facts["sn-verify"] = unreadFact', 'facts["routes-verify"] = unreadFact']) assert.ok(io.includes(k), k);
  assert.equal((io.match(/await snVerify\(/g) ?? []).length, 1, "only verify() calls snVerify");
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /some\(\(x\) => x\?\.retry\)/);
});

test("switching the wallet to the relay owner mid-session keeps the owner (the route's owner on chain) and the record", async () => {
  const { ownerInput } = await import("../lib/stockDeploy/machine.mjs");
  const OWNER = INPUTS.owner, RELAY_OWNER = INPUTS.relayOwner, ROUTE = getAddress(R);
  // before the route: the connected wallet
  assert.equal(ownerInput(null, null, OWNER), OWNER);
  assert.equal(ownerInput(null, null, undefined), "");
  // after: the route's owner(), whoever is connected
  assert.equal(ownerInput(ROUTE, { route: ROUTE, owner: OWNER }, RELAY_OWNER), OWNER);
  assert.equal(ownerInput(ROUTE, null, RELAY_OWNER), "", "nothing derived from the relay owner while owner() is being read");
  assert.equal(ownerInput(ROUTE, { route: "0x0000000000000000000000000000000000000001", owner: OWNER }, RELAY_OWNER), "", "an owner read for another route is not used");
  // the inputs stay valid with the relay owner connected, and the relay steps want the relay owner
  const inputs = { ...INPUTS, owner: ownerInput(ROUTE, { route: ROUTE, owner: OWNER }, RELAY_OWNER) };
  assert.deepEqual(validateInputs(inputs), []);
  assert.equal(requiredSigner(stepList().find((s) => s.id === "relay-deploy"), inputs), getAddress(RELAY_OWNER));
  assert.equal(requiredSigner(stepList().find((s) => s.id === "relay-keeper"), inputs), getAddress(OWNER));
  // the old behaviour (owner = connected wallet) is what broke: owner == relay owner
  assert.ok(validateInputs({ ...INPUTS, owner: RELAY_OWNER }).some((e) => /same address/.test(e)));
  // the page: owner from ownerInput, never `owner: evmAddr` spread before the form; the record key has no address in it
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const ownerAddr = ownerInput\(rec\.route, routeOwner, evmAddr\)/);
  assert.match(page, /\{ \.\.\.form, owner: ownerAddr, snOwner \}/);
  assert.doesNotMatch(page, /owner: evmAddr/);
  assert.match(page, /const recKey = \(fork: boolean\) => `starkpad:stocks-deploy:v1:\$\{fork \? "fork" : "mainnet"\}`/);
});

test("wave 2 from the web: 15 addRoute + setSaleShare at $250,000/h (live Kyber), verified together, then the raises", async () => {
  const { WAVE2, relayFundFact, RELAY_OWNER_MIN_WEI } = await import("../lib/stockDeploy/machine.mjs");
  const { decodeFunctionData, parseAbi: pa } = await import("viem");
  const { V1 } = await import("../lib/stockDeploy/snPlan.mjs");
  assert.deepEqual(WAVE2, ["AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "TSLA", "TSM"]);
  const ids = STEP_IDS;
  const fc = ids.indexOf("final-check"), wv = ids.indexOf("wave2-verify"), ru = ids.indexOf("raise-USDG");
  assert.ok(fc < ids.indexOf("route-AAPL") && ids.indexOf("share-TSM") < wv && wv < ru, "wave 2 sits between final-check and the raises (the 2-day wait never blocks it)");
  // Kyber 2026-12-13: $100 -> 0.29371 AAPL (~$340.47): cap 734.27 shares, inside the 10,000-share ceiling
  const cap = capacityFromAmountOut("AAPL", "293710000000000000", DAY1_USD);
  assert.equal(cap, 7_342_750n * 10n ** 14n);
  assert.ok(cap <= STOCK_CAP_CEILING);
  const aapl = item("AAPL");
  const FW = { ...F, caps: { ...F.caps, AAPL: cap }, routers: { ...F.routers, AAPL: aapl.router } };
  const tx = buildTx("route-AAPL", INPUTS, FW, ART);
  assert.equal(getAddress(tx.decoded.args.token), getAddress(V1.find((x) => x[0] === "AAPL")[3]));
  assert.equal(tx.decoded.args.capacity, String(cap));
  assert.equal(tx.decoded.args.window, "3600");
  assert.ok(tx.data.toLowerCase().includes(cap.toString(16).padStart(64, "0")));
  assert.throws(() => buildTx("route-NVDA", INPUTS, FW, ART), /NVDA's capacity/, "no price read, no signature");
  const sh = buildTx("share-AAPL", INPUTS, FW, ART);
  assert.equal(sh.to.toLowerCase(), F.guard.toLowerCase());
  assert.equal(stepList().find((s) => s.id === "route-TSM").title, "Robinhood: stock 15 of 15, addRoute TSM, part 1 of 2 (deployRoute, $250,000 per hour)");
  // the machine: wave 2 steps are offered right after final-check; a pending apply does not exist yet to block them
  const st = deriveState({ inputs: INPUTS, facts: doneUpTo(ids.indexOf("route-AAPL")), record: {} });
  assert.equal(st.steps.find((s) => s.id === "route-AAPL").status, "ready");
  // routeCheck: final-check (expect USDG,SPY) notes wave 2 routes instead of failing them; wave2-verify expects all 17
  const src = readFileSync(new URL("../lib/stockDeploy/routeCheck.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(!wanted && o\.extraOk\?\.includes\(ticker\)\) \{ note\(`route \$\{ticker\}: wave 2, verified at its own step`\); continue; \}/);
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /expect: "USDG,SPY", extraOk: WAVE2/);
  assert.match(io, /nStocks === 1 \+ w2n/);
  assert.match(io, /facts\["w2v-routes"\] = unreadFact\(\{ done: true, green: ga, lines: wl \}, w2Unread\.n\)/);
  // relay owner funding: pending, never red; opens at 0.0003 ETH
  assert.equal(RELAY_OWNER_MIN_WEI, 300_000_000_000_000n);
  const low = relayFundFact(INPUTS.relayOwner, 0n);
  assert.deepEqual({ done: low.done, green: low.green, wait: low.wait }, { done: false, green: true, wait: true });
  assert.match(low.reason, /fund the relay-owner wallet .* about 0\.0005 ETH on Robinhood first/);
  assert.equal(relayFundFact(INPUTS.relayOwner, RELAY_OWNER_MIN_WEI), null);
  assert.equal(relayFundFact(INPUTS.relayOwner, null).wait, true);
  const n = ids.indexOf("relay-deploy");
  const st2 = deriveState({ inputs: INPUTS, facts: doneUpTo(n, { "relay-deploy": low }), record: {} });
  assert.equal(st2.steps.find((s) => s.id === "relay-deploy").status, "pending");
  assert.ok(!st2.steps.some((s) => s.status === "red"));
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /Fund the relay-owner wallet \(\{inputs\.relayOwner \|\| "\?"\}\) with about 0\.0005 ETH on Robinhood first/);
  assert.match(page, /onClick=\{\(\) => readPrice\(t\)\}>Read \{t\}&apos;s price \(Kyber/);
});

test("a hung Starknet read can't freeze the page: every relay request is bounded (15 s), WAVE2 is typed string[]", async () => {
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /export const SN_CALL_TIMEOUT_MS = 15_000;/);
  const fetches = io.slice(io.indexOf("export function snRpc"), io.indexOf("export function snReads")).match(/await fetch\(/g) ?? [];
  assert.equal(fetches.length, 1);
  assert.match(io, /cache: "no-store", signal: AbortSignal\.timeout\(SN_CALL_TIMEOUT_MS\) \}\);/);
  // AbortSignal.timeout ends a request that never answers
  const { createServer } = await import("node:http");
  const s = await new Promise((res) => { const x = createServer(() => { /* never answers */ }).listen(0, "127.0.0.1", () => res(x)); });
  try {
    const t0 = Date.now();
    await assert.rejects(fetch(`http://127.0.0.1:${s.address().port}`, { method: "POST", signal: AbortSignal.timeout(200) }), /aborted|timeout/i);
    assert.ok(Date.now() - t0 < 2_000);
  } finally { s.closeAllConnections?.(); s.close(); }
  const { WAVE2 } = await import("../lib/stockDeploy/machine.mjs");
  assert.ok(WAVE2.every((t) => typeof t === "string"));
  const m = readFileSync(new URL("../lib/stockDeploy/machine.mjs", import.meta.url), "utf8");
  assert.match(m, /\/\*\* @type \{string\[\]\} \*\/\nexport const WAVE2 = /);
});

test("reload is fast: proven steps are remembered per route+plan+inputs, trusted on reload, dropped only on a definitive red", async () => {
  const { provenKey, rememberProven, reconcileProven, sanitizeProven, isProvenId } = await import("../lib/stockDeploy/machine.mjs");
  const plan = FX.plan, route = plan.route;
  const k = provenKey({ fork: false, route, plan, inputs: INPUTS });
  assert.match(k, /^starkpad:stocks-deploy:proven:0x[0-9a-f]{64}$/);
  // any change of route, plan or role gives another key: nothing proven for one deployment shows for another
  assert.notEqual(provenKey({ fork: true, route, plan, inputs: INPUTS }), k);
  assert.notEqual(provenKey({ fork: false, route, plan, inputs: { ...INPUTS, keeper: INPUTS.guardian } }), k);
  assert.notEqual(provenKey({ fork: false, route, plan: { ...plan, salt: "0x99" }, inputs: INPUTS }), k);
  assert.notEqual(provenKey({ fork: false, route, plan: { ...plan, items: plan.items.map((it, j) => (j === 5 ? { ...it, address: "0x01" } : it)) }, inputs: INPUTS }), k);
  assert.equal(provenKey({ fork: false, route: null, plan, inputs: INPUTS }), null);
  // which steps may be remembered
  for (const id of ["plan", "sn-00", "sn-18", "sn-verify", "route-AAPL", "share-SPY", "routes-verify", "wire-keeper", "fund-keeper", "relay-keeper", "final-check", "wave2-verify", "deploy"]) assert.ok(isProvenId(id), id);
  for (const id of ["inputs", "estimate", "raise-USDG", "apply-SPY"]) assert.ok(!isProvenId(id), id);
  // remember: only done + green + not waiting
  const facts = { "sn-05": { done: true, green: true, lines: [{ ok: true, what: "S-AAPL class" }] }, "sn-06": { done: false, green: true, wait: true, retry: true, reason: "2 read(s) failed" },
    "sn-07": { done: true, green: false }, "routes-verify": { done: true, green: true }, "raise-USDG": { done: true, green: true }, inputs: { done: true, green: true } };
  const p1 = rememberProven({}, facts, "2026-12-14T00:00:00.000Z");
  assert.deepEqual(Object.keys(p1).sort(), ["routes-verify", "sn-05"]);
  assert.equal(p1["sn-05"].provenAt, "2026-12-14T00:00:00.000Z");
  assert.equal(rememberProven(p1, facts, "2026-12-15T00:00:00.000Z")["sn-05"].provenAt, "2026-12-14T00:00:00.000Z", "first proof time kept");
  // reconcile: a failed read, a pending or a missing fact never undoes a step; a definitive red does
  assert.deepEqual(reconcileProven(p1, {}).dropped, []);
  assert.deepEqual(reconcileProven(p1, { "sn-05": { done: false, green: true, wait: true, retry: true } }).dropped, []);
  assert.deepEqual(reconcileProven(p1, { "sn-05": { done: true, green: false, wait: true } }).dropped, []);
  const r = reconcileProven(p1, { "sn-05": { done: true, green: false } });
  assert.deepEqual(r.dropped, ["sn-05"]);
  assert.ok(!r.proven["sn-05"] && r.proven["routes-verify"]);
  // localStorage: only JSON-safe proven facts survive; garbage and red facts are dropped
  const back = sanitizeProven(JSON.parse(JSON.stringify({ ...p1, "sn-07": { done: true, green: false }, junk: { done: true, green: true }, "final-check": { done: true, green: true, lines: [{ ok: true, what: "x" }, null], webConfig: "{}\n" } })));
  assert.deepEqual(Object.keys(back).sort(), ["final-check", "routes-verify", "sn-05"]);
  assert.equal(back["final-check"].webConfig, "{}\n");
  assert.equal(back["final-check"].lines.length, 1);
  assert.deepEqual(sanitizeProven(null), {});
  // a remembered step shows as done at once in the machine (no chain read needed to reach the current step)
  const n = STEP_IDS.indexOf("wire-keeper");
  const remembered = Object.fromEntries(STEP_IDS.slice(1, n).map((id) => [id, { done: true, green: true, provenAt: "t" }]));
  const st = deriveState({ inputs: INPUTS, facts: remembered, record: {} });
  assert.equal(st.steps.find((s) => s.id === "wire-keeper").status, "ready");
  // io: every heavy check is skipped when proven; the 17 tokens run 4 at a time; deploy/relay/wave-2 reads in parallel
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  for (const k of ['if (pv("sn-00") && pv("sn-01"))', "if (pv(id)) { facts[id] = pv(id)!; return; }", 'if (pv("sn-verify")) facts["sn-verify"]', 'if (pv("routes-verify")) facts["routes-verify"]',
    'const pFinal = pv("final-check");', 'if (w2done && pv("wave2-verify"))', 'if (pv("fund-keeper")) facts["fund-keeper"]', 'const pPlan = pv("plan");',
    "await pool(Array.from({ length: 17 }, (_, j) => j + 2), 4,", "const [cRoute, dOwner, dGuardian, dPauser, dFeeR, dFeeBps, dMaxLs, cGuard] = await Promise.all(",
    "const w2r = await Promise.all(WAVE2.map(", "const [cRelay, rRoute, rOwner, rPend, rOp, rKeep] = await Promise.all("]) assert.ok(io.includes(k), k);
  assert.match(io, /const pv = \(id: string\): Fact \| null => \{ const x = ctx\.proven\?\.\[id\]; return x && x\.done && x\.green && !x\.wait \? x : null; \};/);
  // each verify counts its own failed reads (a shared memoized failure counts for every reader)
  assert.match(io, /const n = <X,>\(p: Promise<X>\): Promise<X> => p\.catch\(\(e\) => \{ cnt\.n\+\+; throw e; \}\);/);
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /proven: base, onProgress: keep \}, client\)/);
  assert.match(page, /const cached = readProven\(pkey\)\.planCheck;\n    if \(cached\) \{ plan\.collisionCheck = cached\.at; setPlanCheck/);
  assert.match(page, /reconcileProven\(proven, full\.facts\)/);
  assert.match(page, /15 \* 60_000/);
});

test("a parallel pool runs every item once, at most k at a time, in order of results", async () => {
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  const src = io.slice(io.indexOf("  const pool = async"), io.indexOf("  };", io.indexOf("  const pool = async")) + 4);
  const pool = new Function(`return (${src.replace("  const pool = ", "").replace(/<X, Y>\(xs: X\[\], k: number, f: \(x: X\) => Promise<Y>\): Promise<Y\[\]>/, "(xs, k, f)").replace("const res: Y[] = new Array(xs.length)", "const res = new Array(xs.length)").replace(/;\s*$/, "")})`)();
  let live = 0, peak = 0;
  const res = await pool([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (x) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5 * (10 - x))); live--; return x * 2; });
  assert.deepEqual(res, [2, 4, 6, 8, 10, 12, 14, 16, 18]);
  assert.ok(peak <= 4 && peak > 1, `peak ${peak}`);
});

test("Robinhood: a hung or failing host is benched for a minute (no 16 s per call), a real JSON-RPC error is not, and the page can't hang", async () => {
  const { rhRequester, RH_BENCH_MS } = await import("../lib/stockDeploy/rhTransport.mjs");
  assert.equal(RH_BENCH_MS, 60_000);
  let t = 1_000_000; const now = () => t;
  const log = [];
  const ok = (result) => ({ status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) });
  const hosts = { "https://a.test": "hang", "https://b.test": "ok" };
  const fetchImpl = (u, init) => {
    log.push(new URL(u).host);
    const mode = hosts[u];
    // (the keep-alive timer: AbortSignal.timeout's own timer doesn't hold node's event loop open)
    if (mode === "hang") return new Promise((_, no) => { const keep = setTimeout(() => {}, 5_000); init.signal.addEventListener("abort", () => { clearTimeout(keep); no(Object.assign(new Error("aborted"), { name: "TimeoutError" })); }); });
    if (mode === "429") return Promise.resolve({ status: 429, json: async () => ({}) });
    if (mode === "revert") return Promise.resolve({ status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data: "0x08c379a0" } }) });
    return Promise.resolve(ok("0x10"));
  };
  const { request, benched } = rhRequester(["https://a.test", "https://b.test"], { timeoutMs: 50, fetchImpl, now });
  const t0 = Date.now();
  assert.equal(await request({ method: "eth_blockNumber" }), "0x10");
  assert.ok(Date.now() - t0 < 1_000, "the hung host costs one timeout");
  assert.deepEqual(log, ["a.test", "b.test"]);
  // benched: the next calls go straight to b, no timeout paid again
  log.length = 0;
  for (let k = 0; k < 5; k++) await request({ method: "eth_blockNumber" });
  assert.deepEqual(log, ["b.test", "b.test", "b.test", "b.test", "b.test"]);
  // after the bench, a is tried first again (and benched again while it still hangs)
  t += 60_001; log.length = 0;
  await request({ method: "eth_blockNumber" });
  assert.deepEqual(log, ["a.test", "b.test"]);
  // a 429 benches too
  hosts["https://a.test"] = "429"; t += 60_001; log.length = 0;
  await request({ method: "eth_blockNumber" });
  assert.deepEqual(log, ["a.test", "b.test"]);
  assert.ok(benched.get("https://a.test") > t);
  // a revert is the chain's answer: thrown with its code and data, the host is NOT benched, no other host asked
  hosts["https://b.test"] = "revert"; log.length = 0;
  await assert.rejects(request({ method: "eth_call" }), (e) => e.code === 3 && e.data === "0x08c379a0");
  assert.deepEqual(log, ["b.test"]);
  assert.ok(!benched.has("https://b.test"));
  // every host failing: an error, never a hang
  hosts["https://a.test"] = "hang"; hosts["https://b.test"] = "hang";
  await assert.rejects(request({ method: "eth_blockNumber" }), /no answer in/);
  // the page: a read watchdog with a generation (a late answer is ignored), and a confirmed step re-reads instead of re-waiting
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const READ_WATCHDOG_MS = 150_000;/);
  assert.match(page, /if \(gen !== readGen\.current\) return;\n      keep\(d\);/);
  assert.match(page, /rec\.sent\[cur\.id\]\?\.status === "ok" && <button[^>]*onClick=\{\(\) => \{ readGen\.current\+\+; inFlight\.current = false; setReading\(false\); void refresh\(\); \}\}>Confirmed: read the chain again now<\/button>/);
  assert.match(page, /rec\.sent\[cur\.id\]\.status !== "ok" && <button[^\n]*resumePending\(cur\.id\)\}>Wait for the sent transaction&apos;s receipt/);
});

test("another or no Starknet wallet never sends the walk back: the plan account is pinned, Robinhood steps go on", async () => {
  const { snOwnerFor, snWalletNote, planFor, planAccountFact } = await import("../lib/stockDeploy/machine.mjs");
  const OWNER = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
  const OTHER = "0x07d11a8f99e83ac6d02cf38ae000000000000000000000000000000000000001";
  // recorded deployer wins over everything; else the STARKPad owner; the connected wallet only in fork mode
  assert.equal(snOwnerFor({ planDeployer: OWNER, ownerAccount: OWNER, connected: OTHER, fork: false }), OWNER);
  assert.equal(snOwnerFor({ planDeployer: OWNER, ownerAccount: OWNER, connected: "", fork: false }), OWNER);
  assert.equal(snOwnerFor({ planDeployer: null, ownerAccount: OWNER, connected: OTHER, fork: false }), OWNER);
  assert.equal(snOwnerFor({ planDeployer: null, ownerAccount: OWNER, connected: OTHER, fork: true }), OTHER);
  assert.equal(snOwnerFor({ planDeployer: null, ownerAccount: OWNER, connected: "", fork: true }), "");
  // the plan is the same whichever wallet is connected
  const A = FX.artifacts ?? null;
  if (A) {
    const p1 = planFor({ ...INPUTS, snOwner: snOwnerFor({ planDeployer: OWNER, ownerAccount: OWNER, connected: OTHER }) }, FX.plan.route, A);
    const p2 = planFor({ ...INPUTS, snOwner: snOwnerFor({ planDeployer: OWNER, ownerAccount: OWNER, connected: "" }) }, FX.plan.route, A);
    assert.deepEqual(p1.items.map((x) => x.address), p2.items.map((x) => x.address));
  }
  // the plan fact is not "connect the account" any more (it checks the pinned account, not the connected one)
  assert.equal(planAccountFact(OWNER, snOwnerFor({ planDeployer: OWNER, ownerAccount: OWNER, connected: OTHER })), null);
  // the one plain line
  assert.equal(snWalletNote(OWNER, OTHER), "Starknet wallet 0x07d1…0001 is not the owner account 0x06c9…3ae5; Robinhood steps continue");
  assert.equal(snWalletNote(OWNER, OWNER), null);
  assert.equal(snWalletNote(OWNER, ""), null);
  // Robinhood steps sign with the EVM owner only; a Starknet step still needs the exact owner account
  const steps = stepList();
  const rhStep = steps.find((s) => s.id === "route-PLTR") ?? steps.find((s) => s.chain === "rh" && s.signer === "owner");
  const snStep = steps.find((s) => s.id === "sn-05");
  const inputs = { ...INPUTS, snOwner: OWNER };
  const ctx = { evmAccount: INPUTS.owner, evmChainId: CHAIN_ID, walletNodeOk: true, snAccount: OTHER, snChainId: SN_MAINNET };
  const rhOk = canSign(rhStep, inputs, ctx);
  assert.ok(rhOk.ok || !/Starknet/.test(rhOk.reason ?? ""), `a Robinhood step never asks for the Starknet account: ${rhOk.reason}`);
  assert.match(canSign(snStep, inputs, ctx).reason, /connect the Starknet account 0x06c9/);
  assert.deepEqual(validateInputs({ ...INPUTS, snOwner: OWNER }), []);
  // the page: pinned owner, plan keyed on it, the note under "Now", the collision check needs no wallet, stays visible
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const snOwner = snOwnerFor\(\{ planDeployer: rec\.planDeployer, ownerAccount: V2\.platformRecipient, connected: snAddr, fork \}\);/);
  assert.match(page, /\}, \[A, route, snOwner, rec\.salt, problems\.length\]\);/);
  assert.match(page, /Now: \{cur\.title\}<\/h2>\n\s+\{snNote && <p className="text-\[12px\] text-warn">\{snNote\}<\/p>\}/);
  assert.match(page, /const acct = planAccountFact\(rec\.planDeployer, snOwner\);/);
  assert.match(page, /const visible = fork \|\| isStarkpadOwner \|\| \(!!rec\.planDeployer && sameAddress\(rec\.planDeployer, V2\.platformRecipient\)\);/);
  assert.ok(!/planAccountFact\([^)]*snAddr\)/.test(page), "no plan gate on the connected wallet");
});

test("a browser that lost its record finds the live route again; reads never stack up into a stuck \"Reading…\"", async () => {
  const { seedKnown, KNOWN_MAINNET, routeAddress, sanitizeRecord } = await import("../lib/stockDeploy/machine.mjs");
  // the known roles give the known route by CREATE2 (the same check the deploy step makes on chain)
  const A = JSON.parse(readFileSync(new URL("../lib/generated/stockDeployArtifacts.json", import.meta.url), "utf8"));
  assert.equal(routeAddress({ owner: KNOWN_MAINNET.inputs.feeRecipient, ...KNOWN_MAINNET.inputs }, A), KNOWN_MAINNET.route);
  // an empty record is filled in
  const r = seedKnown(null);
  assert.equal(r.route, KNOWN_MAINNET.route);
  assert.equal(r.relay, KNOWN_MAINNET.relay);
  assert.equal(r.planRoute, KNOWN_MAINNET.route);
  assert.equal(r.planDeployer, KNOWN_MAINNET.planDeployer);
  assert.equal(r.salt, null, "the live plan has no salt (sn-00 is on chain at the unsalted address)");
  assert.equal(r.blocks["relay-deploy"], 137400022);
  assert.deepEqual(r.inputs, Object.fromEntries(Object.entries(KNOWN_MAINNET.inputs).map(([k, v]) => [k, getAddress(v)])));
  // a record with its own route, or a sent deploy, is never overwritten; typed fields win over the known ones
  const own = sanitizeRecord({ route: "0x00000000000000000000000000000000000000aa" });
  assert.deepEqual(seedKnown(own), own);
  const sent = sanitizeRecord({ sent: { deploy: { hash: "0x" + "1".repeat(64), status: "sent", at: 1 } } });
  assert.equal(seedKnown(sent).route, null);
  assert.equal(seedKnown({ inputs: { keeper: "0x00000000000000000000000000000000000000bb" } }).inputs.keeper, getAddress("0x00000000000000000000000000000000000000bb"));
  // the page seeds on mainnet only, writes it back, and reads one at a time (a trigger mid-read queues one more)
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const r = fork \? loadRec\(fork\) : seedKnown\(loadRec\(fork\)\);/);
  assert.match(page, /if \(inFlight\.current\) \{ again\.current = true; return; \}/);
  assert.match(page, /if \(gen === readGen\.current\) \{\n\s+inFlight\.current = false; setReading\(false\);/);
  assert.match(page, /refreshRef\.current = refresh;/);
  assert.match(page, /"Reading… \(press to restart\)"/);
  assert.ok(!/disabled=\{reading\}/.test(page), "the read button is never stuck disabled");
  assert.match(page, /if \(Object\.values\(form\)\.some\(Boolean\)\) save\(\(r\) => \(\{ \.\.\.r, inputs: \{ \.\.\.form \} \}\)\);/, "an empty first form never overwrites the saved roles");
});

test("the live route's plan wins over a stale browser record; the plan check never ends silently", async () => {
  const { seedKnown, KNOWN_MAINNET, planFor } = await import("../lib/stockDeploy/machine.mjs");
  const stale = { route: KNOWN_MAINNET.route, salt: "0x1234", planDeployer: "0x07d11a8f99e83ac6d02cf38ae000000000000000000000000000000000000001", planRoute: "0x00000000000000000000000000000000000000aa" };
  const r = seedKnown(stale);
  assert.equal(r.salt, null);
  assert.equal(r.planDeployer, KNOWN_MAINNET.planDeployer);
  assert.equal(r.planRoute, KNOWN_MAINNET.route);
  // the plan from it = the one deployed (read live 2026-12-14): default salt "StRouteB", SnRhIsm 0x663db6…, ZeroFeeHook 0x5fff4b…,
  // S-USDG 0x1e5fa1…, routers USDG 0xc72dBBf0… / SPY 0xA0B457d5… (the live Robinhood routers)
  const A = JSON.parse(readFileSync(new URL("../lib/generated/stockDeployArtifacts.json", import.meta.url), "utf8"));
  const p = planFor({ snOwner: r.planDeployer }, r.route, A, r.salt ?? undefined);
  assert.equal(p.salt, "0x5374524f75746542");
  assert.match(p.items[0].address, /^0x0?663db6b2/);
  assert.match(p.items[1].address, /^0x0?5fff4bef/);
  const by = Object.fromEntries(p.items.filter((x) => x.ticker).map((x) => [x.ticker, x]));
  assert.match(by.USDG.address, /^0x0?1e5fa1d7/);
  assert.equal(getAddress(by.USDG.router), "0xc72dBBf060c272A142a0cD1c72e4dF96b06d4437");
  assert.equal(getAddress(by.SPY.router), "0xA0B457d5ABadDed565e3abAeF744aa5e29B353bc");
  // another route is left alone
  assert.equal(seedKnown({ route: "0x00000000000000000000000000000000000000aa", salt: "0x1234" }).salt, "0x1234");
  // the page: no silent return in doPlan, a forced read after the check, the result and the read's progress under Now
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(!plan\) \{ setErr\(/);
  assert.match(page, /if \(acct\) \{ setErr\(acct\.reason/);
  assert.match(page, /setPlanCheck\(\{ deployed: r\.deployed, at: plan\.collisionCheck \}\);\n\s+\/\/[^\n]*\n\s+readGen\.current\+\+; inFlight\.current = false; setTimeout\(\(\) => void refreshRef\.current\?\.\(\), 0\);/);
  assert.match(page, /Starknet check passed \(\{planCheck\.at\}\)/);
  assert.match(page, /Reading the chains \(\{Math\.max/);
});

test("u77: facts land one by one and are remembered at once; routeCheck reads its 511 ids in one go; a host limit tries the next host", async () => {
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /const facts: Record<string, Fact> = new Proxy\(/);
  assert.match(io, /pend = setTimeout\(\(\) => \{ pend = null; ctx\.onProgress\?\.\(out\); \}, 250\);/);
  assert.match(io, /facts\["final-check"\] = unreadFact\(\{ done: true, green: g1 && g2 && g3/);
  assert.match(io, /if \(!facts\["final-check"\]\.green \|\| facts\["final-check"\]\.wait\) return out;/);
  assert.match(io, /facts\[id\] = unreadFact\(\{ done: true, green: v\.g, lines: v\.lines \}, v\.unread\)!;/);
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /proven: base, onProgress: keep \}, client\)/);
  assert.match(page, /if \(Object\.keys\(np\)\.length !== Object\.keys\(mem\)\.length\) \{ mem = np; writeProven\(pkey, np\); \}/);
  assert.match(page, /if \(Object\.keys\(mem\)\.length !== Object\.keys\(proven\)\.length\) setProven\(mem\);/);
  assert.match(page, /if \(plan && planCheck\?\.at && !planCheck\.refuse && !plan\.collisionCheck\) plan\.collisionCheck = planCheck\.at;/);
  // routeCheck: lanes + venues issued together (one multicall), and failed reads counted for the caller
  const { routeCheck } = await import("../lib/stockDeploy/routeCheck.mjs");
  let inFlight = 0, peak = 0, calls = 0;
  const slow = (v) => async () => { calls++; inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 1)); inFlight--; return v; };
  const ZERO = "0x0000000000000000000000000000000000000000";
  const r = new Proxy({}, { get: (_, k) => (k === "laneBuyImpl" ? (id) => slow(ZERO)() : k === "venue" ? (id) => slow({ router: ZERO, approveTarget: ZERO, kind: 0, enabled: false })() : async () => { throw new Error("HTTP 429"); }) });
  const unread = { n: 0 };
  await routeCheck("0x00000000000000000000000000000000000000aa", r, { unread, expect: "" }, () => {});
  assert.ok(peak >= 200, `lanes/venues issued together (peak ${peak})`);
  assert.ok(unread.n > 0, "failed reads are counted");
  // the transport: drpc's "ranges over 100 blocks are not supported on free plan" goes to the next host
  const { rhRequester } = await import("../lib/stockDeploy/rhTransport.mjs");
  const asked = [];
  const fetchImpl = async (u) => { asked.push(new URL(u).host); return u.includes("b.test") ? { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: 35, message: "ranges over 100 blocks are not supported on free plan" } }) } : { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: [] }) }; };
  const { request } = rhRequester(["https://b.test", "https://a.test"], { fetchImpl });
  assert.deepEqual(await request({ method: "eth_getLogs", params: [{}] }), []);
  assert.deepEqual(asked, ["b.test", "a.test"]);
});

test("u78: step 67 verifies in parts (Robinhood routes, Starknet heads, each of the 17), 6 at a time, each remembered; the door's 503 is retried", async () => {
  const { isProvenId, rememberProven, sanitizeProven } = await import("../lib/stockDeploy/machine.mjs");
  for (const id of ["w2v-routes", "w2v-head", "w2v-PLTR", "w2v-USDG"]) assert.ok(isProvenId(id), id);
  assert.ok(!isProvenId("w2v-"), "w2v- alone is not an id");
  const kept = sanitizeProven(rememberProven({}, { "w2v-PLTR": { done: true, green: true, lines: [] }, "w2v-TSM": { done: false, green: true, wait: true } }, "t"));
  assert.deepEqual(Object.keys(kept), ["w2v-PLTR"]);
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /await Promise\.all\(\[routesPart\(\), pool\(\["head", \.\.\.tickers\], 6, snPart\)\]\);/);
  assert.match(io, /if \(pv\(id\)\) facts\[id\] = pv\(id\)!;/);
  assert.match(io, /\$\{verified\}\/\$\{total\} routes verified on both chains/);
  // a part that could not be read leaves step 67 pending (read again), never red, never done
  assert.match(io, /if \(parts\.some\(\(p\) => !p \|\| p\.wait\)\) facts\["wave2-verify"\] = \{ done: false, green: true, wait: true, retry: true,/);
  assert.match(io, /else facts\["wave2-verify"\] = \{ done: true, green: parts\.every\(\(p\) => p\.done && p\.green\), lines: wl \};/);
  assert.match(io, /if \(r\.status === 429 \|\| r\.status === 503\) \{ await new Promise/);
  assert.match(io, /\/\[\?&\]debug=1\\b\/\.test\(window\.location\.search\)/);
});

test("u79: the first read on load uses the stored cache (it starts in the same render that loads it into state)", () => {
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  const i = page.indexOf("const refresh = useCallback");
  const body = page.slice(i, page.indexOf("refreshRef.current = refresh;", i));
  assert.match(body, /const base: Record<string, Fact> = \{ \.\.\.readProven\(pkey\)\.facts, \.\.\.proven \};\n\s+let mem = base;/);
  assert.ok(body.indexOf("const base") < body.indexOf("gatherFacts("), "the cache is merged before the read starts");
  assert.match(body, /proven: base, onProgress: keep \}, client\)/);
  assert.ok(!/[^.]proven, onProgress/.test(body), "never the bare state");
});

test("u80: Now starts from the cache, both unlock times with a countdown, setup folds away, wallet event rejections are caught", async () => {
  const { raiseFacts, RAISED_MIN } = await import("../lib/stockDeploy/machine.mjs");
  const nb = 1797427732n; // 2026-12-16 13:28:52 UTC
  const f = raiseFacts("USDG", 1_000_000_000n, [250_000_000_000n, 3600n, nb], nb - 3600n, 250_000_000_000n);
  assert.equal(f.apply.unlockAt, Number(nb));
  assert.equal(f.apply.wait, true);
  const page = readFileSync(new URL("../components/owner/StockDeployConsole.tsx", import.meta.url), "utf8");
  assert.match(page, /const knownFacts = \{ \.\.\.proven, \.\.\.\(derived\?\.facts \?\? \{\}\) \};\n\s+const state = deriveState\(\{ inputs, facts: knownFacts,/);
  assert.match(page, /\{cur && cur\.id !== "inputs" && !\(nothingKnown && rec\.route\) && \(/);
  assert.match(page, /\{unlocks\.map\(\(u\) => <li key=\{u\.t\}>\{u\.t\}: unlocks /);
  assert.match(page, /<details className="glass space-y-2 p-4" open=\{!setupDone\}>/);
  assert.match(page, /\{!setupDone && <div className="rounded-lg bg-white\/\[0\.03\] p-2">/);
  assert.match(page, /window\.addEventListener\("unhandledrejection", h\);/);
  // the countdown and the rejection test, run from the page source
  const grab = (name, end = ";\n") => page.slice(page.indexOf(`const ${name} = `) + `const ${name} = `.length, page.indexOf(end, page.indexOf(`const ${name} = `)) + end.length - 1);
  const countdown = new Function(`return ${grab("countdown", "\n};\n").replace(/\(ms: number\)/, "(ms)").replace(/;$/, "")}`)();
  assert.equal(countdown(0), "now");
  assert.equal(countdown(12 * 60_000 + 5), "12 min");
  assert.equal(countdown((26 * 60 + 5) * 60_000), "1 d 2 h 05 min");
  const isRej = new Function(`return ${grab("isWalletEventRejection").replace(/\(r: unknown\)/, "(r)").replace(/ as \{ code\?: unknown \}/, "").replace(/;$/, "")}`)();
  assert.equal(isRej({ code: 4100, message: "unauthorized" }), true);
  assert.equal(isRej(new Error("x")), false);
  assert.equal(isRej("x"), false);
});

// ───────────────────────── wave 3 (owner 2026-12-15): silver, gold, Anthropic ─────────────────────────
test("wave 3: the 19 first items are untouched; SLV, GLD and ANT sit beside them with their own salts, names and routers", async () => {
  const { W3, V1, routerOf, felt, byteArray } = await import("../lib/stockDeploy/snPlan.mjs");
  assert.deepEqual(W3.map((x) => x[0]), ["SLV", "GLD", "ANT"]);
  assert.deepEqual(W3.map((x) => x[1]), ["S-iShares Silver Trust", "S-SPDR Gold Trust", "S-Anthropic"]);
  assert.equal(V1.length, 17); assert.equal(PLAN.items.length, 19); assert.equal(PLAN.w3.length, 3);
  // the fixture TOMLs (the deployed plan) still match item for item: adding wave 3 moved nothing
  PLAN.items.forEach((it, k) => assert.equal(snTomlFile(it, `p/${snTomlName(it, k)}`).split("\n\n").slice(1).join("\n\n"), FX.tomls[snTomlName(it, k)].split("\n\n").slice(1).join("\n\n"), snTomlName(it, k)));
  const all = [...PLAN.items, ...PLAN.w3];
  assert.equal(new Set(all.map((x) => BigInt(x.address))).size, 22, "22 different Starknet addresses");
  assert.equal(new Set(all.filter((x) => x.ticker).map((x) => x.router.toLowerCase())).size, 20, "20 different routers");
  PLAN.w3.forEach((it, k) => {
    const [t, name, dec, token] = W3[k];
    assert.equal(it.ticker, t); assert.equal(getAddress(it.token), getAddress(token)); assert.equal(dec, 18);
    assert.equal(it.router, routerOf(R, token, ART.collateral.code));
    assert.deepEqual(it.calls.map((c) => c.fn), ["deploy_contract", "enroll_remote_routers", "set_destination_gas", "renounce_ownership"]);
    assert.equal(it.calls[0].calldata[1], felt(BigInt(PLAN.salt) + 16n + 17n + BigInt(k)), "salt continues after V1's");
    const cd = it.calls[0].calldata.join(",");
    assert.ok(cd.includes(byteArray(name).join(",")) && cd.includes(byteArray(`S-${t}`).join(",")), "name and symbol in the constructor");
    assert.ok(it.calls.slice(1).every((c) => c.to === it.address));
  });
});

test("wave 3: steps sign the right thing with the right wallet; the three S- tokens batch into one Starknet signature", async () => {
  const { WAVE3, isProvenId } = await import("../lib/stockDeploy/machine.mjs");
  assert.deepEqual(WAVE3, ["SLV", "GLD", "ANT"]);
  const steps = Object.fromEntries(stepList().map((s) => [s.id, s]));
  for (const [k, t] of WAVE3.entries()) {
    const it = PLAN.w3[k], cap = 1234n * 10n ** 18n;
    assert.equal(steps[`w3sn-${t}`].signer, "snOwner"); assert.equal(steps[`route-${t}`].signer, "owner"); assert.equal(steps[`share-${t}`].signer, "owner");
    const sn = buildTx(`w3sn-${t}`, INPUTS, F, ART);
    assert.deepEqual(sn.calls, walletCalls(it)); assert.equal(sn.expect, it.address);
    assert.equal(canSign(steps[`w3sn-${t}`], INPUTS, CTX_OWNER).ok, true);
    const rt = buildTx(`route-${t}`, INPUTS, { ...F, caps: { ...CAPS, [t]: cap } }, ART);
    assert.equal(rt.to, getAddress(R)); assert.equal(getAddress(rt.decoded.args.token), getAddress(it.token));
    assert.equal(BigInt(rt.decoded.args.snToken), BigInt(it.address)); assert.equal(rt.decoded.args.capacity, String(cap));
    assert.throws(() => buildTx(`route-${t}`, INPUTS, F, ART), /capacity is not known yet/, "no price read, no route");
    const sh = buildTx(`share-${t}`, INPUTS, { ...F, routers: { ...F.routers, [t]: it.router } }, ART);
    assert.equal(sh.to, GUARD); assert.equal(getAddress(sh.decoded.args.router), getAddress(it.router));
    for (const id of [`w3sn-${t}`, `route-${t}`, `share-${t}`]) assert.ok(isProvenId(id), id);
  }
  assert.ok(isProvenId("wave3-verify"));
  // everything before wave 3 done, nothing of wave 3 on chain: one batch of the three, calls = the single steps'
  const facts = {}; for (const id of STEP_IDS.slice(0, STEP_IDS.indexOf("w3sn-SLV"))) facts[id] = { done: true, green: true };
  for (const t of WAVE3) facts[`w3sn-${t}`] = { done: false, green: true };
  const record = sanitizeRecord({});
  const st = deriveState({ inputs: INPUTS, facts, record });
  assert.equal(st.current, "w3sn-SLV");
  const ids = snBatchIds(st, facts, record);
  assert.deepEqual(ids, ["w3sn-SLV", "w3sn-GLD", "w3sn-ANT"]);
  assert.deepEqual(buildSnBatch(ids, INPUTS, F, ART).calls, PLAN.w3.flatMap((it) => walletCalls(it)));
  // the 2-day cap raises come after wave 3, so a raise still waiting never blocks the new assets
  assert.ok(STEP_IDS.indexOf("wave3-verify") < STEP_IDS.indexOf("raise-USDG"));
  // a sent record for a wave 3 step is kept (public hash only)
  assert.equal(sanitizeRecord({ sent: { "w3sn-GLD": { hash: "0x" + "ab".repeat(32), status: "sent", at: 1 } } }).sent["w3sn-GLD"].status, "sent");
});

test("wave 3: the route check counts wave 3 routes, and checks them like any other with wave3: true", async () => {
  const io = readFileSync(new URL("../lib/stockDeploy/io.ts", import.meta.url), "utf8");
  assert.match(io, /wave3: true/); assert.match(io, /facts\["wave3-verify"\] = unreadFact/);
  assert.match(io, /if \(cls === 0n\) \{ facts\[id\] = \{ done: false, green: true \}; return; \}/, "a read 'not deployed' is offered to the batch");
  const rc = readFileSync(new URL("../lib/stockDeploy/routeCheck.mjs", import.meta.url), "utf8");
  assert.match(rc, /const LIST = o\.wave3 \? W3 : V1, OTHER = o\.wave3 \? V1 : W3;/);
  assert.match(rc, /const it = o\.wave3 \? plan\.w3\?\.\[i\] : plan\.items\[i \+ 2\];/);
});
