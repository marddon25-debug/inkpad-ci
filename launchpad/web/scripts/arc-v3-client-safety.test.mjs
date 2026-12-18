import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256 } from "viem";

// Entirely offline: only this test process replaces chain resolution and wagmi actions.
// The production client has no fixture mode, injected deployment override or activation.
const virtual = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const names = ["getAccount", "getBlock", "getBytecode", "getPublicClient", "readContract", "simulateContract", "switchChain", "waitForTransactionReceipt", "writeContract"];
const actions = virtual(names.map(name => `export const ${name} = (_config, p) => globalThis.__arcV3Safety.dispatch(${JSON.stringify(name)}, p);`).join("\n"));
const A = n => `0x${BigInt(n).toString(16).padStart(40, "0")}`;
const H = n => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const OWNER = A(1), LAUNCHER = A(2), ROUTER = A(3), LOCKER = A(4), TREASURY = A(5), TOKEN = A(6), POOL = A(7);
const LIBRARY = A(8), LAUNCHER_OWNER = A(9), LOCKER_OWNER = A(10), ZERO = A(0);
const USDC = "0x3600000000000000000000000000000000000000";
const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
const MIN_LOCK = 90 * 86400;
const SCALE = 10n ** 12n;
const deployment = { chainId: 5042, launcher: LAUNCHER, router: ROUTER, usdc: USDC, factory: FACTORY, feeTier: 10000 };
const policyUrl = new URL("../lib/arcV3ExecutionPolicy.ts", import.meta.url).href;
const policyModule = virtual(`export { validateArcV3ExecutionPolicy } from ${JSON.stringify(policyUrl)}; export const selectedArcV3ExecutionPolicy=()=>globalThis.__arcV3Safety.policy;`);
const policyFixture = (fee = 5_000_000n) => ({ schemaVersion: 1, chainId: 5042, reviewId: "synthetic-offline-review", sourceSetHash: H(111), approvalRecordHash: H(112),
  pins: Object.fromEntries(Object.entries({ launcher: LAUNCHER, router: ROUTER, locker: LOCKER, library: LIBRARY, factory: FACTORY, usdc: USDC }).map(([name, address]) => [name, { address, runtimeHash: keccak256("0x60016000") }])),
  ownership: { launcherOwner: LAUNCHER_OWNER, lockerOwner: LOCKER_OWNER },
  economics: { feeRecipient: TREASURY, tradeFeeBps: 100, tokenFeeBps: 200, creatorLpFeeBps: 8000, creationFeeUsdcRaw: String(fee) },
});
const chains = virtual(`export const ARC_MAINNET_CHAIN_ID=5042, ARC_MAINNET_USDC=${JSON.stringify(USDC)}, ARC_MAINNET_V3_FACTORY=${JSON.stringify(FACTORY)}, ARC_MAINNET_V3_FEE_TIER=10000; export const requireChain=key=>({key}); export const arcV3DeploymentFor=()=>globalThis.__arcV3Safety.deployment;`);
// stripOversizeLogo lives in lib/client/tradeConsts.ts (exec re-exports it; 2026-11-11, trade code off the first load)
const shared = await readFile(new URL("../lib/client/tradeConsts.ts", import.meta.url), "utf8");
const stripSource = shared.slice(shared.indexOf("export function stripOversizeLogo"), shared.indexOf("// One download each"));
// Reuse the actual shared logo behavior, not a separately imagined implementation.
const strippedTypes = stripSource.replace("uri: string", "uri").replace(": { metadataURI: string; logoStripped: boolean }", "");
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "./arcCandidatePreparation" && context.parentURL?.endsWith("/arcV3Preparation.ts")) return nextResolve("./arcCandidatePreparation.ts", context);
  if (context.parentURL?.endsWith("/arcV3WalletReview.ts") && ["./generated/arcV3Launcher.abi", "./arcV3ExecutionPolicy"].includes(specifier)) return nextResolve(`${specifier}.ts`, context);
  // arcAllocations -> recipientSafety -> generated/publicKeyWallets: plain @/ paths to their .ts files
  if (specifier.startsWith("@/lib/") && /\/lib\/(arcAllocations|recipientSafety)\.ts$/.test(context.parentURL ?? "")) return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
  if (!context.parentURL?.endsWith("/lib/client/arcLaunch.ts")) return nextResolve(specifier, context);
  if (specifier === "wagmi/actions") return { url: actions, shortCircuit: true };
  if (specifier === "@/lib/wagmi") return { url: virtual("export const wagmiConfig = {};"), shortCircuit: true };
  if (specifier === "@/lib/chains") return { url: chains, shortCircuit: true };
  if (specifier === "@/lib/arcV3ExecutionPolicy") return { url: policyModule, shortCircuit: true };
  if (specifier === "@/lib/arcV3WalletReview") return { url: new URL("../lib/arcV3WalletReview.ts", import.meta.url).href, shortCircuit: true };
  if (specifier === "@/lib/client/exec") return { url: virtual(`const LOGO_MAX_CHARS=4200;\n${strippedTypes}`), shortCircuit: true };
  if (specifier.startsWith("@/lib/generated/")) return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
  if (["@/lib/arcV3Preparation", "@/lib/arcCandidatePreparation", "@/lib/arcAllocations"].includes(specifier)) return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
} });
const { launchArcV3Client: launch, ArcV3LaunchError } = await import("../lib/client/arcLaunch.ts");
const { arcV3LauncherAbi: abi } = await import("../lib/generated/arcV3Launcher.abi.ts");
const eventAbi = abi.find(e => e.type === "event" && e.name === "ArcLaunched");
const defaults = () => ({ name: "Arc Test", symbol: "aRc", metadataURI: "ipfs://reviewed", taxBps: 100, launchTaxBps: 0, launchTaxDuration: 0, lpMode: 0, lockDuration: MIN_LOCK, startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40", slippageBps: 200 });

function fixture(options = {}) {
  const f = {
    options, deployment: { ...deployment }, calls: [], writes: [], head: 100n,
    timestamp: BigInt(Math.floor(Date.now() / 1000)), hashes: new Map(),
    walletChain: "0x13b2", rpcChain: "0x13b2", walletAccounts: [OWNER], metadataAddress: OWNER, metadataChain: 5042,
    allowance: 0n, balance: 1_000_000_000n, nativeRemainder: 0n, fee: 5_000_000n,
    out: 1000000000000000000001n, code: "0x60016000", changes: {}, ...options,
    policy: options.policy === undefined ? policyFixture(options.fee ?? 5_000_000n) : options.policy,
  };
  f.connector = { uid: "selected-wallet", getProvider: async () => f.provider };
  f.provider = { request: async ({ method }) => {
    f.calls.push({ name: `wallet:${method}` });
    if (method === "eth_chainId") return f.walletChain;
    if (method === "eth_accounts") return f.walletAccounts;
    throw new Error(`Forbidden wallet action ${method}`);
  } };
  f.publicClient = {
    chain: { id: 5042 }, // deliberately remains correct when the raw RPC is wrong
    request: async ({ method }) => { assert.equal(method, "eth_chainId"); f.calls.push({ name: "rpc:eth_chainId" }); return f.rpcChain; },
    getBalance: async (p) => { assert.equal(p.address, OWNER); assert.equal(typeof p.blockNumber, "bigint"); return f.native ?? f.balance * SCALE + f.nativeRemainder; },
    estimateFeesPerGas: async () => f.fees ?? { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n },
    estimateGas: async (p) => {
      assert.equal(typeof p.blockNumber, "bigint"); assert.equal(p.account, OWNER);
      f.calls.push({ name: "estimateGas", p }); options.onEstimate?.(p, f);
      return p.to === USDC ? (f.approvalGas ?? 40_000n) : (f.launchGas ?? 3_000_000n);
    },
  };
  f.block = (number = f.head) => ({ number, hash: f.hashes.get(number) ?? H(number), timestamp: f.timestamp });
  f.launchEvent = (call) => ({ token: f.minedToken ?? TOKEN, creator: OWNER, pool: f.minedPool ?? POOL, tickLower: -200, tickUpper: 200,
    startMarketCapUsdc: call.args[0].startMarketCapUsdc, endMarketCapUsdc: call.args[0].endMarketCapUsdc,
    initialBuyUsdc: call.args[1], initialTokensOut: call.args[1] === 0n ? 0n : f.out,
    lpMode: call.args[0].lpMode, unlockTime: call.args[0].lpMode === 0 ? f.timestamp + BigInt(call.args[0].lockDuration) : 0n,
    name: call.args[0].name, symbol: call.args[0].symbol, metadataURI: call.args[0].metadataURI,
  });
  f.encodeEvent = (e, hash, emitter = LAUNCHER) => ({ address: emitter,
    topics: encodeEventTopics({ abi, eventName: "ArcLaunched", args: { token: e.token, creator: e.creator, pool: e.pool } }),
    data: encodeAbiParameters(eventAbi.inputs.filter(i => !i.indexed), eventAbi.inputs.filter(i => !i.indexed).map(i => e[i.name])),
    transactionHash: hash, blockHash: H(f.head), blockNumber: f.head, logIndex: 0, transactionIndex: 0, removed: false,
  });
  f.dispatch = (name, p) => {
    f.calls.push({ name, p }); options.beforeAction?.(name, p, f);
    if (name === "getAccount") return { address: f.metadataAddress, chainId: f.metadataChain, connector: f.connector };
    if (name === "getPublicClient") return f.noClient ? undefined : f.publicClient;
    if (name === "switchChain") { if (!f.ignoreSwitch) { f.walletChain = "0x13b2"; f.metadataChain = 5042; } options.afterSwitch?.(f); return Promise.resolve(); }
    if (name === "getBlock") { const b = f.block(p.blockNumber); return Promise.resolve(options.blockOverride?.(p, b, f) ?? b); }
    if (name === "getBytecode") { assert.equal(typeof p.blockNumber, "bigint"); return Promise.resolve(f.codeOverrides?.[p.address.toLowerCase()] ?? f.code); }
    if (name === "readContract") {
      assert.equal(p.chainId, 5042); assert.equal(typeof p.blockNumber, "bigint");
      const target = p.address.toLowerCase(); const key = `${target}:${p.functionName}`;
      if (key in f.changes) return Promise.resolve(f.changes[key]);
      let values;
      if (target === LAUNCHER) values = { factory: FACTORY, usdc: USDC, router: ROUTER, FEE_TIER: 10000, feeRecipient: TREASURY, tradeFeeBps: 100, tokenFeeBps: 200, creationFeeUsdc: f.fee, locker: LOCKER, MIN_LOCK: BigInt(MIN_LOCK), owner: LAUNCHER_OWNER, pendingOwner: ZERO, getLaunch: f.registered };
      if (target === ROUTER) values = { factory: FACTORY, base: USDC, feeTier: 10000, launchpad: LAUNCHER, platformRecipient: TREASURY, platformFeeBps: 100, SELL_TAX_POLICY_VERSION: 2n };
      if (target === LOCKER) values = { launchpad: LAUNCHER, protocolFeeRecipient: TREASURY, creatorFeeBps: 8000, PRINCIPAL_ROUTING_VERSION: 2n, MIN_LOCK: BigInt(MIN_LOCK), owner: LOCKER_OWNER, pendingOwner: ZERO };
      if (target === USDC) values = { decimals: 6, allowance: f.allowance, balanceOf: f.balance };
      if (target === FACTORY.toLowerCase()) values = { feeAmountTickSpacing: 200, getPool: f.canonicalPool ?? f.minedPool ?? POOL };
      assert.ok(values && p.functionName in values, `Unexpected getter ${key}`);
      return Promise.resolve(values[p.functionName]);
    }
    if (name === "simulateContract") {
      assert.equal(p.account, OWNER); assert.equal(typeof p.blockNumber, "bigint");
      if (p.functionName === "approve") return Promise.resolve({ result: f.approvalResult ?? true });
      assert.equal(p.functionName, "launch");
      f.simulations = (f.simulations ?? 0) + 1;
      options.onSimulation?.(p, f);
      return Promise.resolve({ result: f.simulations === 2 && f.protectedResult ? f.protectedResult : [TOKEN, POOL, p.args[1] === 0n ? (f.zeroBuyOutput ?? 0n) : f.out] });
    }
    if (name === "writeContract") {
      assert.equal(p.chainId, 5042); assert.equal(p.account, OWNER); assert.equal(p.connector.uid, "selected-wallet");
      assert.ok(p.gas > 0n); assert.ok(p.maxFeePerGas > 0n); assert.ok(p.maxPriorityFeePerGas <= p.maxFeePerGas);
      assert.equal(p.value, undefined); f.writes.push(p);
      f.head++; const hash = H(1000 + f.writes.length); f.pending = { hash, call: p };
      if (p.functionName === "approve") f.allowance = f.badApproval ? p.args[1] + 1n : p.args[1];
      if (p.functionName === "launch") {
        const event = f.launchEvent(p); f.registered = { ...event, createdAt: f.timestamp, ...f.registryOverrides };
        f.allowance = f.remainingAllowance ?? 0n;
      }
      return Promise.resolve(hash);
    }
    if (name === "waitForTransactionReceipt") {
      assert.equal(p.confirmations, 2); const { hash, call } = f.pending;
      const logs = call.functionName === "launch" ? [f.encodeEvent({ ...f.launchEvent(call), ...f.eventOverrides }, hash, f.emitter ?? LAUNCHER)] : [];
      if (f.duplicateEvent && logs.length) logs.push({ ...logs[0], logIndex: 1 });
      const receipt = { transactionHash: hash, from: OWNER, to: call.address, blockNumber: f.head, blockHash: H(f.head), status: "success", logs,
        ...(call.functionName === "approve" ? f.approvalReceipt : f.launchReceipt) };
      options.afterReceipt?.(call, f); return Promise.resolve(receipt);
    }
    throw new Error(`Unexpected action ${name}`);
  };
  globalThis.__arcV3Safety = f; return f;
}
const run = (p = {}, review = async request => { globalThis.__arcV3Safety.reviews ??= []; globalThis.__arcV3Safety.reviews.push(request); return true; }, signal) => launch("arc-mainnet", { ...defaults(), ...p }, review, signal);
const noWrite = async (f, p = {}, pattern) => { await assert.rejects(run(p), pattern); assert.equal(f.writes.length, 0); };

test("valid exact approval, protected launch and attributed registry receipt; values are not mutated", async () => {
  const f = fixture(); const r = await run();
  assert.deepEqual(f.writes.map(x => x.functionName), ["approve", "launch"]);
  assert.equal(f.writes[0].args[1], 45_000_000n); assert.equal(r.creationFeeUsdc, 5_000_000n);
  assert.equal(r.minTokensOut, (f.out * 9800n + 9999n) / 10000n);
  assert.equal(f.writes[1].args[0].symbol, "aRc"); assert.equal(f.writes[1].args[0].metadataURI, "ipfs://reviewed");
  assert.equal(r.logoStripped, false); assert.equal(r.token, TOKEN); assert.equal(r.pool, POOL);
});

for (const bad of ["0.0000001", "40.1234567", "1e3", "-0", "+40", "01", "", " ", "40.", ".5", " 40", "40 ", null, 40, "9".repeat(86)]) {
  test(`strict opening amount rejects ${JSON.stringify(bad)} before any wallet action`, async () => {
    const f = fixture(); await noWrite(f, { initialBuyUsdc: bad }); assert.equal(f.calls.length, 0);
  });
}
for (const [field, bad] of [
  ["name", ""], ["name", " bad"], ["name", "n".repeat(129)], ["name", "\ud800"], ["symbol", "BAD SYMBOL"], ["symbol", "x".repeat(17)],
  ["metadataURI", "x".repeat(64001)], ["metadataURI", "\u0000"], ["metadataURI", `data:application/json,${JSON.stringify({ logo: "x".repeat(4201) })}`],
  ["taxBps", 201], ["taxBps", 1.5], ["launchTaxBps", 3001], ["launchTaxBps", 50], ["launchTaxDuration", 1],
  ["lpMode", 2], ["lockDuration", MIN_LOCK - 1], ["lockDuration", 0x100000000], ["slippageBps", NaN], ["slippageBps", Infinity], ["slippageBps", -1], ["slippageBps", 5001], ["slippageBps", 0.5], ["slippageBps", null],
  ["startMarketCapUsdc", "99"], ["startMarketCapUsdc", "3000.0000001"], ["endMarketCapUsdc", "3000"], ["endMarketCapUsdc", "10000000001"],
]) test(`invalid ${field} (${String(bad).slice(0, 18)}) is rejected before wallet actions`, async () => {
  const f = fixture(); await noWrite(f, { [field]: bad }); assert.equal(f.calls.length, 0);
});

test("burn duration is rejected instead of silently zeroed", async () => { const f = fixture(); await noWrite(f, { lpMode: 1 }); assert.equal(f.calls.length, 0); });
test("valid burned LP and zero opening buy need no output minimum or USDC approval when fee is zero", async () => {
  const f = fixture({ fee: 0n }); const r = await run({ lpMode: 1, lockDuration: 0, initialBuyUsdc: "0" });
  assert.equal(f.writes.length, 1); assert.equal(r.minTokensOut, 0n); assert.equal(r.initialTokensOut, 0n);
});
test("six-decimal amount above Number precision stays exact end-to-end", async () => {
  const f = fixture({ balance: 10n ** 22n }); await run({ initialBuyUsdc: "9007199254.740993" });
  assert.equal(f.writes[0].args[1], 9007199254740993n + f.fee);
  assert.equal(f.writes[1].args[1], 9007199254740993n);
});
test("inactive deployment fails before obtaining any wallet or RPC client", async () => { const f = fixture({ deployment: null }); await noWrite(f, {}, /not activated/); assert.equal(f.calls.length, 0); });
test("configured addresses cannot activate launches without a local reviewed policy", async () => {
  const f = fixture({ policy: null }); await noWrite(f, {}, /no reviewed local execution policy/); assert.equal(f.calls.length, 0);
});
test("malformed selected policy stops before any wallet or RPC access", async () => {
  const f = fixture(); f.policy.approved = true; await noWrite(f, {}, /Invalid Arc V3 execution policy/); assert.equal(f.calls.length, 0);
});
test("address configuration must equal selected policy before obtaining a wallet or RPC client", async () => {
  const f = fixture({ deployment: { ...deployment, launcher: A(33) } }); await noWrite(f, {}, /reviewed execution policy addresses/); assert.equal(f.calls.length, 0);
});
for (const target of [LAUNCHER, ROUTER, LOCKER, LIBRARY, USDC, FACTORY.toLowerCase()]) test(`first-observed but unreviewed code at ${target} is refused`, async () => {
  const f = fixture({ codeOverrides: { [target]: "0x60026000" } }); await noWrite(f, {}, /reviewed runtime pins/);
});
for (const [target, getter, value] of [[LAUNCHER, "owner", A(77)], [LOCKER, "owner", A(77)], [LAUNCHER, "pendingOwner", A(77)], [LOCKER, "pendingOwner", A(77)]]) test(`unaccepted or changed owner ${target}:${getter} is refused`, async () => {
  const f = fixture({ changes: { [`${target}:${getter}`]: value } }); await noWrite(f, {}, /accepted reviewed ownership/);
});
for (const [name, change] of [["treasury", p => { p.economics.feeRecipient = A(77); }], ["trade", p => { p.economics.tradeFeeBps = 99; }], ["token", p => { p.economics.tokenFeeBps = 199; }], ["creator LP", p => { p.economics.creatorLpFeeBps = 7999; }], ["creation", p => { p.economics.creationFeeUsdcRaw = "1"; }]]) test(`internally consistent but unapproved ${name} economics are refused`, async () => {
  const f = fixture(); change(f.policy); await noWrite(f, {}, /reviewed economics policy/);
});
test("runtime and accepted-owner reads are pinned before the first approval request", async () => {
  const f = fixture(); await run(); const firstWrite = f.calls.findIndex(c => c.name === "writeContract");
  const reads = f.calls.slice(0, firstWrite);
  for (const target of [LAUNCHER, ROUTER, LOCKER, LIBRARY, USDC, FACTORY.toLowerCase()]) assert.ok(reads.some(c => c.name === "getBytecode" && c.p.address.toLowerCase() === target && c.p.blockNumber === 100n));
  for (const target of [LAUNCHER, LOCKER]) for (const getter of ["owner", "pendingOwner"]) assert.ok(reads.some(c => c.name === "readContract" && c.p.address.toLowerCase() === target && c.p.functionName === getter && c.p.blockNumber === 100n));
});
for (const change of [{ chainId: 1 }, { factory: A(99) }, { usdc: A(99) }, { feeTier: 3000 }, { launcher: ROUTER }]) test(`invalid deployment identity ${JSON.stringify(change)}`, async () => { const f = fixture({ deployment: { ...deployment, ...change } }); await noWrite(f); assert.equal(f.calls.length, 0); });
test("missing configured client fails closed", async () => { const f = fixture({ noClient: true }); await noWrite(f); });
test("raw RPC chain beats correct configured metadata", async () => { const f = fixture({ rpcChain: "0x1" }); await noWrite(f, {}, /raw chain/); assert.equal(f.calls.some(c => c.name.startsWith("wallet:")), false); });
test("wallet raw chain mismatch triggers one verified switch", async () => { const f = fixture({ walletChain: "0x1" }); await run(); assert.equal(f.calls.filter(c => c.name === "switchChain").length, 1); });
test("wallet raw chain unchanged after switch is rejected despite metadata", async () => { const f = fixture({ walletChain: "0x1", ignoreSwitch: true }); await noWrite(f, {}, /Wallet account/); });
test("account switching during initial network switch cannot change launch owner", async () => {
  const f = fixture({ walletChain: "0x1", afterSwitch: f => { f.metadataAddress = A(99); f.walletAccounts = [A(99)]; } }); await noWrite(f, {}, /Wallet account/);
});
test("raw wallet accounts beat configured account metadata", async () => { const f = fixture({ walletAccounts: [A(99), OWNER] }); await noWrite(f, {}, /Wallet account/); });
for (const delta of [-181n, 31n]) test(`stale/future head ${delta} rejected`, async () => { const f = fixture({ timestamp: BigInt(Math.floor(Date.now() / 1000)) + delta }); await noWrite(f, {}, /stale/); });
test("reorg during pinned block reads stops approval", async () => { const f = fixture({ blockOverride: (p, b) => p.blockNumber === undefined ? b : { ...b, hash: H(999) } }); await noWrite(f, {}, /continuity/); });
for (const target of [LAUNCHER, ROUTER, LOCKER, USDC, FACTORY.toLowerCase()]) test(`missing code at ${target} stops approvals`, async () => { const f = fixture({ codeOverrides: { [target]: "0x" } }); await noWrite(f, {}, /bytecode/); });
for (const [target, getter, value] of [
  [LAUNCHER, "factory", A(99)], [LAUNCHER, "router", A(99)], [LAUNCHER, "usdc", A(99)], [LAUNCHER, "FEE_TIER", 3000], [LAUNCHER, "locker", ROUTER],
  [ROUTER, "factory", A(99)], [ROUTER, "base", A(99)], [ROUTER, "feeTier", 3000], [ROUTER, "launchpad", A(99)], [ROUTER, "platformRecipient", A(99)], [ROUTER, "platformFeeBps", 99], [ROUTER, "SELL_TAX_POLICY_VERSION", 1n],
  [LOCKER, "launchpad", A(99)], [LOCKER, "protocolFeeRecipient", A(99)], [LOCKER, "PRINCIPAL_ROUTING_VERSION", 1n], [LOCKER, "MIN_LOCK", 1n], [LOCKER, "creatorFeeBps", 10001],
  [USDC, "decimals", 18], [FACTORY.toLowerCase(), "feeAmountTickSpacing", 60], [LAUNCHER, "creationFeeUsdc", -1n], [LAUNCHER, "tradeFeeBps", 101], [LAUNCHER, "tokenFeeBps", 201],
]) test(`getter/policy mismatch ${target}:${getter} stops approvals`, async () => {
  const f = fixture({ changes: { [`${target}:${getter}`]: value } }); await noWrite(f);
});
test("insufficient shared balance is not counted once as native and again as ERC-20", async () => { const f = fixture({ balance: 30_000_000n }); await noWrite(f, {}, /shared Arc USDC/); });
test("exact opening+creation balance is insufficient without gas reserve", async () => { const f = fixture({ balance: 45_000_000n }); await noWrite(f, {}, /gas reserve/); });
test("inconsistent native/ERC-20 balance views fail closed", async () => { const f = fixture({ native: 2_000_000_000n * SCALE }); await noWrite(f, {}, /views disagree/); });
test("legitimate sub-six-decimal native remainder is not lost or double counted", async () => { fixture({ nativeRemainder: SCALE - 1n }); await run(); });
for (const fees of [{ maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }, { maxFeePerGas: 1n, maxPriorityFeePerGas: 2n }, { maxFeePerGas: undefined, maxPriorityFeePerGas: 0n }]) test(`invalid gas quote fails closed ${String(fees.maxFeePerGas)}`, async () => { const f = fixture({ fees }); await noWrite(f); });
test("approval estimate above cap cannot be signed", async () => { const f = fixture({ approvalGas: 150_001n }); await noWrite(f, {}, /approval gas/); });
test("excess allowance is reset then set exactly, never reused as unlimited", async () => {
  const f = fixture({ allowance: (1n << 256n) - 1n }); await run(); assert.deepEqual(f.writes.filter(x => x.functionName === "approve").map(x => x.args[1]), [0n, 45_000_000n]);
});
test("insufficient nonzero allowance is also zero-reset before replacement", async () => { const f = fixture({ allowance: 1n }); await run(); assert.deepEqual(f.writes.filter(x => x.functionName === "approve").map(x => x.args[1]), [0n, 45_000_000n]); });
test("already exact allowance skips approvals", async () => { const f = fixture({ allowance: 45_000_000n }); await run(); assert.equal(f.writes.length, 1); });
test("zero total revokes an existing allowance", async () => { const f = fixture({ fee: 0n, allowance: 1n }); await run({ initialBuyUsdc: "0" }); assert.equal(f.writes[0].args[1], 0n); });
test("false approval simulation never reaches wallet", async () => { const f = fixture({ approvalResult: false }); await noWrite(f, {}, /return true/); });
test("approval receipt must establish exact allowance", async () => { const f = fixture({ badApproval: true }); await assert.rejects(run(), /exact requested allowance/); assert.equal(f.writes.length, 1); });
for (const change of [{ status: "reverted" }, { from: A(99) }, { to: A(99) }, { transactionHash: H(99) }, { blockHash: H(99) }]) test(`invalid approval receipt ${Object.keys(change)[0]} stops launch`, async () => {
  const f = fixture({ approvalReceipt: change }); await assert.rejects(run()); assert.equal(f.writes.length, 1);
});
for (const change of [f => { f.walletChain = "0x1"; }, f => { f.rpcChain = "0x1"; }, f => { f.walletAccounts = [A(99)]; }, f => { f.connector = { ...f.connector, uid: "different" }; }]) test("identity change during approval gas estimation stops the wallet request", async () => {
  const f = fixture({ onEstimate: (p, f) => { if (p.to === USDC) change(f); } }); await noWrite(f);
});
test("account change while approval is pending stops later transactions", async () => { const f = fixture({ afterReceipt: (call, f) => { if (call.functionName === "approve") f.walletAccounts = [A(99)]; } }); await assert.rejects(run(), /Wallet account/); assert.equal(f.writes.length, 1); });
for (const change of [f => { f.code = "0x60026000"; }, f => { f.fee++; }]) test("code or fee changes after approval stop launch", async () => { const f = fixture({ afterReceipt: (call, f) => { if (call.functionName === "approve") change(f); } }); await assert.rejects(run(), /code or fee policy changed/); assert.equal(f.writes.length, 1); });
test("one raw unit output retains nonzero min-out despite 50% slippage", async () => { const f = fixture({ out: 1n }); const r = await run({ slippageBps: 5000 }); assert.equal(r.minTokensOut, 1n); assert.equal(f.writes.at(-1).args[2], 1n); });
test("zero slippage is not silently raised", async () => { const f = fixture(); const r = await run({ slippageBps: 0 }); assert.equal(r.minTokensOut, f.out); });
test("nonzero opening buy requires nonzero simulated output", async () => { const f = fixture({ allowance: 45_000_000n, out: 0n }); await noWrite(f, {}, /inconsistent output/); });
test("zero opening buy cannot invent simulated tokens", async () => { const f = fixture({ fee: 0n, zeroBuyOutput: 1n }); await noWrite(f, { initialBuyUsdc: "0" }, /inconsistent output/); });
for (const protectedResult of [[A(99), POOL, 1000000000000000000001n], [TOKEN, A(99), 1000000000000000000001n], [TOKEN, POOL, 1n]]) test(`protected simulation disagreement ${protectedResult.map(String).join(":")}`, async () => { const f = fixture({ allowance: 45_000_000n, protectedResult }); await noWrite(f, {}, /protected simulation/); });
test("identity change during protected simulation stops launch signing", async () => { const f = fixture({ allowance: 45_000_000n, onSimulation: (p, f) => { if (f.simulations === 2) f.walletAccounts = [A(99)]; } }); await noWrite(f, {}, /Wallet account/); });
test("launch gas cap is enforced before signing", async () => { const f = fixture({ allowance: 45_000_000n, launchGas: 15_000_001n }); await noWrite(f, {}, /launch gas/); });
test("only an event emitted by the configured launcher can complete launch", async () => { fixture({ emitter: A(99) }); await assert.rejects(run(), /exactly one event/); });
test("duplicate own launch events cannot select an arbitrary first result", async () => { fixture({ duplicateEvent: true }); await assert.rejects(run(), /exactly one event/); });
for (const eventOverrides of [{ creator: A(99) }, { initialTokensOut: 1n }, { initialBuyUsdc: 1n }, { name: "changed" }, { symbol: "ARC" }, { metadataURI: "ipfs://changed" }, { lpMode: 1 }, { unlockTime: 0n }, { tickLower: 400 }, { startMarketCapUsdc: 1n }, { endMarketCapUsdc: 1n }]) test(`event ${Object.keys(eventOverrides)[0]} must match protected launch`, async () => { fixture({ eventOverrides }); await assert.rejects(run(), /event does not match/); });
test("mined CREATE addresses may change, but must match own registry and canonical pool", async () => { fixture({ minedToken: A(81), minedPool: A(82) }); const r = await run(); assert.equal(r.token, getAddress(A(81))); assert.equal(r.pool, getAddress(A(82))); });
test("canonical factory pool mismatch is rejected", async () => { fixture({ canonicalPool: A(99) }); await assert.rejects(run(), /registry, canonical pool/); });
test("launch registry mismatch is rejected", async () => { fixture({ registryOverrides: { creator: A(99) } }); await assert.rejects(run(), /registry, canonical pool/); });
test("successful launch must consume the exact allowance", async () => { fixture({ remainingAllowance: 1n }); await assert.rejects(run(), /registry, canonical pool/); });
test("reverted launch receipt never becomes success", async () => { fixture({ launchReceipt: { status: "reverted" } }); await assert.rejects(run(), /reverted/); });

test("known collapsed source-aligned range is rejected before any wallet interaction", async () => {
  const f = fixture(); await noWrite(f, { startMarketCapUsdc: "2969.963133", endMarketCapUsdc: "2969.963134" }, /empty or invalid source-aligned/);
  assert.equal(f.calls.length, 0);
});
test("legacy data metadata remains exact; range validation does not reuse restrictive draft identity rules", async () => {
  const f = fixture(); const metadataURI = `data:application/json,${JSON.stringify({ description: "Legacy token", logo: "data:image/png;base64,AAA=" })}`;
  await run({ name: "n".repeat(128), symbol: "a".repeat(16), metadataURI });
  assert.equal(f.writes.at(-1).args[0].metadataURI, metadataURI);
});
test("simulation failure after approval retains approval hash and revocation context", async () => {
  const f = fixture({ onSimulation: () => { throw new Error("RPC simulation unavailable"); } });
  await assert.rejects(run(), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.deepEqual(error.approvalTxHashes, [H(1001)]);
    assert.equal(error.launchTxHash, undefined); assert.match(error.message, /allowance may remain/); assert.match(error.message, /revoke/); return true;
  });
  assert.equal(f.writes.length, 1);
});
test("receipt RPC failure after launch retains launch hash and forbids a blind retry", async () => {
  const f = fixture({ beforeAction: (name, _p, f) => { if (name === "waitForTransactionReceipt" && f.pending.call.functionName === "launch") throw new Error("Receipt RPC unavailable"); } });
  await assert.rejects(run(), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.equal(error.launchTxHash, H(1002));
    assert.deepEqual(error.approvalTxHashes, [H(1001)]); assert.match(error.message, /do not submit a duplicate launch/); return true;
  });
  assert.equal(f.writes.length, 2);
});

test("missing per-transaction review handler fails before any wallet or RPC action", async () => {
  const f = fixture(); await assert.rejects(launch("arc-mainnet", defaults()), /per-transaction wallet review/); assert.equal(f.calls.length, 0);
});
test("each exact approval and launch has a frozen calldata-derived review before its wallet request", async () => {
  const f = fixture({ allowance: 1n }); await run();
  assert.equal(f.reviews.length, 3); assert.deepEqual(f.reviews.map(r => r.kind), ["approval", "approval", "launch"]);
  assert.deepEqual(f.reviews.slice(0, 2).map(r => r.approval.allowanceUsdcRaw), ["0", "45000000"]);
  for (const [i, review] of f.reviews.entries()) {
    const call = f.writes[i]; assert.ok(Object.isFrozen(review)); assert.equal(review.account, call.account); assert.equal(review.to, call.address);
    assert.equal(review.gasLimitRaw, String(call.gas)); assert.equal(review.maxFeePerGasRaw, String(call.maxFeePerGas));
    assert.equal(review.value, "0"); assert.equal(review.policy.feeRecipient, TREASURY); assert.equal(review.fingerprintIsAuthorization, false);
  }
  assert.equal(f.reviews[2].launch.minimumTokensOutRaw, String(f.writes[2].args[2]));
  assert.equal(f.reviews[2].launch.openingBuyUsdcRaw, "40000000");
});
for (const accepted of [false, undefined, null, 1, "true", {}]) test(`only literal true can approve a wallet review (${String(accepted)})`, async () => {
  const f = fixture(); await assert.rejects(run({}, async () => accepted), /review cancelled/); assert.equal(f.writes.length, 0);
});
test("review callback exceptions cannot request an approval", async () => {
  const f = fixture(); await assert.rejects(run({}, async () => { throw new Error("review closed"); }), /review closed/); assert.equal(f.writes.length, 0);
});
test("cancelling the launch after approval retains exact recovery hashes without auto-submission", async () => {
  const f = fixture(); await assert.rejects(run({}, async request => request.kind === "approval"), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.deepEqual(error.approvalTxHashes, [H(1001)]);
    assert.equal(error.launchTxHash, undefined); assert.match(error.message, /review cancelled/); return true;
  });
  assert.deepEqual(f.writes.map(w => w.functionName), ["approve"]);
});
for (const kind of ["approval", "launch"]) test(`expired ${kind} review cannot be signed after the user delay`, async () => {
  const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {}); const realNow = Date.now;
  try {
    await assert.rejects(run({}, async request => { assert.equal(request.kind, kind); Date.now = () => Number(BigInt(request.expiresAt)) * 1000; return true; }), /review expired/);
  } finally { Date.now = realNow; }
  assert.equal(f.writes.length, 0);
});
for (const change of [f => { f.policy = null; }, f => { f.policy.economics.creationFeeUsdcRaw = "1"; }]) test("withdrawn or replaced local selection during review cannot be signed", async () => {
  const f = fixture(); await assert.rejects(run({}, async () => { change(f); return true; }), /execution policy changed/); assert.equal(f.writes.length, 0);
});
for (const [label, change] of [
  ["launcher code", f => { f.codeOverrides = { [LAUNCHER]: "0x60026000" }; }],
  ["library code", f => { f.codeOverrides = { [LIBRARY]: "0x60026000" }; }],
  ["accepted owner", f => { f.changes[`${LAUNCHER}:owner`] = A(77); }],
  ["pending owner", f => { f.changes[`${LOCKER}:pendingOwner`] = A(77); }],
  ["economics", f => { f.fee++; }],
]) test(`${label} drift while review is open is checked at a fresh pinned block before signing`, async () => {
  const f = fixture(); await assert.rejects(run({}, async () => { f.head++; change(f); return true; }), /code or fee policy changed/);
  assert.equal(f.writes.length, 0); assert.ok(f.calls.some(c => c.name === "getBytecode" && c.p.blockNumber === 101n));
});
test("account changes during the user review still prevent the wallet request", async () => {
  const f = fixture(); await assert.rejects(run({}, async () => { f.walletAccounts = [A(77)]; return true; }), /Wallet account/); assert.equal(f.writes.length, 0);
});
for (const kind of ["approval", "launch"]) {
  test(`${kind} rechecks exact allowance after the user review`, async () => {
    const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {});
    await assert.rejects(run({}, async request => { assert.equal(request.kind, kind); f.head++; f.allowance++; return true; }), /allowance changed during wallet review/);
    assert.equal(f.writes.length, 0);
    assert.ok(f.calls.some(c => c.name === "readContract" && c.p.functionName === "allowance" && c.p.blockNumber === 101n));
  });
  test(`${kind} rechecks shared USDC and gas reserve after the user review`, async () => {
    const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {});
    await assert.rejects(run({}, async request => { assert.equal(request.kind, kind); f.head++; f.balance = 45_000_000n; return true; }), /gas reserve/);
    assert.equal(f.writes.length, 0);
    assert.ok(f.calls.some(c => c.name === "readContract" && c.p.functionName === "balanceOf" && c.p.blockNumber === 101n));
  });
  test(`${kind} native and ERC-20 balance disagreement after review is not ignored`, async () => {
    const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {});
    await assert.rejects(run({}, async () => { f.native = f.balance * SCALE + SCALE; return true; }), /views disagree/); assert.equal(f.writes.length, 0);
  });
  test(`${kind} cannot silently increase a reviewed gas limit`, async () => {
    const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {});
    await assert.rejects(run({}, async () => { if (kind === "approval") f.approvalGas = 40_001n; else f.launchGas = 3_000_001n; return true; }), /reviewed .* gas is no longer sufficient/);
    assert.equal(f.writes.length, 0);
  });
}
test("a now-failing exact approval simulation prevents signing after review", async () => {
  const f = fixture(); await assert.rejects(run({}, async () => { f.approvalResult = false; return true; }), /simulation did not return true after wallet review/); assert.equal(f.writes.length, 0);
});
for (const delta of [-1n, 1n]) test(`protected launch output drift (${delta}) requires a new review even within slippage`, async () => {
  const f = fixture({ allowance: 45_000_000n }); await assert.rejects(run({}, async () => { f.out += delta; f.head++; return true; }), /protected quote changed during wallet review/);
  assert.equal(f.writes.length, 0);
  assert.ok(f.calls.some(c => c.name === "simulateContract" && c.p.functionName === "launch" && c.p.blockNumber === 101n && c.p.args[2] > 0n));
});
test("fresh funding check preserves the exact reviewed gas-price cap instead of repricing the wallet call", async () => {
  const f = fixture({ allowance: 45_000_000n }); let confirmed;
  await run({}, async request => { confirmed = request; f.fees = { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 2_000_000n }; return true; });
  assert.equal(f.writes.length, 1); assert.equal(String(f.writes[0].maxFeePerGas), confirmed.maxFeePerGasRaw); assert.equal(f.writes[0].maxFeePerGas, 1_000_000_000n);
});
test("expiry reached during post-review gas verification still prevents signing", async () => {
  let expires; const f = fixture({ allowance: 45_000_000n, onEstimate: () => { if (expires) Date.now = () => Number(expires) * 1000; } }); const realNow = Date.now;
  try { await assert.rejects(run({}, async request => { expires = BigInt(request.expiresAt); return true; }), /review expired/); }
  finally { Date.now = realNow; }
  assert.equal(f.writes.length, 0);
});
test("aborted workflow fails before any RPC client or wallet access", async () => {
  const f = fixture(); const c = new AbortController(); c.abort();
  await assert.rejects(run({}, undefined, c.signal), /workflow cancelled/); assert.equal(f.calls.length, 0);
});
test("abort during raw RPC verification prevents even obtaining the account", async () => {
  const f = fixture(); const c = new AbortController(); const request = f.publicClient.request;
  f.publicClient.request = async p => { const result = await request(p); c.abort(); return result; };
  await assert.rejects(run({}, undefined, c.signal), /workflow cancelled/); assert.equal(f.calls.some(x => x.name === "getAccount"), false);
});
test("abort during provider acquisition prevents any raw wallet request", async () => {
  const f = fixture(); const c = new AbortController(); f.connector.getProvider = async () => { c.abort(); return f.provider; };
  await assert.rejects(run({}, undefined, c.signal), /workflow cancelled/); assert.equal(f.calls.some(x => x.name.startsWith("wallet:")), false);
});
test("abort after network read prevents a network-switch wallet request", async () => {
  const f = fixture({ walletChain: "0x1" }); const c = new AbortController(); const request = f.provider.request;
  f.provider.request = async p => { const result = await request(p); c.abort(); return result; };
  await assert.rejects(run({}, undefined, c.signal), /workflow cancelled/); assert.equal(f.calls.some(x => x.name === "switchChain"), false);
});
test("aborting after the user accepts a review prevents the wallet call", async () => {
  const f = fixture(); const c = new AbortController();
  await assert.rejects(run({}, async () => { c.abort(); return true; }, c.signal), /workflow cancelled/); assert.equal(f.writes.length, 0);
});
test("aborting during the final post-review verification prevents the wallet call", async () => {
  const c = new AbortController(); let reviewed = false;
  const f = fixture({ allowance: 45_000_000n, onEstimate: () => { if (reviewed) c.abort(); } });
  await assert.rejects(run({}, async () => { reviewed = true; return true; }, c.signal), /workflow cancelled/); assert.equal(f.writes.length, 0);
});
test("abort after an invoked approval keeps its returned hash and does not continue to launch", async () => {
  const f = fixture(); const c = new AbortController(); const dispatch = f.dispatch;
  f.dispatch = (name, p) => { const result = dispatch(name, p); if (name === "writeContract") c.abort(); return result; };
  await assert.rejects(run({}, undefined, c.signal), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.deepEqual(error.approvalTxHashes, [H(1001)]); assert.equal(error.unknownSubmission, null);
    assert.match(error.message, /workflow cancelled/); return true;
  });
  assert.deepEqual(f.writes.map(w => w.functionName), ["approve"]);
});
for (const kind of ["approval", "launch"]) test(`lost ${kind} response is an unknown submission, not a safe-retry error`, async () => {
  const f = fixture(kind === "launch" ? { allowance: 45_000_000n } : {}); const dispatch = f.dispatch;
  f.dispatch = (name, p) => { const result = dispatch(name, p); if (name === "writeContract") throw new Error("Wallet transport lost the response"); return result; };
  await assert.rejects(run(), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.equal(error.unknownSubmission, kind); assert.deepEqual(error.approvalTxHashes, []); assert.equal(error.launchTxHash, undefined);
    assert.match(error.message, /Submission status is unknown/); assert.match(error.message, /do not submit a duplicate/); return true;
  });
  assert.equal(f.writes.length, 1); // Synthetic transport lost the hash AFTER submitting.
});
test("unknown launch submission also preserves its previously confirmed approval hash", async () => {
  const f = fixture(); const dispatch = f.dispatch;
  f.dispatch = (name, p) => { const result = dispatch(name, p); if (name === "writeContract" && p.functionName === "launch") return Promise.reject(new Error("No response")); return result; };
  await assert.rejects(run(), error => {
    assert.ok(error instanceof ArcV3LaunchError); assert.equal(error.unknownSubmission, "launch"); assert.deepEqual(error.approvalTxHashes, [H(1001)]); return true;
  });
  assert.equal(f.writes.length, 2);
});
test("a synchronous wallet rejection is conservatively marked ambiguous once invocation began", async () => {
  const f = fixture({ beforeAction: name => { if (name === "writeContract") throw new Error("Wallet request rejected"); } });
  await assert.rejects(run(), error => { assert.ok(error instanceof ArcV3LaunchError); assert.equal(error.unknownSubmission, "approval"); return true; }); assert.equal(f.writes.length, 0);
});
for (const response of [undefined, "0x", H(0)]) test(`invalid transaction hash (${String(response)}) does not erase submission uncertainty`, async () => {
  const f = fixture(); const dispatch = f.dispatch;
  f.dispatch = (name, p) => { const result = dispatch(name, p); return name === "writeContract" ? Promise.resolve(response) : result; };
  await assert.rejects(run(), error => { assert.ok(error instanceof ArcV3LaunchError); assert.equal(error.unknownSubmission, "approval"); assert.deepEqual(error.approvalTxHashes, []); return true; });
  assert.equal(f.writes.length, 1);
});
