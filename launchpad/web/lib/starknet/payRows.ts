// "Pay with" rows (pure: browser and node tests, scripts/starknet-pay-rows.test.mjs).
//
// What the connected wallets actually hold, as one list: Starknet tokens (a swap) and coins on other chains (a bridge
// that lands the token in the Starknet wallet). Rules (owner 2026-12-08):
//   - zero balances are hidden, and so are balances not read yet (unknown is never shown as a holding);
//   - STRK, the default, always has a row (marked default), and so does the current pick;
//   - rows are sorted by USD value, biggest first; a row whose USD value is unknown sorts after the priced ones;
//   - a row that can't be routed stays visible, greyed, with the reason, after the ones that can;
//   - unknown values show "-" (the caller formats; `amount` / `usd` stay undefined here).

export interface PayRowIn {
  key: string; // "sn:STRK" | "sn:0x…" | "x:CHAIN:TOKEN"
  symbol: string;
  chain: string; // display name
  chainKey: string; // "STARKNET" | the bridge's network key
  chainLogo: string;
  logo?: string;
  address?: string;
  /** whole units; undefined = not read yet */
  amount?: number;
  usd?: number;
}
export interface PayRow extends PayRowIn {
  available: boolean;
  reason?: string;
  isDefault?: boolean;
}

/** Below this a bridge costs more than it moves (Layerswap / CCTP fees start around $0.10-$0.50). */
export const MIN_BRIDGE_USD = 1;

export const UNAVAILABLE = {
  noRoute: (chain: string) => `No route from ${chain} to Starknet right now`,
  dust: `Under $${MIN_BRIDGE_USD}: too small to bridge`,
  unread: "Balance not read yet",
} as const;

export function buildPayRows(o: {
  starknet: PayRowIn[];
  other: PayRowIn[];
  /** other-chain keys the route planner answered "no route" for (a definite answer, never an error) */
  dead?: ReadonlySet<string>;
  /** the default row (STRK), shown even at zero */
  defaultRow?: PayRowIn;
  /** the current pick: always kept */
  current?: string;
  minUsd?: number;
}): PayRow[] {
  const minUsd = o.minUsd ?? MIN_BRIDGE_USD;
  const dead = o.dead ?? new Set<string>();
  const out = new Map<string, PayRow>();
  const held = (r: PayRowIn) => r.amount !== undefined && Number.isFinite(r.amount) && r.amount > 0;
  for (const r of o.starknet) if (held(r) || r.key === o.current) out.set(r.key, { ...r, available: true });
  for (const r of o.other) {
    if (!held(r) && r.key !== o.current) continue;
    let reason: string | undefined;
    if (dead.has(r.key)) reason = UNAVAILABLE.noRoute(r.chain);
    else if (r.usd !== undefined && r.usd < minUsd) reason = UNAVAILABLE.dust;
    else if (r.amount === undefined) reason = UNAVAILABLE.unread;
    out.set(r.key, { ...r, available: !reason, reason });
  }
  if (o.defaultRow) {
    const d = out.get(o.defaultRow.key);
    out.set(o.defaultRow.key, { ...(d ?? { ...o.defaultRow, available: true }), isDefault: true });
  }
  const usdOf = (r: PayRow) => (r.usd !== undefined && Number.isFinite(r.usd) ? r.usd : -1);
  return [...out.values()].sort((a, b) => Number(b.available) - Number(a.available) || usdOf(b) - usdOf(a) || (b.amount ?? 0) - (a.amount ?? 0) || a.key.localeCompare(b.key));
}

/** A raw balance (decimal string, as the server sends it) in whole units; undefined when unread. Never reads more
 *  than the wallet holds: the whole part is exact, the fraction is floored to 9 digits. */
export function chainAmount(raw: string | null | undefined, decimals: number): number | undefined {
  if (raw === null || raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const b = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  return Number(b / base) + Number(((b % base) * 1_000_000_000n) / base) / 1e9;
}
