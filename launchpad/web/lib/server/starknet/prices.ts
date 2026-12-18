import "server-only";
import { USDC } from "../../starknet/constants";
import { avnuFetch } from "./avnuGate";

/**
 * USD prices for Starknet tokens, keyless: AVNU's executable quote of one whole token into
 * native USDC first (what a trade would actually get), Ekubo's token list as the fallback.
 * Cached 60 s per token.
 */
export const AVNU_API = "https://starknet.api.avnu.fi";
const cache = new Map<string, { at: number; usd: number }>();

/** `decimals` is required: pricing "one whole token" of a 6- or 8-decimal token as 1e18 base
 *  units asked AVNU to sell 10^12 USDT and returned nonsense (and the cache then served it). */
const inflight = new Map<string, Promise<number>>();
/** A price no source could give: answered at once for this long (the last good price, else the error) instead of
 *  every caller re-asking 3-4 hosts. 2026-12-06: hot tapes asked every 2 s and kept AVNU, Ekubo and CoinGecko
 *  answering this server's IP with HTTP 429. */
export const PRICE_FAIL_MS = 20_000;
const failed = new Map<string, number>();
const unpriced = () => Object.assign(new Error("couldn't price that token right now - try again"), { status: 503, expose: true });
/** Owner-approved 2026-12-17 (u115). A read that never settled (every fetch below has a timeout, and it still happened
 *  after hours of uptime) stayed in `inflight`, so EVERY later ask for that price waited on it: swap quotes sat at their
 *  1.6 s cap and every bridge plan ran into its 20 s limit until a restart. Past the deadline the read is let go: the
 *  last good price (up to 6 h old, as when every source fails), or the usual error when there is none. A late answer
 *  still lands in the cache. How a price is worked out is unchanged. */
export const PRICE_DEADLINE_MS = 8_000;
/** With no last good price to fall back on, the slower sources below get their turn first. */
export const PRICE_COLD_DEADLINE_MS = 15_000;
const HUNG_RETRY_MS = 30_000;
const LAST_GOOD_MS = 6 * 3_600_000;
const hungUntil = new Map<string, number>();
function withinPriceDeadline(read: Promise<number>, k: string, hit: { at: number; usd: number } | undefined): Promise<number> {
  const last = hit && Date.now() - hit.at < LAST_GOOD_MS ? hit.usd : 0;
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      hungUntil.set(k, Date.now() + HUNG_RETRY_MS);
      if (last > 0) resolve(last);
      else reject(Object.assign(new Error("couldn't price that token right now - try again"), { status: 503, expose: true }));
    }, last > 0 ? PRICE_DEADLINE_MS : PRICE_COLD_DEADLINE_MS);
    read.then((v) => { hungUntil.delete(k); resolve(v); }, reject).finally(() => clearTimeout(timer));
  });
}
export function quoteUsd(token: string, decimals: number): Promise<number> {
  const k = `${BigInt(token).toString(16)}:${decimals}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < 60_000) return Promise.resolve(hit.usd);
  const f = failed.get(k);
  if (f && Date.now() - f < PRICE_FAIL_MS) return hit && Date.now() - hit.at < 6 * 3_600_000 ? Promise.resolve(hit.usd) : Promise.reject(unpriced());
  // a read of this price hung a moment ago: the last good price at once, not another wait
  if (hit && Date.now() < (hungUntil.get(k) ?? 0) && Date.now() - hit.at < LAST_GOOD_MS) return Promise.resolve(hit.usd);
  // Concurrent asks for one price share one read (a cold page asks for 6 quotes' prices at once).
  let p = inflight.get(k);
  if (!p) {
    p = withinPriceDeadline(readUsd(token, decimals, k, hit), k, hit).finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

async function readUsd(token: string, decimals: number, k: string, hit: { at: number; usd: number } | undefined): Promise<number> {
  let usd = 0;
  // Ekubo's own quote, asked alongside AVNU (a different host and quota): the cross-check below, and the fallback.
  const ekuboP = ekuboQuoterUsd(token, decimals);
  try {
    const q = new URLSearchParams({ sellTokenAddress: token, buyTokenAddress: USDC.address, sellAmount: "0x" + (10n ** BigInt(decimals)).toString(16), size: "1" });
    const r = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    const j = r.ok ? await r.json() : null;
    const best = Array.isArray(j) ? j[0] : null;
    if (best?.buyAmount) usd = Number(BigInt(best.buyAmount)) / 1e6;
    else if (best?.sellTokenPriceInUsd) usd = Number(best.sellTokenPriceInUsd);
    // One whole WBTC (~$80k) moves Starknet's pools by ~1.3%: a token worth more than $2,000 is
    // priced again on ~$1,000 of it (the market, not one large sale).
    if (usd > 2_000) {
      const part = (10n ** BigInt(decimals) * 1_000n) / BigInt(Math.ceil(usd));
      const q2 = new URLSearchParams({ sellTokenAddress: token, buyTokenAddress: USDC.address, sellAmount: "0x" + part.toString(16), size: "1" });
      const r2 = await avnuFetch(`${AVNU_API}/swap/v3/quotes?${q2}`, { cache: "no-store", signal: AbortSignal.timeout(6000) }).catch(() => null);
      const j2 = r2?.ok ? await r2.json().catch(() => null) : null;
      const out2 = Array.isArray(j2) && j2[0]?.buyAmount ? (Number(BigInt(j2[0].buyAmount)) / 1e6) * (Number(10n ** BigInt(decimals)) / Number(part)) : 0;
      if (out2 > usd && out2 < usd * 1.1) usd = out2;
    }
  } catch {
    /* fallback below */
  }
  // 2026-12-07 ~04:20 UTC AVNU quoted 1 STRK at $0.0815 while Ekubo's quoter, CoinGecko and GeckoTerminal all read
  // $0.0558: every Starknet market cap and tape showed 46% high. Two sources more than 5% apart: the lower one (an
  // aggregator quoting far above the pool itself is the broken one, and a low value never overstates a market cap).
  const ekubo = await ekuboP;
  if (usd > 0 && ekubo > 0 && Math.abs(usd / ekubo - 1) > 0.05) usd = Math.min(usd, ekubo);
  if (!(usd > 0)) usd = ekubo;
  if (!(usd > 0)) {
    try {
      const list = await ekuboList();
      const row = list.find((t) => {
        const a = t.address ?? t.l2_token_address;
        return a && BigInt(a) === BigInt(token);
      });
      usd = Number(row?.usd_price ?? row?.price ?? 0);
    } catch {
      /* none */
    }
  }
  if (!(usd > 0)) {
    // CoinGecko knows the majors (keyless, ~1 req/s): STRK and ETH.
    // (keyed by the address alone: the cache key also carries the decimals, and never matched)
    const id = ({ "4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d": "starknet", "49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7": "ethereum" } as Record<string, string>)[BigInt(token).toString(16)];
    if (id) {
      try {
        const r = await hostFetch("coingecko", `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
        usd = r.ok ? Number((await r.json())?.[id]?.usd ?? 0) : 0;
      } catch {
        /* none */
      }
    }
  }
  if (!(usd > 0)) {
    // Every source failed this minute: the last good price (up to 6 h) beats a blank page.
    failed.set(k, Date.now());
    if (failed.size > 2000) failed.delete(failed.keys().next().value!);
    if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.usd;
    throw unpriced();
  }
  failed.delete(k);
  cache.set(k, { at: Date.now(), usd });
  return usd;
}

/** Hosts that refused (HTTP 429 / 5xx) are not asked again for 30 s, doubling per refusal in a row up to 5 min;
 *  a benched host answers a local 429 at once. (AVNU has its own gate: avnuGate.ts.) */
const hosts = new Map<string, { until: number; strikes: number }>();
export async function hostFetch(host: string, url: string, init?: RequestInit): Promise<Response> {
  const h = hosts.get(host) ?? { until: 0, strikes: 0 };
  hosts.set(host, h);
  if (Date.now() < h.until) return new Response("", { status: 429, headers: { "x-price-gate": "benched" } });
  const r = await fetch(url, init);
  if (r.status === 429 || r.status >= 500) (h.until = Date.now() + Math.min(300_000, 30_000 * 2 ** Math.min(h.strikes, 4))), h.strikes++;
  else if (r.ok) h.strikes = 0;
  return r;
}
export const priceHostStats = () => Object.fromEntries([...hosts].map(([k, v]) => [k, { benchedForMs: Math.max(0, v.until - Date.now()), strikes: v.strikes }]));

/** Ekubo's token list (a large JSON): one copy per minute shared by every token priced from it, not one per token. */
type EkuboRow = { address?: string; l2_token_address?: string; usd_price?: number; price?: number };
let listMemo: { at: number; p: Promise<EkuboRow[]> } | null = null;
function ekuboList(): Promise<EkuboRow[]> {
  if (!listMemo || Date.now() - listMemo.at > 60_000) {
    const p = hostFetch("ekubo-api", "https://prod-api.ekubo.org/tokens?chainId=23448594291968334", { cache: "no-store", signal: AbortSignal.timeout(6000) })
      .then((r) => (r.ok ? (r.json() as Promise<EkuboRow[]>) : []))
      .then((l) => (Array.isArray(l) ? l : []));
    listMemo = { at: Date.now(), p };
    p.then((l) => { if (!l.length && listMemo?.p === p) listMemo = { at: Date.now() - 50_000, p }; }, () => { if (listMemo?.p === p) listMemo = null; }); // an empty or failed read is kept 10 s only
  }
  return listMemo.p;
}

/** Ekubo's quoter (a different host and quota from AVNU, the Ekubo token list and CoinGecko): one whole token
 *  sold into native USDC, re-quoted on ~$1,000 of it when the token is worth over $2,000 (as for AVNU above).
 *  2026-12-06 12:49 UTC: AVNU, prod-api.ekubo.org and CoinGecko all answered this server's IP with HTTP 429,
 *  a fresh server had no last price, every Starknet market read threw, and every tape froze for 30+ min. */
export const EKUBO_QUOTER_API = "https://prod-api-quoter.ekubo.org/23448594291968334";
async function ekuboQuoterUsd(token: string, decimals: number): Promise<number> {
  if (BigInt(token) === BigInt(USDC.address)) return 1;
  const one = 10n ** BigInt(decimals);
  const read = async (amount: bigint): Promise<number> => {
    const r = await hostFetch("ekubo-quoter", `${EKUBO_QUOTER_API}/${amount}/${token}/${USDC.address}`, { cache: "no-store", signal: AbortSignal.timeout(4000) });
    const j = r.ok ? ((await r.json()) as { total_calculated?: string }) : null;
    const out = j?.total_calculated && /^-?\d+$/.test(j.total_calculated) ? Number(BigInt(j.total_calculated.replace("-", ""))) / 1e6 : 0;
    return out > 0 ? out * (Number(one) / Number(amount)) : 0;
  };
  try {
    let usd = await read(one);
    if (usd > 2_000) {
      const part = (one * 1_000n) / BigInt(Math.ceil(usd));
      const usd2 = part > 0n ? await read(part).catch(() => 0) : 0;
      if (usd2 > usd && usd2 < usd * 1.1) usd = usd2;
    }
    return usd;
  } catch {
    return 0;
  }
}
