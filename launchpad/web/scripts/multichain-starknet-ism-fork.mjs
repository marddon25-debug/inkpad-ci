// Opt-in proof (not in npm test): the UniPad Starknet ISM that lets Arc and Robinhood messages into a Starknet copy,
// on a local Starknet MAINNET FORK, verified against REAL signed Arc and Robinhood mainnet messages.
//   starknet-devnet --seed 0 --port 5084 --host 127.0.0.1 --accounts 5 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> --initial-balance 1000000000000000000000000
//   node --experimental-strip-types scripts/multichain-starknet-ism-fork.mjs        (SN_FORK_RPC to override)
// Why: Starknet's default ISM refuses origins 5042/4663 ("Origin not found"). The fix is one shared ISM, built only from
// Hyperlane's own declared Starknet classes, then renounced:
//   default-fallback routing ISM (Hyperlane's `default_fallback_routing_ism`, vendored from its release in
//   contracts/crosschain/starknet-classes/, declared here): 5042, 4663 -> aggregation 2/2 [message-id multisig (Arc/RH
//   validators, 2/2), Hyperlane's pausable ISM]; every other origin -> the mailbox's CURRENT default ISM, read at each
//   verify (so those keep following Hyperlane's own validator rotations; a pinned default would freeze them).
// Arc and Robinhood are signed by the same two validators (read on Base's default ISM and on both chains'
// ValidatorAnnounce, 2026-10-29). Real messages: Arc nonce 898 and Robinhood nonce 1822 (both to Base, delivered),
// whose checkpoints both validators signed; Starknet's verify ignores the destination, so they prove the signatures
// verify on Starknet. What a fork can't show is Hyperlane's relayer delivering Arc -> Starknet: that is the dust probe.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json } = require("starknet");
const fs = require("node:fs");
const { keccak256, encodePacked, recoverMessageAddress } = require("viem");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const SN = await import(`${WEB}/lib/multichain/starknet.ts`);

const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5084/rpc";
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 500)); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [deployer, stranger] = [0, 1].map(mk);
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to, entrypoint: c.fn, calldata: c.cd.map((x) => E.hexFelt(BigInt(x))) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const salt = BigInt(Date.now());
const dep = async (classHash, cd) => {
  const r = await deployer.a.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(BigInt(x))), salt: E.hexFelt(salt), unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return "0x" + BigInt(r.contract_address[0]).toString(16).padStart(64, "0");
};

// ── Hyperlane's declared Starknet classes and mainnet contracts (read 2026-10-29) ──
const CLS = {
  messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
  aggregation: "0x74823a80c14c3c313c9fee09fd84ec710c3df670f34b51c82debb7aa1aeef95",
  fallbackRouting: "0x336fb69b8f362f32d41ba273ab83451ad26b1dd4731f62113241998ca14d688", // not declared on mainnet yet
};
const VENDORED = `${WEB}/../contracts/crosschain/starknet-classes/contracts_default_fallback_routing_ism`;
const MAILBOX = SN.STARKNET_WARP.mainnet.mailbox;
const DEFAULT_ISM = "0x06e66fe528f954d3630228d54fb509efe2fd8a646ab0f2265003c20fbf6d5b0a";
const PAUSABLE = "0x06832fc0e5527abdd293c9f31ceb283946aee598223e35dabba91da259ee79e9";
const ARC_RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03"];
const OTHER_ORIGINS = [1, 10, 56, 137, 143, 8453, 42161, 43114, 1399811149];

// ── real signed messages (Hyperlane explorer + the validators' public signature buckets) ──
const REAL = {
  arc: {
    version: 3, nonce: 898, origin: 5042, sender: "0x56a255a080584de4433d0fe6587f4c0105715589", destination: 8453, recipient: "0x37e637891a558b5b621723cbf8fc771525f280c1",
    body: "0x0000000000000000000000008e3108b540f48758580146107d18004c0c1e84ec00000000000000000000000000000000000000000000000000000000004a7672",
    sigs: ["https://hyperlane-validator-signatures-arc.s3.ap-northeast-2.amazonaws.com/checkpoint_898_with_id.json", "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/arc/checkpoint_898_with_id.json"],
  },
  rh: {
    version: 3, nonce: 1822, origin: 4663, sender: "0x4aaff8cfb43e2cefbbbf4c133c934db6ba7e4c14", destination: 8453, recipient: "0xd9dc65a40e70517da5f4f5cb1f9e5d4b59aa2910",
    body: "0x0400000000000000000000000000000000000000000000000000000000000005bd00006ae3dbfe00000000000000000000000000000000000000000000001532c3824797ff2b990000000000000000000000004933228adcedc76e1f726d113cf0bef24ba55504000000000000000000000000000000000000000000001859914645f2b1f60f90",
    sigs: ["https://hyperlane-validator-signatures-robinhood.s3.ap-northeast-2.amazonaws.com/checkpoint_1820_with_id.json", "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/robinhood/checkpoint_1820_with_id.json"],
  },
};
const hex = (n, bytes) => BigInt(n).toString(16).padStart(bytes * 2, "0");
const packed = (m) => "0x" + hex(m.version, 1) + hex(m.nonce, 4) + hex(m.origin, 4) + hex(m.sender, 32) + hex(m.destination, 4) + hex(m.recipient, 32) + m.body.slice(2);

/** Hyperlane's Cairo Bytes: (size, words) in 16-byte big-endian words; a short last word is RIGHT-padded with zeros
 *  (its plain value fails the signature check: measured on this fork). */
const bytesOf = (h) => { const b = Buffer.from(h.replace(/^0x/, ""), "hex"); const w = []; for (let i = 0; i < b.length; i += 16) { const c = Buffer.alloc(16); b.subarray(i, i + 16).copy(c); w.push("0x" + c.toString("hex")); } return [b.length, w.length, ...w]; };
const msgCd = (m) => [m.version, m.nonce, m.origin, ...E.u256(BigInt(m.sender)), m.destination, ...E.u256(BigInt(m.recipient)), ...bytesOf(m.body)];

/** message-id multisig metadata: merkle hook | root | index | (r|s|v) per validator, in the ISM's validator order. */
async function metadataFor(m) {
  const cps = await Promise.all(m.sigs.map(async (u) => (await fetch(u)).json()));
  const cp = cps[0].value;
  const id = keccak256(packed(m));
  const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [cp.checkpoint.mailbox_domain, cp.checkpoint.merkle_tree_hook_address, "HYPERLANE"]));
  const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, cp.checkpoint.root, cp.checkpoint.index, cp.message_id]));
  const signed = [];
  for (const c of cps) {
    const sig = c.serialized_signature;
    signed.push({ by: (await recoverMessageAddress({ message: { raw: digest }, signature: sig })).toLowerCase(), sig: sig.slice(2) });
  }
  const ordered = ARC_RH_VALIDATORS.map((v) => signed.find((s) => s.by === v.toLowerCase()));
  const head = cp.checkpoint.merkle_tree_hook_address.slice(2) + cp.checkpoint.root.slice(2) + hex(cp.checkpoint.index, 4);
  return { idMatches: id === cp.message_id, signers: ordered.every(Boolean), full: "0x" + head + ordered.map((s) => s?.sig ?? "").join(""), one: "0x" + head + (ordered[0]?.sig ?? "") };
}
/** Aggregation metadata, as Hyperlane's relayer builds it: per module a (start u32, end u32) range into the bytes after
 *  the header (start 0 = no metadata); the multisig gets its metadata, the pausable ISM an empty range. */
const agg2 = (meta) => {
  const m = meta.slice(2);
  const start = 16, end = start + m.length / 2;
  return "0x" + hex(start, 4) + hex(end, 4) + hex(end, 4) + hex(end, 4) + m;
};
let lastErr = "";
const verify = async (ism, meta, m) => { try { const r = await call(ism, "verify", [...bytesOf(meta), ...msgCd(m)]); lastErr = `returned ${r}`; return BigInt(r[0]) === 1n; } catch (e) { lastErr = String(e.message).match(/0x[0-9a-f]+ \('[^']*'\)|Failure reason[^"]{0,200}/)?.[0] ?? String(e.message).slice(-300); return false; } };

// ── build the ISM ──
const msig = await dep(CLS.messageIdMultisig, [deployer.addr, ARC_RH_VALIDATORS.length, ...ARC_RH_VALIDATORS, 2]);
const agg = await dep(CLS.aggregation, [deployer.addr, 2, msig, PAUSABLE, 2]);
const known = await raw("starknet_getClass", { block_id: "latest", class_hash: CLS.fallbackRouting }).then(() => true).catch(() => false);
if (!known) {
  const contract = json.parse(fs.readFileSync(`${VENDORED}.contract_class.json`, "utf8"));
  const casm = json.parse(fs.readFileSync(`${VENDORED}.compiled_contract_class.json`, "utf8"));
  if (hash.computeContractClassHash(contract) !== CLS.fallbackRouting) throw new Error("vendored class hash mismatch");
  const r = await deployer.a.declare({ contract, casm });
  await provider.waitForTransaction(r.transaction_hash);
}
const routing = await dep(CLS.fallbackRouting, [deployer.addr, MAILBOX]);
const init = await exec(deployer, [{ to: routing, fn: "initialize", cd: [2, 5042, 4663, 2, agg, agg] }]);
check("1 the fallback routing ISM (Hyperlane's release class, hash checked) is set up: 5042/4663 -> the aggregation", init.ok && BigInt((await call(routing, "module", [5042]))[0]) === BigInt(agg) && BigInt((await call(routing, "module", [4663]))[0]) === BigInt(agg), init.reason || routing);

const arc = await metadataFor(REAL.arc);
const rh = await metadataFor(REAL.rh);
check("2 the real Arc and Robinhood checkpoints are signed by both validators, for those exact messages", arc.idMatches && arc.signers && rh.idMatches && rh.signers);
check("3 real Arc validator signatures verify on Starknet's message-id multisig", await verify(msig, arc.full, REAL.arc), lastErr);
check("4 a real Arc message passes the UniPad ISM (routing -> 2/2 multisig + Hyperlane's pause switch)", await verify(routing, agg2(arc.full), REAL.arc), lastErr);
check("5 a real Robinhood message passes it too", await verify(routing, agg2(rh.full), REAL.rh), lastErr);
check("6 a tampered Arc message is refused", !(await verify(routing, agg2(arc.full), { ...REAL.arc, body: REAL.arc.body.slice(0, -2) + "ff" })));
check("7 one signature of two is refused", !(await verify(routing, agg2(arc.one), REAL.arc)));
check("8 Arc's signatures don't pass for a message claiming another origin", !(await verify(routing, agg2(arc.full), { ...REAL.arc, origin: 4663 })));
check("9 other origins go to the mailbox's current default ISM", (await Promise.all(OTHER_ORIGINS.map(async (d) => BigInt((await call(routing, "module", [d]))[0]) === BigInt(DEFAULT_ISM)))).every(Boolean));
check("10 an origin the default refuses is refused here too (real Arc signatures on a bogus origin)", !(await verify(routing, agg2(arc.full), { ...REAL.arc, origin: 999999 })));

// ── renounce: nobody can repoint it afterwards ──
const ren = await exec(deployer, [routing, agg, msig].map((to) => ({ to, fn: "renounce_ownership", cd: [] })));
const reset = await exec(deployer, [{ to: routing, fn: "set", cd: [5042, DEFAULT_ISM] }]);
const up = await exec(deployer, [{ to: routing, fn: "upgrade", cd: [CLS.routing] }]);
const strangerSet = await exec(stranger, [{ to: routing, fn: "set", cd: [5042, stranger.addr] }]);
check("11 after renouncing, nobody (deployer included) can repoint, upgrade or re-route it", ren.ok && !reset.ok && !up.ok && !strangerSet.ok, ren.reason);
check("12 it still verifies the real Arc message after renouncing", await verify(routing, agg2(arc.full), REAL.arc), lastErr);

// ── a copy built with it: the mailbox asks the copy, the copy answers with this ISM ──
const net = "mainnet";
const ctor = SN.copyCtor(net, { name: "ISM Fork Cat", symbol: "IFC", decimals: 18 }, deployer.addr);
ctor[ctor.length - 2] = routing;
const copy = await dep(SN.STARKNET_WARP.mainnet.syntheticClass, ctor);
const viaMailbox = await call(MAILBOX, "recipient_ism", E.u256(BigInt(copy))).catch((e) => ["0x0", String(e.message).match(/Failure reason[^"]{0,300}|0x[0-9a-f]+ \('[^']*'\)/)?.[0]]);
const viaCopy = await call(copy, "interchain_security_module").catch(() => ["0x0"]);
check("13 a copy deployed with it: the mailbox resolves the copy's ISM to it", BigInt(viaMailbox[0]) === BigInt(routing) || BigInt(viaCopy[0]) === BigInt(routing), `${viaMailbox[1] ?? ""} copy says ${viaCopy[0]}`);

// ── Hyperlane rotates its default: the copies follow (impersonating the mailbox owner on the fork) ──
const mbOwner = (await call(MAILBOX, "owner"))[0];
let followed = null, why = "";
try {
  await raw("devnet_impersonateAccount", { account_address: mbOwner });
  const ownerAcct = new Account({ provider, address: mbOwner, signer: "0x1" });
  const r = await ownerAcct.execute([{ contractAddress: MAILBOX, entrypoint: "set_default_ism", calldata: [E.hexFelt(BigInt(agg))] }], { skipValidate: true });
  await provider.waitForTransaction(r.transaction_hash);
  followed = BigInt((await call(routing, "module", [8453]))[0]) === BigInt(agg) && BigInt((await call(routing, "module", [5042]))[0]) === BigInt(agg);
  const back = await ownerAcct.execute([{ contractAddress: MAILBOX, entrypoint: "set_default_ism", calldata: [DEFAULT_ISM] }], { skipValidate: true });
  await provider.waitForTransaction(back.transaction_hash);
} catch (e) { why = String(e.message).slice(0, 200); }
check("14 when Hyperlane changes the mailbox's default ISM, other origins follow it (no frozen snapshot)", followed === true, followed === null ? `not run: ${why}` : "");

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
console.log(JSON.stringify({ routing, agg, msig, copy }));
process.exit(failed.length ? 1 : 0);
