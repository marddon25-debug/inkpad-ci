// THE PRICE-ALIGNMENT KEEPER'S CHAIN I/O (viem only, server-side; no wagmi, no app aliases, so the keeper process runs
// it under plain `node --experimental-strip-types`). Reads every pool of a multi-chain token, quotes each leg exactly,
// sends the legs, moves inventory through the token's Hyperlane route and USDC through CCTP V2. The decisions live in
// lib/multichain/keeper.ts and arb.ts; the loop in scripts/multichain-keeper.mjs.
//
// Pools: the HOME pool on Arc is the token's UniPad v4 launch pool, traded through its launcher's venue
// (`venue.buy/sell`); quoted exactly by Uniswap's V4Quoter (hook fees included) and modelled as x*y=k on the pool's
// virtual reserves (L / sqrtP, L * sqrtP: exact inside the seeded range). Every other pool is a v2 pair of the copy
// against the chain's gas coin (`swapExactETHForTokens` / `swapExactTokensForETH`), quoted by `getAmountsOut`.
import {
  decodeEventLog, encodeAbiParameters, erc20Abi, keccak256, maxUint256, pad, parseAbi, parseEventLogs, zeroAddress,
  type Address, type Hex, type PublicClient, type TransactionReceipt, type WalletClient,
} from "viem";

export interface V2Dex { name: string; router: Address; factory: Address; wnative: Address; feeBps: number }
export interface ArcV4 { stateView: Address; quoter: Address; usdc: Address; launchers: Address[] }
export interface Cctp { domain: number; usdc: Address; tokenMessenger: Address; transmitter: Address; iris: string }
/** USD per gas coin: a Chainlink feed (possibly on another chain of the catalog) or a fixed number (testnets). */
export type NativeUsd = { feed: Address; feedChain?: number } | { fixed: number };

export interface KeeperChain {
  chainId: number;
  name: string;
  native: string;
  mailbox: Address;
  v2?: V2Dex;
  arc?: ArcV4; // the home venue (Arc only)
  cctp?: Cctp;
  nativeUsd: NativeUsd;
  gasReserve: number; // gas coin kept back from trading (whole units)
  legGas: number; // gas one swap leg uses (planning; the receipt's real cost is what the ledger books)
  tipWei?: bigint; // priority fee for sends (default: the node's eth_maxPriorityFeePerGas; anvil forks answer 1 gwei)
}

const CCTP_V2 = { tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d", transmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64" } as const;
const CCTP_V2_TESTNET = { tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA", transmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" } as const;
const IRIS = "https://iris-api.circle.com";
const IRIS_TESTNET = "https://iris-api-sandbox.circle.com";

/** Chains the keeper trades on. Mailboxes = the hub's (lib/generated/uniWarpHub.ts); DEXes = lib/chains.ts and
 *  lib/client/uniWarpDex.ts; feeds read live 2026-10-29 (ETH/USD on Base, BNB/USD on BSC). Testnet v2 routers are the
 *  canonical Uniswap v2 bytecode the rehearsal deployed (contracts/crosschain/keeper-testnet.json), Base Sepolia's own. */
export const KEEPER_CHAINS: Record<number, KeeperChain> = {
  5042: {
    chainId: 5042, name: "Arc", native: "USDC", mailbox: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39",
    arc: {
      stateView: "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b", quoter: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94", usdc: "0x3600000000000000000000000000000000000000",
      launchers: ["0x39A8F2ca509596e60C10bE200c98a87E4484A52e", "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40", "0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34", "0x401761735b64B70E64424DC833615873B6ff4cCc"],
    },
    cctp: { domain: 26, usdc: "0x3600000000000000000000000000000000000000", ...CCTP_V2, iris: IRIS },
    nativeUsd: { fixed: 1 }, gasReserve: 1, legGas: 400_000,
  },
  8453: {
    chainId: 8453, name: "Base", native: "ETH", mailbox: "0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D",
    v2: { name: "Uniswap v2", router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24", factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", wnative: "0x4200000000000000000000000000000000000006", feeBps: 30 },
    cctp: { domain: 6, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", ...CCTP_V2, iris: IRIS },
    nativeUsd: { feed: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70" }, gasReserve: 0.0005, legGas: 200_000,
  },
  56: {
    chainId: 56, name: "BNB Chain", native: "BNB", mailbox: "0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4",
    v2: { name: "PancakeSwap v2", router: "0x10ED43C718714eb63d5aA57B78B54704E256024E", factory: "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73", wnative: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", feeBps: 25 },
    nativeUsd: { feed: "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE" }, gasReserve: 0.002, legGas: 200_000,
  },
  4663: {
    chainId: 4663, name: "Robinhood Chain", native: "ETH", mailbox: "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7",
    v2: { name: "Uniswap v2", router: "0x89e5db8b5aa49aa85ac63f691524311aeb649eba", factory: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f", wnative: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", feeBps: 30 },
    nativeUsd: { feed: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", feedChain: 8453 }, gasReserve: 0.0003, legGas: 200_000,
  },
  // ── testnets (the hub's Arbitrum / OP / Base Sepolia rehearsal; quote = ETH everywhere, priced flat) ──
  421614: {
    chainId: 421614, name: "Arbitrum Sepolia", native: "ETH", mailbox: "0x598facE78a4302f11E3de0bee1894Da0b2Cb71F8",
    cctp: { domain: 3, usdc: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", ...CCTP_V2_TESTNET, iris: IRIS_TESTNET },
    nativeUsd: { fixed: 3000 }, gasReserve: 0.002, legGas: 400_000,
  },
  11155420: {
    chainId: 11155420, name: "OP Sepolia", native: "ETH", mailbox: "0x6966b0E55883d49BFB24539356a2f8A673E02039",
    cctp: { domain: 2, usdc: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7", ...CCTP_V2_TESTNET, iris: IRIS_TESTNET },
    nativeUsd: { fixed: 3000 }, gasReserve: 0.002, legGas: 200_000,
  },
  84532: {
    chainId: 84532, name: "Base Sepolia", native: "ETH", mailbox: "0x6966b0E55883d49BFB24539356a2f8A673E02039",
    v2: { name: "Uniswap v2", router: "0x1689E7B1F10000AE47eBfE339a4f69dECd19F602", factory: "0x7Ae58f10f7849cA6F5fB71b7f45CB416c9204b1e", wnative: "0x4200000000000000000000000000000000000006", feeBps: 30 },
    cctp: { domain: 6, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", ...CCTP_V2_TESTNET, iris: IRIS_TESTNET },
    nativeUsd: { fixed: 3000 }, gasReserve: 0.00005, legGas: 200_000,
  },
};

export interface Ctx { chain: KeeperChain; pub: PublicClient; wal?: WalletClient; account: Address }

const FACTORY = parseAbi(["function getPair(address,address) view returns (address)"]);
const PAIR = parseAbi(["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)"]);
const ROUTER = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
]);
const POOL_KEY = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const LAUNCHER = parseAbi([
  "function getLaunch(address) view returns ((address creator,address pool,bytes32 poolId,address quote,uint64 createdAt,uint16 platformBuyBps,uint16 platformSellBps,uint16 creatorBuyBps,uint16 creatorSellBps,uint16 allocatedBps,uint256 openMarketCapUsdc,uint256 initialBuyUsdc))",
  "function poolOf(address) view returns (address)",
  "function venue() view returns (address)",
]);
const VENUE = parseAbi([
  `function keyOf(address token) view returns (${POOL_KEY})`,
  "function positionOf(address token) view returns (int24 tickLower, int24 tickUpper, uint128 liquidity, uint64 unlockTime, bool released)",
  "function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
  "event Swapped(address indexed token, address indexed to, bool isBuy, uint256 amountIn, uint256 amountOut)",
]);
const STATE_VIEW = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);
const QUOTER = parseAbi([`function quoteExactInputSingle((${POOL_KEY} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)`]);
const FEED = parseAbi(["function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)", "function decimals() view returns (uint8)"]);
export const HUB = parseAbi([
  "function routesOf(bytes32 homeToken) view returns (bytes32[])",
  "function deployerOf(bytes32 salt) view returns (address)",
  "function deployedAt(bytes32 salt) view returns (uint256)",
  "function routerOfSalt(bytes32 salt) view returns (address)",
  "event RouteDeployed(bytes32 indexed homeToken, bytes32 indexed salt, address indexed deployer, address router, (uint32 home, bytes32 homeToken, address deployer, string name, string symbol, uint8 decimals, uint32[] evm, (uint32 domain, bytes32 router, uint256 gas)[] ext) spec)",
]);
const WARP = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
]);
const MAILBOX = parseAbi(["function delivered(bytes32) view returns (bool)", "event DispatchId(bytes32 indexed messageId)"]);
const TOKEN_MESSENGER = parseAbi(["function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)"]);
const TRANSMITTER = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)", "function usedNonces(bytes32) view returns (uint256)", "event MessageSent(bytes message)"]);

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 300);
export const b32 = (a: Address): Hex => pad(a, { size: 32 }).toLowerCase() as Hex;

// ───────────────────────────── reads ─────────────────────────────

/** USD per gas coin on `chainId` (Chainlink, rejected when older than 2 h), or the fixed testnet number. */
export async function nativeUsd(ctxs: Record<number, Ctx>, chainId: number): Promise<number | null> {
  const n = KEEPER_CHAINS[chainId]?.nativeUsd ?? ctxs[chainId]?.chain.nativeUsd;
  if (!n) return null;
  if ("fixed" in n) return n.fixed;
  const pub = ctxs[n.feedChain ?? chainId]?.pub;
  if (!pub) return null;
  const [[, answer, , updatedAt], dec] = await Promise.all([
    pub.readContract({ address: n.feed, abi: FEED, functionName: "latestRoundData" }),
    pub.readContract({ address: n.feed, abi: FEED, functionName: "decimals" }),
  ]);
  if (answer <= 0n || Date.now() / 1000 - Number(updatedAt) > 7200) return null;
  return Number(answer) / 10 ** dec;
}

/** `realToken` / `realQuote`: what the pool actually holds on each side (a v2 pair: its reserves; an Arc v4 launch: the
 *  venue's bounded position at the current price). The x*y=k curve on the virtual reserves only goes that far. */
export interface V2Read { kind: "v2"; pair: Address; tokenReserve: bigint; quoteReserve: bigint; realToken: bigint; realQuote: bigint }
/** `blockNumber` pins every read to one block (the oracle keeper needs reserves AT a mirror's block, never older). */
export async function readV2(ctx: Ctx, token: Address, blockNumber?: bigint): Promise<V2Read | null> {
  const d = ctx.chain.v2;
  if (!d) return null;
  const pair = await ctx.pub.readContract({ address: d.factory, abi: FACTORY, functionName: "getPair", args: [token, d.wnative], blockNumber });
  if (!pair || pair === zeroAddress) return null;
  const [[r0, r1], t0] = await Promise.all([
    ctx.pub.readContract({ address: pair, abi: PAIR, functionName: "getReserves", blockNumber }),
    ctx.pub.readContract({ address: pair, abi: PAIR, functionName: "token0", blockNumber }),
  ]);
  const tokenIs0 = t0.toLowerCase() === token.toLowerCase();
  const tokenReserve = tokenIs0 ? r0 : r1, quoteReserve = tokenIs0 ? r1 : r0;
  return { kind: "v2", pair, tokenReserve, quoteReserve, realToken: tokenReserve, realQuote: quoteReserve };
}

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
export interface ArcRead {
  kind: "arcV4"; launcher: Address; venue: Address; key: PoolKey; poolId: Hex; quoteIs0: boolean;
  sqrtPriceX96: bigint; liquidity: bigint; tokenReserve: bigint; quoteReserve: bigint; buyBps: number | null; sellBps: number | null;
  realToken: bigint; realQuote: bigint;
}

// Uniswap v4-core TickMath.getSqrtPriceAtTick (MIT), the same port as lib/arcCandidatePreparation.ts
const TICK_FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n, 0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n, 0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n, 0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
];
export function sqrtPriceAtTick(tick: number): bigint {
  const a = Math.abs(tick);
  let r = 1n << 128n;
  for (let b = 0; b < TICK_FACTORS.length; b++) if (a & (1 << b)) r = (r * TICK_FACTORS[b]) >> 128n;
  if (tick > 0) r = ((1n << 256n) - 1n) / r;
  return (r + (1n << 32n) - 1n) >> 32n;
}
/** A position's real amounts at sqrtP (token0, token1), clamped to its range: v4's LiquidityAmounts. */
export function positionAmounts(liquidity: bigint, sqrtP: bigint, tickLower: number, tickUpper: number): [bigint, bigint] {
  const sl = sqrtPriceAtTick(tickLower), su = sqrtPriceAtTick(tickUpper);
  const s = sqrtP < sl ? sl : sqrtP > su ? su : sqrtP;
  return [((liquidity << 96n) * (su - s)) / su / s, (liquidity * (s - sl)) >> 96n];
}
const ZERO = /^0x0{40}$/i;

/** The token's Arc launch pool through whichever UniPad launcher owns it (first match); virtual reserves from
 *  sqrtPrice and in-range liquidity. Fees from the launch record when its tuple decodes (the exact quote is what counts). */
export async function readArc(ctx: Ctx, token: Address, blockNumber?: bigint): Promise<ArcRead | null> {
  const a = ctx.chain.arc;
  if (!a) return null;
  for (const launcher of a.launchers) {
    let buyBps: number | null = null, sellBps: number | null = null, owned = false;
    try {
      const l = await ctx.pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "getLaunch", args: [token] });
      owned = !ZERO.test(l.creator);
      buyBps = l.platformBuyBps + l.creatorBuyBps;
      sellBps = l.platformSellBps + l.creatorSellBps;
    } catch {
      const p = await ctx.pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "poolOf", args: [token] }).catch(() => zeroAddress);
      owned = !ZERO.test(p);
    }
    if (!owned) continue;
    const venue = await ctx.pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "venue" });
    const key = (await ctx.pub.readContract({ address: venue, abi: VENUE, functionName: "keyOf", args: [token] })) as PoolKey;
    const poolId = keccak256(encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ));
    const [[sqrtPriceX96], liquidity] = await Promise.all([
      ctx.pub.readContract({ address: a.stateView, abi: STATE_VIEW, functionName: "getSlot0", args: [poolId], blockNumber }),
      ctx.pub.readContract({ address: a.stateView, abi: STATE_VIEW, functionName: "getLiquidity", args: [poolId], blockNumber }),
    ]);
    const quoteIs0 = key.currency0.toLowerCase() === a.usdc.toLowerCase();
    // virtual reserves: reserve0 = L / sqrtP, reserve1 = L * sqrtP (raw units)
    const r0 = sqrtPriceX96 > 0n ? (liquidity << 96n) / sqrtPriceX96 : 0n;
    const r1 = (liquidity * sqrtPriceX96) >> 96n;
    // real reserves: the venue's bounded position (a launch starts with tokens only; sells past its quote have no curve)
    const pos = await ctx.pub.readContract({ address: venue, abi: VENUE, functionName: "positionOf", args: [token], blockNumber }).catch(() => null);
    const [a0, a1] = pos && pos[2] > 0n && sqrtPriceX96 > 0n ? positionAmounts(pos[2], sqrtPriceX96, pos[0], pos[1]) : [0n, 0n];
    return {
      kind: "arcV4", launcher, venue, key, poolId, quoteIs0, sqrtPriceX96, liquidity, buyBps, sellBps,
      tokenReserve: quoteIs0 ? r1 : r0, quoteReserve: quoteIs0 ? r0 : r1,
      realToken: quoteIs0 ? a1 : a0, realQuote: quoteIs0 ? a0 : a1,
    };
  }
  return null;
}

export type PoolRead = V2Read | ArcRead;
export async function readPool(ctx: Ctx, token: Address, blockNumber?: bigint): Promise<PoolRead | null> {
  return ctx.chain.arc ? readArc(ctx, token, blockNumber) : readV2(ctx, token, blockNumber);
}

/** Quote decimals of a chain's pool (Arc USDC ERC-20 = 6; gas coins = 18). */
export const quoteDecimals = (c: KeeperChain): number => (c.arc ? 6 : 18);

/** The keeper's inventory on a chain: tokens and the pool's quote asset (raw), and the gas coin (raw, 18 dp). */
export async function inventory(ctx: Ctx, token: Address): Promise<{ tokens: bigint; quote: bigint; gas: bigint }> {
  const [tokens, gas] = await Promise.all([
    ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [ctx.account] }),
    ctx.pub.getBalance({ address: ctx.account }),
  ]);
  // Arc: the USDC ERC-20 and the gas balance are the same money (6 dp vs 18 dp views)
  const quote = ctx.chain.arc ? await ctx.pub.readContract({ address: ctx.chain.arc.usdc, abi: erc20Abi, functionName: "balanceOf", args: [ctx.account] }) : gas;
  return { tokens, quote, gas };
}

// ───────────────────────────── exact quotes ─────────────────────────────

/** Exact output of a leg: buy = quote in → tokens out; sell = tokens in → quote out (raw). */
export async function quoteLeg(ctx: Ctx, pool: PoolRead, token: Address, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  if (amountIn <= 0n) return 0n;
  if (pool.kind === "v2") {
    const w = ctx.chain.v2!.wnative;
    const out = await ctx.pub.readContract({ address: ctx.chain.v2!.router, abi: ROUTER, functionName: "getAmountsOut", args: [amountIn, side === "buy" ? [w, token] : [token, w]] });
    return out[out.length - 1];
  }
  const zeroForOne = side === "buy" ? pool.quoteIs0 : !pool.quoteIs0;
  const { result } = await ctx.pub.simulateContract({
    address: ctx.chain.arc!.quoter, abi: QUOTER, functionName: "quoteExactInputSingle",
    args: [{ poolKey: pool.key, zeroForOne, exactAmount: amountIn, hookData: "0x" }],
  });
  return result[0];
}

// ───────────────────────────── sends ─────────────────────────────

export interface LegResult { ok: boolean; hash: Hex | null; pending?: boolean; amountIn: bigint; amountOut: bigint; gasWei: bigint; error?: string }

/** Gas headroom on every send: an estimate made in the block a v2 pair last traded skips the pair's cumulative-price
 *  writes that the NEXT block runs, and a tight limit then dies (measured on a Base fork: ReentrancySentryOOG). */
export const withHeadroom = (est: bigint): bigint => (est * 13n) / 10n + 30_000n;

// One contract write, as plain fields (viem's generic writeContract parameter cannot carry `value` for an untyped ABI).
interface WriteReq { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; value?: bigint; account?: unknown; chain?: unknown }

async function feesWithTip(ctx: Ctx, tip: bigint): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  const b = await ctx.pub.getBlock();
  const base = b.baseFeePerGas ?? 0n;
  return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip };
}

/** A send that was broadcast but whose receipt never came back: the transaction may still be mined, so its hash
 *  travels with the error and the caller records it as pending rather than as nothing. */
export class PendingTxError extends Error {
  hash: Hex;
  constructor(hash: Hex, cause: unknown) {
    super(`sent ${hash} but no receipt yet: ${(cause as { shortMessage?: string }).shortMessage ?? (cause as Error).message}`);
    this.hash = hash;
  }
}

async function sendAndWait(ctx: Ctx, req: WriteReq, onHash?: (h: Hex) => void): Promise<TransactionReceipt> {
  if (!ctx.wal) throw new Error("read-only (dry run): no wallet");
  const call = { ...req, account: ctx.wal.account!, chain: ctx.wal.chain };
  const est = await ctx.pub.estimateContractGas(call as unknown as Parameters<PublicClient["estimateContractGas"]>[0]);
  const fees = ctx.chain.tipWei != null ? await feesWithTip(ctx, ctx.chain.tipWei) : {};
  const hash = await ctx.wal.writeContract({ ...call, ...fees, gas: withHeadroom(est) } as unknown as Parameters<WalletClient["writeContract"]>[0]);
  onHash?.(hash);
  try {
    return await ctx.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  } catch (e) {
    throw new PendingTxError(hash, e);
  }
}
/** Gas paid by a receipt, the OP-stack L1 data fee included. */
export function receiptGasWei(rc: TransactionReceipt): bigint {
  const l1 = (rc as unknown as { l1Fee?: bigint | null }).l1Fee;
  return rc.gasUsed * rc.effectiveGasPrice + (typeof l1 === "bigint" ? l1 : 0n);
}

/** Approve once (max) when the allowance is short; returns the gas it cost (0 when nothing was sent). */
export async function ensureAllowance(ctx: Ctx, token: Address, spender: Address, amount: bigint): Promise<bigint> {
  const have = await ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [ctx.account, spender] });
  if (have >= amount) return 0n;
  const rc = await sendAndWait(ctx, { address: token, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256], account: ctx.wal!.account!, chain: ctx.wal!.chain });
  if (rc.status !== "success") throw new Error("approve reverted");
  return receiptGasWei(rc);
}

const tokenTransfersTo = (rc: TransactionReceipt, token: Address, to: Address): bigint =>
  parseEventLogs({ abi: erc20Abi, logs: rc.logs, eventName: "Transfer" })
    .filter((l) => l.address.toLowerCase() === token.toLowerCase() && l.args.to.toLowerCase() === to.toLowerCase())
    .reduce((s, l) => s + l.args.value, 0n);

/** Send one leg with its floor; the result carries what the chain actually did (from the receipt's logs). A leg that
 *  reverts or throws comes back ok=false; it never throws. */
export async function sendLeg(ctx: Ctx, pool: PoolRead, token: Address, side: "buy" | "sell", amountIn: bigint, minOut: bigint): Promise<LegResult> {
  const me = ctx.account;
  try {
    const w = ctx.wal!;
    const base = { account: w.account!, chain: w.chain };
    let rc: TransactionReceipt, out = 0n, approveGas = 0n;
    if (pool.kind === "v2") {
      const d = ctx.chain.v2!;
      if (side === "buy") {
        rc = await sendAndWait(ctx, { ...base, address: d.router, abi: ROUTER, functionName: "swapExactETHForTokens", args: [minOut, [d.wnative, token], me, deadline()], value: amountIn });
        out = tokenTransfersTo(rc, token, me);
      } else {
        approveGas = await ensureAllowance(ctx, token, d.router, amountIn);
        rc = await sendAndWait(ctx, { ...base, address: d.router, abi: ROUTER, functionName: "swapExactTokensForETH", args: [amountIn, minOut, [token, d.wnative], me, deadline()] });
        // the wrapped coin the pair paid the router (Transfer, not Withdrawal: Robinhood's WETH burns without one)
        out = tokenTransfersTo(rc, d.wnative, d.router);
      }
    } else {
      approveGas = await ensureAllowance(ctx, side === "buy" ? ctx.chain.arc!.usdc : token, pool.venue, amountIn);
      rc = await sendAndWait(ctx, { ...base, address: pool.venue, abi: VENUE, functionName: side, args: [token, amountIn, minOut, me, deadline()] });
      // the venue refunds input the pool could not absorb: book what it says it took
      const ev = parseEventLogs({ abi: VENUE, logs: rc.logs, eventName: "Swapped" }).filter((l) => l.address.toLowerCase() === pool.venue.toLowerCase());
      out = ev.reduce((s, l) => s + l.args.amountOut, 0n);
      if (ev.length) amountIn = ev.reduce((s, l) => s + l.args.amountIn, 0n);
    }
    return { ok: rc.status === "success", hash: rc.transactionHash, amountIn, amountOut: rc.status === "success" ? out : 0n, gasWei: receiptGasWei(rc) + approveGas };
  } catch (e) {
    return { ok: false, hash: e instanceof PendingTxError ? e.hash : null, pending: e instanceof PendingTxError, amountIn, amountOut: 0n, gasWei: 0n, error: (e as { shortMessage?: string }).shortMessage ?? (e as Error).message };
  }
}

// ───────────────────────────── the token's route ─────────────────────────────

export interface RouteSpecRead { home: number; homeToken: Hex; deployer: Address; name: string; symbol: string; decimals: number; evm: number[]; ext: { domain: number; router: Hex; gas: bigint }[] }
export interface KeeperRoute { salt: Hex; spec: RouteSpecRead; routers: Record<number, Address>; deployer: Address }

/** Every route the hub on the home chain recorded for a token (`routesOf`), each rebuilt from its RouteDeployed log.
 *  The creator's routes are always read (anyone can deploy junk routes for a token, oldest first, so a plain "first N"
 *  would hide the creator's); `limit` bounds only the others. The caller hashes the spec (core.ts specSalt) and picks
 *  the canonical one (core.ts pickCanonical). */
export async function routesOf(ctx: Ctx, hub: Address, token: Address, creator?: string | null, limit = 8): Promise<KeeperRoute[]> {
  const all = await ctx.pub.readContract({ address: hub, abi: HUB, functionName: "routesOf", args: [b32(token)] });
  const scan = all.slice(0, 512);
  const deployers = await Promise.all(scan.map((salt) => ctx.pub.readContract({ address: hub, abi: HUB, functionName: "deployerOf", args: [salt] }).catch(() => null)));
  const c = creator?.toLowerCase();
  const mine = scan.filter((_, i) => !!c && deployers[i]?.toLowerCase() === c);
  const salts = [...mine.slice(0, 4), ...scan.filter((x) => !mine.includes(x)).slice(0, limit)];
  const out: KeeperRoute[] = [];
  for (const salt of salts) {
    const block = await ctx.pub.readContract({ address: hub, abi: HUB, functionName: "deployedAt", args: [salt] });
    if (!block) continue;
    let logs = await ctx.pub.getLogs({ address: hub, fromBlock: block, toBlock: block });
    // Arbitrum's block.number is the L1 block, so deployedAt points nowhere on L2: find the log by its indexed salt
    if (!logs.some((l) => l.topics[2]?.toLowerCase() === salt.toLowerCase())) logs = await findRouteLog(ctx, hub, salt);
    for (const l of logs) {
      try {
        const ev = decodeEventLog({ abi: HUB, data: l.data, topics: l.topics });
        if (ev.eventName !== "RouteDeployed" || ev.args.salt !== salt || out.some((r) => r.salt === salt)) continue;
        const s = ev.args.spec;
        out.push({ salt, deployer: ev.args.deployer, routers: { [ctx.chain.chainId]: ev.args.router }, spec: { ...s, evm: [...s.evm], ext: s.ext.map((x) => ({ ...x })) } });
      } catch { /* another event */ }
    }
  }
  return out;
}

/** Arbitrum: the first L2 block whose `l1BlockNumber` reaches `l1` (binary search, ~30 reads), then the hub's log
 *  with this salt in the next few thousand L2 blocks (one L1 block spans ~50 of them). */
async function findRouteLog(ctx: Ctx, hub: Address, salt: Hex) {
  const l1Of = async (n: bigint) => {
    const b = (await ctx.pub.request({ method: "eth_getBlockByNumber", params: [`0x${n.toString(16)}`, false] })) as { l1BlockNumber?: Hex } | null;
    return b?.l1BlockNumber ? BigInt(b.l1BlockNumber) : null;
  };
  const target = await ctx.pub.readContract({ address: hub, abi: HUB, functionName: "deployedAt", args: [salt] });
  const head = await ctx.pub.getBlockNumber();
  let lo = 0n, hi = head;
  if ((await l1Of(hi)) == null) return []; // not an Arbitrum chain
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const l1 = await l1Of(mid);
    if (l1 != null && l1 >= target) hi = mid; else lo = mid + 1n;
  }
  return ctx.pub.getLogs({ address: hub, event: HUB[4], args: { salt }, fromBlock: lo > 200n ? lo - 200n : 0n, toBlock: lo + 5_000n < head ? lo + 5_000n : head });
}

/** The route's router on another member chain, if it is live there (the hub records it; code proves it). */
export async function remoteRouter(ctx: Ctx, hub: Address, salt: Hex): Promise<Address | null> {
  const r = await ctx.pub.readContract({ address: hub, abi: HUB, functionName: "routerOfSalt", args: [salt] }).catch(() => zeroAddress);
  if (!r || r === zeroAddress) return null;
  const code = await ctx.pub.getCode({ address: r });
  return code && code !== "0x" ? r : null;
}

/** Hub RouteDeployed logs in [from, to], in chunks (discovery of every multi-chain token on a home chain). */
export async function routeDeployedLogs(ctx: Ctx, hub: Address, from: bigint, to: bigint, chunk = 5_000n): Promise<{ homeToken: Hex; salt: Hex; block: bigint }[]> {
  const out: { homeToken: Hex; salt: Hex; block: bigint }[] = [];
  for (let a = from; a <= to; a += chunk) {
    const b = a + chunk - 1n > to ? to : a + chunk - 1n;
    const logs = await ctx.pub.getLogs({ address: hub, event: HUB[4], fromBlock: a, toBlock: b });
    for (const l of logs) out.push({ homeToken: l.args.homeToken!, salt: l.args.salt!, block: l.blockNumber });
  }
  return out;
}

/** Move inventory through the route: lock on home (approve the collateral router) or burn a copy; Hyperlane delivers.
 *  The interchain gas is quoted live and paid in the chain's gas coin. */
export async function moveTokens(ctx: Ctx, p: { router: Address; homeToken?: Address; to: number; amount: bigint; onHash?: (h: Hex) => void }): Promise<{ hash: Hex; messageId: Hex | null; gasWei: bigint }> {
  if (p.homeToken) await ensureAllowance(ctx, p.homeToken, p.router, p.amount);
  const fee = await ctx.pub.readContract({ address: p.router, abi: WARP, functionName: "quoteGasPayment", args: [p.to] });
  const rc = await sendAndWait(ctx, { account: ctx.wal!.account!, chain: ctx.wal!.chain, address: p.router, abi: WARP, functionName: "transferRemote", args: [p.to, b32(ctx.account), p.amount], value: fee }, p.onHash);
  if (rc.status !== "success") throw new Error("transferRemote reverted");
  const id = parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0]?.args.messageId ?? null;
  return { hash: rc.transactionHash, messageId: id, gasWei: receiptGasWei(rc) + fee };
}
/** A sent transaction's fate: null while unmined; else its status and the Hyperlane message id it dispatched. */
export async function txOutcome(ctx: Ctx, hash: Hex): Promise<{ ok: boolean; messageId: Hex | null } | null> {
  const rc = await ctx.pub.getTransactionReceipt({ hash }).catch(() => null);
  if (!rc) return null;
  return { ok: rc.status === "success", messageId: parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0]?.args.messageId ?? null };
}
export function deliveredOn(ctx: Ctx, messageId: Hex): Promise<boolean> {
  return ctx.pub.readContract({ address: ctx.chain.mailbox, abi: MAILBOX, functionName: "delivered", args: [messageId] });
}

// ───────────────────────────── USDC through CCTP V2 ─────────────────────────────

/** Burn USDC toward `toDomain` for the keeper itself (standard transfer: no fee, attested after source finality). */
export async function cctpBurn(ctx: Ctx, p: { amount: bigint; toDomain: number; maxFee?: bigint; minFinality?: number; onHash?: (h: Hex) => void }): Promise<{ hash: Hex; gasWei: bigint }> {
  const c = ctx.chain.cctp;
  if (!c) throw new Error(`${ctx.chain.name} has no CCTP`);
  await ensureAllowance(ctx, c.usdc, c.tokenMessenger, p.amount);
  const rc = await sendAndWait(ctx, {
    account: ctx.wal!.account!, chain: ctx.wal!.chain, address: c.tokenMessenger, abi: TOKEN_MESSENGER, functionName: "depositForBurn",
    args: [p.amount, p.toDomain, b32(ctx.account), c.usdc, `0x${"0".repeat(64)}`, p.maxFee ?? 0n, p.minFinality ?? 2000],
  }, p.onHash);
  if (rc.status !== "success") throw new Error("depositForBurn reverted");
  return { hash: rc.transactionHash, gasWei: receiptGasWei(rc) };
}
/** The burn's message as the source chain emitted it (MessageSent). */
export async function cctpMessage(ctx: Ctx, hash: Hex): Promise<Hex | null> {
  const rc = await ctx.pub.getTransactionReceipt({ hash });
  return parseEventLogs({ abi: TRANSMITTER, logs: rc.logs, eventName: "MessageSent" })[0]?.args.message ?? null;
}
/** Circle's attestation for a burn (null until it is complete). */
export async function irisAttestation(iris: string, srcDomain: number, hash: Hex): Promise<{ message: Hex; attestation: Hex } | null> {
  const r = await fetch(`${iris}/v2/messages/${srcDomain}?transactionHash=${hash}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = (await r.json().catch(() => null)) as { messages?: { status?: string; message?: Hex; attestation?: string }[] } | null;
  const m = j?.messages?.[0];
  return m?.status === "complete" && m.message && m.attestation && /^0x[0-9a-fA-F]+$/.test(m.attestation) ? { message: m.message, attestation: m.attestation as Hex } : null;
}
/** Was this CCTP V2 message already received on `ctx`'s chain (by anyone)? The nonce is bytes 12..44 of the message. */
export async function cctpNonceUsed(ctx: Ctx, message: Hex): Promise<boolean> {
  const c = ctx.chain.cctp;
  if (!c) return false;
  const nonce = `0x${message.slice(2 + 24, 2 + 88)}` as Hex;
  const used = await ctx.pub.readContract({ address: c.transmitter, abi: TRANSMITTER, functionName: "usedNonces", args: [nonce] });
  return used !== 0n;
}
/** Mint on the destination (anyone may relay; the keeper does its own). */
export async function cctpReceive(ctx: Ctx, message: Hex, attestation: Hex): Promise<{ hash: Hex; gasWei: bigint }> {
  const c = ctx.chain.cctp;
  if (!c) throw new Error(`${ctx.chain.name} has no CCTP`);
  const rc = await sendAndWait(ctx, { account: ctx.wal!.account!, chain: ctx.wal!.chain, address: c.transmitter, abi: TRANSMITTER, functionName: "receiveMessage", args: [message, attestation] });
  if (rc.status !== "success") throw new Error("receiveMessage reverted");
  return { hash: rc.transactionHash, gasWei: receiptGasWei(rc) };
}
/** Turn a remote chain's gas coin into USDC (or back) on its v2 router, for a CCTP rebalance. */
export async function swapNativeUsdc(ctx: Ctx, dir: "toUsdc" | "toNative", amountIn: bigint, minOut: bigint): Promise<LegResult> {
  const d = ctx.chain.v2, c = ctx.chain.cctp;
  if (!d || !c) return { ok: false, hash: null, amountIn, amountOut: 0n, gasWei: 0n, error: "no v2 + CCTP here" };
  const me = ctx.account;
  try {
    const base = { account: ctx.wal!.account!, chain: ctx.wal!.chain };
    let rc: TransactionReceipt, out: bigint;
    if (dir === "toUsdc") {
      rc = await sendAndWait(ctx, { ...base, address: d.router, abi: ROUTER, functionName: "swapExactETHForTokens", args: [minOut, [d.wnative, c.usdc], me, deadline()], value: amountIn });
      out = tokenTransfersTo(rc, c.usdc, me);
    } else {
      await ensureAllowance(ctx, c.usdc, d.router, amountIn);
      rc = await sendAndWait(ctx, { ...base, address: d.router, abi: ROUTER, functionName: "swapExactTokensForETH", args: [amountIn, minOut, [c.usdc, d.wnative], me, deadline()] });
      out = tokenTransfersTo(rc, d.wnative, d.router);
    }
    return { ok: rc.status === "success", hash: rc.transactionHash, amountIn, amountOut: out, gasWei: receiptGasWei(rc) };
  } catch (e) {
    return { ok: false, hash: e instanceof PendingTxError ? e.hash : null, pending: e instanceof PendingTxError, amountIn, amountOut: 0n, gasWei: 0n, error: (e as Error).message };
  }
}
export async function quoteNativeUsdc(ctx: Ctx, dir: "toUsdc" | "toNative", amountIn: bigint): Promise<bigint> {
  const d = ctx.chain.v2!, c = ctx.chain.cctp!;
  const out = await ctx.pub.readContract({ address: d.router, abi: ROUTER, functionName: "getAmountsOut", args: [amountIn, dir === "toUsdc" ? [d.wnative, c.usdc] : [c.usdc, d.wnative]] });
  return out[out.length - 1];
}
