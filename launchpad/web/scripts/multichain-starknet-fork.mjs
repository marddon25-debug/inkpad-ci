// Opt-in proof (not in npm test): the Starknet member of a multi-chain route on a local MAINNET FORK, against Hyperlane's
// real mainnet Mailbox, default ISM, protocol-fee hook and declared synthetic class, and Ekubo's real Core/Positions.
//   starknet-devnet --seed 0 --port 5081 --host 127.0.0.1 --accounts 4 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> --initial-balance 1000000000000000000000000
//   node --experimental-strip-types scripts/multichain-starknet-fork.mjs        (SN_FORK_RPC to override the port)
// Checks:
//   A. the APP's plan: copy address predicted -> spec with Starknet ext -> the hub's EVM routers -> ONE multicall
//      (deploy, enroll, gas, renounce) lands at the predicted address; checkStarknetMember passes on what the chain left;
//      afterwards nobody (the creator included) can enroll, change the ISM/hook or upgrade; a resend reverts.
//   B. delivery INTO a copy through the real Mailbox.process (a second copy whose ISM is Hyperlane's own noop ISM, since
//      the fork can't hold real validator signatures): an enrolled sender mints 1:1, an unenrolled one is refused,
//      and the checker names every way that copy is unsafe.
//   C. moving OUT: the app's moveOutCalls pay the protocol fee in STRK and dispatch through the real Mailbox.
// (Its own Ekubo pool was proven here too, 6/6, before the owner moved every chain to the oracle-anchored pool; removed.)
import { register, createRequire } from "node:module";
import assert from "node:assert/strict";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash } = require("starknet");
const SN = await import(`${WEB}/lib/multichain/starknet.ts`);
const C = await import(`${WEB}/lib/multichain/core.ts`);
const G = await import(`${WEB}/lib/generated/uniWarpHub.ts`);
const HC = await import(`${WEB}/lib/generated/hyperlaneCode.ts`);
const E = await import(`${WEB}/lib/starknet/encode.ts`);

const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5081/rpc";
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 600)); return j.result; };
const call = (to, fn, calldata = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: calldata.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: SN.normSn(accts[i].address), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [creator, stranger] = [mk(0), mk(1)];
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata.map(String) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e).slice(0, 400) }; }
};
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const net = "mainnet";
const W = SN.STARKNET_WARP[net];

// what the chain says about a copy, read the way the app's client does
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
async function readMember(addr, evm) {
  const classHash = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: addr }).catch(() => null);
  if (!classHash) return null;
  const [owner, ism, hook, mailbox, dec, name, symbol, domains, ts] = await Promise.all(["owner", "interchain_security_module", "get_hook", "mailbox", "decimals", "name", "symbol", "domains", "total_supply"].map((f) => call(addr, f).catch(() => null)));
  const routers = {}, gas = {};
  for (const d of evm) {
    const r = await call(addr, "routers", [d]).catch(() => null);
    routers[d] = r ? E.hexFelt(u256(r)) : null;
    const g = await call(addr, "destination_gas", [d]).catch(() => null);
    gas[d] = g ? u256(g) : null;
  }
  return {
    classHash, owner: owner?.[0] ?? null, ism: ism?.[0] ?? null, hook: hook?.[0] ?? null, mailbox: mailbox?.[0] ?? null,
    decimals: dec ? Number(dec[0]) : null, name: name ? E.decodeString(name) : null, symbol: symbol ? E.decodeString(symbol) : null,
    domains: domains ? domains.slice(1).map(Number) : null, routers, gas, totalSupply: ts ? u256(ts) : null,
  };
}

// ── A. the app's plan, end to end ──
const identity = { home: 8453, homeToken: "0x1111111111111111111111111111111111111111", deployer: "0x2222222222222222222222222222222222222222", name: "Fork Cat", symbol: "FCAT", decimals: 18, evm: [56, 8453] };
const RUN = Number(process.env.RUN_NONCE ?? Date.now() % 1_000_000); // a fresh address per run, so the same fork can rerun
const plan = SN.planCopy(net, identity, creator.addr, RUN);
const spec = C.buildSpec({ home: identity.home, token: identity.homeToken, name: identity.name, symbol: identity.symbol, decimals: 18, deployer: identity.deployer }, identity.evm,
  [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], G.HUB_MAINNET_CHAINS.map((c) => c.domain));
const routers = C.hubRouterAddresses(spec, G.HUB_MAINNET_CHAINS, G.HUB_MAINNET, HC.HYP_COLLATERAL_CODE, HC.HYP_SYNTHETIC_CODE);
const setup = SN.copySetupCalls(plan, spec.home, routers);
const r1 = await exec(creator, setup);
check("A1 setup multicall (deploy + enroll + gas + renounce) succeeds", r1.ok, r1.ok ? `fee ${Number(BigInt(r1.rc.actual_fee.amount)) / 1e18} ${r1.rc.actual_fee.unit}` : r1.reason);
const deployed = r1.ok ? r1.rc.events.find((e) => BigInt(e.from_address) === BigInt(W.udc)) : null;
check("A2 the UDC deployed at the predicted address", !!deployed && BigInt(deployed.data[0]) === BigInt(plan.address), plan.address);
const read = await readMember(plan.address, spec.evm);
const problems = SN.checkStarknetMember(read, { net, home: spec.home, name: spec.name, symbol: spec.symbol, decimals: 18, routers, maxSupply: 0n });
check("A3 checkStarknetMember passes on the chain's state", problems.length === 0, problems.join(" | "));
check("A4 class = Hyperlane's declared synthetic, owner 0, ISM = mailbox default, hook = the mailbox's default hook", read && BigInt(read.classHash) === BigInt(W.syntheticClass) && BigInt(read.owner) === 0n && BigInt(read.ism) === 0n && BigInt(read.hook) === BigInt((await call(W.mailbox, "get_default_hook"))[0]));
const fee = u256(await call(plan.address, "quote_gas_payment", [8453]));
check("A5 moving out quotes the mailbox's protocol fee", fee > 0n, `${Number(fee) / 1e18} STRK`);
for (const [n, calls] of [
  ["enroll a router", [{ contract_address: plan.address, entry_point: "enroll_remote_router", calldata: ["0x1", "0x1", "0x0"] }]],
  ["set its ISM", [{ contract_address: plan.address, entry_point: "set_interchain_security_module", calldata: ["0x1"] }]],
  ["set its hook", [{ contract_address: plan.address, entry_point: "set_hook", calldata: ["0x1"] }]],
  ["upgrade it", [{ contract_address: plan.address, entry_point: "upgrade", calldata: [W.syntheticClass] }]],
  ["set its gas", [{ contract_address: plan.address, entry_point: "set_destination_gas", calldata: ["0x1", "0x0", "0x2105", "0x0", "0x0"] }]],
]) {
  const r = await exec(creator, calls);
  check(`A6 after renounce the creator can't ${n}`, !r.ok, /0x43616c6c6572206973206e6f7420746865206f776e6572|Caller is not the owner/.test(r.reason) ? "Caller is not the owner" : "reverted");
}
const r2 = await exec(creator, setup);
check("A7 a second send of the setup reverts (address taken), nothing changes", !r2.ok && SN.checkStarknetMember(await readMember(plan.address, spec.evm), { net, home: spec.home, name: spec.name, symbol: spec.symbol, decimals: 18, routers, maxSupply: 0n }).length === 0);
check("A8 the same salt from another account is another address (unique deploy)", SN.planCopy(net, identity, stranger.addr, RUN).address !== plan.address);

// ── B. delivery into a copy through the real Mailbox.process ──
const NOOP_ISM = "0x00f03447966e8d9b740e0b1a36761df5913ef8320057885b45082e15ab6820e5"; // registry noopIsm (mainnet)
const tPlan = SN.planCopy(net, { ...identity, name: "Fork Cat T" }, creator.addr, RUN);
const tCtor = SN.copyCtor(net, { name: "Fork Cat T", symbol: "FCAT", decimals: 18 }, creator.addr);
tCtor[tCtor.length - 2] = NOOP_ISM; // ism
const tAddr = SN.copyAddress(net, creator.addr, tPlan.salt, tCtor);
const tSetup = SN.copySetupCalls({ ...tPlan, ctor: tCtor, address: tAddr }, spec.home, routers).slice(0, 3); // keep the owner
const rb = await exec(creator, tSetup);
check("B0 a test copy with Hyperlane's noop ISM deploys", rb.ok, rb.reason);
const nonce = 4242 + RUN;
const bytesOf = (hex) => { const b = Buffer.from(hex.replace(/^0x/, ""), "hex"); const w = []; for (let i = 0; i < b.length; i += 16) w.push("0x" + b.subarray(i, i + 16).toString("hex")); return [E.hexFelt(b.length), E.hexFelt(w.length), ...w]; };
const body = (recipient, amount) => bytesOf(BigInt(recipient).toString(16).padStart(64, "0") + amount.toString(16).padStart(64, "0"));
const message = (sender, recipient, amount, n = nonce) => ["0x3", E.hexFelt(n), E.hexFelt(8453), ...E.u256(BigInt(sender)), E.hexFelt(W.domain), ...E.u256(BigInt(tAddr)), ...body(recipient, amount)];
const AMT = 1000n * 10n ** 18n;
const rp = await exec(stranger, [{ contract_address: W.mailbox, entry_point: "process", calldata: ["0x0", "0x0", ...message(routers[8453], creator.addr, AMT)] }]);
const bal = async (tok, who) => u256(await call(tok, "balance_of", [who]));
check("B1 Mailbox.process from the enrolled Base router mints 1:1 to the recipient", rp.ok && (await bal(tAddr, creator.addr)) === AMT, rp.reason);
const rq = await exec(stranger, [{ contract_address: W.mailbox, entry_point: "process", calldata: ["0x0", "0x0", ...message("0x" + "33".repeat(20), creator.addr, AMT, nonce + 1)] }]);
check("B2 a sender that isn't the enrolled router is refused", !rq.ok && (await bal(tAddr, creator.addr)) === AMT);
const rr = await exec(stranger, [{ contract_address: W.mailbox, entry_point: "process", calldata: ["0x0", "0x0", ...message(routers[8453], creator.addr, AMT)] }]);
check("B3 the same message twice is refused (replay)", !rr.ok && (await bal(tAddr, creator.addr)) === AMT);
const tp = SN.checkStarknetMember(await readMember(tAddr, spec.evm), { net, home: spec.home, name: "Fork Cat T", symbol: "FCAT", decimals: 18, routers, maxSupply: 0n });
check("B4 the checker names the unsafe copy: owner, ISM, supply", tp.some((x) => /owner/.test(x)) && tp.some((x) => /security module/.test(x)) && tp.some((x) => /More copies/.test(x)), tp.join(" | "));
check("B5 ... and the production copy's real default ISM path is the mailbox's (0 = default)", BigInt(read.ism) === 0n && BigInt((await call(W.mailbox, "recipient_ism", E.u256(BigInt(plan.address))))[0]) === BigInt((await call(W.mailbox, "get_default_ism"))[0]));

// ── C. moving out ──
const strkBefore = await bal(W.feeToken, creator.addr);
const tFee = u256(await call(tAddr, "quote_gas_payment", [8453]));
const out = SN.moveOutCalls(net, tAddr, 8453, C.toBytes32(identity.deployer), 100n * 10n ** 18n, tFee);
const rc = await exec(creator, out);
const strkAfter = await bal(W.feeToken, creator.addr);
const dispatched = rc.ok && rc.rc.events.some((e) => BigInt(e.from_address) === BigInt(W.mailbox));
const actualFee = rc.ok && rc.rc.actual_fee.unit === "FRI" ? BigInt(rc.rc.actual_fee.amount) : 0n;
check("C1 moving out burns, pays the STRK protocol fee and dispatches through the Mailbox", rc.ok && dispatched && (await bal(tAddr, creator.addr)) === AMT - 100n * 10n ** 18n && strkBefore - strkAfter - actualFee === tFee, rc.reason || `fee ${Number(tFee) / 1e18} STRK`);
const rcLow = await exec(creator, SN.moveOutCalls(net, tAddr, 8453, C.toBytes32(identity.deployer), 1n, tFee - 1n));
check("C2 underpaying the fee reverts", !rcLow.ok);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
console.log(JSON.stringify({ forkBlock: process.env.FORK_BLOCK ?? null, copy: plan.address, setupFee: r1.ok ? r1.rc.actual_fee : null, moveOutFee: Number(tFee) / 1e18 }));
process.exit(failed.length ? 1 : 0);
