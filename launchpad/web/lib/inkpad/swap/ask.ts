// Ink's nodes, each asked on its own: for the questions where the first answer counts and every tenth of a second is felt.
// Everything else goes through the line in ../nodes.ts. A test's own node (a copy of the chain on this machine) stands alone.
import { wagmiConfig } from "@/lib/wagmi";
import { asOfNow, INK_CHAIN_ID, INK_EARLY, INK_SPARE, ownNode } from "../nodes";
import type { Ask, Witness } from "./receipt";

let id = 1;
/** One question to one node. Its "no" is an error with the code and the data the node gave. */
export const askAt = (url: string, timeoutMs = 5_000): Ask => async (method, params) => {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), timeoutMs);
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, ...asOfNow(url, { method, params }) }), cache: "no-store", signal: stop.signal });
    const j = (await r.json().catch(() => null)) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null;
    if (!j || (j.result === undefined && !j.error)) throw Object.assign(new Error(`The node answered ${r.status}.`), { status: r.status });
    if (j.error) throw Object.assign(new Error(j.error.message || "The node refused."), { code: j.error.code, data: j.error.data, status: r.ok ? undefined : r.status, said: true });
    return j.result;
  } finally { clearTimeout(timer); }
};

/** Several small questions in one request. What a node did not answer is null. */
export async function askMany(url: string, questions: readonly { method: string; params: unknown[] }[], timeoutMs = 5_000): Promise<unknown[]> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(questions.map((q, i) => ({ jsonrpc: "2.0", id: i, ...q }))), cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  const all = (await r.json()) as { id?: number; result?: unknown }[], out: unknown[] = questions.map(() => null);
  if (Array.isArray(all)) for (const a of all) if (typeof a.id === "number" && a.id < out.length) out[a.id] = a.result ?? null;
  return out;
}

/** The node this build is set to. */
export const firstNode = (): string => wagmiConfig.chains.find((c) => (c.id as number) === INK_CHAIN_ID)?.rpcUrls.default.http[0] ?? INK_EARLY;

/** Who is asked about a transaction that was sent. */
export function witnesses(first = firstNode()): Witness[] {
  if (ownNode(first)) return [{ name: "own", ask: askAt(first), everyMs: 100 }];
  const urls = [...new Set([INK_EARLY, first, ...INK_SPARE])];
  return urls.map((url, i) => ({ name: new URL(url).hostname, ask: askAt(url), everyMs: url === INK_EARLY ? 120 : i === urls.length - 1 ? 700 : 260 }));
}
