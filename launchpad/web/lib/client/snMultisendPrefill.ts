"use client";
// Desk → Starknet multisender handoff: ADDRESSES ONLY (public; never a key), kept in this tab's sessionStorage for the
// one navigation and removed when read. Not a URL parameter, so the wallet list never lands in history or logs.
import { snAddress } from "@/lib/starknet/encode";

const KEY = "unipad.sn-multisend-prefill";

export function putMultisendPrefill(addresses: string[]): number {
  const ok = addresses.map((a) => snAddress(a)).filter((a): a is string => !!a);
  try { sessionStorage.setItem(KEY, JSON.stringify(ok)); } catch { /* private window: the copy button still works */ }
  return ok.length;
}

export function takeMultisendPrefill(): string[] {
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.map((a) => snAddress(String(a))).filter((a): a is string => !!a) : [];
  } catch { return []; }
}
