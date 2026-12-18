"use client";
// Sui ⇄ Arc / EVM over Circle CCTP V2 (USDC): one → many, many → one, many → many. Rendered inside
// SuiMultiBridge's wallet providers. Logic: lib/client/suiCctpBridge.ts; PTBs: lib/sui/cctp.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { Transaction } from "@mysten/sui/transactions";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { SuiConnectList, captureSigner, signAndExecute, useSuiSigner } from "@/components/move/SuiTrade";
import { fmtUnits } from "@/lib/client/relay";
import { parseKeys, planPairs, type Mode } from "@/lib/client/multiBridge";
import { SUI_MAINNET_LP, type SuiWalletSign } from "@/lib/client/suiMultiBridge";
import {
  SUI_CCTP_LANES, SUI_OUT_FEE_BPS, mintPendingToSui, sendFromSui, sendToSui, suiInFeeBps, suiKeyMinter, suiWalletMinter,
  type CctpPair, type CctpRow, type SuiMinter,
} from "@/lib/client/suiCctpBridge";
import { parseBridgeDests, parseSuiKeys } from "@/lib/sui/bridge";

const MODES: [Mode, string][] = [["one2many", "One → many"], ["many2one", "Many → one"], ["many2many", "Many → many"]];
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
type Src = { address: string; secret?: string; amount?: string };

export default function SuiCctpBridge() {
  const toast = useToast();
  const signer = useSuiSigner(SUI_MAINNET_LP);
  const evm = useAccount();
  const [out, setOut] = useState(true); // true: Sui → lane, false: lane → Sui
  const [laneId, setLaneId] = useState(SUI_CCTP_LANES[0].id);
  const lane = SUI_CCTP_LANES.find((l) => l.id === laneId)!;
  const [mode, setMode] = useState<Mode>("one2many");
  const [senders, setSenders] = useState<"connected" | "keys">("connected");
  const [keysText, setKeysText] = useState("");
  const [keys, setKeys] = useState<Src[]>([]);
  const [keyErrors, setKeyErrors] = useState<string[]>([]);
  const [destText, setDestText] = useState("");
  const [each, setEach] = useState("");
  const [minterUse, setMinterUse] = useState<"connected" | "key">("connected");
  const [minterKey, setMinterKey] = useState("");
  const [recoverHash, setRecoverHash] = useState("");
  const [pairs, setPairs] = useState<CctpPair[]>([]);
  const [rows, setRows] = useState<CctpRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const dead = useRef(false);
  useEffect(() => () => { dead.current = true; }, []);
  useEffect(() => { if (mode !== "one2many" && senders === "connected") setSenders("keys"); }, [mode, senders]);

  useEffect(() => {
    let off = false;
    if (senders !== "keys") { setKeys([]); setKeyErrors([]); return; }
    if (out) { const r = parseSuiKeys(keysText); setKeys(r.wallets); setKeyErrors(r.errors); }
    else void parseKeys(keysText, "evm").then((r) => { if (!off) { setKeys(r.wallets); setKeyErrors(r.errors); } });
    return () => { off = true; };
  }, [keysText, senders, out]);

  const connected = out ? (signer.account?.address ?? null) : (evm.address ?? null);
  const { dests, errors: destErrors } = useMemo(() => parseBridgeDests(destText, out ? "evm" : "sui"), [destText, out]);
  const plan = useMemo(() => planPairs(mode, { sources: (senders === "keys" ? keys : []) as never, connected, dests, each, decimals: 6 }), [mode, senders, keys, connected, dests, each]);
  const total = plan.pairs.reduce((a, p) => a + p.amount, 0n);
  const feeBps = out ? SUI_OUT_FEE_BPS : suiInFeeBps();

  const suiWallet: SuiWalletSign = async (address, bytesB64) => {
    const who = captureSigner(signer);
    if (who.account.address !== address) throw new Error("The connected Sui account is not this transfer's signer.");
    const tx = Transaction.from(bytesB64);
    const prepared = { bytes: Uint8Array.from(atob(bytesB64), (c) => c.charCodeAt(0)), json: await tx.toJSON() };
    return (await signAndExecute(SUI_MAINNET_LP, signer, who, prepared)).digest;
  };
  const minter = (): SuiMinter => {
    if (minterUse === "key") {
      const k = parseSuiKeys(minterKey).wallets[0];
      if (!k) throw new Error("Paste the Sui key that pays the mints (any wallet with ~0.01 SUI).");
      return suiKeyMinter(k.secret);
    }
    if (!signer.account) throw new Error("Connect a Sui wallet (mainnet) to mint on Sui, or paste a Sui key.");
    if (signer.wrongNetwork) throw new Error("Switch your Sui wallet to mainnet.");
    return suiWalletMinter(signer.account.address, suiWallet);
  };

  const run = async () => {
    if (plan.error) { toast({ kind: "err", text: plan.error }); return; }
    const ps: CctpPair[] = plan.pairs.map((p) => ({ from: p.from, to: p.to, amount: p.amount, key: (p.key as Src | null)?.secret ? { secret: (p.key as Src).secret! } : null }));
    if (!ps.length) return;
    setBusy(true); setNote(""); setPairs(ps); setRows(ps.map(() => ({ phase: "idle" })));
    const onRow = (i: number, s: CctpRow) => { if (!dead.current) setRows((r) => r.map((x, k) => (k === i ? { ...x, ...s } : x))); };
    const t0 = performance.now();
    try {
      if (out) await sendFromSui(lane, ps, onRow, suiWallet);
      else await sendToSui(lane, ps, minter(), onRow);
      if (!dead.current) setNote(`Finished in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) { toast({ kind: "err", text: (e as Error).message.slice(0, 180) }); }
    finally { if (!dead.current) setBusy(false); }
  };

  const recover = async () => {
    setBusy(true);
    try { const d = await mintPendingToSui(lane, recoverHash.trim(), minter()); toast({ kind: "ok", text: `Minted on Sui · ${short(d)}` }); setRecoverHash(""); }
    catch (e) { toast({ kind: "err", text: (e as Error).message.slice(0, 180) }); }
    finally { setBusy(false); }
  };

  const done = rows.filter((r) => r.phase === "done").length;
  const failed = rows.filter((r) => r.phase === "failed").length;
  const needSuiWallet = (out && senders === "connected") || (!out && minterUse === "connected");

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-mut">
        USDC over Circle CCTP: no bridge spread, Arc ⇄ Sui in seconds.{" "}
        {out ? "Circle mints on the destination itself, so recipients need no gas there (its fee: ≈0.02 USDC to Arc). One signature per sender covers all its transfers."
          : "Circle does not deliver to Sui by itself: once it attests (seconds), one Sui signer mints up to 50 transfers per transaction (≈0.003 SUI each)."}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip on={out} onClick={() => setOut(true)}>Sui → {lane.name}</Chip>
        <Chip on={!out} onClick={() => setOut(false)}>{lane.name} → Sui</Chip>
        <select className="input w-auto py-1 text-[12px]" value={laneId} disabled={busy} onChange={(e) => setLaneId(Number(e.target.value))}>
          {SUI_CCTP_LANES.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </div>
      <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1">
        {MODES.map(([m, l]) => (
          <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m}
            className={`rounded-lg px-2 py-1.5 text-xs font-semibold transition ${mode === m ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{l}</button>
        ))}
      </div>

      <div>
        <div className="mb-1 text-[11px] text-mut">Senders ({out ? "Sui" : lane.name})</div>
        <div className="flex flex-wrap gap-1.5">
          {mode === "one2many" && <Chip on={senders === "connected"} onClick={() => setSenders("connected")}>Connected {out ? "Sui" : "EVM"} wallet{connected ? ` · ${short(connected)}` : ""}</Chip>}
          <Chip on={senders === "keys"} onClick={() => setSenders("keys")}>Wallet keys</Chip>
        </div>
        {senders === "connected" && !out && !evm.address && <div className="mt-1 text-[10px] text-down">Connect your EVM wallet (top right), or use wallet keys.</div>}
        {senders === "keys" && (
          <>
            <textarea value={keysText} onChange={(e) => setKeysText(e.target.value)} disabled={busy} rows={4} spellCheck={false} autoComplete="off"
              placeholder={out ? "One Sui private key per line (suiprivkey1… or 0x 32-byte), optional ,amount" : `One ${lane.name} private key per line (0x…), optional ,amount`}
              className="input mt-1.5 w-full font-mono text-[11px]" />
            <div className="mt-1 text-[10px] text-mut">Keys stay in this tab&apos;s memory only - never saved or sent. {keys.length ? `${keys.length} wallet${keys.length === 1 ? "" : "s"} read.` : ""}</div>
            {keyErrors.slice(0, 3).map((e) => <div key={e} className="text-[10px] text-down">{e}</div>)}
          </>
        )}
      </div>

      {!out && (
        <div>
          <div className="mb-1 text-[11px] text-mut">Who pays the Sui mints (gas only - the USDC always goes to the recipients)</div>
          <div className="flex flex-wrap gap-1.5">
            <Chip on={minterUse === "connected"} onClick={() => setMinterUse("connected")}>Connected Sui wallet{signer.account ? ` · ${short(signer.account.address)}` : ""}</Chip>
            <Chip on={minterUse === "key"} onClick={() => setMinterUse("key")}>A Sui key</Chip>
          </div>
          {minterUse === "key" && <input value={minterKey} onChange={(e) => setMinterKey(e.target.value)} disabled={busy} type="password" autoComplete="off" spellCheck={false} placeholder="suiprivkey1… (pays ≈0.003 SUI per mint)" className="input mt-1.5 w-full font-mono text-[11px]" />}
        </div>
      )}
      {needSuiWallet && !signer.account && <SuiConnectList title="Connect a Sui wallet (mainnet)" />}
      {needSuiWallet && signer.wrongNetwork && <div className="text-[10px] text-down">Switch your Sui wallet to mainnet.</div>}

      <label className="block text-[11px] text-mut">{mode === "many2one" ? "Destination address" : "Destination addresses (one per line, optional ,amount)"}
        <textarea value={destText} onChange={(e) => setDestText(e.target.value)} disabled={busy} rows={mode === "many2one" ? 1 : 4} spellCheck={false}
          placeholder={out ? `${lane.name} address (0x…)` : "Sui address (0x + 64 hex)"} className="input mt-1 w-full font-mono text-[11px]" />
        {destErrors.slice(0, 3).map((e) => <span key={e} className="block text-[10px] text-down">{e}</span>)}
      </label>

      <label className="flex items-center gap-1.5 text-[11px] text-mut">Amount each
        <input value={each} onChange={(e) => setEach(e.target.value)} disabled={busy} inputMode="decimal" placeholder="0.0" className="input w-28 text-right font-mono" />
        <span>USDC</span>
      </label>

      <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2.5 text-[11px]">
        {plan.error ? <span className="text-mut">{plan.error}</span> : (
          <span className="text-fg">{plan.pairs.length} transfer{plan.pairs.length === 1 ? "" : "s"} · {fmtUnits(total, 6)} USDC total · {out ? `Sui → ${lane.name}` : `${lane.name} → Sui`} · Circle CCTP · platform fee {feeBps / 100}%{out && !feeBps ? " (no Sui fee wallet set)" : ""}</span>
        )}
      </div>

      <button type="button" onClick={() => void run()} disabled={busy || !!plan.error || total <= 0n} className="btn-primary w-full py-2.5 text-[14px] font-semibold disabled:opacity-40">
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
                    <td className="p-2 text-right font-mono text-fg">{fmtUnits(p.amount, 6)}</td>
                    <td className="p-2 text-right font-mono text-mut">{r.receives !== undefined ? `≥${fmtUnits(r.receives, 6)}` : ""}</td>
                    <td className={`p-2 text-right ${r.phase === "done" ? "text-up" : r.phase === "failed" ? "text-down" : "text-mut"}`} title={r.note ?? r.outTx ?? r.tx}>
                      {r.phase === "failed" ? `failed${r.note ? `: ${r.note.slice(0, 48)}` : ""}` : r.note ? `${r.phase} · ${r.note}` : r.phase}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {note && <p className="text-[11px] text-mut">{note}</p>}

      {!out && (
        <details className="text-[11px] text-mut">
          <summary className="cursor-pointer">Sent from {lane.name} but not minted on Sui yet?</summary>
          <div className="mt-1.5 flex gap-1.5">
            <input value={recoverHash} onChange={(e) => setRecoverHash(e.target.value)} disabled={busy} spellCheck={false} placeholder={`${lane.name} burn tx hash (0x…)`} className="input flex-1 font-mono text-[11px]" />
            <button type="button" onClick={() => void recover()} disabled={busy || !recoverHash.trim()} className="btn-ghost btn-sm">Mint on Sui</button>
          </div>
        </details>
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
