// ZKPad: the ZKsync Era launchpad from STARKPad (owner 2026-12-08: "we need zk launchpad as well, that comes from
// starkpad"; the name ZKPad and "its own name and domain" are the owner's picks the same day). Served by this same
// app under /zk, in STARKPad's look with ZKsync's hue. Its pad is the one already on ZKsync Era mainnet
// (lib/generated/zksync-mainnet.json, verified on chain by lib/zksync/verify.ts).
//
// Pure and client-safe: names, hosts, paths. Tested in scripts/zkpad-site.test.mjs.

export const ZKPAD = {
  name: "ZKPad",
  /** Where it comes from, shown next to the name. */
  lineage: "by STARKPad",
  chainKey: "zksync-mainnet",
  chainId: 324,
  chainLabel: "ZKsync Era",
  home: "/zk",
  title: "ZKPad - launch and trade on ZKsync Era",
  tagline: "Launch on ZKsync Era. Trade from the first block.",
  description: "ZKPad, the ZKsync Era launchpad by STARKPad: one-transaction launches on a bonding curve, liquidity locked at graduation, every number read from the chain.",
  /** ZKsync's lavender and blue (the chain's own accent), on STARKPad's material. */
  accent: "#8C8DFC",
  accent2: "#4E7BFF",
  themeColor: "#0a0d2e",
  starkpadUrl: "https://starkpad.fun",
} as const;

// ZKPad's hosts and the /zk path test live in lib/site.ts, beside the other sites' (that file takes no imports).
export { zkpadHosts, isZkpadHost, isZkpadPath } from "../site";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** A ZKsync token's page on ZKPad (in-app path, no basePath). Null for anything that is not a 20-byte address. */
export const zkTokenHref = (address: string | null | undefined): string | null =>
  typeof address === "string" && ADDR.test(address) ? `${ZKPAD.home}/token/${address}` : null;

/** ZKPad's tabs, in order. */
export const ZKPAD_LINKS = [
  { href: "/zk", label: "Discover" },
  { href: "/zk/launch", label: "Launch" },
  { href: "/zk/docs", label: "Docs" },
] as const;

/** The tab a path lights up (longest match; token pages light Discover). */
export function zkActiveTab(path: string | null | undefined): string {
  const p = String(path ?? "").split(/[?#]/)[0].replace(/\/+$/, "") || "/zk";
  const hit = [...ZKPAD_LINKS].sort((a, b) => b.href.length - a.href.length).find((l) => p === l.href || p.startsWith(`${l.href}/`));
  return hit && hit.href !== "/zk" ? hit.href : "/zk";
}

/** The pre-paint script of a ZKPad page: STARKPad's material (data-snpad) with ZKPad's hue (data-zkpad), set on
 *  <html> before the first paint so the page never flashes another site's colours. Literal, no interpolation. */
export const ZKPAD_PREPAINT = "document.documentElement.setAttribute('data-snpad','');document.documentElement.setAttribute('data-zkpad','')";
