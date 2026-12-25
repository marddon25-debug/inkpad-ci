// Ink's public nodes read as one. They are asked in order, and the first answer counts:
//   - a node that refuses or breaks: the next one is asked at once;
//   - a node that says nothing for `moveOnMs`: the next one is asked as well, and whoever answers first is believed;
//   - either way it goes to the back of the line for `restMs`, so one node's silence is waited for once and not by every
//     read on the page.
// The chain's own "no" (a call that reverts) is an answer: no other node is asked about it. A signed transaction goes to one
// node at a time, and what a node says about the transaction itself is final: only a node that is out is passed over.
// Used by the browser's reads (lib/wagmi.ts), the Bundler's (lib/client/bundle/evmAdapter.ts) and the server's
// (lib/server/client.ts). Tested in scripts/inkpad-nodes.test.mjs.
import { createTransport, http, keccak256, shouldThrow, TimeoutError, type Hex, type Transport } from "viem";

export const INK_CHAIN_ID = 57073;
/** Ink's first block stands at second 1,733,498,412, and there has been one a second ever since. */
export const timeOfBlock = (block: number): number => 1_733_498_411 + block;
/** Ink's public nodes besides the one the chain list names. Measured 2026-12-22: 0.15, 0.13-0.18, 0.38 s a call. */
export const INK_SPARE = ["https://rpc-qnd.inkonchain.com", "https://ink.gateway.tenderly.co", "https://ink.drpc.org"] as const;
/** The one that shows the block while it is being built. Its newest finished block is a second older than the others' (1.1 s
 *  after the block's own time, the others 0.1 s, 24 blocks on 2026-12-22), so a balance read there right after a trade was
 *  the one from before it. Asked for "pending" it is ahead of all of them. */
export const INK_EARLY = "https://rpc-gel.inkonchain.com";
/** The questions about how things stand now, and where each names its block. */
const STATE: Readonly<Record<string, number>> = { eth_call: 1, eth_estimateGas: 1, eth_getBalance: 1, eth_getTransactionCount: 1, eth_getCode: 1, eth_simulateV1: 1 };
/** The same question put to the block being built, where the node has one and no other block was named. */
export function asOfNow(url: string, args: { method: string; params?: unknown }): { method: string; params?: unknown } {
  const at = STATE[args.method];
  if (at === undefined || url !== INK_EARLY || !Array.isArray(args.params)) return args;
  const tag = args.params[at];
  if (tag !== undefined && tag !== "latest") return args;
  const params = [...args.params];
  params[at] = "pending";
  return { ...args, params };
}
/** The one of them that also answers for 9,000 blocks of history at once: the same logs in 12 of 12 windows, 2026-12-22. */
const LOG_SPARE = "https://ink.gateway.tenderly.co";

export interface NodesOptions {
  /** How long one node may stay silent before the next is asked as well. */
  moveOnMs?: number;
  /** How long a node that failed waits at the back of the line. */
  restMs?: number;
  /** The longest one node is waited for. */
  timeoutMs?: number;
}

/** A node on this very machine is a copy of the chain with a life of its own (a test's fork): the public nodes know nothing
 *  of what happened on it, and must not answer for it. */
export const ownNode = (url: string): boolean => /^https?:\/\/(127(\.\d+){3}|localhost|\[::1\])(:|\/|$)/.test(url);

/** Whether an error says something about the NODE (away, broken, over its limit) and not about the question put to it (a
 *  block range it does not serve, a method it does not know). */
export function nodeIsOut(e: unknown): boolean {
  const x = (e ?? {}) as { name?: string; code?: number; status?: number; details?: string; message?: string };
  if (x.name === "TimeoutError") return true;
  if (x.name === "HttpRequestError") return x.status === undefined || x.status === 403 || x.status === 408 || x.status === 429 || x.status >= 500;
  if (x.code === 429) return true;
  return (x.code === -32005 || x.code === -32029) && !/block|range|result|size/i.test(String(x.details ?? x.message ?? ""));
}

const resting = new Map<string, number>(); // node -> until when
const back = (url: string, ms: number) => { resting.set(url, Date.now() + ms); };
/** The node has these very bytes already: sent. */
const KNOWN = /already known|known transaction|already imported/i;
/** The sender's number is used up: by these very bytes, when a node before this one took them and its answer was lost. */
const USED = /nonce too low|nonce is too low|nonce has already been used/i;
const words = (e: unknown) => `${(e as { details?: string }).details} ${(e as Error).message}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A fetch can miss its own time limit and stay open for ever (Node before 22.23.4, in the middle of a compressed answer). viem lets
 *  everybody who wants the newest block wait for one read, so all later ones would wait with it: a second after its time it is over.
 *  A large answer is given longer: the limit is for its beginning, and on a slow line the rest of it takes its time. */
const LARGE = new Set(["eth_getLogs", "eth_call", "eth_simulateV1"]);
const ended = <T>(read: Promise<T>, ms: number, late: () => Error): Promise<T> => new Promise((yes, no) => {
  const t = setTimeout(() => no(late()), ms);
  void read.then(yes, no).finally(() => clearTimeout(t));
});
/** Everybody refused: twice more, after these pauses. */
const AGAIN_MS = [300, 900];

export function nodesOf(urls: readonly string[], o: NodesOptions = {}): Transport {
  const moveOnMs = o.moveOnMs ?? 2_500, restMs = o.restMs ?? 20_000, timeout = o.timeoutMs ?? 10_000;
  return ({ chain }) => {
    const nodes = [...new Set(urls)].map((url) => ({ url, ask: http(url, { fetchOptions: { cache: "no-store" }, retryCount: 0, timeout })({ chain, retryCount: 0 }) }));
    const line = () => {
      const now = Date.now(), until = (n: { url: string }) => { const t = resting.get(n.url) ?? 0; return t > now ? t : 0; };
      return [...nodes].sort((a, b) => until(a) - until(b)); // (those awake keep their order)
    };
    /** Whether one of the nodes has this transaction. */
    const has = async (hash: Hex) => { for (const n of line()) if (await n.ask.request({ method: "eth_getTransactionByHash", params: [hash] } as never).catch(() => null)) return true; return false; };
    const once = (args: { method: string; params?: unknown }, options: { signal?: AbortSignal } | undefined, given: { away: boolean }): Promise<unknown> => new Promise((yes, no) => {
      const order = line(), silent = new Set<string>(), sending = args.method === "eth_sendRawTransaction";
      let next = 0, over = false, timer: ReturnType<typeof setTimeout> | undefined;
      const end = (f: () => void) => { over = true; clearTimeout(timer); f(); };
      const ask = () => {
        clearTimeout(timer);
        const mine = next++, node = order[mine];
        silent.add(node.url);
        if (next < order.length && !sending) timer = setTimeout(ask, moveOnMs);
        ended<unknown>(node.ask.request(asOfNow(node.url, args) as never, options as never), timeout + (LARGE.has(args.method) ? 20_000 : 1_000), () => new TimeoutError({ body: args, url: node.url })).then(
          (answer) => {
            silent.delete(node.url);
            if (over) return;
            for (const n of order.slice(0, mine)) if (silent.has(n.url)) back(n.url, restMs); // asked earlier, still silent: overtaken
            end(() => yes(answer));
          },
          (e) => {
            silent.delete(node.url);
            const out = nodeIsOut(e);
            if (out) { back(node.url, restMs); given.away = true; }
            if (over) return;
            if (sending && given.away && USED.test(words(e))) {
              const hash = keccak256((args.params as [Hex])[0]);
              return void has(hash).then((there) => end(() => (there ? yes(hash) : no(e))));
            }
            if (shouldThrow(e as Error) || (sending && !out)) end(() => no(e));
            else if (next < order.length) ask();
            else if (!silent.size) end(() => no(e));
          },
        );
      };
      ask();
    });
    return createTransport({
      key: "nodes", name: "Nodes", type: "nodes", retryCount: 0, // (the line asks again by itself)
      async request(args: { method: string; params?: unknown }, options?: { signal?: AbortSignal }) {
        const given = { away: false }; // (a node broke while these bytes were with it: it may have them)
        for (let n = 0; ; n++) {
          try { return await once(args, options, given); }
          catch (e) {
            if (args.method === "eth_sendRawTransaction" && KNOWN.test(words(e))) return keccak256((args.params as [Hex])[0]);
            // refused by all: a moment later one of them has room again. All silent: waiting that long again helps nobody.
            if (n >= AGAIN_MS.length || (e as Error).name === "TimeoutError" || !nodeIsOut(e) || options?.signal?.aborted) throw e;
            await pause(AGAIN_MS[n]);
          }
        }
      },
    } as Parameters<typeof createTransport>[0], { transports: nodes.map((n) => n.ask) });
  };
}

/** The line for Ink, starting at the node this build is set to; a test's own node stands alone. `history`: for the log
 *  questions, which most public nodes answer for 1,000 blocks at the most, or 100. */
export const inkNodes = (first: string, history = false): Transport =>
  ownNode(first) ? http(first, { fetchOptions: { cache: "no-store" } })
    : history ? nodesOf([first, LOG_SPARE], { moveOnMs: 4_000 }) : nodesOf([first, ...INK_SPARE]);

/** For the tests: every node is awake again. */
export const wakeAll = () => resting.clear();
