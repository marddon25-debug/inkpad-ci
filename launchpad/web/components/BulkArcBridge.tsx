"use client";
import { useCctpBalance } from "@/lib/client/liveCctpBalance";
import { refreshBalances } from "@/lib/client/liveBalance";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useChainId, useSwitchChain } from "wagmi";
import type { Address } from "viem";
import { assetChainById, type AssetChain } from "@/lib/assets";
import { ConnectWallet } from "@/components/ConnectWallet";
import { ChainTrigger, Picker, chainTile } from "@/components/PickerKit";
import { ChainLogo } from "@/components/ChainLogo";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { bridgeErrorText } from "@/lib/cctpRecovery";
import { parseRecipients, type BulkRecipient } from "@/lib/bulkRecipients";
import {
  ARC_CHAIN_ID, ARC_LANE, bpsPercent, forwardBudget, formatUsdc, maxFeeFor, parseUsdc, type CctpLane, type TransferMode,
} from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { bridgeFee, cctpChainById, quoteFee, txUrl as laneTxUrl } from "@/lib/client/cctpBridge";
import { arcBulkPreflight, arcBulkSendOne, laneBps, type ArcBulkPreflight } from "@/lib/client/bulkArcBridge";

const MAX_ROWS = 100;
type Dir = "toArc" | "fromArc";
type RowState = "idle" | "sending" | "sent" | "error";
interface Row extends BulkRecipient { state: RowState; txHash?: string; error?: string }

// Chains people bridge with first; the rest alphabetical (same order as the single Arc bridge).
const POPULAR = [8453, 1, 42161, 10, 137, 43114, 130, 59144, 480, 146];
const rank = (id: number) => { const i = POPULAR.indexOf(id); return i === -1 ? 999 : i; };
/** A CCTP lane as the shared chain picker wants it; coin pinned to USDC (the only thing that moves). */
const toAsset = (c: CctpLane): AssetChain => ({
  ...(assetChainById(c.id) ?? { id: c.id, key: c.key, name: c.name, decimals: 18, rpc: c.rpc, explorer: c.explorer, logoURI: c.logoURI, type: "EVM" as const }),
  coin: "USDC",
});

/** Bulk USDC to/from Arc over Circle's CCTP - the Arc lane the LI.FI bulk tool can't carry.
 *  One connected wallet funds up to 100 recipients on the other chain; Circle mints each on the
 *  destination, so a batch of brand-new Arc wallets needs no gas of its own to receive. */
export function BulkArcBridge() {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const { switchChain } = useSwitchChain();
  const toast = useToast();

  const [dir, setDir] = useState<Dir>("toArc");
  const [otherId, setOtherId] = useState(8453);
  const [openPick, setOpenPick] = useState(false);
  const [query, setQuery] = useState("");
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [pre, setPre] = useState<ArcBulkPreflight | null>(null);
  const [preErr, setPreErr] = useState("");
  const [preBusy, setPreBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const stopRef = useRef(false);

  const other: CctpLane = cctpChainById(otherId) ?? CCTP_SOURCE_CHAINS[0];
  const src: CctpLane = dir === "toArc" ? other : ARC_LANE;
  const dst: CctpLane = dir === "toArc" ? ARC_LANE : other;
  const otherAsset = useMemo(() => toAsset(other), [other]);
  const wrongChain = isConnected && walletChainId !== src.id;

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CCTP_SOURCE_CHAINS.map(toAsset)
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.key.toLowerCase().includes(q))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
  }, [query]);

  // Carry completed rows across a re-parse (a bridge can't be undone - a "sent" row must not
  // return to idle under the Send button). Address+amount is a unique identity (parse de-dupes).
  useEffect(() => {
    const { rows: r, errors } = parseRecipients(text, MAX_ROWS);
    setRows((prev) => {
      const done = new Map(prev.filter((x) => x.state === "sent").map((x) => [`${x.address.toLowerCase()}|${x.amount}`, x]));
      return r.map((row) => {
        const prior = done.get(`${row.address.toLowerCase()}|${row.amount}`);
        return prior ? { ...row, state: prior.state, txHash: prior.txHash } : { ...row, state: "idle" as RowState };
      });
    });
    setParseErrors(errors);
  }, [text]);

  // Preflight (lane both ends + live fee + balance) whenever the route or wallet changes. A
  // throttled public RPC is transient; the Send button simply waits for a good read.
  useEffect(() => {
    if (!isConnected || !address) { setPre(null); setPreErr(""); return; }
    let dead = false; setPreBusy(true); setPreErr("");
    arcBulkPreflight(src, dst, address)
      .then((p) => { if (!dead) { setPre(p); setPreErr(""); } })
      .catch((e: any) => { if (!dead) { setPre(null); setPreErr(bridgeErrorText(e)); } })
      .finally(() => { if (!dead) setPreBusy(false); });
    return () => { dead = true; };
  }, [src, dst, address, isConnected]);

  const totalRaw = useMemo(() => {
    try { return rows.reduce((s, r) => s + (parseUsdc(r.amount) ?? 0n), 0n); } catch { return 0n; }
  }, [rows]);
  // The USDC balance stays live on its own (same store as the main bridge: 2.5 s, focus, after a send).
  const liveBal = useCctpBalance(src, isConnected ? address : null);
  const balance = liveBal.value?.balance ?? pre?.balance ?? null;
  const overBal = balance !== null && totalRaw > 0n && totalRaw > balance;
  const bps = pre ? laneBps(pre.fees, pre.mode) : 0;
  const sentCount = rows.filter((r) => r.state === "sent").length;

  // The fees this batch will pay, summed across recipients - the same three the single bridge
  // discloses, computed the same way. Platform = UniPad's cut (to the fee wallet); Circle =
  // the protocol finality fee; delivery = Circle minting each transfer on the destination.
  const fee = useMemo(() => {
    const cfg = bridgeFee();
    const fwd = pre ? pre.fees.forward[pre.mode] : null;
    const deliveryEach = fwd ? forwardBudget(fwd) : 0n;
    let platform = 0n, circleMax = 0n, delivery = 0n;
    for (const r of rows) {
      const amt = parseUsdc(r.amount) ?? 0n;
      if (amt <= 0n) continue;
      const { fee: pf, burn } = quoteFee(amt, address);
      platform += pf;
      circleMax += maxFeeFor(burn, bps);
      delivery += deliveryEach;
    }
    const totalMax = platform + circleMax + delivery;
    return { platformBps: cfg.bps, platformRecipient: cfg.recipient, platform, circleMax, delivery, totalMax, receiveMin: totalRaw > totalMax ? totalRaw - totalMax : 0n };
  }, [rows, pre, bps, totalRaw, address]);

  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function sendAll() {
    if (!pre || !address) return;
    setRunning(true); stopRef.current = false;
    let ok = 0, failed = 0, approvedOnce = pre.allowance >= totalRaw; // one unlimited approval covers the batch
    for (let i = 0; i < rows.length; i++) {
      if (stopRef.current) break;
      const r = rows[i];
      if (r.state === "sent") continue;
      const amount = parseUsdc(r.amount);
      if (!amount || amount <= 0n) { setRow(i, { state: "error", error: "bad amount" }); failed++; continue; }
      try {
        setRow(i, { state: "sending", error: undefined });
        const h = await arcBulkSendOne({
          src, dst, amount, recipient: r.address as Address, mode: pre.mode, fees: pre.fees,
          approval: approvedOnce ? "exact" : "unlimited", owner: address,
        });
        approvedOnce = true; // after the first burn the messenger is approved for the rest
        setRow(i, { state: "sent", txHash: h });
        ok++;
      } catch (e: any) {
        setRow(i, { state: "error", error: bridgeErrorText(e) });
        failed++;
        if (/reject|denied|cancell?ed/i.test(String(e?.message ?? ""))) { stopRef.current = true; break; }
      }
    }
    setRunning(false);
    // refresh the balance/allowance for an accurate "remaining" on the next pass
    if (address) { arcBulkPreflight(src, dst, address).then(setPre).catch(() => {}); void refreshBalances(address.toLowerCase()); }
    toast({ kind: failed ? "err" : "ok", text: `Bulk Arc bridge finished - ${ok} sent${failed ? `, ${failed} failed` : ""}.` });
  }

  const arcTile = (
    <div className="flex items-center gap-2.5 rounded-xl border border-acc/25 bg-acc/[0.05] px-3 py-2.5">
      <ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={20} />
      <span className="flex-1 truncate font-semibold text-fg">Arc <span className="font-normal text-mut">· native USDC</span></span>
    </div>
  );

  return (
    <div className="space-y-3">
      {/* direction - which side is Arc */}
      <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1">
        {([["toArc", "Fund Arc wallets"], ["fromArc", "Send from Arc"]] as const).map(([d, label]) => (
          <button key={d} onClick={() => { setDir(d); }} aria-pressed={dir === d}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${dir === d ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>
            {label}
          </button>
        ))}
      </div>

      {/* route: Arc on one side, a CCTP chain on the other */}
      <div className="grid items-end gap-2 sm:grid-cols-2">
        <div className="relative">
          <div className="label mb-1">{dir === "toArc" ? "From" : "To"}</div>
          <ChainTrigger chain={otherAsset} open={openPick} label={dir === "toArc" ? "From" : "To"} onClick={() => setOpenPick((o) => !o)} />
          <Picker open={openPick} onClose={() => setOpenPick(false)} items={items}
            onPick={(c) => setOtherId(c.id)} onSearch={setQuery} placeholder={`Search ${CCTP_SOURCE_CHAINS.length} USDC chains…`}
            render={chainTile} variant="grid" selected={(c) => c.id === otherId} />
        </div>
        <div className="relative">
          <div className="label mb-1">{dir === "toArc" ? "To" : "From"}</div>
          {arcTile}
        </div>
      </div>

      {/* asset: USDC only on Arc lanes */}
      <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px] text-mut">
        Asset <b className="text-fg">USDC</b> · Circle mints each transfer on {dst.name}, so recipients need no gas to receive
        {pre && <> · {pre.mode === "fast" ? "fast" : "standard"} finality, Circle fee {bpsPercent(bps)}</>}
      </div>

      {/* recipients */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="label">Recipients on {dst.name} - one per line ({rows.length}/{MAX_ROWS})</span>
          <div className="flex items-center gap-2 text-[11px]">
            <label className="cursor-pointer rounded-lg border border-acc/40 bg-acc/10 px-2 py-1 font-semibold text-acc transition hover:bg-acc/20">
              Upload CSV
              <input aria-label="Upload Arc bridge transfer list" type="file" accept=".csv,text/csv,text/plain" className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]; e.currentTarget.value = "";
                  if (!f) return;
                  if (f.size > 512 * 1024) return toast({ kind: "err", text: "CSV too large (max 512KB)." });
                  const fr = new FileReader();
                  fr.onload = () => { setText(String(fr.result ?? "").trim()); toast({ kind: "ok", text: `Loaded ${f.name}.` }); };
                  fr.onerror = () => toast({ kind: "err", text: "Couldn't read that file." });
                  fr.readAsText(f);
                }} />
            </label>
            {rows.length > 0 && <button onClick={() => setText("")} className="text-mut transition hover:text-danger">clear</button>}
          </div>
        </div>
        <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}
          placeholder={"0xAbC…123, 25\n0xDeF…456, 10.5\n0x789…abc 100"}
          className="input min-h-[120px] w-full font-mono text-xs" />
        {parseErrors.length > 0 && (
          <ul className="mt-1.5 space-y-0.5 text-[11px] text-warn">{parseErrors.slice(0, 4).map((e, i) => <li key={i}>· {e}</li>)}</ul>
        )}
      </div>

      {/* totals */}
      {rows.length > 0 && (
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5 text-[11px]">
          <div className="flex items-center justify-between"><span className="text-mut">Recipients</span><span className="font-mono text-fg">{rows.length}</span></div>
          <div className="flex items-center justify-between"><span className="text-mut">Total to send</span>
            <span className={`font-mono font-bold ${overBal ? "text-danger" : "text-fg"}`}>{formatUsdc(totalRaw)} USDC</span></div>
          {isConnected && balance !== null && <div className="flex items-center justify-between"><span className="text-mut">Your {src.name} USDC</span><span className="font-mono text-fg">{formatUsdc(balance)}{liveBal.value && <span className="ml-1 text-[10px] text-up">●</span>}</span></div>}
          {overBal && <div className="mt-1 text-danger">Exceeds your USDC balance on {src.name}.</div>}
          {pre && (
            <div className="mt-2 space-y-1 border-t border-white/[0.06] pt-2">
              <div className="flex items-center justify-between"><span className="text-mut">UniPad fee ({bpsPercent(fee.platformBps)}{fee.platformRecipient ? "" : ", off"})</span><span className="font-mono text-fg">{formatUsdc(fee.platform)} USDC</span></div>
              <div className="flex items-center justify-between"><span className="text-mut">Circle bridge fee (≤ {bpsPercent(bps)})</span><span className="font-mono text-fg">≤ {formatUsdc(fee.circleMax)} USDC</span></div>
              {fee.delivery > 0n && <div className="flex items-center justify-between"><span className="text-mut">Circle delivery (mints on {dst.name})</span><span className="font-mono text-fg">{formatUsdc(fee.delivery)} USDC</span></div>}
              <div className="flex items-center justify-between font-semibold"><span className="text-mut">Recipients receive ≈</span><span className="font-mono text-fg">{formatUsdc(fee.receiveMin)} USDC</span></div>
              <div className="pt-0.5 text-[10px] text-mut/80">Plus {src.name} network gas ({src.id === ARC_CHAIN_ID ? "USDC" : "the chain's gas coin"}) for one approval + {rows.length} transfer{rows.length === 1 ? "" : "s"}. UniPad fee → the platform; referrers earn 20% of it.</div>
            </div>
          )}
          <div className="mt-1 text-mut">Each recipient is a separate burn - you’ll sign one approval, then {rows.length} transfer{rows.length > 1 ? "s" : ""}.</div>
        </div>
      )}

      {/* per-row progress */}
      {rows.length > 0 && (
        <div className="max-h-56 overflow-auto rounded-lg border border-white/[0.06]">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-2 border-b border-white/[0.04] px-2.5 py-1.5 text-[11px] last:border-0">
              <span className="w-5 shrink-0 text-mut">{i + 1}</span>
              <span className="flex-1 truncate font-mono text-fg">{shortAddr(r.address)}</span>
              <span className="shrink-0 font-mono text-mut">{r.amount} USDC</span>
              <span className="w-20 shrink-0 text-right">
                {r.state === "sent" ? <a href={laneTxUrl(src, r.txHash!)} target="_blank" rel="noopener noreferrer" className="text-up hover:underline">sent ↗</a>
                  : r.state === "sending" ? <span className="text-acc">signing…</span>
                  : r.state === "error" ? <span className="text-danger" title={r.error}>failed</span>
                  : <span className="text-mut">-</span>}
              </span>
            </div>
          ))}
        </div>
      )}

      {preErr && <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[11px] text-danger">{preErr}</div>}

      {/* actions */}
      {!isConnected ? (
        <ConnectWallet />
      ) : wrongChain ? (
        <button onClick={() => switchChain({ chainId: src.id }, { onError: (e: any) => toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Couldn't switch network" }) })}
          className="btn-primary w-full">Switch wallet to {src.name}</button>
      ) : (
        <button onClick={sendAll} disabled={running || preBusy || !pre || !rows.length || overBal} className="btn-primary w-full">
          {running ? "Sending…" : preBusy ? "Checking lane…" : sentCount ? `Send remaining (${rows.length - sentCount})` : `Bridge to ${rows.length || ""} ${dst.name} wallet${rows.length === 1 ? "" : "s"}`.replace(/\s+/g, " ").trim()}
        </button>
      )}
      {running && <button onClick={() => { stopRef.current = true; }} className="w-full text-center text-[11px] text-mut hover:text-danger">stop after the current one</button>}

      <p className="text-center text-[10px] leading-relaxed text-mut">
        Each transfer is signed by your wallet and minted on {dst.name} by Circle. We never ask for private keys.
      </p>
    </div>
  );
}
