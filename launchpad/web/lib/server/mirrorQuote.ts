import "server-only";
// Signs MirrorDesk quotes (contracts/src/mirror/MirrorDesk.sol). The desk swaps both legs in one
// transaction against the operator's inventory, so the only thing this server decides is the
// PRICE, and that price comes from the market the operator restocks in: a live Jupiter route
// between Solana USDC and the real stock token, for the exact amount, minus a disclosed spread.
// Mirrors are 1:1 with the underlying in RAW units, so a route's raw output IS the mirror amount
// (no scaled-UI multiplier to get wrong). Robinhood-reserve mirrors price on KyberSwap in USDG.
//
// The signing key is the operator's quote key (MIRROR_QUOTE_KEY), never a user's. Unset = no
// quotes (503): the feature is off rather than signed by a fallback.
import { createPublicClient, fallback, getAddress, http, isAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { MIRROR_EVM_SOURCES, isEvmSource, MIRROR_QUOTE_TYPES, mirrorDeploymentFor, mirrorDeskAbi, mirrorDeskDomain, mirrorStock, type MirrorStock } from "@/lib/mirrors";

const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUP = "https://lite-api.jup.ag/swap/v1/quote";
/** Quote lifetime: long enough for a wallet prompt, short enough that the price is the market's. */
export const MIRROR_QUOTE_TTL_S = 60;
/** The operator's margin over the route, in bps. Disclosed with every quote. */
const DEFAULT_SPREAD_BPS = 50;
/** No quote below this USDC leg: the route's fixed costs would make the price meaningless. */
const MIN_USDC = 100_000n; // 0.10 USDC (6 dp)
/** And none above this, until the desk has a measured depth policy per stock. */
const MAX_USDC = 5_000_000_000n; // 5,000 USDC

const RPC: Record<number, string> = {
  5042: process.env.ARC_RPC_URL || "https://rpc.mainnet.arc.io",
  5042002: process.env.ARC_TESTNET_RPC_URL || "https://rpc.drpc.testnet.arc.io",
};

const erc20BalanceAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export class QuoteError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export interface MirrorQuoteReply {
  quote: { user: string; token: string; buy: boolean; mirrorAmount: string; usdcAmount: string; feeBps: number; expiry: string; nonce: string };
  /** Absent on a preview: a preview is a price to show, never a quote anyone can fill. */
  signature: Hex | null;
  desk: string;
  chainId: number;
  /** Desk fee on the USDC leg, in USDC raw, and its rate. */
  fee: string;
  feeBps: number;
  spreadBps: number;
  /** Raw route output before the spread (what the operator expects to get restocking). */
  routeAmount: string;
  testnet: boolean;
}

/** MIRROR_QUOTE_KEY, or a file holding it (MIRROR_QUOTE_KEY_FILE: a mounted secret, or a local
 *  testnet key outside the env files). */
function quoteKey(): Hex | null {
  let k = (process.env.MIRROR_QUOTE_KEY || "").trim();
  const file = (process.env.MIRROR_QUOTE_KEY_FILE || "").trim();
  if (!k && file) {
    try {
      k = readFileSync(file, "utf8").replace(/^MIRROR_QUOTE_KEY=/m, "").trim();
    } catch {
      k = "";
    }
  }
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null;
}

function spreadBps(): number {
  const n = Number(process.env.MIRROR_SPREAD_BPS);
  return Number.isInteger(n) && n >= 0 && n <= 500 ? n : DEFAULT_SPREAD_BPS;
}

/** Jupiter's keyed API when JUPITER_API_KEY is set (production), else the free lite API, which
 *  rate-limits a busy page: a 429 can arrive as the HTTP status OR inside a 200 body. */
const JUP_BASE = process.env.JUPITER_API_KEY ? "https://api.jup.ag/swap/v1/quote" : JUP;
const routeCache = new Map<string, { at: number; out: Promise<bigint> }>();
const ROUTE_TTL_MS = 10_000;

async function jupiterOnce(url: string): Promise<{ out?: string; limited: boolean }> {
  const headers: Record<string, string> = process.env.JUPITER_API_KEY ? { "x-api-key": process.env.JUPITER_API_KEY } : {};
  const r = await fetch(url, { cache: "no-store", headers, signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!r) return { limited: false };
  const j = (await r.json().catch(() => null)) as { outAmount?: string; code?: number } | null;
  return { out: j?.outAmount, limited: r.status === 429 || j?.code === 429 };
}

async function jupiterOut(inputMint: string, outputMint: string, amount: bigint): Promise<bigint> {
  const url = `${JUP_BASE}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=50&restrictIntermediateTokens=true`;
  const hit = routeCache.get(url);
  if (hit && Date.now() - hit.at < ROUTE_TTL_MS) return hit.out;
  const out = (async () => {
    for (let i = 0; i < 4; i++) {
      const r = await jupiterOnce(url);
      if (r.out && /^\d+$/.test(r.out) && r.out !== "0") return BigInt(r.out);
      if (!r.limited) break;
      await new Promise((res) => setTimeout(res, 400 * 2 ** i));
    }
    throw new QuoteError("No live route prices this asset right now. Try again shortly.", 503);
  })();
  routeCache.set(url, { at: Date.now(), out });
  out.catch(() => routeCache.delete(url));
  if (routeCache.size > 500) routeCache.delete(routeCache.keys().next().value!);
  return out;
}

async function kyberOut(chain: string, tokenIn: string, tokenOut: string, amount: bigint): Promise<bigint> {
  const url = `https://aggregator-api.kyberswap.com/${chain}/api/v1/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amount}`;
  const hit = routeCache.get(url);
  if (hit && Date.now() - hit.at < ROUTE_TTL_MS) return hit.out;
  const out = (async () => {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(url, { cache: "no-store", headers: { "x-client-id": "unipad" }, signal: AbortSignal.timeout(8000) }).catch(() => null);
      const j = r ? ((await r.json().catch(() => null)) as { data?: { routeSummary?: { amountOut?: string } } } | null) : null;
      const o = j?.data?.routeSummary?.amountOut;
      if (o && /^\d+$/.test(o) && o !== "0") return BigInt(o);
      if (r?.status !== 429) break;
      await new Promise((res) => setTimeout(res, 400 * 2 ** i));
    }
    throw new QuoteError("No live route prices this asset right now. Try again shortly.", 503);
  })();
  routeCache.set(url, { at: Date.now(), out });
  out.catch(() => routeCache.delete(url));
  return out;
}

/** Raw units of the real token a USDC (6 dp) amount buys on its home chain right now, or the USDC a
 *  raw amount sells for. Solana: Jupiter, USDC. EVM sources: KyberSwap, in that chain's dollar
 *  (Robinhood: USDG, 6 dp; BNB Chain: USDT, 18 dp - scaled to and from USDC's 6). */
async function routeOut(stock: MirrorStock, buy: boolean, amount: bigint): Promise<bigint> {
  if (isEvmSource(stock.source)) {
    const ev = MIRROR_EVM_SOURCES[stock.source];
    const k = 10n ** BigInt(ev.dollarDecimals - 6);
    return buy ? kyberOut(ev.kyber, ev.dollar, stock.priceToken, amount * k) : (await kyberOut(ev.kyber, stock.priceToken, ev.dollar, amount)) / k;
  }
  return buy ? jupiterOut(SOL_USDC, stock.priceToken, amount) : jupiterOut(stock.priceToken, SOL_USDC, amount);
}

/**
 * body: { chainId, user, token, side: "buy" | "sell", usdcAmount? (buy, USDC leg raw), mirrorAmount? (sell, raw),
 *         preview?: true (price only, unsigned) }
 */
export async function signMirrorQuote(body: unknown): Promise<MirrorQuoteReply> {
  const key = quoteKey();
  if (!key) throw new QuoteError("The stock desk isn't open in this build.", 503);
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const chainId = Number(b.chainId);
  const dep = mirrorDeploymentFor(chainId);
  if (!dep) throw new QuoteError("No stock mirrors on that chain.");
  const user = typeof b.user === "string" && isAddress(b.user) ? getAddress(b.user) : null;
  const stock = typeof b.token === "string" ? mirrorStock(chainId, b.token) : null;
  if (!user || !stock) throw new QuoteError("Pick a listed stock and connect a wallet.");
  const buy = b.side === "buy";
  if (!buy && b.side !== "sell") throw new QuoteError("side must be buy or sell");
  const raw = (v: unknown) => (typeof v === "string" && /^\d{1,30}$/.test(v) ? BigInt(v) : null);

  const spread = spreadBps();
  let usdcAmount: bigint, mirrorAmount: bigint, routeAmount: bigint;
  if (buy) {
    const u = raw(b.usdcAmount);
    if (u === null || u < MIN_USDC || u > MAX_USDC) throw new QuoteError("Amount must be between 0.10 and 5,000 USDC.");
    routeAmount = await routeOut(stock, true, u);
    usdcAmount = u;
    mirrorAmount = (routeAmount * BigInt(10_000 - spread)) / 10_000n;
  } else {
    const m = raw(b.mirrorAmount);
    if (m === null || m === 0n) throw new QuoteError("Amount must be positive.");
    routeAmount = await routeOut(stock, false, m);
    mirrorAmount = m;
    usdcAmount = (routeAmount * BigInt(10_000 - spread)) / 10_000n;
    if (usdcAmount < MIN_USDC || usdcAmount > MAX_USDC) throw new QuoteError("That sells for under 0.10 or over 5,000 USDC.");
  }
  if (mirrorAmount === 0n || usdcAmount === 0n) throw new QuoteError("Amount too small to quote.");

  const hosts = [RPC[chainId], ...(chainId === 5042 ? ["https://arc.gateway.tenderly.co", "https://arc.drpc.org", "https://rpc.mainnet.arc.io"] : [])].filter((h, k, a) => h && a.indexOf(h) === k);
  const client = createPublicClient({ batch: { multicall: { wait: 16 } }, transport: fallback(hosts.map((h) => http(h, { retryCount: 2, retryDelay: 400 }))) });
  const [feeBps, halted, signer, inventory] = await Promise.all([
    client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "feeBps" }),
    client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "halted" }),
    client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "quoteSigner" }),
    client.readContract({ address: buy ? stock.token : dep.usdc, abi: erc20BalanceAbi, functionName: "balanceOf", args: [dep.desk] }),
  ]).catch(() => {
    throw new QuoteError("Couldn't read the desk on Arc just now. Try again in a moment.", 503);
  });
  const account = privateKeyToAccount(key);
  if (halted) throw new QuoteError("The stock desk is paused.", 503);
  if (getAddress(signer) !== account.address) throw new QuoteError("This server's quote key isn't the desk's signer.", 503);
  const fee = (usdcAmount * BigInt(feeBps)) / 10_000n;
  // Buy: the desk hands over mirrors; sell: it pays usdcAmount - fee and the fee.
  const need = buy ? mirrorAmount : usdcAmount;
  if (inventory === 0n) {
    throw new QuoteError(buy ? `The desk has no ${stock.mirrorSymbol} in stock yet. Check back soon.` : `The desk has no USDC to buy ${stock.mirrorSymbol} back yet. Check back soon.`, 409);
  }
  if (inventory < need) {
    const max = buy ? `${(Number(inventory) / 10 ** stock.decimals).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${stock.mirrorSymbol}` : `${(Number(inventory) / 1e6).toFixed(2)} USDC`;
    throw new QuoteError(`The desk can fill up to ${max} right now. Try a smaller amount.`, 409);
  }
  // Desk v5 fills only near the on-chain oracle price and within its USDC limits: refuse here what
  // the chain would refuse, so nobody signs (or pays gas for) a fill that can't land.
  if (dep.oracle) {
    const [[fair, fresh], band, tradable] = await Promise.all([
      client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "fairUsdc", args: [stock.token, mirrorAmount] }),
      client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "bandBps" }),
      client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "tradable", args: [stock.token] }),
    ]).catch(() => {
      throw new QuoteError("Couldn't read the on-chain price just now. Try again in a moment.", 503);
    });
    if (!fresh || fair === 0n) throw new QuoteError("The on-chain price for this mirror is stale or paused. Try again shortly.", 503);
    const off = usdcAmount > fair ? usdcAmount - fair : fair - usdcAmount;
    // a 0.25% margin so the price can move a little before the fill lands
    if (off * 10_000n > fair * BigInt(Math.max(0, Number(band) - 25))) {
      throw new QuoteError("That size moves the price too far from the on-chain price. Try a smaller amount.", 409);
    }
    if (tradable < usdcAmount) throw new QuoteError(`The desk can trade up to ${(Number(tradable) / 1e6).toFixed(2)} USDC of this mirror right now.`, 409);
  }

  const quote = {
    user,
    token: stock.token,
    buy,
    mirrorAmount,
    usdcAmount,
    expiry: BigInt(Math.floor(Date.now() / 1000) + MIRROR_QUOTE_TTL_S),
    nonce: BigInt(`0x${randomBytes(32).toString("hex")}`),
    feeBps: Number(feeBps),
  };
  const signature = b.preview === true
    ? null
    : await account.signTypedData({ domain: mirrorDeskDomain(chainId, dep.desk), types: MIRROR_QUOTE_TYPES, primaryType: "Quote", message: quote });
  return {
    quote: { ...quote, mirrorAmount: mirrorAmount.toString(), usdcAmount: usdcAmount.toString(), expiry: quote.expiry.toString(), nonce: quote.nonce.toString() },
    signature,
    desk: dep.desk,
    chainId,
    fee: fee.toString(),
    feeBps: Number(feeBps),
    spreadBps: spread,
    routeAmount: routeAmount.toString(),
    testnet: dep.testnet,
  };
}
