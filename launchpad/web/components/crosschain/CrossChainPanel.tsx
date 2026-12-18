"use client";
// Cross-chain for an Arc launch: the token on Arc, Robinhood Chain and BNB Chain (Hyperlane Warp Route, see
// lib/client/uniWarp.ts). Shows where the route is on, the viewer's balance on each chain, turns a chain on (one
// transaction there, anyone may) and moves tokens between any two chains, tracked to delivery.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatUnits, parseUnits, type Address, type Hex } from "viem";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { WARP_CHAINS, warpChain, readRoute, routeAddresses, enableRoute, bridge, quoteBridge, waitDelivered, hyperlaneExplorer, type RouteState, type TokenMeta } from "@/lib/client/uniWarp";
import { UNIWARP_HOME } from "@/lib/generated/uniWarp";
import { RemoteMarket } from "@/components/crosschain/RemoteMarket";
import { withBase } from "@/lib/basePath";
import { unitsToInput } from "@/lib/format";
import { visibleInterval } from "@/lib/client/visibleInterval";

type Pending = { id: string; from: number; to: number; amount: string; messageId: Hex | null; hash: Hex; state: "transit" | "done" | "slow" };
const fmt = (v: bigint | null, d: number) => (v === null ? "-" : Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: 2 }));

export function CrossChainPanel({ token, name, symbol, decimals = 18 }: { token: string; name: string; symbol: string; decimals?: number }) {
  const { address } = useAccount();
  const toast = useToast();
  const meta: TokenMeta = useMemo(() => ({ address: token as Address, name, symbol, decimals }), [token, name, symbol, decimals]);
  const [st, setSt] = useState<RouteState | null>(null);
  const [routers, setRouters] = useState<Record<number, Address> | null>(null);
  const [from, setFrom] = useState<number>(UNIWARP_HOME);
  const [to, setTo] = useState<number>(56);
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [arcUsd, setArcUsd] = useState(0);
  useEffect(() => {
    fetch(withBase(`/api/live/conditions?quote=${token}&chain=arc-mainnet`)).then((r) => r.json()).then((d) => setArcUsd(Number(d?.quote?.priceUsd) || 0)).catch(() => {});
  }, [token]);

  const load = useCallback(() => {
    readRoute(meta, address).then(setSt).catch(() => {});
  }, [meta, address]);
  useEffect(() => { routeAddresses(meta).then(setRouters).catch(() => {}); load(); const id = visibleInterval(load, 15_000); return () => clearInterval(id); }, [meta, load]);

  const chain = (id: number) => st?.chains.find((c) => c.chainId === id);
  const liveBoth = !!chain(from)?.live && !!chain(to)?.live;
  useEffect(() => {
    setFee(null);
    if (!routers || !liveBoth || from === to) return;
    quoteBridge(from, to, routers[from]).then(setFee).catch(() => setFee(null));
  }, [from, to, routers, liveBoth]);

  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), decimals) : 0n; } catch { return 0n; } })();
  const bal = chain(from)?.balance ?? null;
  const blockedByMaxWallet = from === UNIWARP_HOME && !!st?.maxWalletActive;

  async function turnOn(chainId: number) {
    if (!address) return;
    setBusy(`on:${chainId}`);
    try {
      await enableRoute(meta, chainId, address);
      toast({ kind: "ok", text: `Cross-chain is on for ${warpChain(chainId).name}` });
      load();
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }

  async function send() {
    if (!address || !routers || raw <= 0n) return;
    setBusy("send");
    try {
      const r = await bridge({ from, to, amount: raw, account: address, recipient: address, routers, token: meta.address, onStage: setBusy });
      const p: Pending = { id: r.hash, from, to, amount: amount.trim(), messageId: r.messageId, hash: r.hash, state: "transit" };
      setPending((x) => [p, ...x].slice(0, 5));
      setAmount("");
      load();
      if (r.messageId) {
        waitDelivered(to, r.messageId)
          .then(() => { setPending((x) => x.map((y) => (y.id === p.id ? { ...y, state: "done" } : y))); toast({ kind: "ok", text: `${p.amount} $${symbol} arrived on ${warpChain(to).name}` }); load(); })
          .catch(() => setPending((x) => x.map((y) => (y.id === p.id ? { ...y, state: "slow" } : y))));
      }
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }

  if (!st) return null;
  const anyFactory = st.chains.some((c) => c.factory);
  if (!anyFactory) return null; // the platform has not deployed the factory yet: nothing to offer

  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Cross-chain</span>
        <span className="text-[10px] text-mut">Arc · Robinhood · BNB</span>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        {WARP_CHAINS.map((c) => {
          const s = chain(c.chainId);
          return (
            <div key={c.chainId} className="rounded-lg border border-white/[0.07] bg-black/20 px-2 py-1.5">
              <div className="truncate text-[11px] text-mut">{c.name}</div>
              <div className="font-mono text-[13px] text-fg">{fmt(s?.balance ?? null, decimals)}</div>
              {s?.live ? (
                <a href={`${c.explorer}/address/${c.chainId === UNIWARP_HOME ? token : s.router}`} target="_blank" rel="noreferrer" className="text-[10px] text-up">on ↗</a>
              ) : s?.factory ? (
                <button type="button" disabled={!address || !!busy} onClick={() => void turnOn(c.chainId)} className="text-[10px] text-acc hover:underline disabled:opacity-40">
                  {busy === `on:${c.chainId}` ? "turning on…" : "turn on"}
                </button>
              ) : (
                <span className="text-[10px] text-mut">soon</span>
              )}
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
        <select aria-label="From chain" value={from} onChange={(e) => { const v = Number(e.target.value); setFrom(v); if (v === to) setTo(WARP_CHAINS.find((c) => c.chainId !== v)!.chainId); }} className="input py-1.5 text-xs">
          {WARP_CHAINS.map((c) => <option key={c.chainId} value={c.chainId}>{c.name}</option>)}
        </select>
        <button type="button" aria-label="Swap direction" onClick={() => { setFrom(to); setTo(from); }} className="btn-ghost btn-sm px-2">⇄</button>
        <select aria-label="To chain" value={to} onChange={(e) => { const v = Number(e.target.value); setTo(v); if (v === from) setFrom(WARP_CHAINS.find((c) => c.chainId !== v)!.chainId); }} className="input py-1.5 text-xs">
          {WARP_CHAINS.map((c) => <option key={c.chainId} value={c.chainId}>{c.name}</option>)}
        </select>
      </div>
      <div className="flex gap-1.5">
        <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`${symbol} to move`} />
        <button type="button" disabled={!bal} onClick={() => bal && setAmount(unitsToInput(bal, decimals))} className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">Max</button>
      </div>
      <div className="flex justify-between text-[11px] text-mut">
        <span>Network fee</span>
        <span className="font-mono">{fee === null ? "-" : `≈ ${Number(formatUnits(fee, 18)).toLocaleString("en-US", { maximumFractionDigits: 5 })} ${warpChain(from).native}`}</span>
      </div>
      {blockedByMaxWallet && <p className="text-[11px] text-mut">Opens once this launch&apos;s max-wallet window ends.</p>}
      <button type="button" className="btn-primary w-full" onClick={() => void send()}
        disabled={!address || !liveBoth || raw <= 0n || (bal !== null && raw > bal) || !!busy || blockedByMaxWallet}>
        {busy && busy !== "send" && !busy.startsWith("on:") ? busy : !address ? "Connect a wallet" : !liveBoth ? "Turn on both chains first" : `Move to ${warpChain(to).name}`}
      </button>

      {pending.map((p) => (
        <div key={p.id} className="flex items-center justify-between text-[11px]">
          <span className="text-mut">{p.amount} → {warpChain(p.to).name}</span>
          {p.messageId ? (
            <a href={hyperlaneExplorer(p.messageId)} target="_blank" rel="noreferrer" className={p.state === "done" ? "text-up" : "text-acc"}>
              {p.state === "done" ? "arrived ✓" : p.state === "slow" ? "still on its way ↗" : "on its way… ↗"}
            </a>
          ) : <span className="text-mut">sent</span>}
        </div>
      ))}

      {WARP_CHAINS.filter((c) => c.chainId !== UNIWARP_HOME && chain(c.chainId)?.live).map((c) => (
        <RemoteMarket key={c.chainId} chainId={c.chainId} chainName={c.name} token={chain(c.chainId)!.router} symbol={symbol} decimals={decimals}
          arcPriceUsd={arcUsd} balance={chain(c.chainId)?.balance ?? null} account={address} onDone={load} />
      ))}
      <p className="text-[10px] leading-relaxed text-mut">
        Locked 1:1 on Arc, minted on arrival elsewhere{st.locked !== null && st.locked > 0n ? ` (${fmt(st.locked, decimals)} locked now)` : ""}. Via Hyperlane, about a minute. Tokens off Arc don&apos;t earn Arc dividends.
      </p>
    </div>
  );
}
