import "server-only";
// STARKPad staged launch access, server half (rules: lib/starknet/launchStage.ts). One record per launch
// (starknet:launch-stage:v1:<token>) plus a small "hidden" list (every launch not yet public) that the board, token list
// and sitemap filter by. Only the launch's creator moves its stage (SNIP-12 signature). Flag-dark: with
// NEXT_PUBLIC_STARKPAD_STAGED unset nothing is written and nothing is hidden.
// Not enforcement on chain: the pool is public once the launch lands (see the design note 2026-12-16).
import { kvMutate, kvRead } from "../kv";
import { HIDDEN_TOKENS } from "./external";
import { verifyStarknetTyped } from "../communityVerify";
import { V2 } from "../../starknet/v2";
import {
  STAGE_CLOCK_SKEW, buyRefusal, curveStagedAt, curveStagedFrom, meetsStageMin, isStage, stageKey, stageOf, stagedOn, stageTypedData, stepProblem,
  type LaunchStage,
} from "../../starknet/launchStage";

export interface StageRecord { stage: LaunchStage; creator: string; at: number }
const recKey = (t: string) => `starknet:launch-stage:v1:${t}`;
const HIDDEN_KEY = "starknet:launch-stage:hidden:v1";
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** external.ts HIDDEN_TOKENS as stageKey()s. */
export const ownerHidden = (): string[] => HIDDEN_TOKENS.map(stageKey).filter(Boolean);

let hiddenMemo: { at: number; v: Set<string> } | null = null;
const HIDDEN_MS = 5_000;

/** Launches not yet public (stageKey form). Empty with the flag off. A failed read hides nothing new but keeps the last
 *  copy (a hidden launch must not pop onto the board because the store hiccuped). */
export async function hiddenLaunches(): Promise<Set<string>> {
  // the owner's hidden tokens (external.ts HIDDEN_TOKENS: off every list, their pages say "no longer listed") are in it too
  if (!stagedOn()) return new Set(ownerHidden());
  if (hiddenMemo && Date.now() - hiddenMemo.at < HIDDEN_MS) return hiddenMemo.v;
  const got = await kvRead<string[]>(HIDDEN_KEY, []).catch(() => ({ v: [] as string[], read: false }));
  if (!got.read && hiddenMemo) return hiddenMemo.v;
  if (!got.read) return new Set(ownerHidden());
  const v = new Set([...(got.v ?? []).map(stageKey).filter(Boolean), ...ownerHidden()]);
  hiddenMemo = { at: Date.now(), v };
  return v;
}

export async function readStage(token: unknown): Promise<StageRecord | null> {
  const t = stageKey(token);
  if (!t) return null;
  const got = await kvRead<StageRecord | null>(recKey(t), null);
  if (!got.read) throw bad("couldn't read this launch's stage - try again", 503);
  return got.v && isStage(got.v.stage) ? got.v : null;
}

/** The stage now: its record, else public. Flag off = public. */
export async function launchStage(token: unknown): Promise<LaunchStage> {
  if (!stagedOn()) return "public";
  return stageOf(await readStage(token));
}

/** A launch just listed starts "dev" (flag on only; written only if absent, so a re-listing never closes it again). */
export async function initStage(token: string, creator: string, now = Date.now()): Promise<void> {
  if (!stagedOn()) return;
  const t = stageKey(token);
  if (!t) return;
  const wrote = await kvMutate<StageRecord | null, boolean>(recKey(t), () => null, (cur) =>
    cur ? { result: false } : { next: { stage: "dev", creator: stageKey(creator), at: now }, result: true });
  if (!wrote) return;
  await kvMutate<string[], null>(HIDDEN_KEY, () => [], (cur) => (cur.includes(t) ? { result: null } : { next: [...cur, t].slice(-5_000), result: null }));
  hiddenMemo = null;
}

/**
 * Moves a launch one stage on. Only its creator (or STARKPad's owner, V2.platformRecipient): the creator's account must accept the SNIP-12 signature over
 * (token, stage, at), within the clock window and newer than the last move. `creator` comes from the launch record.
 */
export async function setStage(r: { token: unknown; stage: unknown; at: unknown; signature: unknown }, creator: string): Promise<StageRecord> {
  if (!stagedOn()) throw bad("staged launches are off", 404);
  const t = stageKey(r.token);
  if (!t) throw bad("not a token address");
  if (!isStage(r.stage)) throw bad("unknown stage");
  const to = r.stage;
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > STAGE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  const cur = await readStage(t);
  const from = stageOf(cur);
  const why = stepProblem(from, to);
  if (why) throw bad(why, 409);
  if (from === to) return cur ?? { stage: to, creator: stageKey(creator), at };
  if (cur && at <= cur.at) throw bad("that request is older than the last change");
  // the creator, or STARKPad's owner (V2.platformRecipient, the KYC signer): the owner can open any launch
  const typed = stageTypedData(t, to, at);
  let ok = await verifyStarknetTyped(creator, typed, r.signature);
  if (ok !== true && stageKey(V2.platformRecipient) !== stageKey(creator)) {
    const owner = await verifyStarknetTyped(V2.platformRecipient, typed, r.signature);
    if (owner === true || ok !== "unreachable") ok = owner;
  }
  if (ok === "unreachable") throw bad("couldn't reach Starknet to check your signature - try again", 503);
  if (!ok) throw bad("only the creator's wallet or STARKPad's owner can open this launch", 403);
  let saved: StageRecord | null = null;
  await kvMutate<StageRecord | null, null>(recKey(t), () => null, (c) => {
    const f = stageOf(c);
    if (stepProblem(f, to) || f === to || (c && at <= c.at)) return { result: null };
    saved = { stage: to, creator: stageKey(creator), at };
    return { next: saved, result: null };
  });
  if (!saved) throw bad("this launch's stage just changed - reload", 409);
  if (to === "public") {
    await kvMutate<string[], null>(HIDDEN_KEY, () => [], (c) => (c.includes(t) ? { next: c.filter((x) => x !== t), result: null } : { result: null }));
  }
  hiddenMemo = null;
  return saved;
}

/** $STARKPAD holder at the holders-stage minimum (5,000,000). null = the read failed (callers refuse). */
export async function holderAtMin(wallet: unknown): Promise<boolean | null> {
  const { starkpadBalance } = await import("./holder");
  const b = await starkpadBalance(wallet);
  return b === null ? null : meetsStageMin(b);
}

/**
 * "" when `taker` may get a buy plan for `buyToken`, else why not. Only launches with a non-public stage record are
 * gated (one memoized hidden-list read for every other token). Selling is never gated.
 */
export async function stageBuyRefusal(buyToken: unknown, taker: unknown): Promise<string> {
  const t = stageKey(buyToken);
  if (!t || !(await hiddenLaunches()).has(t)) return "";
  const rec = await readStage(t);
  const stage = stageOf(rec);
  if (stage === "public") return "";
  const holder = stage === "holders" ? await holderAtMin(taker) : false;
  return buyRefusal(stage, taker, rec?.creator, holder);
}

/** Holders-stage launches a holder wallet may see (the shared board never lists them). [] for anyone else. */
export async function holderLaunches(wallet: unknown): Promise<string[]> {
  if (!stagedOn() || (await holderAtMin(wallet)) !== true) return [];
  const hidden = [...(await hiddenLaunches())];
  const recs = await Promise.all(hidden.slice(-200).map((t) => readStage(t).catch(() => null)));
  return hidden.slice(-200).filter((_, i) => recs[i]?.stage === "holders");
}

// ── Bonding-curve launches (2026-12-16) ─────────────────────────────────────────────────────────────────────────────
// Curve launches are read from the chain (curveIndex), not registered, so a launch is staged when the index first shows
// it: only launches created at or after STARKPAD_CURVE_STAGED_FROM (unix seconds, set at release). Unset = curve launches
// are never staged (every one stays public). Older curve launches are never closed by this.
const curveSynced = new Set<string>();

/** Starts "dev" (written only if absent) for every curve launch created since the cutoff. Each token once per process. */
export async function syncCurveStages(entries: readonly { token: string; creator: string; createdAt: number }[]): Promise<void> {
  const from = curveStagedFrom();
  if (!stagedOn() || from === null) return;
  for (const e of entries) {
    const t = stageKey(e.token);
    if (!t || curveSynced.has(t) || !curveStagedAt(e.createdAt, from)) continue;
    await initStage(t, e.creator);
    curveSynced.add(t);
    if (curveSynced.size > 5_000) curveSynced.delete(curveSynced.values().next().value!);
  }
}

/** A launch the stage API can act on: a pool launch (the registry) or a bonding-curve launch (the curve index), with
 *  the fields the API reads. null = neither. (Dynamic imports: launches.ts and curve.ts import this module.) */
export async function stagedLaunch(token: unknown): Promise<{ token: string; creator: string; symbol: string; name: string; createdAt: number; profile?: { image?: string } } | null> {
  const t = stageKey(token);
  if (!t) return null;
  const pool = await (await import("./launches")).getLaunch(t).catch(() => null);
  if (pool) return pool;
  const e = (await (await import("./curve")).curveIndex().catch(() => [])).find((x) => stageKey(x.token) === t);
  return e ? { token: e.token, creator: e.creator, symbol: e.symbol, name: e.name, createdAt: e.createdAt > 1e12 ? e.createdAt : e.createdAt * 1000 } : null;
}
