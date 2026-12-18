// Bundle desk reads in as few round trips as the chain allows (2026-12-11, owner: "managed and optimized in terms of
// speed"). Before this, every wallet's balance was its own starknet_call through the site's RPC door: 2 per wallet per
// refresh (STRK + the token), so a 100-wallet desk spent 200 of the visitor's 600-a-minute door budget on one refresh.
// Here they ride in ONE starknet_call to the mainnet Cairo 1 multicall (the same contract the server's balance reads
// use, lib/server/starknet/fastBalances.ts): aggregate(calls) -> [block, n, (len, ...ret)*]. A reverting token fails
// the whole aggregate: the caller then falls back to the old per-wallet reads for that chunk, so nothing reads as 0.
// Pure (no SDK, no network): the selectors are passed in; scripts/starknet-bundle-v3.test.mjs pins it.

/** Cairo 1 multicall on Starknet mainnet (lib/server/starknet/fastBalances.ts, tokens.ts read through it). */
export const SN_MULTICALL = "0x01a33330996310a1e3fa1df5b16c1e07f0491fdd20c441126e02613b948f0225";
/** Inner calls per aggregate: 50 wallets x 2 tokens (calldata 401 felts, well inside a call's limits). */
export const AGG_MAX_CALLS = 100;

export type BalanceAsk = { token: string; owner: string };

const felt = (v: string | bigint) => "0x" + BigInt(v).toString(16);

/** aggregate() calldata for balance_of(owner) on each ask, in order. `balanceOfSelector` = sn_keccak("balance_of"). */
export function aggregateCalldata(asks: readonly BalanceAsk[], balanceOfSelector: string): string[] {
  if (asks.length > AGG_MAX_CALLS) throw new Error(`at most ${AGG_MAX_CALLS} reads per aggregate`);
  return [felt(BigInt(asks.length)), ...asks.flatMap((a) => [felt(a.token), felt(balanceOfSelector), "0x1", felt(a.owner)])];
}

/** The aggregate's answer, one balance per ask: u256 (low, high), an old token's single felt, null when nothing came
 *  back (unknown, never 0). Throws when the answer's shape doesn't match the asks (the caller falls back). */
export function decodeAggregate(r: readonly string[], n: number): (bigint | null)[] {
  if (!Array.isArray(r) || r.length < 2 || Number(BigInt(r[1])) !== n) throw new Error("aggregate answer doesn't match the reads");
  const out: (bigint | null)[] = [];
  let i = 2;
  for (let k = 0; k < n; k++) {
    if (i >= r.length) throw new Error("aggregate answer is short");
    const len = Number(BigInt(r[i]));
    const ret = r.slice(i + 1, i + 1 + len);
    if (ret.length !== len) throw new Error("aggregate answer is short");
    i += 1 + len;
    out.push(ret.length >= 2 ? BigInt(ret[0]) + (BigInt(ret[1]) << 128n) : ret.length === 1 ? BigInt(ret[0]) : null);
  }
  return out;
}

/** Splits asks into aggregates of at most AGG_MAX_CALLS, keeping a wallet's pair of reads in one chunk. */
export function chunkAsks<T>(xs: readonly T[], perChunk = AGG_MAX_CALLS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += perChunk) out.push(xs.slice(i, i + perChunk));
  return out;
}

/** Door round trips one balance refresh of `wallets` costs: per-wallet reads (2 each) vs aggregates. For the report and
 *  the tests: the numbers the plan quotes come from here, not from a load test. */
export function refreshRoundTrips(wallets: number): { before: number; after: number } {
  return { before: wallets * 2, after: Math.ceil((wallets * 2) / AGG_MAX_CALLS) };
}

// ── any view call through the same aggregate (pass 2, 2026-12-11): the curve pad's own quotes for every wallet of a
//    run in one door call per 50, so the desk checks each plan's price against the chain itself, not only the server.
export type ViewAsk = { to: string; selector: string; calldata: readonly (string | bigint)[] };
/** Inner calls per view aggregate (a quote call is 4-5 felts of calldata: 50 stay small). */
export const AGG_MAX_VIEWS = 50;

/** aggregate() calldata for arbitrary view calls, in order. */
export function aggregateViewsCalldata(asks: readonly ViewAsk[]): string[] {
  if (asks.length > AGG_MAX_VIEWS) throw new Error(`at most ${AGG_MAX_VIEWS} views per aggregate`);
  return [felt(BigInt(asks.length)), ...asks.flatMap((a) => [felt(a.to), felt(a.selector), felt(BigInt(a.calldata.length)), ...a.calldata.map((x) => felt(x))])];
}

/** The aggregate's answer as each call's raw return felts. Throws when its shape doesn't match the asks. */
export function decodeAggregateRows(r: readonly string[], n: number): string[][] {
  if (!Array.isArray(r) || r.length < 2 || Number(BigInt(r[1])) !== n) throw new Error("aggregate answer doesn't match the reads");
  const out: string[][] = [];
  let i = 2;
  for (let k = 0; k < n; k++) {
    if (i >= r.length) throw new Error("aggregate answer is short");
    const len = Number(BigInt(r[i]));
    const ret = r.slice(i + 1, i + 1 + len).map(String);
    if (ret.length !== len) throw new Error("aggregate answer is short");
    i += 1 + len;
    out.push(ret);
  }
  return out;
}
