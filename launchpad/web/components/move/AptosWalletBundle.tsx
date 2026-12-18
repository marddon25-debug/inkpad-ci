"use client";
// APTOS WALLET BUNDLE on the token page: paste wallet keys (kept in this tab's memory only), then buy or sell from all
// of them at once: every leg signed locally and submitted together, or a buy as ONE bundle_buy transaction. See
// lib/client/aptosWalletBundle.ts for the gas and ordering rules.
import { useEffect, useState } from "react";
import clsx from "clsx";
import type { LaunchpadChain } from "@/lib/chains";
import { formatAmount, parseAmount, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import { aptosPortion } from "@/lib/move/aptosWalletBundle";
import { aptosBalances, aptosRunError, parseAptosKeys, runAptosBundle, type AptosKeyWallet, type LegState } from "@/lib/client/aptosWalletBundle";

const GAS_KEEP = 1_000_000n; // 0.01 APT left in each buying wallet for gas

export function AptosWalletBundle({ cfg, lp, token, symbol }: { cfg: LaunchpadChain; lp: AptosLaunchpadConfig; token: string; symbol: string }) {
  const m = cfg.move!;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [wallets, setWallets] = useState<AptosKeyWallet[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [bals, setBals] = useState<{ apt: bigint | null; token: bigint | null }[]>([]);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [each, setEach] = useState("");
  const [pct, setPct] = useState(100);
  const [slip, setSlip] = useState(300);
  const [payer, setPayer] = useState<number | null>(null);
  const [oneTx, setOneTx] = useState(true);
  const [legs, setLegs] = useState<LegState[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [tick, setTick] = useState(0);

  async function load() {
    const r = await parseAptosKeys(text);
    setWallets(r.wallets);
    setErrors(r.errors);
    setText(""); // the keys leave the text box; the derived accounts stay in this component only
    setLegs([]);
  }
  useEffect(() => {
    if (!wallets.length) { setBals([]); return; }
    let live = true;
    aptosBalances(m.rpcUrl, token, wallets.map((w) => w.address)).then((b) => { if (live) setBals(b); });
    return () => { live = false; };
  }, [wallets, token, m.rpcUrl, tick]);

  const amounts = wallets.map((_, i) => {
    const b = bals[i];
    if (side === "buy") {
      const v = parseAmount(each, m.nativeDecimals);
      const room = b?.apt != null && b.apt > GAS_KEEP ? b.apt - GAS_KEEP : 0n;
      const amt = v ?? 0n;
      // one transaction: the payer pays every leg, so per-wallet balances do not limit it
      return oneTx ? amt : amt <= room ? amt : 0n;
    }
    return b?.token != null ? aptosPortion(b.token, pct) : 0n;
  });

  async function run() {
    setBusy(true); setResult("");
    setLegs(wallets.map(() => ({ phase: "idle" })));
    try {
      const final: LegState[] = [];
      const ms = await runAptosBundle(lp, token, wallets, { side, amounts, slippageBps: slip, feePayer: payer, oneTx: side === "buy" && oneTx }, (i, s) => { final[i] = s; setLegs((l) => { const n = [...l]; n[i] = s; return n; }); });
      const done = final.filter((x) => x?.phase === "done").length, failed = final.filter((x) => x?.phase === "failed").length;
      setResult(`${done} done${failed ? `, ${failed} failed` : ""} in ${(ms / 1000).toFixed(2)} s`);
    } catch (e) {
      setResult(aptosRunError(e).slice(0, 160));
    } finally {
      setBusy(false);
      setTimeout(() => setTick((t) => t + 1), 800);
    }
  }

  const active = amounts.filter((a) => a > 0n).length;
  const explorer = (h: string) => `${m.explorer}/txn/${h}${m.explorerSuffix ?? ""}`;
  return (
    <div className="mt-3 rounded-xl border border-white/[0.06] bg-black/20 p-2.5 text-[11px]">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between text-[12px] font-bold">
        <span>Bundle · trade from many wallets</span>
        <span className="font-normal text-mut">{wallets.length ? `${wallets.length} wallets` : ""} {open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {!wallets.length ? (
            <>
              <p className="text-mut">Paste Aptos private keys, one per line. They stay in this tab&apos;s memory only: never saved or sent. Each wallet signs its own trade here.</p>
              <textarea className="input h-20 font-mono text-[10px]" value={text} onChange={(e) => setText(e.target.value)} placeholder="0x… (one key per line)" autoComplete="off" spellCheck={false} />
              <button type="button" onClick={() => void load()} className="btn-ghost w-full py-1.5" disabled={!text.trim()}>Load wallets</button>
            </>
          ) : (
            <>
              <div className="flex rounded-lg border border-white/[0.06] p-0.5">
                {(["buy", "sell"] as const).map((s) => (
                  <button key={s} type="button" onClick={() => setSide(s)} className={clsx("flex-1 rounded-md py-1 font-bold capitalize", side === s ? (s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down") : "text-mut")}>{s}</button>
                ))}
              </div>
              {side === "buy" ? (
                <>
                  <input className="input" inputMode="decimal" value={each} onChange={(e) => setEach(e.target.value.trim())} placeholder="APT per wallet" />
                  <label className="flex items-center gap-2"><input type="checkbox" checked={oneTx} onChange={(e) => setOneTx(e.target.checked)} /> One transaction (bundle_buy: {payer === null ? "wallet 1" : `wallet ${payer + 1}`} pays for all, cheapest + atomic)</label>
                </>
              ) : (
                <div className="grid grid-cols-4 gap-1">
                  {[25, 50, 75, 100].map((p) => (
                    <button key={p} type="button" onClick={() => setPct(p)} className={clsx("rounded-md border py-1", pct === p ? "border-acc text-acc" : "border-white/10 text-mut")}>{p === 100 ? "Max" : `${p}%`}</button>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="text-mut">Gas paid by</span>
                <select className="input py-1" value={payer === null ? "" : String(payer)} onChange={(e) => setPayer(e.target.value === "" ? null : Number(e.target.value))}>
                  <option value="">{side === "buy" && oneTx ? "wallet 1" : "each wallet"}</option>
                  {wallets.map((w, i) => <option key={w.address} value={i}>wallet {i + 1} ({w.address.slice(0, 6)}…)</option>)}
                </select>
                <span className="text-mut">slippage</span>
                <select className="input w-20 py-1" value={slip} onChange={(e) => setSlip(Number(e.target.value))}>
                  {[100, 300, 500, 1000].map((b) => <option key={b} value={b}>{b / 100}%</option>)}
                </select>
              </div>
              <ul className="max-h-48 space-y-0.5 overflow-y-auto">
                {wallets.map((w, i) => {
                  const l = legs[i];
                  return (
                    <li key={w.address} className="flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span>{i + 1}. {w.address.slice(0, 8)}…{w.address.slice(-4)}</span>
                      <span className="text-mut">{bals[i]?.apt == null ? "-" : formatAmount(bals[i].apt!, m.nativeDecimals, 3)} APT · {bals[i]?.token == null ? "-" : formatAmount(bals[i].token!, m.decimals, 0)} {symbol}</span>
                      <span className={clsx(l?.phase === "done" ? "text-up" : l?.phase === "failed" ? "text-down" : "text-mut")} title={l?.note}>
                        {l?.hash ? <a href={explorer(l.hash)} target="_blank" rel="noreferrer" className="underline">{l.phase}</a> : l?.phase === "idle" || !l ? (amounts[i] > 0n ? "ready" : "skip") : l.phase}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {legs.some((l) => l?.phase === "failed" && l.note) && <p className="text-warn">{legs.find((l) => l?.phase === "failed")?.note}</p>}
              <button type="button" onClick={() => void run()} disabled={busy || !active} className={clsx("w-full py-1.5", side === "buy" ? "btn-primary" : "btn-danger")}>
                {busy ? "Sending…" : `${side === "buy" ? "Buy" : "Sell"} from ${active} wallet${active === 1 ? "" : "s"}`}
              </button>
              {result && <p className="text-mut">{result}</p>}
              <button type="button" onClick={() => { setWallets([]); setLegs([]); }} className="text-mut hover:underline">Forget these wallets</button>
            </>
          )}
          {errors.length > 0 && <p className="text-warn">{errors.slice(0, 3).join(" · ")}</p>}
        </div>
      )}
    </div>
  );
}
