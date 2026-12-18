// STARKPad bundle desk: "Fees & rewards" for the desk wallets (owner 2026-12-12: "for bundle wallets, we need to claim
// fees for them as well"). Pure and client-safe (no SDK, no env, no network): the catalog of what a desk wallet can
// claim on Starknet, the calls that claim it, the signing guard every claim passes before a desk key signs it, and
// the totals the desk shows. The reads and sends live in lib/client/bundle/starknetAdapter.ts (readClaims,
// claimRewards); the section in components/bundle/DeskClaims.tsx.
//
// What a STARKPad wallet can accrue, read from the site's own code (2026-12-12):
//   holder        STARKPad v2/v7/v8 token claim(): the holders' share of the launch's fees, streamed over 24 h, paid to
//                 the CALLER in the launch's quote (STRK, ETH or USDC). Read claimable(wallet) on the token.
//                 (lib/server/starknet/rewards.ts, components/starknet/ClaimAllRewards.tsx; the keeper's claim_for
//                 pushes the same rewards from $0.01 up, so a desk check can find some already paid.)
//   holderTokens  v8 token claim_tokens(): the token-denominated holder stream (anti-snipe proceeds). Dark until v8 is
//                 deployed (lib/starknet/v8.json is empty); read claimable_tokens(wallet).
//   community     curve pad claim(token, epoch, holder, weight, proof): a holder's share of a community snapshot
//                 (creator / LP fee share routed to holders). The proof is a public merkle proof from STARKPad's stored
//                 snapshot, checked on chain against the root the pad holds: no server signature.
//                 (lib/server/starknet/curve.ts communityInfo / planClaim, lib/starknet/curvePad.ts claimCall)
//   creator       creator fees, when a desk wallet is a launch's fee payee (lib/server/starknet/creatorFees.ts,
//                 GET /api/starknet/creator-fees): Launchy withdraw_creator_fees(token, self), Qubyt
//                 collect_fees(token) + claim_creator_fees(token, self), STARKPad locker collect(id) (pays the
//                 launch's receivers), graduated curve pad collect_lp_fees(token) (pays the lock beneficiary).
// Not claimable from the desk (NOT_FROM_DESK below): referral fees and points (STARKPad's books, paid by the owner),
// marketing / tax / platform payouts (they pay fixed receivers, never the caller), lock and vault fees (the lock owner).
import { hexFelt, snAddress } from "./encode";

export type ClaimKind = "holder" | "holderTokens" | "community" | "creator";
export const CLAIM_KINDS: readonly ClaimKind[] = ["holder", "holderTokens", "community", "creator"];
export const CLAIM_KIND_LABEL: Record<ClaimKind, string> = {
  holder: "Holder rewards",
  holderTokens: "Holder rewards (tokens)",
  community: "Community share",
  creator: "Creator fees",
};

export interface ClaimAsset { address: string; symbol: string; decimals: number }
export type ClaimCall = { contract_address: string; entry_point: string; calldata: string[] };
/** One claimable of one wallet. `raw` in the asset's units; `usd` / `strk` null when no price is known (shown "-"). */
export interface ClaimItem { kind: ClaimKind; asset: ClaimAsset; raw: bigint; usd: number | null; strk: bigint | null; calls: ClaimCall[]; note?: string }
/** A wallet's claimables. `unread`: kinds whose read did not answer for this wallet (unknown, never 0). */
export interface WalletClaims { address: string; items: ClaimItem[]; unread: ClaimKind[] }

/** Claimables a STARKPad wallet can accrue that the desk does NOT claim, and why (shown under the section). */
export const NOT_FROM_DESK: readonly { what: string; why: string }[] = [
  { what: "Referral fees", why: "credited in STARKPad's books and paid by the owner from the platform account (/api/starknet/referral ?owed). There is no on-chain claim a desk wallet can sign." },
  { what: "Trading points", why: "points have no token value; any payout is decided and sent by hand by the owner." },
  { what: "Marketing, tax and platform shares", why: "claim_marketing, claim_tax and the platform's share pay the launch's fixed receivers, never the wallet that calls them." },
  { what: "LP lock and vault fees", why: "claim_fees / collect_fees / withdraw are for the lock's owner only; desk wallets never own a lock." },
];

const key = (a: unknown): string => { try { return "0x" + BigInt(String(a)).toString(16); } catch { return ""; } };
const sameK = (a: unknown, b: unknown) => { const x = key(a); return !!x && x === key(b); };
const call = (to: string, ep: string, calldata: string[] = []): ClaimCall => ({ contract_address: hexFelt(BigInt(to)), entry_point: ep, calldata });

/** token.claim(): pays the caller its holder rewards. */
export const holderClaimCall = (token: string) => call(token, "claim");
/** v8 token.claim_tokens(): pays the caller its token-denominated holder rewards. */
export const holderTokensClaimCall = (token: string) => call(token, "claim_tokens");

/** A u256 view answer (low, high) as a bigint; null when the answer is not two felts. */
export function u256Answer(f: readonly string[] | null | undefined): bigint | null {
  if (!f || f.length < 2) return null;
  try { return BigInt(f[0]) + (BigInt(f[1]) << 128n); } catch { return null; }
}

/** What `raw` of `asset` is worth: USD at `usdPx` (USD per whole unit; 0/null = unknown) and STRK (exact for STRK, else
 *  via the STRK price). Never a guessed number: unknown prices give null. */
export function valueOf(raw: bigint, asset: ClaimAsset, usdPx: number | null | undefined, strkUsd: number | null | undefined, strk: string): { usd: number | null; strk: bigint | null } {
  const whole = Number(raw) / 10 ** asset.decimals;
  const isStrk = sameK(asset.address, strk);
  const px = isStrk ? (strkUsd && strkUsd > 0 ? strkUsd : usdPx) : usdPx;
  const usd = px && px > 0 ? whole * px : null;
  if (isStrk) return { usd, strk: raw };
  if (usd === null || !strkUsd || !(strkUsd > 0)) return { usd, strk: null };
  return { usd, strk: BigInt(Math.floor((usd / strkUsd) * 1e6)) * 10n ** 12n };
}

/** A creator-fees answer (GET /api/starknet/creator-fees) for `self` as claim items: one per asset the claim's dry run
 *  pays, sharing the claim's calls on the first item only (one transaction pays them all). [] when not a payee, nothing
 *  to claim, or the amounts are still being read (never guessed). */
export function creatorItems(
  f: { eligible?: boolean; call?: ClaimCall | null; pre?: ClaimCall[]; receive?: { address: string; symbol: string; decimals: number; raw: string; usd: number | null }[] | null; pending?: boolean; source?: string } | null | undefined,
  strkUsd: number | null | undefined, strk: string,
): ClaimItem[] {
  if (!f?.eligible || !f.call || f.pending || !f.receive) return [];
  const calls = [...(f.pre ?? []), f.call];
  const out: ClaimItem[] = [];
  for (const r of f.receive) {
    let raw: bigint;
    try { raw = BigInt(r.raw); } catch { continue; }
    if (raw <= 0n) continue;
    const asset = { address: snAddress(r.address) || r.address, symbol: r.symbol, decimals: r.decimals };
    const v = sameK(asset.address, strk) ? valueOf(raw, asset, null, strkUsd, strk) : { usd: r.usd, strk: r.usd !== null && strkUsd && strkUsd > 0 ? BigInt(Math.floor((r.usd / strkUsd) * 1e6)) * 10n ** 12n : null };
    out.push({ kind: "creator", asset, raw, usd: v.usd ?? r.usd ?? null, strk: v.strk, calls: out.length ? [] : calls, ...(f.source ? { note: f.source } : {}) });
  }
  return out;
}

/** Every call a wallet's claims send, in order, each distinct call once (a collect shared by two items is sent once). */
export function claimCallsOf(w: Pick<WalletClaims, "items">): ClaimCall[] {
  const seen = new Set<string>();
  const out: ClaimCall[] = [];
  for (const it of w.items) {
    if (it.raw <= 0n) continue;
    for (const c of it.calls) {
      const k = `${key(c.contract_address)}:${c.entry_point}:${c.calldata.map(key).join(",")}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
  }
  return out;
}

/** The contracts a desk claim may touch: the desk's token, STARKPad's curve pads and lockers, the Launchy factory and
 *  Qubyt's launchers (all from the app's own constants, never a server answer). */
export interface ClaimTargets { token: string; self: string; curvePads: readonly string[]; lockers: readonly string[]; launchy: string; qubyt: readonly string[] }

/**
 * The desk's signing guard for claims (a desk key signs nothing else here). Each call must be one of:
 *   token.claim() / token.claim_tokens()                 the desk's own token, no arguments (pays the caller)
 *   curvePad.claim(token, epoch, holder = self, ...)      a STARKPad curve pad, this token, this wallet
 *   curvePad.collect_lp_fees(token)                       a STARKPad curve pad, this token
 *   locker.collect(id)                                    a STARKPad locker (pays the launch's own receivers)
 *   launchy.withdraw_creator_fees(token, self)            paid to this wallet
 *   qubyt.collect_fees(token) / claim_creator_fees(token, self)
 * Anything else (a transfer, an approve, another recipient, another contract) is refused and nothing is sent.
 */
export function checkClaimCalls(calls: readonly ClaimCall[], t: ClaimTargets): { ok: true } | { ok: false; why: string } {
  if (!calls.length) return { ok: false, why: "nothing to claim" };
  const inList = (a: string, l: readonly string[]) => l.some((x) => sameK(x, a));
  const refuse = (c: ClaimCall, why: string) => ({ ok: false as const, why: `refused: ${String(c.entry_point).slice(0, 40)} ${why}. Nothing was sent` });
  for (const c of calls) {
    const to = c.contract_address, fn = String(c.entry_point), d = c.calldata ?? [];
    if (sameK(to, t.token) && (fn === "claim" || fn === "claim_tokens")) { if (d.length) return refuse(c, "with arguments"); continue; }
    if (inList(to, t.curvePads)) {
      if (fn === "claim") { if (d.length < 5 || !sameK(d[0], t.token) || !sameK(d[2], t.self)) return refuse(c, "for another token or another holder"); if (Number(BigInt(d[4])) !== d.length - 5) return refuse(c, "with a malformed proof"); continue; }
      if (fn === "collect_lp_fees") { if (d.length !== 1 || !sameK(d[0], t.token)) return refuse(c, "for another token"); continue; }
      return refuse(c, "on a curve pad");
    }
    if (inList(to, t.lockers) && fn === "collect") { if (d.length !== 1) return refuse(c, "with unexpected arguments"); continue; }
    if (sameK(to, t.launchy) && fn === "withdraw_creator_fees") { if (d.length !== 2 || !sameK(d[0], t.token) || !sameK(d[1], t.self)) return refuse(c, "paid to another wallet"); continue; }
    if (inList(to, t.qubyt)) {
      if (fn === "claim_creator_fees") { if (d.length !== 2 || !sameK(d[0], t.token) || !sameK(d[1], t.self)) return refuse(c, "paid to another wallet"); continue; }
      if (fn === "collect_fees") { if (d.length !== 1 || !sameK(d[0], t.token)) return refuse(c, "for another token"); continue; }
    }
    return refuse(c, "isn't a claim STARKPad knows");
  }
  return { ok: true };
}

/** Per kind: wallets with something, and the summed STRK / USD (null when any part of it is unpriced). */
export interface KindTotal { kind: ClaimKind; wallets: number; strk: bigint | null; usd: number | null; byAsset: { asset: ClaimAsset; raw: bigint }[] }
export interface ClaimSummary { kinds: KindTotal[]; strk: bigint | null; usd: number | null; withClaims: number; empty: number; unread: number }
export function claimSummary(ws: readonly WalletClaims[]): ClaimSummary {
  const kinds: KindTotal[] = [];
  let strk: bigint | null = 0n, usd: number | null = 0, withClaims = 0, empty = 0, unread = 0;
  for (const k of CLAIM_KINDS) {
    const t: KindTotal = { kind: k, wallets: 0, strk: 0n, usd: 0, byAsset: [] };
    for (const w of ws) {
      const its = w.items.filter((i) => i.kind === k && i.raw > 0n);
      if (!its.length) continue;
      t.wallets++;
      for (const i of its) {
        t.strk = t.strk === null || i.strk === null ? null : t.strk + i.strk;
        t.usd = t.usd === null || i.usd === null ? null : t.usd + i.usd;
        const a = t.byAsset.find((x) => sameK(x.asset.address, i.asset.address));
        if (a) a.raw += i.raw; else t.byAsset.push({ asset: i.asset, raw: i.raw });
      }
    }
    if (!t.wallets) continue;
    kinds.push(t);
    strk = strk === null || t.strk === null ? null : strk + t.strk;
    usd = usd === null || t.usd === null ? null : usd + t.usd;
  }
  for (const w of ws) {
    if (w.items.some((i) => i.raw > 0n)) withClaims++;
    else if (w.unread.length) unread++;
    else empty++;
  }
  return { kinds, strk: kinds.length ? strk : 0n, usd: kinds.length ? usd : 0, withClaims, empty, unread };
}

/** A wallet's row before anything is sent: null = it has a claim to send; else why it sits out (shown on its row). */
export function claimSkip(w: Pick<WalletClaims, "items" | "unread">): string | null {
  if (w.items.some((i) => i.raw > 0n && i.calls.length)) return null;
  if (w.unread.length) return `couldn't read ${w.unread.map((k) => CLAIM_KIND_LABEL[k].toLowerCase()).join(", ")}: nothing was sent`;
  return "nothing to claim: skipped";
}

/** What "Collect claimed STRK" sends per wallet: exactly the STRK each landed claim's receipt shows it received, never
 *  a balance read (the wallet's own STRK, kept for gas, stays). Wallets without a landed STRK amount are left out. */
export function collectClaimedLegs(legs: readonly { address: string; phase: string; received?: bigint }[]): { address: string; amount: bigint }[] {
  return legs.filter((l) => l.phase === "done" && typeof l.received === "bigint" && l.received > 0n).map((l) => ({ address: l.address, amount: l.received! }));
}

/** A community-claims answer (GET /api/starknet/curve?community=token&holder=self) as claim items, with each epoch's
 *  claim call built here (lib/starknet/curvePad.ts claimCall layout). Only claimable > 0 epochs. */
export function communityItems(
  j: { pad?: string; token?: string; claims?: ({ epoch: number; weight: string; claimable: string; proof: string[] } | null)[] } | null | undefined,
  self: string, quote: ClaimAsset, strkUsd: number | null | undefined, strk: string,
): ClaimItem[] {
  if (!j?.pad || !j.token) return [];
  const out: ClaimItem[] = [];
  for (const c of j.claims ?? []) {
    if (!c) continue;
    let raw: bigint, weight: bigint;
    try { raw = BigInt(c.claimable); weight = BigInt(c.weight); } catch { continue; }
    if (raw <= 0n || !Array.isArray(c.proof)) continue;
    const v = valueOf(raw, quote, null, strkUsd, strk);
    out.push({ kind: "community", asset: quote, raw, usd: v.usd, strk: v.strk, calls: [call(j.pad, "claim", [hexFelt(BigInt(j.token)), hexFelt(c.epoch), hexFelt(BigInt(self)), hexFelt(weight), hexFelt(c.proof.length), ...c.proof.map((x) => hexFelt(BigInt(x)))])], note: `epoch ${c.epoch}` });
  }
  return out;
}
