import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { requireSession } from "@/lib/server/account/session";
import { setFollow } from "@/lib/server/account/store";

// POST {target, follow: boolean} - the signed-in wallet follows / unfollows `target`.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(req: Request) {
  if (!ACCOUNTS_ENABLED) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    if (!rateLimit(`follow:${callerIp(req)}`, 30)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const who = await requireSession(req);
    const b = await readJsonCapped(req, 2048);
    if (typeof b.target !== "string" || typeof b.follow !== "boolean") return NextResponse.json({ error: "Send {target, follow}." }, { status: 400 });
    return NextResponse.json(await setFollow(who, b.target, b.follow));
  } catch (e) {
    return apiFail("follow", e);
  }
}
