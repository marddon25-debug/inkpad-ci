// Sui wallet bundle: the PURE half (no wallet, no network) of the /bundle?chain=sui desk.
//
// Burner wallets are DERIVED from a signature the connected Sui wallet makes over a fixed message:
//   seed      = sha256("unipad-sui-bundle-seed-v1" ‖ serialized signature bytes)
//   key(m, i) = sha256("unipad-sui-bundle-v1" ‖ seed ‖ market id (32 bytes) ‖ u32be(i))  -> Ed25519
// so every market gets its own set, the same wallet re-derives the same burners next year, and the
// platform stores nothing (keys live only in the tab's memory). Ed25519 signatures are deterministic
// (RFC 8032), as are the wallets' secp256k1/r1 ones (RFC 6979); zkLogin, passkey and multisig
// signatures are NOT repeatable, so they are refused instead of deriving wallets that never come back.
//
// The rest: sizing (equal / random / manual), the fund+buy cost plan (per-burner gas reserve, app
// fee, network gas bound), sell sizing, the worst-case minimum for N sells broadcast in parallel, a
// bounded parallel runner, and the chart rows a bulk buy leaves. scripts/sui-wallet-bundle.test.mjs.
import { sha256 } from "viem";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { fromBase64, normalizeSuiAddress } from "@mysten/sui/utils";
import { evenSplit, rng } from "../bundle/plan";
import { appFeeOf } from "../appFee";
import { localQuoteBuy, localQuoteSell, suiBundleGas, withSlippage, SUI_MAX_BUNDLE, type SuiCurveState } from "../move/suiLaunchpad";

/** Fixed forever: changing one character changes every user's derived wallets. */
export const SUI_BUNDLE_DERIVE_MESSAGE =
  "UniPad Sui bundle wallets\n\nSign to access your Sui bundle wallets. This signature derives the wallets your bundle buys use, and anyone with it controls those funds. Never share it. Signing costs nothing and sends no transaction.";

/** Most burners one desk manages (one fund+buy PTB; the bulk-buy cap is 200). */
export const SUI_DESK_MAX_WALLETS = 100;
/** SUI each burner keeps for its own later sell / sweep (0.01 SUI; a sell costs ~0.002-0.004). */
export const SUI_BURNER_GAS = 10_000_000n;
/** Parallel broadcasts from the tab (sells, sweeps). */
export const SUI_PARALLEL = 16;

const enc = new TextEncoder();
const SEED_TAG = enc.encode("unipad-sui-bundle-seed-v1");
const KEY_TAG = enc.encode("unipad-sui-bundle-v1");

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const hexBytes = (hex: string) => {
  const h = hex.replace(/^0x/, "");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** Signature flags whose signatures repeat for the same message: ED25519 (0), Secp256k1 (1), Secp256r1 (2). */
const REPEATABLE_FLAGS = new Set([0, 1, 2]);

/** The seed from a wallet's serialized signature (base64 flag ‖ sig ‖ pubkey) over the message. */
export function suiBundleSeed(serializedSignature: string): Uint8Array {
  let bytes: Uint8Array;
  try { bytes = fromBase64(serializedSignature); } catch { throw new Error("The wallet returned an unreadable signature."); }
  if (bytes.length < 65) throw new Error("The wallet returned an unreadable signature.");
  if (!REPEATABLE_FLAGS.has(bytes[0])) {
    throw new Error("This wallet signs with zkLogin, a passkey or multisig, whose signatures change every time, so its bundle wallets could never be recovered. Use a key-based Sui wallet (Slush, Phantom, Suiet…) for the bundle desk.");
  }
  return sha256(concat(SEED_TAG, bytes), "bytes");
}

/** Burner #index's 32-byte Ed25519 secret for `market`. */
export function deriveSuiBundleSecret(seed: Uint8Array, market: string, index: number): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("bad seed");
  if (!Number.isInteger(index) || index < 0 || index > 0xffff_ffff) throw new Error("bad index");
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(market)) throw new Error("bad market id");
  const idx = new Uint8Array(4);
  new DataView(idx.buffer).setUint32(0, index, false);
  return sha256(concat(KEY_TAG, seed, hexBytes(normalizeSuiAddress(market)), idx), "bytes");
}

export interface SuiBurner { index: number; address: string; keypair: Ed25519Keypair }

/** Burners 0..count-1 for `market` (capped at SUI_DESK_MAX_WALLETS). */
export function deriveSuiBundleWallets(seed: Uint8Array, market: string, count: number): SuiBurner[] {
  const n = Math.max(0, Math.min(Math.floor(count) || 0, SUI_DESK_MAX_WALLETS));
  return Array.from({ length: n }, (_, index) => {
    const keypair = Ed25519Keypair.fromSecretKey(deriveSuiBundleSecret(seed, market, index));
    return { index, address: keypair.toSuiAddress(), keypair };
  });
}

/** A short public fingerprint of a seed (to notice a wallet whose signatures did not repeat). */
export const seedFingerprint = (seed: Uint8Array) => sha256(concat(enc.encode("fp"), seed)).slice(2, 18);

// ─── sizing ──────────────────────────────────────────────────────────────────────────────────────

export type SuiSizing = "equal" | "random" | "manual";

export const sizeEqual = (total: bigint, n: number): bigint[] => evenSplit(total, n);

/** `total` over `n` wallets with weights uniform in [1 - spread, 1 + spread] (spread 0..0.9),
 *  deterministic in `seed`; sums to `total` exactly, every wallet > 0 when total >= n. */
export function sizeRandom(total: bigint, n: number, seed: number, spread = 0.5): bigint[] {
  if (n <= 0) return [];
  const s = Math.min(0.9, Math.max(0, spread));
  const r = rng(seed);
  const w = Array.from({ length: n }, () => BigInt(Math.round((1 - s + 2 * s * r()) * 1_000_000)));
  const sum = w.reduce((a, b) => a + b, 0n);
  const out = w.map((x) => (total * x) / sum);
  let rem = total - out.reduce((a, b) => a + b, 0n);
  for (let i = 0; rem > 0n; i = (i + 1) % n) { out[i] += 1n; rem -= 1n; }
  return out;
}

/** Manual per-wallet amounts (SUI text) -> MIST; null where a line is not a positive amount. */
export function sizeManual(lines: string[], decimals = 9): (bigint | null)[] {
  return lines.map((t) => {
    const s = t.trim();
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    const [w, f = ""] = s.split(".");
    if (f.length > decimals) return null;
    const v = BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
    return v > 0n ? v : null;
  });
}

// ─── fund + buy cost ─────────────────────────────────────────────────────────────────────────────

export interface SuiFundBuyPlan {
  wallets: number;
  totalPayments: bigint; // split into the buy legs
  gasEach: bigint;
  gasTotal: bigint; // left in the burners for their own sells / sweeps
  appFee: bigint; // on top (older packages) or inside the payments (app-fee entries)
  appFeeOnTop: boolean;
  onchainFee: bigint; // the market's trade fee inside the payments (creator + platform)
  networkGasMax: bigint; // the fund+buy PTB's gas bound (probe); actual is far lower
  total: bigint; // what leaves the connected wallet, gas excluded
  problem: string | null;
}

/** What one fund+buy PTB costs. `appFeeInside`: the package takes the app fee inside each leg. */
export function planSuiFundBuy(p: { payments: bigint[]; gasEach?: bigint; appFeeBps: number; appFeeInside: boolean; feeBps: bigint; fundOnly?: boolean }): SuiFundBuyPlan {
  const n = p.payments.length;
  const gasEach = p.gasEach ?? SUI_BURNER_GAS;
  const totalPayments = p.fundOnly ? 0n : p.payments.reduce((a, b) => a + b, 0n);
  const gasTotal = p.fundOnly ? p.payments.reduce((a, b) => a + b, 0n) + gasEach * BigInt(n) : gasEach * BigInt(n);
  // On top: lib/move suiBundleAppFee = appFeeOf(sum of the legs' spend limits) = the payments.
  const appFee = p.fundOnly ? 0n : appFeeOf(totalPayments, p.appFeeBps);
  const appFeeOnTop = !p.appFeeInside && !p.fundOnly;
  const tradeBase = p.appFeeInside ? totalPayments - appFee : totalPayments;
  const onchainFee = p.fundOnly ? 0n : (tradeBase * p.feeBps + 9_999n) / 10_000n;
  let problem: string | null = null;
  if (!n) problem = "Pick how many wallets.";
  else if (n > SUI_DESK_MAX_WALLETS || n > SUI_MAX_BUNDLE) problem = `At most ${SUI_DESK_MAX_WALLETS} wallets.`;
  else if (!p.fundOnly && p.payments.some((x) => x <= 0n)) problem = "Every wallet needs an amount above 0.";
  else if (gasEach < 2_000_000n) problem = "Leave each wallet at least 0.002 SUI for gas.";
  return {
    wallets: n, totalPayments, gasEach, gasTotal, appFee, appFeeOnTop, onchainFee,
    networkGasMax: suiBundleGas(n) + 200_000_000n,
    total: totalPayments + gasTotal + (appFeeOnTop ? appFee : 0n),
    problem,
  };
}

// ─── sells ───────────────────────────────────────────────────────────────────────────────────────

/** Tokens to sell for `pct` (1..100) of `balance`; 100 sells exactly the balance. */
export function sellAmountFor(balance: bigint, pct: number): bigint {
  if (balance <= 0n || !(pct > 0)) return 0n;
  if (pct >= 100) return balance;
  return (balance * BigInt(Math.round(pct * 100))) / 10_000n;
}

/** The pool after selling `amount` (compute_sell: reserves move by the gross, fee paid out of it). */
function afterSell(s: SuiCurveState, amount: bigint): SuiCurveState {
  if (amount <= 0n) return s;
  const newT = s.vT + amount;
  const newN = (s.vN * s.vT + newT - 1n) / newT;
  return { ...s, vN: newN, vT: newT, realN: s.realN - (s.vN - newN) };
}

/** N sells sent at once land in any order: each wallet's minimum is its quote at the WORST order
 *  (every other sell of the batch first), minus slippage and the app fee. `expected` = its quote
 *  alone at today's state (the P&L figure). Throws when the batch would empty the pool. */
export function parallelSellMins(s: SuiCurveState, feeBps: bigint, amounts: bigint[], slippageBps: number, appFeeBps = 0): { expected: bigint[]; min: bigint[]; fee: bigint[] } {
  const total = amounts.reduce((a, b) => a + b, 0n);
  const net = (out: bigint) => out - (out * BigInt(appFeeBps)) / 10_000n;
  const expected: bigint[] = [], min: bigint[] = [], fee: bigint[] = [];
  for (const a of amounts) {
    if (a <= 0n) { expected.push(0n); min.push(0n); fee.push(0n); continue; }
    const alone = localQuoteSell(s, feeBps, a);
    const worst = localQuoteSell(afterSell(s, total - a), feeBps, a);
    expected.push(net(alone.suiOut));
    fee.push(alone.fee);
    const m = withSlippage(net(worst.suiOut), slippageBps);
    if (m <= 0n) throw new Error("That sell is too small to trade at this slippage setting.");
    min.push(m);
  }
  return { expected, min, fee };
}

/** Value of `tokens` if sold alone now (SUI after the trade fee); 0 when unquotable. */
export function tokenValue(s: SuiCurveState, feeBps: bigint, tokens: bigint): bigint {
  if (tokens <= 0n) return 0n;
  try { return localQuoteSell(s, feeBps, tokens).suiOut; } catch { return 0n; }
}

/** P&L on net invested (funded - withdrawn): holdings now minus what went in. */
export const suiPnl = (netInvested: bigint, sui: bigint, value: bigint) => sui + value - netInvested;

// ─── chart rows a bulk buy leaves ────────────────────────────────────────────────────────────────

export interface SuiLegFill { recipient: string; tokensOut: bigint; spend: bigint }

/** The bulk legs' fills in PTB order, each with the reserves it leaves (suiOptimisticRow inputs).
 *  suiIn / fee replay compute_buy (fee = ceil(spend x bps / 10^4)); graduating legs keep the quote. */
export function bulkFills(start: { vN: bigint; vT: bigint }, feeBps: bigint, legs: SuiLegFill[]): { before: { vN: bigint; vT: bigint }; suiIn: bigint; fee: bigint; tokens: bigint; recipient: string }[] {
  let vN = start.vN, vT = start.vT;
  return legs.map((l) => {
    const fee = (l.spend * feeBps + 9_999n) / 10_000n;
    const suiIn = l.spend - fee;
    const row = { before: { vN, vT }, suiIn, fee, tokens: l.tokensOut, recipient: l.recipient };
    vN += suiIn;
    vT -= l.tokensOut;
    return row;
  });
}

/** Local estimate for a buy of `payment` (display only; the PTB is priced by simulation). */
export function localBuyTokens(s: SuiCurveState, feeBps: bigint, payment: bigint): bigint {
  try { return localQuoteBuy(s, feeBps, payment).tokensOut; } catch { return 0n; }
}

// ─── bounded parallel runner ─────────────────────────────────────────────────────────────────────

/** Runs `fn` over `items` with at most `limit` in flight; settles every item (one failure never
 *  stops the others) and keeps input order in the results. */
export async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try { out[i] = { status: "fulfilled", value: await fn(items[i], i) }; }
      catch (reason) { out[i] = { status: "rejected", reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
