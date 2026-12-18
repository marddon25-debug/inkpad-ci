// COLLECT EVERYTHING (owner 2026-11-09: "i need to claim all fees and everything and balance in each of the wallets"):
// every wallet of every Elysium bundle this browser ran, in three steps, each ONE burst through ElysPad's relay:
//   1. claims: every fee each wallet is owed on every launch (creator fees from a hook's ledger, holder dividends from a
//      RewardsVault or a Boxa hook, Volta tax from its escrow), all wallets' claim txs signed up front and sent together;
//   2. optional sell: each bundle token's holders sell what they hold (the bundle's own sell burst, its 1% fee);
//   3. sweep: every token left and all HYPE back to the owner's wallet, each wallet keeping only the gas of its own
//      transfers (lib/client/bundle/evmAdapter.ts sweepBurst `exact`).
// The sweep reads balances only after the claims (and sells) LANDED, so it moves the exact amounts; that is why the steps
// are separate bursts. Each wallet stands or falls alone and is reported in words. The pieces that touch the chain come
// in as functions (the page passes the real adapter and claimBurst; the fork proof passes the same ones; the unit test
// stubs them). No "@/" runtime imports (the fork proof loads it).
import { erc20Abi, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { LegResult } from "@/lib/bundle/adapter";
import { claimTxsOf, type OwedWallet } from "./bundleClaims";
import { holderClaimCalls, type HolderOwed, type HolderRewards } from "./holderRewards";
import { voltaWithdrawTx, type VoltaFees } from "./voltaFees";

export const ELYSIUM_MC3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** Elysium's wrapped HYPE: a claim that paid it and wasn't unwrapped is swept as a token. */
export const ELYSIUM_WHYPE_ADDR: Address = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";
const MC3_BAL = parseAbi(["function getEthBalance(address) view returns (uint256)"]);

export type CollectWallet = { address: Address; secret: Hex };
export type Holding = { address: Address; hype: bigint; tokens: Record<string, bigint>; ok: boolean };
type Tx = { to: Address; data: Hex; value: bigint; gas?: bigint };
/** One wallet's claims on one launch, and what they pay it (HYPE wei; tokens by lower-case address). */
export type ClaimRow = { address: Address; secret: Hex; txs: readonly Tx[]; hype: bigint; tokens?: Record<string, bigint> };
export type ClaimResult = { ok: Address[]; failed: { address: Address; error: unknown }[] };

/** Every wallet's HYPE and each token's balance, in as few reads as Multicall3 allows (`ok: false` = unread, never a
 *  fake 0). */
export async function readHoldings(p: PublicClient, wallets: readonly { address: Address }[], tokens: readonly Address[]): Promise<Holding[]> {
  if (!wallets.length) return [];
  const toks = [...new Set(tokens.map((t) => t.toLowerCase()))].map((t) => getAddress(t));
  const per = 1 + toks.length;
  const contracts = wallets.flatMap((w) => [
    { address: ELYSIUM_MC3, abi: MC3_BAL, functionName: "getEthBalance", args: [w.address] } as const,
    ...toks.map((t) => ({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [w.address] }) as const),
  ]);
  const res = (await p.multicall({ contracts: contracts as never, allowFailure: true, multicallAddress: ELYSIUM_MC3, batchSize: 8_192 })) as unknown as { status: string; result?: unknown }[];
  return wallets.map((w, i) => {
    const row = res.slice(i * per, (i + 1) * per) as { status: string; result?: unknown }[];
    const tokensOf: Record<string, bigint> = {};
    toks.forEach((t, k) => { const r = row[1 + k]; if (r?.status === "success" && (r.result as bigint) > 0n) tokensOf[t.toLowerCase()] = r.result as bigint; });
    const ok = row.every((r) => r?.status === "success");
    return { address: getAddress(w.address), hype: row[0]?.status === "success" ? (row[0].result as bigint) : 0n, tokens: tokensOf, ok };
  });
}

/** One launch's claims as rows (one per wallet per kind) with what each pays: holder rewards (vault: claim + unwrap;
 *  Boxa: claimRewards to the holder), the hook ledger's creator fees (HYPE and the token), Volta's escrowed tax. */
export function launchClaimRows(l: { token: Address; hr: HolderRewards | null; rewards: readonly HolderOwed[]; hook: Address | null; fees: readonly OwedWallet[]; volta: { v: VoltaFees; rows: readonly { address: Address; secret: Hex; amount: bigint }[] } | null }): ClaimRow[] {
  return [
    ...(l.hr ? l.rewards.map((r) => ({ address: r.address, secret: r.secret, txs: holderClaimCalls(l.hr!, r.amount, r.address).map((c) => ({ to: c.to, data: c.data, value: 0n, gas: c.gas })), hype: r.amount })) : []),
    ...(l.hook ? l.fees.map((f) => ({ address: f.address, secret: f.secret, txs: claimTxsOf(f, l.hook!, l.token), hype: f.hype, tokens: f.token > 0n ? { [l.token.toLowerCase()]: f.token } : {} })) : []),
    ...(l.volta ? l.volta.rows.map((w) => ({ address: w.address, secret: w.secret, txs: [voltaWithdrawTx(l.volta!.v, w.address)], hype: w.amount })) : []),
  ];
}

/** One row per wallet: its claim txs on every launch in order, and what they pay it in all. */
export function mergeClaims(rows: readonly ClaimRow[]): ClaimRow[] {
  const by = new Map<string, { address: Address; secret: Hex; txs: Tx[]; hype: bigint; tokens: Record<string, bigint> }>();
  for (const r of rows) {
    if (!r.txs.length) continue;
    const k = r.address.toLowerCase();
    const m = by.get(k) ?? { address: getAddress(r.address), secret: r.secret, txs: [], hype: 0n, tokens: {} };
    m.txs.push(...r.txs);
    m.hype += r.hype;
    for (const [t, v] of Object.entries(r.tokens ?? {})) m.tokens[t.toLowerCase()] = (m.tokens[t.toLowerCase()] ?? 0n) + v;
    by.set(k, m);
  }
  return [...by.values()];
}

export type WalletOutcome = {
  address: Address;
  /** claimed (landed): HYPE and tokens; or why the claim failed */
  claimed: bigint; claimedTokens: Record<string, bigint>; claimError?: unknown;
  /** per token sold (sell mode): landed, or why not */
  sold: { token: Address; amount: bigint; ok: boolean; note?: string }[];
  /** sent to the owner (landed): HYPE and tokens; or why the sweep failed; `note`: something it kept and why */
  sweptHype: bigint; sweptTokens: Record<string, bigint>; sweepError?: string; note?: string;
};
export type CollectReport = { rows: WalletOutcome[]; claimedHype: bigint; sweptHype: bigint; sweptTokens: Record<string, bigint>; failed: number };

export type SellFn = (p: { token: string; side: "sell"; legs: { wallet: { address: string; secret: string }; amount: bigint }[]; feeBps: number; referrer?: string | null }) => Promise<LegResult[]>;
export type SweepFn = (p: { token: string; tokens: string[]; to: string; wallets: { address: string; secret: string }[]; exact: true }) => Promise<LegResult[]>;

/** Runs the three steps (see the header). `claims`: every wallet's claim rows on every launch (merged here into one burst).
 *  `holdings`: a fresh read, used after the claims for the sell step. */
export async function collectEverything(o: {
  to: Address; wallets: readonly CollectWallet[]; tokens: readonly Address[]; claims: readonly ClaimRow[];
  sell: boolean; feeBps: number; referrer?: string | null;
  claim: (items: { address: Address; secret: Hex; txs: readonly Tx[] }[]) => Promise<ClaimResult>;
  holdings: (wallets: readonly CollectWallet[], tokens: readonly Address[]) => Promise<Holding[]>;
  trade: SellFn; sweep: SweepFn; onStep?: (s: string) => void;
}): Promise<CollectReport> {
  const out = new Map<string, WalletOutcome>();
  const rowOf = (a: string): WalletOutcome => {
    const k = a.toLowerCase();
    let r = out.get(k);
    if (!r) { r = { address: getAddress(a), claimed: 0n, claimedTokens: {}, sold: [], sweptHype: 0n, sweptTokens: {} }; out.set(k, r); }
    return r;
  };
  for (const w of o.wallets) rowOf(w.address);
  // 1) every claim of every wallet, one burst
  const merged = mergeClaims(o.claims);
  if (merged.length) {
    o.onStep?.(`Claiming for ${merged.length} wallet${merged.length === 1 ? "" : "s"} (one burst)…`);
    const r = await o.claim(merged.map(({ address, secret, txs }) => ({ address, secret, txs })));
    const ok = new Set(r.ok.map((a) => a.toLowerCase()));
    for (const m of merged) {
      const row = rowOf(m.address);
      if (ok.has(m.address.toLowerCase())) { row.claimed = m.hype; row.claimedTokens = { ...m.tokens }; }
    }
    for (const f of r.failed) rowOf(f.address).claimError = f.error;
  }
  // 2) sell what each wallet holds, token by token (the bundle's sell burst and fee)
  if (o.sell && o.tokens.length) {
    o.onStep?.("Reading what each wallet holds…");
    const held = await o.holdings(o.wallets, o.tokens);
    const secretOf = new Map(o.wallets.map((w) => [w.address.toLowerCase(), w.secret]));
    for (const t of o.tokens) {
      const legs = held.flatMap((h) => {
        const amt = h.tokens[t.toLowerCase()] ?? 0n;
        const secret = secretOf.get(h.address.toLowerCase());
        return amt > 0n && secret ? [{ wallet: { address: h.address, secret }, amount: amt }] : [];
      });
      if (!legs.length) continue;
      o.onStep?.(`Selling ${t.slice(0, 8)}… from ${legs.length} wallet${legs.length === 1 ? "" : "s"}…`);
      const res = await o.trade({ token: t, side: "sell", legs, feeBps: o.feeBps, referrer: o.referrer }).catch((e) => legs.map((l) => ({ address: l.wallet.address, phase: "failed" as const, note: e instanceof Error ? e.message : String(e) })));
      res.forEach((s, k) => {
        const l = legs[k];
        if (!l) return;
        rowOf(l.wallet.address).sold.push({ token: getAddress(t), amount: l.amount, ok: s.phase === "done", ...(s.phase !== "done" && s.note ? { note: s.note } : {}) });
      });
    }
  }
  // 3) every token left and all HYPE home, one burst (each wallet keeps only its transfers' gas)
  o.onStep?.(`Sweeping ${o.wallets.length} wallet${o.wallets.length === 1 ? "" : "s"} to your wallet (one burst)…`);
  const tokens = [...new Set([...o.tokens, ELYSIUM_WHYPE_ADDR].map((t) => t.toLowerCase()))];
  const sw = o.wallets.length ? await o.sweep({ token: tokens[0], tokens, to: o.to, wallets: o.wallets.map(({ address, secret }) => ({ address, secret })), exact: true }) : [];
  sw.forEach((s, k) => {
    const w = o.wallets[k];
    if (!w) return;
    const row = rowOf(w.address);
    if (s.phase === "done") { row.sweptHype = s.moved?.native ?? 0n; row.sweptTokens = { ...(s.moved?.tokens ?? {}) }; if (s.note) row.note = s.note; }
    else if (s.phase === "failed") row.sweepError = s.note ?? "failed";
    else if (s.note && s.note !== "empty") row.note = s.note;
  });
  const rows = [...out.values()];
  const sweptTokens: Record<string, bigint> = {};
  for (const r of rows) for (const [t, v] of Object.entries(r.sweptTokens)) sweptTokens[t] = (sweptTokens[t] ?? 0n) + v;
  return {
    rows,
    claimedHype: rows.reduce((s, r) => s + r.claimed, 0n),
    sweptHype: rows.reduce((s, r) => s + r.sweptHype, 0n),
    sweptTokens,
    failed: rows.filter((r) => r.claimError || r.sweepError || r.sold.some((x) => !x.ok)).length,
  };
}
