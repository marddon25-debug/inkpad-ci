// Wallets handed from /tools to another UniPad page (the bundler), held in this tab's memory only: a client-side
// navigation keeps this module alive, a reload or a new tab drops it. Never written to storage, never sent anywhere.
import type { Hex } from "viem";

export interface WalletHandoff { keys: Hex[]; chain: string; note: string }
let pending: WalletHandoff | null = null;

export const handWallets = (h: WalletHandoff) => { pending = h; };
/** What is waiting, without taking it. */
export const peekHandoff = (): WalletHandoff | null => pending;
/** Take it (once). */
export const takeHandoff = (): WalletHandoff | null => { const h = pending; pending = null; return h; };
