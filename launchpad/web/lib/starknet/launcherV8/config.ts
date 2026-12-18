// STARKPad launcher v8 (the all-in-one launcher; docs/STARKPAD_LAUNCHER_ALL_IN_ONE_SPEC.md 5): DARK unless
// NEXT_PUBLIC_STARKPAD_V8=1 AND lib/starknet/v8.json names a non-zero locker and token class (written after the
// owner's deploy). Nothing here holds a limit: every bound comes from the on-chain platform config at page load.
import V8JSON from "../v8.json";

export interface V8Config { locker: string; tokenClass: string; deployBlock: number }
export const V8_FLAG = process.env.NEXT_PUBLIC_STARKPAD_V8 === "1";

const nonZero = (v: unknown): v is string => {
  try { return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) && BigInt(v) > 0n; } catch { return false; }
};
/** v8 is active only with the flag on and the locker + token class set. `deployBlock` (the locker's deploy block) is
 *  where the event reads (bundle wallets, reserve recipients) start; 0 = those lists show "-". Pure. */
export function v8Active(cfg: Partial<V8Config> | null | undefined, flag: boolean): V8Config | null {
  if (!flag || !cfg || !nonZero(cfg.locker) || !nonZero(cfg.tokenClass)) return null;
  return {
    locker: cfg.locker, tokenClass: cfg.tokenClass,
    deployBlock: Number.isSafeInteger(cfg.deployBlock) && (cfg.deployBlock as number) > 0 ? (cfg.deployBlock as number) : 0,
  };
}
export const V8: V8Config | null = v8Active(V8JSON as Partial<V8Config>, V8_FLAG);
export const isV8Locker = (x: string | null | undefined): boolean => {
  if (!x || !V8) return false;
  try { return BigInt(x) === BigInt(V8.locker); } catch { return false; }
};
