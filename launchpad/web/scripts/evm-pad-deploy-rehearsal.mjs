#!/usr/bin/env node
// REHEARSE THE /owner "ANTI-SNIPE PAD" CARD END TO END, with the card's own engine (lib/evmPadDeploy.ts) and a
// throwaway key instead of the owner's wallet: plan off the current pad -> gas estimate -> every deploy step ->
// every check (incl. the eth_call dry run) -> the switch manifest -> (--coexist) real launches, buys and sells on
// BOTH the old and the new pad, each token resolved to its own pad through lib/padWiring.ts with the switch applied.
//
//   RPC_URL=<testnet or anvil fork>  REHEARSAL_KEY=<throwaway key>  node --experimental-strip-types \
//     scripts/evm-pad-deploy-rehearsal.mjs --chain bsc-mainnet [--coexist] [--min-vb <wei>] [--gas-table]
//
// REFUSES a mainnet RPC unless it is a local fork: it asks the node `anvil_nodeInfo` and requires an answer for
// any chain whose config says mainnet. The key is read from the environment only and never printed.
import { register } from "node:module";
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, parseEventLogs, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const eng = await import("../lib/evmPadDeploy.ts");
const { applyPadNext, padNextProblem } = await import("../lib/padNext.ts");
const { ownerPadOf, padsOf } = await import("../lib/padWiring.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const chains = await import("../lib/chains.ts");

const arg = (name, dflt = null) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? dflt : process.argv[i + 1]; };
const flag = (name) => process.argv.includes(`--${name}`);
const chainKey = arg("chain");
const cfg = chains.venueChainCatalog().find((c) => c.key === chainKey);
if (!cfg) throw new Error(`--chain ${chainKey}: not in lib/chains.ts`);
const RPC = process.env.RPC_URL;
const KEY = process.env.REHEARSAL_KEY;
if (!RPC || !KEY) throw new Error("Set RPC_URL and REHEARSAL_KEY (a throwaway key).");

const account = privateKeyToAccount(KEY);
const transport = http(RPC, { timeout: 120_000, retryCount: 3 });
const read = createPublicClient({ transport });
const wallet = createWalletClient({ account, transport });
const chainId = await read.getChainId();
if (chainId !== cfg.chainId) throw new Error(`RPC is chain ${chainId}, ${chainKey} is ${cfg.chainId}.`);
const isFork = await read.request({ method: "anvil_nodeInfo" }).then(() => true, () => false);
if (cfg.mainnet && !isFork) throw new Error("This is a MAINNET RPC. The rehearsal only runs on a testnet or a local fork.");
const chain = { id: chainId, name: chainKey, nativeCurrency: { name: "n", symbol: "n", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const log = (...a) => console.log(...a);
const owner = account.address;
log(`chain ${chainKey} (${chainId})${isFork ? " [local fork]" : ""}  deployer ${owner}  balance ${formatEther(await read.getBalance({ address: owner }))}`);

const send = async (tx) => {
  const hash = await wallet.sendTransaction({ chain, account, to: tx.to, data: tx.data, gas: tx.gas, value: tx.value ?? 0n });
  const r = await read.waitForTransactionReceipt({ hash, timeout: 300_000 });
  return { status: r.status, contractAddress: r.contractAddress, gasUsed: r.gasUsed, hash };
};

// 1. plan
const minVb = arg("min-vb");
const plan = await eng.planFromOldPad(read, {
  chainId, oldPad: getAddress(cfg.contracts.launchpad), owner, quotes: chains.quotesFor(cfg).map((q) => q.address), presaleVault: cfg.contracts.presaleVault,
  ...(minVb ? { minCurveVirtualBase: BigInt(minVb) } : {}),
});
log("\nPLAN (read off the current pad)");
log(JSON.stringify({ ...plan, quotes: `${plan.quotes.length} pairing assets` }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));

// 2. gas first
const q = await eng.quoteGas(read, plan, {});
log(`\nGAS ESTIMATE (gas price ${q.gasPrice} wei, chain/rehearsal ratio ${q.factor.toFixed(3)})`);
for (const l of q.lines) log(`  ${l.title.padEnd(52)} ${String(l.gas).padStart(10)} ${l.live ? "live" : "scaled"}`);
log(`  TOTAL ${q.totalGas} gas = ${formatEther(q.totalWei)}; fund ${formatEther(q.needWei)} (+25%)`);

// 3. deploy
const used = {};
const t0 = Date.now();
const state = await eng.runPadDeploy(read, send, plan, {}, {
  step: (title, i, n) => log(`\n[${i}/${n}] ${title}`),
  sent: (id, r) => { used[id] = r.gasUsed; log(`      ${r.status}  gas ${r.gasUsed}  ${r.contractAddress ?? ""}`); },
});
const total = Object.values(used).reduce((a, b) => a + b, 0n);
log(`\nDEPLOYED in ${((Date.now() - t0) / 1000).toFixed(0)} s, ${Object.keys(used).length} transactions, ${total} gas (estimate was ${q.totalGas})`);
if (flag("gas-table")) log("STEP_GAS measured:", JSON.stringify(used, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));

// a second run must find nothing left to do
let resent = 0;
await eng.runPadDeploy(read, async (tx) => { resent++; return send(tx); }, plan, state);
if (resent) throw new Error(`A rerun sent ${resent} more transactions: the steps are not idempotent.`);
log("rerun: nothing left to send (resumable)");

// 4. verify
const v = await eng.verifyPad(read, plan, state);
log("\nCHECKS");
for (const c of v.checks) log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.label}: ${c.detail}`);
if (!v.ok) { log("\nVERIFY FAILED: the page would NOT offer the switch."); process.exit(1); }

// 5. the switch manifest, applied to the real chain config, and its revert
const manifest = await eng.switchManifest(read, plan, state);
log("\nSWITCH MANIFEST (lib/generated/evmPadNext.json)\n" + JSON.stringify({ [chainKey]: manifest }, null, 2));
if (process.env.MANIFEST_OUT) (await import("node:fs")).writeFileSync(process.env.MANIFEST_OUT, JSON.stringify({ [chainKey]: manifest }));
const problem = padNextProblem(cfg, manifest);
if (problem) throw new Error(`manifest refused: ${problem}`);
const switched = applyPadNext(cfg, manifest);
const reverted = applyPadNext(cfg, { ...manifest, revert: true });
const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
if (!eq(switched.contracts.launchpad, state.pad) || !eq(switched.contracts.legacyLaunchpads[0], plan.oldPad)) throw new Error("switch did not move the pads");
if (!eq(reverted.contracts.launchpad, plan.oldPad) || !eq(reverted.contracts.legacyLaunchpads[0], state.pad)) throw new Error("revert did not restore the old pad");
if (applyPadNext(cfg, undefined) !== cfg) throw new Error("no manifest must be a no-op");
// bundler and presale vault follow the TOKEN'S pad, under the switch and under its revert
const { toolsForPad } = await import("../lib/padTools.ts");
for (const [name, c] of [["switched", switched], ["reverted", reverted]]) {
  const o = toolsForPad(c, plan.oldPad), n = toolsForPad(c, state.pad);
  if (!eq(o.bundler || "0x", cfg.contracts.bundler ?? "0x") || !eq(o.presaleVault || "0x", cfg.contracts.presaleVault ?? "0x")) throw new Error(`${name}: an old-pad token would not get the old pad's bundler and vault`);
  if (!eq(n.bundler, state.bundler) || !eq(n.presaleVault, state.presaleVault)) throw new Error(`${name}: a new-pad token would not get the new pad's bundler and vault`);
  if (toolsForPad(c, "0x00000000000000000000000000000000000000ff").bundler) throw new Error(`${name}: an unknown pad was given a bundler`);
}
log("tools: old-pad tokens -> the old bundler and vault, new-pad tokens -> the new ones, under the switch and its revert");
log(`switch: new launches -> ${switched.contracts.launchpad}; legacy ${switched.contracts.legacyLaunchpads.join(", ")}`);
log(`revert: new launches -> ${reverted.contracts.launchpad}; new pad stays readable`);

if (flag("coexist")) {
  // 6. REAL transactions on both pads, old pad first and last.
  const erc = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
  const base = plan.base;
  const call = async (to, abi, functionName, args, value = 0n) => {
    const { encodeFunctionData } = await import("viem");
    const data = encodeFunctionData({ abi, functionName, args });
    const gas = await read.estimateGas({ account: owner, to, data, value });
    const r = await send({ to, data, gas: (gas * 13n) / 10n, value });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
    return r;
  };
  const bal = (t, a) => read.readContract({ address: t, abi: erc, functionName: "balanceOf", args: [a] });
  const params = (taxBps, launchTaxBps, dur) => ({
    name: "Coexist", symbol: "COEX", metadataURI: "", mode: 1, category: 0, taxBps, lpMode: 0, launchTaxBps, launchTaxDuration: dur,
    quote: "0x0000000000000000000000000000000000000000", lockDuration: 0, holdersBps: 0, marketingBps: 0,
    marketing: "0x0000000000000000000000000000000000000000",
  });
  const launchOn = async (pad, p) => {
    const hash = await wallet.writeContract({ chain, account, address: pad, abi: launchpadAbi, functionName: "launch", args: [p] });
    const r = await read.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("launch reverted");
    return parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: r.logs })[0].args.token;
  };
  const dl = () => BigInt(Math.floor(Date.now() / 1000) + 86_400);
  const amount = 10n ** 15n;
  await call(base, erc, "deposit", [], amount * 10n);
  await call(base, erc, "approve", [plan.oldPad, 2n ** 255n]);
  await call(base, erc, "approve", [state.pad, 2n ** 255n]);
  const padAbi = parseAbi(["function buy(address,uint256,uint256,uint256) returns (uint256)", "function sell(address,uint256,uint256,uint256) returns (uint256)", "function setPremiumExempt(address,address[],bool)"]);
  const trade = async (pad, token, label) => {
    const fee0 = await bal(base, plan.feeRecipient), t0b = await bal(token, owner);
    await call(pad, padAbi, "buy", [token, amount, 0n, dl()]);
    const got = (await bal(token, owner)) - t0b, feeIn = (await bal(base, plan.feeRecipient)) - fee0;
    log(`  ${label}: buy ${amount} wei -> ${got} tokens; fee recipient +${feeIn} wei in the chain's coin`);
    return { got, feeIn };
  };
  const sellAll = async (pad, token, label) => {
    const held = await bal(token, owner);
    await call(token, erc, "approve", [pad, held]);
    const b0 = await bal(base, owner);
    await call(pad, padAbi, "sell", [token, held, 0n, dl()]);
    log(`  ${label}: sold ${held} tokens -> ${(await bal(base, owner)) - b0} wei`);
  };

  log("\nCOEXISTENCE (real transactions)");
  // old pad: its own behaviour (launch tax is taken in TOKENS there, capped at 30%)
  const oldTok = await launchOn(plan.oldPad, params(100, 3000, 600));
  const o1 = await trade(plan.oldPad, oldTok, "OLD pad, 30% launch tax (token side)");
  // new pad: 99.9% for 10 minutes, taken in the chain's coin
  const newTok = await launchOn(state.pad, params(100, 9990, 600));
  await call(state.pad, padAbi, "setPremiumExempt", [newTok, [owner], true]);
  const n1 = await trade(state.pad, newTok, "NEW pad, whitelisted wallet");
  await call(state.pad, padAbi, "setPremiumExempt", [newTok, [owner], false]);
  const n2 = await trade(state.pad, newTok, "NEW pad, 99.9% anti-snipe (quote side)");
  const fee = (amount * BigInt(plan.tradeFeeBps)) / 10000n;
  const wantPremium = fee + ((amount - fee) * (9990n - 100n)) / 10000n; // launch rate minus the 1% base tax (token side)
  if (n1.feeIn > fee + 2n) throw new Error("whitelisted buy paid a premium");
  if (n2.feeIn + 2n < wantPremium || n2.feeIn > wantPremium + 2n) throw new Error(`premium ${n2.feeIn} != ${wantPremium}`);
  if (o1.feeIn > fee + 2n) throw new Error("old pad took its launch tax in the quote coin: it should not have changed");
  await sellAll(state.pad, newTok, "NEW pad sell inside the window");
  // the old token still trades after the new pad exists and has traded
  await trade(plan.oldPad, oldTok, "OLD pad again, after the new pad traded");
  await sellAll(plan.oldPad, oldTok, "OLD pad sell");
  // and the app resolves each token to ITS pad with the switch applied, and with it reverted
  const padRead = (a) => read.readContract(a);
  for (const [name, c] of [["switched", switched], ["reverted", reverted]]) {
    const abiAt = async () => launchpadAbi;
    const a = await ownerPadOf(c, oldTok, padRead, abiAt), b = await ownerPadOf(c, newTok, padRead, abiAt);
    if (!a || !eq(a.wiring.pad, plan.oldPad)) throw new Error(`${name}: the old token did not resolve to the old pad`);
    if (!b || !eq(b.wiring.pad, state.pad)) throw new Error(`${name}: the new token did not resolve to the new pad`);
    if (!eq(a.wiring.router, cfg.contracts.router)) throw new Error(`${name}: the old token lost its router`);
    if (!eq(b.wiring.router, state.router)) throw new Error(`${name}: the new token has the wrong router`);
    log(`  ${name}: pads ${padsOf(c).length}; old token -> old pad + its router, new token -> new pad + its router`);
  }
  log("COEXISTENCE PASS");

  // 7. THE REST OF A PAD'S LIFE, on the NEW stack and then on the OLD one (after the switch exists): graduation,
  //    a bundle through that pad's own LaunchBundler, a presale through that pad's own PresaleVault.
  const pass = [];
  const viewAbi = parseAbi(["function router() view returns (address)", "function graduator() view returns (address)"]);
  const bundlerAbi = parseAbi(["function bundleBuyCurve(address token, address[] recipients, uint256[] amounts, uint16 feeBps, uint256 deadline) payable", "function pad() view returns (address)"]);
  const vaultAbi = parseAbi([
    "struct P { string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode; uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps; uint16 marketingBps; address marketing; }",
    "function createPresale(P p, uint16 reservedBps, uint256 perWalletCap, uint64 deadline, uint32 unlockRamp, uint32 maxBuyWindow, uint16 maxBuyBps, bool whitelistOnly) returns (uint256)",
    "function contributeETH(uint256 id) payable", "function finalize(uint256 id) returns (address)", "function claim(uint256 id) returns (uint256)", "function nextId() view returns (uint256)", "function launchpad() view returns (address)",
    "event Finalized(uint256 indexed id, address indexed token, uint256 totalRaised, uint256 reservedTokens)",
  ]);
  const others = ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0x90F79bf6EB2c4f870365E785982E1f101E93b906"];
  const now = async () => Number((await read.getBlock()).timestamp);
  // each pad's tools come from the per-pad resolver over the SWITCHED config: what the site will use after the switch
  const toolsNew = toolsForPad(switched, state.pad), toolsOld = toolsForPad(switched, plan.oldPad);
  for (const [name, pad, bundler, vault] of [["NEW", state.pad, toolsNew.bundler, toolsNew.presaleVault], ["OLD", plan.oldPad, toolsOld.bundler, toolsOld.presaleVault]]) {
    // graduation: buy the curve out; the launch must end up on the venue this chain uses
    const g = await launchOn(pad, params(100, 0, 0));
    await call(base, erc, "deposit", [], 9n * 10n ** 18n);
    await call(pad, padAbi, "buy", [g, 9n * 10n ** 18n, 0n, dl()]);
    const L = await read.readContract({ address: pad, abi: launchpadAbi, functionName: "getLaunch", args: [g] });
    const inPool = await bal(g, L.pool);
    if (!L.graduated || inPool === 0n) throw new Error(`${name}: the curve did not graduate`);
    if (!!L.gradV2 !== !!plan.v2Factory) throw new Error(`${name}: graduated to the wrong kind of venue`);
    log(`  ${name} pad graduation: graduated to a ${L.gradV2 ? "v2 pair" : "v3 pool"} ${L.pool} holding ${inPool} tokens`);
    pass.push(`${name} graduation`);
    // sells after graduation go to the venue, not the curve: the curve refuses, by design
    // bundle through THIS pad's bundler
    if (bundler) {
      if (!eq(await read.readContract({ address: bundler, abi: bundlerAbi, functionName: "pad" }), pad)) throw new Error(`${name}: bundler is bound to another pad`);
      const each = 2n * 10n ** 15n;
      // A TAXED launch first. The bundlers deployed before 2026-10-15 forward the pad's gross return and overdraw
      // on any taxed token (LaunchBundler.sol "FIX 1"); that is how the live old bundler already behaves today, with
      // or without a new pad, so on the OLD stack it is reported, not failed, and the bundle runs on an untaxed token.
      let b = await launchOn(pad, params(100, 0, 0));
      const taxedOk = await call(bundler, bundlerAbi, "bundleBuyCurve", [b, others, others.map(() => each), 0, dl()], each * 3n).then(() => true, () => false);
      if (!taxedOk) {
        if (name === "NEW") throw new Error("NEW: the new bundler reverted on a taxed launch");
        log(`  ${name} pad: its deployed bundler reverts on a TAXED launch (pre-existing, unrelated to the switch); bundling an untaxed one`);
        b = await launchOn(pad, params(0, 0, 0));
        await call(bundler, bundlerAbi, "bundleBuyCurve", [b, others, others.map(() => each), 0, dl()], each * 3n);
      }
      const got = await Promise.all(others.map((o) => bal(b, o)));
      if (!got.every((x) => x > 0n)) throw new Error(`${name}: a bundle wallet received nothing`);
      log(`  ${name} pad bundle through its own LaunchBundler: 3 wallets received ${got.join(", ")}`);
      pass.push(`${name} bundle`);
    } else log(`  ${name} pad: no bundler configured on this chain`);
    // presale through THIS pad's vault: create, fill, finalize (the vault launches and buys), claim
    if (vault) {
      if (!eq(await read.readContract({ address: vault, abi: vaultAbi, functionName: "launchpad" }), pad)) throw new Error(`${name}: presale vault is bound to another pad`);
      const id = await read.readContract({ address: vault, abi: vaultAbi, functionName: "nextId" });
      await call(vault, vaultAbi, "createPresale", [params(0, 0, 0), 100, 0n, BigInt((await now()) + 3600), 0, 0, 0, false]);
      await call(vault, vaultAbi, "contributeETH", [id], 10n ** 18n); // the vault takes only up to its hard cap and refunds the rest
      const fin = await call(vault, vaultAbi, "finalize", [id]);
      const rc = await read.getTransactionReceipt({ hash: fin.hash });
      const ev = parseEventLogs({ abi: vaultAbi, eventName: "Finalized", logs: rc.logs })[0].args;
      const before = await bal(ev.token, owner);
      await call(vault, vaultAbi, "claim", [id]);
      const claimed = (await bal(ev.token, owner)) - before;
      if (!(claimed > 0n)) throw new Error(`${name}: presale claim paid nothing`);
      const o = await ownerPadOf(switched, ev.token, (a) => read.readContract(a), async () => launchpadAbi);
      if (!o || !eq(o.wiring.pad, pad)) throw new Error(`${name}: the presale token does not resolve to its pad`);
      log(`  ${name} pad presale through its own PresaleVault: raised ${ev.totalRaised} wei, launched ${ev.token}, contributor claimed ${claimed} tokens`);
      pass.push(`${name} presale`);
    } else log(`  ${name} pad: no presale vault configured on this chain`);
  }
  log(`LIFECYCLE PASS (${pass.length}): ${pass.join(", ")}`);
}
log("\nREHEARSAL PASS");
