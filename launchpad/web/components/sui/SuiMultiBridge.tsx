"use client";
// Sui <-> EVM multi-wallet bridge (one -> many, many -> one, many -> many), the Sui counterpart of
// MultiBridge. Routes are LI.FI (Relay has no Sui), each pair quoted AND checked by /api/sui/bridge.
// Senders: the connected wallet (Sui via dapp-kit on MAINNET, or the EVM wallet) or pasted keys held
// in this tab's memory only. Logic: lib/client/suiMultiBridge.ts; checks: lib/sui/bridge.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { Transaction } from "@mysten/sui/transactions";
import { useToast } from "@/components/Toast";
import { SuiWalletProviders, SuiConnectList, captureSigner, signAndExecute, useSuiSigner } from "@/components/move/SuiTrade";
import { payerFor, fmtUnits } from "@/lib/client/relay";
import { balancesOf, keepBack, parseKeys } from "@/lib/client/multiBridge";
import {
  SUI_MAINNET_LP, planBridge, quoteBridge, sendBridge, suiBalancesOf, suiKeepBack, trackBridge,
  type BKey, type BPair, type BRow, type Mode, type SuiWalletSign,
} from "@/lib/client/suiMultiBridge";
import SuiCctpBridge from "@/components/sui/SuiCctpBridge";
import { useSenderBalances } from "@/lib/client/useSenderBalances";
import { EVM_ASSETS, SUI_ASSETS, assetLabel, findAsset, parseBridgeDests, parseSuiKeys, type BridgeAsset } from "@/lib/sui/bridge";

const MODES: [Mode, string][] = [["one2many", "One → many"], ["many2one", "Many → one"], ["many2many", "Many → many"]];
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const decimalsOf = (a: BridgeAsset) => a.decimals;

export default function SuiMultiBridge() {
  // USDC Arc/EVM ⇄ Sui goes over Circle CCTP (cheapest, and the only Arc route); LI.FI for SUI and other assets.
  const [route, setRoute] = useState<"cctp" | "lifi">("cctp");
  return (
    <SuiWalletProviders lp={SUI_MAINNET_LP}>
      <div className="mb-3 flex flex-wrap gap-1.5">
        <Chip on={route === "cctp"} onClick={() => setRoute("cctp")}>USDC · Arc / EVM ⇄ Sui (Circle)</Chip>
        <Chip on={route === "lifi"} onClick={() => setRoute("lifi")}>SUI &amp; other assets (LI.FI)</Chip>
      </div>
      {route === "cctp" ? <SuiCctpBridge /> : <Inner />}
    </SuiWalletProviders>
  );
}

function Inner() {
  const toast = useToast();
  const signer = useSuiSigner(SUI_MAINNET_LP);
  const [mode, setMode] = useState<Mode>("one2many");
  // SUI by default: LI.FI cannot build a USDC-on-Sui source today (UnusedValueWithoutDrop, measured 2026-10-27).
  const [fromKey, setFromKey] = useState(SUI_ASSETS[0].key);
  const from = findAsset(fromKey)!;
  const toChoices = from.side === "sui" ? EVM_ASSETS : SUI_ASSETS;
  const [toKey, setToKey] = useState(EVM_ASSETS.find((a) => a.chainId === 8453 && a.symbol === "USDC")!.key);
  const to = findAsset(toKey) && findAsset(toKey)!.side !== from.side ? findAsset(toKey)! : toChoices[0];
  useEffect(() => { if (findAsset(toKey)?.side === from.side) setToKey(toChoices[0].key); }, [from.side, toKey, toChoices]);

  const [senders, setSenders] = useState<"connected" | "keys">("connected");
  const [keysText, setKeysText] = useState("");
  const [keys, setKeys] = useState<BKey[]>([]);
  const [keyErrors, setKeyErrors] = useState<string[]>([]);
  const [destText, setDestText] = useState("");
  const [each, setEach] = useState("");
  const [useMax, setUseMax] = useState(false);
  const [pairs, setPairs] = useState<BPair[]>([]);
  const [rows, setRows] = useState<BRow[]>([]);
  const [busy, setBusy] = useState(false);
  const dead = useRef(false);
  useEffect(() => () => { dead.current = true; }, []);

  const connected = from.side === "sui" ? (signer.account?.address ?? null) : payerFor(from);
  useEffect(() => { if (mode !== "one2many" && senders === "connected") setSenders("keys"); }, [mode, senders]);
  useEffect(() => {
    let off = false;
    if (senders !== "keys") { setKeys([]); setKeyErrors([]); return; }
    if (from.side === "sui") { const r = parseSuiKeys(keysText); setKeys(r.wallets); setKeyErrors(r.errors); }
    else void parseKeys(keysText, "evm").then((r) => { if (!off) { setKeys(r.wallets.map((w) => ({ vm: "evm" as const, address: w.address, secret: w.secret, amount: w.amount }))); setKeyErrors(r.errors); } });
    return () => { off = true; };
  }, [keysText, senders, from.side]);

  const sources = senders === "keys" ? keys : [];
  const { dests, errors: destErrors } = useMemo(() => parseBridgeDests(destText, to.side), [destText, to.side]);
  const plan = useMemo(() => planBridge(mode, { sources, connected, dests, each: useMax ? "0" : each, decimals: decimalsOf(from) }), [mode, sources, connected, dests, each, useMax, from]);
  const total = plan.pairs.reduce((a, p) => a + p.amount, 0n);
  // Live sender balances, refreshed on their own (Sui coin or the EVM origin token).
  const senderAddrs = useMemo(() => (senders === "keys" ? sources.map((w) => w.address) : connected ? [connected] : []), [senders, sources, connected]);
  const live = useSenderBalances(senderAddrs, (a) => (from.side === "sui" ? suiBalancesOf(a, from.coinType) : balancesOf(a, from)), from.key);

  // the connected Sui wallet signs one prepared tx at a time (the wallet must be on Sui mainnet)
  const suiWallet: SuiWalletSign = async (address, bytesB64) => {
    const who = captureSigner(signer);
    if (who.account.address !== address) throw new Error("The connected Sui account is not this pair's sender.");
    const tx = Transaction.from(bytesB64);
    const prepared = { bytes: Uint8Array.from(atob(bytesB64), (c) => c.charCodeAt(0)), json: await tx.toJSON() };
    return (await signAndExecute(SUI_MAINNET_LP, signer, who, prepared)).digest;
  };

  const run = async () => {
    if (plan.error) { toast({ kind: "err", text: plan.error }); return; }
    let ps = plan.pairs;
    setBusy(true);
    try {
      if (useMax) {
        const bals = from.side === "sui" ? await suiBalancesOf(ps.map((p) => p.from), from.coinType) : await balancesOf(ps.map((p) => p.from), from);
        const kb = from.side === "sui" ? suiKeepBack(from.coinType) : keepBack(from);
        ps = ps.map((p, i) => ({ ...p, amount: bals[i] > kb ? bals[i] - kb : 0n }));
      }
      ps = ps.filter((p) => p.amount > 0n);
      if (!ps.length) { toast({ kind: "err", text: "Nothing to send - set an amount (or the senders hold none)." }); return; }
      setPairs(ps);
      setRows(ps.map(() => ({ phase: "quoting" })));
      const set = (i: number, s: Partial<BRow>) => { if (!dead.current) setRows((r) => r.map((x, k) => (k === i ? { ...x, ...s } : x))); };
      const quotes = await quoteBridge(ps, from, to);
      quotes.forEach((q, i) => set(i, "error" in q ? { phase: "failed", note: q.error } : { phase: "idle", quote: q.quote }));
      const sent: { i: number; txHash: string }[] = [];
      await sendBridge(ps, quotes, from, to, (i, s) => { set(i, s); if (s.phase === "sent" && s.tx) sent.push({ i, txHash: s.tx }); }, from.side === "sui" ? suiWallet : null);
      toast({ kind: sent.length ? "ok" : "err", text: `${sent.length} of ${ps.length} transfer${ps.length === 1 ? "" : "s"} sent - following delivery (~20 min)` });
      await trackBridge(sent, from, to, set, () => dead.current);
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message.slice(0, 160) });
    } finally { if (!dead.current) setBusy(false); }
  };

  const done = rows.filter((r) => r.phase === "done").length;
  const failed = rows.filter((r) => r.phase === "failed").length;
  const outQuote = rows.find((r) => r.quote)?.quote;

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1">
        {MODES.map(([m, l]) => (
          <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m}
            className={`rounded-lg px-2 py-1.5 text-xs font-semibold transition ${mode === m ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{l}</button>
        ))}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block text-[11px] text-mut">From
          <select value={fromKey} onChange={(e) => setFromKey(e.target.value)} disabled={busy} className="input mt-1 w-full">
            {[...SUI_ASSETS, ...EVM_ASSETS].map((a) => <option key={a.key} value={a.key}>{assetLabel(a)}</option>)}
          </select>
        </label>
        <label className="block text-[11px] text-mut">To
          <select value={to.key} onChange={(e) => setToKey(e.target.value)} disabled={busy} className="input mt-1 w-full">
            {toChoices.map((a) => <option key={a.key} value={a.key}>{assetLabel(a)}</option>)}
          </select>
        </label>
      </div>

      <div>
        <div className="mb-1 text-[11px] text-mut">Senders</div>
        <div className="flex flex-wrap gap-1.5">
          {mode === "one2many" && <Chip on={senders === "connected"} onClick={() => setSenders("connected")}>Connected {from.side === "sui" ? "Sui" : "EVM"} wallet{connected ? ` · ${short(connected)}` : ""}</Chip>}
          <Chip on={senders === "keys"} onClick={() => setSenders("keys")}>Wallet keys</Chip>
        </div>
        {senders === "connected" && from.side === "sui" && !signer.account && <div className="mt-1.5"><SuiConnectList title="Connect a Sui wallet (mainnet)" /></div>}
        {senders === "connected" && from.side === "sui" && signer.wrongNetwork && <div className="mt-1 text-[10px] text-down">Switch your Sui wallet to mainnet.</div>}
        {senders === "keys" && (
          <>
            <textarea value={keysText} onChange={(e) => setKeysText(e.target.value)} disabled={busy} rows={4} spellCheck={false}
              placeholder={from.side === "sui" ? "One Sui private key per line (suiprivkey1… or 0x 32-byte), optional ,amount" : "One private key per line (0x…), optional ,amount"}
              className="input mt-1.5 w-full font-mono text-[11px]" />
            <div className="mt-1 text-[10px] text-mut">Keys stay in this tab&apos;s memory only - never saved or sent. {keys.length ? `${keys.length} wallet${keys.length === 1 ? "" : "s"} read.` : ""}</div>
            {keyErrors.slice(0, 3).map((e) => <div key={e} className="text-[10px] text-down">{e}</div>)}
          </>
        )}
      </div>

      <label className="block text-[11px] text-mut">{mode === "many2one" ? "Destination address" : "Destination addresses (one per line, optional ,amount)"}
        <textarea value={destText} onChange={(e) => setDestText(e.target.value)} disabled={busy} rows={mode === "many2one" ? 1 : 4} spellCheck={false}
          placeholder={to.side === "sui" ? "Sui address (0x + 64 hex)" : "0x address"} className="input mt-1 w-full font-mono text-[11px]" />
        {destErrors.slice(0, 3).map((e) => <span key={e} className="block text-[10px] text-down">{e}</span>)}
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-mut">Amount each
          <input value={each} onChange={(e) => setEach(e.target.value)} disabled={busy || useMax} inputMode="decimal" placeholder="0.0" className="input w-28 text-right font-mono" />
          <span>{from.symbol}</span>
        </label>
        {senders !== "connected" && (
          <label className="flex items-center gap-1.5 text-[11px] text-mut">
            <input type="checkbox" checked={useMax} onChange={(e) => setUseMax(e.target.checked)} disabled={busy} /> Send each wallet&apos;s full balance{from.side === "sui" && from.symbol === "SUI" ? " (keeps 0.02 SUI for gas)" : ""}
          </label>
        )}
      </div>

      {senderAddrs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-mut">
          <span>{senderAddrs.length === 1 ? "Sender holds" : `${senderAddrs.length} senders hold`} <b className="font-mono text-fg">{live.at ? fmtUnits(live.total, decimalsOf(from)) : "…"} {from.symbol}</b>{live.at && live.empty && senderAddrs.length > 1 ? ` · ${live.empty} empty` : ""}</span>
          {live.at > 0 && <span className="text-[10px] text-up">● live</span>}
        </div>
      )}
      <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2.5 text-[11px]">
        {plan.error ? <span className="text-mut">{plan.error}</span> : (
          <span className="text-fg">{plan.pairs.length} transfer{plan.pairs.length === 1 ? "" : "s"} · {useMax ? "full balances" : `${fmtUnits(total, decimalsOf(from))} ${from.symbol} total`} · {assetLabel(from)} → {assetLabel(to)} · via LI.FI (Sui mainnet, ~20 min){outQuote ? (outQuote.platformFeeBps ? ` · ${outQuote.platformFeeBps / 100}% bridge fee in the route` : " · no platform fee on this route") : ""}</span>
        )}
      </div>

      <button type="button" onClick={() => void run()} disabled={busy || !!plan.error || (!useMax && total <= 0n)} className="btn-primary w-full py-2.5 text-[14px] font-semibold disabled:opacity-40">
        {busy ? "Working…" : `Send ${plan.pairs.length || ""} at once`}
      </button>

      {rows.length > 0 && (
        <div className="max-h-72 overflow-y-auto rounded-xl border border-white/[0.06]">
          <div className="sticky top-0 flex justify-between bg-black/40 px-2.5 py-1.5 text-[11px] text-mut">
            <span>{pairs.length} transfers</span><span>{done} delivered{failed ? ` · ${failed} failed` : ""}</span>
          </div>
          <table className="w-full text-[11px]">
            <tbody>
              {pairs.map((p, i) => {
                const r = rows[i] ?? { phase: "idle" };
                return (
                  <tr key={`${p.from}:${p.to}:${i}`} className="border-t border-white/[0.05]">
                    <td className="p-2 font-mono text-mut">{short(p.from)} → {short(p.to)}</td>
                    <td className="p-2 text-right font-mono text-fg">{fmtUnits(p.amount, decimalsOf(from))} {from.symbol}</td>
                    <td className="p-2 text-right font-mono text-mut">{r.quote ? `${fmtUnits(r.quote.toAmount, r.quote.toDecimals || decimalsOf(to))} ${r.quote.toSymbol}` : ""}</td>
                    <td className={`p-2 text-right ${r.phase === "done" ? "text-up" : r.phase === "failed" ? "text-down" : "text-mut"}`} title={r.note ?? r.tx}>
                      {r.phase === "failed" ? `failed${r.note ? `: ${r.note.slice(0, 40)}` : ""}` : r.phase}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${on ? "border-acc/50 bg-acc/15 text-acc" : "border-white/10 text-mut hover:text-fg"}`}>{children}</button>
  );
}
