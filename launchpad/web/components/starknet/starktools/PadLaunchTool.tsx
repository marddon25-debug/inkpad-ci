"use client";
// StarkTools: launch on STARKPad's bonding curve with the opening buy sent to your wallets in the launch transaction.
// A thin, simple face on the existing curve launcher (POST /api/starknet/curve action "launch", lib/server/starknet/
// curve.ts planCurveLaunch: dev buy + `buy_exact_in_bundle` for up to 200 wallets, the launcher's own buys in the
// launch second exempt from its limits). Defaults are the launch form's "Standard" style; everything else lives on the
// full launch page. Nothing shows as done before the receipt.
import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useToast } from "@/components/Toast";
import { walletError } from "@/lib/client/walletError";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, executeStarknet } from "@/lib/client/communityWallets";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { addRecord, walletsOf } from "@/lib/starknet/launchRecords";
import { LaunchManager, useLaunchRecords } from "./LaunchManager";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtUsdCompact, shortAddr } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { CURVE } from "@/lib/starknet/curvePad";
import { CURVE_MAXBUY, CURVE_SNIPE, CURVE_STYLE, curveLaunchBody } from "@/lib/starknet/launcherFlow";
import { nameError, tickerError } from "@/lib/starknet/launchRules";
import { evenSplit, sameWallet } from "@/lib/starknet/padLaunchTool";
import { parseAddressList } from "@/lib/starknet/starktools/addresses";
import { StarknetConnect } from "../StarknetConnect";

const MAX_WALLETS = 50;

interface Plan {
  calls: { contract_address: string; entry_point: string; calldata: string[] }[];
  token: string;
  buys: { to: string; strk: string; tokens: string; pct: number }[];
  openingPct: number;
  inTx: number;
  followUps: { to: string; strk: string }[];
  appFee?: { bps: number; amount: string; later: string } | null;
  caps: { openUsd: number; gradUsd: number; raiseStrk: number; strkUsd: number };
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number };
  name?: string; symbol?: string;
}
interface Board { config?: { v2?: { defaultPlatformBps: number } | null } }

const input = "w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2.5 text-sm outline-none focus:border-[#EC796B]/60";
const btn = "w-full min-h-12 rounded-xl bg-[#EC796B] px-4 text-sm font-semibold text-black disabled:opacity-40";
const n2 = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 2 });
const strk = (raw: string | bigint) => n2(Number(BigInt(raw)) / 1e18);

export function PadLaunchTool() {
  const { conn, address } = useStarknetWallet();
  const [records, saveRecords] = useLaunchRecords();
  const toast = useToast();
  const board = usePoll<Board>(withBase("/api/starknet/curve?board=1"), { every: 120_000 });
  // from the Vanity address tool: a salt ground for this creator, name and ticker (?vsalt=&vname=&vsym=&vfor=)
  const sp = useSearchParams();
  const vanity = /^0x[0-9a-f]{1,62}$/i.test(sp.get("vsalt") ?? "") ? { salt: sp.get("vsalt")!, name: sp.get("vname") ?? "", symbol: sp.get("vsym") ?? "", creator: sp.get("vfor") ?? "", ends: sp.get("vends") ?? "" } : null;
  const [f, setF] = useState({ name: vanity?.name ?? "", symbol: vanity?.symbol ?? "", buy: "", wallets: "" });
  const vanityOn = !!vanity && !!address && sameWallet(address, vanity.creator) && f.name.trim() === vanity.name && f.symbol.trim().toUpperCase() === vanity.symbol;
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
      // no wallets: the whole buy is yours (dev buy); wallets: the buy split evenly, each wallet its own buy
      const split = list.addresses.length ? evenSplit(f.buy.trim(), list.addresses) : null;
      if (list.addresses.length && !split) throw new Error("Buy: a plain STRK amount");
      const style = CURVE_STYLE.standard;
      const v2 = board.data?.config?.v2;
      const p = await postJson<Plan>("/api/starknet/curve", curveLaunchBody({
        creator: address, name: f.name, symbol: f.symbol, virtualQuote: BigInt(CURVE.defaultVirtualQuote),
        devBuy: split ? "" : f.buy.trim(), bundle: split ?? [],
        premium: { bps: CURVE_SNIPE[style.snipe].bps, secs: CURVE_SNIPE[style.snipe].secs },
        maxBuy: { bps: CURVE_MAXBUY[style.maxBuy].bps, secs: CURVE_MAXBUY[style.maxBuy].secs },
        allowlist: [], allowMinutes: "", platformFeePct: v2 ? v2.defaultPlatformBps / 100 : null,
        salt: vanityOn ? vanity!.salt : null,
      }));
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
    if (plan.followUps.length) { setErr("Too many wallets for one transaction. Use fewer wallets."); return; }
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
    saveRecords(addRecord(records, { token: plan.token, symbol: (plan.symbol || f.symbol).toUpperCase(), name: f.name, kind: "pad", creator: address, tx, at: Date.now(), decimals: 18, wallets: walletsOf(plan.buys) }));
    setDone({ token: plan.token, tx, symbol: (plan.symbol || f.symbol).toUpperCase() });
    setStage("");
  }

  if (done) {
    return (
      <div className="space-y-3" data-pad-launch="done">
        <p className="text-sm font-semibold">${done.symbol} is live on STARKPad.</p>
        <p className="break-all font-mono text-[11px] text-mut">{done.token}</p>
        <div className="grid grid-cols-2 gap-2">
          <Link href={`/starknet/curve/${done.token}`} className={btn + " inline-flex items-center justify-center"}>Open token</Link>
          <a href={voyager("tx", done.tx)} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl border border-white/10 text-sm">Transaction</a>
        </div>
        <Link href={`/starknet/curve/${done.token}`} className="block text-center text-[12px] text-mut underline">Add a logo and links on the token page</Link>
        <p className="text-[12px] text-mut">Manage it below: who holds what, creator fees, the bundle manager.</p>
        <LaunchManager kind="pad" list={records} />
      </div>
    );
  }

  const spent = plan ? plan.buys.reduce((a, b) => a + BigInt(b.strk), 0n) : 0n;
  const walletsN = plan ? new Set(plan.buys.map((b) => b.to)).size : 0;
  return (
    <div className="space-y-3" data-pad-launch="form">
      <div className="grid grid-cols-[1fr_7rem] gap-2">
        <label className="space-y-1"><span className="text-[11px] text-mut">Name</span><input className={input} value={f.name} onChange={set("name")} maxLength={32} autoComplete="off" /></label>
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
      {vanity && <p className="text-[11px] text-mut" data-pad-launch="vanity">{vanityOn ? `Vanity address on: the token's address will end in ${vanity.ends || "your pattern"}.` : "The vanity salt fits only the wallet, name and ticker it was found for. Change them back to use it."}</p>}
      {formErr && <p className="text-[12px] text-red-300" role="alert">{formErr}</p>}

      {!address ? <StarknetConnect /> : !plan ? (
        <button type="button" className={btn} disabled={!f.name.trim() || !f.symbol.trim() || !!formErr || !!stage} onClick={check}>{stage === "check" ? "Checking…" : "Review"}</button>
      ) : (
        <div className="space-y-3">
          <dl className="space-y-1.5 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-[12px]" data-pad-launch="review">
            {vanityOn && <Row k="Token address" v={<span className="font-mono text-[11px]">{shortAddr(plan.token)}</span>} />}
            <Row k="Opens at" v={`${fmtUsdCompact(plan.caps.openUsd)} market cap`} />
            <Row k="Graduates at" v={`${fmtUsdCompact(plan.caps.gradUsd)} market cap`} />
            {spent > 0n && <Row k="Your buys" v={`${strk(spent)} STRK, ${n2(plan.openingPct)}% of supply${walletsN > 1 || (walletsN === 1 && !sameWallet(plan.buys[0].to, address)) ? `, to ${walletsN} wallets` : ""}`} />}
            {plan.appFee && BigInt(plan.appFee.amount) > 0n && <Row k="STARKPad fee" v={`${strk(plan.appFee.amount)} STRK (${plan.appFee.bps / 100}% of buys for other wallets)`} />}
            <Row k="Network fee" v={plan.sim.ok ? `about ${n2(plan.sim.feeStrk)} STRK` : "-"} />
            <Row k="Bot protection" v="Light premium for 2 min, 1% max buy per wallet for 5 min (your launch buys are exempt)" />
          </dl>
          {plan.buys.length > 1 && (
            <details className="text-[12px]">
              <summary className="cursor-pointer text-mut">Buys in the launch transaction ({plan.buys.length})</summary>
              <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                {plan.buys.map((b, i) => <li key={i} className="flex justify-between gap-2"><span>{sameWallet(b.to, address) ? "you" : shortAddr(b.to)}</span><span>{strk(b.strk)} STRK · {n2(b.pct)}%</span></li>)}
              </ul>
            </details>
          )}
          <p className="text-[11px] text-mut">One transaction: the token, its curve and every buy land together, or nothing does. More options (price, protection, allowlist) are on the <Link className="underline" href="/starknet#launch">launch page</Link>.</p>
          <button type="button" className={btn} disabled={!plan.sim.ok || !!stage} onClick={launch}>{stage === "sign" ? "Confirm in your wallet…" : stage === "landing" ? "Launching…" : "Launch"}</button>
          <button type="button" className="w-full text-[12px] text-mut underline" onClick={() => setPlan(null)} disabled={!!stage}>Edit</button>
        </div>
      )}
      {err && <p className="text-[12px] text-red-300" role="alert">{err}</p>}
      <LaunchManager kind="pad" list={records} />
    </div>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-mut">{k}</dt>
      <dd className="text-right">{v}</dd>
    </div>
  );
}
