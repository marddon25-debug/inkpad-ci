import "server-only";
import { STRK } from "../../starknet/constants";
import { hexFelt, sameAddress, snAddress, type SnCall } from "../../starknet/encode";
import { LAUNCHY_FACTORY } from "../../starknet/launchyFactory";
import { tokenMarket } from "./market";
import { rewardsInfo } from "./rewards";
import { snCall } from "./rpc";
import { simulateCalls, tokenDeltas } from "./sim";
import { marketUsd, tokenMeta } from "./tokens";
import { qubytTokens } from "./qubyt";
import { qubytClaimCall, qubytCollectCall, qubytCreatorOf } from "../../starknet/qubytSource";
import { collectLpFeesCall } from "../../starknet/curvePad";
import { readCurve } from "./curve";

/**
 * Creator fees of a token launched through the Launchy factory (its LP position NFT is held by the factory, which
 * pays the token's recorded creator its share of the pool fees and the rest to its own treasury). Read for one
 * account: whether it is the creator, what a claim would pay it now (the claim itself dry-run from that account, so
 * the amounts are exactly what lands), and the one call to sign: withdraw_creator_fees(token, recipient = account).
 * Measured 2026-12-06 on $STARKPAD: the creator wallet ran it five times in 11 h ($924 to the creator).
 * Qubyt launches (2026-12-06, same path): the launcher's get_launch(token) names the creator, and
 * claim_creator_fees(token, account) on that launcher pays it (one call, as Qubyt's own app sends it).
 */
export interface CreatorFees {
  token: string;
  /** "factory": the other pad's launch factory pays the creator (withdraw_creator_fees; the wire value never names that
   *  pad); "starkpad": a STARKPad v2 launch's locker pays its fee receivers on collect(id) (permissionless; the dry run
   *  from the account shows its share); "curve": a STARKPad bonding-curve launch (its creator fee is paid inside every
   *  trade; after graduation collect_lp_fees(token) pays the LP fees' creator side, permissionless, dry-run the same) */
  source?: "factory" | "starkpad" | "qubyt" | "curve";
  creator: string;
  eligible: boolean;
  /** what the claim pays the account, from its dry run; null when the dry run did not answer */
  receive: { address: string; symbol: string; decimals: number; raw: string; usd: number | null }[] | null;
  usd: number | null;
  call: SnCall | null;
  /** calls sent before `call` in the same transaction (Qubyt: collect_fees, so the pool's fees are owed first); the dry
   *  run covers them too */
  pre?: SnCall[];
  /** the creator is known but the claim's dry run has not answered yet: the card says so and asks again soon
   *  (amounts are never guessed; the claim button waits for them) */
  pending?: boolean;
  /** why there is nothing to claim by design (a curve launch before graduation: paid in every trade) */
  note?: string;
}

/** answered reads per token:account, kept 20 s */
const memo = new Map<string, { at: number; v: CreatorFees | null }>();
/** reads still running per token:account (one at a time: a read slower than the memo never piles up copies) */
const reading = new Map<string, { at: number; p: Promise<CreatorFees | null> }>();
/** per token:account, bumped by invalidateCreatorFees: a read started before a claim never lands in the memo after it */
const gen = new Map<string, number>();
/** A `fresh` ask re-reads unless the memo / running read is younger than this (a claim's card polls `fresh` every
 *  5 s until the amounts change: this bounds it to one dry run per 2 s per token:account). */
export const CREATOR_FEES_FRESH_FLOOR_MS = 2_000;

/**
 * Forget what is known of `token`'s creator fees for `account` (2026-12-07 audit M3: after a claim landed, the card's
 * re-read was answered from the 20 s memo with the PRE-claim amounts, so "Claim" came back live with the old numbers
 * and a second click paid nothing for gas). The memo, the last-good copy and any read already running are dropped.
 */
export function invalidateCreatorFees(tokenIn: unknown, accountIn: unknown): void {
  const token = snAddress(tokenIn), account = snAddress(accountIn);
  if (!token || !account) return;
  const k = `${token}:${account}`;
  memo.delete(k);
  last.delete(k);
  reading.delete(k);
  gen.set(k, (gen.get(k) ?? 0) + 1);
  cap(gen, 2_000);
}
/** last good answer per token:account, served when a fresh read misses its deadline */
const last = new Map<string, CreatorFees>();
/** The whole read answers within this (2026-12-06: under load it took 28-58 s, then 110 s+ = Cloudflare's 524). */
export const CREATOR_FEES_MS = 9_000;
/** How long a request waits for the claim's dry run before answering with the creator check alone (`pending`). */
export const CREATOR_FEES_QUICK_MS = 2_500;
const PRICE_MS = 2_500;

function boxed<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((ok) => { t = setTimeout(() => ok(fallback), ms); })]).finally(() => clearTimeout(t));
}
const cap = <K, V>(m: Map<K, V>, n: number) => { if (m.size > n) m.delete(m.keys().next().value!); };

/**
 * 2026-12-06 (owner: "fix the claim button for other users"): every creator but $STARKPAD's saw no card. The
 * answer waited for the whole read (creator check, the claim's dry run, a price for each asset it pays, the
 * launched token's market read cold) and a cold token missed the deadline on the live server every time (9.2 s,
 * `null`, so the card stayed hidden), while $STARKPAD's warm caches answered. Now the creator check (two reads,
 * kept per token) answers on its own: a creator sees the card at once, "reading" until the dry run's amounts land.
 */
export async function creatorFees(tokenIn: unknown, accountIn: unknown, opts: { fresh?: boolean } = {}): Promise<CreatorFees | null> {
  const token = snAddress(tokenIn), account = snAddress(accountIn);
  if (!token || !account) return null;
  const k = `${token}:${account}`;
  if (opts.fresh) {
    // after a claim: nothing read before it (older than the floor) answers
    const floor = Date.now() - CREATOR_FEES_FRESH_FLOOR_MS;
    const m = memo.get(k), r = reading.get(k);
    if ((m && m.at < floor) || (r && r.at < floor) || (!m && !r)) invalidateCreatorFees(token, account);
  }
  const hit = memo.get(k);
  if (hit && Date.now() - hit.at < 20_000) return hit.v;
  let fresh = reading.get(k)?.p;
  if (!fresh) {
    const g = gen.get(k) ?? 0;
    const p: Promise<CreatorFees | null> = read(token, account)
      .then((v) => {
        if ((gen.get(k) ?? 0) === g) {
          memo.set(k, { at: Date.now(), v });
          cap(memo, 2_000);
          if (v) (last.set(k, v), cap(last, 2_000));
        }
        return v;
      })
      .finally(() => { if (reading.get(k)?.p === p) reading.delete(k); });
    fresh = p;
    reading.set(k, { at: Date.now(), p });
    p.catch(() => {});
  }
  const quick = await boxed(fresh, CREATOR_FEES_QUICK_MS, undefined);
  if (quick !== undefined) return quick;
  // The dry run is still running: the creator check alone, when it is in (amounts "reading", never guessed).
  const t = await boxed(targetOf(token), CREATOR_FEES_MS - CREATOR_FEES_QUICK_MS, undefined);
  if (t === undefined) return last.get(k) ?? null; // not even that: the last good answer, else unknown (card hidden)
  if (!t) return null; // not a factory, Qubyt, STARKPad v2 or curve launch
  if (!isPayee(t, account)) return { token, source: t.source, creator: t.creator, eligible: false, receive: null, usd: null, call: null };
  // nothing to claim by design (a curve launch before graduation): said so, never "reading"
  if (!t.call(account)) return { token, source: t.source, creator: t.creator, eligible: true, receive: [], usd: 0, call: null, ...(t.note ? { note: t.note } : {}) };
  return { token, source: t.source, creator: t.creator, eligible: true, receive: null, usd: null, call: t.call(account), ...(t.pre ? { pre: t.pre } : {}), pending: true };
}

const claimCall = (token: string, account: string): SnCall => ({ contract_address: hexFelt(BigInt(LAUNCHY_FACTORY)), entry_point: "withdraw_creator_fees", calldata: [hexFelt(BigInt(token)), hexFelt(BigInt(account))] });

/** Who a token's creator fees are paid to, and the one call that pays them. */
interface Target { source: "factory" | "starkpad" | "qubyt" | "curve"; creator: string; payees: string[]; call: (account: string) => SnCall | null; pre?: SnCall[]; note?: string }
const isPayee = (t: Target, account: string) => t.payees.some((p) => sameAddress(p, account));
/** Launchy: the factory's recorded creator (fixed at launch: kept for good). STARKPad v2: the locker's receivers
 *  (a v5 locker's admin can change them: kept 60 s). null = neither. */
const targets = new Map<string, { at: number; p: Promise<Target | null> }>();
function targetOf(token: string): Promise<Target | null> {
  const hit = targets.get(token);
  if (hit && (Date.now() - hit.at < 60_000)) return hit.p;
  const p = (async (): Promise<Target | null> => {
    const isMeme = await snCall(LAUNCHY_FACTORY, "is_memecoin", [token]);
    if (BigInt(isMeme[0] ?? "0x0") === 1n) {
      const creator = snAddress((await snCall(LAUNCHY_FACTORY, "creator", [token]))[0]);
      return { source: "factory", creator, payees: [creator], call: (account) => claimCall(token, account) };
    }
    // A Qubyt launch (only tokens on its markets list: no extra chain read for any other token): the launcher's own
    // record names the creator (it can be changed there, so kept 60 s like a STARKPad receiver).
    const q = (await qubytTokens().catch(() => [])).find((t) => sameAddress(t.token, token));
    if (q) {
      const creator = qubytCreatorOf(await snCall(q.launcher, "get_launch", [token]), token);
      if (!creator) return null;
      return { source: "qubyt", creator, payees: [creator], call: (account) => qubytClaimCall(q.launcher, token, account), pre: [qubytCollectCall(q.launcher, token)] };
    }
    const info = await rewardsInfo(token);
    if (!info) return curveTarget(token);
    const sh = info.shares;
    // the creator's share (unless routed to the holders) and the tax receiver's (a taxed launch, unless community)
    const payees = [...(!sh.creatorCommunity ? [sh.creator] : []), ...(info.tax.bps > 0 && !sh.taxCommunity ? [sh.taxReceiver] : [])].filter((a) => a && !/^0x0*$/.test(a));
    const collect = info.calls.collect[0];
    return { source: "starkpad", creator: sh.creator || info.creator, payees, call: () => collect };
  })();
  const at = Date.now();
  targets.set(token, { at, p });
  p.then((t) => { if (t?.source === "factory") targets.set(token, { at: Infinity, p }); }, () => { if (targets.get(token)?.p === p) targets.delete(token); });
  if (targets.size > 5_000) targets.delete(targets.keys().next().value!);
  return p;
}

/** A STARKPad bonding-curve launch (any pad version): before graduation the creator fee is paid inside every trade, so
 *  there is nothing to claim (the creator sees why); after it, collect_lp_fees(token) pays the LP fees' creator side to
 *  the launch's lock beneficiary (the creator unless STARKPad pinned another; the holders in community mode). */
async function curveTarget(token: string): Promise<Target | null> {
  const c = await readCurve(token).catch(() => null);
  if (!c) return null;
  const r = c.receivers;
  if (!c.curve.migrated) return { source: "curve", creator: r.creator, payees: r.creatorCommunity ? [] : [r.creator], call: () => null, note: "Paid to your wallet in every trade until graduation. Nothing to claim." };
  return { source: "curve", creator: r.creator, payees: r.lpCommunity ? [] : [r.lockBeneficiary], call: () => collectLpFeesCall(c.pad, token) };
}

async function read(token: string, account: string): Promise<CreatorFees | null> {
  const t = await targetOf(token);
  if (!t) return null; // neither a Launchy-factory launch nor a STARKPad v2 launch
  const creator = t.creator, source = t.source;
  const eligible = isPayee(t, account);
  if (!eligible) return { token, source, creator, eligible, receive: null, usd: null, call: null };
  const call = t.call(account);
  if (!call) return { token, source, creator, eligible, receive: [], usd: 0, call: null, ...(t.note ? { note: t.note } : {}) };
  let receive: CreatorFees["receive"] = null;
  try {
    const sim = await simulateCalls(account, [...(t.pre ?? []), call]);
    if (sim.ok) {
      const d = tokenDeltas(sim.events ?? [], account);
      // each asset priced at the same time (one after another, a cold token's price alone could take 5 s)
      receive = await Promise.all([...d].filter(([, raw]) => raw > 0n).map(async ([addr, raw]) => {
        const meta = await boxed(tokenMeta(addr), PRICE_MS, null);
        const decimals = meta?.decimals ?? 18;
        // a major (STRK) at its quote price; the launched token at its main pool's mid, the token page's number
        // (2026-12-07 audit H1: one whole $STARKPAD quoted into USDC read 22% under the page), else the market reader's
        const px = (await boxed(marketUsd(addr, decimals), PRICE_MS, 0)) || (await boxed(tokenMarket(snAddress(addr)).then((m) => m?.priceUsd ?? 0), PRICE_MS, 0));
        return { address: snAddress(addr), symbol: meta?.symbol ?? "token", decimals, raw: raw.toString(), usd: px > 0 ? (Number(raw) / 10 ** decimals) * px : null };
      }));
      // STRK last, the token first (how the page reads it: "X TOKEN + Y STRK")
      receive.sort((a, b) => Number(sameAddress(a.address, STRK.address)) - Number(sameAddress(b.address, STRK.address)));
    }
  } catch {
    receive = null; // e.g. an undeployed account: the card still offers the claim, amounts "-"
  }
  const usd = receive && receive.length && receive.every((r) => r.usd !== null) ? receive.reduce((s, r) => s + (r.usd ?? 0), 0) : receive && !receive.length ? 0 : null;
  return { token, source, creator, eligible, receive, usd, call, ...(t.pre ? { pre: t.pre } : {}) };
}
