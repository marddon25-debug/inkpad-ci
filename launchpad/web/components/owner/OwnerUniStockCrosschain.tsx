"use client";
// Owner: put $UNIPAD and the v2 Uni stocks on other chains through Circle's CCTP for third-party tokens (lib/cctpx.ts,
// lib/client/cctpx.ts: the same flow launched tokens use from their own page). Two steps, each read from the chain and
// resumable: (1) register each token on Arc as an OWNERLESS token (free, batches of 10), (2) per chosen chain, pay
// Circle to deploy each token's 1:1 wrapper there (fee quoted live, signed at most 30% above the figure shown).
// Registration is permanent and only ever on the token's home, so the stocks wait for the v2 switch (never a v1 token).
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { formatEther, getAddress, type Address } from "viem";
import { errText, isRejection } from "@/lib/client/walletBatch";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import mainnet from "@/lib/generated/mirrors-mainnet.json";
import { CCTPX_DESTINATIONS, DEFAULT_DOMAINS, type CctpxDestination } from "@/lib/cctpx";
import { ARC_CHAIN_ID, cctpxStatus, deployHeld, deployQuote, registerAndWrap, type CctpxStatus } from "@/lib/client/cctpx";

const OWNER: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
/** $UNIPAD, the platform token (a LaunchToken: registration measured to simulate at 523,521 gas on Arc mainnet). */
const UNIPAD: Address = "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C";
const V2_LIVE = !!(mainnet as unknown as { legacy?: unknown }).legacy;

type Row = CctpxStatus & { symbol: string };

export function OwnerUniStockCrosschain() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [fees, setFees] = useState<Record<number, bigint | null>>({});
  const [pick, setPick] = useState<Record<number, boolean>>(Object.fromEntries(DEFAULT_DOMAINS.map((d) => [d, true])));
  const [busy, setBusy] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const show = cfg.chainId === ARC_CHAIN_ID;
  const isOwner = !!address && getAddress(address) === OWNER;
  const say = (m: string) => setLog((l) => [...l.slice(-30), m]);

  const refresh = useCallback(async () => {
    const dep = mirrorDeploymentFor(ARC_CHAIN_ID);
    const list: { symbol: string; token: Address }[] = [{ symbol: "UNIPAD", token: UNIPAD }, ...(V2_LIVE && dep ? dep.stocks.map((s) => ({ symbol: s.mirrorSymbol, token: getAddress(s.token) })) : [])];
    const st = await Promise.all(list.map(async (x) => ({ ...(await cctpxStatus(x.token)), symbol: x.symbol })));
    setRows(st);
    const any = st.find((r) => r.id);
    const f: Record<number, bigint | null> = {};
    await Promise.all(CCTPX_DESTINATIONS.map(async (d) => { f[d.domain] = any?.id ? await deployQuote(any.id, d.domain).then((q) => q.fee).catch(() => null) : null; }));
    setFees(f);
  }, []);
  useEffect(() => { if (show) void refresh(); }, [show, refresh]);
  if (!show) return null;

  const unregistered = (rows ?? []).filter((s) => s.registered === false);
  const unknown = (rows ?? []).some((s) => s.registered === null);
  const todo = (d: CctpxDestination) => (rows ?? []).filter((s) => s.registered && s.wrapped[d.domain] === false && !deployHeld(s.token, d.domain));

  async function run(label: string, tokens: Address[], domains: number[]) {
    if (!isOwner || !tokens.length) return;
    setBusy(label);
    try {
      const reviewed = Object.fromEntries(domains.map((d) => [d, fees[d] ?? 0n])) as Record<number, bigint>;
      const r = await registerAndWrap({ tokens, domains, payer: OWNER, reviewed, onStep: (s) => say(`${label}: ${s}`) });
      toast({ kind: "ok", text: `${r.registered ? `Registered ${r.registered}. ` : ""}${r.deploys ? `Paid for ${r.deploys} wrapper${r.deploys === 1 ? "" : "s"}: Circle delivers in a few minutes.` : "Nothing left to send."}` });
    } catch (e) { if (!isRejection(e)) { say(`FAILED ${label}: ${errText(e)}`); toast({ kind: "err", text: errText(e) }); } }
    finally { setBusy(""); void refresh(); }
  }

  const n = rows?.length ?? 0;
  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">$UNIPAD and Uni stocks on other chains</h2>
        <button type="button" onClick={() => void refresh()} className="btn-ghost btn-sm">Refresh</button>
      </div>
      <p className="hint">
        Circle&apos;s CCTP moves each token 1:1: it stays locked on Arc and Circle mints a wrapper on the other chain (no UniPad key can touch what&apos;s locked).
        Redeeming a Uni stock for the real stock stays on Arc. 1) register once on Arc (free, about 0.01 USDC gas each), 2) pick chains and pay Circle&apos;s fee per token there.
        {!V2_LIVE && " The Uni stocks join once the site runs v2."}
      </p>
      <div className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
        <span>1. Register on Arc: {rows ? `${n - unregistered.length}/${n}` : "reading…"}{unknown ? " (some unreadable, refresh)" : ""}</span>
        <button type="button" disabled={!isOwner || !!busy || !unregistered.length} onClick={() => void run("register", unregistered.map((s) => s.token), [])} className="btn-primary btn-sm disabled:opacity-40">
          {busy === "register" ? "Sending…" : unregistered.length ? `Register ${unregistered.length}` : "Done ✓"}
        </button>
      </div>
      <ol className="space-y-1">
        {CCTPX_DESTINATIONS.map((d) => {
          const done = (rows ?? []).filter((s) => s.wrapped[d.domain]).length;
          const left = todo(d).length;
          const fee = fees[d.domain];
          return (
            <li key={d.key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={!!pick[d.domain]} onChange={(e) => setPick((p) => ({ ...p, [d.domain]: e.target.checked }))} />
                <span>2. {d.name}: {rows ? `${done}/${n} wrapped` : "…"}</span>
                <span className="text-mut">{fee ? `${Number(formatEther(fee)).toFixed(3)} USDC a token${left ? ` · ${Number(formatEther(fee * BigInt(left))).toFixed(2)} for ${left}` : ""}` : "fee unavailable"}</span>
              </label>
              <button type="button" disabled={!isOwner || !!busy || !pick[d.domain] || !left || !fee || unregistered.length > 0} onClick={() => void run(d.key, todo(d).map((s) => s.token), [d.domain])} className="btn-ghost btn-sm disabled:opacity-40">
                {busy === d.key ? "Sending…" : left ? `Wrap ${left}` : done === n && n ? "Done ✓" : "Waiting"}
              </button>
            </li>
          );
        })}
      </ol>
      {!isOwner && <p className="hint">Connect the owner wallet (0xa627…4444) to run.</p>}
      {log.length > 0 && <pre className="max-h-40 overflow-auto rounded-lg bg-black/30 p-2 text-[11px] text-mut">{log.join("\n")}</pre>}
    </div>
  );
}
