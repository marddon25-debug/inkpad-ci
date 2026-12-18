"use client";
// STARKPad LP lock card (lib/starknet/lpTimeLock.ts, cairo/lp_lock): Add liquidity -> Lock (30d / 90d / 180d / 1y /
// custom) -> My locked LP, each with Claim fees (what a claim pays now, the unlock date), Extend and, once unlocked,
// Withdraw. Hidden until the lock is deployed (NEXT_PUBLIC_STARKPAD_LP_LOCK) and on tokens that are not STARKPad
// launches. A row appears, and "done" shows, only after the transaction's receipt landed; unknown values read "-".
import { useState } from "react";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { decimalToRawExact, fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtDate } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import type { SnCall } from "@/lib/starknet/encode";
import { LOCK_PRESETS, addAndLockCalls, claimFeesCall, extendCall, fullRangeDeposit, lockPhase, lpTimeLockOn, unlockAtFor, withdrawCall, type LockChoice } from "@/lib/starknet/lpTimeLock";
import type { LpLockRow, LpLockView } from "@/lib/server/starknet/lpTimeLock";

const amt = (raw: string | null, dec: number, sym: string) => (raw === null ? "-" : `${fmtUnits(raw, dec, 4)} ${sym}`);

export function LpLockCard({ token }: { token: string }) {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [amount, setAmount] = useState("");
  const [preset, setPreset] = useState<string>("90d");
  const [custom, setCustom] = useState("");
  const on = lpTimeLockOn();
  const q = usePoll<{ view: LpLockView | null }>(on ? withBase(`/api/starknet/lp-lock?token=${token}${address ? `&account=${address}` : ""}&r=${bump}${bump ? "&fresh=1" : ""}`) : null, { every: 30_000 });
  const v = q.data?.view;
  if (!on || !v?.enabled || !v.pool) return null;
  const p = v.pool;
  // The amount is typed in the pool's other asset (the quote: STRK, USDC); the launched token's side follows the price.
  const quoteSide: 0 | 1 = BigInt(p.key.token0) === BigInt(token) ? 1 : 0;
  const quote = quoteSide === 0 ? p.token0 : p.token1, launched = quoteSide === 0 ? p.token1 : p.token0;
  const choice: LockChoice = preset === "custom" ? { date: custom } : { days: LOCK_PRESETS.find((x) => x.key === preset)?.days ?? 90 };
  const nowS = Math.floor(Date.now() / 1000);
  const unlockAt = unlockAtFor(choice, nowS);
  const raw = decimalToRawExact(amount, quote.decimals);
  const dep = raw && p.sqrtRatio ? fullRangeDeposit({ sqrtRatioX128: BigInt(p.sqrtRatio), tickSpacing: p.key.tickSpacing, side: quoteSide, amountRaw: raw }) : null;
  const otherRaw = dep ? (quoteSide === 0 ? dep.amount1 : dep.amount0) : null;

  async function send(label: string, calls: SnCall[], ok: string) {
    if (!conn || busy) return;
    setBusy(label);
    try {
      const hash = await executeStarknet(conn, calls);
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") {
        setDone({ hash, text: ok });
        toast({ kind: "ok", text: ok });
        setBump((b) => b + 1);
        if (label === "add") setAmount("");
      } else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing changed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /rejected in your wallet|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(null);
    }
  }

  function addAndLock() {
    if (!dep || !unlockAt) return;
    // the launched token's side gets 1% headroom (the price can tick between reading and signing); Positions hands back
    // whatever the deposit does not use, in the same transaction
    const pad = (x: bigint) => (x * 101n) / 100n;
    const a0 = quoteSide === 0 ? dep.amount0 : pad(dep.amount0), a1 = quoteSide === 1 ? dep.amount1 : pad(dep.amount1);
    const key = { ...p.key, fee: BigInt(p.key.fee) };
    void send("add", addAndLockCalls({ lock: v!.lock, key, bounds: p.bounds, amount0: a0, amount1: a1, minLiquidity: dep.minLiquidity, unlockAt }), `Liquidity added and locked until ${fmtDate(unlockAt)}`);
  }

  const row = (l: LpLockRow) => {
    const phase = lockPhase(l.unlockAt, nowS);
    const nothing = l.claim0 !== null && l.claim1 !== null && BigInt(l.claim0) === 0n && BigInt(l.claim1) === 0n;
    const ext = unlockAtFor(choice, nowS, l.unlockAt);
    return (
      <li key={l.id} className="rounded-xl border border-white/10 p-2.5" data-testid="sn-lp-lock-row">
        <div className="flex items-baseline justify-between gap-2">
          <span className="num text-sm">{amt(l.amount0, p.token0.decimals, p.token0.symbol)} + {amt(l.amount1, p.token1.decimals, p.token1.symbol)}</span>
          <span className="text-[11px] text-mut">{phase === "locked" ? `Unlocks ${fmtDate(l.unlockAt)}` : "Unlocked"}</span>
        </div>
        <p className="num mt-1 text-xs text-mut">Fees to claim: {amt(l.claim0, p.token0.decimals, p.token0.symbol)} + {amt(l.claim1, p.token1.decimals, p.token1.symbol)}</p>
        <div className="mt-2 flex gap-2">
          <button type="button" disabled={!conn || !!busy || nothing} onClick={() => void send(`claim:${l.id}`, [claimFeesCall(BigInt(l.id), v!.lock)], "Fees claimed")} className="min-h-[40px] flex-1 rounded-lg bg-acc py-1.5 text-xs font-bold text-black disabled:opacity-50">
            {busy === `claim:${l.id}` ? "Confirm in your wallet…" : nothing ? "No fees yet" : "Claim fees"}
          </button>
          {phase === "unlocked" ? (
            <button type="button" disabled={!conn || !!busy} onClick={() => void send(`withdraw:${l.id}`, [withdrawCall(BigInt(l.id), v!.lock)], "Position withdrawn to your wallet")} className="min-h-[40px] flex-1 rounded-lg border border-white/20 py-1.5 text-xs font-semibold disabled:opacity-50">
              {busy === `withdraw:${l.id}` ? "Confirm in your wallet…" : "Withdraw"}
            </button>
          ) : (
            <button type="button" disabled={!conn || !!busy || !ext} title={ext ? `Lock until ${fmtDate(ext)}` : undefined} onClick={() => ext && void send(`extend:${l.id}`, [extendCall(BigInt(l.id), ext, v!.lock)], `Lock extended to ${fmtDate(ext)}`)} className="min-h-[40px] flex-1 rounded-lg border border-white/20 py-1.5 text-xs font-semibold disabled:opacity-50">
              {busy === `extend:${l.id}` ? "Confirm in your wallet…" : `Extend to ${ext ? fmtDate(ext) : "-"}`}
            </button>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="glass p-4 text-xs" data-testid="sn-lp-lock">
      <div className="mb-2 flex items-baseline justify-between">
        <span className="text-sm font-semibold">Add liquidity and lock</span>
        <span className="text-[11px] text-mut">STARKPad LP lock</span>
      </div>
      {!p.takesLiquidity ? (
        <p className="text-mut">This pool takes no outside liquidity: its launch position is the only one.</p>
      ) : (
        <>
          <label className="mb-1 block text-mut" htmlFor="sn-lp-amount">Amount ({quote.symbol})</label>
          <input id="sn-lp-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" className="num mb-1 w-full rounded-lg border border-white/15 bg-transparent px-2.5 py-2 text-sm" />
          <p className="num mb-2 text-mut">Plus {otherRaw === null ? "-" : `${fmtUnits(otherRaw, launched.decimals, 4)} ${launched.symbol}`} at the pool price, full range.</p>
          <div className="mb-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Lock for">
            {[...LOCK_PRESETS.map((x) => ({ key: x.key, label: x.label })), { key: "custom", label: "Custom" }].map((x) => (
              <button key={x.key} type="button" role="radio" aria-checked={preset === x.key} onClick={() => setPreset(x.key)} className={`rounded-lg border px-2.5 py-1 ${preset === x.key ? "border-acc text-acc" : "border-white/15 text-mut"}`}>{x.label}</button>
            ))}
            {preset === "custom" && <input type="date" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label="Unlock date" className="rounded-lg border border-white/15 bg-transparent px-2 py-1" />}
          </div>
          <p className="mb-2 text-mut">Unlocks {unlockAt ? fmtDate(unlockAt) : "-"}. You claim the fees any time; the liquidity comes back after the unlock.</p>
          <button type="button" disabled={!conn || !!busy || !dep || !unlockAt} onClick={addAndLock} className="min-h-[44px] w-full rounded-xl bg-acc py-2 text-sm font-bold text-black disabled:opacity-50">
            {busy === "add" ? "Confirm in your wallet…" : !conn ? "Connect a wallet" : "Add and lock · 1 transaction"}
          </button>
        </>
      )}
      {done && (
        <p className="mt-2 text-[#3ee08f]">
          {done.text}. <a href={voyager("tx", done.hash)} target="_blank" rel="noreferrer" className="underline">View transaction</a>
        </p>
      )}
      {address && (
        <div className="mt-3">
          <span className="text-sm font-semibold">My locked LP</span>
          {v.locks === null ? <p className="mt-1 text-mut">-</p> : v.locks.length === 0 ? <p className="mt-1 text-mut">None in this pool yet.</p> : <ul className="mt-1.5 space-y-2">{v.locks.map(row)}</ul>}
        </div>
      )}
    </div>
  );
}
