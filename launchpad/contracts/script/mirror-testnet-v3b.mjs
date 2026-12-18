// Testnet: move the v3 deployment onto the review-fixed oracle and keeper (2026-10-27 v3 review):
// pull the old keeper's pool liquidity and balances, deploy MirrorOracle (first prices by the
// guardian, skip-not-revert pushes, two-window + daily bounds) and MirrorPegKeeper (adds only on
// peg, squatted pools tolerated), point desk v5 at the new oracle, re-add the same pools.
// Resumable: state under `v3b` in solana/.devnet/mirror2/state.json. Testnet only.
//   node script/mirror-testnet-v3b.mjs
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

const RPC = process.env.ARC_TESTNET_RPC_URL || "https://rpc.testnet.arc.network";
const USDC = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const BOARD = process.env.MIRROR_BOARD_URL || "http://localhost:3171/api/mirror/board?chainId=5042002";
const POOL_FEE = 500, TICK_SPACING = 10, HEARTBEAT = 6 * 3600;

const stateFile = path.join(contracts, "solana/.devnet/mirror2/state.json");
const st = JSON.parse(readFileSync(stateFile, "utf8"));
const v3 = st.v3;
st.v3b ??= {};
const b = st.v3b;
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 1));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const key = readFileSync(path.resolve(contracts, "../../arcns/contracts/.env.testnet.local"), "utf8").match(/^PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const acct = privateKeyToAccount(key);
const chain = { id: 5042002, name: "Arc testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const wal = createWalletClient({ account: acct, chain, transport: http(RPC) });
const art = (dir, file, name) => JSON.parse(readFileSync(path.join(contracts, dir, file, `${name}.json`), "utf8"));
const oracleArt = art("out", "MirrorOracle.sol", "MirrorOracle");
const deskArt = art("out", "MirrorDesk.sol", "MirrorDesk");
const keeperArt = art("out-v4", "MirrorPegKeeper.sol", "MirrorPegKeeper");
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
async function deploy(a, args) {
  const r = await pub.waitForTransactionReceipt({ hash: await wal.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args }) });
  if (r.status !== "success") throw new Error("deploy reverted");
  return getAddress(r.contractAddress);
}
async function call(address, abi, functionName, args = []) {
  const h = await wal.writeContract({ address, abi, functionName, args });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(`${functionName} reverted ${h}`);
}
const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

const tokens = [];
for (const [src, set] of [["solana", st.sol], ["robinhood", st.rh]]) for (const [sym, s] of Object.entries(set)) if (s.token && s.minted) tokens.push({ sym, token: getAddress(s.token) });
const poolSyms = Object.keys(v3.pools);

// 1. empty the old keeper
b.pulled ??= {};
for (const sym of poolSyms) {
  const p = v3.pools[sym], t = tokens.find((x) => x.sym === sym);
  if (b.pulled[sym] || !p.liquidity) continue;
  await call(v3.keeper, keeperArt.abi, "modifyLiquidity", [t.token, p.lo, p.hi, -BigInt(p.liquidity)]);
  for (const a of [t.token, USDC]) {
    const bal = await read(a, erc20, "balanceOf", [v3.keeper]);
    if (bal > 0n) await call(v3.keeper, keeperArt.abi, "withdraw", [a, acct.address, bal]);
  }
  b.pulled[sym] = true; save(); log("pulled", sym, "from the old keeper");
}

// 2. the fixed oracle, first prices by the guardian
const board = await fetch(BOARD, { signal: AbortSignal.timeout(90_000) }).then((r) => r.json());
const price = new Map(board.rows.map((r) => [getAddress(r.token), r.rawPriceUsd]));
if (!b.oracle) { b.oracle = await deploy(oracleArt, [acct.address, acct.address, acct.address]); save(); log("MirrorOracle (fixed)", b.oracle); }
if (!b.configured) { await call(b.oracle, oracleArt.abi, "configure", [tokens.map((t) => t.token), HEARTBEAT]); b.configured = true; save(); }
if (!b.confirmed) {
  const live = tokens.filter((t) => price.get(t.token) > 0);
  const now = BigInt(Math.floor(Date.now() / 1000) - 5);
  await call(b.oracle, oracleArt.abi, "confirmPrices", [live.map((t) => t.token), live.map((t) => BigInt(Math.round(price.get(t.token) * 1e8))), live.map(() => now)]);
  b.confirmed = live.length; save(); log("first prices confirmed:", live.length);
}
b.feeds ??= {};
for (const sym of poolSyms) {
  const t = tokens.find((x) => x.sym === sym);
  if (b.feeds[sym]) continue;
  await call(b.oracle, oracleArt.abi, "deployFeed", [t.token, `Uni${sym} / USD`]);
  b.feeds[sym] = await read(b.oracle, oracleArt.abi, "feedOf", [t.token]); save();
}
if (!b.deskRepointed) { await call(v3.desk, deskArt.abi, "setOracle", [b.oracle, 300]); b.deskRepointed = true; save(); log("desk v5 -> fixed oracle"); }

// 3. the fixed keeper, same pools
if (!b.keeper) { b.keeper = await deploy(keeperArt, [POOL_MANAGER, USDC, b.oracle, acct.address, acct.address]); save(); log("MirrorPegKeeper (fixed)", b.keeper); }
if (!b.keeperCfg) {
  await call(b.keeper, keeperArt.abi, "setParams", [30, 2_000_000_000n]);
  await call(b.keeper, keeperArt.abi, "setFlowLimit", [20_000_000_000n, 250_000n]);
  b.keeperCfg = true; save();
}
b.pools ??= {};
for (const sym of poolSyms) {
  const old = v3.pools[sym], t = tokens.find((x) => x.sym === sym);
  if (b.pools[sym]?.liquidity) continue;
  b.pools[sym] ??= {};
  if (!b.pools[sym].market) {
    await call(b.keeper, keeperArt.abi, "setMarket", [t.token, POOL_FEE, TICK_SPACING]);
    await call(b.keeper, keeperArt.abi, "initializePool", [t.token]); // the pool exists: a no-op
    b.pools[sym].market = true; save();
  }
  if (!b.pools[sym].funded) {
    const tb = await read(t.token, erc20, "balanceOf", [acct.address]);
    await call(t.token, erc20, "transfer", [b.keeper, tb]);
    await call(USDC, erc20, "transfer", [b.keeper, 600_000n]);
    b.pools[sym].funded = true; save();
  }
  // the pool sat on the old oracle; re-peg it (empty now: free) before the add, which needs the peg
  try { await call(b.keeper, keeperArt.abi, "rebalance", [t.token]); } catch (e) { log(sym, "already on peg"); }
  await call(b.keeper, keeperArt.abi, "modifyLiquidity", [t.token, old.lo, old.hi, (BigInt(old.liquidity) * 95n) / 100n]);
  b.pools[sym] = { ...b.pools[sym], lo: old.lo, hi: old.hi, liquidity: ((BigInt(old.liquidity) * 95n) / 100n).toString() }; save();
  log(sym, "pool re-added under the fixed keeper");
}

const appFile = path.join(web, "lib/generated/mirrors-testnet.json");
const app = JSON.parse(readFileSync(appFile, "utf8"));
app.oracle = b.oracle;
app.keeper = b.keeper;
writeFileSync(appFile, JSON.stringify(app, null, 1) + "\n");
log("app view: fixed oracle + keeper");
