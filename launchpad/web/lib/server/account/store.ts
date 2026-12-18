import "server-only";
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { normalizeUsername, parseAvatar, validateUsername, type AvatarMime } from "@/lib/account/core";

// KV layout for accounts (all keys lowercase-address based):
//   accounts:v1            ONE blob {byAddr, byName} - one blob so a username claim and its index
//                          entry land in the same compare-and-set (two blobs could hand one name
//                          to two wallets under a race).
//   avatar:v1:<addr>       {mime, b64, v} - per wallet, so the accounts blob stays small.
//   follow:out:v1:<addr>   wallets <addr> follows
//   follow:in:v1:<addr>    wallets following <addr>
// The display name, bio and PnL opt-in stay where they always were (lib/server/profiles.ts).

export interface AccountRec {
  username: string; // "" = none
  usernameAt: number;
  avatarV: number; // 0 = no avatar; bumps on every upload (cache-busts the image URL)
  revokedBefore: number; // session tokens issued before this are refused
  createdAt: number;
}
interface Accounts {
  byAddr: Record<string, AccountRec>;
  byName: Record<string, string>;
}
const KEY = "accounts:v1";
const MAX_ACCOUNTS = 50_000;
const USERNAME_COOLDOWN_MS = 60 * 60 * 1000;
const FOLLOW_MAX = 1_000;
const FOLLOWERS_MAX = 100_000;
const emptyAccounts = (): Accounts => ({ byAddr: {}, byName: {} });
const ADDR = /^0x[0-9a-f]{40}$/;

const refuse = (message: string, status = 400): never => {
  throw Object.assign(new Error(message), { status, expose: true });
};
const blankRec = (now: number): AccountRec => ({ username: "", usernameAt: 0, avatarV: 0, revokedBefore: 0, createdAt: now });

export async function getAccount(address: string): Promise<AccountRec | null> {
  const lc = address.toLowerCase();
  if (!ADDR.test(lc)) return null;
  const s = await kvLoad<Accounts>(KEY, emptyAccounts());
  return s.byAddr?.[lc] ?? null;
}

export async function revokedBefore(address: string): Promise<number> {
  return (await getAccount(address))?.revokedBefore ?? 0;
}

export async function addressForUsername(name: string): Promise<string | null> {
  const u = normalizeUsername(name);
  if (!u) return null;
  const s = await kvLoad<Accounts>(KEY, emptyAccounts());
  return s.byName?.[u] ?? null;
}

/** Usernames for many wallets at once (one blob read). */
export async function usernamesFor(addresses: string[]): Promise<Record<string, { username: string; avatarV: number }>> {
  const s = await kvLoad<Accounts>(KEY, emptyAccounts());
  const out: Record<string, { username: string; avatarV: number }> = {};
  for (const a of addresses) {
    const r = s.byAddr?.[a.toLowerCase()];
    if (r && (r.username || r.avatarV)) out[a.toLowerCase()] = { username: r.username, avatarV: r.avatarV };
  }
  return out;
}

function upsert(s: Accounts, lc: string, now: number): AccountRec {
  let r = s.byAddr[lc];
  if (!r) {
    if (Object.keys(s.byAddr).length >= MAX_ACCOUNTS) refuse("Account store is full.", 507);
    r = s.byAddr[lc] = blankRec(now);
  }
  return r;
}

/** Claim / change / clear (`""`) a username. Unique case-insensitively, 1 h between changes. */
export async function setUsername(address: string, raw: string, now = Date.now()): Promise<AccountRec> {
  const lc = address.toLowerCase();
  const u = normalizeUsername(raw);
  if (u) {
    const why = validateUsername(u);
    if (why) refuse(why);
  }
  return kvMutate<Accounts, AccountRec>(KEY, emptyAccounts, (s) => {
    s.byAddr ??= {};
    s.byName ??= {};
    const cur = s.byAddr[lc];
    if ((cur?.username ?? "") === u) return { result: cur ?? blankRec(now) };
    if (u && s.byName[u] && s.byName[u] !== lc) refuse("That username is taken.", 409);
    if (cur?.username && now - (cur.usernameAt || 0) < USERNAME_COOLDOWN_MS) refuse("You can change your username once an hour.", 429);
    const r = upsert(s, lc, now);
    if (r.username && s.byName[r.username] === lc) delete s.byName[r.username];
    r.username = u;
    r.usernameAt = now;
    if (u) s.byName[u] = lc;
    return { next: s, result: { ...r } };
  });
}

export async function setAvatar(address: string, dataUrl: string | null, now = Date.now()): Promise<AccountRec> {
  const lc = address.toLowerCase();
  let parsed: { mime: AvatarMime; bytes: Uint8Array } | null = null;
  if (dataUrl) {
    const p = parseAvatar(dataUrl);
    if ("error" in p) refuse(p.error);
    parsed = p as { mime: AvatarMime; bytes: Uint8Array };
  }
  const rec = await kvMutate<Accounts, AccountRec>(KEY, emptyAccounts, (s) => {
    s.byAddr ??= {};
    s.byName ??= {};
    const r = upsert(s, lc, now);
    r.avatarV = parsed ? Math.max(now, (r.avatarV || 0) + 1) : 0;
    return { next: s, result: { ...r } };
  });
  await kvMutate<{ mime: string; b64: string; v: number } | null, void>(`avatar:v1:${lc}`, () => null, () => ({
    next: parsed ? { mime: parsed.mime, b64: Buffer.from(parsed.bytes).toString("base64"), v: rec.avatarV } : null,
    result: undefined,
  }));
  return rec;
}

export async function getAvatar(address: string): Promise<{ mime: string; bytes: Buffer; v: number } | null> {
  const lc = address.toLowerCase();
  if (!ADDR.test(lc)) return null;
  const a = await kvLoad<{ mime: string; b64: string; v: number } | null>(`avatar:v1:${lc}`, null);
  if (!a?.b64 || !/^image\/(png|jpeg|webp)$/.test(a.mime)) return null;
  return { mime: a.mime, bytes: Buffer.from(a.b64, "base64"), v: a.v };
}

/** "Sign out everywhere": every session token issued before now stops working. */
export async function revokeSessions(address: string, now = Date.now()): Promise<void> {
  const lc = address.toLowerCase();
  await kvMutate<Accounts, void>(KEY, emptyAccounts, (s) => {
    s.byAddr ??= {};
    s.byName ??= {};
    upsert(s, lc, now).revokedBefore = now;
    return { next: s, result: undefined };
  });
}

// ---- follows ----
const outKey = (a: string) => `follow:out:v1:${a}`;
const inKey = (a: string) => `follow:in:v1:${a}`;

export async function setFollow(follower: string, target: string, follow: boolean): Promise<{ following: boolean }> {
  const f = follower.toLowerCase();
  const t = target.toLowerCase();
  if (!ADDR.test(t)) refuse("Bad wallet address.");
  if (f === t) refuse("You can't follow yourself.");
  // Two keys, each updated idempotently (set add / remove). Out first: it is the follower's own
  // list and carries the cap; a crash between the two leaves at worst a stale follower count.
  await kvMutate<string[], void>(outKey(f), () => [], (cur) => {
    const has = cur.includes(t);
    if (follow === has) return { result: undefined };
    if (follow && cur.length >= FOLLOW_MAX) refuse(`You can follow up to ${FOLLOW_MAX} wallets.`);
    return { next: follow ? [...cur, t] : cur.filter((x) => x !== t), result: undefined };
  });
  await kvMutate<string[], void>(inKey(t), () => [], (cur) => {
    const has = cur.includes(f);
    if (follow === has) return { result: undefined };
    return { next: follow ? [...cur, f].slice(-FOLLOWERS_MAX) : cur.filter((x) => x !== f), result: undefined };
  });
  return { following: follow };
}

export async function followLists(address: string): Promise<{ followers: string[]; following: string[] }> {
  const lc = address.toLowerCase();
  const [followers, following] = await Promise.all([kvLoad<string[]>(inKey(lc), []), kvLoad<string[]>(outKey(lc), [])]);
  return { followers, following };
}
