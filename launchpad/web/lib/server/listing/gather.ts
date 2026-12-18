import "server-only";
import { getChain } from "../../chains";
import { tokenInfoFor } from "../tokenInfo";
import { marketData } from "../marketdata";
import { parseImageDataUri, saveTokenImage } from "../tokenImage";
import { siteUrl } from "../tokenInfo";
import { getLaunch, launchImage } from "../starknet/launches";
import { canon } from "../../kycApply";
import type { ListingData } from "../../listing/package";
import { enrich } from "./enrich";

/** Our chain key -> the catalog's (same rule as orders.ts chainFamilyKey). */
const chainKeyOf = (chain: string) => (chain === "starknet" ? "starknet" : chain.replace(/-(mainnet|one)$/, ""));

/**
 * Step one of the listing agent: everything the chain and our own records already say about a
 * token, in the flat ListingData shape every site package is built from. Nothing is guessed:
 * a field that did not read stays "" / null and shows as missing until the creator fills it.
 */

export type Family = "evm" | "starknet";

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status, expose: true });

/** A data: URI logo is useless to a listing site (they fetch a URL). Host it under our immutable
 *  content-addressed image route and hand out that URL instead. */
async function hostedLogo(logo: string): Promise<string> {
  if (!logo) return "";
  if (/^https:\/\//i.test(logo)) return logo;
  if (!logo.startsWith("data:")) return "";
  try {
    const { bytes, type, id } = parseImageDataUri(logo);
    await saveTokenImage(bytes, type, id);
    return siteUrl(`/api/token-image/${id}`);
  } catch {
    return "";
  }
}

export async function gatherEvm(chain: string, address: string): Promise<ListingData> {
  const info = await tokenInfoFor(chain, address);
  if (!info) throw bad("That token is not a launch on this network.", 404);
  const cfg = getChain(chain);
  const md = await marketData(chain, info.address).catch(() => null);
  const liq = md && md.liquidityUsd > 0 && md.quoteUsd > 0 ? md.liquidityUsd : null;
  const vol = md && md.quoteUsd > 0 && Number.isFinite(md.volume24hBase) ? md.volume24hBase * md.quoteUsd : null;
  return {
    chain,
    chainName: info.chainName,
    mainnet: info.mainnet,
    address: info.address,
    name: info.name,
    symbol: info.symbol,
    decimals: info.decimals,
    totalSupply: info.totalSupplyFormatted,
    creator: info.creator,
    logoUrl: await hostedLogo(info.logoURI),
    bannerUrl: "",
    description: info.description ?? "",
    website: info.website || info.socials.website || "",
    twitter: info.socials.twitter ?? "",
    telegram: info.socials.telegram ?? "",
    discord: info.socials.discord ?? "",
    contactEmail: "",
    contactTelegram: "",
    explorerUrl: cfg.explorer ? `${cfg.explorer.replace(/\/$/, "")}/token/${info.address}` : "",
    poolAddress: info.pool.active ? info.pool.address : "",
    dexName: info.pool.active ? info.pool.dexLabel : "",
    contractVerified: info.verified.source,
    launchedAt: info.launchedAt ?? 0,
    pageUrl: siteUrl(`/token/${info.address}?chain=${encodeURIComponent(chain)}`),
    liquidityUsd: liq,
    volume24hUsd: vol,
    holders: md && md.holders > 0 ? md.holders : null,
  };
}

export async function gatherStarknet(address: string): Promise<ListingData> {
  const l = await getLaunch(address);
  if (!l) throw bad("That token is not a STARKPad launch.", 404);
  const p = l.profile;
  const token = canon(l.token);
  let logo = p?.image && /^https:\/\//i.test(p.image) ? p.image : "";
  if (!logo && p?.image) {
    // Stored in KV as bytes: re-host under the content-addressed image route (a public URL).
    const img = await launchImage(l.token).catch(() => null);
    if (img) logo = await hostedLogo(`data:${img.type};base64,${img.bytes.toString("base64")}`);
  }
  return {
    chain: "starknet",
    chainName: "Starknet",
    mainnet: true,
    address: token,
    name: l.name,
    symbol: l.symbol,
    decimals: 18,
    totalSupply: l.supply,
    creator: l.creator,
    logoUrl: logo,
    bannerUrl: "",
    description: p?.description ?? "",
    website: p?.website ?? "",
    twitter: p?.x ?? "",
    telegram: p?.telegram ?? "",
    discord: "",
    contactEmail: "",
    contactTelegram: "",
    explorerUrl: `https://voyager.online/token/${token}`,
    poolAddress: "",
    dexName: "Ekubo",
    // Starknet tokens are our own declared class: the explorer shows the class as verified only
    // when it was verified there; we did not read it, so say so.
    contractVerified: null,
    launchedAt: 0,
    pageUrl: siteUrl(`/terminal/${token}?chain=starknet`),
    liquidityUsd: null,
    volume24hUsd: null,
    holders: null,
  };
}

// One read per token per minute: the panel opens, picks and pays off the same snapshot.
const memo = new Map<string, { at: number; v: Promise<ListingData> }>();
export function gather(family: Family, chain: string, address: string): Promise<ListingData> {
  const k = `${family}:${chain}:${address.toLowerCase()}`;
  const hit = memo.get(k);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const v = (family === "starknet" ? gatherStarknet(address) : gatherEvm(chain, address)).then((d) => enrich({ ...d, chain: family === "starknet" ? "starknet" : chainKeyOf(chain) }).then((e) => ({ ...e, chain: d.chain })));
  memo.set(k, { at: Date.now(), v });
  v.catch(() => memo.delete(k));
  if (memo.size > 300) memo.delete(memo.keys().next().value!);
  return v;
}
