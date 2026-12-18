import "server-only";
// An Elysium token's liquidity for its chain-page card: the SAME figure its token page shows (elyspad-api, pushapp/elysium
// liqOf: every HYPE pool's real reserves, both sides at the pool price, counted up to twice the HYPE side). 2026-11-11
// audit r6-nonevm-5: the card read the launch pool's virtual HYPE side (token A: $842) and the page twice that ($1.7K)
// while the pool held ~0.001 HYPE. One small list row per read (the token detail is ~64 KB), cached briefly.
import { swrCache } from "./cache";
import { liquidityFromList } from "../elysium/liquidity";

const UPSTREAM = () => (/^https:\/\/\S+$/.test(process.env.ELYSPAD_API?.trim() ?? "") ? process.env.ELYSPAD_API!.trim().replace(/\/$/, "") : "https://elyspad-api.fly.dev");

const read = swrCache<[string], number | null>(
  async (_k, address) => {
    const r = await fetch(`${UPSTREAM()}/api/tokens?q=${address.toLowerCase()}&limit=5&sort=top`, { cache: "no-store", signal: AbortSignal.timeout(6_000) });
    if (!r.ok) throw new Error(`elyspad-api ${r.status}`);
    return liquidityFromList(await r.json(), address);
  },
  { fresh: 20_000, stale: 300_000, max: 500, serveStaleOnError: true },
);

/** Liquidity in HYPE as the token page shows it, or null (not read: the card keeps its own figure). */
export const elysiumLiquidityHype = (address: string) => read(address.toLowerCase(), address).catch(() => null);
