// MAINNET deploy + proof of the Starknet FAST LANE (instant, trustless Arc -> Starknet):
//   Starknet: UniFastLane (web/cairo/fast_lane, declared once) - pays a user from a fronter's copies at once, repays the
//   fronter from the delivered copies only for an exact match, else pays the user itself;
//   Arc: UniFastLaneArc (contracts/src/crosschain) - one call: the route's Warp transfer to the lane + the intent.
// Then a dust move on the --arc dust route (contracts/crosschain/starknet-arc-dust.json) to a FRESH Starknet address,
// fronted by the dust Starknet account (it holds a few copies from the fast-relay runs), timed end to end; then the
// settlement watched until Hyperlane delivers both messages and the fronter is repaid.
// DRY RUN unless --send. State: contracts/crosschain/starknet-fastlane.json. ARC_RPC (default Arc's public endpoint).
//   node --conditions=react-server --experimental-strip-types scripts/multichain-starknet-fastlane.mjs [--send]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { register, createRequire } from "node:module";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, parseEventLogs, defineChain, getContractAddress, pad, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { Account, RpcProvider, hash, json, CallData } = require("starknet");
const SN = await import("../lib/multichain/starknet.ts");
const E = await import("../lib/starknet/encode.ts");
const root = new URL("../../", import.meta.url);
const SEND = process.argv.includes("--send");
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const stFile = new URL("contracts/crosschain/starknet-fastlane.json", root);
const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : {};
const save = () => writeFileSync(stFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const dust = JSON.parse(readFileSync(new URL("contracts/crosschain/starknet-arc-dust.json", root), "utf8"));
const W = SN.STARKNET_WARP.mainnet;
const MAILBOX_ARC = "0x7f50C5776722630a0024fAE05fDe8b47571D7B39";
const HUB = "0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B";
const AMOUNT = 10n ** 15n; // 0.001 dust token

// ── clients + keys (the dust keys, gitignored) ──
const ARC_RPC = process.env.ARC_RPC || "https://rpc.mainnet.arc.io";
const SN_RPC = process.env.STARKNET_RPC || "https://starknet-rpc.publicnode.com";
const chain = defineChain({ id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC_RPC] } } });
const evm = privateKeyToAccount(readFileSync(new URL(".env.mainnet-dust.local", root), "utf8").match(/^DUST_EVM_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const pc = createPublicClient({ chain, transport: http(ARC_RPC) });
const wc = createWalletClient({ chain, account: evm, transport: http(ARC_RPC) });
const provider = new RpcProvider({ nodeUrl: SN_RPC });
const snKey = JSON.parse(readFileSync(new URL("contracts/crosschain/.starknet-mainnet-dust/account.json", root), "utf8")).privateKey;
const acct = new Account({ provider, address: dust.starknetAccount, signer: snKey });
const raw = async (method, params) => { const j = await (await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw Object.assign(new Error(JSON.stringify(j.error).slice(0, 300)), { code: j.error.code }); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "pre_confirmed" }).catch(() => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" }));
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const snBal = (token, who) => call(token, "balance_of", [who]).then((r) => u256(r));
const strk = await snBal(W.strk, dust.starknetAccount);

// ── 0. what it costs ──
const dir = new URL("web/cairo/fast_lane/target/dev/", root);
const cls = { contract: json.parse(readFileSync(new URL("fast_lane_FastLane.contract_class.json", dir), "utf8")), casm: json.parse(readFileSync(new URL("fast_lane_FastLane.compiled_contract_class.json", dir), "utf8")) };
const classHash = hash.computeContractClassHash(cls.contract);
const declared = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash }).then(() => true).catch(() => false);
const declareFee = declared ? 0n : await acct.estimateDeclareFee(cls).then((e) => BigInt(e.overall_fee ?? 0)).catch((e) => { log("declare estimate failed", String(e.message).slice(0, 200)); return null; });
const copies = await snBal(dust.copy, dust.starknetAccount);
const nonce = await pc.getTransactionCount({ address: evm.address });
const arcLane = st.arcLane ?? getContractAddress({ from: evm.address, nonce: BigInt(nonce) });
log("Starknet dust account", dust.starknetAccount, Number(strk) / 1e18, "STRK; copies to front with", formatUnits(copies, 18));
log("FastLane class", classHash, declared ? "declared" : `declare ≈ ${declareFee == null ? "?" : Number(declareFee) / 1e18} STRK`);
log("Arc lane (next CREATE of the dust key)", arcLane, "nonce", nonce, "| Arc native", formatUnits(await pc.getBalance({ address: evm.address }), 18), "USDC");
if (!SEND) { log("DRY RUN"); process.exit(0); }

// ── 1. Starknet lane (its constructor names the Arc lane, so the Arc deploy must be the dust key's next CREATE) ──
if (!st.lane) {
  if (!declared) {
    const r = await acct.declare(cls);
    await provider.waitForTransaction(r.transaction_hash);
    st.declareTx = r.transaction_hash; save();
    log("1a. declared", r.transaction_hash);
  }
  if ((await pc.getTransactionCount({ address: evm.address })) !== nonce) throw new Error("the dust EVM nonce moved: rerun");
  st.arcLane = arcLane; save();
  const ctor = [W.mailbox, W.ism, 5042, dust.starknetAccount]; // admin = the dust account (names the Arc lane once, below)
  const r = await acct.deployContract({ classHash, constructorCalldata: ctor });
  await provider.waitForTransaction(r.transaction_hash);
  st.lane = SN.normSn(r.contract_address); st.laneTx = r.transaction_hash; save();
  log("1b. Starknet lane", st.lane);
}
// ── 2. Arc lane ──
if (!st.arcDeployed) {
  const art = JSON.parse(readFileSync(new URL("contracts/out/UniFastLaneArc.sol/UniFastLaneArc.json", root), "utf8"));
  const h = await wc.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [MAILBOX_ARC, HUB, pad(st.lane, { size: 32 })] });
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success" || rc.contractAddress?.toLowerCase() !== st.arcLane.toLowerCase()) throw new Error(`Arc lane landed at ${rc.contractAddress}, expected ${st.arcLane}`);
  st.arcDeployed = h; save();
  log("2. Arc lane", st.arcLane, h);
}
if (!st.arcSet) {
  const r = await acct.execute([{ contractAddress: st.lane, entrypoint: "set_arc_lane", calldata: E.u256(BigInt(st.arcLane)) }]);
  await provider.waitForTransaction(r.transaction_hash);
  st.arcSet = r.transaction_hash; save();
  log("2b. Starknet lane names the Arc lane", r.transaction_hash);
}

// ── 3. the instant move: Arc send -> fronted on Starknet ──
const LANE_ABI = parseAbi([
  "function send(address router, bytes32 user, uint256 amount) payable returns (uint256)",
  "function quote(address router, bytes32 user, uint256 amount) view returns (uint256, uint256)",
  "event Sent(uint256 indexed n, address indexed from, address indexed router, bytes32 copy, bytes32 user, uint256 amount, bytes32 warpId, bytes32 intentId)",
]);
const user = st.user ?? SN.normSn("0x" + (BigInt(hash.computePoseidonHash("0x" + Date.now().toString(16), "0x46415354")) % (1n << 250n)).toString(16));
st.user = user; save();
if (!st.move) {
  if ((await pc.readContract({ address: dust.token, abi: erc20Abi, functionName: "allowance", args: [evm.address, st.arcLane] })) < AMOUNT) {
    const h = await wc.writeContract({ address: dust.token, abi: erc20Abi, functionName: "approve", args: [st.arcLane, 10n ** 18n] });
    await pc.waitForTransactionReceipt({ hash: h });
  }
  const [wf, inf] = await pc.readContract({ address: st.arcLane, abi: LANE_ABI, functionName: "quote", args: [dust.router, pad(user, { size: 32 }), AMOUNT] });
  log("3. fees: warp", formatUnits(wf, 18), "+ intent", formatUnits(inf, 18), "USDC");
  const t0 = Date.now();
  const h = await wc.writeContract({ address: st.arcLane, abi: LANE_ABI, functionName: "send", args: [dust.router, pad(user, { size: 32 }), AMOUNT], value: ((wf + inf) * 11n) / 10n });
  const rc = await pc.waitForTransactionReceipt({ hash: h, pollingInterval: 200 });
  if (rc.status !== "success") throw new Error("send reverted");
  const tArc = Date.now() - t0;
  const ev = parseEventLogs({ abi: LANE_ABI, logs: rc.logs, eventName: "Sent" })[0].args;
  // the fronter: approve + front in ONE Starknet multicall, the moment the Arc transaction is in
  const r = await acct.execute([
    { contractAddress: dust.copy, entrypoint: "approve", calldata: [st.lane, ...E.u256(ev.amount)] },
    { contractAddress: st.lane, entrypoint: "front", calldata: [...E.u256(ev.n), dust.copy, user, ...E.u256(ev.amount)] },
  ]);
  let tFront = null;
  for (let i = 0; i < 100 && tFront === null; i++) {
    if ((await snBal(dust.copy, user).catch(() => 0n)) >= ev.amount) tFront = Date.now() - t0;
    else await new Promise((res) => setTimeout(res, 250));
  }
  st.move = { arcTx: h, n: ev.n.toString(), frontTx: r.transaction_hash, arcMs: tArc, userPaidMs: tFront, at: t0 }; save();
  log(`3. Arc confirmed in ${tArc} ms; USER PAID on Starknet in ${tFront} ms (front ${r.transaction_hash})`);
}
// ── 4. settlement: Hyperlane delivers the copies + the intent, the lane repays the fronter ──
const t1 = Date.now();
let state = 0;
while (Date.now() - t1 < 20 * 60_000) {
  const r = await call(st.lane, "intent", [...E.u256(BigInt(st.move.n))]).catch(() => null);
  state = r ? Number(r[r.length - 1]) : 0;
  if (state === 2) break;
  if (state === 1) await acct.execute([{ contractAddress: st.lane, entrypoint: "settle", calldata: [...E.u256(BigInt(st.move.n))] }]).catch(() => {});
  await new Promise((res) => setTimeout(res, 5_000));
}
const fronter = await call(st.lane, "fronter_of", [...E.u256(BigInt(st.move.n)), dust.copy, user, ...E.u256(AMOUNT)]);
st.settled = { state, secsAfterSend: Math.round((Date.now() - st.move.at) / 1000), fronter: fronter[0], userBalance: (await snBal(dust.copy, user)).toString(), laneBalance: (await snBal(dust.copy, st.lane)).toString() };
save();
log("4. settlement", JSON.stringify(st.settled));
if (state !== 2 || BigInt(st.settled.userBalance) !== AMOUNT || BigInt(st.settled.laneBalance) !== 0n) { log("NOT SETTLED as expected"); process.exit(1); }
log(`DONE: user paid in ${st.move.userPaidMs} ms after the Arc send; fronter repaid by Hyperlane's delivery ${st.settled.secsAfterSend}s after it; user holds exactly the amount, the lane holds nothing.`);
