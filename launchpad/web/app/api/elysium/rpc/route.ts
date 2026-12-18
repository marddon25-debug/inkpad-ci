// /api/elysium/rpc: this site's pages read Elysium (99901) here (lib/elysium/rpcProxy.ts says why and what passes).
import { ELYSIUM_PUBLIC_RPC, ELYSIUM_SEND_RPC, NotDelivered, forward, rpcError, withFreshHead, type HeadState } from "@/lib/elysium/rpcProxy";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { notFromThisSite } from "@/lib/server/sameSite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
// ELYSIUM_RPC_URL: a server-only override (e.g. a keyed node later); never reaches the browser.
const UPSTREAM = () => (/^https:\/\/\S+$/.test(process.env.ELYSIUM_RPC_URL?.trim() ?? "") ? process.env.ELYSIUM_RPC_URL!.trim() : ELYSIUM_PUBLIC_RPC);
// ELYSIUM_SEND_URL: where signed sends go first (default ElysPad's relayer); the read node is the fallback.
// ?direct=1: a signed send that skips ElysPad's relay (used when the relay can't be reached, lib/elysium/market.ts
// elysiumSendRaw). First Conduit's RPC, which hands it straight to Elysium's SEQUENCER (lands in ~1 s, 2026-11-09);
// boxa's node (it posts through the HyperEVM inbox, 10 s to minutes) only when Conduit can't be reached.
const DIRECT_SENDS = ["https://rpc-elysium-mainnet.t.conduit.xyz", "https://rpc-live.boxa.club"];
const SENDS = () => [/^https:\/\/\S+$/.test(process.env.ELYSIUM_SEND_URL?.trim() ?? "") ? process.env.ELYSIUM_SEND_URL!.trim() : ELYSIUM_SEND_RPC, UPSTREAM()];

async function post(url: string, body: unknown): Promise<unknown> {
  let r: Response;
  try { r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(15_000) }); }
  catch (e) {
    // fetch rejects with a TypeError when it never connected (DNS, refused); a timeout is an AbortError/TimeoutError
    // and may have been delivered, so it stays an ordinary error (lib/elysium/rpcProxy.ts NotDelivered)
    throw e instanceof TypeError ? new NotDelivered(e.message) : e;
  }
  // a JSON-RPC error that arrives with a non-2xx status is still the node's answer (a revert or nonce reason)
  const text = await r.text();
  if (!r.ok) {
    try { const j = JSON.parse(text); if (j && typeof j === "object" && (j.error || Array.isArray(j))) return j; } catch { /* not JSON */ }
    throw r.status === 502 || r.status === 503 ? new NotDelivered(`HTTP ${r.status}`) : new Error(`HTTP ${r.status}`);
  }
  return JSON.parse(text);
}

// one head per process: every request's state reads are pinned to it (lib/elysium/rpcProxy.ts withFreshHead)
const G = globalThis as { __elysiumHead?: HeadState };
const HEAD = (G.__elysiumHead ??= { head: 0, at: 0 });
const fresh = withFreshHead(post, HEAD);

/** ElysPad's relayer keeps a record per hash (pushapp/elysium server.mjs GET /api/relay/:hash). */
async function relayStatus(url: string, hash: string): Promise<string | null> {
  if (!/^0x[0-9a-f]{64}$/i.test(hash) || !url.endsWith("/rpc")) return null;
  const r = await fetch(`${url.slice(0, -4)}/api/relay/${hash}`, { cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (!r.ok) return null;
  const j = (await r.json()) as { status?: unknown };
  return typeof j?.status === "string" ? j.status : null;
}

export async function POST(req: Request) {
  const refused = notFromThisSite(req);
  if (refused) return Response.json(rpcError(null, -32600, refused), { status: 403, headers });
  const ip = callerIp(req);
  // the Arc door's budget (600 items a minute per visitor): a token page's wagmi polling plus a bundle's batched reads
  if (!rateLimit(`elysium-rpc:${ip}`, 600)) return Response.json(rpcError(null, -32005, "Too many Elysium RPC requests. Retry later."), { status: 429, headers });
  let body: unknown;
  try { body = await readJsonCapped(req, 400_000); }
  catch (e) { return Response.json(rpcError(null, -32700, "Invalid or oversized JSON request."), { status: (e as { status?: number }).status === 413 ? 413 : 400, headers }); }
  if (Array.isArray(body)) {
    for (let i = 1; i < body.length; i++) if (!rateLimit(`elysium-rpc:${ip}`, 600)) return Response.json(rpcError(null, -32005, "Too many Elysium RPC requests. Retry later."), { status: 429, headers });
  }
  try {
    if (new URL(req.url).searchParams.get("direct") === "1") {
      const one = body && typeof body === "object" && !Array.isArray(body) ? (body as { method?: unknown; id?: unknown }) : null;
      if (one?.method !== "eth_sendRawTransaction") return Response.json(rpcError(one?.id ?? null, -32600, "direct takes one eth_sendRawTransaction."), { status: 400, headers });
      let last: unknown;
      for (const url of DIRECT_SENDS) {
        try { return Response.json(await post(url, body), { headers }); }
        catch (e) { last = e; if (!(e instanceof NotDelivered)) break; } // only a send that surely never arrived goes on
      }
      throw last;
    }
    return Response.json(await forward(body, fresh, UPSTREAM(), SENDS(), relayStatus), { headers });
  } catch {
    const id = body && typeof body === "object" && !Array.isArray(body) ? (body as { id?: unknown }).id ?? null : null;
    return Response.json(rpcError(id, -32603, "Elysium RPC request failed."), { status: 502, headers });
  }
}
