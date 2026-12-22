"use client";
// Multi-wallet bridge: one -> many, many -> one, many -> many, between any two chains the universal bridge routes (Arc,
// the EVM majors, Solana). Senders are the connected wallet, pasted wallet keys (this tab's memory only), or the bundle
// wallets. Every pair is a checked Relay route; key wallets all sign and broadcast at the same moment
// (lib/client/multiBridge.ts).
import { INKPAD, INKPAD_SITE } from "@/lib/inkpad/site";
import { bridgeFeeLabel } from "@/lib/bridge/fee";
import { useEffect, useMemo, useState } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { RELAY_ORIGINS, originKey, type RelayOrigin } from "@/lib/relayBuy";
import { payerFor, fmtUnits } from "@/lib/client/relay";
import { useToast } from "@/components/Toast";
import { getBundleSeed, deriveRecoverySet } from "@/lib/client/bundleDerive";
import { readBundlePositions } from "@/lib/client/arcWalletBundle";
import dynamic from "next/dynamic";
import {
  balancesOf, keepBack, parseDests, parseKeys, planPairs, quoteAll, sendAll, trackAll, toRaw,
  type KeyWallet, type Mode, type Pair, type PairState,
} from "@/lib/client/multiBridge";
import { useSenderBalances } from "@/lib/client/useSenderBalances";
const SuiMultiBridge = dynamic(() => import("@/components/sui/SuiMultiBridge"), { ssr: false });
const AptosMultiBridge = dynamic(() => import("@/components/aptos/AptosMultiBridge"), { ssr: false });

const MODES: [Mode, string, string][] = [
  ["one2many", "One → many", "one wallet sends to many addresses"],
  ["many2one", "Many → one", "many wallets send to one address"],
  ["many2many", "Many → many", "wallet #k sends to address #k"],
];
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const label = (o: RelayOrigin) => `${o.symbol} · ${o.chain}`;

/** INK Launcher's own build opens on ETH from Base to Ink and leaves out the Arc lanes. */
const FIRST = INKPAD_SITE
  ? { from: { chainId: 8453, symbol: "ETH" }, to: { chainId: INKPAD.chainId as number, symbol: "ETH" } }
  : null;
const originOf = (p: { chainId: number; symbol: string }) => RELAY_ORIGINS.find((o) => o.chainId === p.chainId && o.symbol === p.symbol);

export function MultiBridge() {
  const toast = useToast();
  const [mode, setMode] = useState<Mode>("one2many");
  const [sui, setSui] = useState(false);
  const [aptos, setAptos] = useState(false);
  const [fromKey, setFromKey] = useState(originKey((FIRST && originOf(FIRST.from)) || RELAY_ORIGINS.find((o) => o.chain === "Solana" && o.symbol === "USDC")!));
  const [toKey, setToKey] = useState(originKey((FIRST && originOf(FIRST.to)) || RELAY_ORIGINS.find((o) => o.chainId === 5042)!));
  const origin = RELAY_ORIGINS.find((o) => originKey(o) === fromKey)!;
  const dest = RELAY_ORIGINS.find((o) => originKey(o) === toKey)!;
  const [senders, setSenders] = useState<"connected" | "keys" | "bundle">("connected");
  const [keysText, setKeysText] = useState("");
  const [bundleToken, setBundleToken] = useState("");
  const [bundleWallets, setBundleWallets] = useState<KeyWallet[]>([]);
  const [destText, setDestText] = useState("");
  const [each, setEach] = useState("");
  const [useMax, setUseMax] = useState(false);
  const [keys, setKeys] = useState<(KeyWallet & { amount?: string })[]>([]);
  const [keyErrors, setKeyErrors] = useState<string[]>([]);
  const [rows, setRows] = useState<PairState[]>([]);
  const [pairs, setPairs] = useState<Pair[]>([]);
  const [busy, setBusy] = useState(false);

  const connected = payerFor(origin);
  // a many-sender mode can't use one connected wallet; the bundle wallets live on Arc
  useEffect(() => { if (mode !== "one2many" && senders === "connected") setSenders("keys"); }, [mode, senders]);
  useEffect(() => { if (senders === "bundle" && origin.chainId !== 5042) setSenders("keys"); }, [senders, origin.chainId]);
  useEffect(() => {
    let dead = false;
    if (senders !== "keys") { setKeys([]); setKeyErrors([]); return; }
    void parseKeys(keysText, origin.vm === "svm" ? "svm" : "evm").then((r) => { if (!dead) { setKeys(r.wallets); setKeyErrors(r.errors); } });
    return () => { dead = true; };
  }, [keysText, senders, origin.vm]);

  const sources = useMemo(() => (senders === "keys" ? keys : senders === "bundle" ? bundleWallets : []), [senders, keys, bundleWallets]);
  const { dests, errors: destErrors } = useMemo(() => parseDests(destText, dest.vm === "svm" ? "svm" : "evm"), [destText, dest.vm]);
  const plan = useMemo(() => planPairs(mode, { sources, connected, dests, each: useMax ? "0" : each, decimals: origin.decimals }), [mode, sources, connected, dests, each, useMax, origin.decimals]);
  const total = plan.pairs.reduce((a, p) => a + p.amount, 0n);
  // Live sender balances (the connected wallet, the pasted keys or the bundle wallets), refreshed on their own.
  const senderAddrs = useMemo(() => (senders === "connected" ? (connected ? [connected] : []) : sources.map((w) => w.address)), [senders, connected, sources]);
  const live = useSenderBalances(senderAddrs, (a) => balancesOf(a, origin), originKey(origin));

  const loadBundle = async () => {
    if (!isAddress(bundleToken)) { toast({ kind: "err", text: "Paste the token address whose bundle wallets to use." }); return; }
    setBusy(true);
    try {
      const seed = await getBundleSeed();
      const set = deriveRecoverySet(seed, getAddress(bundleToken) as Address, 100);
      const pos = await readBundlePositions(getAddress(bundleToken) as Address, set.map((w) => w.address));
      const withUsdc = set.filter((_, i) => (pos[i]?.usdc ?? 0n) > 60_000n).map((w) => ({ vm: "evm" as const, address: w.address, secret: w.secret }));
      setBundleWallets(withUsdc);
      toast({ kind: withUsdc.length ? "ok" : "info", text: withUsdc.length ? `${withUsdc.length} bundle wallet${withUsdc.length === 1 ? "" : "s"} with USDC loaded` : "None of those bundle wallets hold USDC." });
    } catch (e) { toast({ kind: "err", text: (e as Error).message.slice(0, 140) }); }
    finally { setBusy(false); }
  };

  const run = async () => {
    let ps = plan.pairs;
    if (plan.error) { toast({ kind: "err", text: plan.error }); return; }
    setBusy(true);
    try {
      if (useMax) {
        // every sender's whole balance, minus what its own deposit fee needs
        const bals = await balancesOf(ps.map((p) => p.from), origin);
        ps = ps.map((p, i) => ({ ...p, amount: bals[i] > keepBack(origin) ? bals[i] - keepBack(origin) : 0n }));
      }
      ps = ps.filter((p) => p.amount > 0n);
      if (!ps.length) { toast({ kind: "err", text: "Nothing to send - set an amount (or the senders hold none)." }); return; }
      setPairs(ps);
      setRows(ps.map(() => ({ phase: "quoting" })));
      const set = (i: number, s: Partial<PairState>) => setRows((r) => r.map((x, k) => (k === i ? { ...x, ...s } : x)));
      const quotes = await quoteAll(ps, origin, dest);
      quotes.forEach((q, i) => set(i, "error" in q ? { phase: "failed", note: q.error } : { phase: "idle", quote: q.quote }));
      await sendAll(ps, quotes, (i, s) => set(i, s), connected);
      const sent = quotes.map((q, i) => ({ i, q })).filter(({ q }) => !("error" in q)).map(({ i, q }) => ({ i, requestId: (q as { quote: { requestId: string } }).quote.requestId }));
      toast({ kind: "ok", text: `${sent.length} transfer${sent.length === 1 ? "" : "s"} sent - following delivery` });
      await trackAll(sent, (i, s) => set(i, s));
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message.slice(0, 160) });
    } finally { setBusy(false); }
  };

  const suiToggle = <button type="button" onClick={() => setSui(!sui)} aria-pressed={sui} className="btn-ghost btn-sm">{sui ? "← Other chains" : "Sui ⇄ Arc/EVM"}</button>;
  const aptosToggle = <button type="button" onClick={() => setAptos(!aptos)} aria-pressed={aptos} className="btn-ghost btn-sm">{aptos ? "← Other chains" : "Aptos ⇄ Arc/EVM"}</button>;
  if (aptos) return <div className="space-y-3">{aptosToggle}<AptosMultiBridge /></div>;
  if (sui) return <div className="space-y-3">{suiToggle}<SuiMultiBridge /></div>;
  const done = rows.filter((r) => r.phase === "done").length;
  const failed = rows.filter((r) => r.phase === "failed").length;

  return (
    <div className="space-y-3">
      {FIRST ? null : <div className="flex gap-2">{suiToggle}{aptosToggle}</div>}
      <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1">
        {MODES.map(([m, l, hint]) => (
          <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m} title={hint}
            className={`rounded-lg px-2 py-1.5 text-xs font-semibold transition ${mode === m ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{l}</button>
        ))}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block text-[11px] text-mut">From
          <select value={fromKey} onChange={(e) => setFromKey(e.target.value)} disabled={busy} className="input mt-1 w-full">
            {RELAY_ORIGINS.filter((o) => originKey(o) !== toKey).map((o) => <option key={originKey(o)} value={originKey(o)}>{label(o)}</option>)}
          </select>
        </label>
        <label className="block text-[11px] text-mut">To
          <select value={toKey} onChange={(e) => setToKey(e.target.value)} disabled={busy} className="input mt-1 w-full">
            {RELAY_ORIGINS.filter((o) => o.chainId !== origin.chainId).map((o) => <option key={originKey(o)} value={originKey(o)}>{label(o)}</option>)}
          </select>
        </label>
      </div>

      <div>
        <div className="mb-1 text-[11px] text-mut">Senders</div>
        <div className="flex flex-wrap gap-1.5">
          {mode === "one2many" && <Chip on={senders === "connected"} onClick={() => setSenders("connected")}>Connected wallet{connected ? ` · ${short(connected)}` : ""}</Chip>}
          <Chip on={senders === "keys"} onClick={() => setSenders("keys")}>Wallet keys</Chip>
          {origin.chainId === 5042 && <Chip on={senders === "bundle"} onClick={() => setSenders("bundle")}>Bundle wallets</Chip>}
        </div>
        {senders === "keys" && (
          <>
            <textarea value={keysText} onChange={(e) => setKeysText(e.target.value)} disabled={busy} rows={4} spellCheck={false}
              placeholder={origin.vm === "svm" ? "One Solana secret key per line (base58 or [..64 numbers]), optional ,amount" : "One private key per line (0x…), optional ,amount"}
              className="input mt-1.5 w-full font-mono text-[11px]" />
            <div className="mt-1 text-[10px] text-mut">Keys stay in this tab&apos;s memory only - never saved or sent. {keys.length ? `${keys.length} wallet${keys.length === 1 ? "" : "s"} read.` : ""}</div>
            {keyErrors.slice(0, 3).map((e) => <div key={e} className="text-[10px] text-down">{e}</div>)}
          </>
        )}
        {senders === "bundle" && (
          <div className="mt-1.5 flex gap-1.5">
            <input value={bundleToken} onChange={(e) => setBundleToken(e.target.value.trim())} placeholder="Token address of the bundle" className="input flex-1 font-mono text-[11px]" />
            <button type="button" onClick={() => void loadBundle()} disabled={busy} className="btn-ghost btn-sm">Load{bundleWallets.length ? ` · ${bundleWallets.length}` : ""}</button>
          </div>
        )}
      </div>

      <label className="block text-[11px] text-mut">{mode === "many2one" ? "Destination address" : "Destination addresses (one per line, optional ,amount)"}
        <textarea value={destText} onChange={(e) => setDestText(e.target.value)} disabled={busy} rows={mode === "many2one" ? 1 : 4} spellCheck={false}
          placeholder={dest.vm === "svm" ? "Solana address" : "0x address"} className="input mt-1 w-full font-mono text-[11px]" />
        {destErrors.slice(0, 3).map((e) => <span key={e} className="block text-[10px] text-down">{e}</span>)}
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-mut">Amount each
          <input value={each} onChange={(e) => setEach(e.target.value)} disabled={busy || useMax} inputMode="decimal" placeholder="0.0" className="input w-28 text-right font-mono" />
          <span>{origin.symbol}</span>
        </label>
        {senders !== "connected" && (
          <label className="flex items-center gap-1.5 text-[11px] text-mut">
            <input type="checkbox" checked={useMax} onChange={(e) => setUseMax(e.target.checked)} disabled={busy} /> Send each wallet&apos;s full balance
          </label>
        )}
      </div>

      {senderAddrs.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-mut">
          <span>{senderAddrs.length === 1 ? "Sender holds" : `${senderAddrs.length} senders hold`} <b className="font-mono text-fg">{live.at ? fmtUnits(live.total, origin.decimals) : "…"} {origin.symbol}</b> on {origin.chain}{live.at && live.empty && senderAddrs.length > 1 ? ` · ${live.empty} empty` : ""}</span>
          {live.at > 0 && <span className="text-[10px] text-up">● live</span>}
        </div>
      )}
      <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2.5 text-[11px]">
        {plan.error ? <span className="text-mut">{plan.error}</span> : (
          <span className="text-fg">{plan.pairs.length} transfer{plan.pairs.length === 1 ? "" : "s"} · {useMax ? "full balances" : `${fmtUnits(total, origin.decimals)} ${origin.symbol} total`} · {label(origin)} → {label(dest)} · {bridgeFeeLabel()} bridge fee in the route</span>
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
                    <td className="p-2 text-right font-mono text-fg">{fmtUnits(p.amount, origin.decimals)} {origin.symbol}</td>
                    <td className="p-2 text-right font-mono text-mut">{r.quote ? `${fmtUnits(r.quote.out.amount, r.quote.out.decimals)} ${r.quote.out.symbol}` : ""}</td>
                    <td className={`p-2 text-right ${r.phase === "done" ? "text-up" : r.phase === "failed" ? "text-down" : "text-mut"}`} title={r.note}>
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
