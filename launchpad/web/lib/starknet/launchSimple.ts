// STARKPad launch page, simplest path (owner 2026-12-13: "make things even simpler on the launcher, like user can choose
// tax or without .. starting mcap needs to be with a slider, rather than typing numbers, launch style could be
// determined when going to fees section, fee tier needs to be chosen, starkpad fees are stable, rewards and fees
// distribution, we can set between them, buyback and burn, holders, marketing wallet .. also, add starkpad token to be
// paired with incoming launches"). The pure logic behind the form: the starting-cap slider's stops, the tax choice, the
// creator-side split the DEPLOYED contracts take, and the $STARKPAD pair row. Import-free and client-safe
// (scripts/starknet-launch-simple.test.mjs). The server (lib/server/starknet/launch.ts) checks every value again.

// ── starting market cap: a slider on fixed stops (no typing) ─────────────────────────────────────────────────────────
/** The slider's stops, USD. The planner takes any cap from the minimum to $1B; these are the useful ones. */
export const MCAP_STOPS = [100, 250, 500, 1_000, 2_000, 3_000, 5_000, 7_500, 10_000, 15_000, 20_000, 25_000, 35_000, 50_000, 75_000, 100_000, 150_000, 250_000, 500_000, 1_000_000] as const;
/** The stops a creator may pick: at or above `minUsd` (STARKPad's own wallet may open lower). */
export const mcapStops = (minUsd: number): number[] => MCAP_STOPS.filter((s) => s >= minUsd);
/** The stop nearest a cap (log distance), as an index into `stops`; the first stop for anything unreadable. */
export function stopIndexOf(usd: string | number, stops: readonly number[]): number {
  const v = Number(usd);
  if (!stops.length) return 0;
  if (!Number.isFinite(v) || v <= 0) return 0;
  let best = 0;
  for (let i = 1; i < stops.length; i++) if (Math.abs(Math.log(stops[i] / v)) < Math.abs(Math.log(stops[best] / v))) best = i;
  return best;
}

// ── tax or no tax ────────────────────────────────────────────────────────────────────────────────────────────────────
/** Tax steps, % of every buy and sell (the token's cap: meme <= 2%, utility <= 6%; lib/starknet/constants.ts). */
export const TAX_STEPS = [0.5, 1, 1.5, 2, 3, 4, 5, 6] as const;
export const MEME_TAX_MAX_PCT = 2;
export const TAX_MAX_PCT = 6;
/** The token type a tax needs: over 2% only a utility token may charge it (the server's own cap). */
export const kindForTax = (taxPct: number, cur: "meme" | "utility"): "meme" | "utility" => (taxPct > MEME_TAX_MAX_PCT ? "utility" : cur);
/** The values "No tax" / "Tax" set. Turning tax on starts at 1% (a meme token keeps its type); off clears tax and burn. */
export function taxChoice(on: boolean, cur: { kind: "meme" | "utility"; taxPct: number; burnPct: number }): { kind: "meme" | "utility"; taxPct: number; burnPct: number } {
  if (!on) return { kind: cur.kind, taxPct: 0, burnPct: 0 };
  const taxPct = cur.taxPct > 0 ? cur.taxPct : 1;
  return { kind: kindForTax(taxPct, cur.kind), taxPct, burnPct: cur.burnPct };
}

// ── the creator side of the trading fee ──────────────────────────────────────────────────────────────────────────────
/** What the DEPLOYED fee locker takes for the creator's side. v6 (live): a holder share of 0/25/50/75/100% (the rest
 *  to the creator's wallet, which may be a marketing wallet). Buyback and burn, and a marketing bucket beside the
 *  creator's, need the v7 locker (cairo/starkpad/src/buyback_locker.cairo), not deployed: shown, disabled, with why. */
export const V6_HOLDER_STEPS = [0, 25, 50, 75, 100] as const;
export const V7_MISSING = "Needs STARKPad's v7 fee locker, not live yet";
export type Bucket = { key: "holders" | "you" | "buyback" | "marketing"; label: string; pct: number | null; note: string; off: string };
/** The v6 split rows: holders and you (your wallet: personal or marketing), always summing to 100; buyback and a
 *  separate marketing bucket listed as not available. `holdersPct` must be one of V6_HOLDER_STEPS. */
export function v6Buckets(holdersPct: number): Bucket[] {
  const h = (V6_HOLDER_STEPS as readonly number[]).includes(holdersPct) ? holdersPct : 50;
  return [
    { key: "holders", label: "Holders", pct: h, note: "paid to holders over 24 h", off: "" },
    { key: "you", label: "You", pct: 100 - h, note: "to your wallet (or a marketing wallet)", off: "" },
    { key: "buyback", label: "Buyback and burn", pct: null, note: "", off: V7_MISSING },
    { key: "marketing", label: "Separate marketing share", pct: null, note: "", off: V7_MISSING },
  ];
}
/** The nearest v6 holder step for a slider position (0-100). */
export const holderStepOf = (pct: number): number => V6_HOLDER_STEPS.reduce((b, s) => (Math.abs(s - pct) < Math.abs(b - pct) ? s : b), 50 as number);

// ── $STARKPAD as a pair ──────────────────────────────────────────────────────────────────────────────────────────────
/** Why $STARKPAD can't be picked (shown on its greyed row). Open since 2026-12-14 (owner: no migration); the row is
 *  only greyed when the pair is closed with NEXT_PUBLIC_STARKPAD_PAIR=0 (lib/starknet/starkpadPair.ts). */
export const STARKPAD_PAIR_SOON = "Closed for now";
export type PairRow = { address: string; symbol: string; name: string; disabled?: string };
/** The pair rows for the picker: the live list as it is, plus a greyed $STARKPAD row (second) while its pair is dark.
 *  `logoAddress` only gives the row its logo; a disabled row can never be picked. */
export function pairRows(live: readonly { address: string; symbol: string; name: string }[], logoAddress: string): PairRow[] {
  const rows: PairRow[] = live.map((q) => ({ address: q.address, symbol: q.symbol, name: q.name }));
  if (rows.some((r) => r.symbol.toUpperCase() === "STARKPAD")) return rows;
  const soon: PairRow = { address: logoAddress, symbol: "STARKPAD", name: "STARKPad", disabled: STARKPAD_PAIR_SOON };
  return rows.length ? [rows[0], soon, ...rows.slice(1)] : [soon];
}
