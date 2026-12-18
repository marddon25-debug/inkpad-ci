// A STARKPad launch's public metadata, as the listing sites want it (docs/STARKPAD_PUMPFUN_METADATA_PLAN.md steps 1-3):
// the per-token record (GET /api/starknet/token-meta/{address}), the quality gate that says whether it is ready to
// submit, and the "submission pack" (ready-to-paste fields for the token-info forms of the trackers and the Starknet
// venues). Pure and import-free: the server (lib/server/starknet/listingMeta.ts), the script
// (scripts/starknet-listing-pack.mjs) and the tests load this same file. It never submits anything; the pack only prints.
// Human text says "-" for an unknown value; JSON says null. Brand: STARKPad only.

export const SN_MAIN_CHAIN_ID = "0x534e5f4d41494e";
export const EXPLORER = "https://voyager.online";

/** Logo rules for "submission-ready": a real raster image, square enough, not tiny, not huge. */
export const LOGO_RULES = { minPx: 128, maxPx: 4096, maxAspect: 1.25, minBytes: 200, types: ["image/png", "image/jpeg", "image/webp"] } as const;
/** Description rules: at least this many characters once trimmed (the profile keeps at most 280). */
export const DESCRIPTION_MIN = 20;

export type LaunchType = "pool" | "curve" | "platform" | "stock";
/** upload = an image the creator uploaded and STARKPad stores; platform = STARKPad's own static logo; link = a link to
 *  another host (never served or proxied by the stable logo URL); none = no logo set. */
export type LogoSource = "upload" | "platform" | "link" | "none";

export interface PoolKeyMeta { core: string; fee: string; tickSpacing: number; extension: string; quote: string }
export interface LogoImage { type: string; width: number; height: number; bytes: number }
/** What a check of the stored logo found: ok (with its facts), unreadable (stored but not a valid image), or unchecked
 *  (the store didn't answer this time: never counted as fine). */
export type LogoCheck = { status: "ok"; image: LogoImage } | { status: "unreadable" } | { status: "unchecked" };

export interface TokenMeta {
  schema: "starkpad-token-meta/1";
  chain: "starknet";
  chainId: string;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  launchpad: "STARKPad";
  launchType: LaunchType;
  /** The stable PNG URL (/api/starknet/token-logo/{address}.png): only for a logo STARKPad stores itself. */
  logo: string | null;
  logoSource: LogoSource;
  logoImage: LogoImage | null;
  description: string | null;
  links: { website: string | null; x: string | null; telegram: string | null };
  launchedAt: string | null;
  creator: string | null;
  txHash: string | null;
  /** Ekubo pool key (pool launches; curve launches once graduated). */
  pool: PoolKeyMeta | null;
  /** Curve launches: the bonding-curve pad that sells it. */
  pad: string | null;
  urls: { page: string; explorer: string; launchTx: string | null; tokenList: string; meta: string };
  ready: boolean;
  missing: string[];
}

/** The fields of a token-list entry this file reads (lib/server/starknet/tokenList.ts TokenListEntry). */
export interface ListEntryLike {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  logoURI?: string;
  extensions: { type: LaunchType; pool?: PoolKeyMeta; curvePad?: string; createdAt?: string; creator?: string; txHash?: string };
}
export interface LinksLike { website?: string; twitter?: string; telegram?: string; description?: string }

// ── images ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** A raster image's type and pixel size, read from its header (PNG, JPEG, WebP); null for anything else (SVG, HTML,
 *  GIF, truncated or malformed bytes). Never decodes the image. */
export function imageInfo(bytes: Uint8Array | null | undefined): LogoImage | null {
  const b = bytes;
  if (!b || b.length < 24) return null;
  const sized = (type: string, width: number, height: number): LogoImage | null =>
    Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 ? { type, width, height, bytes: b.length } : null;
  // PNG: signature, then IHDR first (width, height big-endian)
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return ascii(b, 12, 4) === "IHDR" ? sized("image/png", u32be(b, 16), u32be(b, 20)) : null;
  }
  // JPEG: walk the segments to the first start-of-frame
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    let i = 2;
    for (let guard = 0; guard < 1000 && i + 9 < b.length; guard++) {
      if (b[i] !== 0xff) return null;
      while (b[i] === 0xff && i < b.length) i++;
      const m = b[i];
      i++;
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (m === 0xd9) return null;
      if (i + 7 > b.length) return null;
      const len = u16be(b, i);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return sized("image/jpeg", u16be(b, i + 5), u16be(b, i + 3));
      if (len < 2) return null;
      i += len;
    }
    return null;
  }
  // WebP: RIFF....WEBP then VP8 / VP8L / VP8X
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP" && b.length >= 30) {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 ") return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? sized("image/webp", (b[26] | (b[27] << 8)) & 0x3fff, (b[28] | (b[29] << 8)) & 0x3fff) : null;
    if (chunk === "VP8L") {
      if (b[20] !== 0x2f) return null;
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return sized("image/webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return sized("image/webp", u24le(b, 24) + 1, u24le(b, 27) + 1);
  }
  return null;
}

/** Why a logo image is not fit to submit (null = fine). */
export function logoImageProblem(img: LogoImage): string | null {
  if (!(LOGO_RULES.types as readonly string[]).includes(img.type)) return `logo: ${img.type} is not a PNG, JPEG or WebP image`;
  if (img.bytes < LOGO_RULES.minBytes) return `logo: only ${img.bytes} bytes, not a real logo`;
  const lo = Math.min(img.width, img.height), hi = Math.max(img.width, img.height);
  if (lo < LOGO_RULES.minPx) return `logo: ${img.width}x${img.height} is too small (at least ${LOGO_RULES.minPx}x${LOGO_RULES.minPx}; 512x512 is best)`;
  if (hi > LOGO_RULES.maxPx) return `logo: ${img.width}x${img.height} is too large (at most ${LOGO_RULES.maxPx} px a side)`;
  if (hi / lo > LOGO_RULES.maxAspect) return `logo: ${img.width}x${img.height} is not square`;
  return null;
}

// ── text ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Never in any output (owner rule): only STARKPad's own name. */
const FORBIDDEN = /launchy/i;
const PLACEHOLDER = /^(?:n\/?a|none|null|undefined|nil|tbd|tba|todo|test(?:ing)?|placeholder|description|desc|token|coin|meme|memecoin|lorem ipsum.*|coming soon|soon|wip|asdf.*|qwerty.*|x+|\.+|-+|\?+|_+|1+|0+)$/i;

/** Collapsed whitespace, no control characters, at most `max` characters; "" for nothing. */
export function tidy(v: unknown, max = 280): string {
  return String(v ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** Why a description is not fit to submit (null = fine). */
export function descriptionProblem(d: string | null | undefined, name = "", symbol = ""): string | null {
  const s = tidy(d);
  if (!s) return "description: none";
  const bare = s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  if (PLACEHOLDER.test(s) || PLACEHOLDER.test(bare) || /lorem ipsum/i.test(s)) return "description: placeholder text";
  if (bare && (bare === name.toLowerCase().trim() || bare === symbol.toLowerCase().trim() || bare === `${name} ${symbol}`.toLowerCase().trim())) return "description: only repeats the name";
  if (new Set(bare.replace(/ /g, "")).size < 4) return "description: placeholder text";
  if (s.length < DESCRIPTION_MIN) return `description: too short (${s.length} characters, at least ${DESCRIPTION_MIN})`;
  return null;
}

/** An https link (no credentials, no port), or null. */
export function cleanLink(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s || s.length > 200 || FORBIDDEN.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password && !u.port ? u.toString() : null;
  } catch { return null; }
}

const HEX64 = /^0x[0-9a-f]{64}$/;
const hexOrNull = (v: unknown) => (typeof v === "string" && HEX64.test(v) ? v : null);

// ── the quality gate (step 3) ──────────────────────────────────────────────────────────────────────────────────────

/** Whether a launch's metadata is ready to submit, and what is missing (with the reason). */
export function readiness(m: Pick<TokenMeta, "name" | "symbol" | "logoSource" | "description" | "links">, logo: LogoCheck | null): { ready: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!tidy(m.name) || !tidy(m.symbol)) missing.push("name: name or symbol missing");
  if (m.logoSource === "none") missing.push("logo: none uploaded");
  else if (m.logoSource === "link") missing.push("logo: a link to another site, not an uploaded image (upload the image file)");
  else if (!logo || logo.status === "unchecked") missing.push("logo: could not be checked right now (try again)");
  else if (logo.status === "unreadable") missing.push("logo: the stored file is not a readable PNG, JPEG or WebP image");
  else { const p = logoImageProblem(logo.image); if (p) missing.push(p); }
  const d = descriptionProblem(m.description, m.name, m.symbol);
  if (d) missing.push(d);
  if (!m.links.website && !m.links.x && !m.links.telegram) missing.push("links: add a website, X or Telegram link");
  return { ready: missing.length === 0, missing };
}

// ── the per-token record (step 1) ──────────────────────────────────────────────────────────────────────────────────

/** Where a list entry's logo comes from (`site`: the public app root, e.g. https://starkpad.fun/launchpad). */
export function logoSourceOf(e: Pick<ListEntryLike, "logoURI" | "extensions">, site: string): LogoSource {
  if (e.extensions.type === "platform" || e.extensions.type === "stock") return "platform";
  const u = e.logoURI ?? "";
  if (!u) return "none";
  if (u.startsWith(`${site}/api/starknet/launches?image=`) || u.startsWith(`${site}/api/starknet/curve?profileImg=`)) return "upload";
  return "link";
}

export const logoUrlFor = (site: string, address: string) => `${site}/api/starknet/token-logo/${address}.png`;
export const metaUrlFor = (site: string, address: string) => `${site}/api/starknet/token-meta/${address}`;

/** The per-token record from the token list's entry, its links in full and the logo check. */
export function buildTokenMeta(e: ListEntryLike, x: LinksLike | null | undefined, logo: LogoCheck | null, site: string): TokenMeta {
  const logoSource = logoSourceOf(e, site);
  const type = e.extensions.type;
  const base = {
    schema: "starkpad-token-meta/1" as const,
    chain: "starknet" as const,
    chainId: SN_MAIN_CHAIN_ID,
    address: e.address,
    name: tidy(e.name, 60),
    symbol: tidy(e.symbol, 20),
    decimals: e.decimals,
    launchpad: "STARKPad" as const,
    launchType: type,
    logo: logoSource === "upload" || logoSource === "platform" ? logoUrlFor(site, e.address) : null,
    logoSource,
    logoImage: logo?.status === "ok" ? logo.image : null,
    description: tidy(x?.description) && !FORBIDDEN.test(tidy(x?.description)) ? tidy(x?.description) : null,
    links: { website: cleanLink(x?.website), x: cleanLink(x?.twitter), telegram: cleanLink(x?.telegram) },
    launchedAt: typeof e.extensions.createdAt === "string" ? e.extensions.createdAt : null,
    creator: hexOrNull(e.extensions.creator),
    txHash: hexOrNull(e.extensions.txHash),
    pool: e.extensions.pool ?? null,
    pad: hexOrNull(e.extensions.curvePad),
    urls: {
      page: type === "curve" ? `${site}/starknet/curve/${e.address}` : `${site}/terminal/${e.address}?chain=starknet`,
      explorer: `${EXPLORER}/token/${e.address}`,
      launchTx: hexOrNull(e.extensions.txHash) ? `${EXPLORER}/tx/${e.extensions.txHash}` : null,
      tokenList: `${site}/api/starknet/tokenlist`,
      meta: metaUrlFor(site, e.address),
    },
  };
  const gate = readiness(base, logo);
  return { ...base, ...gate };
}

// ── the submission pack (step 2) ───────────────────────────────────────────────────────────────────────────────────

export interface PackSection { title: string; where: string; fields: [string, string][]; notes: string[]; block?: string }

const dash = (v: unknown): string => {
  const s = v == null ? "" : String(v).trim();
  return s && !FORBIDDEN.test(s) ? s : "-";
};
const poolText = (m: Pick<TokenMeta, "pool" | "pad" | "launchType">): string => {
  if (m.pool) return `Ekubo pool: core ${m.pool.core}, quote ${m.pool.quote}, fee ${m.pool.fee}, tick spacing ${m.pool.tickSpacing}, extension ${m.pool.extension}`;
  if (m.launchType === "curve" && m.pad) return `on the STARKPad bonding curve (pad ${m.pad}); no Ekubo pool until it graduates`;
  return "-";
};

/** Ready-to-paste fields per destination. Nothing is submitted: the owner (or the creator) pastes them. */
export function submissionPack(m: TokenMeta): PackSection[] {
  const common: [string, string][] = [
    ["Token name", dash(m.name)],
    ["Symbol", dash(m.symbol)],
    ["Contract address", dash(m.address)],
    ["Decimals", dash(m.decimals)],
    ["Logo URL (PNG)", dash(m.logo)],
    ["Description", dash(m.description)],
    ["Website", dash(m.links.website)],
    ["X", dash(m.links.x)],
    ["Telegram", dash(m.links.telegram)],
  ];
  const ekubo = {
    name: m.name || null,
    symbol: m.symbol || null,
    decimals: m.decimals,
    l2_token_address: m.address,
    logo_url: m.logo,
    website: m.links.website,
    twitter: m.links.x,
    telegram: m.links.telegram,
  };
  return [
    {
      title: "GeckoTerminal token info",
      where: "CoinGecko Token/Exchange Info Update form (GeckoTerminal shows it)",
      fields: [["Network", "Starknet"], ...common, ["Pool", poolText(m)], ["Explorer", m.urls.explorer], ["Launch transaction", dash(m.urls.launchTx)], ["Launched on", "STARKPad (https://starkpad.fun)"]],
      notes: ["Name and symbol are read on chain; the form adds the logo, description and links."],
    },
    {
      title: "DexScreener token info",
      where: "DexScreener Enhanced Token Info (marketplace.dexscreener.com)",
      fields: [["Chain", "Starknet"], ["Token address", dash(m.address)], ["Icon URL (PNG)", dash(m.logo)], ["Header image", "-"], ["Description", dash(m.description)], ["Website", dash(m.links.website)], ["X", dash(m.links.x)], ["Telegram", dash(m.links.telegram)], ["Pool", poolText(m)]],
      notes: ["A paid product: the owner decides per token. DexScreener must have indexed a pair for the token first."],
    },
    {
      title: "AVNU community verification",
      where: "https://community.avnu.fi",
      fields: [...common, ["Token list (all STARKPad launches)", m.urls.tokenList], ["Explorer", m.urls.explorer]],
      notes: ["Community verification needs about $20K TVL and $2K daily volume (AVNU docs, read 2026-12-10)."],
    },
    {
      title: "Ekubo token list request",
      where: "the Ekubo team (no public form found)",
      fields: [["Token address", dash(m.address)], ["Name", dash(m.name)], ["Symbol", dash(m.symbol)], ["Decimals", dash(m.decimals)], ["Logo URL (PNG)", dash(m.logo)], ["Pool", poolText(m)], ["Token list (all STARKPad launches)", m.urls.tokenList]],
      notes: ["Send the JSON below as the request; it carries no tags."],
      block: JSON.stringify(ekubo, null, 2),
    },
    {
      title: "Explorer and STARKPad links",
      where: "for any form that asks",
      fields: [["Voyager token", m.urls.explorer], ["Voyager launch transaction", dash(m.urls.launchTx)], ["STARKPad page", m.urls.page], ["Metadata (JSON)", m.urls.meta], ["Launched", dash(m.launchedAt)], ["Creator", dash(m.creator)]],
      notes: [],
    },
  ];
}

/** The pack as plain text, for a terminal or a note. */
export function formatPack(m: TokenMeta): string {
  const lines: string[] = [];
  lines.push(`STARKPad listing pack: ${dash(m.name)} (${dash(m.symbol)})`);
  lines.push(`Address: ${dash(m.address)}`);
  lines.push(`Launch type: ${m.launchType === "pool" ? "pool launch" : m.launchType === "curve" ? "bonding curve" : m.launchType === "stock" ? "stock token" : "platform token"}`);
  lines.push(`Ready to submit: ${m.ready ? "yes" : "no"}`);
  for (const r of m.missing) lines.push(`  missing: ${r}`);
  lines.push("Nothing here is sent anywhere: paste each block into its form.");
  for (const s of submissionPack(m)) {
    lines.push("", `== ${s.title} ==`, `Where: ${s.where}`);
    const w = Math.max(...s.fields.map(([k]) => k.length));
    for (const [k, v] of s.fields) lines.push(`${k.padEnd(w)}  ${v}`);
    if (s.block) lines.push("", s.block);
    for (const n of s.notes) lines.push(`Note: ${n}`);
  }
  const out = lines.join("\n");
  return FORBIDDEN.test(out) ? out.replace(/\S*launchy\S*/gi, "-") : out;
}
