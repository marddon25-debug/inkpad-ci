// Small readers for what a server or a transaction holds. Anything that is not exactly the expected thing is null, never a guess.
import type { Addr } from "./chains";
import type { Ask, By, Hex, Refusal, Why } from "./types";
import { keyOf } from "./types";

export const isAddr = (x: unknown): x is Addr => typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);
export const isHex = (x: unknown): x is Hex => typeof x === "string" && /^0x([0-9a-fA-F]{2})*$/.test(x);
export const isHash = (x: unknown): x is Hex => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
/** A whole number of units, from "123" or "0x7b"; null for everything else (also for a fraction or a sign). */
export function units(x: unknown): bigint | null {
  if (typeof x === "bigint") return x >= 0n ? x : null;
  if (typeof x === "number") return Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : null;
  return typeof x === "string" && (/^\d{1,78}$/.test(x) || /^0x[0-9a-fA-F]{1,64}$/.test(x)) ? BigInt(x) : null;
}
export const num = (x: unknown): number | null => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
/** An address written into 32 bytes; null when anything stands in front of it. */
export const low20 = (b32: string): Addr | null => (/^0x0{24}[0-9a-fA-F]{40}$/.test(b32) ? (`0x${b32.slice(26)}` as Addr) : null);
/** A name from a server, fit to be shown: plain letters and digits, short. */
export const plainName = (x: unknown): string => (typeof x === "string" ? x.replace(/\(.*?\)/g, "").replace(/[^A-Za-z0-9 .+-]/g, "").trim().slice(0, 18) : "");
export const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

export const refuse = (by: By, ask: Ask, why: Why, note = "", limit?: bigint): Refusal => ({ by, why, key: keyOf(ask), ...(note ? { note } : {}), ...(limit !== undefined ? { limit } : {}) });
/** What a server's own trouble looks like: nothing came, too many questions, or it broke. The pair itself is fine. */
export const isBusy = (status: number): boolean => status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
