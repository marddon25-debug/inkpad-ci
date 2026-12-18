import "server-only";
// STARKPad trading points: the ledger (rules: lib/starknet/points.ts). A trade is counted only from its own receipt
// read here (success, sender = trader, the platform fee it paid); the browser only names the transaction hash
// (lib/client/starknetReferral.ts reportSnTrade), so a client can never claim points it did not pay for, nor credit
// anyone but the transaction's sender. One blob in the KV/file store (LOCAL_KV=1 on this host), bounded by the rules
// module; one claim per tx hash (expires after 2 days: a leg older than 30 minutes is refused anyway).
import { hash } from "starknet";
import { randomUUID } from "node:crypto";
import { kvClaim, kvClaimOwner, kvMutate, kvRead, kvUnclaim } from "../kv";
import { LAUNCH_QUOTES } from "@/lib/starknet/constants";
import { V2 } from "@/lib/starknet/v2";
import {
  addrKey, applyLeg, dayCap, emptyPoints, isSybil, pointsCsv, resetSeason, seasonResetTypedData, topCreators, tradeShape,
  walletView, weeklyBoard, type ApplyResult, type Move, type PointsState,
} from "@/lib/starknet/points";

export const POINTS_KEY = "starknet:points:v1";
export const pointsMark = (tx: string) => `starknet:points:tx:${tx}`;
const MARK_TTL_SEC = 2 * 86_400;
const TRANSFER = BigInt(hash.getSelectorFromName("Transfer"));
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const cap = () => dayCap(process.env.STARKPAD_POINTS_DAY_CAP);
const QUOTES = new Set(LAUNCH_QUOTES.map((q) => addrKey(q.address)));

export interface TxRead { sender: string; ok: boolean; moves: Move[]; /** ms; null = pre-confirmed (landing now) */ time: number | null }
export interface PointsDeps {
  readTx: (tx: string) => Promise<TxRead>;
  price: (token: string, decimals: number) => Promise<number>;
  platform: () => Set<string>;
  now: () => number;
}

/** ERC-20 Transfer events of a receipt (keyed and data-only layouts). */
export function receiptMoves(events: { from_address: string; keys: string[]; data: string[] }[]): Move[] {
  const out: Move[] = [];
  for (const e of events ?? []) {
    try {
      if (!e.keys?.length || BigInt(e.keys[0]) !== TRANSFER) continue;
      const [from, to, lo, hi] = e.keys.length >= 3 ? [e.keys[1], e.keys[2], e.data[0], e.data[1]] : [e.data[0], e.data[1], e.data[2], e.data[3]];
      if (from === undefined || to === undefined || lo === undefined) continue;
      out.push({ token: addrKey(e.from_address), from: addrKey(from), to: addrKey(to), amount: BigInt(lo) + (BigInt(hi ?? "0") << 128n) });
    } catch { /* not a token transfer */ }
  }
  return out;
}

const realDeps: PointsDeps = {
  async readTx(tx) {
    const { snRpc } = await import("./rpc");
    const [t, rc] = await Promise.all([
      snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: tx }),
      snRpc<{ execution_status?: string; block_number?: number; events: { from_address: string; keys: string[]; data: string[] }[] }>("starknet_getTransactionReceipt", { transaction_hash: tx }),
    ]);
    let time: number | null = null;
    if (typeof rc?.block_number === "number") {
      const b = await snRpc<{ timestamp?: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: rc.block_number } });
      const s = Number(b?.timestamp);
      if (!Number.isFinite(s) || s <= 0) throw bad("couldn't read the block time - try again", 503);
      time = s * 1000;
    }
    return { sender: addrKey(t?.sender_address), ok: rc?.execution_status === "SUCCEEDED", moves: receiptMoves(rc?.events ?? []), time };
  },
  async price(token, decimals) {
    const { quoteUsd } = await import("./prices");
    return quoteUsd(token, decimals);
  },
  platform: () => new Set([addrKey(V2.platformRecipient)].filter(Boolean)), // the real set (with the fee account) is platformSet's
  now: Date.now,
};

async function platformSet(deps: PointsDeps): Promise<Set<string>> {
  if (deps !== realDeps) return deps.platform();
  const { feeConfig } = await import("./fees");
  return new Set([addrKey(V2.platformRecipient), addrKey(feeConfig().starknet)].filter(Boolean));
}

export type RecordResult = { ok: boolean; reason?: string; points?: number; capped?: boolean };

/** Counts one landed STARKPad trade from its receipt. Anyone may report any hash: only its sender can earn from it. */
export async function recordPoints(txIn: unknown, deps: PointsDeps = realDeps): Promise<RecordResult> {
  const tx = addrKey(txIn);
  if (!tx) return { ok: false, reason: "bad transaction hash" };
  if (await kvClaimOwner(pointsMark(tx)).catch(() => null)) return { ok: true, reason: "already counted" };
  const t = await deps.readTx(tx);
  if (!t.ok) return { ok: false, reason: "not a successful transaction" };
  const trader = addrKey(t.sender);
  if (!trader) return { ok: false, reason: "no sender" };
  const plat = await platformSet(deps);
  if (plat.has(trader)) return { ok: false, reason: "platform accounts don't earn points" };
  if (isSybil(trader)) return { ok: false, reason: "this wallet is excluded from points" };
  const shape = tradeShape(t.moves, trader, QUOTES, plat);
  if (!shape.ok) return { ok: false, reason: shape.reason };
  let feeUsd = 0;
  for (const [token, raw] of Object.entries(shape.fees)) {
    const q = LAUNCH_QUOTES.find((x) => addrKey(x.address) === token);
    if (!q || raw <= 0n) continue;
    const px = await deps.price(q.address, q.decimals).catch(() => 0);
    // no price, no guess: nothing is marked, so a later report can still count it
    if (!(px > 0)) return { ok: false, reason: "price unavailable - try again" };
    feeUsd += (Number(raw) / 10 ** q.decimals) * px;
  }
  const now = deps.now();
  const time = t.time ?? now;
  const id = randomUUID();
  if (!(await kvClaim(pointsMark(tx), id, MARK_TTL_SEC))) return { ok: true, reason: "already counted" };
  try {
    const r = await kvMutate<PointsState, ApplyResult>(POINTS_KEY, () => emptyPoints(0), (s) => {
      const res = applyLeg(s, { trader, tx, t: time, subjects: shape.subjects, feeUsd }, cap(), now);
      // a round trip changes the state even though this leg earns nothing (the earlier leg is voided)
      return res.counted || res.reason.startsWith("round trip") ? { next: s, result: res } : { result: res };
    });
    if (!r.counted) {
      if (!r.reason.startsWith("round trip") && r.reason !== "already counted") await kvUnclaim(pointsMark(tx), id).catch(() => {});
      return { ok: false, reason: r.reason };
    }
    return { ok: true, points: r.points, capped: r.capped };
  } catch (e) {
    await kvUnclaim(pointsMark(tx), id).catch(() => {});
    throw e;
  }
}

async function state(): Promise<PointsState> {
  return (await kvRead<PointsState>(POINTS_KEY, emptyPoints())).v;
}

export async function pointsOf(wallet: unknown, now = Date.now()) {
  return walletView(await state(), String(wallet ?? ""), now, cap());
}

export async function pointsBoard(now = Date.now()) {
  const s = await state();
  return { season: s.season, seasonStart: s.seasonStart, board: weeklyBoard(s, now), prev: s.prev ?? null };
}

export async function pointsCsvExport(now = Date.now()): Promise<string> {
  return pointsCsv(await state(), now);
}

/** "Top creators this week" over STARKPad launches (fees their trades paid on STARKPad this week). */
export async function creatorsTop(now = Date.now()) {
  const { listLaunches } = await import("./launches");
  const launches = await listLaunches(200);
  return topCreators(await state(), launches.map((l) => ({ token: l.token, symbol: l.symbol, creator: l.creator })), now);
}

export interface ResetDeps { verify: (account: string, typed: unknown, sig: unknown) => Promise<boolean | "unreachable">; now: () => number }
const SKEW_MS = 10 * 60_000;
/** Starts a new season. Owner-only: signed by the platform account (V2.platformRecipient), like vetting and Soon. */
export async function resetPointsSeason(b: { season: unknown; at: unknown; signature: unknown }, deps?: ResetDeps): Promise<{ season: number }> {
  const d = deps ?? { verify: (await import("../communityVerify")).verifyStarknetTyped as ResetDeps["verify"], now: Date.now };
  const season = Number(b.season), at = Number(b.at);
  if (!Number.isSafeInteger(season) || season < 1) throw bad("bad season");
  if (!Number.isSafeInteger(at) || Math.abs(d.now() - at) > SKEW_MS) throw bad("your clock is out of sync - try again");
  const ok = await d.verify(V2.platformRecipient, seasonResetTypedData(season, at), b.signature);
  if (ok === "unreachable") throw bad("couldn't reach Starknet to check your signature - try again", 503);
  if (ok !== true) throw bad("only STARKPad's owner can reset the season", 403);
  const r = await kvMutate<PointsState, "ok" | "stale">(POINTS_KEY, () => emptyPoints(0), (s) => {
    // signed for THIS season and newer than the last reset: a signature can never be replayed
    if (s.season !== season || at <= s.resetAt) return { result: "stale" };
    return { next: resetSeason(s, at), result: "ok" };
  });
  if (r === "stale") throw bad("that reset is for an older season - reload and sign again", 409);
  return { season: season + 1 };
}
