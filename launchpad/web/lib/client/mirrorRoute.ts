"use client";
// Buy and sell Uni stocks with the USER'S OWN money and nothing custodied by UniPad (owner's call
// 2026-10-29: no bot float, no liquidity):
//
//   buy : Arc USDC -> (LI.FI, seconds) the REAL stock in the user's own Robinhood Chain wallet -> the
//         user deposits it in UniPad's vault (to themselves on Arc) -> a fast-mint voucher for that
//         deposit (/api/mirror/fast-voucher) -> hub.fastMint on Arc: the Uni token arrives within
//         about a minute; Chainlink CCIP confirms it ~40 min later (never mints it twice).
//   sell: hub.redeem on Arc (burns the Uni token) -> CCIP releases the real stock to the user's own
//         Robinhood wallet (~30 min) -> LI.FI sells it back to USDC on Arc.
//
// The UniPad fee for instant delivery is taken by the hub itself in the fast mint (hub.fastFeeBps, paid
// in the backed Uni token), so it can't be skipped; the slow CCIP path and redeems are 1:1. Every
// third-party contract is pinned here (never an address an API response names alone), approvals are
// exact, and each quote is checked against the on-chain price before anything is sent.
import { encodeFunctionData, erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, sendTransaction, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type { MirrorDeployment, MirrorStock } from "@/lib/mirrors";
import { onchainRef } from "@/lib/client/mirrorExpress";

// widened to number: literal ids narrow wagmi's chain union to never
export const RH_ID: number = 4663;
const ARC_ID: number = 5042;
const ETH = "0x0000000000000000000000000000000000000000";
const LIFI: Record<number, Address> = { [ARC_ID]: getAddress("0xA4072583658Fae592A3506A42431cb6316a8d40b"), [RH_ID]: getAddress("0xB477751B76CF82d00a686A1232f5fCD772414Af3") };
const MIN_RH_ETH = 300_000_000_000_000n; // 0.0003 ETH: a deposit's CCIP fee (~0.00005) + gas, a few times
const GAS_TOPUP_USDC = 1_000_000n; // $1 of Arc USDC -> ETH on Robinhood when the wallet has none
const vaultAbi = parseAbi([
  "function quoteDeposit(address token, uint256 amount, address to) view returns (uint256)",
  "function deposit(address token, uint256 amount, address to) payable returns (bytes32)",
]);
const hubAbi = parseAbi([
  "function fastMint(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes sig)",
  "function fastMintWithRef(address token, address to, uint256 amount, uint64 depositId, uint64 deadline, bytes sig, address ref)",
  "function quoteRedeemTo(address token, uint256 amount, address to) view returns (uint256)",
  "function redeem(address token, uint256 amount, address to) payable returns (bytes32)",
  "function redeemable(address token) view returns (uint256)",
  "function fastCap(address token) view returns (uint256)",
  "function fastOutstanding(address token) view returns (uint256)",
  "function fastSigner() view returns (address)",
  "error FastOff()", "error FastUsed()", "error FastCapReached(uint256 room)", "error BadVoucher()", "error Unconfirmed(uint256 redeemable)",
]);

export type RouteStep = "switch" | "gas" | "approve" | "bridge" | "arrive" | "deposit" | "voucher" | "mint" | "redeem" | "sell" | "payout" | "done";
export const ROUTE_STEP_TEXT: Record<RouteStep, string> = {
  switch: "Switching network…",
  gas: "Getting a little ETH for Robinhood Chain gas…",
  approve: "Approve in your wallet…",
  bridge: "Buying the real stock on Robinhood Chain…",
  arrive: "Waiting for the real stock to land in your Robinhood wallet…",
  deposit: "Lock it in the UniPad vault (Robinhood Chain)…",
  voucher: "Checking the deposit…",
  mint: "Receive your Uni token on Arc…",
  redeem: "Redeem on Arc…",
  sell: "Selling the real stock on Robinhood Chain…",
  payout: "Sending your USDC to Arc…",
  done: "Done",
};

async function onChain(chainId: number): Promise<Address> {
  const a = getAccount(wagmiConfig);
  if (!a.address || !a.connector) throw new Error("Connect a wallet first.");
  if (a.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: a.connector });
  return getAddress(a.address);
}
async function wait(chainId: number, hash: Hex, what: string) {
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, timeout: 300_000 });
  if (rc.status !== "success") throw new Error(`${what} reverted: ${hash}`);
  return rc;
}
async function approveExact(chainId: number, user: Address, token: Address, spender: Address, amount: bigint, onStep?: (s: RouteStep) => void) {
  const a = await readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [user, spender] });
  if (a >= amount) return;
  onStep?.("approve");
  await wait(chainId, await writeContract(wagmiConfig, { chainId, account: user, address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] }), "The approval");
}
const balance = (chainId: number, token: Address, who: Address) => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });

interface LifiQuote { tool: string; action: { toAddress: string; toChainId: number; toToken: { address: string } }; estimate: { toAmount: string; toAmountMin: string; approvalAddress?: string }; transactionRequest: { to: string; data: Hex; value?: string; gasLimit?: string } }

/** A LI.FI route, checked: pinned contract, the destination we asked for, at most `maxLossBps` under `fair`. */
async function lifiQuote(p: { from: number; to: number; fromToken: Address | string; toToken: Address | string; amount: bigint; user: Address; toAddress?: Address; fair?: bigint; maxLossBps?: number }): Promise<LifiQuote> {
  const u = new URL("https://li.quest/v1/quote");
  const q: Record<string, string> = { fromChain: String(p.from), toChain: String(p.to), fromToken: String(p.fromToken), toToken: String(p.toToken), fromAmount: p.amount.toString(), fromAddress: p.user, toAddress: p.toAddress ?? p.user, slippage: "0.005" };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  const r = (await fetch(u).then((x) => x.json()).catch(() => null)) as LifiQuote & { message?: string } | null;
  if (!r?.transactionRequest) throw new Error(`No route right now${r?.message ? ` (${r.message})` : ""}. Try again shortly.`);
  if (getAddress(r.transactionRequest.to) !== LIFI[p.from] || (r.estimate.approvalAddress && getAddress(r.estimate.approvalAddress) !== LIFI[p.from])) throw new Error("The route points at an unexpected contract - nothing was sent.");
  if (getAddress(r.action.toAddress) !== getAddress(p.toAddress ?? p.user) || Number(r.action.toChainId) !== p.to || r.action.toToken.address.toLowerCase() !== String(p.toToken).toLowerCase()) throw new Error("The route's destination doesn't match - nothing was sent.");
  // the EXPECTED fill, all fees included, vs the on-chain price (LI.FI's own toAmountMin still caps slippage on chain)
  if (p.fair !== undefined && BigInt(r.estimate.toAmount) < (p.fair * BigInt(10_000 - (p.maxLossBps ?? 150))) / 10_000n) {
    const pct = (Number(BigInt(r.estimate.toAmount) * 10_000n / p.fair) / 100 - 100).toFixed(1);
    throw new Error(`This route would deliver ${pct}% vs the on-chain price (fees included), past the ${((p.maxLossBps ?? 150) / 100).toFixed(1)}% limit - nothing was sent. A larger amount pays the fixed route fees down (from about $25), or try again shortly.`);
  }
  return r;
}
async function sendLifi(chainId: number, user: Address, fromToken: Address | null, amount: bigint, r: LifiQuote, onStep?: (s: RouteStep) => void): Promise<Hex> {
  if (fromToken) await approveExact(chainId, user, fromToken, LIFI[chainId], amount, onStep);
  const t = r.transactionRequest;
  const h = await sendTransaction(wagmiConfig, { chainId, account: user, to: getAddress(t.to), data: t.data, value: t.value ? BigInt(t.value) : 0n, ...(t.gasLimit ? { gas: BigInt(t.gasLimit) } : {}) });
  await wait(chainId, h, "The route");
  return h;
}

/** Gas on Robinhood Chain for the vault deposit (or a later cash-out): $1 of Arc USDC when it has none. */
async function ensureRhGas(dep: MirrorDeployment, user: Address, onStep?: (s: RouteStep) => void) {
  const rh = getPublicClient(wagmiConfig, { chainId: RH_ID });
  const have = rh ? await rh.getBalance({ address: user }) : 0n;
  if (have >= MIN_RH_ETH) return;
  onStep?.("gas");
  await onChain(ARC_ID);
  const r = await lifiQuote({ from: ARC_ID, to: RH_ID, fromToken: dep.usdc, toToken: ETH, amount: GAS_TOPUP_USDC, user });
  await sendLifi(ARC_ID, user, dep.usdc, GAS_TOPUP_USDC, r, onStep);
  for (let i = 0; i < 60; i++) {
    if (rh && (await rh.getBalance({ address: user })) >= MIN_RH_ETH / 2n) return;
    await new Promise((x) => setTimeout(x, 3000));
  }
  throw new Error("The Robinhood Chain gas didn't arrive yet - run it again in a minute (nothing else was sent).");
}

/** The Robinhood route costs ~$0.21 fixed (LI.FI gas + service fee, measured 2026-10-29): below this it
 *  rarely clears the limit. And the most it may deliver under the on-chain price, all fees included. */
export const ROUTE_MIN_USDC = 25_000_000n;
export const ROUTE_MAX_LOSS_BPS = 150;

/** Preview of the Robinhood route for `usdcIn`: tokens expected and the all-in cost vs the on-chain price. */
export async function previewRoute(p: { dep: MirrorDeployment; stock: MirrorStock; usdcIn: bigint; priceUsd: number; user: Address }): Promise<{ out: bigint; costBps: number }> {
  const fair = BigInt(Math.floor((Number(p.usdcIn) / 1e6 / p.priceUsd) * 1e8)) * 10n ** BigInt(p.stock.decimals) / 100_000_000n;
  const r = await lifiQuote({ from: ARC_ID, to: RH_ID, fromToken: p.dep.usdc, toToken: getAddress(p.stock.underlying), amount: p.usdcIn, user: p.user });
  const out = BigInt(r.estimate.toAmount);
  return { out, costBps: fair > 0n ? Number(((fair - out) * 10_000n) / fair) : 0 };
}

export interface RouteBuyResult { instant: boolean; amount: bigint; rhDeposit: Hex; arcMint: Hex | null; note: string }

/**
 * Buy `stock` with `usdcIn` Arc USDC (fee included): the real stock is bought on Robinhood Chain into
 * the user's own wallet, locked in the vault for them, and minted on Arc at once by voucher.
 * `priceUsd` is the on-chain price (USD per whole raw token) the route is checked against.
 */
export async function buyViaRobinhood(p: { dep: MirrorDeployment; stock: MirrorStock; usdcIn: bigint; priceUsd: number; onStep?: (s: RouteStep) => void }): Promise<RouteBuyResult> {
  const { dep, stock, onStep } = p;
  const vault = dep.reserves.robinhood?.vault as Address | undefined;
  const hub = dep.hubs.robinhood as Address | undefined;
  if (!vault || !hub) throw new Error("Robinhood Uni stocks aren't live.");
  const underlying = getAddress(stock.underlying);
  onStep?.("switch");
  const user = await onChain(ARC_ID);
  // keep back what this route spends besides the buy: the Robinhood gas top-up and a little Arc gas
  const usdcBal = await balance(ARC_ID, dep.usdc, user);
  const rhHas = (await getPublicClient(wagmiConfig, { chainId: RH_ID })?.getBalance({ address: user }).catch(() => 0n)) ?? 0n;
  const reserve = 50_000n + (rhHas >= MIN_RH_ETH ? 0n : GAS_TOPUP_USDC);
  const net = p.usdcIn + reserve <= usdcBal ? p.usdcIn : usdcBal > reserve ? usdcBal - reserve : 0n;
  if (net < 1_000_000n) throw new Error("Keep about $1.05 of USDC beyond the buy for gas on both chains.");
  await ensureRhGas(dep, user, onStep);
  await onChain(ARC_ID);
  const fair = BigInt(Math.floor((Number(net) / 1e6 / p.priceUsd) * 1e8)) * 10n ** BigInt(stock.decimals) / 100_000_000n;
  const route = await lifiQuote({ from: ARC_ID, to: RH_ID, fromToken: dep.usdc, toToken: underlying, amount: net, user, fair, maxLossBps: ROUTE_MAX_LOSS_BPS });
  const before = await balance(RH_ID, underlying, user);
  onStep?.("bridge");
  await sendLifi(ARC_ID, user, dep.usdc, net, route, onStep);
  onStep?.("arrive");
  let got = 0n;
  for (let i = 0; i < 100; i++) {
    const b = await balance(RH_ID, underlying, user);
    if (b > before) { got = b - before; if (got >= BigInt(route.estimate.toAmountMin)) break; }
    await new Promise((x) => setTimeout(x, 3000));
  }
  if (got === 0n) throw new Error(`The real ${stock.symbol} hasn't reached your Robinhood wallet yet. It's yours either way: open this again to lock it in once it lands.`);
  return depositAndMint({ dep, stock, amount: got, onStep });
}

/** Lock real stock already in the user's Robinhood wallet and receive its Uni token on Arc at once. */
export async function depositAndMint(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint; onStep?: (s: RouteStep) => void }): Promise<RouteBuyResult> {
  const { dep, stock, amount, onStep } = p;
  const vault = getAddress(dep.reserves.robinhood?.vault ?? "");
  const underlying = getAddress(stock.underlying);
  onStep?.("switch");
  const user = await onChain(RH_ID);
  await approveExact(RH_ID, user, underlying, vault, amount, onStep);
  const ccip = await readContract(wagmiConfig, { chainId: RH_ID, address: vault, abi: vaultAbi, functionName: "quoteDeposit", args: [underlying, amount, user] });
  onStep?.("deposit");
  const rhDeposit = await writeContract(wagmiConfig, { chainId: RH_ID, account: user, address: vault, abi: vaultAbi, functionName: "deposit", args: [underlying, amount, user], value: (ccip * 12n) / 10n });
  await wait(RH_ID, rhDeposit, "The deposit");
  return claimFast({ dep, rhDeposit, amount, onStep });
}

/** Turn a Robinhood vault deposit into its Uni token on Arc now (voucher + fastMint). */
export async function claimFast(p: { dep: MirrorDeployment; rhDeposit: Hex; amount: bigint; onStep?: (s: RouteStep) => void }): Promise<RouteBuyResult> {
  const { dep, rhDeposit, onStep } = p;
  onStep?.("voucher");
  let v: { hub: Address; token: Address; to: Address; amount: string; depositId: string; deadline: string; sig: Hex } | null = null;
  let why = "";
  for (let i = 0; i < 20 && !v; i++) {
    const r = await fetch(withBase("/api/mirror/fast-voucher"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txHash: rhDeposit }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.vouchers?.length) v = j.vouchers[0];
    else if (r.status === 409 || r.status === 404) await new Promise((x) => setTimeout(x, 1500));
    else { why = j.error ?? `voucher HTTP ${r.status}`; break; }
  }
  const slow = (reason: string): RouteBuyResult => ({ instant: false, amount: p.amount, rhDeposit, arcMint: null, note: `${reason} Your Uni token arrives by Chainlink in about 40 minutes (deposit ${rhDeposit.slice(0, 10)}…).` });
  if (!v) return slow(why || "Instant delivery didn't answer.");
  onStep?.("mint");
  const user = await onChain(ARC_ID);
  try {
    const ref = onchainRef(getAddress(v.to));
    const h = ref
      ? await writeContract(wagmiConfig, { chainId: ARC_ID, account: user, address: v.hub, abi: hubAbi, functionName: "fastMintWithRef", args: [v.token, v.to, BigInt(v.amount), BigInt(v.depositId), BigInt(v.deadline), v.sig, ref] })
      : await writeContract(wagmiConfig, { chainId: ARC_ID, account: user, address: v.hub, abi: hubAbi, functionName: "fastMint", args: [v.token, v.to, BigInt(v.amount), BigInt(v.depositId), BigInt(v.deadline), v.sig] });
    await wait(ARC_ID, h, "The mint");
    onStep?.("done");
    return { instant: true, amount: BigInt(v.amount), rhDeposit, arcMint: h, note: "" };
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    if (/reject|denied|cancel/i.test(m)) throw e;
    return slow(/FastCapReached/.test(m) ? "Instant delivery is at its limit for this stock right now." : /FastUsed/.test(m) ? "It already arrived." : "Instant delivery isn't available right now.");
  }
}

export interface RouteSellResult { hash: Hex; amount: bigint }

/** Redeem Uni tokens on Arc for the real stock in the user's own Robinhood wallet (~30 min by CCIP). */
export async function redeemHome(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint; onStep?: (s: RouteStep) => void }): Promise<RouteSellResult> {
  const { dep, stock, amount, onStep } = p;
  const hub = getAddress(dep.hubs.robinhood ?? "");
  onStep?.("switch");
  const user = await onChain(ARC_ID);
  await ensureRhGas(dep, user, onStep); // to cash the real stock out once it lands
  await onChain(ARC_ID);
  const room = await readContract(wagmiConfig, { chainId: ARC_ID, address: hub, abi: hubAbi, functionName: "redeemable", args: [getAddress(stock.token)] });
  if (amount > room) throw new Error("Part of this stock was delivered instantly and Chainlink hasn't confirmed it yet: it can be redeemed in under an hour.");
  const ccip = await readContract(wagmiConfig, { chainId: ARC_ID, address: hub, abi: hubAbi, functionName: "quoteRedeemTo", args: [getAddress(stock.token), amount, user] });
  // v2 Uni stocks (hub v6) burn only through the holder's allowance (no privileged burn): approve the hub first
  await approveExact(ARC_ID, user, getAddress(stock.token), hub, amount, onStep);
  onStep?.("redeem");
  const hash = await writeContract(wagmiConfig, { chainId: ARC_ID, account: user, address: hub, abi: hubAbi, functionName: "redeem", args: [getAddress(stock.token), amount, user], value: (ccip * 11n) / 10n });
  await wait(ARC_ID, hash, "The redeem");
  onStep?.("done");
  return { hash, amount };
}

/** Sell real stock in the user's Robinhood wallet back to USDC on Arc (after a redeem lands). */
export async function cashOutToArc(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint; priceUsd: number; onStep?: (s: RouteStep) => void }): Promise<Hex> {
  const { dep, stock, amount, onStep } = p;
  const underlying = getAddress(stock.underlying);
  onStep?.("switch");
  const user = await onChain(RH_ID);
  const fair = BigInt(Math.floor((Number(amount) / 10 ** stock.decimals) * p.priceUsd * 1e6));
  const r = await lifiQuote({ from: RH_ID, to: ARC_ID, fromToken: underlying, toToken: dep.usdc, amount, user, fair });
  onStep?.("bridge");
  const h = await sendLifi(RH_ID, user, underlying, amount, r, onStep);
  onStep?.("done");
  return h;
}

/** Real stock (raw units) sitting in the user's Robinhood wallet: released by a redeem, or bought and not yet locked. */
export const homeBalance = (stock: MirrorStock, user: Address) => balance(RH_ID, getAddress(stock.underlying), user);

// ---------------------------------------------------------------- instant route (one Arc signature)
// lib/server/mirrorBuyRoute.ts: the buyer signs ONE Arc transaction (a Relay deposit of native USDC); Relay's solver
// buys the real stock on Robinhood Chain and locks it for the Arc courier, and UniPad's relayer delivers the Uni token.

export interface InstantQuote { tx: { chainId: number; to: Address; data: Hex; value: string }; requestId: string; tag?: Hex; usdcIn: string; stockOut: string; uniOut: string; uniMin?: string; underBps: number; seconds: number; /** where the stock is minted on Arc (a one-signature pair buy: its intent address) */ recipient?: Address }

const instantLive = new Map<string, Promise<boolean>>();
/** Is the instant route deployed (the courier has code on Arc)? */
export function instantRouteLive(dep: MirrorDeployment): Promise<boolean> {
  const a = dep.courier;
  if (!a || !dep.buyRouter) return Promise.resolve(false);
  if (!instantLive.has(a)) {
    const c = getPublicClient(wagmiConfig, { chainId: dep.chainId });
    const p = (c ? c.getCode({ address: a }) : Promise.resolve(undefined)).then((x) => !!x && x !== "0x").catch(() => false);
    p.then((ok) => { if (!ok) setTimeout(() => instantLive.delete(a), 60_000); });
    instantLive.set(a, p);
  }
  return instantLive.get(a)!;
}

/** The quote (nothing is sent): what the buyer pays and receives. */
/** Quotes in flight or just answered, per stock + size (+ buyer): a chip hovered, then clicked, or a panel re-render,
 *  reuses the same answer instead of asking again. Shorter than the 15 s refresh, so the refresh always re-quotes. */
const QUOTE_TTL_MS = 12_000;
const quoteCache = new Map<string, { at: number; p: Promise<unknown> }>();
function cachedQuote<T>(key: string, run: () => Promise<T>): Promise<T> {
  const hit = quoteCache.get(key);
  if (hit && Date.now() - hit.at < QUOTE_TTL_MS) return hit.p as Promise<T>;
  const p = run();
  quoteCache.set(key, { at: Date.now(), p });
  p.catch(() => quoteCache.delete(key));
  if (quoteCache.size > 100) quoteCache.delete(quoteCache.keys().next().value!);
  return p;
}

/** `pair`: deliver the stock to a PairBuyIntent that buys `pair.token` for the user (one-signature pair buy); the
 *  server says it did by echoing `recipient`. */
export function instantQuote(p: { stock: MirrorStock; usdcIn: bigint; user: Address; pair?: { token: Address; minOut: bigint; deadline: bigint } }): Promise<InstantQuote> {
  const pk = p.pair ? `:${p.pair.token}:${p.pair.minOut}:${p.pair.deadline}` : "";
  return cachedQuote(`buy:${p.stock.token}:${p.usdcIn}:${p.user}${pk}`, async () => {
    const pair = p.pair ? { pairToken: p.pair.token, minOut: p.pair.minOut.toString(), deadline: p.pair.deadline.toString() } : {};
    const r = await fetch(withBase("/api/mirror/route-buy"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: p.user, token: p.stock.token, usdcIn: p.usdcIn.toString(), ref: onchainRef(p.user) ?? undefined, ...pair }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? "No instant route right now.");
    return j as InstantQuote;
  });
}

/** A trade's on-chain trail so far (shown live while it runs). */
export interface Trail { payTx?: Hex; rhTx?: Hex; arcTx?: Hex; requestId?: string }

/** Poll a settle endpoint until it answers something other than "pending". A refusal (429), a server error or a
 *  dropped connection is NOT an answer: the trade settles on-chain either way, so the poll backs off and keeps
 *  going. (Treating a 429 as "Chainlink" is what left settled trades showing "Waiting on Chainlink".) */
async function pollSettle<T extends { status?: string }>(path: string, body: unknown, maxMs: number): Promise<{ j: T | null; error?: string }> {
  const end = Date.now() + maxMs;
  let error: string | undefined;
  while (Date.now() < end) {
    let wait = 1_000;
    try {
      const r = await fetch(withBase(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as T & { error?: string };
      if (r.ok && j.status && j.status !== "pending") return { j };
      if (!r.ok && r.status !== 429 && r.status < 500) return { j: null, error: j.error };
      if (!r.ok) { error = j.error; wait = r.status === 429 ? 3_000 : 2_000; }
    } catch { wait = 2_000; }
    await new Promise((res) => setTimeout(res, wait));
  }
  return { j: null, error };
}

export interface InstantResult { status: "delivered" | "ccip" | "refunded" | "pending"; arcTx?: Hex; rhTx?: Hex; payTx?: Hex; requestId?: string; note?: string }
/** A quote stays usable for the one-click popup this long (Relay + Kyber quotes live longer). */
export const QUOTE_FRESH_MS = 25_000;

/** Buy instantly: ONE signature on Arc, then the Uni token lands in the wallet (~10-30 s). */
export async function buyInstant(p: { dep: MirrorDeployment; stock: MirrorStock; usdcIn: bigint; quote?: InstantQuote & { at: number }; onStep?: (s: RouteStep) => void; onTrail?: (t: Trail) => void }): Promise<InstantResult> {
  const user = getAccount(wagmiConfig).address;
  if (!user) throw new Error("Connect a wallet.");
  // the quote on screen (fetched while typing) when still fresh: the wallet opens at once
  const q = p.quote && Date.now() - p.quote.at < QUOTE_FRESH_MS ? p.quote : await instantQuote({ stock: p.stock, usdcIn: p.usdcIn, user });
  if (getAccount(wagmiConfig).chainId !== p.dep.chainId) { p.onStep?.("switch"); await switchChain(wagmiConfig, { chainId: p.dep.chainId }); }
  p.onStep?.("approve");
  const hash = await sendTransaction(wagmiConfig, { chainId: p.dep.chainId, account: user, to: q.tx.to, data: q.tx.data, value: BigInt(q.tx.value) });
  p.onStep?.("bridge");
  p.onTrail?.({ payTx: hash, requestId: q.requestId });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.dep.chainId, hash });
  if (rc.status !== "success") throw new Error(`The payment reverted on Arc: ${hash}`);
  p.onStep?.("mint");
  const { j, error } = await pollSettle<InstantResult>("/api/mirror/route-deliver", { requestId: q.requestId, tag: q.tag }, 120_000);
  if (j) { if (j.status === "delivered") p.onStep?.("done"); return { ...j, payTx: hash, requestId: q.requestId }; }
  return { status: "pending", payTx: hash, requestId: q.requestId, note: error ?? "Paid on Arc; the bridge is still filling. Your Uni token lands as soon as it does (or the bridge refunds your USDC)." };
}

// ---------------------------------------------------------------- instant sell (one Arc signature)
// lib/server/mirrorSellRoute.ts: the seller burns on Arc (hub.redeem to the sell router); the vault releases the real
// stock at once, the router sells it, and Relay pays USDC on Arc within seconds.

const redeemAbi = parseAbi([
  "function quoteRedeemTo(address token, uint256 amount, address to) view returns (uint256)",
  "function redeem(address token, uint256 amount, address to) payable returns (bytes32)",
  "function redeemable(address token) view returns (uint256)",
  "function sellRouter() view returns (address)",
]);

/** Is the instant sell live (the sell router is in this deployment and its vault releases fast)? */
export const instantSellLive = (dep: MirrorDeployment) => Promise.resolve(!!dep.sellRouter && !!dep.reserves.robinhood?.vault);

export function instantSellQuote(p: { stock: MirrorStock; amount: bigint }): Promise<{ usdcOut: bigint; underBps: number; seconds: number }> {
  return cachedQuote(`sell:${p.stock.token}:${p.amount}`, async () => {
    const r = await fetch(withBase("/api/mirror/route-sell-quote"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: p.stock.token, amount: p.amount.toString() }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? "No instant sell route right now.");
    return { usdcOut: BigInt(j.usdcOut), underBps: j.underBps, seconds: j.seconds };
  });
}

export interface InstantSellResult { status: "paid" | "sold" | "ccip" | "failed" | "pending"; burnTx?: Hex; rhTx?: Hex; arcTx?: Hex; note?: string }

/** Sell instantly: ONE signature on Arc, USDC lands in the wallet (~10-30 s). */
/** What a sale needs read from Arc before the wallet opens (the hub's sell router, the confirmed room, the Chainlink
 *  fee), fetched while the quote loads (owner 2026-11-01: "the click ... should be instant") and reused for 20 s. */
const sellReads = new Map<string, { at: number; p: Promise<{ room: bigint; via: string | null; fee: bigint }> }>();
export function primeSell(dep: MirrorDeployment, stock: MirrorStock, amount: bigint) {
  const hub = dep.hubs.robinhood, router = dep.sellRouter;
  if (!hub || !router || amount <= 0n) return null;
  const k = `${hub}:${stock.token}:${amount}`;
  const hit = sellReads.get(k);
  if (hit && Date.now() - hit.at < 20_000) return hit.p;
  const p = Promise.all([
    readContract(wagmiConfig, { chainId: dep.chainId, address: hub, abi: redeemAbi, functionName: "redeemable", args: [stock.token as Address] }),
    readContract(wagmiConfig, { chainId: dep.chainId, address: hub, abi: redeemAbi, functionName: "sellRouter" }).catch(() => null),
    readContract(wagmiConfig, { chainId: dep.chainId, address: hub, abi: redeemAbi, functionName: "quoteRedeemTo", args: [stock.token as Address, amount, router] }),
  ]).then(([room, via, fee]) => ({ room, via: via ? String(via) : null, fee }));
  p.catch(() => sellReads.delete(k));
  sellReads.set(k, { at: Date.now(), p });
  if (sellReads.size > 200) sellReads.delete(sellReads.keys().next().value!);
  return p;
}

export async function sellInstant(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint; quotedAt?: number; onStep?: (s: RouteStep) => void; onTrail?: (t: Trail) => void }): Promise<InstantSellResult> {
  const user = getAccount(wagmiConfig).address;
  const hub = p.dep.hubs.robinhood, router = p.dep.sellRouter;
  if (!user) throw new Error("Connect a wallet.");
  if (!hub || !router) throw new Error("Instant sells aren't live yet.");
  if (getAccount(wagmiConfig).chainId !== p.dep.chainId) { p.onStep?.("switch"); await switchChain(wagmiConfig, { chainId: p.dep.chainId }); }
  // the sale must be payable before anything is burned: the quote on screen when fresh, else a new one (it refuses
  // sizes above the instant limit)
  if (!(p.quotedAt && Date.now() - p.quotedAt < QUOTE_FRESH_MS)) await instantSellQuote({ stock: p.stock, amount: p.amount });
  // v4 hubs: instant buys of the last ~40 min aren't confirmed by Chainlink yet and can't be burned until they are.
  // v5 hubs let them go at once to the instant sell router (hub.sellRouter), so only a v4 hub is checked
  // primed while the quote loaded: usually already here, so the wallet opens on the click
  const { room, via, fee } = await primeSell(p.dep, p.stock, p.amount)!;
  if (room < p.amount && String(via).toLowerCase() !== router.toLowerCase()) throw new Error(`Recent instant buys of ${p.stock.mirrorSymbol} are still being confirmed by Chainlink (about 40 minutes): sell up to the confirmed amount, or try again shortly.`);
  // v2 Uni stocks (hub v6) burn only through the holder's allowance: approve the hub first (once per size)
  await approveExact(p.dep.chainId, user, getAddress(p.stock.token), getAddress(hub), p.amount, p.onStep);
  p.onStep?.("redeem");
  const hash = await writeContract(wagmiConfig, { chainId: p.dep.chainId, account: user, address: hub, abi: redeemAbi, functionName: "redeem", args: [p.stock.token as Address, p.amount, router], value: (fee * 11n) / 10n });
  p.onTrail?.({ payTx: hash });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.dep.chainId, hash });
  if (rc.status !== "success") throw new Error(`The sale reverted on Arc: ${hash}`);
  return followInstantSell({ hash, onStep: p.onStep, onTrail: p.onTrail });
}

/** The instant sell's redeem as calls (the hub's allowance when short - v2 Uni stocks burn only through it - then
 *  hub.redeem to the sell router with the Chainlink fee + 10%), checked exactly as sellInstant checks it - for a batch
 *  that sells a token for the stock and the stock for USDC in ONE prompt. */
export async function instantSellCalls(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint; user: Address }): Promise<{ to: Address; data: Hex; value: bigint }[]> {
  const hub = p.dep.hubs.robinhood;
  if (!hub) throw new Error("Instant sells aren't live yet.");
  const sale = await instantSellCall(p);
  const a = await readContract(wagmiConfig, { chainId: p.dep.chainId, address: getAddress(p.stock.token), abi: erc20Abi, functionName: "allowance", args: [p.user, getAddress(hub)] });
  const approve = { to: getAddress(p.stock.token), data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [getAddress(hub), p.amount] }), value: 0n };
  return a >= p.amount ? [sale] : [approve, sale];
}
async function instantSellCall(p: { dep: MirrorDeployment; stock: MirrorStock; amount: bigint }): Promise<{ to: Address; data: Hex; value: bigint }> {
  const hub = p.dep.hubs.robinhood, router = p.dep.sellRouter;
  if (!hub || !router) throw new Error("Instant sells aren't live yet.");
  await instantSellQuote({ stock: p.stock, amount: p.amount });
  const { room, via, fee } = await primeSell(p.dep, p.stock, p.amount)!;
  if (room < p.amount && String(via).toLowerCase() !== router.toLowerCase()) throw new Error(`Recent instant buys of ${p.stock.mirrorSymbol} are still being confirmed by Chainlink (about 40 minutes): sell up to the confirmed amount, or try again shortly.`);
  return { to: hub, data: encodeFunctionData({ abi: redeemAbi, functionName: "redeem", args: [p.stock.token as Address, p.amount, router] }), value: (fee * 11n) / 10n };
}

/** After the redeem landed in Arc transaction `hash` (on its own or inside a batch): the sale, then the USDC payout. */
export async function followInstantSell(p: { hash: Hex; onStep?: (s: RouteStep) => void; onTrail?: (t: Trail) => void }): Promise<InstantSellResult> {
  const hash = p.hash;
  p.onStep?.("sell");
  const polled = await pollSettle<{ status: string; requestId?: string; rhTx?: Hex; note?: string }>("/api/mirror/route-sell", { arcTx: hash }, 90_000);
  const sale = polled.j ?? { status: "pending", note: polled.error };
  if (sale.status === "pending") return { status: "pending", burnTx: hash, note: "Your Uni token is burned; the sale is still being prepared. Your USDC arrives on Arc as soon as it runs (it is retried automatically)." };
  if (sale.status !== "sold" || !sale.requestId) return { status: sale.status as InstantSellResult["status"], burnTx: hash, note: sale.note };
  p.onTrail?.({ payTx: hash, rhTx: sale.rhTx });
  p.onStep?.("payout");
  for (let i = 0; i < 75; i++) {
    const s = await fetch(`https://api.relay.link/intents/status/v2?requestId=${sale.requestId}`).then((x) => x.json()).catch(() => null);
    if (s?.status === "success") { p.onStep?.("done"); return { status: "paid", burnTx: hash, rhTx: sale.rhTx, arcTx: s.txHashes?.[s.txHashes.length - 1] }; }
    if (s?.status === "refund" || s?.status === "failure") return { status: "failed", note: "The bridge back to Arc refunded: UniPad pays your USDC by hand shortly." };
    await new Promise((res) => setTimeout(res, 400));
  }
  return { status: "sold", burnTx: hash, rhTx: sale.rhTx, note: "Sold: your USDC is on its way to Arc." };
}

/** Live backing, read straight from the chains: real stock locked in the vault (Robinhood) vs the Uni supply (Arc). */
export async function vaultBacking(dep: MirrorDeployment, stock: MirrorStock): Promise<{ reserve: bigint; supply: bigint } | null> {
  const vault = dep.reserves.robinhood?.vault;
  if (!vault) return null;
  const [reserve, supply] = await Promise.all([
    readContract(wagmiConfig, { chainId: RH_ID, address: getAddress(stock.underlying), abi: erc20Abi, functionName: "balanceOf", args: [getAddress(vault)] }),
    readContract(wagmiConfig, { chainId: dep.chainId, address: stock.token as Address, abi: erc20Abi, functionName: "totalSupply" }),
  ]);
  return { reserve, supply };
}
