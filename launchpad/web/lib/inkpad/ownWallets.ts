"use client";
// The visitor's own wallets in the Bundler, brought in by their private keys (owner 2026-12-23: "import our own wallets and they
// will be tied to the address that imported them").
//
// They belong to the address that was connected when they were brought in, and to no other. This browser keeps them encrypted
// (AES-GCM) under a key made from that address's own signature, the one that opens its bundle wallets (./bundleSeed.ts), which is
// kept nowhere: whoever else uses this browser cannot open them, another address is not even told of them, and no server gets one.
//   - nothing kept is written over unread. To add is to open what is there, join both and lock them up again, one tab at a time;
//     a box this signature does not open (another wallet app's, a damaged one) stays beside the others as it is
//   - pasted text and files are read here: a key per line, the file that "Export keys" saves, or any text with keys in it. An
//     address written beside a key has to be that key's own
// Tested in scripts/inkpad-own-wallets.test.mjs.
import { hexToBytes, stringToBytes, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { ensure, parseSet, restore, serializeSet, xid, type WalletId, type WalletSet } from "@/lib/bundleWalletSet";

export interface OwnWallet { address: Address; secret: Hex }
const low = (a: string) => a.toLowerCase();
/** A wallet whose key is there for whoever asks for it by name, and in no copy or text made of the whole: nothing that keeps,
 *  sends or prints a wallet has its key in it by accident. */
export const inkSealed = <A extends string, W extends { address: A; secret: string }>(w: W): W => Object.defineProperty({ ...w }, "secret", { value: w.secret, enumerable: false });

// ── What was pasted ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface OwnText {
  /** the keys as they stand there, each once, with the address written beside it if there is one */
  keys: { secret: Hex; said: string | null; line: number }[];
  /** lines with something that was to be a key and is none: too short, too long, the link of a transaction */
  broken: number[];
  /** what it holds instead, when there is no key in it at all */
  instead: "" | "addresses" | "phrase" | "locked";
}
/** Signs nobody sees and a copied text can carry. */
const UNSEEN = /[\u00ad\u200b-\u200f\u2060\ufeff]/g;

export function inkKeysIn(text: string): OwnText {
  const keys: OwnText["keys"] = [], broken: number[] = [], seen = new Set<string>();
  // (a wallet app's file under a password is full of codes as long as a key)
  if (/["']?(ciphertext|kdfparams)["']?\s*:/i.test(text)) return { keys, broken, instead: "locked" };
  let addresses = 0, words = 0;
  text.replace(UNSEEN, "").split(/\r\n|\r|\n/).forEach((row, i) => {
    const parts = row.split(/[^0-9a-zA-Z]+/).filter(Boolean), found: string[] = [], said: string[] = [];
    let near = false;
    parts.forEach((w, k) => {
      const hex = /^(?:0[xX])?([0-9a-fA-F]+)$/.exec(w)?.[1] ?? "";
      if (hex.length === 64 && !/^tx$/i.test(parts[k - 1] ?? "")) found.push(`0x${low(hex)}`);
      else if (/^0[xX][0-9a-fA-F]{40}$/.test(w)) said.push(low(w));
      else if (hex.length > 40 || (w.length > 49 && w.length < 91)) near = true;
      else if (/^[a-z]{3,8}$/i.test(w)) words++;
    });
    addresses += said.length;
    if (near && !found.length) broken.push(i + 1);
    found.forEach((k, j) => { if (!seen.has(k)) { seen.add(k); keys.push({ secret: k as Hex, said: said.length === found.length ? said[j] : null, line: i + 1 }); } });
  });
  return { keys, broken, instead: keys.length ? "" : addresses ? "addresses" : words >= 11 && !broken.length ? "phrase" : "" };
}

/** The keys of another text beside those there are, each once. */
export function inkKeysJoined(a: OwnText, b: OwnText): OwnText {
  const had = new Set(a.keys.map((k) => k.secret));
  return { keys: [...a.keys, ...b.keys.filter((k) => !had.has(k.secret))], broken: b.broken, instead: "" };
}

export interface OwnRead {
  wallets: OwnWallet[]; broken: number[];
  /** lines whose key belongs to another address than the one beside it */
  other: number[];
  /** the key of the connected wallet was among them (it pays the others: it is not one of them) */
  self: boolean;
}
/** The wallets of the keys, a few at a time: the page stays alive meanwhile. */
export async function inkOwnRead(t: OwnText, me: string): Promise<OwnRead> {
  if (t.keys.length > INK_OWN_MAX) throw new Error(`Up to ${INK_OWN_MAX.toLocaleString("en-US")} wallets at once.`);
  const r: OwnRead = { wallets: [], broken: [...t.broken], other: [], self: false };
  for (const [i, k] of t.keys.entries()) {
    if (i % 16 === 15) await new Promise((go) => setTimeout(go, 0));
    let address: Address;
    try { address = privateKeyToAddress(k.secret); } catch { r.broken.push(k.line); continue; } // (nothing but zeros, or past the last key there is)
    if (k.said && k.said !== low(address)) r.other.push(k.line);
    else if (low(address) === low(me)) r.self = true;
    else r.wallets.push(inkSealed({ address, secret: k.secret }));
  }
  r.broken.sort((a, b) => a - b);
  return r;
}

// ── What this browser keeps ──────────────────────────────────────────────────────────────────────────────────────────────────
/** One locked box. `n`: how many wallets are in it, all that is told without the signature. */
interface Box { n: number; iv: string; ct: string }
const PLACE = "ink:bundle:own:v1:", placeOf = (owner: string) => `${PLACE}${low(owner)}`;
/** More than this many are not kept for one address. */
export const INK_OWN_MAX = 2_000;
const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const kept = (owner: string): string | null => { try { return localStorage.getItem(placeOf(owner)); } catch { return null; } };
function boxesOf(raw: string | null): Box[] {
  try {
    const v = JSON.parse(raw ?? "null") as { boxes?: Partial<Box>[] } | null;
    return (Array.isArray(v?.boxes) ? v.boxes : []).filter((b): b is Box => !!b && Number.isInteger(b.n) && typeof b.iv === "string" && typeof b.ct === "string");
  } catch { return []; }
}
/** The key of the box: this address and its signature, nothing less. */
async function lockOf(owner: string, seed: Hex): Promise<CryptoKey> {
  const from = await crypto.subtle.importKey("raw", hexToBytes(seed) as BufferSource, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: stringToBytes(low(owner)) as BufferSource, info: stringToBytes("ink-bundle-own-wallets-v1") as BufferSource }, from, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function shut(lock: CryptoKey, ws: readonly OwnWallet[]): Promise<Box> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), text = stringToBytes(JSON.stringify(ws.map((w) => [w.address, w.secret])));
  return { n: ws.length, iv: b64(iv), ct: b64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, lock, text as BufferSource))) };
}
/** null: this signature does not open it. */
async function opened(lock: CryptoKey, b: Box): Promise<OwnWallet[] | null> {
  try {
    const all = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(b.iv) }, lock, bytes(b.ct)))) as [Address, Hex][];
    return all.map(([address, secret]) => inkSealed({ address, secret }));
  } catch { return null; }
}

/** What this page has opened or been given, by the address it belongs to: all there is of it where the browser keeps nothing. */
const atHand = new Map<string, Map<string, OwnWallet>>();
const hand = (owner: string) => { const k = low(owner); let m = atHand.get(k); if (!m) atHand.set(k, m = new Map()); return m; };
/** The wallet was changed or disconnected: nothing of it stays open. */
export const forgetOwnWallets = (): void => atHand.clear();

/** How many there are for this address, before it has signed anything. */
export const inkOwnCount = (owner: string): number => Math.max(boxesOf(kept(owner)).reduce((n, b) => n + b.n, 0), atHand.get(low(owner))?.size ?? 0);

/** One tab at a time, where the browser can see to that. */
const alone = <T>(work: () => Promise<T>): Promise<T> => {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks?.request ? locks.request("ink:bundle:own", { mode: "exclusive" }, work) as Promise<T> : work();
};

/** All of this address's wallets, by address (lower case). */
export async function inkOwnOpen(owner: string, seed: Hex): Promise<Map<string, OwnWallet>> {
  const boxes = boxesOf(kept(owner)), all = hand(owner);
  if (boxes.length) {
    const lock = await lockOf(owner, seed);
    for (const b of boxes) for (const w of (await opened(lock, b)) ?? []) all.set(low(w.address), w);
  }
  return new Map(all);
}

/** Changes what is kept. false: this browser keeps nothing (a private window, no room, no encryption without https). */
async function change(owner: string, seed: Hex, f: (now: OwnWallet[]) => OwnWallet[]): Promise<boolean> {
  try {
    return await alone(async () => {
      const lock = await lockOf(owner, seed);
      for (let tries = 0; tries < 5; tries++) {
        const raw = kept(owner), mine: OwnWallet[] = [], others: Box[] = [];
        for (const b of boxesOf(raw)) { const ws = await opened(lock, b); if (ws) mine.push(...ws); else others.push(b); }
        const next = f(mine), boxes = next.length ? [...others, await shut(lock, next)] : others;
        if (kept(owner) !== raw) continue; // (another tab was faster: from what it wrote)
        if (!boxes.length) { localStorage.removeItem(placeOf(owner)); return true; }
        const text = JSON.stringify({ v: 1, boxes });
        localStorage.setItem(placeOf(owner), text);
        return kept(owner) === text;
      }
      return false;
    });
  } catch { return false; }
}
/** Adds wallets to those of this address. false: they are here until the page is left, and no longer. */
export async function inkOwnAdd(owner: string, seed: Hex, ws: readonly OwnWallet[]): Promise<boolean> {
  const all = await inkOwnOpen(owner, seed);
  for (const w of ws) all.set(low(w.address), w);
  if (all.size > INK_OWN_MAX) throw new Error(`Up to ${INK_OWN_MAX.toLocaleString("en-US")} imported wallets are kept for one address. Forget some first.`);
  const mine = hand(owner);
  for (const w of ws) mine.set(low(w.address), w);
  return change(owner, seed, (now) => { const m = new Map(now.map((w) => [low(w.address), w])); for (const w of ws) m.set(low(w.address), w); return [...m.values()]; });
}
/** Takes wallets out for good: out of the box, and out of every token's list this browser has for the address. */
export async function inkOwnForget(owner: string, seed: Hex, gone: ReadonlySet<string>): Promise<void> {
  if (!(await change(owner, seed, (now) => now.filter((w) => !gone.has(low(w.address))))) && boxesOf(kept(owner)).length) throw new Error("They could not be taken out of this browser. Try again.");
  const mine = hand(owner);
  for (const a of gone) mine.delete(a);
  try {
    const lists = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith("bundle:set:") && k.includes(`:${low(owner)}:`));
    for (const k of lists) { const s = parseSet(localStorage.getItem(k)), t = inkOwnDrop(s, gone); if (t !== s) localStorage.setItem(k, serializeSet(t)); }
  } catch { /* nothing is kept */ }
}

// ── A token's list with them on it ───────────────────────────────────────────────────────────────────────────────────────────
/** The addresses of the brought-in wallets a list knows, in use or put away. */
export const inkOwnOn = (s: WalletSet): string[] => [...s.active, ...s.archived].flatMap((id) => (id[0] === "x" ? [id.slice(1)] : []));

/** `ws` joined to a list. One that it has under a number already (a key saved here and brought back) is not listed twice; one that
 *  was put away comes back; those past `max` are put away. */
export function inkOwnJoin(s: WalletSet, ws: readonly { address: string }[], numbered: ReadonlyMap<string, WalletId>, max: number): { set: WalletSet; added: number; here: number; over: number } {
  const ids = [...new Set(ws.map((w) => numbered.get(low(w.address)) ?? xid(w.address)))], on = new Set(s.active), fresh = ids.filter((id) => !on.has(id));
  const { set, restored } = restore(s, fresh, max);
  return { set: ensure(set, fresh, max), added: restored.length, here: ids.length - fresh.length, over: fresh.length - restored.length };
}
export function inkOwnDrop(s: WalletSet, gone: ReadonlySet<string>): WalletSet {
  const stays = (id: WalletId) => id[0] !== "x" || !gone.has(id.slice(1));
  return s.active.every(stays) && s.archived.every(stays) ? s : { ...s, active: s.active.filter(stays), archived: s.archived.filter(stays) };
}

// ── In words ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;
const lines = (n: readonly number[]) => (n.length === 1 ? `Line ${n[0]}` : `Lines ${n.slice(0, 5).join(", ")}${n.length > 5 ? " and more" : ""}`);
/** What of a text cannot be used, and why; "": nothing to say (yet). */
export const inkNoKeys = (t: OwnText, text: string): string =>
  t.keys.length ? (t.broken.length ? `${lines(t.broken)}: not a private key.` : "") : t.instead === "locked" ? "This file is under a password. Export the private key in your wallet app instead."
    : t.instead === "phrase" ? "Recovery phrases are not taken here. Use each wallet's private key."
      : t.instead === "addresses" ? "These are addresses. Use the wallets' private keys."
        : t.broken.length ? `${lines(t.broken)}: not a private key. A key has 64 characters, 0 to 9 and a to f.`
          : text.trim().length > 11 ? "No private key in it. A key has 64 characters, 0 to 9 and a to f." : "";
/** What became of an import. `r`: null when they were there already and only came onto this list; `join`: null when nothing was usable. */
export function inkOwnSays(r: OwnRead | null, join: { added: number; here: number; over: number } | null, stays: boolean): string {
  const said = [
    join?.added ? `${many(join.added, "wallet", "wallets")} ${r ? "imported" : "added"}.` : "",
    join?.here ? `${many(join.here, "was", "were")} here already.` : "",
    join?.over ? `${many(join.over, "is", "are")} under Archived: the list is full.` : "",
    r?.other.length ? `${lines(r.other)}: the key belongs to another address.` : "",
    r?.broken.length ? `${lines(r.broken)}: not a private key.` : "",
    r?.self ? "The wallet you are connected with was left out." : "",
    join && !stays ? "This browser keeps nothing: they stay until you leave the page." : "",
  ];
  return said.filter(Boolean).join(" ");
}
