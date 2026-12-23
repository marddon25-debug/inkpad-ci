import { NextResponse } from "next/server";
import { readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { callerIp } from "@/lib/server/apiError";
import { ASSET_CHAINS, MAJOR_SYMBOLS, assetChainById, isValidAddressFor, canSendFrom, type AssetToken } from "@/lib/assets";
import { lifiFeeShare, lifiFeeIntegrator, bridgeFeeBps } from "@/lib/bridge/fee";
import { bridgeFeeWaived, sessionProves } from "@/lib/bridge/feeWaiver";
import { sessionFrom } from "@/lib/server/account/session";
import { CATALOG_SOLANA_ID, LIFI_SOLANA_ID, isTokenAddressForChain } from "@/lib/bridge/token";
import { SLOW_TOOLS, isSlowRoute } from "@/lib/bridge/txStatus";
import { cdnHeaders } from "@/lib/server/cdnCache";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// Server-side proxy for the REAL-ASSET mainnet bridge (LI.FI aggregator).
// Why proxy instead of calling LI.FI from the browser:
//  • token addresses are resolved here from LI.FI and cached, so the client never trusts
//    (or hardcodes) a bridge/token address,
//  • one place to add an API key / integrator id later without touching the client,
//  • caching keeps the (large) per-chain token lists off the critical path.
// We custody nothing: the quote's calldata is executed by the USER's own wallet.

const LIFI = "https://li.quest/v1";
const INTEGRATOR = "0xvault.fun";

const TOKENS_TTL = 15 * 60_000;
const MAX_CACHED_CHAINS = 10; // token lists are big - bound the memory
const tokenCache = new Map<number, { at: number; tokens: AssetToken[] }>();

/** Until when LI.FI's rejection of LIFI_API_KEY is remembered (requests go keyless meanwhile). */
let lifiKeyRejectedUntil = 0;
/** LI.FI refusing the configured key (401/403, "Unauthorized" / "Invalid API key"). */
const keyRejected = (status: number, j: any) => status === 401 || status === 403 || /unauthori[sz]ed|invalid api key/i.test(String(j?.message ?? j?.error ?? ""));

/** Until when each LI.FI endpoint is left alone after it said "too many requests". Its free quota is counted per address
 *  and every visitor shares this server's: asking on before the quota is back only made everyone wait for the same no. */
const restUntil = new Map<string, number>();
const restError = (ms: number) => Object.assign(new Error(`Too many route searches right now. Try again in ${ms > 90_000 ? `about ${Math.ceil(ms / 60_000)} minutes` : "a minute"}.`), { status: 503 });

async function lifi(path: string, timeoutMs = 12_000): Promise<any> {
  const endpoint = path.split("?")[0];
  const rest = (restUntil.get(endpoint) ?? 0) - Date.now();
  if (rest > 0) throw restError(rest);
  // Authenticate with the integrator's API key when configured (server-only, never logged): it
  // lifts LI.FI's rate limit AND is what ties a fee-bearing quote to the integrator account whose
  // fee wallet collects. Absent, requests still work unauthenticated (public limit, no fee).
  const key = Date.now() < lifiKeyRejectedUntil ? "" : process.env.LIFI_API_KEY?.trim();
  const r = await fetch(`${LIFI}${path}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json", ...(key ? { "x-lifi-api-key": key } : {}) } });
  const j = await r.json().catch(() => null);
  // A key LI.FI no longer accepts must not take the whole bridge down: measured 2026-10-28, the
  // live key drew "Unauthorized" on every /quote and /tokens, so every LI.FI route failed. Retry
  // keyless (the public limit) and skip the key for 10 minutes; the log says to replace it.
  if (key && keyRejected(r.status, j)) {
    lifiKeyRejectedUntil = Date.now() + 10 * 60_000;
    console.warn("[bridge] LI.FI rejected LIFI_API_KEY - going keyless for 10 min; replace the key");
    return lifi(path, timeoutMs);
  }
  if (r.status === 429) {
    // (it says itself in how many seconds the quota is back; measured header 2026-12-22)
    const s = Number(r.headers.get("ratelimit-reset") ?? r.headers.get("retry-after"));
    const wait = 1000 * (s > 0 && Number.isFinite(s) ? Math.min(Math.max(s, 15), 1_800) : 60);
    restUntil.set(endpoint, Date.now() + wait);
    throw restError(wait);
  }
  if (!r.ok) {
    const msg = (j && (j.message || j.error)) || `bridge upstream ${r.status}`;
    // (`none`: it did answer, and the answer is that there is no such thing)
    throw Object.assign(new Error(String(msg)), { status: r.status === 429 ? 429 : 502, none: r.status === 404 || r.status === 400 });
  }
  return j;
}

/** Full per-chain token list resolved from LI.FI (never hardcoded addresses), cached. */
async function tokensFor(chainId: number): Promise<AssetToken[]> {
  const hit = tokenCache.get(chainId);
  if (hit && Date.now() - hit.at < TOKENS_TTL) return hit.tokens;
  // (a list that has got old is still the list: better than none while LI.FI does not answer)
  const j = await lifi(`/tokens?chains=${chainId}`, 20_000).catch((e) => { if (hit) return null; throw e; });
  if (!j && hit) return hit.tokens;
  const all: any[] = j?.tokens?.[String(chainId)] ?? [];
  const tokens: AssetToken[] = [];
  const seen = new Set<string>();
  for (const t of all) {
    const addr = String(t?.address || "");
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr) || seen.has(addr.toLowerCase())) continue;
    seen.add(addr.toLowerCase());
    tokens.push({
      symbol: String(t.symbol || "?"),
      name: String(t.name || t.symbol || "?"),
      address: addr,
      decimals: Number(t.decimals) || 18,
      logoURI: typeof t.logoURI === "string" ? t.logoURI : undefined,
      priceUSD: typeof t.priceUSD === "string" ? t.priceUSD : undefined,
    });
  }
  // majors first, then priced tokens, then the rest - a sensible default ordering
  const major = (s: string) => { const i = MAJOR_SYMBOLS.indexOf(s); return i === -1 ? 999 : i; };
  tokens.sort((a, b) => major(a.symbol) - major(b.symbol) || Number(!!b.priceUSD) - Number(!!a.priceUSD) || a.symbol.localeCompare(b.symbol));
  if (tokenCache.size >= MAX_CACHED_CHAINS) {
    // evict the oldest entry
    let oldestKey: number | null = null, oldestAt = Infinity;
    tokenCache.forEach((v, k) => { if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; } });
    if (oldestKey !== null) tokenCache.delete(oldestKey);
  }
  tokenCache.set(chainId, { at: Date.now(), tokens });
  return tokens;
}

const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** Resolve one pasted token address to its on-chain metadata via LI.FI (keyless; works for both
 *  EVM tokens and Solana SPL mints). Returns null when LI.FI doesn't know it, and throws when it did not answer: "no such
 *  token" said of a real one reads like a wrong address. */
async function resolveToken(chainId: number, addr: string): Promise<AssetToken | null> {
  const lifiChain = chainId === CATALOG_SOLANA_ID ? LIFI_SOLANA_ID : chainId;
  const t = await lifi(`/token?chain=${lifiChain}&token=${encodeURIComponent(addr)}`, 12_000).catch((e) => { if (e?.none) return null; throw e; });
  if (!t || !t.address) return null;
  return {
    symbol: String(t.symbol || "?"),
    name: String(t.name || t.symbol || "?"),
    address: String(t.address),
    decimals: Number(t.decimals) || 18,
    logoURI: typeof t.logoURI === "string" ? t.logoURI : undefined,
    priceUSD: typeof t.priceUSD === "string" ? t.priceUSD : undefined,
  };
}
/** The USD total of a LI.FI cost list ("" when none of it is priced - unread, not $0). */
function sumUsd(list: unknown): string {
  const vals = (Array.isArray(list) ? list : []).map((c: any) => Number(c?.amountUSD)).filter((n) => Number.isFinite(n));
  return vals.length ? String(vals.reduce((s, n) => s + n, 0)) : "";
}
const isChain = (id: number) => ASSET_CHAINS.some((c) => c.id === id);

const lifiQuoteMemo = new Map<string, { at: number; p: Promise<{ q: any; feeApplied: boolean; slow: boolean }> }>();

export async function GET(req: Request) {
  // Unauthenticated passthrough to a third party → bound per IP so it can't be used as an
  // amplifier against LI.FI (and so our own rate budget isn't burned).
  if (!rateLimit(`bridge:${callerIp(req)}`, 300)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";

  try {
    if (action === "tokens") {
      const chainId = Number(url.searchParams.get("chain"));
      if (!isChain(chainId)) return NextResponse.json({ error: "unsupported chain" }, { status: 400 });
      const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 42);
      const all = await tokensFor(chainId);
      let list = all;
      if (q) {
        list = all.filter((t) => t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || t.address.toLowerCase() === q);
        // EXACT symbol/address matches first - the client resolves an asset per chain by
        // exact symbol, so the exact hit must never fall outside the returned window.
        list = [...list].sort((a, b) => {
          const ax = Number(a.symbol.toLowerCase() === q || a.address.toLowerCase() === q);
          const bx = Number(b.symbol.toLowerCase() === q || b.address.toLowerCase() === q);
          return bx - ax;
        });
      }
      // (a chain's token list is the same for everybody and changes slowly: the CDN answers it)
      return NextResponse.json({ tokens: list.slice(0, 80), total: list.length }, { headers: list.length ? cdnHeaders(600, 86_400) : { "cache-control": "no-store" } });
    }

    if (action === "quote") {
      const p = url.searchParams;
      const fromChain = Number(p.get("fromChain"));
      const toChain = Number(p.get("toChain"));
      const fromToken = String(p.get("fromToken") || "");
      const toToken = String(p.get("toToken") || "");
      const fromAmount = String(p.get("fromAmount") || "");
      const fromAddress = String(p.get("fromAddress") || "");
      const toAddress = String(p.get("toAddress") || fromAddress);
      // Validate everything we forward - never proxy arbitrary params upstream.
      if (!isChain(fromChain) || !isChain(toChain)) return NextResponse.json({ error: "unsupported chain" }, { status: 400 });
      if (fromChain === toChain) return NextResponse.json({ error: "pick two different chains" }, { status: 400 });
      // Source must be EVM (that's the only wallet family the app can sign with); the
      // DESTINATION may be Solana/Sui/Bitcoin, whose token + address formats differ.
      const toMeta = assetChainById(toChain);
      // Source must be a chain we can actually SIGN on - EVM with a usable RPC. Some
      // LI.FI "EVM" chains are delivery-only (see DELIVERY_ONLY_EVM in lib/assets.ts).
      if (!canSendFrom(fromChain)) return NextResponse.json({ error: "that chain can only receive, not send" }, { status: 400 });
      if (!isAddr(fromToken)) return NextResponse.json({ error: "bad token" }, { status: 400 });
      if (!toToken || toToken.length > 64) return NextResponse.json({ error: "bad token" }, { status: 400 });
      if (!/^\d{1,40}$/.test(fromAmount) || fromAmount === "0") return NextResponse.json({ error: "bad amount" }, { status: 400 });
      if (!isAddr(fromAddress)) return NextResponse.json({ error: "bad address" }, { status: 400 });
      if (!isValidAddressFor(toMeta?.type, toAddress)) return NextResponse.json({ error: `bad destination address for ${toMeta?.name ?? "chain"}` }, { status: 400 });

      // The uniform platform bridge fee (NEXT_PUBLIC_BRIDGE_FEE_BPS) rides LI.FI's own integrator `fee` share, which lands in the
      // fee wallet the owner configures for that integrator at portal.li.fi (set to the "4444"
      // wallet). It only applies once LIFI_FEE_INTEGRATOR names a fee-configured integrator;
      // until then LI.FI answers code 1011, so we retry without the fee and bridging never breaks.
      // The owner's wallets bridge free (bridgeFeeWaived): to any address with the sender's own sign-in session,
      // else only owner -> owner (a quote spoofed with fromAddress=4444 can then only deliver to the owner).
      // LI.FI's own bridge and gas costs still apply.
      const feeWaived = bridgeFeeWaived(fromAddress, toAddress, sessionProves(await sessionFrom(req), fromAddress));
      const feeShare = lifiFeeShare(feeWaived);
      const feeIntegrator = lifiFeeIntegrator();
      const baseParams: Record<string, string> = {
        fromChain: String(fromChain), toChain: String(toChain),
        fromToken, toToken, fromAmount, fromAddress, toAddress,
      };
      const quoteLifi = async (extra: Record<string, string> = {}): Promise<{ q: any; feeApplied: boolean }> => {
        if (feeShare > 0 && feeIntegrator) {
          const withFee = new URLSearchParams({ ...baseParams, ...extra, integrator: feeIntegrator, fee: String(feeShare) });
          try {
            return { q: await lifi(`/quote?${withFee.toString()}`, 20_000), feeApplied: true };
          } catch (err: any) {
            // Only a fee-configuration refusal falls back; any other error is the real answer.
            if (!/not configured for collecting fees|1011|\bfee\b/i.test(String(err?.message ?? ""))) throw err;
          }
        }
        const plain = new URLSearchParams({ ...baseParams, ...extra, integrator: INTEGRATOR });
        return { q: await lifi(`/quote?${plain.toString()}`, 20_000), feeApplied: false };
      };
      // FAST FIRST (user rule 2026-11-02: "for the bridges, always go for the fast ones"): LI.FI's
      // FASTEST order with the bridges known to lag (SLOW_TOOLS - a 467 USDT BSC -> Arc payout via
      // Layerswap sat 15+ min while Across quoted ~1 s) excluded; a pick still slow by its own ETA is
      // re-asked without that bridge too. Only when nothing faster exists is a slow route returned,
      // flagged `slow` so the card warns before anyone signs.
      const slowOf = (r: { q: any }) => isSlowRoute(r.q?.tool, Number(r.q?.estimate?.executionDuration ?? 0));
      const noRoute = (err: any) => /no available quotes|no route|1002|not found/i.test(String(err?.message ?? ""));
      const quoteFast = async (): Promise<{ q: any; feeApplied: boolean; slow: boolean }> => {
        const deny = [...SLOW_TOOLS];
        try {
          const first = await quoteLifi({ order: "FASTEST", denyBridges: deny.join(",") });
          if (!slowOf(first)) return { ...first, slow: false };
          const again = await quoteLifi({ order: "FASTEST", denyBridges: [...deny, String(first.q?.tool ?? "")].join(",") }).catch(() => null);
          return again && !slowOf(again) ? { ...again, slow: false } : { ...first, slow: true };
        } catch (err) {
          if (!noRoute(err)) throw err;
        }
        const any = await quoteLifi({ order: "FASTEST" });
        return { ...any, slow: slowOf(any) };
      };
      // Identical quotes (same pair, amount and addresses: a re-render, a second tab, both panels, an amount typed back) share
      // one LI.FI call for 15 s. Keyless LI.FI allows 75 quotes / 2 h per IP, so a duplicate is a quote nobody else gets.
      const memoKey = `${new URLSearchParams(baseParams).toString()}&waived=${feeWaived}`;
      let memo = lifiQuoteMemo.get(memoKey);
      if (!memo || Date.now() - memo.at > 15_000) {
        memo = { at: Date.now(), p: quoteFast() };
        lifiQuoteMemo.set(memoKey, memo);
        memo.p.catch(() => lifiQuoteMemo.delete(memoKey));
        if (lifiQuoteMemo.size > 2_000) lifiQuoteMemo.delete(lifiQuoteMemo.keys().next().value!);
      }
      const { q, feeApplied, slow } = await memo.p;
      const e = q?.estimate ?? {};
      const tx = q?.transactionRequest ?? null;
      if (!tx?.to || !tx?.data) return NextResponse.json({ error: "no route available for this pair" }, { status: 404 });
      return NextResponse.json({
        tool: q?.tool ?? "",
        toolName: q?.toolDetails?.name ?? q?.tool ?? "",
        fromAmount: String(e.fromAmount ?? fromAmount),
        toAmount: String(e.toAmount ?? "0"),
        toAmountMin: String(e.toAmountMin ?? "0"),
        executionDuration: Number(e.executionDuration ?? 0),
        // Only a slow bridge could carry it (see quoteFast): the card warns before signing.
        slow: !!slow,
        approvalAddress: String(e.approvalAddress ?? ""),
        // EVERY entry, not the first: a route carries several (measured 2026-10-16, Base->zkSync
        // via Layerswap: "LIFI Fixed Fee" $0.13 + "LayerSwap fee" $0.41 - [0] alone showed a quarter).
        gasCostUSD: sumUsd(e.gasCosts),
        feeCostUSD: sumUsd(e.feeCosts),
        fromAmountUSD: String(e.fromAmountUSD ?? ""),
        toAmountUSD: String(e.toAmountUSD ?? ""),
        // The uniform platform fee, when it was actually applied (LI.FI took its integrator share).
        // 0 bps when the fee integrator isn't configured yet, so the UI shows no fee line.
        platformFeeBps: feeApplied ? bridgeFeeBps() : 0,
        platformFeeUSD: feeApplied && e.fromAmountUSD ? String((Number(e.fromAmountUSD) * (bridgeFeeBps() / 10_000)).toFixed(4)) : "",
        feeWaived,
        tx: { to: String(tx.to), data: String(tx.data), value: String(tx.value ?? "0"), chainId: Number(tx.chainId ?? fromChain) },
      });
    }

    if (action === "status") {
      // A sent transfer's delivery, from LI.FI /status (works for every underlying bridge). The card
      // and the history poll this until DONE / FAILED, so a transfer never reads "sending" forever.
      const txHash = String(url.searchParams.get("txHash") || "");
      const fromChain = Number(url.searchParams.get("fromChain"));
      const toChain = Number(url.searchParams.get("toChain"));
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return NextResponse.json({ error: "bad tx hash" }, { status: 400 });
      if (!isChain(fromChain) || !isChain(toChain)) return NextResponse.json({ error: "unsupported chain" }, { status: 400 });
      const qs = new URLSearchParams({ txHash, fromChain: String(fromChain), toChain: String(toChain) });
      let j: any;
      try { j = await lifi(`/status?${qs.toString()}`, 12_000); }
      catch (e: any) {
        // Right after sending, LI.FI answers 404 "not found" until it indexes the tx: that is
        // "still pending", not an error.
        if (/not.?found|1003|404/i.test(String(e?.message ?? ""))) return NextResponse.json({ status: "NOT_FOUND" });
        throw e;
      }
      return NextResponse.json({
        status: String(j?.status ?? "NOT_FOUND"), substatus: j?.substatus ? String(j.substatus) : undefined,
        substatusMessage: j?.substatusMessage ? String(j.substatusMessage).slice(0, 200) : undefined,
        receiving: j?.receiving?.txHash ? { txHash: String(j.receiving.txHash) } : undefined,
      }, { headers: { "cache-control": "no-store" } });
    }

    if (action === "token") {
      // Resolve a pasted token address to its metadata (symbol/decimals/name) so the picker can
      // offer it. The route-existence check is done by the client with the normal quote paths
      // ("untested is not clean" — only a token that actually quotes is ever offered).
      const chainId = Number(url.searchParams.get("chain"));
      const addr = String(url.searchParams.get("token") || "").trim();
      if (!Number.isFinite(chainId) || chainId <= 0) return NextResponse.json({ error: "bad chain" }, { status: 400 });
      if (!isTokenAddressForChain(chainId, addr)) return NextResponse.json({ error: "that doesn't look like a token address on this chain" }, { status: 400 });
      const token = await resolveToken(chainId, addr);
      if (!token) return NextResponse.json({ error: "no token found at that address" }, { status: 404 });
      return NextResponse.json({ token }, { headers: cdnHeaders(600, 86_400) });
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "bridge failed" }, { status: e?.status ?? 502 });
  }
}

// Wallet balances for "pick from what you hold". POST so the owner address travels in the body,
// never the URL (addresses are public, but the URL is the wrong place for them). Read-only.
export async function POST(req: Request) {
  if (!rateLimit(`bridgebal:${callerIp(req)}`, 120)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  let b: any;
  try { b = await readJsonCapped(req, 16_384); } catch { return NextResponse.json({ error: "bad body" }, { status: 400 }); }
  if (b && typeof b === "object" && b.action === "pending") {
    // A wallet's unfinished transfers, from LI.FI's and Relay's own records (lib/server/bridgePending.ts).
    try {
      const { bridgePending } = await import("@/lib/server/bridgePending");
      return NextResponse.json(await bridgePending({ wallet: b.wallet }), { headers: { "cache-control": "no-store" } });
    } catch (e: any) {
      return NextResponse.json({ error: e?.message ?? "pending lookup failed" }, { status: e?.status ?? 502 });
    }
  }
  if (!b || typeof b !== "object" || b.action !== "balances") return NextResponse.json({ error: "unknown action" }, { status: 400 });
  try {
    const { bridgeBalances } = await import("@/lib/server/bridgeBalances");
    const balances = await bridgeBalances({
      owner: typeof b.owner === "string" ? b.owner : undefined,
      solOwner: typeof b.solOwner === "string" ? b.solOwner : undefined,
      chains: Array.isArray(b.chains) ? b.chains.map((n: unknown) => Number(n)) : [],
      extra: Array.isArray(b.extra) ? b.extra : [],
    });
    return NextResponse.json({ balances }, { headers: { "cache-control": "no-store" } });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "balances failed" }, { status: e?.status ?? 502 });
  }
}
