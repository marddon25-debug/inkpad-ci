"use client";
// /rewards: everything one wallet can claim from the platform DAO, in one place -
// creator + referral fees (FeeRouter), epoch rewards (EpochDistributor), staking rewards
// (DaoStaking) - plus the on-chain referral binding.
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { type Address } from "viem";
import { useChain } from "@/components/ChainProvider";
import { ConnectWallet } from "@/components/ConnectWallet";
import { Countdown } from "@/components/Countdown";
import { InfoTip, Skeleton } from "@/components/ui";
import { Check, Coins, Copy, Layers, Users } from "@/components/icons";
import { getRef, referralLink } from "@/lib/client/referral";
import { erc20Abi, epochDistributorAbi, feeRouterAbi, referralsAbi, stakingAbi } from "@/lib/dao/abis";
import type { DaoDeployment } from "@/lib/dao/config";
import { verifyProof } from "@/lib/dao/epoch";
import { fetchEpochFile, mapLimit, readBatch, sendTx } from "@/lib/dao/read";
import {
  ARCP_DECIMALS,
  EPOCH_STATUS_LABEL,
  USDC_DECIMALS,
  aggregateClaims,
  bindOffer,
  claimInFile,
  epochStatus,
  fmtUnits,
  type EpochRow,
  type EpochStatus,
} from "@/lib/dao/ui";
import { AddrLink, CardTitle, Tile, usePoll, useTxRunner } from "./shared";

const big = (v: unknown): bigint | undefined => (typeof v === "bigint" ? v : undefined);
const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

export function RewardsView({ dao }: { dao: DaoDeployment }) {
  const { address, isConnected } = useAccount();
  if (!isConnected || !address) {
    return (
      <div className="grid gap-4">
        <div className="glass flex flex-col items-center gap-3 p-10 text-center">
          <p className="text-sm text-mut">Connect a wallet to see what it can claim.</p>
          <ConnectWallet />
        </div>
      </div>
    );
  }
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="grid content-start gap-4">
        <FeesCard dao={dao} account={address} />
        <ReferralCard dao={dao} account={address} />
      </div>
      <div className="grid content-start gap-4">
        <EpochsCard dao={dao} account={address} />
      </div>
    </div>
  );
}

// ───────────────────────────── creator / referral fees + staking rewards ─────────────────────────────

function FeesCard({ dao, account }: { dao: DaoDeployment; account: Address }) {
  const { cfg } = useChain();
  const data = usePoll(async () => {
    const r = await readBatch(cfg.chainId, [
      { address: dao.feeRouter, abi: feeRouterAbi, functionName: "claimable", args: [dao.base, account] },
      { address: dao.staking, abi: stakingAbi, functionName: "earned", args: [account] },
    ]);
    return { fees: big(r[0]), staking: big(r[1]) };
  }, `${dao.chainKey}:${cfg.chainId}:${account}`);
  const tx = useTxRunner(data.refresh);
  const d = data.data;

  return (
    <div className="glass p-4">
      <CardTitle icon={<Coins size={14} className="text-acc" />} right={<InfoTip text="Creator fees (your launches' share of every trade) and referral fees (your share of fees paid by traders you referred) accrue in one USDC balance on FeeRouter. Staking rewards stream from DaoStaking." />}>
        Fees & staking
      </CardTitle>
      {!d ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-acc/25 bg-acc/5 px-3 py-2">
            <div className="min-w-0">
              <div className="label">Creator + referral fees</div>
              <div className="num truncate text-sm font-bold text-acc">{d.fees === undefined ? "-" : `${fmtUnits(d.fees, USDC_DECIMALS)} USDC`}</div>
            </div>
            <button
              type="button"
              className="btn-primary btn-sm shrink-0"
              disabled={tx.busy !== "" || !d.fees}
              onClick={() => tx.run("fees", "Fees claimed", () => sendTx(cfg.chainId, { address: dao.feeRouter, abi: feeRouterAbi, functionName: "claim", args: [dao.base] }))}
            >
              {tx.busy === "fees" ? "…" : "Claim"}
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2">
            <div className="min-w-0">
              <div className="label">Staking rewards</div>
              <div className="num truncate text-sm font-bold">{d.staking === undefined ? "-" : `${fmtUnits(d.staking, USDC_DECIMALS)} USDC`}</div>
            </div>
            <button
              type="button"
              className="btn-ghost btn-sm shrink-0"
              disabled={tx.busy !== "" || !d.staking}
              onClick={() => tx.run("stake", "Staking rewards claimed", () => sendTx(cfg.chainId, { address: dao.staking, abi: stakingAbi, functionName: "getReward" }))}
            >
              {tx.busy === "stake" ? "…" : "Claim"}
            </button>
          </div>
          {data.err && <p className="text-[11px] text-danger">Last refresh failed: {data.err}</p>}
        </div>
      )}
    </div>
  );
}

// ───────────────────────────── epochs ─────────────────────────────

interface EpochView extends EpochRow {
  /** the published file disagrees with the on-chain root, or the proof does not verify */
  bad?: string;
}

const STATUS_CHIP: Record<EpochStatus, string> = {
  challenge: "chip-warn",
  claimable: "chip-ok",
  claimed: "chip-mut",
  expired: "chip-mut",
  vetoed: "chip-bad",
};

async function loadEpochs(dao: DaoDeployment, chainId: number, account: Address) {
  const [countRaw] = await readBatch(chainId, [{ address: dao.epochDistributor, abi: epochDistributorAbi, functionName: "epochCount" }]);
  const count = big(countRaw);
  if (count === undefined) throw new Error("Could not read epochCount.");
  const ids = Array.from({ length: Number(count) }, (_, i) => i);
  const r = await readBatch(
    chainId,
    ids.flatMap((id) => [
      { address: dao.epochDistributor, abi: epochDistributorAbi, functionName: "epochs", args: [BigInt(id)] },
      { address: dao.epochDistributor, abi: epochDistributorAbi, functionName: "claimed", args: [BigInt(id), account] },
    ]),
  );
  const files = await mapLimit(ids, 6, (id) => fetchEpochFile(chainId, id));
  const now = nowSec();
  const rows: EpochView[] = [];
  const missing: number[] = [];
  const assets = new Set<string>();
  ids.forEach((id, k) => {
    const e = r[2 * k] as readonly [Address, `0x${string}`, bigint, bigint, bigint, bigint, bigint, boolean, boolean, `0x${string}`] | undefined;
    const claimed = r[2 * k + 1] as boolean | undefined;
    if (!e) return;
    const f = files[k];
    if (!f) {
      if (!e[7]) missing.push(id);
      return;
    }
    const c = claimInFile(f, account);
    if (!c) return; // not in this epoch
    const status = epochStatus({ claimableAt: e[2], expiresAt: e[3], vetoed: e[7], swept: e[8] }, claimed === true, now);
    let bad: string | undefined;
    if (f.root.toLowerCase() !== e[1].toLowerCase()) bad = "published file does not match the on-chain root";
    else if (!verifyProof(e[1], account, c.amount, c.proof)) bad = "proof does not verify against the root";
    assets.add(e[0].toLowerCase());
    rows.push({ id, asset: e[0], status, amount: c.amount, proof: c.proof, claimableAt: e[2], expiresAt: e[3], bad });
  });
  // Decimals/symbol for each asset: USDC and ARCP are known; anything else is read.
  const known: Record<string, { symbol: string; decimals: number }> = {
    [dao.base.toLowerCase()]: { symbol: "USDC", decimals: USDC_DECIMALS },
    [dao.padToken.toLowerCase()]: { symbol: "ARCP", decimals: ARCP_DECIMALS },
  };
  const unknown = [...assets].filter((a) => !known[a]);
  if (unknown.length) {
    const m = await readBatch(chainId, unknown.flatMap((a) => [
      { address: a as Address, abi: erc20Abi, functionName: "symbol" },
      { address: a as Address, abi: erc20Abi, functionName: "decimals" },
    ]));
    unknown.forEach((a, k) => {
      const dec = m[2 * k + 1];
      if (typeof dec === "number") known[a] = { symbol: typeof m[2 * k] === "string" ? (m[2 * k] as string) : "tokens", decimals: dec };
    });
  }
  return { count: Number(count), rows: rows.sort((a, b) => b.id - a.id), missing, assets: known };
}

function EpochsCard({ dao, account }: { dao: DaoDeployment; account: Address }) {
  const { cfg } = useChain();
  const data = usePoll(() => loadEpochs(dao, cfg.chainId, account), `${dao.chainKey}:${cfg.chainId}:${account}`, 30000);
  const tx = useTxRunner(data.refresh);
  const d = data.data;
  // A row whose file or proof is bad is never put into claimMany: one bad proof reverts the
  // whole batch, and the contract would refuse it anyway.
  const bundle = useMemo(() => aggregateClaims((d?.rows ?? []).filter((r) => !r.bad)), [d]);
  const fmt = (asset: string, v: bigint) => {
    const m = d?.assets[asset.toLowerCase()];
    return m ? `${fmtUnits(v, m.decimals)} ${m.symbol}` : `${v.toString()} units`;
  };
  const claimOne = (r: EpochView) =>
    tx.run(`e${r.id}`, `Epoch ${r.id} claimed`, () =>
      sendTx(cfg.chainId, { address: dao.epochDistributor, abi: epochDistributorAbi, functionName: "claim", args: [BigInt(r.id), account, r.amount, r.proof] }),
    );
  const claimAll = () =>
    tx.run("all", "Epoch rewards claimed", () =>
      sendTx(cfg.chainId, { address: dao.epochDistributor, abi: epochDistributorAbi, functionName: "claimMany", args: [bundle.ids, account, bundle.amounts, bundle.proofs] }),
    );

  return (
    <div className="glass p-4">
      <CardTitle
        icon={<Layers size={14} className="text-acc" />}
        right={<InfoTip text="Holder rewards (time-weighted per launch) and the airdrop pool (pro-rata to fees paid) are settled per epoch by a Merkle root. Each root waits out a challenge window in which it can be vetoed, then stays claimable until it expires; unclaimed money is recycled to the fee pools." />}
      >
        Epoch rewards
      </CardTitle>
      {data.err && !d ? (
        <p className="text-sm text-danger">Couldn’t load epochs: {data.err} <button onClick={data.refresh} className="underline">Retry</button></p>
      ) : !d ? (
        <Skeleton className="h-32 w-full" />
      ) : (
        <>
          {Object.keys(bundle.totals).length > 0 && (
            <div className="mb-3 grid grid-cols-2 gap-2">
              {Object.entries(bundle.totals).map(([asset, t]) => (
                <Tile key={asset} label={`Claimable ${d.assets[asset]?.symbol ?? ""}`} value={fmt(asset, t.claimable ?? 0n)} sub={t.challenge ? `${fmt(asset, t.challenge)} pending challenge` : undefined} />
              ))}
            </div>
          )}
          {d.rows.length === 0 ? (
            <p className="text-sm text-mut">
              {d.count === 0 ? "No epochs have been posted yet." : `This wallet has no rewards in any of the ${d.count} posted epoch${d.count === 1 ? "" : "s"}.`}
            </p>
          ) : (
            <div className="grid gap-1.5">
              {d.rows.map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold">Epoch {r.id}</span>
                      <span className={STATUS_CHIP[r.status]}>{EPOCH_STATUS_LABEL[r.status]}</span>
                    </div>
                    <div className="num mt-0.5 truncate text-sm font-bold">{fmt(r.asset, r.amount)}</div>
                    <div className="text-[11px] text-mut">
                      {r.bad ? (
                        <span className="text-danger">Not claimable here: {r.bad}.</span>
                      ) : r.status === "challenge" ? (
                        <>claimable in <Countdown to={Number(r.claimableAt)} live="now" /></>
                      ) : r.status === "claimable" ? (
                        <>expires {new Date(Number(r.expiresAt) * 1000).toLocaleDateString()}</>
                      ) : null}
                    </div>
                  </div>
                  {r.status === "claimable" && !r.bad && (
                    <button type="button" className="btn-ghost btn-sm shrink-0" disabled={tx.busy !== ""} onClick={() => claimOne(r)}>
                      {tx.busy === `e${r.id}` ? "…" : "Claim"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {bundle.ids.length > 1 && (
            <button type="button" className="btn-primary btn-sm mt-3 w-full" disabled={tx.busy !== ""} onClick={claimAll}>
              {tx.busy === "all" ? "Claiming…" : `Claim all ${bundle.ids.length} epochs in one transaction`}
            </button>
          )}
          {d.missing.length > 0 && (
            <p className="mt-2 text-[11px] text-mut">Claim file not published yet for epoch{d.missing.length === 1 ? "" : "s"} {d.missing.join(", ")}.</p>
          )}
          {data.err && <p className="mt-1 text-[11px] text-danger">Last refresh failed: {data.err}</p>}
        </>
      )}
    </div>
  );
}

// ───────────────────────────── referrals ─────────────────────────────

function ReferralCard({ dao, account }: { dao: DaoDeployment; account: Address }) {
  const { cfg } = useChain();
  const [stored] = useState(() => (typeof window === "undefined" ? "" : getRef()));
  const data = usePoll(async () => {
    const storedOk = /^0x[0-9a-fA-F]{40}$/.test(stored);
    const r = await readBatch(cfg.chainId, [
      { address: dao.referrals, abi: referralsAbi, functionName: "referrerOf", args: [account] },
      { address: dao.referrals, abi: referralsAbi, functionName: "referredCount", args: [account] },
      ...(storedOk ? [{ address: dao.referrals, abi: referralsAbi, functionName: "referrerOf", args: [stored as Address] }] : []),
    ]);
    return { referrer: r[0] as string | undefined, count: big(r[1]), storedRef: storedOk ? (r[2] as string | undefined) : undefined };
  }, `${dao.chainKey}:${cfg.chainId}:${account}:${stored}`, 30000);
  const tx = useTxRunner(data.refresh);
  const [copied, setCopied] = useState(false);
  const d = data.data;
  const link = referralLink(account);
  const offer = d ? bindOffer({ account, onchainReferrer: d.referrer, stored, storedRefReferrer: d.storedRef }) : null;
  const bound = d?.referrer && d.referrer !== ZERO_ADDR ? d.referrer : "";

  const copy = () => {
    navigator.clipboard?.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="glass p-4">
      <CardTitle icon={<Users size={14} className="text-acc" />} right={<InfoTip text="On-chain referrals: the first binding is permanent and only the trader can create it. The referrer earns their share of every platform fee the trader pays, claimable above. No referrer → that share goes to the airdrop pool." />}>
        On-chain referral
      </CardTitle>
      <div className="label mb-1.5">Your referral link</div>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-xl border border-white/[0.08] bg-black/20 px-3 py-2 font-mono text-xs text-fg">{link}</code>
        <button onClick={copy} className="btn-primary px-3 py-2 text-xs">
          {copied ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
        </button>
      </div>
      {!d ? (
        <Skeleton className="mt-3 h-16 w-full" />
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Tile label="Bound to you" value={d.count === undefined ? "-" : d.count.toString()} sub="traders you referred" />
            <Tile label="Your referrer" value={bound ? <AddrLink address={bound} explorer={cfg.explorer} /> : "none"} sub={bound ? "permanent" : "not bound on-chain"} />
          </div>
          {offer?.ok ? (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-acc/25 bg-acc/5 px-3 py-2">
              <div className="min-w-0 text-xs">
                You arrived through <AddrLink address={offer.referrer} explorer={cfg.explorer} />. Bind them as your referrer on-chain? This is permanent.
              </div>
              <button
                type="button"
                className="btn-primary btn-sm shrink-0"
                disabled={tx.busy !== ""}
                onClick={() => tx.run("bind", "Referrer bound", () => sendTx(cfg.chainId, { address: dao.referrals, abi: referralsAbi, functionName: "bind", args: [offer.referrer as Address] }))}
              >
                {tx.busy === "bind" ? "…" : "Bind referrer"}
              </button>
            </div>
          ) : (
            offer && !bound && (
              <p className={clsx("mt-2 text-[11px]", offer.reason === "cycle" || offer.reason === "self" ? "text-warn" : "text-mut")}>
                {offer.reason === "no-stored-ref" && "No referral link was used on this browser, so there is nothing to bind."}
                {offer.reason === "self" && "The stored referral link is your own address - you cannot refer yourself."}
                {offer.reason === "cycle" && "The stored referrer was referred by you; the registry refuses two-way bindings."}
              </p>
            )
          )}
        </>
      )}
      <p className="mt-2 text-[11px] text-mut">
        The off-chain programme on <Link href="/referrals" className="underline">Referrals</Link> is separate and keeps working as before.
      </p>
    </div>
  );
}

