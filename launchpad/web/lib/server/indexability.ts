import "server-only";
import { getChain } from "../chains";
import { siteUrl, tokenInfoFor, type TokenInfo } from "./tokenInfo";

/**
 * "Will an aggregator be able to make sense of this token?"
 *
 * There is no submission API for GMGN, DexScreener, DexTools, GeckoTerminal or Birdeye.
 * They crawl on-chain DEX activity on the mainnets they support and enrich from public
 * metadata. So this report is deliberately NOT a promise of a listing - it is the list of
 * things that are missing or weak when a crawler looks, and what each one costs.
 *
 * The testnet case is handled first and loudly: a green checklist on a testnet launch
 * would be a lie, because no aggregator indexes testnet chains at all.
 */

export type IndexLevel = "ok" | "warn" | "bad" | "na";

export interface IndexCheck {
  id: string;
  label: string;
  level: IndexLevel;
  /** The current state, in two or three words. */
  value: string;
  /** What it costs the creator when the level is not "ok". Short, concrete, honest. */
  cost?: string;
}

export interface IndexabilityReport {
  address: string;
  chain: string;
  chainLabel: string;
  chainId: number;
  mainnet: boolean;
  /** Passing checks / checks that apply. "na" checks are excluded from both. */
  score: number;
  total: number;
  checks: IndexCheck[];
  /** The public JSON a crawler would read, so a creator can look at it themselves. */
  feeds: { tokenInfo: string; tokenList: string; ogImage: string; page: string };
}

const MIN_DESCRIPTION = 40; // shorter than this and a listing blurb reads as empty

export function reportFor(info: TokenInfo): IndexabilityReport {
  const cfg = getChain(info.chain);
  // `website` can come from the utility link rather than the socials block, so count the
  // resolved set - otherwise a token with a live product reads as "no links".
  const socials = new Set([...Object.values(info.socials), info.website].filter((v) => typeof v === "string" && v.length > 0)).size;
  const desc = (info.description ?? "").trim();

  const checks: IndexCheck[] = [
    {
      id: "network",
      label: "Network",
      level: info.mainnet ? "ok" : "na",
      value: info.chainName,
      cost: info.mainnet ? undefined : "Aggregators only crawl mainnets. A testnet token appears nowhere.",
    },
    {
      id: "pool",
      label: "DEX pool",
      level: info.pool.active ? "ok" : "warn",
      value: info.pool.active ? "live" : "bonding curve",
      cost: info.pool.active ? undefined : "Crawlers find tokens from DEX swaps. There are none until it graduates.",
    },
    {
      id: "logo",
      label: "Logo",
      level: info.logoURI ? "ok" : "bad",
      value: info.logoURI ? "set" : "missing",
      cost: info.logoURI ? undefined : "Listings render a blank square where the icon goes.",
    },
    {
      id: "source",
      label: "Source",
      level: info.verified.source === true ? "ok" : "warn",
      value: info.verified.source === true ? "verified" : info.verified.source === false ? "unverified" : "not checked",
      cost:
        info.verified.source === true
          ? undefined
          : info.verified.source === false
            ? "Scanners and several aggregators flag unverified source."
            : "Sourcify could not be reached, so this is unproven either way.",
    },
    {
      id: "socials",
      label: "Socials",
      level: socials > 0 ? "ok" : "warn",
      value: socials > 0 ? `${socials} linked` : "none",
      cost: socials > 0 ? undefined : "No links on the listing, so nowhere for buyers to go.",
    },
    {
      id: "description",
      label: "Description",
      level: desc.length >= MIN_DESCRIPTION ? "ok" : desc.length > 0 ? "warn" : "bad",
      value: desc.length ? `${desc.length} chars` : "missing",
      cost: desc.length >= MIN_DESCRIPTION ? undefined : "Nothing to show under the name on any surface that carries one.",
    },
  ];

  const applicable = checks.filter((c) => c.level !== "na");
  return {
    address: info.address,
    chain: info.chain,
    chainLabel: info.chainName,
    chainId: info.chainId,
    mainnet: info.mainnet,
    score: applicable.filter((c) => c.level === "ok").length,
    total: applicable.length,
    checks,
    feeds: {
      tokenInfo: `${siteUrl("/api/token-info")}?chain=${encodeURIComponent(cfg.key)}&address=${info.address}`,
      tokenList: `${siteUrl("/api/tokenlist")}?chain=${encodeURIComponent(cfg.key)}`,
      ogImage: info.ogImage,
      page: info.url,
    },
  };
}

export async function indexability(chainKey: string, address: string): Promise<IndexabilityReport | null> {
  const info = await tokenInfoFor(chainKey, address);
  return info ? reportFor(info) : null;
}
