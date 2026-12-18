// $STARKPAD migration: the numbers of the disclosure paragraph (disclosure.json), generated at launch from the real
// snapshot and the old pool's state (docs/STARKPAD_MIGRATION_GO.md 6.1; model ops/migration-sim/model.mjs). Every
// value is a plain number or null; null (or anything malformed) is unknown and the page shows "-". The fixed terms
// (1,350,000,000 supply, 350,000,000 team, 4% fee, 30/90/120/150 days) are the contract's constants, not config.
// `pauser`: "0x0" = no pause key, an address = the pause key, null = not known yet (the chain's setup() wins).
// Client-safe, no SDK.
import RAW from "./disclosure.json";
import { snAddress } from "../encode";

export interface RunCase { withRun: number | null; withoutRun: number | null; changePct: number | null }
export interface MigrationDisclosure {
  priceBlock: number | null;
  /** "none", a canonical address, or null (unknown). */
  pauser: "none" | string | null;
  ownerLinkedTokens: number | null;
  teamPctSupply: number | null;
  circulatingPct: { all: number | null; p70: number | null; p40: number | null };
  bidsTeamPct: { all: number | null; p70: number | null; p40: number | null };
  strkArrives: { p70: RunCase; p40: RunCase };
}

const n = (v: unknown, min = -Infinity, max = Infinity): number | null => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);
const pct = (v: unknown) => n(v, 0, 100);
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const run = (v: unknown): RunCase => { const o = obj(v); return { withRun: n(o.withRun, 0), withoutRun: n(o.withoutRun, 0), changePct: n(o.changePct, -100, 100) }; };

/** Reads the config; anything malformed reads as unknown, never as a number. */
export function parseDisclosure(raw: unknown): MigrationDisclosure {
  const o = obj(raw);
  const pb = n(o.priceBlock, 1);
  let pauser: MigrationDisclosure["pauser"] = null;
  if (typeof o.pauser === "string") {
    try { pauser = BigInt(o.pauser) === 0n ? "none" : snAddress(o.pauser) || null; } catch { pauser = null; }
  }
  const c = obj(o.circulatingPct), b = obj(o.bidsTeamPct), s = obj(o.strkArrives);
  return {
    priceBlock: pb !== null && Number.isSafeInteger(pb) ? pb : null,
    pauser,
    ownerLinkedTokens: n(o.ownerLinkedTokens, 0),
    teamPctSupply: pct(o.teamPctSupply),
    circulatingPct: { all: pct(c.all), p70: pct(c.p70), p40: pct(c.p40) },
    bidsTeamPct: { all: pct(b.all), p70: pct(b.p70), p40: pct(b.p40) },
    strkArrives: { p70: run(s.p70), p40: run(s.p40) },
  };
}

export const MIGRATION_DISCLOSURE: MigrationDisclosure = parseDisclosure(RAW);
