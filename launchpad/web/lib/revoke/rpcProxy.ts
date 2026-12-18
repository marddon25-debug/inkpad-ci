// What UniPad's same-origin log door (/api/revoke/rpc) will pass on, as a pure rule so it is unit-tested.
// Why the door exists: Robinhood Chain's public RPC answers some calls with a doubled CORS header ("*,*"), which a
// browser refuses, so the revoke page's 240-call span scan died at random (measured on production 2026-11-11). A
// server has no CORS, so the page asks here and this asks the chain.
// The door is narrow on purpose: three read methods, one call per request, and logs only the way the revoke scan
// asks for them (filtered by an owner topic, over a bounded span), so it is no general RPC for anyone else.
import { ALL_TOPICS } from "@/lib/revoke/discover";

export const PROXY_METHODS = ["eth_getLogs", "eth_blockNumber", "eth_call"] as const;
/** Chains served: chain key → upstream RPC and the widest log span it answers. */
export const PROXY_CHAINS: Readonly<Record<string, { url: string; maxRange: number }>> = {
  robinhood: { url: "https://rpc.mainnet.chain.robinhood.com", maxRange: 30_000 },
};
export const PROXY_MAX_BODY = 8 * 1024;
export const proxyPath = (chainKey: string) => `/api/revoke/rpc?chain=${chainKey}`;

const isHex = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v);
/** null when the request may go upstream, else why not (answered 400, in plain words). */
export function proxyRefusal(chainKey: string, body: unknown): string | null {
  const chain = PROXY_CHAINS[chainKey];
  if (!chain) return "This chain is not served here.";
  if (!body || typeof body !== "object" || Array.isArray(body)) return "One JSON-RPC call per request.";
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (typeof method !== "string" || !(PROXY_METHODS as readonly string[]).includes(method)) return "Method not allowed here.";
  if (method === "eth_blockNumber") return null;
  if (!Array.isArray(params) || !params[0] || typeof params[0] !== "object") return "Bad parameters.";
  if (method === "eth_call") {
    const c = params[0] as { to?: unknown; data?: unknown };
    return isHex(c.to) && c.to.length === 42 && (c.data === undefined || isHex(c.data) || c.data === "0x") ? null : "Bad parameters.";
  }
  const f = params[0] as { fromBlock?: unknown; toBlock?: unknown; topics?: unknown; blockHash?: unknown };
  if (f.blockHash !== undefined || !isHex(f.fromBlock) || !isHex(f.toBlock)) return "Logs need a numeric block span.";
  const span = Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock));
  if (!(span >= 0) || span >= chain.maxRange) return `Logs are served over at most ${chain.maxRange.toLocaleString("en-US")} blocks.`;
  const t = f.topics;
  if (!Array.isArray(t) || t.length < 2 || typeof t[1] !== "string" || !/^0x0{24}[0-9a-fA-F]{40}$/.test(t[1])) return "Logs are served for one owner's approvals only.";
  const zero = Array.isArray(t[0]) ? t[0] : [t[0]];
  if (!zero.length || !zero.every((x) => typeof x === "string" && (ALL_TOPICS as readonly string[]).includes(x.toLowerCase()))) return "Logs are served for approval events only.";
  return null;
}
