import "server-only";
/** SERVER READS FOR THE QUOTE-SIDE ANTI-SNIPE DISCLOSURE (lib/padAntiSnipeMath.ts has the math).
 *
 *  Two facts the token page needs that `getLaunch` does not carry:
 *    - WHEN the launch happened. The pad keeps `createdAt` private; the token's immutable `launchTime()` is set in
 *      the same transaction. Immutable, so one read per token for the life of the process.
 *    - WHO is on the tax-free whitelist. The pad keeps `premiumExempt[token][wallet]` and a count but emits no
 *      event, so the list cannot be enumerated from the chain alone. The launch form (or anyone) submits candidate
 *      wallets; one is stored ONLY if the pad itself answers `premiumExempt == true` for it, and every stored
 *      wallet is asked again before it is shown. So the page can never list a wallet the pad does not exempt, and
 *      when the listed wallets equal the pad's own count the list is provably complete.
 */
import { getAddress, type Abi, type Address } from "viem";
import type { ChainClients } from "./client";
import { MULTICALL3 } from "./cache";
import { kvLoad, kvMutate } from "./kv";

export const EXEMPT_CAP = 500;
const abi = [
  { type: "function", name: "launchTime", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "premiumExemptCount", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint16" }] },
  { type: "function", name: "premiumExempt", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "bool" }] },
] as const satisfies Abi;

const starts = new Map<string, number>();
const inFlight = new Map<string, Promise<number | null>>();
const key = (c: ChainClients, token: string) => `${c.cfg.chainId}:${token.toLowerCase()}`;

/** The launch time if this process has already read it. Synchronous, for the batched feed path. */
export const knownStart = (c: ChainClients, token: string): number | undefined => starts.get(key(c, token));

/** Read (once) and remember the token's launch time. Null when the read did not answer. */
export function learnStart(c: ChainClients, token: Address): Promise<number | null> {
  const k = key(c, token);
  const have = starts.get(k);
  if (have !== undefined) return Promise.resolve(have);
  let p = inFlight.get(k);
  if (!p) {
    p = c.publicClient
      .readContract({ address: token, abi, functionName: "launchTime" })
      .then((v) => { const n = Number(v); if (n > 0) starts.set(k, n); return n > 0 ? n : null; }, () => null)
      .finally(() => inFlight.delete(k));
    inFlight.set(k, p);
  }
  return p;
}

const storeKey = (c: ChainClients, token: string) => `padexempt:${c.cfg.chainId}:${token.toLowerCase()}`;

/** Which of `wallets` the pad exempts for `token` right now. Throws when the chain did not answer. */
async function exemptOnChain(c: ChainClients, pad: Address, token: Address, wallets: Address[]): Promise<Address[]> {
  if (!wallets.length) return [];
  const res = await c.publicClient.multicall({
    contracts: wallets.map((w) => ({ address: pad, abi, functionName: "premiumExempt" as const, args: [token, w] as const })),
    allowFailure: true, multicallAddress: MULTICALL3,
  });
  return wallets.filter((_, i) => res[i]?.status === "success" && res[i].result === true);
}

/** The whitelist as it stands: the pad's own count, and the known wallets that are still on it. */
export async function exemptState(c: ChainClients, pad: Address, token: Address): Promise<{ count: number | null; known: Address[] }> {
  const [count, stored] = await Promise.all([
    c.publicClient.readContract({ address: pad, abi, functionName: "premiumExemptCount", args: [token] }).then((v) => Number(v), () => null),
    kvLoad<string[]>(storeKey(c, token), []).catch(() => [] as string[]),
  ]);
  if (count === 0 || !stored.length) return { count, known: [] };
  const known = await exemptOnChain(c, pad, token, stored.slice(0, EXEMPT_CAP).map((a) => getAddress(a))).catch(() => [] as Address[]);
  return { count, known };
}

/** Record candidate whitelist wallets. Only wallets the pad exempts on-chain are kept. */
export async function submitExempt(c: ChainClients, pad: Address, token: Address, wallets: Address[]): Promise<{ stored: number; known: number }> {
  const uniq = [...new Map(wallets.slice(0, EXEMPT_CAP).map((w) => [w.toLowerCase(), getAddress(w)])).values()];
  const ok = await exemptOnChain(c, pad, token, uniq);
  if (!ok.length) return { stored: 0, known: 0 };
  return kvMutate<string[], { stored: number; known: number }>(storeKey(c, token), () => [], (cur) => {
    const have = new Set(cur.map((a) => a.toLowerCase()));
    const add = ok.filter((a) => !have.has(a.toLowerCase()));
    const next = [...cur, ...add].slice(0, EXEMPT_CAP);
    return add.length ? { next, result: { stored: add.length, known: next.length } } : { result: { stored: 0, known: cur.length } };
  });
}
