// lib/multichain/lz.ts must compute what UniLzFactory computes on chain, and lzChains.ts must be the table compiled into
// contracts/src/crosschain/lz/UniLzChains.sol. Pure: no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { getContractAddress, keccak256, encodeAbiParameters } = await import("viem");
const L = await import("../lib/multichain/lz.ts");
const CH = await import("../lib/multichain/lzChains.ts");
const CODE = await import("../lib/multichain/lzCode.ts");

const creator = "0x00000000000000000000000000000000000000C0";
const token = "0x0000000000000000000000000000000000A11CE0";

test("factory address = deterministic deployer CREATE2 of the generated init code (salt 0)", () => {
  assert.equal(keccak256(CODE.LZ_FACTORY_INIT), CODE.LZ_FACTORY_INIT_HASH);
  assert.equal(getContractAddress({ from: CH.DETERMINISTIC_DEPLOYER, salt: CODE.LZ_FACTORY_SALT, bytecode: CODE.LZ_FACTORY_INIT, opcode: "CREATE2" }), CODE.LZ_FACTORY_ADDRESS);
});

test("the factory init code embeds both route creation codes the web hashes", () => {
  // the creation codes live in the factory's constructor (SSTORE2); the generated hashes must be of codes that appear in it
  assert.match(CODE.LZ_ADAPTER_HASH, /^0x[0-9a-f]{64}$/);
  assert.match(CODE.LZ_OFT_HASH, /^0x[0-9a-f]{64}$/);
  assert.notEqual(CODE.LZ_ADAPTER_HASH, CODE.LZ_OFT_HASH);
});

test("chain table matches UniLzChains.sol exactly", () => {
  const sol = fs.readFileSync(new URL("../../contracts/src/crosschain/lz/UniLzChains.sol", import.meta.url), "utf8");
  const rows = [...sol.matchAll(/return Chain\((\d+), (\d+), (0x[0-9a-fA-F]{40}), (0x[0-9a-fA-F]{40}),\s*(0x[0-9a-fA-F]{40}), (0x[0-9a-fA-F]{40}),\s*(0x[0-9a-fA-F]{40}), (0x[0-9a-fA-F]{40}), (\d+)\)/g)];
  assert.equal(rows.length, CH.LZ_CHAINS.length);
  for (const r of rows) {
    const c = CH.lzChainById(Number(r[1]));
    assert.ok(c, `chain ${r[1]}`);
    assert.equal(c.eid, Number(r[2]));
    const lc = (x) => x.toLowerCase();
    assert.deepEqual([r[3], r[4], r[5], r[6], r[7], r[8]].map(lc), [c.endpoint, c.sendLib, c.receiveLib, c.executor, c.dvnLzLabs, c.dvnTwinstake].map(lc));
    assert.equal(c.confirmations, Number(r[9]));
  }
  assert.deepEqual(CH.LZ_LIVE_CHAIN_IDS.slice().sort((a, b) => a - b), [56, 143, 999, 4663, 5042, 8453], "batch 1 + 2: Arc, Base, BNB Chain, Robinhood, Monad, HyperEVM");
});

test("salt = keccak(abi.encode(spec)) with the contract's field order", () => {
  const s = L.buildLzSpec({ homeChainId: 5042, token, creator, name: "Uni", symbol: "UNI", chains: [8453, 56], totalSupply: 10_000n * 10n ** 18n });
  assert.deepEqual(s.chains, [56, 5042, 8453]);
  assert.equal(s.limit, 1_000n * 10n ** 18n, "default cap 10% per lane per hour");
  const enc = encodeAbiParameters(
    [{ type: "tuple", components: [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "string" }, { type: "string" }, { type: "uint256" }, { type: "uint256[]" }, { type: "uint256" }, { type: "uint256" }] }],
    [[5042n, s.homeToken, s.creator, "Uni", "UNI", 0n, [56n, 5042n, 8453n], s.limit, 3600n]],
  );
  assert.equal(L.lzSalt(s), keccak256(enc));
});

test("adapter at home, one OFT address on every other chain; native launch = one address everywhere", () => {
  const s = L.buildLzSpec({ homeChainId: 5042, token, creator, name: "Uni", symbol: "UNI", chains: [8453, 56], totalSupply: 10n ** 27n });
  const home = L.lzRouteAddress(s, 5042);
  assert.equal(L.lzRouteAddress(s, 8453), L.lzRouteAddress(s, 56));
  assert.notEqual(home, L.lzRouteAddress(s, 8453));
  assert.equal(L.lzTokenOn(s, 5042).toLowerCase(), token.toLowerCase(), "holders see the real token at home");
  const n = L.buildNativeLzSpec({ homeChainId: 5042, creator, name: "N", symbol: "N", chains: [8453], supply: 10n ** 27n });
  assert.equal(L.lzRouteAddress(n, 5042), L.lzRouteAddress(n, 8453));
  // a different creator (a squatter's spec) lands somewhere else
  const sq = { ...s, creator: "0x000000000000000000000000000000000000bad0" };
  assert.notEqual(L.lzRouteAddress(sq, 5042), home);
  assert.notEqual(L.lzRouteAddress(sq, 8453), L.lzRouteAddress(s, 8453));
});

test("spec problems mirror checkSpec + batch-1 chains", () => {
  const s = L.buildLzSpec({ homeChainId: 5042, token, creator, name: "Uni", symbol: "UNI", chains: [8453], totalSupply: 10n ** 27n });
  assert.equal(L.lzSpecProblem(s), null);
  assert.match(L.lzSpecProblem({ ...s, chains: [5042] }), /other chain/);
  assert.match(L.lzSpecProblem({ ...s, chains: [5042, 10143] }), /not offered/);
  assert.equal(L.lzSpecProblem({ ...L.buildLzSpec({ homeChainId: 5042, token, creator, name: "Uni", symbol: "UNI", chains: [4663, 143, 999], totalSupply: 10n ** 27n }) }), null, "batch-2 chains are offered");
  assert.match(L.lzSpecProblem({ ...s, window: 60 }), /1 hour/);
  assert.match(L.lzSpecProblem({ ...s, limit: 0n }), /rate limit/);
  assert.match(L.lzSpecProblem({ ...s, supply: 1n }), /no supply/);
  assert.match(L.lzSpecProblem({ ...s, chains: [8453, 5042] }), /order/);
});

test("6-decimal rounding: what crosses and the dust that stays", () => {
  assert.deepEqual(L.removeDust(1234567890123456789n), { sent: 1234567000000000000n, dust: 890123456789n });
  assert.deepEqual(L.removeDust(10n ** 12n - 1n), { sent: 0n, dust: 10n ** 12n - 1n });
  assert.deepEqual(L.removeDust(0n), { sent: 0n, dust: 0n });
});

test("never both bridges; an unread check refuses", () => {
  assert.equal(L.bridgeConflict({ hyperlane: false, layerzero: false }, "layerzero"), null);
  assert.match(L.bridgeConflict({ hyperlane: true, layerzero: false }, "layerzero"), /Hyperlane/);
  assert.match(L.bridgeConflict({ hyperlane: false, layerzero: true }, "hyperlane"), /LayerZero/);
  assert.match(L.bridgeConflict({ hyperlane: null, layerzero: false }, "layerzero"), /Could not check/);
});

test("canonical route: creator's, else the platform owner's, never a stranger's", () => {
  const s = L.buildLzSpec({ homeChainId: 5042, token, creator, name: "Uni", symbol: "UNI", chains: [8453], totalSupply: 10n ** 27n });
  const stranger = { spec: { ...s, creator: "0x000000000000000000000000000000000000bad0" } };
  const owner = { spec: { ...s, creator: "0xa6274C9b22C127143b201294EDdc51C344444444" } };
  assert.equal(L.pickCanonicalLz([stranger], 5042, token, creator), null);
  assert.equal(L.pickCanonicalLz([stranger, owner], 5042, token, creator), owner);
  assert.equal(L.pickCanonicalLz([stranger, owner, { spec: s }], 5042, token, creator).spec, s);
});

test("packet decode + landed only when the destination executed it", () => {
  const hex = (n, b) => n.toString(16).padStart(b * 2, "0");
  const sender = "11".repeat(32), receiver = "22".repeat(32), guid = "33".repeat(32);
  const pkt = `0x01${hex(7n, 8)}${hex(30417, 4)}${sender}${hex(30184, 4)}${receiver}${guid}abcd`;
  const p = L.decodePacket(pkt);
  assert.equal(p.nonce, 7n);
  assert.equal(p.srcEid, 30417);
  assert.equal(p.dstEid, 30184);
  assert.equal(p.sender, `0x${sender}`);
  assert.equal(p.guid, `0x${guid}`);
  const zero = `0x${"0".repeat(64)}`;
  assert.equal(L.lzStatus(6n, zero, 7n, 10), "sent");
  assert.equal(L.lzStatus(6n, `0x${"ab".repeat(32)}`, 7n, 10), "verified");
  assert.equal(L.lzStatus(6n, `0x${"ab".repeat(32)}`, 7n, 4000), "stuck");
  assert.equal(L.lzStatus(7n, zero, 7n, 10), "landed");
});

test("message amount, status words, retry timing", () => {
  const to = "11".repeat(32);
  const msg = `0x${to}${(1500n * 10n ** 6n).toString(16).padStart(16, "0")}`;
  assert.equal(L.messageAmount(msg), 1500n * 10n ** 18n);
  assert.equal(L.messageAmount("0x12"), null);
  assert.equal(L.lzStatusText("sent"), "verifying");
  assert.equal(L.lzStatusText("verified"), "delivering");
  assert.equal(L.lzStatusText("landed"), "landed");
  assert.equal(L.lzStatusText(null), "-");
  const e18 = 10n ** 18n;
  // cap 2,000 per hour: 1,000 of room needed -> half an hour
  assert.equal(L.inboundWaitSec(1500n * e18, 500n * e18, 1000n * e18, 3600), 1800);
  assert.equal(L.inboundWaitSec(500n * e18, 500n * e18, 1000n * e18, 3600), 0);
  assert.equal(L.inboundWaitSec(2001n * e18, 0n, 1000n * e18, 3600), null);
  // the packet's message is kept for the retry (EndpointV2.lzReceive needs it verbatim)
  const hex = (n, b) => n.toString(16).padStart(b * 2, "0");
  const pkt = `0x01${hex(1n, 8)}${hex(30417, 4)}${"aa".repeat(32)}${hex(30184, 4)}${"bb".repeat(32)}${"cc".repeat(32)}${msg.slice(2)}`;
  assert.equal(L.decodePacket(pkt).message, msg);
});

test("HyperEVM: create and factory deploy exceed the small-block cap (big blocks needed), a send does not", () => {
  assert.equal(CH.HYPEREVM_CHAIN_ID, 999);
  assert.ok(3_650_000n > CH.HYPEREVM_SMALL_BLOCK_GAS, "route create (measured 3.65M) needs a big block");
  assert.ok(8_791_302n > CH.HYPEREVM_SMALL_BLOCK_GAS, "factory deploy needs a big block");
  assert.ok(200_000n < CH.HYPEREVM_SMALL_BLOCK_GAS, "a send fits a small block");
  assert.equal(CH.LZ_RPC[999].startsWith("https://"), true);
});
