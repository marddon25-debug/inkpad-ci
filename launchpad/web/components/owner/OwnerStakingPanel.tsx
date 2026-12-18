"use client";
// Owner: the Uni stock staking pool on Arc (contracts/src/mirror/UniStockStaking.sol). Deploy (CREATE2 from this wallet,
// lib/stakingDeploy.ts), list the Uni stocks, top up each stock's USDC stream from platform fees, pause/unpause, and
// rescue only what is ABOVE what stakers are owed (the contract enforces that; it can never touch staked principal).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, erc20Abi, formatUnits, getAddress, parseUnits, type Address, type Hex, type PublicClient } from "viem";
import { getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { STAKING, stakingAbi, type PoolRow } from "@/lib/client/staking";
import { errText, isRejection } from "@/lib/client/walletBatch";

type Engine = typeof import("@/lib/stakingDeploy");
type Row = { id: string; title: string; done: boolean; note: string };
type Call = { to: Address; data: Hex };
const ARC: number = 5042;
const ARC_TX_GAS_CAP = 16_777_216n;

export function OwnerStakingPanel() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const [eng, setEng] = useState<Engine | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [pools, setPools] = useState<Record<string, PoolRow>>({});
  const [state, setState] = useState<{ paused: boolean; owed: bigint; rescuable: bigint; usdc: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  const [token, setToken] = useState("");
  const [usd, setUsd] = useState("");
  const [days, setDays] = useState("30");
  const show = cfg.chainId === ARC;
  const dep = mirrorDeploymentFor(ARC);
  const at = STAKING.address;

  useEffect(() => { if (show) void import("@/lib/stakingDeploy").then(setEng); }, [show]);
  const steps = useMemo(() => eng?.stakingSteps() ?? [], [eng]);
  const read = useCallback(() => getPublicClient(wagmiConfig, { chainId: ARC }) as unknown as PublicClient, []);

  const refresh = useCallback(async () => {
    if (!eng) return;
    const ctx = { read, prices: {} };
    const r = await Promise.all(steps.map(async (s) => ({ id: s.id, title: s.title, ...(await s.status(ctx).catch(() => ({ done: false, note: "unreadable" }))) })));
    setRows(r);
    if (!r[0]?.done || !dep) return;
    const c = read();
    const rd = (functionName: "paused" | "usdcOwed", args: readonly unknown[] = []) => c.readContract({ address: at, abi: stakingAbi, functionName, args } as never) as Promise<unknown>;
    const [paused, owed, rescuable, usdc] = await Promise.all([
      rd("paused"), rd("usdcOwed"),
      c.readContract({ address: at, abi: stakingAbi, functionName: "rescuable", args: [STAKING.usdc] }),
      address ? c.readContract({ address: STAKING.usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] }) : Promise.resolve(0n),
    ]);
    setState({ paused: Boolean(paused), owed: owed as bigint, rescuable: rescuable as bigint, usdc: usdc as bigint });
    const ps = await Promise.all(dep.stocks.map((s) => c.readContract({ address: at, abi: stakingAbi, functionName: "pools", args: [s.token] }).catch(() => null)));
    setPools(Object.fromEntries(dep.stocks.map((s, i) => [s.token, ps[i] as PoolRow]).filter((x) => x[1])));
  }, [eng, steps, read, dep, at, address]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!show || !eng) return null;
  const isOwner = !!address && getAddress(address) === getAddress("0xa6274c9b22C127143B201294EDdc51C344444444");
  const next = rows?.find((r) => !r.done) ?? null;
  const deployed = !!rows?.[0]?.done;

  async function send(key: string, calls: Call[], ok: string) {
    setBusy(key);
    try {
      await switchChain(wagmiConfig, { chainId: ARC });
      const c = read();
      for (const call of calls) {
        const g = await c.estimateGas({ account: address!, to: call.to, data: call.data });
        let gas = (g * 12n) / 10n;
        if (gas >= ARC_TX_GAS_CAP) gas = ARC_TX_GAS_CAP - 1n;
        const h = await sendTransaction(wagmiConfig, { chainId: ARC, to: call.to, data: call.data, gas });
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h, timeout: 240_000 });
        if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
      }
      toast({ kind: "ok", text: ok });
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: `${key}: ${errText(e)}` });
    } finally {
      setBusy("");
      void refresh();
    }
  }
  async function runNext() {
    const step = steps.find((s) => s.id === next?.id);
    if (!step) return;
    const batches = await step.build({ read, prices: {} }).catch((e) => { toast({ kind: "err", text: errText(e) }); return null; });
    if (batches) await send(step.id, batches.flat(), `${step.title}: sent.`);
  }
  const stake = (fn: string, args: readonly unknown[]): Call => ({ to: at, data: encodeFunctionData({ abi: stakingAbi, functionName: fn, args } as never) });
  const amount = (() => { try { return usd ? parseUnits(usd, 6) : 0n; } catch { return 0n; } })();
  const nowS = Math.floor(Date.now() / 1000);

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Uni stock staking (Arc)</h2>
        <span className="font-mono text-[11px] text-mut">{at.slice(0, 6)}…{at.slice(-4)}</span>
      </div>
      <p className="hint">
        Stakers lock a Uni stock for {STAKING.locksDays.join(" / ")} days (weights {STAKING.weightsBps.map((w) => `${w / 10_000}x`).join(" / ")}) and earn USDC you stream in per stock.
        Owner can never move staked principal; the guardian can only pause. After 7 days of pause anyone can exit early (rewards forfeited).
      </p>
      <ol className="space-y-1">
        {(rows ?? []).map((r, i) => (
          <li key={r.id} className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
            <span>{i + 1}. {r.title}</span>
            <span className={r.done ? "text-up" : "text-mut"}>{r.done ? "done ✓" : r.note}</span>
          </li>
        ))}
      </ol>
      {next && (
        <button type="button" disabled={!isOwner || !!busy} onClick={() => void runNext()} className="btn-primary btn-sm disabled:opacity-40">
          {busy ? "Sending…" : `Run: ${next.title}`}
        </button>
      )}
      {!isOwner && <p className="text-[11px] text-warn">Connect 0xa627…4444 to manage staking.</p>}

      {deployed && state && dep && (
        <>
          <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2"><div className="text-mut">Status</div><div className={state.paused ? "text-warn" : "text-up"}>{state.paused ? "Paused" : "Live"}</div></div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2"><div className="text-mut">Owed to stakers</div><div className="font-mono">{formatUnits(state.owed, 6)} USDC</div></div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2"><div className="text-mut">Rescuable USDC</div><div className="font-mono">{formatUnits(state.rescuable, 6)}</div></div>
            <div className="rounded-xl border border-white/[0.07] bg-black/20 p-2"><div className="text-mut">Your USDC</div><div className="font-mono">{formatUnits(state.usdc, 6)}</div></div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead className="text-mut"><tr><th className="text-left">Stock</th><th className="text-right">Staked</th><th className="text-right">USDC/day</th><th className="text-right">Stream ends</th><th className="text-right">New stakes</th></tr></thead>
              <tbody>
                {dep.stocks.map((s) => {
                  const p = pools[s.token];
                  if (!p?.[0]) return null;
                  const on = Number(p[2]) > nowS;
                  return (
                    <tr key={s.token} className="border-t border-white/[0.05]">
                      <td>{s.mirrorSymbol}</td>
                      <td className="text-right font-mono">{Number(formatUnits(p[6], s.decimals)).toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                      <td className="text-right font-mono">{on ? ((Number(p[4]) / 1e24) * 86_400).toFixed(2) : "-"}</td>
                      <td className="text-right">{on ? new Date(Number(p[2]) * 1000).toLocaleDateString() : "-"}</td>
                      <td className="text-right">
                        <button type="button" disabled={!isOwner || !!busy} className="underline disabled:opacity-40" onClick={() => void send(`open-${s.symbol}`, [stake("setStakeOpen", [s.token, !p[1]])], `${s.mirrorSymbol}: new stakes ${p[1] ? "closed" : "open"}.`)}>{p[1] ? "open · close" : "closed · open"}</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-end gap-2 text-[12px]">
            <label className="flex flex-col gap-1"><span className="text-mut">Top up stock</span>
              <select value={token} onChange={(e) => setToken(e.target.value)} className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5">
                <option value="">Pick…</option>
                {dep.stocks.filter((s) => pools[s.token]?.[0]).map((s) => <option key={s.token} value={s.token}>{s.mirrorSymbol}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1"><span className="text-mut">USDC</span>
              <input value={usd} onChange={(e) => setUsd(e.target.value.replace(/[^0-9.]/g, ""))} className="w-28 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono" placeholder="100" />
            </label>
            <label className="flex flex-col gap-1"><span className="text-mut">Over days</span>
              <input value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, ""))} className="w-20 rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono" />
            </label>
            <button type="button" disabled={!isOwner || !!busy || !token || amount === 0n || !(Number(days) >= 1 && Number(days) <= 400) || state.paused || amount > state.usdc}
              className="btn-primary btn-sm disabled:opacity-40"
              onClick={() => void send("top-up", [
                { to: STAKING.usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [at, amount] }) },
                stake("notifyReward", [token, amount, BigInt(Number(days) * 86_400)]),
              ], "Rewards added (what was left of the running stream rolls into the new one).")}>
              {busy === "top-up" ? "Sending…" : "Approve + top up"}
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={!isOwner || !!busy} className="btn-sm rounded-lg border border-white/10 px-3 disabled:opacity-40"
              onClick={() => void send(state.paused ? "unpause" : "pause", [stake(state.paused ? "unpause" : "pause", [])], state.paused ? "Unpaused." : "Paused.")}>
              {state.paused ? "Unpause" : "Pause new stakes + top-ups"}
            </button>
            <button type="button" disabled={!isOwner || !!busy || state.rescuable === 0n} className="btn-sm rounded-lg border border-white/10 px-3 disabled:opacity-40"
              onClick={() => void send("rescue", [stake("rescue", [STAKING.usdc, address, state.rescuable])], "Rescued the USDC above what stakers are owed.")}>
              Rescue {formatUnits(state.rescuable, 6)} spare USDC
            </button>
          </div>
        </>
      )}
    </div>
  );
}
