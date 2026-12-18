"use client";
// StarkTools approvals: the connected wallet's standing approvals to the contracts STARKPad knows (swap routes, launch
// contracts, vault, lockers, Circle's bridge) plus any the user adds, read in batches through the multicall; revoked
// with approve(spender, 0), up to 20 in one transaction. The network fee is dry-run and shown before signing. A row
// reads "revoked" only after its transaction's success receipt and a fresh read of 0; a sent transaction is kept in
// this browser (hash only) and checked again after a reload, never re-sent.
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { useStarknetWallet, isVirtualConnection } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { dryRun, receiptState, erc20Balance, STRK_TOKEN } from "@/lib/client/starknetBulk";
import { walletError } from "@/lib/client/walletError";
import { withBase } from "@/lib/basePath";
import { CORE_TOKENS, voyager } from "@/lib/starknet/constants";
import { fmtWei, shortAddr } from "@/lib/format";
import { allowanceReads, approvalKey, AUTO_REVOKE_ROLES, mergeSpenders, onlyRevokes, pendingKeys, revokeCalls, standing, type Approval, type ApprovalToken } from "@/lib/starknet/starktools/approvals";
import { SEL_ALLOWANCE, u256Of } from "@/lib/starknet/starktools/multicall";
import { normAddress } from "@/lib/starknet/starktools/addresses";
import { dropRevoke, knownSpenders, loadRevokes, readViews, saveRevoke } from "@/lib/client/starktools";

const MAX_TOKENS = 40;
type Phase = "idle" | "reading" | "pricing" | "signing" | "landing";

export function ApprovalsTool() {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const owner = address ? normAddress(address) : "";
  const [extra, setExtra] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [err, setErr] = useState("");
  const [found, setFound] = useState<{ approvals: Approval[]; unread: number; pairs: number; at: number } | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [revoked, setRevoked] = useState<{ key: string; hash: string }[]>([]);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [fee, setFee] = useState<{ raw: bigint | null; txs: number; strk: bigint | null; error?: string } | null>(null);
  const merged = useMemo(() => mergeSpenders(knownSpenders(), extra.split(/[\s,;]+/)), [extra]);

  const check = useCallback(async () => {
    if (!owner) return;
    setErr(""); setPhase("reading"); setFee(null);
    try {
      const bal = await fetch(withBase(`/api/starknet/balances?owner=${owner}`), { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { holdings?: { address: string; symbol: string; decimals: number; raw: string }[] } | null;
      const toks = new Map<string, ApprovalToken>();
      for (const t of CORE_TOKENS) toks.set(normAddress(t.address), { address: normAddress(t.address), symbol: t.symbol, decimals: t.decimals });
      for (const h of bal?.holdings ?? []) { const a = normAddress(h.address); if (a && !toks.has(a) && toks.size < MAX_TOKENS) toks.set(a, { address: a, symbol: h.symbol, decimals: h.decimals }); }
      const { calls, pairs } = allowanceReads(owner, [...toks.values()], merged.spenders);
      const rets = await readViews(calls);
      const s = standing(pairs, rets.map(u256Of));
      setFound({ ...s, pairs: pairs.length, at: Date.now() });
      setPicked(new Set(s.approvals.map(approvalKey)));
    } catch (e) { setErr((e as Error).message || "Could not read the approvals. Try again."); } finally { setPhase("idle"); }
  }, [owner, merged.spenders]);

  // after a reload: every revoke this browser sent is checked against its receipt (never sent again)
  const settle = useCallback(async () => {
    if (!owner) return;
    const j = loadRevokes(owner);
    const done = new Set<string>();
    await Promise.all(j.map(async (e) => {
      const st = await receiptState(e.hash).catch(() => "pending" as const);
      if (st !== "pending") { dropRevoke(owner, e.hash); done.add(e.hash); }
      if (st === "succeeded") setRevoked((r) => [...r, ...e.keys.map((key) => ({ key, hash: e.hash }))]);
    }));
    setPending(pendingKeys(j, done));
    return done.size;
  }, [owner]);
  useEffect(() => { setFound(null); setRevoked([]); setPending(new Set()); setFee(null); if (owner) void settle().then((n) => { if (n) void check(); }); }, [owner]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = useMemo(() => (found?.approvals ?? []).filter((a) => picked.has(approvalKey(a)) && !pending.has(approvalKey(a))), [found, picked, pending]);
  const batches = useMemo(() => (chosen.length ? revokeCalls(chosen) : []), [chosen]);

  // the cost before signing: each transaction dry-run from this wallet
  useEffect(() => {
    setFee(null);
    if (!owner || !batches.length) return;
    let live = true;
    const t = setTimeout(async () => {
      setPhase((p) => (p === "idle" ? "pricing" : p));
      let sum = 0n, error: string | undefined;
      for (const b of batches) { const r = await dryRun(owner, b); if ("error" in r) { error = r.error; break; } sum += r.fee; }
      const strk = await erc20Balance(STRK_TOKEN, owner);
      if (live) { setFee({ raw: error ? null : sum, txs: batches.length, strk, error }); setPhase((p) => (p === "pricing" ? "idle" : p)); }
    }, 400);
    return () => { live = false; clearTimeout(t); };
  }, [owner, batches]);

  const asks = isVirtualConnection(conn) ? chosen.filter((a) => !AUTO_REVOKE_ROLES.has(a.spender.role ?? "")).length : 0;
  const short = fee?.raw != null && fee.strk != null && fee.strk < fee.raw * 2n;

  async function revoke() {
    if (!conn || !owner || !batches.length || phase !== "idle") return;
    setErr("");
    for (let i = 0; i < batches.length; i++) {
      const calls = batches[i];
      if (!onlyRevokes(calls)) { setErr("Refused: this tool only signs approvals set to 0."); return; }
      const keys = calls.map((c) => approvalKey({ token: { address: c.contract_address }, spender: { address: c.calldata[0] } }));
      let hash = "";
      try {
        setPhase("signing");
        hash = await executeStarknet(conn, calls);
        saveRevoke(owner, { hash, keys, at: Date.now() });
        setPending((p) => new Set([...p, ...keys]));
        setPhase("landing");
        const r = await waitStarknetTx(hash);
        if (r.state === "timeout") { toast({ kind: "info", text: "Still confirming. It is saved here and checked again when you come back." }); setPhase("idle"); return; }
        dropRevoke(owner, hash);
        setPending((p) => { const n = new Set(p); keys.forEach((k) => n.delete(k)); return n; });
        if (r.state === "reverted") { setErr(`Transaction ${i + 1} reverted${r.reason ? `: ${r.reason}` : ""}. Nothing changed.`); setPhase("idle"); return; }
        // landed: read those allowances again; only a 0 counts as revoked
        const again = await readViews(calls.map((c) => ({ to: c.contract_address, selector: SEL_ALLOWANCE, calldata: [owner, c.calldata[0]] })));
        const zero = keys.filter((_, k) => u256Of(again[k]) === 0n);
        setRevoked((x) => [...x, ...zero.map((key) => ({ key, hash }))]);
        setFound((f) => (f ? { ...f, approvals: f.approvals.filter((a) => !zero.includes(approvalKey(a))) } : f));
      } catch (e) {
        const m = walletError(e);
        setErr(/reject|denied|cancel|abort/i.test(m) ? "Cancelled in the wallet. Nothing was sent." : m);
        setPhase("idle");
        return;
      }
    }
    setPhase("idle");
    toast({ kind: "ok", text: "Approvals revoked." });
  }

  if (!conn || !owner) {
    return (
      <div className="space-y-3 text-center" data-starktool="approvals">
        <p className="text-sm text-mut">Connect the wallet whose approvals you want to check.</p>
        <div className="flex justify-center"><StarknetConnect /></div>
      </div>
    );
  }
  const busy = phase !== "idle" && phase !== "pricing";
  const label = phase === "reading" ? "Reading…" : phase === "signing" ? "Confirm in your wallet" : phase === "landing" ? "Waiting for the receipt" : "Check approvals";
  return (
    <div className="space-y-3" data-starktool="approvals">
      <p className="text-[12px] text-mut">Checks your tokens against {merged.spenders.length} contracts{merged.bad.length ? ` (${merged.bad.length} you added are not addresses)` : ""}. Reading is free.</p>
      <details className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px]">
        <summary className="min-h-[32px] cursor-pointer py-1 font-semibold">Add a contract to check</summary>
        <label className="mt-2 block text-[11px] text-mut" htmlFor="st-ap-extra">Contract addresses (up to 20), one per line</label>
        <textarea id="st-ap-extra" className="input mt-1 min-h-16 w-full font-mono text-[12px]" value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="0x…" spellCheck={false} />
      </details>
      <button type="button" className="btn-primary min-h-[44px] w-full disabled:opacity-40" disabled={busy} onClick={() => void check()}>{label}</button>
      {err && <p role="alert" className="text-[12px] text-danger">{err}</p>}
      {pending.size > 0 && <p className="text-[12px] text-warn" role="status">{pending.size} revoke{pending.size === 1 ? "" : "s"} sent, confirming. They are not offered again until the receipt is read.</p>}
      {found && (
        <div className="space-y-2">
          <p className="text-[12px]"><b>{found.approvals.length ? `${found.approvals.length} approval${found.approvals.length === 1 ? "" : "s"} standing` : "No standing approvals to these contracts"}</b>{found.unread ? <span className="text-warn"> · {found.unread} of {found.pairs} could not be read: check again</span> : null}</p>
          {found.approvals.length > 0 && (
            <ul className="divide-y divide-white/[0.05] rounded-xl border border-white/[0.07]">
              {found.approvals.map((a) => {
                const k = approvalKey(a), wait = pending.has(k);
                return (
                  <li key={k} className="flex items-center gap-3 px-3 py-2 text-[12px]">
                    <input type="checkbox" className="h-4 w-4" aria-label={`Revoke ${a.token.symbol} for ${a.spender.label}`} disabled={wait || busy} checked={picked.has(k) && !wait}
                      onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(k); else n.delete(k); return n; })} />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold">{a.token.symbol} <span className="font-normal text-mut">to</span> {a.spender.label}</p>
                      <p className="num truncate text-[11px] text-mut"><a className="underline decoration-dotted" href={voyager("contract", a.spender.address)} target="_blank" rel="noreferrer">{shortAddr(a.spender.address)}</a></p>
                    </div>
                    <span className={clsx("num shrink-0 text-right", a.unlimited ? "text-danger" : "text-fg")}>{wait ? "sent, confirming" : a.unlimited ? "Unlimited" : fmtWei(a.raw, a.token.decimals, a.token.symbol)}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {chosen.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2 text-[12px]" aria-live="polite">
              <p><b>Revoke {chosen.length}</b> in {batches.length} transaction{batches.length === 1 ? "" : "s"} · network fee about {fee?.raw == null ? (fee?.error ? "-" : "…") : `${fmtWei(fee.raw, 18)} STRK`} · no STARKPad fee</p>
              {fee?.error && <p className="text-danger">The dry run was refused: {fee.error.slice(0, 160)}</p>}
              {short && <p className="text-warn">Your STRK may not cover the network fee.</p>}
              {asks > 0 && <p className="text-mut">Your STARKPad account will ask you to confirm {asks === 1 ? "one revoke" : `${asks} revokes`}: those contracts are not on its auto-approve list.</p>}
              <button type="button" className="btn-primary min-h-[44px] w-full disabled:opacity-40" disabled={busy || !fee || fee.raw === null} onClick={() => void revoke()}>{phase === "signing" ? "Confirm in your wallet" : phase === "landing" ? "Waiting for the receipt" : `Revoke ${chosen.length}`}</button>
            </div>
          )}
          {revoked.length > 0 && (
            <p className="text-[12px] text-up" role="status">{revoked.length} revoked (success receipt read). {[...new Set(revoked.map((r) => r.hash))].map((h, i) => <a key={h} className="ml-1 underline" href={voyager("tx", h)} target="_blank" rel="noreferrer">transaction {i + 1}</a>)}</p>
          )}
        </div>
      )}
    </div>
  );
}
