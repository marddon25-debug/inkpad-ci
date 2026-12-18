import "server-only";
// In-process fan-out for the live order stream (app/api/live/stream): the watcher publishes price
// prints and order status changes ONCE, and every open stream on this machine that asked for that
// token / wallet gets them. One upstream, N clients: a visitor never causes an RPC read of its own.
// On globalThis because Next bundles the tick route and the stream route separately.
import type { ConditionOrder } from "@/lib/live/conditionTypes";

export interface BusPrice { chain: string; token: string; priceUsd: number; mcapUsd: number; block?: number; seenAt: number; sqrtPriceX96?: string; liquidity?: string }
export interface BusClient { tokens: Set<string>; maker: string | null; price: (p: BusPrice) => void; order: (o: ConditionOrder) => void }
interface Bus { byToken: Map<string, Set<BusClient>>; byMaker: Map<string, Set<BusClient>>; clients: Set<BusClient> }

const G = globalThis as { __unipadLiveBus?: Bus };
const bus = (): Bus => (G.__unipadLiveBus ??= { byToken: new Map(), byMaker: new Map(), clients: new Set() });
const add = <K>(m: Map<K, Set<BusClient>>, k: K, c: BusClient) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(c);
const del = <K>(m: Map<K, Set<BusClient>>, k: K, c: BusClient) => { const s = m.get(k); if (!s) return; s.delete(c); if (!s.size) m.delete(k); };

export function busAttach(c: BusClient): () => void {
  const b = bus();
  b.clients.add(c);
  for (const t of c.tokens) add(b.byToken, t, c);
  if (c.maker) add(b.byMaker, c.maker, c);
  return () => {
    b.clients.delete(c);
    for (const t of c.tokens) del(b.byToken, t, c);
    if (c.maker) del(b.byMaker, c.maker, c);
  };
}

/** Tokens some open stream on this machine is listening to (`chain|token`). */
export const busTokens = (): string[] => [...bus().byToken.keys()];
export const busClients = (): number => bus().clients.size;

export function busPrice(p: BusPrice): void {
  const s = bus().byToken.get(`${p.chain}|${p.token.toLowerCase()}`);
  if (s) for (const c of s) { try { c.price(p); } catch { /* a closed stream detaches itself */ } }
}

export function busOrder(o: ConditionOrder): void {
  const s = bus().byMaker.get(o.maker.toLowerCase());
  if (s) for (const c of s) { try { c.order(o); } catch { /* closed */ } }
}
