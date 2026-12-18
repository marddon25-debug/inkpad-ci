// What to try instead when a bridge-out quote has no route (pure; tests: scripts/starknet-bridge-alts.test.mjs). The
// server (lib/server/starknet/bridgeOut.ts planOutOrAlts) probes the nearby options in parallel under one short
// deadline and offers ONLY the ones that quoted just now, each with what arrives; the screen shows each as one line
// that switches the form to it. Never a suggestion that didn't quote.

/** A network Starknet sends to, as the planner lists it (symbols only). */
export interface AltNet { name: string; display: string; type: string; chainId: string | number | null; tokens: string[] }
/** One option to probe: `network` + `destToken`; `then` = the chain the user really wants (USDC on Base, then on to Solana). */
export interface AltTarget { network: string; display: string; type: string; destToken: string; then?: string }
/** An option that quoted: what arrives (the best route's), in its token and dollars (0 = no price). */
export interface BridgeAlt extends AltTarget { receive: number; receiveSymbol: string; usd: number }

/** Base, Arbitrum, Ethereum: the deepest Starknet exits (Layerswap and Circle CCTP both), in that order. */
export const ALT_CHAIN_IDS = [8453, 42161, 1] as const;
/** At most this many probes per failed quote (each one is a full quote: Layerswap's shared budget is spent on it). */
export const ALT_MAX = 4;
/** One deadline for all the probes together. */
export const ALT_MS = 6_000;

/** The nearby options, most useful first: USDC on the same chain, then the same token on Base / Arbitrum / Ethereum;
 *  for Solana, USDC on Base "then on to Solana". Never the request itself, never twice. */
export function altTargets(cur: { network: string; destToken: string }, nets: AltNet[]): AltTarget[] {
  const here = nets.find((n) => n.name === cur.network);
  const out: AltTarget[] = [];
  const seen = new Set([`${cur.network}|${cur.destToken}`]);
  const add = (n: AltNet, destToken: string, then?: string) => {
    const k = `${n.name}|${destToken}`;
    if (seen.has(k) || !n.tokens.includes(destToken)) return;
    seen.add(k);
    out.push({ network: n.name, display: n.display, type: n.type, destToken, ...(then ? { then } : {}) });
  };
  if (here && cur.destToken !== "USDC") add(here, "USDC");
  const majors = ALT_CHAIN_IDS.map((id) => nets.find((n) => n.type === "evm" && Number(n.chainId) === id)).filter((n): n is AltNet => !!n && n.name !== cur.network);
  if (here?.type === "solana" && majors[0]) add(majors[0], "USDC", here.display);
  for (const n of majors) add(n, cur.destToken);
  return out.slice(0, ALT_MAX);
}

type Quoted = { receive: number; receiveSymbol: string; outputUsd?: number };

/** Probes every target at once; keeps the ones whose quote answered with a route that delivers something, in the
 *  targets' order. A probe that throws, answers nothing, or misses the deadline is dropped, never guessed. */
export async function probeAlts(targets: AltTarget[], probe: (t: AltTarget) => Promise<Quoted[]>, ms = ALT_MS): Promise<BridgeAlt[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  const res = await Promise.all(targets.map((t) => Promise.race([probe(t).then((rs) => rs, () => null), late])));
  clearTimeout(timer);
  const out: BridgeAlt[] = [];
  res.forEach((rs, i) => {
    const best = Array.isArray(rs) ? rs.find((r) => r && Number.isFinite(r.receive) && r.receive > 0) : undefined;
    if (!best) return;
    out.push({ ...targets[i], receive: best.receive, receiveSymbol: best.receiveSymbol, usd: Number.isFinite(best.outputUsd) && (best.outputUsd ?? 0) > 0 ? best.outputUsd! : 0 });
  });
  return out;
}

/** "about $199" when priced, else "about 0.95 SOL". */
export function altAmount(a: Pick<BridgeAlt, "receive" | "receiveSymbol" | "usd">): string {
  if (a.usd > 0) return `$${a.usd >= 100 ? Math.round(a.usd).toLocaleString("en-US") : a.usd.toFixed(2)}`;
  return `${a.receive.toLocaleString("en-US", { maximumSignificantDigits: 6 })} ${a.receiveSymbol}`;
}

/** The line's dictionary key and values. */
export const ALT_KEYS = ["Send as {token} on {network} instead: about {amount} arrives", "Send as {token} on {network} instead, then on to {then}: about {amount} arrives"] as const;
export function altLine(a: BridgeAlt): { key: (typeof ALT_KEYS)[number]; vars: Record<string, string> } {
  const vars = { token: a.destToken, network: a.display, amount: altAmount(a) };
  return a.then ? { key: ALT_KEYS[1], vars: { ...vars, then: a.then } } : { key: ALT_KEYS[0], vars };
}

/** What the API passes on (the error's `alternatives`), checked: anything malformed is dropped. */
export function cleanAlts(v: unknown): BridgeAlt[] {
  if (!Array.isArray(v)) return [];
  const s = (x: unknown, re = /^[\w .,$₮()-]{1,48}$/) => (typeof x === "string" && re.test(x) ? x : null);
  const out: BridgeAlt[] = [];
  for (const a of v.slice(0, ALT_MAX)) {
    const x = a as Record<string, unknown>;
    const network = s(x?.network, /^[A-Za-z0-9_:-]{1,48}$/), display = s(x?.display), type = s(x?.type, /^[a-z]{2,12}$/), destToken = s(x?.destToken, /^[A-Za-z0-9.$_₮-]{1,64}$/), receiveSymbol = s(x?.receiveSymbol, /^[A-Za-z0-9.$_₮-]{1,20}$/);
    const receive = Number(x?.receive), usd = Number(x?.usd);
    if (!network || !display || !type || !destToken || !receiveSymbol || !(receive > 0) || !Number.isFinite(usd)) continue;
    const then = x?.then === undefined ? undefined : s(x.then);
    if (x?.then !== undefined && !then) continue;
    out.push({ network, display, type, destToken, receive, receiveSymbol, usd, ...(then ? { then } : {}) });
  }
  return out;
}
