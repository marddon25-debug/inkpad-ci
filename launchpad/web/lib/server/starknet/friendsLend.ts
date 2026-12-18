import "server-only";
// Server reads for the friends lending page (lib/starknet/friendsLend.ts, cairo/friends_lend): every listed token's
// pool figures and, for an account, whether it is on the friends list, what it supplied, what it owes and its wallet
// balances. Read-only; every supply, borrow, repay and withdraw is the wallet's own transaction.
// Unread values stay null (the page shows "-"), never guessed.
import { fromU256, sameAddress, snAddress } from "../../starknet/encode";
import { FRIENDS_LEND, decodeLoan, decodeMarket, decodeTokens } from "../../starknet/friendsLend";
import { snCall } from "./rpc";
import { tokenMeta } from "./tokens";

export interface LendTokenRow {
  address: string;
  symbol: string;
  decimals: number;
  /** raw strings */
  unit: string;
  price: string;
  totalSupplied: string;
  totalBorrowed: string;
  usdcLocked: string;
  /** the account's own figures; null = no account or unread */
  mine: { supplied: string; debt: string; locked: string; balance: string | null } | null;
}
export interface LendView {
  enabled: boolean;
  lend: string;
  usdc: string;
  owner: string;
  borrowPaused: boolean;
  tokens: LendTokenRow[];
  /** null = no account */
  account: { isFriend: boolean; isOwner: boolean; usdcBalance: string | null } | null;
}

const memo = new Map<string, { at: number; v: LendView }>();
const MEMO_MS = 10_000;
const MAX_TOKENS = 30;
const u = (r: string[]) => fromU256(r[0], r[1]).toString();
const bal = (token: string, account: string) => snCall(token, "balance_of", [account]).then(u, () => null);

export async function lendView(accountIn: unknown, opts: { fresh?: boolean } = {}): Promise<LendView> {
  if (!FRIENDS_LEND) return { enabled: false, lend: "", usdc: "", owner: "", borrowPaused: false, tokens: [], account: null };
  const account = snAddress(accountIn);
  const hit = memo.get(account);
  if (!opts.fresh && hit && Date.now() - hit.at < MEMO_MS) return hit.v;
  const [usdcR, ownerR, pausedR, tokensR] = await Promise.all([
    snCall(FRIENDS_LEND, "usdc", []),
    snCall(FRIENDS_LEND, "owner", []),
    snCall(FRIENDS_LEND, "borrow_paused", []),
    snCall(FRIENDS_LEND, "tokens", []),
  ]);
  const usdc = snAddress(usdcR[0]), owner = snAddress(ownerR[0]);
  const list = decodeTokens(tokensR).slice(0, MAX_TOKENS);
  const rows = await Promise.all(list.map(async (address): Promise<LendTokenRow | null> => {
    const [m, meta] = await Promise.all([snCall(FRIENDS_LEND, "market", [address]).then(decodeMarket), tokenMeta(address).catch(() => null)]);
    if (!m?.listed) return null;
    let mine: LendTokenRow["mine"] = null;
    if (account) {
      const [s, l, b] = await Promise.all([
        snCall(FRIENDS_LEND, "supplied_of", [address, account]).then(u, () => null),
        snCall(FRIENDS_LEND, "loan_of", [address, account]).then(decodeLoan, () => null),
        bal(address, account),
      ]);
      if (s !== null && l) mine = { supplied: s, debt: l.debt.toString(), locked: l.locked.toString(), balance: b };
    }
    return {
      address,
      symbol: meta?.symbol ?? "token",
      decimals: meta?.decimals ?? 18,
      unit: m.unit.toString(),
      price: m.price.toString(),
      totalSupplied: m.totalSupplied.toString(),
      totalBorrowed: m.totalBorrowed.toString(),
      usdcLocked: m.usdcLocked.toString(),
      mine,
    };
  }));
  let acct: LendView["account"] = null;
  if (account) {
    const [f, ub] = await Promise.all([snCall(FRIENDS_LEND, "is_friend", [account]).then((r) => BigInt(r[0]) === 1n), bal(usdc, account)]);
    acct = { isFriend: f, isOwner: sameAddress(owner, account), usdcBalance: ub };
  }
  const v: LendView = { enabled: true, lend: FRIENDS_LEND, usdc, owner, borrowPaused: BigInt(pausedR[0]) === 1n, tokens: rows.filter((r): r is LendTokenRow => !!r), account: acct };
  memo.set(account, { at: Date.now(), v });
  if (memo.size > 500) memo.delete(memo.keys().next().value!);
  return v;
}
