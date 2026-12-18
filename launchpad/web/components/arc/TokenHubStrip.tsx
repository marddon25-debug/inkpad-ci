"use client";
// The token page's three "do more with this token" tiles, side by side under the chart (Arc launches):
// holder dividends (live: paid in, unclaimed, your claimable + Claim, the claim window), the bundle
// dashboard, and refer & earn. One row, one height, one look - instead of three differently shaped cards
// scattered down the sidebar.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAccount } from "wagmi";
import { writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { formatUnits, getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { loadDividends, readDividendPositions, VAULT_ABI, type DivToken, type KeeperInfo } from "@/lib/client/dividends";
import { BUNDLE_MAX_WALLETS } from "@/lib/arcWalletBundle";
import { referralLink } from "@/lib/client/referral";
import { useToast } from "@/components/Toast";
import { Coins, Layers, Users, Copy, Check } from "@/components/icons";
import { visibleInterval } from "@/lib/client/visibleInterval";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
// quote side: USDC, or the Uni stock a pair trades against (its decimals, at its USD price)
const val = (t: DivToken, u: bigint, k: bigint) => Number(formatUnits(u, t.stats?.quoteDecimals ?? 6)) * (t.stats?.quoteUsd ?? 1) + Number(formatUnits(k, 18)) * t.priceUsd;
const tile = "glass flex min-h-[132px] flex-col gap-2 p-3.5";
const head = "flex items-center gap-2 text-[13px] font-semibold text-fg";
const icon = "grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-acc/10 text-acc";

export function TokenHubStrip({ token, symbol, onDone }: { token: string; symbol: string; onDone?: () => void }) {
  const [div, setDiv] = useState<DivToken | null | undefined>(undefined); // undefined = loading, null = no dividends
  const [keeper, setKeeper] = useState<KeeperInfo | null>(null);
  useEffect(() => {
    let dead = false;
    const read = () => loadDividends(token).then((d) => { if (!dead) { setDiv(d.tokens[0] ?? null); setKeeper(d.keeper); } }).catch(() => { if (!dead) setDiv((x) => x ?? null); });
    void read();
    const id = visibleInterval(read, 30_000);
    return () => { dead = true; clearInterval(id); };
  }, [token]);

  // No dividend vault, or one that sends holders 0% (clean-launcher and Uni-stock pair launches): say so in one line.
  if (div === null || (div && div.holdersBps === 0)) return (
    <div className="glass flex items-center gap-2 px-3.5 py-2.5 text-[12px] text-mut">
      <span className={icon}><Coins size={14} /></span>
      <span>No holder dividends on ${symbol}. Holders earn from the price only.</span>
    </div>
  );
  return <DividendsTile token={token} t={div} keeper={keeper} onDone={onDone} />;
}

function DividendsTile({ token, t, keeper, onDone }: { token: string; t: DivToken | undefined; keeper: KeeperInfo | null; onDone?: () => void }) {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [mine, setMine] = useState<{ u: bigint; k: bigint; exp: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const readMine = useCallback(async () => {
    if (!t || !address) { setMine(null); return; }
    const row = t.holders?.find((h) => h.holder.toLowerCase() === address.toLowerCase());
    if (row) { setMine({ u: row.claimUsdc, k: row.claimToken, exp: row.expiresAt }); return; }
    try { const [p] = await readDividendPositions([t], [getAddress(address)]); setMine({ u: p.claimUsdc, k: p.claimToken, exp: p.expiresAt }); } catch { setMine(null); }
  }, [t, address]);
  useEffect(() => { void readMine(); }, [readMine]);

  const claim = async () => {
    if (!t || !address) return;
    setBusy(true);
    try {
      await ensureChain(CHAIN_ID);
      const hash = await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: t.vault, abi: VAULT_ABI, functionName: "claim" });
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
      if (rc.status !== "success") throw new Error("Claim reverted.");
      toast({ kind: "ok", text: `Claimed $${t.symbol} dividends` });
      setMine((m) => (m ? { ...m, u: 0n, k: 0n } : m));
      onDone?.();
    } catch (e: any) { toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 140) ?? "Claim failed." }); }
    finally { setBusy(false); }
  };

  const st = t?.stats;
  const has = !!mine && (mine.u > 0n || mine.k > 0n);
  const autoOn = !!keeper?.enabled && (keeper.gasUsdc ?? 0) > 0.02;
  // Next payout: the keeper checks every `everyMin` and pays once `poolMinUsd` is waiting in the vault.
  const waitingUsd = t && st ? val(t, st.waitingUsdc, st.waitingToken) : null;
  const nextCheck = keeper?.lastRunAt ? keeper.lastRunAt + keeper.everyMin * 60_000 : null;
  const at = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const next = !autoOn ? "When claimed" : waitingUsd !== null && waitingUsd >= (keeper!.poolMinUsd ?? 100)
    ? (nextCheck ? `Around ${at(Math.max(nextCheck, Date.now()))}` : "Within the hour")
    : waitingUsd !== null ? `${usd(waitingUsd)} of $${keeper!.poolMinUsd ?? 100}` : `At $${keeper!.poolMinUsd ?? 100}`;
  return (
    <div className={tile}>
      <div className={head}>
        <span className={icon}><Coins size={14} /></span>
        <span className="flex-1">Holder dividends</span>
        {t && <span className="rounded-full bg-up/10 px-2 py-0.5 text-[10px] font-semibold text-up">{t.holdersBps / 100}% of tax</span>}
      </div>
      {!t ? (
        <div className="space-y-1.5"><div className="skeleton h-4 w-3/4 rounded" /><div className="skeleton h-4 w-1/2 rounded" /></div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-3 text-[11px]">
            <span className="text-mut">Paid to holders</span><span className="text-right font-mono text-fg">{st?.toHoldersUsdc != null ? usd(val(t, st.toHoldersUsdc, st.toHoldersToken ?? 0n)) : "-"}</span>
            <span className="text-mut">Unclaimed</span><span className="text-right font-mono text-up">{st ? usd(val(t, st.unclaimedUsdc, st.unclaimedToken)) : "-"}</span>
            <span className="text-mut">Next payout</span><span className="text-right font-mono text-fg">{next}</span>
            <span className="text-mut">Yours</span><span className="text-right font-mono font-semibold text-fg">{isConnected ? (mine ? usd(val(t, mine.u, mine.k)) : "…") : "Connect to see"}</span>
          </div>
          <div className="mt-auto flex items-center gap-2">
            {has && <button onClick={() => void claim()} disabled={busy} className="btn-primary px-3 py-1 text-[12px] disabled:opacity-40">{busy ? "Claiming…" : "Claim"}</button>}
            <Link href={`/dividends?token=${token}`} className="text-[12px] font-semibold text-acc hover:underline">Details →</Link>
          </div>
          <p className="text-[10px] leading-snug text-mut">
            {autoOn ? `Paid to you automatically, ${keeper!.everyMin >= 60 ? "hourly" : `every ${keeper!.everyMin} min`} once $${keeper!.poolMinUsd ?? 100} is waiting. Or claim any time.` : "Claim any time."}
            {(t.claimWindowDays ?? 0) > 0 && ` Unclaimed after ${t.claimWindowDays} days goes to the platform.`}
          </p>
        </>
      )}
    </div>
  );
}



/** Top of the token page: refer & earn, one slim full-width bar. */
export function ReferBanner() {
  const { address, isConnected } = useAccount();
  const [copied, setCopied] = useState(false);
  const link = address ? referralLink(address) : "";
  const copy = () => { if (link) navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return (
    // phones: hidden, the site-wide "Earn 20% by referring" strip sits right above it (the offer twice before the token)
    <div className="mb-3 hidden items-center gap-3 rounded-2xl border border-acc/25 sm:flex bg-gradient-to-r from-acc/[0.14] via-acc/[0.05] to-transparent px-4 py-2.5">
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-acc/15 text-acc"><Users size={15} /></span>
      <p className="min-w-0 flex-1 text-[13px] leading-snug text-fg">
        <b>Earn 20%</b> of the fees paid by everyone you refer.
        <Link href="/referrals" className="ml-2 text-[12px] text-mut hover:text-acc">Your earnings →</Link>
      </p>
      {isConnected
        ? <button onClick={copy} className="btn-primary shrink-0 px-3 py-1.5 text-[12px]">{copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy my link</>}</button>
        : <Link href="/referrals" className="btn-primary shrink-0 px-3 py-1.5 text-[12px]">Get my link</Link>}
    </div>
  );
}

/** Under the trade panel: the bundle, impossible to miss. */
export function BundleSpotlight({ token, symbol, chain = "arc-mainnet" }: { token: string; symbol: string; chain?: string }) {
  const nav = useRouter();
  return (
    <div id="bundle" className="relative mt-3 scroll-mt-24 overflow-hidden rounded-2xl border border-acc/40 bg-gradient-to-br from-acc/[0.22] via-acc/[0.08] to-transparent p-4 shadow-[0_10px_40px_-18px_rgb(255_79_176/0.7)]">
      <span className="absolute right-3 top-3 rounded-full bg-acc px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-black">Bundle</span>
      <div className="flex items-center gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-acc/20 text-acc"><Layers size={18} /></span>
        <div className="min-w-0 pr-14 leading-tight">
          <div className="font-display text-[15px] font-bold text-fg">Buy from up to {BUNDLE_MAX_WALLETS} wallets</div>
          <div className="text-[11px] text-mut">One transaction funds them all · each wallet buys ${symbol} itself</div>
        </div>
      </div>
      <button onClick={() => nav.push(chain === "arc-mainnet" ? `/bundle?token=${getAddress(token)}` : `/bundle?chain=${chain}&token=${getAddress(token)}`)} className="btn-primary mt-3 w-full py-2 text-[13px]">Open bundle dashboard →</button>
    </div>
  );
}
