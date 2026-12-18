"use client";
// Owner: Uni stock v2 migration, phase 1 (lib/mirrorsV2Deploy.ts holds every step). Same pattern as OwnerMirrorsDeploy:
// each step reads the chain and shows done/pending; "Run" sends only what the next step still needs, from the connected
// owner wallet (0xa627…4444), as one wallet batch where the wallet can. Rerunning is safe. The site keeps trading v1
// until phase 2 switches it to the v2 addresses.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatEther, getAddress, type PublicClient } from "viem";
import { getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { errText, isRejection, sendWalletCalls } from "@/lib/client/walletBatch";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";

type Engine = typeof import("@/lib/mirrorsV2Deploy");
type Row = { id: string; title: string; desc: string; gas: string; chainId: number; done: boolean; note: string };
const ARC_TX_GAS_CAP = 16_777_216n; // Arc refuses a transaction above 2^24 gas
const CHAINS: Record<number, { name: string; unit: string }> = { 5042: { name: "Arc", unit: "USDC" }, 8453: { name: "Base", unit: "ETH" }, 4663: { name: "Robinhood", unit: "ETH" } };

export function OwnerMirrorsV2() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const [eng, setEng] = useState<Engine | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [bal, setBal] = useState<Record<number, bigint | null>>({});
  const [busy, setBusy] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const show = cfg.chainId === 5042;

  useEffect(() => { if (show) void import("@/lib/mirrorsV2Deploy").then(setEng); }, [show]);
  const steps = useMemo(() => (eng ? eng.mirrorsV2Steps() : []), [eng]);
  const read = useCallback((chainId: number) => getPublicClient(wagmiConfig, { chainId }) as unknown as PublicClient, []);

  const refresh = useCallback(async () => {
    if (!eng) return;
    const ctx = { read, prices: {} };
    setRows(await Promise.all(steps.map(async (s) => ({ id: s.id, title: s.title, desc: s.desc, gas: s.gas, chainId: s.chainId, ...(await s.status(ctx).catch(() => ({ done: false, note: "unreadable" }))) }))));
    const b: Record<number, bigint | null> = {};
    for (const id of Object.keys(CHAINS).map(Number)) b[id] = await read(id).getBalance({ address: eng.OWNER }).catch(() => null);
    setBal(b);
  }, [eng, steps, read]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!show) return null;
  const isOwner = !!address && !!eng && getAddress(address) === eng.OWNER;
  const next = rows?.find((r) => !r.done) ?? null;

  async function runNext() {
    if (!eng || !next || !isOwner) return;
    const step = steps.find((s) => s.id === next.id)!;
    const chainName = CHAINS[step.chainId]?.name ?? `chain ${step.chainId}`;
    const say = (m: string) => setLog((l) => [...l, m]);
    let at = "preparing";
    setBusy(step.id);
    try {
      const batches = await step.build({ read, prices: {} });
      if (!batches.length) { toast({ kind: "ok", text: "Nothing left to send for this step." }); return; }
      at = "switching network";
      await switchChain(wagmiConfig, { chainId: step.chainId });
      const c = read(step.chainId);
      let n = 0;
      // one call: gas estimated now (later calls depend on earlier ones), kept under Arc's cap, balance checked, sent, confirmed
      const sendOne = async (call: { to: `0x${string}`; data: `0x${string}`; value?: bigint }, k: number) => {
        const value = call.value ?? 0n;
        at = `call ${k}: estimating gas`;
        const g = await c.estimateGas({ account: eng.OWNER, to: call.to, data: call.data, value });
        let gas = (g * 12n) / 10n;
        if (step.chainId === 5042) {
          if (g >= ARC_TX_GAS_CAP) throw new Error(`call ${k} needs ${g} gas, over Arc's per-transaction cap`);
          if (gas >= ARC_TX_GAS_CAP) gas = ARC_TX_GAS_CAP - 1n;
        }
        const [have, price] = await Promise.all([c.getBalance({ address: eng.OWNER }), c.getGasPrice().catch(() => 0n)]);
        if (have < value + gas * price) throw new Error(`${chainName} needs about ${Number(formatEther(value + gas * price)).toFixed(6)} ${CHAINS[step.chainId]?.unit ?? ""} for call ${k}, the wallet has ${Number(formatEther(have)).toFixed(6)}. Top it up and run again (it resumes).`);
        at = `call ${k}: waiting for the wallet`;
        say(`${step.id}: call ${k}: confirm in your wallet…`);
        const h = await sendTransaction(wagmiConfig, { chainId: step.chainId, to: call.to, data: call.data, gas, ...(value ? { value } : {}) });
        at = `call ${k}: waiting for the chain`;
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: step.chainId, hash: h, timeout: 240_000 });
        if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
        say(`${step.id}: call ${k} ${h.slice(0, 10)}… ok`);
      };
      for (const b of batches) {
        const base = n;
        at = `calls ${base + 1}-${base + b.length}`;
        await sendWalletCalls({
          chainId: step.chainId,
          calls: b,
          sendOne: (call, i) => sendOne(call, base + i + 1),
          onProgress: (done, total, note) => say(`${step.id}: ${note} (${base + done}/${base + total})`),
        });
        n += b.length;
      }
      toast({ kind: "ok", text: `${step.title}: sent.` });
    } catch (e) {
      if (!isRejection(e)) {
        const msg = `${step.id} (${chainName}), ${at}: ${errText(e)}`;
        say(`FAILED ${msg}`);
        toast({ kind: "err", text: msg });
      }
    } finally {
      setBusy("");
      void refresh();
    }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni stocks v2: migrate (phase 1)</h2>
        <span className="text-[12px] text-mut">{rows ? `${rows.filter((r) => r.done).length}/${rows.length} steps done` : "reading…"}</span>
      </div>
      <p className="hint">
        Replaces every v1 Uni stock with a plain v2 token (no transfer hook, no freeze, burns only with the holder&apos;s approval) on a new vault, relay and hub,
        each still backed 1:1 by the real Robinhood stock. Run in order: pause v1 deposits, deploy, list and wire, stop v1 minting, then move this wallet&apos;s v1 to v2.
        Each step reads the chain first, so you can stop and come back. The site runs v2 since phase 2; the last steps clean up what the retired v1 lane left behind.
      </p>
      <div className="grid grid-cols-3 gap-2">
        {Object.entries(CHAINS).map(([id, ch]) => (
          <div key={id} className="rounded-xl border border-white/[0.07] bg-black/20 p-2 text-[11px]">
            <div className="text-mut">{ch.name}</div>
            <div>{bal[Number(id)] == null ? "-" : Number(formatEther(bal[Number(id)]!)).toFixed(4)} {ch.unit}</div>
          </div>
        ))}
      </div>
      <ol className="space-y-1">
        {(rows ?? []).map((r, i) => (
          <li key={r.id} className="rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span>{i + 1}. {r.title}</span>
              <span className={r.done ? "text-up" : "text-mut"}>{r.done ? "done ✓" : r.note}</span>
            </div>
            <div className="text-[11px] text-mut">{r.desc} · {r.gas}{r.done ? ` · ${r.note}` : ""}</div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!isOwner || !next || !!busy} onClick={() => void runNext()} className="btn-primary btn-sm disabled:opacity-40">
          {busy ? "Sending…" : !rows ? "Reading…" : next ? `Run: ${next.title}` : "All done ✓"}
        </button>
        {!isOwner && <span className="text-[11px] text-warn">Connect 0xa627…4444 to run these steps.</span>}
        {rows && !next && <span className="text-[11px] text-mut">Phase 1 done. Phase 2 switches the site to v2.</span>}
      </div>
      {log.length > 0 && <pre className="max-h-32 overflow-auto rounded-lg bg-black/30 p-2 text-[10px] text-mut">{log.join("\n")}</pre>}
    </div>
  );
}
