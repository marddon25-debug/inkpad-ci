// 200-wallet EVM curve bundle proof on an anvil FORK with the pad v3.1 stack deployed by the rehearsal
// (deploy.sh MODE=rehearse KEEP_FORKS=1). Uses the app's own pure libs: web/lib/bundle/plan.ts
// (planBundle, withSlippage, runBundleChunks) and web/lib/bundle/evmCapacity.ts (measured capacity,
// exact curve quotes, gas limits).
//
//   RPC=http://127.0.0.1:8634 CHAIN=base-mainnet PAD=0x.. BUNDLER=0x.. node --experimental-strip-types rehearsal-only/bundle200-proof.mjs   (after deploy.sh MODE=rehearse ONLY=<chain> KEEP_FORKS=1)
//
// 1. launch: launchAndBuy with `atLaunch` fresh wallets (taxed launch: 2% base, 30% launch tax over 1h)
// 2. the rest of the 200 in follow-up chunks via bundleBuyCurveMin, each RE-QUOTED from live state
//    (getLaunch + curveOf + the stepped launch tax at the block the chunk lands in), floors = quote - 1%
// 3. a POST-LAUNCH bulk buy: 200 more fresh wallets, atLaunch 0
// Every recipient's balance is read back and must equal its leg's quote EXACTLY.
import { register } from "node:module";
const WEB = "/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web";
register(`file://${WEB}/scripts/ts-esm-hook.mjs`);
const V = await import(`file://${WEB}/node_modules/viem/_esm/index.js`);
const A = await import(`file://${WEB}/node_modules/viem/_esm/accounts/index.js`);
const plan = await import(`file://${WEB}/lib/bundle/plan.ts`);
const cap = await import(`file://${WEB}/lib/bundle/evmCapacity.ts`);
const { launchpadAbi } = await import(`file://${WEB}/lib/generated/launchpad.abi.ts`);
const { launchBundlerAbi } = await import(`file://${WEB}/lib/generated/launchBundler.abi.ts`);

const RPC = process.env.RPC, CHAIN = process.env.CHAIN;
const PAD = V.getAddress(process.env.PAD), BUNDLER = V.getAddress(process.env.BUNDLER);
const N = Number(process.env.N || 200);
const SLIP = 100; // 1% floors
const FEE = 100; // BUNDLE_FEE_BPS
const PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil account 0 (public)
const me = A.privateKeyToAccount(PK);
const chain = { id: Number(await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })).json().then((j) => j.result)), name: CHAIN, nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = V.createPublicClient({ chain, transport: V.http(RPC, { timeout: 120_000 }) });
const wal = V.createWalletClient({ chain, account: me, transport: V.http(RPC, { timeout: 120_000 }) });
const erc20 = V.erc20Abi;
const tokenTimeAbi = V.parseAbi(["function launchTime() view returns (uint64)"]);
const padExtraAbi = V.parseAbi(["function tradeFeeBps() view returns (uint16)", "function curveOf(address) view returns (uint256,uint256)", "function base() view returns (address)"]);
const wethAbi = V.parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)"]);
const rpc = (method, params = []) => pub.request({ method, params });

const results = { chain: CHAIN, rpc: RPC, txs: [], checks: 0, mismatches: 0 };
const log = (...a) => console.log(...a);
await rpc("anvil_setBalance", [me.address, "0x" + (10n ** 24n).toString(16)]);
await rpc("anvil_setCode", [me.address, "0x"]); // the EIP-7702 delegation some chains give account 0

const ceiling = cap.txGasCeiling(CHAIN);
log(`chain ${CHAIN} (${chain.id}) ceiling ${ceiling.gas} (${ceiling.why})`);

async function balances(token, addrs) {
  const out = [];
  for (let i = 0; i < addrs.length; i += 50) {
    const part = await Promise.all(addrs.slice(i, i + 50).map((a) => pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a] })));
    out.push(...part);
  }
  return out;
}

async function liveCurve(token) {
  const v = await pub.readContract({ address: PAD, abi: launchpadAbi, functionName: "getLaunch", args: [token] });
  const [, gradTarget] = await pub.readContract({ address: PAD, abi: padExtraAbi, functionName: "curveOf", args: [token] });
  return { virtualBase: v.virtualBase, virtualToken: v.virtualToken, realBase: v.realBase, gradTarget, graduated: v.graduated, baseTaxBps: v.baseTaxBps, launchTaxBps: v.launchTaxBps, launchTaxDuration: v.launchTaxDuration };
}

async function send(label, req, gasLimit) {
  const hash = await wal.writeContract({ ...req, gas: gasLimit });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`${label} reverted (${hash})`);
  const row = { label, hash, gasUsed: Number(r.gasUsed), gasLimit: Number(gasLimit ?? 0), block: Number(r.blockNumber) };
  results.txs.push(row);
  log(`  tx ${label}: gas ${row.gasUsed}${gasLimit ? ` / limit ${gasLimit}` : ""} ${hash}`);
  if (row.gasUsed > ceiling.gas) throw new Error(`${label} used ${row.gasUsed} > the chain ceiling ${ceiling.gas}`);
  return r;
}

function fresh(n, seed) {
  return Array.from({ length: n }, () => A.privateKeyToAccount(A.generatePrivateKey()).address);
}

function check(label, addrs, got, want) {
  let bad = 0;
  for (let i = 0; i < addrs.length; i++) {
    results.checks++;
    if (got[i] !== want[i]) { bad++; results.mismatches++; if (bad < 4) log(`  MISMATCH ${label} wallet ${i} ${addrs[i]} got ${got[i]} quoted ${want[i]}`); }
  }
  log(`  ${label}: ${addrs.length} wallets, ${addrs.length - bad} exact, ${bad} mismatched`);
  if (bad) throw new Error(`${label}: ${bad} wallets did not receive their exact quote`);
}

// Pin the next block's timestamp so the quote's launch-tax step is the one the tx executes under
// (the app quotes at the latest block, which can only under-state the net: the tax only decays).
async function nextTs() {
  const b = await pub.getBlock();
  const ts = Number(b.timestamp) + 2;
  await rpc("evm_setNextBlockTimestamp", [ts]);
  return ts;
}

async function chunkExec(token, wallets, amounts, label) {
  return async (row, setStatus) => {
    const idx = row.wallets;
    const recips = idx.map((i) => wallets[i]);
    const amts = idx.map((i) => amounts[i]);
    const s = await liveCurve(token);
    const tradeFee = await pub.readContract({ address: PAD, abi: padExtraAbi, functionName: "tradeFeeBps" });
    const launchTime = Number(await pub.readContract({ address: token, abi: tokenTimeAbi, functionName: "launchTime" }));
    const before = await balances(token, recips);
    // simulate on live state first (eth_call): a chunk the chain would refuse is never signed
    const ts = await nextTs();
    const tax = cap.effectiveTaxBps(s.baseTaxBps, s.launchTaxBps, s.launchTaxDuration, launchTime, ts);
    const q = cap.quoteCurveChunk(s, amts, Number(tradeFee), tax);
    const problem = cap.chunkQuoteProblem(q);
    if (problem) throw new Error(problem);
    const mins = q.legs.map((l) => plan.withSlippage(l.net, SLIP));
    const value = cap.chunkValue(amts, FEE);
    const req = { address: BUNDLER, abi: launchBundlerAbi, functionName: "bundleBuyCurveMin", args: [token, recips, amts, mins, FEE, BigInt(ts + 600)], value };
    await pub.simulateContract({ ...req, account: me.address });
    setStatus("signing");
    const gas = cap.gasLimitFor(cap.bundleGas(CHAIN).curveChunk, recips.length, ceiling.gas);
    await rpc("evm_setNextBlockTimestamp", [ts]);
    const r = await send(`${label} ${row.label} (${recips.length} legs, tax ${tax} bps)`, req, gas);
    const after = await balances(token, recips);
    const received = after.map((a, i) => a - before[i]);
    check(`${label} ${row.label}`, recips, received, q.legs.map((l) => l.net));
    return { tx: r.transactionHash, received };
  };
}

// ── 1+2: launch with a 200-wallet bundle ────────────────────────────────────────────────────
const capL = cap.evmBundleCapacity(CHAIN, "curve", { atomic: true, floors: true });
const P = plan.planBundle(N, capL);
log(`capacity atLaunch ${capL.atLaunch} perChunk ${capL.perChunk}: ${plan.describePlan(P)}`);
results.capacity = { atLaunch: capL.atLaunch, perChunk: capL.perChunk, plan: plan.describePlan(P) };
const wallets = fresh(N);
const amounts = plan.randomSplit(N, 10n ** 15n, 3n * 10n ** 15n, 42); // 0.001 - 0.003 base each
const base = await pub.readContract({ address: PAD, abi: padExtraAbi, functionName: "base" });
const launchAmts = P.launch.map((i) => amounts[i]);
const launchTotal = launchAmts.reduce((a, b) => a + b, 0n);
await send("wrap", { address: base, abi: wethAbi, functionName: "deposit", value: launchTotal });
await send("approve", { address: base, abi: wethAbi, functionName: "approve", args: [PAD, launchTotal] });
const params = { name: "Bundle200", symbol: "B200", metadataURI: "data:,", mode: 1, category: 0, taxBps: 200, lpMode: 0, launchTaxBps: 3000, launchTaxDuration: 3600, quote: V.zeroAddress, lockDuration: 0, holdersBps: 5000, marketingBps: 0, marketing: V.zeroAddress };
const tradeFee = Number(await pub.readContract({ address: PAD, abi: padExtraAbi, functionName: "tradeFeeBps" }));
// opening legs pay the BASE tax only (Launchpad._buyTo openingBundle)
const qL = cap.quoteCurveChunk(cap.freshCurve(), launchAmts, tradeFee, params.taxBps);
const ts0 = await nextTs();
const lr = await send(`launchAndBuy (${P.launch.length} legs)`, { address: PAD, abi: launchpadAbi, functionName: "launchAndBuy", args: [params, P.launch.map((i) => wallets[i]), launchAmts, BigInt(ts0 + 600)] },
  cap.gasLimitFor(cap.bundleGas(CHAIN).launch, P.launch.length, ceiling.gas));
const token = V.parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: lr.logs })[0].args.token;
log(`  token ${token}`);
check("launch legs", P.launch.map((i) => wallets[i]), await balances(token, P.launch.map((i) => wallets[i])), qL.legs.map((l) => l.net));

let progress = plan.initialProgress(P, true);
const run1 = await plan.runBundleChunks(progress, await chunkExec(token, wallets, amounts, "launch-bundle"), () => {});
if (!run1.ok) throw new Error(`a follow-up failed: ${JSON.stringify(run1.progress.filter((r) => r.status !== "done").map((r) => [r.label, r.status, r.error]))}`);
const st1 = plan.walletStatuses(N, run1.progress);
log(`  launch bundle: ${st1.filter((s) => s === "filled").length}/${N} wallets filled`);

// ── 3: post-launch bulk buy, 200 more fresh wallets ─────────────────────────────────────────
const capP = cap.evmBundleCapacity(CHAIN, "curve", { atomic: true, floors: true, postLaunch: true });
const P2 = plan.planBundle(N, capP);
log(`post-launch capacity perChunk ${capP.perChunk}: ${plan.describePlan(P2)}`);
results.postCapacity = { perChunk: capP.perChunk, plan: plan.describePlan(P2) };
const w2 = fresh(N);
const a2 = plan.randomSplit(N, 10n ** 15n, 3n * 10n ** 15n, 7);
const run2 = await plan.runBundleChunks(plan.initialProgress(P2), await chunkExec(token, w2, a2, "bulk-buy"), () => {});
if (!run2.ok) throw new Error(`a bulk-buy chunk failed: ${JSON.stringify(run2.progress.filter((r) => r.status !== "done").map((r) => [r.label, r.status, r.error]))}`);
log(`  bulk buy: ${plan.walletStatuses(N, run2.progress).filter((s) => s === "filled").length}/${N} wallets filled`);

// bundler holds nothing
const leftTok = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [BUNDLER] });
const leftBase = await pub.readContract({ address: base, abi: erc20, functionName: "balanceOf", args: [BUNDLER] });
const leftNative = await pub.getBalance({ address: BUNDLER });
if (leftTok || leftBase || leftNative) throw new Error("the bundler kept funds");
log(`PROOF PASS ${CHAIN}: ${results.checks} wallets checked, ${results.mismatches} mismatches, ${results.txs.filter((t) => !/wrap|approve/.test(t.label)).length} bundle txs`);
results.pass = true;
console.log("JSON " + JSON.stringify(results, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
