import "server-only";
// STARKPad stocks fast lane, INSTANT MODE: the inventory solver. It keeps the escrow's instant inventory between the
// targets of INSTANT.inventory, and it keeps the inventory accounting in the ledger:
//   - books every SwapBuy / SwapSell of the pinned escrows (once per quote id) and every own deposit / withdrawal, and
//     compares the sum with inventory_of(asset) on chain (a difference pages and switches instant quotes off);
//   - restocks a token whose inventory falls under its low mark through the EXISTING buy path: RhSolverDesk.buyAndLock
//     with the solver's Starknet account as recipient, mailbox.process of that message (the mint to the solver), then
//     approve + deposit_inventory. Each step is persisted before and after it is sent and resumed after a restart;
//   - tops the USDC inventory up from the hot solver's own Starknet USDC when it falls under its low mark, and
//     withdraws USDC above the high mark: withdraw_inventory ALWAYS pays the escrow's cold address (build notes 9.1),
//     never the caller, so nothing here can send inventory anywhere else;
//   - withdraws shares above the high mark (they land at the cold address) and pages for the sale home (the owner of
//     the cold address decides; it is not automated here).
// Float limits: a restock spends at most INSTANT.inventory.restockMax6, only while the Robinhood float keeps at least
// FAST.floatTarget6 / 2 after it, and at most restocksPerDay a day; nothing runs while the kill switch is on.
// This module holds nothing for users: instant trades settle inside the escrow in the user's own transaction.
import type { Address, Hex } from "viem";
import { USDG } from "../../starknet/stockRouteB";
import { FAST, bandProblem, type FastStock } from "../../starknet/stockFast";
import { depositInventoryCalls, withdrawInventoryCall, type SnCall, type SwapEvent, type SwapRoom } from "../../starknet/stockFastAbi";
import { INSTANT } from "../../starknet/stockFastInstant";
import { K, readKill, type FastStore } from "./stockFastStore";
import type { LedgerEntry } from "./stockFastFloat";
import type { BoughtFact, SolverIo } from "./stockFastSolver";

export const RESTOCKS_PER_DAY = 12;
export type RestockState = "PLANNED" | "RH_SENT" | "LOCKED" | "MINT_SENT" | "MINTED" | "DEPOSIT_SENT" | "DONE" | "FAILED";
export interface RestockJob { id: string; ticker: string; token: string; escrow: string; usdgIn: string; state: RestockState; at: number; updatedAt: number; tx?: string; got?: string; messageId?: string; message?: string; index?: number; note?: string }
export interface InvExpected { assets: Record<string, string>; seen: string[] }

export interface InventoryIo extends Pick<SolverIo, "now" | "store" | "log" | "alarm" | "snSend" | "snProcess" | "snDelivered" | "snTx" | "snBalances" | "rhBuyAndLock" | "rhBought" | "rhTx" | "rhBalances" | "rhHypFee" | "rhToSnMetadata" | "kyber" | "reference"> {
  stocks(): FastStock[];
  /** swap_room(token) of the stock's escrow; null = unread */
  room(stock: FastStock): Promise<SwapRoom | null>;
  /** inventory_of(asset) of an escrow; null = unread */
  inventoryOf(escrow: string, asset: string): Promise<bigint | null>;
  /** S- balance of the solver's Starknet account */
  snTokenBalance(token: string): Promise<bigint | null>;
  /** SwapBuy / SwapSell events of the pinned escrows since the saved cursor, and the cursor to save after booking */
  swapEvents(): Promise<{ events: (SwapEvent & { escrow: string; tx: string })[]; cursor: string | null } | null>;
  swapCursorSave(cursor: string): Promise<void>;
  /** the solver's Starknet account (the escrow's inventory_solver) and Robinhood desk + addresses */
  solverSn: string; desk: Address; usdc: string;
  /** 31 random bytes, as 0x-hex: a restock's own buyAndLock id (never an escrow order id) */
  newId(): string;
}

const B = (s: string | undefined) => BigInt(s ?? "0");
const key = (a: string) => "0x" + BigInt(a).toString(16);
const tok6 = (tokens: bigint, decimals: number, usd: number) => BigInt(Math.round((Number(tokens) / 10 ** decimals) * usd * 1e6));

/** Ledger and expectation for one booked fact (once per id + kind). Returns false when it was already booked. */
export async function bookInventory(store: FastStore, e: Omit<LedgerEntry, "usdg6" | "result6"> & { usdg6?: string; result6?: string }, deltas: Record<string, bigint>): Promise<boolean> {
  const row: LedgerEntry = { usdg6: "0", result6: "0", ...e };
  const uid = `${row.kind}:${row.id}`;
  const fresh = await store.mutate<InvExpected, boolean>(K.invExpected, () => ({ assets: {}, seen: [] }), (cur) => {
    if (cur.seen.includes(uid)) return { result: false };
    const assets = { ...cur.assets };
    for (const [a, d] of Object.entries(deltas)) assets[key(a)] = String(B(assets[key(a)]) + d);
    return { next: { assets, seen: [...cur.seen, uid].slice(-5_000) }, result: true };
  });
  if (!fresh) return false;
  await store.mutate<LedgerEntry[], void>(K.ledger, () => [], (cur) => ({ next: [...cur.filter((x) => row.at - x.at < 86_400_000), row], result: undefined }));
  return true;
}
/** What a swap changes in the escrow's inventory (the contract's own accounting, escrow.cairo swap_buy / swap_sell). */
export function swapDeltas(s: SwapEvent, usdc: string): Record<string, bigint> {
  return s.side === "buy"
    ? { [usdc]: s.usdcIn - s.fee, [s.token]: -s.tokensOut }
    : { [usdc]: -s.usdcGross, [s.token]: s.tokensIn };
}

export interface InventoryPassResult { booked: number; mismatches: string[]; started: string[]; advanced: string[]; moved: string[]; unread: string[] }

export async function inventoryPass(io: InventoryIo): Promise<InventoryPassResult> {
  const out: InventoryPassResult = { booked: 0, mismatches: [], started: [], advanced: [], moved: [], unread: [] };
  const now = io.now();
  // 1. book the swaps (before anything else: the expectation must include them)
  const sw = await io.swapEvents().catch(() => null);
  if (!sw) out.unread.push("swaps");
  else {
    for (const s of sw.events) {
      const ok = await bookInventory(io.store, { at: now, id: s.quoteId, kind: s.side === "buy" ? "swap_buy" : "swap_sell", usdc6: String(s.side === "buy" ? s.usdcIn : s.usdcToUser), invUsdc6: String(s.side === "buy" ? s.usdcIn - s.fee : -s.usdcGross), invTokens: String(s.side === "buy" ? -s.tokensOut : s.tokensIn), token: s.token, note: s.tx }, swapDeltas(s, io.usdc)).catch(() => false);
      if (ok) out.booked++;
    }
    if (sw.cursor) await io.swapCursorSave(sw.cursor).catch(() => {});
  }
  // 2. reconcile the expectation with the chain, per escrow and asset
  const exp = (await io.store.get<InvExpected>(K.invExpected).catch(() => ({ v: null }))).v ?? { assets: {}, seen: [] };
  const stocks = io.stocks();
  const escrows = [...new Set(stocks.map((s) => s.escrow))];
  if (escrows.length === 1 && sw) {
    const e = escrows[0];
    for (const asset of [io.usdc, ...stocks.map((s) => s.sToken)]) {
      const onChain = await io.inventoryOf(e, asset).catch(() => null);
      if (onChain === null) { out.unread.push(`inventory:${asset}`); continue; }
      const want = B(exp.assets[key(asset)]);
      if (onChain !== want) out.mismatches.push(`${asset}: chain ${onChain}, ledger ${want}`);
    }
  } else if (escrows.length > 1) out.unread.push("inventory:several escrows (the ledger expectation is per asset; reconcile by hand)");
  if (out.mismatches.length) await io.alarm({ key: "fast:inventory", level: "page", text: `Instant inventory doesn't match the ledger: ${out.mismatches.slice(0, 3).join("; ")}.` }).catch(() => {});

  const kr = await readKill(io.store).catch(() => ({ v: null, read: false }));
  const kill = !kr.read || !!kr.v;
  // 3. advance restock jobs already started (even with the kill switch on: a lock already made must be delivered)
  const jobs = (await io.store.get<RestockJob[]>(K.restock).catch(() => ({ v: null }))).v ?? [];
  for (const j0 of jobs.filter((x) => x.state !== "DONE" && x.state !== "FAILED")) {
    // as many steps as are ready now (each one saved before the next), so a restock isn't one step per pass
    let j = j0;
    for (let i = 0; i < 8 && j.state !== "DONE" && j.state !== "FAILED"; i++) {
      const next = await stepRestock(io, j).catch((e) => ({ ...j, note: String((e as Error)?.message ?? e).slice(0, 160) }));
      await saveJob(io.store, { ...next, updatedAt: io.now() });
      if (next.state === j.state) break;
      out.advanced.push(`${j.ticker}:${next.state}`);
      j = next;
    }
  }
  if (kill) return out;

  // 4. plan: restock tokens under their low mark; USDC top-up / withdrawal; token withdrawal above the high mark
  const live = (await io.store.get<RestockJob[]>(K.restock).catch(() => ({ v: null }))).v ?? [];
  const today = live.filter((j) => now - j.at < 86_400_000).length;
  for (const s of stocks) {
    const room = await io.room(s).catch(() => null), ref = await io.reference(s).catch(() => null);
    if (!room || !ref || now - ref.at > FAST.refMaxAgeMs.buy) { out.unread.push(`room:${s.ticker}`); continue; }
    const value6 = tok6(room.tokenInventory, s.decimals, ref.usd);
    const busy = live.some((j) => j.ticker === s.ticker && j.state !== "DONE" && j.state !== "FAILED");
    if (value6 < INSTANT.inventory.tokenLow6 && !busy && today < RESTOCKS_PER_DAY) {
      const want = INSTANT.inventory.tokenTarget6 - value6, usdgIn = want > INSTANT.inventory.restockMax6 ? INSTANT.inventory.restockMax6 : want;
      const rh = await io.rhBalances().catch(() => null);
      if (!rh) { out.unread.push("rh balances"); continue; }
      if (rh.usdg6 - usdgIn < FAST.floatTarget6 / 2n) { await io.alarm({ key: `fast:restock:${s.ticker}`, level: "warn", text: `${s.ticker}: instant inventory is low, but a restock would take the Robinhood float under half its target.` }).catch(() => {}); continue; }
      const j: RestockJob = { id: io.newId(), ticker: s.ticker, token: s.sToken, escrow: s.escrow, usdgIn: String(usdgIn), state: "PLANNED", at: now, updatedAt: now };
      await saveJob(io.store, j);
      out.started.push(s.ticker);
      io.log({ ev: "restock_planned", ticker: s.ticker, usdgIn: j.usdgIn });
    } else if (value6 > INSTANT.inventory.tokenHigh6) {
      const excess = room.tokenInventory - (room.tokenInventory * INSTANT.inventory.tokenTarget6) / (value6 || 1n);
      if (excess > 0n) {
        const r = await io.snSend([withdrawInventoryCall(s.escrow, s.sToken, excess)]).catch(() => null);
        if (r) {
          await bookInventory(io.store, { at: now, id: r.tx, kind: "inv_withdraw", usdc6: "0", invTokens: String(-excess), token: s.sToken, note: s.ticker }, { [s.sToken]: -excess });
          out.moved.push(`${s.ticker}: withdrew ${excess} raw to the cold address`);
          await io.alarm({ key: `fast:inventory:home:${s.ticker}`, level: "warn", text: `${s.ticker}: withdrew excess instant inventory to the cold address; sell it home from there if wanted.` }).catch(() => {});
        }
      }
    }
  }
  // USDC: one escrow (the deploy has one); top up under low from the solver's own USDC, withdraw above high
  if (escrows.length === 1) {
    const e = escrows[0], s0 = stocks[0];
    const room = s0 ? await io.room(s0).catch(() => null) : null;
    if (room) {
      const inv = room.usdcInventory;
      if (inv < INSTANT.inventory.usdcLow6) {
        const bal = await io.snBalances().catch(() => null);
        const want = INSTANT.inventory.usdcTarget6 - inv;
        const can = bal ? (bal.usdc6 - FAST.floatTarget6 / 2n > want ? want : bal.usdc6 - FAST.floatTarget6 / 2n) : 0n;
        if (can >= 1_000_000n) {
          const r = await io.snSend(depositInventoryCalls(e, io.usdc, can)).catch(() => null);
          if (r) { await bookInventory(io.store, { at: now, id: r.tx, kind: "inv_deposit", usdc6: String(can), invUsdc6: String(can) }, { [io.usdc]: can }); out.moved.push(`USDC: deposited ${can}`); }
        } else await io.alarm({ key: "fast:inventory:usdc", level: "warn", text: "Instant USDC inventory is low and the solver's Starknet float can't top it up without going under half its target." }).catch(() => {});
      } else if (inv > INSTANT.inventory.usdcHigh6) {
        const amt = inv - INSTANT.inventory.usdcTarget6;
        const r = await io.snSend([withdrawInventoryCall(e, io.usdc, amt)]).catch(() => null);
        if (r) { await bookInventory(io.store, { at: now, id: r.tx, kind: "inv_withdraw", usdc6: String(amt), invUsdc6: String(-amt) }, { [io.usdc]: -amt }); out.moved.push(`USDC: withdrew ${amt}`); }
      }
    }
  }
  return out;
}

async function saveJob(store: FastStore, j: RestockJob) {
  await store.mutate<RestockJob[], void>(K.restock, () => [], (cur) => ({ next: [...cur.filter((x) => x.id !== j.id && (x.state !== "DONE" && x.state !== "FAILED" || j.at - x.at < 7 * 86_400_000)), j].slice(-200), result: undefined }));
}

/** One step of a restock. Every send is recorded (state *_SENT with its tx) before the next read decides. */
export async function stepRestock(io: InventoryIo, j: RestockJob): Promise<RestockJob> {
  const stock = io.stocks().find((s) => s.ticker === j.ticker);
  if (!stock) return { ...j, state: "FAILED", note: "the ticker is no longer pinned" };
  switch (j.state) {
    case "PLANNED": {
      const bought: BoughtFact | null = await io.rhBought(j.id).catch(() => null);
      if (bought) return lockedFrom(j, bought);
      const route = await io.kyber(USDG, stock.stock, B(j.usdgIn), io.desk).catch(() => null);
      const fee = await io.rhHypFee(stock.router).catch(() => null);
      if (!route || fee === null) return j;
      // the restock pays the route's price only inside the reference band (a stale feed = no restock)
      const ref = await io.reference(stock).catch(() => null);
      if (bandProblem({ side: "buy", usdg6: B(j.usdgIn), tokens: route.out, decimals: stock.decimals, ref, now: io.now() })) return j;
      const floor = route.out - (route.out * BigInt(FAST.slippage.def)) / 10_000n;
      const r = await io.rhBuyAndLock({ id: j.id, stock: stock.stock, usdgIn: B(j.usdgIn), minStock: floor, route: route.data, snRecipient: io.solverSn, value: fee });
      io.log({ ev: "restock_sent", id: j.id, tx: r.tx });
      return { ...j, state: "RH_SENT", tx: r.tx };
    }
    case "RH_SENT": {
      const b = await io.rhBought(j.id).catch(() => null);
      if (b) {
        await bookInventory(io.store, { at: io.now(), id: j.id, kind: "restock_lock", usdc6: "0", usdg6: String(b.usdgIn), note: j.ticker }, {});
        return lockedFrom(j, b);
      }
      const t = await io.rhTx(j.tx!).catch(() => ({ status: null as null }));
      return t.status === "reverted" ? { ...j, state: "FAILED", note: "buyAndLock reverted (nothing was spent)" } : j;
    }
    case "LOCKED": {
      if (await io.snDelivered(j.messageId as Hex).catch(() => false)) return { ...j, state: "MINTED" };
      const meta = await io.rhToSnMetadata(j.message as Hex, j.index!).catch(() => null);
      if (!meta) return j;
      const r = await io.snProcess(meta, j.message as Hex);
      return { ...j, state: "MINT_SENT", tx: r.tx };
    }
    case "MINT_SENT": {
      if (await io.snDelivered(j.messageId as Hex).catch(() => false)) return { ...j, state: "MINTED" };
      const t = await io.snTx(j.tx!).catch(() => null);
      return t?.status === "reverted" ? { ...j, state: "LOCKED" } : j;
    }
    case "MINTED": {
      const got = B(j.got), bal = await io.snTokenBalance(stock.sToken).catch(() => null);
      if (bal === null || bal < got) return j;
      await bookInventory(io.store, { at: io.now(), id: j.id, kind: "restock_mint", usdc6: "0", note: j.ticker }, {});
      const r = await io.snSend(depositInventoryCalls(j.escrow, stock.sToken, got) as SnCall[]);
      return { ...j, state: "DEPOSIT_SENT", tx: r.tx };
    }
    case "DEPOSIT_SENT": {
      const t = await io.snTx(j.tx!).catch(() => null);
      if (t?.status === "success") {
        await bookInventory(io.store, { at: io.now(), id: j.id, kind: "inv_deposit", usdc6: "0", invTokens: j.got, token: stock.sToken, note: j.ticker }, { [stock.sToken]: B(j.got) });
        return { ...j, state: "DONE" };
      }
      return t?.status === "reverted" ? { ...j, state: "MINTED" } : j;
    }
    default: return j;
  }
}
const lockedFrom = (j: RestockJob, b: BoughtFact): RestockJob => ({ ...j, state: "LOCKED", tx: b.tx, got: String(b.locked), messageId: b.messageId, message: b.message, index: b.index });
