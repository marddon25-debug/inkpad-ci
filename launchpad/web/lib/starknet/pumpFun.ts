// PUMP.FUN HOLDERS (owner 2026-12-12: "maybe you can group pump.fun holders info from pump.fun itself"). pump.fun runs
// on Starknet with one account per user, deployed by its relayer 0x02ca20c4…e446 and keyed by pump.fun's own key (not
// the user's EVM / Solana wallet). Measured 2026-12-12:
// - every deployed pump.fun account is class PumpKeyAccount 0x06d56db9…72e (OpenZeppelin SRC6 + SRC9, constructor
//   public_key: u256, IPumpKeyAccount.get_public_key); 28 of 30 recent DepositPool recipients had it, the other 2
//   (the owner's 0x0002ae84…39f3 among them) are not deployed yet (counterfactual: they hold tokens, no class to read);
// - those are named by the pump.fun DepositPool's own events (SwapForwarded recipient / SellDeposited who), which the
//   trade read already turns into rows "via pump.fun" (lib/starknet/realTrader.ts);
// - pump.fun's public profile API answers GET https://frontend-api-v3.pump.fun/users/<address, 64 hex digits> with
//   username, profile image, bio, followers and the account's canonical_evm_wallet / canonical_svm_wallet (404 "User not
//   found" otherwise; an unpadded address is a 404 too). No PnL endpoint found.
// Pure, no imports: scripts/starknet-pump-holders.test.mjs.

/** pump.fun's Starknet account class (PumpKeyAccount). */
export const PUMP_KEY_ACCOUNT_CLASS = "0x06d56db9771759b984ccac52e737641c9d670b10787d1835cbd6bc6f860ce72e";
export const PUMP_PROFILE_API = "https://frontend-api-v3.pump.fun/users/";

const canon = (a: string): string => { try { return "0x" + BigInt(a).toString(16); } catch { return String(a).toLowerCase(); } };
export const pad64 = (a: string): string => "0x" + BigInt(a).toString(16).padStart(64, "0");

/** How an account is known to be pump.fun's: its class hash on chain, a trade of this token that went through
 *  pump.fun's DepositPool / relayer and landed in it, or the DepositPool's own event naming it for this token. */
export type PumpHow = "class" | "trade" | "pool";

/** A pump.fun account's tag on a Holder book row. */
export interface PumpTag {
  how: PumpHow;
  /** from pump.fun's public profile, when it answered */
  username?: string;
  evm?: string;
  svm?: string;
}

/** The facts one account is judged on (class null = read and not deployed, undefined = not read). */
export interface PumpFacts { classHash?: string | null; viaPump?: boolean; poolEvent?: boolean }

/** A pump.fun account: its class is PumpKeyAccount, a pump.fun trade of the token landed in it, or the DepositPool's
 *  event named it (an account not deployed yet has no class to read: the owner's 0x0002ae84…39f3). */
export function pumpHow(f: PumpFacts): PumpHow | null {
  if (f.classHash && canon(f.classHash) === canon(PUMP_KEY_ACCOUNT_CLASS)) return "class";
  if (f.viaPump) return "trade";
  if (f.poolEvent) return "pool";
  return null;
}

/** The traders (canonical) of rows that went through pump.fun (`via: "pump.fun"`), never the relayer / pool itself. */
export function pumpTraders(trades: readonly { trader?: string | null; via?: string }[], key: (a: string) => string = canon, skip?: (a: string) => boolean): Set<string> {
  const out = new Set<string>();
  for (const t of trades) {
    if (t.via !== "pump.fun" || !t.trader) continue;
    try { if (BigInt(t.trader) === 0n) continue; } catch { continue; }
    if (skip?.(t.trader)) continue;
    out.add(key(t.trader));
  }
  return out;
}

/** pump.fun's DepositPool and the selectors of its two events that name the user (lib/starknet/realTrader.ts). */
export const PUMP_DEPOSIT_POOL = "0x01a1f406c0d47ac495db3bb3d79d3cc7be8df12f6d4b89efcaea09b53dab0501";
export const PUMP_EVENT_KEYS = ["0x1352fa573b24b830befabbd23a5013f40d6e45da35678b9cc3d1dc5e4d40f06", "0x38d323ebd72ff84df152f573c6ee24a524e9b47fcf3742d73c8c429d61280cd"];

/** The accounts the DepositPool's SwapForwarded (recipient) / SellDeposited (who) name for `token` (canonical): keys
 *  [selector, intent_id, account], data[0] the token. Other tokens' events and other contracts' are skipped. */
export function pumpPartiesOf(events: readonly { from_address: string; keys: string[]; data: string[] }[], token: string): Set<string> {
  const out = new Set<string>();
  const pool = canon(PUMP_DEPOSIT_POOL), t = canon(token), sels = new Set(PUMP_EVENT_KEYS.map(canon));
  for (const e of events) {
    if (canon(e.from_address) !== pool || e.keys?.length !== 3 || !sels.has(canon(e.keys[0]))) continue;
    if (!e.data?.length || canon(e.data[0]) !== t) continue;
    try { if (BigInt(e.keys[2]) === 0n) continue; } catch { continue; }
    out.add(canon(e.keys[2]));
  }
  return out;
}

export interface PumpProfile { username?: string; evm?: string; svm?: string }

/** pump.fun's public profile answer, cut to what the book shows; null when it is not a profile of `address`. */
export function parsePumpProfile(j: unknown, address: string): PumpProfile | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  if (typeof o.address !== "string") return null;
  try { if (BigInt(o.address) !== BigInt(address)) return null; } catch { return null; }
  const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
  const username = str(o.username, /^[A-Za-z0-9_.\-]{1,40}$/);
  const evm = str(o.canonical_evm_wallet, /^0x[0-9a-fA-F]{40}$/);
  const svm = str(o.canonical_svm_wallet, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  return { ...(username ? { username } : {}), ...(evm ? { evm: evm.toLowerCase() } : {}), ...(svm ? { svm } : {}) };
}

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
/** "pump.fun: @0xvault, EVM 0x5023…f215" ("pump.fun" alone when no profile answered). */
export function pumpLabel(t: PumpTag | undefined): string {
  if (!t) return "";
  const parts = [t.username ? `@${t.username}` : "", t.evm ? `EVM ${short(t.evm)}` : "", t.svm ? `SOL ${short(t.svm)}` : ""].filter(Boolean);
  return parts.length ? `pump.fun: ${parts.join(", ")}` : "pump.fun";
}

/** The pump.fun group of a Holder book: wallets with a pump.fun tag, holders now and exited. */
export interface PumpSummary {
  holders: number;
  exited: number;
  /** whole tokens held now by the group, and its share of supply (null: supply unknown) */
  held: number;
  heldPct: number | null;
  investedUsd: number; investedUnknown: number;
  /** realized + unrealized (bought part at the price now); unknown never counts as 0 */
  totalUsd: number; totalUnknown: number;
}

type Row = { address: string; balance: number; kind: string; exited?: boolean; buys: number; sells: number; investedUsd: number | null; realizedUsd: number | null; costUsd: number | null; boughtHeld: number; pumpFun?: PumpTag };

export function pumpSummary(rows: readonly Row[], priceUsd: number, supply: number): PumpSummary {
  const s: PumpSummary = { holders: 0, exited: 0, held: 0, heldPct: null, investedUsd: 0, investedUnknown: 0, totalUsd: 0, totalUnknown: 0 };
  const px = priceUsd > 0 && Number.isFinite(priceUsd) ? priceUsd : 0;
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r.pumpFun || r.kind !== "wallet") continue;
    const k = canon(r.address);
    if (seen.has(k)) continue;
    seen.add(k);
    if (r.exited || !(r.balance > 0)) s.exited++; else { s.holders++; s.held += r.balance; }
    if (r.buys > 0) {
      if (r.investedUsd === null) s.investedUnknown++; else s.investedUsd += r.investedUsd;
      const unreal = r.boughtHeld > 1e-9 ? (r.costUsd !== null && px > 0 ? r.boughtHeld * px - r.costUsd : null) : 0;
      if (r.realizedUsd === null || unreal === null) s.totalUnknown++; else s.totalUsd += r.realizedUsd + unreal;
    }
  }
  if (supply > 0) s.heldPct = (s.held / supply) * 100;
  return s;
}
