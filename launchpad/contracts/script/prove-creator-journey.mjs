#!/usr/bin/env node
/**
 * A REAL CREATOR'S WHOLE JOURNEY, ON THE CONTRACTS THAT ARE LIVE ON BNB CHAIN TODAY.
 *
 *   ~/.foundry/bin/anvil --fork-url <a BSC ARCHIVE rpc> --fork-block-number <head-2000> \
 *       --port 8691 --silent &
 *   node contracts/script/prove-creator-journey.mjs
 *
 * ── WHAT MAKES THIS DIFFERENT FROM EVERY OTHER prove-*.mjs IN THIS DIRECTORY ──────────
 * The others prove one number or one page. This one asks a question no test in the repo
 * asks: if the owner opened the site right now and launched their own token, WOULD IT WORK?
 * Nothing has ever launched on this stack - `Launchpad` and `V2Launcher` are deployed, their
 * fees are set, and their launch counters are zero - so every path below is being executed
 * for the first time by anyone, against the deployed bytecode, on a fork of the chain.
 *
 * THE APP'S OWN CODE, NOT A RE-IMPLEMENTATION. `web/lib/client/exec.ts` is the module the
 * browser calls, and it is what runs here: `launchV2Client`, `launchClient`, `tradeClient`,
 * `v2QuoteRules`, `v2FeeRates`, and the `v2Math` quote functions, loaded by
 * `script/lib/app-loader.mjs` straight off disk with sucrase (the app's own transpiler) and
 * the app's own `@/` alias. `@/lib/wagmi` is the REAL config too - the app's `mock` burner
 * connector, which forwards `eth_sendTransaction` to the node, so the transactions below are
 * signed through the same wagmi/viem stack a MetaMask user's would be. `prove-app-v2-path`
 * had to compile `v2Math` in isolation because `exec.ts` imports wagmi and wagmi 3 ships ESM
 * only; the loader is what removes that limit, and with it the excuse that the write path
 * cannot be driven outside a browser.
 *
 * ── THE SIX STEPS ────────────────────────────────────────────────────────────────────
 *  1. LAUNCH a v2 pair token through `launchV2Client` with a creator's real settings. The
 *     launcher's `LaunchParams` gained `maxSellWindow`, `maxSellBps` and `dividendToken`
 *     today; a tuple short by three members mis-encodes SILENTLY, so this proves the
 *     encoding by LAUNCHING and then reading every field back off the chain - and it also
 *     sends the pre-change 20-member tuple at the new launcher to show what "silently" buys
 *     you.
 *  2. BUY through PancakeSwap's own router. Creator cut, platform cut and buyer receipt
 *     measured in wei off the four balances that moved, and the platform's 10 bps asserted
 *     as an exact division of the gross - the fee the owner asked for, never before charged.
 *  3. SELL through Pancake's router. The app's own quote is asserted to BE the fill, and the
 *     slippage a real user needs at the app's 200 bps default is measured rather than
 *     assumed - against the naive quote as well, so the margin is a number and not a hope.
 *  4. DIVIDENDS. `V3DividendRouter` wired at slippageBps 100, payout asset NVDAB (its book
 *     is on Uniswap v3 via USDT, which is exactly what the two-venue router exists for),
 *     a real conversion, `distribute()`, and a HOLDER CLAIM measured on the holder's own
 *     NVDAB balance.
 *  5. CURVE launch and a buy along it, with the pad's 10 bps trade fee asserted exactly.
 *     NOT graduated: the target is 8 BNB of real buying and faking it would be worse than
 *     saying so.
 *  6. THE LOCKER. Both of them, because the deployed stack has two and they are not the
 *     ones the deployment note names. `unlock` pays the beneficiary, cannot be redirected,
 *     and the date is the only thing the platform can move.
 *
 * Every number is printed in WEI. A step that does not work is the finding.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own accounts, and
 * it never broadcasts anywhere else.
 */

import { webcrypto } from "node:crypto";
import { register } from "node:module";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8691";

// ── the live BNB Chain deployment. Read, never guessed; every one is checked for code ──
const LIVE = {
  launchpad: "0xdDd7c201eF0DBe900E017531fd049c138Ce254B2",
  v2Launcher: "0xaf19350Db132e9Eb2D14D6dB0524BB4dd0198F4B",
  v3DividendRouter: "0x3D3A8c0733BF2fbE94CAE29b09b8C2CCE61eAF28",
  v2DividendRouter: "0x2208dAf2238a26747231473795483fd16A3A1AF9",
  curveGraduator: "0x895625092BC18e674e758237469e4D9fea4Ffc7f",
  timelockLocker: "0x31b3c6546ff7ac1DbDfDEBdCdd021F6df52C031f",
  v2LpLockerNoted: "0x66eB5539F04f3126aDed9F76fCfb084833A7511a", // per the deployment note
  launchRouter: "0xd127Db596001f9E44113990AA3d646Db30Cc42ef",
  vaultFactory: "0x1bDB15Ba2E1866729D364Ba8C1bC4912570e1c5E",
  safe: "0x276BFF753c71Af2eF8649e568c521a08a8EF6005",
};
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const USDT = "0x55d398326f99059fF775485246999027B3197955";
/// NVDAB, a tokenised NVIDIA share on BNB Chain. Its depth is on UNISWAP v3 through USDT,
/// not on PancakeSwap - the asset class `V3DividendRouter` was built for.
const NVDAB = "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436";
const PANCAKE_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const ZERO = "0x0000000000000000000000000000000000000000";

// anvil's own accounts. Publicly known throwaway keys; they exist in every anvil and nowhere
// else. #0 is also `DEV_BURNER` in web/lib/wagmi.ts, i.e. the account the app's own burner
// connector signs with - which is why the CREATOR is #0 and nobody else can be.
const KEY = {
  creator: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  buyer: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  holder: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
};

// ── the environment the app reads its chain config out of ────────────────────────────
// Exactly the NEXT_PUBLIC_* names `web/lib/chains.ts` declares, so the config under test is
// the config a deployment would ship - not a fixture. The RPC is the only local value.
process.env.NEXT_PUBLIC_CHAINS = "bsc-mainnet";
process.env.NEXT_PUBLIC_RPC_BSC_MAINNET = RPC;
process.env.NEXT_PUBLIC_V2_BSC_MAINNET = LIVE.v2Launcher;
process.env.NEXT_PUBLIC_V2_DIVIDEND_ROUTER_BSC_MAINNET = LIVE.v2DividendRouter;
process.env.NEXT_PUBLIC_CURVE_GRADUATOR_BSC_MAINNET = LIVE.curveGraduator;
process.env.NEXT_PUBLIC_DIVIDEND_VENUE_BSC_MAINNET = LIVE.v3DividendRouter;

// `crypto.getRandomValues` is a browser global the app uses for its CREATE2 salt. Node 18
// does not expose it; node 20 does. Not a patch to the app - the same standard API, bound.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

// This proof used to loader-patch `maxSellWindow` / `maxSellBps` into `launchV2Client`
// after first proving the shipped source failed. The fields are now in the shipped source,
// so applying that historical patch correctly matches zero times. The journey now executes
// the source exactly as deployed; the read-back assertions below remain the regression test.

register(new URL("./lib/app-loader.mjs", import.meta.url).href);

// ── bookkeeping ──────────────────────────────────────────────────────────────────────
let passed = 0;
const findings = [];
const fail = (m) => {
  console.error(`\nFAIL: ${m}`);
  process.exit(1);
};
const ok = (m) => {
  passed++;
  console.log(`  ok    ${m}`);
};
const eq = (got, want, m) => (got === want ? ok(`${m} = ${got}`) : fail(`${m}: got ${got}, want ${want}`));
/** A defect, recorded and printed - the journey continues so the rest is measured too. */
const finding = (id, m) => {
  findings.push(`${id}  ${m}`);
  console.log(`  FIND  [${id}] ${m}`);
};
const head = (s) => console.log(`\n${s}\n${"-".repeat(s.length)}`);
/** The launcher's own custom errors. The app's ABI does not declare ANY of them, so viem can
 *  only report a bare selector - which is precisely the thing a creator sees and cannot act
 *  on. Named here so this script's output says what the contract said. */
const V2_ERRORS = [
  "NotAdmin()", "ZeroAddress()", "BadConfig()", "BadFee()", "BadQuote()", "QuoteDecimals()",
  "ThinLiquidity()", "TaxCap()", "LaunchTaxTooHigh()", "LaunchTaxBelowBase()", "LaunchTaxWindow()",
  "LaunchTaxPairing()", "MaxBuyConfig()", "MaxSellConfig()", "BadDividendToken()",
  "DividendWithoutVault()", "DividendWithoutFunding()", "BadSplit()", "BurnCap()", "SkimCap()",
  "SkimWithoutVault()", "PlatformSliceMismatch()", "PairNotVirgin()", "PairMismatch()",
  "NoLiquidityMinted()", "UnknownLaunch()", "Expired()", "Slippage()", "BadVenue()",
  "ZeroAmount()", "BadRecipient()", "NoRoute()", "AmountTooLarge()", "BadSlippage()", "NotSelf()",
];
/** A revert, as a single readable line, with any known selector resolved to its name. */
const reasonOf = (e) => {
  const first = String(e?.shortMessage ?? e?.message ?? e).split("\n")[0];
  // viem reports a decodable custom error as `Error: Name()` and an undecodable one as the
  // bare selector on its own line. Both are wanted; "Contract Call:" and the argument dump
  // are not.
  const meta = (e?.metaMessages ?? [])
    .map((m) => String(m).trim())
    .filter((m) => /^(Error:|reason:)/.test(m) || /^0x[0-9a-fA-F]{8}$/.test(m));
  const line = [first, ...meta].join(" ").replace(/\s+/g, " ").slice(0, 240);
  return line.replace(/0x[0-9a-fA-F]{8}\b/g, (m) => SELECTORS[m.toLowerCase()] ?? m);
};
let SELECTORS = {};

// ─────────────────────────────────────────────────────────────────────────────────────
// the chain handles
// ─────────────────────────────────────────────────────────────────────────────────────
const viem = await import("viem");
const { privateKeyToAccount } = await import("viem/accounts");
const { createPublicClient, createWalletClient, http, parseAbi, defineChain, parseEventLogs } = viem;
SELECTORS = Object.fromEntries(V2_ERRORS.map((s) => [viem.toFunctionSelector(s), `${s.slice(0, -2)}`]));

const chain = defineChain({
  id: 56, name: "bsc-fork",
  nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallets = Object.fromEntries(
  Object.entries(KEY).map(([k, pk]) => {
    const account = privateKeyToAccount(pk);
    return [k, { account, address: account.address, client: createWalletClient({ account, chain, transport: http(RPC) }) }];
  }),
);
const A = Object.fromEntries(Object.entries(wallets).map(([k, w]) => [k, w.address]));

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function totalSupply() view returns (uint256)",
]);
const wbnbAbi = parseAbi(["function deposit() payable", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const routerAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const tokenAbi = parseAbi([
  "function totalFeeBps() view returns (uint16)",
  "function feeConfig() view returns (uint16,uint16,uint16,uint16,uint16,uint16,uint16)",
  "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256,uint256)",
  "function maxSellWindow() view returns (uint32)",
  "function maxSellTokens() view returns (uint128)",
  "function maxBuyWindow() view returns (uint32)",
  "function maxBuyTokens() view returns (uint128)",
  "function distributor() view returns (address)",
  "function pair() view returns (address)",
  "function creator() view returns (address)",
  "function taxExempt(address) view returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function quoteSkimBps() view returns (uint16)",
]);
const vaultAbi = parseAbi([
  "function creator() view returns (address)",
  "function rewardAsset() view returns (address)",
  "function rewardToken() view returns (address)",
  "function rewardSlippageBps() view returns (uint16)",
  "function swapper() view returns (address)",
  "function holdersBps() view returns (uint16)",
  "function marketingBps() view returns (uint16)",
  "function totalShares() view returns (uint256)",
  "function taxTokenToHolders() view returns (bool)",
  "function setSwapper(address,uint16)",
  "function fundHolders(uint256) returns (uint256)",
  "function distribute()",
  "function claim() returns (uint256)",
  "function claimReward() returns (uint256)",
  "function withdrawableOf(address) view returns (uint256)",
  "function rewardWithdrawableOf(address) view returns (uint256)",
  "function reservedReward() view returns (uint256)",
]);
const v2LockerAbi = parseAbi([
  "function lockInfo(address) view returns (address,address,uint256,uint64,bool,bool,bool,bool)",
  "function unlock(address) returns (uint256)",
  "function extend(address,uint64)",
  "function setBeneficiary(address,address)",
  "function owner() view returns (address)",
  "function MIN_LOCK() view returns (uint256)",
]);
const padLockerAbi = parseAbi([
  "function lockInfo(address) view returns (address,address,uint64,bool,bool,bool)",
  "function unlock(address) returns (uint256,uint256)",
  "function unlock(address,address) returns (uint256,uint256)",
  "function transferBeneficiary(address,address)",
  "function extendLock(address,uint64)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
]);
const launcherAbi = parseAbi([
  "function pairOf(address) view returns (address)",
  "function platformFeeBps() view returns (uint16)",
  "function admin() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function locker() view returns (address)",
  "function launchCount() view returns (uint256)",
  "function quoteConfig(address) view returns (bool,uint256,uint256)",
]);
const DL = 2n ** 255n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Is this the FORK's upstream saying no, rather than the contracts saying no? A keyless
 *  archive RPC will rate-limit a route scan that pulls a few thousand cold slots, and anvil
 *  surfaces that as an internal error on whatever call happened to need the state. Retrying
 *  is free and correct: every slot the failed attempt DID fetch stays in anvil's cache, so
 *  each attempt gets further than the last. */
const isThrottle = (e) => {
  const s = `${e?.details ?? ""} ${e?.message ?? ""} ${e?.shortMessage ?? ""}`;
  return /429|Fork Error|internal error|missing trie node|rate limit/i.test(s);
};
const resilient = async (label, fn, tries = 10) => {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isThrottle(e) || i >= tries - 1) throw e;
      console.log(`  ..    ${label}: the fork's upstream throttled; retrying in 20s (${i + 1}/${tries})`);
      await sleep(20000);
    }
  }
};
const bal = (token, who) => resilient("balanceOf", () => pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [who] }));
const send = async (who, req) => {
  // Anvil's fork estimator can stop just above a successful warm-state simulation while the
  // mined transaction has to cold-load the upstream storage again. That under-estimated a
  // Pancake pair buy by ~15% and the nested token transfer ran out of gas, even though the
  // same call simulated clean immediately afterward. Gas economics are not what this local
  // journey measures, so give every staged transaction a deterministic ceiling below the
  // fork's block limit and let `gasUsed` record the real cost.
  const hash = await resilient(`send ${req.functionName}`, () =>
    wallets[who].client.writeContract({ chain, gas: 20_000_000n, ...req }));
  // 20 minutes, not viem's 180s default. §4's `fundHolders` re-derives a two-venue v3 route
  // inside the transaction (`V3DividendRouter.scanFloor()` publishes 14,400,000 gas for it),
  // and on a COLD fork every tick and every pool that scan touches is an RPC round trip. The
  // second run of this script is fast because anvil has cached them; the first is not.
  const rc = await resilient(`receipt ${req.functionName}`, () =>
    pub.waitForTransactionReceipt({ hash, timeout: 1200000, pollingInterval: 3000 }));
  if (rc.status !== "success") {
    // Re-run it as a call so the failure carries a reason instead of a receipt flag.
    const why = await pub
      .simulateContract({ account: wallets[who].account, ...req })
      .then(() => "(it simulates clean - a gas or ordering difference)", reasonOf);
    throw new Error(`${req.functionName} from ${who} reverted on chain: ${why}  [tx ${hash}, gas ${rc.gasUsed}]`);
  }
  return rc;
};
/** Run `fn` and return the revert reason, or fail if it did not revert. */
const reverts = async (label, fn) => {
  try {
    await fn();
  } catch (e) {
    const why = reasonOf(e);
    ok(`${label} reverted: ${why}`);
    return why;
  }
  return fail(`${label} did NOT revert`);
};
const rpc = (method, params) => pub.request({ method, params });

// ─────────────────────────────────────────────────────────────────────────────────────
// §0. preflight - is this the machine and the chain this script is allowed to touch?
// ─────────────────────────────────────────────────────────────────────────────────────
head("§0  PREFLIGHT - the fork, and the stack that is live on it");
{
  const b = await pub.getBalance({ address: A.creator });
  if (b < 1000n * 10n ** 18n) fail(`${RPC} is not a local anvil (account #0 holds ${b} wei) - refusing to sign anything`);
  if ((await pub.getChainId()) !== 56) fail("the fork is not BNB Chain (chain id 56)");
}
{
  for (const [name, addr] of Object.entries(LIVE)) {
    const code = await pub.getBytecode({ address: addr });
    if (!code || code === "0x") fail(`${name} (${addr}) has no code on this fork - the fork is not at a block that contains the deployment`);
  }
  ok(`every address in the deployment note has code at block ${await pub.getBlockNumber()}`);

  const [padAdmin, padFee, padTrade, padToken] = await Promise.all([
    pub.readContract({ address: LIVE.launchpad, abi: parseAbi(["function admin() view returns (address)"]), functionName: "admin" }),
    pub.readContract({ address: LIVE.launchpad, abi: parseAbi(["function feeRecipient() view returns (address)"]), functionName: "feeRecipient" }),
    pub.readContract({ address: LIVE.launchpad, abi: parseAbi(["function tradeFeeBps() view returns (uint16)"]), functionName: "tradeFeeBps" }),
    pub.readContract({ address: LIVE.launchpad, abi: parseAbi(["function tokenFeeBps() view returns (uint16)"]), functionName: "tokenFeeBps" }),
  ]);
  eq(padAdmin, LIVE.safe, "Launchpad.admin is the Safe");
  eq(padFee, LIVE.safe, "Launchpad.feeRecipient is the Safe");
  eq(padTrade, 10, "Launchpad.tradeFeeBps");
  eq(padToken, 10, "Launchpad.tokenFeeBps");

  const [lAdmin, lFee, lPlat, lLocker] = await Promise.all(
    ["admin", "feeRecipient", "platformFeeBps", "locker"].map((f) =>
      pub.readContract({ address: LIVE.v2Launcher, abi: launcherAbi, functionName: f }),
    ),
  );
  eq(lAdmin, LIVE.safe, "V2Launcher.admin is the Safe");
  eq(lFee, LIVE.safe, "V2Launcher.feeRecipient is the Safe");
  eq(lPlat, 10, "V2Launcher.platformFeeBps");
  // The deployment note names a v2 locker. The launcher names a different one, and the
  // launcher's is the one every LOCK-mode launch will actually pay into - it is `immutable`
  // there, so this is not something an operator can correct after the fact.
  if (lLocker.toLowerCase() !== LIVE.v2LpLockerNoted.toLowerCase()) {
    finding(
      "R6-A",
      `V2Launcher.locker() is ${lLocker}, NOT the ${LIVE.v2LpLockerNoted} the deployment note calls "V2LpLocker". ` +
        `Both are deployed and both are owned by the Safe; the note points at the wrong one, and the launcher's is immutable.`,
    );
  }
  LIVE.v2Locker = lLocker;
}

// ─────────────────────────────────────────────────────────────────────────────────────
// the app, loaded
// ─────────────────────────────────────────────────────────────────────────────────────
const core = await import("wagmi/actions");
const { wagmiConfig } = await import("@/lib/wagmi");
const mock = wagmiConfig.connectors.find((c) => c.id === "mock");
if (!mock) fail("web/lib/wagmi.ts no longer ships the burner connector - the app's write path cannot be driven headlessly");
const connected = await core.connect(wagmiConfig, { connector: mock });
if (connected.accounts[0].toLowerCase() !== A.creator.toLowerCase()) {
  fail(`the app's burner connector signs as ${connected.accounts[0]}, which is not anvil #0 - restage`);
}
const exec = await import("@/lib/client/exec");
const v2Math = await import("@/lib/client/v2Math");
ok(`web/lib/client/exec.ts is live, connected as the creator ${A.creator} on chain ${connected.chainId}`);

// ─────────────────────────────────────────────────────────────────────────────────────
// §1. THE LAUNCH
// ─────────────────────────────────────────────────────────────────────────────────────
/** The creator's settings, as a real one would fill the /create form in. */
const CFG = {
  name: "Owner Journey", symbol: "OJRNY",
  metadataURI: JSON.stringify({ pitch: "the owner's own first launch", website: "" }),
  category: 1, // UTILITY - MEME caps the creator tax at 2%, and 2% is exactly the ask
  taxBps: 200, // 2%
  lpMode: 0, // LOCK
  launchTaxBps: 0, launchTaxDuration: 0,
  quote: WBNB,
  lockDuration: 90 * 86400,
  holdersBps: 5000, // 50% of the creator tax to holders
  marketingBps: 0, marketing: "",
  dividendToken: NVDAB, // the payout asset
  quoteSkimBps: 100, // 1% - REQUIRED by V2Launcher._validate whenever a payout asset is named
  burnBps: 0,
};

head("§1  LAUNCH a v2 pair token through the app's own launchV2Client");

// ── 1a. the liquidity the brief asks for, against the launcher's own minimum ─────────
const rules = await exec.v2QuoteRules("bsc-mainnet", WBNB);
console.log(`  V2Launcher.quoteConfig(WBNB): allowed=${rules.allowed} minLiquidity=${rules.minLiquidity} wei creationFee=${rules.creationFee} wei`);
const ASKED_LIQ = 50000000000000000n; // 0.05 BNB
if (rules.minLiquidity > ASKED_LIQ) {
  finding(
    "R6-B",
    `0.05 BNB (${ASKED_LIQ} wei) of opening liquidity CANNOT launch: the live V2Launcher's minimum for WBNB is ` +
      `${rules.minLiquidity} wei (${Number(rules.minLiquidity) / 1e18} WBNB). The app refuses it before the wallet opens, ` +
      `and the launcher would revert ThinLiquidity if it did not.`,
  );
  const why = await exec.launchV2Client("bsc-mainnet", { ...CFG, quoteAmount: "0.05" }).then(
    () => null,
    (e) => e.message,
  );
  if (!why) fail("the app accepted 0.05 BNB - it should have refused, and the launcher would have reverted");
  ok(`the app refuses it with the creator-readable reason: "${why}"`);
}
const LIQ_WEI = rules.minLiquidity > ASKED_LIQ ? rules.minLiquidity : ASKED_LIQ;
const LIQ = (Number(LIQ_WEI) / 1e18).toString();
console.log(`  proceeding with ${LIQ_WEI} wei of opening liquidity (the launcher's own floor)`);

// ── 1b. the shipped source, at a size it is allowed to launch at ─────────────────────
// The transaction and read-back below prove that every named tuple field, including the
// max-sell controls that once drifted, reaches the deployed launcher in the right slot.
const launched = await exec.launchV2Client("bsc-mainnet", { ...CFG, quoteAmount: LIQ });
const TOKEN = launched.token;
const PAIR = launched.pair;
ok(`launched: token ${TOKEN}  pair ${PAIR}  tx ${launched.txHash}`);
console.log(`  LaunchFees (as the CHAIN recorded it): ${JSON.stringify(launched.fees)}`);
eq(launched.fees.platformFeeBps, 10, "LaunchFees.platformFeeBps");
eq(launched.fees.baseTaxBps, CFG.taxBps, "LaunchFees.baseTaxBps");
eq(launched.fees.quoteSkimBps, CFG.quoteSkimBps, "LaunchFees.quoteSkimBps");

// THE ENCODING, PROVED BY READING IT BACK. A tuple whose members have shifted still encodes,
// still lands, and still emits `Launched` - it just carries somebody else's numbers. Every
// field the form set is read off the chain and compared.
const [fc, vault, tokPair, tokCreator, msWindow, msTokens, mbWindow, supply] = await Promise.all([
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "feeConfig" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "distributor" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "pair" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "creator" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "maxSellWindow" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "maxSellTokens" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "maxBuyWindow" }),
  pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "totalSupply" }),
]);
eq(Number(fc[0]), CFG.taxBps, "token.baseTaxBps");
eq(Number(fc[3]), 10, "token.platformFeeBps");
eq(Number(fc[5]), CFG.burnBps, "token.burnBps");
eq(Number(fc[6]), CFG.quoteSkimBps, "token.quoteSkimBps");
eq(Number(msWindow), 0, "token.maxSellWindow (the field that was missing)");
eq(msTokens, 0n, "token.maxSellTokens");
eq(Number(mbWindow), 0, "token.maxBuyWindow");
eq(tokPair.toLowerCase(), PAIR.toLowerCase(), "token.pair matches the Launched event");
eq(tokCreator.toLowerCase(), A.creator.toLowerCase(), "token.creator is the connected wallet");
console.log(`  totalSupply ${supply} wei   vault ${vault}`);
const [vCreator, vReward, vRewardAsset, vHolders, vMkt, vTaxTok] = await Promise.all(
  ["creator", "rewardToken", "rewardAsset", "holdersBps", "marketingBps", "taxTokenToHolders"].map((f) =>
    pub.readContract({ address: vault, abi: vaultAbi, functionName: f }),
  ),
);
eq(vReward.toLowerCase(), NVDAB.toLowerCase(), "vault.rewardToken is the payout asset the form named");
eq(Number(vHolders), CFG.holdersBps, "vault.holdersBps");
eq(Number(vMkt), CFG.marketingBps, "vault.marketingBps");
eq(vCreator.toLowerCase(), A.creator.toLowerCase(), "vault.creator is the creator, not the launcher");
eq(vTaxTok, false, "vault.taxTokenToHolders is off (a named foreign asset is funded in quote, never by selling the launch token)");
console.log(`  vault.rewardAsset (pinned only once holders have earned) ${vRewardAsset}`);

// ── 1e. THE GATE THE APP DOES NOT HAVE ──────────────────────────────────────────────
// `V2Launcher._validate` refuses a named payout asset with `quoteSkimBps == 0`
// (`DividendWithoutFunding`): with no skim nothing ever sends the vault quote, and a foreign
// payout asset is only ever funded out of quote. `launchV2Client` checks the mirror image of
// this rule (a skim needs a holders' share) but not this one, so the combination reaches the
// chain. It is the FIRST thing a creator using the picker would try.
{
  const why = await exec
    .launchV2Client("bsc-mainnet", { ...CFG, quoteAmount: LIQ, quoteSkimBps: 0 })
    .then(() => null, reasonOf);
  if (!why) fail("a payout asset with no skim LAUNCHED - V2Launcher._validate should have refused it");
  if (/revert|custom error|DividendWithoutFunding/i.test(why)) {
    finding(
      "R6-K",
      `a payout asset with quoteSkimBps = 0 is refused by the CHAIN, not by the app: "${why}". ` +
        `launchV2Client validates the mirror rule (a skim needs a holders' share) but not this one, so a creator who ` +
        `picks a dividend asset and leaves the skim slider at 0 - the default - pays gas for a revert whose name the ` +
        `UI never shows. The check belongs next to the SkimWithoutVault one in exec.ts.`,
    );
  } else ok(`a payout asset with no skim is refused before the chain: "${why}"`);
}

// ── 1d. WHAT "MIS-ENCODES SILENTLY" ACTUALLY BUYS YOU ────────────────────────────────
// The pre-change tuple: 19 members, no maxSellWindow/maxSellBps/dividendToken. Encoded with
// the SAME values the launch above used and sent at the SAME launcher. This is the shape a
// browser holding a stale bundle still carries, so it is worth knowing whether it lands.
{
  const short = [
    "string name", "string symbol", "string metadataURI", "address quote", "uint256 quoteAmount",
    "uint8 category", "uint8 lpMode", "uint16 taxBps", "uint16 launchTaxBps", "uint32 launchTaxDuration",
    "uint32 lockDuration", "uint32 maxBuyWindow", "uint16 maxBuyBps", "uint16 holdersBps",
    "uint16 marketingBps", "address marketing", "uint16 burnBps", "uint16 quoteSkimBps", "bytes32 salt",
  ];
  const abi = [{
    type: "function", name: "launch", stateMutability: "nonpayable",
    inputs: [{ name: "p", type: "tuple", components: short.map((s) => ({ name: s.split(" ")[1], type: s.split(" ")[0] })) }],
    outputs: [{ name: "token", type: "address" }, { name: "pair", type: "address" }],
  }];
  const p = {
    name: CFG.name, symbol: CFG.symbol, metadataURI: CFG.metadataURI, quote: WBNB, quoteAmount: LIQ_WEI,
    category: CFG.category, lpMode: CFG.lpMode, taxBps: CFG.taxBps, launchTaxBps: 0, launchTaxDuration: 0,
    lockDuration: CFG.lockDuration, maxBuyWindow: 0, maxBuyBps: 0, holdersBps: CFG.holdersBps,
    marketingBps: 0, marketing: ZERO, burnBps: 0, quoteSkimBps: CFG.quoteSkimBps,
    salt: "0x" + "11".repeat(32),
  };
  const why = await pub
    .simulateContract({ account: wallets.creator.account, address: LIVE.v2Launcher, abi, functionName: "launch", args: [p] })
    .then(() => null, reasonOf);
  if (why) ok(`the PRE-CHANGE 19-member tuple is rejected by the live launcher: ${why}`);
  else finding("R6-D", "the pre-change 19-member tuple SIMULATES CLEAN at the new launcher - a stale web ABI would launch a token with shifted settings and no error anywhere");
}

// ─────────────────────────────────────────────────────────────────────────────────────
// §2. A BUY THROUGH PANCAKESWAP'S OWN ROUTER
// ─────────────────────────────────────────────────────────────────────────────────────
head("§2  BUY through PancakeSwap's own router (not ours)");

const feeBps = BigInt(await pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "totalFeeBps" }));
console.log(`  token.totalFeeBps() = ${feeBps} bps (creator ${fc[0]} + platform ${fc[3]})`);
if (await pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "taxExempt", args: [A.buyer] })) {
  fail("the buyer is tax-exempt - this fixture cannot measure a taxed leg");
}

const BUY_IN = 100000000000000000n; // 0.1 WBNB
async function fundWbnb(who, amount) {
  await send(who, { address: WBNB, abi: wbnbAbi, functionName: "deposit", value: amount });
}
await fundWbnb("buyer", BUY_IN * 3n);
await send("buyer", { address: WBNB, abi: wbnbAbi, functionName: "approve", args: [PANCAKE_ROUTER, BUY_IN * 3n] });

const buyPath = [WBNB, TOKEN];
const gross = (await pub.readContract({ address: PANCAKE_ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [BUY_IN, buyPath] }))[1];
// THE APP'S OWN FUNCTIONS. `v2BuyReceived` and `applySlippageBps` are what `exec.ts` imports
// and what the trade panel signs against.
const buyExpected = v2Math.v2BuyReceived(gross, feeBps);
const buyMinOut = v2Math.applySlippageBps(buyExpected, exec.DEFAULT_SLIPPAGE_BPS);

const before = {
  buyer: await bal(TOKEN, A.buyer),
  vault: await bal(TOKEN, vault),
  safe: await bal(TOKEN, LIVE.safe),
  dead: await bal(TOKEN, DEAD),
};
const buyRc = await send("buyer", {
  address: PANCAKE_ROUTER, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [BUY_IN, buyMinOut, buyPath, A.buyer, DL],
});
const after = {
  buyer: await bal(TOKEN, A.buyer),
  vault: await bal(TOKEN, vault),
  safe: await bal(TOKEN, LIVE.safe),
  dead: await bal(TOKEN, DEAD),
};
const d = Object.fromEntries(Object.keys(before).map((k) => [k, after[k] - before[k]]));
const creatorCut = d.vault; // the vault IS the treasury once a split is wired
const platformCut = d.safe;

console.log(`  spent            ${BUY_IN} wei WBNB`);
console.log(`  pair paid out    ${gross} wei ${CFG.symbol} (the gross, before the token's levy)`);
console.log(`  buyer received   ${d.buyer} wei`);
console.log(`  creator cut      ${creatorCut} wei  -> the rewards vault ${vault}`);
console.log(`  platform cut     ${platformCut} wei -> the Safe ${LIVE.safe}`);
console.log(`  burned           ${d.dead} wei`);
console.log(`  gas              ${buyRc.gasUsed}`);
eq(d.buyer + creatorCut + platformCut + d.dead, gross, "every wei the pair paid is accounted for");
// THE ASSERTION THE OWNER ASKED FOR, as an exact division rather than a rounded percentage.
eq(platformCut, (gross * 10n) / 10000n, "the platform's cut is exactly 10 bps of the gross");
eq(creatorCut, (gross * BigInt(CFG.taxBps)) / 10000n, `the creator's cut is exactly ${CFG.taxBps} bps of the gross`);
if (d.buyer !== buyExpected) {
  // floor(a)+floor(b) <= floor(a+b): the app's single-floor quote can be one wei UNDER the
  // fill, never over. Reported as the measured direction, not waved away.
  const diff = d.buyer - buyExpected;
  if (diff < 0n) fail(`the app's buy quote is ABOVE the fill by ${-diff} wei - a minOut the trade cannot clear`);
  ok(`the app's buy quote is under the fill by ${diff} wei (two floors vs one - the safe direction)`);
} else ok("the app's buy quote is the fill exactly");
ok(`minOut signed at the app's ${exec.DEFAULT_SLIPPAGE_BPS} bps default = ${buyMinOut} wei, cleared by ${d.buyer - buyMinOut} wei`);

// A second buyer, so §4 has a holder who is not the creator and not the pair.
await fundWbnb("holder", BUY_IN);
await send("holder", { address: WBNB, abi: wbnbAbi, functionName: "approve", args: [PANCAKE_ROUTER, BUY_IN] });
const hGross = (await pub.readContract({ address: PANCAKE_ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [BUY_IN, buyPath] }))[1];
await send("holder", {
  address: PANCAKE_ROUTER, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [BUY_IN, v2Math.applySlippageBps(v2Math.v2BuyReceived(hGross, feeBps), exec.DEFAULT_SLIPPAGE_BPS), buyPath, A.holder, DL],
});
const holderTokens = await bal(TOKEN, A.holder);
ok(`a second holder bought ${holderTokens} wei of ${CFG.symbol}`);

// ─────────────────────────────────────────────────────────────────────────────────────
// §3. A SELL THROUGH PANCAKE'S ROUTER
// ─────────────────────────────────────────────────────────────────────────────────────
head("§3  SELL through PancakeSwap's own router, priced by the app");

const sellAmt = d.buyer / 2n;
const sellPath = [TOKEN, WBNB];
const feeBpsSell = BigInt(await pub.readContract({ address: TOKEN, abi: tokenAbi, functionName: "totalFeeBps" }));
const pairInput = v2Math.v2SellPairInput(sellAmt, feeBpsSell); // <- the app's function
const sellExpected = (await pub.readContract({ address: PANCAKE_ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [pairInput, sellPath] }))[1];
const sellMinOut = v2Math.applySlippageBps(sellExpected, exec.DEFAULT_SLIPPAGE_BPS);
// The quote a caller who nets only the CREATOR tax would sign - the R1 mistake, priced.
const naiveInput = v2Math.v2SellPairInput(sellAmt, BigInt(CFG.taxBps));
const naiveExpected = (await pub.readContract({ address: PANCAKE_ROUTER, abi: routerAbi, functionName: "getAmountsOut", args: [naiveInput, sellPath] }))[1];

await send("buyer", { address: TOKEN, abi: tokenAbi, functionName: "approve", args: [PANCAKE_ROUTER, sellAmt] });
const sBefore = { wbnb: await bal(WBNB, A.buyer), vault: await bal(TOKEN, vault), safe: await bal(TOKEN, LIVE.safe) };
const sellRc = await send("buyer", {
  address: PANCAKE_ROUTER, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [sellAmt, sellMinOut, sellPath, A.buyer, DL],
});
const sAfter = { wbnb: await bal(WBNB, A.buyer), vault: await bal(TOKEN, vault), safe: await bal(TOKEN, LIVE.safe) };
const fill = sAfter.wbnb - sBefore.wbnb;
const sellCreator = sAfter.vault - sBefore.vault;
const sellPlatform = sAfter.safe - sBefore.safe;

console.log(`  sold             ${sellAmt} wei ${CFG.symbol}`);
console.log(`  creator cut      ${sellCreator} wei (in ${CFG.symbol}, levied on the way INTO the pair)`);
console.log(`  platform cut     ${sellPlatform} wei`);
console.log(`  pair was credited${" "}${sellAmt - sellCreator - sellPlatform} wei; the app quoted it as ${pairInput} wei`);
console.log(`  app expectedOut  ${sellExpected} wei WBNB`);
console.log(`  received         ${fill} wei WBNB`);
console.log(`  naive quote (creator tax only, no platform fee) ${naiveExpected} wei`);
console.log(`  gas              ${sellRc.gasUsed}`);
eq(sellPlatform, (sellAmt * 10n) / 10000n, "the platform's cut on the SELL leg is exactly 10 bps");
eq(sellCreator, (sellAmt * BigInt(CFG.taxBps)) / 10000n, `the creator's cut on the SELL leg is exactly ${CFG.taxBps} bps`);
if (fill === sellExpected) ok("the app's sell quote IS the fill, to the wei");
else {
  const diff = fill - sellExpected;
  if (diff < 0n) fail(`the app's sell quote is ABOVE the fill by ${-diff} wei`);
  ok(`the app's sell quote is under the fill by ${diff} wei (the safe direction)`);
}
// The tolerance a real user needs, measured on both quotes.
const needBps = (q) => (q <= fill ? 0n : ((q - fill) * 10000n + q - 1n) / q); // ceil
console.log(`  slippage a user must allow: ${needBps(sellExpected)} bps against the app's quote, ` +
  `${needBps(naiveExpected)} bps against the naive one (the app's default is ${exec.DEFAULT_SLIPPAGE_BPS} bps)`);
if (needBps(sellExpected) > BigInt(exec.DEFAULT_SLIPPAGE_BPS)) {
  finding("R6-E", `a sell of this size needs ${needBps(sellExpected)} bps of slippage, more than the app's ${exec.DEFAULT_SLIPPAGE_BPS} bps default`);
} else ok(`the app's default ${exec.DEFAULT_SLIPPAGE_BPS} bps covers this sell with ${BigInt(exec.DEFAULT_SLIPPAGE_BPS) - needBps(sellExpected)} bps to spare`);
if (naiveExpected > fill && v2Math.applySlippageBps(naiveExpected, exec.DEFAULT_SLIPPAGE_BPS) > fill) {
  ok(`the naive quote's minOut (${v2Math.applySlippageBps(naiveExpected, exec.DEFAULT_SLIPPAGE_BPS)} wei) is UNREACHABLE - the app's netting is load-bearing`);
}

// Can the app's own trade panel price this token at all?
{
  const q = await exec.quoteTrade("bsc-mainnet", TOKEN, "buy", "0.01").then((r) => r, (e) => e);
  if (q instanceof Error) {
    finding("R6-F", `exec.quoteTrade() cannot price a V2Launcher token: "${String(q.message).split("\n")[0]}". ` +
      `tradeContext() resolves a venue from Launchpad.getLaunch(), and a v2-launcher token is not a pad launch - ` +
      `so the in-app trade panel has no route to it. The only way to trade it is PancakeSwap directly (which is what §2/§3 did).`);
  } else {
    finding("R6-F", `exec.quoteTrade() ANSWERED for a V2Launcher token (expectedOut ${q.expectedOut}) - it should not: ` +
      `tradeContext() found no pad launch, so it priced this against the v3 LaunchRouter venue, which this token has no pool on.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────
// §4. DIVIDENDS
// ─────────────────────────────────────────────────────────────────────────────────────
head("§4  DIVIDENDS - V3DividendRouter at slippageBps 100, paid in NVDAB");

// ── 4a. the funding route the launch was configured for ─────────────────────────────
// `quoteSkimBps` is only ever collected by `V2DividendRouter`, and that contract's launcher
// is `immutable`. If it does not point at the launcher that made this token, the skim this
// launch is configured for cannot be collected by anything, ever.
{
  const drLauncher = await pub.readContract({ address: LIVE.v2DividendRouter, abi: parseAbi(["function launcher() view returns (address)"]), functionName: "launcher" });
  console.log(`  V2DividendRouter.launcher() = ${drLauncher}`);
  if (drLauncher.toLowerCase() !== LIVE.v2Launcher.toLowerCase()) {
    const why = await pub
      .simulateContract({
        account: wallets.buyer.account, address: LIVE.v2DividendRouter,
        abi: parseAbi(["function buy(address,uint256,uint256,address,uint256) returns (uint256)"]),
        functionName: "buy", args: [TOKEN, BUY_IN, 0n, A.buyer, DL],
      })
      .then(() => null, reasonOf);
    finding(
      "R6-G",
      `THE BUY-SIDE DIVIDEND SKIM CANNOT BE COLLECTED ON THIS STACK. The deployed V2DividendRouter's immutable ` +
        `launcher is ${drLauncher} (an OLDER V2Launcher, platformFeeBps 100, admin the deployer EOA), not the live ` +
        `${LIVE.v2Launcher}. A buy routed through it reverts: ${why ?? "it did NOT revert"}. Every launch that names a ` +
        `payout asset is required by V2Launcher._validate to set quoteSkimBps != 0, and that skim is the ONLY thing ` +
        `that ever sends the vault quote - so on the live stack a payout-asset launch has no funding path at all until ` +
        `a V2DividendRouter is redeployed against ${LIVE.v2Launcher}.`,
    );
  } else ok("V2DividendRouter points at the live launcher");
}

// ── 4b. the creator wires the converter, at the slippage the brief names ────────────
await send("creator", { address: vault, abi: vaultAbi, functionName: "setSwapper", args: [LIVE.v3DividendRouter, 100] });
eq((await pub.readContract({ address: vault, abi: vaultAbi, functionName: "swapper" })).toLowerCase(), LIVE.v3DividendRouter.toLowerCase(), "vault.swapper");
eq(Number(await pub.readContract({ address: vault, abi: vaultAbi, functionName: "rewardSlippageBps" })), 100, "vault.rewardSlippageBps");
console.log(`  V3DividendRouter hop = ${await pub.readContract({ address: LIVE.v3DividendRouter, abi: parseAbi(["function hop() view returns (address)"]), functionName: "hop" })} (USDT)`);
const shares = await pub.readContract({ address: vault, abi: vaultAbi, functionName: "totalShares" });
console.log(`  vault.totalShares ${shares} wei (the pair, the locker and the fee recipient are excluded)`);

// ── 4c. fund the holders' bucket in quote, which is what the skim would have done ───
// `fundHolders` is permissionless by design (the router calls it inside a buy). Funding it
// directly is the same call with the same effect, and it is the only way to exercise the
// conversion while R6-G stands.
const FUND = 20000000000000000n; // 0.02 WBNB

// THE ROUTE, INSTALLED BEFORE THE MONEY MOVES - which is also how this runs in production.
// `refreshRoute` is permissionless precisely so a keeper (script/keep-v3-route.mjs) keeps the
// pair measured, and `swap` then uses the cached winner instead of re-deriving it inside
// somebody's dividend. Measured first through the view that runs the same `_scan`.
const v3rAbi = parseAbi([
  "function previewRoute(address,address,uint256) returns (address,address,uint24,uint24,uint256)",
  "function refreshRoute(address,address,uint256) returns (uint256)",
  "function routeIsFresh(address,address,uint256) view returns (bool)",
  "function previewBound(address,address,uint256,uint16) view returns (uint256,uint256)",
  "function scanFloor() view returns (uint256)",
]);
const preview = await resilient("previewRoute(WBNB->NVDAB)", () =>
  pub.simulateContract({ account: wallets.creator.account, address: LIVE.v3DividendRouter, abi: v3rAbi, functionName: "previewRoute", args: [WBNB, NVDAB, FUND] }),
).then((r) => r.result, (e) => { finding("R6-H2", `previewRoute(WBNB->NVDAB) failed: ${reasonOf(e)}`); return null; });
if (preview) {
  console.log(`  route scan: poolA ${preview[0]} (fee ${preview[2]}) -> poolB ${preview[1]} (fee ${preview[3]}), quoted ${preview[4]} wei NVDAB for ${FUND} wei WBNB`);
  const refreshRc = await send("creator", { address: LIVE.v3DividendRouter, abi: v3rAbi, functionName: "refreshRoute", args: [WBNB, NVDAB, FUND], gas: 40000000n });
  ok(`refreshRoute installed the route on chain, gas ${refreshRc.gasUsed} (scanFloor() publishes ${await pub.readContract({ address: LIVE.v3DividendRouter, abi: v3rAbi, functionName: "scanFloor" })})`);
  const bound = await pub.readContract({ address: LIVE.v3DividendRouter, abi: v3rAbi, functionName: "previewBound", args: [WBNB, NVDAB, FUND, 100] });
  console.log(`  at slippageBps 100 the router would require: expected ${bound[0]} wei, minOut ${bound[1]} wei`);
}

await fundWbnb("buyer", FUND);
await send("buyer", { address: WBNB, abi: wbnbAbi, functionName: "approve", args: [vault, FUND] });
const nvBefore = await bal(NVDAB, vault);
const fundRc = await send("buyer", { address: vault, abi: vaultAbi, functionName: "fundHolders", args: [FUND], gas: 30000000n });
const nvAfter = await bal(NVDAB, vault);
const swapLogs = parseEventLogs({
  abi: parseAbi([
    "event RewardAccrued(address indexed assetIn, uint256 amountIn, uint256 received, bool swapped)",
    "event RewardSwapFailed(address indexed assetIn, uint256 amount, address rewardToken)",
  ]),
  logs: fundRc.logs,
});
console.log(`  funded ${FUND} wei WBNB -> vault; gas ${fundRc.gasUsed}`);
console.log(`  vault NVDAB balance ${nvBefore} -> ${nvAfter} wei (+${nvAfter - nvBefore})`);
for (const l of swapLogs) console.log(`  ${l.eventName} ${JSON.stringify(l.args, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
if (nvAfter > nvBefore) {
  ok(`the vault converted WBNB -> USDT -> NVDAB through V3DividendRouter and received ${nvAfter - nvBefore} wei of NVDAB`);
} else {
  finding("R6-H", `the WBNB -> NVDAB conversion did NOT happen; the vault fell back to paying the round in quote (${swapLogs.map((l) => l.eventName).join(",") || "no event"})`);
}

// ── 4d. distribute, then a HOLDER CLAIMS ───────────────────────────────────────────
await send("creator", { address: vault, abi: vaultAbi, functionName: "distribute", args: [], gas: 30000000n });
const [owedQuote, owedReward] = await Promise.all([
  pub.readContract({ address: vault, abi: vaultAbi, functionName: "withdrawableOf", args: [A.holder] }),
  pub.readContract({ address: vault, abi: vaultAbi, functionName: "rewardWithdrawableOf", args: [A.holder] }),
]);
console.log(`  holder ${A.holder} is owed: ${owedQuote} wei quote, ${owedReward} wei NVDAB`);
const claimBefore = { nv: await bal(NVDAB, A.holder), wb: await bal(WBNB, A.holder) };
if (owedReward > 0n) {
  await send("holder", { address: vault, abi: vaultAbi, functionName: "claimReward", args: [], gas: 5000000n });
}
if (owedQuote > 0n) {
  await send("holder", { address: vault, abi: vaultAbi, functionName: "claim", args: [], gas: 5000000n });
}
const claimAfter = { nv: await bal(NVDAB, A.holder), wb: await bal(WBNB, A.holder) };
console.log(`  holder received  ${claimAfter.nv - claimBefore.nv} wei NVDAB, ${claimAfter.wb - claimBefore.wb} wei WBNB`);
if (claimAfter.nv - claimBefore.nv > 0n) ok(`a real holder claimed a real dividend in NVIDIA: ${claimAfter.nv - claimBefore.nv} wei`);
else if (claimAfter.wb - claimBefore.wb > 0n) finding("R6-I", `the holder was paid in QUOTE (${claimAfter.wb - claimBefore.wb} wei WBNB), not in the payout asset the launch named`);
else finding("R6-I", "the holder claimed NOTHING - the dividend path did not pay");

// ─────────────────────────────────────────────────────────────────────────────────────
// §5. A CURVE LAUNCH, AND THE PAD'S 10 BPS
// ─────────────────────────────────────────────────────────────────────────────────────
head("§5  CURVE launch + a buy along it");

const curve = await exec.launchClient("bsc-mainnet", {
  name: "Owner Curve", symbol: "OCURV", metadataURI: JSON.stringify({ pitch: "curve" }),
  mode: 1, category: 1, taxBps: 200, lpMode: 0, launchTaxBps: 0, launchTaxDuration: 0,
  quote: WBNB, lockDuration: 90 * 86400, holdersBps: 0, marketingBps: 0, marketing: "",
});
ok(`curve token ${curve.token} launched (tx ${curve.txHash})`);
const CURVE_IN = "0.05";
const CURVE_IN_WEI = 50000000000000000n;
const cBefore = { safe: await bal(WBNB, LIVE.safe), pad: await bal(WBNB, LIVE.launchpad), buyer: await bal(curve.token, A.creator) };
const trade = await exec.tradeClient("bsc-mainnet", curve.token, "buy", CURVE_IN);
const cAfter = { safe: await bal(WBNB, LIVE.safe), pad: await bal(WBNB, LIVE.launchpad), buyer: await bal(curve.token, A.creator) };
console.log(`  bought with      ${CURVE_IN_WEI} wei WBNB through the app's own tradeClient (tx ${trade.txHash})`);
console.log(`  app expectedOut  ${trade.expectedOut} wei   minOut ${trade.minOut} wei`);
console.log(`  tokens received  ${cAfter.buyer - cBefore.buyer} wei`);
console.log(`  pad fee to Safe  ${cAfter.safe - cBefore.safe} wei WBNB`);
console.log(`  curve reserve +  ${cAfter.pad - cBefore.pad} wei WBNB`);
eq(cAfter.safe - cBefore.safe, (CURVE_IN_WEI * 10n) / 10000n, "the curve trade fee is exactly 10 bps of the quote in");
ok(`the fill (${cAfter.buyer - cBefore.buyer} wei) clears the app's own minOut (${trade.minOut} wei) by ${cAfter.buyer - cBefore.buyer - trade.minOut} wei`);
// STATED, BECAUSE THE MARGIN LOOKS TOO GOOD OTHERWISE. The app's burner connector signs as
// the CREATOR, and with no fee split the creator is the curve's own tax sink - so the 2%
// creator tax leaves and comes straight back, and the wallet delta is the GROSS. That is why
// the fill sits ABOVE `expectedOut` (which correctly nets the tax) rather than on it. The
// platform's 10 bps is measured on the Safe and is unaffected by who the buyer is, which is
// what makes it the number this section asserts.
console.log(`  (the buyer here IS the creator - the app's burner account - so the 2% creator tax returns to them;`);
console.log(`   the 10 bps above is measured on the Safe, which is neither party)`);
console.log("  NOT GRADUATED, and not faked: this pad graduates at 8 BNB of real buying. Funding that on a fork");
console.log("  would prove the graduator's arithmetic against liquidity nobody paid for, so it is left undone.");

// ─────────────────────────────────────────────────────────────────────────────────────
// §6. THE LOCKER
// ─────────────────────────────────────────────────────────────────────────────────────
head("§6  THE LOCKER - who gets the LP back, and who can move the date");

// ── 6a. the v2 locker the launch above actually paid into ───────────────────────────
const li = await pub.readContract({ address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "lockInfo", args: [TOKEN] });
const [lkPair, lkBeneficiary, lkAmount, lkUnlock, lkExists, lkWithdrawn, lkUnlockable, lkSecured] = li;
console.log(`  ${LIVE.v2Locker}: pair ${lkPair} amount ${lkAmount} wei unlock ${lkUnlock} secured=${lkSecured}`);
eq(lkExists, true, "the LP really is locked");
eq(lkBeneficiary.toLowerCase(), A.creator.toLowerCase(), "the beneficiary is the creator");
eq(lkSecured, true, "the locker demonstrably holds the LP it promised");
const lockerOwner = await pub.readContract({ address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "owner" });
eq(lockerOwner, LIVE.safe, "the v2 locker's owner is the Safe");

await reverts("unlock before the timer", () =>
  pub.simulateContract({ account: wallets.creator.account, address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "unlock", args: [TOKEN] }));
await reverts("the SAFE (owner) trying to move the beneficiary", () =>
  pub.simulateContract({ account: LIVE.safe, address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "setBeneficiary", args: [TOKEN, LIVE.safe] }));
await reverts("the owner trying to pull the date IN", () =>
  pub.simulateContract({ account: LIVE.safe, address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "extend", args: [TOKEN, lkUnlock - 1n] }));
await rpc("anvil_impersonateAccount", [LIVE.safe]);
await rpc("anvil_setBalance", [LIVE.safe, "0xde0b6b3a7640000"]);
const extendHash = await pub.request({
  method: "eth_sendTransaction",
  params: [{ from: LIVE.safe, to: LIVE.v2Locker, data: viem.encodeFunctionData({ abi: v2LockerAbi, functionName: "extend", args: [TOKEN, lkUnlock + 86400n] }) }],
});
await pub.waitForTransactionReceipt({ hash: extendHash });
const li2 = await pub.readContract({ address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "lockInfo", args: [TOKEN] });
eq(li2[3], lkUnlock + 86400n, "the owner CAN push the date further out (the one power it keeps)");
await rpc("anvil_stopImpersonatingAccount", [LIVE.safe]);

// past the timer, and see who gets paid
await rpc("evm_setNextBlockTimestamp", ["0x" + (li2[3] + 1n).toString(16)]);
await rpc("evm_mine", []);
const pairBefore = { creator: await bal(lkPair, A.creator), safe: await bal(lkPair, LIVE.safe), locker: await bal(lkPair, LIVE.v2Locker) };
await send("creator", { address: LIVE.v2Locker, abi: v2LockerAbi, functionName: "unlock", args: [TOKEN] });
const pairAfter = { creator: await bal(lkPair, A.creator), safe: await bal(lkPair, LIVE.safe), locker: await bal(lkPair, LIVE.v2Locker) };
console.log(`  LP released: creator +${pairAfter.creator - pairBefore.creator} wei, Safe +${pairAfter.safe - pairBefore.safe} wei`);
eq(pairAfter.creator - pairBefore.creator, lkAmount, "unlock paid the BENEFICIARY the whole position");
eq(pairAfter.safe - pairBefore.safe, 0n, "the platform received nothing");

// ── 6b. the pad's own locker, the contract that changed today ───────────────────────
const [tlOwner, tlPending] = await Promise.all([
  pub.readContract({ address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "owner" }),
  pub.readContract({ address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "pendingOwner" }),
]);
console.log(`  TimelockLocker owner ${tlOwner}  pendingOwner ${tlPending}`);
if (tlOwner.toLowerCase() !== LIVE.safe.toLowerCase()) {
  finding(
    "R6-J",
    `TimelockLocker (${LIVE.timelockLocker}) is still owned by ${tlOwner}, not the Safe - the 2-step handover is ` +
      `STARTED (pendingOwner = ${tlPending}) but never accepted. Launchpad.admin and V2Launcher.admin are the Safe; ` +
      `this one contract's owner is a hot deployer key, and \`extendLock\` is its power. The Safe must call ` +
      `acceptOwnership() before any v3 LOCK-mode launch.`,
  );
}
// The three properties, on the DEPLOYED bytecode, using a v3 LOCK launch to register a
// position the pad's own locker holds.
//
// WARMED FIRST, and the reason is the harness rather than the app: a V3LP launch deploys a
// Uniswap v3 pool, and on a COLD fork that single transaction pulls the factory's code and
// storage over the network while the RPC connection is held open. The app's own wagmi
// transport gives a request 10s, so a cold run times out INSIDE `launchClient` even though
// the transaction lands. Two reads put the venue in anvil's cache first.
const uniAbi = parseAbi([
  "function getPool(address,address,uint24) view returns (address)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
]);
const UNI_V3_FACTORY = "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7";
await resilient("warm the Uniswap v3 factory", () =>
  pub.readContract({ address: UNI_V3_FACTORY, abi: uniAbi, functionName: "feeAmountTickSpacing", args: [3000] }));
await resilient("warm an existing v3 pool", () =>
  pub.readContract({ address: UNI_V3_FACTORY, abi: uniAbi, functionName: "getPool", args: [WBNB, USDT, 3000] }));

const launchedEvent = viem.parseAbiItem(
  "event Launched(address indexed token, address indexed creator, uint8 mode, address pool, string name, string symbol, string metadataURI, uint256 totalSupply, uint64 timestamp)",
);
const preLaunchBlock = await pub.getBlockNumber();
const v3 = await exec
  .launchClient("bsc-mainnet", {
    name: "Owner V3", symbol: "OV3", metadataURI: JSON.stringify({ pitch: "v3 lock" }),
    mode: 0, category: 1, taxBps: 200, lpMode: 0, launchTaxBps: 0, launchTaxDuration: 0,
    quote: WBNB, lockDuration: 90 * 86400, holdersBps: 0, marketingBps: 0, marketing: "",
  })
  .catch(async (e) => {
    // A TRANSPORT timeout is not a failed launch, and treating it as one would be a false
    // negative in a harness whose whole job is to tell the two apart. Ask the chain.
    if (!/took too long|timed out|timeout/i.test(String(e.message))) throw e;
    console.log(`  ..    launchClient's transport gave up (${reasonOf(e)}); asking the chain whether the launch landed`);
    await sleep(20000);
    const logs = await resilient("Launched logs", () =>
      pub.getLogs({ address: LIVE.launchpad, event: launchedEvent, args: { creator: A.creator }, fromBlock: preLaunchBlock }));
    const hit = logs.at(-1);
    if (!hit) throw e;
    finding("R6-L", `launchClient threw on a launch that SUCCEEDED (${hit.args.token}): the wallet transport's 10s ceiling ` +
      `is shorter than a V3LP launch takes on a cold node. In a browser the creator sees an error and a token they own.`);
    return { token: hit.args.token, txHash: hit.transactionHash, logoStripped: false };
  });
const pos = await pub.readContract({ address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "lockInfo", args: [v3.token] });
console.log(`  v3 launch ${v3.token}: pool ${pos[0]} beneficiary ${pos[1]} unlock ${pos[2]} exists=${pos[3]}`);
eq(pos[3], true, "the pad registered a locked v3 position");
eq(pos[1].toLowerCase(), A.creator.toLowerCase(), "its beneficiary is the creator");
await reverts("the owner trying to redirect the payout via the deprecated unlock(token,to)", () =>
  pub.simulateContract({ account: tlOwner, address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "unlock", args: [v3.token, tlOwner] }));
await reverts("the owner trying to repoint the beneficiary", () =>
  pub.simulateContract({ account: tlOwner, address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "transferBeneficiary", args: [v3.token, tlOwner] }));
await reverts("the owner trying to pull the v3 date IN", () =>
  pub.simulateContract({ account: tlOwner, address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "extendLock", args: [v3.token, pos[2] - 1n] }));
await rpc("evm_setNextBlockTimestamp", ["0x" + (pos[2] + 1n).toString(16)]);
await rpc("evm_mine", []);
const v3Before = { tok: await bal(v3.token, A.creator), wb: await bal(WBNB, A.creator), safeTok: await bal(v3.token, LIVE.safe) };
await send("creator", { address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "unlock", args: [v3.token] });
const v3After = { tok: await bal(v3.token, A.creator), wb: await bal(WBNB, A.creator), safeTok: await bal(v3.token, LIVE.safe) };
console.log(`  released to the creator: ${v3After.tok - v3Before.tok} wei OV3 + ${v3After.wb - v3Before.wb} wei WBNB`);
if (v3After.tok - v3Before.tok <= 0n) fail("unlock() released nothing to the beneficiary");
ok(`unlock() paid the BENEFICIARY, and only them (+${v3After.tok - v3Before.tok} wei OV3)`);
// WORTH SAYING OUT LOUD, because it is a number nobody has seen before today: the release is
// a POOL -> beneficiary transfer, and `LaunchToken._update` levies any leg with the pool on
// one end. So a v3 LOCK position comes back NET of the token's own 10 bps platform fee. The
// creator tax on the same leg goes to the tax sink, which on a launch with no fee split is
// the creator, so it returns to them.
const platTook = v3After.safeTok - v3Before.safeTok;
const principal = v3After.tok - v3Before.tok + platTook; // the creator tax returns to the creator
console.log(`  the position held ${principal} wei OV3; the platform's per-leg fee was levied on the release itself`);
eq(platTook, (principal * 10n) / 10000n, "the platform took exactly 10 bps of the released principal");
const posAfter = await pub.readContract({ address: LIVE.timelockLocker, abi: padLockerAbi, functionName: "lockInfo", args: [v3.token] });
eq(posAfter[4], true, "the position is marked withdrawn - it cannot be released twice");

// ─────────────────────────────────────────────────────────────────────────────────────
head(`RESULT  ${passed} assertions passed, ${findings.length} finding(s)`);
for (const f of findings) console.log(`  ${f}`);
console.log("");
