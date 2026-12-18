#!/usr/bin/env node
// Route B Starknet tests T-S1..T-S4 + T-H3 on a LOCAL Starknet MAINNET FORK (starknet-devnet). Read-only on mainnet:
// every transaction here goes to the local devnet. Only classes already declared on Starknet mainnet are used.
//
//   starknet-devnet --seed 0 --port 5085 --host 127.0.0.1 --accounts 3 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-5> --initial-balance 1000000000000000000000000
//   node script/stockroute/sn-devnet-routeb.mjs              (SN_FORK_RPC overrides http://127.0.0.1:5085/rpc)
//
// Inputs: test/stockroute/fixtures/rh-msg-sigs.json (a real Robinhood message + all 4 validators' real signatures,
// built by hl-metadata.mjs rh-origin). Output: test/stockroute/fixtures/sn-rescue-vectors.json (what Starknet's mailbox
// really emits for a rescue request; RhStockRouteVectors.t.sol replays it into RhStockRoute.handle).
import { register, createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
const HERE = new URL(".", import.meta.url).pathname;
const WEB = new URL("../../../web", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash } = require("starknet");
const { keccak256, encodePacked, encodeAbiParameters, parseAbiParameters, pad, toHex, concat, slice } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const SNL = await import(`${WEB}/lib/multichain/starknet.ts`);

const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5085/rpc";
const SN_DOMAIN = 358974494;
const RH_DOMAIN = 4663;
const W = SNL.STARKNET_WARP.mainnet;
const CLS = {
  messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
  synthetic: W.syntheticClass,
  protocolFee: "0x581b6e9286bdf7d09e9fe31ead26d567ae08740641baac61133fad117738318",
};
const MERKLE_HOOK = "0x03ef761dcfda2295d2f5e7b698df51d380162cbe1cfa5b1f48fba963808f51f1";
// Robinhood's 4 validators, ascending (the order SnRhIsm stores; signatures must follow it)
const RH_VALIDATORS = [
  "0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", // Mitosis
  "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", // Enigma
  "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", // Abacus Works
  "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842", // Luganodes
];

const raw = async (method, params = {}) => {
  const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 600));
  return j.result;
};
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [deployer, relayer, user] = [0, 1, 2].map(mk);
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to, entrypoint: c.fn, calldata: c.cd.map((x) => E.hexFelt(BigInt(x))) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: why(String(e?.message ?? e)) }; }
};
/** The Cairo revert strings inside a starknet.js error (hex felts like 0x6f7574206f6620626f756e64 = "out of bound"). */
function why(msg) {
  const words = [...new Set((msg.match(/0x[0-9a-fA-F]{6,62}/g) ?? []).map((h) => {
    const b = Buffer.from(h.slice(2).padStart(h.length % 2 ? h.length - 1 : h.length - 2, "0"), "hex");
    const t = b.toString("latin1").replace(/^\0+/, "");
    return /^[\x20-\x7e]{4,}$/.test(t) ? t : null;
  }).filter(Boolean))];
  return words.length ? `revert: ${words.join(" / ")}` : msg.slice(-300);
}
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
let saltN = BigInt(Date.now());
const dep = async (classHash, cd) => {
  const r = await deployer.a.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(BigInt(x))), salt: E.hexFelt(saltN++), unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return "0x" + BigInt(r.contract_address[0]).toString(16).padStart(64, "0");
};
const num = (x) => BigInt(x);
const u256of = (r, i = 0) => num(r[i]) + (num(r[i + 1]) << 128n);

// ── Hyperlane encodings (same as web/scripts/multichain-starknet-ism-fork.mjs) ──
const hexN = (n, bytes) => BigInt(n).toString(16).padStart(bytes * 2, "0");
const packed = (m) => "0x" + hexN(m.version, 1) + hexN(m.nonce, 4) + hexN(m.origin, 4) + hexN(m.sender, 32) + hexN(m.destination, 4) + hexN(m.recipient, 32) + m.body.slice(2);
const bytesOf = (h) => { const b = Buffer.from(h.replace(/^0x/, ""), "hex"); const w = []; for (let i = 0; i < b.length; i += 16) { const c = Buffer.alloc(16); b.subarray(i, i + 16).copy(c); w.push("0x" + c.toString("hex")); } return [b.length, w.length, ...w]; };
const msgCd = (m) => [m.version, m.nonce, m.origin, ...E.u256(BigInt(m.sender)), m.destination, ...E.u256(BigInt(m.recipient)), ...bytesOf(m.body)];
const parseMessage = (h) => {
  const b = h.replace(/^0x/, "");
  return { version: parseInt(b.slice(0, 2), 16), nonce: parseInt(b.slice(2, 10), 16), origin: parseInt(b.slice(10, 18), 16), sender: "0x" + b.slice(18, 82), destination: parseInt(b.slice(82, 90), 16), recipient: "0x" + b.slice(90, 154), body: "0x" + b.slice(154) };
};
let lastErr = "";
const verify = async (ism, meta, m) => {
  try { const r = await call(ism, "verify", [...bytesOf(meta), ...msgCd(m)]); lastErr = `returned ${r}`; return num(r[0]) === 1n; }
  catch (e) { lastErr = String(e.message).match(/Failure reason[^"]{0,200}|0x[0-9a-f]+ \('[^']*'\)/)?.[0] ?? String(e.message).slice(-200); return false; }
};
const digestInner = (origin, merkleHook, root, index, id) => keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [keccak256(encodePacked(["uint32", "bytes32", "string"], [origin, merkleHook, "HYPERLANE"])), root, index, id]));
/** Starknet mailbox Dispatch event -> message (16-byte words, short last word right-padded). */
function dispatched(rc) {
  const ev = rc.events.find((e) => num(e.from_address) === num(W.mailbox) && num(e.keys[0]) === num("0x31817ae31fb9f996eb3b2a1deaec0bf24102ba050b28566eed54dce195d0157"));
  if (!ev) return null;
  const d = ev.data; let i = 5;
  const version = Number(d[i++]), nonce = Number(d[i++]), origin = Number(d[i++]);
  const sender = pad(toHex(num(d[i]) + (num(d[i + 1]) << 128n)), { size: 32 }); i += 2;
  const destination = Number(d[i++]);
  const recipient = pad(toHex(num(d[i]) + (num(d[i + 1]) << 128n)), { size: 32 }); i += 2;
  const size = Number(d[i++]), n = Number(d[i++]);
  const words = d.slice(i, i + n).map((w) => pad(toHex(num(w)), { size: 16 }));
  const body = size === 0 ? "0x" : slice(concat(words), 0, size);
  const m = { version, nonce, origin, sender, destination, recipient, body };
  return { ...m, message: packed(m) };
}
const strk = async (a) => u256of(await call(W.strk, "balance_of", [a]));
const feeOf = (rc) => num(rc?.actual_fee?.amount ?? 0);

console.log(`devnet ${DEV}, fork of Starknet mainnet; deployer ${deployer.addr}`);
check("0 the fork sees Hyperlane's mainnet mailbox (required hook = merkle tree hook)", num((await call(W.mailbox, "get_required_hook"))[0]) === num(MERKLE_HOOK));

// ═════════════ T-S1: the OWNER'S PLAN, executed as is: SnRhIsm (3/4 Robinhood validators), ZeroFeeHook, S-NVDA ═════════════
// sn-deploy-plan.mjs prints the calls the owner signs; here the same calls run from a devnet account, so the predicted
// addresses (UDC unique), the ctor calldata and the setup multicalls are all proven against Starknet's real classes.
const SCRATCH = process.env.RB_SCRATCH || "/private/tmp/claude-501/s/145277906327/scratchpad/rb";
const FAKE_ROUTE = "0x00000000000000000000000000000000000c0FFE";
execFileSync("node", [`${CONTRACTS}/script/stockroute/sn-deploy-plan.mjs`, "--deployer", deployer.addr, "--route", FAKE_ROUTE, "--out", `${SCRATCH}/plan/sn-plan.json`, "--offline"], { stdio: "ignore" });
const plan = JSON.parse(readFileSync(`${SCRATCH}/plan/sn-plan.json`, "utf8"));
const runItem = (it) => exec(deployer, it.calls.map((c) => ({ to: c.to, fn: c.fn, cd: c.calldata })));
const nvdaItem = plan.items.find((x) => x.ticker === "NVDA");
const r0 = await runItem(plan.items[0]), r1 = await runItem(plan.items[1]), r2 = await runItem(nvdaItem);
const snRhIsm = plan.snRhIsm;
const at = async (a) => num(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: a }).catch(() => "0x0"));
check("S1.0 the plan's three multicalls succeed and land at the PREDICTED addresses (UDC unique formula right)",
  r0.ok && r1.ok && r2.ok && (await at(snRhIsm)) === num(CLS.messageIdMultisig) && (await at(plan.zeroFeeHook)) === num(CLS.protocolFee) && (await at(nvdaItem.address)) === num(CLS.synthetic),
  [r0.reason, r1.reason, r2.reason].filter(Boolean).join(" | ").slice(0, 300) || `${snRhIsm} ${plan.zeroFeeHook} ${nvdaItem.address}`);
const vt = await call(snRhIsm, "get_validators").catch(() => null);
const th = await call(snRhIsm, "get_threshold").catch(() => null);
check("S1.1 SnRhIsm stores the 4 Robinhood validators in the plan's (ascending) order and threshold 3",
  vt && Number(vt[0]) === 4 && RH_VALIDATORS.every((v, k) => num(vt[1 + k]) === num(v)) && th && Number(th[0]) === 3, `validators ${vt?.slice(1).join(",")} threshold ${th?.[0]}`);
const owner = await call(snRhIsm, "owner").catch(() => ["?"]);
const setT = await exec(deployer, [{ to: snRhIsm, fn: "set_threshold", cd: [1] }]);
const setV = await exec(deployer, [{ to: snRhIsm, fn: "set_validators", cd: [1, deployer.addr.slice(0, 42)] }]);
const reOwn = await exec(deployer, [{ to: snRhIsm, fn: "transfer_ownership", cd: [deployer.addr] }]);
check("S1.2 renounced in the same transaction: owner 0; no validator/threshold setter exists; ownership cannot be taken back", num(owner[0]) === 0n && !setT.ok && !setV.ok && !reOwn.ok);
const zOwner = await call(plan.zeroFeeHook, "owner").catch(() => ["?"]);
const zFee = await call(plan.zeroFeeHook, "get_protocol_fee").catch(() => ["?"]);
const zMax = await call(plan.zeroFeeHook, "get_max_protocol_fee").catch(() => ["?"]);
const zSet = await exec(deployer, [{ to: plan.zeroFeeHook, fn: "set_protocol_fee", cd: [1, 0] }]);
check("S1.3 ZeroFeeHook: fee 0, max 0, owner 0, set_protocol_fee refused", num(zOwner[0]) === 0n && num(zFee[0]) === 0n && num(zMax[0]) === 0n && !zSet.ok, `fee ${zFee} max ${zMax}`);
writeFileSync(`${SCRATCH}/plan/sn-plan-devnet.json`, JSON.stringify({ ...plan, items: [plan.items[0], plan.items[1], nvdaItem] }, null, 2));
let verifyOut = "";
try { verifyOut = execFileSync("node", [`${CONTRACTS}/script/stockroute/sn-verify-routeb.mjs`, "--plan", `${SCRATCH}/plan/sn-plan-devnet.json`], { env: { ...process.env, SN_RPC: DEV }, encoding: "utf8" }); }
catch (e) { verifyOut = String(e.stdout ?? e.message); }
check("S1.4 sn-verify-routeb.mjs (the owner's read-only checker) passes every Starknet check on the plan's S-NVDA", /ALL GREEN/.test(verifyOut), verifyOut.split("\n").filter((l) => /FAIL/.test(l)).join(" | ").slice(0, 400));

// ═════════════ T-H3: a REAL Robinhood message + REAL validator signatures on the pinned 3/4 ISM ═════════════
const fx = JSON.parse(readFileSync(`${CONTRACTS}/test/stockroute/fixtures/rh-msg-sigs.json`, "utf8"));
const rhMsg = parseMessage(fx.message);
const sigOf = (v) => fx.checkpoints[v.toLowerCase()];
const cp0 = sigOf(RH_VALIDATORS[0]);
const head = cp0.merkleHook.slice(2) + cp0.root.slice(2) + hexN(cp0.index, 4);
const metaWith = (vals) => "0x" + head + vals.map((v) => sigOf(v).signature.slice(2)).join("");
check("H3.0 the fixture's 4 checkpoints are by the 4 validators, for this exact message", RH_VALIDATORS.every((v) => sigOf(v)?.ok) && keccak256(fx.message) === fx.messageId, `nonce ${rhMsg.nonce} leaf ${fx.leafIndex}`);
check("H3.1 3 real signatures in stored order verify", await verify(snRhIsm, metaWith(RH_VALIDATORS.slice(0, 3)), rhMsg), lastErr);
check("H3.2 any 3 of the 4 verify (Mitosis, AW, Luganodes: Enigma missing)", await verify(snRhIsm, metaWith([RH_VALIDATORS[0], RH_VALIDATORS[2], RH_VALIDATORS[3]]), rhMsg), lastErr);
check("H3.3 2 signatures are refused", !(await verify(snRhIsm, metaWith(RH_VALIDATORS.slice(0, 2)), rhMsg)), lastErr);
check("H3.4 3 signatures out of order are refused (the browser/relayer must sort by the ISM's list)", !(await verify(snRhIsm, metaWith([RH_VALIDATORS[1], RH_VALIDATORS[0], RH_VALIDATORS[2]]), rhMsg)), lastErr);
check("H3.5 a tampered body is refused", !(await verify(snRhIsm, metaWith(RH_VALIDATORS.slice(0, 3)), { ...rhMsg, body: rhMsg.body.slice(0, -2) + (rhMsg.body.endsWith("00") ? "01" : "00") })));
check("H3.6 the same signatures for another origin are refused", !(await verify(snRhIsm, metaWith(RH_VALIDATORS.slice(0, 3)), { ...rhMsg, origin: 5042 })));

// ═════════════ T-S2: an S- copy receives from its Robinhood collateral router ═════════════
// A test validator signs here (we cannot make Robinhood's validators sign a message that never happened); the copy's
// ISM is a 1/1 message-id multisig of that key. Everything else is the production path: mainnet mailbox `process`.
const testKey = generatePrivateKey();
const testVal = privateKeyToAccount(testKey);
const testIsm = await dep(CLS.messageIdMultisig, [deployer.addr, 1, testVal.address, 1]);
const ROUTER = "0x00000000000000000000000071c95911e9a5d330f4d621842ec243ee1343292e"; // stands for RhStockRoute.routerAddress(NVDA)
const ctor = SNL.copyCtor("mainnet", { name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 }, deployer.addr);
ctor[ctor.length - 2] = E.hexFelt(BigInt(testIsm));
const copy = await dep(CLS.synthetic, ctor);
const name = await call(copy, "name"), symbol = await call(copy, "symbol"), decimals = await call(copy, "decimals");
const decodeBA = (r) => { const n = Number(r[0]); let s = ""; for (let k = 0; k < n; k++) s += Buffer.from(BigInt(r[1 + k]).toString(16).padStart(62, "0"), "hex").toString(); const pl = Number(r[2 + n]); if (pl) s += Buffer.from(BigInt(r[1 + n]).toString(16).padStart(pl * 2, "0"), "hex").toString(); return s; };
check("S2.1 S- copy from the mainnet synthetic class with the owner's naming (S-NVIDIA / S-NVDA, 18 dp)", decodeBA(name) === "S-NVIDIA" && decodeBA(symbol) === "S-NVDA" && Number(decimals[0]) === 18, `${decodeBA(name)} ${decodeBA(symbol)} ${decimals[0]}`);
const setup = await exec(deployer, [
  { to: copy, fn: "enroll_remote_routers", cd: [1, RH_DOMAIN, 1, ...E.u256(BigInt(ROUTER))] },
  { to: copy, fn: "set_destination_gas", cd: [0, 1, RH_DOMAIN, ...E.u256(SNL.STARKNET_GAS_TO_HOME), 1, 1] },
  { to: copy, fn: "renounce_ownership", cd: [] },
]);
const cOwner = await call(copy, "owner").catch(() => ["?"]);
const cIsm = await call(copy, "interchain_security_module").catch(() => ["?"]);
const cRouter = await call(copy, "routers", [RH_DOMAIN]).catch(() => ["0", "0"]);
check("S2.2 one multicall enrolls the Robinhood router, sets its gas and renounces", setup.ok && num(cOwner[0]) === 0n && num(cIsm[0]) === num(testIsm) && u256of(cRouter) === num(ROUTER), setup.reason);

let nonce = 900000;
const tokenMsg = (to, amount) => "0x" + hexN(to, 32) + hexN(amount, 32);
async function deliver(fromRouter, origin, to, amount, opts = {}) {
  const m = { version: 3, nonce: nonce++, origin, sender: fromRouter, destination: opts.destination ?? SN_DOMAIN, recipient: copy, body: tokenMsg(to, amount) };
  const id = keccak256(packed(m));
  const root = keccak256(toHex("root-" + m.nonce)), index = m.nonce;
  const mh = pad(MERKLE_HOOK, { size: 32 });
  const sig = await testVal.signMessage({ message: { raw: digestInner(origin, mh, root, index, id) } });
  const meta = "0x" + mh.slice(2) + root.slice(2) + hexN(index, 4) + sig.slice(2);
  const r = await exec(relayer, [{ to: W.mailbox, fn: "process", cd: [...bytesOf(meta), ...msgCd(m)] }]);
  return { ...r, m, meta };
}
const AMT = 144526000000000000n; // 0.144526 NVDA: what the fork buy delivered for $19.75
const d1 = await deliver(ROUTER, RH_DOMAIN, user.addr, AMT);
const bal = u256of(await call(copy, "balance_of", [user.addr]));
const sup = u256of(await call(copy, "total_supply"));
check("S2.3 Mailbox.process mints exactly the amount to the Starknet user (no scaling, 18 dp both sides)", d1.ok && bal === AMT && sup === AMT, d1.reason || `balance ${bal} supply ${sup}; process fee ${feeOf(d1.rc)} fri, l2 gas ${JSON.stringify(d1.rc?.execution_resources ?? {}).slice(0, 120)}`);
const again = await exec(relayer, [{ to: W.mailbox, fn: "process", cd: [...bytesOf(d1.meta), ...msgCd(d1.m)] }]);
check("S2.4 the same message cannot be processed twice", !again.ok);
const foreign = await deliver("0x000000000000000000000000000000000000000000000000000000000000bad0", RH_DOMAIN, user.addr, 1n);
check("S2.5 a release from any sender but the enrolled router is refused", !foreign.ok);
const wrongOrigin = await deliver(ROUTER, 5042, user.addr, 1n);
check("S2.6 the right router address from another origin is refused", !wrongOrigin.ok);
const bigFelt = await deliver(ROUTER, RH_DOMAIN, (1n << 251n) + 7n, 1n);
check("S2.7 a recipient >= 2^251 cannot be minted to (why RhBoxBase refuses such users: Felt.ok)", !bigFelt.ok, bigFelt.reason.slice(0, 120));
const zeroTo = await deliver(ROUTER, RH_DOMAIN, 0n, 1n);
check("S2.8 recipient 0 cannot be minted to", !zeroTo.ok, zeroTo.reason.slice(0, 120));

// ═════════════ T-S3: the sell burn - transfer_remote with Hyperlane's default fee vs a zero-fee hook ═════════════
const zeroFeeHook = plan.zeroFeeHook; // the plan's hook (S1.3: fee 0, max 0, renounced)
const SELL_BOX = "0x000000000000000000000000c0ffee00000000000000000000000000000000b0"; // a predicted RhSellBox
const count0 = num((await call(MERKLE_HOOK, "count"))[0]);
const s0 = await strk(user.addr);
const half = AMT / 2n;
// The Cairo TokenRouter uses the per-call hook ONLY when hook_metadata is Some; with None it falls back to the copy's
// configured hook (the 10.178 STRK protocol-fee hook). First the trap, then the working shapes.
const trap = await exec(user, [{ to: copy, fn: "transfer_remote", cd: [RH_DOMAIN, ...E.u256(BigInt(SELL_BOX)), ...E.u256(half), ...E.u256(0n), 1, 0, zeroFeeHook] }]);
check("S3.0 TRAP: hook_metadata = None with hook = Some(ZeroFeeHook) is ignored by the synthetic and refused for the missing 10.178 STRK", !trap.ok && /fee/i.test(trap.reason), trap.reason);
const stdMeta = "0x0001" + hexN(0, 32) + hexN(250000, 32) + hexN(BigInt(user.addr), 32); // StandardHookMetadata v1
const shapes = [["Some(empty bytes)", "0x"], ["Some(StandardHookMetadata v1)", stdMeta]];
let burnZero = { ok: false, reason: "not tried" }, shapeUsed = null;
for (const [label, meta] of shapes) {
  burnZero = await exec(user, [{ to: copy, fn: "transfer_remote", cd: [RH_DOMAIN, ...E.u256(BigInt(SELL_BOX)), ...E.u256(half), ...E.u256(0n), 0, ...bytesOf(meta), 0, zeroFeeHook] }]);
  console.log(`  transfer_remote hook_metadata ${label} + hook Some(ZeroFeeHook): ${burnZero.ok ? "ok" : burnZero.reason}`);
  if (burnZero.ok) { shapeUsed = label; break; }
}
const s1 = await strk(user.addr);
const dz = burnZero.ok ? dispatched(burnZero.rc) : null;
const count1 = num((await call(MERKLE_HOOK, "count"))[0]);
const okBody = dz && dz.destination === RH_DOMAIN && num(dz.recipient) === num(ROUTER) && dz.body === tokenMsg(BigInt(SELL_BOX), half) && num(dz.sender) === num(copy);
check(`S3.1 transfer_remote(hook_metadata = ${shapeUsed ?? "?"}, hook = Some(ZeroFeeHook), value 0): burns, dispatches to the Robinhood router, NO Hyperlane fee, merkle count +1`,
  burnZero.ok && okBody && s0 - s1 === feeOf(burnZero.rc) && count1 === count0 + 1n,
  burnZero.reason || `STRK spent ${(s0 - s1)} = tx fee ${feeOf(burnZero.rc)} fri; merkle count ${count0} -> ${count1}; body ok ${!!okBody}`);
const supAfter = u256of(await call(copy, "total_supply"));
check("S3.2 the burned S- left total supply (backing stays 1:1)", supAfter === AMT - half, `${supAfter}`);
const fee = num((await call(W.hook, "get_protocol_fee"))[0]);
const s2 = await strk(user.addr);
const burnDefault = await exec(user, [
  { to: W.strk, fn: "approve", cd: [copy, ...E.u256(fee)] },
  { to: copy, fn: "transfer_remote", cd: [RH_DOMAIN, ...E.u256(BigInt(SELL_BOX)), ...E.u256(half / 2n), ...E.u256(fee), 1, 1] },
]);
const s3 = await strk(user.addr);
check("S3.3 the same burn with hook = None pays Hyperlane's default protocol fee", burnDefault.ok && s2 - s3 - feeOf(burnDefault.rc) === fee,
  burnDefault.reason || `fee ${Number(fee) / 1e18} STRK (${fee})`);
const noFee = await exec(user, [{ to: copy, fn: "transfer_remote", cd: [RH_DOMAIN, ...E.u256(BigInt(SELL_BOX)), ...E.u256(1n), ...E.u256(0n), 1, 1] }]);
check("S3.4 with hook = None and no fee, the burn is refused (no free ride on the default hook)", !noFee.ok);

// ═════════════ T-S4: a rescue request from the user's own Starknet account ═════════════
const ROUTE = "0x000000000000000000000000a11ce00000000000000000000000000000005eed"; // stands for RhStockRoute
const payTo = "0x00000000000000000000000000000000000000e1";
const order = encodeAbiParameters(parseAbiParameters("bytes32"), [pad(user.addr, { size: 32 })]);
const body = encodeAbiParameters(parseAbiParameters("uint8, bytes, uint8, address, bytes32, address, uint256, uint64, uint64"), [3, order, 1, payTo, pad("0x0", { size: 32 }), "0x0000000000000000000000000000000000000000", 0n, 0n, 1n]);
const s4 = await strk(user.addr);
const resc = await exec(user, [{ to: W.mailbox, fn: "dispatch", cd: [RH_DOMAIN, ...E.u256(BigInt(ROUTE)), ...bytesOf(body), ...E.u256(0n), 1, 0, zeroFeeHook] }]);
const s5 = await strk(user.addr);
const dr = resc.ok ? dispatched(resc.rc) : null;
check("S4.1 the user's account dispatches the rescue to RhStockRoute through the mailbox, zero Hyperlane fee",
  resc.ok && dr && dr.body === body && num(dr.sender) === num(user.addr) && dr.origin === SN_DOMAIN && dr.destination === RH_DOMAIN && num(dr.recipient) === num(ROUTE) && s4 - s5 === feeOf(resc.rc),
  resc.reason || `body ${dr?.body === body ? "byte-exact" : "DIFFERS"}, sender ${dr?.sender}`);
// an odd-length body (not ABI-shaped) to pin the Bytes last-word padding rule as well
const oddBody = "0x" + "ab".repeat(37);
const odd = await exec(user, [{ to: W.mailbox, fn: "dispatch", cd: [RH_DOMAIN, ...E.u256(BigInt(ROUTE)), ...bytesOf(oddBody), ...E.u256(0n), 1, 0, zeroFeeHook] }]);
const dodd = odd.ok ? dispatched(odd.rc) : null;
check("S4.2 a 37-byte body comes out byte-exact too (Cairo Bytes: the short last word is right-padded)", odd.ok && dodd?.body === oddBody, odd.reason || dodd?.body);
// a full-size rescue for an expired BUY box (the 9-field body around an ABI-encoded BuyOrder), LAYERSWAP action
const buyOrder = encodeAbiParameters(
  parseAbiParameters("(bytes32 snUser, address stock, uint256 minIn, uint256 minRate, uint256 keeperFee, uint16 feeBps, uint64 deadline, bytes32 salt, uint8 lane)"),
  [{ snUser: pad(user.addr, { size: 32 }), stock: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", minIn: 9_800_000n, minRate: 7_300_000_000_000n, keeperFee: 250_000n, feeBps: 0, deadline: 1_799_000_000n, salt: keccak256(toHex("vector-salt")), lane: 0 }],
);
const buyBody = encodeAbiParameters(parseAbiParameters("uint8, bytes, uint8, address, bytes32, address, uint256, uint64, uint64"),
  [1, buyOrder, 2, "0x0000000000000000000000000000000000000000", pad(toHex(30_264_583n), { size: 32 }), "0x2Fc617E933a52713247CE25730f6695920B3befe", 9_700_000n, 1_800_100_000n, 7n]);
const rb = await exec(user, [{ to: W.mailbox, fn: "dispatch", cd: [RH_DOMAIN, ...E.u256(BigInt(ROUTE)), ...bytesOf(buyBody), ...E.u256(0n), 1, 0, zeroFeeHook] }]);
const drb = rb.ok ? dispatched(rb.rc) : null;
check(`S4.3 a ${(buyBody.length - 2) / 2}-byte BUY/LAYERSWAP rescue body comes out byte-exact`, rb.ok && drb?.body === buyBody && num(drb.sender) === num(user.addr), rb.reason || drb?.body?.slice(0, 80));
if (dr) {
  writeFileSync(`${CONTRACTS}/test/stockroute/fixtures/sn-rescue-vectors.json`, JSON.stringify({
    note: "Emitted by Starknet's Hyperlane mailbox on a local mainnet fork (sn-devnet-routeb.mjs T-S4). sender = the user's Starknet account.",
    sender: dr.sender, payTo, body: dr.body, message: dr.message, messageId: keccak256(dr.message), oddBody: dodd?.body ?? null,
    buyBody: drb?.body ?? null, buyMessage: drb?.message ?? null,
  }, null, 2));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
console.log(JSON.stringify({ snRhIsm, testIsm, copy, zeroFeeHook }));
process.exit(failed.length ? 1 : 0);
