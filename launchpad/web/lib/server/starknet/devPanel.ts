import "server-only";
import { snAddress, sameAddress } from "../../starknet/encode";
import { CURVE_V2, CURVE_V3, CURVE_V4 } from "../../starknet/curvePad";
import { isFeeLocker, isV5Locker } from "../../starknet/v2";
import { isV7Locker } from "../../starknet/v7";
import { devActionCall, devActions, devFacts, devTarget, launcherLabel, type CurveVersion, type DevActionId, type DevState, type LockerVersion } from "../../starknet/devActions";
import { readCurve } from "./curve";
import { rewardsInfo } from "./rewards";
import { simulateCalls } from "./sim";

/**
 * The developer panel's server side (app/api/starknet/dev): which launch contract a token is on and its creator-side
 * values, read from the chain (lib/starknet/devActions.ts has the rules), and the dry run of one creator action from the
 * creator's own account (its network fee, and whether the chain would refuse it). Nothing is signed or sent here, and
 * nothing here takes a key.
 *
 * Chain reads (counted on the code path): a locker launch reuses rewardsInfo's token read (13 calls for v2-v4, 15 v5,
 * 16 fee locker, 20 v7), which the token page's rewards / receivers / buyback cards share on this instance for 5 s; a
 * curve launch costs 1 class-hash read (kept 15 s by rewardsInfo) + 3 (get_launch, get_curve, receivers). The answer is
 * kept 15 s per token. A dry run re-reads the launch (never trusts the kept copy) and adds the nonce + the simulation.
 */
const memo = new Map<string, { at: number; v: Promise<DevState | null> }>();
const MEMO_MS = 15_000;

const curveVersion = (pad: string): CurveVersion =>
  CURVE_V4 && sameAddress(pad, CURVE_V4.pad) ? "v4" : CURVE_V3 && sameAddress(pad, CURVE_V3.pad) ? "v3" : CURVE_V2 && sameAddress(pad, CURVE_V2.pad) ? "v2" : "v1";
const lockerVersion = (locker: string): LockerVersion => (isV7Locker(locker) ? "v7" : isFeeLocker(locker) ? "fee" : isV5Locker(locker) ? "v5" : "locker");

async function readState(token: string): Promise<DevState | null> {
  const info = await rewardsInfo(token).catch(() => null);
  if (info?.shares) {
    const s = info.shares;
    return {
      token,
      launcher: {
        kind: "locker", version: lockerVersion(s.locker), locker: snAddress(s.locker), positionId: info.positionId, creator: snAddress(s.creator) || snAddress(info.creator),
        creatorCommunity: s.creatorCommunity, taxBps: info.tax.bps, taxReceiver: snAddress(s.taxReceiver), taxCommunity: s.taxCommunity,
      },
    };
  }
  const c = await readCurve(token).catch(() => null);
  if (!c) return null;
  return {
    token,
    launcher: {
      kind: "curve", version: curveVersion(c.pad), pad: snAddress(c.pad), creator: snAddress(c.receivers.creator), creatorCommunity: c.receivers.creatorCommunity,
      lockBeneficiary: snAddress(c.receivers.lockBeneficiary), lpCommunity: c.receivers.lpCommunity, migrated: c.curve.migrated,
    },
  };
}

export function devState(tokenIn: unknown, opts: { fresh?: boolean } = {}): Promise<DevState | null> {
  const token = snAddress(tokenIn);
  if (!token) return Promise.resolve(null);
  const hit = memo.get(token);
  if (!opts.fresh && hit && Date.now() - hit.at < MEMO_MS) return hit.v;
  const v = readState(token);
  memo.set(token, { at: Date.now(), v });
  v.catch(() => { if (memo.get(token)?.v === v) memo.delete(token); });
  if (memo.size > 2_000) memo.delete(memo.keys().next().value!);
  return v;
}
/** After a landed action: the next read goes to the chain. */
export const forgetDevState = (tokenIn: unknown) => void memo.delete(snAddress(tokenIn));

/** GET: the panel's view for `account` (actions with reasons; facts the contract fixes). null = not a STARKPad launch. */
export async function devView(tokenIn: unknown, accountIn: unknown, opts: { fresh?: boolean } = {}) {
  const s = await devState(tokenIn, opts);
  if (!s) return null;
  const account = snAddress(accountIn);
  return { state: s, label: launcherLabel(s.launcher), actions: devActions(s, account), facts: devFacts(s) };
}

export class DevPlanError extends Error {
  status = 400;
  expose = true;
}

/** POST: the one call of `action` with `to`, built from a fresh chain read, refused unless `account` may send it, and
 *  dry-run from `account` (feeFri: the network fee in STRK base units). */
export async function planDevAction(b: { token?: unknown; account?: unknown; action?: unknown; to?: unknown }) {
  const account = snAddress(b.account);
  if (!account) throw new DevPlanError("Connect the creator wallet first.");
  const action = b.action === "handOn" || b.action === "taxTo" ? (b.action as DevActionId) : null;
  if (!action) throw new DevPlanError("Unknown action.");
  const s = await devState(b.token, { fresh: true });
  if (!s) throw new DevPlanError("Not a STARKPad launch.");
  const a = devActions(s, account).find((x) => x.id === action);
  if (!a?.available) throw new DevPlanError(a?.reason || "This launch's contract has no such action.");
  const t = devTarget(s, action, String(b.to ?? ""));
  if (!t.to) throw new DevPlanError(t.why || "Enter the new address.");
  const call = devActionCall(s, action, t.to);
  if (!call) throw new DevPlanError("This launch's contract has no such action.");
  const sim = await simulateCalls(account, [call]);
  return { calls: [call], to: t.to, sim: { ok: sim.ok, revertReason: sim.revertReason ?? "", feeFri: sim.feeFri.toString() } };
}
