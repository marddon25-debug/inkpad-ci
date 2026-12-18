import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { add, list, get, follow, markLaunched, cancel } from "@/lib/server/prelaunch";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// GET ?id=… → one prelaunch; GET ?chain=… → the upcoming board for a chain.
async function getUncached(req: Request) {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (id) {
    const p = await get(id);
    if (!p) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json({ prelaunch: p });
  }
  const chain = url.searchParams.get("chain") ?? "";
  return NextResponse.json({ prelaunches: await list(chain) });
}

// POST { action: "add" | "follow" | "launch" | "cancel", ... }
export async function POST(req: Request) {
  try {
    const ip = callerIp(req);
    const b = await readJsonCapped(req, 65536); // pitch + logo data-URI can be a few KB
    const action = String(b?.action ?? "");

    if (action === "add") {
      if (!rateLimit(`pl:add:${ip}`, 6, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      const p = await add(b, b.signature);
      return NextResponse.json({ prelaunch: p });
    }
    if (action === "follow") {
      if (!rateLimit(`pl:follow:${ip}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json({ followers: await follow(String(b.id), ip) });
    }
    if (action === "launch") {
      const p = await markLaunched(String(b.id), String(b.tokenAddress), b.signature);
      return NextResponse.json({ prelaunch: p });
    }
    if (action === "cancel") {
      await cancel(String(b.id), b.signature);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    if (e?.status) return NextResponse.json({ error: e.message }, { status: e.status });
    return apiFail("prelaunch", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 15000, 300000, (r) => getUncached(r));
}
