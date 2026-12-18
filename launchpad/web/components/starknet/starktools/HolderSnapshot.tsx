"use client";
// StarkTools holder snapshot: the top holders of a STARKPad launch (server scan of its Transfer events,
// /api/starknet/holders) as an airdrop list. Pools, curve pads, lockers, the vault and the burn address are left out;
// the total is split by holding or equally, exactly (lib/starknet/starktools/snapshot.ts). Read-only: the list goes to
// the Multisend by copy or CSV (addresses and amounts only). The form is kept in this browser across a reload.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { CORE_TOKENS, EKUBO } from "@/lib/starknet/constants";
import { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } from "@/lib/starknet/curvePad";
import { STARKPAD_LOCKERS, V2 } from "@/lib/starknet/v2";
import { fmtInt, fmtWei, shortAddr } from "@/lib/format";
import { decToRaw, normAddress, parseAddressList } from "@/lib/starknet/starktools/addresses";
import { eligible, multisendLines, snapshotCsv, split, type SplitMode } from "@/lib/starknet/starktools/snapshot";
import { downloadText, readTokenMeta } from "@/lib/client/starktools";

type Tok = { address: string; symbol: string; decimals: number };
const SEND_QUICK: Tok[] = CORE_TOKENS.filter((t) => ["STRK", "USDC", "ETH"].includes(t.symbol)).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }));
const FORM_KEY = "starkpad:starktools:snapshot:form";
interface Scan { holders: { address: string; raw: string }[]; count: number; status: string; toBlock: number }

/** Market contracts that hold a launch's supply without being a holder. */
function marketContracts(): string[] {
  return [EKUBO.core, EKUBO.positions, CURVE.pad, CURVE_V2?.pad, CURVE_V3?.pad, CURVE_V4?.pad, ...STARKPAD_LOCKERS, V2.vault, process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK]
    .map((a) => (typeof a === "string" ? normAddress(a) : "")).filter(Boolean);
}

export function HolderSnapshot() {
  const toast = useToast();
  const [token, setToken] = useState("");
  const [sendTok, setSendTok] = useState<Tok>(SEND_QUICK[0]);
  const [total, setTotal] = useState("");
  const [mode, setMode] = useState<SplitMode>("holding");
  const [exclude, setExclude] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [scan, setScan] = useState<{ tok: Tok; scan: Scan } | null>(null);

  useEffect(() => {
    try {
      const f = JSON.parse(localStorage.getItem(FORM_KEY) ?? "null") as { token?: string; total?: string; mode?: SplitMode; send?: Tok; exclude?: string } | null;
      if (!f) return;
      if (f.token && normAddress(f.token)) setToken(f.token);
      if (typeof f.total === "string") setTotal(f.total);
      if (f.mode === "equal" || f.mode === "holding") setMode(f.mode);
      if (f.send && normAddress(f.send.address) && Number.isInteger(f.send.decimals)) setSendTok(f.send);
      if (typeof f.exclude === "string") setExclude(parseAddressList(f.exclude).addresses.join("\n"));
    } catch { /* nothing saved */ }
  }, []);
  useEffect(() => {
    try { localStorage.setItem(FORM_KEY, JSON.stringify({ token: normAddress(token) ? token : "", total, mode, send: sendTok, exclude: parseAddressList(exclude).addresses.join("\n") })); } catch { /* storage off */ }
  }, [token, total, mode, sendTok, exclude]);

  async function read() {
    setErr(""); setScan(null);
    const t = normAddress(token);
    if (!t) return setErr("Paste the token address of a STARKPad launch.");
    setBusy(true);
    try {
      const [meta, r] = await Promise.all([readTokenMeta(t), fetch(withBase(`/api/starknet/holders?token=${t}`), { cache: "no-store" })]);
      const j = await r.json().catch(() => ({})) as Scan & { error?: string };
      if (!r.ok) throw new Error(r.status === 404 ? "Holder snapshots are for tokens launched on STARKPad." : r.status === 429 ? "Too many reads: wait a minute." : j.error || "Could not read the holders.");
      if (!meta) throw new Error("Not a token STARKPad can read.");
      setScan({ tok: meta, scan: j });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  const ex = useMemo(() => [...marketContracts(), ...parseAddressList(exclude).addresses], [exclude]);
  const kept = useMemo(() => (scan ? eligible(scan.scan.holders, ex) : []), [scan, ex]);
  const totalRaw = decToRaw(total, sendTok.decimals);
  const shares = useMemo(() => (totalRaw && totalRaw > 0n ? split(kept, totalRaw, mode) : []), [kept, totalRaw, mode]);
  const partial = scan?.scan.status === "partial";
  const sum = shares.reduce((a, s) => a + s.raw, 0n);

  return (
    <div className="space-y-3" data-starktool="snapshot">
      <label className="block text-xs font-semibold" htmlFor="st-sn-token">STARKPad launch (token address)</label>
      <div className="flex gap-2">
        <input id="st-sn-token" className="input min-w-0 flex-1 font-mono text-[12px]" value={token} onChange={(e) => setToken(e.target.value.trim())} placeholder="0x…" autoComplete="off" />
        <button type="button" className="btn-primary min-h-[44px] shrink-0 px-4 disabled:opacity-40" disabled={busy || !token} onClick={() => void read()}>{busy ? "Reading…" : "Read holders"}</button>
      </div>
      {err && <p role="alert" className="text-[12px] text-danger">{err}</p>}
      {scan && (
        <div className="space-y-3">
          <p className="text-[12px]"><b>{scan.tok.symbol}</b>: top {scan.scan.holders.length} of {fmtInt(scan.scan.count)} holders at block {fmtInt(scan.scan.toBlock)} · {kept.length} kept after leaving out pools, curve pads, lockers, the vault and the burn address.</p>
          {partial && <p role="status" className="text-[12px] text-warn">The holder scan has not reached the latest block yet. Read again in a few seconds: a partial list is not exported.</p>}
          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold">Send</legend>
            <div className="flex flex-wrap gap-1.5">
              {[...SEND_QUICK, ...(SEND_QUICK.some((t) => normAddress(t.address) === normAddress(scan.tok.address)) ? [] : [scan.tok])].map((t) => (
                <button key={t.address} type="button" aria-pressed={normAddress(sendTok.address) === normAddress(t.address)} onClick={() => setSendTok(t)}
                  className={clsx("min-h-[36px] rounded-lg border px-3 text-xs font-semibold", normAddress(sendTok.address) === normAddress(t.address) ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/10 text-mut hover:text-fg")}>{t.symbol}</button>
              ))}
            </div>
            <label className="block text-[11px] text-mut" htmlFor="st-sn-total">Total to split, in {sendTok.symbol}</label>
            <input id="st-sn-total" className="input w-full font-mono" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
            {total && totalRaw === null && <p className="text-[11px] text-danger">Not an amount {sendTok.symbol} can hold ({sendTok.decimals} decimals at most).</p>}
            <div role="radiogroup" aria-label="How to split" className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] p-1 text-xs font-semibold">
              {([["holding", "By holding"], ["equal", "Equally"]] as const).map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} onClick={() => setMode(k)} className={clsx("min-h-[36px] rounded-lg", mode === k ? "bg-[#EC796B]/15 text-[#EC796B]" : "text-mut hover:text-fg")}>{l}</button>
              ))}
            </div>
          </fieldset>
          <details className="rounded-xl border border-white/[0.07] px-3 py-2 text-[12px]">
            <summary className="min-h-[32px] cursor-pointer py-1 font-semibold">Leave out more addresses</summary>
            <label className="mt-2 block text-[11px] text-mut" htmlFor="st-sn-ex">Addresses, one per line (your own wallets, team wallets)</label>
            <textarea id="st-sn-ex" className="input mt-1 min-h-16 w-full font-mono text-[12px]" value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder="0x…" spellCheck={false} />
          </details>
          {shares.length > 0 && !partial && (
            <div className="space-y-2">
              <p className="text-[12px]"><b>{shares.length} wallets</b> · {fmtWei(sum, sendTok.decimals, sendTok.symbol)} in total · sending happens in the Multisend, which shows the network fee before you sign.</p>
              <div className="max-h-72 overflow-auto rounded-xl border border-white/[0.07]">
                <table className="w-full text-[12px]">
                  <caption className="sr-only">Airdrop list</caption>
                  <thead className="sticky top-0 bg-[#0c0c4f] text-left text-mut"><tr><th scope="col" className="px-3 py-2">Wallet</th><th scope="col" className="px-3 py-2 text-right">Holds</th><th scope="col" className="px-3 py-2 text-right">Gets</th></tr></thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {shares.map((s) => <tr key={s.address}><td className="num px-3 py-1.5" title={s.address}>{shortAddr(s.address)}</td><td className="num px-3 py-1.5 text-right">{fmtWei(s.held, scan.tok.decimals)}</td><td className="num px-3 py-1.5 text-right">{fmtWei(s.raw, sendTok.decimals)}</td></tr>)}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-ghost btn-sm" onClick={() => { void navigator.clipboard?.writeText(multisendLines(shares, sendTok.decimals)).then(() => toast({ kind: "ok", text: "List copied: paste it into the Multisend." }), () => toast({ kind: "err", text: "Copy failed: use Export CSV." })); }}>Copy for Multisend</button>
                <button type="button" className="btn-ghost btn-sm" onClick={() => downloadText(`starkpad-snapshot-${scan.tok.symbol}-${shares.length}.csv`, snapshotCsv(shares, scan.tok.decimals, sendTok.decimals))}>Export CSV</button>
                <Link href="/starknet#tools" className="btn-ghost btn-sm">Open Multisend</Link>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
