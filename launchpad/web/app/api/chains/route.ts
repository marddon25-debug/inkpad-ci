import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { CHAINS } from "@/lib/chains";
import { listTokens } from "@/lib/server/read";
import { isMoveChain, listMove } from "@/lib/server/moveRead";
import { clientsFor } from "@/lib/server/client";
import { isUnread, UNREAD_QUOTE_USD } from "@/lib/unread";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// One call that summarises EVERY launchpad this deployment serves - the directory page
// renders all of them without firing one request per chain. Each chain is summarised
// independently and a dead RPC degrades to `live: false` instead of failing the payload.

export interface ChainSummary {
  key: string;
  label: string;
  chainId: number;
  color: string;
  accent2: string;
  nativeSymbol: string;
  baseSymbol: string;
  note: string;
  dex: string;
  explorer?: string;
  launchpad: string;
  /** Sui/Aptos: the network name ("testnet"); they have no EVM chain id (the config carries 0). */
  network?: string;
  presale: boolean; // presales available (vault deployed on this chain)
  live: boolean; // the RPC answered
  tokens: number;
  mcapUsd: number;
  /**
   * THE SAME TOTAL IN THE QUOTE ASSET'S OWN UNITS, PLUS ITS UNIT, PLUS WHAT DID NOT READ.
   *
   * `mcapUsd` is a sum of `<quote units> * <the quote asset's USD price>` over every launch
   * here, so it is unfounded the moment ONE row in it is - and with CoinGecko refused every
   * row is, because `lib/server/prices.ts` serves a fixed anchor and the product cannot say
   * so. The directory printed "$27.5K" per chain and a grand total across all of them off
   * that constant. These three fields are what let the card print what was actually read.
   *
   * `quoteSymbol` is "" when this chain's launches do not share ONE quote asset: there is
   * then no unit to fall back to and the figure is withheld rather than mislabelled.
   * `unread` uses the shared vocabulary (lib/unread.ts) so the client needs no second table.
   */
  mcapBase: number;
  quoteSymbol: string;
  unread: string[];
  graduated: number;
  topSymbols: string[]; // a few tickers, for the card
}

const CHAIN_BUDGET_MS = 6000;

/** Resolve `p`, or `fallback` if it rejects or misses the budget. Never rejects, so one
 *  bad chain cannot fail (or stall) the directory for the others. */
function withBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((r) => { timer = setTimeout(() => r(fallback), ms); }),
  ]).finally(() => clearTimeout(timer!));
}

// The same answer for every visitor, so it is computed at most once per FRESH_MS per server
// (one flight, joined by every caller) and a copy up to STALE_MS old is served at once while one
// background refresh runs. Self-hosted (Fly) there is no CDN in front to absorb repeats: the
// /chains directory and UniPad's hub both read this on every visit.
const FRESH_MS = 30_000;
const STALE_MS = 300_000;
let memo: { at: number; chains: ChainSummary[] } | null = null;
let flight: Promise<ChainSummary[]> | null = null;
function refresh(): Promise<ChainSummary[]> {
  flight ??= summarise()
    // A cold scan that missed its budget with no last good copy is stored already STALE, so
    // the very next visitor gets it at once AND starts the refresh that fills it in.
    .then((chains) => { memo = { at: Date.now() - (coldMiss.size ? FRESH_MS : 0), chains }; return chains; })
    .finally(() => { flight = null; });
  return flight;
}

async function getUncached(req: Request) {
  // This fans out across every configured chain. Bound cold-cache abuse so one caller
  // cannot turn the directory endpoint into an RPC multiplier.
  if (!rateLimit(`chains:${callerIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  const age = memo ? Date.now() - memo.at : Infinity;
  let chains: ChainSummary[];
  if (memo && age < FRESH_MS) chains = memo.chains;
  else if (memo && age < STALE_MS) { chains = memo.chains; void refresh().catch(() => {}); }
  else chains = await refresh();
  return NextResponse.json({ chains }, { headers: cdnHeaders(30, 300) });
}

/** Per chain, the last summary whose token scan actually answered. */
const lastGood = new Map<string, ChainSummary>();
/** Chains whose scan missed in the latest run with nothing to fall back to. */
const coldMiss = new Set<string>();

async function summarise(): Promise<ChainSummary[]> {
  return Promise.all(
    CHAINS.map(async (c): Promise<ChainSummary> => {
      const shell = {
        key: c.key, label: c.label, chainId: c.chainId, color: c.color, accent2: c.accent2,
        nativeSymbol: c.nativeSymbol, baseSymbol: c.baseSymbol, note: c.note, dex: c.dex,
        explorer: c.explorer, launchpad: c.contracts.launchpad, presale: !!c.contracts.presaleVault,
        ...(c.move ? { network: c.move.network } : {}),
      };
      // Move (Sui/Aptos) launchpads are read through their own JSON-RPC (lib/server/moveRead),
      // never the EVM/viem path: their entries carry an empty EVM `contracts` + chainId 0, so the
      // EVM summary below reads nothing and would print a live Move launchpad as dead. listMove
      // returns the same TokenSummary shape, so every reduction below is identical; a non-empty
      // read (there is always the one bonding-curve token) is what marks the chain live.
      let list: Awaited<ReturnType<typeof listTokens>>;
      let live: boolean;
      let answered = false; // the EVM token scan returned (Move chains keep their own rule)
      if (isMoveChain(c.key)) {
        list = await withBudget(listMove(c.key), CHAIN_BUDGET_MS, [] as Awaited<ReturnType<typeof listMove>>);
        live = list.length > 0;
      } else {
        // EVERY leg is bounded. listTokens fans out per-token reads, so one hung RPC used to
        // hold the whole directory open behind it - the race below only covered the block
        // probe. A chain that misses its budget degrades to "offline" instead of blocking
        // the eight that answered.
        const [evmList, block] = await Promise.all([
          withBudget<Awaited<ReturnType<typeof listTokens>> | null>(listTokens(c.key), CHAIN_BUDGET_MS, null),
          withBudget(
            clientsFor(c.key).publicClient.getBlockNumber().then(() => true),
            CHAIN_BUDGET_MS,
            false,
          ),
        ]);
        // Probed directly: an empty token list is a legitimate state for a fresh chain,
        // so "no tokens" must not be mistaken for "network down" (or vice versa).
        live = block;
        // A token scan that missed its budget (or threw) is UNREAD, not "0 tokens": the cold
        // read of 2026-10-16 printed Robinhood/BNB/Monad as live with 0 tokens for 5 minutes.
        // Serve this chain's last good figures instead (the scan keeps warming behind it).
        const prev = evmList === null ? lastGood.get(c.key) : undefined;
        if (evmList === null && !prev) coldMiss.add(c.key); else coldMiss.delete(c.key);
        if (prev) return { ...prev, live };
        list = evmList ?? [];
        answered = evmList !== null;
      }
      const quotes = new Set(list.map((t) => t.quoteSymbol).filter(Boolean));
      const summary: ChainSummary = {
        ...shell,
        live,
        tokens: list.length,
        graduated: list.filter((t) => t.graduated).length,
        mcapUsd: list.reduce((s, t) => s + (t.mcapUsd || 0), 0),
        mcapBase: list.reduce((s, t) => s + (t.mcapBase || 0), 0),
        quoteSymbol: quotes.size === 1 ? [...quotes][0] : "",
        // ONE row resting on the anchor makes the SUM rest on it. There is no partially
        // founded total, so this is `some`, not `every`.
        unread: list.some((t) => isUnread(t, UNREAD_QUOTE_USD)) ? [UNREAD_QUOTE_USD] : [],
        topSymbols: [...list].sort((a, b) => (b.mcapUsd || 0) - (a.mcapUsd || 0)).slice(0, 4).map((t) => t.symbol),
      };
      if (answered) lastGood.set(c.key, summary);
      return summary;
    }),
  );
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 30000, 600000, (r) => getUncached(r));
}
