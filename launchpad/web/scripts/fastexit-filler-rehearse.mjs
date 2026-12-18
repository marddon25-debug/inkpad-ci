// Fork rehearsal of the zero-fee Elysium exit, end to end, running the REAL server job (lib/server/fastExitFiller.ts)
// and the REAL deploy data the owner page sends (lib/generated/fastExitDeploy.ts) against anvil forks of both mainnets.
// Throwaway keys; nothing touches a real chain. Start it with contracts/elysium-fastexit/script/filler-rehearse.zsh, or:
//   R1=<HyperEVM fork> R2=<Elysium fork> node --conditions=react-server scripts/fastexit-filler-rehearse.mjs
// Proves: deploy -> both pairs at the site's addresses; deposit (order) -> fill -> release for HYPE and USDC with exact
// amounts; per-order and 24 h caps; a paused reserve pays nothing; timeout -> cancel -> exact refund; a second fill and a
// forged release are refused; what the page is told the reserve can pay; the on-chain code is the reviewed code by hash;
// the rollup's challenge period changed mid-flight shrinks what the reserve pays; sweep sends everything to the owner only.
import { register } from "node:module";
import { createRequire } from "node:module";
const { R1, R2 } = process.env;
if (!R1 || !R2) { console.error("Set R1 (HyperEVM fork) and R2 (Elysium fork)."); process.exit(1); }
const require = createRequire(import.meta.url);
const { createPublicClient, createWalletClient, http, parseAbi, parseEther, parseUnits, formatEther, formatUnits, parseEventLogs, decodeAbiParameters, slice, toHex, keccak256, encodeAbiParameters, pad, erc20Abi } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");

const fillerKey = generatePrivateKey();
Object.assign(process.env, { FASTEXIT_HYPEREVM_RPC: R1, FASTEXIT_ELYSIUM_RPC: R2, FASTEXIT_FILLER_KEY: fillerKey, FASTEXIT_HYPE_PER_ORDER: "1", FASTEXIT_HYPE_DAILY: "1", FASTEXIT_USDC_PER_ORDER: "500" });
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; // the ledger stays in this process
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/bridge/fastExit.ts");
const G = await import("../lib/generated/fastExitDeploy.ts");
const job = await import("../lib/server/fastExitFiller.ts");
const chainMod = await import("../lib/server/fastExitChain.ts");
const delayMod = await import("../lib/server/elysiumExitDelay.ts");
const EL = await import("../lib/bridge/elysium.ts");

const p1 = createPublicClient({ transport: http(R1) }), p2 = createPublicClient({ transport: http(R2) });
if ((await p1.getChainId()) !== 999 || (await p2.getChainId()) !== 99901) throw new Error("R1/R2 must be forks of 999 and 99901");
const chain = (id, url) => ({ id, name: String(id), nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
const rpc = (url, method, params) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json()).then((j) => { if (j.error) throw new Error(`${method}: ${j.error.message}`); return j.result; });
const fund = (url, a, v) => rpc(url, "anvil_setBalance", [a, toHex(v)]);
const ok = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); process.exit(1); } console.log("  ok:", msg); };
const mk = () => privateKeyToAccount(generatePrivateKey());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Give `who` a token balance on a fork by finding the token's balance slot (plain mapping slots, then OZ v5's namespaced one). */
async function setToken(url, client, token, who, amount) {
  const bal = () => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
  const slots = [...Array(260).keys()].map((i) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, BigInt(i)])));
  slots.push(keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [who, "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00"])));
  for (const s of slots) {
    const was = await client.getStorageAt({ address: token, slot: s });
    await rpc(url, "anvil_setStorageAt", [token, s, pad(toHex(amount), { size: 32 })]);
    if ((await bal()) === amount) return;
    await rpc(url, "anvil_setStorageAt", [token, s, was ?? pad("0x0", { size: 32 })]);
  }
  throw new Error(`balance slot of ${token} not found`);
}

const HYPE = F.FAST_EXIT_PAIRS.HYPE, USDC = F.FAST_EXIT_PAIRS.USDC, U = 10n ** 6n;
const owner = mk(), user = mk(), filler = privateKeyToAccount(fillerKey);
const w = (acct, id, url) => createWalletClient({ account: acct, chain: chain(id, url), transport: http(url) });
const DEPLOYER_ABI = parseAbi(["function deployed() view returns (uint256)", "function deployNext(bytes creationCode) returns (address)"]);
const L2_ABI = F.FAST_EXIT_L2_ABI, TL2_ABI = F.FAST_EXIT_TOKEN_L2_ABI, RX_ABI = F.FAST_EXIT_RX_ABI;
const IMD = parseAbi(["event InboxMessageDelivered(uint256 indexed messageNum, bytes data)"]);
const INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";

// ── 1. deploy, exactly as the owner card does ──
for (const [id, url, p] of [[999, R1, p1], [99901, R2, p2]]) {
  await fund(url, owner.address, parseEther("5"));
  const wo = w(owner, id, url);
  let gasTotal = 0n;
  for (const tx of [{ to: G.FAST_EXIT_CREATE2_DEPLOYER, data: G.FAST_EXIT_DEPLOYER_DATA }, ...G.FAST_EXIT_CREATION_CODE[id].map((code) => ({ to: G.FAST_EXIT_DEPLOYER, data: require("viem").encodeFunctionData({ abi: DEPLOYER_ABI, functionName: "deployNext", args: [code] }) }))]) {
    const gas = await p.estimateGas({ account: owner.address, ...tx });
    if (id === 999 && (gas * 12n) / 10n > 2_000_000n) throw new Error(`a HyperEVM deploy step needs ${gas} gas: above the small block`);
    const rc = await p.waitForTransactionReceipt({ hash: await wo.sendTransaction({ ...tx, gas: (gas * 12n) / 10n }) });
    if (rc.status !== "success") throw new Error("deploy step reverted");
    gasTotal += rc.gasUsed;
  }
  const code = await Promise.all([HYPE.address, USDC.address].map((a) => p.getCode({ address: a })));
  ok(code.every((c) => c && c.length > 2), `chain ${id}: both contracts deployed at the site's addresses with the owner card's data (${(Number(gasTotal) / 1e6).toFixed(2)}M gas in 3 transactions)`);
}

ok((await chainMod.pairCode("HYPE")) === "ok" && (await chainMod.pairCode("USDC")) === "ok", "the code on both forks hashes to the reviewed contracts (HYPE and USDC), so the reserve may act");
for (const [p, id] of [[p1, 999], [p2, 99901]]) for (const pair of [HYPE, USDC]) if (keccak256(await p.getCode({ address: pair.address })) !== pair.codeHash[id]) throw new Error("code hash drifted from lib/bridge/fastExit.ts");
// the exit wait, read from the fork's rollup the way production does
const d0 = await delayMod.refreshElysiumExitDelay();
ok(d0 && d0.periodBlocks > 0 && d0.etaS >= d0.floorS, `exit wait read from the rollup: period ${d0?.periodBlocks} blocks, an exit now is claimable in ${EL.exitDelayText(d0)} (steady: ${(d0.floorS / 3600).toFixed(1)} h)`);

// ── 2. people leave Elysium ──
await fund(R2, user.address, parseEther("20")); await setToken(R2, p2, USDC.l2Token, user.address, 5000n * U);
await fund(R1, filler.address, parseEther("20")); await setToken(R1, p1, USDC.l1Token, filler.address, 2000n * U);
const wu = w(user, 99901, R2);
const send2 = async (req) => { const rc = await p2.waitForTransactionReceipt({ hash: await wu.writeContract(req) }); if (rc.status !== "success") throw new Error("user tx reverted"); return rc; };
await send2({ address: USDC.l2Token, abi: erc20Abi, functionName: "approve", args: [USDC.address, 2n ** 255n] });
async function open(asset, recipient, amount, windowS = 900) {
  const deadline = (await p2.getBlock()).timestamp + BigInt(windowS);
  const rc = asset === "HYPE"
    ? await send2({ address: HYPE.address, abi: L2_ABI, functionName: "open", args: [recipient, deadline], value: amount })
    : await send2({ address: USDC.address, abi: TL2_ABI, functionName: "open", args: [recipient, amount, deadline] });
  const a = parseEventLogs({ abi: L2_ABI, logs: rc.logs, eventName: "Opened" })[0].args;
  return { id: a.id, recipient: a.recipient, amount: a.amount, deadline: a.deadline };
}
const rA = mk().address, rB = mk().address, rC = mk().address, rD = mk().address, rE = mk().address, rF = mk().address;
const oA = await open("HYPE", rA, parseEther("0.4")), oB = await open("HYPE", rB, parseEther("0.7")), oC = await open("HYPE", rC, parseEther("3"));
const oD = await open("USDC", rD, 100n * U), oE = await open("USDC", rE, 700n * U);
console.log(`  opened HYPE orders ${oA.id} (0.4), ${oB.id} (0.7), ${oC.id} (3) and USDC orders ${oD.id} (100), ${oE.id} (700)`);
const hype1 = (a) => p1.getBalance({ address: a });
const usdc1 = (a) => p1.readContract({ address: USDC.l1Token, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const usdc2 = (a) => p2.readContract({ address: USDC.l2Token, abi: erc20Abi, functionName: "balanceOf", args: [a] });
const filled = (pair, o) => p1.readContract({ address: pair.address, abi: RX_ABI, functionName: "filled", args: [F.orderKey(pair.address, o)] });
const tick = async () => { await sleep(2100); const r = await job.fillerTick(); if (!r.ran) throw new Error(`pass skipped: ${r.skipped}`); };

// ── 3. the reserve: caps "1 HYPE per order, 1 HYPE per 24 h", "500 USDC per order" ──
await tick();
ok((await hype1(rA)) === parseEther("0.4"), "HYPE 0.4 order: its recipient holds exactly 0.4 HYPE on HyperEVM (zero fee)");
ok((await hype1(rB)) === 0n && (await hype1(rC)) === 0n, "0.7 left alone (it would pass 1 HYPE per 24 h), 3 HYPE left alone (above 1 per order)");
ok((await usdc1(rD)) === 100n * U, "USDC 100 order: its recipient holds exactly 100 USDC on HyperEVM (zero fee)");
ok((await usdc1(rE)) === 0n, "USDC 700 order left alone (above 500 per order)");
const st = { HYPE: { live: true, reserve: job.reserveStatus("HYPE") }, USDC: { live: true, reserve: job.reserveStatus("USDC") } };
ok(st.HYPE.reserve && st.USDC.reserve, "the page is told the reserve is running for both assets");
ok(F.reserveCover(parseEther("0.7"), HYPE, st.HYPE).cover === "no" && BigInt(st.HYPE.reserve.room) === parseEther("0.6"), `right after paying 0.4 the page is told the reserve has room for ${formatEther(BigInt(st.HYPE.reserve.room))} HYPE, so it would NOT promise 0.7`);
process.env.FASTEXIT_HYPE_DAILY = "50";
await tick();
ok((await hype1(rB)) === parseEther("0.7"), "24 h cap raised: the 0.7 HYPE order is paid, exactly");
ok((await hype1(rC)) === 0n && (await usdc1(rE)) === 0n, "the 3 HYPE and 700 USDC orders are still refused");
await tick();
ok((await hype1(rA)) === parseEther("0.4") && (await hype1(rB)) === parseEther("0.7") && (await usdc1(rD)) === 100n * U, "another pass pays nothing twice");
ok(F.reserveCover(parseEther("0.9"), HYPE, { live: true, reserve: job.reserveStatus("HYPE") }).cover === "instant", "the page may promise 0.9 HYPE in seconds now");
ok(F.reserveCover(parseEther("3"), HYPE, { live: true, reserve: job.reserveStatus("HYPE") }).why === "size", "and says 3 HYPE is above what the reserve pays");

// ── 3b. the rollup's owner changes the challenge period mid-flight: the reserve re-reads it and pays less per day ──
{
  const ROLLUP = "0x508C173dFe5F737B3493195Bf785d71fA76fD217";
  const RA = parseAbi(["function owner() view returns (address)", "function confirmPeriodBlocks() view returns (uint64)", "function setConfirmPeriodBlocks(uint64)"]);
  const admin = await p1.readContract({ address: ROLLUP, abi: RA, functionName: "owner" });
  const before = BigInt(job.reserveStatus("HYPE").room);
  await fund(R1, admin, parseEther("1")); await rpc(R1, "anvil_impersonateAccount", [admin]);
  const setPeriod = async (n) => { const h = await rpc(R1, "eth_sendTransaction", [{ from: admin, to: ROLLUP, data: require("viem").encodeFunctionData({ abi: RA, functionName: "setConfirmPeriodBlocks", args: [n] }) }]); if ((await p1.waitForTransactionReceipt({ hash: h })).status !== "success") throw new Error("setConfirmPeriodBlocks reverted"); };
  await setPeriod(1_000_000n);
  const d1 = await delayMod.refreshElysiumExitDelay();
  ok(d1.periodBlocks === 1_000_000 && d1.etaS > 10 * 86_400, `period raised to 1,000,000 blocks on the fork: the wait now reads ${EL.exitDelayText(d1)}`);
  await tick();
  const after = BigInt(job.reserveStatus("HYPE").room);
  const dayLimit = (parseEther("50") * 86_400n) / BigInt(d1.etaS + 1800);
  ok(after < before && after <= dayLimit, `the reserve now offers ${formatEther(after)} HYPE (was ${formatEther(before)}): at most 50 away per ${(d1.etaS / 86_400).toFixed(1)}-day cycle = ${formatEther(dayLimit)} a day, less the 1.1 already paid`);
  await setPeriod(BigInt(d0.periodBlocks));
  const d2 = await delayMod.refreshElysiumExitDelay();
  ok(d2.periodBlocks === d0.periodBlocks, "period put back; read again");
  await tick();
}

// ── 4. a second fill of a paid order is refused on HyperEVM; a forged release is refused on Elysium ──
const wf = w(filler, 999, R1), tk = { maxSubmissionCost: 10n ** 13n, gasLimit: 200_000n, maxFeePerGas: 2n * 10n ** 9n };
const again = await p1.simulateContract({ account: filler.address, address: HYPE.address, abi: RX_ABI, functionName: "fill", args: [[oA], [oA.amount], filler.address, tk], value: oA.amount + 10n ** 15n }).then(() => "accepted").catch((e) => e.shortMessage ?? e.message);
ok(/Overfill|0x/.test(again) && again !== "accepted", `double fill refused by the Receiver (${String(again).slice(0, 60)})`);
const ONFILLS = parseAbi(["function onFills(uint256[] ids, uint256[] amounts, bytes32[] keys, address filler) payable"]);
const forged = await p2.simulateContract({ account: user.address, address: HYPE.address, abi: ONFILLS, functionName: "onFills", args: [[oC.id], [oC.amount], [F.orderKey(HYPE.address, oC)], user.address] }).then(() => "accepted").catch((e) => e.shortMessage ?? e.message);
ok(forged !== "accepted", `forged release of the unpaid 3 HYPE order refused by the escrow (${String(forged).slice(0, 60)})`);

// ── 5. deliver every message the Receivers put in Elysium's real Inbox, from their alias ──
async function deliver(pair) {
  const alias = toHex((BigInt(pair.address) + 0x1111000000000000000000000000000000001111n) % (1n << 160n), { size: 20 });
  const head = await p1.getBlockNumber();
  const logs = await p1.getLogs({ address: INBOX, event: IMD[0], fromBlock: head - 400n, toBlock: head });
  let n = 0;
  for (const l of logs) {
    const m = l.args.data;
    if (m.length < 2 + 288 * 2) continue;
    const [to, l2CallValue, , , , , gasLimit, , len] = decodeAbiParameters(Array(9).fill({ type: "uint256" }), slice(m, 0, 288));
    if (to !== BigInt(pair.address)) continue; // other people's Inbox messages
    const done = (deliver.seen ??= new Set());
    if (done.has(l.transactionHash)) continue;
    done.add(l.transactionHash);
    await fund(R2, alias, parseEther("1") + l2CallValue);
    await rpc(R2, "anvil_impersonateAccount", [alias]);
    const h = await rpc(R2, "eth_sendTransaction", [{ from: alias, to: pair.address, data: slice(m, 288, 288 + Number(len)), value: toHex(l2CallValue), gas: toHex(gasLimit) }]);
    const rc = await p2.waitForTransactionReceipt({ hash: h });
    if (rc.status !== "success") throw new Error("message redeem reverted inside its own gas limit");
    n++;
  }
  return n;
}
const e0 = await p2.getBalance({ address: filler.address });
ok((await deliver(HYPE)) === 2 && (await deliver(USDC)) === 1, "3 messages (2 HYPE payouts, 1 USDC) redeemed on Elysium inside their own gas limits");
ok((await p2.getBalance({ address: filler.address })) - e0 === parseEther("1.1"), "Elysium released exactly 1.1 HYPE to the reserve");
ok((await usdc2(filler.address)) === 100n * U, "Elysium released exactly 100 USDC to the reserve");
ok((await p2.getBalance({ address: HYPE.address })) === parseEther("3") && (await usdc2(USDC.address)) === 700n * U, "the escrows hold exactly the two unpaid orders");

// ── 6. nobody pays in time: a paused reserve pays nothing, then cancels; the user gets everything back ──
process.env.FASTEXIT_FILLER = "pause";
const oF = await open("HYPE", rF, parseEther("0.2"), 61);
await tick();
ok((await hype1(rF)) === 0n && (await filled(HYPE, oF)) === 0n, "paused reserve: a new 0.2 HYPE order is not paid");
const u0 = await p2.getBalance({ address: user.address });
console.log("  waiting ~90 s for the order's deadline…");
while (BigInt(Math.floor(Date.now() / 1000)) <= oF.deadline + 22n) await sleep(3000);
await rpc(R1, "evm_mine", []); // HyperEVM's clock must be past the deadline too
await tick();
ok(await p1.readContract({ address: HYPE.address, abi: RX_ABI, functionName: "cancelled", args: [F.orderKey(HYPE.address, oF)] }), "the reserve cancelled the expired order on HyperEVM (it pays that gas)");
ok((await deliver(HYPE)) === 1, "the cancel message redeemed on Elysium");
ok((await p2.getBalance({ address: user.address })) - u0 === parseEther("0.2"), "timeout refund: the user got exactly 0.2 HYPE back on Elysium");
const late = await p1.simulateContract({ account: filler.address, address: HYPE.address, abi: RX_ABI, functionName: "fill", args: [[oF], [oF.amount], filler.address, tk], value: oF.amount + 10n ** 15n }).then(() => "accepted").catch((e) => e.shortMessage ?? e.message);
ok(late !== "accepted", "a payout after the cancel is refused");
const rep = await job.fillerReport();
ok(rep.address === filler.address && rep.assets.HYPE.away === parseEther("1.1").toString() && rep.assets.USDC.away === (100n * U).toString(), `owner report: away ${formatEther(BigInt(rep.assets.HYPE.away))} HYPE and ${formatUnits(BigInt(rep.assets.USDC.away), 6)} USDC (on Elysium, to come home through its own exit)`);
// ── 7. sweep: everything on HyperEVM goes to the owner wallet, and nowhere else ──
process.env.FASTEXIT_FILLER = "sweep";
const OWNER = job.FASTEXIT_OWNER, o0 = [await hype1(OWNER), await usdc1(OWNER)], f0 = [await hype1(filler.address), await usdc1(filler.address)];
await tick();
const o1 = [await hype1(OWNER), await usdc1(OWNER)], f1 = [await hype1(filler.address), await usdc1(filler.address)];
ok(OWNER === "0xa6274c9b22C127143B201294EDdc51C344444444" && o1[1] - o0[1] === f0[1] && f1[1] === 0n, `sweep: all ${formatUnits(f0[1], 6)} USDC went to the owner wallet`);
ok(o1[0] - o0[0] > 0n && f1[0] <= parseEther("0.06") && f0[0] - f1[0] - (o1[0] - o0[0]) < parseEther("0.01"), `sweep: ${formatEther(o1[0] - o0[0])} HYPE went to the owner wallet; the reserve keeps ${formatEther(f1[0])} for the gas to claim what is still on its way home`);
ok(job.reserveStatus("HYPE") === null, "and the page is told there is no reserve: the fast route isn't offered");
console.log("FAST EXIT REHEARSAL PASSED");
process.exit(0);
