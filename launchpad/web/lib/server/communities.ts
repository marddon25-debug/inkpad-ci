import "server-only";
import crypto from "node:crypto";
import { kvLoad, kvMutate } from "./kv";
import { verifyMember } from "./communityVerify";
import { COMMUNITY_CLOCK_SKEW, MAX_MEMBERS, WALLET_LABEL, applyAction, cleanSymbol, communityId, communityMessage, isWalletKind, memberId, parseMemberId, type CommunityStore as Store } from "../community";

/**
 * Token communities. A wallet joins by signing `communityMessage` (lib/community.ts); nothing is
 * sent on chain. Each community is ONE blob (atomic read-modify-write through kvMutate), plus a
 * directory blob with each community's member count for the /communities list.
 *
 * Replays: a signature is accepted only within COMMUNITY_CLOCK_SKEW of the server clock, and
 * never if it is not newer than the wallet's last recorded action here. A leave keeps a
 * tombstone for exactly that window (after it, any replayed join is too old on its own), so
 * an old "join" cannot undo a later "leave" and an old "leave" cannot undo a later "join".
 */

const DIRECTORY_KEY = "community:directory:v1";
const DIRECTORY_MAX = 2_000;

export interface CommunityView {
  chain: string;
  token: string;
  symbol: string;
  members: number;
  recent: { wallet: string; at: number }[];
  /** For the `me` the request asked about; undefined when it asked about nobody. */
  joined?: boolean;
  full: boolean;
}

export interface DirectoryRow {
  chain: string;
  token: string;
  symbol: string;
  members: number;
  updatedAt: number;
}

const storeKey = (key: string) => `community:v1:${crypto.createHash("sha1").update(key).digest("hex")}`;
const emptyStore = (chain: string, token: string) => (): Store => ({ chain, token, symbol: "", members: {}, left: {}, recent: [] });

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

function view(s: Store, me?: string): CommunityView {
  return {
    chain: s.chain,
    token: s.token,
    symbol: s.symbol,
    members: Object.keys(s.members).length,
    recent: s.recent.slice(0, 20),
    joined: me ? me in s.members : undefined,
    full: Object.keys(s.members).length >= MAX_MEMBERS,
  };
}

export async function readCommunity(chain: string, token: string, me?: string | null): Promise<CommunityView> {
  const id = communityId(chain, token);
  if (!id) throw bad("not a token the terminal serves");
  const s = await kvLoad<Store>(storeKey(id.key), emptyStore(id.chain, id.token)());
  // `me` is a member id (memberId); a bare EVM address is accepted as one.
  const m = String(me ?? "").trim();
  const who = /^0x[0-9a-fA-F]{40}$/.test(m) ? m.toLowerCase() : parseMemberId(m) ? m : undefined;
  return view(s, who);
}

export async function readDirectory(limit = 50): Promise<DirectoryRow[]> {
  const d = await kvLoad<Record<string, DirectoryRow>>(DIRECTORY_KEY, {});
  return Object.values(d)
    .filter((r) => r.members > 0)
    .sort((a, b) => b.members - a.members || b.updatedAt - a.updatedAt)
    .slice(0, Math.max(1, Math.min(200, limit)));
}

export async function actOnCommunity(input: {
  chain: unknown;
  token: unknown;
  wallet: unknown;
  walletKind?: unknown;
  action: unknown;
  at: unknown;
  signature: unknown;
  symbol?: unknown;
}): Promise<CommunityView> {
  const id = communityId(String(input.chain ?? ""), String(input.token ?? ""));
  if (!id) throw bad("not a token the terminal serves");
  const action = input.action === "join" || input.action === "leave" ? input.action : null;
  if (!action) throw bad("action must be join or leave");
  const walletKind = input.walletKind === undefined ? "evm" : input.walletKind;
  if (!isWalletKind(walletKind)) throw bad("unknown wallet type");
  const wallet = String(input.wallet ?? "").trim();
  const member = memberId(walletKind, wallet);
  if (!member) throw bad(`that is not a ${WALLET_LABEL[walletKind]} address`);
  const at = Number(input.at);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > COMMUNITY_CLOCK_SKEW) throw bad("your clock is out of sync - reload and retry");
  // The signature binds the CANONICAL chain/token, so two spellings of one token are one community.
  const text = communityMessage({ wallet, walletKind, chain: id.chain, token: id.token, action, at });
  const ok = await verifyMember(member, text, input.signature, { action, chain: id.chain, at });
  if (ok === "unreachable") throw Object.assign(bad(`couldn't reach the ${WALLET_LABEL[walletKind]} network to check your account - try again`, 503), { expose: true });
  if (!ok) throw bad("the signature does not match this wallet", 403);

  const result = await kvMutate<Store, { v: CommunityView; changed: boolean }>(storeKey(id.key), emptyStore(id.chain, id.token), (cur) => {
    const { next, changed } = applyAction(cur, { wallet: member, action, at, symbol: cleanSymbol(input.symbol) }, Date.now());
    return changed ? { next, result: { v: view(next, member), changed } } : { result: { v: view(cur, member), changed } };
  });
  if (result.changed) {
    const v = result.v;
    await kvMutate<Record<string, DirectoryRow>, null>(DIRECTORY_KEY, () => ({}), (d) => {
      if (v.members > 0) d[id.key] = { chain: v.chain, token: v.token, symbol: v.symbol, members: v.members, updatedAt: Date.now() };
      else delete d[id.key];
      const keys = Object.keys(d);
      if (keys.length > DIRECTORY_MAX) {
        // Keep the largest communities; the directory is a leaderboard, not the record.
        keys.sort((a, b) => d[a].members - d[b].members).slice(0, keys.length - DIRECTORY_MAX).forEach((k) => delete d[k]);
      }
      return { next: d, result: null };
    });
  }
  return result.v;
}
