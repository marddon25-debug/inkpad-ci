// The row for one token in an elyspad-api /api/tokens answer -> its liquidity in HYPE (elyspad-api liqOf: every HYPE pool's
// real reserves, both sides at the pool price, counted up to twice the HYPE side), or null when the indexer doesn't have
// that figure yet (`reserves` null while its positions backfill) or the row isn't in the answer. Pure (tested in
// scripts/elysium-liquidity.test.mjs); the chain-page card reads it through lib/server/elysiumLiquidity.ts.
export function liquidityFromList(body: unknown, address: string): number | null {
  const rows = (body as { tokens?: unknown[] } | null)?.tokens;
  if (!Array.isArray(rows)) return null;
  const a = address.toLowerCase();
  const r = rows.find((x) => (x as { address?: string } | null)?.address?.toLowerCase() === a) as { liquidityHype?: unknown; reserves?: unknown } | undefined;
  if (!r || !r.reserves || typeof r.liquidityHype !== "number" || !Number.isFinite(r.liquidityHype) || r.liquidityHype < 0) return null;
  return r.liquidityHype;
}
