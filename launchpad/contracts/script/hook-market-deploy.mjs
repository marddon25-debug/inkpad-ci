// Deploys ONE token's v4 market on a non-home EVM chain (Robinhood): UniOracleHook (src/crosschain/UniOracleHook.sol)
// at a mined address via the deterministic deployer, its pool on the canonical PoolManager, the roles (UniPad's pusher,
// keeper, guardian, treasury), the creator's extra fee chosen at launch (lib/multichain/marketFee.ts: on top of home's,
// the floor) and the opening inventory. Dry run unless LIVE=1. Prints the ORACLE_POOLS entry to add (with `keeper`).
//   HOOK_ARTIFACTS=<forge out with UniOracleHook> HOOK_MARKET_CONFIG=<json> OWNER_KEY_FILE=<0600 key file> [LIVE=1] \
//     node script/hook-market-deploy.mjs
// Config: { chainId, rpc, poolManager? (default PM; Elysium: 0x06c63714fbf1f5753017123e2fcfdede4540b2c4), copy, router, routerKind ("universal" | "test"), testnet, pusher, keeper, guardian, treasury,
//           arcKeeper (the Arc address that replays fills: ORACLE_POOLS `keeper`), home, homeToken, native,
//           limits: { minFillQuote, maxFillTokens, maxFillQuote, windowTokensOut, windowQuoteOut, window, maxAge },
//           extraFees: { buyBps, sellBps, creatorShareBps }, platform, creator, inventory: { tokens, wei }, out }
// Rerunnable: an existing hook / pool / matching fee is kept, inventory is topped up to the target (never doubled), and
// the deploy block comes from `out` (written on the first run).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(here, "../../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, http, parseAbi, erc20Abi, encodeDeployData, getContractAddress, keccak256, concat, pad, toHex, maxUint256 } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

export const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951"; // the same PoolManager address on Robinhood + Arc
export const DD = "0x4e59b44847b379578588920cA78FbF26c0B4956C"; // deterministic deployer
const FLAGS = (1n << 13n) | (1n << 11n) | (1n << 7n) | (1n << 3n); // beforeInitialize, beforeAddLiquidity, beforeSwap, beforeSwapReturnDelta
const HOOK_X = parseAbi([
  "function initialize((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, uint160 sqrtPriceX96) returns (int24)",
  "function setRoles(address pusher, address keeper, address guardian, address treasury)",
  "function setExtraFees(uint16 buyBps, uint16 sellBps, uint16 creatorShareBps, address platform, address creator)",
  "function deposit(address c, uint256 amount) payable",
  "function extraFees() view returns (uint16, uint16, uint16)",
  "function owner() view returns (address)",
  "function inventory() view returns (uint256 tokens, uint256 quoteAmt)",
  "function fills() view returns (uint64)",
]);

/** the salt whose CREATE2 address carries exactly the hook's flags (1 in 16,384 tries on average) */
export function mineHook(init) {
  const ih = keccak256(init);
  for (let i = 0n; ; i++) {
    const salt = pad(toHex(i), { size: 32 });
    const addr = getContractAddress({ from: DD, salt, bytecodeHash: ih, opcode: "CREATE2" });
    if ((BigInt(addr) & 0x3fffn) === FLAGS) return { salt, addr };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = JSON.parse(readFileSync(process.env.HOOK_MARKET_CONFIG, "utf8"));
  const live = process.env.LIVE === "1";
  const km = readFileSync(process.env.OWNER_KEY_FILE, "utf8").match(/(?:0x)?([0-9a-fA-F]{64})/);
  if (!km) throw new Error("OWNER_KEY_FILE holds no 32-byte hex key");
  const owner = privateKeyToAccount(`0x${km[1]}`);
  if (live && !cfg.router) throw new Error("config.router is required (the trade card swaps through it)");
  const art = JSON.parse(readFileSync(path.join(process.env.HOOK_ARTIFACTS, "UniOracleHook.sol/UniOracleHook.json"), "utf8"));
  const chain = defineChain({ id: cfg.chainId, name: String(cfg.chainId), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpc] } } });
  const pub = createPublicClient({ chain, transport: http(cfg.rpc, { retryCount: 4, retryDelay: 800 }) });
  const w = createWalletClient({ chain, account: owner, transport: http(cfg.rpc) });
  const L = cfg.limits;
  const limits = { minFillQuote: BigInt(L.minFillQuote), maxFillTokens: BigInt(L.maxFillTokens), maxFillQuote: BigInt(L.maxFillQuote), windowTokensOut: BigInt(L.windowTokensOut), windowQuoteOut: BigInt(L.windowQuoteOut), window: L.window, maxAge: L.maxAge };
  const x = cfg.extraFees;
  // the same bounds the contract enforces (marketFee.ts: extra on top of home's, at most 10% a side; share 0-100%)
  if (![x.buyBps, x.sellBps].every((b) => Number.isInteger(b) && b >= 0 && b <= 1000) || !(x.creatorShareBps >= 0 && x.creatorShareBps <= 10_000)) throw new Error("extraFees out of bounds");
  const pm = cfg.poolManager ?? PM;
  const pmCode = await pub.getCode({ address: pm }).catch(() => null);
  if (!pmCode || pmCode === "0x") throw new Error(`no PoolManager at ${pm} on chain ${cfg.chainId} (set config.poolManager)`);
  const init = encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: [pm, cfg.copy, owner.address, cfg.pusher, cfg.keeper, cfg.treasury, limits] });
  const { salt, addr } = mineHook(init);
  const key = { currency0: "0x0000000000000000000000000000000000000000", currency1: cfg.copy, fee: 0, tickSpacing: 60, hooks: addr };
  console.log(`hook ${addr} (salt ${salt}), owner ${owner.address}, chain ${cfg.chainId}; extra fee buy ${x.buyBps} / sell ${x.sellBps} bps, creator ${x.creatorShareBps / 100}% -> ${cfg.creator}, platform ${cfg.platform}`);
  // (Elysium keeps the 24,576-byte contract limit, Robinhood doesn't: an Elysium hook is built at optimizer_runs 200,
  // 23,304 bytes; the repo's v4 profile at 44M runs is 31,989 and the chain refuses it)
  const gasDeploy = await pub.estimateGas({ account: owner.address, to: DD, data: concat([salt, init]) }).catch((e) => {
    if (/code size/i.test(`${e.details ?? ""} ${e.message}`)) throw new Error(`the hook is ${(art.deployedBytecode.object.length - 2) / 2} bytes, over this chain's contract size limit: build it with --optimizer-runs 200`);
    return 6_500_000n;
  });
  const gp = await pub.getGasPrice();
  console.log(`deploy gas ≈ ${gasDeploy} (+ ~600k for pool, roles, fee, deposits) at ${Number(gp) / 1e9} gwei ≈ ${(Number((gasDeploy + 600_000n) * gp) / 1e18).toFixed(6)} ETH`);
  if (!live) { console.log("dry run: LIVE=1 to send"); process.exit(0); }
  const send = async (r) => {
    const hash = r.abi ? await w.writeContract({ ...r, account: owner, chain }) : await w.sendTransaction({ ...r, account: owner, chain });
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== "success") throw new Error(`${r.functionName ?? "deploy"} reverted ${hash}`);
    return rc;
  };
  const prev = cfg.out && (() => { try { return JSON.parse(readFileSync(cfg.out, "utf8")); } catch { return null; } })();
  const code = await pub.getCode({ address: addr });
  const dep = code && code !== "0x" ? null : await send({ to: DD, data: concat([salt, init]), gas: (gasDeploy * 12n) / 10n });
  const fromBlock = Number(dep?.blockNumber ?? prev?.fromBlock ?? (await pub.getBlockNumber()));
  if (!dep && !prev?.fromBlock) console.log("WARNING: the hook existed and no `out` file says its deploy block: fromBlock is the current block (set it by hand)");
  if (cfg.out) writeFileSync(cfg.out, JSON.stringify({ ...(prev ?? {}), pool: addr, salt, fromBlock }, null, 2));
  // the pool: initialized once (PoolAlreadyInitialized 0x7983c051 on a rerun)
  await send({ address: pm, abi: HOOK_X, functionName: "initialize", args: [key, 2n ** 96n] }).catch((e) => { if (!/already|PoolAlreadyInitialized|0x7983c051/i.test(String(e.message))) throw e; });
  await send({ address: addr, abi: HOOK_X, functionName: "setRoles", args: [cfg.pusher, cfg.keeper, cfg.guardian, cfg.treasury] });
  const [eb, es, ec] = await pub.readContract({ address: addr, abi: HOOK_X, functionName: "extraFees" });
  if (eb !== x.buyBps || es !== x.sellBps || ec !== x.creatorShareBps) {
    if ((await pub.readContract({ address: addr, abi: HOOK_X, functionName: "fills" })) > 0n) throw new Error(`the market has traded: its extra fee (${eb}/${es}, share ${ec}) can only be lowered (lowerExtraFees)`);
    await send({ address: addr, abi: HOOK_X, functionName: "setExtraFees", args: [x.buyBps, x.sellBps, x.creatorShareBps, cfg.platform, cfg.creator] });
  }
  // inventory: topped up to the target, never deposited twice
  const [haveTok, haveWei] = await pub.readContract({ address: addr, abi: HOOK_X, functionName: "inventory" });
  const needTok = BigInt(cfg.inventory?.tokens ?? 0) > haveTok ? BigInt(cfg.inventory.tokens) - haveTok : 0n;
  const needWei = BigInt(cfg.inventory?.wei ?? 0) > haveWei ? BigInt(cfg.inventory.wei) - haveWei : 0n;
  if (needTok > 0n) {
    await send({ address: cfg.copy, abi: erc20Abi, functionName: "approve", args: [addr, needTok] });
    await send({ address: addr, abi: HOOK_X, functionName: "deposit", args: [cfg.copy, needTok] });
  }
  if (needWei > 0n) await send({ address: addr, abi: HOOK_X, functionName: "deposit", args: ["0x0000000000000000000000000000000000000000", needWei], value: needWei });
  const entry = { kind: "hook", routerKind: cfg.routerKind ?? "universal", router: cfg.router, tickSpacing: 60, chainId: cfg.chainId, pool: addr, copy: cfg.copy, home: cfg.home, homeToken: cfg.homeToken, native: cfg.native ?? "ETH", fromBlock, testnet: !!cfg.testnet, keeper: cfg.arcKeeper };
  console.log("ORACLE_POOLS entry (web/lib/multichain/oraclePools.ts):\n" + JSON.stringify(entry, null, 2));
  console.log("keeper pool entry (hook-keeper config pools[]):\n" + JSON.stringify({ chainId: cfg.chainId, rpc: [cfg.rpc], hook: addr, fromBlock, ...(cfg.testnet ? { rateFixed: "3000000000000000000000000000" } : { feed: { chainId: 8453, address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", rpc: ["https://mainnet.base.org"] } }) }, null, 2));
  if (cfg.out) writeFileSync(cfg.out, JSON.stringify({ ...entry, salt, at: new Date().toISOString() }, null, 2));
}
