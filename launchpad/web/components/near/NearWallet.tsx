"use client";
// The NEAR connect list and account bar shared by the NEAR feed, launch and market pages.
// Wallets come from @near-wallet-selector (lib/near/wallet.ts); the dev-only test wallet is
// listed first on localhost when enabled.
import Link from "next/link";
import clsx from "clsx";
import { NEAR_CHAINS, nearLive, type NearConfig } from "@/lib/chains";
import { formatNear } from "@/lib/near/padNear";
import { NEAR_WALLET_INSTALLS, type NearWalletState } from "@/lib/near/wallet";
import { ChainLogo } from "@/components/ChainLogo";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { nearCfg } from "@/lib/client/wallets/adapters";
import { LearnMore } from "@/components/LearnMore";

export const NearSpinner = () => <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

/** Long account ids (implicit 64-hex, deep sub-accounts) shortened for display. */
export const shortNear = (a: string) => (a.length > 22 ? `${a.slice(0, 8)}…${a.slice(-10)}` : a);

export const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** Not connected on this page. On the NEAR network the shared wallet sheet connects (the same
 *  selector instance as this page, so the page follows on its own): one button into that sheet,
 *  plus the local dev test wallet when it is enabled. On any other NEAR network: the full list. */
export function NearConnectList({ w, title, onError, cfg }: { w: NearWalletState; title: string; onError: (msg: string) => void; cfg?: NearConfig }) {
  if (!cfg || cfg.key === nearCfg().key) {
    const test = w.modules.filter((x) => x.type === "test");
    return (
      <div className="space-y-1.5">
        <span className="label block">{title}</span>
        <ConnectNetworkButton network="near" fullWidth />
        {test.map((x) => (
          <button key={x.id} type="button" disabled={!!w.connecting} onClick={() => w.connect(x.id).catch((e) => onError(e instanceof Error ? e.message : String(e)))}
            className="flex w-full items-center gap-2.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm transition hover:border-acc/40 disabled:opacity-60">
            <span className="h-5 w-5 rounded bg-acc/20" /><span className="font-semibold">{x.name}</span><span className="chip ml-1 text-[10px]">dev</span>
          </button>
        ))}
        {w.error && <p className="text-[11px] text-danger" role="alert">{w.error}</p>}
      </div>
    );
  }
  const missing = NEAR_WALLET_INSTALLS.filter((s) => !w.modules.some((x) => x.name.toLowerCase().includes(s.name.toLowerCase())));
  return (
    <div className="space-y-1.5">
      <span className="label">{title}</span>
      {!w.ready && <p className="flex items-center gap-2 text-[11px] text-mut"><NearSpinner /> Loading wallets…</p>}
      {w.modules.map((x) => (
        <button key={x.id} type="button" disabled={!!w.connecting}
          onClick={() => w.connect(x.id).catch((e) => onError(e instanceof Error ? e.message : String(e)))}
          className="flex w-full items-center gap-2.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm transition hover:border-acc/40 hover:bg-white/[0.06] disabled:opacity-60">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {x.iconUrl ? <img src={x.iconUrl} alt="" className="h-5 w-5 rounded" onError={(e) => (e.currentTarget.style.display = "none")} /> : <span className="h-5 w-5 rounded bg-acc/20" />}
          <span className="font-semibold">{x.name}</span>
          {x.type === "test" && <span className="chip ml-1 text-[10px]">dev</span>}
          {w.connecting === x.id && <span className="ml-auto"><NearSpinner /></span>}
        </button>
      ))}
      {w.ready && w.modules.length === 0 && <p className="text-[11px] text-mut">No NEAR wallet could be loaded in this browser.</p>}
      {missing.length > 0 && (
        <details className="pt-1">
          <summary className="cursor-pointer text-[11px] text-mut">Get a NEAR wallet</summary>
          <div className="mt-1 space-y-0.5">
            {missing.map((s) => (
              <a key={s.name} href={s.url} target="_blank" rel="noreferrer" className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[11px] text-mut transition hover:text-fg">
                <span>{s.name}</span>
                <span className="ml-auto">Install ↗</span>
              </a>
            ))}
          </div>
        </details>
      )}
      {w.error && <p className="text-[11px] text-danger" role="alert">{w.error}</p>}
    </div>
  );
}

export function NearAccountBar({ cfg, w, balance }: { cfg: NearConfig; w: NearWalletState; balance: bigint | null }) {
  if (!w.accountId) return null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
        <span className="truncate">{w.walletName ?? "Wallet"} · <span className="font-mono">{shortNear(w.accountId)}</span> · {balance === null ? "- NEAR" : `${formatNear(balance, 4)} NEAR`}</span>
        <button type="button" onClick={() => void w.disconnect()} className="shrink-0 text-acc hover:underline">Disconnect</button>
      </div>
      {w.wrongNetwork && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-[11px] leading-relaxed text-warn">
          <b>{w.accountId}</b> is a {cfg.mainnet ? "testnet" : "mainnet"} account. Connect a {cfg.network} account to use {cfg.label}.
        </p>
      )}
    </div>
  );
}

/** The "being deployed" state (no NEAR chain live, or this one not yet). */
export function NearNotLive({ cfg }: { cfg: NearConfig }) {
  return (
    <div className="glass mx-auto max-w-xl space-y-2 p-5 text-sm text-mut" role="status">
      <p className="font-medium text-fg">{cfg.label} is being deployed.</p>
      <p>
        Coming soon: launches and trading open here once the pad is live on {cfg.network}. <LearnMore to="near" />
      </p>
    </div>
  );
}

/** Links between the configured NEAR networks (only the live ones are clickable). */
export function NearChainTabs({ cfg, path }: { cfg: NearConfig; path: string }) {
  const live = NEAR_CHAINS.filter((c) => nearLive(c));
  if (live.length < 2) return <span className="chip border-acc/40 bg-acc/10 text-acc"><ChainLogo bare chainKey={cfg.key} label={cfg.label} size={12} /> {cfg.label}</span>;
  return (
    <div className="flex gap-2" role="tablist" aria-label="NEAR network">
      {live.map((c) => (
        <Link key={c.key} href={`${path}?chain=${c.key}`} role="tab" aria-selected={c.key === cfg.key}
          className={clsx("inline-flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-3 text-sm", c.key === cfg.key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}>
          <ChainLogo bare chainKey={c.key} label={c.label} size={16} />{c.label}
        </Link>
      ))}
    </div>
  );
}
