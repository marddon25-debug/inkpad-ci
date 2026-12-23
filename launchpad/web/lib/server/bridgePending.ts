import "server-only";
// A wallet's unfinished bridge transfers, from the providers' own records (LI.FI's per-wallet
// transfer list with status=ALL - its default lists only finished ones - and Relay's requests by
// user). Mapping in lib/bridge/pending.ts. Read-only; the address arrives in a POST body.
import { pendingFrom, PENDING_WINDOW_S, type PendingTransfer } from "@/lib/bridge/pending";

const isEvm = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);

async function getJson(url: string, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(url, { cache: "no-store", headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(12_000) });
  const j = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, j };
}

async function lifiTransfers(wallet: string, since: number): Promise<unknown[]> {
  const url = `https://li.quest/v1/analytics/transfers?wallet=${wallet}&fromTimestamp=${since}&status=ALL`;
  const key = process.env.LIFI_API_KEY?.trim();
  let r = await getJson(url, key ? { "x-lifi-api-key": key } : {});
  if (key && (r.status === 401 || r.status === 403)) r = await getJson(url); // a key LI.FI refuses: keyless
  return listOf(r, r.j?.transfers);
}

async function relayRequests(wallet: string): Promise<unknown[]> {
  const r = await getJson(`https://api.relay.link/requests/v2?user=${wallet}&limit=50`);
  return listOf(r, r.j?.requests);
}

/** An answer without its list (429, 5xx) is no answer: "nothing is open" would make a transfer that is still owed vanish. */
function listOf(r: { ok: boolean; status: number }, list: unknown): unknown[] {
  if (r.ok && Array.isArray(list)) return list;
  throw new Error(`no answer (${r.status})`);
}

/** Unfinished transfers for an EVM wallet (both providers; one failing doesn't hide the other). */
export async function bridgePending(b: { wallet?: unknown }): Promise<{ pending: PendingTransfer[]; checked: { lifi: boolean; relay: boolean } }> {
  if (!isEvm(b.wallet)) throw Object.assign(new Error("Connect an EVM wallet."), { status: 400 });
  const wallet = b.wallet.toLowerCase();
  const since = Math.floor(Date.now() / 1000) - PENDING_WINDOW_S;
  const [l, r] = await Promise.allSettled([lifiTransfers(wallet, since), relayRequests(wallet)]);
  const lifi = l.status === "fulfilled" ? l.value : [];
  const relay = r.status === "fulfilled" ? r.value : [];
  return { pending: pendingFrom(lifi, relay), checked: { lifi: l.status === "fulfilled", relay: r.status === "fulfilled" } };
}
