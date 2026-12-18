import "server-only";
// PRE-SIGNED TRIGGER ORDERS: the server side (lib/starknet/presigned.ts has the rules). Off unless
// NEXT_PUBLIC_STARKNET_ORDERS_PRESIGNED=1.
//
//   STORE    the signed messages live in their OWN key per wallet (never on the order, so no list, stream, mirror
//            or log line can carry one); the order only gets the public terms (amount, floor, fee cap, deadline).
//   SUBMIT   once per fire, from the watcher's alert (the machine whose compare-and-set fired it): claim the order
//            (the same one-sender claim the page uses), hand the stored message to the fee service ONCE, record the
//            hash. The user's account pays the fee inside that transaction: there is no wallet or key of ours.
//            Refused or unanswered = the claim is released with the reason and the order waits for a tap.
//   SETTLE   no loop of its own: the existing condition tick looks at ONE unsettled hash at a time (each at most
//            every 5 s, 60 s after 10 minutes): landed = the order closes with it, reverted = free again.
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { snKey, snWatchEntry, SN_WATCH_KEYS } from "@/lib/starknet/conditions";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import type { SnOrder } from "@/lib/starknet/orderOps";
import { PAYMASTER_FORWARDER, PAYMASTER_URL, classifyPaymasterError } from "@/lib/starknet/paymaster";
import { SN_PRESIGN_DELAY_NOTE, snCheckMessage, snParsePresign, snPickVariant, snPresignable, snRedact, snRetryDelayMs, type SnPresign, type SnPresignPublic } from "@/lib/starknet/presigned";

type Store = Record<string, SnPresign[]>;
const sigKey = (maker: string) => `sn:cond2:sig:${snKey(maker)}`;
const SERVER = "server";
const MAX_VARIANTS = 8;

/** Keep the signed messages for one open order (replacing any it had). Returns the public terms for the order. */
export async function storeSnPresign(maker: string, order: SnOrder, raw: unknown, liveIds: ReadonlySet<string>): Promise<SnPresignPublic[]> {
  const can = snPresignable(order);
  if (!can.ok) throw Object.assign(new Error(can.why), { status: 400 });
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_VARIANTS) throw Object.assign(new Error("Send 1 to 8 signed messages."), { status: 400 });
  const now = Math.floor(Date.now() / 1000);
  const list: SnPresign[] = [];
  for (const x of raw) {
    const p = snParsePresign(x, now, order.expiresAt);
    if (!p || !snCheckMessage(p, PAYMASTER_FORWARDER)) throw Object.assign(new Error("That signed order isn't one STARKPad can send. Nothing was stored."), { status: 400 });
    list.push(p);
  }
  await kvMutate<Store, void>(sigKey(maker), () => ({}), (cur) => {
    for (const id of Object.keys(cur)) if (!liveIds.has(id)) delete cur[id]; // closed orders' messages go with them
    cur[order.id] = list;
    return { next: cur, result: undefined };
  });
  return snRedact({ presign: list }).presigned ?? [];
}

/** Remove stored messages (cancel, fill, fail, edit). Throws when the store can't be written: a cancel must not
 *  report success while the message is still held. */
export async function dropSnPresign(maker: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await kvMutate<Store, void>(sigKey(maker), () => ({}), (cur) => {
    let hit = false;
    for (const id of ids) if (id in cur) { delete cur[id]; hit = true; }
    return hit ? { next: cur, result: undefined } : { result: undefined };
  });
}

export interface SubmitDeps {
  send: (maker: string, id: string, action: "claim" | "sent" | "release", a: { by: string; hash?: string; note?: string }) => Promise<{ ok: boolean }>;
  /** Hands one signed message to the fee service. Resolves with the transaction hash. */
  execute: (maker: string, p: SnPresign) => Promise<string>;
  loadSigs: (maker: string) => Promise<Store>;
  loadBook: (maker: string) => Promise<SnOrder[]>;
  now: () => number;
}

async function executeViaPaymaster(maker: string, p: SnPresign): Promise<string> {
  const s = await import("starknet");
  const pm = new s.PaymasterRpc({ nodeUrl: PAYMASTER_URL });
  const r = await pm.executeTransaction({ type: "invoke", invoke: { userAddress: maker, typedData: p.typedData as never, signature: p.signature } }, p.parameters as never);
  return r.transaction_hash;
}
const realDeps = async (): Promise<SubmitDeps> => {
  const c = await import("./conditions");
  return {
    send: (maker, id, action, a) => c.sendSnCondition(maker, id, action, a),
    execute: executeViaPaymaster,
    loadSigs: (maker) => kvLoad<Store>(sigKey(maker), {}),
    loadBook: (maker) => kvLoad<SnOrder[]>(SN_WATCH_KEYS.walletKey(snWatchEntry(snKey(maker))), []),
    now: Date.now,
  };
};

export type SubmitOutcome = "none" | "no-variant" | "held" | "sent" | "released";
/** One fired order: at most ONE submit. Never throws, never logs the message. */
export async function submitSnPresigned(o: ConditionOrder, depsIn?: SubmitDeps): Promise<SubmitOutcome> {
  try {
    const d = depsIn ?? (await realDeps());
    const maker = snKey(o.maker);
    const sigs = (await d.loadSigs(maker))[o.id];
    if (!sigs?.length) return "none";
    const order = o as SnOrder;
    let tpsFilled = 0;
    if (order.role === "sl" && order.groupId) tpsFilled = (await d.loadBook(maker)).filter((x) => x.groupId === order.groupId && x.role === "tp" && x.status === "done").length;
    const p = snPickVariant(sigs, tpsFilled, Math.floor(d.now() / 1000));
    if (!p || !snCheckMessage(p, PAYMASTER_FORWARDER)) return "no-variant";
    if (!(await d.send(maker, o.id, "claim", { by: SERVER })).ok) return "held";
    let hash = "";
    try { hash = await d.execute(maker, p); } catch (e) {
      const f = classifyPaymasterError(e, 0);
      const note = f.kind === "price" ? "Network fees rose past the signed limit. Tap to send it now."
        // no answer / service down: released with the delay note, and tried again from the tick (retrySnPresigned). The
        // SAME signed message is re-sent: its nonce is single-use, so if the first try did land the retry is refused.
        : f.kind === "uncertain" || f.kind === "service" ? SN_PRESIGN_DELAY_NOTE
        : "It would have failed on chain (price below the signed floor, or the balance changed). Tap to send it now, or sign again.";
      await d.send(maker, o.id, "release", { by: SERVER, note }).catch(() => ({ ok: false }));
      console.warn(`[sn-presigned] not sent: ${f.kind}`);
      return "released";
    }
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(hash)) { await d.send(maker, o.id, "release", { by: SERVER, note: "The fee service could not send it. Tap to send it now." }).catch(() => ({ ok: false })); return "released"; }
    await d.send(maker, o.id, "sent", { by: SERVER, hash });
    return "sent";
  } catch { console.warn("[sn-presigned] submit failed"); return "none"; }
}

// ── retries after "no answer", driven by the existing tick ───────────────────────────────────────────────
const tries = new Map<string, { n: number; next: number }>();
let retrying = false;
/** Fired, signed-ahead orders whose last send got no answer (memory only: read off the watcher's mirror, so a
 *  restart picks them up again). */
export const pendingRetries = (wallets: Iterable<{ orders: readonly SnOrder[] }>, now: number): SnOrder[] => {
  const out: SnOrder[] = [];
  for (const w of wallets) for (const o of w.orders) if (o.status === "triggered" && !o.sending && o.sendNote === SN_PRESIGN_DELAY_NOTE && o.presigned?.length && now < o.expiresAt) out.push(o);
  return out;
};
/** The one order this tick may try again (pure: the tests drive it): 2 s, 5 s, 15 s, then every 30 s. */
export function nextRetry(pending: readonly SnOrder[], now: number): SnOrder | null {
  for (const k of tries.keys()) if (!pending.some((o) => o.id === k)) tries.delete(k);
  for (const o of pending) {
    const t = tries.get(o.id);
    if (!t) { tries.set(o.id, { n: 1, next: now + snRetryDelayMs(1) }); continue; }
    if (now < t.next) continue;
    t.n++; t.next = now + snRetryDelayMs(t.n);
    return o;
  }
  return null;
}
/** At most one retry in flight on this machine; the claim inside submitSnPresigned keeps other machines out. */
export async function retrySnPresigned(pending: readonly SnOrder[]): Promise<void> {
  if (retrying) return;
  const o = nextRetry(pending, Date.now());
  if (!o) return;
  retrying = true;
  try { await submitSnPresigned(o); } finally { retrying = false; }
}

// ── settlement, driven by the existing tick ───────────────────────────────────────────────────────────────
const checked = new Map<string, { first: number; next: number }>();
let settling = false;
export interface Pending { maker: string; id: string; tx: string }
/** Which mirrored orders wait on a server-sent hash (memory only). */
export const pendingServerSends = (wallets: Iterable<{ orders: readonly SnOrder[] }>): Pending[] => {
  const out: Pending[] = [];
  for (const w of wallets) for (const o of w.orders) if (o.sending?.by === SERVER && o.sending.tx && (o.status === "armed" || o.status === "triggered")) out.push({ maker: o.maker, id: o.id, tx: o.sending.tx });
  return out;
};
/** The one hash this tick may look at (pure: the tests drive it). */
export function nextToSettle(pending: readonly Pending[], now: number): Pending | null {
  for (const k of checked.keys()) if (!pending.some((p) => p.tx === k)) checked.delete(k);
  for (const p of pending) {
    const c = checked.get(p.tx) ?? { first: now, next: now + 3_000 };
    if (!checked.has(p.tx)) { checked.set(p.tx, c); continue; }
    if (now < c.next) continue;
    c.next = now + (now - c.first > 600_000 ? 60_000 : 5_000);
    return p;
  }
  return null;
}
export async function settleSnPresigned(pending: readonly Pending[]): Promise<void> {
  if (settling) return;
  const p = nextToSettle(pending, Date.now());
  if (!p) return;
  settling = true;
  try {
    const { snRpc } = await import("./rpc");
    const rc = await snRpc<{ execution_status?: string; revert_reason?: string }>("starknet_getTransactionReceipt", { transaction_hash: p.tx }).catch(() => null);
    if (!rc?.execution_status) return; // not on chain yet: looked at again later
    const c = await import("./conditions");
    if (rc.execution_status === "SUCCEEDED") await c.updateSnCondition(p.maker, p.id, "consume", { hash: p.tx });
    else await c.sendSnCondition(p.maker, p.id, "release", { by: SERVER, hash: p.tx, note: "It reverted on chain: nothing was sold. Tap to send it now, or sign again." });
  } catch { /* next tick */ } finally { settling = false; }
}
