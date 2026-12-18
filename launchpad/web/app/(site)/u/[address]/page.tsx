"use client";
import { useCallback, useMemo } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useAccount } from "wagmi";
import { Avatar, ProgressBar, Skeleton } from "@/components/ui";
import { ProfileCard, ProfileStats, firstSeenLabel } from "@/components/ProfileCard";
import { PnlPanel, TradedList } from "@/components/PnlPanel";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { Appear } from "@/lib/client/appear";
import { timeAgo } from "@/lib/format";
import { readUsd } from "@/lib/usd";
import type { ProfileIdentity, ProfileToken, PublicActivity } from "@/lib/client/profile";
import { ChainLogo } from "@/components/ChainLogo";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import type { AccountCard } from "@/lib/client/account";
import { AccountEditor, FollowButton } from "@/components/account/UserBits";
import { CalloutList } from "@/components/account/Callouts";
import { MyOrders } from "@/components/account/MyOrders";
import { MyLaunchesFees } from "@/components/fees/MyLaunchesFees";

const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/**
 * Public wallet profile: /u/<address>, or /u/<username> once the wallet claimed one.
 *
 * Two requests at two cadences, because they cost very different amounts: identity is the
 * feed cache, activity decodes trade logs per token. PnL only ever appears inside the
 * activity payload, and only when that wallet signed an opt-in.
 */
export default function ProfilePage() {
  const { address: handle } = useParams<{ address: string }>();
  const { chain, cfg } = useChain();
  const { address: me } = useAccount();

  // A username resolves to its wallet; an address is used as is.
  const byName = ACCOUNTS_ENABLED && !!handle && !isAddr(handle);
  const nq = usePoll<{ account: AccountCard }>(byName ? withBase(`/api/account?name=${encodeURIComponent(handle)}`) : null, { every: 120000 });
  const address = byName ? (nq.data?.account.address ?? "") : (handle ?? "");
  const valid = isAddr(address);
  const aq = usePoll<{ account: AccountCard }>(ACCOUNTS_ENABLED && valid ? withBase(`/api/account?address=${address}${me ? `&viewer=${me}` : ""}`) : null, { every: 30000 });
  const account = aq.data?.account ?? null;
  const refreshAccount = aq.refresh;
  const idq = usePoll<{ identity: ProfileIdentity }>(valid ? withBase(`/api/profile?address=${address}&chain=${chain}`) : null, { every: 20000 });
  const acq = usePoll<{ activity: PublicActivity }>(valid ? withBase(`/api/profile?address=${address}&chain=${chain}&part=activity`) : null, { every: 45000 });
  const refreshIdentity = idq.refresh;
  const refreshActivity = acq.refresh;

  const id = idq.data?.identity ?? null;
  const act = acq.data?.activity ?? null;
  const isOwner = !!me && !!id && me.toLowerCase() === id.address.toLowerCase();

  const refresh = useCallback(() => {
    void refreshIdentity();
    void refreshActivity();
  }, [refreshIdentity, refreshActivity]);

  const stats = useMemo(() => {
    const firstSeen = Math.min(...[id?.firstLaunch ?? 0, act?.firstTrade ?? 0].filter((n) => n > 0), Infinity);
    const seen = firstSeenLabel(Number.isFinite(firstSeen) ? firstSeen : 0);
    return [
      { label: "First seen", value: seen.value, sub: seen.sub },
      { label: "Launches", value: String(id?.launchesAll ?? 0), sub: id && id.launchesAll !== id.launches ? `${id.launches} here` : "" },
      { label: "Trades", value: act ? String(act.trades) : "-", sub: cfg.label },
      { label: "Last active", value: act?.lastTrade ? timeAgo(act.lastTrade) : "-", sub: "" },
    ];
  }, [id, act, cfg.label]);

  if (byName && !valid) {
    return nq.error ? (
      <div className="glass border-danger/40 p-6 text-sm text-danger">
        No profile called @{handle}.{" "}
        <Link href="/" className="underline">Back to Discover</Link>
      </div>
    ) : (
      <Skeleton className="h-36 w-full" />
    );
  }

  if (!valid) {
    return (
      <div className="glass border-danger/40 p-6 text-sm text-danger">
        Not a wallet address.{" "}
        <Link href="/" className="underline">
          Back to Discover
        </Link>
      </div>
    );
  }

  if (!id) {
    return idq.error ? (
      <div className="glass border-danger/40 p-6 text-sm text-danger">Profile unavailable: {idq.error}</div>
    ) : (
      <div className="space-y-4">
        <Skeleton className="h-36 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Appear id={`profile:${id.address}`}>
        <ProfileCard
          id={id}
          isOwner={isOwner}
          onSaved={refresh}
          account={account}
          actions={account && <FollowButton target={id.address} following={!!account.viewerFollows} onChange={() => void refreshAccount()} />}
        >
          {account && <AccountEditor account={account} onSaved={() => void refreshAccount()} />}
        </ProfileCard>
      </Appear>

      <ProfileStats items={stats} />

      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          <section className="glass p-4">
            <div className="flex items-center justify-between">
              <span className="label">Created</span>
              <span className="num inline-flex items-center gap-1 text-xs text-mut">
                {id.created.length} on <ChainLogo bare chainKey={cfg.key} color={cfg.color} label={cfg.label} size={12} /> {cfg.label}
              </span>
            </div>
            <div className="mt-3">
              {id.created.length === 0 ? <p className="hint">No launches on this chain.</p> : <CreatedList tokens={id.created} />}
            </div>
          </section>

          {ACCOUNTS_ENABLED && (
            <section className="glass p-4">
              <div className="flex items-center justify-between">
                <span className="label">Callouts</span>
                <Link href="/callouts" className="tap text-xs text-mut hover:text-fg">All callouts</Link>
              </div>
              <div className="mt-3">
                <CalloutList url={`/api/callouts?caller=${id.address}`} empty="No calls yet." />
              </div>
            </section>
          )}

          <section className="glass p-4">
            <div className="flex items-center justify-between">
              <span className="label">Traded</span>
              <span className="num text-xs text-mut">{act ? `${act.tokens} tokens` : ""}</span>
            </div>
            <div className="mt-3">
              <TradedList act={act} loading={acq.loading} />
            </div>
          </section>
        </div>

        <div className="space-y-4">
          <PnlPanel id={id} act={act} loading={acq.loading} isOwner={isOwner} onSaved={refresh} />
          {act?.pnl && <Holdings act={act} />}
          {isOwner && LIVE_ORDERS_ENABLED && <MyOrders maker={id.address} />}
          {isOwner && <MyLaunchesFees chain={cfg.key} chainId={cfg.chainId} explorer={cfg.explorer} kind={cfg.kind} />}
        </div>
      </div>
    </div>
  );
}

function CreatedList({ tokens }: { tokens: ProfileToken[] }) {
  return (
    <ul className="grid gap-1.5 sm:grid-cols-2">
      {tokens.map((t) => (
        <CreatedRow key={t.address} t={t} />
      ))}
    </ul>
  );
}

function CreatedRow({ t }: { t: ProfileToken }) {
  // `mcapUsd` is `<quote units> * <the quote asset's USD price>`, so it can lose either half;
  // with the reference refused it is a multiple of ./server/prices' fixed constant and nothing
  // in the number says so. One doctrine for every dollar figure in the app - see lib/usd.ts.
  const mcap = readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: t.quoteSymbol });
  return (
    <li>
      <Link
        href={`/token/${t.address}`}
        className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 transition hover:border-white/20 hover:bg-white/[0.05]"
      >
        <Avatar address={t.address} symbol={t.symbol} size={32} logo={t.logo} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{t.symbol}</span>
          <span className="hint block truncate">{t.name}</span>
          {t.mode === "CURVE" && !t.graduated && <ProgressBar bps={t.progressBps} className="mt-1.5" />}
        </span>
        <span className="shrink-0 text-right">
          <span className="num block text-xs font-semibold" title={mcap.title || undefined}>
            {mcap.text}
          </span>
          <span className="hint block">{t.createdAt ? timeAgo(t.createdAt) : t.graduated ? "graduated" : ""}</span>
        </span>
      </Link>
    </li>
  );
}

/** What the wallet still holds from the trades seen here, valued at the current price. Only ever
 *  rendered from the opt-in PnL block (`act.pnl` is null when the owner keeps PnL private). */
function Holdings({ act }: { act: PublicActivity }) {
  const held = act.traded.filter((t) => t.pnl && t.pnl.openQty > 0 && t.pnl.valueUsd > 0.01).sort((a, b) => (b.pnl!.valueUsd - a.pnl!.valueUsd));
  const fmt = (n: number) => (n < 0 ? "-" : "") + "$" + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 });
  return (
    <section className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label">Holdings</span>
        <span className="num text-xs text-mut">{fmt(act.pnl!.holdingsUsd)} · <span className={act.pnl!.unrealizedUsd >= 0 ? "text-up" : "text-down"}>{fmt(act.pnl!.unrealizedUsd)} unrealised</span></span>
      </div>
      {held.length === 0 ? <p className="hint mt-3">Nothing held from trades seen here.</p> : (
        <ul className="mt-3 space-y-1.5">
          {held.slice(0, 12).map((t) => (
            <li key={t.address}>
              <Link href={`/token/${t.address}`} className="flex items-center gap-2 rounded-lg px-1 py-1 text-[13px] hover:bg-white/[0.04]">
                <Avatar address={t.address} symbol={t.symbol} size={22} logo={t.logo} />
                <span className="min-w-0 flex-1 truncate font-semibold">{t.symbol}</span>
                <span className="num text-right">{fmt(t.pnl!.valueUsd)}<span className={`block text-[11px] ${t.pnl!.unrealizedUsd >= 0 ? "text-up" : "text-down"}`}>{fmt(t.pnl!.unrealizedUsd)}</span></span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <p className="hint mt-2">From buys and sells through UniPad venues only; tokens received any other way aren&apos;t counted. Values use the live price{act.pnl!.unread.length ? " (USD reference unavailable: approximate)" : ""}.</p>
    </section>
  );
}
