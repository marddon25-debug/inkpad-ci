"use client";
// UniPool + UniBook on Arc (contracts/src/v4/unipool): reads and wallet writes for the /unipool page. The user's
// wallet signs every write; liquidity goes through Uniswap's canonical v4 PositionManager, so LPs hold a normal v4
// position NFT they can withdraw anywhere. Trades go through UniRouter, split between the book and the pool by
// whichever pays more (quoted live: the book's own `quote` and Uniswap's V4Quoter, which runs the pool's hook).
import { readContract, writeContract, waitForTransactionReceipt, getAccount, switchChain } from "wagmi/actions";
import { createPublicClient, encodeAbiParameters, erc20Abi, getAddress, http, maxUint256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import { getUniPool, getUniRouter } from "@/lib/client/arcContractsClient";
import { bestSplit, fullRangeLiquidity, FULL_RANGE_TICK, poolIdOf, unipoolKey, type BookSide, type PoolKey } from "@/lib/unipool/math";
import { UNI_ROUTER_ABI, bookHop, routeFlags, v4Hop, applySlippage, type Leg, type Route } from "@/lib/fastRouter/route";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
export const USDC = getAddress(ARC_MAINNET_USDC);
const V4_QUOTER: Address = "0x8dc178efb8111bb0973dd9d722ebeff267c98f94";
const POSITION_MANAGER: Address = "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b";
const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const KEY_T = "(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
const SIDE_T = "(uint8 levels,uint16 firstBps,uint16 stepBps,uint8 curve,uint16 deployBps)";
const FEES_T = "(uint16 takerFeeBps,uint16 platformCutBps,uint16 ownerCutBps)";
export const HOOK_ABI = parseAbi([
  `function createPool(address c0, address c1, int24 tickSpacing, uint160 sqrtPriceX96, uint24 lpFeePips, uint16 ownerBps, address owner) returns (${KEY_T})`,
  "function cfgOf(bytes32) view returns (address owner, uint24 lpFeePips, uint16 platformBps, uint16 ownerBps, uint16 volBoostBps, uint24 volCapPips, bool registered)",
  "function currentLpFee(bytes32) view returns (uint24)",
  "function anchorOf(bytes32) view returns (uint160 openSqrtPriceX96, uint160 spotSqrtPriceX96)",
  "function setPoolFees(bytes32 id, uint24 lpFeePips, uint16 ownerBps, uint16 volBoostBps, uint24 volCapPips)",
  "function setPlatformBps(bytes32 id, uint16 platformBps)",
  "function admin() view returns (address)",
  "function owed(address, address) view returns (uint256)",
  "function claim(address currency) returns (uint256)",
]);
export const BOOK_ABI = parseAbi([
  `function createBook(address currency0, address currency1, int24 tickSpacing, bool tokenIsC0, ${SIDE_T} ask, ${SIDE_T} bid, ${FEES_T} fees) returns (uint256)`,
  `function setShape(uint256 bookId, ${SIDE_T} ask, ${SIDE_T} bid, uint256 minAskX36, uint256 maxBidX36)`,
  `function setFees(uint256 bookId, ${FEES_T} fees)`,
  "function setPaused(uint256 bookId, bool paused)",
  `function bookOf(uint256) view returns (address token, address quote, bool tokenIsC0, bool paused, ${SIDE_T} ask, ${SIDE_T} bid, ${FEES_T} fees, uint256 tokenBal, uint256 quoteBal, uint256 totalShares)`,
  "function sharesOf(uint256, address) view returns (uint256)",
  "function deposit(uint256 bookId, uint256 tokenAmount, uint256 quoteAmount, uint256 minShares) returns (uint256)",
  "function withdraw(uint256 bookId, uint256 shares, uint256 minToken, uint256 minQuote, address to) returns (uint256, uint256)",
  "function quote(uint256 bookId, bool buy, uint256 amountIn) view returns (uint256 out, uint256 used)",
  "function ladder(uint256 bookId, bool buy) view returns (uint256[] pricesX36, uint256[] remaining)",
  "function owed(address, address) view returns (uint256)",
  "function claim(address asset) returns (uint256)",
]);
const V4Q_ABI = parseAbi([`function quoteExactInputSingle((${KEY_T} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) view returns (uint256 amountOut, uint256 gasEstimate)`]);
const POSM_ABI = parseAbi(["function modifyLiquidities(bytes unlockData, uint256 deadline) payable"]);
const PERMIT2_ABI = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)", "function allowance(address, address, address) view returns (uint160 amount, uint48 expiration, uint48 nonce)"]);

/** Where a page reads from: mainnet (the product) or the Arc TESTNET preview - the live example pool and book the
 *  contracts were proven on (contracts/deployments/unipool-5042002.json). The preview is read-only. */
export type UniSource = "mainnet" | "preview";
export const PREVIEW = {
  chainId: 5042002,
  rpc: "https://rpc.testnet.arc.network",
  hook: "0xDd6384C3E2c2f8b1dd8edD17E4f5068a08Cb20c4" as Address,
  book: "0x757539aEc6AeD017549190915bd1e9570BBD2374" as Address,
  token: "0x08876C22e1851Cb40d10ba749b93245cDa5eeD19" as Address,
  explorer: "https://testnet.arcscan.app",
};
let previewClient: PublicClient | null = null;
const preview = () => (previewClient ??= createPublicClient({ transport: http(PREVIEW.rpc, { batch: true }) }) as PublicClient);

export interface UniPoolState {
  source: UniSource;
  hook: Address; book: Address | null; key: PoolKey; id: Hex; tokenIsC0: boolean; tokenDecimals: number; tokenSymbol: string;
  exists: boolean;
  cfg: { owner: Address; lpFeePips: number; platformBps: number; ownerBps: number; volBoostBps: number; volCapPips: number } | null;
  lpFeeNow: number | null;
  spotSqrt: bigint | null;
  admin: Address | null;
  bookInfo: null | { ask: BookSide; bid: BookSide; fees: { takerFeeBps: number; platformCutBps: number; ownerCutBps: number }; paused: boolean; tokenBal: bigint; quoteBal: bigint; totalShares: bigint; myShares: bigint };
}

async function contracts(source: UniSource): Promise<{ hook: Address; book: Address | null }> {
  if (source === "preview") return { hook: PREVIEW.hook, book: PREVIEW.book };
  const { hook, book } = await getUniPool();
  if (!/^0x[0-9a-fA-F]{40}$/.test(hook)) throw new Error("UniPool is not live yet: the owner deploys it from /owner.");
  return { hook: getAddress(hook), book: /^0x[0-9a-fA-F]{40}$/.test(book) ? getAddress(book) : null };
}

let source: UniSource = "mainnet"; // the reads below follow the page's current source
const r = <T,>(address: Address, abi: any, functionName: string, args: readonly unknown[] = []) =>
  (source === "preview"
    ? preview().readContract({ address, abi, functionName, args } as never)
    : readContract(wagmiConfig, { chainId: CHAIN_ID, address, abi, functionName, args } as never)) as Promise<T>;
const use = (st: UniPoolState) => { source = st.source; };

export async function readUniPool(token: Address, me?: Address, src: UniSource = "mainnet"): Promise<UniPoolState> {
  source = src;
  const { hook, book } = await contracts(src);
  const { key, tokenIsC0 } = unipoolKey(hook, token, USDC);
  const id = poolIdOf(key);
  const [cfg, dec, sym, admin] = await Promise.all([
    r<readonly [Address, number, number, number, number, number, boolean]>(hook, HOOK_ABI, "cfgOf", [id]),
    // not a token at all (no code / no decimals): refuse rather than offer a pool for it
    r<number>(token, erc20Abi, "decimals").catch(() => { throw new Error("That address is not a token on Arc. Paste the token's contract address."); }),
    r<string>(token, erc20Abi, "symbol").catch(() => "TOKEN"),
    r<Address>(hook, HOOK_ABI, "admin").catch(() => null),
  ]);
  const exists = cfg[6];
  const st: UniPoolState = {
    source: src, hook, book, key, id, tokenIsC0, tokenDecimals: Number(dec), tokenSymbol: sym, exists, admin, bookInfo: null,
    cfg: exists ? { owner: cfg[0], lpFeePips: Number(cfg[1]), platformBps: Number(cfg[2]), ownerBps: Number(cfg[3]), volBoostBps: Number(cfg[4]), volCapPips: Number(cfg[5]) } : null,
    lpFeeNow: null, spotSqrt: null,
  };
  if (!exists) return st;
  const [fee, anchor] = await Promise.all([r<number>(hook, HOOK_ABI, "currentLpFee", [id]), r<readonly [bigint, bigint]>(hook, HOOK_ABI, "anchorOf", [id])]);
  st.lpFeeNow = Number(fee);
  st.spotSqrt = anchor[1];
  if (book) {
    try {
      const b = await r<any>(book, BOOK_ABI, "bookOf", [BigInt(id)]);
      const myShares = me ? await r<bigint>(book, BOOK_ABI, "sharesOf", [BigInt(id), me]) : 0n;
      const side = (s: any): BookSide => ({ levels: Number(s.levels), firstBps: Number(s.firstBps), stepBps: Number(s.stepBps), curve: Number(s.curve) as 0 | 1 | 2, deployBps: Number(s.deployBps) });
      st.bookInfo = { ask: side(b[4]), bid: side(b[5]), fees: { takerFeeBps: Number(b[6].takerFeeBps), platformCutBps: Number(b[6].platformCutBps), ownerCutBps: Number(b[6].ownerCutBps) }, paused: b[3], tokenBal: b[7], quoteBal: b[8], totalShares: b[9], myShares };
    } catch { /* no book on this pool yet */ }
  }
  return st;
}

export async function readLadder(st: UniPoolState, buy: boolean): Promise<{ prices: bigint[]; remaining: bigint[] } | null> {
  if (!st.book || !st.bookInfo) return null;
  use(st);
  const [p, rem] = await r<readonly [readonly bigint[], readonly bigint[]]>(st.book, BOOK_ABI, "ladder", [BigInt(st.id), buy]);
  return { prices: [...p], remaining: [...rem] };
}

// ── writes ──

async function wallet(): Promise<Address> {
  if (source === "preview") throw new Error("This is the read-only testnet preview. Trading opens on mainnet once the owner deploys UniPool.");
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  if (a.chainId !== CHAIN_ID && a.connector) await switchChain(wagmiConfig, { chainId: CHAIN_ID, connector: a.connector });
  return a.address;
}

async function send(req: { address: Address; abi: any; functionName: string; args: readonly unknown[]; value?: bigint }): Promise<Hex> {
  const account = await wallet();
  const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account, ...req } as never);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash });
  if (rc.status !== "success") throw new Error("The transaction reverted.");
  return hash;
}

async function ensureAllowance(token: Address, spender: Address, amount: bigint) {
  const me = await wallet();
  const a = await r<bigint>(token, erc20Abi, "allowance", [me, spender]);
  if (a >= amount) return;
  await send({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] });
}

export async function createUniPool(st: UniPoolState, sqrtPriceX96: bigint, lpFeePips: number, ownerBps: number, owner: Address) {
  use(st);
  return send({ address: st.hook, abi: HOOK_ABI, functionName: "createPool", args: [st.key.currency0, st.key.currency1, st.key.tickSpacing, sqrtPriceX96, lpFeePips, ownerBps, owner] });
}

/** Full-range liquidity through Uniswap's PositionManager (MINT_POSITION + SETTLE_PAIR, Permit2-funded). */
export async function addLiquidity(st: UniPoolState, tokenAmount: bigint, quoteAmount: bigint) {
  use(st);
  if (!st.spotSqrt) throw new Error("Pool not found.");
  const me = await wallet();
  const [a0, a1] = st.tokenIsC0 ? [tokenAmount, quoteAmount] : [quoteAmount, tokenAmount];
  const liquidity = fullRangeLiquidity(st.spotSqrt, a0, a1);
  if (liquidity <= 0n) throw new Error("Amounts too small for a position.");
  for (const c of [st.key.currency0, st.key.currency1]) {
    await ensureAllowance(c, PERMIT2, maxUint256 >> 1n);
    const [amt] = await r<readonly [bigint, number, number]>(PERMIT2, PERMIT2_ABI, "allowance", [me, c, POSITION_MANAGER]);
    if (amt < (1n << 159n)) await send({ address: PERMIT2, abi: PERMIT2_ABI, functionName: "approve", args: [c, POSITION_MANAGER, (1n << 160n) - 1n, 2 ** 48 - 1] });
  }
  const mint = encodeAbiParameters(
    [{ type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] },
      { type: "int24" }, { type: "int24" }, { type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "address" }, { type: "bytes" }],
    [st.key, -FULL_RANGE_TICK, FULL_RANGE_TICK, liquidity, (a0 * 101n) / 100n + 1n, (a1 * 101n) / 100n + 1n, me, "0x"],
  );
  const settle = encodeAbiParameters([{ type: "address" }, { type: "address" }], [st.key.currency0, st.key.currency1]);
  const unlockData = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], ["0x020d", [mint, settle]]);
  return send({ address: POSITION_MANAGER, abi: POSM_ABI, functionName: "modifyLiquidities", args: [unlockData, BigInt(Math.floor(Date.now() / 1000) + 600)] });
}

export async function setPoolFees(st: UniPoolState, lpFeePips: number, ownerBps: number, volBoostBps: number, volCapPips: number) {
  use(st);
  return send({ address: st.hook, abi: HOOK_ABI, functionName: "setPoolFees", args: [st.id, lpFeePips, ownerBps, volBoostBps, volCapPips] });
}
export async function setPlatformBps(st: UniPoolState, bps: number) {
  use(st);
  return send({ address: st.hook, abi: HOOK_ABI, functionName: "setPlatformBps", args: [st.id, bps] });
}
export async function createBook(st: UniPoolState, ask: BookSide, bid: BookSide, fees: { takerFeeBps: number; platformCutBps: number; ownerCutBps: number }) {
  use(st);
  if (!st.book) throw new Error("UniBook is not live yet: the owner deploys it from /owner.");
  return send({ address: st.book, abi: BOOK_ABI, functionName: "createBook", args: [st.key.currency0, st.key.currency1, st.key.tickSpacing, st.tokenIsC0, ask, bid, fees] });
}
export async function setBookShape(st: UniPoolState, ask: BookSide, bid: BookSide, minAskX36 = 0n, maxBidX36 = 0n) {
  use(st);
  return send({ address: st.book!, abi: BOOK_ABI, functionName: "setShape", args: [BigInt(st.id), ask, bid, minAskX36, maxBidX36] });
}
export async function setBookFees(st: UniPoolState, fees: { takerFeeBps: number; platformCutBps: number; ownerCutBps: number }) {
  use(st);
  return send({ address: st.book!, abi: BOOK_ABI, functionName: "setFees", args: [BigInt(st.id), fees] });
}
export async function depositBook(st: UniPoolState, tokenAmount: bigint, quoteAmount: bigint) {
  use(st);
  const token = st.tokenIsC0 ? st.key.currency0 : st.key.currency1;
  if (tokenAmount > 0n) await ensureAllowance(token, st.book!, tokenAmount);
  if (quoteAmount > 0n) await ensureAllowance(USDC, st.book!, quoteAmount);
  return send({ address: st.book!, abi: BOOK_ABI, functionName: "deposit", args: [BigInt(st.id), tokenAmount, quoteAmount, 1n] });
}
export async function withdrawBook(st: UniPoolState, shares: bigint) {
  use(st);
  const me = await wallet();
  return send({ address: st.book!, abi: BOOK_ABI, functionName: "withdraw", args: [BigInt(st.id), shares, 0n, 0n, me] });
}
export async function claimFees(st: UniPoolState) {
  use(st);
  const me = await wallet();
  const token = st.tokenIsC0 ? st.key.currency0 : st.key.currency1;
  const done: string[] = [];
  for (const c of [token, USDC]) {
    if ((await r<bigint>(st.hook, HOOK_ABI, "owed", [me, c])) > 0n) { await send({ address: st.hook, abi: HOOK_ABI, functionName: "claim", args: [c] }); done.push(`pool ${c}`); }
    if (st.book && (await r<bigint>(st.book, BOOK_ABI, "owed", [me, c])) > 0n) { await send({ address: st.book, abi: BOOK_ABI, functionName: "claim", args: [c] }); done.push(`book ${c}`); }
  }
  return done;
}

// ── best route: the book and the pool, split by whichever pays more ──

export interface BestQuote { amountIn: bigint; out: bigint; poolOnly: bigint; bookShareBps: number; legs: Leg[] }
const SPLIT_STEPS = 10;

export async function quoteBest(st: UniPoolState, buy: boolean, amountIn: bigint): Promise<BestQuote> {
  use(st);
  const token = st.tokenIsC0 ? st.key.currency0 : st.key.currency1;
  const tin = buy ? USDC : token;
  const zeroForOne = getAddress(tin) === getAddress(st.key.currency0);
  const parts = Array.from({ length: SPLIT_STEPS + 1 }, (_, i) => (amountIn * BigInt(i)) / BigInt(SPLIT_STEPS));
  const poolOut = await Promise.all(parts.map((a) => a === 0n ? Promise.resolve(0n)
    : r<readonly [bigint, bigint]>(V4_QUOTER, V4Q_ABI, "quoteExactInputSingle", [{ poolKey: st.key, zeroForOne, exactAmount: a, hookData: "0x" }]).then((x) => x[0]).catch(() => 0n)));
  const bookOut = st.book && st.bookInfo && !st.bookInfo.paused
    ? await Promise.all(parts.map((a) => a === 0n ? Promise.resolve(0n) : r<readonly [bigint, bigint]>(st.book!, BOOK_ABI, "quote", [BigInt(st.id), buy, a]).then((x) => x[1] < a ? 0n : x[0]).catch(() => 0n)))
    : parts.map(() => 0n);
  const best = bestSplit(bookOut, poolOut);
  const tout = buy ? token : USDC;
  const bookIn = parts[best.i];
  const legs: Leg[] = [];
  if (bookIn > 0n) legs.push({ amountIn: bookIn, hops: [bookHop(st.book!, BigInt(st.id), tout, buy)] });
  if (bookIn < amountIn) legs.push({ amountIn: 0n, hops: [v4Hop(tout, st.key.fee, st.key.tickSpacing, st.hook)] });
  else legs[legs.length - 1].amountIn = 0n; // the last leg takes the remainder
  return { amountIn, out: best.out, poolOnly: poolOut[SPLIT_STEPS], bookShareBps: (best.i * 10_000) / SPLIT_STEPS, legs };
}

/** Trade the best route through UniRouter (registered on /owner). Quotes are net of the pool's and the book's
 *  fees; UniRouter's own fee (if any) comes on top and is inside min-out via the slippage. */
export async function tradeBest(st: UniPoolState, buy: boolean, q: BestQuote, slippageBps: number) {
  use(st);
  const routerAddr = await getUniRouter(true);
  if (!/^0x[0-9a-fA-F]{40}$/.test(routerAddr)) throw new Error("UniRouter is not live yet: the owner deploys it from /owner.");
  const router = getAddress(routerAddr);
  const me = await wallet();
  const token = st.tokenIsC0 ? st.key.currency0 : st.key.currency1;
  const [tin, tout] = buy ? [USDC, token] : [token, USDC];
  const feeBps = Number(await r<number>(router, UNI_ROUTER_ABI, "feeBps"));
  await ensureAllowance(tin, router, q.amountIn);
  // the router fee: off the input on a buy (the quote was for the full input), off the USDC proceeds on a sell
  const expected = buy ? (q.out * BigInt(10_000 - feeBps)) / 10_000n : (q.out * BigInt(10_000 - feeBps)) / 10_000n;
  const route: Route = {
    tokenIn: tin, tokenOut: tout, amountIn: q.amountIn, minOut: applySlippage(expected, slippageBps), to: me,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 120), flags: routeFlags(q.legs, { feeOnOut: !buy }), legs: q.legs,
  };
  return send({ address: router, abi: UNI_ROUTER_ABI, functionName: "swap", args: [route] });
}

/** The wallet's token and USDC balances on the page's source chain (null in the preview without a wallet). */
export async function readBalances(st: UniPoolState, me?: Address): Promise<{ token: bigint; usdc: bigint } | null> {
  if (!me || st.source === "preview") return null;
  use(st);
  const token = st.tokenIsC0 ? st.key.currency0 : st.key.currency1;
  const [t, u] = await Promise.all([r<bigint>(token, erc20Abi, "balanceOf", [me]), r<bigint>(USDC, erc20Abi, "balanceOf", [me])]);
  return { token: t, usdc: u };
}

/** Is UniPool registered on mainnet yet? (the page falls back to the preview until it is) */
export async function mainnetLive(): Promise<boolean> {
  const { hook } = await getUniPool();
  return /^0x[0-9a-fA-F]{40}$/.test(hook);
}
