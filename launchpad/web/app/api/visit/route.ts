import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { recordVisit } from "@/lib/server/visits";

// POST { p: path, r?: referring address } one page view, or { w: address } a connected wallet, from this site's own
// pages (components/VisitBeacon.tsx). Counted without storing an IP, a browser name or an address (lib/visits.ts).
// Always an empty 204: the page never waits for it and nothing about the visitor comes back.
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    if (rateLimit(`visit:${callerIp(req)}`, 120, 60_000)) {
      const b = await readJsonCapped(req, 2_600);
      if (b && typeof b === "object") recordVisit(req, b);
    }
  } catch { /* a view that isn't counted is never the visitor's problem */ }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
