// Round trip on the testnets for an Arc token's Elysium leg (NOT run yet: no testnet HYPE; the live-chain run is
// multichain-elysium-mainnet-dust.mjs): HyperEVM testnet (998) <-> Elysium testnet (99801)
// through Elysium's canonical Orbit token bridge (lib/multichain/elysium.ts). The token stands in for the token's
// HyperEVM member (a Hyperlane HypERC20: a plain ERC-20 to the gateway). Arc <-> HyperEVM (Hyperlane) is proven on mainnet
// forks: contracts/test/crosschain/UniWarpMemberFork.t.sol (Arc testnet has no Hyperlane).
//   1. HYPE for HyperEVM: withdraw native HYPE from Elysium (the faucet pays there) and execute it on the Outbox.
//   2. A test ERC-20 on HyperEVM; deposit to Elysium (a retryable: the standard gateway mints the L2 token).
//   3. Locked == minted: the L1 gateway's escrow = the L2 token's total supply.
//   4. Withdraw part back; once an assertion covering it is confirmed, execute it on the Outbox; locked == minted again.
// Resumable (state in crosschain/elysium-testnet.json). Key: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (needs
// Elysium testnet HYPE from https://elysium.kinetiq.xyz/testnet-faucet).
//   node scripts/multichain-elysium-testnet.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseAbiItem, parseEther, encodeAbiParameters, parseEventLogs, maxUint256 } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");

const N = {
  parent: 998, child: 99801,
  parentRpc: "https://rpc.hyperliquid-testnet.xyz/evm", childRpc: "https://testnet-rpc.elysium.kinetiq.xyz",
  l1Router: "0x1aAE2caD8B0249905492087EF230FcCEa3707C45", inbox: "0x11178Df40CBf87a4343f4B3F8B09B366ceFA8Ec0",
  outbox: "0x87391D602aaffB3Fe8051EcCDb75d6EEe8C31060", l2Router: "0x89659883a9d980925733B0A698F117AAb65ac718",
};
const STATE = path.join(here, "../../contracts/crosschain/elysium-testnet.json");
const st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const me = privateKeyToAccount(readFileSync(path.join(here, "../../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const chain = (id, rpc) => defineChain({ id, name: String(id), nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const P = { pub: createPublicClient({ chain: chain(N.parent, N.parentRpc), transport: http(N.parentRpc, { retryCount: 4, retryDelay: 1500 }) }), wal: createWalletClient({ chain: chain(N.parent, N.parentRpc), account: me, transport: http(N.parentRpc) }) };
const C = { pub: createPublicClient({ chain: chain(N.child, N.childRpc), transport: http(N.childRpc, { retryCount: 4, retryDelay: 1000 }) }), wal: createWalletClient({ chain: chain(N.child, N.childRpc), account: me, transport: http(N.childRpc) }) };
const send = async (side, r) => {
  const hash = r.abi ? await side.wal.writeContract({ ...r, account: me }) : await side.wal.sendTransaction({ ...r, account: me });
  const rc = await side.pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  assert.equal(rc.status, "success", `${r.functionName ?? "tx"} reverted ${hash}`);
  return rc;
};

const L1R = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function calculateL2TokenAddress(address l1Token) view returns (address)",
  "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)",
]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const INBOX = parseAbi(["function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);
const L2R = parseAbi(["function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)"]);
const ARBSYS = "0x0000000000000000000000000000000000000064";
const ARBSYS_ABI = parseAbi(["function withdrawEth(address destination) payable returns (uint256)", "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)"]);
const NODE = "0x00000000000000000000000000000000000000C8";
const NODE_ABI = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const OUTBOX = parseAbi([
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
  "function isSpent(uint256 index) view returns (bool)",
  "event SendRootUpdated(bytes32 indexed outputRoot, bytes32 indexed l2BlockHash)",
]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

/** The newest confirmed send count on the parent: the latest SendRootUpdated (scanned back in 1000-block windows: the
 *  HyperEVM RPC's getLogs range cap), its L2 block's sendCount. */
async function confirmedSendCount() {
  const head = await P.pub.getBlockNumber();
  for (let to = head; to > head - 30_000n; to -= 1000n) {
    const l = await P.pub.getLogs({ address: N.outbox, event: OUTBOX[2], fromBlock: to - 999n, toBlock: to }).catch(() => []);
    if (l.length) {
      const b = await C.pub.request({ method: "eth_getBlockByHash", params: [l[l.length - 1].args.l2BlockHash, false] });
      return BigInt(b.sendCount);
    }
  }
  return 0n;
}
/** Wait until the L2->L1 message at `position` is under a confirmed assertion, then execute it on the Outbox. */
async function claim(ev, label) {
  if (await P.pub.readContract({ address: N.outbox, abi: OUTBOX, functionName: "isSpent", args: [ev.position] })) return log(`${label}: already executed`);
  const t0 = Date.now();
  for (;;) {
    const size = await confirmedSendCount();
    if (size > ev.position) {
      const [, , proof] = await C.pub.readContract({ address: NODE, abi: NODE_ABI, functionName: "constructOutboxProof", args: [size, ev.position] });
      const rc = await send(P, { address: N.outbox, abi: OUTBOX, functionName: "executeTransaction", args: [proof, ev.position, ev.caller, ev.destination, ev.arbBlockNum, ev.ethBlockNum, ev.timestamp, ev.callvalue, ev.data] });
      log(`${label}: executed on the Outbox ${rc.transactionHash} after ${Math.round((Date.now() - t0) / 60000)} min of waiting`);
      return rc;
    }
    log(`${label}: waiting for a confirmed assertion (confirmed sends ${size}, ours #${ev.position})`);
    await sleep(60_000);
  }
}
// (ArbSys also emits SendMerkleUpdate in the same tx: only L2ToL1Tx is decoded)
const l2ToL1Of = (rc) => parseEventLogs({ abi: ARBSYS_ABI, logs: rc.logs.filter((l) => l.address.toLowerCase() === ARBSYS), eventName: "L2ToL1Tx" })[0]?.args;

log("account", me.address);
const [hypeP, hypeC] = await Promise.all([P.pub.getBalance({ address: me.address }), C.pub.getBalance({ address: me.address })]);
log(`HYPE: HyperEVM testnet ${Number(hypeP) / 1e18}, Elysium testnet ${Number(hypeC) / 1e18}`);

// ── 1. HYPE onto HyperEVM (the faucet pays on Elysium): a native withdrawal ──
if (hypeP < parseEther("0.05") && !st.hypeOut) {
  if (hypeC < parseEther("0.6")) throw new Error(`needs Elysium testnet HYPE on ${me.address} (https://elysium.kinetiq.xyz/testnet-faucet)`);
  const rc = await send(C, { address: ARBSYS, abi: ARBSYS_ABI, functionName: "withdrawEth", args: [me.address], value: parseEther("0.5") });
  st.hypeOut = { tx: rc.transactionHash, ev: l2ToL1Of(rc) };
  save();
  log("HYPE withdrawal sent", rc.transactionHash);
}
if (st.hypeOut && !st.hypeOut.done) {
  const ev = Object.fromEntries(Object.entries(st.hypeOut.ev).map(([k, v]) => [k, /^\d+$/.test(String(v)) ? BigInt(v) : v]));
  const rc = await claim(ev, "HYPE withdrawal");
  st.hypeOut.done = rc?.transactionHash ?? true;
  save();
}

// ── 2. the test token on HyperEVM, deposited to Elysium ──
if (!st.token) {
  const art = JSON.parse(readFileSync(process.env.TOKEN_ARTIFACT ?? path.join(here, "../../contracts/out/UniOracleHookArcParity.t.sol/ParityCopy.json"), "utf8"));
  const rc = await send(P, { data: art.bytecode.object });
  st.token = rc.contractAddress;
  save();
  log("test token on HyperEVM", st.token);
}
const token = st.token;
const l2Token = await P.pub.readContract({ address: N.l1Router, abi: L1R, functionName: "calculateL2TokenAddress", args: [token] });
const gateway = await P.pub.readContract({ address: N.l1Router, abi: L1R, functionName: "getGateway", args: [token] });
log("L1 gateway", gateway, "L2 token", l2Token);
const AMOUNT = 1_000n * 10n ** 18n;
if (!st.deposit) {
  await send(P, { address: token, abi: ERC20, functionName: "approve", args: [gateway, maxUint256] });
  const data = "0x"; // extra data for the gateway (none)
  const outbound = await P.pub.readContract({ address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [token, me.address, me.address, AMOUNT, data] });
  const baseFee = (await P.pub.getBlock()).baseFeePerGas ?? (await P.pub.getGasPrice());
  const subFee = ((await P.pub.readContract({ address: N.inbox, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) * 3n) + 1n;
  const maxGas = 1_500_000n; // the first deposit deploys the L2 token
  const gasPriceBid = ((await C.pub.getGasPrice()) * 3n) / 2n;
  const t0 = Date.now();
  const rc = await send(P, { address: N.l1Router, abi: L1R, functionName: "outboundTransferCustomRefund", args: [token, me.address, me.address, AMOUNT, maxGas, gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [subFee, data])], value: subFee + maxGas * gasPriceBid, gas: 900_000n });
  st.deposit = { tx: rc.transactionHash, at: t0 };
  save();
  log("deposit sent", rc.transactionHash);
}
for (let i = 0; ; i++) {
  const code = await C.pub.getCode({ address: l2Token });
  const bal = code && code !== "0x" ? await C.pub.readContract({ address: l2Token, abi: ERC20, functionName: "balanceOf", args: [me.address] }) : 0n;
  if (bal >= AMOUNT || st.withdraw) { if (!st.depositArrivedS) { st.depositArrivedS = (Date.now() - st.deposit.at) / 1000; save(); } break; }
  if (i > 200) throw new Error("deposit did not arrive on Elysium (a retryable left for manual redeem?)");
  await sleep(3000);
}
log(`deposit on Elysium after ${st.depositArrivedS} s`);

// ── 3. locked == minted ──
const check = async (label) => {
  const [escrow, minted] = await Promise.all([
    P.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [gateway] }),
    C.pub.readContract({ address: l2Token, abi: ERC20, functionName: "totalSupply" }),
  ]);
  log(`${label}: locked on HyperEVM ${escrow / 10n ** 18n}, minted on Elysium ${minted / 10n ** 18n}`);
  assert.equal(escrow, minted, "locked == minted");
  return { escrow: escrow.toString(), minted: minted.toString() };
};
st.afterDeposit = await check("after the deposit");
save();

// ── 4. part back ──
const BACK = 400n * 10n ** 18n;
if (!st.withdraw) {
  const rc = await send(C, { address: N.l2Router, abi: L2R, functionName: "outboundTransfer", args: [token, me.address, BACK, "0x"] });
  st.withdraw = { tx: rc.transactionHash, ev: l2ToL1Of(rc), at: Date.now() };
  save();
  log("withdrawal sent on Elysium", rc.transactionHash);
}
if (!st.withdraw.done) {
  const ev = Object.fromEntries(Object.entries(st.withdraw.ev).map(([k, v]) => [k, /^\d+$/.test(String(v)) ? BigInt(v) : v]));
  const before = await P.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [me.address] });
  const rc = await claim(ev, "token withdrawal");
  const after = await P.pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [me.address] });
  assert.equal(after - before, BACK, "the withdrawn amount released on HyperEVM");
  st.withdraw.done = rc?.transactionHash ?? true;
  st.withdrawWaitMin = (Date.now() - st.withdraw.at) / 60000;
  save();
}
st.afterWithdraw = await check("after the withdrawal");
st.finishedAt = new Date().toISOString();
save();
log("ELYSIUM TESTNET ROUND TRIP PASSED", JSON.stringify({ depositArrivedS: st.depositArrivedS, withdrawWaitMin: st.withdrawWaitMin }));
