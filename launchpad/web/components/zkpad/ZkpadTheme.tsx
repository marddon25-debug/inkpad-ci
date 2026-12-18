"use client";
import { useLayoutEffect } from "react";
import { withBase } from "@/lib/basePath";
import { ZKPAD } from "@/lib/zkpad/site";

// While mounted (every /zk page), <html> wears STARKPad's material (data-snpad, app/globals.css) in ZKPad's hue
// (data-zkpad, app/(zkpad)/zk/zkpad.css), the tab shows ZKPad's own icon, and the browser bar its colour. The layout's
// pre-paint script sets the two attributes before the first paint; this keeps them through client navigation and
// removes them when the visitor leaves /zk, so the page they go to wears its own colours again.
//
// data-snpad is also what stops the shared rename sweep (components/UnipadSite.tsx) from touching these pages.

let wantedTitle = "";
/** A ZKPad page's own tab title (a token's ticker), kept when Next resets document.title after navigation. */
export function setZkpadTitle(title: string) {
  wantedTitle = title;
  if (title && typeof document !== "undefined") document.title = title;
}

export function ZkpadTheme() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-snpad", "");
    root.setAttribute("data-zkpad", "");
    const meta = document.querySelector('meta[name="theme-color"]');
    const prev = meta?.getAttribute("content") ?? null;
    meta?.setAttribute("content", ZKPAD.themeColor);
    // The layout's metadata already names ZKPad's icons; after a client navigation Next can re-add the root layout's
    // links, so any icon that is not ZKPad's is pointed back (and restored on leaving).
    const originals = new Map<HTMLLinkElement, { href: string | null; type: string | null }>();
    const apply = () => {
      for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        if ((l.getAttribute("href") ?? "").includes("/zkpad-")) continue;
        if (!originals.has(l)) originals.set(l, { href: l.getAttribute("href"), type: l.getAttribute("type") });
        const apple = l.rel === "apple-touch-icon";
        const svg = l.type === "image/svg+xml";
        l.setAttribute("href", withBase(apple ? "/zkpad-180.png" : svg ? "/zkpad-icon.svg" : "/zkpad-32.png"));
        if (!svg && !apple) l.type = "image/png";
      }
      if (!root.hasAttribute("data-snpad")) root.setAttribute("data-snpad", "");
      if (!root.hasAttribute("data-zkpad")) root.setAttribute("data-zkpad", "");
      if (wantedTitle && document.title !== wantedTitle) document.title = wantedTitle;
    };
    apply();
    const head = new MutationObserver(apply);
    head.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    // another route theme leaving in the same commit may clear data-snpad after this ran: put it back
    const attrs = new MutationObserver(apply);
    attrs.observe(root, { attributes: true, attributeFilter: ["data-snpad", "data-zkpad"] });
    return () => {
      head.disconnect();
      attrs.disconnect();
      wantedTitle = "";
      root.removeAttribute("data-zkpad");
      root.removeAttribute("data-snpad");
      for (const [l, { href, type }] of originals) {
        if (href !== null) l.setAttribute("href", href);
        if (type !== null) l.setAttribute("type", type);
        else l.removeAttribute("type");
      }
      if (meta && prev !== null) meta.setAttribute("content", prev);
    };
  }, []);
  return null;
}
