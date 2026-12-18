// CREATOR FEES PAID TO DATE: the pure half of the incremental fee-history indexer
// (lib/server/feeHistory.ts runs it). Dependency-free so scripts/fee-history.test.mjs can drive it.
//
// What counts as "paid to the creator", per source:
//   EVM locker   FeesCollected(token, amount0, amount1): the creator's share by the locker's split.
//   EVM vault    Distributed(tokenToCreator, tokenToMkt, quoteToCreator, ...): the creator's part.
//   EVM token    a launch with NO vault pays its creator tax straight to `treasury`:
//                  buy side   LaunchToken's levy, Transfer(pool -> treasury) followed in the same tx
//                             by the buyer's own Transfer(pool -> buyer) (_update emits the levy first);
//                  sell side  LaunchRouter's tax, Transfer(router -> treasury) in the quote asset that is
//                             NOT the router's last quote transfer of the tx (the last one is the
//                             seller's payout, so a creator selling their own token is not counted).
//                A launch WITH a vault is counted only through Distributed, never twice.
//   Starknet     locker Collected (creator + tax parts, unless sent to the community) and the curve
//                pad's LpFeesCollected (creator part, unless community).

export interface XferLog {
  address: string; // the ERC-20 that emitted it
  from: string;
  to: string;
  value: bigint;
  tx: string;
  logIndex: number;
}

export interface LevyToken {
  pool: string;
  quote: string;
  /** Where the creator tax lands; "" when it lands in a RewardsVault (counted via Distributed). */
  treasury: string;
}

const lc = (a: string) => a.toLowerCase();

/** Creator tax paid straight to a treasury, per launch token: { token: { token: raw, quote: raw } }. */
export function levyFromTransfers(logs: XferLog[], tokens: Map<string, LevyToken>, routers: Set<string>): Map<string, { token: bigint; quote: bigint }> {
  const out = new Map<string, { token: bigint; quote: bigint }>();
  const add = (t: string, k: "token" | "quote", v: bigint) => {
    const cur = out.get(t) ?? { token: 0n, quote: 0n };
    cur[k] += v;
    out.set(t, cur);
  };
  const byTx = new Map<string, XferLog[]>();
  for (const l of logs) {
    const arr = byTx.get(l.tx) ?? [];
    arr.push(l);
    byTx.set(l.tx, arr);
  }
  for (const txLogs of byTx.values()) {
    txLogs.sort((a, b) => a.logIndex - b.logIndex);
    // buy side: token logs from the token's own pool
    for (let i = 0; i < txLogs.length; i++) {
      const l = txLogs[i];
      const t = tokens.get(lc(l.address));
      if (!t || !t.treasury || lc(l.from) !== lc(t.pool) || lc(l.to) !== lc(t.treasury)) continue;
      const later = txLogs.slice(i + 1).some((m) => lc(m.address) === lc(l.address) && lc(m.from) === lc(l.from));
      if (later) add(lc(l.address), "token", l.value);
    }
    // sell side: the token(s) the router moved in this tx (router -> pool), then its quote transfers
    const sold = new Set(txLogs.filter((l) => tokens.has(lc(l.address)) && routers.has(lc(l.from))).map((l) => lc(l.address)));
    if (sold.size !== 1) continue; // none, or ambiguous: never attribute a guess
    const t = [...sold][0];
    const meta = tokens.get(t)!;
    if (!meta.treasury) continue;
    const routerQuote = txLogs.filter((l) => lc(l.address) === lc(meta.quote) && routers.has(lc(l.from)));
    routerQuote.slice(0, -1).forEach((l) => {
      if (lc(l.to) === lc(meta.treasury)) add(t, "quote", l.value);
    });
  }
  return out;
}

/** RewardsVault.Distributed data: five uint256 words. Returns [tokenToCreator, quoteToCreator]. */
export function distributedCreator(data: string): [bigint, bigint] | null {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (hex.length < 64 * 5) return null;
  const w = (i: number) => BigInt("0x" + hex.slice(64 * i, 64 * (i + 1)));
  return [w(0), w(2)];
}

/** A history segment: blocks [from, until] (until null = follow the head), `cursor` = next block to scan. */
export interface HistSeg {
  tokens: string[];
  from: string;
  cursor: string;
  until: string | null;
}

/** Share of history scanned, 0..1, across every segment. */
export function historyProgress(segs: HistSeg[], head: bigint): number {
  let total = 0n, done = 0n;
  for (const s of segs) {
    const from = BigInt(s.from), end = s.until !== null ? BigInt(s.until) : head;
    if (end < from) continue;
    const span = end - from + 1n;
    const scanned = BigInt(s.cursor) - from;
    total += span;
    done += scanned < 0n ? 0n : scanned > span ? span : scanned;
  }
  if (total === 0n) return 1;
  return Number((done * 10_000n) / total) / 10_000;
}

/** Synced = every catch-up segment finished and the head segment within `slack` blocks of the head. */
export function historySynced(segs: HistSeg[], head: bigint, slack = 0n): boolean {
  return segs.every((s) => (s.until !== null ? BigInt(s.cursor) > BigInt(s.until) : BigInt(s.cursor) + slack > head));
}

// ── Starknet ───────────────────────────────────────────────────────────────────────────────────

const u256 = (d: string[], i: number) => BigInt(d[i] ?? "0x0") + (BigInt(d[i + 1] ?? "0x0") << 128n);
const nz = (f: string | undefined) => !!f && BigInt(f) !== 0n;

export interface SnPaid {
  token: string; creatorQuote: bigint; creatorToken: bigint; platformQuote: bigint; platformToken: bigint;
  /** v7 only: what went to the launch's marketing wallet (its per-launch split), not counted as the creator's. */
  marketingQuote?: bigint; marketingToken?: bigint;
}

/** A STARKPad locker's Collected event (keys: selector, id, token). `kind` picks the data layout:
 *  v4 (locker.cairo), v5 (locker_v5.cairo: + paid-to addresses), fee (fee_locker.cairo). null when the
 *  data does not have that layout's length (never decoded by guess). */
export function snCollected(kind: "v4" | "v5" | "fee" | "v7", keys: string[], data: string[]): SnPaid | null {
  const token = keys[2];
  if (!token) return null;
  const want = kind === "v4" ? 20 : kind === "v5" ? 24 : kind === "v7" ? 27 : 25;
  if (data.length !== want) return null;
  // word offsets of the u256 fields (the fee locker carries platform_fee_bps after the two u128s; v7 adds
  // to_buyback_quote + to_marketing_quote after to_holders_quote and to_marketing_token after burned_token, and has no
  // paid-to addresses: always paid to the creator / tax receiver / the launch's marketing wallet)
  const at = kind === "fee"
    ? { platQ: 3, platT: 5, creQ: 9, creT: 13, taxQ: 15, taxT: 17, taxB: 19 }
    : kind === "v7"
      ? { platQ: 3, platT: 5, creQ: 13, creT: 19, taxQ: 21, taxT: 23, taxB: 25 }
      : { platQ: 2, platT: 8, creQ: 6, creT: 12, taxQ: 14, taxT: 16, taxB: 18 };
  const platQ = u256(data, at.platQ), platT = u256(data, at.platT), creQ = u256(data, at.creQ), creT = u256(data, at.creT);
  const taxQ = u256(data, at.taxQ), taxT = u256(data, at.taxT), taxB = u256(data, at.taxB);
  // v5 / fee locker: a zero paid-to address = that part went to the community, not the creator
  const creatorPaid = kind === "v4" || kind === "v7" ? true : nz(data[kind === "fee" ? 21 : 20]);
  const taxPaid = kind === "v4" || kind === "v7" ? true : nz(data[kind === "fee" ? 22 : 21]);
  return {
    token,
    creatorQuote: (creatorPaid ? creQ : 0n) + (taxPaid ? taxQ : 0n),
    creatorToken: (creatorPaid ? creT : 0n) + (taxPaid ? taxT - taxB : 0n),
    platformQuote: platQ,
    platformToken: platT,
    ...(kind === "v7" ? { marketingQuote: u256(data, 11), marketingToken: u256(data, 17) } : {}),
  };
}

/** The curve pad's LpFeesCollected (keys: selector, token). v1: 9 felts; curve pad v2/v3: 14 (the
 *  platform's token / quote part and the protocol fee rate added before the creator wallet). */
export function snCurveLp(keys: string[], data: string[]): SnPaid | null {
  if (keys[1] && data.length === 14) {
    const ct = u256(data, 4), cq = u256(data, 6), pt = u256(data, 8), pq = u256(data, 10);
    const paid = nz(data[13]);
    return { token: keys[1], creatorQuote: paid ? cq : 0n, creatorToken: paid ? ct : 0n, platformQuote: pq, platformToken: pt };
  }
  if (!keys[1] || data.length !== 9) return null;
  const tf = u256(data, 0), qf = u256(data, 2), ct = u256(data, 4), cq = u256(data, 6);
  const paid = nz(data[8]);
  return { token: keys[1], creatorQuote: paid ? cq : 0n, creatorToken: paid ? ct : 0n, platformQuote: qf - cq, platformToken: tf - ct };
}

/** The curve pad's Trade (keys: selector, token, user): the creator fee paid on that trade, and the
 *  protocol fee to the platform. A launch whose creator share was sent to the community accrues it
 *  instead; the pad does not say which per trade, so community-mode curve launches over-count here. */
export function snCurveTrade(keys: string[], data: string[]): SnPaid | null {
  if (!keys[1] || data.length !== 23) return null;
  return { token: keys[1], creatorQuote: u256(data, 10), creatorToken: 0n, platformQuote: u256(data, 8), platformToken: 0n };
}
