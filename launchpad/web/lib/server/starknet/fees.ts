import "server-only";
import { snAddress } from "../../starknet/encode";
import { V2 } from "../../starknet/v2";
import { appFeeOf } from "../../appFee";
import { SN_SWAP_FEE_BPS } from "../../starknet/constants";
import { STARKPAD_FEES } from "../../starknet/feeSchedule";

/**
 * STARKPad's fees, always shown before signing:
 *
 *   swaps   - STARKPad's swap fee, 1% (owner 2026-12-08, the same as the bridge; STARKPAD_SWAP_FEE_BPS,
 *             0-100, never above STARKPAD_FEE_BPS; other chains keep lib/appFee.ts's 0.3%): AVNU's integrator
 *             fee (taken by AVNU's own contract), or for a direct Ekubo /
 *             router route a transfer of 1% of the input in the same transaction. Bundles pay it
 *             too. Only a trade on the pad's own bonding curve (which takes the protocol fee in
 *             contract) is exempt. A token with an on-chain platform fee pays the app fee ON TOP.
 *   launch  - 0.5% of the token supply (STARKPAD_SUPPLY_BPS, its own setting since 2026-10-29), plus
 *             the app swap fee on the creator's opening buy (it is a swap);
 *   bridge  - 1% of the amount: on the source EVM chain (a transfer before the route), or on
 *             Starknet (out of Starknet: in the deposit transaction; in by deposit address: on
 *             arrival).
 *
 * Every rate above is the fee schedule's (lib/starknet/feeSchedule.ts): the figures are today's ("v1"); with
 * NEXT_PUBLIC_STARKPAD_FEES_V2=1 they are 0.3% swaps (0% on tokens that already pay an on-chain platform fee), free
 * launches, 0.3% bridges and 0.5% on curve bundles. The env settings below can only lower a rate, never raise it.
 *
 * Collected to STARKPAD_FEE_RECIPIENT (a Starknet account) and, on EVM chains, to
 * STARKPAD_FEE_RECIPIENT_EVM (falling back to the app's bridge fee wallet). With no Starknet
 * recipient configured the fee is OFF everywhere (never sent to a placeholder).
 */
export const STARKPAD_FEE_BPS = STARKPAD_FEES.bridgeBps;
/** The platform's share of a DIRECT launch's supply, in the launch transaction (owner rule 2026-10-29:
 *  0.5% of supply to the platform at launch on every pad). Its own env, STARKPAD_SUPPLY_BPS (0-100,
 *  default 50), so the bridge fee and the swap-fee cap keep STARKPAD_FEE_BPS unchanged. */
export const STARKPAD_SUPPLY_BPS = STARKPAD_FEES.supplyBps;

export function feeConfig(): { bps: number; starknet: string; evm: string } {
  const starknet = snAddress(process.env.STARKPAD_FEE_RECIPIENT ?? "");
  // `||`, not `??`: a variable set to "" (how a dashboard clears one) means "not set" here too.
  const evmRaw = (process.env.STARKPAD_FEE_RECIPIENT_EVM || process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT || "").trim();
  const evm = /^0x[0-9a-fA-F]{40}$/.test(evmRaw) && !/^0x0{40}$/i.test(evmRaw) ? evmRaw : "";
  const bps = starknet ? feeBps(process.env.STARKPAD_FEE_BPS) : 0;
  if (!starknet) warnOnce("STARKPAD_FEE_RECIPIENT is missing or not a Starknet address: STARKPad's fee is OFF");
  return { bps, starknet, evm: bps ? evm : "" };
}

/** STARKPad's swap fee on Starknet, bps (owner 2026-12-08: 1%, like the bridge). Other chains keep the app fee. */
export const STARKPAD_SWAP_FEE_BPS = SN_SWAP_FEE_BPS;

/** STARKPAD_SWAP_FEE_BPS: a whole number 0-100 (0 = off). Unset, empty or malformed is the default 1%. */
export function starknetSwapBps(raw: string | undefined = process.env.STARKPAD_SWAP_FEE_BPS): number {
  const s = (raw ?? "").trim();
  if (!/^\d{1,3}$/.test(s)) {
    if (s) warnOnce(`STARKPAD_SWAP_FEE_BPS="${s.slice(0, 12)}" is not a whole number: using ${STARKPAD_SWAP_FEE_BPS}`);
    return STARKPAD_SWAP_FEE_BPS;
  }
  return Math.min(STARKPAD_SWAP_FEE_BPS, Number(s));
}

/** The Starknet swap fee rate (bps): STARKPAD_SWAP_FEE_BPS (default 1%), never above the operator's
 *  STARKPAD_FEE_BPS (so it can still be lowered), and 0 whenever the fee is off (no recipient, or
 *  STARKPAD_FEE_BPS=0). Every Starknet swap path (the swap planner, bundles, the opening buy)
 *  charges this rate; launches' supply share and bridges keep feeConfig().bps. */
export function swapFeeBps(cfgBps: number = feeConfig().bps): number {
  return cfgBps > 0 ? Math.min(starknetSwapBps(), cfgBps) : 0;
}

/** The app swap fee as a config: the swap rate and where it goes ("" everywhere when off). */
export function appSwapFee(): { bps: number; starknet: string; evm: string } {
  const c = feeConfig();
  const bps = swapFeeBps(c.bps);
  return { bps, starknet: bps ? c.starknet : "", evm: bps ? c.evm : "" };
}

/** The fee on a curve bundle (at-launch bundle, Bulk buy on the curve) as a config: the schedule's own rate when it
 *  has one (V2: 0.5%), else the app swap fee (v1: exactly appSwapFee()). Off ("" everywhere) with the fee switch. */
export function launchBundleFee(): { bps: number; starknet: string; evm: string } {
  const own = STARKPAD_FEES.launchBundleBps;
  if (own === null) return appSwapFee();
  const c = feeConfig();
  const bps = c.bps > 0 ? own : 0;
  return { bps, starknet: bps ? c.starknet : "", evm: bps ? c.evm : "" };
}

/** A bundle's app fee: the curve-bundle rate (launchBundleFee) on the SUM of its legs, sent ON TOP of them in the same
 *  multicall (one STRK transfer). null when the fee is off or rounds down to 0 (dust): then no
 *  call is added at all. */
export function bundleAppFee(legsTotal: bigint, payer?: string): { bps: number; amount: bigint; to: string } | null {
  const f = launchBundleFee();
  if (!f.bps || !f.starknet) return null;
  // (the fee wallet paying itself would only move STRK in a circle)
  if (payer && snAddress(payer) === f.starknet) return null;
  const amount = appFeeOf(legsTotal, f.bps);
  return amount > 0n ? { bps: f.bps, amount, to: f.starknet } : null;
}

/** The supply share (bps) a direct launch pays STARKPad: STARKPAD_SUPPLY_BPS, 0 when no Starknet fee
 *  recipient is configured (never sent to a placeholder). Independent of STARKPAD_FEE_BPS. */
export function supplyShareBps(): number {
  return snAddress(process.env.STARKPAD_FEE_RECIPIENT ?? "") ? supplyBps(process.env.STARKPAD_SUPPLY_BPS) : 0;
}

/** STARKPAD_SUPPLY_BPS: a whole number 0-100 (0 = off). Unset, empty or malformed is the default 0.5%. */
export function supplyBps(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  if (!/^\d{1,3}$/.test(s)) {
    if (s) warnOnce(`STARKPAD_SUPPLY_BPS="${s.slice(0, 12)}" is not a whole number: using ${STARKPAD_SUPPLY_BPS}`);
    return STARKPAD_SUPPLY_BPS;
  }
  return Math.min(STARKPAD_FEES.supplyCapBps, Number(s));
}

/** STARKPAD_FEE_BPS: a whole number 0-100 (0 = off). Unset, empty or malformed ("1%", "abc")
 *  is the default 1%, never a silent 0: only an explicit 0 switches the fee off. */
export function feeBps(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  if (!/^\d{1,3}$/.test(s)) {
    if (s) warnOnce(`STARKPAD_FEE_BPS="${s.slice(0, 12)}" is not a whole number: using ${STARKPAD_FEE_BPS}`);
    return STARKPAD_FEE_BPS;
  }
  return Math.min(STARKPAD_FEE_BPS, Number(s));
}

const warned = new Set<string>();
function warnOnce(m: string) {
  if (process.env.NODE_ENV !== "production" || warned.has(m)) return;
  warned.add(m);
  console.error(`[starknet] fee config: ${m}`);
}

/** STARKPad's own wallet (the platform owner): the address the fee locker trusts as the platform.
 *  Its launches may pool less (a reserve), open lower and buy more. */
export function isPlatformOwner(addr: string): boolean {
  const a = snAddress(addr);
  return !!a && a === snAddress(V2.platformRecipient);
}

export const feeOf = (raw: bigint, bps: number) => (raw * BigInt(bps)) / 10_000n;

/**
 * STARKPad's platform fee charged ON CHAIN on every trade of `token` (bps), or null when there is
 * none: a fee-locker launch (its pool fee carries it, on any app or aggregator) or a curve-pad-v2
 * token (in the pad on the curve, in the pool fee after graduation). Shown as its own "On-chain
 * token fee" line; the app swap fee is charged on top of it on swaps through this app (the
 * owner's rule), except on the pad's own curve contract. The registry answers first, the chain
 * second (a launch not listed yet); a positive answer is kept 10 minutes, a negative one 60 s.
 */
const onchainMemo = new Map<string, { at: number; bps: number | null }>();
export async function onchainFeeBps(tokenIn: string): Promise<number | null> {
  const token = snAddress(tokenIn);
  if (!token) return null;
  const { CORE_TOKENS } = await import("../../starknet/constants");
  if (CORE_TOKENS.some((t) => snAddress(t.address) === token)) return null;
  const hit = onchainMemo.get(token);
  if (hit && Date.now() - hit.at < (hit.bps !== null ? 600_000 : 60_000)) return hit.bps;
  let bps: number | null = null;
  const { getLaunch } = await import("./launches");
  const l = await getLaunch(token).catch(() => null);
  if (l?.feeLocker) bps = l.platformFeeBps ?? 0;
  else if (!l) {
    const { V6 } = await import("../../starknet/v2");
    const { V7 } = await import("../../starknet/v7");
    // the fee lockers (v7 only when active, then v6): terms()[1] = the platform fee now
    for (const lockerAddr of [...(V7 ? [V7.locker] : []), ...(V6 ? [V6.locker] : [])]) {
      if (bps !== null) break;
      const { snCall } = await import("./rpc");
      const id = await snCall(lockerAddr, "position_of_token", [token]).then((r) => BigInt(r[0]), () => 0n);
      if (id > 0n) bps = await snCall(lockerAddr, "terms", [String(id)]).then((r) => Number(BigInt(r[1])), () => 0);
    }
    if (bps === null) bps = await import("./curve").then((m) => m.curveV2FeeBps(token)).catch(() => null);
  }
  onchainMemo.set(token, { at: Date.now(), bps });
  if (onchainMemo.size > 5_000) onchainMemo.delete(onchainMemo.keys().next().value!);
  return bps;
}

/** The app's swap fee for a trade between `tokens` (appSwapFee(): 1%, or 0 when off), plus the
 *  on-chain platform fee either side pays (onchainBps, for the separate quote line). The app fee
 *  is charged ON TOP of an on-chain one: it is no longer zeroed for those tokens. */
export async function swapFeeFor(tokens: string[], sender?: string): Promise<{ bps: number; starknet: string; evm: string; onchainBps: number | null; normalBps?: number; holder?: boolean }> {
  const base = appSwapFee();
  const [found, h] = await Promise.all([
    Promise.all(tokens.map((t) => onchainFeeBps(t).catch(() => null))),
    // $STARKPAD holder rate: only for the account that signs (the calls' sender); normal rate on any error, and when the
    // balance read is slower than HOLDER_READ_MS (the on-chain fee line above is kept either way: audit 2026-12-07 #6)
    sender && base.bps ? withinMs(holderRate(base.bps, sender), HOLDER_READ_MS) : Promise.resolve(null),
  ]);
  const onchainBps = found.find((x) => x !== null) ?? null;
  // V2 schedule: no app fee on a token that already pays STARKPad an on-chain platform fee (no double charge)
  if (!STARKPAD_FEES.swapOnOnchainFeeTokens && onchainBps !== null && onchainBps > 0) return { bps: 0, starknet: "", evm: "", onchainBps };
  if (!h) return { ...base, onchainBps };
  return { ...base, bps: h.bps, normalBps: h.normalBps, holder: h.holder, onchainBps };
}

/** How long a swap plan waits for the holder balance read (cached 60 s per address) before charging the normal rate.
 *  Well inside planSwap's 1.5 s box around swapFeeFor, so a slow read never costs the quote its on-chain fee line. */
export const HOLDER_READ_MS = 600;
export function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => null), new Promise<null>((r) => { t = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(t));
}

/** The holder-aware rate for `sender` (lib/server/starknet/holder.ts); the normal rate on any error. */
export async function holderRate(normalBps: number, sender: string): Promise<{ bps: number; normalBps: number; holder: boolean }> {
  try {
    const { holderSwapFeeBps } = await import("./holder");
    return await holderSwapFeeBps(normalBps, sender);
  } catch {
    return { bps: normalBps, normalBps, holder: false };
  }
}

/** bundleAppFee at the payer's holder rate (the payer signs the bundle multicall). */
export async function bundleAppFeeFor(legsTotal: bigint, payer: string): Promise<{ bps: number; amount: bigint; to: string; holder?: boolean } | null> {
  const f = bundleAppFee(legsTotal, payer);
  if (!f) return null;
  const h = await holderRate(f.bps, payer);
  if (!h.holder) return f;
  const amount = appFeeOf(legsTotal, h.bps);
  return amount > 0n ? { bps: h.bps, amount, to: f.to, holder: true } : null;
}
