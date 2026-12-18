"use client";
// /governance: the on-chain UniPad DAO. Fee split, treasury, staking, votes and proposals -
// every figure is a live contract read on the active chain; every button is one wallet tx.
import { useCallback, useState } from "react";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { keccak256, stringToHex, type Address } from "viem";
import { useChain } from "@/components/ChainProvider";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Countdown } from "@/components/Countdown";
import { InfoTip, Skeleton, SplitBar } from "@/components/ui";
import { Building, Coins, Layers, Lock, ShieldCheck, Users } from "@/components/icons";
import { erc20Abi, feeRouterAbi, governorAbi, stakingAbi, timelockAbi, vestingAbi } from "@/lib/dao/abis";
import type { DaoDeployment } from "@/lib/dao/config";
import { readBatch, scanProposals, sendTx, type ProposalCreated } from "@/lib/dao/read";
import {
  ARCP_DECIMALS,
  USDC_DECIMALS,
  cooldownState,
  fmtDuration,
  fmtUnits,
  parseAmount,
  proposalStateName,
  proposalTitle,
  quorumProgress,
  splitParts,
  streamPerYear,
  streamShare,
  type SplitKey,
} from "@/lib/dao/ui";
import { AddrLink, CardTitle, Tile, usePoll, useTxRunner } from "./shared";

const big = (v: unknown): bigint | undefined => (typeof v === "bigint" ? v : undefined);
const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const usdc = (v?: bigint) => (v === undefined ? "-" : `${fmtUnits(v, USDC_DECIMALS, 2)} USDC`);
const arcp = (v?: bigint) => (v === undefined ? "-" : `${fmtUnits(v, ARCP_DECIMALS, 2)} ARCP`);
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

const SPLIT_COLORS: Record<SplitKey, string> = {
  creator: "rgb(var(--acc-rgb))",
  holders: "rgb(var(--acc2-rgb))",
  referrer: "#ffb020",
  airdrop: "#38bdf8",
  stakers: "#a78bfa",
  treasury: "#8fa6be",
};

// ───────────────────────────── overview read ─────────────────────────────

interface Vest { key: string; label: string; address: Address; releasable?: bigint; released?: bigint; beneficiary?: string; end?: bigint }
interface Overview {
  split?: readonly number[];
  totalCollected?: bigint;
  stakerPending?: bigint;
  treasuryPending?: bigint;
  airdropPool?: bigint;
  unattributed?: bigint;
  totalStaked?: bigint;
  rateX18?: bigint;
  periodFinish?: bigint;
  cooldown?: bigint;
  threshold?: bigint;
  votingDelay?: bigint;
  votingPeriod?: bigint;
  quorumPct?: bigint;
  minQuorum?: bigint;
  minDelay?: bigint;
  tlUsdc?: bigint;
  tlArcp?: bigint;
  vests: Vest[];
  me?: { arcp?: bigint; allowance?: bigint; staked?: bigint; earned?: bigint; coolingAmt?: bigint; readyAt?: bigint; votes?: bigint; delegatee?: string };
}

async function loadOverview(dao: DaoDeployment, chainId: number, account?: Address): Promise<Overview> {
  const fr = { address: dao.feeRouter, abi: feeRouterAbi };
  const st = { address: dao.staking, abi: stakingAbi };
  const gv = { address: dao.governor, abi: governorAbi };
  const vestList: [string, string, Address][] = [];
  if (dao.treasuryVesting) vestList.push(["treasury", "DAO treasury (to timelock)", dao.treasuryVesting]);
  if (dao.teamVesting) vestList.push(["team", "Team (1y cliff)", dao.teamVesting]);
  if (dao.opsVesting) vestList.push(["ops", "Operations", dao.opsVesting]);

  const calls = [
    { ...fr, functionName: "split" },
    { ...fr, functionName: "totalCollected", args: [dao.base] },
    { ...fr, functionName: "stakerPending", args: [dao.base] },
    { ...fr, functionName: "treasuryPending", args: [dao.base] },
    { ...fr, functionName: "airdropPool", args: [dao.base] },
    { ...fr, functionName: "unattributed", args: [dao.base] },
    { ...st, functionName: "totalSupply" },
    { ...st, functionName: "rewardRateX18" },
    { ...st, functionName: "periodFinish" },
    { ...st, functionName: "cooldown" },
    { ...gv, functionName: "proposalThreshold" },
    { ...gv, functionName: "votingDelay" },
    { ...gv, functionName: "votingPeriod" },
    { ...gv, functionName: "quorumNumerator" },
    { address: dao.timelock, abi: timelockAbi, functionName: "getMinDelay" },
    { address: dao.base, abi: erc20Abi, functionName: "balanceOf", args: [dao.timelock] },
    { address: dao.padToken, abi: erc20Abi, functionName: "balanceOf", args: [dao.timelock] },
    { ...gv, functionName: "minQuorum" },
    ...vestList.flatMap(([, , a]) => [
      { address: a, abi: vestingAbi, functionName: "releasable", args: [dao.padToken] },
      { address: a, abi: vestingAbi, functionName: "released", args: [dao.padToken] },
      { address: a, abi: vestingAbi, functionName: "owner" },
      { address: a, abi: vestingAbi, functionName: "end" },
    ]),
    ...(account
      ? [
          { address: dao.padToken, abi: erc20Abi, functionName: "balanceOf", args: [account] },
          { address: dao.padToken, abi: erc20Abi, functionName: "allowance", args: [account, dao.staking] },
          { ...st, functionName: "balanceOf", args: [account] },
          { ...st, functionName: "earned", args: [account] },
          { ...st, functionName: "cooling", args: [account] },
          { ...st, functionName: "getVotes", args: [account] },
          { ...st, functionName: "delegates", args: [account] },
        ]
      : []),
  ];
  const r = await readBatch(chainId, calls);
  let i = 18;
  const vests: Vest[] = vestList.map(([key, label, address]) => {
    const v = { key, label, address, releasable: big(r[i]), released: big(r[i + 1]), beneficiary: r[i + 2] as string | undefined, end: big(r[i + 3]) };
    i += 4;
    return v;
  });
  const cooling = r[i + 4] as readonly [bigint, bigint] | undefined;
  return {
    split: Array.isArray(r[0]) ? (r[0] as readonly number[]) : undefined,
    totalCollected: big(r[1]),
    stakerPending: big(r[2]),
    treasuryPending: big(r[3]),
    airdropPool: big(r[4]),
    unattributed: big(r[5]),
    totalStaked: big(r[6]),
    rateX18: big(r[7]),
    periodFinish: big(r[8]),
    cooldown: big(r[9]),
    threshold: big(r[10]),
    votingDelay: big(r[11]),
    votingPeriod: big(r[12]),
    quorumPct: big(r[13]),
    minDelay: big(r[14]),
    tlUsdc: big(r[15]),
    tlArcp: big(r[16]),
    minQuorum: big(r[17]),
    vests,
    me: account
      ? {
          arcp: big(r[i]),
          allowance: big(r[i + 1]),
          staked: big(r[i + 2]),
          earned: big(r[i + 3]),
          coolingAmt: cooling ? cooling[0] : undefined,
          readyAt: cooling ? cooling[1] : undefined,
          votes: big(r[i + 5]),
          delegatee: r[i + 6] as string | undefined,
        }
      : undefined,
  };
}

export function GovernanceView({ dao }: { dao: DaoDeployment }) {
  const { cfg } = useChain();
  const { address } = useAccount();
  const ov = usePoll(() => loadOverview(dao, cfg.chainId, address), `${dao.chainKey}:${cfg.chainId}:${address ?? ""}`);
  const o = ov.data;

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="grid content-start gap-4 lg:col-span-2">
        {ov.err && !o && (
          <div className="glass border-danger/40 p-4 text-sm text-danger">
            Couldn’t read the DAO contracts: {ov.err} <button onClick={ov.refresh} className="underline">Retry</button>
          </div>
        )}
        <FeeSplitCard dao={dao} o={o} onDone={ov.refresh} />
        <ProposalsCard dao={dao} />
      </div>
      <div className="grid content-start gap-4">
        <StakingCard dao={dao} o={o} onDone={ov.refresh} />
        <VotesCard dao={dao} o={o} onDone={ov.refresh} />
        <TreasuryCard dao={dao} o={o} />
        <Disclosure />
      </div>
    </div>
  );
}

// ───────────────────────────── fee split ─────────────────────────────

function FeeSplitCard({ dao, o, onDone }: { dao: DaoDeployment; o: Overview | null; onDone: () => void }) {
  const { cfg } = useChain();
  const { isConnected } = useAccount();
  const tx = useTxRunner(onDone);
  const s = o?.split ? splitParts(o.split) : null;

  return (
    <div className="glass p-4">
      <CardTitle icon={<Coins size={14} className="text-acc" />} right={<InfoTip text="Every buy and sell on the pad pays a 1% platform fee. FeeRouter splits it on-chain the moment it arrives; the split itself can only change by a DAO vote, and at least 25% always goes to stakers + treasury." />}>
        Where the 1% trade fee goes
      </CardTitle>
      {!o ? (
        <Skeleton className="h-24 w-full" />
      ) : !s || !s.ok ? (
        <p className="text-sm text-danger">Could not read a valid split from FeeRouter.</p>
      ) : (
        <>
          <SplitBar parts={s.parts.map((p) => ({ label: p.label.toLowerCase(), pct: p.pctOfFee, color: SPLIT_COLORS[p.key] }))} />
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[420px] text-left text-xs">
              <thead>
                <tr className="text-mut">
                  <th className="py-1 font-medium">Share</th>
                  <th className="py-1 text-right font-medium">of fee</th>
                  <th className="py-1 text-right font-medium">of trade</th>
                  <th className="py-1 pl-3 font-medium">Goes to</th>
                </tr>
              </thead>
              <tbody>
                {s.parts.map((p) => (
                  <tr key={p.key} className="border-t border-white/[0.05]">
                    <td className="py-1.5">
                      <span className="inline-flex items-center gap-1.5 font-semibold">
                        <span className="h-2 w-2 rounded-full" style={{ background: SPLIT_COLORS[p.key] }} />
                        {p.label}
                      </span>
                    </td>
                    <td className="num py-1.5 text-right">{p.pctOfFee}%</td>
                    <td className="num py-1.5 text-right text-mut">{p.pctOfTrade}%</td>
                    <td className="py-1.5 pl-3 text-mut">{p.who}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-mut">No creator on a token → its creator share goes to the treasury. Untracked inflows (LP fees, direct transfers) are split between stakers, treasury and airdrop only.</p>
        </>
      )}

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Tile label="Fees collected" value={usdc(o?.totalCollected)} sub="lifetime, attributed" />
        <Tile label="Waiting: stakers" value={usdc(o?.stakerPending)} />
        <Tile label="Waiting: treasury" value={usdc(o?.treasuryPending)} />
        <Tile label="Airdrop pool" value={usdc(o?.airdropPool)} sub="paid per epoch" />
        <Tile label="Untracked inflow" value={usdc(o?.unattributed)} sub="split on distribute" />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {isConnected ? (
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={tx.busy !== ""}
            onClick={() => tx.run("dist", "Fees distributed", () => sendTx(cfg.chainId, { address: dao.feeRouter, abi: feeRouterAbi, functionName: "distribute", args: [dao.base] }))}
          >
            {tx.busy === "dist" ? "Distributing…" : "Distribute fees (permissionless)"}
          </button>
        ) : (
          <ConnectWallet />
        )}
        <span className="text-[11px] text-mut">Anyone can push waiting fees out. The stakers’ part waits if nobody is staked or it was pushed within the last hour.</span>
      </div>
    </div>
  );
}

// ───────────────────────────── staking ─────────────────────────────

function StakingCard({ dao, o, onDone }: { dao: DaoDeployment; o: Overview | null; onDone: () => void }) {
  const { cfg } = useChain();
  const { isConnected, address } = useAccount();
  const tx = useTxRunner(onDone);
  const [mode, setMode] = useState<"stake" | "unstake">("stake");
  const [input, setInput] = useState("");
  const amt = parseAmount(input, ARCP_DECIMALS);
  const me = o?.me;
  const now = nowSec();
  const stream = o?.rateX18 !== undefined && o?.periodFinish !== undefined ? streamPerYear(o.rateX18, o.periodFinish, now) : undefined;
  const per1k = stream !== undefined && o?.totalStaked !== undefined ? streamShare(stream, o.totalStaked, 1000n * 10n ** 18n) : undefined;
  const cool = me?.coolingAmt !== undefined && me?.readyAt !== undefined ? cooldownState(me.coolingAmt, me.readyAt, now) : "none";
  const max = mode === "stake" ? me?.arcp : me?.staked;
  const over = amt !== null && max !== undefined && amt > max;

  const submit = () => {
    if (amt === null || !address) return;
    if (mode === "stake") {
      tx.run("stake", "Staked", async () => {
        if ((me?.allowance ?? 0n) < amt) {
          await sendTx(cfg.chainId, { address: dao.padToken, abi: erc20Abi, functionName: "approve", args: [dao.staking, amt] });
        }
        await sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "stake", args: [amt] });
        setInput("");
      });
    } else {
      tx.run("unstake", "Unstake requested - cooldown started", async () => {
        await sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "requestUnstake", args: [amt] });
        setInput("");
      });
    }
  };

  return (
    <div className="glass p-4">
      <CardTitle icon={<Lock size={14} className="text-acc" />} right={<InfoTip text="Staked ARCP earns the stakers' slice of fees (in USDC) and is your voting power. The receipt cannot be transferred. Unstaking stops votes and rewards at once; the tokens come back after the cooldown." />}>
        Stake ARCP
      </CardTitle>

      <div className="grid grid-cols-2 gap-2">
        <Tile label="Total staked" value={arcp(o?.totalStaked)} />
        <Tile
          label="Current stream / yr"
          value={usdc(stream)}
          sub={o?.periodFinish && stream ? `ends in ${fmtDuration(o.periodFinish - now)} unless new fees arrive` : "no stream running"}
        />
      </div>
      {per1k !== undefined && stream !== undefined && stream > 0n && (
        <p className="mt-2 text-[11px] text-mut">
          At today’s rate, 1,000 staked ARCP would receive <b className="text-fg">{usdc(per1k)}</b> over a year. It is a rate, not a promise - it changes with every fee and every stake.
        </p>
      )}

      {!isConnected ? (
        <div className="mt-3 flex justify-center"><ConnectWallet /></div>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-3 gap-2">
            <Tile label="Wallet" value={me?.arcp === undefined ? "-" : fmtUnits(me.arcp, ARCP_DECIMALS, 2)} sub="ARCP" />
            <Tile label="Staked" value={me?.staked === undefined ? "-" : fmtUnits(me.staked, ARCP_DECIMALS, 2)} sub="stARCP" />
            <Tile label="Earned" value={me?.earned === undefined ? "-" : fmtUnits(me.earned, USDC_DECIMALS, 4)} sub="USDC" />
          </div>

          <div className="mt-3 flex rounded-lg border border-white/[0.08] p-0.5 text-xs font-semibold">
            {(["stake", "unstake"] as const).map((m) => (
              <button key={m} type="button" onClick={() => setMode(m)} className={clsx("flex-1 rounded-md px-2 py-1.5 transition", mode === m ? "bg-white/[0.08] text-acc" : "text-mut hover:text-fg")}>
                {m === "stake" ? "Stake" : "Request unstake"}
              </button>
            ))}
          </div>
          <div className="mt-2 flex gap-2">
            <input className="input num" inputMode="decimal" placeholder="0.0" value={input} onChange={(e) => setInput(e.target.value)} aria-label={`Amount to ${mode}`} />
            <button type="button" className="btn-ghost btn-sm" disabled={!max} onClick={() => max !== undefined && setInput(fmtUnits(max, ARCP_DECIMALS, 18).replace(/,/g, ""))}>
              Max
            </button>
          </div>
          {over && <p className="mt-1 text-[11px] text-danger">More than you have {mode === "stake" ? "in your wallet" : "staked"}.</p>}
          {mode === "unstake" && (
            <p className="mt-1 text-[11px] text-mut">
              Votes and rewards stop immediately; withdrawable after {o?.cooldown !== undefined ? fmtDuration(o.cooldown) : "the cooldown"}. Adding to a pending request restarts its timer for the whole amount.
            </p>
          )}
          <button type="button" className="btn-primary btn-sm mt-2 w-full" disabled={tx.busy !== "" || amt === null || over} onClick={submit}>
            {tx.busy === "stake" ? "Staking…" : tx.busy === "unstake" ? "Requesting…" : mode === "stake" ? ((me?.allowance ?? 0n) < (amt ?? 0n) ? "Approve & stake" : "Stake") : "Request unstake"}
          </button>

          {cool !== "none" && me?.coolingAmt !== undefined && me.readyAt !== undefined && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2">
              <div className="min-w-0">
                <div className="label">Cooling down</div>
                <div className="num truncate text-sm font-semibold">{arcp(me.coolingAmt)}</div>
                {cool === "cooling" && <div className="text-[11px] text-mut">ready in <Countdown to={Number(me.readyAt)} live="now" /></div>}
              </div>
              <button
                type="button"
                className="btn-primary btn-sm shrink-0"
                disabled={tx.busy !== "" || cool !== "ready"}
                onClick={() => tx.run("withdraw", "Withdrawn", () => sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "withdraw" }))}
              >
                {tx.busy === "withdraw" ? "…" : "Withdraw"}
              </button>
            </div>
          )}

          <button
            type="button"
            className="btn-ghost btn-sm mt-2 w-full"
            disabled={tx.busy !== "" || !me?.earned}
            onClick={() => tx.run("reward", "USDC rewards claimed", () => sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "getReward" }))}
          >
            {tx.busy === "reward" ? "Claiming…" : `Claim ${me?.earned ? fmtUnits(me.earned, USDC_DECIMALS, 4) : "0"} USDC`}
          </button>
        </>
      )}
    </div>
  );
}

// ───────────────────────────── votes + delegation ─────────────────────────────

function VotesCard({ dao, o, onDone }: { dao: DaoDeployment; o: Overview | null; onDone: () => void }) {
  const { cfg } = useChain();
  const { isConnected, address } = useAccount();
  const tx = useTxRunner(onDone);
  const [to, setTo] = useState("");
  const me = o?.me;
  const del = me?.delegatee;
  const delLabel = !del || del === ZERO_ADDR ? "nobody" : address && del.toLowerCase() === address.toLowerCase() ? "yourself" : undefined;
  const validTo = /^0x[0-9a-fA-F]{40}$/.test(to.trim());
  const delegate = (target: string) =>
    tx.run("delegate", "Delegation updated", () => sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "delegate", args: [target as Address] }));

  return (
    <div className="glass p-4">
      <CardTitle icon={<Users size={14} className="text-acc" />} right={<InfoTip text="Voting power is staked ARCP, read at each proposal's snapshot - tokens staked after a proposal opens cannot vote on it. A new staker is delegated to themselves automatically." />}>
        Your votes
      </CardTitle>
      {!isConnected ? (
        <p className="text-sm text-mut">Connect a wallet to see your voting power.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Tile label="Voting power" value={me?.votes === undefined ? "-" : fmtUnits(me.votes, ARCP_DECIMALS, 2)} sub="current" />
            <Tile label="Delegated to" value={delLabel ?? <AddrLink address={del!} explorer={cfg.explorer} />} />
          </div>
          <div className="mt-2 flex gap-2">
            <input className="input num text-xs" placeholder="0x… delegate address" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Delegate address" />
            <button type="button" className="btn-ghost btn-sm shrink-0" disabled={tx.busy !== "" || !validTo} onClick={() => delegate(to.trim())}>
              Delegate
            </button>
          </div>
          {delLabel !== "yourself" && address && (
            <button type="button" className="btn-ghost btn-sm mt-2 w-full" disabled={tx.busy !== ""} onClick={() => delegate(address)}>
              {tx.busy === "delegate" ? "…" : "Delegate to myself"}
            </button>
          )}
        </>
      )}
      <p className="mt-2 text-[11px] text-mut">
        Proposing needs {o?.threshold !== undefined ? arcp(o.threshold) : "-"} of votes. Quorum: {o?.quorumPct !== undefined ? `${o.quorumPct}%` : "-"} of staked supply{o?.minQuorum ? `, and never less than ${arcp(o.minQuorum)}` : ""}. Voting opens {o?.votingDelay !== undefined ? fmtDuration(o.votingDelay) : "-"} after a proposal and lasts {o?.votingPeriod !== undefined ? fmtDuration(o.votingPeriod) : "-"}.
      </p>
    </div>
  );
}

// ───────────────────────────── treasury ─────────────────────────────

function TreasuryCard({ dao, o }: { dao: DaoDeployment; o: Overview | null }) {
  const { cfg } = useChain();
  return (
    <div className="glass p-4">
      <CardTitle icon={<Building size={14} className="text-acc" />} right={<InfoTip text="The timelock owns the pad, the FeeRouter, the epoch distributor and the treasury. Every passed proposal waits out its delay before it can execute; the guardian can only cancel." />}>
        Treasury
      </CardTitle>
      <div className="grid grid-cols-2 gap-2">
        <Tile label="Timelock USDC" value={usdc(o?.tlUsdc)} />
        <Tile label="Timelock ARCP" value={arcp(o?.tlArcp)} />
      </div>
      <p className="mt-2 text-[11px] text-mut">
        Timelock <AddrLink address={dao.timelock} explorer={cfg.explorer} /> · delay {o?.minDelay !== undefined ? fmtDuration(o.minDelay) : "-"}
        {dao.guardian && <> · guardian (cancel only) <AddrLink address={dao.guardian} explorer={cfg.explorer} /></>}
      </p>
      {o && o.vests.length > 0 && (
        <div className="mt-3 grid gap-1.5">
          <div className="label">Vesting wallets (ARCP)</div>
          {o.vests.map((v) => (
            <div key={v.key} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-xs">
              <div className="min-w-0">
                <div className="truncate font-semibold">{v.label}</div>
                <div className="truncate text-[11px] text-mut">
                  <AddrLink address={v.address} explorer={cfg.explorer} />
                  {v.end !== undefined && <> · ends {new Date(Number(v.end) * 1000).toLocaleDateString()}</>}
                </div>
              </div>
              <div className="shrink-0 text-right">
                <div className="num font-semibold">{v.releasable === undefined ? "-" : fmtUnits(v.releasable, ARCP_DECIMALS, 0)}</div>
                <div className="text-[10px] text-mut">releasable now</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Disclosure() {
  return (
    <div className="glass border-warn/25 p-4">
      <CardTitle icon={<ShieldCheck size={14} className="text-warn" />}>Read this first</CardTitle>
      <ul className="grid list-disc gap-1.5 pl-4 text-xs leading-relaxed text-mut">
        <li>Rewards come only from fees traders actually paid. When trading stops, rewards stop.</li>
        <li>Nothing is minted: ARCP has a fixed supply and no contract can create more, or pay rewards out of thin air.</li>
        <li>Stream figures are today’s rate, not a forecast. No return is promised or implied.</li>
        <li>ARCP is a governance token, not an investment product. Do not stake what you cannot afford to lock for the cooldown.</li>
        <li>Every number on this page is read live from the contracts; verify them on the explorer.</li>
      </ul>
    </div>
  );
}

// ───────────────────────────── proposals ─────────────────────────────

interface ProposalView extends ProposalCreated {
  state?: number;
  against?: bigint;
  forVotes?: bigint;
  abstain?: bigint;
  snapshot?: bigint;
  deadline?: bigint;
  eta?: bigint;
  quorum?: bigint;
  voted?: boolean;
  weight?: bigint;
}

const STATE_CHIP: Record<string, string> = {
  Pending: "chip-mut",
  Active: "chip-ok",
  Canceled: "chip-mut",
  Defeated: "chip-bad",
  Succeeded: "chip-ok",
  Queued: "chip-warn",
  Expired: "chip-mut",
  Executed: "chip-ok",
  Unknown: "chip-mut",
};

async function loadProposals(dao: DaoDeployment, chainId: number, logStep: number | undefined, account?: Address): Promise<ProposalView[]> {
  const items = (await scanProposals(chainId, dao.governor, dao.fromBlock, logStep)).slice().sort((a, b) => (a.block === b.block ? 0 : a.block > b.block ? -1 : 1));
  const gv = { address: dao.governor, abi: governorAbi };
  const per = account ? 8 : 6;
  const calls = items.flatMap((p) => [
    { ...gv, functionName: "state", args: [p.id] },
    { ...gv, functionName: "proposalVotes", args: [p.id] },
    { ...gv, functionName: "proposalSnapshot", args: [p.id] },
    { ...gv, functionName: "proposalDeadline", args: [p.id] },
    { ...gv, functionName: "proposalEta", args: [p.id] },
    // reverts while the snapshot is in the future (ERC5805FutureLookup) → undefined, shown as "-"
    { ...gv, functionName: "quorum", args: [p.voteStart] },
    ...(account
      ? [
          { ...gv, functionName: "hasVoted", args: [p.id, account] },
          { ...gv, functionName: "getVotes", args: [account, p.voteStart] },
        ]
      : []),
  ]);
  const r = await readBatch(chainId, calls);
  return items.map((p, k) => {
    const o = k * per;
    const votes = r[o + 1] as readonly [bigint, bigint, bigint] | undefined;
    return {
      ...p,
      state: r[o] === undefined ? undefined : Number(r[o]),
      against: votes?.[0],
      forVotes: votes?.[1],
      abstain: votes?.[2],
      snapshot: big(r[o + 2]),
      deadline: big(r[o + 3]),
      eta: big(r[o + 4]),
      quorum: big(r[o + 5]),
      voted: account ? (r[o + 6] as boolean | undefined) : undefined,
      weight: account ? big(r[o + 7]) : undefined,
    };
  });
}

function ProposalsCard({ dao }: { dao: DaoDeployment }) {
  const { cfg } = useChain();
  const { address } = useAccount();
  const list = usePoll(() => loadProposals(dao, cfg.chainId, cfg.logStep, address), `${dao.chainKey}:${cfg.chainId}:${address ?? ""}`);
  const [showAll, setShowAll] = useState(false);
  const items = list.data ?? [];
  const shown = showAll ? items : items.slice(0, 10);

  return (
    <div className="glass p-4">
      <CardTitle icon={<Layers size={14} className="text-acc" />} right={<span className="text-[11px] text-mut">{list.data ? `${items.length} total` : ""}</span>}>
        Proposals
      </CardTitle>
      {list.err && !list.data ? (
        <p className="text-sm text-danger">Couldn’t load proposals: {list.err} <button onClick={list.refresh} className="underline">Retry</button></p>
      ) : !list.data ? (
        <div className="grid gap-2">{Array.from({ length: 2 }).map((_, i) => <Skeleton key={i} className="h-24 w-full" />)}</div>
      ) : items.length === 0 ? (
        <p className="text-sm text-mut">No proposals yet. A proposal is created on-chain with the governor’s <code className="num">propose</code> by any wallet holding the proposal threshold in votes.</p>
      ) : (
        <div className="grid gap-2">
          {shown.map((p) => <ProposalRow key={p.id.toString()} dao={dao} p={p} onDone={list.refresh} />)}
          {items.length > 10 && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Show fewer" : `Show all ${items.length}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ProposalRow({ dao, p, onDone }: { dao: DaoDeployment; p: ProposalView; onDone: () => void }) {
  const { cfg } = useChain();
  const { isConnected } = useAccount();
  const tx = useTxRunner(onDone);
  const [open, setOpen] = useState(false);
  const name = proposalStateName(p.state);
  const now = nowSec();
  const q = quorumProgress(p.forVotes ?? 0n, p.abstain ?? 0n, p.quorum ?? 0n);
  const total = (p.forVotes ?? 0n) + (p.against ?? 0n) + (p.abstain ?? 0n);
  const pct = (v?: bigint) => (total > 0n && v !== undefined ? Number((v * 10_000n) / total) / 100 : 0);
  const descHash = useCallback(() => keccak256(stringToHex(p.description)), [p.description]);
  const ops = { targets: p.targets, values: p.values, calldatas: p.calldatas };
  const value = p.values.reduce((a, b) => a + b, 0n);

  const vote = (support: 0 | 1 | 2, label: string) =>
    tx.run(`vote${support}`, `Voted ${label}`, () => sendTx(cfg.chainId, { address: dao.governor, abi: governorAbi, functionName: "castVote", args: [p.id, support] }));

  return (
    <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
      <div className="flex flex-wrap items-start gap-2">
        <span className={STATE_CHIP[name]}>{name}</span>
        <button type="button" onClick={() => setOpen((v) => !v)} className="min-w-0 flex-1 text-left text-sm font-semibold hover:text-acc">
          {proposalTitle(p.description)}
        </button>
      </div>
      <div className="mt-1 text-[11px] text-mut">
        by <AddrLink address={p.proposer} explorer={cfg.explorer} /> · id <span className="num">{p.id.toString().slice(0, 10)}…</span>
        {p.deadline !== undefined && (
          <> · {now < p.deadline ? <>ends in <Countdown to={Number(p.deadline)} live="now" /></> : <>ended {new Date(Number(p.deadline) * 1000).toLocaleString("en-US")}</>}</>
        )}
      </div>

      <div className="mt-2 grid grid-cols-3 gap-1.5 text-[11px]">
        {([
          ["For", p.forVotes, "bg-up"],
          ["Against", p.against, "bg-danger"],
          ["Abstain", p.abstain, "bg-white/30"],
        ] as const).map(([label, v, color]) => (
          <div key={label}>
            <div className="flex justify-between"><span className="text-mut">{label}</span><span className="num">{v === undefined ? "-" : fmtUnits(v, ARCP_DECIMALS, 0)}</span></div>
            <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-white/[0.06]"><div className={clsx("h-full", color)} style={{ width: `${pct(v)}%` }} /></div>
          </div>
        ))}
      </div>
      <div className="mt-1.5 text-[11px] text-mut">
        Quorum {p.quorum === undefined ? "fixed at snapshot" : <>{fmtUnits(p.quorum, ARCP_DECIMALS, 0)} ARCP · <span className={q.met ? "text-up" : undefined}>{(q.bps / 100).toFixed(1)}%{q.met ? " met" : ""}</span></>}
      </div>

      {open && (
        <div className="mt-2 grid gap-1 rounded-lg bg-black/20 p-2 text-[11px]">
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-sans text-fg/90">{p.description}</pre>
          <div className="label mt-1">Actions</div>
          {p.targets.map((t, i) => (
            <div key={i} className="num truncate text-mut">
              {i + 1}. <AddrLink address={t} explorer={cfg.explorer} /> {p.values[i] ? `value ${p.values[i]}` : ""} {p.calldatas[i]?.slice(0, 10)}
            </div>
          ))}
        </div>
      )}

      {isConnected && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {name === "Active" && (p.voted ? (
            <span className="chip-mut">You voted</span>
          ) : p.weight !== undefined && p.weight === 0n ? (
            <span className="text-[11px] text-mut">No staked votes at this proposal’s snapshot.</span>
          ) : (
            <>
              <button type="button" className="btn-primary btn-sm" disabled={tx.busy !== ""} onClick={() => vote(1, "for")}>{tx.busy === "vote1" ? "…" : "For"}</button>
              <button type="button" className="btn-ghost btn-sm" disabled={tx.busy !== ""} onClick={() => vote(0, "against")}>{tx.busy === "vote0" ? "…" : "Against"}</button>
              <button type="button" className="btn-ghost btn-sm" disabled={tx.busy !== ""} onClick={() => vote(2, "abstain")}>{tx.busy === "vote2" ? "…" : "Abstain"}</button>
              {p.weight !== undefined && <span className="text-[11px] text-mut">weight {fmtUnits(p.weight, ARCP_DECIMALS, 2)}</span>}
            </>
          ))}
          {name === "Succeeded" && (
            <button type="button" className="btn-ghost btn-sm" disabled={tx.busy !== ""}
              onClick={() => tx.run("queue", "Queued in the timelock", () => sendTx(cfg.chainId, { address: dao.governor, abi: governorAbi, functionName: "queue", args: [ops.targets, ops.values, ops.calldatas, descHash()] }))}>
              {tx.busy === "queue" ? "Queueing…" : "Queue (permissionless)"}
            </button>
          )}
          {name === "Queued" && (
            p.eta !== undefined && p.eta > now ? (
              <span className="text-[11px] text-mut">Executable in <Countdown to={Number(p.eta)} live="now" /></span>
            ) : (
              <button type="button" className="btn-ghost btn-sm" disabled={tx.busy !== ""}
                onClick={() => tx.run("exec", "Executed", () => sendTx(cfg.chainId, { address: dao.governor, abi: governorAbi, functionName: "execute", args: [ops.targets, ops.values, ops.calldatas, descHash()], value }))}>
                {tx.busy === "exec" ? "Executing…" : "Execute (permissionless)"}
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}
