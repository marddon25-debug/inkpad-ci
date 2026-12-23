// Creator-fee claims from an Elysium pool hook's ledger, for many locally held wallets (the bundle's). viem only, no "@/"
// imports: components/elysium/BundleCreatorFees.tsx runs it in the browser against ElysPad's /rpc (the fast relay), and
// the fork proof runs the very same functions from node against an anvil fork.
//
// The ledger (Boxa-family v4 hooks, e.g. ELYSPAD's 0x00c0…2acc): claimable(who, currency) / claim(currency, to), stored
// as claimable[who][currency] at slot base 4 (found 2026-11-05 by matching the creator's balance).
import { small } from "../inkpad/small";
import { createClient, encodeFunctionData, formatUnits, http, keccak256, parseAbi, recoverTransactionAddress, type Address, type Hex, type PublicClient, type TransactionReceipt } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

// ── SENDING ON ELYSIUM, RELIABLY ─────────────────────────────────────────────────────────────────────────────────────
// Shared by every key the page holds (lib/client/bundle/evmAdapter.ts trades + sweeps, the hub disperse in
// elysiumEngine.ts, every claim here and in holderRewards.ts). Each rule closes a failure reproduced in
// scripts/elysium-bundle-send.test.mjs (incident 2026-11-06, "Sold 0/34"):
//  - a refusal for CAPACITY (relay -32005 + data.retryable, honouring retryAfterMs; a 502 "Elysium RPC request failed."
//    from the direct path; a fetch that never connected) sends the SAME signed bytes again - resending one signed tx is
//    always safe, and a resend answered "already known" / "nonce too low" means an earlier attempt got through;
//  - "nonce gap" (this tx was numbered after txs still on the OTHER path, which the relay can't see) waits until the
//    chain has caught up to this nonce, then sends the same bytes again;
//  - numbering: the next nonce is the larger of the node's pending count and one past the last tx THIS page got
//    accepted for the key (txs on the direct path are invisible to the relay's pending count for ~48 s: two sends read
//    the same nonce and one was dropped);
//  - one key numbers and sends one batch at a time (a background fee never reads the nonce a trade is about to use);
//  - a wallet that can't pay every tx of a batch (value + gas at the fee cap: the relay's own rule) is refused before
//    anything is signed, in words, so nothing half-happens;
//  - a receipt not seen within the wait is reported as "may still land" (NotLandedError), never as a plain failure a
//    caller would retry into a second trade.
export type SendRaw = (raw: Hex) => Promise<Hex>;
export type SendTx = { to: Address; data: Hex; value: bigint; gas?: bigint };

type ErrLike = { message?: unknown; shortMessage?: unknown; details?: unknown; code?: unknown; data?: unknown; cause?: unknown; name?: unknown };
function errParts(e: unknown): { text: string; codes: number[]; data: { retryable?: unknown; retryAfterMs?: unknown }[] } {
  const parts: string[] = [], codes: number[] = [], data: { retryable?: unknown; retryAfterMs?: unknown }[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 6; i++) {
    const x = cur as ErrLike;
    for (const v of [x.name, x.shortMessage, x.details, x.message]) if (typeof v === "string") parts.push(v);
    if (typeof x.code === "number") codes.push(x.code);
    if (x.data && typeof x.data === "object") data.push(x.data as { retryable?: unknown; retryAfterMs?: unknown });
    cur = x.cause;
  }
  if (!parts.length) parts.push(String(e));
  return { text: parts.join(" "), codes, data };
}
/** What to do about a refused send: "known" (it is in, use its hash), "low" (nonce used: by this very tx on a resend),
 *  "gap" (wait for the txs before it), "retry" (capacity / transport: same bytes again), "final" (a real refusal). */
export function sendVerdict(e: unknown): "known" | "low" | "gap" | "retry" | "final" {
  const { text, codes, data } = errParts(e);
  if (/already known|known transaction|already imported|AlreadyKnown/i.test(text)) return "known";
  if (/nonce gap/i.test(text)) return "gap";
  if (/nonce too low|nonce has already been used|nonce is too low/i.test(text)) return "low";
  if (/insufficient|not enough|underpriced|revert|wrong chain|gas limit|base fee|invalid|nonce|intrinsic gas|exceeds block/i.test(text)) return "final";
  if (codes.includes(-32005) || data.some((d) => d.retryable === true)) return "retry";
  return /busy|try again|too many|rate.?limit|capacity|\b429\b|\b50[234]\b|bad gateway|unavailable|restarting|timed? ?out|timeout|fetch|network|ECONN|abort|request failed|HTTP 5\d\d/i.test(text) ? "retry" : "final";
}
const retryAfterOf = (e: unknown) => { for (const d of errParts(e).data) { const n = Number(d.retryAfterMs); if (Number.isFinite(n) && n > 0) return n; } return 0; };
const BACKOFF_MS = [500, 1_500, 3_000, 6_000, 10_000, 15_000, 20_000];
const nap = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** One signed tx out, resent on capacity refusals (about 90 s in all) and held across a nonce gap (up to 3 min, the
 *  direct path's ~48 s inclusion and then some). `countOf` reads the sender's mined count, for the gap. */
export async function sendRetrying(send: SendRaw, raw: Hex, o: { nonce?: number; countOf?: () => Promise<number>; budgetMs?: number; gapMs?: number } = {}): Promise<Hex> {
  const t0 = Date.now(), budget = o.budgetMs ?? 90_000, gapBudget = o.gapMs ?? 180_000;
  for (let a = 0; ; a++) {
    try { return await send(raw); }
    catch (e) {
      const v = sendVerdict(e);
      if (v === "known" || (v === "low" && a > 0)) return keccak256(raw);
      if (v === "gap" && o.countOf && o.nonce != null && Date.now() - t0 < gapBudget) {
        while (Date.now() - t0 < gapBudget) { await nap(1_000); if ((await o.countOf().catch(() => -1)) >= o.nonce) break; }
        continue;
      }
      const left = budget - (Date.now() - t0);
      if (v !== "retry" || left <= 0) throw e;
      await nap(Math.min(Math.max(retryAfterOf(e), BACKOFF_MS[Math.min(a, BACKOFF_MS.length - 1)]), 20_000, left) + Math.floor(Math.random() * 400));
    }
  }
}

/** One past the last tx this page got accepted, per chain + key (see the header), and when. It counts for LOCAL_NEXT_MS
 *  only (past the ~48 s the direct path is invisible to the relay): a tx accepted longer ago has landed (the node's count
 *  covers it) or Elysium DROPPED it, and numbering past a dropped tx strands every later one of the wallet behind a hole
 *  that never fills (2026-11-08: 48 bundle wallets, each run adding txs 9-11 past the hole, none landing). */
const LOCAL_NEXT_MS = 90_000;
const localNext = new Map<string, { next: number; at: number }>();
const localNextOf = (k: string): number => {
  const e = localNext.get(k);
  if (!e) return 0;
  if (Date.now() - e.at > LOCAL_NEXT_MS) { localNext.delete(k); return 0; }
  return e.next;
};
const setLocalNext = (k: string, next: number) => { localNext.set(k, { next: Math.max(next, localNextOf(k)), at: Date.now() }); };
/** Forget what this page numbered for a wallet (its tx was DROPPED: the resend must take the nonce that never ran). */
export const forgetNonce = (chainId: number, address: string) => { localNext.delete(keyOf(chainId, address)); };
const keyOf = (chainId: number, a: string) => `${chainId}:${a.toLowerCase()}`;
const sendLocks = new Map<string, Promise<unknown>>();
function lockedKey<T>(k: string, fn: () => Promise<T>): Promise<T> {
  const run = (sendLocks.get(k) ?? Promise.resolve()).catch(() => {}).then(fn);
  sendLocks.set(k, run.catch(() => {}));
  return run;
}
/** A batch refused before any of it was sent (`stage`): "estimate" (the node rejected a simulation: a stale quote may
 *  pass on a fresh one), "gas" (the wallet can't pay), "send" (a refusal of the first tx). */
export type SendStageError = Error & { stage?: "estimate" | "gas" | "send"; sent?: number };

/** Signs `txs` with `secret` in nonce order and sends each (sendRetrying). Resolves with their hashes once ALL were
 *  accepted (not landed). Throws a SendStageError; `sent` says how many went out before it. */
export async function signAndSend(p: PublicClient, o: { secret?: Hex; account?: PrivateKeyAccount; chainId: number; txs: readonly SendTx[]; send: SendRaw; symbol?: string; fees?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
  /** whether the chain has this transaction: asked when its sending ended in an error */
  known?: (hash: Hex) => Promise<boolean>;
  /** what was read about the wallet a moment ago: not asked for again */
  has?: { count?: number; eth?: bigint } }): Promise<{ hashes: Hex[]; nonces: number[] }> {
  // the wallet's own key signs (a bundle wallet is its own trader); pass the key or the account made from it
  const acct = o.account ?? privateKeyToAccount(o.secret!);
  const k = keyOf(o.chainId, acct.address);
  return lockedKey(k, async () => {
    const [pend, fees, bal] = await Promise.all([
      o.has?.count ?? p.getTransactionCount({ address: acct.address, blockTag: "pending" }),
      o.fees?.maxFeePerGas ? Promise.resolve(o.fees) : p.estimateFeesPerGas(),
      o.has?.eth ?? p.getBalance({ address: acct.address }),
    ]);
    const maxFee = fees.maxFeePerGas ?? 0n, prio = fees.maxPriorityFeePerGas ?? 0n;
    const gases: bigint[] = [];
    for (const t of o.txs) {
      try { gases.push(t.gas ?? ((await p.estimateGas({ account: acct.address, to: t.to, data: t.data, value: t.value })) * 13n) / 10n); }
      catch (e) { throw Object.assign(e as Error, { stage: "estimate" as const, sent: 0 }); }
    }
    const need = o.txs.reduce((s, t, i) => s + t.value + gases[i] * maxFee, 0n);
    if (bal < need) {
      const f = (v: bigint) => Number(formatUnits(v, 18)).toPrecision(3);
      const sym = o.symbol ?? "HYPE";
      throw Object.assign(new Error(`This wallet has ${f(bal)} ${sym}; ${o.txs.length === 1 ? "this transaction needs" : `these ${o.txs.length} transactions need`} ${f(need)} ${sym} with gas. Top up gas, then try again.`), { stage: "gas" as const, sent: 0 });
    }
    let nonce = Math.max(pend, localNextOf(k));
    const hashes: Hex[] = [], nonces: number[] = [];
    const countOf = async () => p.getTransactionCount({ address: acct.address, blockTag: "latest" });
    for (let i = 0; i < o.txs.length; i++) {
      const t = o.txs[i];
      for (let renumbered = false; ; renumbered = true) {
        const raw = await acct.signTransaction({ chainId: o.chainId, type: "eip1559", to: t.to, data: t.data, value: t.value, gas: gases[i], nonce, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio });
        try {
          hashes.push(await sendRetrying(o.send, raw, { nonce, countOf }));
          break;
        } catch (e) {
          const v = sendVerdict(e), hash = keccak256(raw);
          // Before it is signed again under another number, or called unsent: a node may have taken these very bytes and only
          // its answer been lost (2026-12-22, Ink: one trade landed twice).
          if (o.known && (v === "low" || v === "retry") && (await o.known(hash))) { hashes.push(hash); break; }
          // "nonce too low" on a first attempt: the count read was stale (a lagging node). Renumber once from a fresh one.
          if (!renumbered && v === "low") {
            const fresh = await p.getTransactionCount({ address: acct.address, blockTag: "pending" }).catch(() => nonce);
            if (fresh > nonce) { nonce = fresh; continue; }
          }
          throw Object.assign(e as Error, { stage: "send" as const, sent: i });
        }
      }
      nonces.push(nonce);
      setLocalNext(k, nonce + 1);
      nonce++;
    }
    return { hashes, nonces };
  });
}

// ── THE BURST (owner 2026-11-08: "the bundler needs to be instant, rather than doing transactions in batches") ─────────
/** Many signed txs out in one go; each answer is that tx's hash or its own refusal (lib/elysium/market.ts elysiumSendBatch). */
export type SendBatch = (raws: readonly Hex[]) => Promise<({ hash: Hex } | { error: unknown })[]>;
export type BurstItem = { account: PrivateKeyAccount; txs: readonly SendTx[] };
/** A path that takes txs ONE AT A TIME (the public node: no relay ordering a sender's nonces): one sender's txs in the
 *  given order, each after the one before it was answered; different senders at once. Answers in `raws` order. A tx after
 *  a refused one of the same sender is not sent (it could never run before its predecessor): it gets the same refusal. */
export async function inSenderOrder(raws: readonly Hex[], sendOne: SendRaw): Promise<({ hash: Hex } | { error: unknown })[]> {
  const from = await Promise.all(raws.map((r) => recoverTransactionAddress({ serializedTransaction: r as never }).then((a) => a.toLowerCase(), () => r)));
  const lanes = new Map<string, number[]>();
  from.forEach((f, i) => { const l = lanes.get(f) ?? []; l.push(i); lanes.set(f, l); });
  const out: ({ hash: Hex } | { error: unknown })[] = raws.map(() => ({ error: new Error("not sent") }));
  await Promise.all([...lanes.values()].map(async (idx) => {
    let refused: unknown = null;
    for (const i of idx) {
      if (refused) { out[i] = { error: refused }; continue; }
      try { out[i] = { hash: await sendOne(raws[i]) }; } catch (error) { refused = error; out[i] = { error }; }
    }
  }));
  return out;
}
/** burstSend's gate: opens early only after this long with every wallet still out parked behind a busy key. */
const GATE_IDLE_MS = 1_500;
/** burstSend's gate: opens at the latest after this (a read that hangs past its own timeouts). */
const GATHER_CAP_MS = 20_000;
/** On failure, `hashes` = the txs of that wallet that DID get in (in order), before the refusal. */
export type BurstResult = { ok: true; hashes: Hex[]; nonces: number[] } | { ok: false; error: SendStageError; hashes: Hex[] };

/** EVERY wallet's txs signed up front and sent at ONCE. Each wallet reads its nonce, balance and gas and signs inside its
 *  own key lock (the same lock and numbering as signAndSend, so a background fee never collides), then waits at one gate;
 *  the gate opens when every wallet has signed or failed. Early only when every wallet still out is waiting on a key busy
 *  with an earlier send (none of them reading or signing for GATE_IDLE_MS), or at the `gatherMs` cap (a hung read): those
 *  join late, alone. 2026-11-08, owner's 200-wallet runs: the gate used to open at a flat 2 s, so the 30-50 wallets
 *  still signing went out singly AFTER the burst, behind swaps their floors hadn't counted, and up to half of them
 *  reverted (sells block 2581848: 8 of 16). Everything signed goes out in ONE sendBatch (the relay packs it). A tx the
 *  burst didn't get in is handled by the single-send rules, in nonce order: capacity refusals resent as the same bytes, a
 *  gap (its predecessor was just resent) sent again, "already known" taken as in, a real refusal ends that wallet with
 *  `stage: "send"` and `sent` = how many of its txs got in. Resolves per item, in `items` order, once ACCEPTED (not landed);
 *  `onAccepted(i, hashes)` fires the moment item i's txs are all in. */
/** `balanceOf`: how a wallet's native balance is read (the bundle reads all of them in ONE Multicall3 call; default
 *  eth_getBalance per wallet). */
export async function burstSend(p: PublicClient, o: { chainId: number; items: readonly BurstItem[]; sendBatch: SendBatch; send: SendRaw; symbol?: string; fees?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }; gatherMs?: number; gasPad?: bigint; onAccepted?: (i: number, hashes: Hex[]) => void; balanceOf?: (a: Address) => Promise<bigint> }): Promise<BurstResult[]> {
  if (!o.items.length) return [];
  const fees = o.fees?.maxFeePerGas ? o.fees : await p.estimateFeesPerGas();
  const maxFee = fees.maxFeePerGas ?? 0n, prio = fees.maxPriorityFeePerGas ?? 0n;
  // the gate: one batch for everything signed before it opens
  let open = false, waiting = o.items.length, started = 0, arrivedN = 0, lastEvent = Date.now();
  const queued: { raw: Hex; i: number; j: number; res: (a: { hash: Hex } | { error: unknown }) => void }[] = [];
  let openGate = () => {};
  const gate = new Promise<void>((ok) => { openGate = ok; });
  const timer = setTimeout(() => openGate(), o.gatherMs ?? GATHER_CAP_MS);
  // every wallet still out is parked behind a busy key (none reading or signing) and has been for GATE_IDLE_MS: go
  const idle = setInterval(() => { if (started === arrivedN && waiting > 0 && Date.now() - lastEvent >= GATE_IDLE_MS) openGate(); }, 100);
  const B0 = Date.now(), dbg = (m: string) => { if ((globalThis as { __BURST_DEBUG?: boolean }).__BURST_DEBUG) console.log(`[burstSend ${o.items.length}] +${Date.now() - B0} ms ${m}`); };
  void gate.then(async () => {
    open = true; clearTimeout(timer); clearInterval(idle);
    dbg(`gate open, ${queued.length} signed txs out in one batch (${waiting} wallets still to sign)`);
    // in ITEM order (each wallet's own txs in nonce order), not the order the wallets finished signing: the relay keeps
    // this order inside the block, and the swaps' floors are priced for it (evmAdapter tradeBurst "ahead")
    const q = queued.splice(0).sort((a, b) => a.i - b.i || a.j - b.j);
    if (!q.length) return;
    const ans = await o.sendBatch(q.map((x) => x.raw)).catch((error) => q.map(() => ({ error })));
    q.forEach((x, j) => x.res(ans[j] ?? { error: new Error("no answer for this transaction") }));
  });
  const arrived = () => { arrivedN++; lastEvent = Date.now(); if (--waiting <= 0) openGate(); };
  const submit = (raw: Hex, i = 0, j = 0): Promise<{ hash: Hex } | { error: unknown }> => open
    ? o.sendBatch([raw]).then((a) => a[0] ?? { error: new Error("no answer") }, (error) => ({ error }))
    : new Promise((res) => { queued.push({ raw, i, j, res }); });
  return Promise.all(o.items.map((it, i) => {
    const acct = it.account, k = keyOf(o.chainId, acct.address);
    let counted = false;
    const count = () => { if (!counted) { counted = true; arrived(); } };
    return lockedKey(k, async (): Promise<BurstResult> => {
      if (!open) { started++; lastEvent = Date.now(); }
      else counted = true; // joined after the gate: nothing to count
      let sent = 0, nonce0 = -1;
      const hashes: Hex[] = [];
      try {
        const [pend, bal] = await Promise.all([p.getTransactionCount({ address: acct.address, blockTag: "pending" }), o.balanceOf ? o.balanceOf(acct.address) : p.getBalance({ address: acct.address })]);
        const gases = await Promise.all(it.txs.map(async (t) => {
          try { return t.gas ?? ((await p.estimateGas({ account: acct.address, to: t.to, data: t.data, value: t.value })) * 13n) / 10n + (o.gasPad ?? 0n); }
          catch (e) { throw Object.assign(e as Error, { stage: "estimate" as const, sent: 0 }); }
        }));
        const need = it.txs.reduce((s2, t, j) => s2 + t.value + gases[j] * maxFee, 0n);
        if (bal < need) {
          const f = (v: bigint) => Number(formatUnits(v, 18)).toPrecision(3);
          const sym = o.symbol ?? "HYPE";
          throw Object.assign(new Error(`This wallet has ${f(bal)} ${sym}; ${it.txs.length === 1 ? "this transaction needs" : `these ${it.txs.length} transactions need`} ${f(need)} ${sym} with gas. Top up gas, then try again.`), { stage: "gas" as const, sent: 0 });
        }
        nonce0 = Math.max(pend, localNextOf(k));
        const raws: Hex[] = [];
        for (let j = 0; j < it.txs.length; j++) {
          const t = it.txs[j];
          raws.push(await acct.signTransaction({ chainId: o.chainId, type: "eip1559", to: t.to, data: t.data, value: t.value, gas: gases[j], nonce: nonce0 + j, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio }));
        }
        count();
        const answers = await Promise.all(raws.map((raw, j) => submit(raw, i, j)));
        const countOf = async () => p.getTransactionCount({ address: acct.address, blockTag: "latest" });
        for (let j = 0; j < raws.length; j++) {
          const a = answers[j];
          if ("hash" in a) { hashes.push(a.hash); sent++; continue; }
          const v = sendVerdict(a.error);
          if (v === "known") { hashes.push(keccak256(raws[j])); sent++; continue; }
          if (v !== "retry" && v !== "gap") throw a.error;
          // a gap right after its predecessor was resent: once more now, then the patient single-send rules
          let h: Hex | null = null;
          if (v === "gap" && j > 0) h = await o.send(raws[j]).catch(() => null);
          hashes.push(h ?? await sendRetrying(o.send, raws[j], { nonce: nonce0 + j, countOf }));
          sent++;
        }
        setLocalNext(k, nonce0 + raws.length);
        o.onAccepted?.(i, hashes);
        return { ok: true, hashes, nonces: raws.map((_, j) => nonce0 + j) };
      } catch (e) {
        count();
        // only past what got in: the next send reuses the refused nonce (later ones the relay held can never run)
        if (sent && nonce0 >= 0) setLocalNext(k, nonce0 + sent);
        const err = e as SendStageError;
        if (!err.stage) Object.assign(err, { stage: "send" as const, sent });
        return { ok: false, error: err, hashes };
      }
    });
  }));
}

/** Not seen included within the wait. It MAY still land: never resend or retry the trade on this. */
export class NotLandedError extends Error {
  readonly notLanded = true;
  readonly hash: Hex;
  constructor(hash: Hex, secs: number) {
    super(`Sent (${hash.slice(0, 10)}…), but not included after ${secs} s. It may still land: refresh balances before trying again.`);
    this.name = "NotLandedError";
    this.hash = hash;
  }
}
/** Elysium never ran it (the relay saw its post run without it: it was numbered after a nonce that never ran). Nothing
 *  happened, so it is safe to send again: the caller re-quotes and resends with a fresh nonce. */
export class DroppedError extends Error {
  readonly dropped = true;
  readonly hash: Hex;
  constructor(hash: Hex) {
    super(`Not run on Elysium (${hash.slice(0, 10)}…): an earlier transaction from this wallet was missing. Nothing happened; it can be sent again.`);
    this.name = "DroppedError";
    this.hash = hash;
  }
}
/** The receipt, from a poll of the receipt itself or (Elysium) the relay's landed push, whichever is first. The receipt
 *  is asked for directly every `pollMs`: viem's waitForTransactionReceipt only looks again when a NEW block appears, and
 *  Elysium makes blocks only when the inbox delivers txs - the last tx of a quiet moment waited for the next unrelated
 *  block, or the whole timeout (fork, 50 wallets: a buy wave took 310 s; sweeps read "not included" after 300 s).
 *  A push saying the relay saw it DROPPED ends the wait with DroppedError after two more receipt reads (it was waiting
 *  the whole 5 min for a tx that would never land). */
export async function waitReceipt(p: PublicClient, hash: Hex, o: { timeoutMs: number; pollMs?: number; pushed?: Promise<unknown> }): Promise<TransactionReceipt> {
  const deadline = Date.now() + o.timeoutMs, every = o.pollMs ?? 4_000;
  const w: { wake?: () => void; landed?: boolean; dropped?: number } = {};
  o.pushed?.then((v) => { if ((v as { status?: string } | null)?.status === "dropped") w.dropped = 0; else w.landed = true; w.wake?.(); }, () => {}); // the push only cuts the wait short
  for (;;) {
    const rc = await p.getTransactionReceipt({ hash }).catch(() => null);
    if (rc) return rc;
    if (w.dropped != null && ++w.dropped > 2) throw new DroppedError(hash);
    if (Date.now() >= deadline) throw new NotLandedError(hash, Math.round(o.timeoutMs / 1000));
    // after a push, look again at once a few times (a lagging read node may answer a moment late)
    const ms = w.landed || w.dropped != null ? 250 : Math.min(every, Math.max(0, deadline - Date.now()));
    await new Promise<void>((ok) => { const t = setTimeout(ok, ms); w.wake = () => { clearTimeout(t); ok(); }; });
    w.wake = undefined;
  }
}
/** How long a claim / disperse waits for inclusion: the direct path lands in ~48 s; 5 min before "may still land". */
export const ELYSIUM_RECEIPT_MS = 300_000;

/** `parallel` at a time from a queue (a slow wallet holds one slot, not a whole batch of them). */
export async function pool<T>(items: readonly T[], parallel: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, items.length)) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

export const HOOK_FEES = parseAbi(["function claimable(address who, address currency) view returns (uint256)", "function claim(address currency, address to)"]);
export const ELYSIUM_CHAIN_ID = 99901;
export const NATIVE_HYPE: Address = "0x0000000000000000000000000000000000000000";

const clients = new Map<string, PublicClient>();
export function elysiumClient(rpc: string): PublicClient {
  let c = clients.get(rpc);
  if (!c) {
    c = small(createClient({ chain: { id: ELYSIUM_CHAIN_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }, transport: http(rpc, { batch: { batchSize: 20 }, retryCount: 2, timeout: 15_000 }) })) as PublicClient;
    clients.set(rpc, c);
  }
  return c;
}

/** Whether `hook` keeps the claimable ledger at all (2026-11-05 probe: Boxa's 0x00c0…2acc and 0xb3e2…2acc do; Boxa's
 *  0xbcc1…6acc, Kleos', Montra's, Elys Pump's hooks and ElysPad's pad venue don't: claimable() reverts there). */
export async function hasLedger(rpc: string, hook: Address): Promise<boolean> {
  return elysiumClient(rpc).readContract({ address: hook, abi: HOOK_FEES, functionName: "claimable", args: [NATIVE_HYPE, NATIVE_HYPE] }).then(() => true, () => false);
}

export type OwedWallet = { address: Address; secret: Hex; hype: bigint; token: bigint };

/** What each wallet is owed in the hook's ledger (HYPE and the token); a hook without the ledger reads as 0. */
export async function readOwed(rpc: string, hook: Address, token: Address, wallets: readonly { address: Address; secret: Hex }[]): Promise<OwedWallet[]> {
  const p = elysiumClient(rpc);
  return Promise.all(wallets.map(async (w) => {
    const [hype, tok] = await Promise.all([
      p.readContract({ address: hook, abi: HOOK_FEES, functionName: "claimable", args: [w.address, NATIVE_HYPE] }).catch(() => 0n),
      p.readContract({ address: hook, abi: HOOK_FEES, functionName: "claimable", args: [w.address, token] }).catch(() => 0n),
    ]);
    return { address: w.address, secret: w.secret, hype: hype as bigint, token: tok as bigint };
  }));
}

/** One wallet claims everything it is owed (one claim per currency, to itself), signed with its own key; resolves once
 *  every claim landed, throws if one reverted. Gas is estimated and padded 30%. `send`: how a signed tx goes out (the
 *  page passes market.ts elysiumSendRaw: the relay, else the direct path while the relayer can't pay); default: `rpc`. */
export async function claimFor(rpc: string, w: OwedWallet, hook: Address, token: Address, send?: SendRaw): Promise<Hex[]> {
  const p = elysiumClient(rpc);
  const me = privateKeyToAccount(w.secret).address;
  const txs: SendTx[] = [];
  for (const [cur, amt] of [[NATIVE_HYPE, w.hype], [token, w.token]] as const) {
    if (amt === 0n) continue;
    txs.push({ to: hook, data: encodeFunctionData({ abi: HOOK_FEES, functionName: "claim", args: [cur, me] }), value: 0n });
  }
  if (!txs.length) return [];
  const { hashes } = await signAndSend(p, { secret: w.secret, chainId: ELYSIUM_CHAIN_ID, txs, send: send ?? ((raw) => p.sendRawTransaction({ serializedTransaction: raw })) });
  const rcs = await Promise.all(hashes.map((hash) => waitReceipt(p, hash, { timeoutMs: ELYSIUM_RECEIPT_MS, pollMs: 1_500 })));
  if (rcs.some((r) => r.status !== "success")) throw new Error("The claim reverted.");
  return hashes;
}

/** Every wallet's claim txs as ONE burst (burstSend: signed up front, sent together, the relay posts them in one
 *  Elysium block), then every receipt at once. Each wallet stands or falls alone. (owner 2026-11-08: "needs everything
 *  to land at once": claims ran 24 at a time and landed in pieces) */
export async function claimBurst(rpc: string, items: readonly { address: Address; secret: Hex; txs: readonly SendTx[] }[], sendBatch: SendBatch, send: SendRaw): Promise<{ ok: Address[]; failed: { address: Address; error: unknown }[] }> {
  const p = elysiumClient(rpc);
  const live = items.filter((x) => x.txs.length);
  const res = await burstSend(p, { chainId: ELYSIUM_CHAIN_ID, items: live.map((x) => ({ account: privateKeyToAccount(x.secret), txs: x.txs })), sendBatch, send });
  const ok: Address[] = [], failed: { address: Address; error: unknown }[] = [];
  await Promise.all(res.map(async (r, i) => {
    const a = live[i].address;
    if (!r.ok) { failed.push({ address: a, error: r.error }); return; }
    try {
      const rcs = await Promise.all(r.hashes.map((hash) => waitReceipt(p, hash, { timeoutMs: ELYSIUM_RECEIPT_MS, pollMs: 1_500 })));
      if (rcs.some((x) => x.status !== "success")) throw new Error("The claim reverted.");
      ok.push(a);
    } catch (error) { failed.push({ address: a, error }); }
  }));
  return { ok, failed };
}

/** The claim txs one wallet sends (one per currency owed, to itself). */
export function claimTxsOf(w: OwedWallet, hook: Address, token: Address): SendTx[] {
  const me = privateKeyToAccount(w.secret).address;
  const txs: SendTx[] = [];
  for (const [cur, amt] of [[NATIVE_HYPE, w.hype], [token, w.token]] as const) {
    if (amt === 0n) continue;
    txs.push({ to: hook, data: encodeFunctionData({ abi: HOOK_FEES, functionName: "claim", args: [cur, me] }), value: 0n });
  }
  return txs;
}

/** Claims for many wallets: with `sendBatch`, every wallet in ONE burst (lands together); else `parallel` at a time. */
export async function claimMany(rpc: string, rows: readonly OwedWallet[], hook: Address, token: Address, parallel = 24, send?: SendRaw, sendBatch?: SendBatch): Promise<{ ok: Address[]; failed: { address: Address; error: unknown }[] }> {
  if (sendBatch && send) return claimBurst(rpc, rows.map((r) => ({ address: r.address, secret: r.secret, txs: claimTxsOf(r, hook, token) })), sendBatch, send);
  const ok: Address[] = [], failed: { address: Address; error: unknown }[] = [];
  await pool(rows, parallel, (r) => claimFor(rpc, r, hook, token, send).then(() => { ok.push(r.address); }, (error) => { failed.push({ address: r.address, error }); }));
  return { ok, failed };
}
