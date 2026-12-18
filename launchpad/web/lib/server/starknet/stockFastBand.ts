import "server-only";
// STARKPad stocks fast lane, INSTANT MODE: the price-band refresh job (build notes section 9.5 / 9.10). The escrow refuses any swap whose price is outside the per-token band its solver control side
// last set, and a band older than its max age refuses everything. This job keeps each band centred on the reference
// price (two fresh sources, the same reader the quotes use), INSTANT.band.halfWidthBps either side.
// Rules:
//   - role-gated: runs only in a process with STOCK_FAST_ROLE naming "band", sending as the dedicated band key account
//     (STOCK_FAST_BAND_ACCOUNT / STOCK_FAST_BAND_KEY: the escrow's band_key, which can set bands and nothing else);
//   - the kill switch is honoured: while it is on (or unread) NOTHING is sent, so the band ages out and every instant
//     swap reverts on chain: a stop that holds nothing for anyone;
//   - a stale, missing or disputed reference sends nothing (same effect: the band ages out);
//   - one refresh may move the centre at most INSTANT.band.maxStepBps; a larger jump is not followed (it pages);
//   - refresh when the band is older than refreshS, or the reference is within 1/edgeShare of the half width of an edge.
import { FAST, type FastStock, type RefPrice } from "../../starknet/stockFast";
import { bandCall, bandShapeOk, type PriceBand, type SnCall } from "../../starknet/stockFastAbi";
import { INSTANT } from "../../starknet/stockFastInstant";
import { readKill, type FastStore } from "./stockFastStore";

export interface BandIo {
  now(): number; store: FastStore;
  stocks(): FastStock[];
  band(stock: FastStock): Promise<PriceBand | null>;
  reference(stock: FastStock): Promise<RefPrice | null>;
  send(calls: SnCall[]): Promise<{ tx: string }>;
  log(row: Record<string, unknown>): void;
  alarm(a: { key: string; level: "page" | "warn"; text: string }): Promise<void>;
}
export interface BandSet { minPx: bigint; maxPx: bigint; maxAgeS: number }
export type BandDecision = { action: "keep" | "skip"; why: string } | ({ action: "set"; why: string } & BandSet);

/** What to do for one stock. Pure. Prices are raw USDC (6 dp) per whole share (escrow.cairo PriceBand). */
export function bandPlan(p: { band: PriceBand | null; ref: RefPrice | null; nowMs: number }): BandDecision {
  const B = INSTANT.band, r = p.ref, nowS = Math.floor(p.nowMs / 1000);
  if (!r || r.sources < 2 || p.nowMs - r.at > FAST.refMaxAgeMs.sell || r.at > p.nowMs + 2_000 || !(r.usd > 0)) return { action: "skip", why: "no fresh two-source reference" };
  const centre = BigInt(Math.round(r.usd * 1e6)), half = (centre * BigInt(B.halfWidthBps)) / 10_000n;
  const next: BandSet = { minPx: centre - half, maxPx: centre + half, maxAgeS: B.maxAgeS };
  if (!bandShapeOk(next)) return { action: "skip", why: "the band would be outside what the escrow accepts" };
  const b = p.band;
  if (!b) return { action: "set", ...next, why: "no band yet" };
  const old = (b.minPx + b.maxPx) / 2n;
  const stepBps = old > 0n ? Number(((centre > old ? centre - old : old - centre) * 10_000n) / old) : Infinity;
  const age = nowS - b.setAt, oldHalf = (b.maxPx - b.minPx) / 2n, edge = oldHalf / BigInt(B.edgeShare);
  const nearEdge = centre <= b.minPx + edge || centre >= b.maxPx - edge;
  // refresh well before max_age - 60 s (build notes 9.10), or when the reference nears an edge
  if (age < Math.min(B.refreshS, b.maxAgeS - 60) && !nearEdge) return { action: "keep", why: "fresh and centred" };
  if (stepBps > B.maxStepBps) return { action: "skip", why: `the reference moved ${stepBps} bps since the last band (more than ${B.maxStepBps}): not followed` };
  return { action: "set", ...next, why: nearEdge ? "the reference is near an edge" : "the band is due" };
}

export async function bandPass(io: BandIo): Promise<{ set: string[]; skipped: string[] }> {
  const out = { set: [] as string[], skipped: [] as string[] };
  const kr = await readKill(io.store).catch(() => ({ v: null, read: false }));
  if (!kr.read || kr.v) { out.skipped.push("kill switch on or unread: bands are left to age out"); return out; }
  for (const s of io.stocks()) {
    const [band, ref] = await Promise.all([io.band(s).catch(() => null), io.reference(s).catch(() => null)]);
    const d = bandPlan({ band, ref, nowMs: io.now() });
    if (d.action === "keep") continue;
    if (d.action !== "set") {
      out.skipped.push(`${s.ticker}: ${d.why}`);
      if (/not followed/.test(d.why)) await io.alarm({ key: `fast:band:${s.ticker}`, level: "page", text: `${s.ticker}: ${d.why}. Instant swaps stop when the band ages out; check the price feeds.` }).catch(() => {});
      continue;
    }
    const set: BandSet = { minPx: d.minPx, maxPx: d.maxPx, maxAgeS: d.maxAgeS };
    try {
      const r = await io.send([bandCall(s.escrow, s.sToken, set)]);
      io.log({ ev: "band_set", ticker: s.ticker, min: String(set.minPx), max: String(set.maxPx), maxAge: set.maxAgeS, why: d.why, tx: r.tx });
      out.set.push(s.ticker);
    } catch (e) { out.skipped.push(`${s.ticker}: send failed`); io.log({ ev: "band_send_failed", ticker: s.ticker, error: String((e as Error)?.message ?? e).slice(0, 160) }); }
  }
  return out;
}
