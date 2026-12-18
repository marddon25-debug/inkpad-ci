import "server-only";
import crypto from "node:crypto";
import { getAddress, keccak256, stringToHex, type Address } from "viem";
import { kvLoad, kvMutate } from "./kv";
import { verifySignature, isVerified, PLATFORM_OWNER } from "./verify";
import { clientsFor } from "./client";
import { getToken } from "./read";
import { swrCache, mapLimited, MULTICALL3 } from "./cache";
// Namespace import: the PnL opt-in lives in that module, and reading it through a narrow
// duck-typed shape (see PnlSharing below) keeps a rename over there from breaking a build
// over here - it just switches position sharing off, which is the safe direction.
import * as profiles from "./profiles";
// ONE definition of the signed message, shared with the console. See lib/client/moderation.ts
// for why this is imported rather than mirrored.
import { moderationMessage, type ModerationAction } from "../client/moderation";
export { moderationMessage };
export type { ModerationAction };

/**
 * The social feed. A launchpad feed is a shilling surface by default, so the whole design
 * here is about what a reader can VERIFY, not about engagement:
 *
 *  - every write is signed by the wallet it claims to come from (posts, likes, reports);
 *    there is no account system and nothing to steal;
 *  - the two facts that actually matter on a launchpad - "this account created this token"
 *    and "this account holds it" - are read from chain, never from the request body;
 *  - a post body is plain text. It is never HTML, and no link in it is ever auto-clickable.
 *    Links are extracted server-side into a separate list so the UI can show the true host
 *    and make the reader confirm before leaving. Assume every link is a drainer.
 */

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

export interface Post {
  id: string;
  /** checksummed address of the signer */
  author: string;
  /** sanitized plain text - see sanitizeBody */
  body: string;
  /** ms epoch, SIGNED by the author (so it cannot be back/forward-dated by the server) */
  at: number;
  chain: string;
  /** checksummed launchpad token this post is about, or "" */
  token: string;
  /** symbol stamped server-side at post time, never taken from the client */
  tokenSymbol: string;
  /** author is the on-chain creator of `token`, checked at post time (creator never changes) */
  creator: boolean;
  /** parent post id, or "" for a top-level post */
  replyTo: string;
  /** Opt-in only. Read on-chain at post time, so it cannot be inflated by the poster. */
  position?: { bps: number; at: number };
  /** lowercase addresses that signed a like */
  likes: string[];
  /** lowercase addresses that signed a report - a count, never shown as names */
  reporters: string[];
  /** Set by an owner-signed moderation call. A removed post keeps its row so the same
   *  content cannot be re-reported into a fresh queue entry, and so an appeal has
   *  something to point at, but its body is never served again. */
  removed?: { at: number; reason: string };
}

export interface Report {
  id: string;
  post: string;
  by: string;
  reason: string;
  at: number;
  /** Owner-signed outcome. Absent means still queued. */
  resolved?: { at: number; action: ModerationAction; note: string };
}

/** A queued report with the content it is about, so a reviewer never has to go and find
 *  the post by hand. Reporter addresses are deliberately NOT included: the count is the
 *  signal, and naming reporters on a launchpad feed invites retaliation. */
export interface ReviewRow {
  id: string;
  post: string;
  at: number;
  reason: string;
  reports: number;
  author: string;
  authorKyc: boolean;
  token: string;
  tokenSymbol: string;
  body: string;
  links: PostLink[];
  postedAt: number;
  removed: boolean;
  resolved?: { at: number; action: ModerationAction; note: string };
}

/** A link found in a body. `href` is only ever http(s); `risky` marks the classic disguises. */
export interface PostLink {
  href: string;
  host: string;
  risky: boolean;
}

export interface PostView extends Omit<Post, "likes" | "reporters"> {
  links: PostLink[];
  likes: number;
  /** did the viewer like this */
  liked: boolean;
  /** number of distinct wallets that reported it */
  flags: number;
  /** live on-chain holding of `token` by `author`, in bps. null = not read (or no token). */
  holdsBps: number | null;
  /** author is verified by the platform (same registry the KYC badge uses) */
  kyc: boolean;
  replies: PostView[];
}

export type Sort = "new" | "top" | "disclosed";

type Store = { posts: Post[]; reports: Report[] };
const KEY = "feed";
const empty = (): Store => ({ posts: [], reports: [] });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

export const MAX_BODY = 500;
export const MAX_REPLY_BODY = 300;
const MAX_LINKS = 3;
const MAX_POSTS = 600; // whole store, replies included
const MAX_REPLIES = 60; // per parent
const MAX_LIKES = 400; // per post - past this we only keep the count honest, not the list
const MAX_REPORTS = 500; // the (unstaffed) review queue
const MAX_REASON = 140;
const CLOCK_SKEW = 10 * 60_000; // how far the client-signed `at` may be from ours
const DUP_WINDOW = 5 * 60_000;
/** Live holdings are an RPC read per (token, author); bound how many one page may spend. */
const ENRICH_BUDGET = 24;

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const cap = (s: unknown, n: number) => String(s ?? "").slice(0, n);
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });
const digestOf = (v: unknown): string => keccak256(stringToHex(JSON.stringify(v)));

// ---------------------------------------------------------------------------
// Sanitizing. MUST stay identical to lib/client/feed.ts - the client signs the sanitized
// body, so one character of drift makes every post fail verification with a 403.
// ---------------------------------------------------------------------------

/**
 * Plain text, and only plain text.
 *
 * React escapes whatever we hand it, so the injection risk is not `<script>` - it is
 * INVISIBLE characters. Zero-width joiners and the bidi overrides (U+202A..U+202E,
 * U+2066..U+2069) let a body render as one thing and read as another, which is exactly how
 * a fake domain gets past a reader. They are removed rather than escaped.
 */
export function sanitizeBody(v: unknown, max = MAX_BODY): string {
  return String(v ?? "")
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max)
    .trim();
}

/**
 * Pull http(s) URLs out of a body so the UI can show the real destination instead of
 * whatever the poster typed. Everything else - javascript:, data:, ipfs:, wc:, bare
 * "vault.fun/claim" - is deliberately NOT recognised, so it stays inert text.
 */
export function extractLinks(body: string): PostLink[] {
  const out: PostLink[] = [];
  const seen = new Set<string>();
  for (const m of body.match(/\bhttps?:\/\/[^\s<>"'`]{4,300}/gi) ?? []) {
    const raw = m.replace(/[.,;:!?)\]}'"]+$/, "");
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const href = u.toString().slice(0, 300);
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({
      href,
      host: u.hostname,
      // punycode host (homograph), embedded credentials (https://0xvault.fun@evil.tld),
      // or a bare IP - each one is a disguise, not a coincidence.
      risky: /^xn--|\.xn--/i.test(u.hostname) || !!u.username || !!u.password || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname),
    });
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}

/** The exact bytes a poster signs. Mirrored in lib/client/feed.ts. */
export function postMessage(f: {
  author: string;
  chain: string;
  token: string;
  replyTo: string;
  body: string;
  at: number;
  position: boolean;
}): string {
  return [
    "0xvault.fun post",
    `author: ${getAddress(f.author)}`,
    `chain: ${f.chain}`,
    `token: ${f.token ? getAddress(f.token) : "-"}`,
    `replyTo: ${f.replyTo || "-"}`,
    `position: ${f.position ? "yes" : "no"}`,
    `body: ${digestOf(f.body)}`,
    `at: ${f.at}`,
  ].join("\n");
}

export function likeMessage(liker: string, postId: string, on: boolean): string {
  return `0xvault.fun like\nliker: ${getAddress(liker)}\npost: ${postId}\non: ${on ? 1 : 0}`;
}

export function reportMessage(reporter: string, postId: string, reason: string): string {
  return `0xvault.fun report\nreporter: ${getAddress(reporter)}\npost: ${postId}\nreason: ${digestOf(reason)}`;
}


// ---------------------------------------------------------------------------
// PnL sharing opt-in (owned by lib/server/profiles.ts, another workflow)
// ---------------------------------------------------------------------------

/**
 * The ONE question this module asks about a profile: has this wallet turned PnL sharing on.
 *
 * lib/server/profiles.ts owns the flag (and is owned by another workflow), so it is read
 * through this narrow shape rather than called directly. The lookup is duck-typed on
 * purpose: if that module renames its accessor, this feature switches OFF instead of
 * failing the build - which is the correct direction for a privacy flag to break in.
 *
 * FAIL CLOSED, always: anything other than a literal `true` means "not shared".
 */
export interface PnlSharing {
  /** what lib/server/profiles.ts exports today */
  getPrefs?(address: string): Promise<{ sharePnl?: boolean }>;
  /** tolerated aliases, so a rename degrades to "off" rather than to a compile error */
  hasOptedIntoPnlSharing?(address: string): Promise<boolean> | boolean;
  pnlSharingEnabled?(address: string): Promise<boolean> | boolean;
}

/** Has this wallet explicitly turned PnL sharing on. Never throws; never guesses yes. */
export async function pnlSharingOn(address: string): Promise<boolean> {
  if (!isAddr(address)) return false;
  try {
    const m = profiles as unknown as PnlSharing;
    const who = getAddress(address);
    if (typeof m.getPrefs === "function") return (await m.getPrefs(who))?.sharePnl === true;
    if (typeof m.hasOptedIntoPnlSharing === "function") return (await m.hasOptedIntoPnlSharing(who)) === true;
    if (typeof m.pnlSharingEnabled === "function") return (await m.pnlSharingEnabled(who)) === true;
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// On-chain facts
// ---------------------------------------------------------------------------

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/** A wallet's share of a token's supply, in bps. null when the read fails - a badge that
 *  cannot be proven is simply not drawn, never guessed at. */
async function readHoldingBps(chain: string, token: string, wallet: string): Promise<number | null> {
  try {
    const c = clientsFor(chain);
    const [bal, sup] = (await c.publicClient.multicall({
      contracts: [
        { address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [wallet as Address] },
        { address: token as Address, abi: erc20Abi, functionName: "totalSupply" },
      ],
      allowFailure: false,
      multicallAddress: MULTICALL3,
      batchSize: 0,
    })) as unknown as [bigint, bigint];
    if (sup <= 0n) return null;
    return Number((bal * 10_000n) / sup);
  } catch {
    return null;
  }
}

// One shared cache: a feed poll re-asks the same (token, author) pairs every few seconds.
const holdings = swrCache<[], number | null>(
  async (key) => {
    const [chain, token, wallet] = key.split("|");
    return readHoldingBps(chain, token, wallet);
  },
  { fresh: 60_000, stale: 300_000, max: 600, serveStaleOnError: true },
);

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

function score(p: Post, replies: Post[]): number {
  // Distinct wallets, then time decay. Deliberately NOT a raw count: a reply thread of one
  // wallet talking to itself must not outrank a post several people answered. Wallets are
  // free to mint, so this is a hint and the UI says so.
  const voices = new Set(replies.map((r) => r.author.toLowerCase())).size;
  const hours = Math.max(0, (Date.now() - p.at) / 3_600_000);
  return (p.likes.length + 2 * voices) / Math.pow(hours + 2, 1.4);
}

function toView(p: Post, viewer: string): PostView {
  const { likes, reporters, ...rest } = p;
  return {
    ...rest,
    links: extractLinks(p.body),
    likes: likes.length,
    liked: !!viewer && likes.includes(viewer),
    flags: reporters.length,
    holdsBps: null,
    kyc: false,
    replies: [],
  };
}

export interface FeedQuery {
  chain: string;
  /** scope to one token's feed (its address), or omit for the chain-wide feed */
  token?: string;
  sort?: Sort;
  viewer?: string;
  limit?: number;
}

/** The feed, newest-first by default, with replies attached and badges resolved. */
export async function listFeed(q: FeedQuery): Promise<PostView[]> {
  const s = await load();
  const chain = cap(q.chain, 40);
  const want = q.token && isAddr(q.token) ? getAddress(q.token) : null;
  const viewer = q.viewer && isAddr(q.viewer) ? q.viewer.toLowerCase() : "";
  const limit = Math.min(60, Math.max(1, Math.trunc(q.limit ?? 30) || 30));
  const sort: Sort = q.sort === "top" || q.sort === "disclosed" ? q.sort : "new";

  // A removed post is gone from every read path, including as a REPLY under a surviving
  // parent and including its own replies - dropping only the parent would leave a thread of
  // answers to content nobody can see. The row stays in the store for the audit trail; this
  // is the boundary where it stops being served.
  const removed = new Set(s.posts.filter((p) => p.removed).map((p) => p.id));
  const mine = s.posts.filter((p) => p.chain === chain && !removed.has(p.id) && !removed.has(p.replyTo));
  const byParent = new Map<string, Post[]>();
  for (const p of mine) {
    if (!p.replyTo) continue;
    const arr = byParent.get(p.replyTo) ?? [];
    arr.push(p);
    byParent.set(p.replyTo, arr);
  }

  let tops = mine.filter((p) => !p.replyTo && (!want || p.token === want));
  // "disclosed" is a FILTER on verifiable relationship, not on popularity: the author
  // either created the token or attached an on-chain-read position to the post.
  if (sort === "disclosed") tops = tops.filter((p) => p.token && (p.creator || !!p.position));

  tops =
    sort === "top"
      ? tops
          .slice()
          .sort((a, b) => score(b, byParent.get(b.id) ?? []) - score(a, byParent.get(a.id) ?? []) || b.at - a.at)
      : tops.slice().sort((a, b) => b.at - a.at);

  const page = tops.slice(0, limit);
  const views = page.map((p) => {
    const v = toView(p, viewer);
    v.replies = (byParent.get(p.id) ?? []).sort((a, b) => a.at - b.at).slice(0, MAX_REPLIES).map((r) => toView(r, viewer));
    return v;
  });

  await enrich(chain, views);
  return views;
}

/** Attach the two badges that need a lookup: platform verification and live holdings. */
async function enrich(chain: string, views: PostView[]): Promise<void> {
  const flat: PostView[] = [];
  for (const v of views) {
    flat.push(v);
    for (const r of v.replies) flat.push(r);
  }
  if (!flat.length) return;

  // KYC badge - one cached blob read, no RPC.
  const authors = Array.from(new Set(flat.map((v) => v.author)));
  const verified = new Map<string, boolean>();
  await Promise.all(authors.map(async (a) => verified.set(a, await isVerified(a).catch(() => false))));
  for (const v of flat) v.kyc = verified.get(v.author) ?? false;

  // Holdings - one multicall per unique (token, author), hard-capped per request.
  const pairs = Array.from(new Set(flat.filter((v) => v.token).map((v) => `${chain}|${v.token}|${v.author}`))).slice(0, ENRICH_BUDGET);
  const got = new Map<string, number | null>();
  await mapLimited(pairs, 6, async (k) => got.set(k, await holdings(k).catch(() => null)));
  for (const v of flat) {
    if (!v.token) continue;
    v.holdsBps = got.get(`${chain}|${v.token}|${v.author}`) ?? null;
  }
}

/** The reports nobody reads yet. Exposed so a review tool can be built on top of it. */
export async function listReports(): Promise<Report[]> {
  return (await load()).reports.slice().sort((a, b) => b.at - a.at);
}

/**
 * The review queue. Open reports first (oldest first, so the queue drains in the order it
 * filled), then resolved ones newest-first for an audit trail.
 *
 * A report whose post has since been trimmed out of the store is dropped rather than shown
 * as an empty row: the moderator can no longer act on it, and there is nothing to judge.
 */
export async function reviewQueue(open = true): Promise<ReviewRow[]> {
  const s = await load();
  const byId = new Map(s.posts.map((p) => [p.id, p]));
  const counted = new Map<string, number>();
  for (const r of s.reports) counted.set(r.post, (counted.get(r.post) ?? 0) + 1);

  const rows: ReviewRow[] = [];
  for (const r of s.reports) {
    if (open !== !r.resolved) continue;
    const p = byId.get(r.post);
    if (!p) continue;
    rows.push({
      id: r.id,
      post: r.post,
      at: r.at,
      reason: r.reason,
      reports: counted.get(r.post) ?? 1,
      author: p.author,
      authorKyc: false, // filled by the route, which owns the verified-creator read
      token: p.token,
      tokenSymbol: p.tokenSymbol,
      body: p.removed ? "" : p.body,
      links: p.removed ? [] : extractLinks(p.body),
      postedAt: p.at,
      removed: !!p.removed,
      resolved: r.resolved,
    });
  }
  return open ? rows.sort((a, b) => a.at - b.at) : rows.sort((a, b) => (b.resolved?.at ?? 0) - (a.resolved?.at ?? 0));
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

/** Drop the oldest THREADS (a parent and its replies together) until the store fits. */
function trim(posts: Post[]): Post[] {
  if (posts.length <= MAX_POSTS) return posts;
  const tops = posts.filter((p) => !p.replyTo).sort((a, b) => a.at - b.at);
  const dead = new Set<string>();
  let size = posts.length;
  for (const t of tops) {
    if (size <= MAX_POSTS) break;
    dead.add(t.id);
    size -= 1 + posts.filter((p) => p.replyTo === t.id).length;
  }
  return posts.filter((p) => !dead.has(p.id) && !dead.has(p.replyTo));
}

export interface CreateInput {
  author: string;
  chain: string;
  token?: string;
  replyTo?: string;
  body: string;
  at: number;
  /** attach an on-chain-read position. Honoured ONLY with the PnL-sharing opt-in. */
  position?: boolean;
}

export async function createPost(input: CreateInput, signature: unknown): Promise<PostView> {
  if (!isAddr(input.author)) throw bad("bad author");
  const author = getAddress(input.author);
  const chain = cap(input.chain, 40);
  const replyTo = cap(input.replyTo, 64);
  const body = sanitizeBody(input.body, replyTo ? MAX_REPLY_BODY : MAX_BODY);
  if (!body) throw bad("say something");
  const token = input.token && isAddr(input.token) ? getAddress(input.token) : "";
  const at = Math.trunc(Number(input.at));
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > CLOCK_SKEW) throw bad("clock is out of sync - reload and retry");
  const wantPosition = input.position === true;

  // The signature commits to every field below, so nothing here can be swapped in transit.
  const ok = await verifySignature(author, postMessage({ author, chain, token, replyTo, body, at, position: wantPosition }), signature, chain);
  if (!ok) throw bad("signature does not match this post", 403);

  // A token attachment must be a token THIS launchpad created, or the badges below mean
  // nothing: anyone could point a post at a contract whose creator/balanceOf they control.
  let tokenSymbol = "";
  let creator = false;
  if (token) {
    const t = await getToken(chain, token).catch(() => null);
    if (!t) throw bad("that token was not launched here");
    tokenSymbol = cap(t.symbol, 32);
    creator = t.creator.toLowerCase() === author.toLowerCase();
  }

  let position: Post["position"];
  if (wantPosition) {
    if (!token) throw bad("attach a token to share a position");
    if (!(await pnlSharingOn(author))) throw bad("PnL sharing is off for this wallet", 403);
    const bps = await holdings(`${chain}|${token}|${author}`).catch(() => null);
    if (bps === null) throw bad("could not read your position right now - try again", 503);
    position = { bps, at: Date.now() };
  }

  const post: Post = {
    id: `${at}-${crypto.randomUUID()}`,
    author,
    body,
    at,
    chain,
    token,
    tokenSymbol,
    creator,
    replyTo,
    ...(position ? { position } : {}),
    likes: [],
    reporters: [],
  };

  return kvMutate<Store, PostView>(KEY, empty, (s) => {
    // One level of threading only: a reply must point at a top-level post.
    if (replyTo && !s.posts.some((p) => p.id === replyTo && !p.replyTo)) throw bad("that post is gone, or it is itself a reply");
    // Exact-replay guard: the same signed payload delivered twice must not become two
    // posts. Also catches the double-click that fires two identical submits.
    const lc = author.toLowerCase();
    const dup = s.posts.some((p) => p.author.toLowerCase() === lc && p.body === body && (p.at === at || Math.abs(p.at - at) < DUP_WINDOW));
    if (dup) throw bad("you just posted that");
    if (replyTo && s.posts.filter((p) => p.replyTo === replyTo).length >= MAX_REPLIES) throw bad("this thread is full");
    s.posts.push(post);
    s.posts = trim(s.posts);
    return { next: s, result: toView(post, lc) };
  });
}

/** Toggle a like. Signed, so an "engagement" number costs a wallet prompt rather than a
 *  loop - the whole point of not building a volume-rewarding feed. */
export async function setLike(
  postId: string,
  liker: string,
  on: boolean,
  signature: unknown,
  chain: string,
): Promise<{ likes: number; liked: boolean }> {
  if (!isAddr(liker)) throw bad("bad wallet");
  const who = getAddress(liker);
  const id = cap(postId, 64);
  if (!id) throw bad("bad post");
  const ok = await verifySignature(who, likeMessage(who, id, on), signature, cap(chain, 40));
  if (!ok) throw bad("signature does not match this like", 403);

  return kvMutate<Store, { likes: number; liked: boolean }>(KEY, empty, (s) => {
    const p = s.posts.find((x) => x.id === id);
    if (!p) throw bad("that post is gone", 404);
    const lc = who.toLowerCase();
    const has = p.likes.includes(lc);
    if (has === on) return { result: { likes: p.likes.length, liked: has } }; // no write
    if (on) {
      if (p.likes.length >= MAX_LIKES) throw bad("this post is at its like cap");
      p.likes.push(lc);
    } else {
      p.likes = p.likes.filter((a) => a !== lc);
    }
    return { next: s, result: { likes: p.likes.length, liked: on } };
  });
}

/**
 * Record a report.
 *
 * This writes to the store and stops. There is NO review queue and no moderator behind it:
 * a reported post keeps its place in the feed and only gains a "flagged by N wallets" chip,
 * because auto-hiding on a report count hands anyone with two wallets a delete button.
 */
/**
 * Resolve a queued report. Owner-signed, and the signature covers the action, so a captured
 * "dismiss" cannot be replayed as a "remove".
 *
 * `remove` marks the POST, not the report: one decision covers every report against the same
 * content, which is what a reviewer means when they act on a brigaded post. The row survives
 * so the audit trail does, but listFeed must never serve a removed body again.
 */
export async function resolveReport(
  reportId: string,
  action: ModerationAction,
  note: string,
  signer: unknown,
  signature: unknown,
  chain: string,
): Promise<{ resolved: number }> {
  const id = cap(reportId, 80);
  if (!id) throw bad("report id required");
  if (action !== "remove" && action !== "dismiss") throw bad("action must be remove or dismiss");
  const why = sanitizeBody(note, MAX_REASON);

  if (!isAddr(signer) || signer.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) {
    throw bad("not the platform owner", 403);
  }
  const ok = await verifySignature(PLATFORM_OWNER, moderationMessage(id, action, why), signature, cap(chain, 40));
  if (!ok) throw bad("signature is not from the platform owner", 403);

  return kvMutate<Store, { resolved: number }>(KEY, empty, (s) => {
    const r = s.reports.find((x) => x.id === id);
    if (!r) throw bad("no such report", 404);
    if (r.resolved) throw bad("that report is already resolved", 409);

    const at = Date.now();
    let resolved = 0;
    // One decision covers every open report against the same post. A brigaded post would
    // otherwise need the same judgement N times, and the Nth would find it already removed.
    for (const x of s.reports) {
      if (x.post === r.post && !x.resolved) {
        x.resolved = { at, action, note: why };
        resolved++;
      }
    }
    if (action === "remove") {
      const p = s.posts.find((x) => x.id === r.post);
      if (p) p.removed = { at, reason: why };
    }
    return { next: s, result: { resolved } };
  });
}

export async function reportPost(postId: string, by: string, reason: string, signature: unknown, chain: string): Promise<{ flags: number }> {
  if (!isAddr(by)) throw bad("bad wallet");
  const who = getAddress(by);
  const id = cap(postId, 64);
  const why = sanitizeBody(reason, MAX_REASON);

  const ok = await verifySignature(who, reportMessage(who, id, why), signature, cap(chain, 40));
  if (!ok) throw bad("signature does not match this report", 403);

  return kvMutate<Store, { flags: number }>(KEY, empty, (s) => {
    const p = s.posts.find((x) => x.id === id);
    if (!p) throw bad("that post is gone", 404);
    const lc = who.toLowerCase();
    if (p.reporters.includes(lc)) return { result: { flags: p.reporters.length } };
    p.reporters.push(lc);
    s.reports.push({ id: `${Date.now()}-${crypto.randomUUID()}`, post: id, by: who, reason: why, at: Date.now() });
    if (s.reports.length > MAX_REPORTS) s.reports.splice(0, s.reports.length - MAX_REPORTS);
    return { next: s, result: { flags: p.reporters.length } };
  });
}
