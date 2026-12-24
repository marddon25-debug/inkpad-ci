// The questions themselves, from the visitor's browser to the bridges. Every one has an end: an answer that does not come in
// time is "busy", also when it stops half way. Addresses go to the bridges only as part of the question (they cannot answer
// without), never anywhere else.
import { ACROSS_API, acrossServes, acrossUrl, readAcross } from "./across";
import { LIFI_API, lifiServes, lifiUrl, readLifi } from "./lifi";
import { ownRoute, ownServes } from "./own";
import { lookRelay, RELAY_API, RELAY_LOOK, RELAY_URL, relayBody, relayServes, readRelay } from "./relay";
import { withBase } from "@/lib/basePath";
import { chainOf, coinOf } from "./chains";
import type { Bridge } from "./race";
import type { Ask, Offer, Refusal, Route } from "./types";

export interface Answer { status: number; body: unknown }
/** An answer in JSON, or status 0 when there was none in time. */
export async function askJson(url: string, ms: number, init: RequestInit = {}): Promise<Answer> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Answer>((yes) => { timer = setTimeout(() => { stop.abort(); yes({ status: 0, body: null }); }, ms); });
  const real = (async (): Promise<Answer> => {
    const r = await fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", ...init, signal: stop.signal });
    return { status: r.status, body: await r.json().catch(() => null) };
  })().catch((): Answer => ({ status: 0, body: null }));
  try { return await Promise.race([real, late]); } finally { clearTimeout(timer); }
}

/** How far under its figure Relay may go, in hundredths of a percent. The same kind of coin on both sides hardly moves: a fifth
 *  of a percent, so that its promise stands next to the exact one of Across when it has to take over. Others get one percent. */
export const loose = (a: Ask): number => { const x = coinOf(a.from, a.coin), y = coinOf(a.to, a.get); return x && y && x.usd !== null && x.usd === y.usd ? 20 : 100; };

const post = (url: string, ms: number, body: unknown): Promise<Answer> => askJson(url, ms, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** The question Relay answers with a transaction. It takes about five of them a minute from one address: when this visitor's are
 *  used up, the site's own server asks from its address (app/api/ink-bridge) and hands Relay's words on as they are. They are
 *  checked here all the same, the order's number and all: nobody on the way can change who is paid. */
async function relayOrder(a: Ask): Promise<Route | Refusal> {
  const r = await post(RELAY_URL, 8_000, relayBody(a, loose(a)));
  if (r.status !== 429) return readRelay(a, r.status, r.body);
  const s = await post(withBase("/api/ink-bridge"), 10_000, { ...a, amount: String(a.amount) }), said = s.body as { status?: unknown; body?: unknown } | null;
  return s.status === 200 && typeof said?.status === "number" ? readRelay(a, said.status, said.body) : readRelay(a, 429, null);
}
/** Its price alone, for the page. Should Relay close that door before the other one, the other one is asked. */
async function relayPrice(a: Ask): Promise<Offer | Refusal> {
  const r = await post(RELAY_LOOK, 8_000, relayBody(a, loose(a)));
  return [401, 403, 404, 405, 410].includes(r.status) ? relayOrder(a) : lookRelay(a, r.status, r.body);
}

/** LI.FI said that this address asked too often: left alone for ten minutes. */
export const lifiRest = { until: 0 };

export const BRIDGES: readonly Bridge[] = [
  { by: "across", serves: acrossServes, ask: async (a) => { const r = await askJson(acrossUrl(a), 8_000); return readAcross(a, r.status, r.body); } },
  { by: "relay", serves: relayServes, ask: relayOrder, look: relayPrice },
  { by: "own", serves: ownServes, ask: async (a) => ownRoute(a) },
  { by: "lifi", serves: lifiServes, ask: async (a) => { const r = await askJson(lifiUrl(a), 12_000); if (r.status === 429) lifiRest.until = Date.now() + 600_000; return readLifi(a, r.status, r.body); } },
];

export const statusUrl = {
  across: (from: number, hash: string) => `${ACROSS_API}/deposit/status?originChainId=${from}&depositTxnRef=${hash}`,
  relay: (ref: string) => `${RELAY_API}/intents/status/v3?requestId=${ref}`,
  lifi: (from: number, to: number, hash: string) => `${LIFI_API}/status?txHash=${hash}&fromChain=${from}&toChain=${to}`,
};
/** Where a person can look for themselves. */
export const lookUrl = {
  across: (hash: string) => `https://app.across.to/transactions/${hash}`,
  relay: (hash: string) => `https://relay.link/transaction/${hash}`,
  lifi: (hash: string) => `https://scan.li.fi/tx/${hash}`,
};
export const txUrl = (chainId: number, hash: string): string => `${chainOf(chainId)?.explorer ?? ""}/tx/${hash}`;
export const addrUrl = (chainId: number, address: string): string => `${chainOf(chainId)?.explorer ?? ""}/address/${address}`;
