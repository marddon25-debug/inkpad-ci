"use client";
// REWARDS on the Elysium bundle dashboard, for the token being bundled (owner 2026-11-05: "add claim button on bundles as
// well", then "the bundle claim rewards for holders"). One panel, two sources, both fork-proven:
//   - HOLDER REWARDS (lib/elysium/holderRewards.ts): an ElysPad launch made with a "Holders" share has a RewardsVault
//     (Launchpad.vaultOf) paying holders part of the creator tax, in WHYPE. Every bundle wallet that holds the token is
//     owed its share: Claim per wallet / Claim all (claim + unwrap to HYPE, signed with each wallet's local key through
//     ElysPad's relay, 24 at a time). Tax not yet shared out is shared with one distribute() from a bundle wallet.
//   - CREATOR FEES (lib/elysium/bundleClaims.ts): a pool hook's per-wallet ledger (Boxa-family hooks) - owed to the
//     token's creator, so a bundle wallet sees them only if it IS the creator. The connected wallet: CreatorFeesCard.
// When nothing is owed it says which applies, plainly (owner: it must not look broken). The connected wallet's own holder
// rewards are claimed on the token page (components/RewardsPanel.tsx).
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { CreatorFeesCard } from "@/components/elysium/CreatorFeesCard";
import { ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";
import { elysiumSendRaw, elysiumSendBatch, market, type ElysiumDetail } from "@/lib/elysium/market";
import { claimMany, elysiumClient, hasLedger, readOwed, type OwedWallet } from "@/lib/elysium/bundleClaims";
import { voltaFeesOf, type VoltaFees } from "@/lib/elysium/voltaFees";
import { VoltaClaims } from "@/components/elysium/VoltaClaims";
import { ELYSPAD_LAUNCHPAD, claimHolderMany, distributeFrom, holderRewardsOf, pendingOf, readHolderOwed, type HolderOwed, type HolderRewards } from "@/lib/elysium/holderRewards";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { fmtCompact, shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";

const RPC = `${ELYSPAD_VIEW}/rpc`;
/** Claims go out like the bundle's trades: through ElysPad's relay, or straight to Elysium's public node while the
 *  relayer can't pay (they all failed "relay unavailable" before; scripts/elysium-bundle-send.test.mjs). */
const send = (raw: Hex) => elysiumSendRaw(RPC, raw);
// every wallet's claims in ONE burst: they land together (owner 2026-11-08: "needs everything to land at once")
const sendBatch = (raws: readonly Hex[]) => elysiumSendBatch(RPC, raws);

/** Hook of a token's pool when it is a v4 pool with a hook (the only kind with a creator ledger). */
const hookOf = (t: ElysiumDetail | null): Address | null => (t && t.pool.v === "v4" && t.pool.hooks && BigInt(t.pool.hooks) !== 0n ? (t.pool.hooks as Address) : null);
const hype = (v: bigint) => `${fmtCompact(Number(formatUnits(v, 18)))} HYPE`;

/** `bare`: inside the bundle dashboard's one "Collect" card - insets, not cards of their own. */
export function BundleCreatorFees({ token, wallets, bare = false }: { token: string; wallets: readonly { address: Address; secret: Hex }[]; bare?: boolean }) {
  const box = bare ? "rounded-xl border border-white/[0.06] bg-black/20" : "glass";
  const toast = useToast();
  const [t, setT] = useState<ElysiumDetail | null>(null);
  const [owed, setOwed] = useState<OwedWallet[] | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  // holder rewards: undefined = not read yet, null = this token has none
  const [hr, setHr] = useState<HolderRewards | null | undefined>(undefined);
  const [hOwed, setHOwed] = useState<HolderOwed[] | null>(null);
  const [pending, setPending] = useState(0n);
  useEffect(() => {
    let live = true;
    setT(null); setOwed(null); setHr(undefined); setHOwed(null); setPending(0n);
    market<ElysiumDetail>(`token/${token}`).then((d) => live && setT(d)).catch(() => {});
    holderRewardsOf(RPC, ELYSPAD_LAUNCHPAD, getAddress(token)).then((r) => live && setHr(r)).catch(() => live && setHr(null));
    return () => { live = false; };
  }, [token]);
  const hook = hookOf(t);
  // a Volta-family token (Flaunch fork): its tax sits in a fee escrow per wallet, not in a hook ledger or a RewardsVault
  const [volta, setVolta] = useState<VoltaFees | null | undefined>(undefined);
  useEffect(() => { let live = true; setVolta(undefined); if (t) voltaFeesOf(elysiumClient(RPC), t.address, t.pool).then((v) => live && setVolta(v), () => live && setVolta(null)); return () => { live = false; }; }, [t]);
  const key = useMemo(() => wallets.map((w) => w.address.toLowerCase()).join(","), [wallets]);
  const [ledger, setLedger] = useState<boolean | null>(null);
  useEffect(() => { setLedger(null); if (hook) hasLedger(RPC, hook).then(setLedger); else setLedger(false); }, [hook]);
  const read = useCallback(async () => {
    if (hr && wallets.length) {
      const [rows, pend] = await Promise.all([readHolderOwed(RPC, hr, wallets), pendingOf(RPC, hr).catch(() => 0n)]);
      setHOwed(rows.filter((r) => r.amount > 0n)); setPending(pend);
    } else if (hr === null) setHOwed([]);
    if (!hook || !t || !wallets.length || ledger === false) return setOwed([]);
    if (ledger === null) return;
    const rows = await readOwed(RPC, hook, t.address as Address, wallets);
    setOwed(rows.filter((r) => r.hype > 0n || r.token > 0n));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the wallet set
  }, [hook, t, key, ledger, hr]);
  useEffect(() => { read().catch(() => {}); const iv = setInterval(() => read().catch(() => {}), 30_000); return () => clearInterval(iv); }, [read]);

  const mark = (addrs: Address[], on: boolean) => setBusy((b) => { const n = new Set(b); for (const a of addrs) on ? n.add(a) : n.delete(a); return n; });
  const report = (what: string, ok: number, failed: { address: Address; error: unknown }[]) => {
    if (ok) toast({ kind: "ok", text: `Claimed ${what} from ${ok} wallet${ok === 1 ? "" : "s"}.` });
    if (failed.length) toast({ kind: "err", text: `${failed.length} claim${failed.length === 1 ? "" : "s"} failed. ${shortAddr(failed[0].address)}: ${explainTradeError(failed[0].error)}` });
  };
  const claimFees = async (rows: OwedWallet[]) => {
    if (!hook || !t || !rows.length) return;
    mark(rows.map((r) => r.address), true);
    const { ok, failed } = await claimMany(RPC, rows, hook, t.address as Address, 24, send, sendBatch);
    mark(rows.map((r) => r.address), false);
    report("creator fees", ok.length, failed);
    await read().catch(() => {});
  };
  const claimRewards = async (rows: HolderOwed[]) => {
    if (!hr || !rows.length) return;
    mark(rows.map((r) => r.address), true);
    const { ok, failed } = await claimHolderMany(RPC, hr, rows, 24, send, sendBatch);
    mark(rows.map((r) => r.address), false);
    report("holder rewards", ok.length, failed);
    await read().catch(() => {});
  };
  const shareOut = async () => {
    if (!hr || !wallets.length) return;
    mark([wallets[0].address], true);
    try { await distributeFrom(RPC, hr, wallets[0], send); toast({ kind: "ok", text: "Rewards shared out to holders." }); }
    catch (e) { toast({ kind: "err", text: explainTradeError(e) || "Sharing out the rewards failed." }); }
    mark([wallets[0].address], false);
    await read().catch(() => {});
  };

  const sym = t?.symbol ?? "this token";
  const decimals = t?.decimals ?? 18;
  const amt = (h: bigint, tok: bigint) => [h > 0n && hype(h), tok > 0n && `${fmtCompact(Number(formatUnits(tok, decimals)))} ${sym}`].filter(Boolean).join(" + ");
  const feesOwed = owed && owed.length > 0 && hook ? owed : null;
  const rewardsOwed = hr && hOwed && hOwed.length > 0 ? hOwed : null;
  const totReward = (hOwed ?? []).reduce((s, r) => s + r.amount, 0n);
  // still reading: the vault lookup, the hook's ledger check, or the owed amounts (never shown as 0 before they're read)
  const rewardsReading = hr === undefined || (!!hr && wallets.length > 0 && hOwed === null);
  const feesReading = (!t && hr === undefined) || (!!hook && ledger === null) || (wallets.length > 0 && owed === null && ledger !== false && !!hook);
  const noWallets = wallets.length === 0;
  // Volta (owner 2026-11-09, Volta $UNIPAD showed nothing): its own escrow / vault view
  if (volta) return (<>{t && <CreatorFeesCard t={t} />}<VoltaClaims v={volta} symbol={t?.symbol ?? "this token"} wallets={wallets} bare={bare} /></>);
  // Both claims always show, with 0 when nothing is owed (owner 2026-11-09: the old panel hid at 0 and wasn't found).
  return (
    <>
      {/* the connected wallet's OWN creator fees (it launched the token): shown when anything is owed */}
      {t && <CreatorFeesCard t={t} />}
      <div className={bare ? "grid gap-2 sm:grid-cols-2" : "space-y-2"}>
        <div className={`${box} space-y-2 p-3 ${feesOwed ? "border-up/30" : ""}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold">Creator fees</div>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy.size > 0 || !feesOwed} onClick={() => feesOwed && claimFees(feesOwed)}>{busy.size ? "Claiming…" : `Claim all (${feesOwed?.length ?? 0})`}</button>
          </div>
          {feesReading ? <p className="text-xs text-mut">Checking what your bundle wallets are owed…</p>
            : feesOwed ? (
              <>
                <p className="text-xs text-mut">{amt(feesOwed.reduce((s, r) => s + r.hype, 0n), feesOwed.reduce((s, r) => s + r.token, 0n))} waiting for your bundle wallets in the {sym} pool&rsquo;s hook. Each wallet pays its own claim gas in HYPE.</p>
                <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
                  {feesOwed.map((r) => (
                    <li key={r.address} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] px-2 py-1">
                      <span className="font-mono text-mut">{shortAddr(r.address)}</span>
                      <span className="font-mono text-up">{amt(r.hype, r.token)}</span>
                      <button type="button" className="btn-ghost btn-sm" disabled={busy.has(r.address)} onClick={() => claimFees([r])}>{busy.has(r.address) ? "…" : "Claim"}</button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-xs text-mut">
                <span className="font-mono text-fg">0 HYPE</span> owed to your bundle wallets: nothing to claim yet.{" "}
                {noWallets ? "Add or unlock bundle wallets to check them."
                  : hook && ledger ? `${sym}'s pool pays creator fees to the wallet that created it. If that is your connected wallet, its own claim shows above as soon as anything is owed.`
                  : `${sym}'s pool keeps no creator fee ledger, so there are no creator fees to claim here.`}
              </p>
            )}
        </div>
        <div className={`${box} space-y-2 p-3 ${rewardsOwed ? "border-up/30" : ""}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold">Holder dividends</div>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy.size > 0 || !rewardsOwed} onClick={() => rewardsOwed && claimRewards(rewardsOwed)}>{busy.size ? "Claiming…" : `Claim all (${rewardsOwed?.length ?? 0})`}</button>
          </div>
          {rewardsReading ? <p className="text-xs text-mut">Checking what your bundle wallets are owed…</p>
            : rewardsOwed && hr ? (
              <>
                <p className="text-xs text-mut">{hype(totReward)} owed to your bundle wallets for holding {sym} {hr.holdersBps > 0 && <>({hr.holdersBps / 100}% of its {hr.kind === "boxa" ? "trading" : "creator"} tax goes to holders)</>}. Paid as HYPE; each wallet pays its own claim gas.</p>
                <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
                  {rewardsOwed.map((r) => (
                    <li key={r.address} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] px-2 py-1">
                      <span className="font-mono text-mut">{shortAddr(r.address)}</span>
                      <span className="font-mono text-up">{hype(r.amount)}</span>
                      <button type="button" className="btn-ghost btn-sm" disabled={busy.has(r.address)} onClick={() => claimRewards([r])}>{busy.has(r.address) ? "…" : "Claim"}</button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-xs text-mut">
                <span className="font-mono text-fg">0 HYPE</span> owed to your bundle wallets: nothing to claim yet.{" "}
                {noWallets ? "Add or unlock bundle wallets to check them."
                  : hr ? <>{sym} pays holders {hr.holdersBps > 0 ? `${hr.holdersBps / 100}% of` : "part of"} its {hr.kind === "boxa" ? "trading" : "creator"} tax; your wallets earn it as the token trades{pending > 0n ? ", and what is waiting can be shared out below" : ""}.</>
                  : <>{sym} pays no holder dividends: it wasn&rsquo;t launched on <span className="only-elyspad">ElysPad</span><span className="not-elyspad">UniPad</span> with a holders share.</>}
              </p>
            )}
        </div>
      </div>
      {wallets.length > 0 && hr && pending > 0n && (
        <div className={`${box} flex flex-wrap items-center gap-2 p-3 text-xs text-mut`}>
          <span>{hype(pending)} of {sym}&rsquo;s creator tax is waiting to be shared out to holders.</span>
          <button type="button" className="btn-ghost btn-sm ml-auto" disabled={busy.size > 0} onClick={() => void shareOut()}>Share out (1 transaction)</button>
        </div>
      )}
    </>
  );
}
