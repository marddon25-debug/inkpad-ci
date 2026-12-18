"use client";
import { createContext, useContext, useSyncExternalStore } from "react";
import { BRAND } from "@/lib/format";
import { siteNameHere } from "@/lib/site";

/** Whose name the shared bridge widgets (fee rows) show: each site provides its own. The fee itself
 *  and where it goes are the same either way. */
export const BrandContext = createContext("");
export const useBrand = () => useContext(BrandContext);
const never = () => () => {};
/** The site's own name for shared widgets that live outside a site layout (toasts, the wallet sheet, search): the
 *  layout's brand when there is one, else what the host and path say (lib/site.ts). The server render and the first
 *  client render agree (the default brand), so there is no hydration mismatch; widgets that mount later get the real name at once. */
export function useSiteName(): string {
  const ctx = useContext(BrandContext);
  const here = useSyncExternalStore(never, siteNameHere, () => BRAND);
  return ctx || here;
}
/** Server-written labels ("Platform fee (1%)") in the brand shown. */
export const rebrand = (s: string, brand: string) => (brand ? s.replace(/\bPlatform fee\b/g, `${brand} fee`) : s);

/** For a server layout: names the site for every bridge widget inside it. */
export function BrandProvider({ value, children }: { value: string; children: React.ReactNode }) {
  return <BrandContext.Provider value={value}>{children}</BrandContext.Provider>;
}
