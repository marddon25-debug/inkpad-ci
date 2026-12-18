"use client";
import { useState } from "react";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { shortAddr } from "@/lib/format";
import { snAddress } from "@/lib/starknet/encode";
import { voyager } from "@/lib/starknet/constants";

interface Info {
  token: string; owner: string; migrated: boolean;
  receivers: { creator: string; creatorCommunity: boolean; lockBeneficiary: string; lockPinned: boolean; lpCommunity: boolean; epoch: number };
  epochs: { epoch: number; root: string; totalWeight: string; accrued: string; claimed: string; snapshotRef: string; startedAt: number }[];
  claims: { epoch: number; weight: string; sharePct: number; claimable: string; claimed: string }[];
}
type Calls = { calls: { contract_address: string; entry_point: string; calldata: string[] }[]; sim: { ok: boolean; revertReason?: string } };

/**
 * Who earns this token's creator rewards (curve creator fee, the locked LP's creator share), the
 * community epochs, and a claim button for snapshot holders. The platform owner also gets the
 * takeover tools here (the only trust added on top of the curve; disclosed before every launch).
 */
export function CurveCommunity({ token, symbol, onDone }: { token: string; symbol: string; onDone?: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const q = usePoll<Info>(withBase(`/api/starknet/curve?community=${token}${address ? `&holder=${address}` : ""}`), { every: 20_000 });
  const [busy, setBusy] = useState("");
  const [to, setTo] = useState("");
  const [shares, setShares] = useState({ creator: true, lp: true });
  const [snap, setSnap] = useState<{ root: string; epoch: number; count: number; total: string; block: number } | null>(null);
  const d = q.data;
  const isOwner = !!address && !!d && BigInt(address) === BigInt(d.owner);
  const due = d?.claims.reduce((a, c) => a + BigInt(c.claimable), 0n) ?? 0n;

  async function send(label: string, body: Record<string, unknown>) {
    if (!conn) return;
    setBusy(label);
    try {
      const p = await postJson<Calls>("/api/starknet/curve", body);
      if (!p.sim.ok) throw new Error(`Check failed: ${p.sim.revertReason ?? "unknown"}`);
      const tx = await executeStarknet(conn, p.calls);
      const r = await waitStarknetTx(tx);
      if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `Reverted: ${r.reason ?? ""}` : `Still pending: ${voyager("tx", tx)}`);
      toast({ kind: "ok", text: `${label}: done` });
      void q.refresh();
      onDone?.();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setBusy("");
    }
  }

  if (!d) return null;
  const r = d.receivers;
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4 text-sm">
      <h3 className="mb-2 font-display text-base font-semibold">Creator rewards</h3>
      <dl className="space-y-1 text-[12px]">
        <div className="flex justify-between gap-3"><dt className="text-mut">Curve creator fee</dt><dd className="num">{r.creatorCommunity ? `Community · epoch ${r.epoch}` : shortAddr(r.creator)}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-mut">Locked LP fees (creator share)</dt><dd className="num">{r.lpCommunity ? `Community · epoch ${r.epoch}` : `${shortAddr(r.lockBeneficiary)}${r.lockPinned ? " (set by platform)" : ""}`}</dd></div>
      </dl>
      {d.epochs.length > 0 && (
        <ul className="mt-3 space-y-1 text-[11px] text-mut">
          {d.epochs.map((e) => (
            <li key={e.epoch} className="flex justify-between gap-3"><span>Epoch {e.epoch} · snapshot block {e.snapshotRef}</span><span className="num">{fmtUnits(e.accrued, 18, 4)} STRK accrued · {fmtUnits(e.claimed, 18, 4)} claimed</span></li>
          ))}
        </ul>
      )}
      {address && d.claims.length > 0 && (
        <div className="mt-3 rounded-xl border border-[#3ee08f]/30 bg-[#3ee08f]/[0.05] p-3">
          <p className="text-[12px]">You were in {d.claims.length} snapshot{d.claims.length > 1 ? "s" : ""} of ${symbol} holders ({d.claims.map((c) => `epoch ${c.epoch}: ${c.sharePct}%`).join(", ")}).</p>
          <button type="button" disabled={due <= 0n || !!busy || !conn} onClick={() => send("Claim", { action: "claim", token, holder: address })}
            className="mt-2 w-full rounded-lg bg-[#3ee08f] py-2 text-sm font-bold text-[#04210f] disabled:opacity-40">{busy === "Claim" ? "Claiming…" : due > 0n ? `Claim ${fmtUnits(due, 18, 4)} STRK` : "Nothing to claim yet"}</button>
        </div>
      )}
      <p className="mt-3 text-[10.5px] text-mut">The platform can reassign these rewards (e.g. to the community: the holders at a snapshot, claimable pro rata). It can never touch the liquidity: the Ekubo position is locked forever.</p>

      {isOwner && (
        <details className="mt-3 rounded-xl border border-white/[0.07] p-3">
          <summary className="cursor-pointer text-xs font-semibold">Platform owner: takeover</summary>
          <div className="mt-2 space-y-2">
            <input className="input py-1.5 font-mono text-xs" placeholder="New receiver (Starknet address)" aria-label="New receiver" value={to} onChange={(e) => setTo(e.target.value.trim())} />
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className="btn-ghost btn-sm" disabled={!snAddress(to) || !!busy} onClick={() => send("Creator set", { action: "admin", sender: address, token, op: "creator", to })}>Set creator</button>
              <button type="button" className="btn-ghost btn-sm" disabled={!!busy || (!!to && !snAddress(to))} onClick={() => send("LP beneficiary set", { action: "admin", sender: address, token, op: "lock", to })}>{to ? "Set LP beneficiary" : "LP follows creator"}</button>
              {d.migrated && <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => send("LP fees collected", { action: "admin", sender: address, token, op: "collect" })}>Collect LP fees</button>}
            </div>
            <div className="rounded-lg border border-white/[0.07] p-2">
              <div className="flex flex-wrap items-center gap-3 text-[11px]">
                <label className="flex items-center gap-1"><input type="checkbox" checked={shares.creator} onChange={(e) => setShares((s) => ({ ...s, creator: e.target.checked }))} /> curve fee</label>
                <label className="flex items-center gap-1"><input type="checkbox" checked={shares.lp} onChange={(e) => setShares((s) => ({ ...s, lp: e.target.checked }))} /> LP fees</label>
                <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={async () => {
                  setBusy("snapshot");
                  try { setSnap(await postJson("/api/starknet/curve", { action: "snapshot", token })); } catch (e) { toast({ kind: "err", text: (e as Error).message }); } finally { setBusy(""); }
                }}>{busy === "snapshot" ? "Reading holders…" : "Snapshot holders"}</button>
              </div>
              {snap && <p className="mt-1 text-[11px] text-mut">Epoch {snap.epoch}: {snap.count} holders at block {snap.block}, root {shortAddr(snap.root)}. Proofs are published by the app.</p>}
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <button type="button" className="btn-primary btn-sm" disabled={!snap || !!busy || (!shares.creator && !shares.lp)} onClick={() => send("Community set", { action: "admin", sender: address, token, op: "community", root: snap?.root, creatorShare: shares.creator, lpShare: shares.lp })}>Give to the community</button>
                {(r.creatorCommunity || r.lpCommunity) && <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => send("Community off", { action: "admin", sender: address, token, op: "community", creatorShare: false, lpShare: false })}>Community off</button>}
              </div>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
