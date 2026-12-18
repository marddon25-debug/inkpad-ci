// REAL dust round trip of an Arc token to the live Elysium chain (99901, parent HyperEVM mainnet), through the route in
// lib/multichain/elysium.ts: Arc -> HyperEVM over Hyperlane (UniWarpHub + UniWarpMember), HyperEVM -> Elysium over its
// canonical gateway, and back. Real funds, tiny amounts. Resumable: state in contracts/crosschain/elysium-mainnet-dust.json.
//   1. big blocks on HyperEVM for the deployer (a HyperCore action: the address must be a HyperCore user);
//   2. a test token on Arc; the hub and UniWarpMember on HyperEVM (deterministic deployer, their usual addresses);
//   3. the route (Arc home + HyperEVM member) on both chains; Arc -> HyperEVM (Hyperlane relayer, minutes);
//   4. HyperEVM -> Elysium (canonical deposit, a retryable); locked == minted on every leg;
//   5. back: Elysium -> HyperEVM withdrawal sent through the Inbox (no public sequencer); claimable on the Outbox after
//      the rollup's challenge period (read from the rollup; rerun the script then); HyperEVM -> Arc (Hyperlane) for the rest now.
// Key: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (0xC80f…FC72). Needs ~0.35 HYPE on HyperEVM, a HyperCore asset
// (for step 1), 2 USDC on Arc.   node scripts/multichain-elysium-mainnet-dust.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseEther, encodeAbiParameters, parseEventLogs, maxUint256, keccak256, concat, toHex, hexToSignature, pad, getAddress } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const { encode: msgpack } = require("@msgpack/msgpack");
const { register } = await import("node:module");
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/multichain/core.ts");
const { ELYSIUM } = await import("../lib/multichain/elysium.ts");
const G = await import("../lib/generated/uniWarpHub.ts");
const M = await import("../lib/generated/uniWarpMember.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");

const E = ELYSIUM.mainnet;
const ARC = { id: 5042, rpc: process.env.ARC_RPC || "https://arc.drpc.org", mailbox: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39" };
const HY = { id: 999, rpc: E.parentRpc[0], mailbox: E.parentMailbox };
const STATE = path.join(here, "../../contracts/crosschain/elysium-mainnet-dust.json");
const st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const me = privateKeyToAccount(readFileSync(path.join(here, "../../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const chainOf = (id, rpc, sym) => defineChain({ id, name: String(id), nativeCurrency: { name: sym, symbol: sym, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const side = (id, rpc, sym) => ({ pub: createPublicClient({ chain: chainOf(id, rpc, sym), transport: http(rpc, { retryCount: 4, retryDelay: 1500 }) }), wal: createWalletClient({ chain: chainOf(id, rpc, sym), account: me, transport: http(rpc) }) });
const A = side(ARC.id, ARC.rpc, "USDC"), Y = side(HY.id, HY.rpc, "HYPE"), L = side(E.chainId, E.rpc[0], "HYPE");
const send = async (s, r) => {
  const hash = r.abi ? await s.wal.writeContract({ ...r, account: me }) : await s.wal.sendTransaction({ ...r, account: me });
  const rc = await s.pub.waitForTransactionReceipt({ hash, timeout: 600_000 });
  assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted ${hash}`);
  return rc;
};
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function approve(address,uint256) returns (bool)", "function name() view returns (string)", "function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const WARP = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32 destination) view returns (uint256)"]);

log("account", me.address);
const [usdc, hype, hypeL] = await Promise.all([A.pub.getBalance({ address: me.address }), Y.pub.getBalance({ address: me.address }), L.pub.getBalance({ address: me.address })]);
log(`Arc ${Number(usdc) / 1e18} USDC · HyperEVM ${Number(hype) / 1e18} HYPE · Elysium ${Number(hypeL) / 1e18} HYPE`);
if (hype < parseEther("0.05") || usdc < parseEther("0.8")) throw new Error(`fund ${me.address}: ~0.35 HYPE on HyperEVM, 2 USDC on Arc`);

// ── 1. big blocks (HyperCore L1 action evmUserModify, signed as Hyperliquid's phantom agent) ──
async function bigBlocks(on) {
  const action = { type: "evmUserModify", usingBigBlocks: on };
  const nonce = Date.now();
  const nb = new Uint8Array(8);
  new DataView(nb.buffer).setBigUint64(0, BigInt(nonce));
  const connectionId = keccak256(concat([msgpack(action), nb, new Uint8Array([0])]));
  const signature = await me.signTypedData({
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent", message: { source: "a", connectionId },
  });
  const { r, s, v } = hexToSignature(signature);
  const res = await fetch("https://api.hyperliquid.xyz/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, nonce, signature: { r, s, v: Number(v) }, vaultAddress: null }) }).then((x) => x.json());
  if (res.status !== "ok") throw new Error(`evmUserModify: ${JSON.stringify(res)} (the address must be a HyperCore user: send it any Core asset)`);
  log(`big blocks ${on ? "on" : "off"}`);
}
const deployDD = async (s, deployData, predicted, label) => {
  if (((await s.pub.getCode({ address: predicted })) ?? "0x") !== "0x") return log(`${label} already at ${predicted}`);
  await send(s, { to: G.HUB_DEPLOYER, data: deployData, gas: 12_000_000n });
  log(`${label} deployed at ${predicted}`);
};
const hyMember = M.MEMBER_CHAINS.find((c) => c.domain === 999);
if (!st.deploys) {
  await bigBlocks(true);
  await deployDD(Y, G.HUB_MAINNET_DEPLOY_DATA, G.HUB_MAINNET, "hub on HyperEVM");
  await deployDD(Y, M.MEMBER_DEPLOY_DATA[999], hyMember.member, "UniWarpMember on HyperEVM");
  st.deploys = true;
  save();
}

// ── 2. the test token on Arc ──
if (!st.token) {
  // (a no-value test token: MockERC20, supply to the deployer)
  const art = JSON.parse(readFileSync(path.join(here, "../../contracts/out/MockERC20.sol/MockERC20.json"), "utf8"));
  const { encodeDeployData } = await import("viem");
  const rc = await send(A, { data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: ["UniPad Elysium Test", "UNIELY", 18, 1_000_000n * 10n ** 18n] }), gas: 3_000_000n });
  st.token = rc.contractAddress;
  save();
  log("test token on Arc", st.token);
}
const token = getAddress(st.token);
const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => A.pub.readContract({ address: token, abi: ERC20, functionName: f })));
let spec = C.buildSpec({ home: 5042, token, name, symbol, decimals, deployer: me.address }, [5042], [{ domain: 999, router: `0x${"11".repeat(32)}`, gas: 120_000n }], G.HUB_MAINNET_CHAINS.map((c) => c.domain));
const hyR = C.memberRouterAddress(spec, 999, hyMember.member, HY.mailbox, H.HYP_SYNTHETIC_CODE);
spec = { ...spec, ext: [{ domain: 999, router: C.toBytes32(hyR), gas: 120_000n }] };
const arcR = C.hubRouterAddress(spec, 5042, ARC.mailbox, G.HUB_MAINNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
log("route: Arc", arcR, "HyperEVM", hyR);

// ── 3. the route on both chains, then Arc -> HyperEVM ──
const HUB = parseAbi(["function deployRoute(bytes collateralCode, bytes syntheticCode, (uint32 home, bytes32 homeToken, address deployer, string name, string symbol, uint8 decimals, uint32[] evm, (uint32 domain, bytes32 router, uint256 gas)[] ext) spec) returns (address)"]);
const MEM = parseAbi(["function deployMember(bytes collateralCode, bytes syntheticCode, (uint32 home, bytes32 homeToken, address deployer, string name, string symbol, uint8 decimals, uint32[] evm, (uint32 domain, bytes32 router, uint256 gas)[] ext) spec) returns (address)"]);
if (((await A.pub.getCode({ address: arcR })) ?? "0x") === "0x") { await send(A, { address: G.HUB_MAINNET, abi: HUB, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, spec], gas: 8_000_000n }); log("Arc router deployed"); }
if (((await Y.pub.getCode({ address: hyR })) ?? "0x") === "0x") { const g = await Y.pub.estimateContractGas({ address: hyMember.member, abi: MEM, functionName: "deployMember", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, spec], account: me }); await send(Y, { address: hyMember.member, abi: MEM, functionName: "deployMember", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, spec], gas: (g * 13n) / 10n }); log("HyperEVM member deployed"); }
const AMOUNT = 100n * 10n ** 18n;
if (!st.out) {
  await send(A, { address: token, abi: ERC20, functionName: "approve", args: [arcR, maxUint256] });
  const fee = await A.pub.readContract({ address: arcR, abi: WARP, functionName: "quoteGasPayment", args: [999] });
  const rc = await send(A, { address: arcR, abi: WARP, functionName: "transferRemote", args: [999, C.toBytes32(me.address), AMOUNT], value: fee });
  st.out = { tx: rc.transactionHash, at: Date.now(), feeUsdc: Number(fee) / 1e18 };
  save();
  log("Arc -> HyperEVM sent", rc.transactionHash);
}
for (let i = 0; ; i++) {
  const b = await Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "totalSupply" });
  if (b >= AMOUNT) { st.outArrivedS ??= (Date.now() - st.out.at) / 1000; save(); break; }
  if (i > 400) throw new Error("not delivered on HyperEVM yet: rerun later");
  await sleep(5000);
}
log(`on HyperEVM after ${st.outArrivedS} s`);
const lockedArc = await A.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [arcR] });
assert.equal(lockedArc, await Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "totalSupply" }), "Arc locked == HyperEVM supply");

// ── 4. HyperEVM -> Elysium (canonical deposit) ──
const L1R = parseAbi(["function getGateway(address) view returns (address)", "function calculateL2TokenAddress(address) view returns (address)", "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)"]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const INBOX = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)", "function depositEth() payable returns (uint256)", "function sendL2Message(bytes messageData) returns (uint256)"]);
const gateway = await Y.pub.readContract({ address: E.l1GatewayRouter, abi: L1R, functionName: "getGateway", args: [hyR] });
const l2Token = await Y.pub.readContract({ address: E.l1GatewayRouter, abi: L1R, functionName: "calculateL2TokenAddress", args: [hyR] });
const IN = 60n * 10n ** 18n;
if (!st.deposit) {
  await send(Y, { address: hyR, abi: ERC20, functionName: "approve", args: [gateway, maxUint256] });
  const outbound = await Y.pub.readContract({ address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [hyR, me.address, me.address, IN, "0x"] });
  const baseFee = (await Y.pub.getBlock()).baseFeePerGas ?? (await Y.pub.getGasPrice());
  const subFee = (await Y.pub.readContract({ address: E.inbox, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) * 3n + 1n;
  const maxGas = 1_500_000n, gasPriceBid = ((await L.pub.getGasPrice()) * 3n) / 2n;
  const rc = await send(Y, { address: E.l1GatewayRouter, abi: L1R, functionName: "outboundTransferCustomRefund", args: [hyR, me.address, me.address, IN, maxGas, gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [subFee, "0x"])], value: subFee + maxGas * gasPriceBid, gas: 1_500_000n });
  // HYPE on Elysium for the withdrawal's gas
  await send(Y, { address: E.inbox, abi: INBOX, functionName: "depositEth", value: parseEther("0.01"), gas: 300_000n });
  st.deposit = { tx: rc.transactionHash, at: Date.now() };
  save();
  log("deposit to Elysium sent", rc.transactionHash);
}
for (let i = 0; ; i++) {
  const code = await L.pub.getCode({ address: l2Token }).catch(() => "0x");
  const b = code && code !== "0x" ? await L.pub.readContract({ address: l2Token, abi: ERC20, functionName: "balanceOf", args: [me.address] }) : 0n;
  if (b >= IN || st.withdraw) { st.inArrivedS ??= (Date.now() - st.deposit.at) / 1000; save(); break; }
  if (i > 300) throw new Error("deposit not on Elysium yet (retryable?): rerun later");
  await sleep(4000);
}
log(`on Elysium after ${st.inArrivedS} s; L2 token ${l2Token}`);
const check = async (label) => {
  const [a, ySupply, escrow, lSupply] = await Promise.all([
    A.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [arcR] }),
    Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "totalSupply" }),
    Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "balanceOf", args: [gateway] }),
    L.pub.readContract({ address: l2Token, abi: ERC20, functionName: "totalSupply" }),
  ]);
  log(`${label}: Arc locked ${a / 10n ** 18n} = HyperEVM supply ${ySupply / 10n ** 18n}; HyperEVM gateway escrow ${escrow / 10n ** 18n} = Elysium supply ${lSupply / 10n ** 18n}`);
  assert.equal(a, ySupply, "Arc locked == HyperEVM supply");
  assert.equal(escrow, lSupply, "gateway escrow == Elysium supply");
  return { arcLocked: a, hyperSupply: ySupply, escrow, elysiumSupply: lSupply };
};
st.afterIn = await check("in");
save();

// ── 5a. Elysium -> HyperEVM: the withdrawal, sent through the Inbox (no public sequencer) ──
const L2R = parseAbi(["function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)"]);
const ARBSYS = parseAbi(["event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)"]);
const BACK = 20n * 10n ** 18n;
// the challenge period as the rollup has it NOW (its owner can change it; never a recorded constant)
const CONFIRM_PERIOD = BigInt(await Y.pub.readContract({ address: E.rollup, abi: [{ type: "function", name: "confirmPeriodBlocks", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] }], functionName: "confirmPeriodBlocks" }));
if (!st.withdraw && st.withdrawSent) {
  // a run that died after sending: resume from the receipt, never send a second withdrawal
  const rc = await L.pub.getTransactionReceipt({ hash: st.withdrawSent.l2Hash }).catch(() => null);
  if (!rc) throw new Error(`withdrawal ${st.withdrawSent.l2Hash} was sent and isn't on Elysium yet: rerun later (not resending)`);
  const ev = parseEventLogs({ abi: ARBSYS, logs: rc.logs.filter((l) => l.address.toLowerCase() === "0x0000000000000000000000000000000000000064"), eventName: "L2ToL1Tx" })[0]?.args;
  st.withdraw = { l2Hash: st.withdrawSent.l2Hash, ev, at: st.withdrawSent.at, claimableAfterParentBlock: (BigInt(ev.ethBlockNum) + CONFIRM_PERIOD).toString() };
  save();
}
if (!st.withdraw) {
  const req = await L.wal.prepareTransactionRequest({ account: me, to: E.l2GatewayRouter, data: (await import("viem")).encodeFunctionData({ abi: L2R, functionName: "outboundTransfer", args: [hyR, me.address, BACK, "0x"] }), gas: 800_000n, type: "eip1559" });
  const raw = await me.signTransaction(req);
  const l2Hash = keccak256(raw);
  st.withdrawSent = { l2Hash, at: Date.now() };
  save();
  await send(Y, { address: E.inbox, abi: INBOX, functionName: "sendL2Message", args: [concat(["0x04", raw])], gas: 400_000n });
  let rc = null;
  for (let i = 0; i < 200 && !rc; i++) { rc = await L.pub.getTransactionReceipt({ hash: l2Hash }).catch(() => null); if (!rc) await sleep(3000); }
  assert.ok(rc && rc.status === "success", `withdrawal ${l2Hash} not executed on Elysium`);
  // (ArbSys also emits SendMerkleUpdate in the same tx: only L2ToL1Tx is decoded)
  const ev = parseEventLogs({ abi: ARBSYS, logs: rc.logs.filter((l) => l.address.toLowerCase() === "0x0000000000000000000000000000000000000064"), eventName: "L2ToL1Tx" })[0]?.args;
  assert.ok(ev, `no L2ToL1Tx in ${l2Hash}`);
  st.withdraw = { l2Hash, ev, at: Date.now(), claimableAfterParentBlock: (BigInt(ev.ethBlockNum) + CONFIRM_PERIOD).toString() };
  save();
  log("Elysium -> HyperEVM withdrawal executed on Elysium", l2Hash, "claimable after HyperEVM block", st.withdraw.claimableAfterParentBlock);
}
st.afterWithdrawSent = await check("withdrawal sent (escrow still holds it until the claim)").catch((e) => ({ note: e.message }));
// ── 5b. HyperEVM -> Arc (Hyperlane) for what stayed on HyperEVM: proves the release on Arc now ──
if (!st.home) {
  const left = await Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "balanceOf", args: [me.address] });
  const fee = await Y.pub.readContract({ address: hyR, abi: WARP, functionName: "quoteGasPayment", args: [5042] });
  const before = await A.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [me.address] });
  const rc = await send(Y, { address: hyR, abi: WARP, functionName: "transferRemote", args: [5042, C.toBytes32(me.address), left], value: fee });
  st.home = { tx: rc.transactionHash, amount: left, at: Date.now(), before, feeHype: Number(fee) / 1e18 };
  save();
  log("HyperEVM -> Arc sent", rc.transactionHash);
}
for (let i = 0; ; i++) {
  const b = await A.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [me.address] });
  if (b - BigInt(st.home.before) >= BigInt(st.home.amount)) { st.homeArrivedS ??= (Date.now() - st.home.at) / 1000; save(); break; }
  if (i > 400) throw new Error("not released on Arc yet: rerun later");
  await sleep(5000);
}
log(`released on Arc after ${st.homeArrivedS} s`);
// ── 5c. the Elysium exit, once its challenge period is over ──
const head = await Y.pub.getBlockNumber();
const OUTBOX = parseAbi([
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
  "function isSpent(uint256 index) view returns (bool)",
  "event SendRootUpdated(bytes32 indexed outputRoot, bytes32 indexed l2BlockHash)",
]);
const NODE = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const ev = Object.fromEntries(Object.entries(st.withdraw.ev).map(([k, v]) => [k, /^\d+$/.test(String(v)) ? BigInt(v) : v]));
if (st.withdraw.claimed || (await Y.pub.readContract({ address: E.outbox, abi: OUTBOX, functionName: "isSpent", args: [ev.position] }))) {
  log("Elysium exit already executed on the Outbox");
} else if (head < BigInt(st.withdraw.claimableAfterParentBlock)) {
  log(`Elysium exit claimable in ~${Math.round(Number(BigInt(st.withdraw.claimableAfterParentBlock) - head) / 86400 * 10) / 10} days: rerun then`);
} else {
  // the newest confirmed send root (HyperEVM's getLogs range is capped: 1000-block windows back) and its L2 block's sendCount
  let size = 0n;
  for (let to = head; to > head - 60_000n && size === 0n; to -= 1000n) {
    const l = await Y.pub.getLogs({ address: E.outbox, event: OUTBOX[2], fromBlock: to - 999n, toBlock: to }).catch(() => []);
    if (l.length) size = BigInt((await L.pub.request({ method: "eth_getBlockByHash", params: [l[l.length - 1].args.l2BlockHash, false] })).sendCount);
  }
  if (size <= ev.position) log(`not under a confirmed assertion yet (confirmed sends ${size}, ours #${ev.position}): rerun later`);
  else {
    const [, , proof] = await L.pub.readContract({ address: "0x00000000000000000000000000000000000000C8", abi: NODE, functionName: "constructOutboxProof", args: [size, ev.position] });
    const before = await Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "balanceOf", args: [me.address] });
    const rc = await send(Y, { address: E.outbox, abi: OUTBOX, functionName: "executeTransaction", args: [proof, ev.position, ev.caller, ev.destination, ev.arbBlockNum, ev.ethBlockNum, ev.timestamp, ev.callvalue, ev.data] });
    const after = await Y.pub.readContract({ address: hyR, abi: ERC20, functionName: "balanceOf", args: [me.address] });
    assert.equal(after - before, BACK, "the exit released on HyperEVM");
    st.withdraw.claimed = rc.transactionHash;
    st.afterExit = await check("after the Elysium exit");
    log("Elysium exit executed on the Outbox", rc.transactionHash, "- ROUND TRIP COMPLETE");
  }
}
st.updatedAt = new Date().toISOString();
save();
