// Pure decoder for the stocks chart history (lib/server/starknet/stockHistory.ts). Tested in scripts/stock-balances.test.mjs.
/** Yahoo's answer -> [seconds, close] pairs; gaps (null closes) dropped, never drawn as zero. Pure: tested. */
export function decodeYahoo(j: unknown): { t: number[]; c: number[]; prevClose: number | null; price: number | null } | null {
  const r = (j as { chart?: { result?: unknown[] } })?.chart?.result?.[0] as
    | { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] }; meta?: { chartPreviousClose?: number; previousClose?: number; regularMarketPrice?: number } }
    | undefined;
  const ts = r?.timestamp, cs = r?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(ts) || !Array.isArray(cs)) return null;
  const t: number[] = [], c: number[] = [];
  for (let i = 0; i < ts.length; i++) { const v = cs[i]; if (typeof v === "number" && Number.isFinite(v) && v > 0) { t.push(ts[i]); c.push(v); } }
  if (t.length < 2) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  return { t, c, prevClose: num(r?.meta?.chartPreviousClose) ?? num(r?.meta?.previousClose), price: num(r?.meta?.regularMarketPrice) };
}

