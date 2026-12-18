// STARKPad S- stocks (route B, launchpad/docs/STOCK_ROUTE_B_DESIGN.md): the ONE switch for the Stocks tab, its route
// page and the "1:1 backed" page. On only when BOTH hold:
//   1. NEXT_PUBLIC_STARKNET_STOCKS_B=1 (baked into the bundle at build time), and
//   2. lib/starknet/stockRouteB.json holds a deployed route (every address, at least one S- stock), read with the same
//      parser the server uses (parseRouteBConfig), so the page never shows a stock the server would refuse.
// Off (today): the tab row keeps "Stocks" greyed with its Soon pill, and the new routes answer exactly as before they
// existed (STARKPad's home on its own domain through next.config.js's fallback, a 404 elsewhere: gateOffAction).
// Pure: no React, no fetch. Tested in scripts/starknet-stocks-b-ui.test.mjs.
import CONFIG_JSON from "@/lib/starknet/stockRouteB.json";
import { parseRouteBConfig, type RouteBConfig } from "@/lib/starknet/stockRouteB";
import { isStarkpadHost } from "@/lib/site";

export type StocksBGate = { on: true; config: RouteBConfig } | { on: false; why: string[] };

/** The gate from a flag value and a config object (the live one below reads the env and the shipped json). */
export function stocksBGate(flag: string | undefined, json: unknown): StocksBGate {
  if ((flag ?? "").trim() !== "1") return { on: false, why: ["flag"] };
  const r = parseRouteBConfig(json);
  if ("missing" in r) return { on: false, why: r.missing };
  return { on: true, config: r.config };
}

// (written out in full: Next inlines NEXT_PUBLIC_ values only for the literal process.env.NAME)
export const STOCKS_B: StocksBGate = stocksBGate(process.env.NEXT_PUBLIC_STARKNET_STOCKS_B, CONFIG_JSON);
export const STOCKS_B_ON: boolean = STOCKS_B.on;
/** Owner preview (go-live phase A, 2026-12-14): NEXT_PUBLIC_STARKNET_STOCKS_B_PREVIEW=1 with the same filled json, while
 *  NEXT_PUBLIC_STARKNET_STOCKS_B stays off. Nothing public changes: the tab row keeps "Stocks SOON", the routes keep
 *  serving STARKPad's home, and /starknet/stocks mounts the tab only for a connected wallet the SERVER lets trade
 *  (GET ?access=1: region + STOCK_ROUTE_B_STAGE, unset = owner = only STOCK_ROUTE_B_OWNER_ACCOUNTS). The API checks the
 *  same on every quote and order, so the preview grants nothing by itself. */
export function stocksBPreview(previewFlag: string | undefined, mainFlag: string | undefined, json: unknown): RouteBConfig | null {
  if ((previewFlag ?? "").trim() !== "1" || stocksBGate(mainFlag, json).on) return null;
  const r = parseRouteBConfig(json);
  return "config" in r ? r.config : null;
}
const PREVIEW = stocksBPreview(process.env.NEXT_PUBLIC_STARKNET_STOCKS_B_PREVIEW, process.env.NEXT_PUBLIC_STARKNET_STOCKS_B, CONFIG_JSON);
export const STOCKS_B_PREVIEW_ON: boolean = PREVIEW !== null;
/** The config the tab trades on: the public gate's, else the owner preview's (the tab mounts only behind its check). */
export const stocksBConfig = (): RouteBConfig | null => (STOCKS_B.on ? STOCKS_B.config : PREVIEW);

/** What a gated route does while the gate is off, so it answers exactly as it did before the route existed:
 *  on STARKPad's own hosts next.config.js's fallback rewrite served STARKPad's home for an unknown path ("home"),
 *  everywhere else it was a plain 404 ("notFound"). */
export function gateOffAction(host: string | null | undefined): "home" | "notFound" {
  return isStarkpadHost(host) ? "home" : "notFound";
}

/** The request host as next.config.js's `has: host` rules see it (first forwarded host, no port, lower case). */
export function requestHost(h: { get(name: string): string | null }): string {
  return (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(",")[0].trim().split(":")[0].toLowerCase();
}

/** One S- stock as the pages list it (ticker key of stockRouteB.json `stocks`). */
export interface SStock { ticker: string; name: string; symbol: string; token: string; router: string; sToken: string; decimals: number }
export function sStocks(c: RouteBConfig | null): SStock[] {
  if (!c) return [];
  return Object.entries(c.stocks)
    .map(([ticker, s]) => ({ ticker, name: s.name, symbol: s.symbol, token: s.token, router: s.router, sToken: s.sToken, decimals: s.decimals }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker));
}
