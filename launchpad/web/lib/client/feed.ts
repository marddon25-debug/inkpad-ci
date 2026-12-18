"use client";
import { signMessage } from "wagmi/actions";
import { getAddress, keccak256, stringToHex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import type { PostView, PostLink, Sort } from "@/lib/server/feed";

export type { PostView, PostLink, Sort };

// The wallet signs; the server verifies and then decides what the post is allowed to
// claim. Nothing sent from here is trusted: the token symbol, the "created this token"
// badge and any attached position are all re-derived server-side from chain.

export const MAX_BODY = 500;
export const MAX_REPLY_BODY = 300;

// ---------------------------------------------------------------------------
// Hand-copied mirrors of lib/server/feed.ts.
//
// They cannot be imported: that module is "server-only" and pulls in node:crypto and the
// RPC clients, so touching it from a client bundle is a build error. The signature commits
// to the SANITIZED body, so a one-character drift in sanitizeBody makes the server reject
// every post with a 403. Change one, change both.
// ---------------------------------------------------------------------------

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

const digestOf = (v: unknown): string => keccak256(stringToHex(JSON.stringify(v)));

/** Must mirror lib/server/feed.ts postMessage EXACTLY. */
function postMessage(f: { author: string; chain: string; token: string; replyTo: string; body: string; at: number; position: boolean }): string {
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
const likeMessage = (liker: string, postId: string, on: boolean) => `0xvault.fun like\nliker: ${getAddress(liker)}\npost: ${postId}\non: ${on ? 1 : 0}`;
const reportMessage = (reporter: string, postId: string, reason: string) =>
  `0xvault.fun report\nreporter: ${getAddress(reporter)}\npost: ${postId}\nreason: ${digestOf(reason)}`;

// ---------------------------------------------------------------------------

async function post(body: unknown): Promise<any> {
  const r = await fetch(withBase("/api/feed"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}

export interface PostInput {
  author: string;
  chain: string;
  body: string;
  /** launchpad token this post is about */
  token?: string;
  /** parent post id */
  replyTo?: string;
  /** attach an on-chain-read position. Server ignores it without the PnL opt-in. */
  position?: boolean;
}

export async function postClient(input: PostInput): Promise<PostView> {
  const author = getAddress(input.author);
  const token = input.token ? getAddress(input.token) : "";
  const replyTo = (input.replyTo ?? "").slice(0, 64);
  // Sanitize BEFORE signing and send exactly what was signed - the server re-sanitizes
  // whatever arrives and rebuilds the message from that.
  const body = sanitizeBody(input.body, replyTo ? MAX_REPLY_BODY : MAX_BODY);
  if (!body) throw new Error("say something");
  const chain = input.chain.slice(0, 40);
  const position = input.position === true;
  const at = Date.now();
  const signature = await signMessage(wagmiConfig, { message: postMessage({ author, chain, token, replyTo, body, at, position }) });
  const j = await post({ action: "post", author, chain, token, replyTo, body, at, position, signature });
  return j.post as PostView;
}

export async function likeClient(id: string, liker: string, on: boolean, chain: string): Promise<{ likes: number; liked: boolean }> {
  const who = getAddress(liker);
  const signature = await signMessage(wagmiConfig, { message: likeMessage(who, id, on) });
  return post({ action: "like", id, liker: who, on, chain, signature });
}

export async function reportClient(id: string, by: string, reason: string, chain: string): Promise<{ flags: number }> {
  const who = getAddress(by);
  const why = sanitizeBody(reason, 140);
  const signature = await signMessage(wagmiConfig, { message: reportMessage(who, id, why) });
  return post({ action: "report", id, by: who, reason: why, chain, signature });
}

/** The feed URL, so callers can hand it straight to usePoll and share one request. */
export function feedUrl(q: { chain: string; token?: string; sort?: Sort; viewer?: string; limit?: number }): string {
  const p = new URLSearchParams({ chain: q.chain, sort: q.sort ?? "new" });
  if (q.token) p.set("token", q.token);
  if (q.viewer) p.set("viewer", q.viewer);
  if (q.limit) p.set("limit", String(q.limit));
  return withBase(`/api/feed?${p}`);
}
