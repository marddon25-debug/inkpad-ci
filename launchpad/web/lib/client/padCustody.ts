"use client";
// Does this chain's pad lock a graduated v2 curve's LP as PLATFORM custody? Only a graduator that
// CALLS `V2LpLocker.registerPlatform` can (pad v3.2's CurveGraduator, and only while the pad's
// `v3lpOff()` is on). The live graduators call `register(..., creator, ...)` only: measured
// 2026-10-17 on bsc-mainnet 0xb696…c675 and base-mainnet 0x25F3…f549. Note the live V2LpLockers
// already HAVE `platformCustody`, so the locker is not the signal; the graduator's code is.
// Probed from the graduator's bytecode (a called selector is a PUSH4 in it), once per chain.
import { getBytecode } from "wagmi/actions";
import { toFunctionSelector, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";

export const REGISTER_PLATFORM_SELECTOR = toFunctionSelector("registerPlatform(address,address,uint256,uint64)");

/** Pure: does this runtime bytecode call `registerPlatform(address,address,uint256,uint64)`? */
export function codeCallsRegisterPlatform(code: string | undefined | null): boolean {
  return !!code && code.toLowerCase().includes(REGISTER_PLATFORM_SELECTOR.slice(2).toLowerCase());
}

const seen = new Map<string, Promise<boolean | null>>();

/** Does the contract at `address` CALL `registerPlatform`? true / false from the chain; null when
 *  it could not be read. Cached per contract for the session. */
export function callsRegisterPlatform(chainId: number, address: string | undefined | null): Promise<boolean | null> {
  const a = (address ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return Promise.resolve(false);
  const key = `${chainId}:${a.toLowerCase()}`;
  const hit = seen.get(key);
  if (hit) return hit;
  const p = (async () => {
    try {
      return codeCallsRegisterPlatform(await getBytecode(wagmiConfig, { chainId, address: a as Address }));
    } catch {
      seen.delete(key);
      return null;
    }
  })();
  seen.set(key, p);
  return p;
}

/** The chain's CurveGraduator: does a v2 graduation lock the LP for the platform? */
export function graduatorLocksForPlatform(cfg: { chainId: number; contracts: { curveGraduator?: string } }): Promise<boolean | null> {
  return callsRegisterPlatform(cfg.chainId, cfg.contracts.curveGraduator);
}

/** The chain's V2Launcher: does it support lpMode 3 (TIMED_PLATFORM, `registerPlatform`)? A
 *  launcher without it (Monad mainnet's, measured 2026-10-17) would refuse mode 3, so the create
 *  page sends 3 only where this is true and LOCK (0, creator) everywhere else. */
export function v2LauncherLocksForPlatform(cfg: { chainId: number; contracts: { v2Launcher?: string } }): Promise<boolean | null> {
  return callsRegisterPlatform(cfg.chainId, cfg.contracts.v2Launcher);
}
