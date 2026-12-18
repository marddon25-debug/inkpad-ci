// STRK / USD price alerts on the bundle desk (owner 2026-12-12: "we need to have alerts there for zones"): levels and
// zones the user sets in the STRK card; alerts when the price enters or leaves a zone, crosses a level up or down, or
// moves X % within N minutes; one-shot or repeating with a cooldown. Prices are the shared cached STRK feed
// (/api/starknet/strk-chart, one Binance read for every viewer). An unknown price (or no earlier price to compare)
// never fires. Pure; scripts/strk-alerts.test.mjs.

export type StrkAlertKind = "enter" | "exit" | "crossUp" | "crossDown" | "move";
export const STRK_ALERT_KINDS: Record<StrkAlertKind, string> = {
  enter: "Price enters the zone",
  exit: "Price leaves the zone",
  crossUp: "Price goes above",
  crossDown: "Price goes below",
  move: "Moves % within minutes",
};
export interface StrkAlert {
  id: string; name: string; on: boolean; kind: StrkAlertKind;
  /** the level (cross) or the zone's low (enter / exit) */
  lo: number | null;
  /** the zone's high (enter / exit) */
  hi: number | null;
  /** move: at least this % either way ... */
  pct: number | null;
  /** ... within this many minutes */
  mins: number | null;
  repeat: boolean;
  cooldownMin: number;
  firedAt: number | null;
  /** a one-shot alert that fired: off until edited */
  done: boolean;
}
export interface PricePoint { t: number; p: number }

export const STRK_ALERTS_KEY = "starkpad.strk-alerts.v1";
export const STRK_HISTORY_MS = 24 * 3600_000;
export const STRK_ALERTS_MAX = 40;

const known = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

export function newStrkAlert(id: string, p: Partial<StrkAlert> = {}): StrkAlert {
  return { id, name: "", on: true, kind: "crossUp", lo: null, hi: null, pct: null, mins: null, repeat: false, cooldownMin: 5, firedAt: null, done: false, ...p };
}

/** The zone as [low, high] (either order typed), or null when a bound is unknown. */
export function zoneOf(a: Pick<StrkAlert, "lo" | "hi">): [number, number] | null {
  if (!known(a.lo) || !known(a.hi)) return null;
  return a.lo <= a.hi ? [a.lo, a.hi] : [a.hi, a.lo];
}
const inside = (p: number, z: [number, number]) => p >= z[0] && p <= z[1];

/** Whether the alert's condition holds between the previous price and this one (no cooldown, no on / done check). */
export function crossed(a: StrkAlert, prev: number | null, price: number | null, hist: readonly PricePoint[], now: number): boolean {
  if (!known(price)) return false;
  switch (a.kind) {
    case "enter": case "exit": {
      const z = zoneOf(a);
      if (!z || !known(prev)) return false;
      return a.kind === "enter" ? !inside(prev, z) && inside(price, z) : inside(prev, z) && !inside(price, z);
    }
    case "crossUp": return known(a.lo) && known(prev) && prev < a.lo && price >= a.lo;
    case "crossDown": return known(a.lo) && known(prev) && prev > a.lo && price <= a.lo;
    case "move": {
      if (!known(a.pct) || !known(a.mins)) return false;
      const from = now - a.mins * 60_000;
      const base = hist.find((x) => x.t >= from && known(x.p));
      if (!base || base.t >= now) return false;
      return Math.abs((price / base.p - 1) * 100) >= a.pct - 1e-9; // (5% of 0.1 is 4.9999… in floats)
    }
  }
}

/** Ready to fire: on, not a spent one-shot, out of its cooldown. */
export function armed(a: StrkAlert, now: number): boolean {
  if (!a.on || a.done) return false;
  return a.firedAt === null || now - a.firedAt >= Math.max(0, a.cooldownMin) * 60_000;
}

export function describeStrkAlert(a: StrkAlert, fmt: (n: number) => string = (n) => `$${n}`): string {
  const z = zoneOf(a);
  const s = a.kind === "enter" ? (z ? `enters ${fmt(z[0])} to ${fmt(z[1])}` : "enters the zone")
    : a.kind === "exit" ? (z ? `leaves ${fmt(z[0])} to ${fmt(z[1])}` : "leaves the zone")
      : a.kind === "crossUp" ? `goes above ${known(a.lo) ? fmt(a.lo) : "-"}`
        : a.kind === "crossDown" ? `goes below ${known(a.lo) ? fmt(a.lo) : "-"}`
          : `moves ${a.pct ?? "-"}% within ${a.mins ?? "-"} min`;
  return `STRK ${s}${a.repeat ? `, repeats (${a.cooldownMin} min cooldown)` : ", once"}`;
}

/** One price tick: which alerts fire, and the alerts updated (fired time, one-shots spent). */
export function stepStrkAlerts(alerts: readonly StrkAlert[], prev: number | null, price: number | null, hist: readonly PricePoint[], now: number): { alerts: StrkAlert[]; fired: StrkAlert[] } {
  const fired: StrkAlert[] = [];
  const next = alerts.map((a) => {
    if (!armed(a, now) || !crossed(a, prev, price, hist, now)) return a;
    const b = { ...a, firedAt: now, done: !a.repeat };
    fired.push(b);
    return b;
  });
  return { alerts: fired.length ? next : [...alerts], fired };
}

/** The price history kept for "% within N minutes": the newest point appended, older than 24 h dropped. */
export function pushPrice(hist: readonly PricePoint[], p: number | null, now: number): PricePoint[] {
  const kept = hist.filter((x) => now - x.t <= STRK_HISTORY_MS);
  return known(p) ? [...kept, { t: now, p }] : kept;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
/** Stored alerts read defensively (user-editable storage). */
export function parseStrkAlerts(raw: unknown): StrkAlert[] {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    if (!x || typeof x.id !== "string" || !(x.kind in STRK_ALERT_KINDS)) return [];
    return [{
      id: x.id.slice(0, 40), name: String(x.name ?? "").slice(0, 60), on: x.on !== false, kind: x.kind as StrkAlertKind,
      lo: num(x.lo), hi: num(x.hi), pct: num(x.pct), mins: num(x.mins), repeat: x.repeat === true,
      cooldownMin: Math.min(1440, Math.max(0, Number(x.cooldownMin) || 0)), firedAt: num(x.firedAt), done: x.done === true,
    }];
  }).slice(0, STRK_ALERTS_MAX);
}
