// "GET LISTED" APPLICATION PACKAGES - the pure half (no I/O, no path aliases).
//
// One ListingData (what the chain + our records say about the token, plus what the creator filled
// in) becomes one package per site: the exact fields that site's form asks for, in its format,
// what is still missing, and the steps to send it. Nothing here invents a fact: a field with no
// source stays missing and blocks that site's package until the creator fills it.

import { SITES, type FieldId, type SiteDef, type SiteId } from "./sites";

export interface ListingData {
  chain: string;
  chainName: string;
  /** The aggregator's id for the chain, per site, where it has one. */
  mainnet: boolean;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;
  creator: string;
  /** https image URL the sites can fetch (not a data: URI). */
  logoUrl: string;
  bannerUrl: string;
  description: string;
  website: string;
  twitter: string;
  telegram: string;
  discord: string;
  /** Where a site's team can reach the project. Never shown publicly by us. */
  contactEmail: string;
  contactTelegram: string;
  explorerUrl: string;
  poolAddress: string;
  dexName: string;
  /** True / false from the explorer; null when it could not be read. */
  contractVerified: boolean | null;
  /** Unix seconds of the launch, 0 unknown. */
  launchedAt: number;
  /** Our token page. */
  pageUrl: string;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  holders: number | null;
  /** Per-site application text (CreatorDetails.texts), when drafted. */
  texts?: Partial<Record<SiteId, string>>;
  /** Fields filled automatically, and where from (lib/server/listing/enrich.ts). */
  found?: Partial<Record<string, string>>;
}

/** What the creator may fill in or override. Everything else comes from the chain. */
export const CREATOR_FIELDS = ["logoUrl", "bannerUrl", "description", "website", "twitter", "telegram", "discord", "contactEmail", "contactTelegram"] as const;
export type CreatorField = (typeof CREATOR_FIELDS)[number];
export type CreatorDetails = Partial<Record<CreatorField, string>> & {
  /** Per-site application text (drafted by the listing agent, edited and confirmed by the creator). */
  texts?: Partial<Record<SiteId, string>>;
};
export const APP_TEXT_MAX = 2000;

/** Every https link in a text. The server refuses a text whose links are not the token's own. */
export function linksIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s)"'<>]+/gi)].map((m) => m[0].replace(/[.,;:!?]+$/, ""));
}

const httpsUrl = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !!u.hostname && !u.username && !u.password && s.length <= 400;
  } catch {
    return false;
  }
};
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const hostIs = (s: string, hosts: string[]) => {
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^www\./, "");
    return hosts.includes(h);
  } catch {
    return false;
  }
};

/** Validate and normalise the creator's form. Throws an Error naming the first bad field. */
export function cleanDetails(input: unknown): CreatorDetails {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const out: CreatorDetails = {};
  for (const k of CREATOR_FIELDS) {
    const v = typeof o[k] === "string" ? (o[k] as string).trim() : "";
    if (!v) continue;
    if (k === "description") {
      if (v.length < 40) throw new Error("Description: at least 40 characters.");
      if (v.length > 1000) throw new Error("Description: at most 1000 characters.");
      if (/[<>]/.test(v)) throw new Error("Description: no HTML.");
      out[k] = v;
      continue;
    }
    if (k === "contactEmail") {
      if (!EMAIL.test(v) || v.length > 120) throw new Error("Contact email: not an email address.");
      out[k] = v;
      continue;
    }
    if (k === "contactTelegram") {
      const h = v.replace(/^https:\/\/t\.me\//i, "@").replace(/^@?/, "@");
      if (!/^@[a-z][a-z0-9_]{4,31}$/i.test(h)) throw new Error("Contact Telegram: a @handle.");
      out[k] = h;
      continue;
    }
    if (!httpsUrl(v)) throw new Error(`${LABEL[k]}: an https:// link.`);
    if (k === "twitter" && !hostIs(v, ["x.com", "twitter.com"])) throw new Error("X / Twitter: an x.com link.");
    if (k === "telegram" && !hostIs(v, ["t.me", "telegram.me"])) throw new Error("Telegram: a t.me link.");
    if (k === "discord" && !hostIs(v, ["discord.gg", "discord.com"])) throw new Error("Discord: a discord.gg or discord.com link.");
    out[k] = v;
  }
  if (o.texts && typeof o.texts === "object") {
    const texts: Partial<Record<SiteId, string>> = {};
    for (const [k, v] of Object.entries(o.texts as Record<string, unknown>)) {
      if (!SITES.some((x) => x.id === k) || typeof v !== "string") continue;
      const t = v.replace(/\r/g, "").trim();
      if (!t) continue;
      if (t.length > APP_TEXT_MAX) throw new Error(`Application text for ${k}: at most ${APP_TEXT_MAX} characters.`);
      if (/<[a-z/!]/i.test(t)) throw new Error(`Application text for ${k}: no HTML.`);
      texts[k as SiteId] = t;
    }
    if (Object.keys(texts).length) out.texts = texts;
  }
  return out;
}

export const LABEL: Record<FieldId, string> = {
  name: "Name",
  symbol: "Symbol",
  chain: "Network",
  address: "Contract address",
  decimals: "Decimals",
  totalSupply: "Total supply",
  logoUrl: "Logo",
  bannerUrl: "Banner / header",
  description: "Description",
  website: "Website",
  twitter: "X / Twitter",
  telegram: "Telegram",
  discord: "Discord",
  contactEmail: "Contact email",
  contactTelegram: "Contact Telegram",
  explorerUrl: "Explorer link",
  poolAddress: "Pool / pair address",
  contractVerified: "Verified source code",
  launchedAt: "Launch date",
  creator: "Deployer wallet",
  pageUrl: "Trading page",
  appText: "Application text",
};

/** The creator's details over the chain's. A creator value only fills or replaces the fields
 *  the creator is allowed to set (CREATOR_FIELDS); chain facts stay chain facts. */
export function merge(base: ListingData, d: CreatorDetails): ListingData {
  const out = { ...base };
  for (const k of CREATOR_FIELDS) if (d[k]) out[k] = d[k]!;
  if (d.texts) out.texts = { ...d.texts };
  return out;
}

function value(d: ListingData, f: FieldId): string {
  switch (f) {
    case "chain": return d.chainName;
    case "decimals": return String(d.decimals);
    case "contractVerified": return d.contractVerified === true ? "yes" : d.contractVerified === false ? "no" : "";
    case "launchedAt": return d.launchedAt > 0 ? new Date(d.launchedAt * 1000).toISOString().slice(0, 10) : "";
    default: return String((d as unknown as Record<string, unknown>)[f] ?? "");
  }
}

export interface PackageField { id: FieldId; label: string; value: string; required: boolean }
export interface SitePackage {
  site: SiteId;
  name: string;
  /** Can this site take the token at all (chain + mainnet)? */
  supported: boolean;
  reason?: string;
  fields: PackageField[];
  /** Required fields with no value. Empty = the package is complete. */
  missing: string[];
  /** Soft problems the site is known to reject on (published minimums, unverified source). */
  warnings: string[];
  steps: string[];
  url: string;
  /** True when `url` is UniPad's affiliate / referral link for that site (disclosed in the UI). */
  affiliate?: boolean;
}

/** UniPad's affiliate / referral links per site (server config LISTING_AFFILIATES). Only https
 *  links on the site's own host are taken, so a typo cannot send a creator somewhere else. */
export type AffiliateLinks = Partial<Record<SiteId, string>>;
export function parseAffiliates(raw: string | undefined | null): AffiliateLinks {
  let o: unknown;
  try { o = JSON.parse(String(raw ?? "") || "{}"); } catch { return {}; }
  const out: AffiliateLinks = {};
  if (!o || typeof o !== "object") return out;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    const site = SITES.find((x) => x.id === k);
    if (!site || typeof v !== "string" || !httpsUrl(v)) continue;
    const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "").split(".").slice(-2).join("."); } catch { return ""; } };
    if (site.submitUrl.startsWith("https:") && host(v) !== host(site.submitUrl)) continue;
    out[site.id] = v;
  }
  return out;
}

export function siteSupports(s: SiteDef, chain: string, mainnet: boolean): { ok: boolean; reason?: string } {
  if (!mainnet) return { ok: false, reason: "Testnet token: no listing site indexes testnets." };
  if (s.chains !== "all" && !s.chains.includes(chain)) return { ok: false, reason: `${s.name} does not cover this network.` };
  return { ok: true };
}

export function buildPackage(s: SiteDef, d: ListingData, aff?: AffiliateLinks): SitePackage {
  const sup = siteSupports(s, d.chain, d.mainnet);
  const fields: PackageField[] = [...s.needs.map((id) => ({ id, req: true })), ...(s.optional ?? []).map((id) => ({ id, req: false }))]
    .map(({ id, req }) => ({ id, label: LABEL[id], value: value(d, id), required: req }));
  // The agent-drafted, creator-confirmed text for this site rides along as one more field.
  const text = d.texts?.[s.id];
  if (text) fields.push({ id: "appText", label: LABEL.appText, value: text, required: false });
  const missing = fields.filter((f) => f.required && !f.value).map((f) => f.label);
  const warnings: string[] = [];
  if (s.needs.includes("contractVerified") && d.contractVerified !== true) warnings.push("Source code is not verified on the explorer: most reviewers reject unverified contracts.");
  if (s.minLiquidityUsd && d.liquidityUsd !== null && d.liquidityUsd < s.minLiquidityUsd) warnings.push(`Liquidity about $${Math.round(d.liquidityUsd)}; ${s.name} looks for at least $${s.minLiquidityUsd}.`);
  if (s.minVolumeUsd && d.volume24hUsd !== null && d.volume24hUsd < s.minVolumeUsd) warnings.push(`24h volume about $${Math.round(d.volume24hUsd)}; ${s.name} looks for at least $${s.minVolumeUsd}.`);
  if (s.minHolders && d.holders !== null && d.holders < s.minHolders) warnings.push(`About ${d.holders} holders; ${s.name} requires ${s.minHolders.toLocaleString("en-US")}.`);
  if (d.logoUrl && !/\.(png|jpe?g|webp|svg)(\?|$)/i.test(d.logoUrl) && !/\/api\/(logo|token-image)/.test(d.logoUrl)) warnings.push("Logo link does not look like an image file.");
  return { site: s.id, name: s.name, supported: sup.ok, reason: sup.reason, fields, missing, warnings, steps: s.steps, url: aff?.[s.id] ?? s.submitUrl, ...(aff?.[s.id] ? { affiliate: true } : {}) };
}

export function buildAll(d: ListingData, only?: SiteId[], aff?: AffiliateLinks): SitePackage[] {
  return SITES.filter((s) => !only || only.includes(s.id)).map((s) => buildPackage(s, d, aff));
}

/** A stable digest input: the packages' field values, in order. The server hashes it; the
 *  creator signs the hash (order.ts confirmMessage). */
export function packageCanonical(pkgs: SitePackage[]): string {
  return JSON.stringify(pkgs.filter((p) => p.supported).map((p) => [p.site, p.fields.map((f) => [f.id, f.value])]));
}

/** The package as plain text, ready to paste into a form or an email. */
export function packageText(p: SitePackage): string {
  const lines = [`${p.name} - listing application`, ""];
  for (const f of p.fields) if (f.value) lines.push(`${f.label}: ${f.value}`);
  if (p.missing.length) lines.push("", `Still missing: ${p.missing.join(", ")}`);
  lines.push("", "Steps:", ...p.steps.map((s, i) => `${i + 1}. ${s}`), "", `Submit at: ${p.url}`);
  return lines.join("\n");
}
