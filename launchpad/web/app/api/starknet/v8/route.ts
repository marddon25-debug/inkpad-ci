import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { V8Error, configView, launchView, planActionV8, planLaunchV8 } from "@/lib/server/starknet/launcherV8";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const json = (v: unknown, status = 200) => NextResponse.json(v, { status, headers: { "cache-control": "no-store" } });
const fail = (label: string, e: unknown) => (e instanceof V8Error ? json({ error: e.message }, e.status) : apiFail(label, e));

// STARKPad launcher v8 (components/starknet/v8). Dark (404) unless NEXT_PUBLIC_STARKPAD_V8=1 and lib/starknet/v8.json is set.
// GET  ?what=config                     -> the on-chain platform limits, form defaults, STRK price, platform fee
// GET  ?token=0x..[&account=0x..]       -> { launch: view | null, actions }
// POST { kind: "launch", creator, draft } -> { problems } or { inputs, calls, sim, ... } (built + dry-run, not sent)
// POST { kind: "action", token, account, action, arg } -> { calls, sim } (one multicall, dry-run, not sent)
export async function GET(req: Request) {
  if (!V8) return json({ error: "not found" }, 404);
  if (!rateLimit(`sn:v8:${callerIp(req)}`, 60, 60_000)) return json({ error: "slow down" }, 429);
  const u = new URL(req.url);
  try {
    if (u.searchParams.get("what") === "config") return json(await configView());
    const token = u.searchParams.get("token") ?? "";
    const account = u.searchParams.get("account") ?? "";
    if (!ADDR.test(token) || (account && !ADDR.test(account))) return json({ error: "bad address" }, 400);
    return json(await launchView(token, account));
  } catch (e) {
    return fail("starknet v8", e);
  }
}

export async function POST(req: Request) {
  if (!V8) return json({ error: "not found" }, 404);
  if (!rateLimit(`sn:v8:plan:${callerIp(req)}`, 20, 60_000)) return json({ error: "slow down" }, 429);
  try {
    const b = await readJsonCapped(req, 32_768);
    if (!b || typeof b !== "object") return json({ error: "bad body" }, 400);
    const o = b as { kind?: unknown };
    if (o.kind === "launch") return json(await planLaunchV8(b as Parameters<typeof planLaunchV8>[0]));
    if (o.kind === "action") return json(await planActionV8(b as Parameters<typeof planActionV8>[0]));
    return json({ error: "unknown kind" }, 400);
  } catch (e) {
    return fail("starknet v8 plan", e);
  }
}
