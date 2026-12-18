"use client";
// Aptos ⇄ Arc / EVM multi-wallet bridge (USDC, Circle CCTP V2): one → many, many → one, many → many. Relay and LI.FI
// route no Aptos, so this is Circle's own bridge (lib/client/aptosMultiBridge.ts). Keys stay in this tab's memory.
import { useEffect, useRef, useState } from "react";
import { useLiveTick } from "@/lib/client/useLiveTick";
import { parseKeys } from "@/lib/client/multiBridge";
import { parseAptosKeys, type AptosKeyWallet } from "@/lib/client/aptosWalletBundle";
import { APTOS_BRIDGE_LANES, APTOS_FEE_BPS, aptosUsdc, sendFromAptos, sendToAptos, type BridgePair, type RowState } from "@/lib/client/aptosMultiBridge";
import { toRaw } from "@/lib/client/multiBridge";

type Mode = "one2many" | "many2one" | "many2many";
const MODES: [Mode, string][] = [["one2many", "One → many"], ["many2one", "Many → one"], ["many2many", "Many → many"]];
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmt = (v: bigint | null) => (v === null ? "-" : (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 }));

export function planBridgePairs(mode: Mode, senders: number, dests: string[], each: bigint): BridgePair[] {
  if (each <= 0n || !senders || !dests.length) return [];
  if (mode === "one2many") return dests.map((to) => ({ from: 0, to, amount: each }));
  if (mode === "many2one") return Array.from({ length: senders }, (_, k) => ({ from: k, to: dests[0], amount: each }));
  return Array.from({ length: Math.min(senders, dests.length) }, (_, k) => ({ from: k, to: dests[k], amount: each }));
}

export default function AptosMultiBridge() {
  const [out, setOut] = useState(true); // true: Aptos → lane; false: lane → Aptos
  const [laneId, setLaneId] = useState(APTOS_BRIDGE_LANES[0].id);
  const lane = APTOS_BRIDGE_LANES.find((l) => l.id === laneId)!;
  const [mode, setMode] = useState<Mode>("one2many");
  const [keysText, setKeysText] = useState("");
  const [destText, setDestText] = useState("");
  const [minterText, setMinterText] = useState("");
  const [each, setEach] = useState("");
  const [aptKeys, setAptKeys] = useState<AptosKeyWallet[]>([]);
  const [evmKeys, setEvmKeys] = useState<{ address: string; secret: string }[]>([]);
  const [errs, setErrs] = useState<string[]>([]);
  const [bals, setBals] = useState<(bigint | null)[]>([]);
  const [rows, setRows] = useState<RowState[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    let dead = false;
    void (async () => {
      if (out) { const r = await parseAptosKeys(keysText); if (!dead) { setAptKeys(r.wallets); setErrs(r.errors); } }
      else { const r = await parseKeys(keysText, "evm"); if (!dead) { setEvmKeys(r.wallets); setErrs(r.errors); } }
    })();
    return () => { dead = true; };
  }, [keysText, out]);
  // Live: on the shared tick, throttled by wallet count (Aptos budgets reads per IP); a failed read keeps the last value.
  const tick = useLiveTick();
  const balRead = useRef({ key: "", at: 0 });
  useEffect(() => {
    if (!out || !aptKeys.length) { setBals([]); balRead.current = { key: "", at: 0 }; return; }
    const key = aptKeys.map((k) => k.address).join(",");
    const every = aptKeys.length <= 3 ? 2_500 : aptKeys.length <= 20 ? 5_000 : 15_000;
    if (balRead.current.key === key && Date.now() - balRead.current.at < every) return;
    if (balRead.current.key !== key) setBals([]);
    balRead.current = { key, at: Date.now() };
    void aptosUsdc(aptKeys.map((k) => k.address)).then((v) => {
      if (balRead.current.key === key) setBals((prev) => v.map((x, i) => x ?? prev[i] ?? null));
    });
  }, [aptKeys, out, tick]);

  const dests = destText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).filter((a) => (out ? /^0x[0-9a-fA-F]{40}$/.test(a) : /^0x[0-9a-fA-F]{1,64}$/.test(a)));
  const senders = out ? aptKeys.length : evmKeys.length;
  const pairs = planBridgePairs(mode, senders, dests, toRaw(each, 6));

  async function run() {
    setBusy(true); setNote("");
    setRows(pairs.map(() => ({ phase: "idle" })));
    const onRow = (i: number, s: RowState) => setRows((r) => { const n = [...r]; n[i] = s; return n; });
    const t0 = performance.now();
    try {
      if (out) await sendFromAptos(aptKeys, lane, pairs, onRow);
      else {
        const m = (await parseAptosKeys(minterText)).wallets[0];
        if (!m) throw new Error("Paste the Aptos key that pays the mint gas (any wallet with ~0.01 APT).");
        await sendToAptos(evmKeys, lane, pairs, m, onRow);
      }
      setNote(`Finished in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) { setNote((e as Error).message.slice(0, 200)); } finally { setBusy(false); }
  }

  return (
    <div className="glass space-y-3 p-4 text-sm">
      <p className="text-[12px] text-mut">USDC between <b>Aptos</b> and Arc / EVM over Circle CCTP V2. {out ? "Circle's Forwarding mints on the destination (its fee comes out of the amount; Arc ≈0.02 USDC), so recipients need no gas." : "Circle does not forward to Aptos: once it attests, one Aptos key you paste pays every mint (~0.001 APT each)."} Keys stay in this tab&apos;s memory only.</p>
      <p className="text-[12px]">Platform fee: <b>{out ? `${APTOS_FEE_BPS / 100}%` : "0%"}</b>{out ? " on Aptos → " + lane.name : ""} · Circle&apos;s own fees apply on top.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={out ? "btn-primary btn-sm" : "btn-ghost btn-sm"} onClick={() => setOut(true)}>Aptos → {lane.name}</button>
        <button type="button" className={!out ? "btn-primary btn-sm" : "btn-ghost btn-sm"} onClick={() => setOut(false)}>{lane.name} → Aptos</button>
        <select className="input w-auto py-1" value={laneId} onChange={(e) => setLaneId(Number(e.target.value))}>
          {APTOS_BRIDGE_LANES.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </div>
      <div className="flex gap-2">{MODES.map(([m, l]) => <button key={m} type="button" onClick={() => setMode(m)} className={mode === m ? "btn-primary btn-sm" : "btn-ghost btn-sm"}>{l}</button>)}</div>
      <textarea className="input h-20 font-mono text-[10px]" value={keysText} onChange={(e) => setKeysText(e.target.value)} placeholder={out ? "Aptos private keys (senders), one per line" : `${lane.name} private keys (senders), one per line`} autoComplete="off" spellCheck={false} />
      {senders > 0 && <p className="text-[11px] text-mut">{senders} sender{senders === 1 ? "" : "s"}{out ? `: ${(out ? aptKeys : []).map((k, i) => `${short(k.address)} ${fmt(bals[i] ?? null)} USDC`).slice(0, 6).join(" · ")}` : ""}</p>}
      <textarea className="input h-20 font-mono text-[10px]" value={destText} onChange={(e) => setDestText(e.target.value)} placeholder={out ? `${lane.name} recipient addresses (0x…), one per line` : "Aptos recipient addresses, one per line"} spellCheck={false} />
      {!out && <textarea className="input h-10 font-mono text-[10px]" value={minterText} onChange={(e) => setMinterText(e.target.value)} placeholder="Aptos key that pays the mints (gas only)" autoComplete="off" spellCheck={false} />}
      <input className="input" inputMode="decimal" value={each} onChange={(e) => setEach(e.target.value.trim())} placeholder="USDC per transfer" />
      {errs.length > 0 && <p className="text-[11px] text-warn">{errs.slice(0, 3).join(" · ")}</p>}
      <button type="button" className="btn-primary w-full" disabled={busy || !pairs.length} onClick={() => void run()}>{busy ? "Sending…" : `Send ${pairs.length} transfer${pairs.length === 1 ? "" : "s"}`}</button>
      {rows.length > 0 && (
        <ul className="space-y-0.5 font-mono text-[10px]">
          {pairs.map((p, i) => <li key={i} className="flex justify-between gap-2"><span>{i + 1}. → {short(p.to)}</span><span className={rows[i]?.phase === "done" ? "text-up" : rows[i]?.phase === "failed" ? "text-down" : "text-mut"} title={rows[i]?.note}>{rows[i]?.phase ?? "idle"}{rows[i]?.note ? ` · ${rows[i]!.note}` : ""}</span></li>)}
        </ul>
      )}
      {note && <p className="text-[11px] text-mut">{note}</p>}
    </div>
  );
}
