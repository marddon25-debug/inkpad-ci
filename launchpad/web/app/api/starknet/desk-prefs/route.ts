import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { kvLoad, kvSave } from "@/lib/server/kv";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { sessionFrom } from "@/lib/server/account/session";
import { DESK_PREFS_MAX_BYTES, handleDeskPrefs, resolveDeskWallet, type PrefsStore } from "@/lib/starknet/deskPrefs";

// STARKPad bundle desk prefs for the SIGNED-IN wallet (lib/starknet/deskPrefs.ts): layout, alert rules per token, alert
// settings, STRK alerts, recent tokens, wallet names, hidden columns. The wallet is the one an existing signed session
// names (the Starknet "STARKPad orders" capability x-sn-cond-auth, or the account sign-in x-account-session), never
// a field of the request, so a wallet only ever reads and writes its own blob.
//
// GET           -> {prefs: DeskPrefs | null}
// PUT {prefs}   -> {ok, prefs}   (cleaned by the desk's own parsers; 64 KB per wallet)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const store: PrefsStore = {
  get: (key) => kvLoad<unknown>(key, null),
  put: (key, value) => kvSave(key, value),
};

const who = (req: Request) =>
  resolveDeskWallet((n) => req.headers.get(n), {
    // the same check the Starknet orders API runs (is_valid_signature on the wallet's own account)
    sn: (maker) => import("@/lib/server/starknet/conditions").then((m) => m.snConditionAuthorized(req, maker)),
    ...(ACCOUNTS_ENABLED ? { evm: () => sessionFrom(req) } : {}),
  });

const reply = (r: { status: number; body: Record<string, unknown> }) => NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
const slow = () => NextResponse.json({ error: "Too many requests. Slow down." }, { status: 429 });

export async function GET(req: Request) {
  try {
    if (!rateLimit(`sn-desk-prefs:${callerIp(req)}`, 60)) return slow();
    const id = await who(req);
    if (id && !rateLimit(`sn-desk-prefs-w:${id}`, 60)) return slow();
    return reply(await handleDeskPrefs("GET", id, null, store));
  } catch (e) {
    return apiFail("starknet-desk-prefs:get", e);
  }
}

export async function PUT(req: Request) {
  try {
    if (!rateLimit(`sn-desk-prefs-put:${callerIp(req)}`, 40)) return slow();
    const id = await who(req);
    if (!id) return reply(await handleDeskPrefs("PUT", null, null, store));
    if (!rateLimit(`sn-desk-prefs-put-w:${id}`, 40)) return slow();
    const body = await readJsonCapped(req, DESK_PREFS_MAX_BYTES + 1024);
    return reply(await handleDeskPrefs("PUT", id, body, store));
  } catch (e) {
    return apiFail("starknet-desk-prefs:put", e);
  }
}
