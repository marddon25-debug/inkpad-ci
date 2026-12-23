import "server-only";
import { buyRecipients, padContractSet, shownBuyer, shownTrader } from "./padActors";
import { mergeLaunchAddresses } from "@/lib/launchAddresses";
import dns from "node:dns/promises";
import net from "node:net";
import { type Address, getAddress } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { geckoTerminalNetwork } from "../chains";
import { isVerified, verifiedCreators } from "./verify";
import { quoteAssetUsdInfo } from "./prices";
import { KV_ENABLED, kvLoad, kvSave } from "./kv";
import { isLeader } from "./leader";
import { UNREAD_ANTISNIPE, UNREAD_KYC, UNREAD_QUOTE_USD } from "../unread";
import { inkLinkOk } from "../inkpad/links";
import { INKPAD_SITE } from "../inkpad/site";
import { launchpadAbi } from "../generated/launchpad.abi";
import { padAbiForClient } from "../padShape";
import { curveOfAbi, curveProgressBps, needsCurveOf, resolveCurveOf, DEFAULT_CURVE, type CurveParams } from "../curveCustom";
import { poolAbi } from "../generated/pool.abi";
import { MULTICALL3, mapLimited } from "./cache";
import { behind } from "./behind";
import { chainSaidNo } from "./chainAnswer";
import { isRateLimitError, logGate, logSweepConcurrency, rateLimitBackoffMs } from "./logSweep";
import { searchFirstBlock as searchDeployBlock } from "../inkpad/firstBlock"; // the same search, eight reads at a time
import { inkReadAt, inkTape } from "../inkpad/server/padReader";
import { inkLaunches, inkLaunchesNow, inkListed, type InkNow } from "../inkpad/server/launches";
import { inkCoinUsdRef } from "../inkpad/coins";
import { orHeld, within } from "../within";
import { launchSwaps } from "./evmHolders";
import { storedEvmTape } from "./tradeStore";
import { isV4Hook, v4Price, v4VenueOf } from "./padV4Venue";
import { EXEMPT_CAP, exemptState, knownStart, learnStart } from "./padAntiSnipe";
import { curveTaxAt, isQuoteSideLaunch, type AntiSnipeQuote } from "../padAntiSnipeMath";
/** v4-core PoolManager's Swap (amounts are the swapper's deltas). */
const V4_SWAP_ABI = [{ type: "event", name: "Swap", inputs: [
  { name: "id", type: "bytes32", indexed: true }, { name: "sender", type: "address", indexed: true },
  { name: "amount0", type: "int128", indexed: false }, { name: "amount1", type: "int128", indexed: false },
  { name: "sqrtPriceX96", type: "uint160", indexed: false }, { name: "liquidity", type: "uint128", indexed: false },
  { name: "tick", type: "int24", indexed: false }, { name: "fee", type: "uint24", indexed: false },
] }] as const;

/** A Uniswap-v2 / PancakeSwap pair, kept to what pricing needs. `token0()` is shared with the
 *  v3 pool ABI; `getReserves()` is the half that is not, and `slot0()` is the half a pair does
 *  not have - asking one for it reverts. */
const v2PairAbi = [
  {
    type: "function", name: "getReserves", stateMutability: "view", inputs: [],
    outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }],
  },
] as const;

const v2SwapAbi = [
  {
    type: "event", name: "Swap", anonymous: false,
    inputs: [
      { name: "sender", type: "address", indexed: true },
      { name: "amount0In", type: "uint256", indexed: false },
      { name: "amount1In", type: "uint256", indexed: false },
      { name: "amount0Out", type: "uint256", indexed: false },
      { name: "amount1Out", type: "uint256", indexed: false },
      { name: "to", type: "address", indexed: true },
    ],
  },
] as const;

const v2LauncherReadAbi = [
  { type: "function", name: "allTokens", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "pairOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "address" }] },
  {
    type: "function", name: "getLaunch", stateMutability: "view",
    inputs: [{ name: "token", type: "address" }],
    outputs: [{
      name: "L", type: "tuple", components: [
        { name: "creator", type: "address" },
        { name: "quote", type: "address" },
        { name: "pair", type: "address" },
        { name: "category", type: "uint8" },
        { name: "lpMode", type: "uint8" },
        { name: "baseTaxBps", type: "uint16" },
        { name: "launchTaxBps", type: "uint16" },
        { name: "launchTaxDuration", type: "uint32" },
        { name: "unlockTime", type: "uint64" },
        { name: "lpMinted", type: "uint256" },
        { name: "quoteSeeded", type: "uint256" },
        { name: "vault", type: "address" },
        { name: "createdAt", type: "uint64" },
        { name: "burnBps", type: "uint16" },
        { name: "quoteSkimBps", type: "uint16" },
      ],
    }],
  },
] as const;

const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
const Q192 = 2n ** 192n;
const SCALE = 10n ** 18n;
const ZERO = "0x0000000000000000000000000000000000000000";

export type Mode = "V3LP" | "CURVE" | "V2PAIR";

export interface TokenSummary {
  address: string;
  /** Sui only: the coin type a market trades (`<package>::<module>::<MODULE>`); `address` is the
   *  Market object id. Absent on EVM and Aptos, where the address IS the token. */
  coinType?: string;
  /** Aptos only: the launchpad module the market belongs to (0x + 64 hex). A network may keep a
   *  legacy module next to the current one; quotes, trades and history go to this one. */
  moveModule?: string;
  /** Sui/Aptos markets: `taxBps` is a per-trade fee in SUI/APT, not a token tax. */
  tradeFee?: boolean;
  name: string;
  symbol: string;
  description: string;
  creator: string;
  mode: Mode;
  graduated: boolean;
  pool: string;
  priceBase: number;
  mcapBase: number;
  /** Price / market cap in USD. Every surface shows USD - the quote asset (WETH vs USDC)
   *  is an implementation detail, so a WETH pair and a USDC pair stay directly comparable.
   *  0 only when the quote asset has no USD reference (then the UI falls back to base). */
  priceUsd: number;
  mcapUsd: number;
  progressBps: number;
  realBase: number;
  /** A CURVE launch's own opening virtual base and graduation target, in base units - read
   *  from `curveOf(token)` on a pad that has custom curves, else the default 2 / 8. Absent on
   *  every non-curve launch and on Sui/Aptos markets. `progressBps` is `realBase / this`. */
  curveVirtualBase?: number;
  curveGradTarget?: number;
  createdAt: number;
  spark: number[];
  category: "meme" | "utility";
  taxBps: number; // base (steady) tax
  launchTaxBps: number; // elevated launch tax (0 = none)
  launchTaxDurationSec: number; // window over which it decays
  /**
   * Live anti-snipe state read from the token. `launchTaxLeftSec > 0` is the ONLY
   * reliable "is the elevated tax still on" signal - the feed has no launch timestamp
   * to add the duration to, and this also covers the volume axis.
   *
   * `0` MEANS "NOT READ", and `unread` says so by name. It used to mean the base rate: a
   * launch sitting at `MAX_LAUNCH_TAX` published 200 bps the moment one `antiSnipe()` call
   * did not answer, 28 points out, with no field saying which of the two it was. Zero is
   * the right sentinel because every surface already floors it at `taxBps` (the base is
   * the rate the contract guarantees), so an untaught consumer under-claims instead of
   * inventing a settled rate - but a consumer that scores this number must check `unread`
   * and grade nothing, because the truth could be anywhere up to 30%.
   */
  currentTaxBps: number;
  launchTaxLeftSec: number;
  /** Present on a CURVE launch from the anti-snipe pad (lib/padAntiSnipeMath.ts): the launch tax is taken by the
   *  PAD from the coin the buyer pays, not by the token, so the token's own `antiSnipe()` reports only the base
   *  rate. `currentTaxBps` / `launchTaxLeftSec` above are then computed from this schedule. Kept after the window
   *  ends (until graduation) so the page can still say what the launch's rules were. */
  antiSnipeQuote?: AntiSnipeQuote;
  /** Such a launch whose launch time has not been read yet (the batched feed path cannot await it). The token
   *  page's own read resolves it before it answers (`finishQuoteSnipe`); a feed row carries it with `unread`. */
  antiSnipePending?: true;
  /** Base units of buy volume still needed before the SALES axis releases the elevated
   *  tax. The window can be held open by EITHER axis, so time alone is not the signal. */
  launchTaxVolumeLeft: number;
  lpMode: "lock" | "burn";
  /** The venue is a Uniswap-v2 / PancakeSwap PAIR rather than a v3 pool. Only a CURVE launch
   *  on a chain with a graduator can be one, and it changes what the token IS: the creator tax
   *  is charged by the token on every transfer to or from the pair, so it applies on every
   *  route - and a plain `swapExactTokensForTokens` sell REVERTS rather than paying it, which
   *  is a fact a holder and an aggregator both have to be told. False on a pad too old to
   *  report it (lib/padShape.ts), which is correct: those pads have no v2 venue. */
  gradV2: boolean;
  sector: string; // meme | ai | ai-agents | games | rwa | defi
  utilityUrl: string; // link to the actual product (utility sectors)
  /** What our probe of `utilityUrl` LEARNED - not a boolean. See UtilityState: "down" is a
   *  public negative claim about somebody else's product, so it is reserved for an answer
   *  their server actually sent. */
  utilityLive: UtilityState;
  quote: string; // the LP pairing asset address
  quoteSymbol: string; // WETH | USDC | USDT
  socials: Socials; // creator-supplied links
  pitch: string; // longer "presentation" copy for utility tokens
  logo: string; // creator-uploaded logo, a validated raster data-URI ("" = generated icon)
  lockUnlockTime: number; // unix secs the timelocked LP becomes owner-withdrawable (0 = burned/n-a)
  /** Arc launcher (PadV4Venue): the LP is locked 90 days, then released to the PLATFORM owner (not the creator). */
  lpToPlatform?: boolean;
  /** True when the chain records this launch's LP lock as PLATFORM custody (the new pads:
   *  `V2LpLocker.platformCustody(token)`): locked 90 days, then the platform holds it. Absent
   *  when not read or not such a lock; the page then shows the lock exactly as read. */
  lpPlatformHeld?: boolean;
  vault: string; // RewardsVault address (0 = no fee split / dividends)
  // ── investor-protection signals ──
  devHoldsBps: number; // creator's current token balance as bps of total supply (on-chain fact)
  kyc: boolean; // creator KYC/identity-verified by the platform (owner attestation)
  /**
   * THE READS THAT DID NOT COME BACK, named, so no consumer grades a default.
   *
   * `lib/server/scanner.ts` has carried this for its own reads for two rounds and it is the
   * only thing in this codebase that has stopped the same defect twice. The doctrine stopped
   * at that file's own calls, because everything THIS file fetches is turned into a number
   * first: `currentTaxBps` became the base rate, `priceUsd` became a $3000 constant, `kyc`
   * became `false`, and each of those is a perfectly plausible value that a consumer cannot
   * tell from a measurement. /api/scan scored a 30% launch a free point with
   * `authorities.unread` empty, because the scanner was never told there was anything to
   * guard.
   *
   * Entries are the constants in `lib/unread.ts` - prose, so a surface can print the reason
   * without a key-to-label table to fall out of step with. Empty is the normal case.
   *
   * WHAT IS NOT IN HERE, and why: a read that THREW takes its token off the feed entirely
   * (`getLaunch`, `name`, `balanceOf`, `slot0`), which is already the honest answer - the
   * token is absent rather than wrong. This list is for the reads that have a fallback,
   * because a fallback is the only way a failure survives to a screen.
   *
   * THAT PARAGRAPH IS ABOUT THE FEED, AND IT IS ONLY TRUE OF THE FEED. Absence is honest in
   * a LIST - one row fewer, with `feedStatus` and `x-tokenlist-partial` saying so. It is not
   * honest in a SENTENCE: the same missing token on the single-address path came out of
   * `getToken` as a bare `null` and `/api/scan` turned it into "that address is not a token
   * launched here" about a live launch. See `TokenLookup`, which carries the difference the
   * boundary used to drop.
   */
  unread: string[];
}

export interface Socials {
  twitter?: string;
  telegram?: string;
  discord?: string;
  website?: string;
}

export interface Trade {
  time: number;
  side: "buy" | "sell";
  priceBase: number;
  baseAmount: number;
  tokenAmount: number;
  trader: string;
  txHash: string;
  venue: "curve" | "pool";
  /** a multi-chain token's remote fill (lib/multichain/fillMerge.ts): the chain it traded on; txHash and trader are
   *  that chain's; homeTx is the keeper's home replay of it (absent while pending) */
  fromChain?: number;
  homeTx?: string;
  homeTime?: number;
  pending?: boolean;
}

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function cleanSocials(j: any): Socials {
  const s: Socials = {};
  for (const k of ["twitter", "telegram", "discord", "website"] as const) {
    const v = j?.[k];
    if (INKPAD_SITE && typeof v === "string" && !inkLinkOk(k, v)) continue; // (INK: an X sign leads to X, and a link is whole or left out)
    if (typeof v === "string" && /^https?:\/\/.+/i.test(v)) s[k] = v.slice(0, 200);
  }
  return s;
}

// A creator-supplied logo is an attacker-controlled data-URI in on-chain metadata. Allow only
// raster image data-URIs - NEVER data:image/svg+xml (SVG runs script) or a non-image scheme;
// <img src="data:image/png…"> can't execute JS once scheme + size are pinned. The size cap keeps
// a launch under the gas-estimate cap and MUST equal LOGO_MAX_CHARS in lib/client/exec.ts (kept
// in sync by hand - this server-only module can't import the wagmi-pulling exec).
const LOGO_MAX = 4200;
export function sanitizeLogo(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  if (s.length > LOGO_MAX) return "";
  return /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(s) ? s : "";
}

export function parseMeta(metadataURI: string): { description: string; sector: string; utilityUrl: string; socials: Socials; pitch: string; logo: string } {
  try {
    const i = metadataURI.indexOf(",");
    if (metadataURI.startsWith("data:") && i >= 0) {
      // content is raw JSON (data:...;utf8,) - do NOT decodeURIComponent, or a
      // literal '%' in the text (e.g. "5% tax") throws and drops the metadata.
      const j = JSON.parse(metadataURI.slice(i + 1));
      // On-chain metadata is attacker-controlled (a creator can call launch()
      // directly, bypassing /api/launch). Scheme-allowlist + length-cap every
      // free-form field HERE so no consumer (token page, feed card, live probe)
      // ever sees a javascript:/data: URL or an unbounded blob. This is the XSS
      // boundary - do not trust j.utilityUrl.
      const rawUrl = typeof j.utilityUrl === "string" && /^https?:\/\//i.test(j.utilityUrl.trim())
        ? j.utilityUrl.trim().slice(0, 200)
        : "";
      return {
        description: String(j.description ?? "").slice(0, 2000),
        sector: String(j.sector ?? "meme").slice(0, 40),
        utilityUrl: rawUrl,
        socials: cleanSocials(j.socials),
        pitch: String(j.pitch ?? "").slice(0, 2000),
        logo: sanitizeLogo(j.logo),
      };
    }
  } catch {
    /* ignore */
  }
  return { description: "", sector: "meme", utilityUrl: "", socials: {}, pitch: "", logo: "" };
}

// ---- SSRF guard: utilityUrl is fully attacker-controlled (on-chain metadata) ----
// Block loopback/private/link-local/reserved ranges so a token's link can't turn
// the server into an internal port scanner or hit cloud metadata (169.254.169.254).
function isBlockedIp(ip: string): boolean {
  let s = ip.toLowerCase();
  // Normalize IPv4-mapped IPv6 (::ffff:1.2.3.4) to plain IPv4 so EVERY private range is
  // covered by the single IPv4 path below - avoids gaps like a missing ::ffff:172.16.
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) s = mapped[1];
  if (net.isIPv4(s)) {
    const [a, b] = s.split(".").map(Number);
    if (a === 127 || a === 10 || a === 0) return true; // loopback, 10/8, 0.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    return false;
  }
  return (
    s === "::1" || s === "::" || s.startsWith("fe80") ||
    s.startsWith("fc") || s.startsWith("fd") // fc00::/7 ULA
  );
}

async function hostIsSafe(host: string): Promise<boolean> {
  if (host.toLowerCase() === "localhost") return false;
  if (net.isIP(host)) return !isBlockedIp(host);
  try {
    const recs = await dns.lookup(host, { all: true });
    return recs.length > 0 && recs.every((r) => !isBlockedIp(r.address));
  } catch {
    return false;
  }
}

// GET a URL and return status + Location. Uses global fetch (undici) - the raw http/https
// socket path with a custom `lookup` silently fails on Vercel's serverless runtime, which
// turned EVERY probe into "none". Redirects are returned (redirect: "manual"), not followed,
// so the caller re-runs hostIsSafe on each hop - the SSRF boundary against a public link that
// 3xx-bounces us toward an internal host. hostIsSafe (resolve + reject private) is checked
// before each hop by the caller; a browser-like UA keeps WAFs from 403-ing a live site.
// SSRF boundary is `hostIsSafe` (above): before every hop the caller resolves the host and
// rejects any private/loopback/link-local/metadata IP. A connect-time IP PIN (custom undici
// Agent / raw-socket lookup) would also close the DNS-rebinding TOCTOU, but BOTH forms silently
// fail on Vercel's fetch runtime (measured: every probe collapses to "none"), so we stay on the
// plain fetch that works there and accept the residual - a BLIND rebinding oracle that only ever
// leaks a live/down/none tri-state (no body, no data exfil; IMDSv2 blocks metadata via GET).
function fetchStatus(target: string, timeoutMs: number): Promise<{ status: number; location: string | null }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(target, {
    method: "GET",
    redirect: "manual",
    signal: ctrl.signal,
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
    },
  })
    .then((res) => ({ status: res.status, location: res.headers.get("location") }))
    .finally(() => clearTimeout(t));
}

/**
 * WHAT THIS PROBE IS ALLOWED TO CONCLUDE ABOUT SOMEBODY ELSE'S PRODUCT.
 *
 * `"down"` is rendered as a red "Utility offline" chip, with a matching aria-label, on a
 * third party's project - a public negative claim about a business that is not ours. This
 * function used to answer a BOOLEAN, and `false` was the answer to all of:
 *
 *     a genuinely closed port · a connect timeout · a DNS failure · a TLS error ·
 *     a refused connection · a host our own SSRF guard declined to probe
 *
 * Only the first of those is a fact about THEM. The rest are facts about OUR egress, and the
 * chip published them as a verdict on their product. That is the same disease as the KYC
 * "anonymous" claim: a sentence about somebody else, emitted from a read we could not make.
 *
 * So the rule is: a negative needs an answer THEY sent, and only the answers that mean
 * nothing is being served:
 *
 *     live   2xx / 3xx     it answered, and it is serving
 *     down   404 · 410     it answered: there is nothing at this URL
 *     down   5xx           it answered: their own server is failing
 *     none   401 · 403 · 405 · 429 · anything else they sent - the host is UP and refused
 *            OUR request. A bot wall in front of a perfectly live site is the common case,
 *            and "we were turned away" is not "the product is down".
 *     none   no answer at all - timeout, DNS, TLS, refused connection, redirect budget
 *            exhausted, or our own guard declining to look. Nothing was learned.
 *
 * `"none"` is the state `TokenSummary.utilityLive` ALREADY carried for "we have not looked"
 * (the value every summary is born with, before `withUtilityLive` runs). Both mean the same
 * thing to a reader - we cannot tell you - so both render as one uncommitted chip and
 * neither renders as a verdict.
 */
export type UtilityState = "live" | "down" | "none";

/** What a status line the host DID send is allowed to conclude. Split out from the probe so
 *  the table above can be asserted directly, status by status, without a socket. */
export function utilityStateForStatus(status: number): UtilityState {
  if (status >= 200 && status < 400) return "live";
  if (status === 404 || status === 410) return "down"; // nothing is served here
  if (status >= 500 && status < 600) return "down"; // their server is failing
  return "none"; // up, and refusing us - a fact about our request, not their product
}

// Is the utility's product actually reachable? Cached 5 min so the feed stays fast.
const liveCache = new Map<string, { state: UtilityState; at: number }>();
async function checkUtilityLive(url: string, force = false): Promise<UtilityState> {
  if (!url || !/^https?:\/\//i.test(url)) return "none";
  const hit = liveCache.get(url);
  if (!force && hit && Date.now() - hit.at < 300_000) return hit.state;
  // Nothing learned yet, and every `break` below that is NOT a status line leaves it here.
  let state: UtilityState = "none";
  try {
    // Follow up to 3 redirects MANUALLY, re-validating each hop's host so a public
    // URL can't 3xx-bounce us into an internal endpoint. The DNS pin (above) is the
    // real security boundary; hostIsSafe here is a cheap early-out.
    let target = url;
    for (let i = 0; i < 4; i++) {
      const u = new URL(target);
      if (u.protocol !== "http:" && u.protocol !== "https:") break;
      if (u.port && !["", "80", "443"].includes(u.port)) break; // standard ports only
      if (!(await hostIsSafe(u.hostname))) break; // WE declined to look - see UtilityState
      const { status, location } = await fetchStatus(target, 4000);
      if (status >= 300 && status < 400 && location) {
        target = new URL(location, target).toString();
        continue;
      }
      state = utilityStateForStatus(status);
      break;
    }
  } catch {
    // A transport error is our socket, not their product. `state` stays "none".
  }
  liveCache.set(url, { state, at: Date.now() });
  capMap(liveCache); // keyed by attacker-controlled utilityUrl → bound it like the others
  return state;
}

/**
 * Fresh reachability check (bypasses cache) - the launch GATE's question, which is
 * "did we CONFIRM this link is up", so only "live" passes.
 *
 * Deliberately still a boolean: a gate that let "we could not tell" through would let a
 * utility launch ship on an unverified link. The conflation that is wrong for the chip is
 * the right answer for the gate, which is why the two now have different functions instead
 * of one boolean doing both jobs.
 */
export function probeUtility(url: string): Promise<boolean> {
  return checkUtilityLive(url, true).then((s) => s === "live");
}

/** The same fresh probe, reporting what it actually learned. For any surface that PRINTS
 *  the result - see UtilityState for why a printed "offline" needs more than a false. */
export function probeUtilityState(url: string): Promise<UtilityState> {
  return checkUtilityLive(url, true);
}

// Returns human quote-per-token. The token is always 18-dec; adjust for the quote's
// decimals so a 6-dec quote (USDC/USDT) doesn't read 10^12x off. Uses float math so
// tiny raw prices (a 6-dp quote vs an 18-dp token ≈ 1e-21 raw) don't truncate to 0.
function priceFromSqrt(sqrtP: bigint, tokenIsToken0: boolean, baseDecimals = 18): number {
  if (sqrtP === 0n) return 0;
  const sp = Number(sqrtP) / 2 ** 96; // sqrt(price)
  const pRaw = sp * sp; // token1/token0 in raw units
  if (!isFinite(pRaw) || pRaw === 0) return 0;
  const rawQuotePerToken = tokenIsToken0 ? pRaw : 1 / pRaw;
  return rawQuotePerToken * 10 ** (18 - baseDecimals); // token is 18-dp
}

// A pool's token0 is immutable, but this ran on every scan of every V3 token - one wasted
// eth_call per token per refresh, forever. Cached permanently (bounded by pool count).
const token0Cache = new Map<string, Address>();
function rememberToken0(key: string, t0: Address) {
  if (token0Cache.size > 2000) token0Cache.clear(); // coarse bound; refills lazily
  token0Cache.set(key, t0);
}
async function poolToken0(c: ChainClients, pool: Address): Promise<Address> {
  const key = p0key(c, pool);
  let t0 = token0Cache.get(key);
  if (!t0) {
    t0 = (await c.publicClient.readContract({ address: pool, abi: poolAbi, functionName: "token0" })) as Address;
    rememberToken0(key, t0);
  }
  return t0;
}
async function poolTokenIsToken0(c: ChainClients, pool: Address, token: string): Promise<boolean> {
  return getAddress(await poolToken0(c, pool)) === getAddress(token);
}

type LaunchedLog = {
  args: {
    token: Address;
    creator: Address;
    mode: number;
    pool: Address;
    name: string;
    symbol: string;
    metadataURI: string;
    totalSupply: bigint;
    timestamp: bigint;
  };
};


// Every event scan asked the RPC for the head block separately - two per token per spark
// refresh, so most of a feed's log budget went on eth_blockNumber. Cached briefly: a
// toBlock a second or two behind head is far inside the 6s staleness the feed already
// serves. Keyed by chain, so it is bounded by the number of configured chains.
const headCache = new Map<string, { at: number; n: bigint }>();
const HEAD_TTL = 2000;
const freshHead = new Set<string>(); // chains whose next head read must come from the node, not from memory
async function headBlock(c: ChainClients): Promise<bigint> {
  const hit = headCache.get(c.cfg.key);
  if (hit && Date.now() - hit.at < HEAD_TTL && !freshHead.has(c.cfg.key)) return hit.n;
  const n = await c.publicClient.getBlockNumber(freshHead.delete(c.cfg.key) ? { cacheTime: 0 } : undefined);
  headCache.set(c.cfg.key, { at: Date.now(), n });
  return n;
}

const BLOCKSCOUT_LOG_CAP = 1000;
// Public RPCs cap eth_getLogs at ~10k blocks; scan [fromBlock, latest] in windows.
// `address` accepts an ARRAY so one sweep can cover every pool in the feed at once.
/** Sweeps that came back with at least one window unanswered (refused, rate-limited, timed out): what they hold is
 *  not the whole range, and an EMPTY one is not "no events". */
const incompleteSweeps = new WeakSet<object>();
async function getEventsChunked(
  c: ChainClients,
  params: { address: Address | Address[]; abi: any; eventName: string; args?: Record<string, unknown>; fromBlock?: bigint },
): Promise<any[]> {
  const client = c.logClient; // Blockscout eth-rpc (full history) when configured, else the RPC
  if (Array.isArray(params.address) && params.address.length === 0) return [];
  const latest = await headBlock(c);
  const from0 = params.fromBlock ?? c.fromBlock;

  // Blockscout serves keyless full-history getLogs in one call. Circuit-breaker: after a
  // failure, skip it for 60s and use the public RPC.
  const bsOk = c.blockscout && (!c.blockscoutDownUntil || Date.now() > c.blockscoutDownUntil);
  if (bsOk) {
    try {
      const page = async (from: bigint) => (await client.getContractEvents({
        address: params.address,
        abi: params.abi,
        eventName: params.eventName as any,
        args: params.args as any,
        fromBlock: from,
        toBlock: latest,
      })) as any[];
      let logs = await page(from0);
      // Blockscout answers at most 1,000 logs per call (the OLDEST 1,000 in the range, in block order: measured on
      // Ink's explorer 2026-12-18), so a token past 1,000 trades lost everything newer. A BOUNDED read (one token's
      // tape) follows the cap: the next call starts at the last block seen, which may itself have been cut, and the
      // overlap is dropped by tx + log index. Stops at a short page, at 40 pages, or at 20 s (what is read is kept).
      if (params.fromBlock !== undefined && logs.length >= BLOCKSCOUT_LOG_CAP) {
        const idOf = (l: any) => `${l.transactionHash}:${l.logIndex}`;
        const seen = new Set(logs.map(idOf));
        const t0 = Date.now();
        let last = logs;
        for (let pages = 1; last.length >= BLOCKSCOUT_LOG_CAP && pages < 40 && Date.now() - t0 < 20_000; pages++) {
          const tail = last[last.length - 1].blockNumber as bigint;
          const from = tail > (last[0].blockNumber as bigint) ? tail : tail + 1n; // one block alone filled the page: move past it
          if (from > latest) break;
          last = await page(from);
          let added = 0;
          for (const l of last) { const k = idOf(l); if (!seen.has(k)) { seen.add(k); logs.push(l); added++; } }
          if (added === 0 && last.length < BLOCKSCOUT_LOG_CAP) break;
        }
      }
      c.blockscoutDownUntil = undefined;
      return logs;
    } catch {
      c.blockscoutDownUntil = Date.now() + 60_000;
    }
  }

  // Public-RPC fallback, in windows (the log RPC caps getLogs per call). A BOUNDED sweep
  // (fromBlock = deploy block) walks FORWARD from there and stops after a fully-empty batch past
  // the tail - a curve token's trades cluster near launch, so this stays a handful of windows even
  // when the deploy block is 100k+ behind a fast head. The unbounded feed sweep walks backward
  // from head, capped + time-boxed.
  // (the explorer did not answer: the windows go to the chain's log RPC. The read RPC was used here before, and on Ink
  // it refuses any window over 1,000 blocks while `logStep` is 9,000, so every window failed and the tape read empty)
  const fallbackClient = c.blockscout ? c.logFallbackClient : client;
  const step = c.logStep;
  const LOG_WINDOW_CAP = 800;
  const LOG_BUDGET_MS = 7000;
  const startedAt = Date.now();
  // In-flight windows. The batch SHAPE below stays 8 wide (it is also the "empty batch = past the
  // last event" rule); a rate-limited log RPC (Arc) only lowers how many of them run at once.
  const CONC = logSweepConcurrency(c.cfg, 8);
  // A chain with a configured logConcurrency has a rate-limited log RPC: every sweep in the
  // process shares that many slots, so concurrent tapes queue rather than get refused together.
  const gate = logGate(c.cfg);
  // A rate-limited window gets two more tries (after a backoff) than a refused/erroring one.
  // A window that never answered is recorded: an all-refused batch is NOT "past the last event"
  // (that early stop dropped every trade after the first refused batch: an Arc tape read 1 trade
  // of 16 while its rate-limited RPC refused windows, measured 2026-10-17).
  let refused = 0;
  const fetchWindow = async ([lo, hiB]: [bigint, bigint]): Promise<any[]> => {
    for (let attempt = 0, tries = 2; attempt < tries; attempt++) {
      try {
        return (await gate(() => fallbackClient.getContractEvents({
          address: params.address,
          abi: params.abi,
          eventName: params.eventName as any,
          args: params.args as any,
          fromBlock: lo,
          toBlock: hiB,
        }))) as any[];
      } catch (e) {
        // A refused-for-rate window retried at once is refused again; give the bucket a moment.
        const limited = isRateLimitError(e);
        if (limited) tries = 4;
        if (attempt >= tries - 1) {
          refused++;
          return [];
        }
        if (limited) await new Promise((r) => setTimeout(r, rateLimitBackoffMs(attempt)));
      }
    }
    return [];
  };

  if (params.fromBlock !== undefined) {
    const BATCH = 8;
    const out: any[] = [];
    let cursor = from0;
    let seen = false;
    let windows = 0;
    while (cursor <= latest && windows < LOG_WINDOW_CAP && Date.now() - startedAt < LOG_BUDGET_MS) {
      const batch: Array<[bigint, bigint]> = [];
      for (let i = 0; i < BATCH && cursor <= latest; i++) {
        const hiB = cursor + step > latest ? latest : cursor + step;
        batch.push([cursor, hiB]);
        cursor = hiB + 1n;
      }
      windows += batch.length;
      const refusedBefore = refused;
      const logs = (await mapLimited(batch, CONC, fetchWindow)).flat();
      out.push(...logs);
      if (logs.length > 0) seen = true;
      else if (seen && refused === refusedBefore) break; // an empty batch that fully answered, after events -> past the last one
    }

    // THE EARLY BREAK ABOVE STOPS SHORT OF THE HEAD, and for an aging token that silently
    // freezes the tape. Trades cluster at launch, then the token goes quiet, then someone
    // trades again TODAY: the sweep walks the launch cluster, hits the quiet stretch, breaks,
    // and never reaches the new trade - so the chart and the trade table stop updating while
    // both the RPC and the cache look perfectly healthy. Always sweep the most recent windows
    // as well and union. Bounded to one batch, so it costs the same handful of calls forever.
    if (cursor <= latest) {
      const recentSpan = step * BigInt(BATCH);
      const lo = latest > recentSpan && latest - recentSpan > cursor ? latest - recentSpan : cursor;
      const tail: Array<[bigint, bigint]> = [];
      for (let b = lo; b <= latest; ) {
        const hiB = b + step > latest ? latest : b + step;
        tail.push([b, hiB]);
        b = hiB + 1n;
      }
      if (tail.length) out.push(...(await mapLimited(tail, CONC, fetchWindow)).flat());
    }
    if (refused > 0) incompleteSweeps.add(out);
    return out;
  }

  const ranges: Array<[bigint, bigint]> = [];
  let hi = latest;
  while (hi >= from0 && ranges.length < LOG_WINDOW_CAP) {
    const lo = hi - step < from0 ? from0 : hi - step;
    ranges.push([lo, hi]);
    if (lo === from0) break;
    hi = lo - 1n;
  }
  const chunks = await mapLimited(ranges, logSweepConcurrency(c.cfg, 12), async (r) => {
    if (Date.now() - startedAt > LOG_BUDGET_MS) return [] as any[];
    return fetchWindow(r);
  });
  return chunks.flat();
}

// Earliest block at which `addr` has code, via getCode binary search. Bounds a per-token or
// per-pool log sweep to its own lifetime so the whole tape is covered cheaply. Falls back to the
// pad deploy block on a non-archival node (getCode already returns code at that block).
const deployBlockCache = new Map<string, bigint>();

// Block timestamps and tx senders never change, but every trade rescan re-fetched them for the
// token's WHOLE history - one getBlock per swap block and one getTransaction per sell, every few
// seconds per open tape. That was most of a pool tape's RPC traffic, and parsing those responses
// is Active CPU on Vercel. Cached for the instance's life (coarse bound, refills lazily).
const IMMUTABLE_MAX = 20_000;
const blockTsCache = new Map<string, number>();
const txFromCache = new Map<string, string>();
async function blockTime(c: ChainClients, bn: bigint): Promise<number> {
  const k = `${c.cfg.key}:${bn}`;
  const hit = blockTsCache.get(k);
  if (hit !== undefined) return hit;
  const ts = Number((await c.publicClient.getBlock({ blockNumber: bn })).timestamp);
  if (blockTsCache.size > IMMUTABLE_MAX) blockTsCache.clear();
  blockTsCache.set(k, ts);
  return ts;
}
// A transaction's signer and its token-transfer logs, from its receipt (immutable once mined, so kept).
const padTxFactsCache = new Map<string, { from: string; logs: { address: string; topics: readonly string[]; logIndex: number }[] }>();
async function padTxFacts(c: ChainClients, hash: string) {
  const k = `${c.cfg.key}:${hash.toLowerCase()}`;
  const hit = padTxFactsCache.get(k);
  if (hit) return hit;
  const r = await c.publicClient.getTransactionReceipt({ hash: hash as `0x${string}` });
  const facts = { from: getAddress(r.from), logs: r.logs.filter((l) => l.topics.length >= 3).map((l) => ({ address: l.address, topics: l.topics as readonly string[], logIndex: Number(l.logIndex) })) };
  if (padTxFactsCache.size > 2_000) padTxFactsCache.clear();
  padTxFactsCache.set(k, facts);
  return facts;
}
async function txSender(c: ChainClients, hash: string): Promise<string> {
  const k = `${c.cfg.key}:${hash.toLowerCase()}`;
  const hit = txFromCache.get(k);
  if (hit !== undefined) return hit;
  const from = getAddress((await c.publicClient.getTransaction({ hash: hash as `0x${string}` })).from);
  if (txFromCache.size > IMMUTABLE_MAX) txFromCache.clear();
  txFromCache.set(k, from);
  return from;
}
async function deployBlock(c: ChainClients, addr: Address): Promise<bigint> {
  const ck = `${c.cfg.key}:${addr.toLowerCase()}`;
  const hit = deployBlockCache.get(ck);
  if (hit !== undefined) return hit;
  const base = c.fromBlock;
  let has0 = true;
  try {
    const code = await c.publicClient.getCode({ address: addr, blockNumber: base });
    has0 = !!code && code !== "0x";
  } catch {
    has0 = true; // node refused a historical read -> do not trust the search, use the base
  }
  if (has0) {
    deployBlockCache.set(ck, base);
    return base;
  }
  // A probe that THROWS is not "no code yet". Reading it that way (a throttled getCode on Arc's
  // public RPC) pushed `lo` past the real deploy block, the result was cached for the process's
  // life, and every tape sweep then started AFTER the launch trades. Unresolvable = the base.
  const found = await searchDeployBlock(base, await headBlock(c), async (bn) => {
    const code = await c.publicClient.getCode({ address: addr, blockNumber: bn });
    return !!code && code !== "0x";
  });
  if (found === null) return base; // not cached: the next sweep searches again
  deployBlockCache.set(ck, found);
  return found;
}

// Minimal reads off the launch token itself - name/symbol/metadataURI are stored
// on-chain, so token discovery never depends on archive-gated event logs.
const tokenReadAbi = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "metadataURI", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "creator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  // The live anti-snipe state, straight from the token. Preferred over deriving it from a
  // launch timestamp: getLaunch does not expose one, and this also covers the SALES axis
  // (the elevated tax also holds until a volume threshold is bought).
  {
    type: "function", name: "antiSnipe", stateMutability: "view", inputs: [],
    outputs: [
      { type: "uint16" }, // currentTax
      { type: "uint16" }, // baseTax
      { type: "uint16" }, // launchTax
      { type: "uint256" }, // timeLeft (secs)
      { type: "uint256" }, // volumeLeft
    ],
  },
] as const;

// Canonical Multicall3 (same address on virtually every chain, incl. Sepolia/Base).

// Enumerate launched tokens from the on-chain `allTokens` array via eth_call, not Launched
// events (public RPCs refuse historical getLogs once the deploy block trails the head).
// PRIMARY: one atomic multicall of allTokens(0..N) - indices past the end revert, so collect
// the leading successes. FALLBACK: sequential, for chains without Multicall3.
const PAGE = 256; // allTokens indices per multicall
const MAX_TOKENS = 5000; // hard ceiling so a corrupt response can't loop forever

/** Every launched token on this chain, from the current pad AND any prior pads a redeploy
 *  replaced - so a redeploy never erases old launches from the feed. Deduped, current pad first. */
const directV2Tokens = new Set<string>();
const directV2Key = (c: ChainClients, token: Address) => `${c.cfg.key}:${token.toLowerCase()}`;
const isDirectV2Token = (c: ChainClients, token: Address) => directV2Tokens.has(directV2Key(c, token));

async function getAllTokenAddresses(c: ChainClients): Promise<Address[]> {
  const seen = new Set<string>();
  const out: Address[] = [];
  // (the oldest pad first: what a replaced pad launched is older than all of the current one's, and the feed is turned
  // round to show the newest first)
  const v3Pads = [...[...c.addr.legacyLaunchpads].reverse(), c.addr.launchpad].filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a));
  const named = await Promise.all(v3Pads.map((pad) => enumeratePad(c, pad)));
  for (const [i, pad] of v3Pads.entries()) {
    for (const t of named[i]) {
      const k = t.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(t);
        ownerPadCache.set(`${c.cfg.key}:${k}`, pad); // the pad that lists it launched it
      }
    }
  }
  // A V2-only chain has no v3 launchpad address at all. Enumerate the V2Launcher directly
  // and remember the venue so the summary/trade readers use pair reserves and the v2 Swap
  // event instead of calling v3-only slot0() on the pair.
  if (c.addr.v2Launcher) {
    for (const t of await enumeratePad(c, c.addr.v2Launcher)) {
      directV2Tokens.add(directV2Key(c, t));
      const k = t.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(t);
      }
    }
  }
  return out;
}

async function enumeratePad(c: ChainClients, pad: Address): Promise<Address[]> {
  // Primary: atomic multicalls (a per-index sequential loop gets throttled on flaky public
  // RPCs, and a mid-loop error silently truncates - it looks identical to "past the end").
  // PAGED: a single 256-wide call silently dropped every token past the 256th once a
  // launchpad grew beyond one page.
  for (let tries = 0; tries < 2; tries++) try {
    const out: Address[] = [];
    for (let page = 0; out.length < MAX_TOKENS; page++) {
      const contracts = Array.from({ length: PAGE }, (_, i) => ({
        address: pad,
        abi: launchpadAbi as any,
        functionName: "allTokens",
        args: [BigInt(page * PAGE + i)],
      }));
      // batchSize:0 disables viem's calldata-size chunking. Without it viem split this
      // page into ~10 separate eth_calls, which both cost 10 round trips AND broke the
      // atomicity this path depends on: with allowFailure a transport error on chunk 3
      // comes back as "failure", indistinguishable from the end-of-array revert, so the
      // list silently TRUNCATED - exactly the bug the multicall was chosen to avoid.
      const results = await c.publicClient.multicall({ contracts, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0 });
      let ended = false;
      for (const r of results) {
        if (r.status !== "success" || !r.result) {
          // The chain's own "no such index" is the end of the list. A page that did not come back is not: taken for the end,
          // it cut the list short after the last page that did, and that short list was then kept and shared.
          if (r.status !== "success" && !chainRefused(r.error)) throw r.error;
          ended = true;
          break;
        }
        out.push(getAddress(r.result as Address));
      }
      if (ended) break; // this page hit the end; no further page can hold anything
    }
    if (out.length > 0) return out; // got the list; if 0, Multicall3 may be absent → fall through
    break;
  } catch {
    /* a page did not come back: once more, then one by one (or Multicall3 is not on this chain: a fresh local anvil) */
  }
  // Fallback: sequential (reliable on local nodes; also covers a genuinely-empty launchpad).
  // A revert means "past the end"; a TRANSPORT failure does not, and treating the two the
  // same rendered a throttled chain as "no tokens yet". Index 0 is retried once for that
  // reason - an empty list is a real answer only if index 0 genuinely reverted.
  const out: Address[] = [];
  for (let i = 0; i < MAX_TOKENS; i++) {
    try {
      const a = (await c.publicClient.readContract({
        address: pad,
        abi: launchpadAbi,
        functionName: "allTokens",
        args: [BigInt(i)],
      })) as Address;
      out.push(getAddress(a));
    } catch (e: any) {
      const reverted = /revert|out of bounds|0x$/i.test(String(e?.shortMessage ?? e?.message ?? ""));
      if (!reverted) throw e; // let the caller retry rather than report "empty", or a list that stops half way
      break;
    }
  }
  return out;
}

type LaunchState = {
  mode: number;
  graduated: boolean;
  /** True when this launch's venue is a Uniswap-v2 / PancakeSwap PAIR rather than a v3 pool,
   *  so `pool` is a pair address and nothing may call v3 methods on it. Absent (undefined) on
   *  a pad deployed before the v2 venue existed - see lib/padShape.ts. */
  gradV2?: boolean;
  pool: Address;
  quote: Address;
  virtualBase: bigint;
  virtualToken: bigint;
  realBase: bigint;
  category: number;
  lpMode: number;
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  unlockTime: bigint;
  vault: Address;
  /** Direct V2 launches seed the selected quote, whose decimals need not equal the chain base. */
  realBaseDecimals?: number;
  createdAt?: bigint;
};
type Snipe = readonly [number, number, number, bigint, bigint];
type Meta = ReturnType<typeof parseMeta>;

/** Everything summarize() needs off-chain, however it was fetched. */
interface Parts {
  st: LaunchState;
  name: string;
  symbol: string;
  creator: Address;
  meta: Meta;
  snipe: Snipe | null;
  /**
   * `snipe` is null for TWO reasons and they are not the same fact, which is what made the
   * old fallback undetectable: a token minted before `antiSnipe()` existed has no elevated
   * window at all (the base rate IS the live rate, and saying so is correct), while a token
   * whose read was dropped may be charging anything up to `MAX_LAUNCH_TAX`.
   *
   * Only POSITIVE evidence that the chain executed the call and refused it counts as
   * "absent": a revert or an empty answer on the per-token path, a failed sub-call inside a
   * multicall REQUEST THAT SUCCEEDED on the batch path. Everything else - a dropped request,
   * a timeout, a 429, a whole multicall chunk that never landed - is unread. The classifier
   * fails to `unread`, because that is the direction where a wrong guess costs nothing.
   */
  snipeUnread: boolean;
  /** Per-token path only: the quote-side anti-snipe facts it awaited (see `quoteSideSnipe`). */
  quoteSnipe?: { pad: Address; startedAt: number | null; exempt: { count: number | null; known: Address[] } | null };
  devBal: bigint;
  sqrtPriceX96: bigint | null; // null when the token is priced off the curve
  isT0: boolean;
  /** A graduated v2 launch is priced off its PAIR's reserves - a pair has no `slot0` and
   *  asking one for it reverts, which used to take the whole token summary down with it.
   *  [quote reserve, token reserve], both raw. Null on every other venue. */
  v2Reserves: readonly [bigint, bigint] | null;
  qUsd: number;
  /** False when `qUsd` is the fixed $3000 fallback or a cache older than 5 minutes rather
   *  than a live quote - see `ethUsdInfo` in ./prices, which exists because a payment may
   *  not be denominated off a constant. A DISPLAYED market cap has the same problem in a
   *  quieter way: nothing on a card says whether $4.1M was measured or assumed. */
  qUsdLive: boolean;
  kyc: boolean;
  /** True when the KYC attestation registry itself did not read. `kyc` is then false, which
   *  is the safe direction for a badge and the WRONG direction for a sentence: the panel
   *  prints "anonymous - no recourse if they disappear" about a creator who may be verified. */
  kycUnread: boolean;
  /** The curve this launch opened on (`curveOf`), or the default where the pad has no custom
   *  curves. Only consulted for an un-graduated CURVE launch. */
  curve: CurveParams;
}

// Pure assembly, shared by the batched and the per-token fetch paths so the two can
// never drift. Everything here is arithmetic - no I/O.
/** THE TOKEN PAGE'S SEED IS COMPLETE OR IT SAYS SO. The batched path builds a quote-side launch without the three
 *  things it cannot await: the launch time, the pad address and the whitelist. This awaits them for ONE token, so
 *  the page's first answer already has the live rate, the schedule and the whitelist count. A batched hit is always
 *  the chain's current pad (the batch asks no other), which is the pad that charges the tax. */
async function finishQuoteSnipe(c: ChainClients, token: Address, t: TokenSummary): Promise<TokenSummary> {
  const q = t.antiSnipeQuote;
  if (!t.antiSnipePending && !(q && (!q.pad || q.exemptCount === null))) return t;
  const pad = ((q?.pad || ownerPadCache.get(`${c.cfg.key}:${token.toLowerCase()}`) || c.addr.launchpad) as Address);
  const [startedAt, exempt] = await Promise.all([q?.startedAt ? q.startedAt : learnStart(c, token), exemptState(c, pad, token).catch(() => null)]);
  if (!startedAt) return t; // still unread, and still says so
  const now = Math.floor(Date.now() / 1000), dur = t.launchTaxDurationSec;
  const { antiSnipePending: _pending, ...rest } = t;
  return {
    ...rest,
    currentTaxBps: curveTaxAt(t.launchTaxBps, t.taxBps, dur, now - startedAt),
    launchTaxLeftSec: Math.max(0, startedAt + dur - now),
    antiSnipeQuote: {
      pad: getAddress(pad), startBps: t.launchTaxBps, baseBps: t.taxBps, durationSec: dur, startedAt, endsAt: startedAt + dur,
      exemptCount: exempt?.count ?? null, exemptCap: EXEMPT_CAP, ...(exempt?.known.length ? { exemptKnown: exempt.known } : {}),
    },
    // `pending` was the only reason antiSnipe was listed as unread: a candidate has its antiSnipe() read by definition
    unread: t.antiSnipePending ? t.unread.filter((u) => u !== UNREAD_ANTISNIPE) : t.unread,
  };
}

/** A curve launch whose PAD recorded an elevated launch tax while the TOKEN carries none: the anti-snipe pad, which
 *  charges it in the quote coin. On every older pad the token carries the same launch tax the pad recorded. */
function quoteSideSnipe(st: LaunchState, snipe: Snipe | null): boolean {
  return isQuoteSideLaunch(st, snipe); // lib/padAntiSnipeMath.ts, pinned on live data by scripts/antisnipe-dormancy.test.mjs
}

function buildSummary(c: ChainClients, token: Address, p: Parts): TokenSummary {
  const { st, meta } = p;
  const mode: Mode = st.mode === 2 ? "V2PAIR" : st.mode === 0 ? "V3LP" : "CURVE";
  const devHoldsBps = Number((p.devBal * 10000n) / TOTAL_SUPPLY);
  const q = quoteInfo(c, st.quote);
  const snipe = p.snipe;
  // undefined = not a quote-side launch; null = it is one but its launch time is not known yet (the batched feed
  // path cannot await: the read is started here and the next build has it); a number = the launch time.
  const qsStart = quoteSideSnipe(st, snipe) ? (p.quoteSnipe?.startedAt ?? knownStart(c, token) ?? null) : undefined;
  if (qsStart === null) void learnStart(c, token);
  const qsNow = Math.floor(Date.now() / 1000);
  const qsDur = Number(st.launchTaxDuration);

  let priceBase = 0;
  let progressBps = 10000;
  const baseDiv = 10 ** (st.realBaseDecimals ?? c.baseDecimals);
  if (mode === "CURVE" && !st.graduated) {
    priceBase = st.virtualToken > 0n ? Number((st.virtualBase * SCALE) / st.virtualToken) / baseDiv : 0;
    // Curve progress toward graduation, in bps, against THIS launch's own target: 8 base for a
    // default curve, 4x its opening virtual base for a custom one (`curveOf`, read by the
    // callers only where the pad has custom curves). Matches the old graduationProgressBps view.
    progressBps = curveProgressBps(st.realBase, p.curve.gradTarget);
  } else if (p.v2Reserves) {
    // Constant product, so the spot price IS the reserve ratio - no sqrt encoding, no ticks.
    // Scaled the same way `priceFromSqrt` scales its answer: the token is always 18-dp and
    // the quote carries its own decimals, so the result is quote units per whole token.
    const [rQuote, rToken] = p.v2Reserves;
    priceBase = rToken > 0n ? Number((rQuote * SCALE) / rToken) / 10 ** q.decimals : 0;
  } else {
    priceBase = priceFromSqrt(p.sqrtPriceX96 ?? 0n, p.isT0, q.decimals); // price in the quote's units
  }

  return {
    address: getAddress(token),
    // name/symbol are attacker-controlled on-chain strings - cap them like every other
    // free-form field so a token can't bloat the feed payload or break layout.
    name: String(p.name).slice(0, 96),
    symbol: String(p.symbol).slice(0, 32),
    description: meta.description,
    creator: getAddress(p.creator),
    mode,
    graduated: st.graduated,
    gradV2: st.gradV2 === true,
    pool: getAddress(st.pool),
    priceBase,
    mcapBase: priceBase * 1_000_000_000,
    priceUsd: priceBase * p.qUsd,
    mcapUsd: priceBase * 1_000_000_000 * p.qUsd,
    progressBps,
    realBase: Number(st.realBase) / baseDiv,
    ...(mode === "CURVE" && !st.graduated
      ? { curveVirtualBase: Number(p.curve.virtualBase) / baseDiv, curveGradTarget: Number(p.curve.gradTarget) / baseDiv }
      : {}),
    // V2 exposes createdAt. Older v3 pads do not, so they retain the on-chain sequence
    // ordering and the UI hides the age when this is 0.
    createdAt: Number(st.createdAt ?? 0n),
    spark: [],
    category: st.category === 1 ? "utility" : "meme",
    taxBps: Number(st.baseTaxBps),
    launchTaxBps: Number(st.launchTaxBps),
    launchTaxDurationSec: Number(st.launchTaxDuration),
    // THE THREE FIELDS THAT REST ON ONE READ. When it answered, they are it. When the token
    // has no such view, the base IS the live rate and there is no window - a real fact about
    // a pre-antiSnipe token. When the read was DROPPED, none of that is known: 0 with
    // `unread` set, never the base dressed up as a measurement (see the field docs above).
    // Quote-side launch: the pad's schedule is the live rate. Launch time unknown = NOT READ (0 + `unread`), never
    // the base rate: the truth could be anywhere up to 99.9%.
    currentTaxBps: typeof qsStart === "number" ? curveTaxAt(Number(st.launchTaxBps), Number(st.baseTaxBps), qsDur, qsNow - qsStart)
      : qsStart === null ? 0 : snipe ? Number(snipe[0]) : p.snipeUnread ? 0 : Number(st.baseTaxBps),
    launchTaxLeftSec: typeof qsStart === "number" ? Math.max(0, qsStart + qsDur - qsNow) : snipe ? Number(snipe[3]) : 0,
    ...(typeof qsStart === "number" ? {
      antiSnipeQuote: {
        pad: p.quoteSnipe?.pad ?? "", startBps: Number(st.launchTaxBps), baseBps: Number(st.baseTaxBps), durationSec: qsDur,
        startedAt: qsStart, endsAt: qsStart + qsDur, exemptCount: p.quoteSnipe?.exempt?.count ?? null, exemptCap: EXEMPT_CAP,
        ...(p.quoteSnipe?.exempt?.known.length ? { exemptKnown: p.quoteSnipe.exempt.known } : {}),
      },
    } : qsStart === null ? { antiSnipePending: true as const } : {}),
    launchTaxVolumeLeft: snipe ? Number(snipe[4]) / baseDiv : 0,
    lpMode: st.lpMode === 1 ? "burn" : "lock",
    sector: meta.sector,
    utilityUrl: meta.utilityUrl,
    utilityLive: "none",
    quote: getAddress(st.quote),
    quoteSymbol: q.symbol,
    socials: meta.socials,
    pitch: meta.pitch,
    logo: meta.logo,
    lockUnlockTime: Number(st.unlockTime),
    vault: getAddress(st.vault),
    devHoldsBps,
    kyc: p.kyc,
    // Assembled in ONE place, off the flags the fetch paths set, so the batched path and the
    // per-token path cannot disagree about what they failed to read.
    unread: [
      ...(p.snipeUnread || qsStart === null ? [UNREAD_ANTISNIPE] : []),
      // Only when there IS a USD figure to mistrust: a quote asset with no reference at all
      // answers 0, the UI falls back to the base figure, and that is a real answer.
      ...(!p.qUsdLive && p.qUsd > 0 ? [UNREAD_QUOTE_USD] : []),
      ...(p.kycUnread ? [UNREAD_KYC] : []),
    ],
  };
}

// ── immutable-field caches ──
// name/symbol/creator are set once in LaunchToken's constructor (creator is `immutable`,
// metadataURI has no setter), and a pool address never changes once assigned. Re-reading
// them on every 8s refresh was ~5 of the ~8 eth_calls each token cost. Cache them and the
// steady-state refresh only reads what can actually move.
type Immutable = { at: number; name: string; symbol: string; creator: Address; meta: Meta };
const immutableCache = new Map<string, Immutable>();
const poolCache = new Map<string, { at: number; pool: Address }>();
// `curveOf(token)` is fixed at launch (the pad stores gradTarget once and has no setter), so a
// launch's curve is read once per process and never again. Only answers that came back from the
// chain are stored; a dropped read is never cached as the default.
const curveCache = new Map<string, { at: number; curve: CurveParams }>();
const tkey = (c: ChainClients, token: Address) => `${c.cfg.key}:${token.toLowerCase()}`;
const p0key = (c: ChainClients, pool: Address) => `${c.cfg.key}:${pool.toLowerCase()}`;

/** The `getLaunch` ABI a specific pad actually answers with. See lib/padShape.ts: a pad
 *  deployed before the v2 graduation venue returns one word FEWER, and each ABI is unusable
 *  against the other pad - the wide one runs out of bytes, the narrow one shifts every field
 *  from `pool` on. Resolved once per pad, then cached; current and legacy pads on the same
 *  chain are allowed to have different shapes. */
const padAbiAt = (c: ChainClients, pad: Address) => padAbiForClient(c.publicClient, c.cfg.chainId, pad);

/**
 * Did the CHAIN answer this failed read, or did the read never happen?
 *
 * The only "yes" is positive evidence from viem's own typed errors: the call executed and
 * reverted (`ContractFunctionRevertedError`), or it returned no data at all
 * (`ContractFunctionZeroDataError`, which is what an address with no such function gives).
 * Those are the two ways a chain says "there is no such view here". Everything else - an
 * HTTP failure, a timeout, a 429, an RPC error object, an error with no `walk` at all -
 * returns false, so an unclassifiable failure is treated as unread.
 *
 * Deliberately typed classes rather than a message match: viem's error STRINGS are not part
 * of its API and a sniff that stops matching after an upgrade fails silently, in the
 * direction that publishes a number.
 *
 * ── AND NO HARNESS CAN PROVE THAT, WHICH IS NOT A GAP IN THE HARNESSES ────────────────
 * Swapping the two `instanceof` checks for `/reverted|returned no data/.test(String(e))`
 * passes every proof in `contracts/script/`, and it should: against THIS build of viem the
 * two predicates agree on every error either one can be handed, so they are the same
 * function. `prove-reader-unread.mjs` stages all three shapes at the transport - a 429, an
 * empty return, a revert - and a test that could tell the versions apart would have to
 * assert on viem's message text, i.e. pin the exact thing this comment says is not API.
 *
 * The choice is about the NEXT viem, not this one: when a message changes, the sniff starts
 * answering "the chain refused" for nothing at all and every dropped `antiSnipe()` publishes
 * the base rate as the live one - silently, and green. So the typed classes stay, the
 * equivalence is real, and nobody should "fix" the surviving mutation by writing a test that
 * depends on a string.
 */
function chainRefused(e: unknown): boolean {
  return chainSaidNo(e); // (the same typed classes, and never a node's own "internal error": lib/server/chainAnswer.ts)
}

// token -> the pad that actually launched it. Almost always the current pad; only a token
// from a replaced deployment resolves to a legacy one. Cached because it never changes.
const ownerPadCache = new Map<string, Address>();

/** Which pad on this chain owns `token`: the current one, or a legacy pad a redeploy replaced.
 *  A token is owned by whichever pad's `getLaunch` returns a real launch for it. */
async function ownerPad(c: ChainClients, token: Address): Promise<Address> {
  if (!c.addr.legacyLaunchpads.length) return c.addr.launchpad; // no history to consult
  const key = `${c.cfg.key}:${token.toLowerCase()}`;
  const hit = ownerPadCache.get(key);
  if (hit) return hit;
  for (const pad of [c.addr.launchpad, ...c.addr.legacyLaunchpads]) {
    try {
      const st = (await c.publicClient.readContract({
        address: pad,
        abi: await padAbiAt(c, pad),
        functionName: "getLaunch",
        args: [token],
      })) as LaunchState;
      // A pad that did NOT launch this token still answers getLaunch - with a ZERO struct
      // (pool == 0). Ownership is a non-zero pool: every real launch has one (a V3LP pool at
      // launch, a curve's graduation pool pre-created at launch). mode == 0 is a valid value,
      // so it can't be the test.
      if (st?.pool && st.pool.toLowerCase() !== ZERO) {
        ownerPadCache.set(key, pad);
        return pad;
      }
    } catch {
      /* not this pad's token - try the next */
    }
  }
  return c.addr.launchpad; // let the caller's own read fail the same way it did before
}

/** Per-token fetch: 4 serial waves. The reliable fallback whenever the batch can't serve. */
async function summarize(c: ChainClients, token: Address): Promise<TokenSummary> {
  const pad = await ownerPad(c, token);
  const st = (await c.publicClient.readContract({
    address: pad,
    abi: await padAbiAt(c, pad),
    functionName: "getLaunch",
    args: [token],
  })) as LaunchState;
  const mode: Mode = st.mode === 0 ? "V3LP" : "CURVE";
  const curve = await curveFor(c, pad, token, st);

  // name/symbol/metadataURI/creator come from the token contract (all on-chain
  // getters) - so the feed needs no event logs and works on any (non-archive) RPC.
  const [name, symbol, metadataURI, creator, snipe] = (await Promise.all([
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "name" }),
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "symbol" }),
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "metadataURI" }),
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "creator" }),
    // The ONE read on this path with a `.catch`; the other four throw and take the token with
    // them, which is why this is the one that could fail invisibly. A pre-antiSnipe token
    // really does report no active window - but only the chain refusing the call proves that,
    // so the failure is carried rather than collapsed. See `Parts.snipeUnread`.
    c.publicClient
      .readContract({ address: token, abi: tokenReadAbi, functionName: "antiSnipe" })
      .then((v) => ({ snipe: v as Snipe, unread: false }))
      .catch((e) => ({ snipe: null, unread: !chainRefused(e) })),
  ])) as unknown as [string, string, string, Address, { snipe: Snipe | null; unread: boolean }];

  // Investor-protection: the creator's CURRENT personal balance as a share of total
  // supply (on-chain fact). ~0 for a clean launch (supply is in the pool/curve); a large
  // number means the dev holds/accumulated a big bag - the actionable "bundle" signal.
  const devBal = (await c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "balanceOf", args: [creator] })) as bigint;

  // USD reference for the token's pairing asset, so every surface can show $. `live` says
  // whether that number came from the market or from the fixed fallback ./prices keeps so a
  // rate limit never breaks a page - a fine trade for a label, not for a figure nobody can
  // tell apart from a measured one.
  const q = await quoteAssetUsdInfo(c.cfg.chainId, st.quote, quoteInfo(c, st.quote).symbol);

  let sqrtPriceX96: bigint | null = null;
  let isT0 = false;
  let v2Reserves: readonly [bigint, bigint] | null = null;
  if (st.gradV2 && !isV4Hook(await v4VenueOf(c), st.pool)) {
    // A v2 PAIR, not a v3 pool. `slot0()` does not exist on one, so the read below would
    // revert and take this token off every surface the moment it graduated.
    const pool = st.pool as Address;
    const [res, t0] = await Promise.all([
      c.publicClient.readContract({ address: pool, abi: v2PairAbi, functionName: "getReserves" }) as Promise<readonly [bigint, bigint, number]>,
      poolTokenIsToken0(c, pool, token),
    ]);
    isT0 = t0;
    v2Reserves = t0 ? [res[1], res[0]] : [res[0], res[1]];
  } else if (!(mode === "CURVE" && !st.graduated) && isV4Hook(await v4VenueOf(c), st.pool)) {
    // a v4-venue launch: its pool is in the PoolManager (lib/server/padV4Venue.ts)
    const px = await v4Price(c, (await v4VenueOf(c))!, token);
    sqrtPriceX96 = px.sqrtPriceX96;
    isT0 = px.isT0;
  } else if (!(mode === "CURVE" && !st.graduated)) {
    const pool = st.pool as Address;
    const [slot0, t0] = await Promise.all([
      c.publicClient.readContract({ address: pool, abi: poolAbi, functionName: "slot0" }) as Promise<readonly unknown[]>,
      poolTokenIsToken0(c, pool, token),
    ]);
    sqrtPriceX96 = slot0[0] as bigint;
    isT0 = t0;
  }

  const meta = parseMeta(metadataURI);
  rememberImmutable(c, token, { name: String(name), symbol: String(symbol), creator, meta }, st.pool);
  // The attestation store is off-chain, so it fails on its own schedule. This path used to
  // let that throw, which took an otherwise-readable token off the feed; the batched path
  // caught it and published `kyc: false`. Same failure, two different lies. Both now say so.
  const kyc = await isVerified(creator).then(
    (v) => ({ v, unread: false }),
    () => ({ v: false, unread: true }),
  );
  // The token page's seed: await the two quote-side facts here so the first HTML already has the live rate, the
  // schedule and the whitelist. Only a launch from the anti-snipe pad pays for these reads.
  const quoteSnipe = quoteSideSnipe(st, snipe.snipe)
    ? await Promise.all([learnStart(c, token), exemptState(c, pad, token).catch(() => null)]).then(([startedAt, exempt]) => ({ pad, startedAt, exempt }))
    : undefined;
  return buildSummary(c, token, {
    st, name: String(name), symbol: String(symbol), creator, meta,
    snipe: snipe.snipe, snipeUnread: snipe.unread, quoteSnipe,
    devBal, sqrtPriceX96, isT0, v2Reserves,
    qUsd: q.usd, qUsdLive: q.live, kyc: kyc.v, kycUnread: kyc.unread,
    curve,
  });
}

/**
 * The curve a launch opened on, for the per-token path. The default 2 / 8 without a read
 * wherever `needsCurveOf` says the answer cannot differ (no custom curves on this chain's pad,
 * a legacy pad, a V3LP launch, a graduated curve). Otherwise `curveOf`, cached for good.
 *
 * A read the CHAIN refused (revert / no such function) means the configured pad does not have
 * custom curves after all, and it can then only have opened the default curve - so that is the
 * answer. A read that never landed throws, which drops the token to the caller's retry ladder:
 * a custom curve published against the default 8-base target would show the wrong progress.
 */
async function curveFor(c: ChainClients, pad: Address, token: Address, st: LaunchState): Promise<CurveParams> {
  // (Ink: the pads replaced by new contracts have adjustable curves as well)
  if (!needsCurveOf(c.cfg, c.cfg.key === "ink-mainnet" ? c.addr.launchpad : pad, st)) return DEFAULT_CURVE;
  const hit = curveCache.get(tkey(c, token));
  if (hit) return hit.curve;
  try {
    const raw = await c.publicClient.readContract({ address: pad, abi: curveOfAbi, functionName: "curveOf", args: [token] });
    const curve = resolveCurveOf(raw);
    curveCache.set(tkey(c, token), { at: Date.now(), curve });
    capMap(curveCache);
    return curve;
  } catch (e) {
    if (chainRefused(e)) return DEFAULT_CURVE;
    throw e;
  }
}

type V2LaunchState = {
  creator: Address;
  quote: Address;
  pair: Address;
  category: number;
  lpMode: number;
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  unlockTime: bigint;
  lpMinted: bigint;
  quoteSeeded: bigint;
  vault: Address;
  createdAt: bigint;
  burnBps: number;
  quoteSkimBps: number;
};

/** Direct V2Launcher token. Kept separate from the v3 pad decoder: both expose
 * `getLaunch(address)`, but their tuples intentionally have different meanings and widths. */
async function summarizeV2(c: ChainClients, token: Address): Promise<TokenSummary> {
  if (!c.addr.v2Launcher) throw new Error("v2 launcher not configured");
  const v = (await c.publicClient.readContract({
    address: c.addr.v2Launcher,
    abi: v2LauncherReadAbi,
    functionName: "getLaunch",
    args: [token],
  })) as V2LaunchState;
  if (!v.pair || v.pair.toLowerCase() === ZERO) throw new Error("not a direct v2 launch");

  const [name, symbol, metadataURI, creator, snipe, devBal, reserves, isT0, q, kyc] = await Promise.all([
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "name" }) as Promise<string>,
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "symbol" }) as Promise<string>,
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "metadataURI" }) as Promise<string>,
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "creator" }) as Promise<Address>,
    c.publicClient
      .readContract({ address: token, abi: tokenReadAbi, functionName: "antiSnipe" })
      .then((x) => ({ value: x as Snipe, unread: false }))
      .catch((e) => ({ value: null, unread: !chainRefused(e) })),
    c.publicClient.readContract({ address: token, abi: tokenReadAbi, functionName: "balanceOf", args: [v.creator] }) as Promise<bigint>,
    c.publicClient.readContract({ address: v.pair, abi: v2PairAbi, functionName: "getReserves" }) as Promise<readonly [bigint, bigint, number]>,
    poolTokenIsToken0(c, v.pair, token),
    quoteAssetUsdInfo(c.cfg.chainId, v.quote, quoteInfo(c, v.quote).symbol),
    isVerified(v.creator).then((value) => ({ value, unread: false }), () => ({ value: false, unread: true })),
  ]);

  const meta = parseMeta(metadataURI);
  rememberImmutable(c, token, { name: String(name), symbol: String(symbol), creator, meta }, v.pair);
  const qMeta = quoteInfo(c, v.quote);
  const pairReserves: readonly [bigint, bigint] = isT0 ? [reserves[1], reserves[0]] : [reserves[0], reserves[1]];
  return buildSummary(c, token, {
    st: {
      mode: 2,
      graduated: true,
      gradV2: true,
      pool: v.pair,
      quote: v.quote,
      virtualBase: 0n,
      virtualToken: 0n,
      realBase: v.quoteSeeded,
      realBaseDecimals: qMeta.decimals,
      category: Number(v.category),
      lpMode: Number(v.lpMode),
      baseTaxBps: Number(v.baseTaxBps),
      launchTaxBps: Number(v.launchTaxBps),
      launchTaxDuration: Number(v.launchTaxDuration),
      unlockTime: BigInt(v.unlockTime),
      vault: v.vault,
      createdAt: BigInt(v.createdAt),
    },
    name: String(name),
    symbol: String(symbol),
    creator,
    meta,
    snipe: snipe.value,
    snipeUnread: snipe.unread,
    devBal,
    sqrtPriceX96: null,
    isT0,
    v2Reserves: pairReserves,
    qUsd: q.usd,
    qUsdLive: q.live,
    kyc: kyc.value,
    kycUnread: kyc.unread,
    curve: DEFAULT_CURVE, // a direct v2 pair has no curve
  });
}

async function summarizeV2Retry(c: ChainClients, token: Address): Promise<TokenSummary | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await summarizeV2(c, token);
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  return null;
}

function rememberImmutable(c: ChainClients, token: Address, v: Omit<Immutable, "at">, pool: Address | undefined) {
  immutableCache.set(tkey(c, token), { at: Date.now(), ...v });
  capMap(immutableCache);
  // Only remember a REAL pool: a curve token's pool is the zero address until it is
  // assigned, and pinning that would keep us reading slot0 off address(0) forever.
  if (pool && pool !== ZERO) {
    poolCache.set(tkey(c, token), { at: Date.now(), pool });
    capMap(poolCache);
  }
}

// One eth_call per chunk. batchSize:0 stops viem re-splitting by calldata size (which
// turned a single wave into ~10 requests); the chunk width bounds returndata instead -
// metadataURI carries a logo data-URI of up to ~4KB, so keep it modest.
const MC_CHUNK = 120;
/**
 * `transport` separates the two ways a sub-call comes back `failure`, which are not the same
 * fact about the chain:
 *
 *   • the CHUNK landed and this sub-call reverted -> the node executed it and the contract
 *     said no. `Multicall3.aggregate3` with allowFailure reports that per call, so a
 *     successful request is proof every call in it ran.
 *   • the chunk never landed (no Multicall3 here, a 429, a timeout) -> nothing was executed
 *     and nothing was learned about any call in it.
 *
 * Required reads treat both the same and drop the token to the per-token path either way.
 * An OPTIONAL read cannot: `antiSnipe()` reverting means the token has no anti-snipe window,
 * and a dropped chunk means the live tax is unknown. A plan's calls also span chunks, so
 * "getLaunch succeeded, therefore everything else in this plan ran" is not sound - the flag
 * has to travel with the individual result.
 */
type McResult = { status: "success" | "failure"; result?: unknown; transport?: true };
async function mcall(c: ChainClients, contracts: any[]): Promise<McResult[]> {
  if (contracts.length === 0) return [];
  const chunks: any[][] = [];
  for (let i = 0; i < contracts.length; i += MC_CHUNK) chunks.push(contracts.slice(i, i + MC_CHUNK));
  const done = await Promise.all(
    chunks.map((ch) =>
      c.publicClient
        .multicall({ contracts: ch as any, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0 })
        // No Multicall3 on this chain, or the request died: report every sub-call as failed
        // so each affected token drops to the per-token path rather than the feed breaking.
        .catch(() => ch.map(() => ({ status: "failure", transport: true }) as McResult)),
    ),
  );
  return done.flat() as McResult[];
}

/** token0 is immutable - resolve every uncached pool's in one batched wave. */
async function prefetchToken0(c: ChainClients, pools: Address[]): Promise<void> {
  const miss = pools.filter((p) => !token0Cache.has(p0key(c, p)));
  if (miss.length === 0) return;
  const res = await mcall(c, miss.map((p) => poolCall(p, "token0")));
  const left: Address[] = [];
  miss.forEach((p, i) => {
    const r = res[i];
    if (r?.status === "success" && r.result) rememberToken0(p0key(c, p), r.result as Address);
    else left.push(p);
  });
  // No Multicall3 on this chain (or a bad chunk) - read the stragglers individually.
  await mapLimited(left, 8, (p) => poolToken0(c, p).catch(() => null));
}

interface Plan {
  token: Address;
  imm?: Immutable;
  pinned?: Address; // the pool wave A speculated on (may predate what getLaunch now reports)
  launch: number;
  snipe: number;
  name?: number;
  symbol?: number;
  meta?: number;
  creator?: number;
  bal?: number;
  token0?: number;
  slot0?: number;
  curve?: number;
}

const lpCall = (c: ChainClients, abi: unknown, fn: string, args: unknown[]) => ({ address: c.addr.launchpad, abi: abi as any, functionName: fn, args });
const tkCall = (token: Address, fn: string, args?: unknown[]) => ({ address: token, abi: tokenReadAbi as any, functionName: fn, ...(args ? { args } : {}) });
const poolCall = (pool: Address, fn: string) => ({ address: pool, abi: poolAbi as any, functionName: fn });

/**
 * Summarize the whole feed in (at most) two batched Multicall3 waves instead of four
 * serial eth_call waves per token. Per-token isolation is preserved end to end: every
 * sub-call is allowFailure, and any token whose required reads did not all land is left
 * out of `ok` so the caller can retry it on the per-token path.
 *
 * `noPool` is the other definitive answer: getLaunch itself succeeded and reported no
 * pool for a token that must be priced off one, i.e. the address is not a launch. That is
 * a real 404, not a blip, so the caller can skip the retry ladder entirely.
 */
type BatchResult = { ok: Map<string, TokenSummary>; noPool: Set<string> };
async function summarizeBatch(c: ChainClients, tokens: Address[], verified: Set<string> | null): Promise<BatchResult> {
  const out = new Map<string, TokenSummary>();
  const noPool = new Set<string>();
  if (tokens.length === 0) return { ok: out, noPool };

  // ── wave A: everything we can ask for without first knowing getLaunch's answer ──
  // Resolved BEFORE the batch is built rather than per sub-call: a multicall decodes every
  // returnData with the ABI it was handed, so the shape has to be known one round trip early.
  // It costs a round trip once per chain per process and nothing after that.
  // A token of a replaced pad is asked for there (getAllTokenAddresses and ownerPad know whose it is).
  const padOf = (t: Address): Address => ownerPadCache.get(`${c.cfg.key}:${t.toLowerCase()}`) ?? c.addr.launchpad;
  const [abis, v4] = await Promise.all([Promise.all([...new Set(tokens.map(padOf))].map(async (p) => [p, await padAbiAt(c, p)] as const)).then((x) => new Map(x)), v4VenueOf(c)]);
  const atPad = (abi: unknown, fn: string, token: Address) => ({ ...lpCall(c, abi, fn, [token]), address: padOf(token) });
  // Custom curves: one more sub-call per not-yet-cached token, IN this wave - the launch's mode
  // is not known yet, and a second wave just for this would cost a round trip on a feed whose
  // wave B is often empty. A V3LP token answers (0, 0), which is cheap and ignored.
  const customPad = needsCurveOf(c.cfg, c.addr.launchpad, { mode: 1, graduated: false });
  const callsA: any[] = [];
  const push = (ct: any) => callsA.push(ct) - 1;
  const plans: Plan[] = tokens.map((token) => {
    const imm = immutableCache.get(tkey(c, token));
    const pinned = poolCache.get(tkey(c, token))?.pool;
    const p: Plan = { token, imm, pinned, launch: push(atPad(abis.get(padOf(token)), "getLaunch", token)), snipe: push(tkCall(token, "antiSnipe")) };
    if (customPad && !curveCache.has(tkey(c, token))) p.curve = push(atPad(curveOfAbi, "curveOf", token));
    if (imm) p.bal = push(tkCall(token, "balanceOf", [imm.creator]));
    else {
      p.name = push(tkCall(token, "name"));
      p.symbol = push(tkCall(token, "symbol"));
      p.meta = push(tkCall(token, "metadataURI"));
      p.creator = push(tkCall(token, "creator"));
    }
    if (pinned) {
      // Speculative: an extra sub-call inside a wave we are already sending is nearly
      // free, and it keeps curve tokens' token0 warm for the sparkline sweep.
      if (!token0Cache.has(p0key(c, pinned))) p.token0 = push(poolCall(pinned, "token0"));
      p.slot0 = push(poolCall(pinned, "slot0"));
    }
    return p;
  });
  const rA = await mcall(c, callsA);
  const ok = (i: number | undefined) => (i === undefined ? undefined : rA[i]?.status === "success" ? rA[i].result : undefined);
  /** A sub-call that failed because its CHUNK never landed, i.e. nothing was learned. See
   *  the `McResult.transport` note: an optional read has to tell the two apart. */
  const dropped = (i: number | undefined) => i !== undefined && rA[i]?.transport === true;

  // ── wave B: the reads that needed getLaunch/creator first ──
  const callsB: any[] = [];
  const pushB = (ct: any) => callsB.push(ct) - 1;
  type Pending = { plan: Plan; st: LaunchState; creator: Address; meta: Meta; name: string; symbol: string; pool: Address | null; bal?: number; token0?: number; slot0?: number; reserves?: number };
  const pending: Pending[] = [];
  for (const plan of plans) {
    const st = ok(plan.launch) as LaunchState | undefined;
    if (!st || typeof st.mode !== "number") continue; // getLaunch failed → per-token retry
    const name = plan.imm ? plan.imm.name : (ok(plan.name) as string | undefined);
    const symbol = plan.imm ? plan.imm.symbol : (ok(plan.symbol) as string | undefined);
    const creator = plan.imm ? plan.imm.creator : (ok(plan.creator) as Address | undefined);
    const metaRaw = plan.imm ? undefined : (ok(plan.meta) as string | undefined);
    if (name === undefined || symbol === undefined || creator === undefined || (!plan.imm && metaRaw === undefined)) continue;
    const meta = plan.imm ? plan.imm.meta : parseMeta(metaRaw as string);
    rememberImmutable(c, plan.token, { name, symbol, creator, meta }, st.pool);

    const needPool = !(st.mode !== 0 && !st.graduated); // priced off the pool, not the curve
    const pool = st.pool && st.pool !== ZERO ? (st.pool as Address) : null;
    const e: Pending = { plan, st, creator, meta, name, symbol, pool };
    // Wave A only guessed right if its pin matched what getLaunch has just reported.
    const pinHit = !!plan.pinned && !!pool && plan.pinned.toLowerCase() === pool.toLowerCase();
    // Wave A can only ask for the balance when the creator was already cached; retry here
    // if it was never asked for, or if that sub-call came back a failure.
    if (plan.bal === undefined || ok(plan.bal) === undefined) e.bal = pushB(tkCall(plan.token, "balanceOf", [creator]));
    if (pool && !isV4Hook(v4, pool)) {
      if (!token0Cache.has(p0key(c, pool)) && (!pinHit || plan.token0 === undefined || ok(plan.token0) === undefined)) e.token0 = pushB(poolCall(pool, "token0"));
      // A graduated v2 launch is a PAIR: `token0()` is shared with v3, `slot0()` is not, and
      // wave A's speculative slot0 on it always fails. Ask the pair what pairs answer.
      if (needPool && st.gradV2) e.reserves = pushB({ address: pool, abi: v2PairAbi as any, functionName: "getReserves" });
      else if (needPool && (!pinHit || ok(plan.slot0) === undefined)) e.slot0 = pushB(poolCall(pool, "slot0"));
    }
    pending.push(e);
  }
  const rB = await mcall(c, callsB);
  const okB = (i: number | undefined) => (i === undefined ? undefined : rB[i]?.status === "success" ? rB[i].result : undefined);

  // ── assemble ──
  // Keyed by the quote ADDRESS (not symbol) so a tokenized-stock quote resolves its USD via GT.
  const qUsdBy = new Map<string, { usd: number; live: boolean }>();
  await Promise.all(
    [...new Set(pending.map((e) => (e.st.quote || "").toLowerCase()))].map(async (addr) => {
      const e = pending.find((x) => (x.st.quote || "").toLowerCase() === addr)!;
      qUsdBy.set(addr, await quoteAssetUsdInfo(c.cfg.chainId, e.st.quote, quoteInfo(c, e.st.quote).symbol));
    }),
  );
  // v4-venue launches (pool = the venue's hook): priced from the PoolManager, not a v3 pool's slot0
  const v4Px = new Map<string, { sqrtPriceX96: bigint; isT0: boolean }>();
  await Promise.all(pending.filter((e) => isV4Hook(v4, e.pool) && !(e.st.mode !== 0 && !e.st.graduated)).map(async (e) => {
    const px = await v4Price(c, v4!, e.plan.token).catch(() => null);
    if (px) v4Px.set(e.plan.token.toLowerCase(), px);
  }));
  for (const e of pending) {
    const { plan, st } = e;
    // Anything unexpected in the decoded structs drops this ONE token to the per-token
    // path; the rest of the feed is unaffected.
    try {
      const devBal = (e.bal !== undefined ? okB(e.bal) : ok(plan.bal)) as bigint | undefined;
      if (typeof devBal !== "bigint") continue; // dev-holdings is a shown safety signal - never guess it
      const needPool = !(st.mode !== 0 && !st.graduated);

      let isT0 = false;
      let sqrtPriceX96: bigint | null = null;
      let v2Reserves: readonly [bigint, bigint] | null = null;
      if (isV4Hook(v4, e.pool)) {
        if (needPool) {
          const px = v4Px.get(plan.token.toLowerCase());
          if (!px) continue; // the PoolManager read failed → per-token path
          sqrtPriceX96 = px.sqrtPriceX96;
          isT0 = px.isT0;
        }
      } else if (e.pool) {
        const t0 = (e.token0 !== undefined ? okB(e.token0) : ok(plan.token0)) as Address | undefined;
        if (t0) rememberToken0(p0key(c, e.pool), t0);
        const known = token0Cache.get(p0key(c, e.pool));
        if (known) isT0 = getAddress(known) === getAddress(plan.token);
        if (needPool && st.gradV2) {
          const res = okB(e.reserves) as readonly [bigint, bigint, number] | undefined;
          if (!res || !known) continue; // priced off the pair but the pair read failed → retry
          v2Reserves = isT0 ? [res[1], res[0]] : [res[0], res[1]];
        } else if (needPool) {
          const slot0 = (e.slot0 !== undefined ? okB(e.slot0) : ok(plan.slot0)) as readonly unknown[] | undefined;
          if (!slot0 || !known) continue; // priced off the pool but the pool read failed → retry
          sqrtPriceX96 = slot0[0] as bigint;
        }
      } else if (needPool) {
        noPool.add(plan.token.toLowerCase()); // getLaunch answered: this address is not a launch
        continue;
      }

      // The curve this launch opened on. Only an un-graduated curve's progress depends on it;
      // when that read did not land, the token drops to the per-token path (which reads it on
      // its own) rather than publishing progress against the default 8-base target.
      let curve: CurveParams = DEFAULT_CURVE;
      if (needsCurveOf(c.cfg, c.addr.launchpad, st)) {
        const cached = curveCache.get(tkey(c, plan.token));
        if (cached) curve = cached.curve;
        else {
          const raw = ok(plan.curve);
          if (raw === undefined) continue; // dropped or refused → per-token path decides which
          curve = resolveCurveOf(raw);
          curveCache.set(tkey(c, plan.token), { at: Date.now(), curve });
          capMap(curveCache);
        }
      }

      const snipe = (ok(plan.snipe) as Snipe | undefined) ?? null;
      const q = qUsdBy.get((st.quote || "").toLowerCase());
      out.set(
        plan.token.toLowerCase(),
        buildSummary(c, plan.token, {
          st,
          name: e.name,
          symbol: e.symbol,
          creator: e.creator,
          meta: e.meta,
          // A sub-call the chain REFUSED means a pre-antiSnipe token, which reports no
          // window; a sub-call whose chunk never landed means the live rate is unknown.
          snipe,
          snipeUnread: !snipe && dropped(plan.snipe),
          devBal,
          sqrtPriceX96,
          isT0,
          v2Reserves,
          // A quote with no entry here has no USD reference at all - a real answer (0), not
          // a failed one, and `qUsdLive` stays true so nothing is flagged for it.
          qUsd: q?.usd ?? 0,
          qUsdLive: q ? q.live : true,
          // `verified` is null when the attestation store itself did not read - which is not
          // the same as a creator who is not on it.
          kyc: verified !== null && verified.has(e.creator.toLowerCase()),
          kycUnread: verified === null,
          curve,
        }),
      );
    } catch {
      /* malformed struct - drop to the per-token path */
    }
  }
  return { ok: out, noPool };
}

/** summarize() with a few retries + small backoff - survives public-RPC rate limiting. */
async function summarizeRetry(c: ChainClients, token: Address): Promise<TokenSummary | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await summarize(c, token);
    } catch {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  return null;
}

/** Resolve a quote asset's symbol/decimals from the chain config (fallback: base). */
function quoteInfo(c: ChainClients, addr: string): { symbol: string; decimals: number } {
  const lc = (addr || "").toLowerCase();
  const hit = c.quotes.find((q) => q.address.toLowerCase() === lc);
  return hit ? { symbol: hit.symbol, decimals: hit.decimals } : { symbol: c.baseSymbol, decimals: c.baseDecimals };
}

/** Fill utilityLive for tokens that declared a utility link. The probe's own three-state
 *  answer travels through unchanged - collapsing it to live/down here is what published
 *  "Utility offline" off our own failing egress. See UtilityState. */
async function withUtilityLive(list: TokenSummary[]): Promise<TokenSummary[]> {
  await Promise.all(
    list.map(async (t) => {
      if (t.sector !== "meme" && t.utilityUrl) t.utilityLive = await checkUtilityLive(t.utilityUrl);
    }),
  );
  return list;
}

// Sparklines are 24-point trend lines - they don't need 6s freshness, but computing one
// means TWO full historical event scans per token. Cache each for 60s so a feed refresh
// reuses them instead of dominating the RPC budget.
const sparkCache = new Map<string, { at: number; data: number[] }>();

async function sparkFor(c: ChainClients, s: TokenSummary): Promise<number[]> {
  const token = s.address as Address;
  const ck = `${c.cfg.key}:${s.address.toLowerCase()}`;
  const hit = sparkCache.get(ck);
  if (hit && Date.now() - hit.at < 60000) {
    // splice the live price onto the cached trend so the tail stays current
    const d = hit.data.slice(0, -1);
    d.push(s.priceBase);
    return d;
  }
  // V2 pairs emit a different Swap shape and carry no sqrtPriceX96. The full trade reader
  // decodes them below; keep the lightweight card spark flat until that tape is available.
  if (s.gradV2) return finishSpark(ck, s, []);
  const baseDiv = 10 ** c.baseDecimals;
  const prices: number[] = [];
  try {
    const curve = await getEventsChunked(c, { address: c.addr.launchpad, abi: launchpadAbi, eventName: "CurveTrade", args: { token }, fromBlock: await deployBlock(c, token) });
    for (const l of curve as any[]) if (l.args.virtualToken > 0n) prices.push(Number((l.args.virtualBase * SCALE) / l.args.virtualToken) / baseDiv);
    // Skip the pool leg while still on the curve: the graduation pair may be pre-created (Monad
    // v2) and non-zero yet holds no swaps until graduation. A graduated token still hits it.
    if (!(s.mode === "CURVE" && !s.graduated) && s.pool && s.pool !== ZERO) {
      const isT0 = await poolTokenIsToken0(c, s.pool as Address, token);
      const qDec = quoteInfo(c, s.quote).decimals;
      const swaps = await getEventsChunked(c, { address: s.pool as Address, abi: poolAbi, eventName: "Swap", fromBlock: await deployBlock(c, s.pool as Address) });
      for (const l of swaps as any[]) prices.push(priceFromSqrt(l.args.sqrtPriceX96 as bigint, isT0, qDec));
    }
  } catch {
    /* ignore */
  }
  return finishSpark(ck, s, prices);
}

function finishSpark(ck: string, s: TokenSummary, prices: number[]): number[] {
  // Never replace a real trend line with a flat one. A log sweep that comes back short
  // (throttled RPC, tripped Blockscout breaker) is indistinguishable from "no trades yet",
  // and caching the flat result would erase the chart for a full minute.
  if (prices.length === 0) {
    const prev = sparkCache.get(ck);
    if (prev && prev.data.length > 2) {
      sparkCache.set(ck, { at: Date.now(), data: prev.data }); // re-stamp, or every scan re-sweeps
      const d = prev.data.slice(0, -1);
      d.push(s.priceBase);
      return d;
    }
  }
  const trimmed = [...prices, s.priceBase].slice(-24);
  while (trimmed.length < 2) trimmed.unshift(s.priceBase);
  sparkCache.set(ck, { at: Date.now(), data: trimmed });
  capMap(sparkCache);
  return trimmed;
}

// The per-token sparkline cost TWO full historical scans each - the single biggest RPC
// line item on a cold feed (~4N calls in 3 serial waves). Both are collapsible: CurveTrade
// is emitted by the ONE launchpad for every token (so a single unfiltered sweep, bucketed
// by the indexed `token`, replaces N filtered ones), and eth_getLogs accepts an address
// ARRAY, so every pool's Swaps arrive together too. Same logs, ~2 calls for the whole feed.
async function sparkAll(c: ChainClients, list: TokenSummary[]): Promise<void> {
  if (c.cfg.key === "ink-mainnet") {
    // Ink: every token's trades are in the pad's one history (lib/inkpad/server/padReader.ts); nothing else is swept
    for (const s of list) {
      const own = await inkTape(s.address, 60_000).catch(() => null);
      if (own) s.spark = [...own.slice(-23).map((t) => t.priceBase).filter((p) => p > 0), s.priceBase];
    }
    return;
  }
  const now = Date.now();
  const stale: TokenSummary[] = [];
  for (const s of list) {
    const hit = sparkCache.get(`${c.cfg.key}:${s.address.toLowerCase()}`);
    // 5 min: decorative sparklines cost two full-history log sweeps per refresh (CPU on decode).
    if (hit && now - hit.at < 300_000) {
      const d = hit.data.slice(0, -1); // splice the live price on so the tail stays current
      d.push(s.priceBase);
      s.spark = d;
    } else stale.push(s);
  }
  if (stale.length === 0) return;

  const padStale = stale.filter((s) => s.mode !== "V2PAIR");
  for (const s of stale.filter((x) => x.mode === "V2PAIR")) {
    s.spark = finishSpark(`${c.cfg.key}:${s.address.toLowerCase()}`, s, []);
  }
  if (padStale.length === 0) return;

  const baseDiv = 10 ** c.baseDecimals;
  const curveBy = new Map<string, number[]>();
  const swapBy = new Map<string, any[]>();
  // One stale token (a fresh launch on an otherwise-warm feed) is the one case where the
  // unfiltered sweep is pure waste - it is the same single request either way, so filter
  // it and keep the response proportional to what we actually need.
  const only = padStale.length === 1 ? { token: padStale[0].address as Address } : undefined;
  const [curve, swaps] = await Promise.all([
    // No curve token among them (every Arc launch: a 6-dp USDC base refuses Mode.CURVE) means no
    // CurveTrade can exist - skip a whole-history sweep that only burned the log RPC's budget.
    padStale.some((s) => s.mode === "CURVE")
      ? getEventsChunked(c, { address: c.addr.launchpad, abi: launchpadAbi, eventName: "CurveTrade", args: only })
      : Promise.resolve([] as any[]),
    (async () => {
      const pools = [...new Set(padStale.filter((s) => !s.gradV2 && !(s.mode === "CURVE" && !s.graduated) && s.pool && s.pool !== ZERO).map((s) => getAddress(s.pool) as Address))];
      // A rate-limited log RPC (Arc) does not spend its shared budget on a decorative backward
      // sweep that reaches ~2 days of a 5M-block history at best; the open tapes feed the spark.
      if (c.cfg.logConcurrency) return [] as any[];
      await prefetchToken0(c, pools); // decoding a Swap needs to know which side the token is
      return getEventsChunked(c, { address: pools, abi: poolAbi, eventName: "Swap" });
    })(),
  ]);
  for (const l of curve as any[]) {
    const t = String(l.args?.token ?? "").toLowerCase();
    if (!t || !(l.args.virtualToken > 0n)) continue;
    const arr = curveBy.get(t) ?? [];
    arr.push(Number((l.args.virtualBase * SCALE) / l.args.virtualToken) / baseDiv);
    curveBy.set(t, arr);
  }
  for (const l of swaps as any[]) {
    const a = String(l.address ?? "").toLowerCase();
    const arr = swapBy.get(a) ?? [];
    arr.push(l);
    swapBy.set(a, arr);
  }

  for (const s of padStale) {
    // Curve history first, then pool history - a token trades on the curve until it
    // graduates, so this is the chronological order the old per-token scan produced.
    const prices = [...(curveBy.get(s.address.toLowerCase()) ?? [])];
    const t0 = s.pool && s.pool !== ZERO ? token0Cache.get(p0key(c, s.pool as Address)) : undefined;
    // No token0 means we cannot tell which side of the pair the token is on, and guessing
    // would invert every pool price. Fall back to the curve-only trend, as the per-token
    // scan did when that read threw.
    if (t0) {
      const isT0 = getAddress(t0) === getAddress(s.address);
      const qDec = quoteInfo(c, s.quote).decimals;
      for (const l of swapBy.get(s.pool.toLowerCase()) ?? []) prices.push(priceFromSqrt(l.args.sqrtPriceX96 as bigint, isT0, qDec));
    }
    if (c.cfg.logConcurrency && prices.length === 0) {
      for (const t of tradesCache.get(`${c.cfg.key}:${s.address.toLowerCase()}`)?.data ?? []) if (t.priceBase > 0) prices.push(t.priceBase);
    }
    s.spark = finishSpark(`${c.cfg.key}:${s.address.toLowerCase()}`, s, prices);
  }
}

// Stale-while-revalidate cache: the heavy per-token scan (many eth_calls + external
// utility probes) is done at most once at a time per chain; every request is served
// INSTANTLY from the last scan while a fresh one runs in the background. Only a cold
// cache (or a very stale one) blocks. Keeps the feed snappy under an 8s poll from many
// viewers without hammering the public RPC.
const listCache = new Map<string, { at: number; data: TokenSummary[] }>();
const listInflight = new Map<string, Promise<TokenSummary[]>>();
// 15s, not 6s: every refresh is a full multicall scan of the chain (Active CPU on Vercel), and
// /api/tokens is CDN-cached for 8s on top, so a 6s window re-scanned on almost every call.
const LIST_FRESH = 15_000; // within this, serve as-is (no refresh)
const LIST_STALE = 120000; // beyond this, block for fresh data instead of serving stale

// A serverless instance starts with an EMPTY listCache, so its first viewer used to pay the
// full blocking scan. When KV is configured, the last good scan is shared there: a cold
// instance seeds from it and serves INSTANTLY, then refreshes in the background. If KV is off
// (local dev) these no-op and the cold path blocks exactly as before.
const LIST_KV_MAX = 600_000; // 10 min - older than this is too stale to seed silently
async function readListSnapshot(key: string): Promise<TokenSummary[] | null> {
  if (!KV_ENABLED) return null;
  const snap = await kvLoad<{ at: number; data: TokenSummary[] }>(`list:v1:${key}`, { at: 0, data: [] }).catch(() => null);
  if (!snap?.data?.length || Date.now() - snap.at > LIST_KV_MAX) return null;
  return snap.data;
}
const lastSnapWrite = new Map<string, number>();
function writeListSnapshot(key: string, data: TokenSummary[]): void {
  if (!KV_ENABLED || !data.length || !isLeader()) return; // a cold-start seed: written by the leader only (KV budget)
  // Throttle: a snapshot only has to be within LIST_KV_MAX for seeding, so one write a minute
  // is plenty - writing every 6s scan would burn KV command quota for no benefit.
  if (Date.now() - (lastSnapWrite.get(key) ?? 0) < 60_000) return;
  lastSnapWrite.set(key, Date.now());
  void kvSave(`list:v1:${key}`, { at: Date.now(), data }).catch(() => {});
}
// 4000ms. Each refresh re-reads and re-decodes the token's whole trade history (checksums, BigInt
// maths, a merge), which is cheap in wall time but not in CPU - and Vercel bills Active CPU. At
// 1s with a 2s page poll, one open token page cost a full rescan every poll. The page now polls
// every 5s and the CDN holds /trades for 3s, so a trade still shows within ~5-8s.
const TRADES_FRESH = 4000;

// Keep per-address caches bounded (they're keyed by attacker-mintable token addresses -
// unbounded growth would be a slow memory leak). Evicts oldest entries past the cap.
const CACHE_MAX_KEYS = 500;
function capMap<V extends { at: number }>(m: Map<string, V>) {
  if (m.size <= CACHE_MAX_KEYS) return;
  const entries = [...m.entries()].sort((a, b) => a[1].at - b[1].at);
  for (let i = 0; i < entries.length - CACHE_MAX_KEYS; i++) m.delete(entries[i][0]);
}

/** The KYC attestation set, read ONCE per scan instead of once per token. `null` when the
 *  store itself did not answer: an empty set says "nobody here is verified", which is a
 *  claim about every creator on the feed and is exactly the kind of plausible default this
 *  file is being taught not to publish. */
async function verifiedSet(): Promise<Set<string> | null> {
  try {
    return new Set((await verifiedCreators()).map((a) => a.toLowerCase()));
  } catch {
    return null;
  }
}

/**
 * WHAT THE LAST SCAN OF A CHAIN KNEW ABOUT versus WHAT IT COULD SERVE.
 *
 * `allTokens` enumeration and per-token summarisation fail independently: the pad can name
 * nine launches while every one of their reads is refused, and the feed then answers "no
 * tokens" - a sentence about the launchpad, produced by a failure of the RPC. Nothing
 * downstream could tell those apart, so `/api/tokenlist` served an empty list with
 * `x-tokenlist-partial` silent, which is the one header it exists to send.
 *
 * `known` is what enumeration found (0 is a real answer: a chain with no launches yet).
 * `served` is what the caller was actually handed, including the last-known list the empty
 * guard below falls back to - so `served < known` is exactly "this list is short".
 */
const scanStatus = new Map<string, { at: number; known: number; served: number }>();
export function feedStatus(chainKey: string): { at: number; known: number; served: number } | null {
  try {
    return scanStatus.get(clientsFor(chainKey).cfg.key) ?? null;
  } catch {
    return null; // unknown chain - the caller's own validation says so
  }
}
const recordScan = (c: ChainClients, known: number, served: number) =>
  scanStatus.set(c.cfg.key, { at: Date.now(), known, served });

/** Scans in a row that came back with launches missing: after ten of them the list is read at its ordinary pace again. */
const shortRuns = new Map<string, number>();

// ── INK Launcher: what a visitor sees must follow the chain within seconds (his own launch, his own trade), and a list
// handed out while it was renewed behind the answer was a minute old by the time it had passed the site's other stores.
// So what is held is given out only while it is really new; older, the new reading is waited for, though never long.
const INK_FRESH = 3_000, INK_WAIT = 2_500, INK_END = 20_000;
/** A long list is read a little less often: its cost grows with it. */
const inkListFresh = (n: number) => INK_FRESH + 10 * n;
const inkMetas = new WeakMap<object, Meta>();

const inkRates = new Map<string, number>();
/** What the pair coin is worth. Names and prices in the coin itself do not wait long for it: the last known rate stands in,
 *  marked as such, and the next answer has the new one. */
async function inkUsd(c: ChainClients, x: InkNow): Promise<{ usd: number; live: boolean }> {
  const coin = x.st.quote.toLowerCase();
  if (inkCoinUsdRef(coin) === 1) return { usd: 1, live: true };
  const q = await within(quoteAssetUsdInfo(c.cfg.chainId, x.st.quote, quoteInfo(c, x.st.quote).symbol), 3_000).catch(() => null);
  if (q && q.usd > 0) inkRates.set(coin, q.usd);
  return q ?? { usd: inkRates.get(coin) ?? 0, live: false };
}
/** ETH in dollars, asked for together with the chain, so that it is there when the chain has answered. */
const inkUsdAhead = (c: ChainClients) => void quoteAssetUsdInfo(c.cfg.chainId, c.addr.weth, c.baseSymbol).catch(() => {});
function inkSummary(c: ChainClients, x: InkNow, q: { usd: number; live: boolean }, verified: Set<string> | null): TokenSummary {
  const f = x.facts;
  let meta = inkMetas.get(f);
  if (!meta) inkMetas.set(f, (meta = parseMeta(f.uri)));
  if (c.addr.legacyLaunchpads.length) ownerPadCache.set(tkey(c, f.token), f.pad);
  return buildSummary(c, f.token, {
    st: { ...x.st, createdAt: BigInt(f.bornAt) }, name: f.name, symbol: f.symbol, creator: f.creator, meta, snipe: x.snipe, snipeUnread: false,
    ...(f.bornAt > 0 ? { quoteSnipe: { pad: f.pad, startedAt: f.bornAt, exempt: null } } : {}),
    devBal: x.devBal, sqrtPriceX96: x.sqrtPriceX96, isT0: x.isT0, v2Reserves: null, qUsd: q.usd, qUsdLive: q.live,
    kyc: verified !== null && verified.has(f.creator.toLowerCase()), kycUnread: verified === null, curve: f.curve,
  });
}

/** The whole list in one round of questions (lib/inkpad/server/launches.ts). A launch that did not read this time keeps what
 *  was last known of it. */
async function scanInk(c: ChainClients): Promise<TokenSummary[]> {
  const key = c.cfg.key;
  inkUsdAhead(c);
  const [{ all, now }, verified] = await Promise.all([inkLaunches(c), verifiedSet()]);
  const usd = new Map<string, { usd: number; live: boolean }>();
  for (const x of now.values()) if (!usd.has(x.st.quote)) usd.set(x.st.quote, await inkUsd(c, x));
  const prev = listCache.get(key)?.data ?? [], last = new Map(prev.map((p) => [p.address.toLowerCase(), p])), at = Date.now();
  const out: TokenSummary[] = [], moved: TokenSummary[] = [];
  for (const { token } of all) {
    const k = token.toLowerCase(), x = now.get(k), had = last.get(k), s = x ? inkSummary(c, x, usd.get(x.st.quote)!, verified) : had;
    if (!s) continue;
    if (s !== had) {
      if (had) s.utilityLive = had.utilityLive;
      // (a line is drawn again when the price has moved, and not drawn at all until its trades are read)
      if (had?.spark.length) s.spark = [...had.spark.slice(0, -1), s.priceBase];
      if (!had?.spark.length || had.priceBase !== s.priceBase) moved.push(s);
      tokenCache.set(tkey(c, s.address as Address), { at, data: s });
    }
    out.push(s);
  }
  out.reverse(); // newest first
  recordScan(c, all.length, out.length);
  if (!out.length && prev.length) return prev;
  listCache.set(key, { at, data: out });
  void withUtilityLive(out).catch(() => {});
  if (moved.length) behind(sparkAll(c, moved));
  return out;
}

async function scanTokens(c: ChainClients): Promise<TokenSummary[]> {
  if (c.cfg.key === "ink-mainnet") return within(scanInk(c), INK_END);
  const [addrs, verified] = await Promise.all([getAllTokenAddresses(c), verifiedSet()]);
  const directV2 = addrs.filter((a) => isDirectV2Token(c, a));
  const padTokens = addrs.filter((a) => !isDirectV2Token(c, a));
  // Batched first: two Multicall3 waves for the whole feed (one when the immutable caches
  // are warm) rather than four serial eth_call waves per token. Anything the batch could
  // not fully resolve falls through to the per-token path below - bounded concurrency,
  // per-token isolation, retries - so one bad token still can't 500 the feed and a chain
  // without Multicall3 behaves exactly as before.
  // The Arc v4 venue (ArcV4Launcher) is a separate launcher the pad enumerator above does not
  // walk, so its launches reach the feed only through this. Dynamic import breaks the read.ts ⇄
  // arcLauncherRead.ts cycle (that module imports TokenSummary/parseMeta from here). Non-Arc and
  // an unconfigured launcher both resolve to []. It never throws the feed.
  const [{ ok: batched, noPool }, v2Summaries, v4Feed] = await Promise.all([
    summarizeBatch(c, padTokens, verified),
    mapLimited(directV2, 6, (t) => summarizeV2Retry(c, t)),
    c.cfg.key === "arc-mainnet"
      ? import("./arcLauncherRead").then((m) => m.arcLauncherFeed()).catch(() => [] as TokenSummary[])
      : Promise.resolve([] as TokenSummary[]),
  ]);
  const v2ByAddress = new Map(directV2.map((a, i) => [a.toLowerCase(), v2Summaries[i]]));
  // noPool is a definitive answer on the CURRENT pad, so those normally never enter the retry
  // ladder. But on a chain with prior pads, a token the current pad disowns may be a launch of
  // a legacy one - the batch only asks the current pad - so let those through to the per-token
  // path, whose `ownerPad` resolves the pad that actually owns each token.
  const hasLegacy = c.addr.legacyLaunchpads.length > 0;
  const missing = padTokens.filter((a) => {
    const k = a.toLowerCase();
    return !batched.has(k) && (!noPool.has(k) || hasLegacy);
  });
  const retried = await mapLimited(missing, 6, (t) => summarizeRetry(c, t));
  const byAddress = new Map(missing.map((a, i) => [a.toLowerCase(), retried[i]]));
  // Rebuild in allTokens order - the feed's ordering is the on-chain launch sequence.
  // A launch the pad still names whose reads were refused THIS pass keeps its last summary (a few
  // seconds old at most, refreshed by the next pass): on Arc's rate-limited RPC each pass lost a
  // different two or three of eight launches, and Discover's Arc list flickered 8 -> 6 -> 8.
  const lastByAddr = new Map((listCache.get(c.cfg.key)?.data ?? []).map((p) => [p.address.toLowerCase(), p]));
  const out = addrs
    .map((a) => v2ByAddress.get(a.toLowerCase()) ?? batched.get(a.toLowerCase()) ?? byAddress.get(a.toLowerCase()) ?? lastByAddr.get(a.toLowerCase()) ?? null)
    .filter((s): s is TokenSummary => s !== null);
  // Append the v4 venue's launches. `out` is oldest-first here (it is reversed to newest-first
  // below), and the v4 launcher is the current one, so its tokens are the newest - push them in
  // oldest-first order (arcLauncherFeed is newest-first) so the shared reverse lands them at the
  // front. Done before the empty-guard so a chain whose v3 pads are empty still shows v4 tokens.
  if (v4Feed.length) {
    const have = new Set(out.map((s) => s.address.toLowerCase()));
    for (const s of [...v4Feed].reverse()) if (!have.has(s.address.toLowerCase())) out.push(s);
  }
  // Sparklines are decorative and cost two event-log sweeps per token - seed a flat
  // placeholder and fill them in the background (below) so the list never waits on them.
  for (const s of out) if (!s.spark.length) s.spark = [s.priceBase, s.priceBase];
  // Utility-live probes hit EXTERNAL sites (up to seconds each) - never block the feed
  // on them. Carry forward the last-known status and refresh it in the background; the
  // objects are shared with the cache, so statuses appear on the next poll.
  const prev = listCache.get(c.cfg.key)?.data;
  // A transient RPC throttle can collapse the scan to [] (enumeration threw, or every
  // token summarize failed). Never overwrite a known-good populated feed with an empty
  // one - that would blank the whole launchpad for every viewer until LIST_STALE. Keep
  // last-known instead; a genuinely-empty chain (no prior data) still sets [].
  if (out.length === 0 && prev && prev.length > 0) {
    // Re-stamp the entry as "stale but serveable" instead of leaving the old timestamp.
    // Returning early without touching the cache let `at` age past LIST_STALE, which put
    // EVERY later request on the blocking full-rescan path - a transient throttle turned
    // into permanently slow loads. At exactly LIST_FRESH the next request is served
    // instantly and refreshes in the background.
    listCache.set(c.cfg.key, { at: Date.now() - LIST_FRESH, data: prev });
    recordScan(c, addrs.length, prev.length);
    return prev;
  }
  if (prev) {
    const byAddr = new Map(prev.map((p) => [p.address.toLowerCase(), p.utilityLive]));
    for (const s of out) s.utilityLive = byAddr.get(s.address.toLowerCase()) ?? s.utilityLive;
  }
  out.reverse(); // allTokens is oldest-first; show newest launches first
  const at = Date.now();
  recordScan(c, addrs.length, out.length);
  // (a list with launches missing is read again in 3 s, and never handed to other servers)
  const short = out.length < addrs.length;
  const runs = short ? (shortRuns.get(c.cfg.key) ?? 0) + 1 : 0;
  shortRuns.set(c.cfg.key, runs);
  listCache.set(c.cfg.key, { at: short && runs <= 10 ? at - LIST_FRESH + 3_000 : at, data: out });
  if (!short) writeListSnapshot(c.cfg.key, out); // share this scan so cold instances serve it instantly
  // Seed the single-token cache from the same work. Opening a token off the feed used to
  // re-derive a summary the scan had just computed; now it renders from this with no RPC.
  for (const s of out) {
    if (!s.pool || s.pool.toLowerCase() === ZERO) continue; // getToken treats a zero pool as "not a launch"
    const k = `${c.cfg.key}:${s.address.toLowerCase()}`;
    const cur = tokenCache.get(k);
    if (!cur || cur.at <= at) tokenCache.set(k, { at, data: s });
  }
  capMap(tokenCache);
  void withUtilityLive(out).catch(() => {});
  // Fill the real sparklines in the background - they mutate the cached objects in place, so
  // the next poll serves them without the list ever having blocked on the log sweeps.
  behind(sparkAll(c, out).catch(async () => {
    await mapLimited(out, 8, async (s) => {
      s.spark = await sparkFor(c, s).catch(() => s.spark);
    });
  }));
  return out;
}

function refreshTokens(c: ChainClients): Promise<TokenSummary[]> {
  const key = c.cfg.key;
  let p = listInflight.get(key);
  if (!p) {
    p = scanTokens(c).finally(() => listInflight.delete(key));
    listInflight.set(key, p);
  }
  return p;
}

/** Public lists leave out launches by these creators on these chains. Token pages and Portfolio
 *  still work. The 2026-10-17 entry hiding the owner's own Arc launches (0xa627…4444) was lifted
 *  2026-10-23 at the owner's request so owner-wallet launches show in Discover like any other. */
const HIDDEN_CREATORS: Record<string, string[]> = {};
export async function listTokens(chainKey: string): Promise<TokenSummary[]> {
  const hidden = HIDDEN_CREATORS[chainKey];
  const all = await listTokensAll(chainKey);
  return hidden ? all.filter((t) => !hidden.includes(String(t.creator ?? "").toLowerCase())) : all;
}

async function listTokensAll(chainKey: string): Promise<TokenSummary[]> {
  const c = clientsFor(chainKey);
  const cached = listCache.get(c.cfg.key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (c.cfg.key === "ink-mainnet") {
    if (cached && age < inkListFresh(cached.data.length)) return cached.data;
    const p = refreshTokens(c);
    if (!cached) return p;
    behind(p);
    return orHeld(p, cached.data, INK_WAIT);
  }
  if (cached && age < LIST_FRESH) return cached.data; // fresh → as-is
  if (cached && age < LIST_STALE) {
    behind(refreshTokens(c)); // serve stale now, refresh in background
    return cached.data;
  }
  // Cold instance (no in-memory scan yet): seed from the shared KV snapshot and serve it
  // instantly while a fresh scan runs in the background - so a new lambda never blocks.
  if (!cached) {
    const snap = await readListSnapshot(c.cfg.key);
    if (snap) {
      listCache.set(c.cfg.key, { at: Date.now() - LIST_FRESH, data: snap });
      recordScan(c, snap.length, snap.length); // so feedStatus() isn't null while seeded from KV
      behind(refreshTokens(c));
      return snap;
    }
  }
  // Past LIST_STALE with a feed already in hand: still wait for the rescan, but one that fails or
  // outruns 8 s serves the list we had (the rescan lands in the cache for the next poll). On Arc's
  // rate-limited public RPC that rescan took 12 s+, and the route's 12 s deadline turned a feed we
  // HAD into "Feed unavailable" for the first visitor after two idle minutes.
  if (cached) {
    const had = cached.data;
    return Promise.race([
      refreshTokens(c).catch(() => had),
      new Promise<TokenSummary[]>((resolve) => { setTimeout(() => resolve(had), 8_000).unref?.(); }),
    ]);
  }
  return refreshTokens(c); // no snapshot anywhere → block on one shared scan
}

/** All launched tokens (basic identity only) via on-chain enumeration - for the wallet. */
// A token's address/name/symbol never change, but /api/wallet re-derived all three on
// every poll (8s per viewer) - an enumeration plus 2N reads each time. Cached with the
// same stale-while-revalidate shape as the feed; only the BALANCES stay live.
type TokenIdentity = { address: Address; symbol: string; name: string };
const identityCache = new Map<string, { at: number; data: TokenIdentity[] }>();
const identityInflight = new Map<string, Promise<TokenIdentity[]>>();
const IDENTITY_FRESH = 60_000;

export async function launchedTokens(chainKey: string): Promise<TokenIdentity[]> {
  const c = clientsFor(chainKey);
  const key = c.cfg.key;
  if (key === "ink-mainnet") {
    // (Ink's list is seconds old and has the names: a copy kept for a minute hid a new token from its creator's wallet)
    const named = new Map((await listTokensAll(chainKey)).map((t) => [t.address.toLowerCase(), t]));
    return inkListed(c).map(({ token }) => { const t = named.get(token.toLowerCase()); return { address: token, symbol: t?.symbol ?? "", name: t?.name ?? "" }; });
  }
  const hit = identityCache.get(key);
  if (hit && Date.now() - hit.at < IDENTITY_FRESH) return hit.data;

  // single-flight: concurrent portfolio polls share one scan instead of N
  const running = identityInflight.get(key);
  if (running) return running;

  const job = (async () => {
    // Arc: the v4 launchers (AS / Dyn / clean / pair: UNIPAD and every launch since) are not in the v3 pad the
    // enumerator reads, so Portfolio never asked for their balances (2026-11-11: a wallet holding 141,333 UNIPAD showed
    // no holdings). Same source the token feed appends (scanTokens). A failed read THROWS, so the wallet answer marks
    // its holdings unread ("-") instead of quietly leaving the v4 tokens out.
    const [padAddrs, v4] = await Promise.all([
      getAllTokenAddresses(c),
      key === "arc-mainnet" ? import("./arcLauncherRead").then((m) => m.arcLauncherAddresses()) : Promise.resolve({ addresses: [] as Address[], complete: true }),
    ]);
    if (!v4.complete) throw new Error("an Arc launcher's token list did not read");
    const addrs = mergeLaunchAddresses(padAddrs, v4.addresses);
    const known = new Map(hit?.data.map((t) => [t.address.toLowerCase(), t]) ?? []);
    // The feed's own scan already read every launch's name and symbol: no second read for those.
    for (const t of listCache.get(key)?.data ?? []) {
      const k = t.address.toLowerCase();
      if (!known.has(k)) known.set(k, { address: getAddress(t.address) as Address, symbol: t.symbol, name: t.name });
    }
    // ONE refused name() read used to reject the whole list, and Portfolio then showed none of the
    // wallet's launches (Arc's rate-limited RPC, 2026-10-17). A token whose identity did not read
    // is left out of THIS answer only, and the list is not cached, so the next poll asks again.
    let missed = false;
    const out = (await mapLimited(addrs, 8, async (t) => {
      const cached = known.get(t.toLowerCase());
      if (cached) return cached; // identity is immutable - never re-read a known token
      try {
        const [name, symbol] = (await Promise.all([
          c.publicClient.readContract({ address: t, abi: tokenReadAbi, functionName: "name" }),
          c.publicClient.readContract({ address: t, abi: tokenReadAbi, functionName: "symbol" }),
        ])) as [string, string];
        return { address: t, symbol, name };
      } catch {
        missed = true;
        // (a launch whose name did not read stays on the list without one: left out, a wallet's holding of it was gone)
        return { address: t, symbol: "", name: "" };
      }
    })).filter((x): x is TokenIdentity => x !== null);
    if (!missed) identityCache.set(key, { at: Date.now(), data: out });
    return out;
  })().finally(() => identityInflight.delete(key));

  identityInflight.set(key, job);
  // a failed scan must not blank a portfolio we already know how to render
  return hit ? job.catch(() => hit.data) : job;
}

// Same stale-while-revalidate strategy for the single-token page (also polled every 8s).
const tokenCache = new Map<string, { at: number; data: TokenSummary | null }>();
const tokenInflight = new Map<string, Promise<TokenLookup>>();

/**
 * THE TWO DIFFERENT FACTS `getToken`'s `null` USED TO MEAN.
 *
 *   absent  getLaunch ANSWERED and there is no launch at this address. A real 404, and the
 *           only one this reader is entitled to state.
 *   unread  the reads did not come back - a throttled public RPC, a chunk that never landed,
 *           the retry ladder exhausted - and we have no cached answer either. NOTHING was
 *           learned about this address.
 *
 * `scanToken` has always computed the difference (`noPool`, below) to decide what it may
 * cache, and then threw it away at the boundary. Everything downstream that had to describe
 * an empty result therefore described it as the first one: `/api/scan` answers
 * "that address is not a token launched here" - a flat 404 sentence about a LIVE launch,
 * on a cold cache, if any one of eight reads is refused.
 *
 * The FEED never had this problem, and that is the point of contrast: a token missing from
 * `listTokens` is simply absent, `feedStatus` reports 9 of 10 served and `/api/tokenlist`
 * sends `x-tokenlist-partial`. Absent IS honest for a list. It is not honest for a sentence.
 *
 * Self-healing and bounded by LIST_FRESH, which is why the old behaviour was survivable -
 * but "wrong for 60 seconds" is still wrong, and the caller could not even tell it might be.
 */
export type TokenLookup =
  | { state: "ok"; token: TokenSummary }
  | { state: "absent"; token: null }
  | { state: "unread"; token: null };

const ABSENT: TokenLookup = { state: "absent", token: null };
const UNREAD: TokenLookup = { state: "unread", token: null };

/** getLaunch, asked on its own - `true` there is a launch, `false` there is not, `null` the
 *  chain did not answer. The full read cannot stand in for it: it reads eight things and any
 *  one of them failing is indistinguishable, at its boundary, from the one that means no. */
async function launchExists(c: ChainClients, token: Address): Promise<boolean | null> {
  const v2 = await directV2LaunchExists(c, token);
  if (v2 === true) return true;
  if (!/^0x[0-9a-fA-F]{40}$/.test(c.addr.launchpad)) return v2;
  try {
    const pad = await ownerPad(c, token);
    const st = (await c.publicClient.readContract({
      address: pad,
      abi: (await padAbiAt(c, pad)) as any,
      functionName: "getLaunch",
      args: [token],
    })) as { pool: Address };
    return !!st?.pool && st.pool.toLowerCase() !== ZERO;
  } catch {
    return null;
  }
}

async function directV2LaunchExists(c: ChainClients, token: Address): Promise<boolean | null> {
  if (!c.addr.v2Launcher) return false;
  try {
    const pair = (await c.publicClient.readContract({
      address: c.addr.v2Launcher,
      abi: v2LauncherReadAbi,
      functionName: "pairOf",
      args: [token],
    })) as Address;
    return !!pair && pair.toLowerCase() !== ZERO;
  } catch {
    return null;
  }
}
/** A cached entry only ever holds a CONFIRMED answer - `scanToken` never writes the cache on
 *  a failed read - so a cached null is an absence, never a blip. */
const fromCache = (data: TokenSummary | null): TokenLookup => (data ? { state: "ok", token: data } : ABSENT);

async function scanToken(c: ChainClients, key: string, address: string): Promise<TokenLookup> {
  // Retry transient RPC throttling. summarizeRetry returns null ONLY after repeated
  // failures - in that case do NOT cache a 404 (that would serve "not found" to every
  // viewer for 6s over a blip); serve the last-known value instead.
  const token = getAddress(address) as Address;
  const v2Exists = await directV2LaunchExists(c, token);
  if (v2Exists === true) {
    directV2Tokens.add(directV2Key(c, token));
    const v2 = await summarizeV2Retry(c, token);
    if (!v2) {
      const prev = tokenCache.get(key);
      return prev?.data ? fromCache(prev.data) : UNREAD;
    }
    void withUtilityLive([v2]).catch(() => {});
    tokenCache.set(key, { at: Date.now(), data: v2 });
    capMap(tokenCache);
    return { state: "ok", token: v2 };
  }
  // On a V2-only chain, a definitive zero pair is the complete absence proof; never try
  // to decode `getLaunch` at an empty v3 launchpad address.
  if (v2Exists === false && !/^0x[0-9a-fA-F]{40}$/.test(c.addr.launchpad)) {
    tokenCache.set(key, { at: Date.now(), data: null });
    capMap(tokenCache);
    return ABSENT;
  }
  // Batched first here too - a token page opened cold costs 2 round trips instead of 4.
  const batched = await summarizeBatch(c, [token], await verifiedSet()).catch(() => null);
  // getLaunch on the CURRENT pad says no launch here. That is a real 404 ONLY when this chain
  // has never had another pad; where a redeploy left legacy pads, the token may belong to one,
  // so fall through to summarizeRetry (its `ownerPad` checks them) before concluding absence.
  if (batched?.noPool.has(token.toLowerCase()) && !c.addr.legacyLaunchpads.length) {
    tokenCache.set(key, { at: Date.now(), data: null });
    capMap(tokenCache);
    return ABSENT;
  }
  const raw0 = batched?.ok.get(token.toLowerCase()) ?? (await summarizeRetry(c, token));
  const raw = raw0 ? await finishQuoteSnipe(c, token, raw0).catch(() => raw0) : raw0;
  if (raw === null) {
    // The reads failed. A cached answer is a real one and stands in.
    const prev = tokenCache.get(key);
    if (prev?.data) return fromCache(prev.data); // (an earlier "not launched here" proves nothing by now)
    // With none, ask the ONE question that decides absence. `summarize` reads eight things
    // and any of them failing lands here, but only getLaunch can say "there is no launch at
    // this address" - so a plain ERC20 that has none of a LaunchToken's views still gets its
    // honest 404 instead of a "try again", and a live launch behind a throttled RPC gets the
    // "try again" instead of being told it does not exist.
    const exists = await launchExists(c, token);
    if (exists === false) {
      tokenCache.set(key, { at: Date.now(), data: null }); // a confirmed absence, cacheable
      capMap(tokenCache);
      return ABSENT;
    }
    return UNREAD; // getLaunch did not answer either, or it did and the launch is real
  }
  // A real launch always has a pool (V3LP pool at launch, or curve graduation pool
  // pre-created at launch); getLaunch returns a zero struct for a non-launch address.
  const s = raw.pool && raw.pool.toLowerCase() !== ZERO ? raw : null;
  // Fill the chip in the background - the probe is a real outbound fetch now, and awaiting it
  // would put up to a 4s stall on the token read. The client probe is the authority anyway.
  if (s) void withUtilityLive([s]).catch(() => {});
  tokenCache.set(key, { at: Date.now(), data: s }); // cache confirmed result (summary or real 404)
  capMap(tokenCache);
  return s ? { state: "ok", token: s } : ABSENT;
}

let strangers = { at: 0, n: 0 };
/** Ink: one token of the pad. An address this server has not met is put to the pad itself (it knows a launch the moment it
 *  happens), but only a few a second: past that the pad's own history says first whether it launched it, which costs
 *  nothing. Made-up addresses used to take twenty calls each, the whole ladder of retries included. */
async function scanInkToken(c: ChainClients, address: string): Promise<TokenLookup> {
  const token = getAddress(address) as Address, key = tkey(c, token), had = tokenCache.get(key)?.data;
  if (!had) {
    if (Date.now() - strangers.at > 1_000) strangers = { at: Date.now(), n: 0 };
    if (++strangers.n > 5 && (await inkTape(token, 1_000).catch(() => undefined)) === null) return ABSENT;
  }
  inkUsdAhead(c);
  const [{ now, none }, verified] = await Promise.all([inkLaunchesNow(c, [{ token }]), verifiedSet()]);
  const x = now.get(token.toLowerCase());
  if (!x) return none.has(token.toLowerCase()) ? ABSENT : UNREAD;
  const s = inkSummary(c, x, await inkUsd(c, x), verified), t = await finishQuoteSnipe(c, token, s).catch(() => s);
  if (had) { t.utilityLive = had.utilityLive; t.spark = had.spark; }
  void withUtilityLive([t]).catch(() => {});
  tokenCache.set(key, { at: Date.now(), data: t });
  return { state: "ok", token: t };
}

/**
 * The single-token read, WITH the reason there is nothing. Use this wherever an empty result
 * becomes a sentence a reader will act on; `getToken` below is the same call for callers that
 * only need the summary. See TokenLookup.
 */
export async function getTokenLookup(chainKey: string, address: string): Promise<TokenLookup> {
  const c = clientsFor(chainKey);
  const key = `${c.cfg.key}:${address.toLowerCase()}`;
  const cached = tokenCache.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (c.cfg.key === "ink-mainnet") {
    if (cached?.data && age < INK_FRESH) return fromCache(cached.data);
    let p = tokenInflight.get(key);
    if (!p) { p = within(scanInkToken(c, address), INK_END).catch(() => UNREAD).finally(() => tokenInflight.delete(key)); tokenInflight.set(key, p); }
    if (!cached?.data) return p;
    behind(p);
    // (what was last read of a token stands in for a reading that is slow, or that failed)
    const held = fromCache(cached.data), l = await orHeld(p, held, INK_WAIT);
    return l.state === "ok" ? l : held;
  }
  // "Not launched here" is only good for a moment: a token's page is often opened a second after its launch, and a node one
  // block behind then said so to its creator for up to two minutes. After 2 s it is always asked again.
  if (cached && age < (cached.data ? LIST_FRESH : 2_000)) return fromCache(cached.data);
  const run = () => {
    let p = tokenInflight.get(key);
    if (!p) {
      p = scanToken(c, key, address).finally(() => tokenInflight.delete(key));
      tokenInflight.set(key, p);
    }
    return p;
  };
  if (cached?.data && age < LIST_STALE) {
    behind(run());
    return fromCache(cached.data);
  }
  return run();
}

export async function getToken(chainKey: string, address: string): Promise<TokenSummary | null> {
  return (await getTokenLookup(chainKey, address)).token;
}

// Trades/candles are served from the same SWR cache - the token page polls BOTH
// /trades and /candles every 8s, and each used to re-run the full event scan.
const tradesCache = new Map<string, { at: number; data: Trade[] }>();
const tradesInflight = new Map<string, Promise<Trade[]>>();

// KV-back the decoded trade tape: the scan is an event-log sweep that on a cold serverless
// instance (or Blockscout-heavy chains) is the slow part behind /trades, /candles AND /market.
// A cold instance seeds from the last instance's snapshot and serves it instantly.
const tradesLastKv = new Map<string, number>();
/** Tapes whose last scan failed with no earlier good scan to serve. getTrades answers [] for these (its callers sum
 *  and filter it); a caller that SHOWS the list asks here first, so a failed read is never shown as "no trades". */
const tradesUnreadKeys = new Set<string>();
export function tradesUnread(chainKey: string, address: string): boolean {
  try { return tradesUnreadKeys.has(`${clientsFor(chainKey).cfg.key}:${address.toLowerCase()}`); } catch { return false; }
}
function writeTradesSnapshot(key: string, data: Trade[]): void {
  if (!KV_ENABLED || !data.length || !isLeader()) return; // a cold-start seed: written by the leader only (KV budget)
  if (Date.now() - (tradesLastKv.get(key) ?? 0) < 60_000) return;
  tradesLastKv.set(key, Date.now());
  void kvSave(`trades:v1:${key}`, { at: Date.now(), data }).catch(() => {});
}
async function readTradesSnapshot(key: string): Promise<Trade[] | null> {
  if (!KV_ENABLED) return null;
  const snap = await Promise.race([
    kvLoad<{ at: number; data: Trade[] } | null>(`trades:v1:${key}`, null).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 800)),
  ]);
  if (!snap?.data?.length || Date.now() - snap.at > 180_000) return null;
  return snap.data;
}

/** The token's tape (oldest first). `live` is the trade list's 3 s poll (lib/client/liveTrades):
 *  `fresh` (right after the viewer's own trade confirmed) waits for a sweep of the newest blocks
 *  instead of answering the previous one; `noWait` never holds the answer on a cold full sweep (it
 *  runs on behind; `null` = nothing read yet, which is not "no trades"). */
export async function getTrades(chainKey: string, address: string, live: { fresh?: boolean; noWait?: boolean }): Promise<Trade[] | null>;
export async function getTrades(chainKey: string, address: string): Promise<Trade[]>;
export async function getTrades(chainKey: string, address: string, live?: { fresh?: boolean; noWait?: boolean }): Promise<Trade[] | null> {
  const c = clientsFor(chainKey);
  // THE TRADE STORE FIRST (lib/server/tradeStore.ts): once the indexer holds a launch's whole
  // history it follows the chain's head for it, so every reader of the tape (market panel, wallets,
  // profiles, the terminal) gets it from disk instead of scanning. Until then, the scan below.
  try {
    // (Ink: never, the pad's history below is the one source; the store's rows would carry the pool's amounts)
    const stored = c.cfg.key === "ink-mainnet" ? null : storedEvmTape<Trade>(c.cfg.key, address);
    if (stored) return stored;
  } catch { /* the store is unavailable: the scan below */ }
  const key = `${c.cfg.key}:${address.toLowerCase()}`;
  if (c.cfg.key === "ink-mainnet") {
    const p = inkTrades(key, address, !!live?.fresh);
    if (!live?.noWait) return p;
    behind(p);
    return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 1200))]);
  }
  const cached = tradesCache.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (cached && age < (live?.fresh ? 1000 : TRADES_FRESH)) return cached.data;
  // a read asked for right after the viewer's own trade must look at the chain's head as it is now: the head kept for
  // 2 s (and the client's own short memory of it) made that read answer without the trade for up to 4 s
  if (live?.fresh) freshHead.add(c.cfg.key);
  const run = () => {
    let p = tradesInflight.get(key);
    if (!p) {
      p = scanTrades(c, chainKey, address)
        .then((data) => {
          // Trade logs are append-only, so a scan that comes back EMPTY for a token we
          // have already seen trade is a failed read, never real history. getEventsChunked
          // swallows that failure (Blockscout blips -> 60s breaker -> the public RPC
          // refuses archive getLogs -> `break` -> []), and caching the [] made the chart
          // and the whole trade table vanish behind "No trades yet" for minutes at a time.
          // Keep the last good scan instead; a genuinely new token still caches its [].
          const prev = tradesCache.get(key);
          if (data.length === 0 && prev && prev.data.length > 0) {
            prev.at = Date.now();
            return prev.data;
          }
          // Union with the last good tape so a trade never drops once seen.
          tradesUnreadKeys.delete(key);
          const merged = prev && prev.data.length ? dedupSortTrades([...prev.data, ...data]) : data;
          tradesCache.set(key, { at: Date.now(), data: merged });
          capMap(tradesCache);
          writeTradesSnapshot(key, merged); // share so cold instances serve it instantly
          return merged;
        })
        .catch(() => {
          // A transient scan error (Blockscout 429, RPC hiccup) must not surface as
          // "read failed" and blank the tape - serve the last good scan, or [] if never scanned.
          const prev = tradesCache.get(key);
          if (!prev) tradesUnreadKeys.add(key); // nothing good to serve: the caller is told, it is not "no trades"
          return prev ? prev.data : [];
        })
        .finally(() => tradesInflight.delete(key));
      tradesInflight.set(key, p);
    }
    return p;
  };
  if (cached && live?.fresh) return run();
  if (cached && age < LIST_STALE) {
    behind(run());
    return cached.data;
  }
  // Cold instance: seed the tape from the shared KV snapshot and serve it instantly, refresh behind.
  if (!cached) {
    const snap = await readTradesSnapshot(key);
    if (snap) {
      tradesCache.set(key, { at: Date.now() - TRADES_FRESH, data: snap });
      behind(run());
      return snap;
    }
  }
  if (live?.noWait) {
    // The live poll's whole budget is ~2 s; a cold sweep runs on behind and the next poll gets it.
    const p = run();
    behind(p);
    return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 1200))]);
  }
  return run();
}

/** Ink: one reading of the chain covers every token of the pad and is shared by everybody (lib/inkpad/server/padReader.ts),
 *  so it is asked for itself. A second store in front of it only made its answers older; and where the nodes refused, a
 *  search of the token's own put hundreds of further questions to the same nodes. `fresh`: as the chain is now. */
async function inkTrades(key: string, address: string, fresh: boolean): Promise<Trade[]> {
  try {
    let own = await inkTape(address, fresh ? 0 : 2_000);
    // (launched this very moment: the pad knows it, the log node is a block behind)
    if (!own && tokenCache.get(key)?.data) own = await inkTape(address, 0);
    tradesUnreadKeys.delete(key);
    if (!own) return [];
    tradesCache.set(key, { at: Date.now(), data: own });
    capMap(tradesCache);
    return own;
  } catch {
    const had = tradesCache.get(key)?.data;
    if (tradesUnreadKeys.size > 1_000) tradesUnreadKeys.clear();
    tradesUnreadKeys.add(key);
    return had ?? [];
  }
}
/** When the trades of an Ink token were read (unix seconds), if that is minutes ago because the nodes do not answer. Null
 *  while they are up to date, and on every other chain. */
export function tradesStaleSince(chainKey: string): number | null {
  if (chainKey !== "ink-mainnet") return null;
  const at = inkReadAt();
  return at > 0 && Date.now() - at > 120_000 ? Math.floor(at / 1000) : null;
}

// INCREMENTAL TAPE SWEEPS. Every refresh used to re-read the token's whole history (all of its
// CurveTrade / Swap logs from the deploy block) and re-decode it, every few seconds per open tape
// and for each of the ticker's 12 tokens - most of the app's Active CPU on Vercel. getTrades
// already unions each scan into the last good tape, so between FULL sweeps (at most a minute
// apart, which also heals any window a sweep silently lost) a refresh only reads from a little
// before the head the previous sweep saw. No cached tape (cold instance, evicted entry) = full.
const tapeSwept = new Map<string, { fullAt: number; head: bigint }>();
const TAPE_FULL_MS = 60_000;
const TAPE_MARGIN = 256n; // re-read this many blocks behind the last head (indexer lag, reorgs)
async function tapeSweepStart(c: ChainClients, key: string): Promise<{ since: bigint | null; head: bigint; full: boolean }> {
  const head = await headBlock(c);
  const s = tapeSwept.get(key);
  // A rate-limited log RPC (Arc: ~3 getLogs/s per IP) heals every 10 min, not every minute: one
  // full tape is ~24 windows, so the ticker's tokens re-swept each minute used the whole budget.
  // An EMPTY tape keeps the 1-minute heal: a first sweep that lost its windows must not stick.
  const fullMs = c.cfg.logConcurrency && (tradesCache.get(key)?.data.length ?? 0) > 0 ? 600_000 : TAPE_FULL_MS;
  const incremental = !!s && tradesCache.has(key) && Date.now() - s.fullAt < fullMs;
  return { since: incremental ? (s!.head > TAPE_MARGIN ? s!.head - TAPE_MARGIN : 0n) : null, head, full: !incremental };
}
const tapeFromBlock = (deployed: bigint, since: bigint | null) => (since !== null && since > deployed ? since : deployed);

async function scanTrades(c: ChainClients, chainKey: string, address: string): Promise<Trade[]> {
  const token = getAddress(address) as Address;
  const found = await getTokenLookup(chainKey, token);
  if (found.state === "unread") throw new Error("the token did not read just now"); // not "a token without trades"
  const summary = found.token;
  if (!summary) return [];
  const tapeKey = `${c.cfg.key}:${address.toLowerCase()}`;
  const sweep = await tapeSweepStart(c, tapeKey);

  // A curve token trades on-chain (CurveTrade) until graduation - even on Monad, where the v2
  // pair is pre-created so a non-zero pool is not proof it is live. A V3LP launch and a graduated
  // curve trade in the pool. Union every source and dedup so nothing (curve era included) drops.
  const isCurve = summary.mode === "CURVE";
  const onCurve = isCurve && !summary.graduated;
  const hasPool = !onCurve && !!summary.pool && summary.pool !== ZERO;
  const baseDiv = 10 ** c.baseDecimals;
  const quoteDiv = 10 ** quoteInfo(c, summary.quote).decimals;
  const trades: Trade[] = [];
  // (a sweep that lost windows is remembered: an empty tape built from one is unread, never "no trades")
  let incomplete = false;
  const ev = async (cc: ChainClients, p: Parameters<typeof getEventsChunked>[1]) => {
    const r = await getEventsChunked(cc, p);
    if (incompleteSweeps.has(r)) incomplete = true;
    return r;
  };

  if (isCurve) {
    const curveLogs = await ev(c, { address: await ownerPad(c, token), abi: launchpadAbi, eventName: "CurveTrade", args: { token }, fromBlock: tapeFromBlock(await deployBlock(c, token), sweep.since) });
    // The pad names its CALLER as the trader, and a trade sent through the fee router (every site trade on Ink) or the
    // bundler is called by that contract: such a row is shown under the wallet that signed the transaction.
    const ours = padContractSet(c.cfg);
    // (also read: a transaction with several buys of this token, which is a launch buying for other wallets)
    const buysPerTx = new Map<string, number>();
    for (const cl of curveLogs as any[]) if (cl.args.isBuy) buysPerTx.set(cl.transactionHash, (buysPerTx.get(cl.transactionHash) ?? 0) + 1);
    const viaOurs = [...new Set((curveLogs as any[]).filter((cl) => ours.has(String(cl.args.trader).toLowerCase()) || (buysPerTx.get(cl.transactionHash) ?? 0) > 1).map((cl) => cl.transactionHash as string))];
    // One receipt per such transaction gives both the signer and, for a buy, the wallet the tokens went to (a bundle
    // buys for several wallets under one signer: each row is the wallet that received it).
    const signerByTx = new Map<string, string>();
    const buyerByLog = new Map<string, string>();
    await mapLimited(viaOurs, 8, async (h) => {
      try {
        const facts = await padTxFacts(c, h);
        signerByTx.set(h, facts.from);
        const buys = (curveLogs as any[]).filter((cl) => cl.transactionHash === h && cl.args.isBuy).map((cl) => ({ logIndex: Number(cl.logIndex), trader: String(cl.args.trader) }));
        for (const [li, to] of buyRecipients(facts.logs, token, buys, ours)) buyerByLog.set(`${h}:${li}`, getAddress(to));
      } catch { /* shown as "-", never as the contract */ }
    });
    for (const cl of curveLogs as any[]) {
      const a = cl.args;
      const price = a.virtualToken > 0n ? Number((a.virtualBase * SCALE) / a.virtualToken) / baseDiv : 0;
      trades.push({ time: Number(a.timestamp), side: a.isBuy ? "buy" : "sell", priceBase: price, baseAmount: Number(a.baseAmount) / baseDiv, tokenAmount: Number(a.tokenAmount) / 1e18, trader: a.isBuy ? shownBuyer(getAddress(a.trader), buyerByLog.get(`${cl.transactionHash}:${Number(cl.logIndex)}`), signerByTx.get(cl.transactionHash), ours) : shownTrader(getAddress(a.trader), signerByTx.get(cl.transactionHash), ours), txHash: cl.transactionHash, venue: "curve" });
    }
  }

  // A curve that graduated into the pad's v4 venue ALSO reads gradV2 (the pad sets it for any graduation venue), and
  // its `pool` is the venue's hook, which has no token0(): asked as a v2 pair it reverted, the scan threw, and the
  // whole tape (curve trades included) came back empty wherever the trade store is off. The venue is checked first.
  const v4 = hasPool ? await v4VenueOf(c) : null;
  const onV4 = hasPool && isV4Hook(v4, summary.pool);
  if (hasPool && summary.gradV2 && !onV4) {
    const pair = summary.pool as Address;
    const isT0 = await poolTokenIsToken0(c, pair, token);
    const swaps = await ev(c, { address: pair, abi: v2SwapAbi, eventName: "Swap", fromBlock: tapeFromBlock(await deployBlock(c, pair), sweep.since) });
    const uniq = [...new Set((swaps as any[]).map((sw) => sw.blockNumber as bigint))];
    const tsByBlock = new Map<bigint, number>();
    await mapLimited(uniq, 8, async (bn) => {
      tsByBlock.set(bn, await blockTime(c, bn));
    });
    const sellTxs = [...new Set((swaps as any[])
      .filter((sw) => BigInt(isT0 ? sw.args.amount0In : sw.args.amount1In) > 0n)
      .map((sw) => sw.transactionHash as string))];
    const senderByTx = new Map<string, string>();
    await mapLimited(sellTxs, 8, async (h) => {
      try {
        senderByTx.set(h, await txSender(c, h));
      } catch {
        /* pair recipient remains a truthful fallback */
      }
    });
    for (const sw of swaps as any[]) {
      const a = sw.args;
      const tokenIn = BigInt(isT0 ? a.amount0In : a.amount1In);
      const tokenOut = BigInt(isT0 ? a.amount0Out : a.amount1Out);
      const quoteIn = BigInt(isT0 ? a.amount1In : a.amount0In);
      const quoteOut = BigInt(isT0 ? a.amount1Out : a.amount0Out);
      const buy = tokenOut > 0n;
      const tokenRaw = buy ? tokenOut : tokenIn;
      const quoteRaw = buy ? quoteIn : quoteOut;
      if (tokenRaw === 0n || quoteRaw === 0n) continue;
      const tokenAmount = Number(tokenRaw) / 1e18;
      const baseAmount = Number(quoteRaw) / quoteDiv;
      trades.push({
        time: tsByBlock.get(sw.blockNumber) ?? 0,
        side: buy ? "buy" : "sell",
        priceBase: tokenAmount > 0 ? baseAmount / tokenAmount : 0,
        baseAmount,
        tokenAmount,
        trader: buy ? getAddress(a.to) : senderByTx.get(sw.transactionHash) ?? getAddress(a.to),
        txHash: sw.transactionHash,
        venue: "pool",
      });
    }
    if (geckoTerminalNetwork(c.cfg.chainId)) trades.push(...(await gtPoolTrades(c, token, pair)));
  }

  if (onV4) {
    // a v4-venue launch (lib/server/padV4Venue.ts): its swaps are the PoolManager's Swap events for its pool id. v4's
    // amounts are the SWAPPER's deltas (positive = received), the opposite sign of v3's pool deltas.
    const { isT0, poolId } = await v4Price(c, v4!, token);
    const swaps = await ev(c, { address: v4!.pm, abi: V4_SWAP_ABI, eventName: "Swap", args: { id: poolId }, fromBlock: tapeFromBlock(await deployBlock(c, token), sweep.since) });
    const tsByBlock = new Map<bigint, number>();
    await mapLimited([...new Set((swaps as any[]).map((sw) => sw.blockNumber as bigint))], 8, async (bn) => { tsByBlock.set(bn, await blockTime(c, bn)); });
    // the PoolManager's `sender` is the router: the trader is the tx's signer
    const senderByTx = new Map<string, string>();
    await mapLimited([...new Set((swaps as any[]).map((sw) => sw.transactionHash as string))], 8, async (h) => {
      try { senderByTx.set(h, await txSender(c, h)); } catch { /* the router address stands in */ }
    });
    const qDec = quoteInfo(c, summary.quote).decimals;
    for (const sw of swaps as any[]) {
      const a = sw.args;
      const tokenDelta = (isT0 ? a.amount0 : a.amount1) as bigint;
      const baseDelta = (isT0 ? a.amount1 : a.amount0) as bigint;
      if (tokenDelta === 0n) continue;
      trades.push({ time: tsByBlock.get(sw.blockNumber) ?? 0, side: tokenDelta > 0n ? "buy" : "sell", priceBase: priceFromSqrt(a.sqrtPriceX96 as bigint, isT0, qDec), baseAmount: Math.abs(Number(baseDelta) / quoteDiv), tokenAmount: Math.abs(Number(tokenDelta) / 1e18), trader: senderByTx.get(sw.transactionHash) ?? getAddress(a.sender), txHash: sw.transactionHash, venue: "pool" });
    }
  } else if (hasPool && !summary.gradV2) {
    const pool = summary.pool as Address;
    const isT0 = await poolTokenIsToken0(c, pool, token);
    // Arc: the launch's complete log sweep (lib/server/evmHolders.ts) holds every Swap from the
    // launch to its cursor; only the blocks after it are read here. Until that sweep has reached
    // the head, the windowed sweep below (which gives up after a few seconds on Arc's rate-limited
    // RPC and missed PAD's swaps between its launch day and the newest blocks).
    const swept = await launchSwaps(c.cfg.key, token, pool).catch(() => null);
    const swaps = swept
      ? [...swept.swaps, ...(swept.next <= sweep.head ? await ev(c, { address: pool, abi: poolAbi, eventName: "Swap", fromBlock: swept.next }) : [])]
      : await ev(c, { address: pool, abi: poolAbi, eventName: "Swap", fromBlock: tapeFromBlock(await deployBlock(c, pool), sweep.since) });
    const uniq = [...new Set((swaps as any[]).map((sw) => sw.blockNumber as bigint))];
    const tsByBlock = new Map<bigint, number>();
    await mapLimited(uniq, 8, async (bn) => {
      tsByBlock.set(bn, await blockTime(c, bn));
    });
    // On a sell the router is the swap recipient, so resolve the seller from the tx sender.
    const sellTxs = [...new Set((swaps as any[]).filter((sw) => ((isT0 ? sw.args.amount0 : sw.args.amount1) as bigint) > 0n).map((sw) => sw.transactionHash as string))];
    const senderByTx = new Map<string, string>();
    await mapLimited(sellTxs, 8, async (h) => {
      try {
        senderByTx.set(h, await txSender(c, h));
      } catch {
        /* recipient fallback still renders */
      }
    });
    for (const sw of swaps as any[]) {
      const a = sw.args;
      const tokenDelta = (isT0 ? a.amount0 : a.amount1) as bigint;
      const baseDelta = (isT0 ? a.amount1 : a.amount0) as bigint;
      trades.push({ time: tsByBlock.get(sw.blockNumber) ?? 0, side: tokenDelta < 0n ? "buy" : "sell", priceBase: priceFromSqrt(a.sqrtPriceX96 as bigint, isT0, quoteInfo(c, summary.quote).decimals), baseAmount: Math.abs(Number(baseDelta) / quoteDiv), tokenAmount: Math.abs(Number(tokenDelta) / 1e18), trader: senderByTx.get(sw.transactionHash) ?? getAddress(a.recipient), txHash: sw.transactionHash, venue: "pool" });
    }
    // Supplement with GeckoTerminal's pool tape (older/reorg-safe); on-chain wins the dedup.
    if (geckoTerminalNetwork(c.cfg.chainId)) trades.push(...(await gtPoolTrades(c, token, pool)));
  }

  // Only a sweep that completed moves the mark (a throw above leaves the previous one in place).
  if (tapeSwept.size > 2000) tapeSwept.clear();
  tapeSwept.set(tapeKey, { fullAt: sweep.full ? Date.now() : tapeSwept.get(tapeKey)?.fullAt ?? 0, head: sweep.head });
  if (incomplete && trades.length === 0) throw new Error("trade logs unread: every source refused or lost windows");
  return dedupSortTrades(trades);
}

// Dedup by tx + venue + side (GT and the on-chain sweep report the same swap under one hash),
// then order oldest-first.
function dedupSortTrades(trades: Trade[]): Trade[] {
  const seen = new Set<string>();
  const out: Trade[] = [];
  for (const t of trades) {
    // One transaction can hold several curve trades on the same side: a launch with a bundle buys for the creator and
    // for each bundle wallet. Keyed by tx + side alone, every one after the first was dropped (a trade and its volume
    // missing wherever the trade store is off). Curve trades come only from the pad's own events, so their amounts
    // tell them apart exactly; pool trades keep the coarse key (the same swap can arrive from two sources).
    const k = t.venue === "curve" ? `${t.txHash}:curve:${t.side}:${t.tokenAmount}:${t.baseAmount}` : `${t.txHash}:${t.venue}:${t.side}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  out.sort((a, b) => a.time - b.time || a.txHash.localeCompare(b.txHash));
  return out;
}

/** Recent pool trades from GeckoTerminal's keyless API, mapped into our Trade shape. Used
 *  only as the fallback when the on-chain Swap sweep cannot run (see scanTrades). Side is
 *  derived from which side of the trade holds OUR token - a buy sends the token to the
 *  trader - so it is correct regardless of the token's token0/token1 slot in the pool. */
const gtTradesCache = new Map<string, { at: number; data: Promise<Trade[]> }>();
function gtPoolTrades(c: ChainClients, token: Address, pool: string): Promise<Trade[]> {
  // At most one GeckoTerminal read per pool per 30 s: every tape rescan (seconds apart) asked it
  // again, which burned its keyless quota and the CPU to parse the same page. Copies are handed out
  // so a caller pushing into the result can never alter the cached page.
  const k = `${c.cfg.key}:${pool.toLowerCase()}:${token.toLowerCase()}`;
  const hit = gtTradesCache.get(k);
  if (hit && Date.now() - hit.at < 30_000) return hit.data.then((d) => d.map((t) => ({ ...t })));
  const data = gtPoolTradesFresh(c, token, pool);
  if (gtTradesCache.size > 500) gtTradesCache.clear();
  gtTradesCache.set(k, { at: Date.now(), data });
  return data.then((d) => d.map((t) => ({ ...t })));
}
async function gtPoolTradesFresh(c: ChainClients, token: Address, pool: string): Promise<Trade[]> {
  const net = geckoTerminalNetwork(c.cfg.chainId);
  if (!net) return [];
  const want = token.toLowerCase();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${pool}/trades`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!r.ok) return [];
    const body = (await r.json()) as { data?: { attributes?: Record<string, any> }[] };
    const out: Trade[] = [];
    for (const row of body.data ?? []) {
      const a = row.attributes ?? {};
      const from = String(a.from_token_address ?? "").toLowerCase();
      const to = String(a.to_token_address ?? "").toLowerCase();
      const tokenIsTo = to === want; // trader receives the token => buy
      const tokenIsFrom = from === want;
      if (!tokenIsTo && !tokenIsFrom) continue; // not a trade of this token
      const tokenAmount = Math.abs(Number(tokenIsTo ? a.to_token_amount : a.from_token_amount));
      const baseAmount = Math.abs(Number(tokenIsTo ? a.from_token_amount : a.to_token_amount));
      const time = Math.floor(Date.parse(String(a.block_timestamp ?? "")) / 1000);
      if (!(tokenAmount > 0) || !Number.isFinite(time)) continue;
      let trader = String(a.tx_from_address ?? "");
      try {
        trader = getAddress(trader);
      } catch {
        /* leave the raw address if it will not checksum */
      }
      out.push({
        time,
        side: tokenIsTo ? "buy" : "sell",
        priceBase: baseAmount > 0 ? baseAmount / tokenAmount : 0,
        baseAmount,
        tokenAmount,
        trader,
        txHash: String(a.tx_hash ?? ""),
        venue: "pool",
      });
    }
    out.sort((x, y) => x.time - y.time || x.txHash.localeCompare(y.txHash));
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function getCandles(chainKey: string, address: string): Promise<Candle[]> {
  const trades = await getTrades(chainKey, address);
  if (trades.length === 0) return [];
  const candles: Candle[] = [];
  let prevClose = trades[0].priceBase;
  let lastTime = 0;
  trades.forEach((t, i) => {
    const open = i === 0 ? t.priceBase : prevClose;
    const close = t.priceBase;
    let time = t.time;
    if (time <= lastTime) time = lastTime + 1;
    lastTime = time;
    candles.push({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: t.baseAmount });
    prevClose = close;
  });
  return candles;
}
