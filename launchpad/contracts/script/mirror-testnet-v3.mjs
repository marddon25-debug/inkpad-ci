// Testnet deployment of UniPad mirrors v3 on top of v2 (the hubs, vaults and relay stay):
//   - MirrorOracle: an on-chain USD price for every Uni mirror (+ Chainlink-shaped feeds)
//   - MirrorDesk v5: fills only within the oracle band, under per-mirror and desk-wide USDC limits
//   - MirrorPegKeeper: Uni/USDC pools on Arc's real Uniswap v4 PoolManager, held to the oracle
// The v2 desk's inventory moves to the v5 desk (and a slice of it into the pools). Resumable:
// progress in solana/.devnet/mirror2/state.json under `v3`.
//
//   node script/mirror-testnet-v3.mjs            (needs the app's board at MIRROR_BOARD_URL for prices)
// Key: arcns/contracts/.env.testnet.local (Arc testnet; owner, guardian and price reporter here).
// Build first: forge build && FOUNDRY_PROFILE=v4 forge build src/v4/MirrorPegKeeper.sol
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, http, parseAbi, getAddress } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const ARC = { id: 5042002, rpc: process.env.ARC_TESTNET_RPC_URL || "https://rpc.testnet.arc.network" };
const USDC = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951"; // Uniswap v4 (same address as Arc mainnet)
const BOARD = process.env.MIRROR_BOARD_URL || "http://localhost:3171/api/mirror/board?chainId=5042002";
/** Pools on testnet (USDC there is scarce): a few stocks from each reserve. */
const POOLS = ["TSLA", "NVDA", "CRCL", "ORCL"];
const POOL_USDC = 600_000n; // 0.60 USDC per pool side
const POOL_FEE = 500; // 0.05%
const TICK_SPACING = 10;
const RANGE_TICKS = 2230; // about +-25% around the oracle price
const HEARTBEAT = 6 * 3600; // testnet: the reporter refreshes well inside this
const GAS_RESERVE = 1_000_000_000_000_000_000n; // keep 1 USDC (18 dp native) for gas + the reporter

const stateFile = path.join(contracts, "solana/.devnet/mirror2/state.json");
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.v3 ??= {};
const v3 = st.v3;
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 1));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const arcKey = readFileSync(path.resolve(contracts, "../../arcns/contracts/.env.testnet.local"), "utf8").match(/^PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const acct = privateKeyToAccount(arcKey);
const chain = { id: ARC.id, name: "Arc testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC.rpc] } } };
const pub = createPublicClient({ chain, transport: http(ARC.rpc) });
const wal = createWalletClient({ account: acct, chain, transport: http(ARC.rpc) });
const art = (dir, file, name) => JSON.parse(readFileSync(path.join(contracts, dir, file, `${name}.json`), "utf8"));
const oracleArt = art("out", "MirrorOracle.sol", "MirrorOracle");
const deskArt = art("out", "MirrorDesk.sol", "MirrorDesk");
const keeperArt = art("out-v4", "MirrorPegKeeper.sol", "MirrorPegKeeper");
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function decimals() view returns (uint8)"]);

async function deploy(a, args) {
  const h = await wal.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(`deploy reverted ${h}`);
  return getAddress(r.contractAddress);
}
async function call(address, abi, functionName, args = []) {
  const h = await wal.writeContract({ address, abi, functionName, args });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(`${functionName} reverted ${h}`);
  return r;
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

// ---------------------------------------------------------------- what's listed
const tokens = []; // { sym, token, decimals, source }
for (const [src, set] of [["solana", st.sol], ["robinhood", st.rh]]) {
  for (const [sym, s] of Object.entries(set)) if (s.token && s.minted) tokens.push({ sym, token: getAddress(s.token), source: src });
}
for (const t of tokens) t.decimals = Number(await read(t.token, erc20, "decimals"));
const addrs = tokens.map((t) => t.token);
log(tokens.length, "mirrors on Arc testnet");

const board = await fetch(BOARD, { signal: AbortSignal.timeout(90_000) }).then((r) => r.json());
const priceOf = new Map(board.rows.map((r) => [getAddress(r.token), r.rawPriceUsd]));
const e8 = (p) => BigInt(Math.round(p * 1e8));

// ---------------------------------------------------------------- oracle
if (!v3.oracle) { v3.oracle = await deploy(oracleArt, [acct.address, acct.address, acct.address]); save(); log("MirrorOracle", v3.oracle); }
if (!v3.configured) { await call(v3.oracle, oracleArt.abi, "configure", [addrs, HEARTBEAT]); v3.configured = true; save(); log("feeds configured"); }
if (!v3.pushed) {
  const live = tokens.filter((t) => priceOf.get(t.token) > 0);
  const now = BigInt(Math.floor(Date.now() / 1000) - 5);
  // a feed's first price comes from the guardian (the reporter can only move it within bounds after)
  await call(v3.oracle, oracleArt.abi, "confirmPrices", [live.map((t) => t.token), live.map((t) => e8(priceOf.get(t.token))), live.map(() => now)]);
  v3.pushed = true; save(); log("first prices confirmed:", live.length);
}
v3.feeds ??= {};
for (const sym of POOLS) {
  const t = tokens.find((x) => x.sym === sym);
  if (!t || v3.feeds[sym]) continue;
  await call(v3.oracle, oracleArt.abi, "deployFeed", [t.token, `Uni${sym} / USD`]);
  v3.feeds[sym] = await read(v3.oracle, oracleArt.abi, "feedOf", [t.token]); save(); log("feed", sym, v3.feeds[sym]);
}

// ---------------------------------------------------------------- desk v5
const oldDesk = getAddress(st.desk);
if (!v3.desk) {
  const [signer, feeTo, feeBps] = await Promise.all(["quoteSigner", "feeRecipient", "feeBps"].map((f) => read(oldDesk, deskArt.abi, f)));
  v3.desk = await deploy(deskArt, [USDC, [st.hubSol, st.hubEvm], acct.address, signer, feeTo, feeBps, v3.oracle]);
  save(); log("MirrorDesk v5", v3.desk);
}
if (!v3.limits) {
  await call(v3.desk, deskArt.abi, "setTokenLimit", [addrs, 5_000_000_000n, 250_000n]); // $5k at once, +$21.6k/day
  await call(v3.desk, deskArt.abi, "setDeskLimit", [50_000_000_000n, 2_000_000n]); // $50k at once, +$172.8k/day
  v3.limits = true; save(); log("desk limits set");
}
if (!v3.open) {
  const open = [];
  for (const t of tokens) if (await read(oldDesk, deskArt.abi, "open", [t.token])) open.push(t.token);
  if (open.length) await call(v3.desk, deskArt.abi, "setOpen", [open, true]);
  v3.open = open.length; save(); log("open (no attestation):", open.length);
}

// ---------------------------------------------------------------- keeper + pools
if (!v3.keeper) {
  v3.keeper = await deploy(keeperArt, [POOL_MANAGER, USDC, v3.oracle, acct.address, acct.address]);
  save(); log("MirrorPegKeeper", v3.keeper);
}
if (!v3.keeperCfg) {
  await call(v3.keeper, keeperArt.abi, "setParams", [30, 2_000_000_000n]); // act past 0.30%, <= $2k a call
  await call(v3.keeper, keeperArt.abi, "setFlowLimit", [20_000_000_000n, 250_000n]);
  v3.keeperCfg = true; save();
}

// ---------------------------------------------------------------- move the v2 desk's inventory
v3.moved ??= {};
for (const t of tokens) {
  if (v3.moved[t.sym]) continue;
  const bal = await read(t.token, erc20, "balanceOf", [oldDesk]);
  if (bal > 0n) await call(oldDesk, deskArt.abi, "withdraw", [t.token, acct.address, bal]);
  // a pool asset keeps 25% for its pool; everything else goes to the new desk
  const keep = POOLS.includes(t.sym) ? bal / 4n : 0n;
  if (keep > 0n) await call(t.token, erc20, "transfer", [v3.keeper, keep]);
  if (bal - keep > 0n) await call(t.token, erc20, "transfer", [v3.desk, bal - keep]);
  v3.moved[t.sym] = bal.toString(); save(); log("moved", t.sym, bal.toString());
}
if (!v3.usdcMoved) {
  const bal = await read(USDC, erc20, "balanceOf", [oldDesk]);
  if (bal > 0n) await call(oldDesk, deskArt.abi, "withdraw", [USDC, acct.address, bal]);
  v3.usdcMoved = bal.toString(); save(); log("desk USDC withdrawn", bal.toString());
}

// ---------------------------------------------------------------- pools
const Q96 = 2n ** 96n;
const sqrtAt = (tick) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 48)) * 2n ** 48n; // ~1e-14 relative: fine for sizing
const tickOf = (sqrtP) => Math.floor(Math.log((Number(sqrtP) / 2 ** 96) ** 2) / Math.log(1.0001));
v3.pools ??= {};
for (const sym of POOLS) {
  const t = tokens.find((x) => x.sym === sym);
  if (!t || v3.pools[sym]?.liquidity) continue;
  v3.pools[sym] ??= {};
  if (!v3.pools[sym].market) { await call(v3.keeper, keeperArt.abi, "setMarket", [t.token, POOL_FEE, TICK_SPACING]); v3.pools[sym].market = true; save(); }
  if (!v3.pools[sym].init) { await call(v3.keeper, keeperArt.abi, "initializePool", [t.token]); v3.pools[sym].init = true; save(); log(sym, "pool opened at the oracle price"); }
  const [sqrtP] = await read(v3.keeper, keeperArt.abi, "targetSqrtPrice", [t.token]);
  const [, tokenIs0] = await read(v3.keeper, keeperArt.abi, "marketOf", [t.token]);
  const tick = tickOf(sqrtP);
  const lo = Math.floor((tick - RANGE_TICKS) / TICK_SPACING) * TICK_SPACING;
  const hi = Math.ceil((tick + RANGE_TICKS) / TICK_SPACING) * TICK_SPACING;
  const sA = sqrtAt(lo), sB = sqrtAt(hi);
  // USDC for this pool: from the deployer, keeping the gas reserve
  if (!v3.pools[sym].funded) {
    const native = await pub.getBalance({ address: acct.address });
    if (native - POOL_USDC * 10n ** 12n < GAS_RESERVE) { log("not enough USDC left for", sym, "pool"); break; }
    await call(USDC, erc20, "transfer", [v3.keeper, POOL_USDC]);
    v3.pools[sym].funded = true; save();
  }
  const tokBal = await read(t.token, erc20, "balanceOf", [v3.keeper]);
  const [amt0, amt1] = tokenIs0 ? [tokBal, POOL_USDC] : [POOL_USDC, tokBal];
  const L0 = (amt0 * ((sqrtP * sB) / Q96)) / (sB - sqrtP);
  const L1 = (amt1 * Q96) / (sqrtP - sA);
  const L = ((L0 < L1 ? L0 : L1) * 98n) / 100n;
  await call(v3.keeper, keeperArt.abi, "modifyLiquidity", [t.token, lo, hi, L]);
  v3.pools[sym] = { ...v3.pools[sym], lo, hi, liquidity: L.toString() }; save();
  log(sym, "liquidity", L.toString(), "ticks", lo, hi);
}

// The rest of the freed USDC funds the new desk (sells pay out USDC), above the gas reserve.
if (!v3.deskFunded) {
  const native = await pub.getBalance({ address: acct.address });
  const spare = native > GAS_RESERVE ? (native - GAS_RESERVE) / 10n ** 12n : 0n;
  if (spare > 0n) await call(USDC, erc20, "transfer", [v3.desk, spare]);
  v3.deskFunded = spare.toString(); save(); log("desk USDC", spare.toString());
}

// ---------------------------------------------------------------- app view
const appFile = path.join(web, "lib/generated/mirrors-testnet.json");
const app = JSON.parse(readFileSync(appFile, "utf8"));
app.desk = v3.desk;
app.oracle = v3.oracle;
app.keeper = v3.keeper;
app.poolManager = getAddress(POOL_MANAGER);
app.legacyDesks = [oldDesk];
writeFileSync(appFile, JSON.stringify(app, null, 1) + "\n");
log("app view updated: desk v5, oracle, keeper");
