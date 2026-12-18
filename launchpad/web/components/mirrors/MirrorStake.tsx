"use client";
// /stocks/arc and /stocks/stake Stake card: lock a Uni stock for 30 days, 90 days or a year and earn USDC on top of its dividends (which
// keep coming through the token's multiplier). Reads the pool live from Arc (lib/client/staking.ts); the staker's
// positions across every stock, with claim, withdraw after the lock and, after 7 days of pause, the early exit.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { useAccount, useReadContract, useReadContracts } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import type { MirrorDeployment, MirrorStock } from "@/lib/mirrors";
import { MirrorLogo, fmtUnits, fmtUsd } from "@/components/mirrors/MirrorBits";
import { EMERGENCY_DELAY_S, STAKING, TIER_LABEL, poolApr, stakeTokens, stakingAbi, stakingCall, stakingErrorText, stakingLive, type PoolRow, type PositionRow } from "@/lib/client/staking";

const fmtPct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "-" : `${(x * 100).toFixed(x >= 1 ? 0 : x > 0 && x < 0.001 ? 2 : 1)}%`);
function left(s: number): string {
  if (s <= 0) return "Unlocked";
  const d = Math.floor(s / 86_400);
  if (d >= 1) return `${d}d ${Math.floor((s % 86_400) / 3600)}h`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** `divYield`: the real stock's dividend yield (fraction), which a staked Uni token keeps earning through its multiplier.
 *  `buyHref`: where a wallet without the stock buys it first. */
export function MirrorStake({ dep, selected, priceOf, divYield, buyHref }: { dep: MirrorDeployment; selected: MirrorStock; priceOf: (s: MirrorStock) => number | null | undefined; divYield?: number | null; buyHref?: string }) {
  const { address } = useAccount();
  const toast = useToast();
  const [tier, setTier] = useState(1);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000); return () => clearInterval(t); }, []);
  const live = stakingLive(dep.chainId);
  const c = { address: STAKING.address, abi: stakingAbi, chainId: STAKING.chainId } as const;
  const q = { enabled: live, refetchInterval: 15_000 };

  const head = useReadContracts({ contracts: [{ ...c, functionName: "pools", args: [selected.token] }, { ...c, functionName: "paused" }, { ...c, functionName: "emergencyOpen" }, { ...c, functionName: "pausedAt" }], query: q });
  const pool = head.data?.[0]?.result as PoolRow | undefined;
  const paused = head.data?.[1]?.result as boolean | undefined;
  const emergency = head.data?.[2]?.result as boolean | undefined;
  const pausedAt = Number((head.data?.[3]?.result as bigint | undefined) ?? 0n);
  const bal = useReadContract({ address: selected.token, abi: erc20Abi, functionName: "balanceOf", args: [address as Address], chainId: dep.chainId, query: { enabled: live && !!address, refetchInterval: 15_000 } });
  const ids = useReadContract({ ...c, functionName: "positionsOf", args: [address as Address], query: { ...q, enabled: live && !!address } });
  const idList = useMemo(() => [...((ids.data as readonly bigint[] | undefined) ?? [])].reverse(), [ids.data]);
  const rows = useReadContracts({
    contracts: idList.flatMap((id) => [{ ...c, functionName: "positions" as const, args: [id] }, { ...c, functionName: "earned" as const, args: [id] }]),
    query: { ...q, enabled: live && idList.length > 0 },
  });
  const refetch = () => { void head.refetch(); void bal.refetch(); void ids.refetch(); void rows.refetch(); };

  const px = priceOf(selected);
  const raw = useMemo(() => { try { return amount ? parseUnits(amount, selected.decimals) : 0n; } catch { return 0n; } }, [amount, selected.decimals]);
  const have = (bal.data as bigint | undefined) ?? 0n;
  const stockOf = (t: Address) => dep.stocks.find((s) => getAddress(s.token) === getAddress(t));
  const positions = idList.map((id, i) => ({ id, p: rows.data?.[2 * i]?.result as PositionRow | undefined, earned: (rows.data?.[2 * i + 1]?.result as bigint | undefined) ?? 0n }))
    .filter((x) => x.p && (x.p[3] || x.earned > 0n));
  const claimable = positions.filter((x) => x.earned > 0n);
  const totalEarned = claimable.reduce((a, x) => a + x.earned, 0n);
  const yearly = (() => { const apr = poolApr(pool, tier, px, selected.decimals, now, raw); return apr != null && px && raw > 0n ? apr * px * Number(formatUnits(raw, selected.decimals)) : null; })();

  if (!live) return null;

  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try { await fn(); toast({ kind: "ok", text: ok }); setAmount(""); }
    catch (e) { if (!/reject|denied/i.test(String((e as Error)?.message))) toast({ kind: "err", text: stakingErrorText(e) }); }
    finally { setBusy(null); refetch(); }
  }
  const user = address ? getAddress(address) : null;
  const listed = !!pool?.[0];
  const open = listed && !!pool?.[1] && !paused;
  const stakedUsd = pool && px ? Number(formatUnits(pool[6], selected.decimals)) * px : null;
  const perDay = pool && Number(pool[2]) > now ? (Number(pool[4]) / 1e18 / 1e6) * 86_400 : 0;

  return (
    <div id="stake" className="glass scroll-mt-20 p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[13px] font-semibold uppercase tracking-[0.14em] text-mut">Stake {selected.mirrorSymbol}</h2>
        <span className="text-[11px] text-mut">Dividends + USDC rewards</span>
      </div>

      {paused && (
        <div className="mt-3 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] p-2.5 text-[11px] text-amber-100">
          Paused: no new stakes. Claims and withdrawals after the lock still work.
          {emergency ? " Early exit is open (rewards forfeited)." : pausedAt ? ` Early exit opens in ${left(pausedAt + EMERGENCY_DELAY_S - now)}.` : ""}
        </div>
      )}

      <div className="mt-3 grid grid-cols-3 gap-2">
        {TIER_LABEL.map((label, i) => (
          <button key={label} type="button" onClick={() => setTier(i)}
            className={clsx("rounded-xl border px-2 py-2.5 text-left transition", tier === i ? "border-emerald-400/40 bg-emerald-400/[0.07]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/15")}>
            <div className="text-[12px] font-semibold text-white">{label}</div>
            {(() => {
              const apr = poolApr(pool, i, px, selected.decimals, now);
              const total = apr == null && divYield == null ? null : (apr ?? 0) + (divYield ?? 0);
              return (
                <>
                  <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-emerald-300">{fmtPct(total)}</div>
                  <div className="text-[10px] leading-tight text-mut">{fmtPct(apr)} USDC{divYield != null ? ` + ${fmtPct(divYield)} div` : ""}</div>
                  <div className="text-[10px] text-mut">{STAKING.weightsBps[i] / 10_000}x weight</div>
                </>
              );
            })()}
          </button>
        ))}
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
        <div><div className="text-mut">Staked</div><div className="font-mono text-white">{pool ? fmtUnits(pool[6], selected.decimals, 4) : "-"}</div><div className="font-mono text-mut">{fmtUsd(stakedUsd)}</div></div>
        <div><div className="text-mut">Rewards</div><div className="font-mono text-white">{perDay > 0 ? `${fmtUsd(perDay)}/day` : "-"}</div></div>
        <div><div className="text-mut">Stream ends</div><div className="font-mono text-white">{pool && Number(pool[2]) > now ? new Date(Number(pool[2]) * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "-"}</div></div>
      </div>

      {!address ? <div className="mt-4"><ConnectWallet fullWidth /></div> : (
        <>
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2 transition focus-within:border-emerald-400/40">
            <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" placeholder="0.0" aria-label="Amount to stake"
              className="min-h-9 min-w-0 flex-1 bg-transparent font-mono text-[16px] text-white outline-none placeholder:text-mut focus-visible:outline-none" />
            <button type="button" className="text-[11px] font-semibold text-mut hover:text-white" onClick={() => setAmount(formatUnits(have, selected.decimals))}>Max</button>
            <span className="text-[12px] text-mut">{selected.mirrorSymbol}</span>
          </div>
          <div className="mt-1 flex justify-between px-1 text-[11px] text-mut">
            <span>Wallet {fmtUnits(have, selected.decimals, 4)}{have === 0n && buyHref ? <> · <a href={buyHref} className="font-semibold text-emerald-300 hover:brightness-110">Buy {selected.mirrorSymbol}</a></> : null}</span>
            <span>{yearly != null ? `≈ ${fmtUsd(yearly)} a year in USDC` : ""}</span>
          </div>
          <button type="button" disabled={!!busy || !open || raw === 0n || raw > have}
            onClick={() => void run("stake", () => stakeTokens({ user: user!, token: selected.token, amount: raw, tier, onStep: (s) => setBusy(s) }), `Staked ${selected.mirrorSymbol} for ${TIER_LABEL[tier]}.`)}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-b from-emerald-400 to-emerald-600 py-3 text-[14px] font-bold text-[#04160e] shadow-[0_10px_30px_-10px_rgba(52,211,153,0.7)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:bg-none disabled:bg-white/[0.05] disabled:text-white/35 disabled:shadow-none">
            {busy === "approve" ? "Approve in your wallet…" : busy === "stake" ? "Staking…" : !listed ? "Not listed for staking" : !open ? "Staking paused" : raw === 0n ? "Enter an amount" : raw > have ? "Not enough balance" : `Stake for ${TIER_LABEL[tier]}`}
          </button>
        </>
      )}

      {positions.length > 0 && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-mut">Your stakes</h3>
            {claimable.length > 0 && (
              <button type="button" disabled={!!busy} className="text-[11px] font-semibold text-emerald-300 hover:brightness-110 disabled:opacity-40"
                onClick={() => void run("claim", () => stakingCall(user!, "claim", [claimable.map((x) => x.id)]), "USDC claimed.")}>
                Claim all {fmtUnits(totalEarned, 6, 2)} USDC
              </button>
            )}
          </div>
          <ul className="mt-2 divide-y divide-white/[0.05]">
            {positions.map(({ id, p, earned }) => {
              const s = stockOf(p![1]);
              const isOpen = p![3];
              const unlockIn = Number(p![5]) - now;
              return (
                <li key={String(id)} className="flex items-center gap-3 py-2.5">
                  {s && <MirrorLogo a={s} size={26} brand />}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[12px] text-white">
                      {fmtUnits(p![6], s?.decimals ?? 18, 4)} {s?.mirrorSymbol ?? ""}
                      {s && priceOf(s) ? <span className="text-mut"> · {fmtUsd(Number(formatUnits(p![6], s.decimals)) * priceOf(s)!)}</span> : null}
                    </span>
                    <span className="block text-[10px] text-mut" title={isOpen && unlockIn > 0 ? `${left(unlockIn)} left` : undefined}>
                      {TIER_LABEL[p![2]]} · {!isOpen ? "Withdrawn" : unlockIn > 0 ? `until ${new Date(Number(p![5]) * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}` : "Unlocked"}
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-0.5">
                  <span className="font-mono text-[12px] tabular-nums text-emerald-300">{fmtUnits(earned, 6, 4)} USDC</span>
                  <span className="flex gap-2">
                    {earned > 0n && <button type="button" disabled={!!busy} className="btn-sm text-[11px] underline" onClick={() => void run(`c${id}`, () => stakingCall(user!, "claim", [[id]]), "USDC claimed.")}>Claim</button>}
                    {isOpen && unlockIn <= 0 && <button type="button" disabled={!!busy} className="btn-sm text-[11px] underline" onClick={() => void run(`w${id}`, () => stakingCall(user!, "withdraw", [id, true]), `${s?.mirrorSymbol ?? "Stake"} and USDC are back in your wallet.`)}>Withdraw</button>}
                    {isOpen && unlockIn > 0 && emergency && <button type="button" disabled={!!busy} className="btn-sm text-[11px] text-amber-200 underline" onClick={() => void run(`e${id}`, () => stakingCall(user!, "emergencyExit", [id]), "Principal returned (rewards forfeited).")}>Exit early</button>}
                  </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
