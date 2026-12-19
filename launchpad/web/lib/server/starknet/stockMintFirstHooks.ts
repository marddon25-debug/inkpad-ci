// STARKStock instant buy ("mint-first"): the ONLY entry points route B's frozen files call
// (docs/STOCK_MINT_FIRST_PATCH_PLAN.md). Each one first checks the server flag with no import beyond the pure module,
// so with STARKNET_STOCK_MINT_FIRST unset nothing else loads and every hook is a no-op. Past the flag the live code is
// loaded on demand (no import cycle with stockRouteB.ts). No hook ever throws into route B: a failure is logged and
// paged; the route B order goes on exactly as it would without instant.
import { MF, firmQuote, serverFlagOn } from "../../starknet/stockMintFirst";
import type { SnCall } from "../../starknet/stockMintFirst";
import type { MfOrder } from "./stockMintFirstKeeper";

export const instantServerOn = () => serverFlagOn(process.env);
/** Only the process told it is the minter (STOCK_MF_ROLE=minter) moves instant orders on; the web only quotes. */
const minterProcess = () => (process.env.STOCK_MF_ROLE || "").split(",").map((x) => x.trim()).includes("minter");
const live = () => import("./stockMintFirstLive");
const log = (m: string) => console.log(`${new Date().toISOString().slice(0, 19)} [instant] ${m}`);

/** What a route B order carries when it is an instant order (stored on RouteBOrder.instant; shown in its view). */
export interface InstantOnOrder {
  vault: string; orderId: string; firmPx6: string; shares: string; livePx6: string; expiresAt: number;
  state?: MfOrder["state"]; mintTx?: string; convertTx?: string;
}

/** The buyer-facing reason when instant is off for this buy (route B's own validator text passes through). */
const plainReason = (r: string) => (/validators|paused new stock orders|paused right now/i.test(r) ? r : "Instant isn't available for this buy right now. The standard buy is.");

/** P1 quote: the instant offer next to the standard quote. undefined = flag off (the answer is unchanged). */
export async function instantQuote(p: { ticker: string; usdcIn6: bigint; feeBps: number }): Promise<Record<string, unknown> | undefined> {
  if (!instantServerOn()) return undefined;
  try {
    const L = await live();
    const d = L.liveGateDeps();
    if (!d) return undefined;
    const { instantGate } = await import("./stockMintFirstGate");
    const r = await instantGate(d, p);
    if (!r.ok) return { ok: false, reason: plainReason(r.reason) };
    const q = r.quote;
    return { ok: true, vault: q.vault, firmPx6: String(q.firmPx6), livePx6: String(q.livePx6), shares: String(q.shares), standardShares: String(q.standardShares), expiresAt: q.expiresAt };
  } catch (e) {
    log(`quote failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    return { ok: false, reason: plainReason("") };
  }
}

/** P1 confirm: the gate again, at confirm time. `refused` = answer 409 and build nothing. */
export async function instantConfirm(p: { ticker: string; usdcIn6: bigint; feeBps: number }): Promise<{ vault: string; decimals: number; q: ReturnType<typeof firmQuote> & { expiresAt: number } } | { refused: string }> {
  if (!instantServerOn()) return { refused: plainReason("") };
  try {
    const L = await live();
    const d = L.liveGateDeps();
    if (!d) return { refused: plainReason("") };
    const { instantGate } = await import("./stockMintFirstGate");
    const r = await instantGate(d, p);
    if (!r.ok) return { refused: plainReason(r.reason) };
    const v = d.vaultFor(p.ticker)!;
    return { vault: v.vault, decimals: v.decimals, q: r.quote };
  } catch (e) {
    log(`confirm gate failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    return { refused: plainReason("") };
  }
}

/** P1 confirm: the instant ledger row, saved before the answer leaves (the minter mints only against its payCalls). */
export async function instantRecord(p: { hash: string; ticker: string; vault: string; decimals: number; buyer: string; q: ReturnType<typeof firmQuote> & { expiresAt: number }; calls: SnCall[] }): Promise<InstantOnOrder> {
  const L = await live();
  const { newOrder } = await import("./stockMintFirstKeeper");
  // the wallet's own call shape ({contract_address, entry_point}) as starknet.js names it
  const payCalls = p.calls.map((c) => {
    const x = c as unknown as { contract_address?: string; contractAddress?: string; entry_point?: string; entrypoint?: string; calldata: (string | bigint | number)[] };
    return { contractAddress: String(x.contractAddress ?? x.contract_address), entrypoint: String(x.entrypoint ?? x.entry_point), calldata: x.calldata.map((v) => `0x${BigInt(v).toString(16)}`) };
  });
  const o = newOrder({ hash: p.hash, ticker: p.ticker, vault: p.vault, decimals: p.decimals, buyer: p.buyer, usdcIn6: p.q.usdcIn6, shares: p.q.shares, firmPx6: p.q.firmPx6, livePx6: p.q.livePx6, now: Date.now(), payCalls });
  await L.saveOrder(o);
  return { vault: p.vault, orderId: o.orderId, firmPx6: o.firmPx6, shares: o.shares, livePx6: o.livePx6, expiresAt: p.q.expiresAt, state: o.state };
}

/** P5: one route B pass over an instant buy (after stepBuy). Feeds the keeper what route B already proved:
 *  the buyer's payment tx (o.snTx: route B read it on Starknet), the box and its message, the delivery. Mutates only
 *  `o.instant`'s display fields. Never throws. */
export async function instantStep(o: { hash: string; state: string; box: string; snTx?: string; txs: Record<string, string>; instant?: InstantOnOrder }): Promise<void> {
  if (!o.instant || !instantServerOn() || !minterProcess()) return;
  try {
    const L = await live();
    const d = L.liveKeeperDeps((a) => L.alarm(a));
    if (!d) return;
    const K = await import("./stockMintFirstKeeper");
    let m = await d.load(o.hash);
    if (!m) return;
    if (o.snTx && (m.state === "quoted" || m.state === "paid")) m = (await K.onPaid(d, o.hash, o.snTx)) ?? m;
    if (o.txs.buy && !m.box) m = (await K.linkBacking(d, o.hash, o.box)) ?? m;
    if (o.state === "delivered" && m.delivered === undefined && o.txs.buy) {
      const got = await L.boughtSent(o.txs.buy, o.box);
      const px = await L.pxFor(m.ticker);
      if (got !== null && px !== null) m = (await K.onDelivered(d, o.hash, got, px)) ?? m;
    }
    o.instant = { ...o.instant, state: m.state, mintTx: m.mintTx, convertTx: m.convertTx };
  } catch (e) {
    log(`step ${o.hash.slice(0, 10)} failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  }
}

/** P5 keeper pass: retries what waits on its own (an owed mint whose backing landed, a convert the vault was short
 *  for). Throttled; never throws. */
let tickAt = 0, ticking = false;
export async function instantKeeperTick(halted: () => boolean): Promise<void> {
  if (!instantServerOn() || !minterProcess() || ticking || halted() || Date.now() - tickAt < 5_000) return;
  tickAt = Date.now(); ticking = true;
  try {
    const L = await live();
    const d = L.liveKeeperDeps((a) => L.alarm(a));
    if (!d) return;
    const K = await import("./stockMintFirstKeeper");
    for (const m of await L.openOrders()) {
      if (halted()) return;
      if (m.state === "backed") await K.convertOrder(d, m);
      else if (m.state === "owed" && m.delivered !== undefined) {
        const px = await L.pxFor(m.ticker);
        if (px !== null) await K.onDelivered(d, m.hash, BigInt(m.delivered), px);
      }
    }
  } catch (e) {
    log(`keeper tick failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  } finally { ticking = false; }
}

/** P6 watchdog: every 30 s at most; alarms go to route B's log line and webhook (one per key per 15 min). Never throws. */
let watchAt = 0, watching = false;
const lastSent = new Map<string, number>();
export async function instantWatch(): Promise<void> {
  if (!instantServerOn() || watching || Date.now() - watchAt < 30_000) return;
  watchAt = Date.now(); watching = true;
  try {
    const L = await live();
    const input = await L.liveWatchInput();
    if (!input) return;
    const { mintFirstWatch } = await import("./stockMintFirstWatch");
    const r = mintFirstWatch(input);
    for (const a of r.alarms) {
      const at = lastSent.get(a.key) ?? 0;
      if (Date.now() - at < 15 * 60_000) continue;
      lastSent.set(a.key, Date.now());
      await L.alarm({ key: a.key, level: a.level, text: a.text });
    }
  } catch (e) {
    log(`watch failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  } finally { watching = false; }
}

export { MF };
