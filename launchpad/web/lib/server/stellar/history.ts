import "server-only";
// Server side of the Stellar history: the indexer (lib/stellar/indexer.ts) over durable KV, plus
// the answers the API routes give. Every answer says how complete it is: `partial` when the index
// began after the token launched or lost a range to the RPC's window, `syncError` when this
// refresh could not reach the RPC (the stored history is still served, marked stale). On-chain
// balances that could not be read are `null`, never 0.
import { kvMutate, kvRead } from "@/lib/server/kv";
import { stellarLive, type StellarConfig } from "@/lib/chains";
import { StellarRpc, rpcUrlsFor } from "@/lib/stellar/rpc";
import { readLatestMarkets, readMarket, readTokenBalances, tokenTotalSupply } from "@/lib/stellar/pad";
import { holdersKey, padStreamKey, syncPad, syncToken, tradesKey, type IndexDeps } from "@/lib/stellar/indexer";
import { emptyHolders, emptyStream, emptyTrades, holdersPartial, topHolders, tradesComplete, type Gap, type HoldersBlob, type Stream, type TradesBlob } from "@/lib/stellar/history";
import { mcapXlm, priceXlm, progressBps, TOTAL_SUPPLY } from "@/lib/stellar/curve";
import { jsonSafe, type StlMarketView } from "@/lib/stellar/codec";

const store: IndexDeps["store"] = {
  read: (key, empty) => kvRead(key, empty),
  mutate: (key, empty, apply) => kvMutate(key, empty, apply),
};
// Server reads answer a page request: shorter per-attempt timeouts and one lap of retries, so a
// struggling RPC costs seconds (and is reported as syncError), not a minute.
const serverRpcs = new Map<string, StellarRpc>();
function rpcFor(cfg: StellarConfig): StellarRpc {
  let r = serverRpcs.get(cfg.key);
  if (!r) {
    const urls = rpcUrlsFor(cfg);
    r = new StellarRpc(urls, { timeoutMs: 6_000, attempts: urls.length + 1, backoffMs: 250 });
    serverRpcs.set(cfg.key, r);
  }
  return r;
}
const deps = (cfg: StellarConfig): IndexDeps => ({ rpc: rpcFor(cfg), store });

const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);

// One refresh per chain (or token) every few seconds per instance: polling pages share it, and a
// caller arriving while one runs waits for it (so holders never read before trades are indexed).
const fresh = new Map<string, { at: number; job: Promise<unknown> | null }>();
const FRESH_MS = 8_000;
async function throttled<T>(key: string, job: () => Promise<T>): Promise<T | null> {
  const cur = fresh.get(key);
  if (cur?.job) return (await cur.job) as T;
  if (cur && Date.now() - cur.at < FRESH_MS) return null;
  if (fresh.size > 5_000) fresh.clear();
  const p = job();
  fresh.set(key, { at: Date.now(), job: p });
  try {
    const out = await p;
    fresh.set(key, { at: Date.now(), job: null });
    return out;
  } catch (e) {
    fresh.delete(key);
    throw e;
  }
}

export function assertLive(cfg: StellarConfig | undefined): asserts cfg is StellarConfig {
  if (!cfg || !stellarLive(cfg)) throw Object.assign(new Error("that Stellar chain is not live"), { status: 404 });
}

// ── markets ───────────────────────────────────────────────────────────────────────────────────
export function marketJson(v: StlMarketView) {
  const m = v.market;
  const supply = TOTAL_SUPPLY - m.burned;
  return {
    ...(jsonSafe(v) as object),
    derived: {
      priceXlm: priceXlm(m.vN, m.vT),
      mcapXlm: mcapXlm(m.vN, m.vT, supply),
      progressBps: m.graduated ? 10_000 : progressBps(m.realTokens, m.curveSupply),
    },
  };
}

const marketsCache = new Map<string, { at: number; v: unknown }>();
export async function marketsAnswer(cfg: StellarConfig, limit: number) {
  const k = `${cfg.key}:${limit}`;
  const hit = marketsCache.get(k);
  if (hit && Date.now() - hit.at < 10_000) return hit.v;
  const { count, markets } = await readLatestMarkets(rpcFor(cfg), cfg, limit);
  const v = { chain: cfg.key, pad: cfg.padId, count, markets: markets.map(marketJson), at: Date.now() };
  marketsCache.set(k, { at: Date.now(), v });
  return v;
}

// Holder blobs are only ever created for tokens the pad knows (keys come from request input).
const known = new Map<string, boolean>();
export async function isPadToken(cfg: StellarConfig, token: string): Promise<boolean> {
  const k = `${cfg.key}:${token}`;
  if (known.get(k)) return true;
  const v = await readMarket(rpcFor(cfg), cfg, token);
  if (v) {
    known.set(k, true);
    if (known.size > 20_000) known.clear();
  }
  return !!v;
}

// ── trades ────────────────────────────────────────────────────────────────────────────────────
export async function tradesAnswer(cfg: StellarConfig, token: string) {
  let syncError: string | null = null;
  try {
    await throttled(`pad:${cfg.key}`, () => syncPad(deps(cfg), cfg));
  } catch (e) {
    syncError = errText(e);
  }
  const [blob, stream] = await Promise.all([kvRead<TradesBlob>(tradesKey(cfg, token), emptyTrades(token)), kvRead<Stream>(padStreamKey(cfg), emptyStream())]);
  if (!blob.read || !stream.read) throw Object.assign(new Error("the trade history store could not be read"), { status: 503 });
  return {
    chain: cfg.key,
    token,
    trades: blob.v.trades,
    complete: tradesComplete(blob.v, stream.v.gaps),
    launchLedger: blob.v.launchLedger,
    indexedTo: stream.v.ledger,
    gaps: relevantGaps(stream.v.gaps, blob.v.launchLedger),
    dropped: blob.v.dropped,
    syncError,
  };
}

const relevantGaps = (gaps: Gap[], from: number | null) => (from === null ? gaps : gaps.filter((g) => g.to >= from));

// ── holders ───────────────────────────────────────────────────────────────────────────────────
export interface HolderRow { address: string; replayed: string; onchain: string | null; verified: boolean; label: string | null }

export async function holdersAnswer(cfg: StellarConfig, token: string, limit: number) {
  const rpc = rpcFor(cfg);
  const market = await readMarket(rpc, cfg, token);
  if (!market) throw Object.assign(new Error("not a token of this pad"), { status: 404 });
  let syncError: string | null = null;
  try {
    await throttled(`pad:${cfg.key}`, () => syncPad(deps(cfg), cfg));
  } catch (e) {
    syncError = errText(e);
  }
  const trades = await kvRead<TradesBlob>(tradesKey(cfg, token), emptyTrades(token));
  let caughtUp: boolean | null = null;
  try {
    const r = await throttled(`tok:${cfg.key}:${token}`, () => syncToken(deps(cfg), cfg, token, trades.v.launchLedger));
    caughtUp = r ? r.caughtUp : null;
  } catch (e) {
    syncError = syncError ?? errText(e);
  }
  const hb = await kvRead<HoldersBlob>(holdersKey(cfg, token), emptyHolders(token));
  if (!hb.read) throw Object.assign(new Error("the holder history store could not be read"), { status: 503 });
  const m = market.market;
  const top = topHolders(hb.v.balances, limit);
  const want = [...new Set([...top.map((h) => h.address), cfg.padId, ...(m.graduated ? [m.pair] : [])])];
  // The ledger has the last word: every listed balance is re-read on chain.
  let onchain: Map<string, bigint> | null = null;
  let onchainError: string | null = null;
  try {
    onchain = await readTokenBalances(rpc, token, want);
  } catch (e) {
    onchainError = errText(e);
  }
  let supply: bigint | null = null;
  try { supply = await tokenTotalSupply(rpc, cfg, token); } catch { /* shown as unread */ }
  const label = (a: string) => (a === cfg.padId ? (m.graduated ? "UniPad pad" : "Bonding curve (pad)") : a === m.pair ? "Soroswap pool" : a === m.creator ? "Creator" : null);
  const rows: HolderRow[] = want.map((address) => {
    const replayed = BigInt(hb.v.balances[address] ?? "0");
    const oc = onchain ? onchain.get(address) ?? 0n : null;
    return { address, replayed: replayed.toString(), onchain: oc === null ? null : oc.toString(), verified: oc !== null && oc === replayed, label: label(address) };
  });
  const val = (r: HolderRow) => BigInt(r.onchain ?? r.replayed);
  rows.sort((a, b) => (val(a) === val(b) ? 0 : val(a) > val(b) ? -1 : 1));
  return {
    chain: cfg.key,
    token,
    holders: rows.filter((r) => val(r) > 0n),
    holderCount: Object.keys(hb.v.balances).length,
    partial: holdersPartial(hb.v),
    /** false = this refresh stopped before the latest ledger (more history still to index). */
    caughtUp,
    inconsistent: hb.v.inconsistent,
    gaps: hb.v.stream.gaps,
    indexedTo: hb.v.stream.ledger,
    supply: supply === null ? null : supply.toString(),
    onchainError,
    syncError,
  };
}

// ── snapshot sweep ────────────────────────────────────────────────────────────────────────────
/** Index the pad, then every market's holders (bounded). For a cron or a manual refresh. */
export async function snapshotAll(cfg: StellarConfig, maxTokens = 200) {
  const out: { token: string; ok: boolean; error?: string; partial?: boolean }[] = [];
  const d = deps(cfg);
  const pad = await syncPad(d, cfg);
  const { markets } = await readLatestMarkets(rpcFor(cfg), cfg, maxTokens);
  const queue = [...markets];
  const worker = async () => {
    for (let v = queue.shift(); v; v = queue.shift()) {
      const token = v.market.token;
      try {
        const t = await kvRead<TradesBlob>(tradesKey(cfg, token), emptyTrades(token));
        const r = await syncToken(d, cfg, token, t.v.launchLedger);
        out.push({ token, ok: true, partial: holdersPartial(r.blob) });
      } catch (e) {
        out.push({ token, ok: false, error: errText(e) });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { chain: cfg.key, padIndexedTo: pad.stream.ledger, padCaughtUp: pad.caughtUp, gaps: pad.stream.gaps, markets: out.length, results: out };
}
