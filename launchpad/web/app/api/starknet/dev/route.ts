import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { devView, planDevAction } from "@/lib/server/starknet/devPanel";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const json = (v: unknown, status = 200) => NextResponse.json(v, { status, headers: { "cache-control": "no-store" } });

// The developer panel of a STARKPad token (components/starknet/DevPanel.tsx).
// GET  ?token=0x..[&account=0x..][&fresh=1] -> { dev: { state, label, actions, facts } | null } (null: not a STARKPad launch)
// POST { token, account, action: "handOn" | "taxTo", to } -> { calls, to, sim: { ok, revertReason, feeFri } }: the one
//      call, built from a fresh chain read and dry-run from the account. Nothing is signed or sent here; no key is taken.
export async function GET(req: Request) {
  if (!rateLimit(`sn:dev:${callerIp(req)}`, 60, 60_000)) return json({ error: "slow down" }, 429);
  const u = new URL(req.url);
  const token = u.searchParams.get("token") ?? "";
  const account = u.searchParams.get("account") ?? "";
  if (!ADDR.test(token) || (account && !ADDR.test(account))) return json({ error: "bad address" }, 400);
  try {
    return json({ dev: await devView(token, account, { fresh: u.searchParams.get("fresh") === "1" }) });
  } catch (e) {
    return apiFail("starknet dev", e);
  }
}

export async function POST(req: Request) {
  // a dry run costs the RPC two or three calls: its own, lower budget
  if (!rateLimit(`sn:dev:plan:${callerIp(req)}`, 20, 60_000)) return json({ error: "slow down" }, 429);
  try {
    const b = await readJsonCapped(req, 2_048);
    if (!b || typeof b !== "object") return json({ error: "bad body" }, 400);
    return json(await planDevAction(b));
  } catch (e) {
    return apiFail("starknet dev plan", e);
  }
}
