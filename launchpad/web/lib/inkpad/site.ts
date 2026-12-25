// INK Launcher: the token launchpad on Ink (Kraken's OP-stack L2, chain 57073). Served by this same app under /ink, with its
// own name, mark, colours, header and footer (owner 2026-12-17: "branded INK Launcher", no other site's name on it). Its pad
// is the EVM pad v3.2 stack (contracts/src: Launchpad, LaunchRouter, CurveGraduator + V2 locker, LaunchBundler, swap
// layer), rehearsed on an Ink mainnet fork; the chain row is lib/chains.ts "ink-mainnet" (hidden until deployed).
//
// Pure and client-safe, no imports: names, hosts, paths. Tested in scripts/inkpad-site.test.mjs.

export const INKPAD = {
  name: "INK Launcher",
  chainKey: "ink-mainnet",
  chainId: 57073,
  chainLabel: "Ink",
  home: "/ink",
  title: "INK Launcher - launch and trade on Ink",
  tagline: "Launch on Ink. Trade from the first block.",
  description: "INK Launcher, the token launchpad on Ink: one-transaction launches straight into the token's own Uniswap v4 pool, every number read from the chain.",
  /** Ink's own colours, read from inkonchain.com's stylesheet 2026-12-18: its purple (--color-inkPurple), and
   *  its lilac accent (--accent). */
  accent: "#7132F5",
  accent2: "#AE86FF",
  /** What a phone paints round the page: the top of INK's own violet ground (--page-top, app/(inkpad)/ink/inkpad.css). */
  themeColor: "#6229E6",
  x: "https://x.com/INKLauncher_ink",
  explorer: "https://explorer.inkonchain.com",
} as const;

/** A local preview name is built in (*.localhost is loopback in browsers, never a public host). The real domain is
 *  the owner's to register, so it is ONE setting: NEXT_PUBLIC_INKPAD_HOSTS, a comma list of bare hostnames
 *  ("inkpad.example,www.inkpad.example"). Anything that is not a plain hostname is dropped (no wildcard, scheme, path
 *  or port), so a typo cannot turn another site into INK Launcher. */
const INKPAD_BUILT_IN_HOSTS = ["inkpad.localhost"] as const;
const HOST_OK = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
export function inkpadHosts(raw: string | undefined = process.env.NEXT_PUBLIC_INKPAD_HOSTS): string[] {
  const named = (raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((h) => HOST_OK.test(h));
  return [...new Set([...INKPAD_BUILT_IN_HOSTS, ...named])];
}
const HOSTS = inkpadHosts();
/** INK Launcher's own public host: the first one named in the build, else the local preview name. */
export const inkOwnHost = (hosts: readonly string[] = HOSTS): string => hosts.find((h) => !h.endsWith(".localhost")) ?? "inkpad.localhost";
/** True on one of INK Launcher's own hosts (a host header may carry a port). */
export const isInkpadHost = (host: string | null | undefined, hosts: readonly string[] = HOSTS): boolean =>
  hosts.includes((host ?? "").split(":")[0].trim().toLowerCase());
/** True on INK Launcher's own deployment: a build whose chain list is Ink alone. Every page it serves is INK Launcher's. */
export const inkpadSite = (chains: string | undefined): boolean => {
  const l = (chains ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return l.length === 1 && l[0] === INKPAD.chainKey;
};
export const INKPAD_SITE = inkpadSite(process.env.NEXT_PUBLIC_CHAINS);
/** An INK Launcher page by its URL alone, basePath included or not: /ink and everything under it ("/inky" is not). */
export const isInkpadPath = (path: string | null | undefined): boolean =>
  /(?:^|\/)ink(?:\/|$)/.test(String(path ?? "").split(/[?#]/)[0]);

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** An Ink token's page on INK Launcher (in-app path, no basePath). Null for anything that is not a 20-byte address. */
export const inkTokenHref = (address: string | null | undefined): string | null =>
  typeof address === "string" && ADDR.test(address) ? `${INKPAD.home}/token/${address}` : null;

/** Where a resting order (stop-loss, take-profit, limit) opens to be signed: an Ink order on INK Launcher's own token
 *  page; null for every other chain, which keeps the app's own pages. In-app path, no basePath. */
export const inkOrderPath = (chain: string | null | undefined, token: string | null | undefined): string | null =>
  chain === INKPAD.chainKey ? inkTokenHref(token) : null;

/** Every tab, in order. `needs` names the build setting a tab's feature depends on. */
const INKPAD_ALL_LINKS: readonly { href: string; label: string; needs?: "airdrop" | "referrals" }[] = [
  { href: "/ink", label: "Discover" },
  { href: "/ink/terminal", label: "Terminal" },
  { href: "/ink/launch", label: "Launch" },
  { href: "/ink/portfolio", label: "Portfolio" },
  { href: "/ink/bridge", label: "Bridge" },
  { href: "/ink/tools", label: "Tools" },
  { href: "/ink/referrals", label: "Referrals", needs: "referrals" },
  { href: "/ink/docs", label: "Docs" },
];
/** The tabs a build shows: a tab whose feature is switched off (its contract is not named in the build) is left out. */
/** Referrals are on only when the build says so (NEXT_PUBLIC_INK_REFERRALS=1). Off at launch: nothing credits a
 *  referrer for an Ink trade yet (the fee reader covers another chain only), so the page must not promise earnings. */
export const inkReferralsOn = (flag: string | undefined = process.env.NEXT_PUBLIC_INK_REFERRALS): boolean => String(flag ?? "").trim() === "1";
export function inkLinks(airdrop: string | undefined = process.env.NEXT_PUBLIC_INK_AIRDROP, referrals: string | undefined = process.env.NEXT_PUBLIC_INK_REFERRALS): { href: string; label: string }[] {
  const on = /^0x[0-9a-fA-F]{40}$/.test(String(airdrop ?? "").trim());
  const ref = inkReferralsOn(referrals);
  return INKPAD_ALL_LINKS.filter((l) => (l.needs !== "airdrop" || on) && (l.needs !== "referrals" || ref)).map(({ href, label }) => ({ href, label }));
}
/** INK Launcher's tabs in this build, in order. */
export const INKPAD_LINKS = inkLinks();

/** The tab a path lights up (longest match; token pages light Discover). */
export function inkActiveTab(path: string | null | undefined): string {
  const p = String(path ?? "").split(/[?#]/)[0].replace(/\/+$/, "") || "/ink";
  // the tools' own pages light the Tools tab
  if (/^\/ink\/(airdrop|bundle)(\/|$)/.test(p)) return "/ink/tools";
  // (new wallets are made for a launch's airdrop)
  if (/^\/ink\/wallets(\/|$)/.test(p)) return "/ink/launch";
  const hit = [...INKPAD_LINKS].sort((a, b) => b.href.length - a.href.length).find((l) => p === l.href || p.startsWith(`${l.href}/`));
  return hit && hit.href !== "/ink" ? hit.href : "/ink";
}

/** The pre-paint script of an INK Launcher page: the shared dark material (data-snpad: surfaces, radii, buttons in
 *  app/globals.css) with INK Launcher's own hue (data-inkpad), set on <html> before the first paint so the page never
 *  flashes another site's colours. Literal, no interpolation. */
export const INKPAD_PREPAINT = "document.documentElement.setAttribute('data-snpad','');document.documentElement.setAttribute('data-inkpad','')";
