// SUI ADVANCED ORDERS (stop / limit / take-profit + stop-loss / trailing / % move / DCA): the Sui counterpart
// of UniPad's Arc and Starknet orders, in its own files (Arc's lib/live/* is only IMPORTED for its pure rules).
// Same model: the server watches armed orders against the market every 250 ms and flags a crossing; the page
// re-checks every 0.5 s from its own live price and, the moment one fires, opens a fresh quote the user signs
// in their own Sui wallet. Nothing is ever signed or executed by the server.
//
// Shared by the browser, the server and the tests: no I/O here.
import { validateCondition, type ConditionInput, type ConditionOrder } from "../live/conditionTypes";
import { tickWallet, type PriceMcap } from "../live/conditionWatch";

/** Sui TESTNET (what prod runs today) and Sui mainnet (once its package is published). */
export const SUI_ORDER_CHAINS = ["sui", "sui-mainnet"] as const;
export type SuiOrderChain = (typeof SUI_ORDER_CHAINS)[number];
export const isSuiOrderChain = (c: unknown): c is SuiOrderChain => SUI_ORDER_CHAINS.includes(c as SuiOrderChain);
/** Mainnet triggers are in USD (SUI x SUI/USD). Test-network SUI has no price, so testnet triggers are in SUI. */
export const suiOrderUnit = (chain: SuiOrderChain): "USD" | "SUI" => (chain === "sui-mainnet" ? "USD" : "SUI");

/** One personal-message signature per ~30 min authorizes this browser to place / list / cancel. */
export const SUI_COND_AUTH_TTL_MS = 30 * 60 * 1000;
export const SUI_COND_AUTH_MAX_TTL_MS = 45 * 60 * 1000;
/** Launch tokens have a fixed 1B supply: market cap = price x 1B. */
export const SUI_SUPPLY = 1_000_000_000;

/** Canonical Sui address / object id: lowercase, 0x + 64 hex ("" when not one, or the zero address). */
export const suiKey = (a: unknown): string => {
  const s = String(a ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(s)) return "";
  const h = s.slice(2).padStart(64, "0");
  return /^0+$/.test(h) ? "" : "0x" + h;
};

/** The exact text the wallet signs (as a personal message) to manage its Sui advanced orders. Free, off-chain. */
export function suiCondAuthMessage(maker: string, chain: SuiOrderChain, expMs: number): string {
  return `UniPad — manage advanced orders (Sui)\nWallet: ${suiKey(maker)}\nNetwork: ${chain}\nValid until: ${new Date(Math.floor(expMs)).toISOString()}\n\nSigning is free and off-chain. It authorizes this browser to place, view and cancel your Sui advanced orders. It never moves funds.`;
}

export interface SuiAuthPayload { maker: string; chain: SuiOrderChain; exp: number; signature: string }
/** The x-sui-cond-auth header value (base64 JSON). */
export const encodeSuiAuth = (p: SuiAuthPayload): string =>
  (typeof btoa === "function" ? btoa(JSON.stringify(p)) : Buffer.from(JSON.stringify(p), "utf8").toString("base64"));

/**
 * Decode + shape-check a header against the maker/chain a request acts on, before any signature work:
 * the right wallet, the right network, an expiry in the future and within the server's bound.
 * Returns the payload and the message to verify, or a reason it is refused.
 */
export function checkSuiAuthHeader(header: string | null, makerIn: string, chainIn: string, now = Date.now()):
  { ok: true; payload: SuiAuthPayload; message: string } | { ok: false; reason: string } {
  const maker = suiKey(makerIn);
  if (!maker || !header) return { ok: false, reason: "missing" };
  if (!isSuiOrderChain(chainIn)) return { ok: false, reason: "chain" };
  let p: Partial<SuiAuthPayload>;
  try {
    const json = typeof atob === "function" ? atob(header) : Buffer.from(header, "base64").toString("utf8");
    p = JSON.parse(json);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (suiKey(p.maker) !== maker) return { ok: false, reason: "maker" };
  if (p.chain !== chainIn) return { ok: false, reason: "chain" };
  const exp = Number(p.exp);
  if (!Number.isFinite(exp) || exp <= now) return { ok: false, reason: "expired" };
  if (exp - now > SUI_COND_AUTH_MAX_TTL_MS) return { ok: false, reason: "too-long" };
  if (typeof p.signature !== "string" || p.signature.length < 10 || p.signature.length > 4_000) return { ok: false, reason: "signature" };
  return { ok: true, payload: { maker, chain: chainIn, exp, signature: p.signature }, message: suiCondAuthMessage(maker, chainIn, exp) };
}

// Arc's validator checks EVM address shapes; every other rule (kinds, sides, triggers, ranges, DCA) is the
// same on Sui, so it runs on stand-in addresses after the Sui ones are checked here.
const STAND_IN = "0x" + "1".repeat(40);
export function validateSuiCondition(input: ConditionInput): string | null {
  if (!isSuiOrderChain(input.chain)) return "Advanced orders run on Sui testnet and Sui mainnet.";
  if (!suiKey(input.maker)) return "Connect a Sui wallet first.";
  if (!suiKey(input.token)) return "Choose a Sui market.";
  return validateCondition({ ...input, maker: STAND_IN, token: STAND_IN });
}

/** Spot from the curve's virtual reserves (or the pool's reserves after graduation), in SUI per token. */
export function suiSpot(vN: bigint, vT: bigint, nativeDecimals: number, decimals: number): number {
  if (vT <= 0n || vN <= 0n) return 0;
  return (Number(vN) / 10 ** nativeDecimals) / (Number(vT) / 10 ** decimals);
}
/** The watcher's figure for a market: SUI spot x (SUI/USD on mainnet | 1 on testnet), mcap on the 1B supply. */
export function suiOrderQuote(priceBase: number, chain: SuiOrderChain, nativeUsd: number): { priceUsd: number; mcapUsd: number } | null {
  const k = suiOrderUnit(chain) === "USD" ? nativeUsd : 1;
  const p = priceBase * k;
  return p > 0 && Number.isFinite(p) ? { priceUsd: p, mcapUsd: p * SUI_SUPPLY } : null;
}

// ── one watcher pass, storage-agnostic (the server plugs its KV in; the bench and tests plug a Map in) ──
export interface SuiBookDeps {
  /** Index entries `${chain}|${maker}`. */
  index: () => Promise<string[]>;
  load: (entry: string) => Promise<ConditionOrder[] | null>;
  /** Re-runs `apply` on the stored list (CAS). Return `changed: true` to persist. */
  mutate: <R>(entry: string, apply: (cur: ConditionOrder[]) => { changed: boolean; result: R }) => Promise<R>;
  price: (chain: SuiOrderChain, token: string) => Promise<{ priceUsd: number; mcapUsd: number } | null>;
  prune: (entry: string) => Promise<void>;
}
export const suiIndexEntry = (chain: SuiOrderChain, maker: string) => `${chain}|${suiKey(maker)}`;
export function parseSuiIndexEntry(e: string): { chain: SuiOrderChain; maker: string } | null {
  const [chain, maker] = e.split("|");
  return isSuiOrderChain(chain) && suiKey(maker) ? { chain, maker: suiKey(maker) } : null;
}

export async function tickSuiBook(deps: SuiBookDeps, now = () => Date.now()):
  Promise<{ wallets: number; evaluated: number; triggered: number; expired: number; fired: ConditionOrder[] }> {
  const index = await deps.index();
  const wallets = await Promise.all(index.map(async (entry) => ({ entry, who: parseSuiIndexEntry(entry), pre: await deps.load(entry).catch(() => null) })));
  // one price read per (chain, market) per pass
  const want = new Map<string, { chain: SuiOrderChain; token: string }>();
  for (const w of wallets) if (w.who) for (const o of w.pre ?? []) if (o.status === "armed") want.set(`${w.who.chain}|${suiKey(o.token)}`, { chain: w.who.chain, token: suiKey(o.token) });
  const prices = new Map<string, PriceMcap>();
  await Promise.all([...want].map(async ([k, v]) => {
    const q = await deps.price(v.chain, v.token).catch(() => null);
    prices.set(k, { price: q?.priceUsd ?? 0, mcap: q?.mcapUsd ?? 0 });
  }));
  const fired: ConditionOrder[] = [];
  let evaluated = 0, triggered = 0, expired = 0, live = 0;
  for (const { entry, who, pre } of wallets) {
    if (!who) { await deps.prune(entry).catch(() => {}); continue; }
    if (!pre) continue;
    try {
      const priceOf = (t: string) => prices.get(`${who.chain}|${suiKey(t)}`);
      const t = now();
      const dry = tickWallet(structuredClone(pre), priceOf, t);
      evaluated += pre.filter((o) => o.status === "armed").length;
      let active = dry.active;
      if (dry.changed) {
        const res = await deps.mutate(entry, (cur) => {
          const r = tickWallet(cur, priceOf, t);
          return { changed: r.changed, result: r };
        });
        active = res.active;
        triggered += res.fired.length;
        expired += res.expired;
        fired.push(...res.fired);
      }
      if (active > 0) live++;
      else await deps.prune(entry).catch(() => {});
    } catch {
      /* one bad wallet never fails the pass */
    }
  }
  return { wallets: live, evaluated, triggered, expired, fired };
}

/** The watcher's KV layout (lib/live/shardWatch.ts): wallet blobs `sui:cond:<chain|maker>`, the sharded
 *  index `sui:cond2:ix:<n>` + `sui:cond2:revs`, and the pre-shard one-array index it migrates. */
export const SUI_WATCH_KEYS = {
  prefix: "sui:cond2",
  legacyIndexKey: "sui:cond-index",
  walletKey: (entry: string) => `sui:cond:${entry}`,
  legacyEntry: (raw: string): string | null => { const p = parseSuiIndexEntry(raw); return p ? suiIndexEntry(p.chain, p.maker) : null; },
} as const;
