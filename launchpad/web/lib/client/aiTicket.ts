"use client";
// Hands a chat-built ticket to the trade panel. Same page: a window event the panel for that token
// listens to. Another page: the ticket waits in sessionStorage for one navigation and the token's
// panel picks it up on mount. Either way the panel only FILLS its ticket; the user signs.
import { useEffect, useRef } from "react";
import { AI_CHAT_ENABLED, AI_TICKET_EVENT, AI_TICKET_STORE, AI_TICKET_TTL_MS, type TicketPrefill } from "@/lib/ai/tradeIntent";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Fill the open panel when it trades this token; returns whether one picked it up. */
export function sendTicket(p: TicketPrefill): boolean {
  if (typeof window === "undefined") return false;
  const e = new CustomEvent<TicketPrefill & { taken?: boolean }>(AI_TICKET_EVENT, { detail: { ...p } });
  window.dispatchEvent(e);
  return !!e.detail.taken;
}
/** Park a ticket for the token page the user is about to open. */
export function parkTicket(p: TicketPrefill): void {
  try { sessionStorage.setItem(AI_TICKET_STORE, JSON.stringify({ at: Date.now(), p })); } catch { /* private mode: they fill it by hand */ }
}

/** Call from a trade panel: `apply` runs for each chat ticket for `token` (live, or parked before a navigation). */
export function useAiTicket(token: string, apply: (p: TicketPrefill) => void): void {
  const fn = useRef(apply);
  fn.current = apply;
  useEffect(() => {
    if (!AI_CHAT_ENABLED || !token) return;
    const on = (e: Event) => {
      const d = (e as CustomEvent<TicketPrefill & { taken?: boolean }>).detail;
      if (!d || !same(d.token, token)) return;
      d.taken = true;
      fn.current(d);
    };
    window.addEventListener(AI_TICKET_EVENT, on);
    try {
      const raw = sessionStorage.getItem(AI_TICKET_STORE);
      const v = raw ? (JSON.parse(raw) as { at: number; p: TicketPrefill }) : null;
      if (v && Date.now() - v.at < AI_TICKET_TTL_MS && same(v.p.token, token)) {
        sessionStorage.removeItem(AI_TICKET_STORE);
        fn.current(v.p);
      }
    } catch { /* nothing parked */ }
    return () => window.removeEventListener(AI_TICKET_EVENT, on);
  }, [token]);
}
