"use client";
// The Starknet ?ref= capture alone (no wallet code): loaded site-wide by components/ReferralCapture.tsx.
import { snFelt } from "@/lib/starknet/comments";

export const SN_REF_KEY = "unipad.sn-ref";

/** Stores a Starknet ?ref= (first touch) and strips it from the URL; EVM codes are left to captureRef. */
export function captureSnRef(): void {
  try {
    const p = new URLSearchParams(window.location.search);
    const raw = p.get("ref") ?? "";
    if (raw.length <= 42 || !snFelt(raw)) return;
    if (!localStorage.getItem(SN_REF_KEY)) localStorage.setItem(SN_REF_KEY, snFelt(raw));
    p.delete("ref");
    const qs = p.toString();
    window.history.replaceState({}, "", window.location.pathname + (qs ? `?${qs}` : "") + window.location.hash);
  } catch { /* private mode */ }
}
