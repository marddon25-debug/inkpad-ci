import { NextResponse } from "next/server";
import { bridgeQuote, bridgeRoutes, bridgeStatus, createBridge } from "@/lib/server/starknet/bridge";
import { createOut, outNetworks, planOutOrAlts } from "@/lib/server/starknet/bridgeOut";
import { cleanAlts } from "@/lib/starknet/bridgeAlts";
import { searchOutCoins } from "@/lib/server/starknet/bridgeCoins";
import { cctpOutStatus } from "@/lib/server/starknet/cctpOut";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// Calls that can reach Layerswap (its keyless budget is shared by every caller of this server) have their own,
// tighter per-IP limits on top of the overall ones: one client can't spend the budget the others need. Cached
// answers (the network list, a joined quote) still count, which is fine at these rates.
const TOO_MANY = "too many bridge requests from this connection - wait a minute and try again";
const tooMany = () => NextResponse.json({ error: TOO_MANY, code: "RATE_LIMITED" }, { status: 429 });
/** What an error carries to the screen besides its sentence: the code, a stable that arrives instead, and the nearby
 *  options that quoted just now (`alternatives`, checked again here). */
const extra = (e: unknown) => {
  const x = e as { code?: unknown; suggest?: unknown; alternatives?: unknown };
  const alternatives = cleanAlts(x?.alternatives);
  return {
    ...(alternatives.length ? { alternatives } : {}),
    ...(typeof x?.code === "string" && /^[A-Z_]{3,40}$/.test(x.code) ? { code: x.code } : {}),
    ...(typeof x?.suggest === "string" && /^[A-Za-z0-9.$_₮-]{1,20}$/.test(x.suggest) ? { suggest: x.suggest } : {}),
  };
};

// GET                -> routes into / out of Starknet (networks + tokens)
// GET ?status=<id>   -> a bridge's progress
// GET ?out=1         -> networks Starknet sends to, with the tokens that arrive (logos)
// GET ?outTokens=<NET>&q=<ticker or address> -> search the coins that can arrive on one network
// POST { outPlan }   -> out-of-Starknet routes for ANY Starknet token;  POST { out } -> its ONE checked transaction
// POST { quote: true, ...request } -> quote;  POST request -> creates it and returns the CHECKED deposit to sign
export async function GET(req: Request) {
  if (!rateLimit(`sn:bridge:r:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const u = new URL(req.url).searchParams;
    if (u.get("out")) return NextResponse.json({ networks: await outNetworks() });
    const outNet = u.get("outTokens");
    if (outNet) {
      const n = (await outNetworks()).find((x) => x.name === outNet);
      return NextResponse.json({ tokens: n ? await searchOutCoins(n.name, n.type, n.chainId, String(u.get("q") ?? "")) : [] });
    }
    const id = u.get("status");
    if (id && !rateLimit(`sn:bridge:s:${callerIp(req)}`, 60, 60_000)) return tooMany();
    return NextResponse.json(id ? (id.startsWith("cctp:") ? await cctpOutStatus(id.slice(5)) : await bridgeStatus(id)) : await bridgeRoutes(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("starknet bridge", e, extra(e));
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`sn:bridge:w:${callerIp(req)}`, 40, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const body = (await readJsonCapped(req, 2_048)) ?? {};
    // creating a transfer (out, or a deposit into Starknet): 10 a minute; a quote or a plan: 20 a minute
    const creates = !!body.out || (!body.outPlan && !body.quote);
    if (!rateLimit(`sn:bridge:${creates ? "c" : "q"}:${callerIp(req)}`, creates ? 10 : 20, 60_000)) return tooMany();
    if (body.outPlan) return NextResponse.json(await planOutOrAlts(body.outPlan));
    if (body.out) return NextResponse.json(await createOut(body.out));
    return NextResponse.json(body.quote ? await bridgeQuote(body) : await createBridge(body));
  } catch (e) {
    return apiFail("starknet bridge", e, extra(e));
  }
}
