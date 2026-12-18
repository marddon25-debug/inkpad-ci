import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { APPLY_BODY_MAX } from "@/lib/starknet/tekApply";

// TEK applications (lib/starknet/tekApply.ts, lib/server/starknet/tekApply.ts).
// POST   { application }                 -> 201 { ok: true }   public: capped body, 3 per IP per hour, strict fields.
//                                           Stored in the owner's review queue only. Publishes nothing.
// GET    ?address=<owner>   (x-sn-cond-auth: the owner wallet's own signature)  -> { applications }   owner only
// DELETE ?address=<owner>&id=<id>  (same header)                                -> { removed }        owner only
// Never cached.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const noStore = { "cache-control": "no-store, private", vary: "x-sn-cond-auth" };

export async function POST(req: Request) {
  const ip = callerIp(req);
  // a burst guard first, then the hourly allowance, then one for the whole server (a spread-out flood)
  if (!rateLimit(`sn:tek:apply:m:${ip}`, 6, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: noStore });
  try {
    const body = (await readJsonCapped(req, APPLY_BODY_MAX)) as Record<string, unknown> | null;
    const { cleanApplication } = await import("@/lib/starknet/tekApply");
    // validated before the allowance is spent: a typo doesn't cost one of the three
    cleanApplication(body?.application);
    if (!rateLimit(`sn:tek:apply:h:${ip}`, 3, 3_600_000)) return NextResponse.json({ error: "You've sent a few applications already. Try again in an hour." }, { status: 429, headers: noStore });
    if (!rateLimit("sn:tek:apply:all", 40, 3_600_000)) return NextResponse.json({ error: "Many applications right now. Try again later." }, { status: 429, headers: noStore });
    const { submitApplication } = await import("@/lib/server/starknet/tekApply");
    await submitApplication(body?.application);
    return NextResponse.json({ ok: true }, { status: 201, headers: noStore });
  } catch (e) {
    return apiFail("starknet/tek/apply", e);
  }
}

async function owner(req: Request): Promise<NextResponse | null> {
  const address = new URL(req.url).searchParams.get("address") ?? "";
  const { isTekOwner } = await import("@/lib/server/starknet/tekApply");
  // not the owner's address: refused before any signature check
  if (!isTekOwner(address)) return NextResponse.json({ error: "owner only" }, { status: 403, headers: noStore });
  const { snConditionAuthorized } = await import("@/lib/server/starknet/conditions");
  if (!(await snConditionAuthorized(req, address))) return NextResponse.json({ error: "Sign with the platform Starknet account." }, { status: 401, headers: noStore });
  return null;
}

export async function GET(req: Request) {
  if (!rateLimit(`sn:tek:apply:r:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: noStore });
  try {
    const no = await owner(req);
    if (no) return no;
    const { listApplications } = await import("@/lib/server/starknet/tekApply");
    const applications = await listApplications();
    if (applications === null) return NextResponse.json({ error: "The store didn't answer. Try again." }, { status: 503, headers: noStore });
    return NextResponse.json({ applications }, { headers: noStore });
  } catch (e) {
    return apiFail("starknet/tek/apply", e);
  }
}

export async function DELETE(req: Request) {
  if (!rateLimit(`sn:tek:apply:r:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429, headers: noStore });
  try {
    const no = await owner(req);
    if (no) return no;
    const { dismissApplication } = await import("@/lib/server/starknet/tekApply");
    const removed = await dismissApplication(new URL(req.url).searchParams.get("id"));
    return NextResponse.json({ removed }, { headers: noStore });
  } catch (e) {
    return apiFail("starknet/tek/apply", e);
  }
}
