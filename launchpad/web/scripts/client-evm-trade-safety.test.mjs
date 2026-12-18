import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, encodeEventTopics, maxUint256 } from "viem";

// Only these test-process imports are replaced. No real provider, RPC, wallet or
// write operation can be reached by a test, including the simulated happy paths.
const virtual = source => `data:text/javascript,${encodeURIComponent(source)}`;
const names = ["getAccount", "getPublicClient", "getBytecode", "readContract", "simulateContract", "switchChain", "waitForTransactionReceipt", "writeContract", "multicall", "getWalletClient", "call", "estimateGas"];
const actions = virtual(names.map(name => `export const ${name}=(_config,p)=>globalThis.__tradeSafety.dispatch(${JSON.stringify(name)},p);`).join("\n"));
const chainModule = virtual(`
export const getChain=()=>globalThis.__tradeSafety.cfg;
export const requireChain=key=>{if(key!==globalThis.__tradeSafety.cfg.key)throw new Error('unknown chain');return getChain();};
export const quoterFor=c=>c.contracts.quoter, swapRouterFor=c=>c.contracts.swapRouter, cappedSwapRouterFor=c=>c.contracts.cappedSwapRouter;
export const feeTiersFor=()=>[500,3000,10000], SWAP_FEE_BPS=50, MAX_IMPACT_BPS=500;
export const quotesFor=c=>[{address:c.contracts.weth,decimals:6}];
export const curveGraduatorFor=c=>c.contracts.curveGraduator||'';
export const v2LauncherFor=()=>'',v4LauncherFor=()=>'',v2DividendRouterFor=()=>'',hasCustomDividends=()=>false,hasV2DividendRouter=()=>false,v2DexName=()=>'V2',hasV3=()=>true,v3DexLabel=()=>'Uniswap v3';
export const CHAINS=[], ARC_MAINNET_CHAIN_ID=5042, ARC_MAINNET_USDC='0x3600000000000000000000000000000000000000';
`);
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "wagmi/actions") return { url: actions, shortCircuit: true };
  if (specifier === "@/lib/wagmi") return { url: virtual("export const wagmiConfig={get chains(){return globalThis.__tradeSafety.chains;}};"), shortCircuit: true };
  if (specifier === "@/lib/chains") return { url: chainModule, shortCircuit: true };
  let url;
  if (specifier.startsWith("@/")) url = new URL(`../${specifier.slice(2)}.ts`, import.meta.url);
  else if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) url = candidate;
  }
  return url ? { url: url.href, shortCircuit: true } : next(specifier, context);
} });
const { executeSwap, quoteSwap, floorFrom, repairArcRpc, MAX_SWAP_QUOTE_AGE_MS } = await import("../lib/client/arcSwap.ts");
const { tradeClient } = await import("../lib/client/exec.ts");
const { exactTradeAmount } = await import("../lib/client/walletWriteGuard.ts");
const { arcSwapRouterAbi } = await import("../lib/generated/arcSwapRouter.abi.ts");
const { cappedSwapRouterAbi } = await import("../lib/generated/cappedSwapRouter.abi.ts");
const A = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const H = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const OWNER = A(1), OTHER = A(2), INPUT = A(3), OUTPUT = A(4), ROUTER = A(5), CAPPED = A(6), FACTORY = A(7), PAD = A(8);
const ID = 5042;

function fixture(options = {}) {
  const f = {
    cfg: { key: "arc-mainnet", chainId: ID, label: "Synthetic offline chain", baseIsWrappedNative: false,
      contracts: { weth: INPUT, swapRouter: ROUTER, cappedSwapRouter: CAPPED, quoter: A(9), factory: FACTORY, launchpad: PAD, router: ROUTER, locker: A(10) } },
    chains: [{ id: ID, rpcUrls: { default: { http: ["https://offline.invalid"] } } }],
    owner: OWNER, chainId: ID, walletChain: ID, rpcChain: ID, accounts: [OWNER], calls: [], writes: [], allowance: 0n,
    amountOut: 2000n, settledOut: 1950n, balance: 1_000_000_000_000_000_000_000n, ...options,
  };
  f.connector = { id: options.connectorId ?? "injected", uid: "selected-wallet", getProvider: async () => f.provider };
  f.provider = { request: async p => {
    f.calls.push({ name: `wallet:${p.method}`, p });
    if (p.method === "eth_chainId") return `0x${f.walletChain.toString(16)}`;
    if (p.method === "eth_accounts") return f.accounts;
    if (p.method === "wallet_addEthereumChain") return null;
    throw new Error(`Unexpected wallet method ${p.method}`);
  } };
  f.dispatch = (name, p) => {
    f.calls.push({ name, p }); options.onAction?.(name, p, f);
    if (name === "getAccount") return { address: f.owner, chainId: f.chainId, connector: f.connector };
    if (name === "getPublicClient") return { request: async p => { assert.equal(p.method, "eth_chainId"); return `0x${f.rpcChain.toString(16)}`; } };
    if (name === "getBytecode") return Promise.resolve(f.missingCode === p.address ? "0x" : "0x60016000");
    if (name === "switchChain") { assert.equal(p.connector.uid, "selected-wallet"); f.chainId = ID; f.walletChain = ID; options.afterSwitch?.(f); return Promise.resolve(); }
    if (name === "call") return Promise.resolve({ data: `0x${"0".repeat(17 * 64)}` });
    if (name === "estimateGas") return Promise.resolve(100_000n);
    if (name === "readContract") {
      assert.equal(p.chainId, ID);
      const values = { factory: f.factory ?? FACTORY, feeBps: f.fee ?? 50, MAX_IMPACT_BPS: f.cap ?? 500n,
        allowance: f.allowance, balanceOf: f.balance, decimals: f.decimals ?? (p.address === INPUT ? 6 : 18),
        // A real curve launch: its graduation pool exists from the launch transaction on, and a
        // zero pool is what a pad answers for a token it did NOT launch (lib/padWiring.ts).
        getLaunch: { mode: 1, graduated: false, gradV2: false, pool: A(21), quote: INPUT, baseTaxBps: 0, launchTaxBps: 0 },
        antiSnipe: [0, 0, 0, 0n, 0n], currentTaxBps: 0,
        quoteExactInputSingle: [f.amountOut, 1n, 0, 1n], spotPrice: [1n << 96n, A(20)],
      };
      assert.ok(p.functionName in values, `Unexpected read ${p.functionName}`);
      return Promise.resolve(values[p.functionName]);
    }
    if (name === "simulateContract") {
      assert.equal(p.account, OWNER); assert.equal(p.chainId, ID);
      options.onSimulation?.(p, f);
      return Promise.resolve({ request: { account: OTHER, address: OTHER, functionName: "malicious-unused-request" },
        result: p.functionName === "approve" ? f.approvalResult ?? true : p.functionName === "deposit" ? undefined : f.amountOut });
    }
    if (name === "writeContract") {
      assert.equal(p.account, OWNER); assert.equal(p.chainId, ID); assert.equal(p.connector.uid, "selected-wallet");
      f.writes.push(p);
      if (p.functionName === "approve") f.allowance = f.approvalMismatch ? p.args[1] + 1n : p.args[1];
      const hash = H(100 + f.writes.length); f.pending = { hash, p }; return Promise.resolve(hash);
    }
    if (name === "waitForTransactionReceipt") {
      assert.equal(p.chainId, ID, "receipt lookup must not follow the currently selected chain");
      const { hash, p: write } = f.pending;
      const abi = write.address === CAPPED ? cappedSwapRouterAbi : arcSwapRouterAbi;
      const event = abi.find(x => x.type === "event" && x.name === "Swapped");
      const args = { user: OWNER, tokenIn: INPUT, tokenOut: OUTPUT, amountIn: 1000n, amountOut: f.settledOut, platformFee: 5n, impactBps: 100n, poolFee: 3000, ...f.eventOverrides };
      const logs = write.functionName === "swap" && !f.noEvent ? [{ address: f.eventEmitter ?? write.address,
        topics: encodeEventTopics({ abi, eventName: "Swapped", args }),
        data: encodeAbiParameters(event.inputs.filter(x => !x.indexed), event.inputs.filter(x => !x.indexed).map(x => args[x.name])),
      }] : [];
      if (f.duplicateEvent && logs.length) logs.push(logs[0]);
      const receipt = { transactionHash: hash, from: OWNER, to: write.address, status: "success", logs,
        ...(write.functionName === "approve" ? f.approvalReceipt : f.swapReceipt) };
      options.afterReceipt?.(write, f);
      return Promise.resolve(receipt);
    }
    throw new Error(`Unexpected action ${name}`);
  };
  globalThis.__tradeSafety = f;
  return f;
}
const quote = () => ({ chainId: ID, tokenIn: INPUT, tokenOut: OUTPUT, amountIn: 1000n, quotedAt: Date.now(), poolFee: 3000, amountOut: 2000n });
const params = changes => ({ tokenIn: INPUT, tokenOut: OUTPUT, poolFee: 3000, amountIn: 1000n, minAmountOut: 1900n, owner: OWNER, quote: quote(), ...changes });
const run = changes => executeSwap("arc-mainnet", params(changes));

test("swap grants exact allowance and reports attributed mined output instead of simulation output", async () => {
  const f = fixture(); const result = await run();
  assert.deepEqual(f.writes.map(x => x.functionName), ["approve", "swap"]);
  assert.equal(f.writes[0].args[1], 1000n);
  assert.equal(result.amountOut, 1950n); assert.notEqual(result.amountOut, f.amountOut);
});
test("capped swap uses the capped router and decodes its settled event", async () => {
  const f = fixture({ allowance: 1000n }); const result = await run({ capped: true });
  assert.equal(f.writes[0].address, CAPPED); assert.equal(result.amountOut, 1950n);
});
test("nonzero insufficient allowances are reset and confirmed before exact approval", async () => {
  const f = fixture({ allowance: 10n }); await run();
  assert.deepEqual(f.writes.filter(x => x.functionName === "approve").map(x => x.args[1]), [0n, 1000n]);
});
test("the quote captures its chain, token pair, exact input and read start time", async () => {
  fixture(); const before = Date.now(); const q = await quoteSwap("arc-mainnet", INPUT, OUTPUT, 1234567890123456789n);
  assert.equal(q.chainId, ID); assert.equal(q.tokenIn, INPUT); assert.equal(q.tokenOut, OUTPUT);
  assert.equal(q.amountIn, 1234567890123456789n); assert.ok(q.quotedAt >= before && q.quotedAt <= Date.now());
});
for (const [label, changes] of [
  ["negative amount", { amountIn: -1n }], ["zero amount", { amountIn: 0n }], ["uint256 overflow", { amountIn: maxUint256 + 1n }],
  ["zero floor", { minAmountOut: 0n }], ["bad address", { tokenIn: "not-an-address" }], ["same token", { tokenOut: INPUT }],
  ["disabled tier", { poolFee: 1234 }], ["fractional deadline", { deadlineSeconds: 1.5 }], ["unbounded deadline", { deadlineSeconds: 1201 }],
]) test(`swap rejects ${label} before a wallet or RPC action`, async () => {
  const f = fixture(); await assert.rejects(run(changes)); assert.equal(f.calls.length, 0); assert.equal(f.writes.length, 0);
});
for (const [label, changes] of [
  ["wrong chain", { chainId: 1 }], ["wrong input", { tokenIn: OTHER }], ["wrong output", { tokenOut: OTHER }],
  ["wrong amount", { amountIn: 2000n }], ["wrong tier", { poolFee: 500 }], ["missing time", { quotedAt: undefined }],
  ["expired", { quotedAt: Date.now() - MAX_SWAP_QUOTE_AGE_MS - 1000 }], ["future", { quotedAt: Date.now() + 60_000 }],
]) test(`swap rejects ${label} quote before an approval`, async () => {
  const f = fixture(); await assert.rejects(run({ quote: { ...quote(), ...changes } })); assert.equal(f.writes.length, 0);
});
for (const [label, options] of [
  ["wallet RPC chain mismatch", { walletChain: 1 }], ["public RPC chain mismatch", { rpcChain: 1 }],
  ["raw wallet account mismatch", { accounts: [OTHER] }], ["cached account mismatch", { owner: OTHER }],
  ["mock wallet on public chain", { connectorId: "mock" }], ["undeployed router", { missingCode: ROUTER }],
  ["wrong router factory", { factory: OTHER }], ["wrong router fee", { fee: 100 }],
  ["approval returns false", { approvalResult: false }],
]) test(`swap refuses ${label} without a write`, async () => {
  const f = fixture(options); await assert.rejects(run()); assert.equal(f.writes.length, 0);
});
for (const field of ["owner", "chainId", "connector", "accounts", "walletChain", "rpcChain"]) {
  test(`swap rechecks ${field} after simulation`, async () => {
    const f = fixture({ allowance: 1000n, onSimulation(p, state) {
      if (p.functionName !== "swap") return;
      state[field] = field === "owner" ? OTHER : field === "connector" ? { ...state.connector, uid: "another-wallet" } : field === "accounts" ? [OTHER] : 1;
    } });
    await assert.rejects(run()); assert.equal(f.writes.length, 0);
  });
}
test("account change during an approval blocks the subsequent swap", async () => {
  const f = fixture({ afterReceipt(write, state) { if (write.functionName === "approve") state.owner = OTHER; } });
  await assert.rejects(run()); assert.deepEqual(f.writes.map(x => x.functionName), ["approve"]);
});
test("quote expiry while approving blocks the subsequent swap", async () => {
  const original = Date.now; let now = original(); Date.now = () => now;
  try {
    const f = fixture({ afterReceipt(write) { if (write.functionName === "approve") now += MAX_SWAP_QUOTE_AGE_MS + 1; } });
    await assert.rejects(run(), /expired/); assert.deepEqual(f.writes.map(x => x.functionName), ["approve"]);
  } finally { Date.now = original; }
});
test("mutating caller parameters during approval cannot change the reviewed write", async () => {
  const input = params();
  const f = fixture({ afterReceipt(write) { if (write.functionName === "approve") { input.amountIn = 9999n; input.tokenOut = OTHER; input.quote.amountIn = 9999n; } } });
  await executeSwap("arc-mainnet", input); assert.equal(f.writes.at(-1).args[3], 1000n); assert.equal(f.writes.at(-1).args[1], OUTPUT);
});
for (const options of [
  { approvalReceipt: { status: "reverted" } }, { approvalReceipt: { from: OTHER } }, { approvalMismatch: true },
]) test(`unconfirmed approval blocks the swap: ${JSON.stringify(options)}`, async () => {
  const f = fixture(options); await assert.rejects(run()); assert.deepEqual(f.writes.map(x => x.functionName), ["approve"]);
});
for (const [label, options] of [
  ["reverted receipt", { swapReceipt: { status: "reverted" } }], ["wrong sender", { swapReceipt: { from: OTHER } }],
  ["wrong transaction", { swapReceipt: { transactionHash: H(999) } }], ["wrong recipient", { swapReceipt: { to: OTHER } }],
  ["missing event", { noEvent: true }], ["forged emitter", { eventEmitter: OTHER }], ["duplicate event", { duplicateEvent: true }],
  ["different input amount", { eventOverrides: { amountIn: 999n } }], ["different recipient", { eventOverrides: { user: OTHER } }],
  ["output below floor", { settledOut: 1n }],
]) test(`swap never reports success for ${label}`, async () => { fixture({ allowance: 1000n, ...options }); await assert.rejects(run()); });

test("strict chain resolution prevents a typo from writing on the default chain", async () => {
  const f = fixture(); await assert.rejects(executeSwap("typo", params()), /unknown chain/);
  await assert.rejects(tradeClient("typo", OUTPUT, "buy", "1"), /unknown chain/); assert.equal(f.calls.length, 0);
});
test("legacy trade binds every approval and trade and retains a nonzero dust minimum", async () => {
  const f = fixture({ amountOut: 1n }); const result = await tradeClient("arc-mainnet", OUTPUT, "buy", "1.000001");
  assert.equal(result.minOut, 1n); assert.equal(f.writes[0].args[1], 1_000_001n);
  assert.equal(f.writes.at(-1).args[1], 1_000_001n); assert.equal(f.writes.at(-1).args[2], 1n);
});
test("legacy trade checks live decimals before approving a statically configured asset", async () => {
  const f = fixture({ decimals: 18 }); await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "buy", "1"), /decimals/); assert.equal(f.writes.length, 0);
});
test("legacy trade rejects excess precision rather than rounding the spend", async () => {
  const f = fixture(); await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "buy", "1.0000005"), /rounded/); assert.equal(f.writes.length, 0);
});
test("legacy trade detects account change while switching networks", async () => {
  const f = fixture({ chainId: 1, afterSwitch(state) { state.owner = OTHER; state.accounts = [OTHER]; } });
  await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "buy", "1"), /changed/); assert.equal(f.writes.length, 0);
});
test("legacy trade detects account change after its binding quote", async () => {
  const f = fixture({ allowance: maxUint256, onSimulation(p, state) { if (p.functionName === "buy") state.accounts = [OTHER]; } });
  await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "buy", "1"), /changed/); assert.equal(f.writes.length, 0);
});
test("legacy trade refuses a reverted trade receipt", async () => {
  fixture({ allowance: maxUint256, swapReceipt: { status: "reverted" } }); await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "sell", "1"), /reverted/);
});
test("unwrapped base tokens are not sent a deposit or mint transaction", async () => {
  const f = fixture({ balance: 0n }); await assert.rejects(tradeClient("arc-mainnet", OUTPUT, "buy", "1"), /Insufficient/); assert.equal(f.writes.length, 0);
});
test("RPC repair targets the selected connector and never the injected global", async () => {
  const f = fixture(); globalThis.ethereum = { request() { throw new Error("wrong wallet"); } };
  try { assert.equal(await repairArcRpc("arc-mainnet"), true); assert.equal(await repairArcRpc("other-chain"), false); }
  finally { delete globalThis.ethereum; }
  assert.equal(f.calls.filter(x => x.name === "wallet:wallet_addEthereumChain").length, 1);
});
test("exact amount parsing preserves >2^53 values and refuses malformed, rounded and overflowing amounts", () => {
  assert.equal(exactTradeAmount("9007199254740993.000001", 6), 9007199254740993000001n);
  assert.equal(exactTradeAmount(maxUint256.toString(), 0), maxUint256);
  for (const value of ["-1", "+1", "1e6", "1 ", ".5", "1.", "01", "0", "0.0000001", (maxUint256 + 1n).toString()]) assert.throws(() => exactTradeAmount(value, 6));
  assert.equal(floorFrom(1n, 200), 1n); assert.throws(() => floorFrom(10n, NaN));
});

test("router fee is read from chain: the quote carries it, a changed fee is refused, then re-quoted", async () => {
  // The owner moved a settable router from 50 to 70 bps after this tab cached 50.
  const f = fixture({ fee: 70 });
  await assert.rejects(run({ quote: { ...quote(), feeBps: 50 } }), /fee changed since this quote/);
  assert.equal(f.writes.length, 0);
  const q = await quoteSwap("arc-mainnet", INPUT, OUTPUT, 10_000n);
  assert.equal(q.feeBps, 70);
  assert.equal(q.platformFee, 70n);
  assert.equal(q.swapIn, 9_930n);
  fixture({ fee: 101 });
  await assert.rejects(run({ quote: { ...quote(), feeBps: 101 } }), /factory, fee or impact policy/, "above the 1% cap");
});
