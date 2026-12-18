// Which site a host is. One server serves three products: UniPad (pad.cc), STARKPad
// (starkpad.fun) and UniPad (unipad.family / unipad.app, the central multichain site). Client-safe.


/** UniPad's own hosts: unipad.family, unipad.app and their www hosts. Not other subdomains:
 *  *.unipad.family names are separate apps (herd, trendscope, ...) on their own servers. */
export const UNIPAD_HOST_RE = /^(?:www\.)?unipad\.(?:family|app|club)$/i;

/** unipad.family, unipad.app or their www hosts (a host header may carry a port). */
export const isUnipadHost = (host: string | null | undefined): boolean => UNIPAD_HOST_RE.test((host ?? "").split(":")[0]);

/** Before first paint: tag <html> so CSS shows UniPad's mark, name and palette with no flash.
 *  Kept tiny and literal (it runs inline, ahead of the app's scripts). */
// (ElysPad hosts: the tab title's brand too, before the first paint; components/ElyspadSite.tsx keeps it on navigation.
// Server-side per-host titles would make every page a dynamic render.)
export const UNIPAD_PREPAINT = `try{if(/^(?:www\\.)?unipad\\.(?:family|app|club)$/i.test(location.hostname))document.documentElement.setAttribute('data-site','unipad');if(/^(?:(?:www\\.)?elyspad\\.(?:fun|club)|(?:elysium|elyspad)\\.unipad\\.club|(?:elysium|elyspad)\\.localhost)$/i.test(location.hostname)){document.documentElement.setAttribute('data-site','unipad');document.documentElement.setAttribute('data-brand','elyspad');var t=document.title,n=t.replace(/ \\| UniPad$/,' | ElysPad').replace(/^UniPad(?= - )/,'ElysPad').replace(/\\bArc(?= \\| ElysPad$)/,'Elysium');if(n!==t)document.title=n}}catch(e){}`;

/** ElysPad: UniPad's sister site on Elysium (99901), served by this same app on its own domain (elyspad.fun). UniPad's
 *  theme (html[data-site="unipad"]) plus its own name and mark (html[data-brand="elyspad"], set by the prepaint above
 *  and components/ElyspadSite.tsx). Its home is Elysium's launchpad page (next.config.js host rules). */
// elysium.unipad.club is the Elysium site's CANONICAL domain (owner 2026-11-03: "once click on elysium, it should show us
// the theme, logo and give us this website: elysium.unipad.club"); elyspad.unipad.club and elyspad.fun stay as aliases.
// (+ *.localhost: a local dev server seen as the Elysium site - *.localhost is loopback in browsers, never a public host)
export const ELYSPAD_HOST_RE = /^(?:(?:www\.)?elyspad\.(?:fun|club)|(?:elysium|elyspad)\.unipad\.club|(?:elysium|elyspad)\.localhost)$/i;
export const isElyspadHost = (host: string | null | undefined): boolean => ELYSPAD_HOST_RE.test((host ?? "").split(":")[0]);
/** STARKPad's hosts: starkpad.fun and starkpad.unipad.club (owner 2026-11-03: "for starkpad as well"). */
export const STARKPAD_HOST_RE = /^(?:(?:www\.)?starkpad\.fun|starkpad\.unipad\.club)$/i;
export const isStarkpadHost = (host: string | null | undefined): boolean => STARKPAD_HOST_RE.test((host ?? "").split(":")[0]);
/** Before the first paint: <html data-snpad> on a STARKPad host (every page there is STARKPad's), in the /starknet
 *  section, and on a Starknet token's terminal page (?chain=starknet). Owner 2026-12-08: "when i hard refresh, it shows
 *  me unipad.club branding": the root <html> is served as UniPad's (data-site="unipad": pink accents, its backdrop),
 *  the section's own marker script sat inside <main> (after the nav), and a token page had none at all, so it wore
 *  UniPad's colours until the app's scripts had loaded and run. Runs first in <body>, ahead of any markup that paints.
 *  `base` = the app's base path ("/launchpad"), stripped before the path rules. Tiny and literal, as UNIPAD_PREPAINT. */
export const starkpadPrepaint = (base: string): string =>
  `try{var h=location.hostname,b=${JSON.stringify(base)},p=location.pathname;if(b&&p.indexOf(b)===0)p=p.slice(b.length);if(/^(?:(?:www\\.)?starkpad\\.fun|starkpad\\.unipad\\.club)$/i.test(h)||p==='/starknet'||p.indexOf('/starknet/')===0||(/^\\/terminal\\/0x[0-9a-fA-F]{41,64}\\/?$/.test(p)&&/(?:^|[?&])chain=starknet(?:&|$)/.test(location.search)))document.documentElement.setAttribute('data-snpad','')}catch(e){}`;
export const STARKPAD_ORIGIN = "https://starkpad.fun";

/** ZKPad (lib/zkpad/site.ts): STARKPad's ZKsync Era launchpad, under /zk on its own hosts. Its hosts live here, beside
 *  the other sites', so this file stays free of imports (tests load it as it is). A local preview name is built in
 *  (*.localhost is loopback in browsers, never a public host); the real domain is registered by the owner later, so
 *  it is ONE setting: NEXT_PUBLIC_ZKPAD_HOSTS, a comma list of bare hostnames ("zkpad.example,www.zkpad.example").
 *  Anything that is not a plain hostname is dropped (never a wildcard, a scheme, a path or a port), so a typo
 *  cannot turn another site into ZKPad. */
const ZKPAD_BUILT_IN_HOSTS = ["zkpad.localhost"] as const;
const ZKPAD_HOST_OK = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
export function zkpadHosts(raw: string | undefined = process.env.NEXT_PUBLIC_ZKPAD_HOSTS): string[] {
  const named = (raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((h) => ZKPAD_HOST_OK.test(h));
  return [...new Set([...ZKPAD_BUILT_IN_HOSTS, ...named])];
}
const ZKPAD_HOSTS = zkpadHosts();
/** True on one of ZKPad's own hosts (a host header may carry a port). */
export const isZkpadHost = (host: string | null | undefined, hosts: readonly string[] = ZKPAD_HOSTS): boolean =>
  hosts.includes((host ?? "").split(":")[0].trim().toLowerCase());
/** A ZKPad page by its URL alone, basePath included or not: /zk and everything under it ("/zkx" is not). */
export const isZkpadPath = (path: string | null | undefined): boolean =>
  /(?:^|\/)zk(?:\/|$)/.test(String(path ?? "").split(/[?#]/)[0]);

/** The name the visitor should read for the site they are on. STARKPad is its own product (owner 2026-12-08: the
 *  UniPad name never shows on it), so its hosts and every /starknet page say STARKPad; ZKPad's hosts and every /zk
 *  page say ZKPad (scripts/zkpad-site.test.mjs); ElysPad's hosts say ElysPad; everything else is UniPad. `path` is the full pathname, basePath included. Pure (scripts/starkpad-own-name.test.mjs). */
/** INK Launcher (lib/inkpad/site.ts): the Ink launchpad under /ink, on its own hosts (NEXT_PUBLIC_INKPAD_HOSTS). Its host and
 *  path tests are repeated here (this file takes no imports); scripts/inkpad-site.test.mjs pins that the two agree. */
const INKPAD_HOSTS_HERE = [...new Set(["inkpad.localhost", ...(process.env.NEXT_PUBLIC_INKPAD_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase())
  .filter((h) => /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h))])];
export const isInkpadHostHere = (host: string | null | undefined): boolean => INKPAD_HOSTS_HERE.includes((host ?? "").split(":")[0].trim().toLowerCase());
export const isInkpadPathHere = (path: string | null | undefined): boolean => /(?:^|\/)ink(?:\/|$)/.test(String(path ?? "").split(/[?#]/)[0]);

export type SiteName = "STARKPad" | "ZKPad" | "INK Launcher" | "ElysPad" | "UniPad";
export function siteNameFor(host: string | null | undefined, path: string | null | undefined = ""): SiteName {
  // ZKPad (lib/zkpad/site.ts): STARKPad's ZKsync Era launchpad. A /zk page is ZKPad on whichever host serves it
  // (STARKPad's included: the page wears ZKPad's name and mark), and so is every other page on ZKPad's own hosts.
  if (isZkpadPath(path)) return "ZKPad";
  // INK Launcher: a /ink page is INK Launcher on whichever host serves it, and so is every page on INK Launcher's own hosts.
  if (isInkpadPathHere(path)) return "INK Launcher";
  if (isStarkpadHost(host) || /(?:^|\/)starknet(?:\/|$)/.test(String(path ?? "").split(/[?#]/)[0])) return "STARKPad";
  if (isZkpadHost(host)) return "ZKPad";
  if (isInkpadHostHere(host)) return "INK Launcher";
  if (isElyspadHost(host)) return "ElysPad";
  return "UniPad";
}
/** The same, for the page this code runs on. On the server (no location) it answers UniPad: use `useSiteName` in
 *  components (components/starknet/brand.tsx), which hydrates without a mismatch. */
export const siteNameHere = (): SiteName =>
  typeof window === "undefined" ? "UniPad" : siteNameFor(window.location.hostname, window.location.pathname);

export const ELYSPAD = {
  name: "ElysPad",
  origin: "https://elysium.unipad.club",
  title: "ElysPad - launch and trade on Elysium",
  tagline: "Launch on Elysium. Trade with HYPE.",
  description: "Launch and trade tokens on Elysium, Kinetiq's Hyperliquid L2, with HYPE as gas. UniPad's sister launchpad.",
} as const;

export const UNIPAD = {
  name: "UniPad",
  origin: "https://unipad.club",
  title: "UniPad - every chain, one launchpad",
  tagline: "Every chain. One launchpad.",
  description: "Launch, trade and bridge tokens on every chain from one place. Pick a chain and open its launchpad.",
} as const;

/** Picking a chain that lives on the OTHER site sends the visitor there, same path: Arc picked on the Elysium site →
 *  unipad.club. Elysium picked on unipad.club stays there in UniPad's look (owner 2026-11-06; until then it jumped).
 *  Null when the pick stays on this site (any other host, local dev included, never jumps). `path` is the full path,
 *  basePath included. Pure, so it is tested (scripts/elyspad-hosts.test.mjs). */
export function crossSiteUrl(chainKey: string, host: string, path: string, search = ""): string | null {
  const h = (host ?? "").split(":")[0];
  // Two brands, one backend (owner 2026-11-06): Elysium on unipad.club STAYS on unipad.club, in UniPad's look; only the
  // ElysPad site (Elysium-only) sends Arc over to unipad.club.
  const to = chainKey === "arc-mainnet" && isElyspadHost(h) && !/\.localhost$/i.test(h) ? UNIPAD.origin : null;
  if (!to) return null;
  const q = new URLSearchParams(search);
  q.set("chain", chainKey);
  return `${to}${path || "/"}?${q.toString()}`;
}
