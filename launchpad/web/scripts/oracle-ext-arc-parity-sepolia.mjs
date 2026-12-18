// TESTNET run (real transactions) of UniOracleExtension v3: the owner's parity bar, live.
//  - home: the keeper session's ARC TESTNET pool (real ArcDynFeeHook, several LP positions; contracts/crosschain/
//    oracle-hook-testnet-v3.json), traded through Arc Testnet's Universal Router with the testnet deployer key;
//  - the market: UniOracleExtension on STARKNET SEPOLIA against Sepolia's real Ekubo and STRK, the funded Sepolia key
//    (contracts/crosschain/.starknet-sepolia/deployer.json) as owner, pusher, treasury and trader.
// Each Starknet fill (path B) is replayed on Arc Testnet from its recorded home swap, and both are compared to the wei
// (amounts, then sqrtPrice / tick / liquidity). Path A: an Ekubo-router fill, its residual vs Arc and that it never
// beats B, the round trip A→B. Keeper down: a short max_age and a real wait. Costs on Sepolia: declaring the class
// ≈ 89 STRK once, then ≈ 0.3 STRK per transaction. State: contracts/crosschain/oracle-ext-sepolia-v3.json.
//   (cd cairo/oracle_pool && scarb build) && node --experimental-strip-types scripts/oracle-ext-arc-parity-sepolia.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = `${WEB}/../contracts`;
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json, ec } = require("starknet");
const { createPublicClient, createWalletClient, defineChain, http, fallback, parseAbi, parseEventLogs, erc20Abi, maxUint256, keccak256, encodeAbiParameters } = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const { swapCalls } = await import(`${WEB}/lib/starknet/ekubo.ts`);
const { EKUBO } = await import(`${WEB}/lib/starknet/constants.ts`);
const SN = await import(`${WEB}/lib/multichain/starknet.ts`);
const { encodeReplay } = await import(`${CONTRACTS}/script/hook-keeper.mjs`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const numbers = {};
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const sf = (x) => (BigInt(x) < 0n ? P + BigInt(x) : BigInt(x));
const fs2i = (f) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => (a * b + d - 1n) / d;
const root = new URL("../../", import.meta.url);
const stFile = new URL("contracts/crosschain/oracle-ext-sepolia-v3.json", root);
const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : {};
const save = () => writeFileSync(stFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");

// ═══ Arc Testnet: the keeper session's home pool ═══
const HT = JSON.parse(readFileSync(`${CONTRACTS}/crosschain/oracle-hook-testnet-v3.json`, "utf8"));
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const RATE = 150_000n * 10n ** 18n; // STRK at $0.15 (fixed on testnet): raw 6-dp quote per 1e18 fri, scaled 1e18
const RATE_ONE = 10n ** 36n;
const tokenIs0 = HT.arc.token.toLowerCase() < HT.arc.quote.toLowerCase();
const key = tokenIs0 ? { currency0: HT.arc.token, currency1: HT.arc.quote, fee: 0, tickSpacing: 60, hooks: HT.arc.feeHook } : { currency0: HT.arc.quote, currency1: HT.arc.token, fee: 0, tickSpacing: 60, hooks: HT.arc.feeHook };
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] };
const poolId = keccak256(encodeAbiParameters([KEY_T], [key]));
const ts = 60;
const SV = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 wordPos) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);
const DYN = parseAbi(["function buyFeeBps(address token) view returns (uint256, uint256)", "function sellFeeBps(address token) view returns (uint256, uint256)"]);
const URX = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const FEE_EVS = parseAbi(["event FeeTaken(bytes32 indexed id, address indexed token, address currency, uint256 toPlatform, uint256 toCreator)", "event FeeEscrowed(address currency, address indexed to, uint256 amount)"]);
const P2 = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const D = privateKeyToAccount(readFileSync(new URL(".env.testnet.local", root), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const arcChain = defineChain({ id: 5042002, name: "arc-testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.testnet.arc.io"] } } });
const arcT = fallback([http("https://rpc.testnet.arc.io", { retryCount: 5, retryDelay: 1000 })]);
const arc = createPublicClient({ chain: arcChain, transport: arcT, pollingInterval: 400 });
const aw = createWalletClient({ chain: arcChain, account: D, transport: arcT });
const arcSend = async (r) => {
  const gas = r.gas ?? (await arc.estimateContractGas({ ...r, account: D }).then((g) => (g * 13n) / 10n + 30_000n));
  const h = await aw.writeContract({ ...r, gas });
  const rc = await arc.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
  if (rc.status !== "success") throw new Error(`Arc Testnet tx reverted ${h}`);
  return rc;
};
for (const t of [HT.arc.quote, HT.arc.token]) {
  const al = await arc.readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [D.address, PERMIT2] });
  if (al < 2n ** 200n) {
    await arcSend({ address: t, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256] });
    await arcSend({ address: PERMIT2, abi: P2, functionName: "approve", args: [t, ARC_UR, 2n ** 160n - 1n, 2 ** 48 - 1] });
  }
}
let arcV2 = st.arcV2 ?? null;
const PLATFORM_IS_TRADER = (await arc.readContract({ address: key.hooks, abi: parseAbi(["function platform() view returns (address)"]), functionName: "platform" })).toLowerCase() === D.address.toLowerCase();
async function arcSwap(isBuy, exactIn, amount) {
  const zeroForOne = isBuy ? !tokenIs0 : tokenIs0;
  const [tin, tout] = isBuy ? [HT.arc.quote, HT.arc.token] : [HT.arc.token, HT.arc.quote];
  const [a, b] = await Promise.all([tin, tout].map((t) => arc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [D.address] })));
  const run = async (v2) => { const { commands, inputs } = encodeReplay(key, [{ zeroForOne, exactIn, amount, limit: exactIn ? 0n : 2n ** 128n - 1n }], v2); return arcSend({ address: ARC_UR, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 900)], gas: 900_000n }); };
  let rc;
  if (arcV2 === null) { try { rc = await run(false); arcV2 = false; } catch { rc = await run(true); arcV2 = true; } st.arcV2 = arcV2; save(); } else rc = await run(arcV2);
  const [a2, b2] = await Promise.all([tin, tout].map((t) => arc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [D.address] })));
  // on this testnet pool the fee hook's platform IS the deployer (our Arc-side trader): a fee paid in kind lands back in
  // the trader's own balance and hides itself. Add it back from the hook's FeeTaken (unless it was escrowed instead).
  let paid = a - a2, got = b2 - b;
  const evs = parseEventLogs({ abi: FEE_EVS, logs: rc.logs.filter((l) => l.address.toLowerCase() === key.hooks.toLowerCase()) });
  const taken = evs.find((e) => e.eventName === "FeeTaken");
  const escrowed = evs.some((e) => e.eventName === "FeeEscrowed" && e.args.to.toLowerCase() === D.address.toLowerCase());
  if (taken && !escrowed && PLATFORM_IS_TRADER) {
    if (taken.args.currency.toLowerCase() === tin.toLowerCase()) paid += taken.args.toPlatform;
    else if (taken.args.currency.toLowerCase() === tout.toLowerCase()) got -= taken.args.toPlatform;
  }
  return { paid, got, fee: taken?.args.toPlatform ?? 0n };
}
const arcSlot = async () => { const [[sp, tick], L] = await Promise.all([arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => arc.readContract({ address: key.hooks, abi: DYN, functionName: fn, args: [HT.arc.token] })));
console.log("Arc Testnet home pool", poolId, JSON.stringify({ ...(await arcSlot()), tokenIs0, fees: [pb, cb, ps, cs] }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));

// ═══ Starknet Sepolia ═══
const W = SN.STARKNET_WARP.testnet;
const STRK = W.strk;
const RPC = process.env.STARKNET_SEPOLIA_RPC || "https://starknet-sepolia-rpc.publicnode.com";
const fetchRetry = async (u, o, n = 4) => { for (let i = 0; ; i++) { try { return await fetch(u, o); } catch (e) { if (i >= n) throw e; await sleep(2_000); } } };
const raw = async (method, params = {}) => { const j = await (await fetchRetry(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 600)); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(sf(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const provider = new RpcProvider({ nodeUrl: RPC });
const pk = JSON.parse(readFileSync(new URL("contracts/crosschain/.starknet-sepolia/deployer.json", root), "utf8")).privateKey;
const OZ = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564";
const pub = ec.starkCurve.getStarkKey(pk);
const me = SN.normSn(hash.calculateContractAddressFromHash(pub, OZ, [pub], 0));
const acct = new Account({ provider, address: me, signer: pk });
const nonceOf = () => raw("starknet_getNonce", { block_id: "latest", contract_address: me }).then(BigInt);
const exec1 = async (calls) => {
  try {
    const r = await acct.execute(calls.map((c) => ({ contractAddress: c.to ?? c.contract_address, entrypoint: c.fn ?? c.entry_point, calldata: (c.cd ?? c.calldata).map((x) => E.hexFelt(sf(x))) })));
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, hash: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const exec = async (calls) => {
  for (let i = 0; i < 4; i++) {
    const n0 = await nonceOf().catch(() => null);
    const r = await exec1(calls);
    if (r.ok || !/fetch failed|ECONNRESET|socket hang up|ConnectionReset|SendRequest|error sending request|timed out/i.test(r.reason) || n0 === null) return r;
    await sleep(3_000);
    if ((await nonceOf().catch(() => -1n)) !== n0) return r;
  }
  return { ok: false, reason: "fetch failed (retries exhausted)" };
};
const said = (r, msg) => r.reason.includes(msg) || r.reason.toLowerCase().includes(Buffer.from(msg).toString("hex"));
const why = (r) => r.reason.match(/\('[^']*'\)/)?.[0] ?? r.reason.slice(-160);
const E18 = 10n ** 18n;
const bal = async (tok, who) => u256(await call(tok, "balance_of", [who]));
const strk0 = await bal(STRK, me);
console.log("Starknet Sepolia account", me, Number(strk0) / 1e18, "STRK");

const OUT = `${WEB}/cairo/oracle_pool/target/dev`;
async function declareClass(name) {
  const contract = json.parse(readFileSync(`${OUT}/oracle_pool_${name}.contract_class.json`, "utf8"));
  const casm = json.parse(readFileSync(`${OUT}/oracle_pool_${name}.compiled_contract_class.json`, "utf8"));
  const classHash = hash.computeContractClassHash(contract);
  const known = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash }).then(() => true).catch(() => false);
  if (!known) {
    // starknet.js pads the bounds ~1.5x amount and ~1.5x price: for this large class that max fee exceeds the balance.
    // Bound it at 1.05x the estimated gas and 1.1x the current prices instead (the fee paid is the actual one).
    const est = await acct.estimateDeclareFee({ contract, casm });
    const up = (x, n, d) => (BigInt(x) * n) / d;
    const rb = est.resourceBounds;
    const resourceBounds = {
      l2_gas: { max_amount: up(rb.l2_gas.max_amount, 105n, 150n), max_price_per_unit: up(rb.l2_gas.max_price_per_unit, 110n, 150n) },
      l1_gas: { max_amount: BigInt(rb.l1_gas.max_amount), max_price_per_unit: up(rb.l1_gas.max_price_per_unit, 110n, 150n) },
      l1_data_gas: { max_amount: up(rb.l1_data_gas.max_amount, 105n, 150n) + 1n, max_price_per_unit: up(rb.l1_data_gas.max_price_per_unit, 110n, 150n) },
    };
    console.log("declare", name, "est", Number(BigInt(est.overall_fee)) / 1e18, "STRK");
    const r = await acct.declare({ contract, casm }, { resourceBounds });
    await provider.waitForTransaction(r.transaction_hash); st[`declare_${name}`] = r.transaction_hash; save();
  }
  return classHash;
}
const extClass = await declareClass("UniOracleExtension");
const tokClass = await declareClass("MockErc20");
const salt = E.hexFelt(BigInt(Date.now()));
const dep = async (classHash, cd) => {
  const r = await acct.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(sf(x))), salt, unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return SN.normSn(r.contract_address[0]);
};
const KEEPER = "0x" + "4b".repeat(31), GUARDIAN = "0x" + "6a".repeat(31);
const U128 = 2n ** 128n - 1n;
const LIM = { minFillQuote: 0n, maxFillTokens: U128, maxFillQuote: U128, windowTokensOut: U128, windowQuoteOut: U128, window: 600n, maxAge: 600n, aSpreadBps: 30n, reachTicks: 200n }; // ±0.02%: inventory for A's range stays a few STRK on this ~$6k pool
const lim = (l) => [l.minFillQuote, l.maxFillTokens, l.maxFillQuote, l.windowTokensOut, l.windowQuoteOut, l.window, l.maxAge, l.aSpreadBps, l.reachTicks];
// REUSE_EXT + REUSE_COPY: run against a market this script already deployed (saves the deploy + funding on a tight budget)
const reuse = !!process.env.REUSE_EXT;
const copy = reuse ? process.env.REUSE_COPY : await dep(tokClass, [...E.byteArray("Sepolia Parity Copy"), ...E.byteArray("SPC"), ...E.u256(10n ** 33n), me]);
// this chain's extra fee (creator-chosen at launch), on top of Arc's, in STRK: EXTRA="buyBps,sellBps,creatorShareBps"
// (default 0: exact Arc parity); payouts to us
const [XB, XS, XSHARE] = (process.env.EXTRA ?? "0,0,0").split(",").map((v) => BigInt(v));
const ext = reuse ? process.env.REUSE_EXT : await dep(extClass, [W.ekubo.core, copy, STRK, me, me, KEEPER, GUARDIAN, me, ...lim(LIM), XB, XS, XSHARE, me, me]);
Object.assign(st, { account: me, extClass, ext, copy, arcPoolId: poolId }); save();
const sideBps = Math.max(Number(pb + cb), Number(ps + cs));
const A_FEE_BPS = BigInt(sideBps + 50) + (XB > XS ? XB : XS); // the contract wants Arc side + extra + spread
const ro = reuse ? { ok: true } : await exec([
  { to: copy, fn: "approve", cd: [ext, ...E.u256(U128)] }, { to: STRK, fn: "approve", cd: [ext, ...E.u256(U128)] },
  { to: ext, fn: "deposit", cd: [copy, ...E.u256(10n ** 31n)] }, { to: ext, fn: "deposit", cd: [STRK, ...E.u256(6n * E18)] },
  { to: ext, fn: "open", cd: [A_FEE_BPS, 100n, 0n, 0n] },
]);
const keyR = await call(ext, "pool_key");
const ekey = { token0: keyR[0], token1: keyR[1], fee: BigInt(keyR[2]), tickSpacing: Number(BigInt(keyR[3])), extension: keyR[4] };
check("0 declared + deployed on Starknet Sepolia, funded, path A's Ekubo pool opened", ro.ok, ro.reason ? why(ro) : ext);

const wordOf = (tick) => { let c = Math.trunc(tick / ts); if (tick < 0 && tick % ts !== 0) c--; return c >> 8; };
async function pushAll(syncA = true) {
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
  const f = BigInt((await call(ext, "fills"))[0]);
  return exec([
    { to: ext, fn: "push_layout", cd: [ts, tokenIs0 ? 1 : 0, lo, hi, words.length, ...words, bits.length, ...bits.flatMap((b) => E.u256(b)), ticks.length, ...ticks, nets.length, ...nets] },
    { to: ext, fn: "push_fees", cd: [pb, cb, ps, cs] },
    { to: ext, fn: "push_price", cd: [...E.u256(s.sp), s.tick, s.L, f, ...E.u256(RATE), syncA ? 1 : 0] },
  ]);
}
const live = async () => { const r = await call(ext, "live"); return { sp: u256(r), tick: Number(fs2i(r[2])), L: BigInt(r[3]) }; };
const same = (a, b) => a.sp === b.sp && a.tick === b.tick && a.L === b.L;
const fillsNow = async () => BigInt((await call(ext, "fills"))[0]);
const homeSwap = async (id) => { const r = await call(ext, "home_swap", [id]); return { zfo: BigInt(r[0]) === 1n, spec: fs2i(r[1]) }; };
const p0 = await pushAll();
check("1 the push: Arc Testnet's layout, fees and state land on Starknet Sepolia", p0.ok && same(await live(), await arcSlot()), p0.ok ? "" : why(p0));

async function sn(isBuy, exactIn, amount) {
  const [tin, tout] = isBuy ? [STRK, copy] : [copy, STRK];
  const [a0, b0] = await Promise.all([bal(tin, me), bal(tout, me)]);
  const r = await exec([{ to: ext, fn: "trade", cd: [isBuy ? 1 : 0, exactIn ? 1 : 0, ...E.u256(amount), ...E.u256(exactIn ? 0n : U128), me] }]);
  if (!r.ok) return r;
  const fee = BigInt(r.rc.actual_fee.amount);
  const [a1, b1] = await Promise.all([bal(tin, me), bal(tout, me)]);
  return { ...r, paid: a0 - a1 - (tin === STRK ? fee : 0n), got: b1 - b0 + (tout === STRK ? fee : 0n) };
}
let compared = 0, mismatches = 0;
async function both(isBuy, exactIn, amount, label) {
  const r = await sn(isBuy, exactIn, amount);
  if (!r.ok) return { ok: false, why: `${label}: ${why(r)}` };
  const h = await homeSwap(await fillsNow());
  const homeAmount = h.spec < 0n ? -h.spec : h.spec;
  const a = await arcSwap(isBuy, exactIn, homeAmount);
  let eq;
  if (isBuy && exactIn) eq = homeAmount === mulDiv(amount, RATE, RATE_ONE) && r.got === a.got;
  else if (isBuy) eq = r.got === amount && a.got === amount && r.paid === mulDivUp(a.paid, RATE_ONE, RATE);
  else if (exactIn) eq = r.paid === amount && a.paid === amount && r.got === mulDiv(a.got, RATE_ONE, RATE);
  else eq = r.got === amount && a.got === homeAmount && r.paid === a.paid;
  const stOk = same(await live(), await arcSlot());
  compared++;
  if (!(eq && stOk)) mismatches++;
  return { ok: eq && stOk, why: `${label}: ${eq ? "amounts =" : `amounts DIFFER sn ${r.paid}/${r.got} arc ${a.paid}/${a.got}`}, ${stOk ? "state =" : "state DIFFERS"}` };
}

// ITEM 1 live: buy/sell × exact in/out × small/large (~$1 .. ~$60, crossing the testnet pool's LP ticks)
// sized for the ~$6k testnet pool and a ~45 STRK budget: 0.5..3 STRK of value each (the token is ~1e-16 quote/wei:
// 1.5e21 token wei ≈ 1 STRK)
const cases = [
  [true, true, E18, "buy exact-in 1 STRK"], [true, true, 3n * E18, "buy exact-in 3 STRK"],
  [true, false, 5n * 10n ** 20n, "buy exact-out ~0.3 STRK of tokens"], [true, false, 3n * 10n ** 21n, "buy exact-out ~2 STRK of tokens"],
  [false, true, 5n * 10n ** 20n, "sell exact-in ~0.3 STRK of tokens"], [false, true, 3n * 10n ** 21n, "sell exact-in ~2 STRK of tokens"],
  [false, false, E18 / 2n, "sell exact-out 0.5 STRK"], [false, false, 2n * E18, "sell exact-out 2 STRK"],
];
let okAll = true; const whyAll = [];
for (const [b, e, amt, label] of cases) { const r = await both(b, e, amt, label); okAll &&= r.ok; if (!r.ok) whyAll.push(r.why); }
check("2 ITEM 1 live: 8 trades on Starknet Sepolia, each replayed on Arc Testnet: amounts and new state = Arc's, to the wei", okAll, whyAll.join(" | ") || `${cases.length} trades`);
const N = Number(process.env.TRADES ?? 12);
let seed = 0x5eed77n; const rnd = () => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return seed; };
let rOk = true, rWhy = "";
for (let i = 0; i < N; i++) {
  const isBuy = rnd() % 2n === 0n, exactIn = rnd() % 2n === 0n, size = 1n + (rnd() % 100n);
  const amount = isBuy === exactIn ? (1n + size % 3n) * E18 / 2n : (1n + size % 3n) * 10n ** 21n; // 0.5..1.5 STRK or ~0.7..2 STRK of tokens
  const r = await both(isBuy, exactIn, amount, `trade ${i}`);
  if (!r.ok) { rOk = false; rWhy = r.why; break; }
  if (i % 5 === 4) { const p = await pushAll(); if (!p.ok) { rOk = false; rWhy = `push: ${why(p)}`; break; } }
}
const pe = await pushAll();
check(`3 ITEM 1 + 3 live: ${N} random trades in a row, every one = Arc's; after the push one price`, rOk && pe.ok && same(await live(), await arcSlot()), rWhy);
numbers.parity = { compared, mismatches };

numbers.parity.feeRebatesAddedBack = PLATFORM_IS_TRADER;
if (process.env.PARITY_ONLY) {
  const failedP = results.filter((r) => !r.ok);
  Object.assign(st, { numbers, results, strkSpent: Number(strk0 - (await bal(STRK, me))) / 1e18, at: new Date().toISOString() }); save();
  console.log(`\n${results.length - failedP.length}/${results.length} passed (parity only)`);
  console.log(JSON.stringify({ ext, numbers }));
  process.exit(failedP.length ? 1 : 0);
}
// PATH A live
const quote = async (isBuy, amt) => { const r = await call(ext, "quote", [isBuy ? 1 : 0, 1, ...E.u256(amt)]).catch(() => null); return r ? u256(r, 2) : null; };
const onSep = (calls) => { const sw = (x) => (BigInt(x) === BigInt(EKUBO.router) ? W.ekubo.router : x); return calls.map((c) => ({ ...c, contract_address: sw(c.contract_address), calldata: c.calldata.map(sw) })); };
const aSwap = async (isBuy, amountIn) => {
  const [tin, tout] = isBuy ? [STRK, copy] : [copy, STRK];
  const b0 = await bal(tout, me);
  const r = await exec(onSep(swapCalls({ key: ekey, tokenIn: tin, tokenOut: tout, amountIn, minOut: 1n, recipient: me })));
  let got = (await bal(tout, me)) - b0;
  if (tout === STRK && r.ok) got += BigInt(r.rc.actual_fee.amount);
  return { ...r, got };
};
{
  const amt = 3n * E18;
  const b = await quote(true, amt);
  const a = await aSwap(true, amt);
  const designed = (1 - Number(A_FEE_BPS) / 1e4) / (1 - Number(pb + cb) / 1e4);
  const residual = a.ok ? Number(a.got) / Number(b) - designed : null;
  if (a.ok) { const h = await homeSwap(await fillsNow()); await arcSwap(h.zfo === !tokenIs0, true, -h.spec); }
  numbers.pathA = { feeBps: Number(A_FEE_BPS), arcSideBps: sideBps, residual };
  check("4 PATH A live: an Ekubo-router fill is never better than B; residual vs Arc measured; its replay lands Arc on the live state", a.ok && a.got <= b && Math.abs(residual) < 1e-6 && same(await live(), await arcSlot()), a.ok ? `A/B ${(Number(a.got) / Number(b)).toFixed(9)}, designed ${designed.toFixed(9)}, residual ${residual.toExponential(2)}` : why(a));
  await pushAll();
  const a2 = await aSwap(true, amt);
  const b2 = a2.ok ? await sn(false, true, a2.got) : { ok: false, reason: "A refused" };
  numbers.roundTrip = { strkIn: 3, strkBack: b2.ok ? Number(b2.got) / 1e18 : null };
  check("5 round trip A → B live (buy on A, sell on B) loses", a2.ok && b2.ok && b2.got < amt, a2.ok && b2.ok ? `${(Number(b2.got) / 1e18).toFixed(6)} STRK back of 3` : why(a2.ok ? b2 : a2));
  for (const id of [await fillsNow() - 1n, await fillsNow()]) { const h = await homeSwap(id); await arcSwap(h.zfo === !tokenIs0, h.spec < 0n, h.spec < 0n ? -h.spec : h.spec); }
}
// ITEM 5 live: keeper down -> stale (a short max_age and a real wait), pause
await exec([{ to: ext, fn: "set_limits", cd: lim({ ...LIM, maxAge: 20n }) }]);
await pushAll();
await sleep(45_000);
const stale = await sn(true, true, E18);
const sq = await quote(true, E18);
check("6 ITEM 5 live: keeper down past max_age: trades AND quotes refused", !stale.ok && said(stale, "StalePrice") && sq === null, why(stale));
await exec([{ to: ext, fn: "set_limits", cd: lim(LIM) }]);
await exec([{ to: ext, fn: "pause", cd: [] }]);
const pz = await sn(true, true, E18);
check("7 ITEM 5 live: paused: trades refused", !pz.ok && said(pz, "Paused"));
await exec([{ to: ext, fn: "set_paused", cd: [0] }]);

const strk1 = await bal(STRK, me);
Object.assign(st, { numbers, results, strkSpent: Number(strk0 - strk1) / 1e18, at: new Date().toISOString() }); save();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed; ${st.strkSpent} STRK spent (incl. 6 STRK inventory in the market)`);
console.log(JSON.stringify({ ext, numbers }));
process.exit(failed.length ? 1 : 0);
