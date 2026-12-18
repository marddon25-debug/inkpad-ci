import "server-only";
import { getLaunch, launchIndex } from "./launches";
import { launchStatus } from "./tape";
import { lpLockOf } from "./lpLock";
import { snBackground } from "./rpc";
import type { StarknetLaunch } from "./launches";

/**
 * "Locked" on the STARKPad hero: the liquidity locked forever in EVERY STARKPad launch (not only the newest 30
 * the board reads), summed from each launch's own locked position (launchStatus: pool price + position, the
 * board's honest liquidity). Swept in the background every 30 min in the low-priority RPC lane, so user
 * requests always go first. Each launch record is read from the store ONCE per process (pool and locker never
 * change), so the sweep costs the store nothing after the first pass. A launch whose chain read failed is
 * counted as unread, never as $0: the answer says how many of how many were read.
 */
export interface LockedTotal { usd: number; read: number; of: number; at: number }

const EVERY_MS = 30 * 60_000;
const CONCURRENCY = 3;
type G = { v: LockedTotal | null; running: Promise<void> | null; tried: number; recs: Map<string, StarknetLaunch> };
const g = globalThis as unknown as { __snLocked?: G };
const S: G = (g.__snLocked ??= { v: null, running: null, tried: 0, recs: new Map() });

async function sweep(): Promise<void> {
  const idx = await launchIndex();
  let usd = 0, read = 0, i = 0;
  const work = async () => {
    while (i < idx.length) {
      const t = idx[i++].token;
      let rec = S.recs.get(t);
      if (!rec) {
        rec = (await getLaunch(t).catch(() => null)) ?? undefined;
        if (rec) S.recs.set(t, rec);
      }
      if (!rec) continue;
      const st = await launchStatus(rec).catch(() => null);
      if ((await lpLockOf(rec)) === "not-effective") { read++; continue; } // H-1: not counted as locked
      if (st && Number.isFinite(st.liquidityUsd)) { usd += st.liquidityUsd; read++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, idx.length) }, work));
  S.v = { usd, read, of: idx.length, at: Date.now() };
}

/** The last total (null until the first sweep finishes); starts a background sweep when it is due. */
export function lockedTotal(now = Date.now()): LockedTotal | null {
  if (!S.running && now - S.tried >= (S.v ? EVERY_MS : 60_000)) {
    S.tried = now;
    S.running = snBackground(sweep).catch(() => {}).finally(() => { S.running = null; });
  }
  return S.v;
}
