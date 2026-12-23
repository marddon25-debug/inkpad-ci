"use client";
// What the Bundler asks Ink about many transactions of many wallets at once: whether a transaction whose sending ended in an
// error went out all the same, the receipts of all of them, and the network's fee. Forty wallets asking one by one are some
// hundred questions a second, more than a public node answers: here the questions of one moment go out together.
// Tested in scripts/inkpad-launchfix.test.mjs.
import type { Address, Hex, TransactionReceipt } from "viem";
import { asOfNow, INK_EARLY, INK_SPARE, ownNode } from "./nodes";
import { askAt, witnesses } from "./swap/ask";
import { firstReceipt, isNotSeenYet, type Ask, type Witness } from "./swap/receipt";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether the chain has a transaction whose sending ended in an error: a node may have taken it and only its answer been lost.
 *  Every node is asked, four times in two and a half seconds (one of them may be a block or two behind). As long as none of them
 *  answers, nobody knows, and they are asked again. `first`: the node this build is set to. */
export async function inkHas(hash: Hex, first: string, nodes: readonly Witness[] = witnesses(first)): Promise<boolean> {
  for (;;) {
    let answered = false;
    for (const ms of [0, 300, 700, 1_500]) {
      if (ms) await pause(ms);
      const said = await Promise.all(nodes.map((w) => w.ask("eth_getTransactionByHash", [hash]).then((t) => !!t, () => null)));
      if (said.includes(true)) return true;
      answered ||= said.includes(false);
    }
    if (answered) return false;
    await pause(2_000);
  }
}

/** The most questions sent in one request: rpc-qnd answers 20 a second and counts each of them (measured 2026-12-22). */
const AT_ONCE = 20;
/** One node, its questions of the same moment in one request. */
export function askTogether(url: string, momentMs = 25, timeoutMs = 5_000): Ask {
  type Q = { method: string; params: unknown[]; yes: (v: unknown) => void; no: (e: unknown) => void };
  let queue: Q[] = [];
  const send = async (qs: Q[]) => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), timeoutMs);
    try {
      const body = qs.map((q, id) => ({ jsonrpc: "2.0", id, ...asOfNow(url, { method: q.method, params: q.params }) }));
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal: stop.signal });
      const all = (await r.json().catch(() => null)) as { id?: number; result?: unknown; error?: { message?: string } }[] | null;
      const byId = new Map((Array.isArray(all) ? all : []).map((a) => [a?.id, a]));
      qs.forEach((q, id) => { const a = byId.get(id); if (a && !a.error && a.result !== undefined) q.yes(a.result); else q.no(new Error(a?.error?.message || `The node answered ${r.status}.`)); });
    } catch (e) { for (const q of qs) q.no(e); }
    finally { clearTimeout(timer); }
  };
  return (method, params) => new Promise((yes, no) => {
    queue.push({ method, params, yes, no });
    if (queue.length === 1) setTimeout(() => { const qs = queue; queue = []; for (let i = 0; i < qs.length; i += AT_ONCE) void send(qs.slice(i, i + AT_ONCE)); }, momentMs);
  });
}

/** Receipts by whole blocks, the one being built first: one question answers for all the wallets. It looks at every block from
 *  two before the first question on, and stops when nobody has asked for a while. */
export function askByBlock(ask: Ask, everyMs = 200): Ask {
  const seen = new Map<string, unknown>();
  let wanted = 0, going = false, last = 0;
  const read = async (tag: string): Promise<number> => {
    const all = (await ask("eth_getBlockReceipts", [tag]).catch(() => null)) as { transactionHash?: string; blockNumber?: string }[] | null;
    for (const r of all ?? []) if (r?.transactionHash) seen.set(r.transactionHash.toLowerCase(), r);
    return Number(all?.[0]?.blockNumber ?? 0);
  };
  const go = async () => {
    going = true;
    while (Date.now() - wanted < 2_000) {
      const n = await read("pending");
      // (what went into a block after it was last looked at is read when the next one has begun)
      if (n) { for (let b = Math.max(last || n - 2, n - 8); b < n; b++) void read(`0x${b.toString(16)}`); last = n; }
      if (seen.size > 5_000) seen.clear();
      await pause(everyMs);
    }
    going = false; last = 0;
  };
  return async (_method, params) => { wanted = Date.now(); if (!going) void go(); return seen.get(String(params[0]).toLowerCase()) ?? null; };
}

const lines = new Map<string, { early: Witness; slow: Witness[] }>();
/** Who is asked about the receipts: the early node by the block, and all of them for each transaction that is not known after a
 *  while. A test's own node stands alone. */
function together(first: string): { early: Witness; slow: Witness[] } {
  let l = lines.get(first);
  if (!l) lines.set(first, l = ownNode(first) ? { early: { name: "own", ask: askTogether(first), everyMs: 100 }, slow: [] } : {
    early: { name: "blocks", ask: askByBlock(askAt(INK_EARLY)), everyMs: 50 },
    slow: [...new Set([INK_EARLY, first, ...INK_SPARE.slice(0, 2)])].map((url) => ({ name: new URL(url).hostname, ask: askTogether(url), everyMs: 1_000 })),
  });
  return l;
}
/** After this long without its receipt a transaction is asked for by itself. */
const BY_ITSELF_MS = 1_500;

/** The receipt of one of many transactions on their way, by the rules of swap/receipt.ts and for as long as it takes: `onLate`
 *  is called when there is none after `lateMs`, and the asking goes on. It ends without one only when another transaction of
 *  that wallet took the place of this one. */
export async function inkLanding(hash: Hex, first: string, o: { from: Address; nonce: number; lateMs?: number; onLate?: () => void }): Promise<TransactionReceipt> {
  const { early, slow } = together(first), began = Date.now();
  let known = false;
  const patient = slow.map((w): Witness => ({ ...w, ask: async (m, p) => { await pause(Math.max(0, began + BY_ITSELF_MS - Date.now())); return known ? null : w.ask(m, p); } }));
  // (whole blocks tell receipts only)
  const quick: Witness = slow.length ? { ...early, ask: (m, p) => (m === "eth_getTransactionReceipt" ? early : slow[0]).ask(m, p) } : early;
  try {
    for (let late = false; ; late = true) {
      try { return await firstReceipt(hash, [quick, ...patient], { from: o.from, nonce: o.nonce, ...(late ? {} : { giveUpMs: o.lateMs ?? 15_000 }) }); }
      catch (e) {
        if (!isNotSeenYet(e)) throw e;
        if (e.replaced && !(await inkHas(hash, first))) throw e; // (one of them still has it: its number was read too early)
        if (!late) o.onLate?.();
      }
    }
  } finally { known = true; }
}

/** One answer for everybody who asks within `forMs`. An answer that failed is not kept. */
export function sharedFor<T>(forMs: number, read: () => Promise<T>): () => Promise<T> {
  let had: { at: number; v: Promise<T> } | null = null;
  return () => {
    if (had && Date.now() - had.at < forMs) return had.v;
    const mine = { at: Date.now(), v: read() };
    had = mine;
    mine.v.catch(() => { if (had === mine) had = null; });
    return mine.v;
  };
}

/** At most `n` pieces of work at a time, the others in their turn. */
export function atMost(n: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const line: (() => void)[] = [];
  return async (work) => {
    if (running >= n) await new Promise<void>((go) => line.push(go)); else running++;
    try { return await work(); } finally { const next = line.shift(); if (next) next(); else running--; }
  };
}
