import "server-only";
// The tab-closed TWAP's server half (lib/twapExecutor.ts has the model): the signed-order store, submit-time checks,
// and the keeper that runs each due slice through UniTwapExecutor with a GAS-ONLY key (TWAP_KEEPER_KEY, an owner-set
// Fly secret; absent = the keeper is off and orders simply wait). The keeper can never move a maker's funds anywhere
// but the signed route: the contract checks the signature, slice index, window, amount and price limit, and pays the
// maker. A slice is recorded only from its success receipt (landed only: "sent" is never a row).
import { createWalletClient, decodeEventLog, erc20Abi, getAddress, http, isAddress, isHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clientsFor } from "@/lib/server/client";
import { kvRead, kvSave } from "@/lib/server/kv";
import {
  PERMIT2_ABI, PERMIT2_ADDRESS, TWAP_MAX_STRIKES, TWAP_EXECUTOR_ABI, TWAP_EXEC_CHAIN, TWAP_EXEC_ROUTER, fromJson, sliceWindow, toJson, twapErrorText, twapExecutorAddress,
  twapOrderHash, validateTwapOrder, TWAP_ORDER_TYPES, twapDomain, type TwapOnchainRecord, type TwapOrder, type TwapOrderJson,
} from "@/lib/twapExecutor";

const KEY = "twapx:v1:orders";
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MAX_OPEN_PER_MAKER = 20;
const KEEP_CLOSED_MS = 30 * 86_400_000;
const MIN_GAS = 5n * 10n ** 16n; // 0.05 USDC (Arc's 18-dec native gas) before the keeper stops sending
const MAX_ACTIONS_PER_TICK = 12;
const SEND_RPC = "https://rpc.blockdaemon.mainnet.arc.io"; // the public Arc RPC 429s bursts of sends

type Store = Record<string, TwapOnchainRecord>;

// ── The store: held in memory on the LEADER (the only machine that runs the keeper; the API routes replay there), so
// the keeper's 10 s loop never touches KV. KV is the durable copy: ONE GET at boot, ONE SET per submit, and every other
// change (a landed slice, a skip, a closed order, a new refusal reason) coalesced into at most one SET per FLUSH_MS.
// When KV refuses (the shared breaker in lib/server/kv.ts, or any error), writes back off (30 s doubling to 5 min) and
// the keeper keeps running from memory: it never retries in a loop. Budget while orders are open: <= 4 SET/min plus 1
// SET per submit; idle: 0 commands. A boot whose GET fails retries at most once a minute and runs nothing meanwhile.
const FLUSH_MS = 15_000;
type Mem = { data: Store; loaded: boolean; nextLoadAt: number; dirty: boolean; nextFlushAt: number; backoffMs: number; flushing: boolean };
const G = globalThis as { __twapxMem?: Mem };
const mem = (): Mem => (G.__twapxMem ??= { data: {}, loaded: false, nextLoadAt: 0, dirty: false, nextFlushAt: 0, backoffMs: 0, flushing: false });

async function ensureLoaded(): Promise<boolean> {
  const m = mem();
  if (m.loaded) return true;
  if (Date.now() < m.nextLoadAt) return false;
  m.nextLoadAt = Date.now() + 60_000;
  const r = await kvRead<Store>(KEY, {});
  if (!r.read) return false; // unread is not empty: never start from {} and overwrite the real store
  m.data = r.v && typeof r.v === "object" ? r.v : {};
  m.loaded = true;
  return true;
}

function prune(d: Store) {
  const t = Date.now();
  for (const [h, r] of Object.entries(d)) if (r.state !== "open" && t - r.createdAt > KEEP_CLOSED_MS) delete d[h];
}

/** Write the store if it changed, at most once per FLUSH_MS, backing off when KV refuses. */
async function flush(force = false): Promise<boolean> {
  const m = mem();
  if (!m.loaded || m.flushing || (!m.dirty && !force)) return !m.dirty;
  if (!force && Date.now() < m.nextFlushAt) return false;
  m.flushing = true;
  try {
    prune(m.data);
    await kvSave(KEY, m.data);
    m.dirty = false; m.backoffMs = 0; m.nextFlushAt = Date.now() + FLUSH_MS;
    return true;
  } catch {
    m.backoffMs = Math.min(300_000, m.backoffMs ? m.backoffMs * 2 : 30_000);
    m.nextFlushAt = Date.now() + m.backoffMs;
    return false;
  } finally { m.flushing = false; }
}

/** Change one record in memory; `changed` false = nothing worth persisting (the same refusal again). */
function patch(hash: string, f: (r: TwapOnchainRecord) => boolean | void) {
  const r = mem().data[hash];
  if (!r) return;
  if (f(r) !== false) mem().dirty = true;
}
const VENUE_ABI = [
  { type: "function", name: "quoteFor", stateMutability: "view", inputs: [{ name: "t", type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "feeRouter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const pub = () => clientsFor(TWAP_EXEC_CHAIN).publicClient;
const nowS = () => Math.floor(Date.now() / 1000);
const args = (o: TwapOrder) => ({ ...o }) as const;

function keeperAccount() {
  const k = process.env.TWAP_KEEPER_KEY?.trim();
  if (!k || !/^(0x)?[0-9a-fA-F]{64}$/.test(k)) return null;
  return privateKeyToAccount((k.startsWith("0x") ? k : `0x${k}`) as Hex);
}
export const twapKeeperKey = (): "none" | "invalid" | "ok" => (!process.env.TWAP_KEEPER_KEY?.trim() ? "none" : keeperAccount() ? "ok" : "invalid");

/** Submit a signed order. Every check the contract will make is made here first, so a stored order can actually run. */
export async function submitTwapOrder(body: { order?: TwapOrderJson; sig?: string }): Promise<{ hash: Hex }> {
  const executor = twapExecutorAddress();
  if (!executor) throw Object.assign(new Error("Tab-closed TWAP isn't live yet."), { status: 404 });
  if (!body?.order || typeof body.sig !== "string" || !isHex(body.sig) || body.sig.length > 2 + 2 * 1024) throw Object.assign(new Error("Bad order."), { status: 400 });
  let o: TwapOrder;
  try {
    const j = body.order;
    for (const a of [j.maker, j.token, j.quote, j.venue]) if (typeof a !== "string" || !isAddress(a)) throw new Error();
    o = fromJson(j);
  } catch { throw Object.assign(new Error("Bad order."), { status: 400 }); }
  const bad = validateTwapOrder(o, nowS());
  if (bad) throw Object.assign(new Error(bad), { status: 400 });
  const c = pub();
  const [quote, feeRouter] = await Promise.all([
    c.readContract({ address: o.venue, abi: VENUE_ABI, functionName: "quoteFor", args: [o.token] }),
    c.readContract({ address: o.venue, abi: VENUE_ABI, functionName: "feeRouter" }),
  ]).catch(() => [null, null] as const);
  if (!quote || getAddress(quote) !== o.quote) throw Object.assign(new Error("This token doesn't trade on that venue."), { status: 400 });
  if (!feeRouter || getAddress(feeRouter) !== TWAP_EXEC_ROUTER) throw Object.assign(new Error("This token's venue isn't supported by tab-closed TWAP."), { status: 400 });
  // The funds must be there now: an order that cannot fill would only cost the keeper gas (slices still re-check this)
  const spend = o.sell ? o.token : o.quote;
  const [bal, a20, p2] = await Promise.all([
    c.readContract({ address: spend, abi: erc20Abi, functionName: "balanceOf", args: [o.maker] }),
    c.readContract({ address: spend, abi: erc20Abi, functionName: "allowance", args: [o.maker, PERMIT2_ADDRESS] }),
    c.readContract({ address: PERMIT2_ADDRESS, abi: PERMIT2_ABI, functionName: "allowance", args: [o.maker, spend, executor] }),
  ]).catch(() => [0n, 0n, [0n, 0, 0] as const] as const);
  if ((bal as bigint) < o.totalIn) throw Object.assign(new Error("The wallet doesn't hold the order's total."), { status: 400 });
  if ((a20 as bigint) < o.totalIn || BigInt(p2[0]) < o.totalIn || Number(p2[1]) < Number(o.deadline)) throw Object.assign(new Error("The Permit2 allowance doesn't cover this order yet."), { status: 400 });
  const sig = body.sig as Hex;
  // EOA, ERC-1271 smart wallet or ERC-6492 counterfactual: viem's verifier covers all three, as the contract does 1271
  const ok = await c.verifyTypedData({ address: o.maker, domain: twapDomain(executor), types: TWAP_ORDER_TYPES, primaryType: "TwapOrder", message: o, signature: sig }).catch(() => false);
  if (!ok) throw Object.assign(new Error("The signature doesn't match this order."), { status: 400 });
  const hash = twapOrderHash(o, executor);
  const busy = Object.assign(new Error("Orders can't be saved right now. Nothing was stored; try again in a minute."), { status: 503 });
  if (!(await ensureLoaded())) throw busy;
  const d = mem().data;
  if (d[hash]) return { hash };
  const open = Object.values(d).filter((r) => r.state === "open" && r.order.maker.toLowerCase() === o.maker.toLowerCase()).length;
  if (open >= MAX_OPEN_PER_MAKER) throw Object.assign(new Error(`At most ${MAX_OPEN_PER_MAKER} open tab-closed TWAPs per wallet.`), { status: 400 });
  d[hash] = { hash, order: toJson(o), sig, createdAt: Date.now(), fills: [], skipped: [], state: "open", lastError: null };
  // the order is live only once it is durable: a failed save takes it back out and says so (never "placed" then lost)
  mem().dirty = true;
  if (!(await flush(true))) { delete d[hash]; throw busy; }
  return { hash };
}

export type TwapOnchainView = TwapOnchainRecord & { filledOnChain: number | null };

/** A maker's orders, newest first, with the chain's own slice count (the source of truth for progress). */
export async function listTwapOrders(maker: string): Promise<TwapOnchainView[]> {
  const executor = twapExecutorAddress();
  if (!executor || !isAddress(maker)) return [];
  if (!(await ensureLoaded())) throw Object.assign(new Error("Orders can't be read right now."), { status: 503 });
  const mine = Object.values(mem().data).filter((r) => r.order.maker.toLowerCase() === maker.toLowerCase()).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  if (!mine.length) return [];
  const reads = await pub().multicall({ multicallAddress: MULTICALL3, allowFailure: true, contracts: mine.flatMap((r) => [
    { address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "filled" as const, args: [r.hash] as const },
    { address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "cancelled" as const, args: [r.hash] as const },
  ]) }).catch(() => null);
  return mine.map((r, k) => {
    const f = reads?.[k * 2], cx = reads?.[k * 2 + 1];
    // the chain's word wins over the stored state: a cancel shows the moment it lands, not on the keeper's next pass
    return { ...r, state: cx?.status === "success" && cx.result === true ? "cancelled" : r.state, filledOnChain: f?.status === "success" ? Number(f.result) : null };
  });
}

const st = { lastTickAt: 0, lastError: null as string | null, sent: 0 };
let running = false;

/** One keeper pass: for every open order, close what the chain says is over, skip a missed window, run a due slice. */
export async function twapKeeperTick(): Promise<{ ran: boolean; skipped?: string; actions?: number }> {
  const executor = twapExecutorAddress();
  const acct = keeperAccount();
  if (!executor) return { ran: false, skipped: "executor not deployed" };
  if (!acct) return { ran: false, skipped: "no keeper key" };
  if (running) return { ran: false, skipped: "already running" };
  // leader-only (instrumentation.ts) is the single-runner guarantee; no per-tick KV lease
  if (!(await ensureLoaded())) return { ran: false, skipped: "order store not readable yet" };
  const t0 = nowS();
  const open = Object.values(mem().data).filter((r) => r.state === "open");
  // nothing open, or nothing whose schedule has begun: no RPC, no KV
  if (!open.some((r) => Number(r.order.start) <= t0)) { await flush(); return { ran: true, actions: 0 }; }
  running = true;
  st.lastTickAt = Date.now();
  let actions = 0;
  try {
    const c = pub();
    const orders = open.map((r) => fromJson(r.order));
    const reads = await c.multicall({ multicallAddress: MULTICALL3, allowFailure: true, contracts: open.flatMap((r, k) => [
      { address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "filled" as const, args: [r.hash] as const },
      { address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "cancelled" as const, args: [r.hash] as const },
      { address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "minNonce" as const, args: [orders[k].maker] as const },
    ]) });
    const gas = await c.getBalance({ address: acct.address });
    const wallet = createWalletClient({ account: acct, chain: c.chain, transport: http(SEND_RPC) });
    const t = nowS();
    for (let k = 0; k < open.length && actions < MAX_ACTIONS_PER_TICK; k++) {
      const r = open[k], o = orders[k];
      const [f, cx, mn] = [reads[k * 3], reads[k * 3 + 1], reads[k * 3 + 2]];
      if (f.status !== "success" || cx.status !== "success" || mn.status !== "success") continue; // unread is not "done"
      const i = Number(f.result);
      if (cx.result || o.nonce < (mn.result as bigint)) { patch(r.hash, (x) => { x.state = "cancelled"; }); continue; }
      if (i >= o.slices) { patch(r.hash, (x) => { x.state = "done"; }); continue; }
      if (t > Number(o.deadline)) { patch(r.hash, (x) => { x.state = "expired"; }); continue; }
      const w = sliceWindow(o, i);
      if (t < w.open) continue;
      if (gas < MIN_GAS) { st.lastError = "keeper wallet is out of gas"; break; }
      const missed = t >= w.close;
      if (missed && r.refusedSlice === i) {
        // the order missed this window through its OWN refusal: skipping costs the keeper gas, so an order that has never
        // filled stops at once and any other after TWAP_MAX_STRIKES such windows (the maker sees why and can cancel)
        const strikes = (r.strikes ?? 0) + 1;
        if (!r.fills.length || strikes >= TWAP_MAX_STRIKES) {
          patch(r.hash, (x) => { x.state = "stopped"; x.strikes = strikes; x.lastError = `stopped: ${x.lastError ?? "slices kept failing"}`; });
          continue;
        }
        patch(r.hash, (x) => { x.strikes = strikes; });
      }
      try {
        actions++;
        const sim = missed
          ? await c.simulateContract({ account: acct, address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "skipMissed", args: [args(o), i] })
          : await c.simulateContract({ account: acct, address: executor, abi: TWAP_EXECUTOR_ABI, functionName: "executeSlice", args: [args(o), r.sig, i] });
        const tx = await wallet.writeContract({ ...(sim.request as Parameters<typeof wallet.writeContract>[0]), chain: c.chain });
        st.sent++;
        const rc = await c.waitForTransactionReceipt({ hash: tx, timeout: 60_000, pollingInterval: 1_000 });
        if (rc.status !== "success") { patch(r.hash, (x) => { x.lastError = "slice transaction reverted"; x.lastTryAt = Date.now(); }); continue; }
        if (missed) { patch(r.hash, (x) => { if (!x.skipped.includes(i)) x.skipped.push(i); x.lastError = null; }); continue; }
        for (const log of rc.logs) {
          if (log.address.toLowerCase() !== executor.toLowerCase()) continue;
          try {
            const ev = decodeEventLog({ abi: TWAP_EXECUTOR_ABI, data: log.data, topics: log.topics });
            if (ev.eventName !== "SliceFilled" || ev.args.orderHash.toLowerCase() !== r.hash.toLowerCase()) continue;
            const a = ev.args;
            patch(r.hash, (x) => {
              if (!x.fills.some((y) => y.i === a.index)) x.fills.push({ i: a.index, hash: tx, amountIn: String(a.amountIn), amountOut: String(a.amountOut), keeperFee: String(a.keeperFee), at: Date.now() });
              x.lastError = null;
              if (a.index + 1 >= o.slices) x.state = "done";
            });
          } catch { /* another event */ }
        }
      } catch (e) {
        // a refused slice (price outside the limit, allowance or balance short) is retried next tick while its window
        // is open: nothing was sent, so nothing is recorded but the reason
        const msg = twapErrorText(String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e));
        patch(r.hash, (x) => {
          const same = x.lastError === msg && (missed || x.refusedSlice === i);
          x.lastError = msg; x.lastTryAt = Date.now(); if (!missed) x.refusedSlice = i;
          return !same; // the same refusal every tick is not worth a write
        });
      }
    }
    st.lastError = gas < MIN_GAS ? "keeper wallet is out of gas" : null;
    await flush();
    return { ran: true, actions };
  } catch (e) {
    st.lastError = String((e as Error)?.message ?? e).slice(0, 200);
    return { ran: true, actions, skipped: st.lastError };
  } finally { running = false; }
}

/** For /owner: is the keeper on, its gas address and balance, and how many orders are open. */
export async function twapKeeperReport(): Promise<{ executor: Address | null; key: "none" | "invalid" | "ok"; keeper: Address | null; gasWei: string | null; open: number; lastTickAt: number; lastError: string | null; sent: number }> {
  const acct = keeperAccount();
  const all = mem().data;
  const gas = acct ? await pub().getBalance({ address: acct.address }).catch(() => null) : null;
  return { executor: twapExecutorAddress(), key: twapKeeperKey(), keeper: acct?.address ?? null, gasWei: gas == null ? null : String(gas), open: Object.values(all).filter((r) => r.state === "open").length, ...st };
}
