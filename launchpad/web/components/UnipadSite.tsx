"use client";
import { useEffect, useSyncExternalStore } from "react";
import { isUnipadHost } from "@/lib/site";
import { withBase } from "@/lib/basePath";

const noSub = () => () => {};
/** On UniPad's own domain (unipad.family / unipad.app). False on the server and the first client render, so
 *  hydration matches; for the first paint, CSS keys off html[data-site="unipad"] instead. */
export function useUnipadHost(): boolean {
  return useSyncExternalStore(noSub, () => isUnipadHost(window.location.hostname), () => false);
}

/** UniPad's palette (globals.css html[data-site="unipad"] carries the same values). */
export const UNIPAD_PINK = "#FF4FB0";
export const UNIPAD_MINT = "#5EE9C5";

/** UniPad's mark, "Wave": the u and n of "uni" drawn as one continuous pink wave, the i's dot in mint.
 *  `mono` draws it in one colour (e.g. on a pink or photo ground). */
export function UnipadMark({ size = 32, mono, className }: { size?: number; mono?: string; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className={className}>
      <path
        d="M8.5 21V39A10.5 10.5 0 0 0 29.5 39V30A10.5 10.5 0 0 1 50.5 30V49"
        fill="none" stroke={mono ?? UNIPAD_PINK} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round"
      />
      <circle cx="54" cy="13" r="5.5" fill={mono ?? UNIPAD_MINT} />
    </svg>
  );
}

/** "UniPad" set in the UI type ("Pad" in UniPad's pink), next to the mark in the nav and footer. */
export function UnipadName({ className = "" }: { className?: string }) {
  return <span className={className}>Uni<span style={{ color: UNIPAD_PINK }}>Pad</span></span>;
}

/** On UniPad's domains: UniPad's name in the tab title and page copy, and UniPad's favicon, on every page that is not
 *  STARKPad's (STARKPad keeps its own, see components/starknet/StarkpadTheme.tsx). Next re-adds the
 *  root layout's icon links and title on navigation, after this ran: watch the head and re-apply. */
export function UnipadSite() {
  useEffect(() => {
    if (!isUnipadHost(window.location.hostname)) return;
    const root = document.documentElement;
    root.setAttribute("data-site", "unipad");
    const apply = () => {
      if (root.hasAttribute("data-snpad")) return;
      if (/\bPad\b/.test(document.title)) document.title = document.title.replace(/\bPad\b/g, "UniPad");
      for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        const href = l.getAttribute("href") ?? "";
        if (href.includes("/unipad") || href.includes("/starkpad")) continue;
        const apple = l.rel === "apple-touch-icon";
        const svg = l.type === "image/svg+xml" || /\.svg(\?|$)/.test(href);
        l.setAttribute("href", withBase(apple ? "/unipad-180.png" : svg ? "/unipad-icon.svg" : "/unipad-32.png"));
        if (!svg && !apple) l.type = "image/png";
      }
    };
    apply();
    // Page copy: "UniPad" written into pages and panels (many are other products' own) reads
    // "UniPad" here. Display text only: inputs, editable fields, scripts and what wallets sign are
    // never touched. Runs after hydration, then on every change React makes.
    // The old name is assembled, never written whole: a repo-wide brand rename once rewrote this check's literal
    // into "UniPad", so every text node that SAYS UniPad was re-assigned, and each assignment is itself a
    // characterData mutation this observer hears: an endless loop that froze any page whose text changed to
    // contain "UniPad" (2026-10-27, Aptos token "UniPad Aptos Cat"). Write only when the text really changes.
    const OLD = ["ARC", "Pad"].join("");
    const NAME = new RegExp(`\\b${OLD}\\b`, "g");
    const SKIP = new Set(["SCRIPT", "STYLE", "TEXTAREA", "INPUT", "CODE", "PRE", "NOSCRIPT"]);
    const ATTRS = ["title", "aria-label", "alt", "placeholder"];
    const fixText = (t: Text) => {
      const v = t.nodeValue;
      if (!v || !v.includes(OLD)) return;
      const el = t.parentElement;
      if (!el || SKIP.has(el.tagName) || el.isContentEditable) return;
      const next = v.replace(NAME, "UniPad");
      if (next !== v) t.nodeValue = next;
    };
    const fixEl = (el: Element) => {
      if (SKIP.has(el.tagName)) return;
      for (const a of ATTRS) {
        const v = el.getAttribute(a);
        if (!v || !v.includes(OLD)) continue;
        const next = v.replace(NAME, "UniPad");
        if (next !== v) el.setAttribute(a, next);
      }
    };
    const sweep = (node: Node) => {
      if (root.hasAttribute("data-snpad")) return;
      if (node.nodeType === Node.TEXT_NODE) return fixText(node as Text);
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      fixEl(node as Element);
      const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (n.nodeType === Node.TEXT_NODE) fixText(n as Text);
        else fixEl(n as Element);
      }
    };
    sweep(document.body);
    const body = new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === "characterData") fixText(m.target as Text);
        else if (m.type === "attributes") fixEl(m.target as Element);
        else m.addedNodes.forEach(sweep);
      }
    });
    body.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    const watch = new MutationObserver(apply);
    watch.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    // Leaving STARKPad (the attribute goes) hands the tab back to UniPad.
    const snpad = new MutationObserver(apply);
    snpad.observe(root, { attributes: true, attributeFilter: ["data-snpad"] });
    return () => { watch.disconnect(); snpad.disconnect(); body.disconnect(); };
  }, []);
  return null;
}
