// POST /api/multichain/quote {chainId, token, taker, side, maxIn}: a signed home-price quote for a multi-chain token's oracle pool
// (contracts/src/crosschain/UniOraclePool.sol), from UniPad's oracle keeper (contracts/script/oracle-keeper.mjs, its
// own Fly app; ORACLE_KEEPER_URL, private network). The keeper holds the signer key; this route only forwards (with
// the shared ORACLE_API_TOKEN) and rate-limits per IP. Off (503) until both are set.
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const runtime = "nodejs";
const QUOTE_ERRORS: Record<string, string> = {
  slow_down: "Too many price requests from this wallet; try again in a moment.",
  halted: "Trading on this chain is paused for a safety check. Trade on the home chain meanwhile.",
  paused: "Trading on this chain is paused. Trade on the home chain meanwhile.",
  busy: "No price right now; try again in a moment.",
  no_pool: "This token doesn't trade on this chain.",
  bad_request: "That amount can't be quoted.",
};
export const dynamic = "force-dynamic";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  const base = (process.env.ORACLE_KEEPER_URL ?? "").trim().replace(/\/$/, "");
  const token = (process.env.ORACLE_API_TOKEN ?? "").trim();
  if (!/^https?:\/\//.test(base) || !token) return json({ error: "oracle quotes are off" }, 503);
  if (!rateLimit(`oracle-quote:${callerIp(req)}`, 120)) return json({ error: "slow down" }, 429);
  const b = (await readJsonCapped(req, 4_096).catch(() => null)) as { chainId?: unknown; token?: unknown; taker?: unknown; side?: unknown; maxIn?: unknown; preview?: unknown } | null;
  const chainId = Number(b?.chainId);
  const tokenAddr = String(b?.token ?? "");
  const taker = String(b?.taker ?? "");
  const side = b?.side === "buy" || b?.side === "sell" ? b.side : null;
  const maxIn = String(b?.maxIn ?? "");
  const preview = b?.preview === true;
  if (!Number.isInteger(chainId) || !/^0x[0-9a-fA-F]{40}$/.test(tokenAddr) || !/^0x[0-9a-fA-F]{40}$/.test(taker) || !side || !/^[1-9][0-9]{0,76}$/.test(maxIn) || BigInt(maxIn) >= 2n ** 256n) return json({ error: "bad request" }, 400);
  const r = await fetch(`${base}/quote`, {
    method: "POST", headers: { "content-type": "application/json", "x-oracle-token": token, "x-caller-ip": callerIp(req) },
    body: JSON.stringify({ chainId, token: tokenAddr, taker, side, maxIn, preview }), signal: AbortSignal.timeout(4_000),
  }).catch(() => null);
  if (!r) return json({ error: QUOTE_ERRORS.busy }, 503);
  const j = (await r.json().catch(() => null)) as { error?: string } | null;
  if (r.ok && j && !j.error) return json(j);
  // only fixed texts reach the page (the keeper's own errors could carry RPC details)
  const code = String(j?.error ?? "busy");
  return json({ error: QUOTE_ERRORS[code] ?? QUOTE_ERRORS.busy, code: code in QUOTE_ERRORS ? code : "busy" }, code === "slow_down" ? 429 : code === "bad_request" || code === "no_pool" ? 400 : 503);
}
