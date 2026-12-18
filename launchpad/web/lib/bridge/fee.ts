// THE UNIFIED BRIDGE'S PLATFORM FEE — one source of truth for the platform fee the owner takes
// on EVERY bridge (1.1% today, set by NEXT_PUBLIC_BRIDGE_FEE_BPS — prod reads it from
// fly/starkpad.build.env, NOT .env.local), across all three engines (CCTP / Relay / LI.FI). One
// rate and one recipient live here so they can never drift between engines, and so a future owner dashboard
// can set them in a single place (the values are read from NEXT_PUBLIC_BRIDGE_FEE_* today, the
// same env the CCTP path already reads, so the three engines agree).
//
// Each engine takes the fee in its own native way, INSIDE the route, so "you receive" is always
// net of it and the fee is disclosed honestly on the quote line:
//   • CCTP  — a USDC transfer on the source chain before the burn (lib/cctp.ts, same env).
//   • Relay — the quote's own `appFees:[{recipient, fee}]` (fee in bps), taken by Relay's solver.
//   • LI.FI — the aggregator's integrator `fee` share (needs the integrator registered at
//             portal.li.fi with the fee wallet = the recipient below; gated by LIFI_FEE_INTEGRATOR).
//
// FAIL CLOSED everywhere: no valid recipient for the paying/destination VM => NO fee. A fee sent
// to a wrong or zero address is unrecoverable, so a bad setting means none, never a guess.
//
// Pure (only viem's address check): node tests load it as-is, and the server and browser share it.
import { isAddress as viemIsAddress } from "viem";

/** Relay origins where UniPad takes NO fee (owner 2026-11-09: "we wanna cut those fees" on the Elysium Instant exit).
 *  Relay itself already charges ~1.3% (its relayer-service fee for leaving Elysium) plus spread there: measured
 *  2026-11-09 at 10 HYPE, Elysium HYPE -> HyperEVM HYPE cost 2.70%, -> Base ETH 2.93%, Elysium USDC -> HyperEVM
 *  USDC 1.14%, against 0.85% for HyperEVM HYPE -> Base ETH. Our 1.1% on top made it ~3.8%. */
export const RELAY_FEE_FREE_ORIGINS: ReadonlySet<number> = new Set([99901]);
/** The UniPad fee row's text on a fee-free route. */
export const BRIDGE_FEE_FREE_ROUTE_LABEL = "0 (none on Elysium exits)";

/** What the quote shows in place of the fee when it is waived for the owner's wallets (lib/bridge/feeWaiver.ts). */
export const BRIDGE_FEE_WAIVED_LABEL = "0 (fee wallet)";

/** The default rate, 1.10% in bps (raised from 1.00% on 2026-10-29) — what every engine uses unless
 *  the operator overrides it (prod sets it to 110 explicitly in fly/starkpad.build.env). Kept in
 *  step with lib/cctp.ts DEFAULT_BRIDGE_FEE_BPS so CCTP and Relay/LI.FI never disagree on the
 *  default if env is unset. No UI text states the rate: everything reads bridgeFeeLabel(). */
export const BRIDGE_FEE_DEFAULT_BPS = 110;
/** A hard ceiling this app will never quote past, whatever the operator sets. */
export const BRIDGE_FEE_MAX_BPS = 500;

/** The referrer's share of the platform fee — the product promise, one number for BOTH trades
 *  and bridges: whoever sent the user earns this percent of the fee the user generates. The
 *  bridge rate (bps of volume) and the trade rate (percent of the app fee) are both DERIVED from
 *  this and the live fee, so the ledger can never drift from what the UI promises. */
export const REFERRAL_FEE_SHARE_PCT = 20;
/** The referral offer in one plain sentence, the same everywhere it is shown (owner 2026-11-03: "make it clearer"). */
export const REFERRAL_HEADLINE = `Earn ${REFERRAL_FEE_SHARE_PCT}% of the fees paid by everyone you refer`;
/** How it works, one line: no cost to them, paid from our share of the fee. */
export const REFERRAL_HOW = `Share your link. When they trade, bridge or launch, ${REFERRAL_FEE_SHARE_PCT}% of the fee goes to you. They pay nothing extra.`;
/** The bridge referral rate as bps of the BRIDGED amount = REFERRAL_FEE_SHARE_PCT of the LIVE
 *  fee. Derived, never hard-coded: at the live 1.1% fee this is 22 bps (0.22% of volume = 20% of the
 *  fee); at 1% it was 20 bps, at 2% it would be 40 bps. The server credits with this and the browser quotes it — one source. */
export function bridgeReferralBps(feeBps: number = bridgeFeeBps()): number {
  if (!(feeBps > 0)) return 0;
  return Math.round((feeBps * REFERRAL_FEE_SHARE_PCT) / 100);
}

/** The TRADE referral rate as bps of the traded volume = REFERRAL_FEE_SHARE_PCT of the live app
 *  fee: 6 bps at a 0.3% fee, 20 bps at 1%. Not rounded - a fractional bps is still exactly 20%. */
export function tradeReferralBps(appFeeBps: number): number {
  if (!(appFeeBps > 0) || !Number.isFinite(appFeeBps)) return 0;
  return (appFeeBps * REFERRAL_FEE_SHARE_PCT) / 100;
}

/** Referral earnings are paid out once a referrer has accrued at least this much (USD / USDC). */
export const REFERRAL_MIN_PAYOUT_USD = 10;
/** Total owed across assets, treating stablecoin/USDC rewards as USD (the rewards are ~all USDC). */
export const referralOwedUsd = (owed: Record<string, number> | undefined): number =>
  Object.values(owed || {}).reduce((a, b) => a + (b > 0 ? b : 0), 0);
/** Has this ledger reached the payout minimum? */
export const referralPayable = (owed: Record<string, number> | undefined): boolean =>
  referralOwedUsd(owed) >= REFERRAL_MIN_PAYOUT_USD;

const HEX40 = /^0x[0-9a-fA-F]{40}$/;
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Parse an operator setting (env string or number) into a rate in bps. Unset => the default;
 *  a whole number in [0, MAX] is taken as is; anything else (garbage, negative, out of range)
 *  falls back to the default rather than silently charging a wrong amount. Never throws. */
export function parseBridgeFeeBps(raw: unknown): number {
  if (raw === undefined || raw === null) return BRIDGE_FEE_DEFAULT_BPS;
  const s = typeof raw === "number" ? String(raw) : String(raw).trim();
  if (s === "") return BRIDGE_FEE_DEFAULT_BPS;
  if (!/^\d{1,6}$/.test(s)) return BRIDGE_FEE_DEFAULT_BPS;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > BRIDGE_FEE_MAX_BPS) return BRIDGE_FEE_DEFAULT_BPS;
  return n;
}

/** The live rate in bps, read from env at call time (so a changed secret applies next request). */
export function bridgeFeeBps(): number {
  return parseBridgeFeeBps(process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS);
}

/** An EVM fee recipient, or null for anything unset, malformed, or zero (fail closed). A
 *  mixed-case value carries an EIP-55 checksum and must pass it — one wrong character that still
 *  leaves 40 hex digits would send the fee forever to an address nobody controls. */
export function bridgeFeeRecipientEvm(raw?: string | null): `0x${string}` | null {
  const s = String(raw ?? "").trim();
  if (!HEX40.test(s) || /^0x0{40}$/i.test(s)) return null;
  if (/[A-F]/.test(s) && !viemIsAddress(s, { strict: true })) return null;
  return s.toLowerCase() as `0x${string}`;
}

/** The platform's EVM fee wallet (the "4444" owner wallet), from env. null = no fee (fail closed). */
export function bridgeFeeRecipient(): `0x${string}` | null {
  return bridgeFeeRecipientEvm(process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT);
}

/** A Solana fee recipient, or null. Only a well-formed base58 address is accepted (fail closed);
 *  unset means no fee is taken on a transfer whose destination VM is Solana. */
export function bridgeFeeRecipientSol(raw?: string | null): string | null {
  const s = String(raw ?? "").trim();
  return SOL_ADDR.test(s) ? s : null;
}

/** The platform's Solana fee wallet, from env (optional). */
export function bridgeFeeRecipientSolana(): string | null {
  return bridgeFeeRecipientSol(process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT_SOL);
}

/** Human label for the live rate: 110 -> "1.1%", 100 -> "1%", 30 -> "0.3%", 25 -> "0.25%". */
export function bridgeFeeLabel(bps: number = bridgeFeeBps()): string {
  const b = Math.max(0, Math.round(bps));
  return `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;
}

/** A referrer's cut expressed as a SHARE OF THE FEE, e.g. "20%" when the referral rate is 20 bps
 *  of volume and the live fee is 100 bps. The payer's fee is never advertised in the UI; the only
 *  place "fees" appear is here, as the referrer's earnings — so this is the one honest number the
 *  referral panel shows. Rounded to a whole percent. "0%" when there is no fee (nothing to share). */
export function bridgeReferralShareLabel(referralBps: number, feeBps: number = bridgeFeeBps()): string {
  if (!(feeBps > 0) || !(referralBps > 0)) return "0%";
  return `${Math.round((referralBps / feeBps) * 100)}%`;
}

/** The fee on a raw amount, rounded DOWN so it can never exceed the stated rate. 0 for a
 *  non-positive amount or a non-positive / out-of-range rate (fail closed). */
export function bridgeFeeOf(amount: bigint, bps: number = bridgeFeeBps()): bigint {
  if (amount <= 0n || !Number.isInteger(bps) || bps <= 0 || bps > BRIDGE_FEE_MAX_BPS) return 0n;
  return (amount * BigInt(bps)) / 10_000n;
}

/**
 * Relay's native `appFees` for a transfer. The recipient is ALWAYS the EVM "4444" wallet: Relay
 * REQUIRES the app-fee recipient to be a valid EVM address (verified live 2026-10-23: a Solana
 * recipient is rejected with "App Fee recipient must be a valid EVM address"). Relay collects the
 * fee in the origin's currency and settles it to this EVM address itself, so this works for EVERY
 * route — EVM origin and Solana origin alike. Returns undefined (no appFees) when the fee is waived
 * (`waived`: lib/bridge/feeWaiver.ts, an owner wallet sending to an owner wallet), the rate is 0, or
 * no valid EVM recipient is configured (fail closed). `fee` is the rate in bps (fee "100" => 1%).
 */
export function relayAppFees(waived = false): { recipient: string; fee: string }[] | undefined {
  if (waived) return undefined;
  const bps = bridgeFeeBps();
  if (bps <= 0) return undefined;
  const recipient = bridgeFeeRecipient(); // Relay requires an EVM address for the app fee, always
  if (!recipient) return undefined;
  return [{ recipient, fee: String(bps) }];
}

/** LI.FI's integrator string for FEE COLLECTION. The fee only lands when this integrator is
 *  registered at portal.li.fi with its fee wallet set to the recipient above; until then LI.FI
 *  answers code 1011 and the proxy retries without the fee (so bridging never breaks). Unset =>
 *  no fee is attempted on LI.FI. Server-only env (not NEXT_PUBLIC): it names account config. */
export function lifiFeeIntegrator(): string | null {
  const s = String(process.env.LIFI_FEE_INTEGRATOR ?? "").trim();
  return s || null;
}

/** LI.FI's integrator `fee` share (0..1), e.g. 0.01 for 1%. 0 when the rate is 0 or no fee
 *  integrator is configured, or when the fee is waived for the owner (so no fee param is sent). */
export function lifiFeeShare(waived = false): number {
  if (!lifiFeeIntegrator() || waived) return 0;
  const bps = bridgeFeeBps();
  return bps > 0 ? bps / 10_000 : 0;
}
