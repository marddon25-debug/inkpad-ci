// MAINNET dust run of a multi-chain route with a STARKNET member: the one real test before Starknet is offered to
// creators (testnet can't do it: Hyperlane's testnet validators for Starknet Sepolia stopped signing, see
// MULTICHAIN_PLAN.md "Starknet member"). Uses the app's own builders, two throwaway keys made here, and a throwaway token:
//   1. Base: the UniWarpHub (deterministic, ownerless, same address the owner would deploy) if it isn't there yet;
//   2. Base: a throwaway home token (fixed supply to the throwaway key);
//   3. Starknet: the throwaway account (OZ), then the token's copy in ONE multicall (deploy, enroll, gas, renounce),
//      checked by checkStarknetMember;
//   4. Base: the home route (deployRoute), enrolling the copy;
//   5. Base -> Starknet: 1 token, watched until Hyperlane's relayer delivers it; the copy re-checked (supply = locked);
//   6. Starknet -> Base: 1 token back (fresh protocol-fee quote), watched until delivered; locked on Base == 0 again.
// DRY RUN unless `--send`: prints the addresses to fund, what each step costs, and stops. Resumable after any step.
// Keys: launchpad/.env.mainnet-dust.local (EVM, gitignored) and contracts/crosschain/.starknet-mainnet-dust/ (gitignored).
// State: contracts/crosschain/starknet-mainnet-dust.json. Rehearsal on forks: BASE_RPC / STARKNET_RPC / DUST_STATE /
// WAIT_MIN (the forks have no relayer, so the run stops at the first delivery wait).
//   node --experimental-strip-types scripts/multichain-starknet-mainnet-dust.mjs            (dry run: what to fund)
//   node --experimental-strip-types scripts/multichain-starknet-mainnet-dust.mjs --send     (runs every step)
// --arc: the same run with ARC as home (state starknet-arc-dust.json, ARC_RPC). Needs the Arc ISM live first
// (scripts/multichain-starknet-arc-probe.mjs delivered, STARKNET_WARP.mainnet.ism set): the default ISM refuses Arc.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { register, createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, parseEventLogs, formatUnits, formatEther, encodeFunctionData, defineChain } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { Account, RpcProvider, hash, ec } = require("starknet");
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const C = await import("../lib/multichain/core.ts");
const SN = await import("../lib/multichain/starknet.ts");
const E = await import("../lib/starknet/encode.ts");
const { HYPERLANE_MAILBOX_ABI } = await import("../lib/generated/uniWarp.ts");

const SEND = process.argv.includes("--send");
const root = new URL("../../", import.meta.url);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const ARC = process.argv.includes("--arc");
const stateFile = process.env.DUST_STATE ? new URL(`file://${process.env.DUST_STATE}`) : new URL(`contracts/crosschain/${ARC ? "starknet-arc-dust" : "starknet-mainnet-dust"}.json`, root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const W = SN.STARKNET_WARP.mainnet;
const HOME = ARC ? 5042 : 8453;
const BASE = G.HUB_MAINNET_CHAINS.find((c) => c.domain === HOME);

// what each step needs (measured or quoted; the dry run prints live quotes next to these)
const NEED_ETH = ARC ? 1_000_000_000_000_000_000n : 400_000_000_000_000n; // Arc: USDC (18-dp native), 8.4M gas at ~20 gwei ≈ 0.17 + IGP ≈ 0.2, headroom; // 0.0004 ETH: hub 2.0M + token ~0.8M + route 5.3M + approve/transfer 0.3M gas (≈0.00005 at 0.006 gwei), IGP ~0.00009 ETH, ~3x headroom
// account ~0.05 + setup 0.25 + move out 10.178 fee + gas, headroom; once the copy is up only the move out is left
const NEED_STRK = st.copyTx ? 10_500_000_000_000_000_000n : 12n * 10n ** 18n;

// ── keys (throwaway, made here, never printed) ──
const envFile = new URL(".env.mainnet-dust.local", root);
if (!existsSync(envFile)) writeFileSync(envFile, `DUST_EVM_KEY=${generatePrivateKey()}\n`, { mode: 0o600 });
const evm = privateKeyToAccount(readFileSync(envFile, "utf8").match(/^DUST_EVM_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const keyDir = new URL("contracts/crosschain/.starknet-mainnet-dust/", root);
const keyFile = new URL("account.json", keyDir);
if (!existsSync(keyFile)) {
  mkdirSync(keyDir, { recursive: true });
  const pk = "0x" + (BigInt("0x" + randomBytes(32).toString("hex")) % (2n ** 251n)).toString(16);
  writeFileSync(keyFile, JSON.stringify({ privateKey: pk, note: "throwaway Starknet MAINNET dust key" }, null, 2), { mode: 0o600 });
}
const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564"; // OZ account 0.8.1, declared on mainnet
const snKey = JSON.parse(readFileSync(keyFile, "utf8")).privateKey;
const pub = ec.starkCurve.getStarkKey(snKey);
const snAccount = SN.normSn(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, [pub], 0));

// ── clients ──
const BASE_RPC = ARC ? process.env.ARC_RPC || "https://arc.gateway.tenderly.co" : process.env.BASE_RPC || "https://base-rpc.publicnode.com";
const homeChain = ARC ? defineChain({ id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [BASE_RPC] } } }) : base;
const SN_RPC = process.env.STARKNET_RPC || "https://starknet-rpc.publicnode.com";
const pc = createPublicClient({ chain: homeChain, transport: http(BASE_RPC) });
const wc = createWalletClient({ chain: homeChain, account: evm, transport: http(BASE_RPC) });
const provider = new RpcProvider({ nodeUrl: SN_RPC });
const raw = async (method, params) => { const j = await (await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw Object.assign(new Error(JSON.stringify(j.error).slice(0, 400)), { code: j.error.code }); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const acct = new Account({ provider, address: snAccount, signer: snKey });
const snExec = async (calls) => {
  const r = await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
  const rc = await provider.waitForTransaction(r.transaction_hash);
  if (rc.execution_status !== "SUCCEEDED") throw new Error(`Starknet reverted: ${rc.revert_reason}`);
  return { hash: r.transaction_hash, rc };
};
const baseSend = async (req) => {
  const h = await wc.sendTransaction(req);
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error(`home reverted: ${h}`);
  return rc;
};
// a load-balanced RPC can answer a read from a node a block behind the send it follows: retry reads before failing
const retry = async (f, tries = 15) => { for (let i = 0; ; i++) { try { return await f(); } catch (e) { if (i >= tries) throw e; await new Promise((r) => setTimeout(r, 2_000)); } } };
const hasCode = async (a) => { const c = await pc.getCode({ address: a }); return !!c && c !== "0x"; };
const snDeployed = (a) => raw("starknet_getClassHashAt", { block_id: "latest", contract_address: a }).then(() => true).catch(() => false);

// ── 0. balances + the plan ──
const [eth, strk, gp] = await Promise.all([pc.getBalance({ address: evm.address }), call(W.strk, "balance_of", [snAccount]).then((r) => u256(r)).catch(() => 0n), pc.getGasPrice()]);
log("home wallet     ", evm.address, formatEther(eth), "native (needs ≥", formatEther(NEED_ETH), ")");
log("Starknet account", snAccount, formatUnits(strk, 18), "STRK (needs ≥", formatUnits(NEED_STRK, 18), ")");
log("home gas price  ", Number(gp) / 1e9, "gwei; route gas ≈", formatEther(8_400_000n * gp), "native");
log("Hub on home     ", G.HUB_MAINNET, (await hasCode(G.HUB_MAINNET)) ? "deployed" : "NOT deployed (step 1 deploys it: ownerless, the same address the owner's plan uses)");
st.evm = evm.address;
st.starknetAccount = snAccount;
save();
if (!SEND) { log("DRY RUN: fund both addresses, then rerun with --send."); process.exit(0); }
if (ARC && BigInt(W.ism) === 0n) { log("STOP: Starknet's default ISM refuses Arc. Run the Arc probe first and set STARKNET_WARP.mainnet.ism."); process.exit(2); }
if (eth < NEED_ETH || strk < NEED_STRK) { log("STOP: underfunded (see above). Nothing was sent."); process.exit(2); }

// ── 1. hub on Base ──
if (!(await hasCode(G.HUB_MAINNET))) {
  const rc = await baseSend({ to: G.HUB_DEPLOYER, data: G.HUB_MAINNET_DEPLOY_DATA });
  st.hubTx = rc.transactionHash; save();
  // a load-balanced RPC can answer the next read from a node a block behind: retry before calling it missing
  let ok = false;
  for (let i = 0; i < 10 && !ok; i++) { ok = await hasCode(G.HUB_MAINNET); if (!ok) await new Promise((r) => setTimeout(r, 2_000)); }
  if (!ok) throw new Error("hub deploy landed but no code at the expected address");
  log("1. hub deployed on home", rc.transactionHash, "gas", rc.gasUsed);
}

// ── 2. the throwaway home token ──
if (!st.token) {
  const art = JSON.parse(readFileSync(new URL("contracts/out/UniWarpHubFork.t.sol/HomeToken.json", root), "utf8"));
  const h = await wc.deployContract({ abi: art.abi, bytecode: art.bytecode.object });
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success" || !rc.contractAddress) throw new Error("token deploy failed");
  st.token = rc.contractAddress; st.tokenTx = h; save();
  log("2. throwaway home token", st.token);
}
const token = st.token;
const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => retry(() => pc.readContract({ address: token, abi: erc20Abi, functionName: f }))));
const unit = 10n ** BigInt(decimals);

// ── 3. Starknet: account, then the copy ──
if (!(await snDeployed(snAccount))) {
  const r = await acct.deployAccount({ classHash: OZ_ACCOUNT_CLASS, constructorCalldata: [pub], addressSalt: pub });
  await provider.waitForTransaction(r.transaction_hash);
  st.accountTx = r.transaction_hash; save();
  log("3a. Starknet account deployed", r.transaction_hash);
}
const identity = { home: HOME, homeToken: token, deployer: evm.address, name, symbol, decimals, evm: [HOME] };
const plan = SN.planCopy("mainnet", identity, snAccount, st.nonce ?? 0);
st.nonce = plan.nonce;
const spec = C.buildSpec({ home: HOME, token, name, symbol, decimals, deployer: evm.address }, [HOME],
  [{ domain: W.domain, router: SN.starknetRouter(plan.address), gas: SN.GAS_TO_STARKNET }], G.HUB_MAINNET_CHAINS.map((c) => c.domain));
const routers = C.hubRouterAddresses(spec, G.HUB_MAINNET_CHAINS, G.HUB_MAINNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
Object.assign(st, { copy: plan.address, salt: C.specSalt(spec), router: routers[HOME] }); save();
async function readMember() {
  if (!(await snDeployed(plan.address))) return null;
  const one = (f, cd = []) => call(plan.address, f, cd).catch(() => null);
  const [classHash, owner, ism, hook, mailbox, dec, nm, sym, domains, ts, r, g] = await Promise.all([
    raw("starknet_getClassHashAt", { block_id: "latest", contract_address: plan.address }), one("owner"), one("interchain_security_module"), one("get_hook"), one("mailbox"),
    one("decimals"), one("name"), one("symbol"), one("domains"), one("total_supply"), one("routers", [HOME]), one("destination_gas", [HOME])]);
  return { classHash, owner: owner?.[0] ?? null, ism: ism?.[0] ?? null, hook: hook?.[0] ?? null, mailbox: mailbox?.[0] ?? null, decimals: dec ? Number(dec[0]) : null,
    name: nm ? E.decodeString(nm) : null, symbol: sym ? E.decodeString(sym) : null, domains: domains ? domains.slice(1).map(Number) : null,
    routers: { [HOME]: r ? E.hexFelt(u256(r)) : null }, gas: { [HOME]: g ? u256(g) : null }, totalSupply: ts ? u256(ts) : null };
}
const check = async (maxSupply) => SN.checkStarknetMember(await readMember(), { net: "mainnet", home: HOME, name, symbol, decimals, routers, maxSupply });
if (!(await snDeployed(plan.address))) {
  const r = await snExec(SN.copySetupCalls(plan, HOME, routers));
  st.copyTx = r.hash; st.copyFee = r.rc.actual_fee; save();
  log("3b. copy deployed + ownerless", plan.address, r.hash);
}
const p0 = await check((await hasCode(routers[HOME])) ? await pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] }) : 0n);
st.check = p0; save();
if (p0.length) throw new Error(`the copy does not check out: ${p0.join(" | ")} (nothing on home enrolls it)`);
log("3c. checkStarknetMember: OK");

// ── 4. the home route on Base ──
if (!(await hasCode(routers[HOME]))) {
  const h = await wc.writeContract({ address: G.HUB_MAINNET, abi: G.HUB_ABI, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, { ...spec, ext: spec.ext.map((m) => ({ ...m })) }] });
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error("deployRoute reverted");
  st.routeTx = h; save();
  log("4. home route on home", routers[HOME], "gas", rc.gasUsed);
}
const ROUTER = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
  "function routers(uint32) view returns (bytes32)",
  "function owner() view returns (address)",
]);
if (BigInt(await retry(() => pc.readContract({ address: routers[HOME], abi: ROUTER, functionName: "routers", args: [W.domain] }))) !== BigInt(plan.address)) throw new Error("home router doesn't enroll the copy");
if ((await retry(() => pc.readContract({ address: routers[HOME], abi: ROUTER, functionName: "owner" }))) !== "0x0000000000000000000000000000000000000000") throw new Error("home router has an owner");

const waitFor = async (label, f, min = Number(process.env.WAIT_MIN ?? 30)) => {
  const t0 = Date.now();
  while (!(await f().catch(() => false))) {
    if (Date.now() - t0 > min * 60_000) throw new Error(`${label}: not delivered after ${min} min (rerun to keep watching)`);
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return Math.round((Date.now() - t0) / 1000);
};

// ── 5. Base -> Starknet ──
if (!st.inbound) {
  const allowance = await retry(() => pc.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [evm.address, routers[HOME]] }));
  if (allowance < unit) await baseSend({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routers[HOME], unit] }) });
  // the transfer is simulated first: wait until the node that answers sees the approval
  await retry(async () => { if ((await pc.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [evm.address, routers[HOME]] })) < unit) throw new Error("approval not visible yet"); });
  const fee = await retry(() => pc.readContract({ address: routers[HOME], abi: ROUTER, functionName: "quoteGasPayment", args: [W.domain] }));
  const h = await wc.writeContract({ address: routers[HOME], abi: ROUTER, functionName: "transferRemote", args: [W.domain, SN.starknetRouter(snAccount), unit], value: fee + fee / 10n });
  const rc = await pc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error("transferRemote to Starknet reverted");
  st.inbound = { tx: h, fee: fee.toString(), messageId: parseEventLogs({ abi: HYPERLANE_MAILBOX_ABI, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId, at: Date.now() };
  save();
  log("5. sent 1 token home -> Starknet, IGP", formatEther(fee), "native, message", st.inbound.messageId);
}
if (!st.inbound.secs) {
  st.inbound.secs = await waitFor("home -> Starknet", async () => BigInt((await call(W.mailbox, "delivered", E.u256(BigInt(st.inbound.messageId))))[0]) !== 0n);
  save();
  log(`   delivered on Starknet in ${st.inbound.secs}s; copy balance`, formatUnits(u256(await call(plan.address, "balance_of", [snAccount])), decimals));
}
const locked1 = await pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] });
const p1 = await check(locked1);
if (p1.length) throw new Error(`after the inbound move the copy does not check out: ${p1.join(" | ")}`);
log("   checker OK; locked on home", formatUnits(locked1, decimals), "= copies on Starknet");

// ── 6. Starknet -> Base ──
if (!st.outbound) {
  const fee = u256(await call(plan.address, "quote_gas_payment", [HOME]));
  const r = await snExec(SN.moveOutCalls("mainnet", plan.address, HOME, C.toBytes32(evm.address), unit, fee));
  const ev = r.rc.events.find((e) => BigInt(e.from_address) === BigInt(W.mailbox) && BigInt(e.keys[0]) === BigInt(hash.getSelectorFromName("DispatchId")));
  if (!ev) throw new Error("no DispatchId from the Starknet mailbox");
  const id = "0x" + (BigInt(ev.data[0]) + (BigInt(ev.data[1]) << 128n)).toString(16).padStart(64, "0");
  st.outbound = { tx: r.hash, fee: fee.toString(), messageId: id, at: Date.now() };
  save();
  log("6. sent 1 token Starknet -> home, protocol fee", formatUnits(fee, 18), "STRK, message", id);
}
if (!st.outbound.secs) {
  st.outbound.secs = await waitFor("Starknet -> home", () => pc.readContract({ address: BASE.mailbox, abi: HYPERLANE_MAILBOX_ABI, functionName: "delivered", args: [st.outbound.messageId] }));
  save();
  log(`   delivered on home in ${st.outbound.secs}s`);
}
const [locked2, supply2] = await Promise.all([
  pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] }),
  call(plan.address, "total_supply").then((r) => u256(r)),
]);
st.final = { lockedOnBase: locked2.toString(), copiesOnStarknet: supply2.toString(), done: new Date().toISOString() };
save();
if (locked2 !== supply2) throw new Error(`supply broken: locked ${locked2} != copies ${supply2}`);
log(`DONE: round trip delivered both ways (${st.inbound.secs}s in, ${st.outbound.secs}s out); locked on home == copies on Starknet ==`, formatUnits(locked2, decimals));
log("Check on explorer.hyperlane.xyz:", st.inbound.messageId, st.outbound.messageId);
