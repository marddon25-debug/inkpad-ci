"use client";
// The EVM chains' BundleAdapter (Robinhood, Base, BNB Chain, Monad - lib/bundle/specs/evm.ts). Any token KyberSwap routes;
// every bundle wallet signs and sends its OWN transactions (approve once, swap, fee) and all wallets fire together, so
// each wallet is its own trader on every explorer. Quote and gas are the chain's native coin. The bundle fee goes out in
// one Multicall3 call in native coin: 80% to the platform wallet, 20% to the owner's referrer (never self / a bundle wallet).
import { explainTradeError } from "@/lib/client/tradeErrors";
import { postOptimisticTrades } from "@/lib/client/liveTrades";
import { landed, watchLandings } from "@/lib/client/elysiumLanded";
import {
  maxUint256,
  createClient, encodeFunctionData, erc20Abi, keccak256, getAddress, http, parseAbi, type Address, type Chain, type Hex, type PublicClient, type TransactionReceipt,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { small } from "@/lib/inkpad/small";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ELYSIUM_CHAIN, ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { getChain } from "@/lib/chains";
import type { BundleAdapter, BundleWallet, ChainSpec, LegCost, LegResult, WalletBalances } from "@/lib/bundle/adapter";
import { EVM_SPECS, KYBER_SLUG } from "@/lib/bundle/specs/evm";
import { referralSplit } from "@/lib/bundleDesk";
import { burstSend, forgetNonce, signAndSend, waitReceipt, type BurstResult, type SendBatch, type SendStageError, type SendTx } from "@/lib/elysium/bundleClaims";
import { BUNDLE_FUND_FEE_BPS, feeAt } from "@/lib/bundleFund";
import { BUNDLE_FEE_WALLET } from "@/lib/arcWalletBundle";
import { deriveLaunchWalletsAsync } from "@/lib/client/bundleDerive";
import { PAD_ROUTE_CHAINS, padRouteFor } from "@/lib/client/bundle/padRoute";
import { inkNodes } from "@/lib/inkpad/nodes";
import { atMost, inkHas, inkLanding, sharedFor } from "@/lib/inkpad/bundleChain";
import { inkFund } from "@/lib/inkpad/bundleFund";
import { INK_GAS_KEEP, INK_LATE_ROW } from "@/lib/inkpad/bundleText";
import { inkBundleBar } from "@/lib/inkpad/bundleToken";
import { moved } from "@/lib/inkpad/swap/receipt";

const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;
const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
const MC3_VALUE = parseAbi(["function aggregate3Value((address target,bool allowFailure,uint256 value,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])"]);
const UNWRAP = parseAbi(["function withdraw(uint256)"]);
const MC3_BAL = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
const PAIR = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)"]);
const SYM = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const KYBER_HDR = { "x-client-id": "unipad", accept: "application/json" };
const GAS_KEEP = 10n ** 14n; // 0.0001 native kept back per wallet for its own gas when spending "all"
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address; // deployed on Elysium (3,808 bytes, read 2026-11-05)
const AGGREGATE3_VALUE = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const DISPERSE_MAX = 300; // recipients per funding transaction (~34k gas each to a fresh wallet: ~10M, far under the cap)
const WAVE = 16; // payouts from one sender per wave (node per-sender pool limits)

function chainOf(key: string, rpc?: string): Chain {
  const c = getChain(key);
  const id = Number(c.chainId);
  return { id, name: c.label ?? key, nativeCurrency: { name: c.nativeSymbol ?? "ETH", symbol: c.nativeSymbol ?? "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc ?? c.rpcUrl] } }, contracts: { multicall3: { address: MC3 } } } as Chain;
}

/** The bundle fee as one native-coin call: plain transfer to the platform, or Multicall3 with the referrer's share. */
// A fixed gas, not an estimate: a fee whose estimate reverts (a referrer that refuses the coin) must not stop the swap
// sent with it in one batch; it reverts alone on chain, watched in the background (scripts/elysium-bundle-send).
function feeCall(fee: bigint, referrer?: string | null): { to: Address; data: Hex; value: bigint; gas: bigint } {
  const { platform, referral } = referralSplit(fee, !!referrer);
  if (!referrer || referral <= 0n) return { to: BUNDLE_FEE_WALLET, data: "0x", value: fee, gas: 60_000n }; // a 7702 account's receive costs more than 21k
  return {
    to: MC3, value: fee, gas: 120_000n,
    data: encodeFunctionData({ abi: MC3_VALUE, functionName: "aggregate3Value", args: [[
      { target: BUNDLE_FEE_WALLET, allowFailure: false, value: platform, callData: "0x" },
      { target: getAddress(referrer), allowFailure: false, value: referral, callData: "0x" },
    ]] }),
  };
}

/** A chain KyberSwap doesn't route (Elysium) brings its own: `route` builds one wallet's swap tx, `rpc` is a
 *  browser-usable endpoint, and `routerFeeBps` is what the route already charges (taken off the bundle fee, so the
 *  user pays the same total as on a Kyber chain). */
export type RouteTx = { to: Address; data: Hex; value: bigint; gas?: bigint };
/** A STAGED route (a pad's curve / v4 venue taking WHYPE): `pre` lands first (wrap + approve), then `main` is built
 *  against the real post-`pre` state (so its min-out comes from an exact simulation), then `after` (unwrap). A sell
 *  approves `spender` first. */
/** `main(ahead)`: `ahead` = what the bundle's swaps of the same side ahead of this one in the SAME block put in (same
 *  units as this swap's input); a route with a pool model floors this swap at its output AFTER them, so the bundle's
 *  own price impact never reverts its later wallets (2026-11-08: 34 of 42 sells reverted in one block, re-quoted into
 *  the next blocks: "the buys they don't land at once"). Omitted / 0: floored at its output alone. */
export type StagedRoute = { spender: Address; pre?: RouteTx[]; main: (ahead?: bigint) => Promise<RouteTx>; /** `got` (Ink): the wrapped coin its receipt says it paid */ after?: (got?: bigint) => Promise<RouteTx[]>; undo?: () => Promise<RouteTx[]> };
export interface EvmAdapterOpts {
  spec: ChainSpec;
  rpc?: string;
  /** null = no route of its own for this token: ask KyberSwap (the pad chains' route, lib/client/bundle/padRoute.ts). */
  route?: (tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: number) => Promise<RouteTx | StagedRoute | null>;
  routerFeeBps?: number;
  /** Per-token override of routerFeeBps (a pad token pays its curve's fee in-contract, not the router's). */
  routerFeeBpsFor?: (token: Address) => Promise<number>;
  /** The token's live price in the quote coin (per whole token) and its decimals, for the optimistic row/balance shown the
   *  moment a swap is accepted (Elysium: ~12 s before it lands). Null = no estimate (the row still turns "accepted"). */
  priceOf?: (token: Address) => Promise<{ price: number; decimals: number; /** the pool's own fee (a hook's tax) */ feeBps?: number } | null>;
  /** The chain's id and wrapped native, given outright: getChain() falls back to the build's default chain for a key
   *  the build doesn't serve (Elysium until its pad is listed), which signed Elysium trades for Robinhood (4663). */
  chainId?: number;
  weth?: Address;
  /** At most this many wallets trade at once (a relay with per-IP / per-minute limits: Elysium). Unset: all at once. */
  maxParallel?: number;
  /** Posts one signed tx and returns its hash (Elysium: the relay, or straight to the public node when the relay can't
   *  pay HyperEVM gas). Unset: the adapter's own RPC. */
  sendRaw?: (raw: Hex) => Promise<Hex>;
  /** Many signed txs in one go (Elysium: JSON-RPC batches to the relay, lib/elysium/market.ts elysiumSendBatch). Set:
   *  trades and sweeps run as BURSTS - every wallet prepared and signed first, then all sent at once (no waves). */
  sendBatch?: SendBatch;
  /** How long a sent tx is waited for before it reads "may still land" (default: Elysium 5 min - the direct path lands
   *  in ~48 s; other chains 2 min). Tests shorten it. */
  receiptTimeoutMs?: number;
  /** Elysium only: how often a receipt is polled when no landing push came (3 s; the tests, which have no push, 250 ms). */
  receiptPollMs?: number;
}

/** A sell needs about this much gas beyond its approval (the venue swap + unwrap); a wallet that can't pay it is refused
 *  before the approval is sent (an approval that lands and a swap that can't is gas thrown away). */
const SELL_GAS_GUESS = 400_000n;

export function makeEvmAdapter(chainKey: string, opts?: EvmAdapterOpts): BundleAdapter {
  const spec = opts?.spec ?? EVM_SPECS.find((s) => s.chain === chainKey);
  if (!spec) throw new Error(`no bundle spec for ${chainKey}`);
  const slug = KYBER_SLUG[chainKey];
  const rpcUrl = opts?.rpc ?? getChain(chainKey).rpcUrl;
  const chainId = opts?.chainId ?? Number(getChain(chainKey).chainId);
  let client: PublicClient | null = null;
  // Elysium: receipts are asked for every 1 s (viem's default 4 s added up to 4 s after a tx had landed; elyspad-api
  // batches these reads to its node, so 100 wallets polling is ~5 requests a second there).
  // Elysium: JSON-RPC batches of 20 (what ElysPad's /rpc serves per request): a 200-wallet burst's nonce, gas and receipt
  // reads go as ~10 requests instead of 200 (2026-11-09, owner: "it needs to be super instant")
  const pub = () => (client ??= small(createClient({ chain: { ...chainOf(chainKey, rpcUrl), id: chainId }, transport: chainKey === "ink-mainnet" ? inkNodes(rpcUrl) : http(rpcUrl, { retryCount: 2, timeout: 15_000, ...(chainId === ELYSIUM_CHAIN ? { batch: { batchSize: 20, wait: 8 } } : {}) }), batch: { multicall: { batchSize: 4_096, wait: 16 } }, ...(chainId === ELYSIUM_CHAIN ? { pollingInterval: 1_000 } : {}) })) as PublicClient);
  const feeBpsOf = (bps: number, routerBps = opts?.routerFeeBps ?? 0) => Math.max(0, bps - routerBps);
  /** A swap that LANDED with a success receipt: its row on the chart and the tape now (the indexed trade replaces it a
   *  moment later), and the balance change the wallet row shows until the next balance read. Estimated from the live
   *  price with every fee it pays (the bundle fee AND the route's own: router 1%, a pool hook's tax), so the shown
   *  balance is never above what landed. Called ONLY after success: never for a sent, reverted or unlanded swap. */
  const landedEstimate = (t: Address, side: "buy" | "sell", px: { price: number; decimals: number; feeBps?: number } | null, feeBps: number, rBps: number | undefined, who: Address, quoteIn: bigint, tokensIn: bigint, h: Hex): { quote: bigint; tokens: bigint } | undefined => {
    if (!px || !(px.price > 0)) return undefined;
    const feeF = (1 - Math.max(feeBps, rBps ?? opts?.routerFeeBps ?? 0) / 10_000) * (1 - (px.feeBps ?? 0) / 10_000);
    const unit = 10 ** px.decimals, now = Math.floor(Date.now() / 1000);
    if (side === "buy") {
      const quoteF = Number(quoteIn) / 1e18, tokF = (quoteF * feeF) / px.price;
      postOptimisticTrades(t, [{ time: now, side: "buy", priceBase: px.price, baseAmount: quoteF, tokenAmount: tokF, trader: who, txHash: h, venue: "pool" }]);
      return { quote: -quoteIn, tokens: BigInt(Math.floor(tokF * unit)) };
    }
    const tokF = Number(tokensIn) / unit, quoteF = tokF * px.price * feeF;
    postOptimisticTrades(t, [{ time: now, side: "sell", priceBase: px.price, baseAmount: quoteF, tokenAmount: tokF, trader: who, txHash: h, venue: "pool" }]);
    return { quote: BigInt(Math.floor(quoteF * 1e18)), tokens: -tokensIn };
  };

  async function kyber(tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: number): Promise<RouteTx | StagedRoute> {
    if (opts?.route) { const own = await opts.route(tokenIn, tokenOut, amountIn, who, slipBps); if (own) return own; if (!slug) throw new Error("no route for this token on this chain"); }
    const base = `https://aggregator-api.kyberswap.com/${slug}/api/v1`;
    const q = await fetch(`${base}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&gasInclude=true`, { headers: KYBER_HDR, signal: AbortSignal.timeout(10_000) }).then((r) => r.json());
    const summary = q?.data?.routeSummary;
    if (!summary) throw new Error(`no route${q?.message ? `: ${String(q.message).slice(0, 50)}` : ""}`);
    const b = await fetch(`${base}/route/build`, { method: "POST", headers: { ...KYBER_HDR, "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ routeSummary: summary, sender: who, recipient: who, slippageTolerance: slipBps, deadline: Math.floor(Date.now() / 1000) + 600 }) }).then((r) => r.json());
    const d = b?.data;
    if (!d?.data || !d?.routerAddress) throw new Error(`route build failed${b?.message ? `: ${String(b.message).slice(0, 50)}` : ""}`);
    return { to: getAddress(d.routerAddress), data: d.data as Hex, value: BigInt(d.transactionValue ?? 0), gas: (BigInt(d.gas ?? summary.gas ?? 600_000) * 14n) / 10n + 60_000n };
  }

  const ELY = chainId === ELYSIUM_CHAIN;
  // INK Launcher: its receipts are read by the block, its fees once for all wallets (lib/inkpad/bundleChain.ts), and ETH a wallet
  // holds wrapped (a trade that was cut short) counts as its ETH and is ETH again before anything else is done with it
  const INK = chainKey === "ink-mainnet";
  const inkWeth = () => getAddress(opts?.weth ?? getChain(chainKey).contracts.weth);
  const inkFees = sharedFor(2_000, () => pub().estimateFeesPerGas());
  const feesNow = () => (INK ? inkFees() : pub().estimateFeesPerGas());
  const turn = INK ? atMost(opts?.maxParallel ?? 36) : <T,>(work: () => Promise<T>) => work();
  const wrapped = (who: Address) => pub().readContract({ address: inkWeth(), abi: erc20Abi, functionName: "balanceOf", args: [who] });
  async function unwrapAll(w: BundleWallet): Promise<void> {
    const has = await wrapped(getAddress(w.address));
    if (has > 0n) await sendAll(w, [{ to: inkWeth(), data: encodeFunctionData({ abi: UNWRAP, functionName: "withdraw", args: [has] }), value: 0n }]);
  }
  const receiptMs = opts?.receiptTimeoutMs ?? (ELY ? 300_000 : 120_000);
  // Elysium's receipts: polled every 3 s, the relay's landing push answers first in production (the tests have no push)
  const pollMs = opts?.receiptPollMs ?? 3_000;
  /** Every receipt this page still waits on, per wallet: a sweep (it moves ALL the wallet's HYPE) waits for them first,
   *  else it reads a balance an in-flight fee is about to spend and its transfer is dropped as overdrawn. */
  const inflight = new Map<string, Set<Promise<unknown>>>();
  const track = <T,>(addr: string, p: Promise<T>): Promise<T> => {
    const k = addr.toLowerCase();
    const set = inflight.get(k) ?? new Set<Promise<unknown>>();
    inflight.set(k, set);
    const q = p.finally(() => set.delete(q));
    set.add(q);
    return q;
  };
  const settle = async (addr: string) => {
    const set = inflight.get(addr.toLowerCase());
    // until nothing is left: work that started while waiting (a fee sent after its trade landed) is waited for too
    const until = Date.now() + receiptMs;
    while (set?.size && Date.now() < until) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...set]), new Promise((ok) => { timer = setTimeout(ok, until - Date.now()); })]);
      clearTimeout(timer);
    }
  };

  /** Sign and send one wallet's transactions in nonce order (lib/elysium/bundleClaims.ts signAndSend: capacity
   *  refusals resent as the same bytes, nonce gaps waited out, the wallet's next nonce kept across paths, one batch per
   *  key at a time, a wallet that can't pay all of it refused before anything is signed). Waits for the receipts of
   *  txs[0 .. bgFrom) and returns the last of those; txs from `bgFrom` on (a bundle fee) are watched in the background,
   *  so a fee that fails never turns a landed swap into a "failed" wallet that a retry would buy twice.
   *  `onSent`: called with that hash the moment it is accepted (before its receipt), so the row shows it at once. */
  // (tracked from its first read, so a sweep pressed while a fee is still being numbered waits for it too)
  type OnSent = (hash: Hex, late?: boolean) => void;
  const sendAll = (w: BundleWallet, txs: { to: Address; data: Hex; value: bigint; gas?: bigint }[], onSent?: OnSent, bgFrom = txs.length, has?: { count?: number; eth?: bigint }) => track(w.address, sendAllNow(w, txs, onSent, bgFrom, has));
  async function sendAllNow(w: BundleWallet, txs: { to: Address; data: Hex; value: bigint; gas?: bigint }[], onSent: OnSent | undefined, bgFrom: number, has?: { count?: number; eth?: bigint }): Promise<{ hash: Hex; block?: number; receipt?: TransactionReceipt }> {
    const p = pub();
    if (ELY) watchLandings(); // open the landing stream before sending
    const acct = privateKeyToAccount(w.secret as Hex);
    const { hashes, nonces } = await signAndSend(p, { account: acct, chainId, txs, send: opts?.sendRaw ?? ((raw) => p.sendRawTransaction({ serializedTransaction: raw })), symbol: spec!.limits.gasSymbol, ...(INK ? { fees: await inkFees(), known: (h: Hex) => inkHas(h, rpcUrl), has } : {}) });
    const fg = hashes.slice(0, Math.max(1, bgFrom)), bg = hashes.slice(fg.length);
    const last = fg[fg.length - 1];
    onSent?.(last);
    // Elysium: the relay's push (~0.5 s after inclusion) races the 1 s receipt poll; the receipt itself is then read once
    const wait = (hash: Hex) => track(w.address, INK ? inkLanding(hash, rpcUrl, { from: acct.address, nonce: nonces[hashes.indexOf(hash)], onLate: () => { if (fg.includes(hash)) onSent?.(hash, true); } })
      : waitReceipt(p, hash, { timeoutMs: receiptMs, ...(ELY ? { pollMs, pushed: landed(hash) } : {}) }));
    for (const h of bg) background(wait(h).then((rc) => { if (rc.status !== "success") throw new Error(`${h} reverted`); }), "bundle fee");
    const rcs = await Promise.all(fg.map(wait));
    const bad = rcs.findIndex((r) => r.status !== "success");
    if (bad >= 0) throw Object.assign(new Error(`${bad === rcs.length - 1 ? "last" : `#${bad + 1}`} transaction reverted`), { reverted: true });
    return { hash: last, block: Number(rcs.at(-1)!.blockNumber), receipt: rcs.at(-1) };
  }

  /** A staged route's main tx, re-quoted and re-sent up to 3 times (staggered): the wallets of one wave trade the same
   *  curve at once, so a quote can go stale before its tx lands. Only a quote that failed (its simulation, or the swap
   *  REVERTED on chain) is tried again: a swap that was sent and not yet seen included may still land, and sending
   *  another would buy twice (fork-reproduced: 3 swaps landed for one buy when inclusion outlasted the wait). */
  async function staged(w: BundleWallet, r: StagedRoute, onSent?: OnSent): Promise<{ hash: Hex; block?: number; receipt?: TransactionReceipt }> {
    let last: unknown;
    for (let a = 0; a < 3; a++) {
      if (a) await new Promise((ok) => setTimeout(ok, 300 * a + Math.floor(Math.random() * 400)));
      let tx: RouteTx;
      try { tx = await r.main(); } catch (e) { last = e; continue; }
      try { return await sendAll(w, [tx], onSent); }
      catch (e) {
        last = e;
        const x = e as SendStageError & { reverted?: boolean };
        if (!(x.reverted || (x.stage === "estimate" && !x.sent))) throw e;
      }
    }
    throw last;
  }

  const err = (e: unknown) => explainTradeError(e).slice(0, 200); // whole sentences (90 cut the plain-words reasons mid-word)
  /** Work that follows a landed leg without holding it up (its fee, its standing approval). Logged if it fails. */
  const background = (p: Promise<unknown>, what: string) => { void p.catch((e) => console.warn(`[bundle] ${what} failed:`, explainTradeError(e))); };
  /** A STANDING sell approval, made right after a buy while the wallet is idle, so a later sell is one transaction
   *  instead of approve-then-sell. Only on chains with their own route (Elysium): the spender comes from the sell route. */
  async function primeSell(w: BundleWallet, t: Address): Promise<void> {
    if (!opts?.route) return;
    const who = getAddress(w.address);
    const r = await kyber(t, NATIVE, 1n, who, 500);
    const spender = "main" in r ? r.spender : r.to;
    const allow = await pub().readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [who, spender] });
    if (allow >= maxUint256 / 2n) return;
    await sendAll(w, [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }), value: 0n, gas: 80_000n }]);
  }

  // ── BURST MODE (opts.sendBatch; owner 2026-11-08: "the bundler needs to be instant, rather than doing transactions in
  // batches"). Each step of a trade is ONE burst for the whole bundle: every wallet's route and reads at once, every tx
  // signed up front with known nonces, all sent together (lib/elysium/bundleClaims.ts burstSend → one relay post), the
  // receipts waited for together, and only the wallets that failed in a retryable way go again. No wave limit.
  type Leg = { l: { wallet: BundleWallet; amount: bigint }; i: number; who: Address; amount: bigint; clamped: boolean };
  type Landed = { hash: Hex; block?: number; /** gas its awaited receipts burned (gasUsed × effective price), wei */ gas: bigint };
  const nap = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  // Elysium: the relay pushes each landing (~0.5 s after inclusion); the receipt poll is only the fallback when the push
  // is missed, every 3 s (it was every 1 s per wallet: a 200-wallet bundle was 200 reads a second at the relay)
  const receiptOf = (who: string, h: Hex) => track(who, waitReceipt(pub(), h, { timeoutMs: receiptMs, ...(ELY ? { pollMs, pushed: landed(h) } : {}) }));
  const gasOf = (rc: { gasUsed?: bigint; effectiveGasPrice?: bigint }) => (rc.gasUsed ?? 0n) * (rc.effectiveGasPrice ?? 0n);
  /** Native balances of many wallets in ONE multicall read (Multicall3.getEthBalance, batched by the client). */
  const nativeOf = (who: Address) => pub().readContract({ address: MULTICALL3, abi: MC3_BAL, functionName: "getEthBalance", args: [who] }).catch(() => pub().getBalance({ address: who }));
  /** One burst: item i's txs from item i's wallet. Tracked per wallet from the start (a sweep waits for it). */
  // `fees`: sign at these fees (a sweep that sized its transfer on them must not be re-priced: it would read as overdrawn)
  function burst(items: readonly { w: BundleWallet; txs: SendTx[] }[], onAccepted?: (i: number, hashes: Hex[]) => void, gasPad?: bigint, fees?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }): Promise<BurstResult[]> {
    const p = pub();
    if (ELY) watchLandings(); // the landing stream open before anything is sent
    const job = burstSend(p, { chainId, items: items.map((x) => ({ account: privateKeyToAccount(x.w.secret as Hex), txs: x.txs })), sendBatch: opts!.sendBatch!, send: opts?.sendRaw ?? ((raw) => p.sendRawTransaction({ serializedTransaction: raw })), symbol: spec!.limits.gasSymbol, onAccepted, gasPad, ...(fees?.maxFeePerGas ? { fees } : {}), ...(ELY ? { balanceOf: nativeOf } : {}) });
    for (const x of items) void track(x.w.address, job.catch(() => {}));
    return job;
  }
  /** A burst, then every item's receipts together: per item its last receipt, or why it failed (reverted / not landed /
   *  refused - the same errors sendAll throws, so retry rules read them the same way). */
  // `primary`: only that tx of each item decides it (its hash is returned; the others are watched in the background, so a
  // trailing approval that fails never makes a landed swap "failed", and never triggers a re-quote of the swap)
  async function burstLand(items: readonly { w: BundleWallet; txs: SendTx[] }[], onAccepted?: (i: number, hashes: Hex[]) => void, primary?: number, gasPad?: bigint, fees?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }): Promise<(Landed | { error: unknown })[]> {
    if (!items.length) return [];
    const res = await burst(items, onAccepted, gasPad, fees);
    const out = await Promise.all(res.map(async (r, i): Promise<Landed | { error: unknown }> => {
      if (!r.ok) {
        // the primary tx got in and only a trailing one was refused: wait for the primary as if all went
        const e = r.error as SendStageError;
        if (primary == null || !(e.sent != null && e.sent > primary)) return { error: r.error };
      }
      const hashes = r.hashes;
      if (primary != null) {
        if (hashes.length <= primary) return { error: r.ok ? new Error("no hash for the swap") : r.error };
        for (const [k, h] of hashes.entries()) if (k !== primary) background(receiptOf(items[i].w.address, h).then((rc) => { if (rc.status !== "success") throw new Error(`${h} reverted`); }), "standing approval");
        try {
          const rc = await receiptOf(items[i].w.address, hashes[primary]);
          if (rc.status !== "success") throw Object.assign(new Error("the swap reverted"), { reverted: true });
          return { hash: hashes[primary], block: Number(rc.blockNumber), gas: gasOf(rc) };
        } catch (e) { return { error: e }; }
      }
      try {
        const rcs = await Promise.all(hashes.map((h) => receiptOf(items[i].w.address, h)));
        const bad = rcs.findIndex((x) => x.status !== "success");
        if (bad >= 0) throw Object.assign(new Error(`${bad === rcs.length - 1 ? "last" : `#${bad + 1}`} transaction reverted`), { reverted: true });
        return { hash: hashes[hashes.length - 1], block: Number(rcs[rcs.length - 1].blockNumber), gas: rcs.reduce((s2, x) => s2 + gasOf(x), 0n) };
      } catch (e) { return { error: e }; }
    }));
    // DROPPED by Elysium (numbered after a nonce that never ran): this page forgets what it numbered for that wallet, so
    // its resend takes the nonce that never ran instead of stranding again behind it (2026-11-08)
    out.forEach((r, i) => { if ("error" in r && (r.error as { dropped?: boolean } | null)?.dropped) forgetNonce(chainId, items[i].w.address); });
    return out;
  }
  /** The standing sell approval a bought wallet gets (primeSell's tx), or null when it already has one. */
  async function sellApproval(who: Address, t: Address): Promise<SendTx | null> {
    if (!opts?.route) return null;
    const r = await kyber(t, NATIVE, 1n, who, 500);
    const spender = "main" in r ? r.spender : r.to;
    const allow = await pub().readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [who, spender] });
    return allow >= maxUint256 / 2n ? null : { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }), value: 0n, gas: 80_000n };
  }
  const asStaged = (r: RouteTx | StagedRoute): StagedRoute => ("main" in r ? r : { spender: r.to, main: async () => r });
  /** Reads and quotes, at most PREP_PARALLEL wallets at a time (the sends stay ONE burst of everything signed). Fork,
   *  2026-11-08, 100 wallets: all at once prepared a sell in 0.5 s, 25 at a time in 5-6.5 s (each wallet reads in series),
   *  and a cold-state buy was no faster capped (115 vs 148 s, the fork's own read speed); so a bundle of up to 100 prepares
   *  at once and a larger one stays bounded. Results in input order. */
  const PREP_PARALLEL = 100;
  /** Gas added to each burst swap's own estimate (×1.3): see tradeBurst's swap burst. */
  const SWAP_GAS_PAD = 200_000n;
  async function mapPool<T, R>(items: readonly T[], fn: (x: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PREP_PARALLEL, items.length) }, async () => { while (next < items.length) { const k = next++; out[k] = await fn(items[k]); } }));
    return out;
  }
  type Prepped = { x: Leg; r: StagedRoute; fee: bigint; needApprove?: boolean; before?: bigint; ap?: SendTx | null; apSent?: boolean; swapIn: bigint };
  /** ONE gas limit for a burst's swaps (2026-11-09): the largest swap's own estimate ×1.3 + SWAP_GAS_PAD, given to every
   *  swap to the same venue. It was an estimate per wallet (200 reads before anything was signed); the swaps of one bundle
   *  through one pool use the same gas within a few thousand (632,182-632,376 in the 23:54 run's limits), and Elysium
   *  charges gas USED, so the headroom costs nothing. Null when no estimate answers (each swap is then estimated alone). */
  // 2026-11-09: one sample was not enough. On Volta $UNIPAD most sells estimated ~358k but some ~814k (the pool hook's
  // own fee swap runs inside whichever trade crosses its threshold), so the largest swap's estimate could undercut a
  // smaller one. Now the largest, a middle and the smallest are estimated at once and the highest wins, plus headroom.
  async function oneGas(go: readonly { b: Prepped; tx: SendTx }[]): Promise<bigint | null> {
    const by = [...go].sort((a, b) => (a.b.swapIn > b.b.swapIn ? -1 : a.b.swapIn < b.b.swapIn ? 1 : 0));
    const pick = [...new Set([by[0], by[Math.floor(by.length / 2)], by[by.length - 1]].filter(Boolean))];
    const ests = await Promise.all(pick.map((z) => pub().estimateGas({ account: z.b.x.who, to: z.tx.to, data: z.tx.data, value: z.tx.value }).catch(() => null)));
    const got = ests.filter((x): x is bigint => x != null);
    if (!got.length) return null;
    const top = got.reduce((m, x) => (x > m ? x : m), 0n);
    // ...and never under the heaviest hook path seen on Elysium (~815k), since a sample may miss it
    const floor = 900_000n;
    const g = (top * 13n) / 10n + SWAP_GAS_PAD;
    return g > floor ? g : floor;
  }
  const withGas = (go: { b: Prepped; tx: SendTx }[], gas: bigint | null, to?: Address) => { if (gas) for (const z of go) if (!z.tx.gas && (!to || z.tx.to === to)) z.tx = { ...z.tx, gas }; };

  /** Everything a burst trade reads and quotes before anything is signed: routes, balances, approvals, the swaps' calldata
   *  (when nothing has to land first) and their gas. Hovering the trade button runs it (prepare), so the click goes
   *  straight to signing and sending (owner 2026-11-09: "it needs to be super instant"). */
  type Prep = { legs: Leg[]; rBps?: number; px: { price: number; decimals: number; feeBps?: number } | null; prepped: Prepped[]; failed: Map<number, unknown>;
    /** swaps quoted ahead (only when no wallet needs an approval / wrap first), in prepped order */ built?: { b: Prepped; tx: SendTx }[]; error?: unknown };
  async function prepTrade(p: Parameters<BundleAdapter["trade"]>[0]): Promise<Prep> {
    const t = getAddress(p.token), slip = p.slipBps ?? 500, side = p.side;
    const legs: Leg[] = p.legs.flatMap((l, i) => (l.amount > 0n ? [{ l, i, who: getAddress(l.wallet.address), amount: l.amount, clamped: false }] : []));
    const out: Prep = { legs, px: null, prepped: [], failed: new Map() };
    if (!legs.length) return out;
    try {
      [out.rBps, out.px] = await Promise.all([opts?.routerFeeBpsFor ? opts.routerFeeBpsFor(t) : Promise.resolve(undefined), opts?.priceOf ? opts.priceOf(t).catch(() => null) : Promise.resolve(null)]);
    } catch (e) { out.error = e; return out; }
    // 1. every wallet's route and reads (PREP_PARALLEL at a time)
    await mapPool(legs, async (x) => {
      try {
        if (side === "buy") {
          const fee = (x.amount * BigInt(feeBpsOf(p.feeBps, out.rBps))) / 10_000n;
          // its standing sell approval goes out WITH the swap (same burst, next nonce): a sell pressed right after the buy
          // needs no approval round first (that was a whole extra post, ~12 s, fork 2026-11-08)
          const [r, ap] = await Promise.all([kyber(NATIVE, t, x.amount - fee, x.who, slip), sellApproval(x.who, t).catch(() => null)]);
          out.prepped.push({ x, fee, r: asStaged(r), ap, swapIn: x.amount - fee });
        } else {
          // what it holds first: an amount past the balance reverted inside the swap; sell what it holds instead
          const held = await pub().readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [x.who] });
          if (held === 0n) throw new Error("This wallet holds none of this token now. Refresh balances.");
          if (held < x.amount) { x.amount = held; x.clamped = true; }
          const r = asStaged(await kyber(t, NATIVE, x.amount, x.who, slip));
          const allow = await pub().readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [x.who, r.spender] });
          const needApprove = allow < x.amount;
          if (needApprove) {
            const [nat, fees] = await Promise.all([nativeOf(x.who), pub().estimateFeesPerGas()]);
            const need = (80_000n + SELL_GAS_GUESS) * (fees.maxFeePerGas ?? 0n);
            if (nat < need) throw new Error(`This wallet has too little ${spec!.limits.gasSymbol} for the sell's gas (about ${Number(need) / 1e18 < 0.0001 ? "0.0001" : (Number(need) / 1e18).toPrecision(2)} needed). Top up gas, then sell.`);
          }
          out.prepped.push({ x, r, fee: 0n, needApprove, swapIn: x.amount });
        }
      } catch (e) { out.failed.set(x.i, e); }
    });
    out.prepped.sort((a, b) => a.x.i - b.x.i);
    // 2. nothing has to land first (no approval, no wrap): quote every swap now, at its place in the block, with one gas
    if (out.prepped.length && out.prepped.every((b) => !b.needApprove && !b.r.pre?.length)) {
      let sum = 0n;
      const aheadOf = new Map<Prepped, bigint>();
      for (const b of out.prepped) { aheadOf.set(b, sum); sum += b.swapIn; }
      const built = await mapPool(out.prepped, async (b) => { try { return { b, tx: await b.r.main(aheadOf.get(b)) as SendTx }; } catch { return null; } });
      const go = built.filter((z): z is { b: Prepped; tx: SendTx } => !!z);
      if (go.length === out.prepped.length) { withGas(go, await oneGas(go), go[0]?.tx.to); out.built = go; }
    }
    return out;
  }
  /** The prepared trade for the next click (one at a time), by everything that decides it. Used once, and only while fresh. */
  const PREP_FRESH_MS = 6_000;
  let prepared: { key: string; at: number; done: boolean; p: Promise<Prep> } | null = null;
  // (the wallets that trade: the desk hovers with every target, the click sends only the ones with an amount)
  const prepKey = (p: Parameters<BundleAdapter["trade"]>[0]) => `${p.token.toLowerCase()}|${p.side}|${p.slipBps ?? 500}|${p.feeBps}|${p.legs.filter((l) => l.amount > 0n).map((l) => `${l.wallet.address.toLowerCase()}:${l.amount}`).join(",")}`;
  /** Resolves when the trade is prepared (never rejects; callers may ignore it - hovering does): the tests wait on it
   *  instead of a fixed sleep that a loaded machine overran. */
  function prepare(p: Parameters<BundleAdapter["trade"]>[0]): Promise<void> {
    if (!opts?.sendBatch) return Promise.resolve();
    const key = prepKey(p);
    // the same trade already prepared (or being prepared) and still fresh: nothing to do
    if (prepared && prepared.key === key && (!prepared.done || Date.now() - prepared.at < PREP_FRESH_MS - 2_000)) return prepared.p.then(() => {}, () => {});
    const job = { key, at: Date.now(), done: false, p: prepTrade(p) };
    const settled = job.p.then(() => { job.at = Date.now(); job.done = true; }, () => { if (prepared === job) prepared = null; });
    prepared = job;
    if (ELY) watchLandings();
    return settled;
  }
  function takePrepared(p: Parameters<BundleAdapter["trade"]>[0]): Promise<Prep> | null {
    const hit = prepared;
    prepared = null;
    if (!hit || hit.key !== prepKey(p)) return null;
    return !hit.done || Date.now() - hit.at < PREP_FRESH_MS ? hit.p : null;
  }

  async function tradeBurst(p: Parameters<BundleAdapter["trade"]>[0]): Promise<LegResult[]> {
    const T0 = Date.now(), dbg = (m: string) => { if ((globalThis as { __BURST_DEBUG?: boolean }).__BURST_DEBUG) console.log(`[burst ${p.side}] +${Date.now() - T0} ms ${m}`); };
    const t = getAddress(p.token);
    const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: l.amount > 0n ? "queued" : "skipped", note: l.amount > 0n ? undefined : "nothing" }));
    const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
    const fail = (x: Leg, e: unknown) => { states[x.i] = { address: x.who, phase: "failed", note: err(e) }; };
    const failed = (x: Leg) => states[x.i].phase === "failed";
    for (const [i, l] of p.legs.entries()) if (l.amount > 0n) states[i] = { address: getAddress(l.wallet.address), phase: "sent", note: "preparing" };
    emit();
    // what hovering the button already read and quoted (prepare), else read and quote now
    const ahead = takePrepared(p);
    const prep = await (ahead ?? prepTrade(p)).catch((error): Prep => ({ legs: [], px: null, prepped: [], failed: new Map(), error }));
    const { legs, rBps, px, prepped } = prep;
    dbg(`${ahead ? "prepared on hover" : "prepared now"}: ${prepped.length} wallets, ${prep.built ? "swaps quoted" : "quotes after the first burst"}`);
    if (prep.error) { for (const x of legs.length ? legs : []) fail(x, prep.error); if (!legs.length) for (const [i, l] of p.legs.entries()) if (l.amount > 0n) states[i] = { address: l.wallet.address, phase: "failed", note: err(prep.error) }; emit(); return states; }
    if (!legs.length) return states;
    for (const x of legs) { const e = prep.failed.get(x.i); if (e) fail(x, e); }
    // Accepted = SENT, nothing more: no tape row, no balance change (owner 2026-11-08: "it shows me on bundle chart and
    // trades history that buys or sells are executed but in reality no"). A swap that then reverted, or never landed,
    // used to stay on the chart / tape / wallet row as if done. The trade and the expected balance change are shown when
    // its receipt says SUCCESS (`landedRow`), the indexed trade replacing the estimate a moment later.
    const accepted = (x: Leg, h: Hex) => {
      states[x.i] = { address: x.who, phase: "sent", hash: h, note: "sent · landing" };
      emit();
    };
    const landedRow = (x: Leg, h: Hex) => landedEstimate(t, p.side, px, p.feeBps, rBps, x.who, x.l.amount, x.amount, h);
    const side = p.side;
    /** gas each wallet burned in this trade after its `before` balance was read (the swap, an unwrap): a sell's proceeds */
    const gasAfter = new Map<Prepped, bigint>();
    const gasAll = new Map<Prepped, bigint>();
    const addGas = (b: Prepped, g: bigint, after: boolean) => { gasAll.set(b, (gasAll.get(b) ?? 0n) + g); if (after) gasAfter.set(b, (gasAfter.get(b) ?? 0n) + g); };
    emit();

    // 2. what must land before the swaps can be quoted, one burst for all: a sell's approval, a pad buy's wrap + approve
    const approveTx = (b: Prepped): SendTx => ({ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [b.r.spender, maxUint256] }), value: 0n, gas: 80_000n });
    const first = prepped.filter((b) => !failed(b.x) && (b.needApprove || b.r.pre?.length)).map((b) => ({ b, txs: [...(b.needApprove ? [approveTx(b)] : []), ...(b.r.pre ?? [])] }));
    if (first.length) {
      for (const f of first) states[f.b.x.i] = { address: f.b.x.who, phase: "sent", note: side === "buy" ? (INK ? "getting ready" : "wrapping") : "approving" };
      emit();
      const res = await burstLand(first.map((f) => ({ w: f.b.x.l.wallet, txs: f.txs })));
      res.forEach((r, k) => { if ("error" in r) fail(first[k].b.x, r.error); else addGas(first[k].b, r.gas, false); });
      dbg("approvals/pre landed");
      emit();
    }
    let live = prepped.filter((b) => !failed(b.x));
    // a sell's fee is on what it actually got: its balance before the swap (one multicall read for all)
    if (side === "sell") await mapPool(live, async (b) => { b.before = await nativeOf(b.x.who).catch(() => undefined); });

    // 3. the swaps: each quoted by its own wallet's simulation, all sent in ONE burst. Only a swap whose quote failed or
    // that REVERTED is re-quoted and sent again (up to 3 rounds): one sent and not yet seen may still land.
    const done = new Map<Prepped, Landed>();
    const lastErr = new Map<Prepped, unknown>();
    let todo = live;
    for (let round = 0; round < 3 && todo.length; round++) {
      if (round) await nap(300 * round + Math.floor(Math.random() * 400));
      let go: { b: Prepped; tx: SendTx }[];
      let again: Prepped[] = [];
      const quotedAhead = round === 0 && !first.length && prep.built && prep.built.every((z) => todo.includes(z.b)) && prep.built.length === todo.length;
      if (quotedAhead) go = prep.built!;
      else {
        // they execute in THIS order in one block (the burst keeps it, lib/elysium/bundleClaims.ts + the relay's plan): each
        // swap is floored at its output after the ones ahead of it, so the bundle's own price impact reverts none of them
        const aheadOf = new Map<Prepped, bigint>();
        { let sum = 0n; for (const b of todo) { aheadOf.set(b, sum); sum += b.swapIn; } }
        const built = await mapPool(todo, async (b) => { try { return { b, tx: await b.r.main(aheadOf.get(b)) as SendTx }; } catch (e) { lastErr.set(b, e); return { b, tx: null }; } });
        go = built.filter((z): z is { b: Prepped; tx: SendTx } => !!z.tx);
        again = built.filter((z) => !z.tx).map((z) => z.b);
        // gas: each swap's estimate is for it ALONE; behind the bundle's other swaps it crosses more ticks and can trip the
        // hook's extra work (owner's 18:48 run, UNIPAD v4: estimates ~260-300k, used up to 385k in the block, 39 of 200 ran
        // out of gas). SWAP_GAS_PAD on top: Elysium charges gas USED (0.1 gwei), so the headroom costs nothing
        if (go.length) withGas(go, await oneGas(go), go[0].tx.to);
      }
      dbg(`round ${round}: ${go.length} swaps quoted${quotedAhead ? " (in the prep, before signing)" : ""}`);
      const res = await burstLand(go.map((z) => ({ w: z.b.x.l.wallet, txs: z.b.ap ? [z.tx, z.b.ap] : [z.tx] })), (k, hs) => accepted(go[k].b.x, hs[0]), 0, SWAP_GAS_PAD);
      for (const z of go) if (z.b.ap) { z.b.ap = null; z.b.apSent = true; } // sent once is enough (a re-quoted swap goes alone)
      res.forEach((r, k) => {
        const b = go[k].b;
        if (!("error" in r)) { done.set(b, r); addGas(b, r.gas, true); return; }
        lastErr.set(b, r.error);
        const x = r.error as SendStageError & { reverted?: boolean; dropped?: boolean };
        // dropped = never ran, nothing happened: re-quoted and sent again like a revert
        if (x.reverted || x.dropped || (x.stage === "estimate" && !x.sent)) again.push(b);
      });
      dbg(`round ${round}: ${res.filter((r) => !("error" in r)).length} landed, ${again.length} to re-quote`);
      todo = again;
    }
    for (const b of live) if (!done.has(b)) fail(b.x, lastErr.get(b) ?? new Error("the swap did not go through"));
    emit();

    // 4. a pad buy that wrapped and then failed gives the WHYPE back; a pad sell unwraps what it got (one burst each)
    const unwind = async (list: Prepped[], pick: (r: StagedRoute) => (() => Promise<RouteTx[]>) | undefined) => {
      const items = (await Promise.all(list.map(async (b) => { const f = pick(b.r); const txs = f ? await f().catch(() => []) : []; return txs.length ? { w: b.x.l.wallet, txs: txs as SendTx[], b } : null; }))).filter((z): z is { w: BundleWallet; txs: SendTx[]; b: Prepped } => !!z);
      return { items, res: await burstLand(items) };
    };
    if (side === "buy") { const bad = prepped.filter((b) => failed(b.x) && b.r.pre?.length && b.r.undo); if (bad.length) await unwind(bad, (r) => r.undo); }
    live = live.filter((b) => done.has(b));
    if (side === "sell") {
      const { items, res } = await unwind(live, (r) => r.after);
      res.forEach((r, k) => { if ("error" in r) console.warn("[bundle] unwrap failed:", explainTradeError(r.error), items[k].b.x.who); else addGas(items[k].b, r.gas, true); });
    }

    // what each landed trade cost or paid (the run summary): a buy's spend and fees are known; a sell's proceeds are its
    // balance change (one multicall read for all) plus the gas it burned meanwhile
    const rb = BigInt(rBps ?? 0), tailBps = BigInt(feeBpsOf(p.feeBps, rBps));
    const proceeds = new Map<Prepped, bigint>();
    if (side === "sell") await mapPool(live, async (b) => {
      const after = await nativeOf(b.x.who).catch(() => undefined);
      if (after != null && b.before != null) { const got = after - b.before + (gasAfter.get(b) ?? 0n); proceeds.set(b, got > 0n ? got : 0n); }
    });
    const costOf = (b: Prepped): LegCost | undefined => {
      const gas = gasAll.get(b) ?? 0n;
      if (side === "buy") return { quote: b.x.amount, fee: b.fee + (b.swapIn * rb) / 10_000n, gas };
      const got = proceeds.get(b);
      if (got == null) return undefined;
      const routerPart = rb > 0n && rb < 10_000n ? (got * rb) / (10_000n - rb) : 0n;
      return { quote: got + routerPart, fee: routerPart + (got * tailBps) / 10_000n, gas };
    };

    // 5. fees (and a bought wallet's standing sell approval if it has none yet) for every landed wallet, one burst, in the
    // background: the trade is done when its swap lands; a fee that fails never makes a landed swap read "failed". A fee
    // the relay refused or Elysium dropped (never ran) goes again once (2026-11-08 22:36: a bundle's 200 fees never landed).
    const tail = (async () => {
      const items = (await mapPool(live, async (b) => {
        let fee = b.fee;
        if (side === "sell") { const got = proceeds.get(b) ?? 0n; fee = got > 0n ? (got * tailBps) / 10_000n : 0n; }
        const txs: SendTx[] = fee > 0n ? [feeCall(fee, p.referrer)] : [];
        if (side === "buy" && !b.apSent) { const ap = await sellApproval(b.x.who, t).catch(() => null); if (ap) txs.push(ap); }
        return txs.length ? { w: b.x.l.wallet, txs } : null;
      })).filter((z): z is { w: BundleWallet; txs: SendTx[] } => !!z);
      let res = await burstLand(items);
      const redo = items.filter((_, k) => { const r = res[k]; if (!("error" in r)) return false; const e = r.error as SendStageError & { dropped?: boolean }; return !!e?.dropped || (e?.stage != null && !e.sent); });
      if (redo.length) { await nap(1_500); res = await burstLand(redo); }
      res.forEach((r) => { if ("error" in r) throw r.error; });
    })();
    for (const b of live) void track(b.x.who, tail.catch(() => {}));
    background(tail, "bundle fee");

    // landed with a SUCCESS receipt: only now on the chart and the tape, with its expected balance change
    for (const b of live) {
      const r = done.get(b)!; const delta = landedRow(b.x, r.hash); const cost = costOf(b);
      states[b.x.i] = { address: b.x.who, phase: "done", hash: r.hash, block: r.block, ...(delta ? { delta } : {}), ...(cost ? { cost } : {}), ...(b.x.clamped ? { note: "sold all it held" } : {}) };
    }
    dbg("done");
    emit();
    return states;
  }

  async function sweepBurst(p: Parameters<BundleAdapter["sweep"]>[0]): Promise<LegResult[]> {
    const to = getAddress(p.to);
    // the bundle's token plus any others asked for (Collect everything: every bundle's token and WHYPE), each once
    const toks = [...new Map([p.token, ...(p.tokens ?? [])].filter(Boolean).map((x) => [x.toLowerCase(), getAddress(x)] as const)).values()];
    const states: LegResult[] = p.wallets.map((w) => ({ address: w.address, phase: "queued" }));
    const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
    // ONE fee level for the whole sweep: each wallet's HYPE transfer is sized on it and the burst signs at it (re-priced
    // higher, an exact transfer would read as overdrawn and be refused)
    const fees = (await pub().estimateFeesPerGas().catch(() => null)) ?? (await pub().estimateFeesPerGas());
    const maxFee = fees.maxFeePerGas ?? 0n;
    // every wallet's reads at once (each after what this page still has in flight from it: the sweep moves ALL its HYPE)
    const items = (await mapPool(p.wallets.map((w, i) => ({ w, i })), async ({ w, i }) => {
      try {
        const who = getAddress(w.address);
        await settle(who);
        const [bals, nat] = await Promise.all([Promise.all(toks.map((t) => pub().readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }))), pub().getBalance({ address: who })]);
        const txs: SendTx[] = [], tokens: Record<string, bigint> = {};
        let refused = 0;
        for (const [k, t] of toks.entries()) {
          if (bals[k] <= 0n) continue;
          const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, bals[k]] });
          let gas = 120_000n;
          if (p.exact) {
            // its own gas, padded 20% (a transfer's cost barely moves); a token that refuses the transfer stays, the rest goes
            const est = await pub().estimateGas({ account: who, to: t, data }).catch(() => null);
            if (est == null) { refused++; continue; }
            gas = (est * 12n) / 10n;
          }
          txs.push({ to: t, data, value: 0n, gas });
          tokens[t.toLowerCase()] = bals[k];
        }
        // the HYPE transfer goes last: everything above the gas of this wallet's own transfers (exact), else above a
        // small reserve kept for its next gas
        const natGas = p.exact ? ((await pub().estimateGas({ account: who, to, value: 1n }).catch(() => 25_000n)) * 12n) / 10n : 30_000n;
        const reserve = (txs.reduce((s2, x) => s2 + (x.gas ?? 0n), 0n) + natGas) * maxFee + (p.exact ? 0n : GAS_KEEP);
        const native = nat > reserve ? nat - reserve : 0n;
        if (native > 0n) txs.push({ to, data: "0x", value: native, gas: natGas });
        const note = refused ? `${refused} token${refused === 1 ? "" : "s"} kept: the transfer would revert` : undefined;
        if (!txs.length) { states[i] = { address: who, phase: "skipped", note: note ?? "empty" }; return null; }
        states[i] = { address: who, phase: "sent" };
        return { i, w, txs, moved: { native, tokens }, note };
      } catch (e) { states[i] = { address: w.address, phase: "failed", note: err(e) }; return null; }
    })).filter((z): z is { i: number; w: BundleWallet; txs: SendTx[]; moved: { native: bigint; tokens: Record<string, bigint> }; note: string | undefined } => !!z);
    emit();
    // then ONE burst for every wallet, signed at the fee level the transfers were sized on
    const res = await burstLand(items.map((z) => ({ w: z.w, txs: z.txs })), undefined, undefined, undefined, fees);
    res.forEach((r, k) => {
      const z = items[k];
      states[z.i] = "error" in r ? { address: z.w.address, phase: "failed", note: err(r.error) } : { address: z.w.address, phase: "done", hash: r.hash, block: r.block, moved: z.moved, ...(z.note ? { note: z.note } : {}) };
    });
    emit();
    return states;
  }

  return {
    ...spec,
    async deriveWallets(seed, token, from, to) {
      return (await deriveLaunchWalletsAsync(seed, getAddress(token), from, to)).map((d) => ({ address: d.address, secret: d.secret }));
    },
    async resolveToken(input) {
      const a = getAddress(input);
      const p = pub();
      const unread = { error: "That address could not be read just now. Try again." };
      const barOf = async (token: Address, symbol: string | Promise<string | null>) => (INK ? inkBundleBar(p, token, symbol).catch(() => unread) : null);
      // all that a token's own address is asked, at once; judged one after the other
      const name = p.readContract({ address: a, abi: SYM, functionName: "symbol" }).catch(() => null);
      const [code, sym, dec, bar] = await Promise.all([p.getCode({ address: a }).then((c) => c ?? "0x", () => null), name, p.readContract({ address: a, abi: SYM, functionName: "decimals" }).catch(() => null), barOf(a, name)]);
      if (code === null) return unread; // (no answer is not "nothing there")
      if (code === "0x") return { error: `Nothing is deployed at that address on ${spec.label}.` };
      if (sym !== null) {
        if (dec === null) return unread; // (amounts are worked out with it: never guessed)
        if (INK && !bar) void import("@/lib/inkpad/bundleWave").then((m) => m.inkPoolWay(a)).catch(() => {}); // (known before the first press)
        return bar ?? { token: a, symbol: sym, decimals: Number(dec) };
      }
      const [t0, t1] = await Promise.all([p.readContract({ address: a, abi: PAIR, functionName: "token0" }).catch(() => null), p.readContract({ address: a, abi: PAIR, functionName: "token1" }).catch(() => null)]);
      if (!t0 || !t1) return { error: "That contract isn't a token or a pool. Paste the token's own address." };
      const weth = String(opts?.weth ?? getChain(chainKey).contracts?.weth ?? "").toLowerCase();
      const token = getAddress(t0.toLowerCase() === weth ? t1 : t0);
      const s = await p.readContract({ address: token, abi: SYM, functionName: "symbol" }).catch(() => "token");
      const no = await barOf(token, s);
      if (no) return no;
      return { token, symbol: s, decimals: Number(await p.readContract({ address: token, abi: SYM, functionName: "decimals" }).catch(() => 18)), note: "pool → its token" };
    },
    async readBalances(token, wallets): Promise<WalletBalances[]> {
      const p = pub();
      const t = getAddress(token);
      return Promise.all(wallets.map(async (a) => {
        try {
          const [native, tokens, w] = await Promise.all([p.readContract({ address: MC3, abi: MC3_BAL, functionName: "getEthBalance", args: [getAddress(a)] }), p.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [getAddress(a)] }), INK ? wrapped(getAddress(a)) : 0n]);
          return { address: a, native, quote: native + w, tokens, ok: true };
        } catch { return { address: a, native: 0n, quote: 0n, tokens: 0n, ok: false }; }
      }));
    },
    prepare,
    /** Resolves when everything this adapter still has in flight for these wallets (all, when none are named) has
     *  settled: fees and standing approvals sent after a trade returned. A sweep waits on the same thing; the tests wait
     *  on it instead of a fixed sleep (2026-11-11: under the full suite's load 300 ms was not enough). */
    async settled(wallets?: string[]) {
      await Promise.all((wallets ?? [...inflight.keys()]).map((w) => settle(w)));
    },
    async trade(p) {
      if (opts?.sendBatch) return tradeBurst(p);
      const t = getAddress(p.token);
      const slip = p.slipBps ?? 500;
      if (INK && !p.referrer) { // a token whose pool is open: one transaction per wallet
        const { inkPoolWay, inkWave } = await import("@/lib/inkpad/bundleWave"), way = await inkPoolWay(t);
        if (way) return inkWave({ way, side: p.side, legs: p.legs, fee: { bps: BigInt(feeBpsOf(p.feeBps)), to: getAddress(BUNDLE_FEE_WALLET) }, slipBps: slip, worst: p.worst, first: rpcUrl, fees: feesNow, say: err, onLeg: p.onLeg, send: (w, txs, onSent, has) => sendAll(w, txs, onSent, txs.length, has) });
      }
      const states: LegResult[] = p.legs.map((l) => ({ address: l.wallet.address, phase: l.amount > 0n ? "queued" : "skipped", note: l.amount > 0n ? undefined : "nothing" }));
      const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
      emit();
      // every wallet at once, each with its own nonce chain (at most maxParallel at a time on a rate-limited relay)
      let running = 0; const queue: (() => void)[] = [];
      const slot = async () => { if (!opts?.maxParallel) return; while (running >= opts.maxParallel) await new Promise<void>((ok) => queue.push(ok)); running++; };
      const free = () => { if (!opts?.maxParallel) return; running--; queue.shift()?.(); };
      await Promise.all(p.legs.map(async (l, i) => {
        if (l.amount <= 0n) return;
        await slot();
        try { await leg(l, i); } finally { free(); }
      }));
      return states;
      async function leg(l: (typeof p.legs)[number], i: number) {
        const who = getAddress(l.wallet.address);
        let amount = l.amount, clamped = false;
        try {
          states[i] = { address: who, phase: INK ? "queued" : "sent" }; emit();
          if (INK) await unwrapAll(l.wallet);
          let res: { hash: Hex; block?: number };
          const rBps = opts?.routerFeeBpsFor ? await opts.routerFeeBpsFor(t) : undefined;
          // accepted = SENT (Elysium: ~12 s through the inbox to land): no tape row, no balance change yet. They come
          // with the SUCCESS receipt (below); a swap that reverted or never landed is never shown as traded.
          const px = opts?.priceOf ? await opts.priceOf(t).catch(() => null) : null;
          const accepted = (h: Hex, late = false) => {
            states[i] = { address: who, phase: "sent", hash: h, note: late ? INK_LATE_ROW : INK ? "landing" : "sent · landing" };
            emit();
          };
          // (Ink: what goes before the swap is only spoken of when it does not land)
          const late: OnSent | undefined = INK ? (h, isLate) => { if (isLate) accepted(h, true); } : undefined;
          if (p.side === "buy") {
            const fee = (l.amount * BigInt(feeBpsOf(p.feeBps, rBps))) / 10_000n;
            const r = await kyber(NATIVE, t, l.amount - fee, who, slip);
            const f = feeCall(fee, p.referrer);
            if ("main" in r) {
              if (r.pre?.length) await sendAll(l.wallet, r.pre, late);
              // Wallets of one wave buy the same curve at once, so a quote can go stale before its tx lands: re-quote
              // and try once more; if that fails too, `undo` gives back what `pre` wrapped (else it strands as WHYPE).
              try { res = await staged(l.wallet, r, accepted); }
              catch (e) { if (r.undo) { const x = await r.undo(); if (x.length) await sendAll(l.wallet, x).catch(() => {}); } throw e; }
              // ONE round per buy (owner 2026-11-05: "fastest possible"): the leg is done when its swap lands; the fee goes
              // right after in the background, only for a swap that succeeded, and the wallet's standing sell approval with it
              if (fee > 0n) background(track(who, sendAll(l.wallet, [{ ...f }])), "bundle fee");
              if (r.after) { const x = await r.after(); if (x.length) await sendAll(l.wallet, x); }
              background(track(who, primeSell(l.wallet, t)), "sell approval"); // tracked now: a sweep pressed next waits for it
            } else res = await sendAll(l.wallet, [{ ...r }, ...(fee > 0n ? [{ ...f }] : [])], accepted, 1); // the fee: watched, not waited on
          } else {
            // what it holds first: an amount past the balance (a stale row, a sell racing a sweep) reverted inside the
            // swap as an unreadable custom error (fork 2026-11-05); say it in words before anything is signed
            const held = await pub().readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
            if (held === 0n) throw new Error("This wallet holds none of this token now. Refresh balances.");
            // Asked for more than it holds (a "sell all" sized from a stale row, an optimistic balance, a float): sell what
            // it holds. Never more than asked; it used to fail the wallet ("Sold 0/34" class, scripts/elysium-bundle-send).
            if (held < amount) { amount = held; clamped = true; }
            const r = await kyber(t, NATIVE, amount, who, slip);
            const spender = "main" in r ? r.spender : r.to;
            const allow = await pub().readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [who, spender] });
            if (allow < amount) {
              // the approval goes first and lands alone: refuse up front when the swap after it couldn't be paid
              const [nat, fees] = await Promise.all([pub().getBalance({ address: who }), feesNow()]);
              const need = (80_000n + SELL_GAS_GUESS) * (fees.maxFeePerGas ?? 0n);
              if (nat < need) throw new Error(`This wallet has too little ${spec!.limits.gasSymbol} for the sell's gas (about ${Number(need) / 1e18 < 0.0001 ? "0.0001" : (Number(need) / 1e18).toPrecision(2)} needed). Top up gas, then sell.`);
            }
            // Unlimited, once per wallet: bundle wallets are local keys the owner holds, and an exact approve would add a
            // wallet tx (and its latency) before EVERY sell. Connected-wallet flows (swap card, market) approve exact.
            const approve = { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }), value: 0n, gas: 80_000n } as const;
            const before = INK ? 0n : await pub().getBalance({ address: who });
            let out: { hash: Hex; block?: number; receipt?: TransactionReceipt }, paid: bigint | null = null;
            if ("main" in r) {
              if (allow < amount) await sendAll(l.wallet, [approve], late);
              if (r.pre?.length) await sendAll(l.wallet, r.pre, late);
              out = await staged(l.wallet, r, accepted);
              if (INK && out.receipt) {
                // (what the sale paid, from its own receipt: a balance read right after it may be from before it. The sale is
                // done: an unwrap that does not go through is made up for by whatever this wallet does next.)
                paid = moved(out.receipt, inkWeth(), who).got;
                await r.after?.(paid).then((x) => (x.length ? sendAll(l.wallet, x) : undefined)).catch((e) => console.warn("[bundle] unwrap failed:", explainTradeError(e)));
              } else if (r.after) { const x = await r.after(); if (x.length) await sendAll(l.wallet, x); }
            } else out = await sendAll(l.wallet, [...(allow < amount ? [approve] : []), { ...r }], accepted);
            // the fee on what the sell actually paid (balance delta; gas makes it a slight under-charge, never over)
            const proceeds = paid ?? (INK ? 0n : (await pub().getBalance({ address: who })) - before);
            const fee = proceeds > 0n ? (proceeds * BigInt(feeBpsOf(p.feeBps, rBps))) / 10_000n : 0n;
            // done when the sale lands; its fee follows in the background (one round, as the buy)
            if (fee > 0n) background(track(who, sendAll(l.wallet, [feeCall(fee, p.referrer)])), "bundle fee");
            res = out;
          }
          // landed with a SUCCESS receipt: only now on the chart / tape, with its expected balance change
          const delta = landedEstimate(t, p.side, px, p.feeBps, rBps, who, l.amount, amount, res.hash);
          states[i] = { address: who, phase: "done", hash: res.hash, block: res.block, ...(delta ? { delta } : {}), ...(clamped ? { note: "sold all it held" } : {}) };
        } catch (e) { states[i] = { address: who, phase: "failed", note: err(e) }; }
        emit();
      }
    },
    async fund(p) {
      // same chain (0.5%): ONE transfer from the connected wallet into wallet [0] (the hub), which pays the fee and the
      // rest, one transfer each, WAVE at a time
      const live = p.legs.filter((l) => l.amount > 0n);
      if (!live.length) return [];
      if (INK && p.feeBps === 0) return inkFund({ owner: getAddress(p.owner), legs: live, pub: pub(), say: err, onLeg: p.onLeg });
      const states: LegResult[] = live.map((l) => ({ address: l.wallet.address, phase: "queued" }));
      const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
      const sum = live.reduce((a, l) => a + l.amount, 0n);
      // (0 for Fund & buy, as on Arc: the buys pay the bundle fee instead - lib/bundleFund.ts planSameChain)
      const fee = feeAt(sum, p.feeBps ?? BUNDLE_FUND_FEE_BPS);
      // ELYSIUM: ONE transaction from the connected wallet pays every bundle wallet and the fee (Multicall3
      // aggregate3Value, all or nothing, up to 300 recipients each). The hub fan-out below sent 99+ txs from one wallet
      // through the inbox relay: ~12 s per wave of 16, and the relay's per-sender cap (40/min) refused the rest (owner
      // 2026-11-05: "when i click on fund on bundler page, it doesn't work properly").
      if (chainId === ELYSIUM_CHAIN) {
        const { platform, referral } = referralSplit(fee, !!p.referrer);
        const pay = [
          ...live.map((l, i) => ({ i, to: getAddress(l.wallet.address), value: l.amount })),
          ...(platform > 0n ? [{ i: -1, to: BUNDLE_FEE_WALLET as Address, value: platform }] : []),
          ...(p.referrer && referral > 0n ? [{ i: -1, to: getAddress(p.referrer), value: referral }] : []),
        ];
        await ensureElysiumNetwork();
        for (let s = 0; s < pay.length; s += DISPERSE_MAX) {
          const chunk = pay.slice(s, s + DISPERSE_MAX);
          const mine = chunk.filter((x) => x.i >= 0);
          for (const x of mine) states[x.i] = { address: x.to, phase: "sent", note: "one transaction from your wallet" };
          emit();
          try {
            const calls = chunk.map((x) => ({ target: x.to, allowFailure: false, value: x.value, callData: "0x" as Hex }));
            const value = calls.reduce((t, x) => t + x.value, 0n);
            const h = await sendTransaction(wagmiConfig, { chainId, account: getAddress(p.owner), to: MULTICALL3, value, data: encodeFunctionData({ abi: AGGREGATE3_VALUE, functionName: "aggregate3Value", args: [calls] }) } as Parameters<typeof sendTransaction>[1]);
            const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h, timeout: 180_000, pollingInterval: 1_000 });
            if (rc.status !== "success") throw new Error("the funding transaction reverted - nothing was sent");
            for (const x of mine) states[x.i] = { address: x.to, phase: "done", hash: h, block: Number(rc.blockNumber), note: "funded" };
          } catch (e) {
            // sent from the wallet but never landed (e.g. the relay restarted): say what to do in the wallet, not "timeout"
            const stuck = /WaitForTransactionReceiptTimeout|Timed out while waiting for transaction/i.test(`${(e as Error)?.name} ${(e as Error)?.message}`);
            const note = stuck ? "sent, but not landed after 3 min. In MetaMask: open the pending transaction and Speed up (re-sends it) or Cancel; or Settings → Advanced → Clear activity tab data. Then press Fund again (nothing left your wallet unless it lands)." : err(e);
            for (const x of mine) states[x.i] = { address: x.to, phase: "failed", note };
            for (const x of pay.slice(s + DISPERSE_MAX)) if (x.i >= 0) states[x.i] = { address: x.to, phase: "failed", note: "not sent: an earlier funding transaction failed" };
            emit();
            return states;
          }
          emit();
        }
        return states;
      }
      const payouts = live.length - 1 + (fee > 0n ? 2 : 0);
      const fees = await pub().estimateFeesPerGas();
      const hubGas = BigInt(payouts) * 30_000n * (fees.maxFeePerGas ?? 0n);
      const hub = live[0].wallet;
      try {
        states[0] = { address: hub.address, phase: "sent", note: "your wallet → first wallet" }; emit();
        // Elysium: the owner's wallet may never have seen it (added + switched here, lib/elysium/network.ts)
        if (chainId === ELYSIUM_CHAIN) await ensureElysiumNetwork();
        const h = await sendTransaction(wagmiConfig, { chainId, account: getAddress(p.owner), to: getAddress(hub.address), value: sum + fee + hubGas });
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
        if (rc.status !== "success") throw new Error("funding transfer reverted");
        states[0] = { address: hub.address, phase: "done", hash: h, block: Number(rc.blockNumber), note: "funded (hub)" }; emit();
      } catch (e) { states[0] = { address: hub.address, phase: "failed", note: err(e) }; emit(); return states; }
      const { platform, referral } = referralSplit(fee, !!p.referrer);
      const sends = [
        ...live.slice(1).map((l, k) => ({ i: k + 1, to: getAddress(l.wallet.address), value: l.amount })),
        ...(platform > 0n ? [{ i: -1, to: BUNDLE_FEE_WALLET as Address, value: platform }] : []),
        ...(p.referrer && referral > 0n ? [{ i: -1, to: getAddress(p.referrer), value: referral }] : []),
      ];
      for (let s = 0; s < sends.length; s += WAVE) {
        const wave = sends.slice(s, s + WAVE);
        try {
          const r = await sendAll(hub, wave.map((x) => ({ to: x.to, data: "0x" as Hex, value: x.value, gas: 30_000n })));
          for (const x of wave) if (x.i >= 0) states[x.i] = { address: x.to, phase: "done", hash: r.hash, block: r.block, note: "funded" };
        } catch (e) { for (const x of wave) if (x.i >= 0) states[x.i] = { address: x.to, phase: "failed", note: `${err(e)} - the funds are in the first wallet` }; }
        emit();
      }
      return states;
    },
    async sweep(p) {
      if (opts?.sendBatch) return sweepBurst(p);
      const t = getAddress(p.token);
      const states: LegResult[] = p.wallets.map((w) => ({ address: w.address, phase: "queued" }));
      const emit = () => p.onLeg?.(states.map((s) => ({ ...s })));
      if (INK) emit(); // (these wallets are at work from here on: whoever leaves the page now is asked first)
      // (Ink: a payment into a contract, a smart account for one, may take more than a plain wallet's 30,000)
      // (Ink: what the wallets have earned as holders waits in the token's rewards contract: it comes into the wallet first.
      // undefined: it could not be read)
      const taxes = INK ? await import("@/lib/inkpad/taxes") : null;
      const [payGas, earned] = await Promise.all([
        !INK || !p.wallets.length ? 30_000n : pub().estimateGas({ account: getAddress(p.wallets[0].address), to: getAddress(p.to) }).then((g) => (g * 13n) / 10n > 30_000n ? (g * 13n) / 10n : 30_000n, () => 30_000n),
        taxes ? taxes.inkEarned(getChain(chainKey), t, p.wallets.map((w) => w.address)).catch(() => undefined) : null,
      ]);
      const also = earned?.r.second?.address, coins = also && also !== t ? [t, also] : [t];
      await Promise.all(p.wallets.map((w, i) => turn(async () => {
        try {
          const who = getAddress(w.address);
          // what this page still has in flight from this wallet (a sell's fee) lands first: the sweep moves ALL its HYPE
          await settle(who);
          const mine = earned?.due.get(who.toLowerCase());
          let left = earned === undefined ? "its rewards could not be read" : "";
          if (earned && mine && (mine.coin > 0n || mine.second > 0n)) try {
            await sendAll(w, [taxes!.inkClaimTx(earned.r, who)]);
            const s = await taxes!.inkUnclaimed(earned.r, who, mine).catch(() => null);
            if (s?.coin || s?.second) left = (s.coin || !mine.coin) && (s.second || !mine.second) ? "its rewards stay in the token's contract: they could not be paid out" : "a part of its rewards stays in the token's contract: it could not be paid out";
          } catch (e) { left = `its rewards stay in the token's contract: ${err(e)}`; }
          if (INK) await unwrapAll(w);
          const [held, nat, fees] = await Promise.all([Promise.all(coins.map((c) => pub().readContract({ address: c, abi: erc20Abi, functionName: "balanceOf", args: [who] }))), pub().getBalance({ address: who }), feesNow()]);
          const txs: { to: Address; data: Hex; value: bigint; gas?: bigint }[] = [];
          let gas = payGas, stays = "";
          const kept: string[] = []; // (Ink: which of the two coins stay)
          for (const [k, tok] of held.entries()) if (tok > 0n) {
            let tokGas = 120_000n, no = "";
            const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(p.to), tok] });
            // (Ink: a token that shares its tax with its holders takes more than that, 141,874 seen. Where it cannot be moved
            // at all just now, the ETH goes and the row says so.)
            if (INK) try { tokGas = ((await pub().estimateGas({ account: who, to: coins[k], data })) * 13n) / 10n; } catch (e) { if (!/revert/i.test(String((e as Error)?.message))) throw e; no = err(e); }
            if (no) { stays = no; kept.push(k ? `its ${earned?.r.second?.symbol ?? "rewards"}` : "the tokens"); continue; }
            txs.push({ to: coins[k], data, value: 0n, gas: tokGas }); gas += tokGas;
          }
          const reserve = gas * (fees.maxFeePerGas ?? 0n) + (INK ? INK_GAS_KEEP : GAS_KEEP);
          if (nat > reserve) txs.push({ to: getAddress(p.to), data: "0x", value: nat - reserve, gas: payGas });
          if (!txs.length) { states[i] = stays || left ? { address: who, phase: "failed", note: stays ? `${kept.join(" and ").replace(/^./, (c) => c.toUpperCase())} could not be moved: ${stays}` : `Nothing was moved, ${left}` } : { address: who, phase: "skipped", note: "empty" }; emit(); return; }
          const r = await sendAll(w, txs, INK ? (h, late) => { states[i] = { address: who, phase: "sent", hash: h, note: late ? INK_LATE_ROW : "landing" }; emit(); } : undefined);
          states[i] = stays || left ? { address: who, phase: "failed", hash: r.hash, block: r.block, note: stays ? `${txs.some((x) => x.data !== "0x") ? "The rest" : "The ETH"} was moved, ${kept.join(" and ")} not: ${stays}` : `Moved, but ${left}` } : { address: who, phase: "done", hash: r.hash, block: r.block };
        } catch (e) { states[i] = { address: w.address, phase: "failed", note: err(e) }; }
        emit();
      })));
      return states;
    },
  };
}

/** One adapter per EVM chain (lazy: nothing touches a chain until it's picked). */
const cache = new Map<string, BundleAdapter>();
// Robinhood Chain + BNB Chain: UniPad's own launches trade on the pad (curve) / the pad's router, everything else through
// KyberSwap as before (lib/client/bundle/padRoute.ts says why). The route reads through the adapter's own RPC.
export const evmAdapter = (chainKey: string): BundleAdapter => {
  let a = cache.get(chainKey);
  if (!a) {
    if (PAD_ROUTE_CHAINS.includes(chainKey)) {
      const spec = EVM_SPECS.find((s) => s.chain === chainKey)!;
      const rpc = getChain(chainKey).rpcUrl;
      let c: PublicClient | null = null;
      const pubOf = () => (c ??= small(createClient({ chain: chainOf(chainKey, rpc), transport: chainKey === "ink-mainnet" ? inkNodes(rpc) : http(rpc, { retryCount: 2, timeout: 15_000 }) })) as PublicClient);
      a = makeEvmAdapter(chainKey, { spec, rpc, route: padRouteFor(chainKey, pubOf), ...(chainKey === "ink-mainnet" ? { maxParallel: 36 } : {}) });
    } else a = makeEvmAdapter(chainKey);
    cache.set(chainKey, a);
  }
  return a;
};
