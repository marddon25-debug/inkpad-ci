// Friends lending pool (cairo/friends_lend, FriendsLend): the owner and a friends list supply tokens; a friend locks
// USDC at the owner's fixed price and borrows; repaying the tokens returns the USDC. No interest, no liquidation,
// no due date. Pure and client-safe: the address, the math, the call builders and the decoders. No network.
//
// Off until NEXT_PUBLIC_STARKPAD_LEND holds the deployed address (see cairo/friends_lend/DEPLOY.md).
import { fromU256, hexFelt, sameAddress, snAddress, u256, type SnCall } from "./encode";

/** The deployed FriendsLend, or "" (the page is a 404). */
export const FRIENDS_LEND: string = snAddress(process.env.NEXT_PUBLIC_STARKPAD_LEND ?? "");
export const friendsLendOn = (): boolean => !!FRIENDS_LEND;

/** USDC to lock for `amount` (raw) of a token: amount x price / unit, rounded UP. The contract's `usdc_for`. */
export function usdcFor(amount: bigint, price: bigint, unit: bigint): bigint {
  if (amount <= 0n || price <= 0n || unit <= 0n) return 0n;
  const n = amount * price;
  return n % unit === 0n ? n / unit : n / unit + 1n;
}

/** USDC released when `paid` of `debt` comes back: all of it on a full repay, else the share rounded DOWN. */
export function usdcBack(locked: bigint, paid: bigint, debt: bigint): bigint {
  if (paid <= 0n || debt <= 0n) return 0n;
  return paid >= debt ? locked : (locked * paid) / debt;
}

export interface LendMarket {
  listed: boolean;
  unit: bigint;
  /** USDC base units (6 dp) per ONE whole token; 0 = borrowing closed */
  price: bigint;
  totalSupplied: bigint;
  totalBorrowed: bigint;
  usdcLocked: bigint;
}

/** `market(token)`: bool + five u256. null = not the expected shape. */
export function decodeMarket(r: string[]): LendMarket | null {
  if (r.length < 11) return null;
  const at = (i: number) => fromU256(r[i], r[i + 1]);
  return { listed: BigInt(r[0]) === 1n, unit: at(1), price: at(3), totalSupplied: at(5), totalBorrowed: at(7), usdcLocked: at(9) };
}

/** `tokens()`: [n, ...addresses]. */
export function decodeTokens(r: string[]): string[] {
  if (!r.length) return [];
  const n = Number(BigInt(r[0]));
  return r.slice(1, 1 + n).map((a) => snAddress(a)).filter(Boolean);
}

/** `loan_of`: (tokens owed, USDC locked). */
export const decodeLoan = (r: string[]): { debt: bigint; locked: bigint } | null => (r.length < 4 ? null : { debt: fromU256(r[0], r[1]), locked: fromU256(r[2], r[3]) });

const need = (lend?: string): string => {
  const a = lend || FRIENDS_LEND;
  if (!a) throw new Error("the lending pool is not deployed yet");
  return a;
};
/** approve(pool, EXACTLY the amount): nothing else can ever be pulled. */
const approve = (token: string, lend: string, amount: bigint): SnCall => ({ contract_address: token, entry_point: "approve", calldata: [hexFelt(BigInt(lend)), ...u256(amount)] });
const positive = (v: bigint) => { if (v <= 0n) throw new Error("enter an amount"); };

/** Supply: approve the token, then supply (one transaction). */
export function supplyCalls(a: { lend?: string; token: string; amount: bigint }): SnCall[] {
  const lend = need(a.lend);
  positive(a.amount);
  return [approve(a.token, lend, a.amount), { contract_address: lend, entry_point: "supply", calldata: [hexFelt(BigInt(a.token)), ...u256(a.amount)] }];
}

export function withdrawCalls(a: { lend?: string; token: string; amount: bigint }): SnCall[] {
  const lend = need(a.lend);
  positive(a.amount);
  return [{ contract_address: lend, entry_point: "withdraw", calldata: [hexFelt(BigInt(a.token)), ...u256(a.amount)] }];
}

/** Borrow: approve exactly the USDC to lock, then borrow with that same figure as the ceiling, so a price the owner
 *  changed in between reverts instead of locking more. */
export function borrowCalls(a: { lend?: string; usdc: string; token: string; amount: bigint; price: bigint; unit: bigint }): SnCall[] {
  const lend = need(a.lend);
  positive(a.amount);
  if (sameAddress(a.token, a.usdc)) throw new Error("USDC is the collateral, not a token to borrow");
  const lock = usdcFor(a.amount, a.price, a.unit);
  if (lock <= 0n) throw new Error("this token has no price yet");
  return [approve(a.usdc, lend, lock), { contract_address: lend, entry_point: "borrow", calldata: [hexFelt(BigInt(a.token)), ...u256(a.amount), ...u256(lock)] }];
}

/** Repay: approve the token, then repay; the USDC comes back in the same transaction. */
export function repayCalls(a: { lend?: string; token: string; amount: bigint; debt: bigint }): SnCall[] {
  const lend = need(a.lend);
  positive(a.amount);
  if (a.amount > a.debt) throw new Error("that is more than you owe");
  return [approve(a.token, lend, a.amount), { contract_address: lend, entry_point: "repay", calldata: [hexFelt(BigInt(a.token)), ...u256(a.amount)] }];
}

// ── owner ──
export const setFriendCall = (account: string, allowed: boolean, lend?: string): SnCall => {
  const acct = snAddress(account);
  if (!acct) throw new Error("not a Starknet address");
  return { contract_address: need(lend), entry_point: "set_friend", calldata: [acct, allowed ? "0x1" : "0x0"] };
};
/** `price` = USDC base units per ONE whole token (2_500_000 = $2.50). 0 closes borrowing of the token. */
export const setPriceCall = (token: string, price: bigint, lend?: string): SnCall => {
  const t = snAddress(token);
  if (!t) throw new Error("not a Starknet address");
  if (price < 0n) throw new Error("bad price");
  return { contract_address: need(lend), entry_point: "set_price", calldata: [t, ...u256(price)] };
};
export const setBorrowPausedCall = (paused: boolean, lend?: string): SnCall => ({ contract_address: need(lend), entry_point: "set_borrow_paused", calldata: [paused ? "0x1" : "0x0"] });

/**
 * What a TVL site may count (DefiLlama's rule): the locked USDC and supplied third-party tokens are TVL; the
 * protocol's OWN tokens sitting in the pool are reported apart ("staking" / own token), never in the headline.
 * `inPool` = supplied - borrowed (what the contract holds).
 */
export function tvlSplit(markets: { token: string; inPool: bigint }[], usdcLocked: bigint, usdc: string, ownTokens: string[]): { tvl: { token: string; raw: bigint }[]; ownToken: { token: string; raw: bigint }[] } {
  const own = (t: string) => ownTokens.some((o) => sameAddress(o, t));
  const tvl = usdcLocked > 0n ? [{ token: snAddress(usdc), raw: usdcLocked }] : [];
  const ownToken: { token: string; raw: bigint }[] = [];
  for (const m of markets) {
    if (m.inPool <= 0n) continue;
    (own(m.token) ? ownToken : tvl).push({ token: snAddress(m.token), raw: m.inPool });
  }
  return { tvl, ownToken };
}
