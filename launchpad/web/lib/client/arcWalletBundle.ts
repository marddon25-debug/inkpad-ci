"use client";
// The money path for the Arc wallet bundle (lib/arcWalletBundle.ts is the pure math). The deployer
// (the connected wallet) pays the platform fee and funds each burner with USDC; each burner then
// signs its OWN approve + buy with its local key, so the wallets end up independently holding USDC
// and tokens and can be managed (buy more / sell) the same way afterwards.
//
// Arc note: USDC is the gas token and the native balance == the 0x3600 ERC-20 balance (1e12 apart),
// so funding a burner with one USDC transfer covers both its gas and what it spends.
//
// Reads and the burners' own writes run on plain viem clients (clean abi inference); only the
// deployer's funding transfers go through the injected wallet, which the caller supplies.
import {
  createWalletClient, createPublicClient, http, fallback, erc20Abi, getAddress, parseUnits, formatUnits, maxUint256,
  parseAbi, parseSignature, encodeFunctionData, decodeFunctionResult, zeroAddress, keccak256, encodeAbiParameters, toHex, type Abi, type Address, type Chain, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signTypedData, writeContract as wagmiWrite, waitForTransactionReceipt as wagmiWait } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcLaunchersFor, getChain } from "@/lib/chains";
import { resolveArcTokenLauncher, type ArcLauncherRead } from "@/lib/arcLaunchers";
import { withBase } from "@/lib/basePath";
import { kickTrades, postOptimisticTrades, dropOptimisticTx, type OptimisticTrade } from "@/lib/client/liveTrades";
import { bumpLiveTick } from "@/lib/client/useLiveTick";
import { RPC_ALTERNATES } from "@/lib/cctp";
import { ARC_V4_VENUE_ABI } from "@/lib/client/arcV4Launch";
import { PAD_FEE_ROUTER_ABI } from "@/components/arc/ArcVenueTrade";
import { BUNDLE_TRADER_ABI } from "@/lib/client/bundleTraderDeploy";
import { getBundleTrader, getBundleSwap, getUniRouter } from "@/lib/client/arcContractsClient";
import { fastRouterFor } from "@/lib/fastRouter/config";
import { UNI_ROUTER_ABI, launcherRouteExactOut, applySlippage } from "@/lib/fastRouter/route";
import { explainTradeError, isPoolEmptyError } from "@/lib/client/tradeErrors";
import { BUNDLE_SWAP_ABI, KYBER_ROUTER_ARC } from "@/lib/client/bundleSwapDeploy";
import {
  BUNDLE_FEE_WALLET, GAS_BUFFER_USDC, USDC_DECIMALS, bundleBuyTotal, bundleFeeOf, fundingPerWallet, type BundleLeg,
} from "@/lib/arcWalletBundle";
import { isCapacityRefusal, referralSplit } from "@/lib/bundleDesk";
import { reportBundleFee } from "@/lib/client/referral";
import { proxyFetch, sharedGate } from "@/lib/client/bundle/rpcGate";
import { pairFundPlan, stockToUsd6, usdToStock, PAIR_MIN_USDC } from "@/lib/arcBundlePair";
import { mirrorByAddress } from "@/lib/mirrors";
import { usdcAllowanceOverride } from "@/lib/arcUsdcAllowance";

const CHAIN_ID = ARC_MAINNET_CHAIN_ID;
const USDC = getAddress(ARC_MAINNET_USDC);
const RPC = getChain("arc-mainnet").rpcUrl;
const DEFAULT_SLIP_BPS = 500n; // 5% - a bundle moves the price across its own legs, so keep room.

// Arc's primary public RPC (rpc.mainnet.arc.io) is INTERMITTENT - a single hiccup surfaced as
// "HTTP request failed" and killed the whole bundle on the first read (venue()). The endpoints
// flip-flop (one is down while another answers), so a fallback transport with retries fails over
// instead of throwing. Same endpoint set the trade panel uses via wagmi (RPC_ALTERNATES in
// lib/cctp.ts: Blockdaemon + thirdweb), so both paths share one source of truth - configured RPC
// first, then the alternates. All serve eth_call + getLogs + sendRawTransaction (verified on chain).
// 2026-10-24: rpc.mainnet.arc.io answers 429 "rate limit exceeded" to browsers, so putting it first cost
// every call ~1 s of retries before the fallback moved on. Blockdaemon (~100 ms) goes first, then the rest.
const ARC_RPCS = [...new Set([...(RPC_ALTERNATES[ARC_MAINNET_CHAIN_ID] ?? []), RPC].filter(Boolean))];
const arcTransport = () =>
  fallback(ARC_RPCS.map((u) => http(u, { retryCount: 2, retryDelay: 400, timeout: 12_000 })), { retryCount: 0 });
// READS go through this site's own keyed Arc proxy first (/api/arc/rpc: same origin, no browser rate limit),
// then the public endpoints. The public ones throttle bursts from a browser - funding 10+ wallets failed with
// "HTTP request failed … rpc.mainnet.arc.io" once every door had refused the same multicall (2026-10-24).
// Sends keep arcTransport (the proxy is for reads).
const ARC_PROXY = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/arc/rpc")}` : "";
// The proxy takes JSON-RPC batch arrays (≤100 reads, 2026-10-29): a 300-wallet bundle's nonce + balance reads go out as a
// few array POSTs instead of hundreds of single ones that ran past the per-visitor budget mid-bundle. Public endpoints
// stay one request each (their batch support varies). Every proxy request spends this USER's shared budget first
// (lib/client/bundle/rpcGate.ts: 480 of the proxy's 600 items/IP/min, all tabs together), so a 300-wallet bundle waits
// its turn instead of running into 429s and spilling onto the throttled public endpoints.
const readTransport = () =>
  fallback([...new Set([...(ARC_PROXY ? [ARC_PROXY] : []), "https://arc.gateway.tenderly.co", ...ARC_RPCS])].map((u) => http(u, { retryCount: 2, retryDelay: 400, timeout: 15_000, ...(u === ARC_PROXY ? { batch: { batchSize: 100, wait: 8 }, fetchFn: proxyFetch() } : {}) })), { retryCount: 1 });

const arcChain: Chain = {
  id: CHAIN_ID,
  name: "Arc",
  nativeCurrency: { name: "USD Coin", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: ARC_RPCS } },
  // Canonical Multicall3 — verified deployed on Arc mainnet.
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
};
// batch.multicall: concurrent readContract calls in the same tick are folded into ONE Multicall3
// eth_call. Loading 100 bundle wallets was 200 RPC reads against rate-limited Arc endpoints; now it
// is a couple of calls, so the dashboard opens fast.
// pollingInterval: Arc confirms in < 1 s, but viem's default receipt poll is 4 s - every confirmed tx sat
// idle ~4 s before the next step. 300 ms makes a sell/buy finish when the chain does.
// viem splits a multicall batch on the calls' RAW calldata (a balanceOf is 36 bytes), but the request body carries each
// call aggregate3-encoded (224 bytes) and hex (×2): ~12× the calldata. The site's proxy refuses bodies over 64 KiB
// (/api/arc/rpc, readJsonCapped 65_536), so the old 65_536 - and a 28_000 that still sent 179 KB on a Recover - came back
// 413 and fell through to the throttled public endpoints, where reads failed (2026-10-28/29). 4 KB = ≤113 balance reads
// = a ≤ 51 KB body; a 200-wallet Recover is a few parallel calls instead of one refused one.
export const READ_BATCH_BYTES = 4_096;
const pub = createPublicClient({ chain: arcChain, transport: readTransport(), pollingInterval: 150, batch: { multicall: { batchSize: READ_BATCH_BYTES, wait: 16 } } });
const burnerClient = (secret: Hex) => createWalletClient({ account: privateKeyToAccount(secret), chain: arcChain, transport: arcTransport() });
type Burner = ReturnType<typeof burnerClient>;

export type LegPhase = "idle" | "funding" | "buying" | "selling" | "done" | "failed" | "skipped";
export interface LegState { address: Address; phase: LegPhase; note?: string; hash?: Hex; /** the block it landed in (the Results panel shows the spread) */ block?: number; /** accepted, not landed: expected balance change (lib/bundle/adapter.ts LegResult.delta) */ delta?: { quote: bigint; tokens: bigint } }

const VENUE_KEY_ABI = parseAbi(["function keyOf(address token) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"]);

/** The Arc UniRouter when it is live - the build env, or the owner's on-chain registration (no redeploy). Null keeps
 *  every bundle buy on the exact-INPUT venue path (hook fee in the token). When live, a USDC bundle buy can go
 *  exact-OUTPUT so the hook's platform+creator fee lands in USDC. The single dormancy switch for the bundle path. */
async function arcBundleExactOutRouter(): Promise<Address | null> {
  const env = fastRouterFor("arc-mainnet");
  if (env) return env;
  try {
    const a = await getUniRouter();
    return /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a) ? getAddress(a) : null;
  } catch { return null; }
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const floor = (q: bigint, slipBps: bigint) => (q * (10_000n - slipBps)) / 10_000n;
const waitOk = async (hash: Hex) => { const rc = await pub.waitForTransactionReceipt({ hash }); if (rc.status !== "success") throw new Error("reverted"); return hash; };
const balanceOf = (asset: Address, who: Address) => pub.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [who] });

/** The TOKEN's venue (always) and its atomic fee router (when the venue exposes one), read from the launcher that
 *  launched the token (AS or Dyn, by getLaunch(token)) - the same resolution the single-wallet trade panel uses.
 *  Each launcher has its own venue, so a sell must approve THAT venue. */
export async function resolveVenue(token: Address): Promise<{ venue: Address; router: Address | null; quote: Address }> {
  const launchers = arcLaunchersFor(getChain("arc-mainnet"));
  if (!launchers.length) throw new Error("No Arc v4 launcher configured.");
  const read: ArcLauncherRead = (a) => pub.readContract({ address: a.address, abi: a.abi, functionName: a.functionName, args: a.args ?? [] }) as Promise<unknown>;
  const owner = await resolveArcTokenLauncher(read, token, launchers);
  if (!owner) throw new Error("This token was not launched by an Arc launcher this app trades.");
  const venue = owner.venue;
  let router: Address | null = null;
  try {
    const r = await pub.readContract({ address: venue, abi: ARC_V4_VENUE_ABI, functionName: "feeRouter" });
    if (r && !/^0x0{40}$/i.test(r)) router = getAddress(r);
  } catch { /* an older venue has no feeRouter(): trade straight through the venue */ }
  // The pool's quote, read ONCE per token: Arc USDC for every launcher token, except the pair launcher's tokens, which are
  // quoted in a Uni stock (18 dp). A venue without quoteOf() is USDC-only.
  let quote: Address = USDC;
  try {
    const q = await pub.readContract({ address: venue, abi: ARC_V4_VENUE_ABI, functionName: "quoteOf", args: [getAddress(token)] });
    if (q && !/^0x0{40}$/i.test(q)) quote = getAddress(q);
  } catch { /* USDC */ }
  return { venue, router, quote };
}

/** A token's pool quote when it is a Uni stock (a pair-launcher token), else null (USDC, or another launchpad's token).
 *  Cached per token for the session (a failed read is retried after 60 s, reading as USDC meanwhile). */
export interface BundlePair { quote: Address; symbol: string; decimals: number }
const pairCache = new Map<string, { at: number; p: Promise<BundlePair | null> }>();
export function bundlePairOf(token: Address): Promise<BundlePair | null> {
  const k = token.toLowerCase();
  const hit = pairCache.get(k);
  if (hit) return hit.p;
  const p = venueOf(getAddress(token)).then((v) => {
    if (v.quote === USDC) return null;
    const s = mirrorByAddress(v.quote);
    return { quote: v.quote, symbol: s?.mirrorSymbol ?? "stock", decimals: s?.decimals ?? 18 };
  }, () => {
    setTimeout(() => { if (pairCache.get(k)?.p === p) pairCache.delete(k); }, 60_000);
    return null;
  });
  pairCache.set(k, { at: Date.now(), p });
  return p;
}

// USD per whole stock for each pair token, from the token API (priceUsd / priceBase), cached 20 s. The dashboard sizes
// every buy in USDC; on a pair token the engine turns that USDC size into the stock at this price.
const stockUsdCache = new Map<string, { at: number; p: Promise<number> }>();
export function setBundleStockUsd(token: Address, usdPerStock: number): void {
  if (Number.isFinite(usdPerStock) && usdPerStock > 0) stockUsdCache.set(token.toLowerCase(), { at: Date.now(), p: Promise.resolve(usdPerStock) });
}
export function bundleStockUsd(token: Address): Promise<number> {
  const k = token.toLowerCase();
  const hit = stockUsdCache.get(k);
  if (hit && Date.now() - hit.at < 20_000) return hit.p;
  const p = fetch(withBase(`/api/token/${token}?chain=arc-mainnet`)).then((r) => r.json()).then((d) => {
    const usd = Number(d?.token?.priceUsd), base = Number(d?.token?.priceBase);
    return usd > 0 && base > 0 ? usd / base : 0;
  }).catch(() => 0);
  p.then((v) => { if (!v) stockUsdCache.delete(k); });
  stockUsdCache.set(k, { at: Date.now(), p });
  return p;
}

/** Each burner's USDC and token balance, for the manage view. `ok: false` = the read failed (rate limit): the
 *  balances are 0 placeholders, NOT a real zero - callers keep the last good value. A failed read used to come back
 *  as 0, so a throttled refresh showed holders as "Empty" and the desk left them out of the next sell. Reads that
 *  fail in the batched multicall get one more try each, on their own. */
/** On a Uni-stock PAIR token the user still sees USDC: `usdc` is the wallet's USDC PLUS its stock's USD value (6 dp, at
 *  the stock's live price), so every buy is sized in USDC and every value/P&L is in USD; `gasUsdc` is the plain USDC it
 *  holds (its gas) and `stock` the raw stock. On a USDC token both extras are absent and `usdc` is the USDC, as ever. */
export async function readBundlePositions(token: Address, wallets: readonly Address[]): Promise<{ address: Address; usdc: bigint; tokens: bigint; ok: boolean; gasUsdc?: bigint; stock?: bigint }[]> {
  const tkn = getAddress(token);
  const pair = await bundlePairOf(tkn).catch(() => null);
  if (pair) {
    const px = await bundleStockUsd(tkn);
    const one = (a: Address) => Promise.all([balanceOf(USDC, a), balanceOf(tkn, a), balanceOf(pair.quote, a)]);
    return Promise.all(wallets.map(async (a) => {
      try {
        const [gas, tokens, stock] = await one(a).catch(async () => { await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)); return one(a); });
        return { address: a, usdc: gas + stockToUsd6(stock, px, pair.decimals), tokens, ok: true, gasUsdc: gas, stock };
      } catch {
        return { address: a, usdc: 0n, tokens: 0n, ok: false };
      }
    }));
  }
  const one = (a: Address) => Promise.all([balanceOf(USDC, a), balanceOf(tkn, a)]);
  return Promise.all(wallets.map(async (a) => {
    try {
      const [usdc, tokens] = await one(a).catch(async () => { await new Promise((r) => setTimeout(r, 250 + Math.random() * 250)); return one(a); });
      return { address: a, usdc, tokens, ok: true };
    } catch {
      return { address: a, usdc: 0n, tokens: 0n, ok: false };
    }
  }));
}

/** readBundlePositions, with the unread wallets read again (up to `rounds` passes, backing off): recovering a bundle
 *  must not lose a wallet to one throttled read. Whatever is still `ok: false` after that, the caller reports. */
export async function readBundlePositionsAll(token: Address, wallets: readonly Address[], rounds = 3): Promise<Awaited<ReturnType<typeof readBundlePositions>>> {
  const out = await readBundlePositions(token, wallets);
  for (let r = 1; r < rounds && out.some((x) => !x.ok); r++) {
    await new Promise((res) => setTimeout(res, 400 * r));
    const miss = out.map((x, i) => (x.ok ? -1 : i)).filter((i) => i >= 0);
    const again = await readBundlePositions(token, miss.map((i) => wallets[i]));
    miss.forEach((i, k) => { if (again[k]?.ok) out[i] = again[k]; });
  }
  return out;
}

/** Whether each wallet has already approved the venue (sells) and the router/venue (buys), so the table
 *  can show approval state and Approve all only sends what is missing. One multicall-batched pass. */
export async function readApprovals(token: Address, wallets: readonly Address[]): Promise<{ sell: boolean; buy: boolean }[]> {
  const tkn = getAddress(token);
  const { venue, router, quote } = await venueOf(tkn);
  const HALF = maxUint256 / 2n; // an approve-max stays "approved" however much it has been spent down
  return Promise.all(wallets.map(async (a) => {
    const [s, b] = await Promise.all([
      pub.readContract({ address: tkn, abi: erc20Abi, functionName: "allowance", args: [a, venue] }).catch(() => 0n),
      // a buy spends the pool's quote (USDC, or the Uni stock on a pair token) through the router
      pub.readContract({ address: quote, abi: erc20Abi, functionName: "allowance", args: [a, router ?? venue] }).catch(() => 0n),
    ]);
    return { sell: s > HALF, buy: b > HALF };
  }));
}

/** A burner approves `spender` for `amount` of `asset` only when its allowance is short. With
 *  `approveMax` it approves the max once, so later sells skip the approval tx entirely (one tx per
 *  sell instead of two) — used only for the token → the platform's own venue. */
async function ensureAllowance(client: Burner, owner: Address, asset: Address, spender: Address, amount: bigint, approveMax = false) {
  const allowance = await pub.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (allowance >= amount) return;
  await waitOk(await client.writeContract({ address: asset, abi: erc20Abi, functionName: "approve", args: [spender, approveMax ? maxUint256 : amount] }));
}

/** One burner buys `buyUsdc` of `token` for itself (approve + v4Buy/venue.buy), min-out floored. */
async function burnerBuy(secret: Hex, who: Address, token: Address, buyUsdc: bigint, venue: Address, router: Address | null, slipBps: bigint, exactOutRouter: Address | null = null, quote: Address = USDC): Promise<Hex> {
  const client = burnerClient(secret);
  // FEE IN USDC: when UniRouter is live and the pool is USDC-quoted, buy EXACT-OUTPUT through it so the dyn-fee hook
  // takes its platform+creator fee on the USDC input (lands in USDC), not in the token. Dormant+fallback-safe: a null
  // exactOutRouter (UniRouter not on Arc) or a non-USDC quote (a Uni-stock PAIR pool) drops through to the venue path.
  if (exactOutRouter && quote === USDC) {
    const key = await pub.readContract({ address: venue, abi: VENUE_KEY_ABI, functionName: "keyOf", args: [token] })
      .then((k) => ({ fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) }))
      .catch(() => null);
    if (key) {
      // size the exact token output from the venue's own exact-input estimate of `buyUsdc`, cut by slippage; maxIn = buyUsdc.
      // The wallet has not approved the router/venue yet (it approves UniRouter below), so the estimate runs with an
      // allowance state override: without it a fresh bundle wallet's estimate reverted "transfer amount exceeds
      // allowance" and its buy failed (audit r6 2026-11-11, reproduced by eth_call on Arc and scripts/arc-bundle-fork).
      const stateOverride = usdcAllowanceOverride(who, router ?? venue);
      const { result } = router
        ? await pub.simulateContract({ account: who, address: router, abi: PAD_FEE_ROUTER_ABI, functionName: "v4Buy", args: [venue, token, buyUsdc, 0n, who, deadline()], stateOverride })
        : await pub.simulateContract({ account: who, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "buy", args: [token, buyUsdc, 0n, who, deadline()], stateOverride });
      const amountOut = applySlippage(result as bigint, Number(slipBps));
      if (amountOut > 0n) {
        await ensureAllowance(client, who, quote, exactOutRouter, buyUsdc, true);
        const e = launcherRouteExactOut({ usdc: quote, token, amountOut, maxIn: buyUsdc, to: who, deadline: deadline(), key });
        return waitOk(await client.writeContract({ address: exactOutRouter, abi: UNI_ROUTER_ABI, functionName: "swapExactOut", args: [e] }));
      }
    }
  }
  // Max once to the platform's own router/venue (as sells already do), so every later buy is ONE tx. A pair token's buy
  // spends the Uni stock, so the stock is what gets approved.
  await ensureAllowance(client, who, quote, router ?? venue, buyUsdc, true);
  if (router) {
    const { result } = await pub.simulateContract({ account: who, address: router, abi: PAD_FEE_ROUTER_ABI, functionName: "v4Buy", args: [venue, token, buyUsdc, 0n, who, deadline()] });
    return waitOk(await client.writeContract({ address: router, abi: PAD_FEE_ROUTER_ABI, functionName: "v4Buy", args: [venue, token, buyUsdc, floor(result, slipBps), who, deadline()] }));
  }
  const { result } = await pub.simulateContract({ account: who, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "buy", args: [token, buyUsdc, 0n, who, deadline()] });
  return waitOk(await client.writeContract({ address: venue, abi: ARC_V4_VENUE_ABI, functionName: "buy", args: [token, buyUsdc, floor(result, slipBps), who, deadline()] }));
}

/** One burner sells `tokenAmount` of `token`, then forwards its share of the 3%/10 platform fee (on
 *  the USDC it just received) to the owner wallet - so sells are feed the same as buys, and no wallet
 *  but the burner itself ever moves its funds. */
async function burnerSell(secret: Hex, who: Address, token: Address, tokenAmount: bigint, venue: Address, router: Address | null, slipBps: bigint, feeBps: number, quote: Address = USDC) {
  const client = burnerClient(secret);
  // EVERY sell (router or direct) is pulled by the VENUE, not the router: v4Sell calls
  // venue.sellFor(token, msg.sender, …), so the venue runs transferFrom on the seller. Approving the
  // router instead made that transferFrom fail with TransferFromFailed (0x90b8ec18). Same rule the
  // single-wallet trade panel uses ("every sell is pulled by the venue").
  await ensureAllowance(client, who, token, venue, tokenAmount, true);
  const before = await balanceOf(quote, who);
  if (router) {
    const { result } = await pub.simulateContract({ account: who, address: router, abi: PAD_FEE_ROUTER_ABI, functionName: "v4Sell", args: [venue, token, tokenAmount, 0n, who, deadline()] });
    await waitOk(await client.writeContract({ address: router, abi: PAD_FEE_ROUTER_ABI, functionName: "v4Sell", args: [venue, token, tokenAmount, floor(result, slipBps), who, deadline()] }));
  } else {
    const { result } = await pub.simulateContract({ account: who, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "sell", args: [token, tokenAmount, 0n, who, deadline()] });
    await waitOk(await client.writeContract({ address: venue, abi: ARC_V4_VENUE_ABI, functionName: "sell", args: [token, tokenAmount, floor(result, slipBps), who, deadline()] }));
  }
  // proceeds in the pool's quote (USDC, or the Uni stock on a pair token: that fee is paid in the stock)
  const proceeds = (await balanceOf(quote, who)) - before;
  const fee = proceeds > 0n ? (proceeds * BigInt(feeBps)) / 10_000n : 0n;
  if (fee > 0n) await waitOk(await client.writeContract({ address: quote, abi: erc20Abi, functionName: "transfer", args: [BUNDLE_FEE_WALLET, fee] }));
}

export interface FundBuyParams {
  token: Address;
  legs: BundleLeg[]; // address, secret, buyUsdc
  /** Transfer `amount` of USDC from the connected wallet to `to` (the injected-wallet signer). */
  fundFromDeployer: (to: Address, amount: bigint) => Promise<void>;
  slipBps?: bigint;
  onLeg?: (states: LegState[]) => void;
}

/** Open the bundle: pay the platform fee, fund each burner, then each burner buys itself. The
 *  deployer's transfers are signed through the injected wallet (`fundFromDeployer`); the burners'
 *  approve/buy are signed locally. A leg that errors is marked failed and the rest continue. */
export async function fundAndBuy(p: FundBuyParams): Promise<{ states: LegState[]; filled: number }> {
  const live = p.legs.filter((l) => l.buyUsdc > 0n);
  const slipBps = p.slipBps ?? DEFAULT_SLIP_BPS;
  const { venue, router, quote } = await resolveVenue(p.token);
  // USDC funding buys nothing on a Uni-stock pair token: that bundle opens through fundAndBuyPair (stock funding).
  if (quote !== USDC) throw new Error("This token trades against a Uni stock - open the bundle with Fund & buy in USDC (pair).");
  const states: LegState[] = live.map((l) => ({ address: l.address, phase: "idle" as LegPhase }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  // resolve the UniRouter once (not per burner): when live, each burner buys exact-output so the hook fee lands in USDC
  const exOutRouter = await arcBundleExactOutRouter();

  // 1) Platform bundle fee on the total bought → owner wallet (one deployer transfer).
  const fee = bundleFeeOf(bundleBuyTotal(live.map((l) => l.buyUsdc)), live.length);
  if (fee > 0n) await p.fundFromDeployer(BUNDLE_FEE_WALLET, fee);

  // 2) Fund every burner (buy + gas headroom), then 3) each burner buys itself. Funding is signed
  //    by the ONE deployer wallet, so it stays sequential (a single nonce). But each burner's
  //    approve+buy is signed by its OWN key, so they run CONCURRENTLY - a buy fires the moment its
  //    wallet is funded, and up to BUY_CONCURRENCY run at once, so the buys land together instead
  //    of one-at-a-time. The cap is deliberate: Arc's RPC rate-limits and drops concurrent bursts,
  //    and a bundle can be 100 wallets, so firing all at once unbounded would fail more, not less.
  let filled = 0;
  let inFlight = 0;
  const buys: Promise<void>[] = [];
  const waitSlot = async () => { while (inFlight >= BUY_CONCURRENCY) await new Promise((r) => setTimeout(r, 50)); };
  for (let i = 0; i < live.length; i++) {
    const leg = live[i];
    const idx = i;
    try {
      states[idx].phase = "funding"; emit();
      await p.fundFromDeployer(leg.address, fundingPerWallet(leg.buyUsdc));
    } catch (e) {
      states[idx] = { address: leg.address, phase: "failed", note: errText(e) }; emit();
      continue;
    }
    states[idx].phase = "buying"; emit();
    await waitSlot();
    inFlight++;
    buys.push(
      burnerBuy(leg.secret, leg.address, p.token, leg.buyUsdc, venue, router, slipBps, exOutRouter)
        .then((bh) => { states[idx] = { address: leg.address, phase: "done", hash: bh }; filled++; })
        .catch((e) => { states[idx] = { address: leg.address, phase: "failed", note: errText(e) }; })
        .finally(() => { inFlight--; emit(); }),
    );
  }
  await Promise.all(buys);
  return { states, filled };
}

export interface SellParams {
  token: Address;
  wallets: { address: Address; secret: Hex; tokens: bigint }[];
  pct: number; // 1..100 of each wallet's tokens
  feeBps: number; // the bundle's 3%/10 rate, charged on sell proceeds
  slipBps?: bigint;
  onLeg?: (states: LegState[]) => void;
}

/** Sell `pct`% of each wallet's tokens - in ONE transaction for the whole bundle when the trade router is live,
 *  otherwise every wallet signs its own sell, all fired at the same moment (runLegsBulk). */
export async function sellBundle(p: SellParams): Promise<{ states: LegState[]; sold: number }> {
  const pct = BigInt(Math.max(1, Math.min(100, Math.round(p.pct))));
  const r = await runLegsBulk({
    token: p.token, side: "sell", feeBps: p.feeBps, slipBps: p.slipBps, onLeg: p.onLeg,
    legs: p.wallets.map((w) => ({ address: w.address, secret: w.secret, amount: (w.tokens * pct) / 100n })),
  });
  return { states: r.states, sold: r.ok };
}

/** How many burner buys/sells run at once. Bounded because Arc's RPC rate-limits and drops large
 *  concurrent bursts; high enough that a bundle fills "all at once" rather than one tx at a time. */
const BUY_CONCURRENCY = 20;
/** Sells: more at once — each wallet's sell is one tx once its venue approval exists. */
const SELL_CONCURRENCY = 25;

/** Run `worker(0..n-1)` with at most `limit` in flight at once. */
async function runPool(n: number, limit: number, worker: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, n) }, async () => {
    while (next < n) {
      const i = next++;
      await worker(i);
    }
  });
  await Promise.all(runners);
}

export interface SweepParams {
  token: Address;
  to: Address; // where every burner sends its tokens + leftover USDC (e.g. the deployer)
  wallets: { address: Address; secret: Hex }[];
  onLeg?: (states: LegState[]) => void;
}
/** Reclaim/consolidate: every burner sends its token balance and its leftover USDC to `to`. This
 *  is the user moving their OWN funds, not a trade, so no platform fee is charged. Each burner signs
 *  with its own key, so they run concurrently (bounded). A small USDC reserve is kept back to pay
 *  the final transfer's gas (on Arc, USDC is the gas token). */
export async function sweepBundle(p: SweepParams): Promise<{ states: LegState[]; swept: number }> {
  const GAS_RESERVE = GAS_BUFFER_USDC; // every wallet keeps its gas (pays the sweep's own gas and any later sell)
  const states: LegState[] = p.wallets.map((w) => ({ address: w.address, phase: "idle" as LegPhase }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  let swept = 0;
  // a Uni-stock pair token: the wallets' stock goes along too (null on a USDC token: nothing changes there)
  const [fees, pair] = await Promise.all([feesNow(), bundlePairOf(getAddress(p.token)).catch(() => null)]);
  await runPool(p.wallets.length, SELL_CONCURRENCY, async (i) => {
    const w = p.wallets[i];
    try {
      states[i].phase = "selling"; emit(); // "moving"
      const client = burnerClient(w.secret);
      // Both transfers go out back to back (local nonce, fixed gas), then both receipts are awaited.
      const [tkBal, usdcBal, nonce0, stockBal] = await Promise.all([balanceOf(p.token, w.address), balanceOf(USDC, w.address), pendingNonce(w.address), pair ? balanceOf(pair.quote, w.address) : Promise.resolve(0n)]);
      const send = usdcBal > GAS_RESERVE ? usdcBal - GAS_RESERVE : 0n;
      let nonce = nonce0;
      const sent: Hex[] = [];
      // A launch token's transfer also updates its dividend vault (~70k+ gas, more than a plain transfer):
      // measure it for THIS wallet and amount, with headroom. A fixed 70k ran out of gas (2026-10-24).
      if (tkBal > 0n) {
        const est = await pub.estimateContractGas({ account: w.address, address: p.token, abi: erc20Abi, functionName: "transfer", args: [p.to, tkBal] }).catch(() => 150_000n);
        sent.push(await client.writeContract({ address: p.token, abi: erc20Abi, functionName: "transfer", args: [p.to, tkBal], nonce: nonce++, gas: (est * 13n) / 10n + 20_000n, ...fees }));
      }
      if (pair && stockBal > 0n) {
        const est = await pub.estimateContractGas({ account: w.address, address: pair.quote, abi: erc20Abi, functionName: "transfer", args: [p.to, stockBal] }).catch(() => 150_000n);
        sent.push(await client.writeContract({ address: pair.quote, abi: erc20Abi, functionName: "transfer", args: [p.to, stockBal], nonce: nonce++, gas: (est * 13n) / 10n + 20_000n, ...fees }));
      }
      if (send > 0n) sent.push(await client.writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [p.to, send], nonce: nonce++, gas: TRANSFER_GAS, ...fees }));
      const rcs = await Promise.all(sent.map((hash) => pub.waitForTransactionReceipt({ hash })));
      if (rcs.some((r) => r.status !== "success")) throw new Error("a transfer reverted");
      if (tkBal > 0n || send > 0n || stockBal > 0n) { states[i] = { address: w.address, phase: "done" }; swept++; }
      else states[i] = { address: w.address, phase: "skipped", note: "empty" };
      emit();
    } catch (e) {
      states[i] = { address: w.address, phase: "failed", note: errText(e) }; emit();
    }
  });
  return { states, swept };
}

/** CASH OUT for a Uni-stock pair token, step 1: every wallet sends its whole stock balance to `to` (the connected
 *  wallet), which then sells it for USDC in ONE instant sell (the caller: an instant sell pays a Chainlink fee each, so
 *  it is never done per wallet). Tokens and USDC gas stay where they are. Returns the stock that was sent. */
export async function sweepQuote(p: { token: Address; to: Address; wallets: { address: Address; secret: Hex }[]; onLeg?: (states: LegState[]) => void }): Promise<{ states: LegState[]; swept: number; total: bigint }> {
  const pair = await bundlePairOf(getAddress(p.token));
  if (!pair) throw new Error("This token trades in USDC - there is no stock to cash out.");
  const states: LegState[] = p.wallets.map((w) => ({ address: w.address, phase: "idle" as LegPhase }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  let swept = 0, total = 0n;
  const fees = await feesNow();
  await runPool(p.wallets.length, SELL_CONCURRENCY, async (i) => {
    const w = p.wallets[i];
    try {
      const bal = await balanceOf(pair.quote, w.address);
      if (bal <= 0n) { states[i] = { address: w.address, phase: "skipped", note: "no stock" }; emit(); return; }
      states[i].phase = "selling"; emit();
      const est = await pub.estimateContractGas({ account: w.address, address: pair.quote, abi: erc20Abi, functionName: "transfer", args: [p.to, bal] }).catch(() => 150_000n);
      const hash = await burnerClient(w.secret).writeContract({ address: pair.quote, abi: erc20Abi, functionName: "transfer", args: [p.to, bal], nonce: await pendingNonce(w.address), gas: (est * 13n) / 10n + 20_000n, ...fees });
      await waitOk(hash);
      total += bal; swept++;
      states[i] = { address: w.address, phase: "done", hash }; emit();
    } catch (e) {
      states[i] = { address: w.address, phase: "failed", note: errText(e) }; emit();
    }
  });
  return { states, swept, total };
}

export interface FundBuyPairParams {
  token: Address;
  legs: BundleLeg[]; // address, secret, buyUsdc (the USDC each wallet buys for)
  /** The connected wallet's ONE instant USDC -> stock buy for `usdcTotal`; resolves to the stock that ARRIVED (raw). */
  buyStock: (usdcTotal: bigint) => Promise<bigint>;
  /** The connected wallet sends `amount` of `asset` (the stock, or USDC for gas) to `to`. */
  sendFromDeployer: (asset: Address, to: Address, amount: bigint) => Promise<void>;
  /** false = only fund (the wallets buy later from the desk). */
  buy: boolean;
  feeBps: number;
  referrer?: Address | null;
  slipBps?: bigint;
  onLeg?: (states: LegState[]) => void;
}

/** FUND & BUY for a Uni-stock pair token, in USDC from the user's side: ONE instant buy of the stock for the bundle's
 *  USDC total, then each wallet gets its pro-rata share of the stock that arrived plus its usual USDC gas, then (if
 *  `buy`) every wallet buys with its stock - its bundle fee paid in the stock (runLegsBulk, per-wallet engine). */
export async function fundAndBuyPair(p: FundBuyPairParams): Promise<{ states: LegState[]; filled: number; funded: number; stockIn: bigint; shares: bigint[] }> {
  const live = p.legs.filter((l) => l.buyUsdc > 0n);
  const pair = await bundlePairOf(getAddress(p.token));
  if (!pair) throw new Error("This token trades in USDC - use the regular Fund & buy.");
  const usdcTotal = live.reduce((a, l) => a + l.buyUsdc, 0n);
  if (usdcTotal < PAIR_MIN_USDC) throw new Error(`Buys start at ${Number(PAIR_MIN_USDC) / 1e6} USDC in total for this token.`);
  const states: LegState[] = live.map((l) => ({ address: l.address, phase: "funding" as LegPhase, note: `buying ${pair.symbol}` }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  const stockIn = await p.buyStock(usdcTotal);
  if (stockIn <= 0n) throw new Error(`The ${pair.symbol} buy hasn't delivered yet - nothing was sent to the wallets.`);
  const plan = pairFundPlan(live.map((l) => l.buyUsdc), stockIn, p.feeBps);
  // The connected wallet signs every transfer (one nonce): sequential.
  let funded = 0;
  for (let i = 0; i < live.length; i++) {
    try {
      states[i] = { address: live[i].address, phase: "funding", note: "sending" }; emit();
      if (plan.stock[i] > 0n) await p.sendFromDeployer(pair.quote, live[i].address, plan.stock[i]);
      if (plan.gas[i] > 0n) await p.sendFromDeployer(USDC, live[i].address, plan.gas[i]);
      states[i] = { address: live[i].address, phase: p.buy ? "idle" : "done", note: p.buy ? undefined : "funded" }; funded++; emit();
    } catch (e) {
      states[i] = { address: live[i].address, phase: "failed", note: errText(e) }; emit();
    }
  }
  if (!p.buy) return { states, filled: 0, funded, stockIn, shares: plan.stock };
  const okIdx = states.map((s, i) => (s.phase === "failed" ? -1 : i)).filter((i) => i >= 0);
  const r = await runLegsBulk({
    token: p.token, side: "buy", feeBps: p.feeBps, slipBps: p.slipBps, referrer: p.referrer, buyIn: "quote",
    legs: okIdx.map((i) => ({ address: live[i].address, secret: live[i].secret, amount: plan.stock[i] })),
    onLeg: (st) => { st.forEach((x, k) => { states[okIdx[k]] = x; }); emit(); },
  });
  return { states, filled: r.ok, funded, stockIn, shares: plan.stock };
}

// ── Single-wallet legs for the trade desk (portion sells/buys, bulk or paced "slow" execution) ──
// The venue is resolved once per token and reused, so a slow run of hundreds of legs does not
// re-read the launcher each time.
const venueCache = new Map<string, Promise<Venue>>();
const venueOf = (token: Address) => {
  const k = token.toLowerCase();
  let v = venueCache.get(k);
  if (!v) { v = resolveVenue(token); v.catch(() => venueCache.delete(k)); venueCache.set(k, v); }
  return v;
};

/** USDC a burner keeps back so it can still pay gas for later sells / a sweep (Arc USDC is gas). */
export const OWN_BUY_GAS_RESERVE = GAS_BUFFER_USDC;

// ── FAST LEG ENGINE (bulk, slow and per-wallet trades all run through this) ─────────────────────
// Two problems made bulk trades slow AND fail (measured on live state 2026-10-24):
//  1. Every leg was floored at 5% under ITS OWN quote, all taken against the same pre-trade state.
//     Landing together, they eat each other's price: 10 wallets selling 10% of a bundle, the last
//     fill was 14.5% under its quote, so legs 4-10 reverted on slippage. Now ONE eth_simulateV1 runs
//     every leg in sequence (each from its own wallet), and every leg is floored at the WORST rate
//     in that sequence (minus the slippage) - right whatever order the legs actually land in.
//  2. Each leg was approve -> wait -> quote -> estimate -> send -> wait (4 s polls) -> fee -> wait.
//     Now gas comes from the simulation and the nonce is set locally, so a wallet's fee/approve/swap
//     go out back to back and only the receipts are awaited.
// If the simulation endpoint is down, legs run one at a time with their own quote (correct floors,
// just slower).
// eth_simulateV1: dRPC (82 ms) and publicnode (79 ms) serve it ~2.5x faster than thirdweb (198 ms); Blockdaemon
// filters the method. Measured 2026-10-26.
const SIM_RPCS = ["https://arc-mainnet.drpc.org", "https://arc-rpc.publicnode.com", "https://5042.rpc.thirdweb.com"];
// This site's own simulate endpoint first (the server reaches the simulators even where a visitor's network can't -
// 2026-10-26 a DNS failure made every simulation fail and bundles fall back to one wallet at a time), then direct.
const SIM_PROXY = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/arc/simulate")}` : "";
const sim = createPublicClient({ chain: arcChain, transport: fallback([...(SIM_PROXY ? [SIM_PROXY] : []), ...SIM_RPCS].map((u) => http(u, { retryCount: 1, retryDelay: 300, timeout: 20_000 }))) });
// Every simulated call carries an EXPLICIT gas limit (SIM_GAS): eth_simulateV1 otherwise splits the block's gas across its
// calls, and 40 legs (80-120 calls) left each swap ~250k of the ~386k it needs - every swap ran out of gas inside the
// launch hook's afterSwap, read back as "would revert: execution reverted" (2026-11-02: a 200-wallet buy, 1/200 landed).
// 20 legs × (150k + 100k + 1.2M) = 29M stays under the simulated block's 30M.
const SIM_LEGS_PER_BLOCK = 20;
const SIM_GAS = { transfer: "0x249f0", approve: "0x186a0", swap: "0x124f80" } as const; // 150k, 100k, 1.2M
const APPROVE_GAS = 70_000n; // measured 46k
// measured ~45k to a funded wallet but 74,597 to one that never held USDC (audit 2026-11-02 r3-chain-3: 70k ran every
// payout to a FRESH bundle wallet out of gas); Arc's USDC precompile writes a new balance slot
const TRANSFER_GAS = 100_000n;
// Gas limit from the simulation. Kept tight on purpose: Arc gas is paid in the SAME USDC a burner holds, and a
// node refuses a tx unless the wallet covers gasLimit × maxFee up front - a loose limit made 0.02-USDC wallets
// fail "total cost … exceeds the balance" though the sell itself costs ~0.008 (2026-10-24). That was fixed on the
// FEE side (feesNow); the LIMIT keeps real headroom: the simulation under-reads live gas, and a 1.15× limit ran sells
// out of gas (used 355,300 of 355,500). Wallets keep 0.05 USDC of gas, which covers 1.3× comfortably.
const gasFrom = (used: bigint) => (used * 13n) / 10n + 30_000n; // measured swap ~286k-355k
const RATE = 10n ** 36n;

export type TradeLeg = { address: Address; secret: Hex; amount: bigint };
/** `quote`: what a buy spends and a sell pays - Arc USDC, or the Uni stock on a pair-launcher token. */
interface Venue { venue: Address; router: Address | null; quote: Address }
const isPairVenue = (v: Venue) => v.quote !== USDC;
interface PlannedLeg { leg: TradeLeg; fee: bigint; swapIn: bigint; approve: boolean; swapGas: bigint; minOut: bigint; expOut?: bigint; error?: string }
type SimCall = { status: Hex; gasUsed: Hex; returnData: Hex; error?: { message?: string } };

const swapCall = (side: "buy" | "sell", v: Venue, token: Address, who: Address, amountIn: bigint, minOut: bigint, dl: bigint) =>
  v.router
    ? { address: v.router, abi: PAD_FEE_ROUTER_ABI as Abi, functionName: side === "sell" ? "v4Sell" : "v4Buy", args: [v.venue, token, amountIn, minOut, who, dl] }
    : { address: v.venue, abi: ARC_V4_VENUE_ABI as Abi, functionName: side, args: [token, amountIn, minOut, who, dl] };
const spenderOf = (side: "buy" | "sell", v: Venue) => (side === "sell" ? v.venue : v.router ?? v.venue);

/** A leg's simulated revert in plain words (the user saw a bare "would revert: execution reverted"). The revert data is
 *  matched by selector, anywhere in it (a v4 hook can wrap the pool's error). */
export const NO_BUYERS_TEXT = "No buyers in the pool yet: nothing to sell into";
const SIM_REVERTS: Record<string, (side: "buy" | "sell", pair: boolean) => string> = {
  // Uniswap v4 HookCallFailed(): the launch hook's call failed with no reason - in a simulation, it ran out of gas
  "0xa9e35b2f": () => "The launch hook ran out of gas in the simulation - retry",
  // Uniswap v4 PriceLimitAlreadyExceeded: the pool holds no quote (every buy was sold back), its price sits at the floor
  "0x7c9c6e8f": (_s, pair) => (pair ? NO_BUYERS_TEXT : "Pool has no USDC left to sell into"),
  // ERC20InsufficientAllowance / TransferFromFailed / ERC20InsufficientBalance: the wallet can't pay what it spends
  "0xfb8f41b2": (side, pair) => (side === "sell" ? "This wallet hasn't approved the pool for its tokens - use Approve all" : pair ? "This wallet holds no stock to buy with (it buys in the pair's stock) - fund it with Fund & buy" : "This wallet hasn't approved USDC for buying - use Approve all"),
  "0x90b8ec18": (side, pair) => (side === "sell" ? "This wallet doesn't hold that many tokens - refresh and retry" : pair ? "This wallet holds too little stock for this buy - refresh and retry" : "This wallet holds too little USDC for this buy - refresh and retry"),
  "0x7939f424": (side, pair) => (side === "sell" ? "This wallet doesn't hold that many tokens - refresh and retry" : pair ? "This wallet holds too little stock for this buy - refresh and retry" : "This wallet holds too little USDC for this buy - refresh and retry"),
  "0xe450d38c": (side, pair) => (side === "sell" ? "This wallet doesn't hold that many tokens - refresh and retry" : pair ? "This wallet holds too little stock for this buy - refresh and retry" : "This wallet holds too little USDC for this buy - refresh and retry"),
};
function simRevertText(call: SimCall | undefined, side: "buy" | "sell", v: Venue): string {
  const raw = `${call?.returnData ?? ""} ${call?.error?.message ?? ""}`.toLowerCase();
  for (const [sel, say] of Object.entries(SIM_REVERTS)) if (raw.includes(sel.slice(2))) return say(side, isPairVenue(v));
  const known = explainTradeError(new Error(raw));
  if (known !== raw && !/^0x|execution reverted/i.test(known)) return known.slice(0, 120);
  // keep the revert data's selector (a v4 hook wraps its own: WrappedError 0x90bfb865 + the hook's inner selector), so an
  // unknown revert can be identified from the Results row instead of a bare "execution reverted"
  const rd = call?.returnData && call.returnData.length >= 10 ? call.returnData : "";
  // WrappedError(address target, bytes4 selector, bytes reason, bytes details): the inner selector is the reason's first
  // 4 bytes, or the details' when the reason is empty
  const word = (k: number) => rd.slice(10 + 64 * k, 10 + 64 * (k + 1));
  const inner = rd.startsWith("0x90bfb865") && rd.length >= 10 + 64 * 7 ? (BigInt(`0x${word(4) || "0"}`) > 0n ? word(5) : word(6)).slice(0, 8) : "";
  const sel = !rd ? "" : inner ? ` (hook 0x${inner})` : ` (${rd.slice(0, 10)})`;
  return `would revert${call?.error?.message ? `: ${call.error.message.slice(0, 60)}` : ""}${sel}`;
}

/** Sequential simulation of every leg -> per-leg gas + a floor at the worst rate. null = no simulator. */
async function planLegs(token: Address, side: "buy" | "sell", legs: TradeLeg[], feeBps: number, slipBps: bigint, v: Venue): Promise<PlannedLeg[] | null> {
  const asset = side === "sell" ? token : v.quote;
  const spender = spenderOf(side, v);
  const allow = await Promise.all(legs.map((l) => pub.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [l.address, spender] }).catch(() => 0n)));
  const plan: PlannedLeg[] = legs.map((l, i) => {
    const fee = side === "buy" ? (l.amount * BigInt(feeBps)) / 10_000n : 0n;
    return { leg: l, fee, swapIn: l.amount - fee, approve: allow[i] < l.amount, swapGas: 0n, minOut: 0n };
  });
  const dl = deadline();
  const blocks: { calls: { from: Address; to: Address; data: Hex; gas: string }[] }[] = [];
  const ref: [number, number][] = [];
  for (let s = 0; s < plan.length; s += SIM_LEGS_PER_BLOCK) {
    const calls: { from: Address; to: Address; data: Hex; gas: string }[] = [];
    for (let i = s; i < Math.min(plan.length, s + SIM_LEGS_PER_BLOCK); i++) {
      const p = plan[i], who = p.leg.address;
      if (p.swapIn <= 0n) continue;
      if (p.fee > 0n) calls.push({ from: who, to: v.quote, gas: SIM_GAS.transfer, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [BUNDLE_FEE_WALLET, p.fee] }) });
      if (p.approve) calls.push({ from: who, to: asset, gas: SIM_GAS.approve, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }) });
      const c = swapCall(side, v, token, who, p.swapIn, 0n, dl);
      ref[i] = [blocks.length, calls.length];
      calls.push({ from: who, to: c.address, gas: SIM_GAS.swap, data: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args }) });
    }
    if (calls.length) blocks.push({ calls });
  }
  if (!blocks.length) return plan;
  let res: { calls: SimCall[] }[];
  try {
    res = (await sim.request({ method: "eth_simulateV1" as never, params: [{ blockStateCalls: blocks }, "latest"] as never })) as unknown as { calls: SimCall[] }[];
  } catch {
    return null;
  }
  // Worst rate (output per unit in) across the sequence; every leg is floored at it.
  let worst: bigint | null = null;
  const outs = plan.map((p, i) => {
    if (!ref[i]) return 0n;
    const call = res[ref[i][0]]?.calls?.[ref[i][1]];
    if (!call || call.status !== "0x1") { p.error = simRevertText(call, side, v); return 0n; }
    p.swapGas = gasFrom(BigInt(call.gasUsed));
    const c = swapCall(side, v, token, p.leg.address, p.swapIn, 0n, dl);
    const out = decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: call.returnData }) as unknown as bigint;
    const rate = (out * RATE) / p.swapIn;
    if (worst === null || rate < worst) worst = rate;
    p.expOut = out;
    return out;
  });
  for (let i = 0; i < plan.length; i++) {
    const p = plan[i];
    if (p.error || !outs[i] || worst === null) continue;
    p.minOut = floor((p.swapIn * (worst as bigint)) / RATE, slipBps);
  }
  return plan;
}

// ── FIRE ALL AT ONCE ────────────────────────────────────────────────────────────────────────────
// Every wallet's nonce and balance are read DURING the simulation (not per leg after it), each wallet's
// fee/approve/swap is signed locally in one go, and every wallet broadcasts at the same moment - so the
// whole bundle lands in the same block or two. An approval is only sent where the allowance is short.
// Receipts come from ONE watcher per run (one head poll + one eth_getBlockReceipts per new block)
// instead of a poller per transaction, which is what used to rate-limit big bundles.
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MC3_BAL = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
// Broadcasts: no per-endpoint retries, so a throttled endpoint hands over to the next one immediately.
const sender = createPublicClient({ chain: arcChain, transport: fallback(ARC_RPCS.map((u) => http(u, { retryCount: 0, timeout: 8_000 })), { retryCount: 1 }) });
const BLOCK_RCPT_RPC = "https://arc.gateway.tenderly.co";

type Rcpt = { status: "success" | "reverted"; gasUsed: bigint; effectiveGasPrice: bigint; block?: number };
const rcptOf = (r: { status: unknown; gasUsed: unknown; effectiveGasPrice: unknown; blockNumber?: unknown }): Rcpt => ({
  block: r.blockNumber == null ? undefined : Number(BigInt(r.blockNumber as string | bigint)),
  status: r.status === "success" || r.status === "0x1" ? "success" : "reverted",
  gasUsed: BigInt(r.gasUsed as string | bigint),
  effectiveGasPrice: BigInt(r.effectiveGasPrice as string | bigint),
});

/** One receipt watcher for a whole run: `wait(hash)` resolves when the tx is mined. */
function receiptWatcher() {
  const waiting = new Map<string, { ok: (r: Rcpt) => void; fail: (e: Error) => void; at: number }>();
  let last: bigint | null = null;
  let running = false;
  const settle = (h: string, r: Rcpt) => { const w = waiting.get(h); if (w) { waiting.delete(h); w.ok(r); } };
  const loop = async () => {
    running = true;
    while (waiting.size) {
      try {
        // A one-tx bundle waits on a handful of hashes: ask for their receipts directly, one round trip a tick
        // (a block-number read, then the block's receipts, was two). Many hashes keep the per-block sweep below.
        if (waiting.size <= 6) {
          await Promise.all([...waiting.keys()].map((h) => pub.getTransactionReceipt({ hash: h as Hex }).then((r) => settle(h, rcptOf(r)), () => {})));
          for (const [h, w] of waiting) if (Date.now() - w.at > 90_000) { waiting.delete(h); w.fail(new Error("not mined after 90 s")); }
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
        const head = await pub.getBlockNumber({ cacheTime: 0 });
        if (last === null) last = head - 2n;
        const from = last + 1n;
        if (head >= from) {
          let got = false;
          // Normally one or two new blocks per tick; a long gap falls back to per-hash reads.
          if (head - from < 6n) {
            try {
              const blocks = await Promise.all(Array.from({ length: Number(head - from + 1n) }, (_, k) =>
                fetch(BLOCK_RCPT_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockReceipts", params: [`0x${(from + BigInt(k)).toString(16)}`] }) })
                  .then((r) => r.json()).then((j: { result?: { transactionHash: string; status: string; gasUsed: string; effectiveGasPrice: string; blockNumber?: string }[] }) => { if (!Array.isArray(j.result)) throw new Error("no receipts"); return j.result; })));
              for (const list of blocks) for (const r of list) settle(r.transactionHash.toLowerCase(), rcptOf(r));
              got = true;
            } catch { /* fall through */ }
          }
          if (!got) {
            await Promise.all([...waiting.keys()].map((h) => pub.getTransactionReceipt({ hash: h as Hex }).then((r) => settle(h, rcptOf(r)), () => {})));
          }
          last = head;
        }
        // Belt and braces: anything waiting > 3 s gets a direct read (a block the receipts call missed).
        const stale = [...waiting].filter(([, w]) => Date.now() - w.at > 3_000).map(([h]) => h);
        if (stale.length) await Promise.all(stale.map((h) => pub.getTransactionReceipt({ hash: h as Hex }).then((r) => settle(h, rcptOf(r)), () => {})));
        for (const [h, w] of waiting) if (Date.now() - w.at > 90_000) { waiting.delete(h); w.fail(new Error("not mined after 90 s")); }
      } catch { /* head read failed: try again next tick */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    running = false;
  };
  return {
    wait(hash: Hex): Promise<Rcpt> {
      return new Promise((ok, fail) => {
        waiting.set(hash.toLowerCase(), { ok, fail, at: Date.now() });
        if (!running) void loop();
      });
    },
  };
}
type Watcher = ReturnType<typeof receiptWatcher>;
type Pre = { nonce: number; native: bigint };

// ── ONE NONCE BOOK PER TAB ──────────────────────────────────────────────────────────────────────────────────
// A wallet's background approval (sent when the page opens) and a trade clicked a moment later both read the same
// "pending" nonce from a node that may not have seen the first yet - and the second is refused. Every transaction this
// tab signs records its nonce here; the next one uses max(node's pending count, ours). A recorded nonce the node never
// confirms within 20 s (a send that failed) stops counting, so a gap can't strand the wallet.
const nonceBook = new Map<string, { next: number; at: number }>();
function nonceFrom(who: Address, pending: number): number {
  const b = nonceBook.get(who.toLowerCase());
  return b && b.next > pending && Date.now() - b.at < 20_000 ? b.next : pending;
}
const rawMeta = new Map<string, { who: string; nonce: number }>();
function signTx(secret: Hex, t: Parameters<ReturnType<typeof privateKeyToAccount>["signTransaction"]>[0]): Promise<Hex> {
  const a = privateKeyToAccount(secret);
  return a.signTransaction(t).then((raw) => {
    if (rawMeta.size > 5_000) rawMeta.clear();
    rawMeta.set(raw, { who: a.address.toLowerCase(), nonce: Number(t.nonce ?? 0) });
    return raw;
  });
}
/** Send a transaction this tab signed; only a transaction the node ACCEPTED moves the wallet's nonce in the book
 *  (one signed but never sent - a refused send, a sibling that failed first - must not leave a gap). */
/** Send to EVERY Arc endpoint at once; the first to accept wins (the hash is the raw transaction's keccak, so it is
 *  known up front). One after another, a refusing or slow first endpoint delayed the bundle by its whole timeout. A
 *  definite rejection (nonce, funds, revert) from every endpoint is thrown as the first one's message. */
async function sendEverywhere(raw: Hex): Promise<Hex> {
  const hash = keccak256(raw);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });
  const one = (u: string) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(8_000) })
    .then((r) => r.json())
    .then((j: { result?: string; error?: { message?: string } }) => {
      if (j.result) return hash;
      const m = j.error?.message ?? "rejected";
      if (/already known|already imported|known transaction/i.test(m)) return hash; // another endpoint got it first
      throw new Error(m);
    });
  // A bundle fires every wallet at once, so every endpoint can refuse the burst for capacity (429) at the same moment.
  // A capacity refusal means the node never looked at the transaction: the SAME signed bytes go again after a short,
  // jittered pause (a duplicate is "already known" = accepted). Without this one wallet in a big bundle failed
  // "rate limit exceeded" while the rest landed.
  // The pause is SHARED (every wallet of this user, every tab): one refusal backs the whole queue off together, instead
  // of every in-flight wallet hammering the same throttled endpoints on its own timer.
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await sendGate().run(1, () => Promise.any(ARC_RPCS.map(one))).then((h) => { sendGate().ok(); return h; });
    } catch (e) {
      const errs = ((e as AggregateError).errors ?? [e]) as unknown[];
      const first = errs.find((x) => x instanceof Error && !isCapacityRefusal(x.message));
      // a resend told "nonce too low": an earlier attempt that timed out was accepted after all (same bytes, same hash)
      if (first && attempt && /nonce too low|already known/i.test((first as Error).message)) return hash;
      if (first) throw first; // a definite answer (nonce, funds, revert): sending again won't change it
      last = errs[0];
      sendGate().penalize();
    }
    try {
      return await sender.sendRawTransaction({ serializedTransaction: raw }); // the transport path, with its own fallback
    } catch (e) {
      if (!isCapacityRefusal(e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ""}` : String(e))) throw e;
      last = e;
    }
  }
  throw last instanceof Error ? new Error(`every Arc endpoint refused for capacity (${last.message.slice(0, 40)}) - retry`) : new Error("every Arc endpoint refused for capacity - retry");
}
// At most SEND_SLOTS broadcasts in flight: each one goes to EVERY Arc endpoint, so 300 wallets firing at once was
// 300 × endpoints requests in one instant - every host's rate limiter tripped together. A slot frees the moment a node
// accepts (well under a second), so a 300-wallet bundle still goes out in a couple of seconds.
const SEND_SLOTS = 24;
// Broadcasts per user per minute across tabs (a 300-wallet bundle is up to ~600 sends: fee + swap per wallet), and the
// shared capacity backoff above.
const SEND_BUDGET_PER_MIN = 1_200;
const sendGate = () => sharedGate("arc-send", SEND_BUDGET_PER_MIN);
let sendsInFlight = 0;
const sendQueue: (() => void)[] = [];
async function sendSlot<T>(f: () => Promise<T>): Promise<T> {
  if (sendsInFlight >= SEND_SLOTS) await new Promise<void>((r) => sendQueue.push(r));
  sendsInFlight++;
  try { return await f(); } finally { sendsInFlight--; sendQueue.shift()?.(); }
}
async function broadcast(raw: Hex): Promise<Hex> {
  const h = await sendSlot(() => sendEverywhere(raw));
  const m = rawMeta.get(raw);
  if (m) {
    rawMeta.delete(raw);
    const b = nonceBook.get(m.who);
    nonceBook.set(m.who, { next: Math.max(b?.next ?? 0, m.nonce + 1), at: Date.now() });
  }
  return h;
}
const pendingNonce = async (who: Address) => nonceFrom(who, await pub.getTransactionCount({ address: who, blockTag: "pending" }));
/** Approvals this tab has sent and not yet seen mined, per wallet+token: a trade waits for them before it reads allowances. */
const approving = new Map<string, Promise<unknown>>();

/** Every leg's pending nonce + native balance, read together (balances fold into one multicall). */
const readPre = async (who: Address): Promise<Pre> => {
  const [nonce, native] = await Promise.all([
    pub.getTransactionCount({ address: who, blockTag: "pending" }),
    pub.readContract({ address: MC3, abi: MC3_BAL, functionName: "getEthBalance", args: [who] }),
  ]);
  return { nonce, native };
};
// Reads started when the pointer reaches the Buy / Sell button (warmBundleWallets): by the click they're done.
// SINGLE USE and at most 4 s old - a click takes them and they're gone, so no stale nonce or balance is reused.
const warm = new Map<string, { at: number; p: Promise<Pre> }>();
const WARM_MAX = 60;
export function warmBundleWallets(addresses: readonly Address[]): void {
  // a big bundle isn't pre-read on hover: that would be a nonce read per wallet every couple of seconds (the click reads
  // only what it needs - see prefetchBalances)
  if (addresses.length > WARM_MAX) return;
  const now = Date.now();
  for (const a of addresses) {
    const k = a.toLowerCase();
    const w = warm.get(k);
    if (w && now - w.at < 2_000) continue;
    const p = readPre(a);
    p.catch(() => warm.delete(k));
    warm.set(k, { at: now, p });
  }
}
// SELLS also need each wallet's order nonce on the trade router and its token approval to it. Read them on the
// same hover (single use, at most 4 s old, like `warm`), and start any missing approval THEN - a click used to
// send the approvals itself and wait a block for them before the sell could even be simulated.
type TradePre = { oNonce: bigint; allow: bigint };
/** Each wallet's next router order nonce after this tab's own landed one-tx trades. */
const orderNonceBook = new Map<string, bigint>();
const warmTrade = new Map<string, { at: number; p: Promise<TradePre> }>();
const lastPrime = new Map<string, number>();
export function warmBundleSell(token: Address, wallets: readonly { address: Address; secret: Hex }[]): void {
  warmBundleWallets(wallets.map((w) => w.address));
  const tkn = getAddress(token);
  void getBundleTrader().then((traderRaw) => {
    if (!traderRaw) return;
    const trader = getAddress(traderRaw);
    const now = Date.now();
    for (const w of wallets) {
      const k = `${w.address.toLowerCase()}:${tkn.toLowerCase()}`;
      const cur = warmTrade.get(k);
      if (cur && now - cur.at < 2_000) continue;
      const p = Promise.all([
        pub.readContract({ address: trader, abi: BUNDLE_TRADER_ABI, functionName: "nonces", args: [w.address] }) as Promise<bigint>,
        pub.readContract({ address: tkn, abi: erc20Abi, functionName: "allowance", args: [w.address, trader] }),
      ]).then(([oNonce, allow]) => ({ oNonce, allow }));
      p.catch(() => warmTrade.delete(k));
      warmTrade.set(k, { at: now, p });
    }
    // at most every 10 s per token: approve the router now for any wallet that hasn't (skips approved ones)
    const pk = tkn.toLowerCase();
    if (now - (lastPrime.get(pk) ?? 0) > 10_000) { lastPrime.set(pk, now); void primeTraderApprovals(tkn, [...wallets]).catch(() => 0); }
  }).catch(() => {});
}
/** The hover's trader reads for this wallet, if fresh (taken once - or only looked at, `peek`), else null. */
function takeTradePre(who: Address, token: Address, peek = false): Promise<TradePre> | null {
  const k = `${who.toLowerCase()}:${token.toLowerCase()}`;
  const w = warmTrade.get(k);
  if (!peek) warmTrade.delete(k);
  return w && Date.now() - w.at < 4_000 ? w.p : null;
}
// 200 wallets at once used to fire 400 reads in one instant: one throttled read failed the whole prefetch and the run
// fell back to the one-at-a-time path (2026-11-02, a 200-wallet buy). Now PREFETCH_CONCURRENCY at a time, each read
// retried with a short backoff before it can fail the batch.
const PREFETCH_CONCURRENCY = 16;
const readPreRetry = async (who: Address): Promise<Pre> => {
  for (let a = 0; ; a++) {
    try { return await readPre(who); } catch (e) { if (a >= 2) throw e; await new Promise((r) => setTimeout(r, 400 * (a + 1) + Math.random() * 300)); }
  }
};
const prefetchLegs = async (legs: TradeLeg[], peek = false): Promise<Pre[]> => {
  const out = new Array<Pre>(legs.length);
  await runPool(legs.length, PREFETCH_CONCURRENCY, async (i) => {
    const l = legs[i];
    const k = l.address.toLowerCase();
    const w = warm.get(k);
    if (!peek) warm.delete(k);
    const pre = w && Date.now() - w.at < 4_000 ? await w.p.catch(() => readPreRetry(l.address)) : await readPreRetry(l.address);
    // the tab's own just-sent transactions count even if the node hasn't shown them yet
    out[i] = { nonce: nonceFrom(l.address, pre.nonce), native: pre.native };
  });
  return out;
};

/** The one-tx paths need every wallet's BALANCE (folded into a few multicalls) but a NONCE only for the wallets that
 *  send (approvers, submitters, gas gifts): at 300 wallets that is a handful of nonce reads, not 300 calls that would
 *  run through the proxy's per-visitor budget. -1 = not read yet (fillNonces reads it before anything is signed). */
const prefetchBalances = (legs: TradeLeg[]): Promise<Pre[]> =>
  Promise.all(legs.map(async (l) => ({ nonce: -1, native: await pub.readContract({ address: MC3, abi: MC3_BAL, functionName: "getEthBalance", args: [l.address] }) })));
async function fillNonces(legs: TradeLeg[], nonce: number[], ks: number[]): Promise<void> {
  const todo = [...new Set(ks)].filter((k) => nonce[k] < 0);
  const got = await Promise.all(todo.map((k) => pendingNonce(legs[k].address)));
  todo.forEach((k, i) => { nonce[k] = got[i]; });
}

/** Sign one planned leg (fee / approve / swap) locally - no network. Throws if the wallet can't pay. */
async function signLeg(p: PlannedLeg, side: "buy" | "sell", token: Address, v: Venue, feeBps: number, fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, pre: Pre) {
  const who = p.leg.address;
  const acct = privateKeyToAccount(p.leg.secret);
  // Can this wallet pay for its own gas? Say so plainly instead of the node's "total cost exceeds" error.
  const gasTotal = (p.fee > 0n ? FEE_SPLIT_GAS : 0n) + (p.approve ? APPROVE_GAS : 0n) + p.swapGas + (side === "sell" && feeBps > 0 ? FEE_SPLIT_GAS : 0n);
  // a pair token's buy spends the stock, not the USDC: only the gas must be in USDC then
  const need = upfront(gasTotal, fees) + (side === "buy" && !isPairVenue(v) ? p.leg.amount : 0n);
  let held = pre.native / 10n ** 12n; // Arc: the 0x3600 USDC balance IS the native balance (1e12 apart)
  // Just funded? A node a block behind can still read the old balance: re-read once before refusing.
  if (held < need) held = (await pub.getBalance({ address: who }).catch(() => pre.native)) / 10n ** 12n;
  if (held < need) throw new Error(`needs gas: holds ${(Number(held) / 1e6).toFixed(4)} USDC, needs ~${(Number(need) / 1e6).toFixed(4)} - use Top up gas`);
  let nonce = pre.nonce;
  const tx = (to: Address, data: Hex, gas: bigint, value = 0n) => signTx(p.leg.secret, { chainId: CHAIN_ID, type: "eip1559", to, data, nonce: nonce++, gas, value, ...fees });
  const raws: Hex[] = [];
  if (p.approve) raws.push(await tx(side === "sell" ? token : v.quote, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spenderOf(side, v), maxUint256] }), APPROVE_GAS));
  const c = swapCall(side, v, token, who, p.swapIn, p.minOut, deadline());
  raws.push(await tx(c.address, encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args }), p.swapGas));
  // A buy's fee goes AFTER its swap filled (sendLeg): a swap that reverts must not have paid it. The wallet still
  // holds it - the swap spends only `swapIn` = amount - fee.
  // a pair token's sell is paid in the stock: its balance before the swap measures the proceeds (and the fee on them)
  const heldQuote = isPairVenue(v) && side === "sell" ? await balanceOf(v.quote, who) : 0n;
  return { raws, tx, held, who, buyFee: side === "buy" ? p.fee : 0n, quote: v.quote, heldQuote };
}
type Signed = Awaited<ReturnType<typeof signLeg>>;

/** Broadcast a signed leg (in nonce order - a node can refuse a nonce gap), await its receipts, and for a
 *  sell forward the bundle fee on the USDC it actually received. */
/** The block each of this tab's swaps landed in (for the Results panel's "N txs · K blocks"). */
const landedBlock = new Map<string, number>();
export const blockOf = (hash?: Hex) => (hash ? landedBlock.get(hash.toLowerCase()) : undefined);
async function sendLeg(s: Signed, side: "buy" | "sell", feeBps: number, rw: Watcher, referrer?: Address | null): Promise<Hex> {
  const hashes: Hex[] = [];
  for (const raw of s.raws) hashes.push(await broadcast(raw));
  const swapHash = hashes.at(-1)!;
  const rcs = await Promise.all(hashes.map((h) => rw.wait(h)));
  if (rcs.some((r) => r.status !== "success")) throw new Error(rcs.at(-1)?.status !== "success" ? "swap reverted" : "approve reverted");
  if (rcs.at(-1)?.block != null) landedBlock.set(swapHash.toLowerCase(), rcs.at(-1)!.block!);
  // the bundle fee, in this wallet's own transaction right after its swap filled (sent, not awaited to land: the swap is done)
  // a pair token's fee is paid in the stock (stockFeeCalls); a USDC token's exactly as before (feeCall)
  if (s.buyFee > 0n) for (const f of s.quote !== USDC ? stockFeeCalls(s.quote, s.buyFee, referrer) : [feeCall(s.buyFee, referrer)]) await broadcast(await s.tx(f.to, f.data, f.gas, f.value)).catch((e) => reportBundleFallback("buy fee transfer", e));
  if (side === "sell" && feeBps > 0) {
    const rc = rcs.at(-1)!;
    // proceeds = what the swap paid this wallet, plus the gas it burned (Arc pays gas in this same USDC). A pair token's
    // proceeds are in the stock (gas is still USDC): the stock it holds now less what it held before.
    const gasUsdc = (rc.gasUsed * rc.effectiveGasPrice) / 10n ** 12n;
    const proceeds = s.quote !== USDC ? (await balanceOf(s.quote, s.who)) - s.heldQuote : (await balanceOf(USDC, s.who)) + gasUsdc - s.held;
    const fee = proceeds > 0n ? (proceeds * BigInt(feeBps)) / 10_000n : 0n;
    if (fee > 0n && s.quote !== USDC) {
      for (const f of stockFeeCalls(s.quote, fee, referrer)) {
        const h = await broadcast(await s.tx(f.to, f.data, f.gas, f.value));
        if ((await rw.wait(h)).status !== "success") throw new Error("fee transfer reverted");
      }
    } else if (fee > 0n) {
      const f = feeCall(fee, referrer);
      const h = await broadcast(await s.tx(f.to, f.data, f.gas, f.value));
      if ((await rw.wait(h)).status !== "success") throw new Error("fee transfer reverted");
    }
  }
  return swapHash;
}

// Arc's base fee sits at its 20 gwei floor; 25% headroom over it covers a tick without tying up a wallet's
// gas money (the node reserves gasLimit × maxFee up front). Was 2× the estimate (~65 gwei): too much to reserve.
const feesNow = async () => {
  const [blk, prio] = await Promise.all([pub.getBlock({ blockTag: "latest" }), pub.estimateMaxPriorityFeePerGas().catch(() => 1_000_000_000n)]);
  const base = blk.baseFeePerGas ?? 20_000_000_000n;
  return { maxFeePerGas: (base * 125n) / 100n + prio, maxPriorityFeePerGas: prio };
};

/** USDC (6 dp) a wallet must hold up front for these gas limits at these fees (Arc gas is 18-dp USDC). */
const upfront = (gas: bigint, fees: { maxFeePerGas: bigint }) => (gas * fees.maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n;
/** Gas a sell/buy leg needs up front, for the "needs gas" check and top-ups. */
export const LEG_GAS_USDC = 30_000n; // 0.03 USDC: a first sell (approve + swap + fee transfer) at up to ~30 gwei

/** Every wallet that holds tokens but hasn't approved the one-tx trade router does it now, all at the same moment,
 *  so its next bulk sell is a single transaction with no approval step. Wallets without gas are skipped. Returns how
 *  many approvals were sent (not awaited). Fire-and-forget after a buy; also part of "Approve all". */
export async function primeTraderApprovals(token: Address, wallets: { address: Address; secret: Hex }[]): Promise<number> {
  const traderRaw = await getBundleTrader().catch(() => "");
  if (!traderRaw || !wallets.length) return 0;
  const trader = getAddress(traderRaw);
  const tkn = getAddress(token);
  try { if (isPairVenue(await venueOf(tkn))) return 0; } catch { return 0; } // another launchpad's token, or a Uni-stock pair (USDC-only router): the trade router can't trade it
  const HALF = maxUint256 / 2n;
  const [fees, rows] = await Promise.all([feesNow(), Promise.all(wallets.map(async (w) => {
    const [allow, native, nonce] = await Promise.all([
      pub.readContract({ address: tkn, abi: erc20Abi, functionName: "allowance", args: [w.address, trader] }).catch(() => HALF + 1n),
      pub.readContract({ address: MC3, abi: MC3_BAL, functionName: "getEthBalance", args: [w.address] }).catch(() => 0n),
      pendingNonce(w.address).catch(() => -1),
    ]);
    return { w, allow, native, nonce };
  }))]);
  const cost = upfront(APPROVE_GAS, fees);
  const todo = rows.filter((r) => r.allow <= HALF && r.nonce >= 0 && r.native / 10n ** 12n >= cost);
  const rw = receiptWatcher();
  const sent = await Promise.all(todo.map(async (r) => {
    const key = `${r.w.address.toLowerCase()}:${tkn.toLowerCase()}`;
    if (approving.has(key)) return 0;
    // reserved BEFORE signing, so a trade clicked meanwhile waits for this approval instead of racing its nonce
    const done = signTx(r.w.secret, { chainId: CHAIN_ID, type: "eip1559", to: tkn, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [trader, maxUint256] }), nonce: r.nonce, gas: APPROVE_GAS, value: 0n, ...fees })
      .then((raw) => broadcast(raw)).then((h) => rw.wait(h)).catch(() => null).finally(() => approving.delete(key));
    approving.set(key, done);
    return 1;
  }));
  return sent.reduce<number>((a, b) => a + b, 0);
}

// ── ONE TRANSACTION FOR THE WHOLE BUNDLE (ArcBundleTradeRouter) ────────────────────────────────────
// Every wallet signs its own order locally (EIP-712, no popups; buys also sign a gasless USDC permit). ONE
// transaction - sent by one of the bundle's own wallets - pulls every wallet's input, makes ONE swap and pays each
// wallet its exact share. Sells need the wallet's one-time token approval to the router: wallets missing it approve
// first, all at once. Above 50 wallets the bundle is split into 50-wallet transactions fired in the same instant.
// The fee is the bundle's own 3%/10 rate, never below the contract's 2%/10 floor for the wallets in that transaction.
const TRADE_MAX = 50;
const USDC_PERMIT_ABI = parseAbi(["function nonces(address) view returns (uint256)"]);
const ORDER_TYPES = { Order: [
  { name: "token", type: "address" }, { name: "venue", type: "address" }, { name: "feeRouter", type: "address" }, { name: "sell", type: "bool" },
  { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "feeBps", type: "uint16" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
] } as const;
const PERMIT_TYPES = { Permit: [
  { name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
] } as const;
type OrderArg = { wallet: Address; amountIn: bigint; minOut: bigint; deadline: bigint; sig: Hex };
type PermitArg = { value: bigint; deadline: bigint; v: number; r: Hex; s: Hex };

/** The bundle call(s), executed against the chain as it is now: output + gas. One call goes through this site's keyed
 *  proxy (an eth_call and a gas estimate, in parallel - the fastest path); several chunks, or a call the proxy refuses,
 *  go to eth_simulateV1, which runs them IN ORDER (each after the ones before it) and explains a revert. */
async function simCalls(calls: { from: Address; to: Address; data: Hex }[]): Promise<SimCall[]> {
  if (calls.length === 1) {
    try {
      const c = calls[0];
      const [r, g] = await Promise.all([pub.call({ account: c.from, to: c.to, data: c.data }), pub.estimateGas({ account: c.from, to: c.to, data: c.data })]);
      if (r.data && r.data.length > 2) return [{ status: "0x1", gasUsed: toHex(g), returnData: r.data }];
    } catch { /* the simulator below says why */ }
  }
  // Each chunk in its own simulated block with an explicit 15M gas (under Arc's 2^24 per-tx cap): several ~15M chunks
  // sharing one block without a gas field split its 30M between them and every chunk ran out of gas (see SIM_GAS).
  const res = (await sim.request({ method: "eth_simulateV1" as never, params: [{ blockStateCalls: calls.map((c) => ({ calls: [{ ...c, gas: "0xe4e1c0" }] })) }, "latest"] as never })) as unknown as { calls: SimCall[] }[];
  return res.map((b) => b.calls?.[0]) as SimCall[]; // index-aligned with `calls` (a missing one reads as a revert)
}
/** Gas price, shared for 3 s: a click right after a page read doesn't wait on another one. */
let feesCache: { at: number; p: Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> } | null = null;
const feesFast = () => {
  if (!feesCache || Date.now() - feesCache.at > 3_000) { feesCache = { at: Date.now(), p: feesNow() }; feesCache.p.catch(() => { feesCache = null; }); }
  return feesCache.p;
};
/** Warm everything a bundle click needs (pool, contracts, gas price) while the page is open. */
export function prewarmBundle(token: Address): void {
  void venueOf(getAddress(token)).catch(() => {});
  void getBundleTrader().catch(() => "");
  void feesFast().catch(() => {});
}

/** The trades a just-mined one-tx bundle made, per wallet, from its simulated output (shown until the indexer has them). */
function optimisticOf(ls: TradeLeg[], sum: bigint, payout: bigint, feeBps: number, sell: boolean, hash: Hex, decimals: number): OptimisticTrade[] {
  const now = Math.floor(Date.now() / 1000);
  const tScale = 10 ** decimals;
  return ls.map((l) => {
    const share = sum > 0n ? (payout * l.amount) / sum : 0n;
    const tokens = Number(sell ? l.amount : share) / tScale;
    const quote = sell ? Number(share) / 1e6 : (Number(l.amount) * (1 - feeBps / 10_000)) / 1e6;
    return { time: now, side: sell ? "sell" : "buy", priceBase: tokens > 0 ? quote / tokens : 0, baseAmount: quote, tokenAmount: tokens, trader: l.address, txHash: hash, venue: "pool" };
  });
}

/** Each chunk's submitter: a wallet of the chunk that can pay the one-tx gas (plus its own buy). If none can, the others
 *  chip in first - every transfer at the same moment. Throws (=> the caller may fall back) only while NOTHING was sent;
 *  from the first transfer on, a chunk that can't go is reported in `failedChunk` instead (falling back then would trade
 *  twice or strand the gifts). `held`/`nonce` are updated in place. */
async function pickSubmitters(chunks: { ks: number[]; gas: bigint }[], legs: TradeLeg[], held: bigint[], nonce: number[],
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, sell: boolean, rw: Watcher, ensure: (ks: number[]) => Promise<void>): Promise<{ subs: (number | null)[]; failedChunk: Set<number> }> {
  const own = (k: number) => (sell ? 0n : legs[k].amount);
  const xfer = upfront(TRANSFER_GAS, fees);
  const subs: (number | null)[] = [];
  const gifts: { k: number; to: number; amt: bigint; chunk: number }[] = [];
  for (const [j, d] of chunks.entries()) {
    const cost = upfront(d.gas, fees);
    let sub = d.ks.find((k) => held[k] >= cost + own(k));
    if (sub === undefined) {
      const s0 = d.ks.reduce((a, k) => (held[k] - own(k) > held[a] - own(a) ? k : a), d.ks[0]);
      let short = cost + own(s0) - held[s0];
      const mine: typeof gifts = [];
      for (const k of d.ks) {
        if (k === s0 || short <= 0n) continue;
        const spare = held[k] - own(k) - xfer - 1_000n;
        if (spare <= 0n) continue;
        const amt = spare < short ? spare : short;
        mine.push({ k, to: s0, amt, chunk: j }); short -= amt;
      }
      if (short > 0n) { subs.push(null); continue; }
      gifts.push(...mine);
      sub = s0;
    }
    subs.push(sub);
  }
  if (subs.every((x) => x === null)) throw new Error("the bundle's wallets don't hold enough USDC for the one-tx gas");
  const failedChunk = new Set<number>(subs.map((x, j) => (x === null ? j : -1)).filter((j) => j >= 0));
  // nonces only for the wallets that will actually send (the submitters and any gas gifts), not all of them
  await ensure([...gifts.map((g) => g.k), ...subs.filter((x): x is number => x !== null)]);
  if (gifts.length) {
    const sent = await Promise.allSettled(gifts.map(async (g) => {
      const raw = await signTx(legs[g.k].secret, { chainId: CHAIN_ID, type: "eip1559", to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [legs[g.to].address, g.amt] }), nonce: nonce[g.k]++, gas: TRANSFER_GAS, value: 0n, ...fees });
      let h: Hex;
      try { h = await broadcast(raw); } catch (e) { nonce[g.k]--; throw e; } // never sent: its nonce is free again
      if ((await rw.wait(h)).status !== "success") throw new Error("gas transfer reverted");
    }));
    sent.forEach((r, i) => { const g = gifts[i]; if (r.status === "rejected") failedChunk.add(g.chunk); else { held[g.k] -= g.amt + xfer; held[g.to] += g.amt; } });
  }
  return { subs, failedChunk };
}

/** null = nothing was broadcast (no router / a pre-send check failed): the caller runs the per-wallet engine. */
// PRE-SIMULATION. On hover the desk runs this same function DRY: it drafts and simulates exactly the bundle the click
// would send, and stops before any approval or broadcast. A click within PRESIM_MS on the same bundle (same side,
// wallets and amounts) takes that simulation instead of signing a throwaway draft and simulating again. Any bundle
// landing on the token drops it, and the floors still carry the slippage, so a moved price reverts, never overfills.
const PRESIM_MS = 2_500;
type SimCallT = Awaited<ReturnType<typeof simCalls>>[number];
const presim = new Map<string, { at: number; simmed: SimCallT[] }>();
const presimKey = (side: string, token: Address, feeBps: number, legs: TradeLeg[]) =>
  `${side}|${token.toLowerCase()}|${feeBps}|${legs.map((l) => `${l.address.toLowerCase()}:${l.amount}`).join(",")}`;
const presimInflight = new Set<string>();
/** Hover: warm reads and pre-simulate the one-tx bundle for these legs (no-op off the one-tx path). */
export function preSimBundle(p: { token: Address; side: "buy" | "sell"; legs: TradeLeg[]; feeBps: number }): void {
  const live = p.legs.filter((l) => l.amount > 0n);
  if (live.length < 2 || p.feeBps <= 0) return;
  const token = getAddress(p.token);
  const key = presimKey(p.side, token, p.feeBps, live);
  const cur = presim.get(key);
  if (presimInflight.has(key) || (cur && Date.now() - cur.at < 1_500)) return;
  warmBundleWallets(live.map((l) => l.address));
  if (p.side === "sell") warmBundleSell(token, live);
  presimInflight.add(key);
  void venueOf(token)
    .then((v) => isPairVenue(v) ? null : oneTxBulk({ side: p.side, legs: live, feeBps: p.feeBps }, token, v, DEFAULT_SLIP_BPS, live.map((l) => ({ address: l.address, phase: "idle" as LegPhase })), () => {}, true))
    .catch(() => null)
    .finally(() => presimInflight.delete(key));
}
const dropPresim = (token: Address) => { const t = `|${token.toLowerCase()}|`; for (const k of presim.keys()) if (k.includes(t)) presim.delete(k); };

/** A one-transaction chunk that landed, and the bundle wallet that sent it. */
type Landed = (hash: Hex, sender: { address: Address; secret: Hex }) => void;

async function oneTxBulk(p: { side: "buy" | "sell"; legs: TradeLeg[]; feeBps: number; onLanded?: Landed }, token: Address, v: Venue, slipBps: bigint,
  states: LegState[], emit: () => void, dry = false): Promise<{ ok: number } | null> {
  const traderRaw = await getBundleTrader().catch(() => "");
  if (!traderRaw) return null;
  const trader = getAddress(traderRaw);
  const sell = p.side === "sell";
  const idx = p.legs.map((l, i) => (l.amount > 0n ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 2) return null;
  const legs = idx.map((i) => p.legs[i]);
  // a background approval still landing for these wallets: let it, rather than racing it with a second one -
  // and read those wallets' allowance fresh afterwards (a hover's read was taken before the approval mined)
  const approvingNow = legs.map((l) => approving.has(`${l.address.toLowerCase()}:${token.toLowerCase()}`));
  await Promise.all(legs.map((l) => approving.get(`${l.address.toLowerCase()}:${token.toLowerCase()}`)).filter(Boolean));
  // a sell takes the hover's trader reads when it has them (warmBundleSell), else reads them now
  const tp = legs.map((l, k) => (sell && !approvingNow[k] ? takeTradePre(l.address, token, dry) : (takeTradePre(l.address, token, dry), null)));
  const traderRead = (k: number): Promise<TradePre> => tp[k]?.catch(() => null).then((x) => x ?? fresh(k)) ?? fresh(k);
  const fresh = (k: number): Promise<TradePre> => Promise.all([
    pub.readContract({ address: trader, abi: BUNDLE_TRADER_ABI, functionName: "nonces", args: [legs[k].address] }) as Promise<bigint>,
    sell ? pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [legs[k].address, trader] }) : Promise.resolve(0n),
  ]).then(([oNonce, allow]) => ({ oNonce, allow }));
  const [fees, pre, tpre, pNonces] = await Promise.all([
    feesFast(),
    prefetchBalances(legs),
    Promise.all(legs.map((_, k) => traderRead(k))),
    sell ? Promise.resolve(null) : Promise.all(legs.map((l) => pub.readContract({ address: USDC, abi: USDC_PERMIT_ABI, functionName: "nonces", args: [l.address] }))),
  ]);
  // never below what this tab's own landed bundles already used (a hover read can predate the last one)
  const oNonces = tpre.map((x, k) => { const b = orderNonceBook.get(legs[k].address.toLowerCase()) ?? 0n; return x.oNonce > b ? x.oNonce : b; });
  const allow = sell ? tpre.map((x) => x.allow) : null;
  const rw = receiptWatcher();
  const nonce = pre.map((x) => x.nonce);
  const held = pre.map((x) => x.native / 10n ** 12n);
  const ensureNonces = (ks: number[]) => fillNonces(legs, nonce, ks);
  // Sells: a wallet that never approved the router does it now - every one at the same moment.
  if (allow) {
    const need = legs.map((l, k) => (allow[k] < l.amount ? k : -1)).filter((k) => k >= 0);
    if (need.length && dry) return null; // a hover never sends approvals itself (warmBundleSell starts them)
    if (need.length) {
      await ensureNonces(need);
      const hashes = await Promise.all(need.map(async (k) => {
        const raw = await signTx(legs[k].secret, { chainId: CHAIN_ID, type: "eip1559", to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [trader, maxUint256] }), nonce: nonce[k]++, gas: APPROVE_GAS, value: 0n, ...fees });
        return broadcast(raw);
      }));
      const rcs = await Promise.all(hashes.map((h) => rw.wait(h)));
      if (rcs.some((r) => r.status !== "success")) return null;
      for (const k of need) held[k] -= upfront(APPROVE_GAS, fees); // the approvals' gas came out of these balances
    }
  }
  const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
  const domain = { name: "UniPad Bundle", version: "1", chainId: CHAIN_ID, verifyingContract: trader } as const;
  const chunks: number[][] = [];
  for (let s = 0; s < legs.length; s += TRADE_MAX) chunks.push(legs.map((_, k) => k).slice(s, s + TRADE_MAX));
  // 1) per chunk (local only): route, permits, and its call with no floors
  const drafts = await Promise.all(chunks.map(async (ks) => {
    const feeBps = Math.min(2_000, Math.max(p.feeBps, 200 * Math.ceil(ks.length / 10)));
    const rt = { venue: v.venue, feeRouter: v.router ?? zeroAddress, token, feeBps };
    const sign = (k: number, minOut: bigint) => privateKeyToAccount(legs[k].secret).signTypedData({ domain, types: ORDER_TYPES, primaryType: "Order",
      message: { token, venue: rt.venue, feeRouter: rt.feeRouter, sell, amountIn: legs[k].amount, minOut, feeBps, nonce: oNonces[k], deadline: dl } });
    const orders = async (mins: bigint[]): Promise<OrderArg[]> => Promise.all(ks.map(async (k, j) => ({ wallet: legs[k].address, amountIn: legs[k].amount, minOut: mins[j], deadline: dl, sig: await sign(k, mins[j]) })));
    const permits: PermitArg[] | null = sell ? null : await Promise.all(ks.map(async (k) => {
      const sig = parseSignature(await privateKeyToAccount(legs[k].secret).signTypedData({ domain: { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC }, types: PERMIT_TYPES, primaryType: "Permit",
        message: { owner: legs[k].address, spender: trader, value: legs[k].amount, nonce: (pNonces as bigint[])[k], deadline: dl } }));
      return { value: legs[k].amount, deadline: dl, v: Number(sig.v ?? BigInt(27 + (sig.yParity ?? 0))), r: sig.r, s: sig.s };
    }));
    const data = (os: OrderArg[]) => sell
      ? encodeFunctionData({ abi: BUNDLE_TRADER_ABI, functionName: "bundleSell", args: [rt, os] })
      : encodeFunctionData({ abi: BUNDLE_TRADER_ABI, functionName: "bundleBuy", args: [rt, os, permits!] });
    const sum = ks.reduce((a, k) => a + legs[k].amount, 0n);
    return { ks, feeBps, orders, data, sum, call0: async () => data(await orders(ks.map(() => 0n))) };
  }));
  // 2) ONE simulation of every chunk IN ORDER (they land one after another in the same block): each chunk's real output
  //    after the ones before it, and every wallet floored at the WORST rate of the whole bundle (minus the slippage).
  const key = presimKey(p.side, token, p.feeBps, legs);
  const hit = dry ? undefined : presim.get(key);
  if (!dry) presim.delete(key); // single use
  const simmed = hit && Date.now() - hit.at < PRESIM_MS
    ? hit.simmed
    : await simCalls(await Promise.all(drafts.map(async (d) => ({ from: legs[d.ks[0]].address, to: trader, data: await d.call0() }))));
  if (dry) {
    if (simmed.length === drafts.length && simmed.every((c) => c?.status === "0x1")) presim.set(key, { at: Date.now(), simmed });
    return { ok: 0 };
  }
  const RATE_ONE = 10n ** 36n;
  let worst: bigint | null = null;
  const sims = drafts.map((d, j) => {
    const c = simmed[j];
    if (!c || c.status !== "0x1") throw new Error(`one-tx ${p.side} would revert${c?.error?.message ? `: ${c.error.message.slice(0, 60)}` : ""}`);
    const out = BigInt(c.returnData.slice(0, 66));
    const payout = sell ? out - (out * BigInt(d.feeBps)) / 10_000n : out;
    const rate = (payout * RATE_ONE) / d.sum;
    if (worst === null || rate < worst) worst = rate;
    return { gas: (BigInt(c.gasUsed) * 13n) / 10n + 50_000n, payout };
  });
  const plans = await Promise.all(drafts.map(async (d, j) => ({ ...d, gas: sims[j].gas, payout: sims[j].payout, os: await d.orders(d.ks.map((k) => floor((legs[k].amount * (worst as bigint)) / RATE_ONE, slipBps))) })));
  // 3) each chunk's submitter (the others chip in its gas when no single wallet holds it)
  const { subs, failedChunk } = await pickSubmitters(plans.map((d) => ({ ks: d.ks, gas: d.gas })), legs, held, nonce, fees, sell, rw, ensureNonces);
  // 4) every chunk's transaction goes out in the same instant
  const working: LegPhase = sell ? "selling" : "buying";
  for (const k of legs.keys()) states[idx[k]].phase = working;
  emit();
  let ok = 0;
  await Promise.all(plans.map(async (d, j) => {
    const sub = subs[j];
    try {
      if (sub === null || failedChunk.has(j)) throw new Error("not enough USDC in these wallets for the one-tx gas - use Top up gas");
      const raw = await signTx(legs[sub].secret, { chainId: CHAIN_ID, type: "eip1559", to: trader, data: d.data(d.os), nonce: nonce[sub]++, gas: d.gas, value: 0n, ...fees });
      const hash = await broadcast(raw);
      // on the chart the moment it's SENT (taken back below if it reverts)
      postOptimisticTrades(token, optimisticOf(d.ks.map((k) => legs[k]), d.sum, d.payout, d.feeBps, sell, hash, 18));
      const rc = await rw.wait(hash);
      dropPresim(token); // the pool moved: no hover simulation from before this bundle is reused
      if (rc.status !== "success") { dropOptimisticTx(token, hash); throw new Error(`one-tx ${p.side} reverted`); }
      for (const k of d.ks) { states[idx[k]] = { address: legs[k].address, phase: "done", hash, block: rc.block }; orderNonceBook.set(legs[k].address.toLowerCase(), oNonces[k] + 1n); }
      p.onLanded?.(hash, legs[sub]);
      ok += d.ks.length;
      kickTrades(); bumpLiveTick();
      // these wallets now hold tokens: approve the router for their sells now, so a later bulk sell is ONE tx
      if (!sell) void primeTraderApprovals(token, d.ks.map((k) => ({ address: legs[k].address, secret: legs[k].secret }))).catch(() => 0);
    } catch (e) {
      for (const k of d.ks) states[idx[k]] = { address: legs[k].address, phase: "failed", note: errText(e) };
    }
    emit();
  }));
  for (let i = 0; i < p.legs.length; i++) if (p.legs[i].amount <= 0n) states[i] = { address: p.legs[i].address, phase: "skipped", note: "nothing" };
  emit();
  return { ok };
}

// ── TOKENS FROM OTHER LAUNCHPADS (Argus, Peach, Faze, any Arc DEX pool) ────────────────────────────────────────────
// Not a UniPad venue, so there is no bundle router for it: every wallet gets its OWN route from the KyberSwap aggregator
// (keyless, CORS-open to this site, covers Arc's Uniswap v4/v3/v2 + launchpad pools), every wallet's fee / approve / swap is
// signed locally first, then every wallet broadcasts in the same instant - the bundle lands in the same block or two.
// The approval is sent only where the allowance is short. The bundle fee is the same 3%/10 rate as on UniPad tokens.
const KYBER = "https://aggregator-api.kyberswap.com/arc/api/v1";
const KYBER_HDR = { "x-client-id": "unipad", accept: "application/json" };
async function kyberSwapTx(tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: bigint): Promise<{ to: Address; data: Hex; value: bigint; gas: bigint; out: bigint }> {
  const q = await fetch(`${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&gasInclude=true`, { headers: KYBER_HDR, signal: AbortSignal.timeout(10_000) }).then((r) => r.json());
  const summary = q?.data?.routeSummary;
  if (!summary) throw new Error(`no route${q?.message ? `: ${String(q.message).slice(0, 50)}` : ""}`);
  const b = await fetch(`${KYBER}/route/build`, {
    method: "POST", headers: { ...KYBER_HDR, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ routeSummary: summary, sender: who, recipient: who, slippageTolerance: Number(slipBps), deadline: Math.floor(Date.now() / 1000) + 600 }),
  }).then((r) => r.json());
  const d = b?.data;
  if (!d?.data || !d?.routerAddress) throw new Error(`route build failed${b?.message ? `: ${String(b.message).slice(0, 50)}` : ""}`);
  const est = BigInt(d.gas ?? summary.gas ?? 600_000);
  const gas = (est * 14n) / 10n + 60_000n;
  return { to: getAddress(d.routerAddress), data: d.data as Hex, value: BigInt(d.transactionValue ?? 0), gas: gas > 16_000_000n ? 16_000_000n : gas, out: BigInt(d.amountOut ?? summary.amountOut ?? 0) };
}

/** Kyber calldata for `amountIn` of `tokenIn`, built for `who` as sender AND recipient (the bundle swap router). */
async function kyberCall(tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: bigint): Promise<{ data: Hex; gas: bigint }> {
  const q = await fetch(`${KYBER}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&gasInclude=true`, { headers: KYBER_HDR, signal: AbortSignal.timeout(10_000) }).then((r) => r.json());
  const summary = q?.data?.routeSummary;
  if (!summary) throw new Error(`no route${q?.message ? `: ${String(q.message).slice(0, 50)}` : ""}`);
  const b = await fetch(`${KYBER}/route/build`, {
    method: "POST", headers: { ...KYBER_HDR, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ routeSummary: summary, sender: who, recipient: who, slippageTolerance: Number(slipBps), deadline: Math.floor(Date.now() / 1000) + 600 }),
  }).then((r) => r.json());
  const d = b?.data;
  if (!d?.data || getAddress(d.routerAddress ?? zeroAddress) !== KYBER_ROUTER_ARC) throw new Error("route build failed");
  return { data: d.data as Hex, gas: BigInt(d.gas ?? summary.gas ?? 600_000) };
}

const SWAP_ORDER_TYPES = { Order: [
  { name: "token", type: "address" }, { name: "sell", type: "bool" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" },
  { name: "feeBps", type: "uint16" }, { name: "swapHash", type: "bytes32" }, { name: "bundleId", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
] } as const;

/** ONE transaction per (up to) 50 wallets for a token from another launchpad, through ArcBundleSwapRouter + KyberSwap.
 *  null = nothing was broadcast (no swap router / a pre-send check failed): the caller runs the per-wallet engine. */
async function oneTxSwapBulk(p: { side: "buy" | "sell"; legs: TradeLeg[]; feeBps: number; onLanded?: Landed }, token: Address, slipBps: bigint,
  states: LegState[], emit: () => void): Promise<{ ok: number } | null> {
  const routerRaw = await getBundleSwap().catch(() => "");
  if (!routerRaw) return null;
  const router = getAddress(routerRaw);
  const sell = p.side === "sell";
  const idx = p.legs.map((l, i) => (l.amount > 0n ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 2) return null;
  const legs = idx.map((i) => p.legs[i]);
  await Promise.all(legs.map((l) => approving.get(`${l.address.toLowerCase()}:${token.toLowerCase()}`)).filter(Boolean));
  const [fees, pre, oNonces, allow, pNonces] = await Promise.all([
    feesFast(),
    prefetchBalances(legs),
    Promise.all(legs.map((l) => pub.readContract({ address: router, abi: BUNDLE_SWAP_ABI, functionName: "nonces", args: [l.address] }) as Promise<bigint>)),
    sell ? Promise.all(legs.map((l) => pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [l.address, router] }))) : Promise.resolve(null),
    sell ? Promise.resolve(null) : Promise.all(legs.map((l) => pub.readContract({ address: USDC, abi: USDC_PERMIT_ABI, functionName: "nonces", args: [l.address] }))),
  ]);
  const rw = receiptWatcher();
  const nonce = pre.map((x) => x.nonce);
  const held = pre.map((x) => x.native / 10n ** 12n);
  const ensureNonces = (ks: number[]) => fillNonces(legs, nonce, ks);
  if (allow) {
    const need = legs.map((l, k) => (allow[k] < l.amount ? k : -1)).filter((k) => k >= 0);
    if (need.length) {
      await ensureNonces(need);
      const hashes = await Promise.all(need.map(async (k) => broadcast(await signTx(legs[k].secret, { chainId: CHAIN_ID, type: "eip1559", to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, maxUint256] }), nonce: nonce[k]++, gas: APPROVE_GAS, value: 0n, ...fees }))));
      const rcs = await Promise.all(hashes.map((h) => rw.wait(h)));
      if (rcs.some((r) => r.status !== "success")) return null;
      for (const k of need) held[k] -= upfront(APPROVE_GAS, fees);
    }
  }
  const feeBps = Math.min(2_000, Math.max(0, p.feeBps));
  const rt = { token, sell, feeBps };
  const decimals = Number(await pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18));
  const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
  const domain = { name: "UniPad Bundle Swap", version: "1", chainId: CHAIN_ID, verifyingContract: router } as const;
  const chunks: number[][] = [];
  for (let s = 0; s < legs.length; s += TRADE_MAX) chunks.push(legs.map((_, k) => k).slice(s, s + TRADE_MAX));
  // 1) per chunk: the aggregator route for the WHOLE chunk (router = sender + recipient), permits, and orders binding it
  const drafts = await Promise.all(chunks.map(async (ks) => {
    const sum = ks.reduce((a, k) => a + legs[k].amount, 0n);
    const spend = sell ? sum : sum - (sum * BigInt(feeBps)) / 10_000n;
    const route = await kyberCall(sell ? token : USDC, sell ? USDC : token, spend, router, slipBps);
    const swapHash = keccak256(route.data);
    const bundleId = keccak256(encodeAbiParameters([{ type: "address[]" }], [ks.map((k) => legs[k].address)]));
    const orders = async (mins: bigint[]): Promise<OrderArg[]> => Promise.all(ks.map(async (k, j) => ({ wallet: legs[k].address, amountIn: legs[k].amount, minOut: mins[j], deadline: dl,
      sig: await privateKeyToAccount(legs[k].secret).signTypedData({ domain, types: SWAP_ORDER_TYPES, primaryType: "Order",
        message: { token, sell, amountIn: legs[k].amount, minOut: mins[j], feeBps, swapHash, bundleId, nonce: oNonces[k], deadline: dl } }) })));
    const permits: PermitArg[] = sell ? [] : await Promise.all(ks.map(async (k) => {
      const sig = parseSignature(await privateKeyToAccount(legs[k].secret).signTypedData({ domain: { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC }, types: PERMIT_TYPES, primaryType: "Permit",
        message: { owner: legs[k].address, spender: router, value: legs[k].amount, nonce: (pNonces as bigint[])[k], deadline: dl } }));
      return { value: legs[k].amount, deadline: dl, v: Number(sig.v ?? BigInt(27 + (sig.yParity ?? 0))), r: sig.r, s: sig.s };
    }));
    const data = (os: OrderArg[]) => encodeFunctionData({ abi: BUNDLE_SWAP_ABI, functionName: "bundleSwap", args: [rt, os, permits, route.data] });
    return { ks, sum, orders, data, call0: data(await orders(ks.map(() => 0n))) };
  }));
  // 2) one simulation of every chunk in order; every wallet floored at the worst rate (minus the slippage)
  const simmed = await simCalls(drafts.map((d) => ({ from: legs[d.ks[0]].address, to: router, data: d.call0 })));
  const RATE_ONE = 10n ** 36n;
  let worst: bigint | null = null;
  const payouts: bigint[] = [];
  const gasOf = drafts.map((d, j) => {
    const c = simmed[j];
    if (!c || c.status !== "0x1") throw new Error(`one-tx ${p.side} would revert${c?.error?.message ? `: ${c.error.message.slice(0, 60)}` : ""}`);
    const out = BigInt(c.returnData.slice(0, 66));
    const payout = sell ? out - (out * BigInt(feeBps)) / 10_000n : out;
    const rate = (payout * RATE_ONE) / d.sum;
    if (worst === null || rate < worst) worst = rate;
    payouts[j] = payout;
    const g = (BigInt(c.gasUsed) * 13n) / 10n + 80_000n;
    return g > 16_000_000n ? 16_000_000n : g;
  });
  const plans = await Promise.all(drafts.map(async (d, j) => ({ ...d, gas: gasOf[j], os: await d.orders(d.ks.map((k) => floor((legs[k].amount * (worst as bigint)) / RATE_ONE, slipBps))) })));
  const { subs, failedChunk } = await pickSubmitters(plans.map((d) => ({ ks: d.ks, gas: d.gas })), legs, held, nonce, fees, sell, rw, ensureNonces);
  // 3) every chunk's transaction in the same instant
  for (const k of legs.keys()) states[idx[k]].phase = sell ? "selling" : "buying";
  emit();
  let ok = 0;
  await Promise.all(plans.map(async (d, j) => {
    const sub = subs[j];
    try {
      if (sub === null || failedChunk.has(j)) throw new Error("not enough USDC in these wallets for the one-tx gas - use Top up gas");
      const hash = await broadcast(await signTx(legs[sub].secret, { chainId: CHAIN_ID, type: "eip1559", to: router, data: d.data(d.os), nonce: nonce[sub]++, gas: d.gas, value: 0n, ...fees }));
      postOptimisticTrades(token, optimisticOf(d.ks.map((k) => legs[k]), d.sum, payouts[j], feeBps, sell, hash, decimals));
      const rc = await rw.wait(hash);
      if (rc.status !== "success") { dropOptimisticTx(token, hash); throw new Error(`one-tx ${p.side} reverted`); }
      for (const k of d.ks) states[idx[k]] = { address: legs[k].address, phase: "done", hash, block: rc.block };
      p.onLanded?.(hash, legs[sub]);
      ok += d.ks.length;
      kickTrades(); bumpLiveTick();
    } catch (e) {
      for (const k of d.ks) states[idx[k]] = { address: legs[k].address, phase: "failed", note: errText(e) };
    }
    emit();
  }));
  for (let i = 0; i < p.legs.length; i++) if (p.legs[i].amount <= 0n) states[i] = { address: p.legs[i].address, phase: "skipped", note: "nothing" };
  emit();
  return { ok };
}

/** A bundle path that fell back - reported so it shows in the server log (it once hid that bundles weren't one tx). */
export function reportBundleFallback(what: string, e: unknown): void {
  const why = errText(e);
  console.warn("[bundle]", what, "fell back:", why);
  try { void fetch(withBase("/api/client-error"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `bundle ${what} fell back: ${why}`, path: "/bundle" }), keepalive: true }); } catch { /* best effort */ }
}

async function runExternalBulk(p: { side: "buy" | "sell"; legs: TradeLeg[]; feeBps: number; oneTx?: boolean; referrer?: Address | null; onLanded?: Landed }, token: Address, slipBps: bigint,
  states: LegState[], emit: () => void): Promise<{ states: LegState[]; ok: number }> {
  try {
    const one = p.oneTx ? await oneTxSwapBulk(p, token, slipBps, states, emit) : null;
    if (one) return { states, ok: one.ok };
  } catch (e) {
    reportBundleFallback(`one-tx swap ${p.side}`, e);
    for (const st of states) if (st.phase !== "done") { st.phase = "idle"; st.note = undefined; }
    emit();
  }
  const sell = p.side === "sell";
  const asset = sell ? token : USDC;
  const idx = p.legs.map((l, i) => (l.amount > 0n ? i : -1)).filter((i) => i >= 0);
  for (let i = 0; i < p.legs.length; i++) if (p.legs[i].amount <= 0n) states[i] = { address: p.legs[i].address, phase: "skipped", note: "nothing" };
  const legs = idx.map((i) => p.legs[i]);
  await Promise.all(legs.map((l) => approving.get(`${l.address.toLowerCase()}:${token.toLowerCase()}`)).filter(Boolean));
  const [fees, pre, decimals] = await Promise.all([feesFast(), prefetchLegs(legs), pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).then(Number).catch(() => 18)]);
  const rw = receiptWatcher();
  let ok = 0;
  const failed = (k: number, e: unknown) => { states[idx[k]] = { address: legs[k].address, phase: "failed", note: errText(e) }; emit(); };
  // 1) every wallet's route + allowance, together; then every wallet's transactions signed (no network)
  const signed = await Promise.all(legs.map(async (l, k) => {
    try {
      const fee = sell ? 0n : (l.amount * BigInt(p.feeBps)) / 10_000n;
      const swapIn = l.amount - fee;
      const r = await kyberSwapTx(asset, sell ? USDC : token, swapIn, l.address, slipBps);
      const allow = await pub.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [l.address, r.to] }).catch(() => 0n);
      const approve = allow < swapIn;
      const gasTotal = (fee > 0n ? FEE_SPLIT_GAS : 0n) + (approve ? APPROVE_GAS : 0n) + r.gas + (sell && p.feeBps > 0 ? FEE_SPLIT_GAS : 0n);
      const held = pre[k].native / 10n ** 12n;
      const need = upfront(gasTotal, fees) + (sell ? 0n : l.amount);
      if (held < need) throw new Error(`needs gas: holds ${(Number(held) / 1e6).toFixed(4)} USDC, needs ~${(Number(need) / 1e6).toFixed(4)} - use Top up gas`);
      let nonce = pre[k].nonce;
      const tx = (to: Address, data: Hex, gas: bigint, value = 0n) => signTx(l.secret, { chainId: CHAIN_ID, type: "eip1559", to, data, nonce: nonce++, gas, value, ...fees });
      const raws: Hex[] = [];
      if (approve) raws.push(await tx(asset, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [r.to, maxUint256] }), APPROVE_GAS));
      raws.push(await tx(r.to, r.data, r.gas, r.value));
      return { raws, tx, held, buyFee: fee, swapIn, out: r.out }; // a buy's fee goes only after its swap filled
    } catch (e) { failed(k, e); return null; }
  }));
  const working: LegPhase = sell ? "selling" : "buying";
  for (let k = 0; k < legs.length; k++) if (signed[k]) states[idx[k]].phase = working;
  emit();
  // 2) every wallet broadcasts at the same moment (each in nonce order), then the receipts
  await Promise.all(signed.map(async (sg, k) => {
    if (!sg) return;
    try {
      const hashes: Hex[] = [];
      for (const raw of sg.raws) hashes.push(await broadcast(raw));
      const rcs = await Promise.all(hashes.map((h) => rw.wait(h)));
      if (rcs.some((r) => r.status !== "success")) throw new Error(rcs.at(-1)?.status !== "success" ? "swap reverted" : "approve reverted");
      if (sg.buyFee > 0n) { const f = feeCall(sg.buyFee, p.referrer); await broadcast(await sg.tx(f.to, f.data, f.gas, f.value)).catch((e) => reportBundleFallback("buy fee transfer", e)); }
      if (sell && p.feeBps > 0) {
        const gasUsdc = (rcs.reduce((a, r) => a + r.gasUsed * r.effectiveGasPrice, 0n)) / 10n ** 12n;
        const proceeds = (await balanceOf(USDC, legs[k].address)) + gasUsdc - sg.held;
        const fee = proceeds > 0n ? (proceeds * BigInt(p.feeBps)) / 10_000n : 0n;
        if (fee > 0n) { const f = feeCall(fee, p.referrer); await rw.wait(await broadcast(await sg.tx(f.to, f.data, f.gas, f.value))); }
      }
      states[idx[k]] = { address: legs[k].address, phase: "done", hash: hashes.at(-1), block: rcs.at(-1)?.block }; ok++; emit();
      if (sg.out > 0n) {
        const tokens = Number(sell ? sg.swapIn : sg.out) / 10 ** decimals;
        const quote = Number(sell ? sg.out : sg.swapIn) / 1e6;
        postOptimisticTrades(token, [{ time: Math.floor(Date.now() / 1000), side: sell ? "sell" : "buy", priceBase: tokens > 0 ? quote / tokens : 0, baseAmount: quote, tokenAmount: tokens, trader: legs[k].address, txHash: hashes.at(-1)!, venue: "pool" }]);
      }
      kickTrades(); bumpLiveTick();
    } catch (e) { failed(k, e); }
  }));
  return { states, ok };
}

/** Run explicit per-wallet legs at once (bounded): bulk mode, the per-wallet buttons, and each slow leg. */
/** runLegsBulk, plus ONE automatic second pass for the legs a node refused for capacity (rate limits at 200+ wallets):
 *  they are re-planned with fresh nonces after a short pause, per wallet. Anything still failed keeps its own note and
 *  the Results panel's "Retry failed" sends it again. */
export async function runLegsBulk(p: Parameters<typeof runLegsBulkOnce>[0]): Promise<{ states: LegState[]; ok: number }> {
  const first = await runLegsBulkOnce(p);
  // Also re-run, per wallet, the legs a ONE-TX chunk failed BEFORE anything was sent (2026-11-02: a 200-wallet buy sized
  // every wallet to its whole USDC, so no wallet could pay a chunk's ~0.25 USDC one-tx gas and all 200 failed with "not
  // enough USDC ... for the one-tx gas", though each wallet's own buy simulated fine). Per wallet, each pays its own gas.
  // ...and the legs a node refused for their NONCE: a background approval (Approve all / primeTraderApprovals) took that
  // nonce a moment before the click. The second pass waits for those approvals and reads fresh pending nonces.
  const unsent = (n: string) => /for the one-tx gas|one-tx (buy|sell) would revert|nonce too low|replacement transaction underpriced|nonce has already been used/i.test(n);
  const again = first.states.map((s, i) => (s.phase === "failed" && (isCapacityRefusal(s.note ?? "") || unsent(s.note ?? "")) ? i : -1)).filter((i) => i >= 0);
  if (!again.length) return first;
  const states = first.states;
  const capacity = again.some((i) => isCapacityRefusal(states[i].note ?? ""));
  for (const i of again) states[i] = { ...states[i], phase: "idle", note: "retrying" };
  p.onLeg?.(states.map((s) => ({ ...s })));
  await Promise.all(again.map((i) => approving.get(`${p.legs[i].address.toLowerCase()}:${getAddress(p.token).toLowerCase()}`)).filter(Boolean));
  for (const i of again) { nonceBook.delete(p.legs[i].address.toLowerCase()); warm.delete(p.legs[i].address.toLowerCase()); }
  if (capacity) await new Promise((r) => setTimeout(r, 2_500));
  // the caller's own leg sizes (a pair buy's USD sizes are converted to the stock again, at the live price)
  const second = await runLegsBulkOnce({
    ...p, oneTx: false, legs: again.map((i) => p.legs[i]),
    onLeg: (sub) => { sub.forEach((x, k) => { states[again[k]] = x; }); p.onLeg?.(states.map((s) => ({ ...s }))); },
  });
  return { states, ok: first.ok + second.ok };
}

async function runLegsBulkOnce(p: {
  token: Address;
  side: "buy" | "sell";
  legs: TradeLeg[];
  feeBps: number;
  slipBps?: bigint;
  onLeg?: (states: LegState[]) => void;
  /** ONE transaction for the whole bundle (the trade/swap router): cheaper gas, but every outside indexer (Dexscreener,
   *  GeckoTerminal, Arcscan) names the one sender as the trader. Off by default (owner 2026-10-29): each wallet signs
   *  and sends its OWN swap, so each wallet is the on-chain trader. */
  oneTx?: boolean;
  /** The trader's bound referrer: its 20% of each wallet's bundle fee goes out in the SAME fee transaction (separate mode).
   *  Never the owner or one of the bundle's own wallets (the caller checks; see bundleReferrer). */
  referrer?: Address | null;
  /** Pair tokens only (Uni-stock quote), BUYS: "usd" (default) = the leg amounts are USDC sizes (6 dp, what the desk
   *  shows), turned into the stock at its live price and capped at what the wallet holds; "quote" = raw stock amounts. */
  buyIn?: "usd" | "quote";
}): Promise<{ states: LegState[]; ok: number }> {
  const token = getAddress(p.token);
  const slipBps = p.slipBps ?? DEFAULT_SLIP_BPS;
  const states: LegState[] = p.legs.map((l) => ({ address: l.address, phase: "idle" as LegPhase }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  // One-tx mode: the trader contract pays the whole fee to the platform, so the referrer's 20% is credited off-chain
  // from the landed transaction (its sender, a bundle wallet, signs that it trades for the connected owner).
  const one$ = { ...p, onLanded: p.referrer ? ((hash, sender) => void reportBundleFee({ hash, wallet: sender.address, secret: sender.secret })) as Landed : undefined };
  // A token from another launchpad (no UniPad venue): every wallet routes through the aggregator, all at once.
  let v: Venue;
  try { v = await venueOf(token); } catch { return runExternalBulk(one$, token, slipBps, states, emit); }
  const pairQ = isPairVenue(v);
  if (pairQ && p.side === "buy" && p.buyIn !== "quote") {
    // The user sizes buys in USDC; this wallet pays in the stock it holds, at the stock's live USD price.
    const px = await bundleStockUsd(token);
    if (!px) throw new Error("The stock's price isn't available right now - try again in a moment.");
    const dec = mirrorByAddress(v.quote)?.decimals ?? 18;
    const bals = await Promise.all(p.legs.map((l) => (l.amount > 0n ? balanceOf(v.quote, l.address) : Promise.resolve(0n))));
    p = { ...p, legs: p.legs.map((l, i) => { const want = usdToStock(l.amount, px, dec); return { ...l, amount: want < bals[i] ? want : bals[i] }; }) };
  }
  // ONE transaction for the whole bundle only when asked (oneTx): it shows as one trader everywhere outside this app.
  // Anything that stops it BEFORE a broadcast (no router, a revert in simulation) falls through to the per-wallet
  // engine below; once sent, its outcome is final.
  // The one-tx routers (ArcBundleTradeRouter, ArcBundleSwapRouter, atomicBundleBuy) are USDC-only contracts (USDC permit
  // in, USDC fee out): a Uni-stock pair token always runs the per-wallet engine below.
  if (pairQ) p = { ...p, oneTx: false };
  if (p.oneTx && p.feeBps > 0) {
    try {
      const one = await oneTxBulk(one$, token, v, slipBps, states, emit);
      if (one) return { states, ok: one.ok };
    } catch (e) {
      reportBundleFallback(`one-tx ${p.side}`, e); // fall through, but visibly
    }
    for (const s of states) if (s.phase !== "done") { s.phase = "idle"; s.note = undefined; }
    emit();
  }
  // simulation, gas price, and every wallet's nonce + balance: all read at the same time
  const [plan, fees, pre] = await Promise.all([planLegs(token, p.side, p.legs, p.feeBps, slipBps, v), feesNow(), prefetchLegs(p.legs).catch(() => null)]);
  const rw = receiptWatcher();
  let ok = 0;
  const working: LegPhase = p.side === "sell" ? "selling" : "buying";
  const done = (i: number, hash?: Hex) => {
    states[i] = { address: p.legs[i].address, phase: "done", hash, block: blockOf(hash) }; ok++; emit();
    kickTrades(); bumpLiveTick(); // the chart, the tape and every balance pick this trade up right away
  };
  const failed = (i: number, e: unknown) => { states[i] = { address: p.legs[i].address, phase: "failed", note: errText(e) }; emit(); };
  if (plan && pre) {
    // 1) EVERY wallet's transactions are signed first (local, no network)...
    const signed = await Promise.all(p.legs.map(async (l, i) => {
      if (l.amount <= 0n) { states[i] = { address: l.address, phase: "skipped", note: "nothing" }; return null; }
      try {
        if (plan[i].error) throw new Error(plan[i].error);
        return await signLeg(plan[i], p.side, token, v, p.feeBps, fees, pre[i]);
      } catch (e) { failed(i, e); return null; }
    }));
    for (let i = 0; i < signed.length; i++) if (signed[i]) states[i].phase = working;
    emit();
    // 2) ...then every wallet broadcasts in the same instant, so the whole bundle lands in the same block.
    await Promise.all(signed.map(async (s, i) => {
      if (!s) return;
      try {
        const hash = await sendLeg(s, p.side, p.feeBps, rw, p.referrer);
        const out = plan[i].expOut ?? 0n;
        // (a pair token's output is in the stock, not USDC: its trade reaches the chart from the indexer instead)
        if (out > 0n && !pairQ) {
          const tokens = Number(p.side === "sell" ? plan[i].swapIn : out) / 1e18;
          const quote = Number(p.side === "sell" ? out : plan[i].swapIn) / 1e6;
          postOptimisticTrades(token, [{ time: Math.floor(Date.now() / 1000), side: p.side, priceBase: tokens > 0 ? quote / tokens : 0, baseAmount: quote, tokenAmount: tokens, trader: p.legs[i].address, txHash: hash, venue: "pool" }]);
        }
        done(i, hash);
      } catch (e) { failed(i, e); }
    }));
    return { states, ok };
  }
  // No simulator / reads: one wallet at a time, each with its own quote (correct floors, just slower).
  await runPool(p.legs.length, 1, async (i) => {
    const l = p.legs[i];
    if (l.amount <= 0n) { states[i] = { address: l.address, phase: "skipped", note: "nothing" }; emit(); return; }
    try {
      states[i].phase = working; emit();
      let hash: Hex | undefined;
      if (p.side === "sell") {
        await burnerSell(l.secret, l.address, token, l.amount, v.venue, v.router, slipBps, p.feeBps, v.quote);
      } else {
        const fee = (l.amount * BigInt(p.feeBps)) / 10_000n;
        if (fee > 0n) await waitOk(await burnerClient(l.secret).writeContract({ address: v.quote, abi: erc20Abi, functionName: "transfer", args: [BUNDLE_FEE_WALLET, fee] }));
        // (exactOutRouter = null: the slow path buys through the venue like the simulated path; `v.quote` used to land in the
        // exactOutRouter slot, so USDC's own address was treated as UniRouter - audit r6 2026-11-11)
        hash = await burnerBuy(l.secret, l.address, token, l.amount - fee, v.venue, v.router, slipBps, null, v.quote);
      }
      done(i, hash);
    } catch (e) { failed(i, e); }
  });
  return { states, ok };
}

/** One local wallet's ERC-20 transfer, waited to a successful receipt (Instant mode's withdraw). Arc USDC moves as the
 *  0x3600 ERC-20 (6 dp), which is the same balance as its gas coin. */
export async function walletTransfer(secret: Hex, asset: Address, to: Address, amount: bigint): Promise<Hex> {
  return waitOk(await burnerClient(secret).writeContract({ address: getAddress(asset), abi: erc20Abi, functionName: "transfer", args: [getAddress(to), amount] }));
}
/** A wallet's balance of `asset` (raw units). */
export const walletBalance = (asset: Address, who: Address): Promise<bigint> => balanceOf(getAddress(asset), getAddress(who));

/** One burner sells exactly `tokenAmount` (slow-mode leg). Throws when it doesn't fill. */
export async function sellFromWallet(token: Address, w: { address: Address; secret: Hex }, tokenAmount: bigint, feeBps: number, slipBps: bigint = DEFAULT_SLIP_BPS, referrer?: Address | null): Promise<void> {
  if (tokenAmount <= 0n) return;
  const r = await runLegsBulk({ token, side: "sell", legs: [{ ...w, amount: tokenAmount }], feeBps, slipBps, referrer });
  if (!r.ok) throw new Error(r.states[0]?.note ?? "sell failed");
}

/** One burner buys with `spendUsdc` of its OWN USDC; the 3%/10 fee comes out of the spend first. */
export async function buyFromWallet(token: Address, w: { address: Address; secret: Hex }, spendUsdc: bigint, feeBps: number, slipBps: bigint = DEFAULT_SLIP_BPS, referrer?: Address | null): Promise<void> {
  if (spendUsdc <= 0n) return;
  const r = await runLegsBulk({ token, side: "buy", legs: [{ ...w, amount: spendUsdc }], feeBps, slipBps, referrer });
  if (!r.ok) throw new Error(r.states[0]?.note ?? "buy failed");
}

/** Approve the venue (sells) and the router (buys) once, max, from every wallet that hasn't yet, so each
 *  later trade is a single transaction. Wallets with no USDC for gas are skipped. */
export async function approveAll(p: { token: Address; wallets: { address: Address; secret: Hex }[]; onLeg?: (states: LegState[]) => void }): Promise<{ states: LegState[]; ok: number }> {
  const token = getAddress(p.token);
  const v = await venueOf(token);
  const states: LegState[] = p.wallets.map((w) => ({ address: w.address, phase: "idle" as LegPhase }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  const [appr, fees] = await Promise.all([readApprovals(token, p.wallets.map((w) => w.address)), feesNow()]);
  let ok = 0;
  await runPool(p.wallets.length, SELL_CONCURRENCY, async (i) => {
    const w = p.wallets[i];
    if (appr[i].sell && appr[i].buy) { states[i] = { address: w.address, phase: "skipped", note: "already approved" }; emit(); return; }
    try {
      if ((await balanceOf(USDC, w.address)) < 5_000n) throw new Error("no USDC for gas");
      states[i].phase = "funding"; states[i].note = "approving"; emit();
      const client = burnerClient(w.secret);
      let nonce = await pendingNonce(w.address);
      const sent: Hex[] = [];
      if (!appr[i].sell) sent.push(await client.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [v.venue, maxUint256], nonce: nonce++, gas: APPROVE_GAS, ...fees }));
      if (!appr[i].buy) sent.push(await client.writeContract({ address: v.quote, abi: erc20Abi, functionName: "approve", args: [v.router ?? v.venue, maxUint256], nonce: nonce++, gas: APPROVE_GAS, ...fees }));
      const rcs = await Promise.all(sent.map((hash) => pub.waitForTransactionReceipt({ hash })));
      if (rcs.some((r) => r.status !== "success")) throw new Error("approve reverted");
      states[i] = { address: w.address, phase: "done", note: "approved" }; ok++; emit();
    } catch (e) {
      states[i] = { address: w.address, phase: "failed", note: errText(e) }; emit();
    }
  });
  await primeTraderApprovals(token, p.wallets).catch(() => 0);
  return { states, ok };
}

// ── FEE TOP-UP FOR THE FIXED-FEE CONTRACTS ──────────────────────────────────────────────────────────────────
// ArcBundleBuyRouter and ArcBundleFunder take an IMMUTABLE fee on-chain: 2% per started 10 wallets. The app's bundle
// fee is 3% per 10 (owner rule 2026-10-29), so the difference goes to the fee wallet as ONE more USDC transfer from the
// connected wallet, right after the bundle confirms (a bundle that never lands never pays it). It is measured from the
// contract's own bundleFee(), so a contract redeployed at the app's rate reads back the full fee and nothing more is sent.
const FIXED_FEE_ABI = parseAbi(["function bundleFee(uint256 sum, uint256 n) pure returns (uint256)"]);
/** What the app's fee is above `contract`'s own fee on this bundle (0 when the contract already charges it all). */
export async function contractFeeShortfall(contract: Address, sum: bigint, n: number): Promise<{ onchain: bigint; topUp: bigint }> {
  const onchain = await pub.readContract({ address: contract, abi: FIXED_FEE_ABI, functionName: "bundleFee", args: [sum, BigInt(n)] }) as bigint;
  const want = bundleFeeOf(sum, n);
  return { onchain, topUp: want > onchain ? want - onchain : 0n };
}
/** Send the top-up (one wallet signature). Returns null when paid, else why it wasn't (the bundle itself already landed). */
async function payFeeTopUp(owner: Address, amount: bigint): Promise<string | null> {
  if (amount <= 0n) return null;
  try {
    const h = await wagmiWrite(wagmiConfig, { account: owner, chainId: CHAIN_ID, address: USDC, abi: erc20Abi, functionName: "transfer", args: [BUNDLE_FEE_WALLET, amount] } as unknown as Parameters<typeof wagmiWrite>[1]);
    const rc = await wagmiWait(wagmiConfig, { chainId: CHAIN_ID, hash: h, pollingInterval: 150 });
    return rc.status === "success" ? null : "the fee top-up transfer reverted";
  } catch (e) {
    return `the ${fmtUsdc(amount)} USDC fee top-up wasn't sent (${errText(e)})`;
  }
}

const EIP2612_ABI = parseAbi(["function nonces(address) view returns (uint256)"]);
const BUNDLE_ROUTER_PERMIT_ABI = [
  { type: "function", name: "bundleBuyWithPermit", stateMutability: "nonpayable", inputs: [
    { name: "venue", type: "address" }, { name: "token", type: "address" },
    { name: "recipients", type: "address[]" }, { name: "usdcAmounts", type: "uint256[]" },
    { name: "minTokensOut", type: "uint256[]" }, { name: "deadline", type: "uint256" },
    { name: "gasPerRecipient", type: "uint256" },
    { name: "permitValue", type: "uint256" }, { name: "permitDeadline", type: "uint256" },
    { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
  ], outputs: [{ type: "uint256" }] },
] as const;

/** ONE-TRANSACTION bundle buy via ArcBundleBuyRouter + EIP-2612 permit. The connected wallet signs a
 *  gasless USDC permit, then sends ONE tx that pulls USDC, buys once through the venue and disperses
 *  pro-rata to the recipient (burner) wallets — the router's fixed 2%/10 goes to the owner wallet in the same
 *  tx, the rest of the 3%/10 as one top-up transfer right after. Recipients end up holding the tokens, managed/sold exactly like the per-wallet path. */
/** ArcBundleBuyRouter.MAX_RECIPIENTS. Above this the one-tx path can't run in a single call, and
 *  splitting it would UNDER-charge the bundle fee (the per-10-wallets rate is computed per call: 60 wallets
 *  split 30+30 pays 3 tranches, not 6) - so larger bundles use the parallel per-wallet path instead. */
export const ATOMIC_MAX_WALLETS = 50;
export const canAtomic = (router: string | null | undefined, wallets: number) => !!router && wallets > 0 && wallets <= ATOMIC_MAX_WALLETS;

export async function atomicBundleBuy(p: {
  token: Address; router: Address; owner: Address;
  legs: { address: Address; buyUsdc: bigint }[];
  slipBps?: bigint;
  /** Called the moment the transaction is handed to the wallet to send (after this, never re-run the buy). */
  onSent?: () => void;
}): Promise<{ hash: Hex; recipients: Address[]; topUpError: string | null }> {
  if (p.legs.length > ATOMIC_MAX_WALLETS) throw new Error(`One transaction covers up to ${ATOMIC_MAX_WALLETS} wallets.`);
  const slipBps = p.slipBps ?? DEFAULT_SLIP_BPS;
  const { venue, quote } = await resolveVenue(p.token);
  // ArcBundleBuyRouter pulls USDC by permit and buys with it: a Uni-stock pair pool can't be bought that way
  if (quote !== USDC) throw new Error("This token trades against a Uni stock - open the bundle with Fund & buy in USDC (pair).");
  const router = getAddress(p.router);
  const recipients = p.legs.map((l) => getAddress(l.address));
  const usdcAmounts = p.legs.map((l) => l.buyUsdc);
  const sumUsdc = usdcAmounts.reduce((a, b) => a + b, 0n);
  if (sumUsdc <= 0n) throw new Error("Set a buy amount first.");
  // the router's own (fixed 2%/10) fee is what it pulls; the rest of the app's 3%/10 is topped up after it lands
  const { onchain: fee, topUp } = await contractFeeShortfall(router, sumUsdc, recipients.length);
  // On Arc USDC IS the gas token: every recipient also gets a small gas stipend in the SAME tx, so
  // it can approve/sell/sweep later. Fee is charged on the buys only, never on the stipend.
  const gas = GAS_BUFFER_USDC;
  const value = sumUsdc + fee + gas * BigInt(recipients.length);
  const dl = deadline();
  // 1) gasless EIP-2612 permit so the router can pull `value` USDC inside the one tx.
  const nonce = await pub.readContract({ address: USDC, abi: EIP2612_ABI, functionName: "nonces", args: [p.owner] });
  const sigHex = await signTypedData(wagmiConfig, {
    account: p.owner,
    domain: { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: p.owner, spender: router, value, nonce: nonce as bigint, deadline: dl },
  });
  const sig = parseSignature(sigHex);
  const vByte = Number(sig.v ?? (sig.yParity != null ? BigInt(27 + sig.yParity) : 27n));
  // 2) simulate (minOut=0) to size the per-recipient floors, then send with slippage-protected minOut.
  const zeros = recipients.map(() => 0n);
  const { result: totalOut } = await pub.simulateContract({ account: p.owner, address: router, abi: BUNDLE_ROUTER_PERMIT_ABI, functionName: "bundleBuyWithPermit", args: [venue, getAddress(p.token), recipients, usdcAmounts, zeros, dl, gas, value, dl, vByte, sig.r, sig.s] });
  let used = 0n;
  const minOut = recipients.map((_, i) => {
    const share = i + 1 === recipients.length ? (totalOut as bigint) - used : ((totalOut as bigint) * usdcAmounts[i]) / sumUsdc;
    used += share;
    return floor(share, slipBps);
  });
  // The 11-arg function exceeds wagmi/viem's type-inference depth (collapses the params to `never`);
  // the ABI + args are verified above, so cast the params. Same call viem simulated cleanly just above.
  const writeArgs = { account: p.owner, chainId: CHAIN_ID, address: router, abi: BUNDLE_ROUTER_PERMIT_ABI, functionName: "bundleBuyWithPermit", args: [venue, getAddress(p.token), recipients, usdcAmounts, minOut, dl, gas, value, dl, vByte, sig.r, sig.s] } as unknown as Parameters<typeof wagmiWrite>[1];
  p.onSent?.();
  const hash = await wagmiWrite(wagmiConfig, writeArgs);
  const rc = await wagmiWait(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 150 });
  if (rc.status !== "success") throw new Error("Bundle transaction reverted.");
  postOptimisticTrades(p.token, optimisticOf(recipients.map((a, i) => ({ address: a, secret: "0x" as Hex, amount: usdcAmounts[i] })), sumUsdc, totalOut as bigint, 0, false, hash, 18));
  return { hash, recipients, topUpError: await payFeeTopUp(p.owner, topUp) };
}

// ── ONE-TX FUNDING, EACH WALLET BUYS ITSELF (ArcBundleFunder) ──────────────────────────────────
// A one-tx router buy always shows its SIGNER as the buyer. To make every bundle wallet the real
// on-chain buyer, the connected wallet sends ONE tx that pays the platform fee and funds every wallet
// (its buy + gas); then each wallet signs its OWN approve + buy with its local key (no popups), fired
// in parallel. The funder charges its fixed 2%/10 inside that one funding tx; the rest of the 3%/10 is one top-up after.

export const FUNDER_MAX_WALLETS = 100; // ArcBundleFunder.MAX_RECIPIENTS
const BUNDLE_FUNDER_ABI = [
  { type: "function", name: "fund", stateMutability: "nonpayable", inputs: [
    { name: "recipients", type: "address[]" }, { name: "amounts", type: "uint256[]" }, { name: "gasPerRecipient", type: "uint256" },
  ], outputs: [] },
  { type: "function", name: "fundWithPermit", stateMutability: "nonpayable", inputs: [
    { name: "recipients", type: "address[]" }, { name: "amounts", type: "uint256[]" },
    { name: "gasPerRecipient", type: "uint256" },
    { name: "permitValue", type: "uint256" }, { name: "permitDeadline", type: "uint256" },
    { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
  ], outputs: [] },
] as const;

/** Gasless EIP-2612 permit on Arc USDC (name "USDC", version "2" — verified against the on-chain
 *  DOMAIN_SEPARATOR) letting `spender` pull `value` from `owner`. */
async function signUsdcPermit(owner: Address, spender: Address, value: bigint, permitDeadline: bigint) {
  const nonce = await pub.readContract({ address: USDC, abi: EIP2612_ABI, functionName: "nonces", args: [owner] });
  const sigHex = await signTypedData(wagmiConfig, {
    account: owner,
    domain: { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: USDC },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner, spender, value, nonce: nonce as bigint, deadline: permitDeadline },
  });
  const sig = parseSignature(sigHex);
  return { v: Number(sig.v ?? (sig.yParity != null ? BigInt(27 + sig.yParity) : 27n)), r: sig.r, s: sig.s };
}

export interface FunderBuyParams {
  token: Address;
  funder: Address;
  owner: Address; // the connected wallet: signs the permit + sends the ONE funding tx
  legs: BundleLeg[]; // address, secret, buyUsdc
  slipBps?: bigint;
  onLeg?: (states: LegState[]) => void;
}

/** FUND ONLY: pay the fee and fund every wallet (its amount + gas) in ONE tx, no buy. The wallets then hold
 *  USDC to buy with later (trade desk Buy, which charges the bundle fee on that buy as usual). */
export async function fundOneTx(p: Omit<FunderBuyParams, "token" | "slipBps">): Promise<{ states: LegState[]; funded: number; fundHash: Hex; topUpError: string | null }> {
  const live = p.legs.filter((l) => l.buyUsdc > 0n);
  if (!live.length) throw new Error("Set an amount first.");
  if (live.length > FUNDER_MAX_WALLETS) throw new Error(`One funding transaction covers up to ${FUNDER_MAX_WALLETS} wallets.`);
  const states: LegState[] = live.map((l) => ({ address: l.address, phase: "funding" as LegPhase }));
  p.onLeg?.(states.map((s) => ({ ...s })));
  const { fundHash, topUpError } = await fundTx(p.owner, getAddress(p.funder), live);
  const done = states.map((s) => ({ ...s, phase: "done" as LegPhase, note: "funded" }));
  p.onLeg?.(done);
  return { states: done, funded: live.length, fundHash, topUpError };
}

async function fundTx(owner: Address, funder: Address, live: BundleLeg[]): Promise<{ fundHash: Hex; topUpError: string | null }> {
  const recipients = live.map((l) => getAddress(l.address));
  const amounts = live.map((l) => l.buyUsdc);
  const sum = amounts.reduce((a, b) => a + b, 0n);
  const { onchain: fee, topUp } = await contractFeeShortfall(funder, sum, live.length); // the funder's own fixed fee; the rest after
  const gas = GAS_BUFFER_USDC;
  const value = sum + fee + gas * BigInt(live.length);
  // ONE pop-up once set up: the first funding's permit approves the funder for good (it can only ever pull
  // from whoever calls it, i.e. you), so every later funding is a single transaction - no signature first.
  const allowance = await pub.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [owner, funder] }).catch(() => 0n);
  let writeArgs: Parameters<typeof wagmiWrite>[1];
  if (allowance >= value) {
    const args = [recipients, amounts, gas] as const;
    await pub.simulateContract({ account: owner, address: funder, abi: BUNDLE_FUNDER_ABI, functionName: "fund", args });
    writeArgs = { account: owner, chainId: CHAIN_ID, address: funder, abi: BUNDLE_FUNDER_ABI, functionName: "fund", args } as unknown as Parameters<typeof wagmiWrite>[1];
  } else {
    const dl = deadline();
    const { v, r, s } = await signUsdcPermit(owner, funder, maxUint256, dl);
    const args = [recipients, amounts, gas, maxUint256, dl, v, r, s] as const;
    await pub.simulateContract({ account: owner, address: funder, abi: BUNDLE_FUNDER_ABI, functionName: "fundWithPermit", args });
    writeArgs = { account: owner, chainId: CHAIN_ID, address: funder, abi: BUNDLE_FUNDER_ABI, functionName: "fundWithPermit", args } as unknown as Parameters<typeof wagmiWrite>[1];
  }
  const fundHash = await wagmiWrite(wagmiConfig, writeArgs);
  const rc = await wagmiWait(wagmiConfig, { chainId: CHAIN_ID, hash: fundHash, pollingInterval: 150 });
  if (rc.status !== "success") throw new Error("The funding transaction reverted.");
  return { fundHash, topUpError: await payFeeTopUp(owner, topUp) };
}

/** Fund every wallet + pay the fee in ONE tx, then every wallet buys itself in parallel. */
export async function fundOneTxThenSelfBuy(p: FunderBuyParams): Promise<{ states: LegState[]; filled: number; fundHash: Hex; topUpError: string | null }> {
  const live = p.legs.filter((l) => l.buyUsdc > 0n);
  if (!live.length) throw new Error("Set a buy amount first.");
  if (live.length > FUNDER_MAX_WALLETS) throw new Error(`One funding transaction covers up to ${FUNDER_MAX_WALLETS} wallets.`);
  const slipBps = p.slipBps ?? DEFAULT_SLIP_BPS;
  // ArcBundleFunder funds USDC: a Uni-stock pair token's wallets buy with the stock (fundAndBuyPair) - stop before paying
  if (await bundlePairOf(getAddress(p.token))) throw new Error("This token trades against a Uni stock - open the bundle with Fund & buy in USDC (pair).");
  const states: LegState[] = live.map((l) => ({ address: l.address, phase: "funding" as LegPhase }));
  p.onLeg?.(states.map((s) => ({ ...s })));

  // 1) ONE tx: fee to the platform + every wallet funded with its buy + gas. The venue is resolved
  //    meanwhile, so the buys start the moment the funding confirms.
  void venueOf(getAddress(p.token)).catch(() => {});
  const { fundHash, topUpError } = await fundTx(p.owner, getAddress(p.funder), live);

  // 2) every wallet buys ITSELF (its own signature → it is the on-chain buyer), in parallel.
  //    Through the leg engine: the buys are simulated in sequence and floored at the worst fill, so they
  //    don't revert on each other's price impact. The bundle fee was paid inside the funding tx (feeBps 0).
  const res = await runLegsBulk({ token: p.token, side: "buy", legs: live.map((l) => ({ address: l.address, secret: l.secret, amount: l.buyUsdc })), feeBps: 0, slipBps, onLeg: p.onLeg });
  return { states: res.states, filled: res.ok, fundHash, topUpError };
}

function errText(e: unknown): string {
  // A known revert in plain words (e.g. the pool has no USDC left to sell into), else the RPC's short text.
  if (isPoolEmptyError(e)) return "Pool has no USDC left to sell into";
  return explainTradeError(e).slice(0, 160);
}

/** Parse a USDC string into 6-dp units, or null when it is not a positive amount. */
export function parseUsdc(s: string): bigint | null {
  try { const v = parseUnits(s.trim() || "0", USDC_DECIMALS); return v > 0n ? v : null; } catch { return null; }
}
export const fmtUsdc = (v: bigint) => Number(formatUnits(v, USDC_DECIMALS)).toLocaleString(undefined, { maximumFractionDigits: 2 });

// ── HUB FAN-OUT (funding the bundle, lib/bundleFund.ts) ──────────────────────────────────────────────────────
// The hub bundle wallet pays every leg with its OWN key in as few transactions as possible: Multicall3.aggregate3Value
// sends Arc's native USDC (the same balance as the 0x3600 ERC-20) to up to FANOUT_PER_TX wallets in ONE transaction
// (measured on live state 2026-10-29: 150 fresh recipients 5.54M gas, 250 → 9.21M, under the 2^24 cap). 300 wallets are
// two transactions instead of 300 sends from one sender, which a node's per-sender pool limit would refuse part of.
// If a batch can't be estimated, that batch falls back to one plain USDC transfer per leg. Every leg ends "done"
// (delivered, with its tx) or "failed" (why); a failed leg's USDC is still in the hub, so a retry is this call again.
export const FANOUT_PER_TX = 150;
export const FANOUT_WAVE = 16;
const MC3_VALUE_ABI = parseAbi(["function aggregate3Value((address target,bool allowFailure,uint256 value,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])"]);

// ── THE BUNDLE FEE, WITH THE REFERRER'S SHARE IN THE SAME TRANSACTION ─────────────────────────────────────────────
// A wallet's fee goes to the platform in ONE transaction; with a referrer, Multicall3 pays both in that one transaction
// in Arc's native USDC (the same balance): 80% to the fee wallet, 20% to the referrer (owner 2026-10-29). Measured on
// live state: 74.7k gas, and the fee wallet (an EIP-7702 delegate) accepts native USDC. FEE_SPLIT_GAS covers it.
const FEE_SPLIT_GAS = 110_000n;
export function feeCall(fee: bigint, referrer?: Address | null): { to: Address; data: Hex; value: bigint; gas: bigint } {
  const { platform, referral } = referralSplit(fee, !!referrer);
  if (!referrer || referral <= 0n) return { to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [BUNDLE_FEE_WALLET, fee] }), value: 0n, gas: TRANSFER_GAS };
  const calls = [
    { target: BUNDLE_FEE_WALLET, allowFailure: false, value: platform * 10n ** 12n, callData: "0x" as Hex },
    { target: getAddress(referrer), allowFailure: false, value: referral * 10n ** 12n, callData: "0x" as Hex },
  ];
  return { to: MC3, data: encodeFunctionData({ abi: MC3_VALUE_ABI, functionName: "aggregate3Value", args: [calls] }), value: (platform + referral) * 10n ** 12n, gas: FEE_SPLIT_GAS };
}
/** The bundle fee on a Uni-stock pair token: it stays in the stock (owner rule: pair fees are never auto-converted) - an
 *  ERC-20 transfer of it to the fee wallet, and with a referrer a second one for its 20% share. (USDC tokens: feeCall.) */
export function stockFeeCalls(quote: Address, fee: bigint, referrer?: Address | null): { to: Address; data: Hex; value: bigint; gas: bigint }[] {
  const { platform, referral } = referralSplit(fee, !!referrer);
  const t = (to: Address, amt: bigint) => ({ to: getAddress(quote), data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amt] }), value: 0n, gas: TRANSFER_GAS });
  if (!referrer || referral <= 0n) return [t(BUNDLE_FEE_WALLET, fee)];
  return [t(BUNDLE_FEE_WALLET, platform), t(getAddress(referrer), referral)];
}
/** The referrer to pay on this bundle: the owner's server-bound referrer, unless it is the owner or one of its wallets. */
export function bundleReferrer(referrer: string | null | undefined, owner: string | null | undefined, wallets: readonly { address: string }[]): Address | null {
  if (!referrer || !/^0x[0-9a-fA-F]{40}$/.test(referrer)) return null;
  const r = referrer.toLowerCase();
  if (owner && r === owner.toLowerCase()) return null;
  if (wallets.some((w) => w.address.toLowerCase() === r)) return null;
  return getAddress(referrer);
}
export async function hubFanOut(p: {
  hub: { address: Address; secret: Hex };
  legs: { to: Address; amount: bigint; note?: string }[];
  onLeg?: (states: LegState[]) => void;
  /** Multicall3 batches (fewest transactions, but one tx paying many wallets). Off by default (owner 2026-10-29: "it
   *  should never look like a bundled tx"): every wallet gets its OWN transfer, sent FANOUT_WAVE at a time. */
  batched?: boolean;
}): Promise<{ states: LegState[]; ok: number }> {
  const states: LegState[] = p.legs.map((l) => ({ address: l.to, phase: l.amount > 0n ? "funding" : "skipped", note: l.amount > 0n ? `queued ${fmtUsdc(l.amount)} USDC` : "nothing to send" }));
  const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
  emit();
  const live = p.legs.map((l, i) => (l.amount > 0n ? i : -1)).filter((i) => i >= 0);
  if (!live.length) return { states, ok: 0 };
  const [fees, nonce0, held] = await Promise.all([feesNow(), pendingNonce(p.hub.address), balanceOf(USDC, p.hub.address)]);
  const sum = live.reduce((a, i) => a + p.legs[i].amount, 0n);
  if (held < sum) {
    for (const i of live) states[i] = { address: p.legs[i].to, phase: "failed", note: `hub holds ${fmtUsdc(held)} USDC, needs ${fmtUsdc(sum)} - nothing was sent` };
    emit();
    return { states, ok: 0 };
  }
  const batches: number[][] = [];
  if (p.batched) for (let s = 0; s < live.length; s += FANOUT_PER_TX) batches.push(live.slice(s, s + FANOUT_PER_TX));
  // each batch: one multicall tx (gas measured), or plain transfers when it can't be measured
  type Tx = { idx: number[]; raw: Hex };
  const txs: Tx[] = [];
  let nonce = nonce0;
  if (!p.batched) for (const i of live) txs.push({ idx: [i], raw: await signTx(p.hub.secret, { chainId: CHAIN_ID, type: "eip1559", to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [p.legs[i].to, p.legs[i].amount] }), nonce: nonce++, gas: TRANSFER_GAS, value: 0n, ...fees }) });
  for (const b of batches) {
    const calls = b.map((i) => ({ target: p.legs[i].to, allowFailure: false, value: p.legs[i].amount * 10n ** 12n, callData: "0x" as Hex }));
    const value = calls.reduce((a, c) => a + c.value, 0n);
    const data = encodeFunctionData({ abi: MC3_VALUE_ABI, functionName: "aggregate3Value", args: [calls] });
    const gas = await pub.estimateGas({ account: p.hub.address, to: MC3, data, value }).catch(() => null);
    if (gas !== null && gas < 16_000_000n) {
      txs.push({ idx: b, raw: await signTx(p.hub.secret, { chainId: CHAIN_ID, type: "eip1559", to: MC3, data, value, nonce: nonce++, gas: (gas * 13n) / 10n + 30_000n, ...fees }) });
    } else {
      for (const i of b) txs.push({ idx: [i], raw: await signTx(p.hub.secret, { chainId: CHAIN_ID, type: "eip1559", to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [p.legs[i].to, p.legs[i].amount] }), nonce: nonce++, gas: TRANSFER_GAS, value: 0n, ...fees }) });
    }
  }
  const rw = receiptWatcher();
  let ok = 0;
  let broken = false; // a nonce that never got in: the later ones can't land either - stop and say so
  const waits: Promise<void>[] = [];
  let inWave = 0;
  for (const t of txs) {
    // separate transfers go out FANOUT_WAVE at a time, each wave landing before the next: a node holds only so many
    // pending transactions per sender, so 300 at once would see the tail refused
    if (!p.batched && inWave >= FANOUT_WAVE) { await Promise.all(waits); inWave = 0; }
    inWave++;
    if (broken) { for (const i of t.idx) states[i] = { address: p.legs[i].to, phase: "failed", note: "not sent (an earlier transfer was refused) - retry" }; continue; }
    try {
      const h = await broadcast(t.raw);
      for (const i of t.idx) states[i] = { address: p.legs[i].to, phase: "funding", note: "sent", hash: h };
      waits.push(rw.wait(h).then((rc) => {
        for (const i of t.idx) states[i] = rc.status === "success" ? { address: p.legs[i].to, phase: "done", note: `delivered ${fmtUsdc(p.legs[i].amount)} USDC${p.legs[i].note ? ` · ${p.legs[i].note}` : ""}`, hash: h, block: rc.block } : { address: p.legs[i].to, phase: "failed", note: "transfer reverted - retry", hash: h };
        if (rc.status === "success") ok += t.idx.length;
        emit();
      }, (e) => { for (const i of t.idx) states[i] = { address: p.legs[i].to, phase: "failed", note: errText(e), hash: h }; emit(); }));
    } catch (e) {
      broken = true;
      for (const i of t.idx) states[i] = { address: p.legs[i].to, phase: "failed", note: errText(e) };
    }
    emit();
  }
  await Promise.all(waits); // every sent leg settles (the watcher fails a tx it hasn't seen mined after 90 s)
  emit();
  return { states, ok };
}

/** The hub's USDC now (6-dp), for measuring what a bridge delivered. */
export const usdcOf = (who: Address) => balanceOf(USDC, who);

// ── PASTED ADDRESS → THE TOKEN ─────────────────────────────────────────────────────────────────────────────────
// People paste what Dexscreener / GeckoTerminal show, which is often the POOL (pair) address, not the token: on
// 2026-10-29 0x6a3b…1e02 "couldn't be found" because it is the USDC/ARGUS Uniswap-V3-style pool. A pool is recognised
// by token0()/token1() and the non-USDC side is loaded instead (said so in the toast); anything without ERC-20 reads
// is refused with that reason rather than an empty page.
const PAIR_ABI = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)"]);
const SYM_ABI = parseAbi(["function symbol() view returns (string)"]);
export async function resolvePastedToken(addr: Address): Promise<{ token: Address; symbol: string; pool?: { address: Address; pair: string } } | { error: string }> {
  const a = getAddress(addr);
  const code = await pub.getCode({ address: a }).catch(() => undefined);
  if (!code || code === "0x") return { error: "Nothing is deployed at that address on Arc (a wallet, or the wrong chain)." };
  const sym = await pub.readContract({ address: a, abi: SYM_ABI, functionName: "symbol" }).catch(() => null);
  if (sym !== null) return { token: a, symbol: sym };
  const [t0, t1] = await Promise.all([
    pub.readContract({ address: a, abi: PAIR_ABI, functionName: "token0" }).catch(() => null),
    pub.readContract({ address: a, abi: PAIR_ABI, functionName: "token1" }).catch(() => null),
  ]);
  if (t0 && t1) {
    const quote = new Set([USDC.toLowerCase(), "0x0000000000000000000000000000000000000000"]);
    const token = getAddress(quote.has(t0.toLowerCase()) ? t1 : t0);
    const other = getAddress(token === getAddress(t0) ? t1 : t0);
    const [s, o] = await Promise.all([pub.readContract({ address: token, abi: SYM_ABI, functionName: "symbol" }).catch(() => "token"), pub.readContract({ address: other, abi: SYM_ABI, functionName: "symbol" }).catch(() => "?")]);
    return { token, symbol: s, pool: { address: a, pair: `${o}/${s}` } };
  }
  return { error: "That contract isn't a token (it has no symbol) and isn't a pool. Paste the token's own address." };
}
