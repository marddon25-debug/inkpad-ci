// THE EVM LP POLICY, one place (owner decision 2026-10-17): every EVM launch LOCKS its LP for
// 90 days and nothing else is offered. Burn is never sent. After the lock the platform holds the
// LP (the new pads register it as platform custody). Every live pad floors a lock to 90 days
// (Launchpad / V2Launcher / V4Launcher / ArcV3Launcher MIN_LOCK, TimelockLocker / V2LpLocker /
// V4Locker MIN_LOCK), so sending exactly 90 days is valid everywhere.
//
// Pure and dependency-free so the create page, the token page and the node tests share it.

/** `lpMode` argument for every EVM launch call: 0 = LOCK. */
export const EVM_LP_MODE = 0 as const;
export const EVM_LOCK_DAYS = 90;
/** `lockDuration` argument for every EVM launch call, in seconds. */
export const EVM_LOCK_SECONDS = EVM_LOCK_DAYS * 86_400;
/** V2Launcher `LpMode.TIMED_PLATFORM`: LP to V2LpLocker for 90 days (`registerPlatform`), then the
 *  platform owner withdraws. Sent ONLY to a V2Launcher that supports it; the v3 pad keeps 0. */
export const EVM_V2_LP_MODE_PLATFORM = 3 as const;

/** The lpMode a direct v2 launch sends: 3 where the chain's V2Launcher supports it, else 0. */
export function v2LaunchLpMode(launcherSupportsPlatform: boolean | null): 0 | 3 {
  return launcherSupportsPlatform === true ? EVM_V2_LP_MODE_PLATFORM : EVM_LP_MODE;
}

/** The line for a launch whose LP the chain registers as PLATFORM custody (the new pads: a curve
 *  graduating onto a v2 pair through a locker with `platformCustody`, and Arc v4). Plain words. */
export const EVM_LP_LINE_PLATFORM = "LP locked 90 days, then held by the platform";
/** The line for every other lock: the pads LIVE today register the CREATOR as the lock's
 *  beneficiary (`TimelockLocker` / `V2LpLocker` / `V4Locker` `unlock` pays the beneficiary). */
export const EVM_LP_LINE_CREATOR = "LP locked 90 days, then released to the creator";
/** Kept for callers of the first version: the platform-custody line. */
export const EVM_LP_LINE = EVM_LP_LINE_PLATFORM;

export type LpAfterLock = "platform" | "creator";

/**
 * CREATE PAGE: who can withdraw the LP after the 90 days, for a launch opened NOW.
 * "platform" only where the chain's pad registers platform custody for this market type:
 *   - a CURVE launch that graduates onto a v2 pair, when the chain's V2LpLocker is the new
 *     version (it has `platformCustody`; probed from its bytecode, `padPlatformCustody`);
 *   - an Arc v4 launch (its venue releases the LP to the platform).
 *   - a direct v2 launch (V2PAIR) on a V2Launcher that supports lpMode 3 (TIMED_PLATFORM);
 * Everything else on the live pads is "creator" (the launcher registers msg.sender). An unread
 * probe is "creator", the fact on every pad live today. null = no lock at all (bin pool).
 */
export function lpAfterLock(p: { mode: string; v2Graduation: boolean; padPlatformCustody: boolean | null; arcV4: boolean; v2LauncherPlatform?: boolean | null }): LpAfterLock | null {
  if (p.mode === "DLMM") return null;
  // A direct v2 launch sent with lpMode 3 (only where the V2Launcher supports it).
  if (p.mode === "V2PAIR") return v2LaunchLpMode(p.v2LauncherPlatform ?? null) === EVM_V2_LP_MODE_PLATFORM ? "platform" : "creator";
  if (p.arcV4 && p.mode === "V3LP") return "platform";
  if (p.mode === "CURVE" && p.v2Graduation && p.padPlatformCustody === true) return "platform";
  return "creator";
}

export function lpLineFor(after: LpAfterLock): string {
  return after === "platform" ? EVM_LP_LINE_PLATFORM : EVM_LP_LINE_CREATOR;
}

/** Does the token page show the PLATFORM line? Only for a launch the chain records as platform
 *  custody (`lpPlatformHeld`, read from the locker) or an Arc v4 launch, and never while a curve
 *  has no LP yet. */
export function showsPlatformLpLine(p: { onCurve: boolean; lpPlatformHeld?: boolean; arcLaunched?: boolean }): boolean {
  return !p.onCurve && (p.lpPlatformHeld === true || p.arcLaunched === true);
}

/**
 * TOKEN PAGE: the lock row's line, from what the chain says about THIS launch. Platform custody
 * -> the platform line. Any other LOCK -> the creator, with the lock's real date when it was read
 * (older launches may be locked longer than 90 days), else the 90-day creator line. null for a
 * curve that has not graduated or a burned LP: those keep their own text.
 */
export function tokenLpLine(p: {
  onCurve: boolean; lpMode: "lock" | "burn"; lpPlatformHeld?: boolean; arcLaunched?: boolean;
  unlockTime?: number; nowSec?: number; lockDate?: string;
}): string | null {
  if (p.onCurve) return null;
  if (showsPlatformLpLine(p)) return EVM_LP_LINE_PLATFORM;
  if (p.lpMode !== "lock") return null;
  const t = p.unlockTime ?? 0;
  if (t > 0 && p.lockDate) {
    return t > (p.nowSec ?? Math.floor(Date.now() / 1000))
      ? `LP locked until ${p.lockDate}, then released to the creator`
      : `LP lock ended ${p.lockDate}, creator can withdraw`;
  }
  return EVM_LP_LINE_CREATOR;
}
