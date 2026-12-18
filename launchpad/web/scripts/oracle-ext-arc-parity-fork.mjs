// Opt-in proof (not in npm test): UniOracleExtension v3 (cairo/oracle_pool/src/oracle_ext.cairo) against Arc's REAL v4
// pool, the owner's bar "matching perfectly in price effect, liquidity and everything". The Starknet side of
// contracts/test/crosschain/UniOracleHookArcParity.t.sol (the Robinhood hook's suite), item by item:
//   - an Arc MAINNET fork (anvil, spawned here): the live UniPad launch 0xeefC…6D62 on its venue, USDC stubbed, an earlier
//     buyer, and third-party liquidity around the price so trades cross initialized ticks;
//   - a Starknet MAINNET fork (starknet-devnet, already running): the extension against real Ekubo + STRK.
// Every trade runs on Starknet (path B, `trade`), then the keeper's replay of the recorded home swap runs on Arc through
// its Universal Router, and the two are compared TO THE WEI (outputs, fees, new sqrtPrice / tick / liquidity).
// Path A (the Ekubo pool aggregators reach) is measured against the same Arc pool: its residuals, that it never beats
// B, and that round trips A→B and A→Arc lose money.
//   starknet-devnet --seed 0 --port 5084 --host 127.0.0.1 --accounts 5 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> --initial-balance 1000000000000000000000000
//   (cd cairo/oracle_pool && scarb build)
//   node --experimental-strip-types scripts/oracle-ext-arc-parity-fork.mjs   (ARC_FORK_RPC, SN_FORK_RPC, TRADES=50)
import { register, createRequire } from "node:module";
import fs from "node:fs";
import { spawn } from "node:child_process";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = `${WEB}/../contracts`;
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json } = require("starknet");
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, maxUint256, keccak256, encodeAbiParameters, toHex, parseEther, encodeFunctionData } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const { swapCalls } = await import(`${WEB}/lib/starknet/ekubo.ts`);
const { EKUBO, STRK: STRK_T } = await import(`${WEB}/lib/starknet/constants.ts`);
const { encodeReplay } = await import(`${CONTRACTS}/script/hook-keeper.mjs`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const numbers = {};
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const sf = (x) => (BigInt(x) < 0n ? P + BigInt(x) : BigInt(x)); // a signed int as a felt
const fs2i = (f) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => (a * b + d - 1n) / d;

// ═══ Arc: mainnet fork ═══
const ARC_TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const ARC_QUOTER = "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94";
const PLATFORM = "0xa6274c9b22C127143B201294EDdc51C344444444";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const RATE = 150_000n * 10n ** 18n; // STRK at $0.15: raw USDC (6 dp) per 1e18 fri, scaled 1e18
const RATE_ONE = 10n ** 36n;
const ARC_PORT = Number(process.env.ARC_FORK_PORT || 18755);
const art = (f, c) => JSON.parse(fs.readFileSync(`${CONTRACTS}/out/${f}/${c}.json`, "utf8"));
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] };
const SV = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 wordPos) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);
const VKEY = parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const DYN = parseAbi(["function buyFeeBps(address token) view returns (uint256, uint256)", "function sellFeeBps(address token) view returns (uint256, uint256)", "function escrowedOfAsset(address who, address asset) view returns (uint256)"]);
const URX = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const STUB = parseAbi(["function mint(address to, uint256 amount) returns (bool)"]);
const QUOTER = [{ type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ name: "params", type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "exactAmount", type: "uint128" }, { name: "hookData", type: "bytes" }] }], outputs: [{ name: "amountOut", type: "uint256" }, { name: "gasEstimate", type: "uint256" }] }];
const LPT = art("PoolModifyLiquidityTest.sol", "PoolModifyLiquidityTest");

const procs = [];
process.on("exit", () => procs.forEach((p) => p.kill()));
// ARC_FORK_BLOCK pins the fork (the live pool changes under the setup: third-party liquidity sized off its current L)
const anvilProc = spawn("anvil", [...(process.env.ARC_FORK_BLOCK ? ["--fork-block-number", process.env.ARC_FORK_BLOCK] : []), "--fork-url", process.env.ARC_FORK_RPC || "https://arc.drpc.org", "--port", String(ARC_PORT), "--chain-id", "5042", "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", "1", "--gas-price", "2"], { stdio: "ignore" });
procs.push(anvilProc);
const arcRpc = `http://127.0.0.1:${ARC_PORT}`;
const arcChain = defineChain({ id: 5042, name: "arc-fork", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [arcRpc] } } });
const arc = createPublicClient({ chain: arcChain, transport: http(arcRpc, { timeout: 120_000 }), pollingInterval: 100 });
for (let i = 0; ; i++) { try { if ((await arc.getChainId()) === 5042) break; } catch {} if (i > 240) throw new Error("anvil did not start"); await sleep(500); }
const aliceKey = generatePrivateKey();
const alice = privateKeyToAccount(aliceKey);
const aw = createWalletClient({ chain: arcChain, account: alice, transport: http(arcRpc, { timeout: 120_000 }) });
const arcSend = async (r) => {
  const h = r.abi ? await aw.writeContract({ ...r, gas: r.gas ?? 3_000_000n }) : await aw.sendTransaction({ ...r, gas: r.gas ?? 8_000_000n });
  const rc = await arc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") {
    // replay it as a call at the failed block to surface the revert data
    const why = await arc.call({ account: alice.address, to: r.address ?? r.to, data: r.abi ? encodeFunctionData(r) : r.data, gas: r.gas ?? 3_000_000n, blockNumber: rc.blockNumber - 1n }).then(() => "no revert on replay", (e) => String(e?.cause?.data ?? e?.details ?? e?.shortMessage ?? e).slice(0, 400));
    throw new Error(`Arc tx reverted: ${r.functionName ?? "tx"} (${why})`);
  }
  return rc;
};
await arc.request({ method: "anvil_setBalance", params: [alice.address, toHex(parseEther("1000000"))] });
await arc.request({ method: "anvil_setCode", params: [USDC, art("UniOracleHookArcParity.t.sol", "ParityUsdcStub").deployedBytecode.object] });
for (const who of [ARC_PM, alice.address]) await arcSend({ address: USDC, abi: STUB, functionName: "mint", args: [who, 10_000_000n * 10n ** 6n] });
const key = await arc.readContract({ address: VENUE, abi: VKEY, functionName: "keyOf", args: [ARC_TOKEN] });
const poolId = keccak256(encodeAbiParameters([KEY_T], [key]));
const tokenIs0 = key.currency0.toLowerCase() === ARC_TOKEN.toLowerCase();
const ts = Number(key.tickSpacing);
for (const t of [USDC, ARC_TOKEN]) {
  await arcSend({ address: t, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
  await arcSend({ address: PERMIT2, abi: P2, functionName: "approve", args: [t, ARC_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
}
let arcV2 = false;
async function arcSwap(isBuy, exactIn, amount, mustWork = true) {
  const zeroForOne = isBuy ? !tokenIs0 : tokenIs0;
  const [tin, tout] = isBuy ? [USDC, ARC_TOKEN] : [ARC_TOKEN, USDC];
  const [a, b] = await Promise.all([tin, tout].map((t) => arc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [alice.address] })));
  const { commands, inputs } = encodeReplay(key, [{ zeroForOne, exactIn, amount, limit: exactIn ? 0n : 2n ** 128n - 1n }], arcV2);
  try {
    await arcSend({ address: ARC_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 3600)], gas: 2_000_000n });
  } catch (e) { if (mustWork) throw e; return null; }
  const [a2, b2] = await Promise.all([tin, tout].map((t) => arc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [alice.address] })));
  return { paid: a - a2, got: b2 - b };
}
if (!(await arcSwap(true, true, 10n ** 6n, false))) { arcV2 = true; await arcSwap(true, true, 10n ** 6n); }
await arcSwap(true, true, 60_000n * 10n ** 6n); // earlier buyers: real USDC in the pool, and tokens to sell
// third-party liquidity: one across the price, one wholly on each side (buys and sells both cross initialized ticks)
const arcSlot = async () => { const [[sp, tick], L] = await Promise.all([arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
{
  const h = await aw.deployContract({ abi: LPT.abi, bytecode: LPT.bytecode.object, args: [ARC_PM] });
  const lp = (await arc.waitForTransactionReceipt({ hash: h })).contractAddress;
  for (const t of [USDC, ARC_TOKEN]) await arcSend({ address: t, abi: erc20Abi, functionName: "approve", args: [lp, maxUint256] });
  const { tick, L } = await arcSlot();
  const base = Math.trunc(tick / ts) * ts;
  // sized off the live pool's L; the earlier buyer's tokens may not cover that (ERC20InsufficientBalance): halve until they do
  for (const [lo, hi, l0] of [[base - 40 * ts, base + 2 * ts, L / 2n], [base - 400 * ts, base - 120 * ts, L], [base + 3 * ts, base + 90 * ts, L / 4n]]) {
    for (let l = l0, i = 0; ; l /= 2n, i++) {
      try {
        await arcSend({ address: lp, abi: LPT.abi, functionName: "modifyLiquidity", args: [key, { tickLower: lo, tickUpper: hi, liquidityDelta: l, salt: "0x" + "00".repeat(32) }, "0x"], gas: 3_000_000n });
        break;
      } catch (e) { if (i >= 10 || !/0xe450d38c/.test(String(e?.message))) throw e; }
    }
  }
  // the sizing above can spend every token and the replayed sells are fixed sizes: give alice tokens by writing her
  // balance slot on the fork (probing the usual mapping slots), so no extra buy moves the price
  const want = 10n ** 30n;
  let dealt = false;
  for (let slot = 0n; slot < 64n && !dealt; slot++) {
    const where = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [alice.address, slot]));
    const was = await arc.getStorageAt({ address: ARC_TOKEN, slot: where });
    await arc.request({ method: "anvil_setStorageAt", params: [ARC_TOKEN, where, toHex(want, { size: 32 })] });
    if ((await arc.readContract({ address: ARC_TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [alice.address] })) === want) dealt = true;
    else await arc.request({ method: "anvil_setStorageAt", params: [ARC_TOKEN, where, was ?? toHex(0n, { size: 32 })] });
  }
  if (!dealt) await arcSwap(true, true, 60_000n * 10n ** 6n);
}
const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => arc.readContract({ address: key.hooks, abi: DYN, functionName: fn, args: [ARC_TOKEN] })));
console.log("Arc ready", JSON.stringify({ ...(await arcSlot()), tokenIs0, ts, fees: [pb, cb, ps, cs].map(String), urV2: arcV2 }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));

// ═══ Starknet: mainnet fork ═══
const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5084/rpc";
const fetchRetry = async (u, o, n = 4) => { for (let i = 0; ; i++) { try { return await fetch(u, o); } catch (e) { if (i >= n) throw e; await sleep(2_000); } } };
const raw = async (method, params = {}) => { const j = await (await fetchRetry(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 600)); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(sf(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [owner, trader, pusher, guardian, keeper] = [0, 1, 2, 3, 4].map(mk);
const nonceOf = (who) => raw("starknet_getNonce", { block_id: "latest", contract_address: who.addr }).then(BigInt);
const exec1 = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to ?? c.contract_address, entrypoint: c.fn ?? c.entry_point, calldata: (c.cd ?? c.calldata).map((x) => E.hexFelt(sf(x))) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const exec = async (who, calls) => { // retry a flaky fork only while the nonce shows nothing was sent
  for (let i = 0; i < 4; i++) {
    const n0 = await nonceOf(who).catch(() => null);
    const r = await exec1(who, calls);
    if (r.ok || !/fetch failed|ECONNRESET|socket hang up|ConnectionReset|SendRequest|error sending request|timed out/i.test(r.reason) || n0 === null) return r;
    await sleep(3_000);
    if ((await nonceOf(who).catch(() => -1n)) !== n0) return r;
  }
  return { ok: false, reason: "fetch failed (retries exhausted)" };
};
const said = (r, msg) => r.reason.includes(msg) || r.reason.toLowerCase().includes(Buffer.from(msg).toString("hex"));
const why = (r) => r.reason.match(/\('[^']*'\)/)?.[0] ?? r.reason.slice(-160);
const STRK = STRK_T.address;
const E18 = 10n ** 18n;
const bal = async (tok, who) => u256(await call(tok, "balance_of", [who]));
// devnet_mint wants an exact integer: build the body by hand (a JS number would serialize as 1e+26)
const mint = async (addr, amount) => { const j = await (await fetchRetry(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: `{"jsonrpc":"2.0","id":1,"method":"devnet_mint","params":{"address":"${addr}","amount":${amount},"unit":"FRI"}}` })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); };
for (const who of [owner, trader]) await mint(who.addr, (10n ** 26n).toString());

const OUT = `${WEB}/cairo/oracle_pool/target/dev`;
async function declareClass(name) {
  const contract = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.contract_class.json`, "utf8"));
  const casm = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.compiled_contract_class.json`, "utf8"));
  const classHash = hash.computeContractClassHash(contract);
  const known = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash }).then(() => true).catch(() => false);
  if (!known) { const r = await owner.a.declare({ contract, casm }); await provider.waitForTransaction(r.transaction_hash); }
  return classHash;
}
const extClass = await declareClass("UniOracleExtension");
const tokClass = await declareClass("MockErc20");
const salt = BigInt(Date.now());
const dep = async (classHash, cd) => {
  const r = await owner.a.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(sf(x))), salt: E.hexFelt(salt), unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return "0x" + BigInt(r.contract_address[0]).toString(16).padStart(64, "0");
};
// COPY=synthetic: the token is Hyperlane's own Cairo synthetic class (what a real Starknet copy is), its supply minted the
// production way, through the real Starknet Mailbox's process() (on a test copy whose ISM is Hyperlane's noop ISM, the
// only way a fork can deliver without validator signatures). Default: a plain MockErc20.
const SYNTH = process.env.COPY === "synthetic";
const SNW = await import(`${WEB}/lib/multichain/starknet.ts`);
const WM = SNW.STARKNET_WARP.mainnet;
const NOOP_ISM = "0x00f03447966e8d9b740e0b1a36761df5913ef8320057885b45082e15ab6820e5"; // registry noopIsm (mainnet)
const FAKE_ROUTER = 0xba5e0000000000000000000000000000000000000000000000000000000000ban;
let copy;
if (SYNTH) {
  const ctor = SNW.copyCtor("mainnet", { name: "Parity Synthetic Copy", symbol: "PSYN", decimals: 18 }, owner.addr);
  ctor[ctor.length - 2] = NOOP_ISM;
  copy = await dep(WM.syntheticClass, ctor);
  const en = await exec(owner, [{ to: copy, fn: "enroll_remote_routers", cd: [1, 8453, 1, ...E.u256(FAKE_ROUTER)] }]);
  if (!en.ok) throw new Error("synthetic enroll failed: " + en.reason.slice(-200));
} else {
  copy = await dep(tokClass, [...E.byteArray("Parity Copy"), ...E.byteArray("PCOPY"), ...E.u256(10n ** 33n), owner.addr]);
}
const mintByMailbox = async (to, amount, nonce) => {
  const b = Buffer.from(BigInt(to).toString(16).padStart(64, "0") + amount.toString(16).padStart(64, "0"), "hex");
  const words = []; for (let i = 0; i < b.length; i += 16) words.push("0x" + b.subarray(i, i + 16).toString("hex"));
  const msg = [3, nonce, 8453, ...E.u256(FAKE_ROUTER), WM.domain, ...E.u256(BigInt(copy)), b.length, words.length, ...words];
  const r = await exec(owner, [{ to: WM.mailbox, fn: "process", cd: [0, 0, ...msg] }]);
  if (!r.ok) throw new Error("mailbox mint failed: " + r.reason.slice(-200));
};
const U128 = 2n ** 128n - 1n;
const LIM = { minFillQuote: 0n, maxFillTokens: U128, maxFillQuote: U128, windowTokensOut: U128, windowQuoteOut: U128, window: 600n, maxAge: 600n, aSpreadBps: 30n, reachTicks: 20_000n };
const lim = (l) => [l.minFillQuote, l.maxFillTokens, l.maxFillQuote, l.windowTokensOut, l.windowQuoteOut, l.window, l.maxAge, l.aSpreadBps, l.reachTicks];
// this chain's extra fee (creator-chosen at launch), ON TOP of Arc's, charged in STRK: EXTRA="buyBps,sellBps,creatorShareBps"
// (default 0: exact Arc parity); capped at trade time to 10% minus Arc's side
const [TB, TS, XSHARE] = (process.env.EXTRA ?? "0,0,0").split(",").map((v) => BigInt(v));
const room = (want, home) => (home >= 1000n ? 0n : want > 1000n - home ? 1000n - home : want);
const XB = room(TB, pb + cb), XS = room(TS, ps + cs);
const FEE_PLATFORM = "0x" + "11".repeat(31), FEE_CREATOR = "0x" + "22".repeat(31);
const ext = await dep(extClass, [EKUBO.core, copy, STRK, owner.addr, pusher.addr, keeper.addr, guardian.addr, owner.addr, ...lim(LIM), TB, TS, XSHARE, FEE_PLATFORM, FEE_CREATOR]);
// inventory: tokens + STRK to the extension; the trader holds both
if (SYNTH) {
  const n0 = Number(BigInt(Date.now()) % 1_000_000_000n);
  await mintByMailbox(ext, 10n ** 32n, n0);
  await mintByMailbox(trader.addr, 10n ** 32n, n0 + 1);
  await exec(owner, [{ to: STRK, fn: "transfer", cd: [ext, ...E.u256(50_000_000n * E18)] }]);
} else {
  await exec(owner, [
    { to: copy, fn: "transfer", cd: [ext, ...E.u256(10n ** 32n)] }, { to: copy, fn: "transfer", cd: [trader.addr, ...E.u256(10n ** 32n)] },
    { to: STRK, fn: "transfer", cd: [ext, ...E.u256(50_000_000n * E18)] },
  ]);
}
check("0a the token is " + (SYNTH ? "Hyperlane's synthetic copy class, supply minted through the real Mailbox" : "a MockErc20"), (await bal(copy, ext)) >= 10n ** 32n && (await bal(copy, trader.addr)) >= 10n ** 32n);
await exec(trader, [{ to: STRK, fn: "approve", cd: [ext, ...E.u256(U128)] }, { to: copy, fn: "approve", cd: [ext, ...E.u256(U128)] }]);
// path A's Ekubo pool: fee = Arc's larger side + 50 bps spread
const sideBps = Math.max(Number(pb + cb), Number(ps + cs));
const A_FEE_BPS = BigInt(Math.max(Number(pb + cb + XB), Number(ps + cs + XS)) + 50); // Arc's side + the extra + a 50 bps spread
const ro = await exec(owner, [{ to: ext, fn: "open", cd: [A_FEE_BPS, 100n, 0n, 0n] }]);
const keyR = await call(ext, "pool_key");
const ekey = { token0: keyR[0], token1: keyR[1], fee: BigInt(keyR[2]), tickSpacing: Number(BigInt(keyR[3])), extension: keyR[4] };
check("0 the extension deploys against real Ekubo and opens path A's pool", ro.ok && BigInt(ekey.extension) === BigInt(ext), ro.reason || ext);

// ── the keeper's push: Arc's layout (±3 words), fees, state ──
const wordOf = (tick) => { let c = Math.trunc(tick / ts); if (tick < 0 && tick % ts !== 0) c--; return c >> 8; };
async function pushAll(mirrored, syncA = true) { // the fork's upstream RPC drops connections now and then: retry a failed push
  for (let i = 0; ; i++) { const r = await pushOnce(mirrored, syncA); if (r.ok || i >= 2 || !/ConnectionReset|SendRequest|fetch failed|error sending request|timed out/i.test(r.reason)) return r; await sleep(5_000); }
}
async function pushOnce(mirrored, syncA) {
  // starknet-devnet stamps a tx with the time its pending block was opened (when the previous tx finished): after a
  // long stretch of Arc-only work a push would land already old. Open a fresh block first (mainnet blocks are current).
  await raw("devnet_createBlock");
  const s = await arcSlot();
  const w0 = wordOf(s.tick);
  const top = Math.trunc(887272 / ts) >> 8;
  const lo = Math.max(-top - 1, w0 - 3), hi = Math.min(top, w0 + 3);
  const words = [], bits = [], ticks = [], nets = [];
  for (let w = lo; w <= hi; w++) {
    const b = await arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getTickBitmap", args: [poolId, w] });
    words.push(w); bits.push(b);
    for (let i = 0; i < 256; i++) if ((b >> BigInt(i)) & 1n) { const t = (w * 256 + i) * ts; ticks.push(t); nets.push((await arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getTickLiquidity", args: [poolId, t] }))[1]); }
  }
  const lay = [ts, tokenIs0 ? 1 : 0, lo, hi, words.length, ...words, bits.length, ...bits.flatMap((b) => E.u256(b)), ticks.length, ...ticks, nets.length, ...nets];
  const f = mirrored ?? BigInt((await call(ext, "fills"))[0]);
  const r = await exec(pusher, [
    { to: ext, fn: "push_layout", cd: lay },
    { to: ext, fn: "push_fees", cd: [pb, cb, ps, cs] },
    { to: ext, fn: "push_price", cd: [...E.u256(s.sp), s.tick, s.L, f, ...E.u256(RATE), syncA ? 1 : 0] },
  ]);
  return { ...r, ticks: ticks.length };
}
const live = async () => { const r = await call(ext, "live"); return { sp: u256(r), tick: Number(fs2i(r[2])), L: BigInt(r[3]) }; };
const same = (a, b) => a.sp === b.sp && a.tick === b.tick && a.L === b.L;
const fillsNow = async () => BigInt((await call(ext, "fills"))[0]);
const homeSwap = async (id) => { const r = await call(ext, "home_swap", [id]); return { zfo: BigInt(r[0]) === 1n, spec: fs2i(r[1]) }; };
const p0 = await pushAll(0n);
{ // before the first fill the owner may re-set the launch's choice; above 10% a side or a share above 100% is refused
  const cap = await exec(owner, [{ to: ext, fn: "set_extra_fees", cd: [1001n, TS, XSHARE, FEE_PLATFORM, FEE_CREATOR] }]);
  const share = await exec(owner, [{ to: ext, fn: "set_extra_fees", cd: [TB, TS, 10_001n, FEE_PLATFORM, FEE_CREATOR] }]);
  const stranger = await exec(trader, [{ to: ext, fn: "set_extra_fees", cd: [0n, 0n, 0n, trader.addr, trader.addr] }]);
  const again = await exec(owner, [{ to: ext, fn: "set_extra_fees", cd: [TB, TS, XSHARE, FEE_PLATFORM, FEE_CREATOR] }]);
  check("1b the extra fee's bounds: above 10% a side, a share above 100% or a stranger refused; the owner sets it before the first fill", !cap.ok && !share.ok && !stranger.ok && again.ok, [cap, share, stranger, again].map((x) => (x.ok ? "ok" : "refused")).join("/"));
}
check("1 the keeper's push: Arc's layout, fee hook bps and state land on Starknet", p0.ok && same(await live(), await arcSlot()), p0.reason ? why(p0) : `${p0.ticks} initialized ticks, A synced ${BigInt((await call(ext, "a_synced"))[0]) === 1n}`);

// ── one trade on both: path B on Starknet, then the keeper's replay of its recorded home swap on Arc ──
async function sn(isBuy, exactIn, amount) {
  const [tin, tout] = isBuy ? [STRK, copy] : [copy, STRK];
  const [a0, b0] = await Promise.all([bal(tin, trader.addr), bal(tout, trader.addr)]);
  const r = await exec(trader, [{ to: ext, fn: "trade", cd: [isBuy ? 1 : 0, exactIn ? 1 : 0, ...E.u256(amount), ...E.u256(exactIn ? 0n : U128), trader.addr] }]);
  if (!r.ok) return r;
  const fee = BigInt(r.rc.actual_fee.amount);
  const [a1, b1] = await Promise.all([bal(tin, trader.addr), bal(tout, trader.addr)]);
  const paid = a0 - a1 - (tin === STRK ? fee : 0n), got = b1 - b0 + (tout === STRK ? fee : 0n);
  return { ...r, paid, got };
}
let worstMismatch = 0n, compared = 0;
let extraChecked = 0, extraOk = true;
async function both(isBuy, exactIn, amount, label) {
  const recip0 = XB + XS > 0n ? await Promise.all([STRK, copy].flatMap((tk) => [bal(tk, FEE_PLATFORM), bal(tk, FEE_CREATOR)])) : null;
  const r = await sn(isBuy, exactIn, amount);
  if (!r.ok) return { ok: false, why: why(r) };
  const h = await homeSwap(await fillsNow());
  const homeAmount = h.spec < 0n ? -h.spec : h.spec;
  const a = await arcSwap(isBuy, exactIn, homeAmount);
  // Arc's own fee for this fill (the Fill event) and this chain's extra on the same side (0 by default)
  const ev = r.rc.events.find((e) => BigInt(e.from_address) === BigInt(ext) && e.data.length >= 15);
  const extraEv = ev ? u256(ev.data, 13) : 0n;
  const xb = isBuy ? XB : XS;
  // the extra, always STRK, against the trader: off a buy's input before Arc's swap / off a sell's output; exact out grosses up
  let eq, wantE;
  if (isBuy && exactIn) { wantE = mulDivUp(amount, xb, 10_000n); eq = homeAmount === mulDiv(amount - wantE, RATE, RATE_ONE) && r.got === a.got; }
  else if (isBuy) { const base = mulDivUp(a.paid, RATE_ONE, RATE); const gin = mulDivUp(base, 10_000n, 10_000n - xb); wantE = gin - base; eq = r.got === amount && a.got === amount && r.paid === gin; }
  else if (exactIn) { const base = mulDiv(a.got, RATE_ONE, RATE); wantE = mulDivUp(base, xb, 10_000n); eq = r.paid === amount && a.paid === amount && r.got === base - wantE; }
  else { const gout = mulDivUp(amount, 10_000n, 10_000n - xb); wantE = gout - amount; eq = r.got === amount && homeAmount === mulDivUp(gout, RATE, RATE_ONE) && a.got === homeAmount && r.paid === a.paid; }
  eq &&= extraEv === wantE;
  if (recip0) {
    // the extra was paid out at fill time, in STRK: creator share, the rest to the platform; no tokens to either
    const recip1 = await Promise.all([STRK, copy].flatMap((tk) => [bal(tk, FEE_PLATFORM), bal(tk, FEE_CREATOR)]));
    const d = recip1.map((v, i) => v - recip0[i]);
    const [dp, dc] = [d[0], d[1]];
    const wantC = (extraEv * XSHARE) / 10_000n;
    const ok = dp + dc === extraEv && dc === wantC && d[2] === 0n && d[3] === 0n && (xb === 0n || extraEv > 0n);
    extraChecked++; extraOk &&= ok;
    if (!ok) return { ok: false, why: `${label}: extra paid ${dp}+${dc}, event ${extraEv}, creator wanted ${wantC}` };
  }
  const st = same(await live(), await arcSlot());
  compared++;
  if (!(eq && st)) worstMismatch++;
  return { ok: eq && st, why: `${label}: ${eq ? "amounts =" : `amounts DIFFER sn ${r.paid}/${r.got} arc ${a.paid}/${a.got}`}, ${st ? "state =" : "state DIFFERS"}` };
}

// ═══ ITEM 1: price effect: buys and sells, exact in and out, small and large (crossing ticks), to the wei ═══
// at ~$0.15 per STRK: 1 STRK ≈ 0.15 USDC. Token sizes were set at Arc tick 342413; `tk` keeps their dollar value at
// the live tick (a pricier token on another block would run them past the pushed words: 'TooLarge: depth')
const TSCALE = BigInt(Math.max(1, Math.round(1e6 * 1.0001 ** ((tokenIs0 ? 342413 - (await arcSlot()).tick : (await arcSlot()).tick - 342413))))) ;
const tk = (n) => (n * TSCALE) / 1_000_000n || 1n;
const cases = [
  [true, true, 6n * E18, "buy exact-in ~$1"], [true, true, 140_000n * E18, "buy exact-in ~$21k (crosses ticks)"],
  [true, false, tk(1_000n * E18), "buy exact-out small"], [true, false, tk(8_000_000n * E18), "buy exact-out large"],
  [false, true, tk(1_000n * E18), "sell exact-in small"], [false, true, tk(12_000_000n * E18), "sell exact-in large (crosses ticks)"],
  [false, false, 4n * E18, "sell exact-out small"], [false, false, 60_000n * E18, "sell exact-out large"],
];
let allCases = true, caseWhy = [];
for (const [b, e, amt, label] of cases) { const r = await both(b, e, amt, label); allCases &&= r.ok; if (!r.ok) caseWhy.push(r.why); }
check("2 ITEM 1: 8 trades (buy/sell × exact in/out × small/large, crossing Arc's ticks): output, fee and new sqrtPrice/tick/liquidity = Arc's, to the wei", allCases, caseWhy.join(" | ") || `${cases.length} trades`);
const pAfter = await pushAll();
check("3 ITEM 3: the push after them moves nothing (one price)", pAfter.ok && same(await live(), await arcSlot()), pAfter.reason ? why(pAfter) : "");

// ═══ ITEM 1: 50 random trades in a row (a push every 7, the rest replayed on it) ═══
let seed = 0x5eed1234n;
const rnd = () => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return seed; };
const N = Number(process.env.TRADES ?? 50);
let randOk = true, randWhy = "", maxMove = 0;
for (let i = 0; i < N; i++) {
  const isBuy = rnd() % 2n === 0n, exactIn = rnd() % 2n === 0n, size = 1n + (rnd() % 1000n);
  const amount = isBuy === exactIn ? size * 10n * E18 : tk(size * 20_000n * E18); // STRK ($1.5..$1.5k) or tokens (what the Arc trader holds)
  const t0 = (await live()).tick;
  const r = await both(isBuy, exactIn, amount, `trade ${i}`);
  if (!r.ok) { randOk = false; randWhy = r.why; break; }
  maxMove = Math.max(maxMove, Math.abs((await live()).tick - t0));
  if (i % 7 === 6) { const p = await pushAll(); if (!p.ok) { randOk = false; randWhy = `push after ${i}: ${why(p)}`; break; } }
}
const pEnd = await pushAll();
check(`4 ITEM 1: ${N} random trades in a row (mixed side, exact in/out, sizes): every one = Arc's to the wei`, randOk && pEnd.ok && same(await live(), await arcSlot()), randWhy || `largest single-trade tick move ${maxMove}`);
numbers.parity = { tradesCompared: compared, mismatches: Number(worstMismatch), largestTickMove: maxMove, extra: { buyBps: Number(TB), sellBps: Number(TS), chargedBuyBps: Number(XB), chargedSellBps: Number(XS), creatorShareBps: Number(XSHARE), paidOutChecked: extraChecked, paidOutOk: extraOk } };

// ═══ ITEM 2: liquidity: the quote at every size = Arc's V4Quoter; fees = Arc's, to Arc's recipients ═══
// Trade: amount_in(0,1) amount_out(2,3) home_fee(4,5) zfo(6) spec(7) home_other(8,9) next(10..13) extra_fee(14,15)
const quote = async (isBuy, exactIn, amount) => { const r = await call(ext, "quote", [isBuy ? 1 : 0, exactIn ? 1 : 0, ...E.u256(amount)]).catch(() => null); return r ? { in: u256(r, 0), out: u256(r, 2), homeOther: u256(r, 8), extra: u256(r, r.length - 2) } : null; };
const arcQuote = async (zfo, amt) => { const { result } = await arc.simulateContract({ address: ARC_QUOTER, abi: QUOTER, functionName: "quoteExactInputSingle", args: [{ poolKey: key, zeroForOne: zfo, exactAmount: amt, hookData: "0x" }], account: alice.address }).catch(() => ({ result: null })); return result ? result[0] : null; };
let qBuy = 0, qSell = 0, qOk = true;
for (let k = 0; k < 30; k++) {
  const strkIn = 2n * E18 * 2n ** BigInt(k);
  const q = await quote(true, true, strkIn);
  if (!q) break;
  const a = await arcQuote(!tokenIs0, mulDiv(strkIn - mulDivUp(strkIn, XB, 10_000n), RATE, RATE_ONE));
  if (a === null) { qOk = false; break; }
  qOk &&= q.homeOther === a && q.out === a; qBuy++; // the trader gets Arc's quoter's output for the input net of the STRK surplus
}
for (let k = 0; k < 30; k++) {
  const tin = 100_000n * E18 * 2n ** BigInt(k);
  const q = await quote(false, true, tin);
  if (!q) break;
  const a = await arcQuote(tokenIs0, tin);
  if (a === null) { qOk = false; break; }
  const base = mulDiv(a, RATE_ONE, RATE);
  qOk &&= q.homeOther === a && q.out === base - mulDivUp(base, XS, 10_000n); qSell++;
}
check("5 ITEM 2: quotes for every size = Arc's real V4Quoter, to the wei (buys; sells converted)", qOk && qBuy >= 10 && qSell >= 5, `${qBuy} buy sizes, ${qSell} sell sizes, until Starknet refuses past the pushed words ('depth')`);
const fr = await call(ext, "fees");
check("6 ITEM 2: Arc's fee hook bps are the ones charged here", [0, 1, 2, 3].every((i) => BigInt(fr[i]) === [pb, cb, ps, cs][i]));
{
  const e0 = await arc.readContract({ address: key.hooks, abi: DYN, functionName: "escrowedOfAsset", args: [PLATFORM, ARC_TOKEN] });
  const r = await sn(true, true, 20_000n * E18);
  const ev = r.ok ? r.rc.events.find((e) => BigInt(e.from_address) === BigInt(ext)) : null;
  const homeFee = ev ? u256(ev.data, 5) : -1n;
  const h = await homeSwap(await fillsNow());
  const a = await arcSwap(true, true, -h.spec);
  const toPlatform = (await arc.readContract({ address: key.hooks, abi: DYN, functionName: "escrowedOfAsset", args: [PLATFORM, ARC_TOKEN] })) - e0;
  const gross = a.got + homeFee; // Arc's fee is off the output: the trader got gross - fee
  const platformPart = mulDiv(gross, pb, 10_000n), creatorPart = mulDiv(gross, cb, 10_000n);
  check("7 ITEM 2: a Starknet fill's fee = Arc's (platform + creator, each floored), and the keeper's replay pays the platform part to Arc's recipient", r.ok && homeFee === platformPart + creatorPart && toPlatform === platformPart && r.got === a.got, `fee ${homeFee} = ${platformPart} platform + ${creatorPart} creator; escrowed to 4444 on Arc ${toPlatform}`);
}
// ═══ this chain's extra fee: fixed after the first fill (only lowered by the owner), creator moves their own recipient ═══
{
  const reset = await exec(owner, [{ to: ext, fn: "set_extra_fees", cd: [TB, TS, XSHARE, FEE_PLATFORM, FEE_CREATOR] }]);
  const raise = await exec(owner, [{ to: ext, fn: "lower_extra_fees", cd: [TB + 1n, TS] }]);
  const strangerLower = await exec(trader, [{ to: ext, fn: "lower_extra_fees", cd: [0, 0] }]);
  const strangerCreator = await exec(trader, [{ to: ext, fn: "set_fee_creator", cd: [trader.addr] }]);
  const ef = await call(ext, "extra_fees");
  check("7b the extra fee: not re-settable after the first fill, the owner can't raise it, others can't touch it or the creator's recipient; it reads back as set", !reset.ok && !raise.ok && !strangerLower.ok && !strangerCreator.ok && BigInt(ef[0]) === TB && BigInt(ef[1]) === TS && BigInt(ef[2]) === XSHARE && BigInt(ef[3]) === BigInt(FEE_PLATFORM) && BigInt(ef[4]) === BigInt(FEE_CREATOR));
}
await pushAll();

// ═══ ITEM 4: concurrency: 5 Starknet fills before the keeper replays them: the gap, then closed ═══
{
  const arc0 = await arcSlot();
  const t0 = Date.now();
  const ids = [];
  for (const amt of [3_000n, 3_000n, 3_000n, 3_000n, 3_000n]) { const r = await sn(true, true, amt * E18); if (r.ok) ids.push(await fillsNow()); }
  const sp = (await live()).sp;
  const pr = (x) => { const v = Number(x) / 2 ** 96; return tokenIs0 ? v * v : 1 / (v * v); };
  const gap = Math.abs(pr(sp) / pr(arc0.sp) - 1);
  const t1 = Date.now();
  for (const id of ids) { const h = await homeSwap(id); await arcSwap(h.zfo === !tokenIs0, h.spec < 0n, h.spec < 0n ? -h.spec : h.spec); }
  const closedArc = same(await live(), await arcSlot());
  const p = await pushAll();
  const t2 = Date.now();
  numbers.concurrency = { fillsAhead: ids.length, worstGapPct: +(gap * 100).toFixed(4), replayMs: t2 - t1, startToCloseMs: t2 - t0 };
  check("8 ITEM 4: 5 fills ahead of Arc: gap measured, and the keeper's in-order replay closes it exactly", ids.length === 5 && gap > 0 && closedArc && p.ok, `gap ${(gap * 100).toFixed(3)}%, replay + push ${((t2 - t1) / 1000).toFixed(1)} s on the forks`);
}

// ═══ a re-syncing push with no trades costs path A's inventory nothing (no Ekubo withdrawal fee on the recenter) ═══
{
  await pushAll();
  const value = async () => { const r = await call(ext, "inventory"); const [b, L] = [await call(ext, "position"), null]; return { tok: u256(r, 0), strk: u256(r, 2), liq: BigInt(b[4]) }; };
  const v0 = await value();
  await pushAll(); await pushAll();
  const v1 = await value();
  const lostTok = v0.tok - v1.tok, lostStrk = v0.strk - v1.strk;
  numbers.recenterCost = { tokensWei: String(lostTok), strkWei: String(lostStrk) };
  check("8b two re-syncing pushes with no trades: idle inventory unchanged to a few wei (no withdrawal fee on Ekubo's recenter)", lostTok <= 4n && lostStrk <= 4n && v1.liq === v0.liq, `lost ${lostTok} token wei, ${lostStrk} fri`);
}

// ═══ PATH A: residuals vs Arc, never better than B, round trips lose ═══
const priceE = async () => u256(await call(EKUBO.core, "get_pool_price", [ekey.token0, ekey.token1, ekey.fee, BigInt(ekey.tickSpacing), ekey.extension]));
const aSwap = async (isBuy, amountIn) => {
  const [tin, tout] = isBuy ? [STRK, copy] : [copy, STRK];
  const b0 = await bal(tout, trader.addr);
  const r = await exec(trader, swapCalls({ key: ekey, tokenIn: tin, tokenOut: tout, amountIn, minOut: 1n, recipient: trader.addr }));
  let got = (await bal(tout, trader.addr)) - b0;
  if (tout === STRK && r.ok) got += BigInt(r.rc.actual_fee.amount);
  return { ...r, got };
};
const aSync = async () => BigInt((await call(ext, "a_synced"))[0]) === 1n;
check("9 path A is synced to Arc's state by the push", await aSync());
// residuals: A's fill vs B's quote for the same input, against the designed spread (1 - fA)/(1 - f_side)
const res = [];
let aNeverBetter = true, aMirrorOk = true, aExtraChecked = 0, aExtraOk = true;
for (const [isBuy, amt] of [[true, 50n * E18], [true, 2_000n * E18], [false, 300_000n * E18], [false, 5_000_000n * E18], [true, 20_000n * E18]]) {
  if (!(await aSync())) await pushAll();
  // B takes a buy's extra off the input before Arc's swap: quote the gross input that puts `amt` into Arc, so both
  // sides swap the same amount there. A sell's extra comes off B's output, a flat (1 - x).
  const b = await quote(isBuy, true, isBuy && XB ? (amt * 10_000n + 10_000n - XB - 1n) / (10_000n - XB) : amt);
  const bSame = isBuy && XB ? await quote(isBuy, true, amt) : b;
  const recip0 = await Promise.all([bal(STRK, FEE_PLATFORM), bal(STRK, FEE_CREATOR)]);
  const r = await aSwap(isBuy, amt);
  if (!r.ok) { res.push({ isBuy, amt: String(amt), refused: why(r) }); continue; }
  // A pays this chain's extra at fill time too (B's extra for the same input), split like B's
  const [dp, dc] = (await Promise.all([bal(STRK, FEE_PLATFORM), bal(STRK, FEE_CREATOR)])).map((v, i) => v - recip0[i]);
  aExtraChecked++; aExtraOk &&= dp + dc === bSame.extra && dc === (bSame.extra * XSHARE) / 10_000n && (XB + XS === 0n || bSame.extra > 0n);
  const sideF = Number(isBuy ? pb + cb : ps + cs) / 1e4, fA = Number(A_FEE_BPS) / 1e4, xF = isBuy ? 0 : Number(XS) / 1e4;
  const designed = (1 - fA) / ((1 - sideF) * (1 - xF)); // A's output over B's (Arc's, net of the extra fee B charges), by design
  const actual = Number(r.got) / Number(b.out);
  aNeverBetter &&= r.got <= bSame.out; // same input, extra included
  // the keeper replays A's fill on Arc; the two prices must then agree to 1 ppm (A's pool vs Arc converted)
  const h = await homeSwap(await fillsNow());
  await arcSwap(h.zfo === !tokenIs0, true, -h.spec);
  aMirrorOk &&= same(await live(), await arcSlot());
  res.push({ isBuy, strkOrTokensIn: Number(amt / E18), aOverB: actual, designed, residual: actual - designed });
}
const worstResidual = Math.max(...res.filter((x) => x.residual != null).map((x) => Math.abs(x.residual)));
numbers.pathA = { feeBps: Number(A_FEE_BPS), arcSideBps: sideBps, spreadBps: Number(A_FEE_BPS) - sideBps, fills: res, worstResidual };
check("10 PATH A: every A fill is at most B's (Arc's) output for the same input", aNeverBetter && res.some((x) => x.residual != null));
check("10b PATH A: each A fill paid this chain's extra at fill time (creator share + platform), as B would", aExtraOk && aExtraChecked > 0, `${aExtraChecked} fills`);
check("11 PATH A: residual vs Arc = A's output minus the designed spread, measured", worstResidual < 1e-6, `worst |residual| ${worstResidual.toExponential(2)} (spread ${Number(A_FEE_BPS) - sideBps} bps = ${((Number(A_FEE_BPS) - sideBps) / 1e4).toExponential(2)})`);
check("12 PATH A: each A fill's recorded Arc swap, replayed on Arc, lands Arc exactly on the live state here", aMirrorOk);
// round trips must lose
{ const pr = await pushAll(); if (!pr.ok) console.log("round-trip push failed:", why(pr), pr.reason.slice(-300)); }
{
  const s0 = await bal(STRK, trader.addr);
  const RT = 1_000n * E18; // inside A's range (Arc's third-party liquidity starts ~1% away: bigger is refused 'edge')
  const hm = await call(ext, "home");
  const diag = { aSynced: BigInt((await call(ext, "a_synced"))[0]), pushedAt: BigInt(hm[5]), mirrored: BigInt(hm[4]), fills: await fillsNow(), paused: BigInt((await call(ext, "paused"))[0]), block: (await raw("starknet_getBlockWithTxHashes", { block_id: "latest" })).timestamp };
  const a = await aSwap(true, RT); // buy on A
  if (!a.ok) console.log("13 diag", JSON.stringify(diag, (k, v) => (typeof v === "bigint" ? v.toString() : v)), a.reason.slice(-400));
  const b = a.ok ? await sn(false, true, a.got) : { ok: false, reason: "A refused" }; // sell those tokens on B
  const back = b.ok ? b.got : 0n;
  numbers.roundTrip = { AthenB: { strkIn: 1_000, strkBack: Number(back) / 1e18 } };
  check("13 round trip A → B (buy on A, sell on B) loses", a.ok && b.ok && back < RT, a.ok ? `${(Number(back) / 1e18).toFixed(4)} STRK back of 1000` : why(a));
  // A then Arc: the same tokens sold on Arc's real pool, USDC converted back at rate
  await pushAll();
  const a2 = await aSwap(true, RT);
  const h = await homeSwap(await fillsNow());
  await arcSwap(h.zfo === !tokenIs0, true, -h.spec); // the keeper's replay first (as live)
  const sellArc = a2.ok ? await arcSwap(false, true, a2.got) : null;
  const backArc = sellArc ? mulDiv(sellArc.got, RATE_ONE, RATE) : 0n;
  numbers.roundTrip.AthenArc = { strkIn: 1_000, strkBack: Number(backArc) / 1e18 };
  check("14 round trip A → Arc (buy on A, sell on Arc) loses", a2.ok && !!sellArc && backArc < RT, a2.ok ? `${(Number(backArc) / 1e18).toFixed(4)} STRK-equivalent back of 1000` : why(a2));
  // B then A: after a B fill A waits for the next push (no stale A to arbitrage)
  await pushAll();
  const bb = await sn(true, true, 5_000n * E18);
  const aa = await aSwap(false, bb.ok ? bb.got : E18);
  check("15 after a B fill, A refuses until the next push (no A-vs-B arbitrage on a stale A)", bb.ok && !aa.ok && said(aa, "StalePrice"), why(aa));
  const hh = await homeSwap(await fillsNow());
  await arcSwap(hh.zfo === !tokenIs0, true, -hh.spec);
}
// A refuses when its fee no longer covers Arc's side fee + the spread
await pushAll();
{
  const big = { ...LIM, aSpreadBps: 60n };
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim(big) }]);
  const r = await aSwap(true, 100n * E18);
  check("16 PATH A refuses when its fee < Arc's side fee + the configured spread ('Spread')", !r.ok && said(r, "Spread"), why(r));
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim(LIM) }]);
}

// ═══ ITEM 5: failures refused ═══
await pushAll();
{
  // refused whole: nothing moves on either chain (Starknet state, fills, every balance involved; Arc's pool)
  const snap = async () => JSON.stringify({ live: await live(), fills: await fillsNow(), arc: await arcSlot(), bals: await Promise.all([STRK, copy].flatMap((tk) => [ext, trader.addr, FEE_PLATFORM, FEE_CREATOR].map((w) => bal(tk, w)))) }, (k, v) => (typeof v === "bigint" ? v.toString() : v));
  const before = await snap();
  const deepIn = await sn(true, true, 10n ** 12n * E18);
  const deepOut = await sn(false, true, 10n ** 31n); // within the trader's 1e32 and i128
  const after = await snap();
  check("17 ITEM 5: a trade past Arc's pushed words is refused whole ('TooLarge: depth'), buy and sell: no state, fill, balance or Arc change", !deepIn.ok && !deepOut.ok && said(deepIn, "TooLarge") && said(deepOut, "TooLarge") && before === after, `${why(deepIn)} / ${why(deepOut)}; unchanged ${before === after}`);
  const tight = { ...LIM, maxFillQuote: 1_000n * E18 };
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim(tight) }]);
  const big = await sn(true, true, 1_001n * E18);
  check("18 ITEM 5: an oversized fill is refused ('TooLarge: fill')", !big.ok && said(big, "TooLarge: fill"), why(big));
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim({ ...LIM, minFillQuote: 10n * E18 }) }]);
  const dust = await sn(true, true, E18);
  check("19 ITEM 5: dust under min_fill_quote is refused (the lag slots can't be filled with dust)", !dust.ok && said(dust, "BadAmount"), why(dust));
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim(LIM) }]);
  // keeper down: 32 fills not on Arc -> the 33rd waits
  const f0 = await fillsNow();
  let k = 0, lg;
  do { lg = await sn(true, true, 20n * E18); k++; } while (lg.ok && k < 40);
  check("20 ITEM 5: keeper behind: the 33rd unmirrored fill waits ('TooLarge: lag')", !lg.ok && said(lg, "TooLarge: lag") && (await fillsNow()) - f0 === 32n, `${k - 1} fills, then ${why(lg)}`);
  for (let id = f0 + 1n; id <= f0 + 32n; id++) { const h = await homeSwap(id); await arcSwap(h.zfo === !tokenIs0, h.spec < 0n, h.spec < 0n ? -h.spec : h.spec); }
  const pc = await pushAll();
  check("21 ...and once the keeper replays them all, one price again", pc.ok && same(await live(), await arcSlot()));
  // keeper down: stale -> trades AND quotes refused
  await raw("devnet_increaseTime", { time: 700 }); await raw("devnet_createBlock");
  const stale = await sn(false, true, 1_000n * E18);
  const sq = await quote(false, true, 1_000n * E18);
  const sa = await aSwap(false, 1_000n * E18);
  check("22 ITEM 5: keeper down past max_age: B trades, quotes and A swaps all refused (never a wrong quote)", !stale.ok && said(stale, "StalePrice") && sq === null && !sa.ok, why(stale));
  await pushAll();
  // a leaked pusher: a false state (10x price) pushed; the window bounds what can leave
  await exec(owner, [{ to: ext, fn: "set_limits", cd: lim({ ...LIM, windowQuoteOut: 5_000n * E18 }) }]);
  await raw("devnet_increaseTime", { time: 700 }); await raw("devnet_createBlock");
  const s = await arcSlot();
  const liarSp = tokenIs0 ? s.sp * 3n : s.sp / 3n; // ~9x the token's price
  const lp = await exec(pusher, [{ to: ext, fn: "push_price", cd: [...E.u256(liarSp), s.tick + (tokenIs0 ? 21970 : -21970), s.L, await fillsNow(), ...E.u256(RATE), 0] }]);
  const q0 = await bal(STRK, trader.addr);
  let m = 0, lr;
  do { lr = await sn(false, false, 1_000n * E18); m++; } while (lr.ok && m < 30); // exact out: 1,000 STRK per fill at the lie
  const taken = (await bal(STRK, trader.addr)) - q0;
  check("23 ITEM 5: a leaked pusher's false price: what leaves is capped by the window, then refused", lp.ok && taken > 0n && said(lr, "TooLarge") && taken <= 5_100n * E18, `${(Number(taken) / 1e18).toFixed(1)} STRK out (window 5000), then ${why(lr)}`);
  const lw = await exec(pusher, [{ to: ext, fn: "withdraw", cd: [STRK, ...E.u256(E18)] }]);
  const lu = await exec(pusher, [{ to: ext, fn: "set_paused", cd: [0] }]);
  const ll = await exec(pusher, [{ to: ext, fn: "set_limits", cd: lim(LIM) }]);
  check("24 ITEM 5: ...and a pusher can't withdraw, unpause or lift the limits", !lw.ok && !lu.ok && !ll.ok);
  await exec(guardian, [{ to: ext, fn: "pause", cd: [] }]);
  const pz = await sn(true, true, 100n * E18);
  check("25 ITEM 5: the guardian (or the keeper's watchdog) pauses: trades refused", !pz.ok && said(pz, "Paused"));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
console.log(JSON.stringify({ ext, extClass, numbers }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
procs.forEach((p) => p.kill());
process.exit(failed.length ? 1 : 0);
