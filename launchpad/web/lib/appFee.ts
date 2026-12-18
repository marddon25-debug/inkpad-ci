// THE APP'S OWN SWAP FEE: 0.3% by default of every trade a user makes THROUGH this app, on every
// chain. The platform owner sets it at runtime - the durable store in lib/server/platformSettings.ts
// (web dashboard at /dev/owner), or APP_FEE_BPS (server env) as the fallback - read per request,
// cap 10%; the browser fetches it once per session from /api/fee-model?app=1 and falls back to 0.3%.
//
// One number, imported by every trading path (scripts/app-fee.test.mjs checks each one does), so
// the rate can never drift between the token page, the bundle tool, the bridge buy, the terminal
// and the other chains. It is the APP fee, and it is a different thing from a launch's ON-CHAIN
// platform fee (the 0-6% a token of ours pays on any app, set in the contract at launch):
//
//   app fee       0.3%, charged by THIS app on the trades it builds. Shown as its own quote line.
//   on-chain fee  whatever the venue/token charges in-contract. Shown as a separate line.
//
// Where the two meet, the app fee is charged ON TOP of the on-chain one (the owner's call: "0.3%
// from each swap"), with ONE exception: a trade on the pad's own bonding CURVE contract, which
// already takes the protocol fee in-contract. Bundles are not that exception: a bundle is the
// app's product (the bundler contract takes `feeBps` as an argument), so it pays 0.3% too.
//
// Where a deployed contract fixes its own fee (ArcSwapRouter/CappedSwapRouter at 50 bps, the
// LaunchRouter's immutable platformFeeBps, the Move/Soroban/NEAR pads), the app cannot change
// that number without a new deployment; those are listed in the fee inventory, not faked here.
//
// Pure and dependency-free: the node tests load it as-is, and the server and the browser share it.

/** The default rate, 0.3% in bps: what every path uses until the live value is known, and
 *  what an unset or invalid APP_FEE_BPS falls back to. */
export const APP_FEE_DEFAULT_BPS = 30;
/** Hard ceiling on the app fee, whatever the operator sets: 10%. A larger setting is clamped.
 *  Raised from 1% (2026-10-22) when the owner gained a runtime dashboard to set platform fees. */
export const APP_FEE_MAX_BPS = 1000;

/** Parse an operator setting (env string, JSON number) into a rate in bps. A whole number from
 *  0 to APP_FEE_MAX_BPS is taken as is; a larger one is clamped to the cap; anything else
 *  (unset, empty, negative, fractional, text) is the default. Never throws. */
export function parseAppFeeBps(raw: unknown): number {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0) return APP_FEE_DEFAULT_BPS;
    return Math.min(raw, APP_FEE_MAX_BPS);
  }
  if (typeof raw !== "string") return APP_FEE_DEFAULT_BPS;
  const s = raw.trim();
  if (!/^\d{1,6}$/.test(s)) return APP_FEE_DEFAULT_BPS;
  return Math.min(Number(s), APP_FEE_MAX_BPS);
}

/** SERVER: the operator's rate, read from `APP_FEE_BPS` at the moment of the call (so a changed
 *  secret applies on the next request after the machine restarts, with no new build). Not a
 *  NEXT_PUBLIC_ variable on purpose: the browser learns it from /api/fee-model?app=1. */
export function appFeeBpsFromEnv(): number {
  try {
    return parseAppFeeBps(process.env.APP_FEE_BPS);
  } catch {
    return APP_FEE_DEFAULT_BPS;
  }
}

/**
 * THE LIVE RATE, in bps. Every trading path imports this binding (or the helpers below, whose
 * default argument reads it at call time), so one update reaches all of them.
 *
 * It is an ES module LIVE binding: `setAppFeeBps` reassigns it here and every importer sees the
 * new value on its next read. On the server it starts from APP_FEE_BPS; in the browser it starts
 * at the default and is replaced once per session by lib/client/appFeeLive.ts.
 */
export let APP_SWAP_FEE_BPS = typeof window === "undefined" ? appFeeBpsFromEnv() : APP_FEE_DEFAULT_BPS;

const listeners = new Set<() => void>();

/** The live rate (same as reading APP_SWAP_FEE_BPS). */
export function getAppFeeBps(): number {
  return APP_SWAP_FEE_BPS;
}

/** Replace the live rate (parsed and capped like the env value). Returns the rate now in force. */
export function setAppFeeBps(raw: unknown): number {
  const next = parseAppFeeBps(raw);
  if (next !== APP_SWAP_FEE_BPS) {
    APP_SWAP_FEE_BPS = next;
    APP_SWAP_FEE_LABEL = bpsLabel(next);
    for (const l of listeners) {
      try { l(); } catch { /* a listener never blocks the update */ }
    }
  }
  return APP_SWAP_FEE_BPS;
}

/** Subscribe to rate changes (React's useSyncExternalStore shape). */
export function subscribeAppFee(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const DENOM = 10_000n;

/** Human label for a bps rate: 30 -> "0.3%", 100 -> "1%", 25 -> "0.25%". */
export function bpsLabel(bps: number): string {
  const b = Math.max(0, Math.round(bps));
  return `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;
}

/** The live rate as a label, "0.3%" by default. A live binding, updated with the rate. */
export let APP_SWAP_FEE_LABEL = bpsLabel(APP_SWAP_FEE_BPS);

/** The fee on `amount`, rounded DOWN so it can never exceed the stated rate. 0 for a
 *  non-positive amount or a non-positive / non-integer rate (fail closed: no fee, never a
 *  wrong one). A dust amount whose fee rounds to 0 simply pays none. */
export function appFeeOf(amount: bigint, bps: number = APP_SWAP_FEE_BPS): bigint {
  if (amount <= 0n || !Number.isInteger(bps) || bps <= 0 || bps >= 10_000) return 0n;
  return (amount * BigInt(bps)) / DENOM;
}

/**
 * Split a GROSS input into the fee and the part that actually trades (a buy: the fee comes off
 * the input BEFORE the swap, so the venue prices `net` and the minimum-out is built from the
 * quote of `net`, never of `gross`). Throws when nothing would be left to trade.
 */
export function splitAppFee(gross: bigint, bps: number = APP_SWAP_FEE_BPS): { fee: bigint; net: bigint } {
  const fee = appFeeOf(gross, bps);
  const net = gross - fee;
  if (net <= 0n) throw new Error("This amount is too small to cover the app fee.");
  return { fee, net };
}

/**
 * What a SELL leaves the trader after the fee comes off the OUTPUT. The venue's minimum-out is
 * still the venue's own (gross) number, so the fee can never make the trade itself revert; this
 * is only what lands in the wallet once the fee is paid out of the proceeds.
 */
export function netOfAppFee(out: bigint, bps: number = APP_SWAP_FEE_BPS): bigint {
  return out - appFeeOf(out, bps);
}

/** A bundle's total cost with the fee ON TOP of what the legs spend (LaunchBundler semantics:
 *  `fee = total * feeBps / 10000`, sent alongside, never taken out of a leg). */
export function withAppFeeOnTop(total: bigint, bps: number = APP_SWAP_FEE_BPS): bigint {
  return total + appFeeOf(total, bps);
}

/** The largest leg total whose fee-on-top still fits in `budget` (the inverse of
 *  withAppFeeOnTop, rounded down so `withAppFeeOnTop(result) <= budget` always holds). */
export function maxSpendUnder(budget: bigint, bps: number = APP_SWAP_FEE_BPS): bigint {
  if (budget <= 0n) return 0n;
  if (!Number.isInteger(bps) || bps <= 0) return budget;
  let s = (budget * DENOM) / (DENOM + BigInt(bps));
  // The fee is floored, so the exact answer can sit a few units either side of the division.
  while (s > 0n && withAppFeeOnTop(s, bps) > budget) s -= 1n;
  while (withAppFeeOnTop(s + 1n, bps) <= budget) s += 1n;
  return s;
}

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
/** An EVM recipient, or null for anything unset, malformed or zero (fail closed: a fee sent to
 *  a wrong or zero address is unrecoverable, so a bad setting means NO fee, never a guess). */
export function evmFeeRecipient(raw: string | undefined | null): `0x${string}` | null {
  const s = String(raw ?? "").trim();
  if (!EVM_ADDR.test(s) || /^0x0{40}$/i.test(s)) return null;
  return s.toLowerCase() as `0x${string}`;
}

/** The operator's override for the EVM app-fee wallet. Unset = the trading pad's own on-chain
 *  `feeRecipient()` (the platform treasury that already collects the on-chain fee), which the
 *  callers read live. Referenced literally so Next inlines it into the browser bundle. */
export function appFeeRecipientEvmOverride(): `0x${string}` | null {
  return evmFeeRecipient(process.env.NEXT_PUBLIC_APP_FEE_RECIPIENT_EVM);
}
