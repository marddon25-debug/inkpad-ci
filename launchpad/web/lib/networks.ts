// Every network the sites show, in ONE list: the live ones (a deployed pad that can launch and
// trade today) and the ones that are coming (built or announced, pad not deployed yet). Every
// surface that lists chains (the Launch network step, Discover's chips, UniPad's hub, /chains,
// the portfolio) reads this, so a chain's status and wording are the same everywhere.
// Client-safe: no server imports.
import {
  ANNOUNCED, CHAINS, NEAR_CHAINS, SOLANA_CHAINS, STARKNET_LIVE, STELLAR_CHAINS, TRON_CHAINS,
  isDeployed, nearLive, solanaLive, stellarLive, tronLive,
} from "@/lib/chains";
import { ARC_ONLY, arcOnlyFilter } from "@/lib/arcOnly";

export type NetworkFamily = "evm" | "move" | "starknet" | "near" | "stellar" | "solana" | "tron";
/** "live": a deployed pad. "soon": not deployed (or gated off) - shown as Coming soon, never as a flow. */
export type NetworkStatus = "live" | "soon";

export interface Network {
  key: string;
  label: string;
  color: string;
  family: NetworkFamily;
  mainnet: boolean;
  status: NetworkStatus;
  /** EVM / Move chains the app itself serves: picking one sets the app's active chain. */
  appChain: boolean;
  /** Where its tokens are listed, and where its launch flow opens (in-app paths, no basePath). */
  href: string;
  createHref: string;
  /** Its own product (STARKPad), when it has one. */
  product?: string;
  note: string;
}

const noTestnet = (label: string) => label.replace(/\s+(Testnet|Devnet|Nile)$/i, "");

function live(): Network[] {
  const app: Network[] = CHAINS.filter(isDeployed).map((c) => ({
    key: c.key, label: c.label, color: c.color, family: c.kind === "move" ? "move" : "evm", mainnet: !!c.mainnet, status: "live",
    appChain: true, href: `/chain/${c.key}`, createHref: `/create?chain=${c.key}`, note: c.note.replace(/^UniPad launchpad/, "Launchpad"),
  }));
  const stark: Network[] = STARKNET_LIVE.map((s) => ({
    key: s.key, label: s.label, color: s.color, family: "starknet", mainnet: true, status: "live", appChain: false,
    href: s.href, createHref: `${s.href}#launch`, product: s.product, note: s.note,
  }));
  const near: Network[] = NEAR_CHAINS.filter(nearLive).map((c) => ({
    key: c.key, label: c.label, color: c.color, family: "near", mainnet: c.mainnet, status: "live", appChain: false,
    href: `/near?chain=${c.key}`, createHref: `/near/create?chain=${c.key}`, note: "NEAR curve, graduates to Ref Finance",
  }));
  const stellar: Network[] = STELLAR_CHAINS.filter(stellarLive).map((c) => ({
    key: c.key, label: c.label, color: c.color, family: "stellar", mainnet: c.mainnet, status: "live", appChain: false,
    href: `/stellar?chain=${c.key}`, createHref: `/stellar/create?chain=${c.key}`, note: "XLM curve, graduates to Soroswap",
  }));
  const all = [...app, ...stark, ...near, ...stellar];
  // Mainnets first, then testnets; the catalog's own order inside each.
  return [...all.filter((e) => e.mainnet), ...all.filter((e) => !e.mainnet)];
}

function soon(liveList: Network[]): Network[] {
  const out: Network[] = [];
  const has = (key: string) => liveList.some((l) => l.key === key) || out.some((o) => o.key === key);
  const add = (key: string, label: string, color: string, family: NetworkFamily, mainnet = true, note = "Pad not deployed yet") => {
    if (!has(key)) out.push({ key, label, color, family, mainnet, status: "soon", appChain: false, href: "/chains", createHref: "/chains", note });
  };
  // App chains in the catalog whose pad is not deployed (or is gated off).
  for (const c of CHAINS) if (!isDeployed(c)) add(c.key, c.label, c.color, c.kind === "move" ? "move" : "evm", !!c.mainnet);
  // Mainnets whose pad is not live yet (a live testnet is listed on its own).
  const moveMainnet = (fam: "sui" | "aptos") => CHAINS.some((c) => c.key.startsWith(fam) && c.mainnet && isDeployed(c));
  if (!moveMainnet("sui")) add("sui-mainnet", "Sui", "#4da2ff", "move");
  if (!moveMainnet("aptos")) add("aptos-mainnet", "Aptos", "#06b6a4", "move");
  const mainnetOf = <T extends { key: string; label: string; color: string; mainnet: boolean }>(list: T[], isLive: (c: T) => boolean, family: NetworkFamily) => {
    if (list.some((c) => c.mainnet && isLive(c))) return;
    const c = list.find((x) => x.mainnet) ?? list[0];
    if (c) add(c.key, noTestnet(c.label), c.color, family);
  };
  mainnetOf(NEAR_CHAINS, nearLive, "near");
  mainnetOf(STELLAR_CHAINS, stellarLive, "stellar");
  mainnetOf(TRON_CHAINS, tronLive, "tron");
  mainnetOf(SOLANA_CHAINS, solanaLive, "solana");
  for (const a of ANNOUNCED) add(a.key, a.label, a.color, "evm", true, a.status || "Announced");
  return out;
}

// ARC-ONLY lever: when on, every surface that reads these lists (the create network step, the
// network rail/chips, the hub, /chains, the portfolio) shows only Arc. The bridge does NOT read
// these - it reads the full wagmi/CHAINS set - so it keeps every chain (see lib/arcOnly.ts).
const LIVE_ALL: Network[] = live();
export const LIVE_NETWORKS: Network[] = arcOnlyFilter(LIVE_ALL);
export const SOON_NETWORKS: Network[] = ARC_ONLY ? [] : soon(LIVE_ALL);
/** Live first, then Coming soon. */
export const ALL_NETWORKS: Network[] = [...LIVE_NETWORKS, ...SOON_NETWORKS];

export function networkOf(key: string | null | undefined): Network | undefined {
  return key ? ALL_NETWORKS.find((n) => n.key === key) : undefined;
}

/** The one status word a chain shows next to its logo: Coming soon, Testnet, or nothing. */
export type ChainBadge = "soon" | "testnet" | null;
export function badgeOf(n: Pick<Network, "status" | "mainnet">): ChainBadge {
  if (n.status === "soon") return "soon";
  return n.mainnet ? null : "testnet";
}
export const BADGE_TEXT: Record<"soon" | "testnet", string> = { soon: "Coming soon", testnet: "Testnet" };

/** STARKPad's own domain: on UniPad's hosts every STARKPad link opens there (next.config.js host rules). */
export const STARKPAD_ORIGIN = "https://starkpad.fun";
export const isPadHostname = (h: string) => /(^|\.)pad\.(cc|club)$/i.test(h);
