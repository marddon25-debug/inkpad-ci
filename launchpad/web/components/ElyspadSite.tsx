"use client";
import { useEffect } from "react";
import { isElyspadHost } from "@/lib/site";
import { withBase } from "@/lib/basePath";
/** The official ElysPad mark (owner 2026-11-03; source assets/brand/elyspad-logo-source.png), vectorised: a rounded blue E,
 *  a mint wave through it and a gold dot, colours sampled from the source. `tile` draws it on its deep-teal square. */
const ELYS_BLUE = "#34B7DD";
const ELYS_MINT = "#97FCE4";
const ELYS_GOLD = "#F4C76A";
export function ElyspadMark({ size = 32, className, tile = false }: { size?: number; className?: string; tile?: boolean }) {
  return (
    <svg width={size} height={size} viewBox={tile ? "0 0 400 400" : "100 92 200 214"} aria-hidden="true" className={className}>
      {tile && <rect width="400" height="400" rx="88" fill="#04171B" />}
      <path d="M198 123H129V278H253" fill="none" stroke={ELYS_BLUE} strokeWidth="34" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M130 199C150 178 172 176 190 197S232 222 253 200" fill="none" stroke={ELYS_MINT} strokeWidth="35" strokeLinecap="round" />
      <circle cx="265" cy="125" r="23" fill={ELYS_GOLD} />
    </svg>
  );
}

/** "ElysPad": "Elys" in the UI type, "Pad" in the mark's blue. */
export function ElyspadName({ className = "" }: { className?: string }) {
  return <span className={className}>Elys<span style={{ color: ELYS_BLUE }}>Pad</span></span>;
}

/** On ElysPad's domain (elyspad.fun): ElysPad's name in the tab title and its favicon. The first paint is already right
 *  (lib/site.ts UNIPAD_PREPAINT sets html[data-brand="elyspad"]; CSS shows the ElysPad mark and name in the nav and
 *  footer). Page copy is NOT rewritten: a DOM-wide "UniPad" -> "ElysPad" pass also renamed users' tokens ("UniPad Inu"),
 *  which the chain still calls by their real name (review 2026-11-03). Only the title's own brand is changed: the
 *  " | UniPad" suffix every page title carries, or a leading "UniPad" on the home title. */
export function ElyspadSite() {
  useEffect(() => {
    if (!isElyspadHost(window.location.hostname)) return;
    const root = document.documentElement;
    root.setAttribute("data-site", "unipad");
    root.setAttribute("data-brand", "elyspad");
    const apply = () => {
      const t = document.title;
      // the brand, and the page titles written for Arc ("Launch a token on Arc"): ElysPad launches on Elysium
      const next = t.replace(/ \| UniPad$/, " | ElysPad").replace(/^UniPad(?= - )/, "ElysPad").replace(/\bArc(?= \| ElysPad$)/, "Elysium");
      if (next !== t) document.title = next;
      for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        const href = l.getAttribute("href") ?? "";
        if (href.includes("/elyspad")) continue;
        const apple = l.rel === "apple-touch-icon";
        const svg = l.type === "image/svg+xml" || /\.svg(\?|$)/.test(href);
        l.setAttribute("href", withBase(apple ? "/elyspad-180.png" : svg ? "/elyspad-icon.svg" : "/elyspad-32.png"));
        if (!svg && !apple) l.type = "image/png";
      }
    };
    apply();
    const head = new MutationObserver(apply);
    head.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    return () => head.disconnect();
  }, []);
  return null;
}
