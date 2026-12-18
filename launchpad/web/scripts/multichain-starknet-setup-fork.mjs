// END-TO-END of the automatic Starknet market setup (lib/multichain/starknetSetup.ts + the server's real drivers,
// lib/server/multichain/starknetSetupDrivers.ts) on forks, with the real classes and the real route:
//   Arc: a MAINNET fork (anvil) of the live UniPad launch TEST 0xeefC…6D62 on its venue; the real UniWarpHub put on it
//        through the deterministic deployer, the token's route turned on by the creator (deployRoute: Hyperlane's
//        collateral router, Starknet enrolled), USDC stubbed (6 dp) so the creator can pay;
//   Starknet: a MAINNET fork (starknet-devnet, already running on SN_FORK_RPC): the token's copy is Hyperlane's own
//        synthetic class enrolled with the Arc router (its ISM: Hyperlane's noop ISM, the only way a fork delivers
//        without validator signatures); UniOracleExtension declared from cairo/oracle_pool/target;
//   relayer: Arc's Mailbox Dispatch -> the real Starknet Mailbox's process(), message as sent;
//   keeper: one push from the pusher role (Arc's layout, fees and price), as hook-keeper does.
// Then the job runs exactly as the server runs it, and the checks below hold: the order, fail-safe pause on a failed
// step, resume, idempotency, the market's roles/fees/limits/inventory, live only after the push, a real trade.
//   starknet-devnet --seed 0 --port 5084 --host 127.0.0.1 --accounts 5 --fork-network <starknet mainnet rpc> \
//     --fork-block <recent> --initial-balance 1000000000000000000000000
//   ARC_FORK_BLOCK=<n> ARC_FORK_RPC=<arc rpc> node --experimental-strip-types scripts/multichain-starknet-setup-fork.mjs
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createRequire, register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, maxUint256, keccak256, encodeAbiParameters, toHex, parseEther, parseEventLogs, pad } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { Account, RpcProvider, hash, json, num } = require("starknet");
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = `${WEB}/../contracts`;
const S = await import(`${WEB}/lib/multichain/starknetSetup.ts`);
const D = await import(`${WEB}/lib/server/multichain/starknetSetupDrivers.ts`);
const SNW = await import(`${WEB}/lib/multichain/starknet.ts`);
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const HUB = await import(`${WEB}/lib/generated/uniWarpHub.ts`);
const HYP = await import(`${WEB}/lib/generated/hyperlaneCode.ts`);
const CORE = await import(`${WEB}/lib/multichain/core.ts`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const big = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

// ═══ Arc: mainnet fork ═══
const TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_MAILBOX = "0x7f50C5776722630a0024fAE05fDe8b47571D7B39";
const ARC_PORT = Number(process.env.ARC_FORK_PORT || 18756);
const anvil = spawn("anvil", [...(process.env.ARC_FORK_BLOCK ? ["--fork-block-number", process.env.ARC_FORK_BLOCK] : []), "--fork-url", process.env.ARC_FORK_RPC || "https://arc.gateway.tenderly.co", "--port", String(ARC_PORT), "--chain-id", "5042", "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", "1", "--gas-price", "2"], { stdio: "ignore" });
process.on("exit", () => anvil.kill());
const arcRpc = `http://127.0.0.1:${ARC_PORT}`;
const arcChain = defineChain({ id: 5042, name: "arc-fork", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [arcRpc] } } });
const arc = createPublicClient({ chain: arcChain, transport: http(arcRpc, { timeout: 120_000 }), pollingInterval: 100 });
for (let i = 0; ; i++) { try { if ((await arc.getChainId()) === 5042) break; } catch {} if (i > 240) throw new Error("anvil did not start"); await sleep(500); }
const creatorKey = generatePrivateKey(), setupKey = generatePrivateKey();
const creator = privateKeyToAccount(creatorKey), setupAcct = privateKeyToAccount(setupKey);
const wc = (a) => createWalletClient({ chain: arcChain, account: a, transport: http(arcRpc, { timeout: 120_000 }) });
const arcSend = async (a, r) => {
  const h = r.abi ? await wc(a).writeContract({ ...r, gas: r.gas ?? 6_000_000n }) : await wc(a).sendTransaction({ ...r, gas: r.gas ?? 8_000_000n });
  const rc = await arc.waitForTransactionReceipt({ hash: h });
  if (rc.status !== "success") throw new Error(`Arc tx reverted: ${r.functionName ?? "tx"}`);
  return { h, rc };
};
for (const a of [creator, setupAcct]) await arc.request({ method: "anvil_setBalance", params: [a.address, toHex(parseEther("1000"))] });
const art = (f, c) => JSON.parse(fs.readFileSync(`${CONTRACTS}/out/${f}/${c}.json`, "utf8"));
await arc.request({ method: "anvil_setCode", params: [USDC, art("UniOracleHookArcParity.t.sol", "ParityUsdcStub").deployedBytecode.object] });
await arcSend(creator, { address: USDC, abi: parseAbi(["function mint(address to, uint256 amount) returns (bool)"]), functionName: "mint", args: [creator.address, 1_000_000n * 10n ** 6n] });
// the pool manager settles USDC through the stub too: give it the pool's USDC side
await arcSend(creator, { address: USDC, abi: parseAbi(["function mint(address to, uint256 amount) returns (bool)"]), functionName: "mint", args: ["0x8366a39CC670B4001A1121B8F6A443A643e40951", 10_000_000n * 10n ** 6n] });
const VKEY = parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const key = await arc.readContract({ address: VENUE, abi: VKEY, functionName: "keyOf", args: [TOKEN] });
const poolId = keccak256(encodeAbiParameters([{ type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }], [key]));
const tokenIs0 = key.currency0.toLowerCase() === TOKEN.toLowerCase();
const ts = Number(key.tickSpacing);
const SV = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 wordPos) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);
const arcSlot = async () => { const [[sp, tick], L] = await Promise.all([arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
const DYN = parseAbi(["function buyFeeBps(address token) view returns (uint256, uint256)", "function sellFeeBps(address token) view returns (uint256, uint256)"]);
const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => arc.readContract({ address: key.hooks, abi: DYN, functionName: fn, args: [TOKEN] })));
const slot0 = await arcSlot();
const sq = Number(slot0.sp) / 2 ** 96;
const usdcPerTokenRaw = tokenIs0 ? sq * sq : 1 / (sq * sq); // raw USDC per raw token
const tokenUsd = usdcPerTokenRaw * 1e18 / 1e6;
console.log("Arc ready", JSON.stringify({ tick: slot0.tick, tokenUsd, fees: [pb, cb, ps, cs] }, big));

// the hub (deterministic deployer, the same address as production) and the token's route turned on by its creator
if ((await arc.getCode({ address: HUB.HUB_MAINNET }))?.length > 2 !== true) await arcSend(creator, { to: HUB.HUB_DEPLOYER, data: HUB.HUB_MAINNET_DEPLOY_DATA, gas: 12_000_000n });
check("0 the real UniWarpHub is on the Arc fork at its production address", (await arc.getCode({ address: HUB.HUB_MAINNET }))?.length > 2, HUB.HUB_MAINNET);

// ═══ Starknet: mainnet fork ═══
const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5084/rpc";
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), key: accts[i].private_key, a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [platform, pusher, guardian, creatorSn, trader] = [0, 1, 2, 3, 4].map(mk);
const scall = async (to, fn, cd = []) => provider.callContract({ contractAddress: to, entrypoint: fn, calldata: cd.map((x) => num.toHex(BigInt(x))) });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const sexec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to, entrypoint: c.fn, calldata: c.cd.map((x) => num.toHex(BigInt(x))) })));
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc, h: r.transaction_hash };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const mintFri = async (addr, amount) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: `{"jsonrpc":"2.0","id":1,"method":"devnet_mint","params":{"address":"${addr}","amount":${amount},"unit":"FRI"}}` })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); };
const WM = SNW.STARKNET_WARP.mainnet;
const STRK = WM.strk;
const NOOP_ISM = "0x00f03447966e8d9b740e0b1a36761df5913ef8320057885b45082e15ab6820e5";
const OUT = `${WEB}/cairo/oracle_pool/target/dev`;
const extClass = await (async () => {
  const contract = json.parse(fs.readFileSync(`${OUT}/oracle_pool_UniOracleExtension.contract_class.json`, "utf8"));
  const casm = json.parse(fs.readFileSync(`${OUT}/oracle_pool_UniOracleExtension.compiled_contract_class.json`, "utf8"));
  const ch = hash.computeContractClassHash(contract);
  const known = await raw("starknet_getClass", { block_id: "latest", class_hash: ch }).then(() => true).catch(() => false);
  if (!known) { const r = await platform.a.declare({ contract, casm }); await provider.waitForTransaction(r.transaction_hash); }
  return ch;
})();

// the copy: Hyperlane's synthetic class, deployed with the noop ISM (fork-only), enrolled with the Arc router the hub
// will deploy for this spec (its CREATE2 address), then the route on Arc enrolls the copy
const salt = "0x" + BigInt(Date.now()).toString(16);
const META = { name: await arc.readContract({ address: TOKEN, abi: parseAbi(["function name() view returns (string)"]), functionName: "name" }), symbol: await arc.readContract({ address: TOKEN, abi: parseAbi(["function symbol() view returns (string)"]), functionName: "symbol" }), decimals: 18 };
const ctor = SNW.copyCtor("mainnet", META, platform.addr);
ctor[ctor.length - 2] = NOOP_ISM;
const dep = await platform.a.deploy({ classHash: WM.syntheticClass, constructorCalldata: ctor, salt, unique: true });
await provider.waitForTransaction(dep.transaction_hash);
const copy = "0x" + BigInt(dep.contract_address[0]).toString(16).padStart(64, "0");
const spec = { home: 5042, homeToken: CORE.toBytes32(TOKEN), deployer: creator.address, name: META.name, symbol: META.symbol, decimals: 18, evm: [5042], ext: [{ domain: WM.domain, router: SNW.starknetRouter(copy), gas: SNW.GAS_TO_STARKNET }] };
const arcRouter = CORE.hubRouterAddress(spec, 5042, ARC_MAILBOX, HUB.HUB_MAINNET, HYP.HYP_COLLATERAL_CODE, HYP.HYP_SYNTHETIC_CODE);
const en = await sexec(platform, [{ to: copy, fn: "enroll_remote_routers", cd: [1, 5042, 1, ...E.u256(BigInt(arcRouter))] }]);
if (!en.ok) throw new Error("copy enroll failed " + en.reason.slice(-200));
await arcSend(creator, { address: HUB.HUB_MAINNET, abi: HUB.HUB_ABI, functionName: "deployRoute", args: [HYP.HYP_COLLATERAL_CODE, HYP.HYP_SYNTHETIC_CODE, spec], gas: 12_000_000n });
check("1 the token's route: the creator turned Arc on (Hyperlane collateral router via the hub), Starknet's copy enrolled both ways",
  (await arc.getCode({ address: arcRouter }))?.length > 2 && u256(await scall(copy, "routers", [5042])) === BigInt(arcRouter), `router ${arcRouter}, copy ${copy}`);

// relayer stand-in: Arc's Mailbox Dispatch(sender, destination, recipient, message) into Starknet's Mailbox.process()
const MB = parseAbi(["event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)"]);
let relayedFrom = await arc.getBlockNumber();
const relayed = [];
async function relay() {
  const head = await arc.getBlockNumber();
  if (head < relayedFrom) return;
  const logs = await arc.getLogs({ address: ARC_MAILBOX, fromBlock: relayedFrom, toBlock: head });
  relayedFrom = head + 1n;
  for (const l of parseEventLogs({ abi: MB, logs, eventName: "Dispatch" })) {
    if (Number(l.args.destination) !== WM.domain) continue;
    const m = Buffer.from(l.args.message.slice(2), "hex");
    const nonce = m.readUInt32BE(1), origin = m.readUInt32BE(5), sender = BigInt("0x" + m.subarray(9, 41).toString("hex"));
    const dest = m.readUInt32BE(41), recipient = BigInt("0x" + m.subarray(45, 77).toString("hex")), body = m.subarray(77);
    const words = []; for (let i = 0; i < body.length; i += 16) words.push("0x" + Buffer.concat([body.subarray(i, i + 16), Buffer.alloc(Math.max(0, i + 16 - body.length))]).toString("hex"));
    const r = await sexec(platform, [{ to: WM.mailbox, fn: "process", cd: [0, 0, m[0], nonce, origin, ...E.u256(sender), dest, ...E.u256(recipient), body.length, words.length, ...words] }]);
    relayed.push({ ok: r.ok, reason: r.reason.slice(-200) });
  }
}

// keeper stand-in: one push (Arc's layout ±3 words, fee hook bps, price; the rate at STRK $0.044)
const RATE = 44_000n * 10n ** 18n; // raw USDC (6 dp) per 1e18 fri, scaled 1e18
const wordOf = (tick) => { let c = Math.trunc(tick / ts); if (tick < 0 && tick % ts !== 0) c--; return c >> 8; };
async function push(ext) {
  await raw("devnet_createBlock");
  const s = await arcSlot();
  const w0 = wordOf(s.tick), top = Math.trunc(887272 / ts) >> 8;
  const lo = Math.max(-top - 1, w0 - 3), hi = Math.min(top, w0 + 3);
  const words = [], bits = [], ticks = [], nets = [];
  for (let w = lo; w <= hi; w++) {
    const b = await arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getTickBitmap", args: [poolId, w] });
    words.push(w); bits.push(b);
    for (let i = 0; i < 256; i++) if ((b >> BigInt(i)) & 1n) { const t = (w * 256 + i) * ts; ticks.push(t); nets.push((await arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getTickLiquidity", args: [poolId, t] }))[1]); }
  }
  const f = BigInt((await scall(ext, "fills"))[0]);
  const P = 2n ** 251n + 17n * 2n ** 192n + 1n, fe = (v) => (BigInt(v) < 0n ? P + BigInt(v) : BigInt(v));
  return sexec(pusher, [
    { to: ext, fn: "push_layout", cd: [ts, tokenIs0 ? 1 : 0, fe(lo), fe(hi), words.length, ...words.map(fe), bits.length, ...bits.flatMap((b) => E.u256(b)), ticks.length, ...ticks.map(fe), nets.length, ...nets.map(fe)] },
    { to: ext, fn: "push_fees", cd: [pb, cb, ps, cs] },
    { to: ext, fn: "push_price", cd: [...E.u256(s.sp), fe(s.tick), s.L, f, ...E.u256(RATE), 0] },
  ]);
}

// ═══ the order, paid, and the job with the server's own drivers ═══
const quote = S.quoteStarknetSetup({ strkUsd: 0.044, inventoryUsd: 20, pushDays: 7 });
const pay = await arcSend(creator, { address: USDC, abi: erc20Abi, functionName: "transfer", args: [setupAcct.address, BigInt(quote.usdc6)] });
const order = {
  net: "mainnet", home: 5042, token: TOKEN.toLowerCase(), copy, creator: creator.address, creatorStarknet: creatorSn.addr, payTx: pay.h,
  fee: { buyBps: 50, sellBps: 30, creatorShareBps: 4000 }, inventoryUsd: quote.inventoryUsd, pushDays: quote.pushDays, quote,
  homeDomain: 5042, tokenUsd, quoteDecimals: 6, homeKey: { ...key, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) }, arcSideBps: Math.max(Number(pb + cb), Number(ps + cs)),
};
const registry = [];
// the keeper's /health, stubbed: the market reads halted until the test says the keeper vouches for its push
const health = { markets: [] };
const { createServer } = await import("node:http");
const hs = createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify(health)); }).listen(0, "127.0.0.1");
await new Promise((r) => hs.once("listening", r));
process.on("exit", () => hs.close());
const drivers = D.setupDrivers({
  keeperHealthUrl: `http://127.0.0.1:${hs.address().port}/health`,
  home: { chainId: 5042, rpc: arcRpc, key: setupKey, usdc: USDC, permit2: PERMIT2, router: UR, routerV2: true, poolKey: async () => ({ ...key, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) }) },
  starknet: { net: WM, rpc: DEV, account: platform.addr, key: platform.key, extClass, pusher: pusher.addr, guardian: guardian.addr },
  register: async (e) => { registry.push({ status: e.status, ext: e.ext }); },
});
let job = S.newSetupJob(order);
const saves = [];
const runOpts = { save: async (j) => { saves.push(j); }, waitMs: 4_000, pollMs: 1_000 };
const ext = drivers.extAddress(order);

// fail-safe first: the platform's Starknet account has no STRK for the inventory -> `strk` fails, market paused, unlisted
const platStrk = u256(await scall(STRK, "balance_of", [platform.addr]));
const sink = mk(4);
await sexec(platform, [{ to: STRK, fn: "transfer", cd: [sink.addr, ...E.u256(platStrk - 5n * 10n ** 18n)] }]); // keep gas only
for (let i = 0; i < 12 && S.setupStatus(job) === "running" && S.nextSetupStep(job) !== "strk"; i++) { job = await S.runSetup(job, drivers, runOpts); await relay(); }
job = await S.runSetup(job, drivers, runOpts);
check("2 a failing step (no STRK for the inventory) stops the job: market deployed but PAUSED, not registered, error shown",
  job.steps.strk.state === "failed" && BigInt((await scall(ext, "paused"))[0]) === 1n && registry.length === 0 && /./.test(job.steps.strk.error ?? ""),
  `${job.steps.strk.error?.slice(0, 80)}`);
check("3 steps before it are done in order: paid, copy, deployed paused, bought on Arc, moved to Starknet (relayed through the real Mailbox)",
  ["pay", "copy", "deploy", "buy", "move"].every((s) => job.steps[s].state === "done") && relayed.length > 0 && relayed.every((r) => r.ok),
  `relayed ${relayed.length}, tokens on the market ${u256(await scall(copy, "balance_of", [ext]))}`);

// resume after funding: everything after `strk`, then waiting for the keeper's push
await mintFri(platform.addr, (10n ** 24n).toString());
// a failed job waits out its backoff (a poll never re-sends at once); the same job a minute later:
const held = await S.runSetup(job, drivers, runOpts);
check("3b a retry right after the failure is held by the backoff (nothing sent)", held.steps.strk.state === "failed" && held.retryAt > Date.now());
job = { ...held, retryAt: 0 };
job = await S.runSetup(job, drivers, runOpts);
check("4 resumed: STRK inventory in, path A opened, registered 'awaiting-push', still PAUSED until the price is live",
  ["strk", "open", "register"].every((s) => job.steps[s].state === "done") && job.steps.live.state !== "done" && registry.at(-1)?.status === "awaiting-push" && BigInt((await scall(ext, "paused"))[0]) === 1n);
const pr = await push(ext);
check("5 the keeper's first push lands (pusher role = the configured pusher)", pr.ok, pr.reason.slice(-120));
health.markets = [{ pool: ext, halted: true, state: "halted", lastPush: { confirmed: true } }]; // e.g. a leaked pusher's push
job = await S.runSetup(job, drivers, runOpts);
check("5b a fresh push while the keeper reports the market halted: still PAUSED, not live", job.steps.live.state !== "done" && BigInt((await scall(ext, "paused"))[0]) === 1n && registry.at(-1)?.status === "awaiting-push");
health.markets = [{ pool: ext, halted: false, state: "ok", lastPush: { confirmed: true } }];
if (!(await drivers.pushFresh(ext))) await push(ext); // the hold may have outlasted the push's freshness window
job = await S.runSetup(job, drivers, runOpts);
check("6 live: unpaused only after the fresh push; registry 'live'; job done", S.setupStatus(job) === "done" && BigInt((await scall(ext, "paused"))[0]) === 0n && registry.at(-1)?.status === "live");

// the market as built
const roles = await scall(ext, "roles");
const ef = await scall(ext, "extra_fees");
const lim = await scall(ext, "limits");
const wantL = S.setupLimits({ inventoryUsd: order.inventoryUsd, tokenUsd, strkUsd: order.quote.strkUsd });
const own = await scall(ext, "owner");
check("7 roles: owner + treasury = the platform's account, pusher/guardian/keeper = the configured keeper keys",
  BigInt(own[0]) === BigInt(platform.addr) && BigInt(roles[0]) === BigInt(pusher.addr) && BigInt(roles[1]) === BigInt(guardian.addr) && BigInt(roles[2]) === BigInt(guardian.addr) && BigInt(roles[3]) === BigInt(platform.addr));
check("8 fees = the creator's choice (extra on top of Arc's), platform/creator recipients", BigInt(ef[0]) === 50n && BigInt(ef[1]) === 30n && BigInt(ef[2]) === 4000n && BigInt(ef[3]) === BigInt(platform.addr) && BigInt(ef[4]) === BigInt(creatorSn.addr));
check("9 limits sized off the inventory in STRK ($10 a fill, $20 an hour, max_age 600)", BigInt(lim[2]) === wantL.maxFillQuote && BigInt(lim[4]) === wantL.windowQuoteOut && BigInt(lim[6]) === 600n);
const extTok = u256(await scall(copy, "balance_of", [ext])), extStrk = u256(await scall(STRK, "balance_of", [ext]));
check("10 inventory: ~$20 of tokens bought on Arc and moved, ~$20 of STRK", Number(extTok) / 1e18 * tokenUsd > 19 && Number(extTok) / 1e18 * tokenUsd < 20.5 && extStrk === drivers.strkTarget(order),
  `${(Number(extTok) / 1e18 * tokenUsd).toFixed(2)} USD of tokens, ${(Number(extStrk) / 1e18).toFixed(1)} STRK`);
check("11 path A's Ekubo pool is open on the market", await drivers.pathAOpen(ext));

// idempotent: running a finished job sends nothing
const n0 = [await raw("starknet_getNonce", { block_id: "latest", contract_address: platform.addr }), await arc.getTransactionCount({ address: setupAcct.address })];
job = await S.runSetup(job, drivers, runOpts);
const n1 = [await raw("starknet_getNonce", { block_id: "latest", contract_address: platform.addr }), await arc.getTransactionCount({ address: setupAcct.address })];
check("12 re-running the finished job sends nothing on either chain", JSON.stringify(n0) === JSON.stringify(n1));

// a real trade on the new market (a $1 STRK buy), then the guardian's pause
await mintFri(trader.addr, (10n ** 24n).toString());
const strkIn = 22n * 10n ** 18n;
const tr = await sexec(trader, [{ to: STRK, fn: "approve", cd: [ext, ...E.u256(strkIn)] }, { to: ext, fn: "trade", cd: [1, 1, ...E.u256(strkIn), ...E.u256(0n), trader.addr] }]);
const got = u256(await scall(copy, "balance_of", [trader.addr]));
check("13 a real buy on the new market fills (~$1 of STRK -> tokens)", tr.ok && got > 0n, tr.ok ? `${(Number(got) / 1e18).toFixed(0)} tokens` : tr.reason.slice(-160));
const gp = await sexec(guardian, [{ to: ext, fn: "pause", cd: [] }]);
const tr2 = await sexec(trader, [{ to: STRK, fn: "approve", cd: [ext, ...E.u256(strkIn)] }, { to: ext, fn: "trade", cd: [1, 1, ...E.u256(strkIn), ...E.u256(0n), trader.addr] }]);
check("14 the guardian's pause works and refuses trades", gp.ok && !tr2.ok && /Paused|paused/i.test(tr2.reason + Buffer.from(tr2.reason).toString()), gp.reason.slice(-80));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
fs.writeFileSync(`${CONTRACTS}/crosschain/starknet-setup-fork.json`, JSON.stringify({ at: new Date().toISOString(), ext, copy, arcRouter, steps: job.steps, results }, big, 2) + "\n");
process.exit(failed.length ? 1 : 0);
