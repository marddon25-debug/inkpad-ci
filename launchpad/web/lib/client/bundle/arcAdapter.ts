"use client";
// THE REFERENCE BundleAdapter (lib/bundle/adapter.ts): Arc, wrapping the bundle engine (lib/client/arcWalletBundle.ts).
// Other chain groups implement the same interface against their own clients; this file shows what each method must do.
import { getAddress, type Address, type Hex } from "viem";
import type { BundleAdapter, BundleWallet, LegResult, WalletBalances } from "@/lib/bundle/adapter";
import { arcSpec } from "@/lib/bundle/specs/arc";
import { deriveLaunchWalletsAsync } from "@/lib/client/bundleDerive";
import { readBundlePositions, resolvePastedToken, runLegsBulk, sweepBundle, type LegState } from "@/lib/client/arcWalletBundle";
import { fundSameChain } from "@/lib/client/bundleFund";

/** The engine's leg states in the adapter's named states. */
export function toLegResult(s: LegState): LegResult {
  const phase = s.phase === "done" ? "done" : s.phase === "failed" ? "failed" : s.phase === "skipped" ? "skipped" : s.phase === "idle" ? "queued" : "sent";
  return { address: s.address, phase, note: s.note, hash: s.hash, block: s.block };
}
const map = (cb?: (s: LegResult[]) => void) => (cb ? (st: LegState[]) => cb(st.map(toLegResult)) : undefined);
const w = (x: BundleWallet) => ({ address: getAddress(x.address), secret: x.secret as Hex });

export const arcAdapter: BundleAdapter = {
  ...arcSpec,
  async deriveWallets(seed, token, from, to) {
    return (await deriveLaunchWalletsAsync(seed, getAddress(token), from, to)).map((d) => ({ address: d.address, secret: d.secret }));
  },
  async resolveToken(input) {
    const r = await resolvePastedToken(getAddress(input));
    if ("error" in r) return r;
    return { token: r.token, symbol: r.symbol, decimals: 18, ...(r.pool ? { note: `${r.pool.pair} pool → its token` } : {}) };
  },
  async readBalances(token, wallets): Promise<WalletBalances[]> {
    const r = await readBundlePositions(getAddress(token), wallets.map((a) => getAddress(a)));
    // Arc: the native balance IS the 0x3600 USDC balance (18 vs 6 dp), so native == quote here
    return r.map((x) => ({ address: x.address, native: x.usdc, quote: x.usdc, tokens: x.tokens, ok: x.ok }));
  },
  async trade(p) {
    const r = await runLegsBulk({ token: getAddress(p.token), side: p.side, legs: p.legs.map((l) => ({ ...w(l.wallet), amount: l.amount })), feeBps: p.feeBps, referrer: (p.referrer as Address | null | undefined) ?? null, slipBps: p.slipBps != null ? BigInt(p.slipBps) : undefined, onLeg: map(p.onLeg) });
    return r.states.map(toLegResult);
  },
  async fund(p) {
    const r = await fundSameChain({ owner: getAddress(p.owner), wallets: p.legs.map((l) => ({ ...w(l.wallet), amount: l.amount })), referrer: (p.referrer as Address | null | undefined) ?? null, onLeg: map(p.onLeg) });
    return r.states.map(toLegResult);
  },
  async sweep(p) {
    const r = await sweepBundle({ token: getAddress(p.token), to: getAddress(p.to), wallets: p.wallets.map(w), onLeg: map(p.onLeg) });
    return r.states.map(toLegResult);
  },
};
