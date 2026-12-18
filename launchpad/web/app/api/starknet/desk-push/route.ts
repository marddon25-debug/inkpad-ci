import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { kvLoad, kvMutate, kvSave } from "@/lib/server/kv";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { sessionFrom } from "@/lib/server/account/session";
import { addSubscription, removeSubscription, validSubscription, vapidKeys } from "@/lib/server/push/push";
import { resolveDeskWallet } from "@/lib/starknet/deskPrefs";
import {
  DESK_PUSH_ALIVE_MS, DESK_PUSH_LIST, DESK_PUSH_MAX_WALLETS, deskPushAliveKey, deskPushRecordKey, deskPushRegistryKey, mergeDeskPushCtx, parseDeskPushRecord,
} from "@/lib/starknet/deskPush";
import { deskPushOn, deskPushStats, runDeskPushTick } from "@/lib/server/starknet/deskPush";

// The bundle desk's alerts by Web Push while the tab is closed (lib/starknet/deskPush.ts). OFF unless STARKPAD_DESK_PUSH=1.
// The wallet is the one an existing signed session names (the same check as /api/starknet/desk-prefs: the Starknet
// "STARKPad orders" capability or the account sign-in), never a field of the request. Its rules are the desk prefs it
// already saves there.
//
// GET                                   -> {enabled, publicKey, on (this wallet has a device turned on), devices}
// POST {action:"subscribe", subscription}   this device on (the wallet joins the pass)
// POST {action:"unsubscribe", endpoint}     this device off (no device left: the wallet leaves the pass)
// POST {action:"alive", token?, devs?, mine?}  a desk tab is open: the server stays quiet for this wallet (no double alert)
//                                              + the token's DEV and desk wallets (public addresses) for the rules
// POST {action:"bye"}                       the tab closed: the server takes over at once
// POST {action:"tick"} + x-internal-tick    the leader's pinger (lib/server/starknet/deskPushBoot.ts)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const who = (req: Request) =>
  resolveDeskWallet((n) => req.headers.get(n), {
    sn: (maker) => import("@/lib/server/starknet/conditions").then((m) => m.snConditionAuthorized(req, maker)),
    ...(ACCOUNTS_ENABLED ? { evm: () => sessionFrom(req) } : {}),
  });
const j = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
const slow = () => j({ error: "Too many requests. Slow down." }, 429);
const registry = () => kvLoad<unknown>(deskPushRegistryKey, []).then((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));
const sameSecret = (a: string | null, b: string | undefined) => {
  if (!a || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export async function GET(req: Request) {
  try {
    if (!deskPushOn()) return j({ enabled: false });
    if (!rateLimit(`sn-desk-push:${callerIp(req)}`, 30)) return slow();
    const id = await who(req);
    const subs = id ? await kvLoad<unknown[]>(`push:subs:${DESK_PUSH_LIST}:${id}`, []) : [];
    return j({ enabled: true, publicKey: (await vapidKeys()).publicKey, on: !!id && (await registry()).includes(id), devices: Array.isArray(subs) ? subs.length : 0 });
  } catch (e) {
    return apiFail("starknet-desk-push:get", e);
  }
}

export async function POST(req: Request) {
  try {
    if (!deskPushOn()) return j({ error: "not found" }, 404);
    const b = await readJsonCapped(req, 32 * 1024);
    if (b?.action === "tick" || b?.action === "stats") {
      if (!sameSecret(req.headers.get("x-internal-tick"), process.env.STARKPAD_DESK_PUSH_TICK_SECRET)) return j({ error: "not found" }, 404);
      return j({ ok: true, ...(b.action === "tick" ? await runDeskPushTick(new URL(req.url).origin) : deskPushStats()) });
    }
    if (!rateLimit(`sn-desk-push-post:${callerIp(req)}`, 20)) return slow();
    const id = await who(req);
    if (!id) return j({ error: "Sign in with your wallet first (the desk saves your alerts to it)." }, 401);
    if (!rateLimit(`sn-desk-push-w:${id}`, 20)) return slow();

    if (b.action === "subscribe") {
      if (!validSubscription(b.subscription)) return j({ error: "Bad push subscription." }, 400);
      const ok = await kvMutate<unknown, boolean>(deskPushRegistryKey, () => [], (cur) => {
        const l = Array.isArray(cur) ? cur.filter((x): x is string => typeof x === "string") : [];
        if (l.includes(id)) return { result: true };
        if (l.length >= DESK_PUSH_MAX_WALLETS) return { result: false };
        return { next: [...l, id], result: true };
      });
      if (!ok) return j({ error: "Tab-closed alerts are full right now." }, 409);
      const devices = await addSubscription(id, b.subscription, DESK_PUSH_LIST);
      return j({ ok: true, on: true, devices });
    }
    if (b.action === "unsubscribe") {
      if (typeof b.endpoint !== "string") return j({ error: "Send the endpoint." }, 400);
      const left = await removeSubscription(id, b.endpoint, DESK_PUSH_LIST);
      if (left <= 0) {
        await kvMutate<unknown, void>(deskPushRegistryKey, () => [], (cur) => {
          const l = Array.isArray(cur) ? cur.filter((x): x is string => typeof x === "string") : [];
          return l.includes(id) ? { next: l.filter((x) => x !== id), result: undefined } : { result: undefined };
        });
      }
      return j({ ok: true, on: left > 0, devices: Math.max(0, left) });
    }
    if (b.action === "alive" || b.action === "bye") {
      // nothing is written for a wallet that never turned it on
      if (!(await registry()).includes(id)) return j({ ok: true, on: false });
      if (b.action === "bye") { await kvSave(deskPushAliveKey(id), 0, 60); return j({ ok: true, on: true }); }
      const now = Date.now();
      await kvSave(deskPushAliveKey(id), now + DESK_PUSH_ALIVE_MS, Math.ceil(DESK_PUSH_ALIVE_MS / 1000) + 30);
      if (typeof b.token === "string") {
        const rec = parseDeskPushRecord(await kvLoad<unknown>(deskPushRecordKey(id), null));
        const m = mergeDeskPushCtx(rec, b.token, b.devs, b.mine, now);
        if (m.changed) await kvSave(deskPushRecordKey(id), m.rec);
      }
      return j({ ok: true, on: true });
    }
    return j({ error: "action: subscribe, unsubscribe, alive or bye." }, 400);
  } catch (e) {
    return apiFail("starknet-desk-push", e);
  }
}
