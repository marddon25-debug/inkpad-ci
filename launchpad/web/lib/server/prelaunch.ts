import "server-only";
import crypto from "node:crypto";
import { getAddress } from "viem";
import { sanitizeLogo } from "./read";
import { isVerified, verifySignature } from "./verify";
import { kvLoad, kvMutate } from "./kv";

// Prelaunch registry - devs PREPARE a launch before deploying it, so they can run
// marketing (share a countdown page, socials, KYC badge) ahead of go-live. Fully
// off-chain (no funds held): a signed metadata record that shows on the Upcoming board
// and links to the real token once launched. Ownership is proven by a signature from the
// creator address (stops anyone registering a fake prelaunch for someone else's project).
export interface Socials {
  website?: string;
  twitter?: string;
  telegram?: string;
  discord?: string;
}
export interface Prelaunch {
  id: string;
  chain: string;
  creator: string; // checksummed creator address
  name: string;
  symbol: string;
  description: string;
  pitch: string;
  sector: string;
  socials: Socials;
  logo: string;
  launchAt: number; // scheduled launch, unix seconds
  createdAt: number;
  status: "upcoming" | "launched" | "cancelled";
  tokenAddress?: string; // set when the creator marks it launched
  followers: number; // "notify me" count - pre-launch social proof
  presaleId?: string; // on-chain PresaleVault id (uint256 as string) - set when this is a live presale
}
/** `kyc: null` = the attestation registry did not answer. NOT `false`: this board renders
 *  "Creator not KYC-verified" for `false`, which is a claim about a person, and the registry
 *  being unreachable is not evidence for it. Same distinction as `UNREAD_KYC` on the feed. */
export type PrelaunchView = Prelaunch & { kyc: boolean | null };

const MAX_ITEMS = 2000;
const MAX_HORIZON = 120 * 24 * 3600; // a launch can be scheduled up to 120 days out
// An "upcoming" launch whose date passed this long ago was abandoned. It stops occupying
// the board (which sorts by ascending launchAt, so the oldest dead ones sat at the top)
// and becomes eligible for eviction.
const STALE_AFTER = 30 * 24 * 3600;

type Store = { items: Record<string, Prelaunch>; follows: Record<string, 1> };
const KEY = "prelaunch";
const empty = (): Store => ({ items: {}, follows: {} });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

/** Ownership proof for every write here. The shared check is ERC-1271-aware, so a Safe can
 *  own a prelaunch; the old fixed 130-hex guard rejected those blobs before verification
 *  even ran. Never throws - a bad signature is a `false`, which callers turn into a 403. */
const signedBy = (address: string, message: string, signature: unknown, chain: string): Promise<boolean> =>
  verifySignature(address, message, signature, chain);
const cap = (s: unknown, n: number) => String(s ?? "").slice(0, n);
function cleanSocials(j: any): Socials {
  const out: Socials = {};
  for (const k of ["website", "twitter", "telegram", "discord"] as const) {
    const v = String(j?.[k] ?? "").trim();
    if (/^https:\/\/[^\s]{1,200}$/i.test(v)) out[k] = v; // https-only, bounded
  }
  return out;
}
// `isVerified` throws when the registry did not read (see ./verify). A board that cannot
// reach it must not answer the question at all - null, and the page says "not checked".
const withKyc = async (p: Prelaunch): Promise<PrelaunchView> => ({
  ...p,
  kyc: await isVerified(p.creator).catch(() => null),
});

/** Canonical message the creator signs to register (proves they own the address). */
export function prelaunchMessage(creator: string, symbol: string, launchAt: number): string {
  return `0xvault.fun prelaunch\ncreator: ${getAddress(creator)}\nsymbol: ${symbol}\nlaunchAt: ${launchAt}`;
}
/** Canonical message for cancel (owner-only). */
export function prelaunchActionMessage(action: "cancel", id: string): string {
  return `0xvault.fun prelaunch ${action}\nid: ${id}`;
}
/** Canonical message for "launched" - binds the DEPLOYED TOKEN so a captured signature
 *  can't be replayed to re-point the prelaunch at a different (malicious) token. */
export function prelaunchLaunchMessage(id: string, tokenAddress: string): string {
  return `0xvault.fun prelaunch launch\nid: ${id}\ntoken: ${getAddress(tokenAddress)}`;
}

const genId = (): string => crypto.randomUUID(); // collision-free unique id per prelaunch

export interface AddInput {
  chain: string;
  creator: string;
  name: string;
  symbol: string;
  description?: string;
  pitch?: string;
  sector?: string;
  socials?: any;
  logo?: unknown;
  launchAt: number;
  presaleId?: string | number; // on-chain PresaleVault id, when this prelaunch has an open presale
}

/** Register a prelaunch. Requires a signature from `creator` over prelaunchMessage. */
export async function add(input: AddInput, signature: `0x${string}`): Promise<PrelaunchView> {
  if (!isAddr(input.creator)) throw Object.assign(new Error("bad creator"), { status: 400 });
  const creator = getAddress(input.creator);
  const symbol = cap(input.symbol, 32).trim().toUpperCase();
  const name = cap(input.name, 96).trim();
  const launchAt = Math.floor(Number(input.launchAt) || 0);
  if (!name || !symbol) throw Object.assign(new Error("name + symbol required"), { status: 400 });
  const now = Math.floor(Date.now() / 1000);
  if (!(launchAt > now - 3600)) throw Object.assign(new Error("launch time must be in the future"), { status: 400 });
  if (launchAt > now + MAX_HORIZON) throw Object.assign(new Error("launch time is too far out"), { status: 400 });

  const chain = cap(input.chain, 40);
  const ok = await signedBy(creator, prelaunchMessage(creator, symbol, launchAt), signature, chain);
  if (!ok) throw Object.assign(new Error("signature must be from the creator address"), { status: 403 });

  // Everything that needs a signature check or sanitising is done ABOVE; the apply below
  // reads only the snapshot it is handed, so it is safe to replay on a lost CAS race.
  const fields = {
    description: cap(input.description, 600),
    pitch: cap(input.pitch, 2000),
    sector: ["meme", "ai", "ai-agents", "games", "rwa", "defi", "depin", "social", "infra"].includes(String(input.sector))
      ? String(input.sector)
      : "meme",
    socials: cleanSocials(input.socials),
    logo: sanitizeLogo(input.logo),
  };
  // Minted here, not per attempt: a replay must not produce a second id for one registration.
  const newId = genId();
  const presaleIn = /^\d{1,78}$/.test(String(input.presaleId ?? "")) ? String(input.presaleId) : undefined;

  // Atomic. The whole board is one blob, so under kvLoad/kvSave two creators registering at
  // the same moment kept only the later write - the other dev's launch page simply never
  // existed, with a valid signature and a 200 behind it.
  const entry = await kvMutate<Store, Prelaunch>(KEY, empty, (s) => {
    // one active (upcoming) prelaunch per creator+symbol+chain - re-registering updates it
    const existing = Object.values(s.items).find(
      (p) => p.status === "upcoming" && p.chain === chain && p.creator === creator && p.symbol === symbol,
    );
    const id = existing?.id ?? newId;
    const e: Prelaunch = {
      id,
      chain,
      creator,
      name,
      symbol,
      ...fields,
      launchAt,
      createdAt: existing?.createdAt ?? now,
      status: "upcoming",
      followers: existing?.followers ?? 0,
      // a uint256 id (≤78 digits); keep the prior one if this update omits it
      presaleId: presaleIn ?? existing?.presaleId,
    };
    if (Object.keys(s.items).length >= MAX_ITEMS && !existing) {
      // Prefer a finished entry; otherwise fall back to the oldest PAST-DUE upcoming one.
      // Registration costs only a signature (keypairs are free), so an evict-only-finished
      // rule was unenforceable: once every entry was "upcoming" nothing was ever reclaimed
      // and the store grew past the cap on every write.
      const finished = Object.values(s.items).filter((p) => p.status !== "upcoming");
      const pastDue = Object.values(s.items).filter((p) => p.status === "upcoming" && p.launchAt < now - STALE_AFTER);
      const victim = [...finished, ...pastDue].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!victim) throw Object.assign(new Error("the prelaunch board is full - try again later"), { status: 507 });
      delete s.items[victim.id];
    }
    s.items[id] = e;
    return { next: s, result: e };
  });
  return withKyc(entry);
}

/** Upcoming (soonest first) + recently-launched entries for a chain, with KYC status. */
export async function list(chain: string): Promise<PrelaunchView[]> {
  const s = await load();
  const now = Math.floor(Date.now() / 1000);
  const rows = Object.values(s.items)
    .filter((p) => p.chain === chain && p.status !== "cancelled")
    // Keep upcoming (but not ones abandoned long past their date - the board sorts by
    // ascending launchAt, so those would otherwise permanently occupy the first slots and
    // push genuine launches off the 200-row window), plus launches from the last 7 days.
    .filter((p) =>
      p.status === "upcoming"
        ? p.launchAt > now - STALE_AFTER
        : !!p.tokenAddress && p.launchAt > now - 7 * 86400,
    )
    .sort((a, b) => {
      // upcoming first (soonest launch first), then launched (most recent first)
      const au = a.status === "upcoming" ? 0 : 1;
      const bu = b.status === "upcoming" ? 0 : 1;
      return au - bu || (au === 0 ? a.launchAt - b.launchAt : b.launchAt - a.launchAt);
    })
    .slice(0, 200);
  return Promise.all(rows.map(withKyc));
}

export async function get(id: string): Promise<PrelaunchView | null> {
  const p = (await load()).items[id];
  return p ? withKyc(p) : null;
}

/**
 * "Notify me" - dedup by IP, returns the new follower count.
 *
 * UNTRUSTED social proof, and displayed as nothing more: the only identity behind a follow
 * is a caller-influenced IP, so anyone with a pool of addresses can run the number up.
 * Treat it as a vanity metric, never as a signal a buyer should lean on.
 *
 * The dedup map is KV-persisted, so it was a write-amplified memory leak: every new
 * id:ip pair grew a blob we reload on every read. Cap it and evict the OLDEST keys (plain
 * objects keep string-key insertion order, and that order survives the JSON round-trip).
 * The tradeoff is honest: an evicted IP can follow the same entry again and re-increment,
 * which is fine for a metric that was never trustworthy to begin with.
 */
const MAX_FOLLOWS = 20_000;
const MAX_FOLLOWERS = 1_000_000; // keeps a runaway counter from ever printing nonsense

export async function follow(id: string, ip: string): Promise<number> {
  const key = `${id}:${ip}`;
  // Atomic: check-then-increment is the classic lost-update, and here the read-modify-write
  // spans the WHOLE store, so a concurrent follow on any other entry also dropped this one.
  // Not a kvClaim: the dedup set is deliberately evictable (see above) and a claim key has no
  // eviction, so the same follow would be refused forever after its blob entry aged out.
  return kvMutate<Store, number>(KEY, empty, (s) => {
    const p = s.items[id];
    if (!p) return { result: 0 };
    if (s.follows[key]) return { result: p.followers }; // already counted - nothing to write
    const keys = Object.keys(s.follows);
    // Drop a batch, not one per write, so this stays amortised O(1) per follow.
    if (keys.length >= MAX_FOLLOWS) for (const k of keys.slice(0, Math.ceil(MAX_FOLLOWS / 10))) delete s.follows[k];
    s.follows[key] = 1;
    p.followers = Math.min(p.followers + 1, MAX_FOLLOWERS);
    return { next: s, result: p.followers };
  });
}

/** Creator marks the prelaunch as launched + links the deployed token (signature-gated). */
export async function markLaunched(id: string, tokenAddress: string, signature: `0x${string}`): Promise<PrelaunchView> {
  if (!isAddr(tokenAddress)) throw Object.assign(new Error("bad token"), { status: 400 });
  // Read once to learn WHO must sign; the write below re-derives everything from a fresh
  // snapshot, so this copy is only ever used as the identity we authorised against.
  const known = (await load()).items[id];
  if (!known) throw Object.assign(new Error("not found"), { status: 404 });
  const ok = await signedBy(known.creator, prelaunchLaunchMessage(id, tokenAddress), signature, known.chain);
  if (!ok) throw Object.assign(new Error("signature must be from the creator"), { status: 403 });
  const token = getAddress(tokenAddress);
  const p = await kvMutate<Store, Prelaunch | null>(KEY, empty, (s) => {
    const cur = s.items[id];
    // Re-check the owner against the CURRENT record: an id evicted and reused, or re-created
    // by someone else while we were verifying, must not inherit this approval.
    if (!cur || cur.creator !== known.creator) return { result: null };
    cur.status = "launched";
    cur.tokenAddress = token;
    return { next: s, result: cur };
  });
  if (!p) throw Object.assign(new Error("not found"), { status: 404 });
  return withKyc(p);
}

/** Creator cancels the prelaunch (signature-gated). */
export async function cancel(id: string, signature: `0x${string}`): Promise<void> {
  const known = (await load()).items[id];
  if (!known) throw Object.assign(new Error("not found"), { status: 404 });
  const ok = await signedBy(known.creator, prelaunchActionMessage("cancel", id), signature, known.chain);
  if (!ok) throw Object.assign(new Error("signature must be from the creator"), { status: 403 });
  const done = await kvMutate<Store, boolean>(KEY, empty, (s) => {
    const cur = s.items[id];
    if (!cur || cur.creator !== known.creator) return { result: false };
    cur.status = "cancelled";
    return { next: s, result: true };
  });
  if (!done) throw Object.assign(new Error("not found"), { status: 404 });
}
