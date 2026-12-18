"use client";
// This browser's records of cross-chain buys whose arrival swap hasn't landed yet (lib/starknet/unfinishedBuy.ts).
// Public facts only (addresses, amounts, chain names); never a key or a signature.
import { addArrival, ARRIVALS_KEY, dropArrival, parseArrivals, type ArrivalRecord } from "@/lib/starknet/unfinishedBuy";

const subs = new Set<() => void>();
export const subscribeArrivals = (f: () => void) => (subs.add(f), () => void subs.delete(f));

export function readArrivals(): ArrivalRecord[] {
  try { return parseArrivals(localStorage.getItem(ARRIVALS_KEY)); } catch { return []; }
}
function write(list: ArrivalRecord[]) {
  try { localStorage.setItem(ARRIVALS_KEY, JSON.stringify(list)); } catch { /* private mode: no line next time */ }
  subs.forEach((f) => f());
}
/** Arrivals of a run still working in this tab ("account:coin"): not offered as waiting until the run ends. */
const inFlight = new Set<string>();
const k = (starknet: string, sell: string) => { try { return `${BigInt(starknet).toString(16)}:${BigInt(sell).toString(16)}`; } catch { return ""; } };
export const isInFlight = (starknet: string, sell: string) => inFlight.has(k(starknet, sell));
export function recordArrival(r: ArrivalRecord) {
  inFlight.add(k(r.starknet, r.sell));
  write(addArrival(readArrivals(), r));
}
/** The run on this account ended (done, failed, stopped or kept). */
export function endArrivalRun(starknet: string) {
  let hex = "";
  try { hex = BigInt(starknet).toString(16) + ":"; } catch { return; }
  for (const x of [...inFlight]) if (x.startsWith(hex)) inFlight.delete(x);
  subs.forEach((f) => f());
}
export const clearArrival = (starknet: string, sell: string) => write(dropArrival(readArrivals(), starknet, sell));
