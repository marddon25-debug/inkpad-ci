import { NextResponse } from "next/server";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { decodeString } from "@/lib/starknet/encode";
import { snCall, StarknetRpcError } from "@/lib/server/starknet/rpc";
import { starknetTokens } from "@/lib/server/starknet/router";
import { externalTokens, HIDDEN_TOKENS } from "@/lib/server/starknet/external";
import { launchIndex } from "@/lib/server/starknet/launches";
import { checkErc20, makeCache, parseFelt, type CheckResult, type Trust } from "@/lib/starknet/tokenSearch";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/starknet/token-check?address=<felt, any form>
//   -> 200 { token: {address,symbol,name,decimals}, trust, logo }   it is an ERC-20 on Starknet mainnet
//   -> 400 { error, reason: "not-token" }    not a Starknet address / not a token contract (the chain's own answer)
//   -> 404 { error, reason: "not-deployed" } nothing deployed there yet (a launch seconds old): cached 15 s only
//   -> 503 { error, reason: "unreachable", trust } the chain couldn't be asked: never cached, never "not a token";
//          `trust` still says whether any list knows the token (it needs no chain read), so the page keeps its warning
// Read-only: 4-5 starknet_call reads per NEW address, answers cached 10 min (bounded); 60 checks/min per caller,
// of which 15 may be addresses not cached yet (random addresses can't turn one caller into ~500 RPC calls/min).
const answers = makeCache<CheckResult>(600_000, 2_000);
const fresh = makeCache<CheckResult>(15_000, 500);
const rpcCode = (e: unknown) => (e instanceof StarknetRpcError ? e.code : null);

async function trustOf(a: string): Promise<{ trust: Trust; logo: string }> {
  const [list, ext, own] = await Promise.all([
    starknetTokens(a).catch(() => []),
    externalTokens().catch(() => []),
    launchIndex().catch(() => []),
  ]);
  const hit = list.find((t) => parseFelt(t.address) === a);
  if (hit?.bridgeable) return { trust: "verified", logo: hit.logo ?? "" };
  if (own.some((l) => parseFelt(l.token) === a)) return { trust: "starkpad", logo: hit?.logo ?? "" };
  const x = ext.find((t) => parseFelt(t.token) === a);
  if (x) return { trust: "listed", logo: x.logo || hit?.logo || "" };
  return { trust: "unverified", logo: hit?.logo ?? "" };
}

export async function GET(req: Request) {
  if (!rateLimit(`sn:token-check:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const raw = new URL(req.url).searchParams.get("address") ?? "";
  if (raw.length > 200) return NextResponse.json({ error: "That is not a Starknet address." }, { status: 400 });
  const a = parseFelt(raw);
  if (!a) return NextResponse.json({ error: "That is not a Starknet address." }, { status: 400 });
  if (HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(a))) return NextResponse.json({ error: "This token is no longer listed on STARKPad." }, { status: 404 });
  try {
    let r = answers.get(a) ?? fresh.get(a);
    if (!r) {
      if (!rateLimit(`sn:token-check:new:${callerIp(req)}`, 15, 60_000)) return NextResponse.json({ error: "Too many new addresses checked in a minute. Wait a moment, then try again." }, { status: 429 });
      r = await checkErc20(a, (entry) => snCall(a, entry), rpcCode, decodeString);
      if (r.ok || r.reason === "not-token") answers.set(a, r);
      else if (r.reason === "not-deployed") fresh.set(a, r);
    }
    if (!r.ok) {
      const trust = r.reason === "unreachable" ? (await trustOf(a).catch(() => null))?.trust : undefined;
      return NextResponse.json({ error: r.error, reason: r.reason, ...(trust ? { trust } : {}) }, { status: r.reason === "unreachable" ? 503 : r.reason === "not-deployed" ? 404 : 400, headers: { "cache-control": "no-store" } });
    }
    const t = await trustOf(a);
    return NextResponse.json({ token: r.token, ...t }, { headers: { "cache-control": "public, max-age=60, s-maxage=300" } });
  } catch (e) {
    return apiFail("starknet token-check", e);
  }
}
