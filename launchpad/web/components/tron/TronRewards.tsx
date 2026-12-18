"use client";
// "Creator rewards" on a Tron token page: who receives the creator tax and the LP-lock fees right
// now (TronLaunchpad.rightsOf), and, once the platform has handed them to the launch's
// CommunityVault, what the connected wallet can claim per epoch. Each epoch's snapshot is a
// static proof file (public/tron-community/<network>/<token>/<epoch>.json) checked against the
// root the vault holds on chain, then the wallet's own proof is verified before anything is shown
// or sent. Claims go through the same simulate / build / check / sign / check / send path.
import { useEffect, useState } from "react";
import { tronExplorerUrl, type TronConfig } from "@/lib/chains";
import { shortTron } from "@/lib/tron/address";
import { formatUnits } from "@/lib/tron/curve";
import { gridFor } from "@/lib/tron/grid";
import { entryFor, fetchProofFile } from "@/lib/tron/merkle";
import { communityClaimCall, readClaimable, readClaimed, readEpochInfo, readRights, type Rights } from "@/lib/tron/pad";
import { prepareCall, signSendConfirm, TRADE_FEE_CAP_SUN } from "@/lib/tron/tx";
import type { TronWalletState } from "@/lib/tron/wallet";
import { TronSpinner } from "./TronWallet";

/** Newest epochs checked for the connected wallet. */
const MAX_EPOCHS = 12;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const MODE_TEXT: Record<Rights["mode"], string> = {
  CREATOR: "The creator",
  REASSIGNED: "Reassigned by the platform",
  COMMUNITY: "The community (holders, by snapshot)",
  UNKNOWN: "Unknown",
};

interface EpochRow {
  epoch: number;
  state: "absent" | "nofile" | "ok" | "error";
  weight?: bigint;
  proof?: `0x${string}`[];
  claimable?: [bigint, bigint];
  claimed?: [bigint, bigint];
  error?: string;
}

export function TronRewards({ cfg, token, symbol, creator, w, tick, onDone }: {
  cfg: TronConfig; token: string; symbol: string; creator: string; w: TronWalletState; tick: number; onDone: () => void;
}) {
  const grid = gridFor(cfg.fullHost);
  const [rights, setRights] = useState<{ value?: Rights; error?: string } | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    readRights(grid, cfg.pad, token).then((value) => { if (live) setRights({ value }); }, (e) => { if (live) setRights((p) => ({ value: p?.value, error: errText(e) })); });
    return () => { live = false; };
  }, [grid, cfg.pad, token, tick, n]);
  const r = rights?.value ?? null;

  const [rows, setRows] = useState<EpochRow[] | null>(null);
  useEffect(() => {
    setRows(null);
    if (!r || !r.community || r.epochs === 0 || !w.address) return;
    let live = true;
    const who = w.address;
    void (async () => {
      const out: EpochRow[] = [];
      for (let e = r.epochs - 1; e >= Math.max(0, r.epochs - MAX_EPOCHS); e--) {
        try {
          const info = await readEpochInfo(grid, r.community, e);
          const file = await fetchProofFile(cfg.network, token, e, info.root, r.community);
          if (!file) { out.push({ epoch: e, state: "nofile" }); continue; }
          const entry = entryFor(file, who);
          if (!entry) { out.push({ epoch: e, state: "absent" }); continue; }
          const claimable = await readClaimable(grid, r.community, e, who, entry.weight);
          const claimed = await readClaimed(grid, r.community, e, who);
          out.push({ epoch: e, state: "ok", weight: entry.weight, proof: entry.proof, claimable, claimed });
        } catch (err) {
          out.push({ epoch: e, state: "error", error: errText(err) });
        }
        if (live) setRows([...out]);
      }
      if (live) setRows(out);
    })();
    return () => { live = false; };
  }, [grid, cfg.network, token, r, w.address, tick, n]);

  const [busy, setBusy] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; txid?: string } | null>(null);
  async function claim(row: EpochRow) {
    if (!r || busy !== null || !row.weight || !row.proof) return;
    setBusy(row.epoch);
    setMsg(null);
    try {
      const signer = w.capture();
      const prepared = await prepareCall(grid, { owner: signer.address, contract: r.community, call: communityClaimCall(row.epoch, signer.address, row.weight, row.proof), callValue: 0n }, TRADE_FEE_CAP_SUN);
      const rc = await signSendConfirm(grid, prepared, signer.sign);
      setMsg({ ok: true, text: `Claimed epoch ${row.epoch}${rc.feeSun > 0n ? ` (network fee ${formatUnits(rc.feeSun, 6, 3)} TRX)` : ""}.`, txid: rc.txid });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
      setN((x) => x + 1);
      onDone();
    }
  }

  return (
    <section className="glass space-y-2 p-4 text-sm" aria-labelledby="tm-rewards">
      <h2 id="tm-rewards" className="font-medium">Creator rewards</h2>
      {!r ? <p className="text-xs text-mut">{rights?.error ? `Couldn't read the reward rights (${rights.error}).` : "Reading the reward rights…"}</p> : (
        <>
          <dl className="space-y-1 text-xs">
            <div className="flex justify-between gap-2"><dt className="text-mut">Paid to</dt><dd>{MODE_TEXT[r.mode]}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-mut">Tax receiver</dt><dd><Addr cfg={cfg} a={r.taxReceiver} creator={creator} vault={r.community} /></dd></div>
            <div className="flex justify-between gap-2"><dt className="text-mut">LP-lock fees</dt><dd><Addr cfg={cfg} a={r.lockBeneficiary} creator={creator} vault={r.community} /></dd></div>
            {r.community && <div className="flex justify-between gap-2"><dt className="text-mut">Community vault</dt><dd><Addr cfg={cfg} a={r.community} creator={creator} vault="" /> · {r.epochs} epoch{r.epochs === 1 ? "" : "s"}</dd></div>}
          </dl>
          {r.mode !== "CREATOR" && <p className="text-[11px] text-mut">The platform reassigned these rights. A reassigned LP lock is locked forever.</p>}
          {r.community && r.epochs > 0 && (
            !w.address ? <p className="text-xs text-mut">Connect TronLink to see what this wallet can claim.</p>
              : !rows ? <p className="flex items-center gap-2 text-xs text-mut"><TronSpinner /> Checking the snapshots…</p>
                : (
                  <ul className="space-y-1.5">
                    {rows.map((row) => (
                      <li key={row.epoch} className="rounded-lg border border-white/[0.06] bg-black/20 p-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">Epoch {row.epoch}</span>
                          {row.state === "ok" && row.claimable && (row.claimable[0] > 0n || row.claimable[1] > 0n) && (
                            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || w.wrongNetwork} onClick={() => claim(row)}>
                              {busy === row.epoch ? <span className="inline-flex items-center gap-1"><TronSpinner /> Claiming…</span> : "Claim"}
                            </button>
                          )}
                        </div>
                        {row.state === "absent" && <p className="text-mut">Not in this snapshot.</p>}
                        {row.state === "nofile" && <p className="text-mut">The snapshot file for this epoch is not published yet.</p>}
                        {row.state === "error" && <p className="text-warn">{row.error}</p>}
                        {row.state === "ok" && row.claimable && (
                          <p className="text-mut">
                            Claimable: <span className="num text-fg">{formatUnits(row.claimable[0], 18, 4)} {symbol}</span> + <span className="num text-fg">{formatUnits(row.claimable[1], 6, 6)} TRX</span>
                            {row.claimed && (row.claimed[0] > 0n || row.claimed[1] > 0n) ? ` · already claimed ${formatUnits(row.claimed[0], 18, 4)} ${symbol} + ${formatUnits(row.claimed[1], 6, 6)} TRX` : ""}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )
          )}
          {msg && (
            <p className={msg.ok ? "text-xs text-up" : "text-xs text-danger"} role="status">
              {msg.text} {msg.txid && <a className="underline" href={tronExplorerUrl(cfg, "transaction", msg.txid)} target="_blank" rel="noreferrer">View ↗</a>}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function Addr({ cfg, a, creator, vault }: { cfg: TronConfig; a: string; creator: string; vault: string }) {
  const tag = a === creator ? " (creator)" : vault && a === vault ? " (community vault)" : "";
  return <a className="font-mono text-acc hover:underline" href={tronExplorerUrl(cfg, "address", a)} target="_blank" rel="noreferrer">{shortTron(a)}{tag}</a>;
}
