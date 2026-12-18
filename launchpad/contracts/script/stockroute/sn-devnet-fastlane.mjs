#!/usr/bin/env node
// STARKPad stocks fast lane: the launch-gate fork proofs of docs/audit/STOCKS_AUDIT_FAST_CONTRACTS.md section 6, Starknet
// side, on a LOCAL Starknet MAINNET FORK (starknet-devnet). Read-only on mainnet: every transaction goes to the local
// devnet. Only the escrow class is declared (on the devnet); every other class is the one already declared on mainnet.
//
//   starknet-devnet --seed 7 --port 5097 --accounts 6 --fork-network https://starknet-rpc.publicnode.com \
//     --fork-block <head-5> --initial-balance 1000000000000000000000000
//   node script/stockroute/sn-devnet-fastlane.mjs --predict [--rh rh.json]        addresses + the P3 order id, sends nothing
//   node script/stockroute/sn-devnet-fastlane.mjs [--rh rh.json] [--out out.json]  the proofs (SN_FORK_RPC overrides the devnet)
//
// rh.json (written by the Robinhood fork phase, optional): { route, router, rhStock, sellBox, buyMessage, buyMessageId }.
//   route / router: the anvil fork's RhStockRoute and its NVDA collateral router (the S- token enrolls that router);
//   buyMessage: the message RhSolverDesk.buyAndLock dispatched on the Robinhood fork for this script's P3 order id
//   (bytes, 0x-hex). Without it P3 uses a message in the collateral router's format, from the same router address.
//
// What cannot be done on a fork, and is therefore NOT claimed here: a message signed by Robinhood's real validators for
// a NEW lock (only Hyperlane's validators can sign; they sign real Robinhood messages only). The S- token is therefore
// minted while its ISM is a 1/1 test ISM, then switched to the plan's 3/4 Robinhood ISM and renounced BEFORE the escrow
// is deployed: the escrow's constructor then reads exactly what it reads on mainnet (class, owner 0, the pinned ISM).
// Accounts (devnet predeployed): 0 owner/deployer, 1 guardian, 2 pauser (also the stranger relayer), 3 hot solver,
// 4 cold address, 5 user. USDC comes from an impersonated mainnet holder (devnet only).
import { register, registerHooks, createRequire } from "node:module";
registerHooks({ resolve(s, c, nx) { if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true }; if (s === "next/server") return nx("next/server.js", c); return nx(s, c); } });
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
const WEB = new URL("../../../web", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, ec } = require("starknet");
const { keccak256, encodePacked, pad, toHex, concat, slice } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const SNL = await import(`${WEB}/lib/multichain/starknet.ts`);
const A = await import(`${WEB}/lib/starknet/stockFastAbi.ts`);

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1] === undefined || arr[i + 1].startsWith("--") ? true : arr[i + 1]]] : a), []));
const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5097/rpc";
const SCRATCH = process.env.FAST_SCRATCH || "/private/tmp/claude-501/s/145277906327/scratchpad/fast";
mkdirSync(`${SCRATCH}/plan`, { recursive: true });
const RHX = typeof args.rh === "string" && existsSync(args.rh) ? JSON.parse(readFileSync(args.rh, "utf8")) : {};
const SN_DOMAIN = 358974494, RH_DOMAIN = 4663;
const W = SNL.STARKNET_WARP.mainnet;
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const STARKPAD = "0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const USDC_HOLDER = "0x3fc2b5ed7568298430385af394c888bf09f6560ba611eddc56dea278bfdb607"; // a mainnet account holding USDC (read 2026-12-11)
const CLS = { messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639", synthetic: W.syntheticClass, protocolFee: "0x581b6e9286bdf7d09e9fe31ead26d567ae08740641baac61133fad117738318" };
const PINNED_CLASS = "0x225e8e91013a8ae48ef15e781fd285c46db6d2450e1e41a0671e207795e8bf9";
const MERKLE_HOOK = "0x03ef761dcfda2295d2f5e7b698df51d380162cbe1cfa5b1f48fba963808f51f1";
const RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842"];
const NVDA_RH = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const FAKE_ROUTE = "0x00000000000000000000000000000000000c0FFE";
// fixed, so every address and the P3 order id are known before anything is sent (UDC unique: deployer + salt + ctor)
const SALT = { testIsm: 0x5f11a7e0n, token: 0x5f11a7e1n, badToken: 0x5f11a7e2n, badIsm: 0x5f11a7e3n };
const TEST_VALIDATOR_KEY = "0x" + "11".repeat(32); // a throwaway key that signs only on this devnet (it is NOT a validator of anything real)
const testVal = privateKeyToAccount(TEST_VALIDATOR_KEY);
const QUOTE_PK = "0x" + "07".repeat(31); // the fork's quote key (devnet only; a real deploy generates its own)

const n = (x) => BigInt(x);
const felt = (x) => "0x" + n(x).toString(16);
const u256of = (r, i = 0) => n(r[i]) + (n(r[i + 1]) << 128n);
// the fork reads mainnet state lazily through a public node; its throttling surfaces as "forking origin" errors: retry
const UPSTREAM = /forking origin|429|Too Many|rate limit/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raw = async (method, params = {}) => {
  for (let k = 0; ; k++) {
    const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (j.error && UPSTREAM.test(JSON.stringify(j.error)) && k < 6) { await sleep(3_000 * (k + 1)); continue; }
    if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 900));
    return j.result;
  }
};
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: felt(to), entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => felt(x)) }, block_id: "latest" });
if (!args.predict && !args["no-restart"]) await raw("devnet_restart", {}); // every run starts from the fork block (fixed addresses)
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: felt(accts[i].address), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [owner, guardian, pauser, hot, cold, user] = [0, 1, 2, 3, 4, 5].map(mk);
const stranger = pauser;
function why(msg) {
  const words = [...new Set((msg.match(/0x[0-9a-fA-F]{6,62}/g) ?? []).map((h) => {
    const b = Buffer.from(h.slice(2).padStart(h.length % 2 ? h.length - 1 : h.length - 2, "0"), "hex");
    const t = b.toString("latin1").replace(/^\0+/, "");
    return /^[\x20-\x7e]{4,}$/.test(t) ? t : null;
  }).filter(Boolean))].filter((w) => !/^(ENTRYPOINT_FAILED|argent\/multicall-failed)$/.test(w));
  return words.length ? `revert: ${words.join(" / ")}` : msg.slice(-300);
}
const toCalls = (calls) => calls.map((c) => ({ contractAddress: felt(c.to ?? c.contract_address), entrypoint: c.fn ?? c.entry_point, calldata: (c.cd ?? c.calldata).map((x) => felt(x)) }));
const exec = async (who, calls) => {
  for (let k = 0; k < 6; k++) {
    const x = await exec1(who, calls);
    if (x.ok || !UPSTREAM.test(x.raw ?? "")) return x;
    await sleep(3_000 * (k + 1));
  }
  return exec1(who, calls);
};
const exec1 = async (who, calls) => {
  try {
    const r = await who.a.execute(toCalls(calls), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ? why(rc.revert_reason) : "", rc, tx: r.transaction_hash, raw: rc.revert_reason ?? "" };
  } catch (e) { return { ok: false, reason: why(String(e?.message ?? e)), raw: String(e?.message ?? e) }; }
};
/** Devnet impersonation (fork mode): send as a mainnet account without its key. Devnet skips the account's validation. */
async function asHolder(address, calls) {
  await raw("devnet_impersonateAccount", { account_address: address });
  await raw("devnet_mint", { address, amount: 1e20, unit: "FRI" });
  const nonce = await raw("starknet_getNonce", { block_id: "latest", contract_address: address });
  const big = (amt) => ({ max_amount: felt(amt), max_price_per_unit: felt(10n ** 12n) });
  const tx = { type: "INVOKE", version: "0x3", sender_address: felt(address), calldata: (await import(`${WEB}/lib/server/starknet/sim.ts`)).executeCalldata(calls.map((c) => ({ contract_address: felt(c.to), entry_point: c.fn, calldata: c.cd.map((x) => felt(x)) }))), signature: [], nonce, resource_bounds: { l1_gas: big(100_000n), l1_data_gas: big(100_000n), l2_gas: { max_amount: felt(2_000_000_000n), max_price_per_unit: felt(10n ** 10n) } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" };
  const r = await raw("starknet_addInvokeTransaction", { invoke_transaction: tx });
  const rc = await provider.waitForTransaction(r.transaction_hash);
  await raw("devnet_stopImpersonateAccount", { account_address: address }).catch(() => {});
  return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ? why(rc.revert_reason) : "", rc };
}
const results = [];
const proofs = {};
const check = (name, ok, extra = "") => {
  results.push({ name, ok: !!ok });
  const line = `${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`;
  console.log(line);
  const p = name.match(/^(P\d+[a-z]?)/)?.[1];
  if (p) (proofs[p] ??= []).push(line);
  return !!ok;
};
const note = (s) => console.log(`  ${s}`);
const udcAddress = (deployer, classHash, salt, ctor) => felt(hash.calculateContractAddressFromHash(hash.computePedersenHash(felt(deployer), felt(salt)), classHash, ctor, W.udc));
const udcCall = (classHash, salt, ctor) => ({ to: W.udc, fn: "deploy_contract", cd: [classHash, felt(salt), "0x1", felt(ctor.length), ...ctor] });
const at = async (a) => n(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: felt(a) }).catch(() => "0x0"));
const bal = async (token, a) => u256of(await call(token, "balance_of", [a]));
const head = async () => raw("starknet_getBlockWithTxHashes", { block_id: "latest" });

// ── Hyperlane encodings (as sn-devnet-routeb.mjs) ──
const hexN = (v, bytes) => n(v).toString(16).padStart(bytes * 2, "0");
const packed = (m) => "0x" + hexN(m.version, 1) + hexN(m.nonce, 4) + hexN(m.origin, 4) + hexN(m.sender, 32) + hexN(m.destination, 4) + hexN(m.recipient, 32) + m.body.slice(2);
const bytesOf = (h) => { const b = Buffer.from(h.replace(/^0x/, ""), "hex"); const w = []; for (let i = 0; i < b.length; i += 16) { const c = Buffer.alloc(16); b.subarray(i, i + 16).copy(c); w.push("0x" + c.toString("hex")); } return [b.length, w.length, ...w]; };
const msgCd = (m) => [m.version, m.nonce, m.origin, ...E.u256(n(m.sender)), m.destination, ...E.u256(n(m.recipient)), ...bytesOf(m.body)];
const parseMessage = (h) => { const b = h.replace(/^0x/, ""); return { version: parseInt(b.slice(0, 2), 16), nonce: parseInt(b.slice(2, 10), 16), origin: parseInt(b.slice(10, 18), 16), sender: "0x" + b.slice(18, 82), destination: parseInt(b.slice(82, 90), 16), recipient: "0x" + b.slice(90, 154), body: "0x" + b.slice(154) }; };
const digestInner = (origin, merkleHook, root, index, id) => keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [keccak256(encodePacked(["uint32", "bytes32", "string"], [origin, merkleHook, "HYPERLANE"])), root, index, id]));
const tokenBody = (to, amount) => "0x" + hexN(to, 32) + hexN(amount, 32);
async function testMeta(m) {
  const id = keccak256(packed(m));
  const root = keccak256(toHex("root-" + m.nonce)), index = m.nonce;
  const mh = pad(MERKLE_HOOK, { size: 32 });
  const sig = await testVal.signMessage({ message: { raw: digestInner(m.origin, mh, root, index, id) } });
  return { id, meta: "0x" + mh.slice(2) + root.slice(2) + hexN(index, 4) + sig.slice(2) };
}
function dispatched(rc) {
  const ev = rc.events.find((e) => n(e.from_address) === n(W.mailbox) && n(e.keys[0]) === n(hash.getSelectorFromName("Dispatch")));
  if (!ev) return null;
  const d = ev.data; let i = 5;
  const version = Number(d[i++]), nonce = Number(d[i++]), origin = Number(d[i++]);
  const sender = pad(toHex(n(d[i]) + (n(d[i + 1]) << 128n)), { size: 32 }); i += 2;
  const destination = Number(d[i++]);
  const recipient = pad(toHex(n(d[i]) + (n(d[i + 1]) << 128n)), { size: 32 }); i += 2;
  const size = Number(d[i++]), k = Number(d[i++]);
  const words = d.slice(i, i + k).map((w) => pad(toHex(n(w)), { size: 16 }));
  const body = size === 0 ? "0x" : slice(concat(words), 0, size);
  const m = { version, nonce, origin, sender, destination, recipient, body };
  return { ...m, message: packed(m), id: keccak256(packed(m)) };
}

// ═════════════ addresses (all deterministic) ═════════════
const route = RHX.route ?? FAKE_ROUTE;
const planOut = `${SCRATCH}/plan/sn-plan-fast.json`;
execFileSync("node", [`${CONTRACTS}/script/stockroute/sn-deploy-plan.mjs`, "--deployer", owner.addr, "--route", route, "--out", planOut, "--offline"], { stdio: "ignore" });
const plan = JSON.parse(readFileSync(planOut, "utf8"));
const nvdaItem = plan.items.find((x) => x.ticker === "NVDA");
const router = RHX.router ?? nvdaItem.router;
const testIsmCtor = [owner.addr, "0x1", felt(testVal.address), "0x1"];
const testIsm = udcAddress(owner.addr, CLS.messageIdMultisig, SALT.testIsm, testIsmCtor);
// the plan's NVDA constructor, with the ISM replaced by the test ISM (only for the minting phase; switched back below)
const planCtor = nvdaItem.calls[0].calldata.slice(4);
const ismIx = planCtor.findIndex((x) => n(x) === n(plan.snRhIsm));
const tokenCtor = planCtor.map((x, k) => (k === ismIx ? testIsm : x));
const sToken = udcAddress(owner.addr, CLS.synthetic, SALT.token, tokenCtor);
const devPlan = { ...plan, items: [plan.items[0], plan.items[1], { ...nvdaItem, address: sToken, router }] };
const devPlanPath = `${SCRATCH}/plan/sn-plan-fast-devnet.json`;
writeFileSync(devPlanPath, JSON.stringify(devPlan, null, 2));
const escrowArgs = ["--plan", devPlanPath, "--deployer", owner.addr, "--owner", owner.addr, "--guardian", guardian.addr, "--pauser", pauser.addr, "--fee-recipient", owner.addr, "--sweep-recipient", owner.addr, "--tickers", "NVDA"];
const escrowPlanOff = `${SCRATCH}/plan/sn-escrow-plan-offline.json`;
execFileSync("node", [`${CONTRACTS}/script/stockroute/sn-escrow-plan.mjs`, ...escrowArgs, "--offline", "--out", escrowPlanOff], { stdio: "ignore" });
const EP = JSON.parse(readFileSync(escrowPlanOff, "utf8"));
const escrow = EP.address;
// P3's order: fixed fields, opened at T0 (devnet clock), deadline T0 + 150
const forkTs = Number((await head()).timestamp);
const T0 = Number(args.t0 ?? (Math.floor(forkTs / 1000) * 1000 + 7_200));
const order3 = { side: 1, user: user.addr, solver: hot.addr, token: sToken, amountIn: 5_000_000n, minOut: 20_000_000_000_000_000n, maxFeeBps: 50, deadline: BigInt(T0 + 150), nonce: "0x5f11a7e0000000000000000000000000000000000000000000000000003", quoteId: "0x5f11a7e0000000000000000000000000000000000000000000000000004" };
const orderId3 = A.orderId(escrow, order3);
const summary = { devnet: DEV, forkTs, T0, route, router, rhStock: NVDA_RH, snRhIsm: plan.snRhIsm, zeroFeeHook: plan.zeroFeeHook, testIsm, sToken, escrow, classHash: EP.classHash, orderId3, tag3: felt(n(orderId3) & A.TAG_MASK), solver: hot.addr, user: user.addr, owner: owner.addr, guardian: guardian.addr, pauser: pauser.addr, cold: cold.addr };
if (args.predict) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

console.log(`devnet ${DEV} (fork of Starknet mainnet at block ${(await raw("starknet_blockNumber")) }), escrow will be ${escrow}`);
check("P0 the fork is Starknet mainnet (chain id SN_MAIN, Hyperlane mailbox with the merkle tree hook)", (await raw("starknet_chainId")) === A.SN_MAIN_CHAIN_ID && n((await call(W.mailbox, "get_required_hook"))[0]) === n(MERKLE_HOOK));

// ═════════════ route B Starknet side: the plan's ISM and hook, executed as is ═════════════
for (const it of [plan.items[0], plan.items[1]]) {
  const r = await exec(owner, it.calls.map((c) => ({ to: c.to, fn: c.fn, cd: c.calldata })));
  if (!r.ok) { console.log(`FATAL plan item ${it.what}: ${r.reason}`); process.exit(1); }
}
check("P5.0 the route B plan's SnRhIsm (4 Robinhood validators, 3 of 4, renounced) and ZeroFeeHook exist at their predicted addresses",
  (await at(plan.snRhIsm)) === n(CLS.messageIdMultisig) && (await at(plan.zeroFeeHook)) === n(CLS.protocolFee));

// ═════════════ S-NVDA: mint phase (test ISM), then the production wiring ═════════════
let r = await exec(owner, [udcCall(CLS.messageIdMultisig, SALT.testIsm, testIsmCtor)]);
r = r.ok ? await exec(owner, [udcCall(CLS.synthetic, SALT.token, tokenCtor), ...nvdaItem.calls.slice(1, 3).map((c) => ({ to: sToken, fn: c.fn, cd: c.fn === "enroll_remote_routers" ? ["0x1", felt(RH_DOMAIN), "0x1", ...E.u256(n(router))] : c.calldata }))]) : r;
if (!r.ok || (await at(sToken)) !== n(CLS.synthetic)) { console.log(`FATAL token deploy: ${r.reason}`); process.exit(1); }
let nonce = 7_000_000;
async function deliverFromRouter(to, amount, o = {}) {
  const m = o.message ? parseMessage(o.message) : { version: 3, nonce: nonce++, origin: RH_DOMAIN, sender: pad(router, { size: 32 }), destination: SN_DOMAIN, recipient: sToken, body: tokenBody(to, amount) };
  const { id, meta } = await testMeta(m);
  const x = await exec(stranger, [{ to: W.mailbox, fn: "process", cd: [...bytesOf(meta), ...msgCd(m)] }]);
  return { ...x, m, id };
}
const S = (x) => x * 10n ** 18n;
const mints = [await deliverFromRouter(user.addr, S(2n)), await deliverFromRouter(hot.addr, S(6n))];
check("P7.0 mint phase: the mainnet mailbox's process mints S-NVDA from the router's messages (user 2, hot 6 shares)", mints.every((x) => x.ok) && (await bal(sToken, user.addr)) === S(2n) && (await bal(sToken, hot.addr)) === S(6n), mints.map((x) => x.reason).join(" "));

// P3's message: the desk's lock for orderId3 (from the Robinhood fork if given) delivered by a STRANGER relayer
let p3msg = RHX.buyMessage ?? null, p3minted;
if (p3msg) {
  const pm = parseMessage(p3msg);
  p3minted = n("0x" + pm.body.slice(66, 130));
  check("P1a the Robinhood fork's buyAndLock message is the collateral router's format: router -> S-NVDA, body = solver | amount, amount ends in the order's 40-bit tag",
    pm.origin === RH_DOMAIN && pm.destination === SN_DOMAIN && n(pm.sender) === n(router) && n(pm.recipient) === n(sToken) && n("0x" + pm.body.slice(2, 66)) === n(hot.addr) && A.tagOk(orderId3, p3minted) && pm.body.length === 130,
    `nonce ${pm.nonce}, amount ${p3minted}, body ${(pm.body.length - 2) / 2} bytes`);
} else {
  p3minted = A.lockable(orderId3, 27_000_000_000_000_000n);
  note(`no --rh buyMessage: P3 uses a collateral-router-format message for ${p3minted} (tag ok ${A.tagOk(orderId3, p3minted)})`);
}
const p3 = await deliverFromRouter(hot.addr, p3minted, { message: p3msg });
const idJs = p3.id;
const delivered3 = n((await call(W.mailbox, "delivered", E.u256(n(idJs))))[0]) === 1n;
check("P3a a stranger relays the lock message first: mailbox.process succeeds, delivered(id) = true for the id computed off chain (keccak of the packed message)", p3.ok && delivered3, p3.reason || `id ${idJs}`);
if (RHX.buyMessageId) check("P1b the Robinhood fork's DispatchId equals the id the Starknet mailbox marks delivered", n(RHX.buyMessageId) === n(idJs), `${RHX.buyMessageId} vs ${idJs}`);

// switch to the production ISM and renounce (what the plan's multicall does in one go on mainnet)
r = await exec(owner, [{ to: sToken, fn: "set_interchain_security_module", cd: [plan.snRhIsm] }, { to: sToken, fn: "renounce_ownership", cd: [] }]);
check("P5.1 S-NVDA wired as the plan wires it: ISM = SnRhIsm, owner 0, router for 4663 = the route's NVDA router, 18 decimals",
  r.ok && n((await call(sToken, "interchain_security_module"))[0]) === n(plan.snRhIsm) && n((await call(sToken, "owner"))[0]) === 0n && u256of(await call(sToken, "routers", [RH_DOMAIN])) === n(router) && Number((await call(sToken, "decimals"))[0]) === 18, r.reason);

// ═════════════ P2 (signature half): the pinned ISM against REAL Robinhood validator signatures ═════════════
const fx = JSON.parse(readFileSync(`${CONTRACTS}/test/stockroute/fixtures/rh-msg-sigs.json`, "utf8"));
const rhMsg = parseMessage(fx.message);
const sigOf = (v) => fx.checkpoints[v.toLowerCase()];
const cp0 = sigOf(RH_VALIDATORS[0]);
const headM = cp0.merkleHook.slice(2) + cp0.root.slice(2) + hexN(cp0.index, 4);
const metaWith = (sigs) => "0x" + headM + sigs.map((s) => s.slice(2)).join("");
const sig = (v) => sigOf(v).signature;
const verify = async (meta, m) => { try { return n((await call(plan.snRhIsm, "verify", [...bytesOf(meta), ...msgCd(m)]))[0]) === 1n; } catch { return false; } };
const otherMsg = { ...rhMsg, nonce: rhMsg.nonce + 1 };
check("P2a SnRhIsm (the escrow's ISM) accepts 3 real Robinhood validator signatures of a real Robinhood message", await verify(metaWith(RH_VALIDATORS.slice(0, 3).map(sig)), rhMsg), `message ${fx.messageId.slice(0, 18)}.. origin tx ${fx.originTx.slice(0, 14)}..`);
check("P2b refused: only 2 signatures", !(await verify(metaWith(RH_VALIDATORS.slice(0, 2).map(sig)), rhMsg)));
check("P2c refused: one signature repeated three times", !(await verify(metaWith([sig(RH_VALIDATORS[0]), sig(RH_VALIDATORS[0]), sig(RH_VALIDATORS[0])]), rhMsg)));
check("P2d refused: the same 3 signatures for another message (signature swapped for another message's)", !(await verify(metaWith(RH_VALIDATORS.slice(0, 3).map(sig)), otherMsg)));

// ═════════════ P5 + P10 + P12a: the escrow, declared and deployed from the owner's plan ═════════════
const sierra = JSON.parse(readFileSync(`${CONTRACTS}/starknet/stock_escrow/target/dev/stock_escrow_StockEscrow.contract_class.json`, "utf8"));
const casm = JSON.parse(readFileSync(`${CONTRACTS}/starknet/stock_escrow/target/dev/stock_escrow_StockEscrow.compiled_contract_class.json`, "utf8"));
const localHash = felt(hash.computeContractClassHash(sierra));
let declared = null;
try { const d = await owner.a.declare({ contract: sierra, casm }, { tip: 0n }); await provider.waitForTransaction(d.transaction_hash); declared = d.class_hash; }
catch (e) { if (/already declared/i.test(String(e.message))) declared = localHash; else note(`declare: ${why(String(e.message))}`); }
check("P5.2 the built class is the pinned audited class and declares on the fork", localHash === felt(PINNED_CLASS) && declared && n(declared) === n(PINNED_CLASS), `local ${localHash}, declared ${declared}`);
// online plan (reads everything the constructor reads, on the fork; Robinhood reads need RH_RPC = the anvil fork)
const escrowPlan = `${SCRATCH}/plan/sn-escrow-plan.json`;
let planText = "";
const rhRpc = process.env.RH_FORK_RPC;
try {
  planText = execFileSync("node", [`${CONTRACTS}/script/stockroute/sn-escrow-plan.mjs`, ...escrowArgs, ...(rhRpc ? [] : ["--offline"]), "--out", escrowPlan], { env: { ...process.env, SN_RPC: DEV, ...(rhRpc ? { RH_RPC: rhRpc } : {}) }, encoding: "utf8" });
} catch (e) { planText = String(e.stdout ?? "") + String(e.stderr ?? e.message); }
const EPL = existsSync(escrowPlan) ? JSON.parse(readFileSync(escrowPlan, "utf8")) : null;
check(`P12a sn-escrow-plan.mjs ${rhRpc ? "ONLINE against both forks" : "(--offline: no Robinhood fork given)"} prints the plan for this escrow`, !!EPL && EPL.address === escrow && (!rhRpc || /all passed/.test(EPL.read)), (EPL?.read ?? planText.split("\n").find((l) => /REFUSED/.test(l)) ?? "").slice(0, 200));
// P10: simulate the plan's UDC call, then send it
const dc = EPL.deployCall;
const sim = await raw("starknet_simulateTransactions", { block_id: "latest", simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"], transactions: [{ type: "INVOKE", version: "0x3", sender_address: owner.addr, calldata: (await import(`${WEB}/lib/server/starknet/sim.ts`)).executeCalldata([{ contract_address: dc.to, entry_point: dc.fn, calldata: dc.calldata }]), signature: [], nonce: await raw("starknet_getNonce", { block_id: "latest", contract_address: owner.addr }), resource_bounds: { l1_gas: { max_amount: "0x0", max_price_per_unit: "0x0" }, l1_data_gas: { max_amount: "0x0", max_price_per_unit: "0x0" }, l2_gas: { max_amount: "0x2540be400", max_price_per_unit: "0x0" } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" }] });
const simAddr = sim?.[0]?.transaction_trace?.execute_invocation?.calls?.[0]?.result?.[0] ?? sim?.[0]?.transaction_trace?.execute_invocation?.result?.[2];
check("P10 starknet_simulateTransactions of the plan's UDC call deploys at the plan's predicted address", simAddr && n(simAddr) === n(escrow), `simulated ${simAddr}, plan ${escrow}`);
// P5 negatives before the real deploy
const ctorOf = (over) => EPL.constructorCalldata.map((x, k) => (k in over ? over[k] : x));
async function tryDeploy(label, ctor, salt, expect) {
  const x = await exec(owner, [udcCall(PINNED_CLASS, salt, ctor)]);
  return check(`P5.${label}`, !x.ok && (!expect || x.reason.includes(expect)), x.ok ? "DEPLOYED (should have reverted)" : x.reason);
}
// (a) an ISM with one Robinhood validator replaced (same class, owner 0, threshold 3), and a token pointing at it
const badVals = [RH_VALIDATORS[0], RH_VALIDATORS[1], RH_VALIDATORS[2], "0x000000000000000000000000000000000000dEaD"];
const badIsmCtor = [owner.addr, "0x4", ...badVals.map(felt), "0x3"];
const badIsm = udcAddress(owner.addr, CLS.messageIdMultisig, SALT.badIsm, badIsmCtor);
await exec(owner, [udcCall(CLS.messageIdMultisig, SALT.badIsm, badIsmCtor), { to: badIsm, fn: "renounce_ownership", cd: [] }]);
await tryDeploy("3 constructor refuses an ISM with one Robinhood validator replaced", ctorOf({ 4: badIsm }), 0x51, "SE:");
// (b) a token whose owner is not 0
const badTokenCtor = planCtor.map((x, k) => (k === ismIx ? plan.snRhIsm : x));
const badToken = udcAddress(owner.addr, CLS.synthetic, SALT.badToken, badTokenCtor);
await exec(owner, [udcCall(CLS.synthetic, SALT.badToken, badTokenCtor), { to: badToken, fn: "enroll_remote_routers", cd: ["0x1", felt(RH_DOMAIN), "0x1", ...E.u256(n(router) + 1n)] }]);
const tokIx = EPL.constructorCalldata.length - 3;
await tryDeploy("4 constructor refuses a token whose owner is not 0", ctorOf({ [tokIx]: badToken, [tokIx + 1]: E.u256(n(router) + 1n)[0], [tokIx + 2]: E.u256(n(router) + 1n)[1] }), 0x52, "SE:");
// (c) the mailbox's default (fee-charging) hook as the zero-fee hook
await tryDeploy("5 constructor refuses the mailbox's default hook as the zero-fee hook", ctorOf({ 6: W.hook }), 0x53, "SE:");
// the real deploy: the plan's call, as is
r = await exec(owner, [{ to: dc.to, fn: dc.fn, cd: dc.calldata }]);
check("P5.6 the plan's deploy call succeeds against the real mailbox, ISM, synthetic, USDC, STRK and $STARKPAD; the escrow is at the predicted address with the pinned class", r.ok && (await at(escrow)) === n(PINNED_CLASS), r.reason);
const cfg = await call(escrow, "config");
check("P5.7 config() reads back the plan (mailbox, domain, ISM, hook, holder token, roles, fees, cap)", n(cfg[2]) === n(W.mailbox) && Number(cfg[3]) === SN_DOMAIN && n(cfg[5]) === n(plan.snRhIsm) && n(cfg[7]) === n(plan.zeroFeeHook) && n(cfg[10]) === n(STARKPAD) && n(cfg[11]) === n(owner.addr) && n(cfg[13]) === n(guardian.addr) && n(cfg[14]) === n(pauser.addr));

// ═════════════ P6: the pinned classes' entry points, called by a stranger and by the ex-owner ═════════════
async function entryPoints(classHash) {
  const c = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash });
  const abi = typeof c.abi === "string" ? JSON.parse(c.abi) : c.abi, out = [];
  const walk = (items) => { for (const it of items) { if (it.type === "function") out.push({ name: it.name, mut: it.state_mutability }); if (it.type === "interface") walk(it.items); } };
  walk(abi);
  return out;
}
const OWNER_GATED_CD = {
  upgrade: [CLS.synthetic], transfer_ownership: [stranger.addr], renounce_ownership: [], set_hook: [plan.zeroFeeHook], set_interchain_security_module: [testIsm],
  enroll_remote_router: [RH_DOMAIN, ...E.u256(7n)], enroll_remote_routers: ["0x1", RH_DOMAIN, "0x1", ...E.u256(7n)], unenroll_remote_router: [RH_DOMAIN], unenroll_remote_routers: ["0x1", RH_DOMAIN],
  set_destination_gas: ["0x0", "0x1", RH_DOMAIN, ...E.u256(1n), "0x1", "0x1"], set_protocol_fee: E.u256(1n), set_beneficiary: [stranger.addr], collect_protocol_fees: [],
  handle: [RH_DOMAIN, ...E.u256(n(router)), ...bytesOf(tokenBody(stranger.addr, S(1000n)))],
};
const USER_FNS = new Set(["transfer", "transfer_from", "approve", "transferFrom", "transfer_remote", "post_dispatch", "quote_dispatch"]);
for (const [label, cls, inst] of [["synthetic (S-NVDA)", CLS.synthetic, sToken], ["message-id multisig ISM (SnRhIsm)", CLS.messageIdMultisig, plan.snRhIsm], ["protocol-fee hook (ZeroFeeHook)", CLS.protocolFee, plan.zeroFeeHook]]) {
  const eps = (await entryPoints(cls)).filter((e) => e.mut === "external");
  const rows = [];
  let allRefused = true;
  for (const ep of eps) {
    if (USER_FNS.has(ep.name)) { rows.push(`${ep.name}=user`); continue; }
    const cd = OWNER_GATED_CD[ep.name];
    if (!cd) { rows.push(`${ep.name}=UNTESTED`); allRefused = false; continue; }
    const a = await exec(stranger, [{ to: inst, fn: ep.name, cd }]);
    const b = await exec(owner, [{ to: inst, fn: ep.name, cd }]); // the deployer, owner before the renounce
    if (a.ok || b.ok) allRefused = false;
    rows.push(`${ep.name}=${a.ok || b.ok ? "ACCEPTED" : "refused"}`);
  }
  check(`P6 ${label}: every state-changing entry point is refused for a stranger and for the ex-owner, upgrade included (owner 0 = dead); user-level ERC-20 / bridge calls excluded`, allRefused, rows.join(" "));
}
// the hook's two dispatch-time functions are not owner-gated: show they charge 0 (what the escrow relies on)
check("P6 ZeroFeeHook: quote_dispatch charges 0 and the protocol fee is 0 for ever (owner 0)", u256of(await call(plan.zeroFeeHook, "get_protocol_fee")) === 0n && u256of(await call(plan.zeroFeeHook, "get_max_protocol_fee")) === 0n && n((await call(plan.zeroFeeHook, "owner"))[0]) === 0n);

// ═════════════ P7: USDC and the holder token ═════════════
check("P7a USDC decimals = 6, $STARKPAD decimals = 18", Number((await call(USDC, "decimals"))[0]) === 6 && Number((await call(STARKPAD, "decimals"))[0]) === 18);
r = await asHolder(USDC_HOLDER, [{ to: USDC, fn: "transfer", cd: [user.addr, ...E.u256(300_000_000n)] }, { to: USDC, fn: "transfer", cd: [hot.addr, ...E.u256(800_000_000n)] }]);
check("P7b funding (devnet impersonation of a mainnet USDC holder): user 300 USDC, hot 800 USDC", r.ok && (await bal(USDC, user.addr)) >= 300_000_000n && (await bal(USDC, hot.addr)) >= 800_000_000n, r.reason);
// ═════════════ P3: fill_buy after a relayer (empty metadata) ═════════════
await raw("devnet_setTime", { time: T0, generate_block: true });
r = await exec(user, A.openCalls({ escrow, usdc: USDC, order: order3 }));
const opened = r.ok && r.rc.events.some((e) => n(e.from_address) === n(escrow) && n(e.keys[0]) === n(A.EVENT.OrderOpened) && n(e.keys[1]) === n(orderId3));
check("P3b the user's order opens with the precomputed id (OrderOpened keyed by it)", opened, r.reason);
const uS0 = await bal(sToken, user.addr), hU0 = await bal(USDC, hot.addr);
r = await exec(hot, A.fillBuyCalls({ escrow, sToken, id: orderId3, msgNonce: p3.m.nonce, minted: p3minted, metadata: "0x" }));
const bf = r.ok ? r.rc.events.find((e) => n(e.from_address) === n(escrow) && n(e.keys[0]) === n(A.EVENT.BuyFilled)) : null;
const processedHere = bf ? n(bf.data.at(-1)) : null;
const fee3 = (order3.amountIn * 50n) / 10_000n;
check("P3c fill_buy with EMPTY metadata succeeds on the relayed message: processed_here = false, the user receives exactly the minted S-, the solver exactly amount_in - fee",
  r.ok && processedHere === 0n && (await bal(sToken, user.addr)) - uS0 === p3minted && (await bal(USDC, hot.addr)) - hU0 === order3.amountIn - fee3,
  r.reason || `BuyFilled data ${bf?.data?.length} felts, processed_here ${processedHere}; L2 gas ${r.rc?.execution_resources?.l2_gas ?? "?"}`);
check("P1c the escrow's own on-chain message id (hyp_id.cairo) equals the real mailbox's delivered id: fill_buy found it delivered and marked it used", n((await call(escrow, "message_used", E.u256(n(idJs))))[0]) === 1n);
// P2 (process half): a lock that was never delivered, with metadata not signed by Robinhood's validators -> refused
const o2 = { ...order3, amountIn: 6_000_000n, deadline: BigInt(T0 + 160), nonce: "0x22", quoteId: "0x23" };
const id2 = A.orderId(escrow, o2);
await exec(user, A.openCalls({ escrow, usdc: USDC, order: o2 }));
const m2 = { version: 3, nonce: 7_100_000, origin: RH_DOMAIN, sender: pad(router, { size: 32 }), destination: SN_DOMAIN, recipient: sToken, body: tokenBody(hot.addr, A.lockable(id2, S(1n) / 30n)) };
const t2 = await testMeta(m2);
r = await exec(hot, A.fillBuyCalls({ escrow, sToken, id: id2, msgNonce: m2.nonce, minted: A.lockable(id2, S(1n) / 30n), metadata: t2.meta }));
check("P2e fill_buy that must process a message itself is refused when the metadata is not 3 of the 4 Robinhood validators (the real mailbox + SnRhIsm run inside fill_buy)", !r.ok, r.reason);
await exec(hot, [{ to: escrow, fn: "decline", cd: [id2] }]);

// ═════════════ P4: fill_sell, a real burn through the escrow ═════════════
const SELL_BOX = RHX.sellBox ?? "0x000000000000000000000000c0ffee00000000000000000000000000000000b0";
const o4 = { side: 2, user: user.addr, solver: hot.addr, token: sToken, amountIn: S(1n) / 4n, minOut: 40_000_000n, maxFeeBps: 50, deadline: BigInt(T0 + 170), nonce: "0x44", quoteId: "0x45" };
const id4 = A.orderId(escrow, o4);
r = await exec(user, A.openCalls({ escrow, usdc: USDC, order: o4 }));
const eS0 = await bal(sToken, escrow), eStrk0 = await bal(W.strk, escrow), count0 = n((await call(MERKLE_HOOK, "count"))[0]), sup0 = u256of(await call(sToken, "total_supply"));
const gross4 = 45_000_000n;
r = r.ok ? await exec(hot, A.fillSellCalls({ escrow, usdc: USDC, id: id4, gross: gross4, rhRecipient: SELL_BOX, hypFee: 0n })) : r;
const d4 = r.ok ? dispatched(r.rc) : null;
const sf = r.ok ? r.rc.events.find((e) => n(e.from_address) === n(escrow) && n(e.keys[0]) === n(A.EVENT.SellFilled)) : null;
const sfMsgId = sf ? u256of(sf.data, sf.data.length - 4) : null;
check("P4a fill_sell (hyp_fee 0): the escrow's S- balance falls by exactly the amount, its STRK is unchanged, supply falls by the amount", r.ok && eS0 - (await bal(sToken, escrow)) === o4.amountIn && (await bal(W.strk, escrow)) === eStrk0 && sup0 - u256of(await call(sToken, "total_supply")) === o4.amountIn, r.reason);
check("P4b the mainnet mailbox dispatched router-format message to the NVDA router (body = sell box | amount), merkle tree hook count +1", d4 && d4.destination === RH_DOMAIN && n(d4.recipient) === n(router) && d4.body === tokenBody(SELL_BOX, o4.amountIn) && n((await call(MERKLE_HOOK, "count"))[0]) === count0 + 1n, d4 ? `nonce ${d4.nonce}` : "no Dispatch");
check("P4c SellFilled.message_id = the dispatched message's id", sfMsgId !== null && d4 && sfMsgId === n(d4.id), `${sfMsgId === null ? "?" : felt(sfMsgId)} vs ${d4?.id}`);
check("P4d the user received exactly gross - fee USDC in the same transaction", r.ok && sf && u256of(sf.data, 5) === gross4 - (gross4 * 50n) / 10_000n);

// ═════════════ P7 (cont.): the open_buy + refund round trip ═════════════
// transfer / transfer_from return true and move exactly the amount, to and from the escrow (read from a simulation trace)
async function traceOf(sender, calls) {
  const s = await raw("starknet_simulateTransactions", { block_id: "latest", simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"], transactions: [{ type: "INVOKE", version: "0x3", sender_address: felt(sender), calldata: (await import(`${WEB}/lib/server/starknet/sim.ts`)).executeCalldata(calls.map((c) => ({ contract_address: felt(c.to), entry_point: c.fn, calldata: c.cd.map((x) => felt(x)) }))), signature: [], nonce: await raw("starknet_getNonce", { block_id: "latest", contract_address: felt(sender) }), resource_bounds: { l1_gas: { max_amount: "0x0", max_price_per_unit: "0x0" }, l1_data_gas: { max_amount: "0x0", max_price_per_unit: "0x0" }, l2_gas: { max_amount: "0x2540be400", max_price_per_unit: "0x0" } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" }] });
  return s[0].transaction_trace.execute_invocation;
}
const findCall = (inv, to, sel) => { if (n(inv.contract_address) === n(to) && n(inv.entry_point_selector) === n(hash.getSelectorFromName(sel))) return inv; for (const c of inv.calls ?? []) { const f = findCall(c, to, sel); if (f) return f; } return null; };
const tNow = Number((await head()).timestamp);
const o7 = { ...order3, amountIn: 7_000_000n, minOut: 1n, deadline: BigInt(tNow + 140), nonce: "0x77", quoteId: "0x78" };
const t7 = await traceOf(user.addr, A.openCalls({ escrow, usdc: USDC, order: o7 }).map((c) => ({ to: c.contract_address, fn: c.entry_point, cd: c.calldata })));
const tf = t7 && findCall(t7, USDC, "transfer_from");
check("P7c USDC.transfer_from (user -> escrow, inside open_buy) returns true", tf && tf.result?.length === 1 && n(tf.result[0]) === 1n, JSON.stringify(tf?.result));
const u0 = await bal(USDC, user.addr), e0 = await bal(USDC, escrow);
r = await exec(user, A.openCalls({ escrow, usdc: USDC, order: o7 }));
const u1 = await bal(USDC, user.addr), e1 = await bal(USDC, escrow);
check("P7d open_buy moves exactly 7 USDC from the user to the escrow", r.ok && u0 - u1 === 7_000_000n && e1 - e0 === 7_000_000n, r.reason);
await raw("devnet_increaseTime", { time: 200 });
await exec(stranger, [{ to: USDC, fn: "approve", cd: [stranger.addr, ...E.u256(0n)] }]);
const idO7 = A.orderId(escrow, o7);
const tr = await traceOf(stranger.addr, [{ to: escrow, fn: "refund", cd: [idO7] }]);
const tt = tr && findCall(tr, USDC, "transfer");
check("P7e USDC.transfer (escrow -> user, inside refund) returns true", tt && n(tt.result?.[0]) === 1n, JSON.stringify(tt?.result));
r = await exec(stranger, [{ to: escrow, fn: "refund", cd: [idO7] }]);
check("P7f refund by a stranger after the deadline returns exactly 7 USDC to the user (open_buy + refund round trip)", r.ok && (await bal(USDC, user.addr)) === u0 && (await bal(USDC, escrow)) === e0, r.reason);

// ═════════════ P9 + P8: instant mode with the real tokens; quotes built and signed by the server's own code ═════════════
r = await exec(owner, [{ to: escrow, fn: "set_inventory_solver", cd: [hot.addr, cold.addr] }]);
const PX = 180_000_000n; // the fork's reference: $180.00 a share (the escrow has no oracle; any band works)
const band = { minPx: (PX * 9_850n) / 10_000n, maxPx: (PX * 10_150n) / 10_000n, maxAgeS: 300 };
process.env.STOCK_FAST_ROLE = "quoter"; process.env.STOCK_FAST_QUOTE_KEY = QUOTE_PK; delete process.env.STOCK_FAST_BAND_KEY; delete process.env.STOCK_FAST_BAND_ACCOUNT;
const L = await import(`${WEB}/lib/server/starknet/stockFastLive.ts`);
const signer = L.quoteSigner();
r = r.ok ? await exec(cold, [
  { to: escrow, fn: "set_swap_limits", cd: [1_000_000_000n, 1_500_000_000n] },
  { to: escrow, fn: "set_token_swap_limits", cd: [sToken, S(1n), S(3n)] },
  { to: escrow, fn: "set_price_band", cd: [sToken, band.minPx, band.maxPx, band.maxAgeS] },
  { to: escrow, fn: "set_quote_key", cd: [signer.key] },
]) : r;
r = r.ok ? await exec(hot, [...A.depositInventoryCalls(escrow, sToken, S(2n)), ...A.depositInventoryCalls(escrow, USDC, 200_000_000n)].map((c) => ({ to: c.contract_address, fn: c.entry_point, cd: c.calldata }))) : r;
const ic = A.decodeInstantConfig(await call(escrow, "instant_config"));
check("P9a owner set_inventory_solver(hot, cold); cold sets caps (1,000 / 1,500 USDC; 1 / 3 shares), a +/-1.5% band, max age 300 s, the quote key; hot deposits 2 shares + 200 USDC",
  r.ok && ic && n(ic.inventorySolver) === n(hot.addr) && n(ic.inventoryCold) === n(cold.addr) && n(ic.quoteKey) === n(signer.key) && ic.hourlyUsdc6 === 1_500_000_000n, r.reason);
async function holdingsOk(tag) {
  const hu = A.decodeHoldings(await call(escrow, "holdings", [USDC])), hs = A.decodeHoldings(await call(escrow, "holdings", [sToken]));
  const ok = hu && hs && hu.balance === hu.open + hu.fees + hu.inventory && hs.balance === hs.open + hs.inventory && hs.fees === 0n;
  return { ok, text: `${tag}: USDC ${hu?.balance} = open ${hu?.open} + fees ${hu?.fees} + inv ${hu?.inventory}; S- ${hs?.balance} = open ${hs?.open} + inv ${hs?.inventory}` };
}
let h = await holdingsOk("after deposit");
check("P9b holdings() equality after the deposits (balance = open + fees + inventory, per asset)", h.ok, h.text);
let epoch = ic.quoteEpoch;
let qn = 0n;
async function makeQuote(side, amountIn, amountOut, o = {}) {
  const ts = Number((await head()).timestamp);
  const q = { side, user: o.user ?? user.addr, token: sToken, amountIn, amountOut, maxFeeBps: 50, validFrom: BigInt(ts - 2), expiry: BigInt(ts + 28), epoch: o.epoch ?? epoch, quoteId: felt(0x5f11a7e9000000n + ++qn), ...o.q };
  const h_ = A.quoteHash(escrow, q);
  return { q, hash: h_, sig: signer.sign(h_) };
}
const onchainHash = async (q) => (await call(escrow, "quote_hash", A.quoteFelts(q)))[0];
const swap = async (who, x, minOut) => exec(who, A.swapCalls({ escrow, usdc: USDC, quote: x.q, minOut: minOut ?? (x.q.side === 1 ? x.q.amountOut : x.q.amountOut - (x.q.amountOut * 50n) / 10_000n), sig: x.sig }));
// buy 0.1 share for 18 USDC (at $180), sell 0.1 share for 17.9 USDC gross
const qb = await makeQuote(1, 18_000_000n, S(1n) / 10n);
const qs = await makeQuote(2, S(1n) / 10n, 17_900_000n);
const MAXF = (1n << 251n) - 1_000n;
const qx = { side: 255, user: felt(MAXF), token: felt(MAXF), amountIn: (1n << 128n) - 1n, amountOut: (1n << 128n) - 1n, maxFeeBps: 65_535, validFrom: (1n << 64n) - 1n, expiry: (1n << 64n) - 1n, epoch: (1n << 64n) - 1n, quoteId: felt(n("0x800000000000011000000000000000000000000000000000000000000000000") - 1n) };
const hb = await onchainHash(qb.q), hs_ = await onchainHash(qs.q), hx = await onchainHash(qx);
check("P8a quote_hash view = the server's quoteHash() for a buy, a sell and a quote of the largest felts each field allows (14-felt preimage, version 2, valid_from, epoch)", n(hb) === n(qb.hash) && n(hs_) === n(qs.hash) && n(hx) === n(A.quoteHash(escrow, qx)), `buy ${hb}, sell ${hs_}, max ${hx}`);
const uS1 = await bal(sToken, user.addr), uU1 = await bal(USDC, user.addr);
r = await swap(user, qb);
const sb = r.ok ? r.rc.events.find((e) => n(e.from_address) === n(escrow) && n(e.keys[0]) === n(A.INSTANT_EVENT.SwapBuy)) : null;
check("P8b swap_buy with the server-signed quote (approve + swap in one multicall): exactly 0.1 S- to the user, exactly 18 USDC from them, SwapBuy keyed by the quote id", r.ok && sb && n(sb.keys[1]) === n(qb.q.quoteId) && (await bal(sToken, user.addr)) - uS1 === S(1n) / 10n && uU1 - (await bal(USDC, user.addr)) === 18_000_000n, r.reason);
h = await holdingsOk("after swap_buy"); check("P9c holdings() equality after swap_buy", h.ok, h.text);
r = await swap(user, qs);
const ss = r.ok ? r.rc.events.find((e) => n(e.from_address) === n(escrow) && n(e.keys[0]) === n(A.INSTANT_EVENT.SwapSell)) : null;
check("P8c swap_sell with the server-signed quote: the user receives gross - fee, SwapSell keyed by the quote id", r.ok && ss && n(ss.keys[1]) === n(qs.q.quoteId), r.reason);
h = await holdingsOk("after swap_sell"); check("P9d holdings() equality after swap_sell", h.ok, h.text);
// replay inside the quote's lifetime: a fresh quote, used once, then sent again at once
const qr = await makeQuote(1, 9_000_000n, S(1n) / 20n);
r = await swap(user, qr);
const firstOk = r.ok;
r = await swap(user, qr);
check("P9e replaying a used quote (inside its lifetime) reverts 'quote already used'", firstOk && !r.ok && /quote already used/.test(r.reason), r.reason);
// band edges: exactly at min_px (allowed), one raw unit below (refused)
const shares = S(1n) / 10n, atMin = (shares * band.minPx) / A.PX_SCALE;
const qe = await makeQuote(1, atMin, shares);
r = await swap(user, qe);
check("P9f a buy priced exactly at the band's bottom edge executes", r.ok, r.reason);
const qe2 = await makeQuote(1, atMin - 1n, shares);
r = await swap(user, qe2);
check("P9g one raw unit below the band's bottom reverts 'price below band'", !r.ok && /price below band/.test(r.reason), r.reason);
const qa = await makeQuote(2, shares, (shares * band.maxPx) / A.PX_SCALE + 1n);
r = await swap(user, qa);
check("P9h a sell one raw unit above the band's top reverts 'price above band'", !r.ok && /price above band/.test(r.reason), r.reason);
// pause / unpause
await exec(pauser, [{ to: escrow, fn: "pause", cd: [] }]);
const qp = await makeQuote(1, 18_000_000n, shares);
r = await swap(user, qp);
const pausedRevert = r.reason;
await exec(owner, [{ to: escrow, fn: "unpause", cd: [] }]);
const r2 = await swap(user, qp);
check("P9i pause (pauser) stops swaps ('swaps are paused'); unpause (owner) and the same quote executes", /swaps are paused/.test(pausedRevert) && r2.ok, `${pausedRevert} / ${r2.reason}`);
// void_quotes: an old-epoch quote reverts
const qv = await makeQuote(1, 18_000_000n, shares);
r = await exec(hot, [A.voidQuotesCall(escrow)].map((c) => ({ to: c.contract_address, fn: c.entry_point, cd: c.calldata })));
const ep2 = A.decodeInstantConfig(await call(escrow, "instant_config")).quoteEpoch;
const rv = await swap(user, qv);
check("P9j void_quotes (hot) bumps the epoch; a quote of the old epoch reverts 'quote voided'", r.ok && ep2 === epoch + 1n && !rv.ok && /quote voided/.test(rv.reason), `epoch ${epoch} -> ${ep2}; ${rv.reason}`);
epoch = ep2;
// stale band: the server's own band rule refuses, the escrow refuses
const bandNow = A.decodeBand(await call(escrow, "price_band", [sToken]));
await raw("devnet_increaseTime", { time: 301 });
await exec(stranger, [{ to: USDC, fn: "approve", cd: [stranger.addr, ...E.u256(0n)] }]); // a block at the new time
const tsStale = Number((await head()).timestamp);
const serverRefuses = !A.bandAllows(bandNow, 18_000_000n, shares, tsStale);
const qst = await makeQuote(1, 18_000_000n, shares);
r = await swap(user, qst);
check("P9k after max_age the band is stale: the server's band rule (bandAllows) refuses to quote and a swap reverts 'price band stale'", serverRefuses && !r.ok && /price band stale/.test(r.reason), r.reason);
// withdrawal lands at cold
const c0 = await bal(USDC, cold.addr), inv0 = n((await call(escrow, "inventory_of", [USDC]))[0]);
r = await exec(hot, [A.withdrawInventoryCall(escrow, USDC, 50_000_000n)].map((c) => ({ to: c.contract_address, fn: c.entry_point, cd: c.calldata })));
check("P9l withdraw_inventory by the HOT account pays the COLD address (50 USDC), inventory falls by 50", r.ok && (await bal(USDC, cold.addr)) - c0 === 50_000_000n && inv0 - n((await call(escrow, "inventory_of", [USDC]))[0]) === 50_000_000n, r.reason);
const cs0 = await bal(sToken, cold.addr);
r = await exec(hot, [A.withdrawInventoryCall(escrow, sToken, S(1n) / 2n)].map((c) => ({ to: c.contract_address, fn: c.entry_point, cd: c.calldata })));
check("P9m withdraw_inventory of shares pays the cold address too (0.5 S-NVDA)", r.ok && (await bal(sToken, cold.addr)) - cs0 === S(1n) / 2n, r.reason);
h = await holdingsOk("after withdrawals"); check("P9n holdings() equality after the withdrawals", h.ok, h.text);
const solv = await call(escrow, "solvency");
check("P9o solvency(): USDC held >= open buys + unclaimed fees", n(solv[0]) + (n(solv[1]) << 128n) >= n(solv[2]) + n(solv[3]), JSON.stringify(solv));

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
const out = { ...summary, quoteKey: signer.key, epoch: String(epoch), sellMessage: d4?.message ?? null, sellMessageId: d4?.id ?? null, sellOrderId: id4, sellAmount: String(o4.amountIn), proofs };
const outPath = typeof args.out === "string" ? args.out : `${SCRATCH}/sn-fastlane-out.json`;
writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`written ${outPath}`);
process.exit(failed.length ? 1 : 0);
