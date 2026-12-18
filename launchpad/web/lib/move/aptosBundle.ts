/** APTOS MULTI-WALLET BUNDLE BUYS (launchpad v3: create_v3 bundled legs + bundle_buy).
 *
 * Capacity, measured on an Aptos localnet whose on-chain gas schedule equals mainnet's entry for
 * entry (contracts/aptos/pad_launch_v3, 2026-10-15): the binding per-transaction cap is the
 * EXECUTION gas limit (max_execution_gas 9.2e9 internal units), not max_gas_amount or storage.
 *   - create_v3, every rule on + 500-address allowlist + opening buy: 247 fresh-recipient legs;
 *   - bundle_buy, worst case (non-creator payer, premium + max-buy + 500-address allowlist): 238;
 *   - bundle_buy by the creator / in the pool phase / graduating mid-bundle: 265 / 269 / 266.
 * The contract caps both at MAX_BUNDLE = 200 (~16% under the worst case); a fresh-recipient leg
 * costs ~5,370 gas units (mostly the recipient's new primary store), so 200 legs ≈ 1.1M units,
 * under the 2M max_gas_amount of a standard transaction.
 *
 * Re-quote: `aptosReplayBuys` is an exact port of plan_buy (curve_buy_premium / pool_buy_premium,
 * the sell-out cap and graduation_split), so a chunk is priced leg by leg against the market's
 * live state right before it is signed, then each leg's minimum is its quote less slippage.
 *
 * Rules (honest by construction, enforced on chain): bundle_buy's PAYER is the buyer the rules
 * see. The allowlist and the anti-snipe premium are the payer's, and the max-buy cap is ONE
 * per-transaction tally over all legs (spreading over recipients never lifts it); a new
 * transaction starts a new tally, exactly as for single buys. The creator is exempt, as in `buy`.
 *
 * Pure apart from the two read helpers (fetch), so node tests import it directly.
 */
import { aptosAddress, aptosBuyAppFee, aptosBuyTerms, aptosLaunchSplit, aptosEventIs, aptosView, type AptosBuyTerms, type AptosCommitted, type AptosLaunchpadConfig } from "./aptosLaunchpad";
import { MAX_BUNDLE_WALLETS, type BundleCapacity } from "../bundle/plan";

/** create_v3 / bundle_buy leg cap of the current contract (MAX_BUNDLE, `rule_limits().5`). */
export const APTOS_MAX_BUNDLE_LEGS = 200;
/** Measured hard caps (fresh recipients) behind APTOS_MAX_BUNDLE_LEGS. */
export const APTOS_MEASURED_CAP = { createV3: 247, bundleBuy: 238 } as const;
/** Measured gas units: a create_v3 without legs (rules + allowlist + opening buy) and one more fresh leg. */
export const APTOS_GAS = { createBase: 40_000, bulkBase: 6_000, perLeg: 5_400 } as const;
const MAX_GAS_AMOUNT = 2_000_000;
const BPS = 10_000n;
const U64_MAX = (1n << 64n) - 1n;
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** Legs per transaction for this deployment: `maxBundle` from rule_limits (null = unread -> the
 *  current contract's 200), never above the measured-safe 200. Follow-ups need bundle_buy. */
export function aptosBundleCapacity(maxBundle: number | null, hasBundleBuy: boolean): BundleCapacity {
  const legs = Math.max(0, Math.min(APTOS_MAX_BUNDLE_LEGS, MAX_BUNDLE_WALLETS, Math.floor(maxBundle ?? APTOS_MAX_BUNDLE_LEGS)));
  return { atLaunch: legs, perChunk: hasBundleBuy ? legs : 0 };
}

/** A max_gas_amount for a transaction with `legs` fresh-recipient legs (measured + 25%), <= 2M. */
export function aptosBundleGasLimit(kind: "create" | "bulk", legs: number): number {
  const base = kind === "create" ? APTOS_GAS.createBase : APTOS_GAS.bulkBase;
  return Math.min(MAX_GAS_AMOUNT, Math.ceil((base + APTOS_GAS.perLeg * Math.max(0, legs)) * 1.25));
}

// ── exact replay of plan_buy ───────────────────────────────────────────────────────────────

/** What plan_buy reads from a market (u64s as bigint). */
export interface AptosMarketLive {
  graduated: boolean;
  vN: bigint; vT: bigint; realN: bigint; realT: bigint;
  poolNative: bigint; poolTokens: bigint;
  feeBps: bigint; graduationFee: bigint; poolSupply: bigint;
  creator: string;
}

export interface AptosReplayedLeg {
  octas: bigint;
  tokensOut: bigint;
  fee: bigint;
  premium: bigint;
  /** Octas actually taken (fee + premium + net + app fee); below `octas` only on the sell-out leg. */
  grossUsed: bigint;
  graduates: boolean;
  /** The app fee inside grossUsed (bundle_buy_app; 0 without). */
  appFee?: bigint;
}

const feeOn = (gross: bigint, bps: bigint) => ceilDiv(gross * bps, BPS);
const grossForNet = (net: bigint, bps: bigint) => ceilDiv(net * BPS, BPS - bps);
const cpOut = (rIn: bigint, rOut: bigint, aIn: bigint) => rOut - ceilDiv(rIn * rOut, rIn + aIn);

/**
 * The buys `octas` (in order, one payer at `premiumBps`) replayed on `state` exactly as the
 * contract runs them: curve_buy_premium with its sell-out cap, graduation_split on the leg that
 * sells out, then pool_buy_premium. Throws where the chain would abort (a leg that buys nothing).
 * Returns every leg and the state after them.
 */
export function aptosReplayBuys(state: AptosMarketLive, premiumBps: bigint, octas: bigint[], appFeeBps = 0): { legs: AptosReplayedLeg[]; after: AptosMarketLive } {
  if (!Number.isInteger(appFeeBps) || appFeeBps < 0 || appFeeBps > 100) throw new Error("The app fee must be 0-1%.");
  if (appFeeBps > 0) {
    // bundle_buy_app / create_v3_app: each leg trades offered - floor(offered x bps / 10^4) and
    // pays the app fee on what that trade took (aptosBuyAppFee); the payer's total is summed.
    const r = aptosReplayBuys(state, premiumBps, octas.map((g) => g - (g * BigInt(appFeeBps)) / BPS));
    return {
      after: r.after,
      legs: r.legs.map((l, i) => {
        const appFee = aptosBuyAppFee(octas[i], l.grossUsed, appFeeBps);
        return { ...l, octas: octas[i], grossUsed: l.grossUsed + appFee, appFee };
      }),
    };
  }
  const s = { ...state };
  if (premiumBps < 0n || premiumBps >= BPS) throw new Error("Premium out of range.");
  const legs = octas.map((gross, i): AptosReplayedLeg => {
    if (gross <= 0n || gross > U64_MAX) throw new Error(`Wallet ${i + 1} needs an APT amount above zero.`);
    const fee = feeOn(gross, s.feeBps);
    const premium = feeOn(gross - fee, premiumBps);
    const net = gross - fee - premium;
    if (!s.graduated) {
      const k = s.vN * s.vT;
      const rawOut = s.vT - ceilDiv(k, s.vN + net);
      if (rawOut >= s.realT) {
        const netUsed = ceilDiv(k, s.vT - s.realT) - s.vN;
        const afterFee = grossForNet(netUsed, premiumBps);
        const grossUsed = grossForNet(afterFee, s.feeBps);
        const out = s.realT;
        s.vN += netUsed; s.realN += netUsed; s.vT -= out; s.realT = 0n;
        // graduate(): pool_native = real_n - fee, pool_tokens = min(floor(pool_native * v_t / v_n), pool_supply).
        const poolNative = s.realN - s.graduationFee;
        const raw = (poolNative * s.vT) / s.vN;
        s.poolNative = poolNative;
        s.poolTokens = raw > s.poolSupply ? s.poolSupply : raw;
        s.graduated = true;
        return { octas: gross, tokensOut: out, fee: grossUsed - afterFee, premium: afterFee - netUsed, grossUsed, graduates: true };
      }
      if (rawOut <= 0n) throw new Error(`Wallet ${i + 1}'s amount is too small to receive any tokens.`);
      s.vN += net; s.realN += net; s.vT -= rawOut; s.realT -= rawOut;
      return { octas: gross, tokensOut: rawOut, fee, premium, grossUsed: gross, graduates: false };
    }
    const out = cpOut(s.poolNative, s.poolTokens, net);
    if (out <= 0n) throw new Error(`Wallet ${i + 1}'s amount is too small to receive any tokens.`);
    s.poolNative += net; s.poolTokens -= out;
    return { octas: gross, tokensOut: out, fee, premium, grossUsed: gross, graduates: false };
  });
  return { legs, after: s };
}

/** A brand-new market of this launchpad's config (for projecting a launch before it exists). */
export function aptosFreshMarket(
  rawConfig: { fee_bps: string; virtual_native: string; virtual_token: string; curve_supply: string; [k: string]: unknown },
  virtualNative = 0n,
  creator = "0x0",
): AptosMarketLive {
  // The curve after the platform's supply cut, when the module has one (aptosLaunchSplit).
  const config = aptosLaunchSplit(rawConfig);
  const b = (x: unknown) => BigInt(String(x ?? "0"));
  return {
    graduated: false,
    vN: virtualNative > 0n ? virtualNative : b(config.virtual_native), vT: b(config.virtual_token),
    realN: 0n, realT: b(config.curve_supply), poolNative: 0n, poolTokens: 0n,
    feeBps: b(config.fee_bps), graduationFee: b(config.graduation_fee), poolSupply: b(config.pool_supply),
    creator,
  };
}

/** The market's live state (market_state + market_params). */
export async function aptosMarketLive(cfg: AptosLaunchpadConfig, token: string, fetchImpl?: typeof fetch): Promise<AptosMarketLive> {
  const [st, pr] = await Promise.all([aptosView(cfg, "market_state", [token], fetchImpl), aptosView(cfg, "market_params", [token], fetchImpl)]);
  const b = (x: unknown) => BigInt(String(x));
  if (st.length !== 9 || pr.length !== 10) throw new Error("The market views returned an unexpected shape.");
  return {
    graduated: st[0] === true, vN: b(st[1]), vT: b(st[2]), realN: b(st[3]), realT: b(st[4]), poolNative: b(st[5]), poolTokens: b(st[6]),
    creator: aptosAddress(String(pr[0])), poolSupply: b(pr[5]), graduationFee: b(pr[6]), feeBps: b(pr[9]),
  };
}

/** Every launched token's fixed supply (1,000,000,000 tokens, 6 decimals). */
export const APTOS_TOTAL_SUPPLY = 1_000_000_000_000_000n;

export interface AptosBulkQuote {
  /** The app fee rate the legs were priced with (bundle_buy_app), and the sum inside totalSpend. */
  appFeeBps?: number;
  appFee?: bigint;
  live: AptosMarketLive;
  terms: AptosBuyTerms;
  legs: AptosReplayedLeg[];
  /** The payer is the market's creator: launch rules never bind its buys. */
  exempt: boolean;
  totalTokens: bigint;
  totalSpend: bigint;
  graduates: boolean;
}

/** A bulk buy priced at the market's live state for `payer` (null = an anonymous non-creator):
 *  the payer's terms (premium, allowlist, max-buy cap) and every leg replayed in order. */
export async function aptosBulkQuote(cfg: AptosLaunchpadConfig, token: string, payer: string | null, octas: bigint[], fetchImpl?: typeof fetch, appFeeBps = 0): Promise<AptosBulkQuote> {
  const [live, terms] = await Promise.all([aptosMarketLive(cfg, token, fetchImpl), aptosBuyTerms(cfg, token, payer ?? "0x0", fetchImpl)]);
  const { legs } = aptosReplayBuys(live, terms.premiumBps, octas, appFeeBps);
  return {
    appFeeBps, appFee: legs.reduce((a, l) => a + (l.appFee ?? 0n), 0n),
    live, terms, legs,
    exempt: !!payer && aptosAddress(payer) === live.creator,
    totalTokens: legs.reduce((a, l) => a + l.tokensOut, 0n),
    totalSpend: legs.reduce((a, l) => a + l.grossUsed, 0n),
    graduates: legs.some((l) => l.graduates),
  };
}

/** Whether the deployed module exposes `bundle_buy` (read from its ABI; false on any doubt). */
export async function aptosHasBundleBuy(cfg: AptosLaunchpadConfig, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchImpl(`${cfg.rpcUrl.replace(/\/$/, "")}/accounts/${aptosAddress(cfg.moduleAddress)}/module/${cfg.module}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!r.ok) return false;
    const j = await r.json();
    return (j?.abi?.exposed_functions ?? []).some((f: { name?: string; is_entry?: boolean }) => f?.name === "bundle_buy" && f?.is_entry === true);
  } catch {
    return false;
  }
}

// ── payloads, receipts ─────────────────────────────────────────────────────────────────────

export interface AptosBulkLeg { recipient: string; octas: bigint; minTokensOut: bigint }

/** `bundle_buy(payer, token, recipients, octas, min_tokens)`: refuses (throws) what the chain would. */
export function aptosBundleBuyCall(cfg: AptosLaunchpadConfig, token: string, legs: AptosBulkLeg[], maxLegs = APTOS_MAX_BUNDLE_LEGS, appFeeBps = 0) {
  if (!Number.isInteger(appFeeBps) || appFeeBps < 0 || appFeeBps > 100) throw new Error("The app fee must be 0-1%.");
  if (appFeeBps > 0 && !cfg.appFeeEntry) throw new Error("This Aptos launchpad cannot take the app fee inside the trade.");
  if (cfg.abi !== "v3") throw new Error("This Aptos launchpad has no bulk buy.");
  if (!legs.length) throw new Error("Add at least one wallet.");
  if (legs.length > maxLegs) throw new Error(`At most ${maxLegs} wallets per transaction.`);
  legs.forEach((l, i) => {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(l.recipient.trim()) || /^0x0+$/.test(l.recipient.trim())) throw new Error(`Wallet ${i + 1} is not an Aptos address.`);
    if (l.octas <= 0n || l.octas > U64_MAX) throw new Error(`Wallet ${i + 1} needs an APT amount above zero.`);
    if (l.minTokensOut <= 0n || l.minTokensOut > U64_MAX) throw new Error(`Wallet ${i + 1} needs a minimum tokens out.`);
  });
  const args = [aptosAddress(token), legs.map((l) => aptosAddress(l.recipient)), legs.map((l) => l.octas.toString()), legs.map((l) => l.minTokensOut.toString())];
  // bundle_buy_app: each leg's octas include its app fee; the sum is paid once, to the treasury.
  return appFeeBps > 0
    ? { function: `${cfg.moduleAddress}::${cfg.module}::bundle_buy_app` as `${string}::${string}::${string}`, functionArguments: [...args, String(appFeeBps)] }
    : { function: `${cfg.moduleAddress}::${cfg.module}::bundle_buy` as `${string}::${string}::${string}`, functionArguments: args };
}

/** Tokens each recipient received, in order, from the transaction's BundleBuy events (the chain's
 *  own record). Throws if the receipt does not carry exactly one event per expected recipient. */
export function aptosBundleReceived(cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, tx: AptosCommitted, recipients: string[]): bigint[] {
  const evs = tx.events.filter((e) => aptosEventIs(cfg, e.type, "BundleBuy"));
  if (evs.length !== recipients.length) throw new Error(`The receipt shows ${evs.length} bundled buys, expected ${recipients.length}.`);
  return evs.map((e, i) => {
    if (aptosAddress(String(e.data.recipient)) !== aptosAddress(recipients[i])) throw new Error(`Bundled buy ${i + 1} went to an unexpected wallet.`);
    return BigInt(String(e.data.token_amount));
  });
}
