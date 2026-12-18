import "server-only";
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { encryptPayload, generateVapidKeys, pushEndpointOk, vapidAuthorization, type PushSubscriptionJson, type VapidKeys } from "@/lib/push/webpushCore";

// Browser push for order alerts. Subscriptions are stored per wallet (session-authenticated), at most
// a few per wallet; a push carries only alert text + a UniPad URL, encrypted to the browser's keys.
// VAPID keys: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY from the environment when set (preferred: a Fly
// secret); otherwise generated ONCE and kept in KV so every machine signs with the same pair.

const SUBS_MAX = 5;
// `list`: "v1" = the order alerts' devices; "desk" = the bundle desk's tab-closed alerts (lib/starknet/deskPush.ts),
// only the devices that turned that switch on.
const subsKey = (a: string, list = "v1") => `push:subs:${list}:${a.toLowerCase()}`;
const SUBJECT = process.env.VAPID_SUBJECT?.trim() || "https://unipad.club";

let keys: VapidKeys | null = null;
export async function vapidKeys(): Promise<VapidKeys> {
  if (keys) return keys;
  const pub = process.env.VAPID_PUBLIC_KEY?.trim();
  const priv = process.env.VAPID_PRIVATE_KEY?.trim();
  if (pub && priv) return (keys = { publicKey: pub, privateKey: priv });
  keys = await kvMutate<VapidKeys | null, VapidKeys>("push:vapid:v1", () => null, (cur) => {
    if (cur?.publicKey && cur.privateKey) return { result: cur };
    const k = generateVapidKeys();
    return { next: k, result: k };
  });
  return keys;
}

export function validSubscription(s: unknown): s is PushSubscriptionJson {
  const x = s as PushSubscriptionJson;
  return !!x && pushEndpointOk(x.endpoint) && typeof x.keys?.p256dh === "string" && typeof x.keys?.auth === "string" && x.keys.p256dh.length <= 120 && x.keys.auth.length <= 60;
}

export async function addSubscription(address: string, sub: PushSubscriptionJson, list = "v1"): Promise<number> {
  const clean: PushSubscriptionJson = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  return kvMutate<PushSubscriptionJson[], number>(subsKey(address, list), () => [], (cur) => {
    const next = [...cur.filter((x) => x.endpoint !== clean.endpoint), clean].slice(-SUBS_MAX);
    return { next, result: next.length };
  });
}

export async function removeSubscription(address: string, endpoint: string, list = "v1"): Promise<number> {
  return kvMutate<PushSubscriptionJson[], number>(subsKey(address, list), () => [], (cur) =>
    cur.some((x) => x.endpoint === endpoint) ? { next: cur.filter((x) => x.endpoint !== endpoint), result: cur.length - 1 } : { result: cur.length },
  );
}

export interface PushMessage {
  title: string;
  body: string;
  url: string; // site-relative, e.g. /launchpad/token/0x…?execute=<id>
  tag?: string;
}

/** Push to every browser this wallet subscribed. Best effort: never throws; drops dead endpoints. */
export async function sendPush(address: string, msg: PushMessage, list = "v1"): Promise<number> {
  try {
    const subs = await kvLoad<PushSubscriptionJson[]>(subsKey(address, list), []);
    if (!subs.length) return 0;
    const k = await vapidKeys();
    const payload = JSON.stringify({ title: msg.title.slice(0, 80), body: msg.body.slice(0, 200), url: msg.url.startsWith("/") ? msg.url : "/", tag: msg.tag });
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          const r = await fetch(s.endpoint, {
            method: "POST",
            headers: { authorization: vapidAuthorization(s.endpoint, SUBJECT, k), "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high" },
            body: new Uint8Array(encryptPayload(s, payload)),
            signal: AbortSignal.timeout(8_000),
            cache: "no-store",
          });
          if (r.status === 404 || r.status === 410) await removeSubscription(address, s.endpoint, list);
          else if (r.ok) sent++;
        } catch {
          /* one dead endpoint never stops the others */
        }
      }),
    );
    return sent;
  } catch {
    return 0;
  }
}
