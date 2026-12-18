// Where a third-party logo URL is actually loaded from (client-safe, no server imports).
//
// Provider and token-list logos (Layerswap, LI.FI, Relay, AVNU, CoinGecko, DeBank, ...) are
// served SAME-ORIGIN through /api/logo when their host is on this allowlist: no third-party
// request per page view, no mixed content, one cache. The proxy enforces the same list
// server-side (app/api/logo/route.ts), so it is not an open proxy. Any other https URL is
// loaded directly, and every caller falls back to a generated mark when it fails; plain http
// and other schemes are refused outright (mixed content / tracking pixels).
import { withBase } from "./basePath";

export const LOGO_PROXY_HOSTS: ReadonlySet<string> = new Set([
  // bridge providers (network + token logos)
  "cdn.layerswap.io",
  "assets.relay.link",
  "raw.githubusercontent.com", // LI.FI chain icons, Trust Wallet / token-list assets
  // token lists the bridge and swap pickers read
  "static.debank.com",
  "assets.coingecko.com",
  "coin-images.coingecko.com",
  "cdn.ondo.finance",
  "assets.geckoterminal.com",
  "dd.dexscreener.com",
  "cdn.dexscreener.com",
  // Starknet launches listed on the STARKPad board (their logo assets): same-origin, so a visitor's browser never
  // calls another launchpad
  "starklaunchy.fun",
  "qubyt.fun", // Qubyt token logos (their /ipfs/<cid> gateway path)
]);

/** True for a URL the /api/logo proxy will fetch (https, allowlisted host, default port). */
export function proxyable(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.port && !u.username && !u.password && LOGO_PROXY_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** The src to put on an <img> for a logo URL, or "" when it must not be loaded at all. */
export function logoSrc(url: string | null | undefined): string {
  const s = String(url ?? "").trim();
  if (!s) return "";
  // Inline images: rasters and SVG (an <img> never runs an SVG's script).
  if (/^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i.test(s)) return s;
  // Same-origin app paths (e.g. /api/token-image/<hash>).
  // (a path that already carries the base path - the server built it with withBase - is used as is;
  //  prefixing it again made /launchpad/launchpad/... 404s on every Starknet logo)
  if (s.startsWith("/") && !s.startsWith("//")) {
    const base = withBase("/").replace(/\/$/, "");
    return base && (s === base || s.startsWith(`${base}/`)) ? s : withBase(s);
  }
  if (proxyable(s)) return withBase(`/api/logo?u=${encodeURIComponent(s)}`);
  // IPFS / Arweave metadata images (pump.fun-style launches, Metaplex, Sui coin metadata)
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?([A-Za-z0-9]{46,}(?:\/[^?#\s]*)?)$/.exec(s);
  if (ipfs) return `https://ipfs.io/ipfs/${ipfs[1]}`;
  const ar = /^ar:\/\/([A-Za-z0-9_-]{43})$/.exec(s);
  if (ar) return `https://arweave.net/${ar[1]}`;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : "";
  } catch {
    return "";
  }
}
