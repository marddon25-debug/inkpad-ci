import { cachedGET } from "@/lib/server/routeCache";
import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { applyDapp, dappStatusFor, decideDapp, listDapps, recheckDapp, sweepDapps } from "@/lib/server/dappRegistry";
import { PLATFORM_OWNER } from "@/lib/server/verify";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { isSignatureShaped } from "@/lib/server/verify";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * GET ?chain= - the registry listing.
 * GET ?chain=&address= - just the badge status for one contract, for a dApp to embed.
 *
 * Reading the board also kicks off a bounded integrity sweep in the background. That is
 * what makes "re-check on view" work on a platform with no long-lived process; a cron can
 * POST {action:"sweep"} for the scheduled half. The response is never held up by it.
 */
async function getUncached(req: Request) {
  const q = new URL(req.url).searchParams;
  const chain = q.get("chain") ?? "";
  const address = q.get("address") ?? "";
  try {
    if (!rateLimit(`dapp-get:${callerIp(req)}`, 60)) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    void sweepDapps().catch(() => {});
    if (address) return NextResponse.json({ chain, address, status: await dappStatusFor(chain, address) }, { headers: cdnHeaders(20, 200) });
    const dapps = await listDapps(chain || undefined);
    return NextResponse.json({ dapps, owner: PLATFORM_OWNER }, { headers: cdnHeaders(20, 200) });
  } catch (e: any) {
    return apiFail("dapp list", e);
  }
}

// POST { action: "apply" | "decide" | "recheck" | "sweep", ... }
export async function POST(req: Request) {
  try {
    const body = await readJsonCapped(req, 4096);
    const action = String(body?.action ?? "");
    const ip = callerIp(req);

    if (action === "apply") {
      // An application fingerprints the contract (eth_getCode + 4 slot reads + Sourcify),
      // so it is the expensive verb here.
      if (!rateLimit(`dapp-apply:${ip}`, 5)) {
        return NextResponse.json({ error: "Too many applications - try again in a minute." }, { status: 429 });
      }
      if (!isSignatureShaped(body?.signature)) return NextResponse.json({ error: "a signature is required" }, { status: 400 });
      const dapp = await applyDapp(
        {
          chain: String(body?.chain ?? ""),
          address: String(body?.address ?? ""),
          applicant: String(body?.applicant ?? ""),
          name: String(body?.name ?? ""),
          url: body?.url,
          description: body?.description,
        },
        body.signature,
      );
      return NextResponse.json({ dapp });
    }

    if (action === "decide") {
      if (!rateLimit(`dapp-decide:${ip}`, 20)) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
      if (!isSignatureShaped(body?.signature)) return NextResponse.json({ error: "a signature is required" }, { status: 400 });
      const decision = body?.decision === "reject" ? "reject" : "approve";
      const expect = typeof body?.codeHash === "string" ? body.codeHash.slice(0, 66) : undefined;
      const dapp = await decideDapp(String(body?.id ?? ""), decision, body.signature, expect, body?.issued);
      return NextResponse.json({ dapp });
    }

    if (action === "recheck") {
      // Unauthenticated on purpose: a re-check can only ever compare the chain against a
      // pinned hash. It cannot approve anything, and anyone should be able to ask "is this
      // badge still true".
      if (!rateLimit(`dapp-recheck:${ip}`, 15)) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
      const dapp = await recheckDapp(String(body?.id ?? ""));
      if (!dapp) return NextResponse.json({ error: "not found" }, { status: 404 });
      return NextResponse.json({ dapp });
    }

    if (action === "sweep") {
      if (!rateLimit(`dapp-sweep:${ip}`, 6)) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
      const checked = await sweepDapps(true);
      return NextResponse.json({ checked });
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("dapp", e);
  }
}

// Public answer, cached briefly (lib/server/routeCache.ts): identical requests share one read.
export async function GET(req: Request) {
  return cachedGET(req, 15000, 300000, (r) => getUncached(r));
}
