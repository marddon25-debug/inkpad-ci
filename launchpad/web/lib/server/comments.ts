import "server-only";
import crypto from "node:crypto";
import { getAddress } from "viem";
import { kvLoad, kvMutate } from "./kv";
import { snFelt } from "@/lib/starknet/comments";

// Lightweight, testnet-appropriate comment store: one JSON file, in-memory cache,
// best-effort write-through. Pseudonymous - the commenter supplies a handle. This
// is off-chain by design (on-chain comments would be spammy + expensive).

export interface Comment {
  id: string;
  token: string;
  author: string;
  text: string;
  at: number;
}

const MAX_PER_TOKEN = 500;
const MAX_TOKENS = 5000; // bound total memory/disk: <= MAX_TOKENS * MAX_PER_TOKEN
// Durable store: Vercel KV / Upstash when provisioned, else the local filesystem (see kv.ts).
const KEY = "comments";
type Store = Record<string, Comment[]>;
const empty = (): Store => ({});
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

// simple in-memory per-IP sliding-window rate limit for POSTs
const hits = new Map<string, number[]>();
// Bound memory: a spoofed X-Forwarded-For can't grow this unbounded. 10k was about 1,400 token-page visitors per
// machine (~7 keys each); past it EVERY call scanned the whole map and evicted live counters. 150k keys is a few
// tens of MB, and the sweep runs at most once a second instead of on every call.
const RL_MAX_KEYS = 150_000;
let lastSweep = 0;
/** Sliding-window limiter. `key` MUST be namespaced per route (e.g. `trade:${ip}`) - a
 *  bare IP shares one bucket across every endpoint, so browsing a high-limit route would
 *  consume the budget of a low-limit one and 429 it. */
export function rateLimit(key: string, max = 5, windowMs = 60_000): boolean {
  const now = Date.now();
  // PROACTIVE sweep: whenever the map is oversized, drop EVERY fully-expired key up-front
  // (not only when the current key happens to empty) - so an XFF-spoof flood of one-shot
  // keys can't accumulate faster than they're reaped.
  if (hits.size > RL_MAX_KEYS && now - lastSweep > 1_000) {
    lastSweep = now;
    for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
    // Still over (a flood of distinct callers, every one inside its window): the oldest keys go,
    // so memory stays bounded whatever arrives.
    for (const k of hits.keys()) {
      if (hits.size <= RL_MAX_KEYS) break;
      hits.delete(k);
    }
  }
  const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length === 0) hits.delete(key);
  if (arr.length >= max) {
    hits.set(key, arr);
    return false;
  }
  arr.push(now);
  hits.set(key, arr);
  return true;
}

function key(token: string): string {
  try {
    return getAddress(token);
  } catch {
    // a Starknet token (felt): canonical 0x + 64 lowercase hex
    return snFelt(token);
  }
}

export async function listComments(token: string): Promise<Comment[]> {
  const k = key(token);
  if (!k) return [];
  return ((await load())[k] ?? []).slice().sort((a, b) => b.at - a.at);
}

export async function addComment(token: string, author: string, text: string, at: number): Promise<Comment | { error: string }> {
  const k = key(token);
  if (!k) return { error: "invalid token" };
  const t = String(text ?? "").trim().slice(0, 280);
  if (!t) return { error: "empty comment" };
  // Addresses are 42 chars (older rows may hold a short free-typed handle); keep the full
  // string so a wallet-signed author stays a checksummed address, not a truncated one.
  // (66: a Starknet author is 0x + 64 hex)
  const a = (String(author ?? "").trim().slice(0, 66) || "anon").replace(/[<>]/g, "");
  // Minted out here so a replayed apply reuses the SAME id: two attempts that each generated
  // their own would be indistinguishable from two comments if one ever half-landed.
  const c: Comment = { id: `${at}-${crypto.randomUUID()}`, token: k, author: a, text: t, at };
  // Atomic: load + append + save is last-write-wins across lambdas, so two people commenting
  // on the same token in the same instant would drop one of the two posts outright.
  return kvMutate<Store, Comment | { error: string }>(KEY, empty, (s) => {
    let list = s[k];
    if (!list) {
      // cap the number of distinct token keys so random-address spam can't grow the
      // store unbounded (2^160 address space is free to mint).
      if (Object.keys(s).length >= MAX_TOKENS) return { result: { error: "store full" } };
      list = s[k] = [];
    }
    // tiny anti-spam: no identical consecutive message from the same author
    const last = list[list.length - 1];
    if (last && last.author === a && last.text === t) return { result: { error: "duplicate" } };
    list.push(c);
    if (list.length > MAX_PER_TOKEN) list.splice(0, list.length - MAX_PER_TOKEN);
    return { next: s, result: c };
  });
}
