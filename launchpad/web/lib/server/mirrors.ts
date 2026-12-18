import "server-only";
// Live state of every listed mirror (lib/mirrors.ts), read from the chains themselves: the market
// price of the real token, the RESERVE locked in its vault (Solana, Robinhood Chain or BNB Chain), the mirror
// SUPPLY on Arc, the desk's inventory, and both multipliers (the real token's and the mirror's), so
// a mirror that has fallen behind a dividend or split shows it. Reserve vs supply is the proof each
// mirror is backed 1:1; it is read, never computed from our records. A failed read is null (a dash).
import { realStockPrices } from "@/lib/server/stockQuotes";
import { createPublicClient, fallback, http, type Address } from "viem";
import { MIRROR_EVM_SOURCES, isEvmSource, type MirrorEvmSource, mirrorDeploymentFor, mirrorDeskAbi, mirrorKeeperAbi, mirrorOracleAbi, type MirrorDeployment, type MirrorStock } from "@/lib/mirrors";

const SOL_RPC = {
  mainnet: [process.env.SOLANA_RPC_URL, "https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"].filter(Boolean) as string[],
  devnet: ["https://api.devnet.solana.com"],
};
const ARC_RPC: Record<number, string> = {
  5042: process.env.ARC_RPC_URL || "https://rpc.mainnet.arc.io",
  5042002: process.env.ARC_TESTNET_RPC_URL || "https://rpc.drpc.testnet.arc.io",
};
/** Arc reads: every readContract folds into Multicall3 (canonical on Arc), so a board of 49 mirrors
 *  costs a handful of calls instead of ~300 - the public RPC rate-limits bursts and a refused read
 *  became a blank row. Falls back across hosts. */
const arcClients = new Map<number, ReturnType<typeof createPublicClient>>();
function arcClient(chainId: number) {
  let c = arcClients.get(chainId);
  if (!c) {
    // a refusing host (429) is skipped at once, never retried with backoff first: that cost the quotes ~1.2 s each
    // (measured from Fly 2026-10-30: Tenderly's public gateway answers 429 to every call)
    const hosts = [ARC_RPC[chainId], ...(chainId === 5042 ? ["https://rpc.mainnet.arc.io", "https://arc.drpc.org"] : [])].filter((h, k, a) => h && a.indexOf(h) === k);
    c = createPublicClient({ batch: { multicall: { wait: 16 } }, transport: fallback(hosts.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
    arcClients.set(chainId, c);
  }
  return c;
}

const RH_MAINNET_RPC = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TTL_MS = 30_000;

export interface MirrorRow {
  token: string;
  symbol: string;
  priceUsd: number | null;
  /** The real token's dividend/split multiplier right now (1 when it has none). */
  multiplier: number | null;
  /** The mirror's synced multiplier on Arc. Behind the real one = a sync is due. */
  mirrorMultiplier: number | null;
  /** Raw units locked in the vault on the home chain. */
  reserve: string | null;
  /** Raw mirror units on Arc. */
  supply: string | null;
  /** Raw mirror units the desk can sell right now. */
  deskInventory: string | null;
  /** USD per whole RAW token (what one mirror unit is worth): the share price x the multiplier.
   *  This is what the on-chain oracle carries. */
  rawPriceUsd: number | null;
  /** The real-market price per share (CNBC) the on-chain price follows, and how far the home-chain
   *  pool (KyberSwap) sits from it, in bps. EVM stocks only; null = unknown. */
  marketUsd?: number | null;
  venueDevBps?: number | null;
  /** The MirrorOracle price on Arc (USD per whole raw token), its source time (s) and whether it's
   *  usable (fresh, not frozen). Null where no oracle is deployed. */
  oraclePriceUsd: number | null;
  oracleAt: number | null;
  oracleFresh: boolean | null;
  /** USDC (6 dp) the desk may still trade in this mirror right now (its rate limits). */
  tradable: string | null;
  /** Its Uni/USDC Uniswap v4 pool vs the oracle (bps; + = above), when the keeper runs one. */
  poolDeviationBps: number | null;
}

export interface MirrorBoard {
  chainId: number;
  at: number;
  testnet: boolean;
  desk: string;
  /** USDC (6 dp) the desk holds for buying mirrors back. */
  deskUsdc: string | null;
  rows: MirrorRow[];
}

const erc20 = [
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "uiMultiplier", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

async function solRpc<T>(cluster: "mainnet" | "devnet", method: string, params: unknown[]): Promise<T | null> {
  for (const url of SOL_RPC[cluster]) {
    const j = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    })
      .then((r) => r.json())
      .catch(() => null);
    if (j && !j.error) return j.result as T;
  }
  return null;
}

/** Jupiter prices, retried through the free tier's 429s (status or body); null when unreadable. */
async function jupPrices(mints: string[]): Promise<Record<string, { usdPrice?: number }> | null> {
  if (!mints.length) return {};
  const key = process.env.JUPITER_API_KEY;
  const url = `${key ? "https://api.jup.ag" : "https://lite-api.jup.ag"}/price/v3?ids=${mints.join(",")}`;
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { cache: "no-store", headers: key ? { "x-api-key": key } : {}, signal: AbortSignal.timeout(8000) }).catch(() => null);
    const j = r ? ((await r.json().catch(() => null)) as (Record<string, { usdPrice?: number }> & { code?: number }) | null) : null;
    if (r?.ok && j && j.code !== 429) return j;
    if (!(r?.status === 429 || j?.code === 429)) return null;
    await new Promise((res) => setTimeout(res, 400 * 2 ** i));
  }
  return null;
}

/** EVM-source token prices (Robinhood Stock Tokens, BNB bStocks): KyberSwap's dollar value of a
 *  1-token route on that chain (no price API there), per RAW token. */
async function kyberPrices(src: MirrorEvmSource, tokens: { address: string; decimals: number }[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ev = MIRROR_EVM_SOURCES[src];
  const one = async (t: { address: string; decimals: number }) => {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`https://aggregator-api.kyberswap.com/${ev.kyber}/api/v1/routes?tokenIn=${t.address}&tokenOut=${ev.dollar}&amountIn=${10n ** BigInt(t.decimals)}`, {
        headers: { "x-client-id": "unipad" },
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      // KyberSwap rate-limits bursts (429): back off and retry rather than report no price
      if (!r || r.status === 429 || r.status >= 500) { await new Promise((res) => setTimeout(res, 600 * 2 ** i)); continue; }
      const j = r.ok ? ((await r.json().catch(() => null)) as { data?: { routeSummary?: { amountOut?: string } } } | null) : null;
      const o = j?.data?.routeSummary?.amountOut;
      if (o && /^\d+$/.test(o)) out.set(t.address.toLowerCase(), Number(o) / 10 ** ev.dollarDecimals);
      return;
    }
  };
  for (let i = 0; i < tokens.length; i += 8) await Promise.all(tokens.slice(i, i + 8).map(one)); // 8 at a time
  return out;
}

/** Solana mints' scaled-UI multiplier in force now (mainnet: the real mints). */
async function solMultipliers(stocks: MirrorStock[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const scaled = stocks.filter((s) => s.scaled);
  if (!scaled.length) return out;
  const r = await solRpc<{ value: ({ data: { parsed?: { info?: { extensions?: { extension: string; state?: { multiplier?: string; newMultiplier?: string; newMultiplierEffectiveTimestamp?: number } }[] } } } } | null)[] }>(
    "mainnet",
    "getMultipleAccounts",
    [scaled.map((s) => s.priceToken), { encoding: "jsonParsed" }],
  );
  const now = Math.floor(Date.now() / 1000);
  r?.value.forEach((acc, i) => {
    const e = acc?.data?.parsed?.info?.extensions?.find((x) => x.extension === "scaledUiAmountConfig")?.state;
    if (!e) return;
    const m = e.newMultiplierEffectiveTimestamp && now >= e.newMultiplierEffectiveTimestamp ? e.newMultiplier : e.multiplier;
    const n = Number(m);
    if (n > 0) out.set(scaled[i].priceToken, n);
  });
  return out;
}

/** The vault PDA's associated token account for each mint, derived with the program's own seeds. */
async function solVaultAccounts(program: string, stocks: MirrorStock[]): Promise<string[]> {
  const { address, getAddressEncoder, getProgramDerivedAddress } = await import("@solana/kit");
  const enc = getAddressEncoder();
  const [vault] = await getProgramDerivedAddress({ programAddress: address(program), seeds: [new TextEncoder().encode("vault")] });
  return Promise.all(
    stocks.map(async (s) =>
      (await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(vault), enc.encode(address(s.tokenProgram!)), enc.encode(address(s.vaultToken))] }))[0],
    ),
  );
}

async function solanaReserves(dep: MirrorDeployment, stocks: MirrorStock[]): Promise<(string | null)[]> {
  const res = dep.reserves.solana;
  if (!res?.program || !stocks.length) return stocks.map(() => null);
  const accts = await solVaultAccounts(res.program, stocks);
  const r = await solRpc<{ value: ({ data: [string, string] } | null)[] }>(res.cluster ?? "mainnet", "getMultipleAccounts", [accts, { encoding: "base64" }]);
  return stocks.map((_, i) => {
    if (r === null) return null;
    const v = r.value?.[i];
    if (!v) return "0";
    const b = Buffer.from(v.data[0], "base64");
    return b.length >= 72 ? b.readBigUInt64LE(64).toString() : null;
  });
}

async function evmReserves(dep: MirrorDeployment, src: MirrorEvmSource, stocks: MirrorStock[]): Promise<(string | null)[]> {
  const res = dep.reserves[src];
  if (!res?.vault || !stocks.length) return stocks.map(() => null);
  const c = createPublicClient({ transport: http(res.rpc || (src === "robinhood" ? RH_MAINNET_RPC : MIRROR_EVM_SOURCES[src].rpc)) });
  return Promise.all(
    stocks.map((s) =>
      c.readContract({ address: s.vaultToken as Address, abi: erc20, functionName: "balanceOf", args: [res.vault as Address] }).then((v) => v.toString()).catch(() => null),
    ),
  );
}

/** The real EVM tokens' uiMultiplier() on mainnet (Robinhood Stock Tokens and bStocks both carry it). */
async function evmMultipliers(src: MirrorEvmSource, stocks: MirrorStock[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const c = createPublicClient({ transport: http(src === "robinhood" ? RH_MAINNET_RPC : MIRROR_EVM_SOURCES[src].rpc) });
  await Promise.all(
    stocks.map((s) =>
      c.readContract({ address: s.priceToken as Address, abi: erc20, functionName: "uiMultiplier" })
        .then((v) => out.set(s.priceToken.toLowerCase(), Number(v) / 1e18))
        .catch(() => undefined),
    ),
  );
  return out;
}

const cache = new Map<number, { at: number; board: Promise<MirrorBoard> }>();

async function read(chainId: number): Promise<MirrorBoard> {
  const dep = mirrorDeploymentFor(chainId);
  if (!dep) throw Object.assign(new Error("No mirrors on that chain."), { status: 404, expose: true });
  const client = arcClient(chainId);
  const sol = dep.stocks.filter((s) => s.source === "solana");
  const evm = (Object.keys(MIRROR_EVM_SOURCES) as MirrorEvmSource[]).map((src) => ({ src, stocks: dep.stocks.filter((s) => s.source === src) })).filter((x) => x.stocks.length);
  const evmReads = Promise.all(
    evm.map(({ src, stocks }) =>
      Promise.all([
        kyberPrices(src, stocks.map((s) => ({ address: s.priceToken, decimals: s.decimals }))).catch(() => new Map<string, number>()),
        evmMultipliers(src, stocks).catch(() => new Map<string, number>()),
        evmReserves(dep, src, stocks).catch(() => stocks.map(() => null)),
      ]),
    ),
  );

  const [jp, evmOut, sm, solRes, arcReads, deskUsdc, mkt] = await Promise.all([
    jupPrices(sol.map((s) => s.priceToken)),
    evmReads,
    solMultipliers(sol).catch(() => new Map<string, number>()),
    solanaReserves(dep, sol).catch(() => sol.map(() => null)),
    Promise.all(
      dep.stocks.map((s) =>
        Promise.all([
          client.readContract({ address: s.token, abi: erc20, functionName: "totalSupply" }).catch(() => null),
          client.readContract({ address: s.token, abi: erc20, functionName: "balanceOf", args: [dep.desk] }).catch(() => null),
          client.readContract({ address: s.token, abi: erc20, functionName: "uiMultiplier" }).catch(() => null),
        ]),
      ),
    ),
    client.readContract({ address: dep.usdc, abi: erc20, functionName: "balanceOf", args: [dep.desk] }).catch(() => null),
    realStockPrices(dep.stocks.filter((s) => isEvmSource(s.source)).map((s) => s.symbol)).catch(() => new Map<string, number>()),
  ]);
  const chainReads = await Promise.all(
    dep.stocks.map((s) =>
      Promise.all([
        dep.oracle ? client.readContract({ address: dep.oracle, abi: mirrorOracleAbi, functionName: "priceOf", args: [s.token] }).catch(() => null) : null,
        dep.oracle ? client.readContract({ address: dep.desk, abi: mirrorDeskAbi, functionName: "tradable", args: [s.token] }).catch(() => null) : null,
        dep.keeper
          ? client
              .readContract({ address: dep.keeper, abi: mirrorKeeperAbi, functionName: "marketOf", args: [s.token] })
              .then(([, , listed]) => (listed ? client.readContract({ address: dep.keeper!, abi: mirrorKeeperAbi, functionName: "deviationBps", args: [s.token] }) : null))
              .catch(() => null)
          : null,
      ]),
    ),
  );
  const reserveOf = new Map<string, string | null>();
  sol.forEach((s, i) => reserveOf.set(s.token, solRes[i]));
  const kp = new Map<string, number>(), rm = new Map<string, number>();
  evm.forEach(({ stocks }, j) => {
    const [prices, mults, reserves] = evmOut[j];
    prices.forEach((v, k) => kp.set(k, v));
    mults.forEach((v, k) => rm.set(k, v));
    stocks.forEach((s, i) => reserveOf.set(s.token, reserves[i]));
  });

  return {
    chainId,
    at: Date.now(),
    testnet: dep.testnet,
    desk: dep.desk,
    deskUsdc: deskUsdc === null ? null : deskUsdc.toString(),
    rows: dep.stocks.map((s, i) => {
      const [supply, inv, mm] = arcReads[i];
      const priceUsd = s.source === "solana" ? (typeof jp?.[s.priceToken]?.usdPrice === "number" ? jp[s.priceToken].usdPrice! : null) : (kp.get(s.priceToken.toLowerCase()) ?? null);
      const multiplier = s.source === "solana" ? (s.scaled ? (sm.get(s.priceToken) ?? null) : 1) : (rm.get(s.priceToken.toLowerCase()) ?? null);
      // Jupiter prices a scaled-UI token per SHARE; a raw unit is `multiplier` shares (measured on
      // AAPLx: $343.18 x 1.00327 = what a route pays per raw token). Kyber's is per raw token already.
      // EVM stocks follow the REAL market (owner 2026-10-29): CNBC per share x the token's multiplier is
      // the price per raw token; the Kyber pool price is kept only to show how far the venue sits off.
      const market = isEvmSource(s.source) ? (mkt.get(s.symbol.toUpperCase()) ?? null) : null;
      const venueRaw = s.source === "solana" && s.scaled ? (priceUsd === null || multiplier === null ? null : priceUsd * multiplier) : priceUsd;
      const rawPriceUsd = market !== null ? market * (multiplier ?? 1) : venueRaw;
      const venueDevBps = market !== null && venueRaw !== null ? Math.round((venueRaw / (market * (multiplier ?? 1)) - 1) * 10_000) : null;
      const [op, tradable, dev] = chainReads[i];
      return {
        token: s.token,
        symbol: s.symbol,
        priceUsd: market !== null ? market * (multiplier ?? 1) : priceUsd,
        multiplier,
        mirrorMultiplier: mm === null ? null : Number(mm) / 1e18,
        reserve: reserveOf.get(s.token) ?? null,
        supply: supply === null ? null : supply.toString(),
        deskInventory: inv === null ? null : inv.toString(),
        rawPriceUsd,
        marketUsd: market,
        venueDevBps,
        oraclePriceUsd: op ? Number(op[0]) / 1e8 : null,
        oracleAt: op ? Number(op[1]) : null,
        oracleFresh: op ? op[2] : null,
        tradable: tradable === null ? null : tradable.toString(),
        poolDeviationBps: dev === null ? null : Number(dev),
      };
    }),
  };
}

/** Live prices (owner 2026-10-30: "prices need to be changing live"): a board is re-read every BOARD_LIVE_MS, and a
 *  request never waits for it: the last good board answers at once while the next one loads in the background. */
const BOARD_LIVE_MS = 8_000;
const lastGood = new Map<number, MirrorBoard>();
const loading = new Set<number>();
export function mirrorBoard(chainId: number): Promise<MirrorBoard> {
  const hit = cache.get(chainId);
  if (hit && Date.now() - hit.at < BOARD_LIVE_MS) return hit.board;
  const prev = lastGood.get(chainId);
  if (prev && Date.now() - (hit?.at ?? 0) < TTL_MS * 10) {
    if (!loading.has(chainId)) {
      loading.add(chainId);
      const next = read(chainId);
      next.then((b) => { lastGood.set(chainId, b); cache.set(chainId, { at: Date.now(), board: next }); }).catch(() => {}).finally(() => loading.delete(chainId));
    }
    return Promise.resolve(prev);
  }
  const board = read(chainId);
  cache.set(chainId, { at: Date.now(), board });
  board.then((b) => lastGood.set(chainId, b)).catch(() => cache.delete(chainId));
  return board;
}

/** The board for DISPLAY (the /api/mirror/board route): after a quiet spell the strict cache above is cold and the first
 *  visitor waited ~2.4 s for every venue to be read. Here the last good board (up to 30 min old) answers at once while a
 *  fresh one loads; the page polls every 8 s, so the next poll shows it. Trading and pricing paths keep mirrorBoard(). */
const DISPLAY_STALE_MS = 30 * 60_000;
const lastGoodAt = new Map<number, number>();
export function mirrorBoardForDisplay(chainId: number): Promise<MirrorBoard> {
  const prev = lastGood.get(chainId);
  const fresh = mirrorBoard(chainId);
  fresh.then(() => lastGoodAt.set(chainId, Date.now())).catch(() => {});
  if (prev && Date.now() - (lastGoodAt.get(chainId) ?? 0) < DISPLAY_STALE_MS) return Promise.resolve(prev);
  return fresh;
}

/** USD per whole raw token of a Uni mirror from Arc's oracle ONLY, when fresh (set, not frozen, within its heartbeat);
 *  null otherwise. What the instant routes price against: never a venue price (a route trades on that venue, so it
 *  would be checked against itself: audit 2026-10-30 N1/M1). */
/** Robinhood Chain RPC hosts, in order: the public RPC rate-limits shared IPs (Fly), so instant routes fall back. */
export const RH_RPC_HOSTS = ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com"];

export async function mirrorOracleUsd(chainId: number, token: string): Promise<number | null> {
  const dep = mirrorDeploymentFor(chainId);
  if (!dep?.oracle) return null;
  // Arc mainnet: checked on demand (lib/server/oracleOnDemand.ts): the on-chain price when current, else the live
  // market price both real sources confirm, pushed on chain in the background. Never depends on an always-on keeper.
  if (chainId === 5042 && !dep.testnet) return (await import("./oracleOnDemand")).priceOnDemand(token);
  const r = await arcClient(chainId).readContract({ address: dep.oracle, abi: mirrorOracleAbi, functionName: "priceOf", args: [token as Address] }).catch(() => null);
  return r && r[2] && r[0] > 0n ? Number(r[0]) / 1e8 : null;
}

/** USD per whole raw token of a Uni mirror: Arc's own oracle price when fresh, else the board's
 *  live market price (the same number the oracle carries). null when neither is readable. */
export async function mirrorUsd(chainId: number, token: string): Promise<number | null> {
  const dep = mirrorDeploymentFor(chainId);
  if (!dep) return null;
  if (dep.oracle) {
    const client = arcClient(chainId);
    const r = await client.readContract({ address: dep.oracle, abi: mirrorOracleAbi, functionName: "priceOf", args: [token as Address] }).catch(() => null);
    if (r && r[2] && r[0] > 0n) return Number(r[0]) / 1e8;
  }
  const row = (await mirrorBoard(chainId).catch(() => null))?.rows.find((x) => x.token.toLowerCase() === token.toLowerCase());
  return row?.rawPriceUsd ?? null;
}

/** USD per whole RAW token for every mirror the EVM mainnet deploy lists (lib/mirrorsDeploy.ts
 *  plannedAssets), from the live market each restocks in: the limits and first on-chain prices the
 *  /owner deploy sends. Fresh for 60 s; after that the last good answer is served at once while a refresh runs
 *  (a cold read takes 12-14 s, so nobody waits on it once the server has one; the warmer asks every 45 s). */
let planCache: { at: number; v: Promise<Record<string, number>> } | null = null;
let planGood: Record<string, number> | null = null;
export function mirrorPlanPrices(): Promise<Record<string, number>> {
  if (planCache && Date.now() - planCache.at < 60_000) return planGood ? Promise.resolve(planGood) : planCache.v;
  const v = (async () => {
    const { plannedAssets } = await import("@/lib/mirrorsDeploy");
    const rows = plannedAssets();
    const out: Record<string, number> = {};
    for (const src of Object.keys(MIRROR_EVM_SOURCES) as MirrorEvmSource[]) {
      const mine = rows.filter((r) => r.source === src);
      // the real market first (per share; a raw token is within ~0.5% of a share), the pool as fallback
      const [m, real] = await Promise.all([kyberPrices(src, mine.map((r) => ({ address: r.underlying, decimals: r.decimals }))), realStockPrices(mine.map((r) => r.symbol)).catch(() => new Map<string, number>())]);
      for (const r of mine) {
        const p = real.get(r.symbol.toUpperCase()) ?? m.get(r.underlying.toLowerCase());
        if (p && p > 0) out[r.symbol] = p;
      }
    }
    if (Object.keys(out).length) planGood = out;
    return out;
  })();
  planCache = { at: Date.now(), v };
  v.catch(() => (planCache = null));
  return planGood ? Promise.resolve(planGood) : v;
}
