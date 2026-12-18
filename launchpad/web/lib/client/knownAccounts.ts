"use client";
// Which STARKPad account ADDRESS a wallet opened in this browser (public facts only: a wallet address and a Starknet
// address; never a key or a signature). Owner 2026-12-10: one address per wallet, easy to recall and check. So:
//   - the wallet panel shows the remembered address and its holdings with NO signature (balances are public reads);
//   - an open signs ONCE and must re-derive exactly this address (lib/starknet/virtualAccount.ts unlockVirtualAccount
//     `known`), else it is refused and the funds stay here;
//   - `confirmed`: two signatures made at different times gave this address (an open that matched, a confirm before
//     the first deposit, or the two-signature proof every record written before 2026-12-10 came from). An account that
//     isn't confirmed yet asks once more before its first deposit (lib/client/virtualStarknet.ts ensureVirtualConfirmed).
// Stored as the plain address when confirmed (the format every earlier build wrote and reads), { a, c: 0 } when not.
// No crypto imported here (the buy panel reads it before the account code loads): the id normalizes like
// lib/starknet/virtualAccount.ts normalizeSource (EVM lowercased, Solana base58 as is).
import type { MessageGen, SourceKind } from "@/lib/starknet/virtualAccount";

const KNOWN_KEY = "starkpad:sn-account:known:v1";
const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const norm = (kind: SourceKind, source: string) => {
  const a = String(source).trim();
  if (kind === "evm") return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : "";
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) ? a : "";
};
const knownId = (kind: SourceKind, source: string, gen: MessageGen) => { const n = norm(kind, source); return n ? `${kind}:${gen}:${n}` : ""; };

export interface KnownRecord { address: string; confirmed: boolean }

/** The record as stored (a plain address = confirmed; { a, c: 0 } = opened once, not confirmed yet). */
export function parseKnown(v: unknown): KnownRecord | null {
  // only ever a Starknet address: a damaged or edited line is no record (the stand-in receiver is quoted instead)
  if (typeof v === "string") return FELT.test(v) ? { address: v, confirmed: true } : null;
  const o = v as { a?: unknown; c?: unknown } | null;
  if (o && typeof o === "object" && typeof o.a === "string" && FELT.test(o.a)) return { address: o.a, confirmed: o.c === 1 };
  return null;
}

export function knownRecord(kind: SourceKind, source: string, gen: MessageGen): KnownRecord | null {
  try {
    const id = knownId(kind, source, gen);
    return id ? parseKnown((JSON.parse(localStorage.getItem(KNOWN_KEY) || "{}") as Record<string, unknown>)[id]) : null;
  } catch { return null; }
}
export function knownAddress(kind: SourceKind, source: string, gen: MessageGen): string | null {
  return knownRecord(kind, source, gen)?.address ?? null;
}
export function rememberAddress(kind: SourceKind, source: string, gen: MessageGen, address: string, confirmed = true): void {
  try {
    const id = knownId(kind, source, gen);
    if (!id || !FELT.test(address)) return;
    const m = JSON.parse(localStorage.getItem(KNOWN_KEY) || "{}") as Record<string, unknown>;
    delete m[id]; // (re-inserted last: the newest records survive the cap below)
    m[id] = confirmed ? address : { a: address, c: 0 };
    const keys = Object.keys(m);
    for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete m[k];
    localStorage.setItem(KNOWN_KEY, JSON.stringify(m));
    emitKnown();
  } catch { /* private mode: nothing remembered; the next open is a first open again */ }
}

/** The panel re-reads the records when one changes (this tab or another). */
const subs = new Set<() => void>();
function emitKnown() { subs.forEach((f) => f()); }
export function subscribeKnown(f: () => void): () => void {
  subs.add(f);
  const onStorage = (e: StorageEvent) => { if (e.key === KNOWN_KEY) f(); };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => { subs.delete(f); if (typeof window !== "undefined") window.removeEventListener("storage", onStorage); };
}

/** The address this wallet's account had last time (its one text), to quote a route for it BEFORE the account is
 *  unlocked. Quotes only: a route is sent only for the address the unlock actually derives. */
export const knownForSource = (kind: SourceKind, source: string | null | undefined): string | null => (source ? knownAddress(kind, source, kind === "solana" ? 2 : 1) : null);
