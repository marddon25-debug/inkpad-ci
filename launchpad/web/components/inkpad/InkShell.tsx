"use client";
// The frame every page of INK Launcher stands in. It says which page is open where the look depends on it: the terminal and the
// Bundler use the whole of a wide screen, the home page ends in a band of its own. It knows by the address, so the first paint is right.
// (The stylesheet could ask the page what is in it, html:has(…). Then a browser works out the styles of the whole page again
// whenever a part of it comes or goes, and on a slow phone that was a tenth of a second each time.)
import { usePathname } from "next/navigation";
import { INKPAD } from "@/lib/inkpad/site";

export function InkShell({ className, children }: { className: string; children: React.ReactNode }) {
  const path = (usePathname() ?? "").replace(/\/+$/, "");
  return <div className={className} data-page={path === INKPAD.home ? "home" : path === `${INKPAD.home}/terminal` ? "terminal" : path === `${INKPAD.home}/bundle` ? "bundle" : undefined}>{children}</div>;
}
