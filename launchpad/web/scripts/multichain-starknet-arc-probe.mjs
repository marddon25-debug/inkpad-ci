// MAINNET dust probe: does Hyperlane's relayer deliver Arc -> Starknet (and Robinhood -> Starknet with --rh) once the
// copy's ISM accepts those origins? The one thing the fork proof (scripts/multichain-starknet-ism-fork.mjs) can't show.
//   0. Starknet: declare Hyperlane's `default_fallback_routing_ism` class if mainnet doesn't have it yet (vendored from
//      Hyperlane's release in contracts/crosschain/starknet-classes/, hash checked);
//   1. Starknet, ONE multicall from the dust account: the UniPad ISM (Hyperlane's own classes: message-id multisig of
//      the Arc/Robinhood validators 2/2 + Hyperlane's pausable ISM, aggregated 2/2; a default-fallback routing ISM
//      sending 5042/4663 there and every other origin to the mailbox's CURRENT default ISM, so copies keep following
//      Hyperlane's validator rotations), all three renounced; then a probe copy (Hyperlane's synthetic class) using that
//      ISM, enrolling the dust EVM address as its Arc (and Robinhood) router;
//   2. Arc: Mailbox.dispatch to the probe copy, IGP paid (quoteDispatch, ~0.19 USDC), body = mint 1 probe token to the
//      dust Starknet account;
//   3. watch the copy until the token arrives (= relayer + ISM + copy all worked), else report it undelivered.
// The ISM deployed here is the production one (ownerless after renounce): if delivery works, put its address in
// STARKNET_WARP.mainnet.ism and drop 5042/4663 from STARKNET_REFUSES_ORIGIN (core.ts).
// DRY RUN unless `--send`. Keys: the dust keys (launchpad/.env.mainnet-dust.local + contracts/crosschain/.starknet-mainnet-dust/).
// State: contracts/crosschain/starknet-arc-probe.json (resumable). ARC_RPC / RH_RPC / STARKNET_RPC / WAIT_MIN / PROBE_STATE
// override (fork rehearsal: forks have no relayer, so it stops at the delivery wait).
//   node --experimental-strip-types scripts/multichain-starknet-arc-probe.mjs [--rh] [--send]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { register, createRequire } from "node:module";
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, defineChain, formatEther, pad } from "viem";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { Account, RpcProvider, hash, ec, json } = require("starknet");
const SN = await import("../lib/multichain/starknet.ts");
const E = await import("../lib/starknet/encode.ts");

const SEND = process.argv.includes("--send");
const WITH_RH = process.argv.includes("--rh");
const root = new URL("../../", import.meta.url);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const stateFile = process.env.PROBE_STATE ? new URL(`file://${process.env.PROBE_STATE}`) : new URL("contracts/crosschain/starknet-arc-probe.json", root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const W = SN.STARKNET_WARP.mainnet;

// ── Hyperlane on Starknet / Arc / Robinhood (read 2026-10-29) ──
const CLS = {
  messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
  aggregation: "0x74823a80c14c3c313c9fee09fd84ec710c3df670f34b51c82debb7aa1aeef95",
  fallbackRouting: "0x336fb69b8f362f32d41ba273ab83451ad26b1dd4731f62113241998ca14d688", // Hyperlane release v0.3.10-starknet-STRK-fee-token
};
const VENDORED = new URL("contracts/crosschain/starknet-classes/contracts_default_fallback_routing_ism", root).pathname;
const PAUSABLE = "0x06832fc0e5527abdd293c9f31ceb283946aee598223e35dabba91da259ee79e9";
const ARC_RH_VALIDATORS = ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03"];
const ORIGINS = [
  { key: "arc", domain: 5042, name: "Arc", native: "USDC", gas: 10n ** 16n, rpc: process.env.ARC_RPC || "https://arc.gateway.tenderly.co", mailbox: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39" },
  ...(WITH_RH ? [{ key: "rh", domain: 4663, name: "Robinhood Chain", native: "ETH", gas: 5n * 10n ** 13n, rpc: process.env.RH_RPC || "https://rpc.mainnet.chain.robinhood.com", mailbox: "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7" }] : []),
];
const MB_ABI = parseAbi([
  "function quoteDispatch(uint32 destinationDomain, bytes32 recipientAddress, bytes messageBody) view returns (uint256)",
  "function dispatch(uint32 destinationDomain, bytes32 recipientAddress, bytes messageBody) payable returns (bytes32)",
  "event DispatchId(bytes32 indexed messageId)",
]);
const AMT = 10n ** 18n; // one probe token (the probe copy's own, worthless)

// ── keys (the dust run's, never printed) ──
const evm = privateKeyToAccount(readFileSync(new URL(".env.mainnet-dust.local", root), "utf8").match(/^DUST_EVM_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const snKey = JSON.parse(readFileSync(new URL("contracts/crosschain/.starknet-mainnet-dust/account.json", root), "utf8")).privateKey;
const OZ_ACCOUNT_CLASS = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";
const pub = ec.starkCurve.getStarkKey(snKey);
const snAccount = SN.normSn(hash.calculateContractAddressFromHash(pub, OZ_ACCOUNT_CLASS, [pub], 0));

const SN_RPC = process.env.STARKNET_RPC || "https://starknet-rpc.publicnode.com";
const provider = new RpcProvider({ nodeUrl: SN_RPC });
const raw = async (method, params) => { const j = await (await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 400)); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const snDeployed = (a) => raw("starknet_getClassHashAt", { block_id: "latest", contract_address: a }).then(() => true).catch(() => false);
const acct = new Account({ provider, address: snAccount, signer: snKey });

// ── the plan: every address is fixed by (account, salt, ctor) before anything is sent ──
const SALT = E.hexFelt(BigInt(hash.starknetKeccak("UniPad.starknet.ism.v1")) & ((1n << 250n) - 1n));
const at = (cls, ctor, salt = SALT) => SN.normSn(hash.calculateContractAddressFromHash(hash.computePedersenHash(E.hexFelt(BigInt(snAccount)), salt), cls, ctor, W.udc));
const f = (xs) => xs.map((x) => E.hexFelt(BigInt(x)));
const msigCtor = f([snAccount, ARC_RH_VALIDATORS.length, ...ARC_RH_VALIDATORS, 2]);
const msig = at(CLS.messageIdMultisig, msigCtor);
const aggCtor = f([snAccount, 2, msig, PAUSABLE, 2]);
const agg = at(CLS.aggregation, aggCtor);
const routingCtor = f([snAccount, W.mailbox]);
const routing = at(CLS.fallbackRouting, routingCtor);
const copyCtor = SN.copyCtor("mainnet", { name: "UniPad Arc Probe", symbol: "UPROBE", decimals: 18 }, snAccount);
copyCtor[copyCtor.length - 2] = routing;
const copySalt = E.hexFelt(BigInt(SALT) + 1n);
const copy = SN.normSn(hash.calculateContractAddressFromHash(hash.computePedersenHash(E.hexFelt(BigInt(snAccount)), copySalt), W.syntheticClass, copyCtor, W.udc));
const udc = (cls, ctor, salt = SALT) => ({ contractAddress: W.udc, entrypoint: "deploy_contract", calldata: [E.hexFelt(BigInt(cls)), salt, "0x1", E.hexFelt(ctor.length), ...ctor] });
const evmRouter = E.u256(BigInt(evm.address));
const setupCalls = [
  udc(CLS.messageIdMultisig, msigCtor),
  udc(CLS.aggregation, aggCtor),
  udc(CLS.fallbackRouting, routingCtor),
  { contractAddress: routing, entrypoint: "initialize", calldata: f([2, 5042, 4663, 2, agg, agg]) },
  ...[routing, agg, msig].map((a) => ({ contractAddress: a, entrypoint: "renounce_ownership", calldata: [] })),
  udc(W.syntheticClass, copyCtor, copySalt),
  { contractAddress: copy, entrypoint: "enroll_remote_routers", calldata: f([2, 5042, 4663, 2, ...evmRouter, ...evmRouter]) },
];
Object.assign(st, { evm: evm.address, starknetAccount: snAccount, ism: routing, aggregation: agg, multisig: msig, probeCopy: copy }); save();

// ── 0. balances + quotes (+ the class declare if mainnet doesn't have it) ──
const declared = await raw("starknet_getClass", { block_id: "latest", class_hash: CLS.fallbackRouting }).then(() => true).catch(() => false);
const fallbackClass = declared ? null : { contract: json.parse(readFileSync(`${VENDORED}.contract_class.json`, "utf8")), casm: json.parse(readFileSync(`${VENDORED}.compiled_contract_class.json`, "utf8")) };
if (fallbackClass && hash.computeContractClassHash(fallbackClass.contract) !== CLS.fallbackRouting) throw new Error("vendored class hash mismatch");
let declareFee = 0n;
if (fallbackClass) declareFee = await acct.estimateDeclareFee(fallbackClass).then((e) => BigInt(e.overall_fee ?? e.suggestedMaxFee ?? 0)).catch(() => 5n * 10n ** 18n);
const NEED_STRK = 10n ** 18n + (declareFee * 3n) / 2n;
const strk = await call(W.strk, "balance_of", [snAccount]).then((r) => u256(r)).catch(() => 0n);
log("Starknet account", snAccount, Number(strk) / 1e18, `STRK (needs ≥ ${Number(NEED_STRK) / 1e18}${fallbackClass ? `, incl. declaring the fallback routing class ≈ ${Number(declareFee) / 1e18}` : ""})`);
log("UniPad ISM      ", routing, (await snDeployed(routing)) ? "deployed" : "not deployed yet");
log("probe copy      ", copy, (await snDeployed(copy)) ? "deployed" : "not deployed yet");
const body = "0x" + BigInt(snAccount).toString(16).padStart(64, "0") + AMT.toString(16).padStart(64, "0");
const legs = [];
for (const o of ORIGINS) {
  const chain = defineChain({ id: o.domain, name: o.name, nativeCurrency: { name: o.native, symbol: o.native, decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } });
  const pc = createPublicClient({ chain, transport: http(o.rpc) });
  const wc = createWalletClient({ chain, account: evm, transport: http(o.rpc) });
  const [bal, quote] = await Promise.all([pc.getBalance({ address: evm.address }), pc.readContract({ address: o.mailbox, abi: MB_ABI, functionName: "quoteDispatch", args: [W.domain, pad(copy), body] })]);
  const need = (quote * 3n) / 2n + o.gas; // the IGP quote + 50% + gas (0.01 USDC on Arc, 0.00005 ETH on Robinhood)
  log(`${o.name.padEnd(16)}`, evm.address, formatEther(bal), o.native, `(IGP quote to Starknet ${formatEther(quote)}; needs ≥ ${formatEther(need)})`);
  legs.push({ o, pc, wc, bal, need });
}
if (!SEND) { log("DRY RUN: fund the addresses above, then rerun with --send."); process.exit(0); }
if (strk < NEED_STRK || legs.some((l) => l.bal < l.need)) { log("STOP: underfunded (see above). Nothing was sent."); process.exit(2); }
if (fallbackClass) {
  const r = await acct.declare(fallbackClass);
  await provider.waitForTransaction(r.transaction_hash);
  st.declareTx = r.transaction_hash; save();
  log("0. declared Hyperlane's default_fallback_routing_ism", r.transaction_hash);
}

// ── 1. Starknet: the ISM + the probe copy, one multicall (pieces already deployed and renounced are skipped) ──
if (!(await snDeployed(copy))) {
  const have = Object.fromEntries(await Promise.all([msig, agg, routing].map(async (x) => [x, await snDeployed(x)])));
  const owned = async (x) => have[x] && BigInt((await call(x, "owner"))[0]) !== 0n;
  if ((await owned(msig)) || (await owned(agg)) || (await owned(routing))) throw new Error("a deployed ISM piece still has an owner: check it by hand");
  const byClass = new Map([[BigInt(CLS.messageIdMultisig), msig], [BigInt(CLS.aggregation), agg], [BigInt(CLS.fallbackRouting), routing]]);
  const skip = (c) => (c.contractAddress === W.udc ? !!have[byClass.get(BigInt(c.calldata[0]))] : !!have[c.contractAddress]);
  const r = await acct.execute(setupCalls.filter((c) => !skip(c)));
  const rc = await provider.waitForTransaction(r.transaction_hash);
  if (rc.execution_status !== "SUCCEEDED") throw new Error(`Starknet reverted: ${rc.revert_reason}`);
  st.setupTx = r.transaction_hash; st.setupFee = rc.actual_fee; save();
  log("1. ISM + probe copy deployed", r.transaction_hash);
}
const owners = await Promise.all([routing, agg, msig].map(async (a) => BigInt((await call(a, "owner"))[0])));
if (owners.some((x) => x !== 0n)) throw new Error("the ISM still has an owner");
if (BigInt((await call(W.mailbox, "recipient_ism", E.u256(BigInt(copy))))[0]) !== BigInt(routing)) throw new Error("the mailbox doesn't resolve the probe copy to the UniPad ISM");

// ── 2 + 3. dispatch from each origin, then watch the copy ──
const WAIT_MIN = Number(process.env.WAIT_MIN ?? 30);
for (const { o, pc, wc } of legs) {
  const leg = (st[o.key] ??= {});
  const before = u256(await call(copy, "balance_of", [snAccount]));
  if (!leg.tx) {
    const quote = await pc.readContract({ address: o.mailbox, abi: MB_ABI, functionName: "quoteDispatch", args: [W.domain, pad(copy), body] });
    const h = await wc.writeContract({ address: o.mailbox, abi: MB_ABI, functionName: "dispatch", args: [W.domain, pad(copy), body], value: quote });
    const rc = await pc.waitForTransactionReceipt({ hash: h });
    if (rc.status !== "success") throw new Error(`${o.name} dispatch reverted: ${h}`);
    const [ev] = parseEventLogs({ abi: MB_ABI, eventName: "DispatchId", logs: rc.logs });
    Object.assign(leg, { tx: h, fee: quote, messageId: ev?.args.messageId, at: Date.now(), before }); save();
    log(`2. ${o.name} -> Starknet dispatched`, h, `https://explorer.hyperlane.xyz/message/${leg.messageId}`);
  }
  const start = Date.now();
  while (Date.now() - start < WAIT_MIN * 60_000) {
    const now = u256(await call(copy, "balance_of", [snAccount]).catch(() => [0, 0]));
    if (now >= BigInt(leg.before ?? before) + AMT) { leg.secs = Math.round((Date.now() - leg.at) / 1000); leg.delivered = true; save(); break; }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  log(leg.delivered ? `3. DELIVERED ${o.name} -> Starknet in ${leg.secs} s: the lane works with the UniPad ISM` : `3. NOT delivered within ${WAIT_MIN} min: keep ${o.domain} refused (check the explorer link above)`);
}
log(JSON.stringify({ ism: routing, delivered: Object.fromEntries(legs.map(({ o }) => [o.name, !!st[o.key]?.delivered])) }));
process.exit(legs.every(({ o }) => st[o.key]?.delivered) ? 0 : 1);
