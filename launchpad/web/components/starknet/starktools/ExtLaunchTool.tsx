"use client";
// StarkTools: launch on the other Ekubo launchpad from your own wallet, with the opening buys sent to your wallets in the
// same transaction (lib/starknet/extLaunch.ts, planned + dry-run by /api/starknet/ext-launch). Simple by design: name,
// ticker, one buy amount, an optional wallet list, one review, one signature. Nothing shows as done before the receipt.
import { useState } from "react";
import Link from "next/link";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, executeStarknet } from "@/lib/client/communityWallets";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { addRecord, walletsOf } from "@/lib/starknet/launchRecords";
import { LaunchManager, useLaunchRecords } from "./LaunchManager";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { fmtUsdCompact, shortAddr } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import type { SnCall } from "@/lib/starknet/encode";
import { MAX_WALLETS, callsAllowed, nameError, tickerError } from "@/lib/starknet/extLaunch";
import { sameWallet } from "@/lib/starknet/padLaunchTool";
import { parseAddressList } from "@/lib/starknet/starktools/addresses";
import { StarknetConnect } from "../StarknetConnect";

interface Plan {
  token: string; name: string; symbol: string; calls: SnCall[];
  feeStrk: number; strkUsd: number; startMcapUsd: number;
  legs: { to: string; strk: string; tokens: string; pct: number }[];
  openingPct: number; appFee: { bps: number; amount: string; to: string } | null; spendStrk: number;
  factory: string; treasury: string;
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
}

const input = "w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2.5 text-sm outline-none focus:border-[#EC796B]/60";
const btn = "w-full min-h-12 rounded-xl bg-[#EC796B] px-4 text-sm font-semibold text-black disabled:opacity-40";
const n2 = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 2 });
const strk = (raw: string) => n2(Number(BigInt(raw)) / 1e18);

export function ExtLaunchTool() {
  const { conn, address } = useStarknetWallet();
  const [records, saveRecords] = useLaunchRecords();
  const toast = useToast();
  const [f, setF] = useState({ name: "", symbol: "", buy: "", wallets: "" });
  const [plan, setPlan] = useState<Plan | null>(null);
  const [stage, setStage] = useState<"" | "check" | "sign" | "landing">("");
  const [err, setErr] = useState("");
  const [done, setDone] = useState<{ token: string; tx: string; symbol: string } | null>(null);

  const list = parseAddressList(f.wallets, { max: MAX_WALLETS });
  const listErr = list.refused ?? (list.bad.length ? `Line ${list.bad[0].line}: not a Starknet address` : "");
  const formErr = (f.name && nameError(f.name)) || (f.symbol && tickerError(f.symbol)) || listErr || (list.addresses.length && !(Number(f.buy) > 0) ? "Add a buy amount to send tokens to wallets." : "");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setF({ ...f, [k]: e.target.value }); setPlan(null); setErr(""); };

  async function check() {
    if (!address) return;
    setErr(""); setStage("check");
    try {
      const p = await postJson<Plan>("/api/starknet/ext-launch", { creator: address, name: f.name, symbol: f.symbol, buyStrk: f.buy.trim(), wallets: list.addresses });
      setPlan(p);
      if (!p.sim.ok) setErr(`Check failed: ${p.sim.revertReason ?? "unknown reason"}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setStage("");
    }
  }

  async function launch() {
    if (!conn || !plan?.sim.ok) return;
    // second lock: only the expected contracts and entry points, checked right before the wallet prompt
    if (!callsAllowed(plan.calls, plan.token, plan.appFee?.to)) { setErr("This plan touches a contract it shouldn't. Nothing was sent."); return; }
    let tx = "";
    try {
      setStage("sign");
      await ensureStarknetMainnet(conn);
      tx = await executeStarknet(conn, plan.calls);
      setStage("landing");
      const r = await waitStarknetTx(tx);
      if (r.state === "reverted") throw new Error(`Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was created.`);
      if (r.state === "timeout") throw new Error(`Still pending. Track it: ${voyager("tx", tx)}`);
    } catch (e) {
      const m = walletError(e);
      const cancelled = /reject|denied|cancel|abort/i.test(m);
      toast({ kind: "err", text: cancelled ? "Launch cancelled - nothing was sent." : m });
      setErr(cancelled ? "" : m);
      setStage("");
      return;
    }
    rememberStarknetToken(address, plan.token);
    saveRecords(addRecord(records, { token: plan.token, symbol: plan.symbol, name: f.name, kind: "ext", creator: address, tx, at: Date.now(), decimals: 18, wallets: walletsOf(plan.legs) }));
    setDone({ token: plan.token, tx, symbol: plan.symbol });
    setStage("");
  }

  if (done) {
    return (
      <div className="space-y-3" data-ext-launch="done">
        <p className="text-sm font-semibold">${done.symbol} is live.</p>
        <p className="break-all font-mono text-[11px] text-mut">{done.token}</p>
        <div className="grid grid-cols-2 gap-2">
          <Link href={`/terminal/${done.token}`} className={btn + " inline-flex items-center justify-center"}>Open token</Link>
          <a href={voyager("tx", done.tx)} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl border border-white/10 text-sm">Transaction</a>
        </div>
        <p className="text-[12px] text-mut">Manage it below: who holds what, creator fees, the bundle manager.</p>
        <LaunchManager kind="ext" list={records} />
      </div>
    );
  }

  const others = plan ? plan.legs.filter((l) => !sameWallet(l.to, address)).length : 0;
  return (
    <div className="space-y-3" data-ext-launch="form">
      <div className="grid grid-cols-[1fr_7rem] gap-2">
        <label className="space-y-1"><span className="text-[11px] text-mut">Name</span><input className={input} value={f.name} onChange={set("name")} maxLength={31} autoComplete="off" /></label>
        <label className="space-y-1"><span className="text-[11px] text-mut">Ticker</span><input className={input + " uppercase"} value={f.symbol} onChange={set("symbol")} maxLength={11} autoComplete="off" /></label>
      </div>
      <label className="block space-y-1">
        <span className="text-[11px] text-mut">Buy at launch (STRK, optional)</span>
        <input className={input} value={f.buy} onChange={set("buy")} inputMode="decimal" placeholder="0" />
      </label>
      <label className="block space-y-1">
        <span className="text-[11px] text-mut">Send the buy to these wallets (optional, one per line, up to {MAX_WALLETS})</span>
        <textarea className={input + " h-24 font-mono text-[12px]"} value={f.wallets} onChange={set("wallets")} placeholder="Empty: it all goes to you" spellCheck={false} />
        <span className="block text-[11px] text-mut">Each wallet gets its own buy in the launch transaction, split evenly. Addresses only, never keys.</span>
      </label>
      {formErr && <p className="text-[12px] text-red-300" role="alert">{formErr}</p>}

      {!address ? <StarknetConnect /> : !plan ? (
        <button type="button" className={btn} disabled={!f.name.trim() || !f.symbol.trim() || !!formErr || !!stage} onClick={check}>{stage === "check" ? "Checking…" : "Review"}</button>
      ) : (
        <div className="space-y-3">
          <dl className="space-y-1.5 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-[12px]" data-ext-launch="review">
            <Row k="Opens at" v={`${fmtUsdCompact(plan.startMcapUsd)} market cap`} />
            <Row k="Creation fee" v={`${n2(plan.feeStrk)} STRK, paid to the launchpad`} />
            {plan.legs.length > 0 && <Row k="Your buys" v={`${strk(String(plan.legs.reduce((a, l) => a + BigInt(l.strk), 0n)))} STRK, ${n2(plan.openingPct)}% of supply, ${plan.legs.length} buy${plan.legs.length > 1 ? "s" : ""}${others ? `, to ${new Set(plan.legs.map((l) => l.to)).size} wallets` : ""}`} />}
            {plan.appFee && <Row k="STARKPad fee" v={`${strk(plan.appFee.amount)} STRK (${plan.appFee.bps / 100}% of buys for other wallets)`} />}
            <Row k="Network fee" v={plan.sim.ok ? `about ${n2(plan.sim.feeStrk)} STRK` : "-"} />
            <Row k="Total" v={`${n2(plan.spendStrk)} STRK + network fee`} strong />
            <Row k="Every trade" v="1% pool fee, half of it to you (claim on Creator fees)" />
            <Row k="Launchpad contract" v={<a className="underline" href={voyager("contract", plan.factory)} target="_blank" rel="noreferrer">{shortAddr(plan.factory)}</a>} />
          </dl>
          {plan.legs.length > 1 && (
            <details className="text-[12px]">
              <summary className="cursor-pointer text-mut">Buys in the launch transaction ({plan.legs.length})</summary>
              <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                {plan.legs.map((l, i) => <li key={i} className="flex justify-between gap-2"><span>{sameWallet(l.to, address) ? "you" : shortAddr(l.to)}</span><span>{strk(l.strk)} STRK · {n2(l.pct)}%</span></li>)}
              </ul>
            </details>
          )}
          <p className="text-[11px] text-mut">One transaction: the token, its pool and every buy land together, or nothing does. Each buy stays under the pool&apos;s 2% opening limit.</p>
          <button type="button" className={btn} disabled={!plan.sim.ok || !!stage} onClick={launch}>{stage === "sign" ? "Confirm in your wallet…" : stage === "landing" ? "Launching…" : "Launch"}</button>
          <button type="button" className="w-full text-[12px] text-mut underline" onClick={() => setPlan(null)} disabled={!!stage}>Edit</button>
        </div>
      )}
      {err && <p className="text-[12px] text-red-300" role="alert">{err}</p>}
      <LaunchManager kind="ext" list={records} />
    </div>
  );
}

function Row({ k, v, strong }: { k: string; v: React.ReactNode; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-mut">{k}</dt>
      <dd className={strong ? "text-right font-semibold" : "text-right"}>{v}</dd>
    </div>
  );
}
