// REAL WALLETS ONLY (owner 2026-12-12: "real addresses not a bridge or proxy or something"). A Starknet swap's trader is
// the wallet whose token balance moved: the final recipient of a buy, the source of a sell. Never the transaction's
// sender when the sender is a relayer, solver, paymaster or router, and never a contract the tokens only passed
// through. Measured 2026-12-12: pump.fun's Starknet buys are sent by its relayer 0x02ca20c4…e446 (an OpenZeppelin
// account, ~27k txs) calling swap_and_forward on pump.fun's DepositPool 0x01a1f406…0501, which swaps USDC through
// AVNU and forwards the tokens to the buyer's own pump.fun Starknet account (PumpKeyAccount class 0x06d56db9…). The
// launch read (lib/server/starknet/tape.ts) took the sender as the trader: two STARKPerps buys ($247) sat on the
// relayer, and the wallet that holds the 32.1M tokens showed "received, no buys".
// Pure, no imports: scripts/starknet-real-trader.test.mjs.

const canon = (a: string): string => { try { return "0x" + BigInt(a).toString(16); } catch { return String(a).toLowerCase(); } };

/** Contracts and relayers a swap passes through: never a holder, never a trader; the trade row may say "via <name>".
 *  (Layerswap delivers with plain transfers, not swaps: no trade to re-attribute. Add its solver here once measured.) */
export const INTERMEDIARIES: ReadonlyMap<string, string> = new Map([
  ["0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b", "Ekubo"], // Ekubo core
  ["0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e", "Ekubo router"],
  ["0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067", "Ekubo positions"],
  ["0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f", "AVNU"], // AVNU exchange
  ["0x0127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f", "AVNU paymaster"], // paymaster forwarder
  ["0x03481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee", "StarkPad router"],
  ["0x01a1f406c0d47ac495db3bb3d79d3cc7be8df12f6d4b89efcaea09b53dab0501", "pump.fun"], // pump.fun DepositPool (swap_and_forward)
  ["0x02ca20c433ba4e18012144c0e1a9def285bda1626929cde36a9cb7bb4924e446", "pump.fun"], // pump.fun relayer (operator)
].map(([a, n]) => [canon(a), n] as [string, string]));

export const intermediaryName = (a: string | undefined | null, extra?: ReadonlyMap<string, string>): string | null =>
  a ? INTERMEDIARIES.get(canon(a)) ?? extra?.get(canon(a)) ?? null : null;
export const isIntermediary = (a: string | undefined | null, extra?: ReadonlyMap<string, string>): boolean => intermediaryName(a, extra) !== null;

type Ev = { from_address: string; keys: string[]; data: string[] };
const TRANSFER = 0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9n;
// pump.fun DepositPool events (starknet_pool::pool::DepositPool): keys [selector, intent_id, recipient|who], data[0] the
// token. Selectors: sn_keccak("SwapForwarded") / sn_keccak("SellDeposited") (starknet.js getSelectorFromName, 2026-12-12).
const PUMP_POOL = canon("0x01a1f406c0d47ac495db3bb3d79d3cc7be8df12f6d4b89efcaea09b53dab0501");
export const PUMP_SWAP_FORWARDED = 0x1352fa573b24b830befabbd23a5013f40d6e45da35678b9cc3d1dc5e4d40f06n;
export const PUMP_SELL_DEPOSITED = 0x38d323ebd72ff84df152f573c6ee24a524e9b47fcf3742d73c8c429d61280cdn;

const u256 = (lo?: string, hi?: string): bigint => BigInt(lo ?? "0x0") + (BigInt(hi ?? "0x0") << 128n);
const pad = (a: string): string => "0x" + BigInt(a).toString(16).padStart(64, "0");

/** Every token Transfer of `token` in the receipt, both layouts (from/to in keys, or in data). */
export function tokenTransfers(events: readonly Ev[], token: string): { from: string; to: string; amount: bigint }[] {
  const t = canon(token);
  const out: { from: string; to: string; amount: bigint }[] = [];
  for (const e of events) {
    if (canon(e.from_address) !== t || !e.keys?.length || BigInt(e.keys[0]) !== TRANSFER) continue;
    const [from, to, lo, hi] = e.keys.length === 3 ? [e.keys[1], e.keys[2], e.data[0], e.data[1]] : [e.data[0], e.data[1], e.data[2], e.data[3]];
    if (from === undefined || to === undefined) continue;
    out.push({ from: canon(from), to: canon(to), amount: u256(lo, hi) });
  }
  return out;
}

export interface RealTrader {
  /** the end wallet, padded to 64 hex digits; null when no wallet's balance moved the trade's way and the sender is
   *  itself an intermediary */
  trader: string | null;
  /** the intermediary the trade went through, when there was one other than Ekubo itself (the relayer's / pool's name) */
  via?: string;
}

/** The end wallet of a `side` trade of `token` in one receipt: net token movement per address over every Transfer of
 *  the token, intermediaries left out; a buy goes to the largest net receiver, a sell to the largest net sender. A
 *  contract the tokens only passed through nets to zero and is never picked. No such wallet: pump.fun's own event
 *  (SwapForwarded's recipient / SellDeposited's seller), else the sender unless it is an intermediary. */
export function realTrader(events: readonly Ev[], token: string, side: "buy" | "sell", sender?: string | null, extra?: ReadonlyMap<string, string>): RealTrader {
  const net = new Map<string, bigint>();
  let viaName: string | undefined;
  const touch = (a: string) => { const n = intermediaryName(a, extra); if (n && n !== "Ekubo" && n !== "Ekubo router" && !viaName) viaName = n; };
  for (const x of tokenTransfers(events, token)) {
    touch(x.from); touch(x.to);
    net.set(x.from, (net.get(x.from) ?? 0n) - x.amount);
    net.set(x.to, (net.get(x.to) ?? 0n) + x.amount);
  }
  const sn = sender ? intermediaryName(sender, extra) : null;
  const via = sn ?? viaName;
  let best: [string, bigint] | null = null;
  for (const [a, v] of net) {
    if (isIntermediary(a, extra) || BigInt(a) === 0n) continue;
    if (side === "buy" ? v <= 0n : v >= 0n) continue;
    if (!best || (side === "buy" ? v > best[1] : v < best[1])) best = [a, v];
  }
  if (best) return { trader: pad(best[0]), ...(via ? { via } : {}) };
  const pump = pumpParty(events, token, side);
  if (pump) return { trader: pump, via: "pump.fun" };
  if (sender && !sn && BigInt(sender) !== 0n) return { trader: pad(sender), ...(via ? { via } : {}) };
  return { trader: null, ...(via ? { via } : {}) };
}

/** pump.fun's DepositPool names the user itself: SwapForwarded(intent_id, recipient; buy_asset, amount_out, ...) on a
 *  buy, SellDeposited(intent_id, who; sell_asset, amount_in, ...) on a sell. */
export function pumpParty(events: readonly Ev[], token: string, side: "buy" | "sell"): string | null {
  const sel = side === "buy" ? PUMP_SWAP_FORWARDED : PUMP_SELL_DEPOSITED;
  for (const e of events) {
    if (canon(e.from_address) !== PUMP_POOL || e.keys?.length !== 3 || BigInt(e.keys[0]) !== sel) continue;
    if (!e.data?.length || canon(e.data[0]) !== canon(token)) continue;
    if (BigInt(e.keys[2]) === 0n || isIntermediary(e.keys[2])) continue;
    return pad(e.keys[2]);
  }
  return null;
}

/** A stored row whose trader is an intermediary needs its receipt read again (read-time fix of rows stored before). */
export const needsRealTrader = (t: { trader?: string | null }): boolean => !t.trader || BigInt(t.trader) === 0n || isIntermediary(t.trader);
