// SEPOLIA run of a multi-chain route with a STARKNET member, with the app's own builders (lib/multichain/starknet.ts):
//   1. a Starknet Sepolia account (OZ class, key in contracts/crosschain/.starknet-sepolia/deployer.json, gitignored);
//   2. the route: home = the rehearsal token on Arbitrum Sepolia, Base Sepolia, + Starknet Sepolia (ext) whose copy's
//      address is planned from that account first;
//   3. the copy on Starknet Sepolia in ONE multicall (deploy, enroll, gas, renounce), checked by checkStarknetMember;
//   4. the EVM routers through the testnet hub (exactly the app's deployRoute), each enrolling the copy;
//   5. a move Arbitrum Sepolia -> Starknet Sepolia, watched for delivery by Hyperlane's relayer (no lane today: a test copy
//      with the noop ISM is minted through Sepolia's real Mailbox instead), then a move back out.
// (Run 2026-10-29 also opened an Ekubo pool for the copy; the pool step was removed when every chain moved to the
//  oracle-anchored pool.)
// Resumable; state in contracts/crosschain/hub-testnet-starknet.json. Nothing here touches mainnet.
//   node --experimental-strip-types scripts/multichain-starknet-sepolia.mjs        (WATCH_MIN=60 to wait longer)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { register, createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, pad, parseEventLogs, formatUnits, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { Account, RpcProvider, hash, ec } = require("starknet");
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const C = await import("../lib/multichain/core.ts");
const SN = await import("../lib/multichain/starknet.ts");
const E = await import("../lib/starknet/encode.ts");

const root = new URL("../../", import.meta.url);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const stateFile = new URL("contracts/crosschain/hub-testnet-starknet.json", root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const W = SN.STARKNET_WARP.testnet;

// ── 1. the Starknet Sepolia account ──
const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564"; // OZ account 0.8.1, declared on Sepolia
const keyDir = new URL("contracts/crosschain/.starknet-sepolia/", root);
const keyFile = new URL("deployer.json", keyDir);
if (!existsSync(keyFile)) {
  mkdirSync(keyDir, { recursive: true });
  const pk = "0x" + (BigInt("0x" + randomBytes(32).toString("hex")) % (2n ** 251n)).toString(16);
  writeFileSync(keyFile, JSON.stringify({ privateKey: pk, note: "throwaway Starknet Sepolia key, testnet only" }, null, 2), { mode: 0o600 });
}
const snKey = JSON.parse(readFileSync(keyFile, "utf8")).privateKey;
const pub = ec.starkCurve.getStarkKey(snKey);
const snAccount = SN.normSn(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, [pub], 0));
st.starknetAccount = snAccount;
const SN_RPC = process.env.STARKNET_SEPOLIA_RPC || "https://starknet-sepolia-rpc.publicnode.com";
const provider = new RpcProvider({ nodeUrl: SN_RPC });
const raw = async (method, params) => { const j = await (await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw Object.assign(new Error(JSON.stringify(j.error).slice(0, 400)), { code: j.error.code }); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const strkBal = async (who) => u256(await call(W.strk, "balance_of", [who]));
const acct = new Account({ provider, address: snAccount, signer: snKey });
const deployed = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: snAccount }).then(() => true).catch(() => false);
const funds = await strkBal(snAccount).catch(() => 0n);
log("Starknet Sepolia account", snAccount, "deployed", deployed, "STRK", formatUnits(funds, 18));
const snReady = deployed || funds > 0n;
if (!deployed && funds > 0n) {
  const r = await acct.deployAccount({ classHash: OZ_ACCOUNT_CLASS, constructorCalldata: [pub], addressSalt: pub });
  await provider.waitForTransaction(r.transaction_hash);
  st.accountDeployTx = r.transaction_hash;
  save();
  log("account deployed", r.transaction_hash);
}

// ── 2. the route ──
const evmKey = readFileSync(new URL(".env.testnet.local", root), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const evm = privateKeyToAccount(evmKey);
const RPC = { 421614: "https://sepolia-rollup.arbitrum.io/rpc", 84532: "https://sepolia.base.org" };
const HOME = 421614;
const MEMBERS = [84532, 421614];
const N = Object.fromEntries(MEMBERS.map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC[id]] } } });
  return [id, { pub: createPublicClient({ chain, transport: http(RPC[id]) }), wal: createWalletClient({ chain, account: evm, transport: http(RPC[id]) }) }];
}));
const token = JSON.parse(readFileSync(new URL("contracts/crosschain/hub-testnet.json", root), "utf8")).token; // the rehearsal's home token
const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => N[HOME].pub.readContract({ address: token, abi: erc20Abi, functionName: f })));
const identity = { home: HOME, homeToken: token, deployer: evm.address, name, symbol, decimals, evm: MEMBERS };
const plan = SN.planCopy("testnet", identity, snAccount, st.nonce ?? 0);
st.nonce = plan.nonce;
const spec = C.buildSpec({ home: HOME, token, name, symbol, decimals, deployer: evm.address }, MEMBERS, [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], G.HUB_TESTNET_CHAINS.map((c) => c.domain));
const routers = C.hubRouterAddresses(spec, G.HUB_TESTNET_CHAINS, G.HUB_TESTNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
Object.assign(st, { token, copy: plan.address, salt: C.specSalt(spec), routers });
save();
log("route", st.salt, "copy", plan.address, "routers", routers);

// ── 3. the copy, one multicall, then the checker ──
const readMember = async () => {
  const classHash = await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: plan.address }).catch(() => null);
  if (!classHash) return null;
  const one = (f, cd = []) => call(plan.address, f, cd).catch(() => null);
  const [owner, ism, hook, mailbox, dec, nm, sym, domains, ts] = await Promise.all(["owner", "interchain_security_module", "get_hook", "mailbox", "decimals", "name", "symbol", "domains", "total_supply"].map((f) => one(f)));
  const rr = {}, gas = {};
  for (const d of MEMBERS) { const r = await one("routers", [d]); rr[d] = r ? E.hexFelt(u256(r)) : null; const g = await one("destination_gas", [d]); gas[d] = g ? u256(g) : null; }
  return { classHash, owner: owner?.[0] ?? null, ism: ism?.[0] ?? null, hook: hook?.[0] ?? null, mailbox: mailbox?.[0] ?? null, decimals: dec ? Number(dec[0]) : null, name: nm ? E.decodeString(nm) : null, symbol: sym ? E.decodeString(sym) : null, domains: domains ? domains.slice(1).map(Number) : null, routers: rr, gas, totalSupply: ts ? u256(ts) : null };
};
let member = await readMember();
if (!member && snReady) {
  const calls = SN.copySetupCalls(plan, HOME, routers);
  const r = await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
  const rc = await provider.waitForTransaction(r.transaction_hash);
  if (rc.execution_status !== "SUCCEEDED") throw new Error(`setup reverted: ${rc.revert_reason}`);
  st.copyTx = r.transaction_hash;
  st.copyFee = rc.actual_fee;
  save();
  log("copy deployed + ownerless", r.transaction_hash);
  member = await readMember();
}
if (member) {
  const locked = await N[HOME].pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] }).catch(() => null);
  const homeLive = (await N[HOME].pub.getCode({ address: routers[HOME] })) !== undefined;
  const base = homeLive ? await N[84532].pub.readContract({ address: routers[84532], abi: erc20Abi, functionName: "totalSupply" }).catch(() => 0n) : 0n;
  st.check = SN.checkStarknetMember(member, { net: "testnet", home: HOME, name, symbol, decimals, routers, maxSupply: homeLive ? (locked == null ? null : locked - base) : 0n });
  save();
  log("checkStarknetMember:", st.check.length ? st.check : "OK");
  if (st.check.length) throw new Error("the copy does not check out; no EVM chain is turned on");
} else {
  log(`STOP: fund ${snAccount} with ~5 Sepolia STRK (starknet-faucet.vercel.app), then rerun. The EVM side waits: no EVM router enrolls an unchecked copy.`);
  process.exit(2);
}

// ── 4. the EVM routers, the app's deployRoute ──
const specArg = { ...spec, ext: spec.ext.map((m) => ({ ...m })) };
for (const id of [HOME, ...MEMBERS.filter((d) => d !== HOME)]) {
  const code = await N[id].pub.getCode({ address: routers[id] });
  if (code && code !== "0x") { log("route already on", id); continue; }
  const h = await N[id].wal.writeContract({ address: G.HUB_TESTNET, abi: G.HUB_ABI, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, specArg] });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error(`deployRoute reverted on ${id}`);
  st[`routeTx_${id}`] = h;
  save();
  log("route on", id, routers[id], "gas", rc.gasUsed);
}
const ROUTER = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
  "function routers(uint32) view returns (bytes32)",
  "function destinationGas(uint32) view returns (uint256)",
]);
for (const id of MEMBERS) {
  const [r, g] = await Promise.all([N[id].pub.readContract({ address: routers[id], abi: ROUTER, functionName: "routers", args: [W.domain] }), N[id].pub.readContract({ address: routers[id], abi: ROUTER, functionName: "destinationGas", args: [W.domain] })]);
  if (BigInt(r) !== BigInt(plan.address) || g !== SN.GAS_TO_STARKNET) throw new Error(`router on ${id} doesn't enroll the copy`);
}
log("every EVM router enrolls the Starknet copy with 64k gas");

// ── 5. Arbitrum Sepolia -> Starknet Sepolia ──
// Measured 2026-10-29: the Arbitrum Sepolia and Base Sepolia IGPs have NO gas oracle for Starknet Sepolia
// ("IGP: no gas oracle for domain 23448591"), so the move reverts before anything leaves, and Hyperlane's testnet relayer
// hasn't delivered into Starknet Sepolia since April anyway. If that changes, the real move is sent and watched.
const MAILBOX = parseAbi(["event DispatchId(bytes32 indexed messageId)"]);
const unit = 10n ** BigInt(decimals);
let lane = true;
try { await N[HOME].pub.readContract({ address: routers[HOME], abi: ROUTER, functionName: "quoteGasPayment", args: [W.domain] }); }
catch (e) { lane = false; st.inboundLane = String(e.shortMessage ?? e.message).match(/IGP: [^"\n]*/)?.[0] ?? "quote reverted"; save(); log("no EVM -> Starknet Sepolia lane:", st.inboundLane); }
const exec = async (calls) => {
  const r = await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
  const rc = await provider.waitForTransaction(r.transaction_hash);
  if (rc.execution_status !== "SUCCEEDED") throw new Error(`reverted: ${rc.revert_reason}`);
  return { hash: r.transaction_hash, rc };
};
let copy = plan.address;
if (lane) {
  if (!st.inbound) {
    const allowance = await N[HOME].pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [evm.address, routers[HOME]] });
    if (allowance < 10n * unit) {
      const h = await N[HOME].wal.sendTransaction({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routers[HOME], 1000n * unit] }) });
      await N[HOME].pub.waitForTransactionReceipt({ hash: h });
    }
    const fee = await N[HOME].pub.readContract({ address: routers[HOME], abi: ROUTER, functionName: "quoteGasPayment", args: [W.domain] });
    const h = await N[HOME].wal.writeContract({ address: routers[HOME], abi: ROUTER, functionName: "transferRemote", args: [W.domain, SN.starknetRouter(snAccount), 10n * unit], value: fee + fee / 10n });
    const rc = await N[HOME].pub.waitForTransactionReceipt({ hash: h });
    if (rc.status !== "success") throw new Error("transferRemote to Starknet reverted");
    st.inbound = { tx: h, fee: fee.toString(), messageId: parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId, at: Date.now() };
    save();
  }
  const delivered = async () => BigInt((await call(W.mailbox, "delivered", E.u256(BigInt(st.inbound.messageId))))[0]) !== 0n;
  const end = Date.now() + Number(process.env.WATCH_MIN ?? 20) * 60_000;
  while (!(await delivered().catch(() => false)) && Date.now() < end) await new Promise((r) => setTimeout(r, 15_000));
  st.inbound.delivered = await delivered().catch(() => false);
  save();
  if (!st.inbound.delivered) { log("NOT delivered: Hyperlane's testnet relayer doesn't deliver into Starknet Sepolia. Rerun to check again."); process.exit(3); }
} else {
  // ── 5b. the rest on Sepolia's REAL Mailbox, protocol-fee hook and Ekubo, through a test copy whose ISM is Hyperlane's
  //        own noop ISM (the only change): an inbound message from the enrolled Arbitrum Sepolia router is processed by the
  //        Mailbox and mints; the pool and the move out then run exactly as for the real copy.
  const NOOP_ISM = "0x034b4605a53e6fe4f151183d5a49e47bf4a02dcbdb4350ef02a8123bcbc4cdf5"; // registry noopIsm (starknetsepolia)
  const tPlan = SN.planCopy("testnet", { ...identity, name: `${name} T` }, snAccount, plan.nonce);
  const tCtor = SN.copyCtor("testnet", { name: `${name} T`, symbol, decimals }, snAccount);
  tCtor[tCtor.length - 2] = NOOP_ISM;
  copy = SN.copyAddress("testnet", snAccount, tPlan.salt, tCtor);
  st.testCopy = copy;
  if (!(await raw("starknet_getClassHashAt", { block_id: "latest", contract_address: copy }).catch(() => null))) {
    st.testCopyTx = (await exec(SN.copySetupCalls({ ...tPlan, ctor: tCtor, address: copy }, HOME, routers).slice(0, 3))).hash;
    save();
    log("test copy (noop ISM) deployed", copy);
  }
  if (!st.testInbound) {
    const words = (hex) => { const b = Buffer.from(hex, "hex"); const w = []; for (let i = 0; i < b.length; i += 16) w.push("0x" + b.subarray(i, i + 16).toString("hex")); return [E.hexFelt(b.length), E.hexFelt(w.length), ...w]; };
    const body = words(BigInt(snAccount).toString(16).padStart(64, "0") + (10n * unit).toString(16).padStart(64, "0"));
    const nonce = 900_000 + (Date.now() % 100_000);
    const msg = ["0x3", E.hexFelt(nonce), E.hexFelt(HOME), ...E.u256(BigInt(routers[HOME])), E.hexFelt(W.domain), ...E.u256(BigInt(copy)), ...body];
    const r = await exec([{ contract_address: W.mailbox, entry_point: "process", calldata: ["0x0", "0x0", ...msg] }]);
    st.testInbound = { tx: r.hash, minted: formatUnits(u256(await call(copy, "balance_of", [snAccount])), decimals) };
    save();
    log("Mailbox.process minted", st.testInbound.minted, "on the test copy", r.hash);
  }
}

// ── 6. a move back out ──
if (!st.outbound) {
  const fee = u256(await call(copy, "quote_gas_payment", [84532]));
  const r = await exec(SN.moveOutCalls("testnet", copy, 84532, pad(evm.address, { size: 32 }), 2n * unit, fee));
  const dispatched = r.rc.events.some((e) => BigInt(e.from_address) === BigInt(W.mailbox));
  st.outbound = { tx: r.hash, fee: fee.toString(), dispatched };
  save();
  log("moved 2 out toward Base Sepolia through the Mailbox, fee", formatUnits(fee, 18), "STRK, dispatched", dispatched);
}
log("done");
