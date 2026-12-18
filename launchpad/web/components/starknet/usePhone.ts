"use client";
// Whether Discover shows its phone layout (lib/starknet/phoneBoard.ts PHONE_MAX_PX). null until the browser answers
// (the server render and the first paint): callers render both layouts then, each hidden by CSS on the other width,
// so nothing jumps; once known, only the one on screen is mounted.
import { useSyncExternalStore } from "react";
import { PHONE_MAX_PX } from "@/lib/starknet/phoneBoard";

const QUERY = `(max-width: ${PHONE_MAX_PX + 0.98}px)`;
const subscribe = (cb: () => void) => {
  const m = window.matchMedia?.(QUERY);
  m?.addEventListener?.("change", cb);
  return () => m?.removeEventListener?.("change", cb);
};
const snap = () => (typeof window.matchMedia === "function" ? window.matchMedia(QUERY).matches : false);

export function usePhone(): boolean | null {
  return useSyncExternalStore<boolean | null>(subscribe, snap, () => null);
}
