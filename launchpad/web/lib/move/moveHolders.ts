/** WHO HOLDS AN PAD MOVE TOKEN, AND WHAT AN ADDRESS HOLDS: keyless reads for Sui and Aptos.
 *
 * Isomorphic and pure (fetch injected), so the server read (lib/server/moveRead.ts) and the node
 * tests share it. Every amount stays an exact BigInt; floats only appear in the percentages a
 * human reads. Both reads are CAPPED: a holder list is the largest holders and a count, never a
 * claim to have enumerated a chain.
 *
 * Address forms, measured on the live indexers (2026-10-12):
 *   - Sui GraphQL accepts a type filter in short or long form (`0xdee9::clob_v2::Pool` and the
 *     zero-padded form return the same objects) and always prints types LONG. We send long.
 *   - The Aptos indexer stores owner_address, account_address and fungible-asset asset_type LONG
 *     (0x + 64 hex, leading zeros kept: `0x06627186…`), and coin types SHORT (`0x1::aptos_coin::
 *     AptosCoin`). UniPad tokens are fungible assets, so every filter here is the long address.
 */
import { bcs } from "@mysten/sui/bcs";
import { fromBase64, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";

export interface MoveHolder {
  address: string;
  /** Raw base units (exact). */
  amount: bigint;
  /** Who this is when it is not an ordinary wallet (the market's own reserve, an object). */
  label?: string;
}

export interface MoveHolders {
  top: MoveHolder[];
  /** Distinct holders found (a lower bound when `capped`). */
  count: number;
  /** True when there were more coins/rows than the read was allowed to page through. */
  capped: boolean;
  /** What this read cannot see, for the page to say. */
  note?: string;
}

const CoinBcs = bcs.struct("Coin", { id: bcs.Address, balance: bcs.struct("Balance", { value: bcs.u64() }) });

/** 0x + 64 lowercase hex for an Aptos/Sui address. */
const long = (a: string) => `0x${String(a).trim().toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;

/** An HTTP-ish failure carrying its status (429 = rate limited), so callers can circuit-break. */
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });

// ─── Sui ───────────────────────────────────────────────────────────────────────────────────

type SuiCoinNode = {
  owner?: { __typename?: string; address?: { address?: string } | null } | null;
  asMoveObject?: { contents?: { bcs?: string } | null } | null;
};

async function suiGql<T>(graphqlUrl: string, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch, timeoutMs = 12_000): Promise<T> {
  const r = await fetchImpl(graphqlUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const body = (await r.json().catch(() => null)) as { data?: T; errors?: { message?: string }[] } | null;
  if (!r.ok) throw httpError(`Sui GraphQL answered HTTP ${r.status}`, r.status);
  if (body?.errors?.length) throw new Error(`Sui GraphQL: ${String(body.errors[0]?.message ?? "error").slice(0, 200)}`);
  if (!body?.data) throw new Error("Sui GraphQL returned no data");
  return body.data;
}

/** The holders of a Sui coin: every `Coin<T>` object, grouped by its address owner. Coins owned by
 *  an object (or by consensus) are grouped under that owner and labelled. Holdings kept as an
 *  ADDRESS BALANCE (not a coin object) are invisible to this read, and the curve's unsold supply
 *  lives inside the market's own Balance, not in a coin: both are said in `note`. */
export async function suiHolders(
  cfg: { graphqlUrl: string },
  coinType: string,
  fetchImpl: typeof fetch = fetch,
  opts: { maxPages?: number; top?: number; exclude?: string[] } = {},
): Promise<MoveHolders> {
  const type = `0x2::coin::Coin<${normalizeStructTag(coinType)}>`;
  const byOwner = new Map<string, { amount: bigint; label?: string }>();
  const maxPages = Math.max(1, Math.min(20, opts.maxPages ?? 10));
  let after: string | null = null;
  let capped = false;
  for (let page = 0; ; page++) {
    if (page >= maxPages) { capped = true; break; }
    type Page = { objects: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: SuiCoinNode[] } };
    const data: Page = await suiGql<Page>(cfg.graphqlUrl,
      "query($t:String!,$after:String){objects(first:50,after:$after,filter:{type:$t}){pageInfo{hasNextPage endCursor} nodes{owner{__typename ...on AddressOwner{address{address}} ...on ObjectOwner{address{address}} ...on ConsensusAddressOwner{address{address}}} asMoveObject{contents{bcs}}}}}",
      { t: type, after }, fetchImpl);
    for (const n of data.objects.nodes ?? []) {
      const b64 = n.asMoveObject?.contents?.bcs;
      const who = n.owner?.address?.address;
      if (!b64 || !who) continue;
      const amount = BigInt(CoinBcs.parse(fromBase64(b64)).balance.value);
      if (amount <= 0n) continue;
      const key = normalizeSuiAddress(who);
      const kind = n.owner?.__typename;
      const label = kind === "ObjectOwner" ? "held by an object" : kind === "ConsensusAddressOwner" ? "consensus-owned coin" : undefined;
      const prev = byOwner.get(key);
      byOwner.set(key, { amount: (prev?.amount ?? 0n) + amount, label: prev?.label ?? label });
    }
    if (!data.objects.pageInfo.hasNextPage) break;
    after = data.objects.pageInfo.endCursor;
  }
  const skip = new Set((opts.exclude ?? []).map((a) => normalizeSuiAddress(a)));
  const all = [...byOwner.entries()].filter(([a]) => !skip.has(a)).map(([address, v]) => ({ address, amount: v.amount, ...(v.label ? { label: v.label } : {}) }));
  all.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
  return {
    top: all.slice(0, Math.max(1, opts.top ?? 20)),
    count: all.length,
    capped,
    note: "Counts coin objects. Tokens kept as an address balance, and the curve's unsold supply inside the market, are not listed.",
  };
}

/** Every coin balance an address holds on Sui (address balances included: GraphQL's totalBalance
 *  sums coin objects and the address balance), by LONG coin type. At most `maxPages` x 50 types. */
export async function suiAddressBalances(cfg: { graphqlUrl: string }, owner: string, fetchImpl: typeof fetch = fetch, maxPages = 4): Promise<{ balances: Map<string, bigint>; capped: boolean }> {
  const balances = new Map<string, bigint>();
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    type Page = { address: { balances: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { coinType?: { repr?: string } | null; totalBalance?: string | number | null }[] } | null } | null };
    const data: Page = await suiGql<Page>(cfg.graphqlUrl,
      "query($a:SuiAddress!,$after:String){address(address:$a){balances(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{coinType{repr} totalBalance}}}}",
      { a: normalizeSuiAddress(owner), after }, fetchImpl);
    const conn = data.address?.balances;
    for (const n of conn?.nodes ?? []) {
      const repr = n.coinType?.repr;
      const total = String(n.totalBalance ?? "");
      if (!repr || !/^\d{1,40}$/.test(total)) continue;
      try { balances.set(normalizeStructTag(repr), BigInt(total)); } catch { /* not a struct coin type */ }
    }
    if (!conn?.pageInfo.hasNextPage) return { balances, capped: false };
    after = conn.pageInfo.endCursor;
  }
  return { balances, capped: true };
}

// ─── Aptos ─────────────────────────────────────────────────────────────────────────────────

async function aptosGql<T>(indexerUrl: string, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch, headers: Record<string, string> = {}, timeoutMs = 10_000): Promise<T> {
  const r = await fetchImpl(indexerUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const body = (await r.json().catch(() => null)) as { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] } | null;
  // Aptos Labs answers a spent per-IP budget with HTTP 429 (and has been seen to put the 429 in
  // the GraphQL error body instead): both become status 429.
  const code = String(body?.errors?.[0]?.extensions?.code ?? "");
  if (r.status === 429 || code === "429") throw httpError("The Aptos indexer is rate-limiting this server.", 429);
  if (!r.ok) throw httpError(`The Aptos indexer answered HTTP ${r.status}`, r.status);
  if (body?.errors?.length) throw new Error(`Aptos indexer: ${String(body.errors[0]?.message ?? "error").slice(0, 200)}`);
  if (!body?.data) throw new Error("The Aptos indexer returned no data");
  return body.data;
}

/** The holders of an UniPad Aptos token (a fungible asset): the largest balances and the count,
 *  from `current_fungible_asset_balances` keyed by the LONG metadata address. The market's own
 *  reserve store (owned by the token object itself) is labelled, not counted as a holder. */
export async function aptosHolders(indexerUrl: string, token: string, fetchImpl: typeof fetch = fetch, opts: { top?: number; headers?: Record<string, string> } = {}): Promise<MoveHolders> {
  const asset = long(token);
  type Row = { owner_address: string; amount: string | number };
  const data = await aptosGql<{ top: Row[]; agg: { aggregate: { count: number } | null } }>(indexerUrl,
    "query($a:String!,$n:Int!){top:current_fungible_asset_balances(where:{asset_type:{_eq:$a},amount:{_gt:\"0\"}},order_by:{amount:desc},limit:$n){owner_address amount} agg:current_fungible_asset_balances_aggregate(where:{asset_type:{_eq:$a},amount:{_gt:\"0\"}}){aggregate{count}}}",
    { a: asset, n: Math.max(1, Math.min(50, (opts.top ?? 20) + 1)) }, fetchImpl, opts.headers);
  const top: MoveHolder[] = [];
  let marketRows = 0;
  for (const r of data.top ?? []) {
    const amount = BigInt(String(r.amount ?? "0"));
    if (amount <= 0n) continue;
    const address = long(r.owner_address);
    if (address === asset) { marketRows++; continue; } // the curve/pool reserve, not a holder
    top.push({ address, amount });
  }
  const count = Math.max(0, Number(data.agg?.aggregate?.count ?? top.length) - marketRows);
  return { top: top.slice(0, opts.top ?? 20), count, capped: false, note: "The curve's unsold supply and the pool reserve are held by the market itself and are not listed." };
}

/** What `owner` holds of each UniPad token in `tokens` (long addresses), in ONE indexer query. */
export async function aptosOwnerBalances(indexerUrl: string, owner: string, tokens: string[], fetchImpl: typeof fetch = fetch, headers: Record<string, string> = {}): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const ids = [...new Set(tokens.map(long))];
  if (!ids.length) return out;
  type Row = { asset_type: string; amount: string | number };
  const data = await aptosGql<{ rows: Row[] }>(indexerUrl,
    "query($o:String!,$t:[String!]!){rows:current_fungible_asset_balances(where:{owner_address:{_eq:$o},asset_type:{_in:$t},amount:{_gt:\"0\"}},limit:500){asset_type amount}}",
    { o: long(owner), t: ids }, fetchImpl, headers);
  for (const r of data.rows ?? []) {
    const k = long(r.asset_type);
    out.set(k, (out.get(k) ?? 0n) + BigInt(String(r.amount ?? "0")));
  }
  return out;
}

/** The same from the node (one view per token, bounded): the fallback when the indexer refuses. */
export async function aptosOwnerBalancesByView(rpcUrl: string, owner: string, tokens: string[], fetchImpl: typeof fetch = fetch, max = 40): Promise<{ balances: Map<string, bigint>; capped: boolean }> {
  const out = new Map<string, bigint>();
  const ids = [...new Set(tokens.map(long))];
  const list = ids.slice(0, max);
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async (t) => {
      const r = await fetchImpl(`${rpcUrl.replace(/\/$/, "")}/view`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ function: "0x1::primary_fungible_store::balance", type_arguments: ["0x1::fungible_asset::Metadata"], arguments: [long(owner), t] }),
        signal: AbortSignal.timeout(8000),
        cache: "no-store",
      });
      if (r.status === 429) throw httpError("The Aptos node is rate-limiting this server.", 429);
      const j = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(j)) throw httpError(`balance view failed (${r.status})`, r.status);
      const v = BigInt(String(j[0] ?? "0"));
      if (v > 0n) out.set(t, v);
    }));
  }
  return { balances: out, capped: ids.length > max };
}
