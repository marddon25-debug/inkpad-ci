import "server-only";
import { fromU256 } from "../../starknet/encode";
import {
  STARKPAD_TOKEN, STARKPAD_SUPPLY_RAW, createHolderChecker, decideHolderFee, holderDiscountPct, holderMinBps, holderRateBps,
  holderThresholdRaw, holderKey,
} from "../../starknet/holder";

// The server half of the $STARKPAD holder tier (pure rules: lib/starknet/holder.ts). Balance read
// with balance_of at block "latest", cached <= 60 s per address; a failed read is "not a holder"
// (the normal fee). Env: STARKPAD_HOLDER_DISCOUNT_PCT (default 50), STARKPAD_HOLDER_MIN_BPS
// (default 10 = 0.1% of supply).

const threshold = () => holderThresholdRaw(STARKPAD_SUPPLY_RAW, holderMinBps(process.env.STARKPAD_HOLDER_MIN_BPS));

let checker: ReturnType<typeof createHolderChecker> | null = null;
let checkerAt = 0n;
function get() {
  const t = threshold();
  if (!checker || checkerAt !== t) {
    checker = createHolderChecker({
      thresholdRaw: t,
      read: async (address) => {
        const { snCall } = await import("./rpc");
        const r = await snCall(STARKPAD_TOKEN, "balance_of", [address], "latest");
        if (!Array.isArray(r) || r.length < 1) throw new Error("balance_of: no answer");
        return fromU256(r[0], r[1] ?? "0x0");
      },
    });
    checkerAt = t;
  }
  return checker;
}

/** True when `address` holds at least STARKPAD_HOLDER_MIN_BPS of $STARKPAD's supply right now.
 *  False on any error (fail closed). */
export async function isStarkpadHolder(address: unknown): Promise<boolean> {
  if (!holderKey(address)) return false;
  return get().isHolder(address).catch(() => false);
}

/** The raw $STARKPAD balance of `address` through the same <= 60 s cache (one read serves every tier: the 0.1% fee
 *  tier here, the 0.25% TEK & Soon tier in lib/server/starknet/tek.ts). null on any error (callers fail closed). */
export async function starkpadBalance(address: unknown): Promise<bigint | null> {
  if (!holderKey(address)) return null;
  return get().balanceOf(address).catch(() => null);
}

/** The app swap fee for a plan whose calls are sent by `sender` (the signer). `holder`, when given,
 *  must be that same account or no discount applies. Never throws; errors give the normal rate. */
export async function holderSwapFeeBps(normalBps: number, sender: unknown, holder?: unknown): Promise<{ bps: number; normalBps: number; holder: boolean }> {
  return decideHolderFee(normalBps, sender, isStarkpadHolder, { holder, discountPct: holderDiscountPct(process.env.STARKPAD_HOLDER_DISCOUNT_PCT) });
}

/** The public holder status of one address (for the badge and the "Holder rate" label). */
export async function holderStatus(address: unknown, normalBps: number) {
  const k = holderKey(address);
  const pct = holderDiscountPct(process.env.STARKPAD_HOLDER_DISCOUNT_PCT);
  const holder = k ? await isStarkpadHolder(k) : false;
  return {
    address: k,
    holder,
    thresholdRaw: String(threshold()),
    minBps: holderMinBps(process.env.STARKPAD_HOLDER_MIN_BPS),
    normalBps,
    holderBps: holderRateBps(normalBps, pct),
    bps: holder ? holderRateBps(normalBps, pct) : normalBps,
  };
}
