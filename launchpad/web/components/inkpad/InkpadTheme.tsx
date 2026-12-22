"use client";
import { useLayoutEffect } from "react";
import { withBase } from "@/lib/basePath";
import { INKPAD } from "@/lib/inkpad/site";

// While mounted (every /ink page), <html> wears the shared dark material (data-snpad, app/globals.css) in INK Launcher's hue
// (data-inkpad, app/(inkpad)/ink/inkpad.css), the tab shows INK Launcher's own icon, and the browser bar its colour. The layout's
// pre-paint script sets the two attributes before the first paint; this keeps them through client navigation and
// removes them when the visitor leaves /ink, so the page they go to wears its own colours again.
//
// data-snpad is also what stops the shared rename sweep (components/UnipadSite.tsx) from touching these pages.

let wantedTitle = "";
/** An INK Launcher page's own tab title (a token's ticker), kept when Next resets document.title after navigation. */
export function setInkpadTitle(title: string) {
  wantedTitle = title;
  if (title && typeof document !== "undefined") document.title = title;
}

export function InkpadTheme() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-snpad", "");
    root.setAttribute("data-inkpad", "");
    const meta = document.querySelector('meta[name="theme-color"]');
    const prev = meta?.getAttribute("content") ?? null;
    meta?.setAttribute("content", INKPAD.themeColor);
    // The layout's metadata already names INK Launcher's icons; after a client navigation Next can re-add the root layout's
    // links, so any icon that is not INK Launcher's is pointed back (and restored on leaving).
    const originals = new Map<HTMLLinkElement, { href: string | null; type: string | null }>();
    const apply = () => {
      for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        if ((l.getAttribute("href") ?? "").includes("/inkpad-")) continue;
        if (!originals.has(l)) originals.set(l, { href: l.getAttribute("href"), type: l.getAttribute("type") });
        const apple = l.rel === "apple-touch-icon";
        const svg = l.type === "image/svg+xml";
        l.setAttribute("href", withBase(apple ? "/inkpad-180.png" : svg ? "/inkpad-icon.svg" : "/inkpad-32.png"));
        if (!svg && !apple) l.type = "image/png";
      }
      if (!root.hasAttribute("data-snpad")) root.setAttribute("data-snpad", "");
      if (!root.hasAttribute("data-inkpad")) root.setAttribute("data-inkpad", "");
      if (wantedTitle && document.title !== wantedTitle) document.title = wantedTitle;
    };
    apply();
    // the wallet sheet, menus and notices open outside the INK shell: they wear its face too
    const face = getComputedStyle(document.querySelector(".ink-shell") ?? root).getPropertyValue("--font-ink-display").trim();
    const faces = ["--font-sans", "--font-display", "--font-mono"] as const;
    if (face) for (const f of faces) document.body.style.setProperty(f, face);
    const head = new MutationObserver(apply);
    head.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    // another route theme leaving in the same commit may clear data-snpad after this ran: put it back
    const attrs = new MutationObserver(apply);
    attrs.observe(root, { attributes: true, attributeFilter: ["data-snpad", "data-inkpad"] });
    return () => {
      head.disconnect();
      attrs.disconnect();
      wantedTitle = "";
      root.removeAttribute("data-inkpad");
      root.removeAttribute("data-snpad");
      for (const f of faces) document.body.style.removeProperty(f);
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
