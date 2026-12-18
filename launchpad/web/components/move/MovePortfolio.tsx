"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { fmtPrice, shortAddr } from "@/lib/format";
import type { LaunchpadChain } from "@/lib/chains";
import { suiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { TokenAvatar } from "@/components/TokenAvatar";

// One wallet SDK per page, loaded only when this chain's portfolio opens (read-only: no signing).
const SuiWalletAddress = dynamic(() => import("./SuiWalletAddress").then((m) => m.SuiWalletAddress), { ssr: false });
const AptosWalletAddress = dynamic(() => import("./AptosWalletAddress").then((m) => m.AptosWalletAddress), { ssr: false });

interface Row {
  address: string; coinType?: string; symbol: string; name: string; logo: string;
  balance: string; amount: number; priceBase: number; valueNative: number; valueUsd: number; graduated: boolean;
}
interface View { owner: string; rows: Row[]; totalNative: number; totalUsd: number; usdLive: boolean; partial?: string; asOf: number }

const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const storeKey = (chain: string) => `pad:move-portfolio:v1:${chain}`;
const usd = (n: number) => (n >= 1000 ? `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}` : n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toPrecision(2)}` : "$0");
const amountText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(2)}K` : n.toLocaleString("en-US", { maximumFractionDigits: 2 }));

/** Every UniPad market on a Sui/Aptos launchpad that an address holds: balance and value in
 *  SUI/APT (and USD on mainnet). The address is the connected wallet or one typed in (any address
 *  is public data); it is remembered per chain in this browser only. */
export function MovePortfolio({ cfg }: { cfg: LaunchpadChain }) {
  const m = cfg.move!;
  const mainnet = m.network === "mainnet";
  const [typed, setTyped] = useState("");
  const [owner, setOwner] = useState("");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(storeKey(cfg.key)) ?? "";
      if (ADDR.test(saved)) { setOwner(saved); setTyped(saved); }
    } catch { /* storage off */ }
  }, [cfg.key]);
  const choose = useCallback((a: string) => {
    if (!ADDR.test(a)) return;
    setOwner((prev) => (prev.toLowerCase() === a.toLowerCase() ? prev : a));
    setTyped(a);
    try { window.localStorage.setItem(storeKey(cfg.key), a); } catch { /* storage off */ }
  }, [cfg.key]);
  const q = usePoll<View>(owner ? withBase(`/api/move/portfolio?chain=${encodeURIComponent(cfg.key)}&owner=${encodeURIComponent(owner)}`) : null, { every: 30_000 });
  const v = q.data && owner && q.data.owner.replace(/^0x0*/, "") === owner.toLowerCase().replace(/^0x0*/, "") ? q.data : null;
  const lp = useMemo(() => suiLaunchpadConfig(m), [m]);
  const valid = ADDR.test(typed.trim());

  return (
    <main>
      <h1 className="mb-4 font-display text-2xl font-extrabold">Portfolio</h1>
      <div className="glass mb-4 space-y-3 p-4">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); choose(typed.trim()); }}>
          <input className="input flex-1 font-mono text-xs" placeholder={`A ${m.vm === "sui" ? "Sui" : "Aptos"} address (0x…)`} value={typed} spellCheck={false} autoComplete="off"
            onChange={(e) => setTyped(e.target.value.trim())} aria-invalid={typed !== "" && !valid} />
          <button type="submit" className="btn-primary whitespace-nowrap" disabled={!valid}>Show</button>
        </form>
        {m.vm === "sui" ? (lp ? <SuiWalletAddress lp={lp} onAddress={choose} /> : null) : <AptosWalletAddress network={m.network} onAddress={choose} />}
      </div>

      {!owner ? (
        <div className="glass p-8 text-center text-sm text-mut">Enter an address or connect a wallet to see its {cfg.label} launchpad tokens.</div>
      ) : !v ? (
        <div className="glass p-6 text-sm text-mut">{q.error ? `Balances unavailable: ${q.error}` : "Reading balances…"}</div>
      ) : (
        <>
          <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div className="glass p-3"><div className="label">Holdings</div><div className="num text-lg font-bold">{v.rows.length}</div></div>
            <div className="glass p-3"><div className="label">Value ({cfg.nativeSymbol})</div><div className="num text-lg font-bold">{fmtPrice(v.totalNative)}</div></div>
            {mainnet && <div className="glass p-3"><div className="label">Value (USD)</div><div className="num text-lg font-bold" title={v.usdLive ? undefined : "Last known price"}>{usd(v.totalUsd)}{v.usdLive ? "" : "*"}</div></div>}
          </div>
          {v.partial && <div className="glass mb-3 border-warn/30 p-3 text-xs text-warn">{v.partial}</div>}
          {q.error && <div className="glass mb-3 border-warn/30 p-3 text-xs text-warn">Showing the last good data - refresh failed ({q.error}).</div>}
          {v.rows.length === 0 ? (
            <div className="glass p-8 text-center text-sm text-mut">
              {shortAddr(v.owner)} holds no tokens from the {cfg.label} launchpad.
              <div><Link href="/" className="btn-primary mt-4 inline-flex">Browse {cfg.label} tokens</Link></div>
            </div>
          ) : (
            <div className="glass overflow-x-auto p-2">
              <table className="w-full text-sm">
                <thead className="text-left text-[11px] text-mut">
                  <tr><th className="p-2">Token</th><th className="p-2 text-right">Balance</th><th className="p-2 text-right">Value ({cfg.nativeSymbol})</th>{mainnet && <th className="p-2 text-right">Value (USD)</th>}</tr>
                </thead>
                <tbody>
                  {v.rows.map((r) => (
                    <tr key={r.address} className="border-t border-white/[0.06]">
                      <td className="p-2">
                        <Link href={`/token/${r.address}?chain=${cfg.key}`} className="flex items-center gap-2 hover:text-acc">
                          <TokenAvatar src={r.logo} symbol={r.symbol} address={r.address} size={24} />
                          <span className="font-semibold">${r.symbol}</span>
                          <span className="truncate text-[11px] text-mut">{r.name}{r.graduated ? " · pool" : ""}</span>
                        </Link>
                      </td>
                      <td className="num p-2 text-right">{amountText(r.amount)}</td>
                      <td className="num p-2 text-right">{fmtPrice(r.valueNative)}</td>
                      {mainnet && <td className="num p-2 text-right">{usd(r.valueUsd)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="p-2 text-[10px] text-mut">Values at each market&apos;s current spot price; selling a large balance moves the price.{mainnet && !v.usdLive ? " * USD uses the last known price." : ""}</p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
