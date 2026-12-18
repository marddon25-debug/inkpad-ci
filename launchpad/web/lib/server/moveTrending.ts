// Trending rail for Move chains (Sui/Aptos): ranked by the shared scorer through
// lib/moveTrendRank.ts. Reads the Move feed /api/tokens serves plus the trade tapes of the 30
// largest markets (4 at a time); a tape that fails is passed as unknown, not empty.
import "server-only";
import { listMoveStrict, moveTrades } from "@/lib/server/moveRead";
import { moveTrendingFrom } from "@/lib/moveTrendRank";
import type { Trade } from "@/lib/server/read";
import type { TrendingResult } from "@/lib/server/trending";

const cache = new Map<string, { at: number; v: TrendingResult }>();
export async function moveTrendingFor(chain: string): Promise<TrendingResult> {
  const hit = cache.get(chain);
  if (hit && Date.now() - hit.at < 20_000) return hit.v;
  const list = await listMoveStrict(chain);
  const top = [...list].sort((a, b) => b.mcapUsd - a.mcapUsd || b.createdAt - a.createdAt).slice(0, 30);
  const tapes = new Map<string, Trade[] | null>();
  for (let i = 0; i < top.length; i += 4) {
    await Promise.all(top.slice(i, i + 4).map(async (t) => {
      tapes.set(t.address, await moveTrades(chain, t.address).catch(() => null));
    }));
  }
  const v = moveTrendingFrom(chain, list, tapes);
  cache.set(chain, { at: Date.now(), v });
  return v;
}
