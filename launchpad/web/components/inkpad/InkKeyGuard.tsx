"use client";
// On every page of INK Launcher, for the wallets' keys:
//   - a private key or a recovery phrase that lands in any field but the Bundler's import box does not stay there. A search asks
//     the server while one types, a launch writes its text on the chain for good, and some fields are kept in the browser;
//   - the Bundler is opened and left as a document of its own (lib/inkpad/ownPage.ts).
// Tested in scripts/inkpad-secrets.test.mjs.
import { useLayoutEffect } from "react";
import { useToast } from "@/components/Toast";
import { inkWhole } from "@/lib/inkpad/ownPage";
import { inkHasKey, inkIsPhrase, inkWithoutKeys } from "@/lib/inkpad/secrets";

const KEY = "That looks like a private key, so it was left out. Keys go only into the Bundler's import box.";
const PHRASE = "That looks like a recovery phrase, so it was left out. This site never needs one.";
const SENDING = "Your transactions are still being sent. Press again to leave.";
/** Before anything else on the page hears of it. */
const FIRST = { capture: true };
type Field = HTMLInputElement | HTMLTextAreaElement;
const text = (el: EventTarget | null): Field | null => { const f = el as Field | null; return f && (f.tagName === "TEXTAREA" || (f.tagName === "INPUT" && f.type !== "file")) ? f : null; };
const within = (e: Event, what: string): boolean => !!(e.target as Element | null)?.closest?.(what);
/** The import box takes keys in: it sees to them itself. */
const box = (e: Event): boolean => within(e, "[data-ink-own-keys]");
/** (past React, which then sees the field change and takes over what is left) */
const write = (el: Field, v: string): void => { Object.getOwnPropertyDescriptor(el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, "value")?.set?.call(el, v); };

export function InkKeyGuard() {
  const toast = useToast();
  // (before the page hands on what was typed into it while it loaded: InkTouch)
  useLayoutEffect(() => {
    let sure = 0, half: { el: Field; was: string } | null = null;
    const say = (t: string) => toast({ kind: "info", text: t }); // (not an error: those are reported)
    const brought = (e: Event) => {
      const t = ((e as ClipboardEvent).clipboardData ?? (e as DragEvent).dataTransfer)?.getData("text/plain") ?? "";
      // (a token's description can be a dozen short words and nothing else)
      const why = inkHasKey(t) ? KEY : inkIsPhrase(t) && !within(e, "[data-ink-prose]") ? PHRASE : "";
      if (!why || box(e)) return;
      e.preventDefault(); e.stopImmediatePropagation(); say(why);
    };
    // What a phone's keyboard puts in from the clipboard is no "paste". A field for a wallet's address takes 42 signs of it: the
    // rest of the key is cut off, and what is left looks like an address. So the whole piece is looked at before it goes in.
    const coming = (e: Event) => {
      const el = text(e.target), t = (e as InputEvent).data ?? (e as InputEvent).dataTransfer?.getData("text/plain") ?? "";
      if (!el || box(e) || !inkHasKey(t)) return;
      e.preventDefault();
      if (e.defaultPrevented) { e.stopImmediatePropagation(); say(KEY); } else half = { el, was: el.value }; // (some do not ask: it is taken out again below)
    };
    // (typed, dictated, put in by a password store)
    const typed = (e: Event) => {
      const el = text(e.target), was = half?.el === el ? half?.was : undefined;
      half = null;
      if (!el || box(e) || (was === undefined && !inkHasKey(el.value))) return;
      write(el, was ?? inkWithoutKeys(el.value)); say(KEY);
    };
    const link = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
      if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (a.origin !== window.location.origin || (a.target && a.target !== "_self") || a.hasAttribute("download") || !inkWhole(window.location.pathname, a.pathname)) return;
      e.preventDefault();
      // (leaving cuts off what is being sent: only on a second press)
      const going = document.querySelector("[data-desk-sending]");
      if (going && Date.now() > sure) { sure = Date.now() + 8_000; e.stopImmediatePropagation(); say(SENDING); return; }
      going?.removeAttribute("data-desk-sending"); // (asked and answered: the browser does not ask once more)
      window.location.assign(a.href);
    };
    document.addEventListener("paste", brought, FIRST);
    document.addEventListener("drop", brought, FIRST);
    document.addEventListener("beforeinput", coming, FIRST);
    document.addEventListener("input", typed, FIRST);
    document.addEventListener("click", link, FIRST);
    return () => {
      document.removeEventListener("paste", brought, FIRST);
      document.removeEventListener("drop", brought, FIRST);
      document.removeEventListener("beforeinput", coming, FIRST);
      document.removeEventListener("input", typed, FIRST);
      document.removeEventListener("click", link, FIRST);
    };
  }, [toast]);
  return null;
}
