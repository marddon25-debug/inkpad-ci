// Logos for stock tokens and Uni stocks, never blank: the token's own icon, then the Uni catalog's
// icon for the same ticker, then a public per-ticker logo (financialmodelingprep, measured 200 for
// US tickers); the caller renders letters if every one fails to load.
import catalog from "@/lib/generated/mirrors.json";

type Row = { symbol?: string; icon?: string };
const rows: Row[] = Array.isArray(catalog) ? (catalog as Row[]) : (Object.values(catalog as Record<string, unknown>).find(Array.isArray) as Row[] | undefined) ?? [];
const byTicker = new Map<string, string>();
for (const r of rows) if (r.symbol && r.icon && !byTicker.has(r.symbol.toUpperCase())) byTicker.set(r.symbol.toUpperCase(), r.icon);

/** Tickers parqet has no logo for (measured 404, 2026-11-02): skip it so /stocks doesn't fire a failing request on every load. */
const NO_VECTOR = new Set(["CRCL"]);

/** TSLA from TSLA, TSLAx (xStocks), TSLAon (Ondo), UniTSLA, BRK.B -> BRK-B. */
export function baseTicker(symbol: string): string {
  return symbol.replace(/^Uni(?=[A-Z])/, "").replace(/(x|on)$/, "").replace(/\./g, "-").toUpperCase();
}

/** Logo URLs to try, best first (deduplicated). `equity`: also the per-ticker stock logo (never for
 *  coins: a coin's ticker can belong to an unrelated listed company, e.g. SOL). */
export function stockLogoUrls(symbol: string, icon?: string | null, equity = true, brand = false): string[] {
  const t = baseTicker(symbol);
  // brand: the company's own vector mark first (parqet's keyless logo service, measured 200 + SVG 2026-10-31)
  const vector = brand && equity && !NO_VECTOR.has(t) && /^[A-Z][A-Z0-9-]{0,9}$/.test(t) ? `https://assets.parqet.com/logos/symbol/${t}?format=svg` : "";
  const out = [vector, icon || "", byTicker.get(t) ?? "", equity && /^[A-Z][A-Z0-9-]{0,9}$/.test(t) ? `https://financialmodelingprep.com/image-stock/${t}.png` : ""];
  return [...new Set(out.filter(Boolean))];
}

/** A Uni stock's square PNG logo on UniPad's own domain (app/api/stock-logo): what wallets and token lists get. */
export function stockLogoPngPath(symbol: string): string {
  return `/api/stock-logo/${baseTicker(symbol)}.png`;
}
