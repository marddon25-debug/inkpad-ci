"use client";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { withBase } from "@/lib/basePath";
import { isStarkpadHost } from "@/lib/site";

// While mounted, the page wears STARKPad's Starknet palette (see `html[data-snpad]` in
// globals.css) and the nav shows STARKPad's mark and tabs. Mounted by /starknet and by the
// terminal when it shows a Starknet token.
let active = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

/** A STARKPad page by its URL alone (so the very first HTML is STARKPad's, not UniPad's): the
 *  /starknet section and a Starknet token's terminal (felt addresses run past 40 hex digits). */
export const isStarkpadPath = (path: string) => path === "/starknet" || path.startsWith("/starknet/") || /^\/owner\/stocks-deploy\/?$/.test(path) || /^\/terminal\/0x[0-9a-fA-F]{41,64}\/?$/.test(path);

// Owner 2026-12-13: "never show unipad anywhere": on STARKPad's own hosts every page (the owner consoles included) wears
// STARKPad's nav and footer, not only /starknet. ZKPad's /zk pages keep their own brand. Server snapshot: false (no host).
const onStarkpadHost = () => isStarkpadHost(window.location.hostname) && !/^(?:\/launchpad)?\/zk(?:\/|$)/.test(window.location.pathname);
const noSub = () => () => {};

export function useStarkpadActive(): boolean {
  const byHost = useSyncExternalStore(noSub, onStarkpadHost, () => false);
  const byPath = isStarkpadPath(usePathname() ?? "") || byHost;
  const mounted = useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => active > 0,
    () => false,
  );
  return byPath || mounted;
}

let wantedTitle = "";
/** A STARKPad page's title, kept even when Next resets document.title after navigation. */
export function setStarkpadTitle(title: string) {
  wantedTitle = title;
  if (title && typeof document !== "undefined") document.title = title;
}

export function StarkpadTheme() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    active++;
    root.setAttribute("data-snpad", "");
    const meta = document.querySelector('meta[name="theme-color"]');
    const prev = meta?.getAttribute("content") ?? null;
    meta?.setAttribute("content", "#0c0c4f");
    // STARKPad's favicon (and a page's own title) on every STARKPad page. Next re-adds the root
    // layout's icon links and title on navigation, after this ran: watch the head and re-apply.
    const originals = new Map<HTMLLinkElement, { href: string | null; type: string | null }>();
    const swapIcons = () => {
      for (const l of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        if (l.href.includes("/starkpad")) continue;
        if (!originals.has(l)) originals.set(l, { href: l.getAttribute("href"), type: l.getAttribute("type") });
        const apple = l.rel === "apple-touch-icon";
        const svg = l.type === "image/svg+xml";
        l.href = withBase(apple ? "/starkpad-180.png" : svg ? "/starkpad-icon.svg" : "/starkpad-32.png");
        if (!svg && !apple) l.type = "image/png";
      }
      if (wantedTitle && document.title !== wantedTitle) document.title = wantedTitle;
    };
    swapIcons();
    const watch = new MutationObserver(swapIcons);
    watch.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] });
    emit();
    return () => {
      active--;
      watch.disconnect();
      if (!active) {
        // On a STARKPad host every page is STARKPad's: the palette stays between pages (the next page's theme mounts
        // a moment later; dropping it here flashed UniPad's colours on each navigation).
        if (!isStarkpadHost(window.location.hostname)) root.removeAttribute("data-snpad");
        for (const [l, { href, type }] of originals) {
          if (href !== null) l.setAttribute("href", href);
          if (type !== null) l.setAttribute("type", type);
          else l.removeAttribute("type");
        }
      }
      if (meta && prev !== null) meta.setAttribute("content", prev);
      emit();
    };
  }, []);
  return null;
}
