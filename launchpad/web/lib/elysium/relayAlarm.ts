// The relay alarm line for ElysPad's owner page (components/elysium/RelayHealthCard.tsx). No "@/" imports: the unit
// test (scripts/elysium-relay-alarm.test.mjs) runs it from node.
export type RelayStats = {
  balance: number | null; low: boolean; floor: number; spentHour: number; spentDay: number; postsHour: number; postsDay: number;
  costPerPost: number | null; postsLeft: number | null; capHourly: number; capDaily: number; capHit: "hour" | "day" | null;
  /** sends go straight to Elysium's sequencer (Conduit, 2026-11-09): the relayer's HyperEVM gas only pays the fallback */
  sequencer?: boolean;
};
export type RelayCfg = { relay?: string; relayer?: string | null; relayStats?: RelayStats };

const short = (v: number) => (v >= 1 ? v.toFixed(2) : v >= 0.001 ? v.toFixed(4) : v > 0 ? v.toPrecision(2) : "0");
export const relayHype = (v: number | null | undefined) => (v == null ? "-" : `${short(v)} HYPE`);
const hype = relayHype;

/** What the owner must know first, in one line (null when all is well). */
export function relayAlarm(c: RelayCfg | null): { level: "err" | "warn"; text: string } | null {
  const s = c?.relayStats;
  if (!c || !s) return null;
  if (s.balance != null && s.balance < s.floor) return { level: "err", text: `The relayer is out of HyperEVM gas (${hype(s.balance)}, needs ${s.floor}). Sends go through the public node and land in about 50 s instead of 12 s. Top it up.` };
  if (s.capHit) return { level: "warn", text: `The ${s.capHit === "hour" ? "hourly" : "daily"} spend cap is reached (${hype(s.capHit === "hour" ? s.capHourly : s.capDaily)}). Sends go through the public node until it clears.` };
  if (s.low) return { level: "warn", text: `The relayer is low: ${hype(s.balance)}${s.postsLeft != null ? `, about ${s.postsLeft.toLocaleString()} posts left` : ""}. Top it up soon.` };
  return null;
}

/** The same state for the Elysium bundle page (2026-11-08: the hourly cap tripped mid-run and the owner's sells crawled
 *  in one by one with nothing on screen saying why). Null while bundles land together. */
export function relayNotice(c: RelayCfg | null): { level: "err" | "warn"; text: string } | null {
  const s = c?.relayStats;
  if (!c || !s) return null;
  if (s.sequencer && c.relay === "relayer") return null; // straight to the sequencer: the relayer's gas doesn't slow anything
  const slow = "Bundles still go through, but one wallet at a time through the public node (about 50 s each), not all together.";
  if (s.balance != null && s.balance < s.floor) return { level: "err", text: `Fast relay paused: the relayer is out of HyperEVM gas. ${slow}` };
  if (s.capHit) return { level: "warn", text: `Fast relay paused: its ${s.capHit === "hour" ? "hourly" : "daily"} spend cap (${hype(s.capHit === "hour" ? s.capHourly : s.capDaily)}) is used up. ${slow}` };
  if (c.relay && c.relay !== "relayer") return { level: "warn", text: `Fast relay paused. ${slow}` };
  if (s.low) return { level: "warn", text: `The fast relay is low on HyperEVM gas (${hype(s.balance)}${s.postsLeft != null ? `, about ${s.postsLeft.toLocaleString("en-US")} posts left` : ""}). Past that, bundles land one wallet at a time.` };
  return null;
}

