"use client";
// Creator-only, while the V3LP allowlist window is open: add/remove buyers, or end it now.
import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useToast } from "./Toast";
import { canon } from "@/lib/kycApply";
import {
  parseAllowlist, chunkWallets, runAllowlistChunks, setAllowlistedClient, endAllowlistClient,
  readAllowlistUntil, ALLOWLIST_MAX, type ChunkStatus,
} from "@/lib/client/allowlist";

export function AllowlistPanel({ chain, token, creator }: { chain: string; token: string; creator: string }) {
  const w = useWallets();
  const toast = useToast();
  const isCreator = !!w.evm && !!creator && canon(w.evm) === canon(creator);
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");
  const [st, setSt] = useState<ChunkStatus[]>([]);
  const [lastV, setLastV] = useState(true);
  const p = useMemo(() => parseAllowlist(text), [text]);
  const chunks = useMemo(() => chunkWallets(p.wallets), [p.wallets]);

  useEffect(() => {
    if (!isCreator) return;
    readAllowlistUntil(chain, token as Address).then(setUntil).catch(() => setUntil(0));
    const t = setInterval(() => setNow(Date.now() / 1000), 15_000);
    return () => clearInterval(t);
  }, [isCreator, chain, token]);
  useEffect(() => setSt([]), [text]);

  const left = until - now;
  if (!isCreator || left <= 0) return null;

  const run = async (v: boolean) => {
    setBusy(v ? "add" : "remove");
    setLastV(v);
    const start = st.length === chunks.length && lastV === v ? st : chunks.map(() => "pending" as ChunkStatus);
    const out = await runAllowlistChunks(chunks, start, (who) => setAllowlistedClient(chain, token as Address, who, v), setSt);
    const n = chunks.reduce((a, c, i) => a + (out[i] === "done" ? c.length : 0), 0);
    toast(n === p.wallets.length ? { kind: "ok", text: `Allowlist ${v ? "set" : "removed"}: ${n} wallets` } : { kind: "err", text: `${n} of ${p.wallets.length} done. Retry the rest.` });
    setBusy("");
  };
  const end = async () => {
    setBusy("end");
    try { await endAllowlistClient(chain, token as Address); setUntil(0); toast({ kind: "ok", text: "Allowlist ended. Open to everyone." }); }
    catch (e: any) { toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" }); }
    setBusy("");
  };
  const failed = st.includes("failed");
  const done = st.filter((s) => s === "done").length;

  return (
    <div className="glass p-4">
      <div className="text-sm font-semibold text-fg">Allowlist · {Math.ceil(left / 60)} min left</div>
      <textarea className="input mt-2 h-24 w-full font-mono text-[11px]" placeholder="0x… one per line" value={text} onChange={(e) => setText(e.target.value)} aria-label="Allowlisted wallets" />
      <div className="mt-1 text-[11px] text-mut">
        {p.wallets.length} wallets{p.overMax ? ` (max ${ALLOWLIST_MAX})` : ""}{st.length ? ` · ${done}/${chunks.length} tx` : ""}
        {p.badCount > 0 && <span className="text-warn"> · skipped {p.badCount}: {p.bad.join(", ")}</span>}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="btn-primary btn-sm text-xs" disabled={!!busy || !p.wallets.length} onClick={() => run(true)}>{failed && busy === "" ? "Retry failed" : "Add"}</button>
        <button type="button" className="btn-ghost btn-sm text-xs" disabled={!!busy || !p.wallets.length} onClick={() => run(false)}>Remove</button>
        <button type="button" className="btn-ghost btn-sm text-xs" disabled={!!busy} onClick={end}>End allowlist now</button>
      </div>
    </div>
  );
}
