// How INK Launcher writes an address: with its capital letters, as wallets and the explorer write it. A trade that has just landed
// and the list of all tokens bring it in small letters, and the same wallet would stand there in two ways.
import { getAddress } from "viem";
import { shortAddr } from "@/lib/format";

/** The whole address (as it came, when it is none). */
export function inkWhole(a: string): string { try { return getAddress(a); } catch { return a; } }
/** Its first and last letters: 0x7099…79C8. "" for nobody. */
export const inkAddr = (a?: string | null): string => (a ? shortAddr(inkWhole(a)) : "");
