"use client";
// INSTANT MODE: fired orders execute on their own, like pump.fun, with no key on any server.
//
// The trading wallet is derived from ONE signature of the user's own wallet over a fixed message (the copytrade pattern):
// the same wallet comes back every time they sign again, on any device, and its key lives only in this tab's memory
// (never storage, never a request). Orders placed in Instant mode are made BY the trading wallet, so its funds are
// what a fired order spends or sells. The executor below runs in the open tab: the moment an order fires (the server's
// event, or this tab's own check of a pushed price), the trading wallet signs the trade. Close the tab and Instant
// orders fall back to alerts: they still fire and notify, and execute the moment a tab is open and unlocked again.
//
// Exactly once, across tabs: each order executes under a Web Lock named after it, and the executed ids are recorded
// (ids only) before the trade is sent, so a second tab or a reload never trades the same order twice.
// Arc launcher tokens only (the trade is the launcher venue's buy / sell, the bundle's tested money path).
import { formatUnits, parseUnits, getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getBytecode, signMessage, readContract } from "wagmi/actions";
import { erc20Abi } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC } from "@/lib/chains";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import { INSTANT_CONTRACT_WALLET_REASON, INSTANT_MESSAGE, INSTANT_UNSTABLE_SIGNATURE_REASON, instantSecretOf, instantWalletKind } from "@/lib/instantKey";
export { INSTANT_MESSAGE, instantSecretOf };

export const INSTANT_CHAIN = "arc-mainnet";
export interface InstantWallet { owner: Address; address: Address; secret: Hex }
const G = globalThis as { __unipadInstant?: Map<string, InstantWallet> };
const wallets = (G.__unipadInstant ??= new Map());
const EVENT = "unipad:instant";
const emit = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT)); };
export const INSTANT_EVENT = EVENT;

/** Open the trading wallet: one signature of the owner's wallet (no popup after that while the tab stays open). */
export async function openInstantWallet(owner: Address, chainId: number = ARC_MAINNET_CHAIN_ID): Promise<InstantWallet> {
  const k = owner.toLowerCase();
  const have = wallets.get(k);
  if (have) return have;
  // Guard 1: only a wallet that signs with its own key (a plain or EIP-7702 delegated EOA), never a contract wallet.
  const code = await getBytecode(wagmiConfig, { address: owner, chainId: chainId as number }).catch(() => undefined);
  if (instantWalletKind(code) === "contract") throw new Error(INSTANT_CONTRACT_WALLET_REASON);
  // Guard 2: on first enable in this tab, sign twice: a wallet whose two signatures differ would lose its trading wallet on reload.
  const signature = await signMessage(wagmiConfig, { account: owner, message: INSTANT_MESSAGE });
  const again = await signMessage(wagmiConfig, { account: owner, message: INSTANT_MESSAGE });
  if (again.toLowerCase() !== signature.toLowerCase()) throw new Error(INSTANT_UNSTABLE_SIGNATURE_REASON);
  const secret = instantSecretOf(signature);
  const w: InstantWallet = { owner: getAddress(owner), address: privateKeyToAccount(secret).address, secret };
  wallets.set(k, w);
  emit();
  return w;
}
export const instantWallet = (owner?: string | null): InstantWallet | null => (owner ? wallets.get(owner.toLowerCase()) ?? null : null);
/** Lock it again (forget the key in this tab). Orders stay armed and fire as alerts. */
export function closeInstantWallet(owner: string): void { wallets.delete(owner.toLowerCase()); emit(); }
/** Sign as the trading wallet (its order capability: no popup). */
export const instantSigner = (w: InstantWallet) => (message: string) => privateKeyToAccount(w.secret).signMessage({ message });

// ---- exactly-once bookkeeping (order ids only) ----
const DONE_KEY = "unipad.instant.done";
function loadDone(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(DONE_KEY) || "{}") as Record<string, number>; } catch { return {}; }
}
function markDone(id: string) {
  try {
    const d = loadDone();
    d[id] = Date.now();
    const cut = Date.now() - 7 * 86_400_000;
    for (const [k, v] of Object.entries(d)) if (v < cut) delete d[k];
    localStorage.setItem(DONE_KEY, JSON.stringify(d));
  } catch { /* storage off: the in-memory set below still holds for this tab */ }
}
const doneHere = new Set<string>();
/** DCA rounds execute once per round: the key carries the round number. */
export const execKey = (o: ConditionOrder) => (o.kind === "dca" && o.dca ? `${o.id}#${o.dca.done}` : o.id);
export const alreadyExecuted = (key: string) => doneHere.has(key) || key in loadDone();

async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  const locks = (typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined);
  if (!locks) return fn();
  return locks.request(name, { ifAvailable: true }, async (lock) => (lock ? fn() : null));
}

export interface InstantFill { id: string; ok: boolean; note: string; ms: number }
/** Execute one fired order from the trading wallet. Resolves null when another tab (or an earlier run) has it. */
export async function executeInstant(w: InstantWallet, o: ConditionOrder, feeBps: number, firedAt: number): Promise<InstantFill | null> {
  const key = execKey(o);
  if (alreadyExecuted(key)) return null;
  return withLock(`unipad-instant:${key}`, async () => {
    if (alreadyExecuted(key)) return null;
    // Recorded BEFORE sending: a crash mid-trade must not trade it again on reload (at most once; the result shows).
    doneHere.add(key);
    markDone(key);
    const { buyFromWallet, sellFromWallet, walletBalance, OWN_BUY_GAS_RESERVE } = await import("@/lib/client/arcWalletBundle");
    const token = getAddress(o.token);
    const acct = { address: w.address, secret: w.secret };
    try {
      if (o.side === "sell") {
        const dec = Number(await readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: token, abi: erc20Abi, functionName: "decimals" }));
        const bal = await walletBalance(token, w.address);
        const want = parseUnits(String(o.amount), dec);
        const amt = want < bal ? want : bal;
        if (amt <= 0n) return { id: o.id, ok: false, note: `No $${o.symbol} in the trading wallet to sell.`, ms: Date.now() - firedAt };
        await sellFromWallet(token, acct, amt, feeBps, BigInt(o.slippageBps || 300));
      } else {
        const bal = await walletBalance(getAddress(ARC_MAINNET_USDC), w.address);
        const free = bal > OWN_BUY_GAS_RESERVE ? bal - OWN_BUY_GAS_RESERVE : 0n;
        const want = parseUnits(String(o.amount), 6);
        const amt = want < free ? want : free;
        if (amt <= 0n) return { id: o.id, ok: false, note: "Not enough USDC in the trading wallet (it keeps 0.05 for gas).", ms: Date.now() - firedAt };
        await buyFromWallet(token, acct, amt, feeBps, BigInt(o.slippageBps || 300));
      }
      return { id: o.id, ok: true, note: `${o.side === "sell" ? "Sold" : "Bought"} $${o.symbol}`, ms: Date.now() - firedAt };
    } catch (e) {
      return { id: o.id, ok: false, note: (e as Error)?.message?.slice(0, 160) || "Trade failed.", ms: Date.now() - firedAt };
    }
  });
}

// ---- TWAP slices through the chain's own one-wallet trade (lib/client/bundle/<chain>Adapter.ts) ----
/** Chains where an Instant TWAP slice executes by itself (EVM: the same trading wallet on each). */
export const INSTANT_TWAP_CHAINS = new Set(["arc-mainnet", "elysium-mainnet", "base-mainnet", "bsc-mainnet", "robinhood", "monad-mainnet"]);
/** Chains whose Instant slices trade through the PAD path (lib/client/exec.ts tradeClient, signed in the tab through
 *  lib/client/localWriteGuard.ts): KyberSwap has no route for UniPad's own pad tokens there. Fork-proven 2026-11-12
 *  (scripts/twap-pad-fork.test.mjs: Robinhood and Monad, 3-slice buy + 2-slice sell each, receipt-verified). */
export const PAD_PATH_CHAINS = new Set(["robinhood", "monad-mainnet"]);
/** Chains whose Instant TWAP is held until it has its own passing fork run (wallet mode meanwhile; the ticket says so). */
export const INSTANT_TWAP_SOON = new Set<string>();
/** Why Instant TWAP isn't offered there (measured 2026-11-11 from prod's IP: KyberSwap has no route, buy or sell, for
 *  UniPad's own pad tokens on Robinhood and Monad, and the pad's own trade path signs with the connected wallet only). */
export const INSTANT_TWAP_SOON_REASON = "UniPad's tokens here trade on the pad, which the in-tab trading wallet can't sign for yet, and the aggregator it uses has no route for them";
/** A route provider refusing (KyberSwap's public API rate-limits per IP: 403 / 429 / "Forbidden"): not a failed slice. */
export const isRouteBusy = (note: string) => /no route: (forbidden|too many)|route build failed: (forbidden|too many)|\b(403|429)\b|rate.?limit/i.test(note);
const busyTries = new Map<string, number>();
/** A route-busy slice: release it and say when to try again (15 s, 30 s, 60 s, then every 2 min), within its late window. */
export function sliceBusy(key: string): number {
  const n = (busyTries.get(key) ?? 0) + 1;
  busyTries.set(key, n);
  doneHere.delete(key);
  try { const d = loadDone(); delete d[key]; localStorage.setItem(DONE_KEY, JSON.stringify(d)); } catch { /* storage off */ }
  return Date.now() + Math.min(15_000 * 2 ** (n - 1), 120_000);
}
export const busyAttempts = (key: string) => busyTries.get(key) ?? 0;
/** Gas each chain's trading wallet keeps back on a buy (the chain's quote units: Arc USDC 6 dp, else 18 dp native): a few
 *  swaps' worth at that chain's usual gas (an approve + swap + fee transfer on the first sell). */
const BUY_RESERVE: Record<string, bigint> = {
  "arc-mainnet": 50_000n, "elysium-mainnet": 2n * 10n ** 15n,
  "base-mainnet": 3n * 10n ** 14n, "bsc-mainnet": 2n * 10n ** 15n,
  "robinhood": 3n * 10n ** 14n, "monad-mainnet": 5n * 10n ** 17n,
};
const failures = new Map<string, number>();
/** A failed slice may retry once (its key is released); the second failure is final (the caller skips it). */
export function sliceFailed(key: string): boolean {
  const n = (failures.get(key) ?? 0) + 1;
  failures.set(key, n);
  if (n >= 2) return true;
  doneHere.delete(key);
  try { const d = loadDone(); delete d[key]; localStorage.setItem(DONE_KEY, JSON.stringify(d)); } catch { /* storage off */ }
  return false;
}

export type SliceRun = { ok: true; hash: string; ms: number } | { ok: false; note: string; ms: number };
/** One TWAP slice from the trading wallet, exactly once per round across tabs (null: another tab or run has it). */
export async function executeSliceInstant(w: InstantWallet, o: ConditionOrder, feeBps: number, dueAt: number): Promise<SliceRun | null> {
  const key = execKey(o);
  if (alreadyExecuted(key)) return null;
  return withLock(`unipad-instant:${key}`, async () => {
    if (alreadyExecuted(key)) return null;
    doneHere.add(key);
    markDone(key);
    const ms = () => Date.now() - dueAt;
    try {
      const { loadAdapter } = await import("@/lib/client/bundle/registry");
      const ad = await loadAdapter(o.chain);
      const [bal] = await ad.readBalances(o.token, [w.address]);
      if (!bal?.ok) return { ok: false, note: "Couldn't read the trading wallet's balance.", ms: ms() };
      let amount: bigint;
      let tokenDecimals = 18;
      if (o.side === "sell") {
        const t = await ad.resolveToken(o.token);
        if ("error" in t) return { ok: false, note: t.error, ms: ms() };
        tokenDecimals = t.decimals;
        const want = parseUnits(String(o.amount), t.decimals);
        amount = want < bal.tokens ? want : bal.tokens;
        if (amount <= 0n) return { ok: false, note: `No $${o.symbol} left in the trading wallet to sell.`, ms: ms() };
      } else {
        const reserve = BUY_RESERVE[o.chain] ?? 2n * 10n ** 15n;
        const free = bal.quote > reserve ? bal.quote - reserve : 0n;
        const want = parseUnits(String(o.amount), ad.limits.quoteDecimals);
        amount = want < free ? want : free;
        if (amount <= 0n) return { ok: false, note: `Not enough ${ad.limits.quoteSymbol} in the trading wallet (it keeps some for gas).`, ms: ms() };
      }
      if (PAD_PATH_CHAINS.has(o.chain)) {
        // The pad path: the same tradeClient the token page signs with the connected wallet (fresh reads, its own minOut,
        // the app fee), signed here by the in-tab key. Its receipt is already checked inside tradeClient; the server checks
        // it again before the slice counts.
        const [{ tradeClient, invalidateQuoteCache }, { localWriteGuard }, { getChain }] = await Promise.all([import("@/lib/client/exec"), import("@/lib/client/localWriteGuard"), import("@/lib/chains")]);
        const human = formatUnits(amount, o.side === "sell" ? tokenDecimals : ad.limits.quoteDecimals);
        const r = await tradeClient(o.chain, o.token, o.side, human, { slippageBps: o.slippageBps || 300, guard: localWriteGuard(getChain(o.chain).chainId, w.secret) });
        invalidateQuoteCache(o.token);
        return { ok: true, hash: r.txHash, ms: ms() };
      }
      const [leg] = await ad.trade({ token: o.token, side: o.side, legs: [{ wallet: { address: w.address, secret: w.secret }, amount }], feeBps, slipBps: o.slippageBps || 300 });
      // The adapter's own landing confirmation (Elysium: ElysPad's settled(), its sends go straight to the sequencer) before
      // the hash goes to the server's receipt check.
      if (leg?.phase === "done" && leg.hash) { await ad.settled?.([w.address]).catch(() => {}); return { ok: true, hash: leg.hash, ms: ms() }; }
      return { ok: false, note: leg?.note || "The slice's swap didn't land.", ms: ms() };
    } catch (e) {
      return { ok: false, note: (e as Error)?.message?.slice(0, 160) || "Slice failed.", ms: ms() };
    }
  });
}

// ---- can the trading wallet's route trade this token at all? (the KyberSwap chains) ----
/** A route provider that has no route for the token (not "busy"): every slice would fail the same way. */
export const isNoRoute = (note: string) => /route not found|no route: (?!forbidden|too many)/i.test(note);
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const routeChecked = new Map<string, "ok" | "none">();
/** On the KyberSwap chains (evmAdapter's route), probe a small buy AND a one-token sell before offering Instant: UniPad's
 *  own curve tokens can have no aggregator route (Robinhood's answered "route not found", 2026-11-11), and an Instant TWAP
 *  on such a token would skip every slice. "busy" = the API refused (rate limit): ask again later, never cached.
 *  Chains whose trade isn't KyberSwap (Arc, Elysium) answer "ok" (their own venue checks apply). */
export async function instantRouteCheck(chain: string, token: string, decimals: number): Promise<"ok" | "none" | "busy"> {
  // The pad-path chains: the route is the pad itself; a read-only quote through it says whether it can trade the token.
  if (PAD_PATH_CHAINS.has(chain)) {
    const k = `${chain}|${token.toLowerCase()}`;
    const had = routeChecked.get(k);
    if (had) return had;
    const { quoteTrade } = await import("@/lib/client/exec");
    const ok = await quoteTrade(chain, token, "buy", "0.0001", true).then(() => true, () => false);
    routeChecked.set(k, ok ? "ok" : "none");
    return ok ? "ok" : "none";
  }
  const { KYBER_SLUG } = await import("@/lib/bundle/specs/evm");
  const slug = KYBER_SLUG[chain];
  if (!slug) return "ok";
  const k = `${chain}|${token.toLowerCase()}`;
  const had = routeChecked.get(k);
  if (had) return had;
  const base = `https://aggregator-api.kyberswap.com/${slug}/api/v1/routes`;
  const one = async (tokenIn: string, tokenOut: string, amountIn: bigint): Promise<"ok" | "none" | "busy"> => {
    try {
      const r = await fetch(`${base}?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "unipad", accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
      const j = (await r.json().catch(() => null)) as { message?: string; data?: { routeSummary?: { amountOut?: string } } } | null;
      if (j?.data?.routeSummary && BigInt(j.data.routeSummary.amountOut ?? "0") > 0n) return "ok";
      if (r.status === 429 || r.status === 403 || /forbidden|too many/i.test(String(j?.message))) return "busy";
      return "none";
    } catch { return "busy"; }
  };
  const buy = await one(NATIVE, token, 10n ** 15n);
  if (buy !== "ok") { if (buy === "none") routeChecked.set(k, "none"); return buy; }
  const sell = await one(token, NATIVE, 10n ** BigInt(Math.max(0, decimals)));
  if (sell !== "busy") routeChecked.set(k, sell);
  return sell;
}
