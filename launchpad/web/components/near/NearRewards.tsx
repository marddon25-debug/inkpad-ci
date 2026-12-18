"use client";
// "Creator rewards" on a NEAR market page: who receives the creator's share of trade fees now
// (the creator, another receiver set by the platform owner, or the token's community), the LP
// lock's beneficiary of record, every community epoch, and the connected account's claim. A
// claim uses the epoch's published proof file (/near-community/<token>/<epoch>.json), and only
// after the file's bytes match the hash committed on chain, its root and total match the epoch,
// and the account's proof verifies locally against that root.
import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { nearExplorerUrl, type NearConfig } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { explainNearError, formatNear, formatUnits } from "@/lib/near/padNear";
import {
  claimCommunityTx, readCommunityClaimable, readCommunityEpoch, readCommunityPayout, readRewards, refHash, sha256Bytes, snapshotMatches, snapshotPath, toHex, verifyProof,
  type CommunityEpoch, type RewardsView, type SnapshotFile,
} from "@/lib/near/community";
import type { NearWalletState } from "@/lib/near/wallet";
import { NearConnectList, NearSpinner, pct, shortNear } from "./NearWallet";

const MAX_EPOCHS = 12;
const when = (ms: string | null) => (ms ? new Date(Number(ms)).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");

/** `claimable` is gross; `payNow` is what a claim pays (net of the platform share, plus any bounced
 *  earlier payout) on markets since 2026-10-17, else `claimable`. */
interface Mine { epoch: number; weight: bigint; proof: string[]; claimed: bigint; claimable: bigint; payNow: bigint; share: bigint; tokensNet: bigint }
interface EpochRow { epoch: number; ep: CommunityEpoch; mine?: Mine | null; note?: string }

/** The epoch's proof file, checked against the chain; null = the account is not in it. */
async function loadMine(cfg: NearConfig, token: string, epoch: number, ep: CommunityEpoch, account: string): Promise<Mine | null> {
  const r = await fetch(withBase(snapshotPath(token, epoch)), { cache: "no-store" });
  if (r.status === 404) throw new Error("the proof file for this epoch is not published yet");
  if (!r.ok) throw new Error(`proof file: HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const want = refHash(ep.snapshot_ref);
  if (want && toHex(await sha256Bytes(bytes)) !== want) throw new Error("the proof file does not match the hash committed on chain");
  const f = JSON.parse(new TextDecoder().decode(bytes)) as SnapshotFile;
  const bad = snapshotMatches(f, token, epoch, ep);
  if (bad) throw new Error(bad);
  const row = f.holders.find((h) => h.account === account);
  if (!row) return null;
  const weight = BigInt(row.weight);
  if (!(await verifyProof(account, weight, row.proof, ep.root))) throw new Error("your proof does not verify against the committed root");
  const [{ claimed, claimable }, p] = await Promise.all([readCommunityClaimable(cfg, token, epoch, account, weight), readCommunityPayout(cfg, token, epoch, account, weight)]);
  return {
    epoch, weight, proof: row.proof, claimed, claimable,
    payNow: p ? BigInt(p.near_net) : claimable,
    share: p ? BigInt(p.near_share) : 0n,
    tokensNet: p ? BigInt(p.tokens_net) : 0n,
  };
}

export function NearRewards({ cfg, token, symbol, w, busyRef, onDone, tick }: {
  cfg: NearConfig; token: string; symbol: string; w: NearWalletState; busyRef: React.MutableRefObject<boolean>; onDone: () => void; tick: number;
}) {
  const [rw, setRw] = useState<{ value?: RewardsView; error?: string } | null>(null);
  const [rows, setRows] = useState<EpochRow[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    readRewards(cfg, token).then((value) => { if (live) setRw({ value }); }, (e) => { if (live) setRw((p) => ({ value: p?.value, error: explainNearError(e) })); });
    return () => { live = false; };
  }, [cfg, token, tick]);

  const r = rw?.value;
  const account = w.accountId;
  useEffect(() => {
    if (!r || r.epochs === 0) { setRows(r ? [] : null); return; }
    let live = true;
    void (async () => {
      const first = Math.max(0, r.epochs - MAX_EPOCHS);
      const list = await Promise.all(Array.from({ length: r.epochs - first }, (_, i) => r.epochs - 1 - i).map(async (epoch): Promise<EpochRow | null> => {
        const ep = await readCommunityEpoch(cfg, token, epoch).catch(() => null);
        if (!ep) return null;
        if (!account) return { epoch, ep };
        try {
          return { epoch, ep, mine: await loadMine(cfg, token, epoch, ep, account) };
        } catch (e) {
          return { epoch, ep, note: explainNearError(e) };
        }
      }));
      if (live) setRows(list.filter((x): x is EpochRow => !!x));
    })();
    return () => { live = false; };
  }, [cfg, token, r, account]);

  const claim = useCallback(async (m: Mine) => {
    if (busyRef.current || !account) return;
    busyRef.current = true;
    setBusy(m.epoch);
    setMsg(null);
    try {
      await w.send(claimCommunityTx(token, m.epoch, account, m.weight, m.proof));
      setMsg({ ok: true, text: `Claimed ${formatNear(m.payNow, 6)} NEAR${m.tokensNet > 0n ? ` and ${formatUnits(m.tokensNet, 6, 2)} ${symbol}` : ""} from epoch ${m.epoch}${m.share > 0n ? ` (the platform kept ${formatNear(m.share, 6)} NEAR, its share of creator fees)` : ""}. The unused part of the 0.01 NEAR attached is refunded.` });
    } catch (e) {
      setMsg({ ok: false, text: explainNearError(e) });
    } finally {
      busyRef.current = false;
      setBusy(null);
      onDone();
    }
  }, [busyRef, account, w, token, onDone, symbol]);

  if (!rw) return null;
  if (!r) {
    return (
      <section className="glass space-y-1 p-4 text-sm" aria-labelledby="nm-rewards">
        <h2 id="nm-rewards" className="font-medium">Creator rewards</h2>
        <p className="text-xs text-mut">{/MethodNotFound|MethodResolveError/i.test(rw.error ?? "") ? "This market was launched before reassignable rewards: the creator share always goes to its creator." : `Couldn't read the rewards (${rw.error}).`}</p>
      </section>
    );
  }
  const community = r.mode === "Community";
  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="nm-rewards">
      <h2 id="nm-rewards" className="font-medium">Creator rewards</h2>
      <dl className="space-y-1 text-xs">
        <div className="flex justify-between gap-2"><dt className="text-mut">Creator share goes to</dt><dd className="text-right">{community
          ? <>the community (holders of snapshot epoch {r.epoch})</>
          : <a className="font-mono text-acc hover:underline" href={nearExplorerUrl(cfg, "address", r.receiver)} target="_blank" rel="noreferrer">{shortNear(r.receiver)}</a>}
          {!community && r.receiver === r.creator && <span className="text-mut"> (the creator)</span>}</dd></div>
        <div className="flex justify-between gap-2"><dt className="text-mut">LP lock beneficiary of record</dt><dd className="font-mono">{shortNear(r.lock_beneficiary)}</dd></div>
        <div className="flex justify-between gap-2"><dt className="text-mut">Tax receiver</dt><dd>{r.tax_receiver ?? (r.receiver_tokens !== undefined ? "none separate: the creator part of the token fee follows the share above" : "none (this token has no token fee)")}</dd></div>
        {r.receiver_tokens !== undefined && !community && <div className="flex justify-between gap-2"><dt className="text-mut">Token fee accrued for the receiver</dt><dd className="num">{formatUnits(BigInt(r.receiver_tokens), 6, 2)} {symbol}</dd></div>}
        {r.community_owed_tokens !== undefined && <div className="flex justify-between gap-2"><dt className="text-mut">Token fee owed to community epochs</dt><dd className="num">{formatUnits(BigInt(r.community_owed_tokens), 6, 2)} {symbol}</dd></div>}
        {!community && <div className="flex justify-between gap-2"><dt className="text-mut">Accrued for the receiver</dt><dd className="num">{formatNear(BigInt(r.receiver_fees), 6)} NEAR</dd></div>}
        <div className="flex justify-between gap-2"><dt className="text-mut">Owed to community epochs</dt><dd className="num">{formatNear(BigInt(r.community_owed), 6)} NEAR</dd></div>
        {typeof r.platform_share_bps === "number" && <div className="flex justify-between gap-2"><dt className="text-mut">Platform keeps of creator fees</dt><dd className="num">{pct(r.platform_share_bps)} <span className="text-mut">(at payout; owner-adjustable up to {pct(r.max_platform_share_bps ?? 5000)})</span></dd></div>}
      </dl>
      <p className="text-[11px] text-mut">The platform owner can reassign the creator share (to another receiver, or to the token&apos;s community as of a snapshot). It cannot touch the curve, anyone&apos;s tokens or the locked liquidity, and the LP role carries no withdrawal right.</p>

      {rows && rows.length > 0 && (
        <div className="space-y-2 border-t border-white/10 pt-2">
          <p className="label">Community epochs</p>
          {rows.map((x) => (
            <div key={x.epoch} className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]">
              <div className="flex justify-between"><span>Epoch {x.epoch}{x.ep.closed_ms ? " (closed)" : " (open)"}</span><span className="text-mut">{when(x.ep.started_ms)}{x.ep.closed_ms ? ` → ${when(x.ep.closed_ms)}` : ""}</span></div>
              <div className="flex justify-between text-mut"><span>Accrued / claimed</span><span className="num">{formatNear(BigInt(x.ep.accrued), 6)} / {formatNear(BigInt(x.ep.claimed), 6)} NEAR</span></div>
              <div className="flex justify-between text-mut"><span>Snapshot weight</span><span className="num">{formatUnits(BigInt(x.ep.total_weight), 6, 0)} {symbol}</span></div>
              <p className="truncate font-mono text-[10px] text-mut" title={x.ep.root}>root {x.ep.root}</p>
              {!account ? null : x.note ? <p className="text-warn">{x.note}</p> : x.mine === null ? (
                <p className="text-mut">This account was not a holder in this snapshot.</p>
              ) : x.mine ? (
                <div className="space-y-1">
                  <div className="flex justify-between"><span className="text-mut">Your weight · claimed</span><span className="num">{formatUnits(x.mine.weight, 6, 0)} · {formatNear(x.mine.claimed, 6)} NEAR</span></div>
                  {x.mine.share > 0n && <div className="flex justify-between text-mut"><span>Platform share at payout</span><span className="num">{formatNear(x.mine.share, 6)} NEAR</span></div>}
                  <button type="button" className={clsx("btn w-full", (x.mine.payNow > 0n || x.mine.tokensNet > 0n) && "btn-primary")} disabled={busy !== null || (x.mine.payNow === 0n && x.mine.tokensNet === 0n) || w.wrongNetwork} onClick={() => claim(x.mine!)}>
                    {busy === x.epoch ? <span className="inline-flex items-center gap-2"><NearSpinner /> Confirm in your wallet…</span> : x.mine.payNow === 0n && x.mine.tokensNet === 0n ? "Nothing to claim yet" : `Claim ${formatNear(x.mine.payNow, 6)} NEAR${x.mine.tokensNet > 0n ? ` + ${formatUnits(x.mine.tokensNet, 6, 2)} ${symbol}` : ""}`}
                  </button>
                </div>
              ) : <p className="text-mut">Checking your share…</p>}
            </div>
          ))}
          {r.epochs > MAX_EPOCHS && <p className="text-[10px] text-mut">Showing the newest {MAX_EPOCHS} of {r.epochs} epochs.</p>}
          {!account && <NearConnectList w={w} cfg={cfg} title="Connect a NEAR wallet to see and claim your share" onError={(text) => setMsg({ ok: false, text })} />}
          <p className="text-[10px] text-mut">A claim attaches 0.01 NEAR for its record on the first claim per epoch; the unused part comes back. Earlier epochs stay claimable for what they accrued.</p>
        </div>
      )}
      {msg && <p className={clsx("text-xs", msg.ok ? "text-up" : "text-danger")} role="status">{msg.text}</p>}
    </section>
  );
}
