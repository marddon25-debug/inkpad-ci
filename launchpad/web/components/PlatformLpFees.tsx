"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, simulateContract, writeContract, waitForTransactionReceipt, switchChain, getAccount } from "wagmi/actions";
import { formatUnits, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { lockerAbi } from "@/lib/generated/locker.abi";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { useToast } from "@/components/Toast";
import { quotesFor } from "@/lib/chains";
import { Avatar, Skeleton } from "@/components/ui";
import { Coins, Refresh } from "@/components/icons";
import { shortAddr } from "@/lib/format";
import type { TokenSummary } from "@/components/TokenCard";

/**
 * PLATFORM LP FEES - the money the user called "stuck LP on the platform side".
 *
 * Every LOCKED v3 position sits in the pad's TimelockLocker, and its accrued trading fees
 * are collectable AT ANY TIME via the permissionless `collectFees(token)`: the locker pokes
 * the position for zero liquidity, sweeps only the fees, and splits them creator/platform by
 * the immutable `creatorFeeBps` (5000 = 50/50 on every deployed chain). The platform's half
 * pays `protocolFeeRecipient` (immutable, = the pad's feeRecipient) no matter who triggers.
 *
 * Until this panel, nothing enumerated those positions or read their pending fees, so the
 * platform's half just sat in the pools. This panel lists every live locked position with
 * its EXACT pending amounts (an eth_call simulation of `collectFees` - the same math the
 * real call runs), and fires the collect per row or for all rows.
 *
 * What it deliberately does NOT list: BURNED positions. Their owner is 0x…dEaD and Uniswap
 * v3 keys `collect` on msg.sender, so those fees are unreachable by anyone - platform
 * included - forever. Listing them as collectable would be a lie.
 */

interface FeeRow {
  token: TokenSummary;
  /** the locker actually holding this position - the current one, or a legacy pad's */
  locker: Address;
  /** pending fee on the launch-token side, whole units */
  tokenAmt: number;
  /** pending fee on the quote side, whole units */
  quoteAmt: number;
  quoteSymbol: string;
}

const padLockerAbi = [
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

function fmtAmt(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (n >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 3 });
  return n.toLocaleString("en-US", { maximumSignificantDigits: 3 });
}

export function PlatformLpFees() {
  const { chain, cfg } = useChain();
  const { isConnected } = useAccount();
  const toast = useToast();
  const locker = (cfg.contracts.locker ?? "") as Address;

  const [rows, setRows] = useState<FeeRow[] | null>(null);
  const [platformBps, setPlatformBps] = useState(5000);
  const [payTo, setPayTo] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    if (cfg.kind === "move" || !locker) { setRows([]); return; }
    setErr("");
    try {
      const [creatorBps, recipient, tokens] = await Promise.all([
        readContract(wagmiConfig, { chainId: cfg.chainId, address: locker, abi: lockerAbi, functionName: "creatorFeeBps" }).catch(() => 5000),
        readContract(wagmiConfig, { chainId: cfg.chainId, address: locker, abi: lockerAbi, functionName: "protocolFeeRecipient" }).catch(() => ""),
        fetch(withBase(`/api/tokens?chain=${chain}`), { cache: "no-store" }).then((r) => r.json()).then((d) => (d.tokens ?? []) as TokenSummary[]),
      ]);
      setPlatformBps(10000 - Number(creatorBps));
      setPayTo(String(recipient || ""));
      // A replaced pad's tokens (BSC's first launch is the live example) sit in the LEGACY
      // pad's own locker, not the current one. Resolve each legacy locker() once and fall
      // through per token, so those positions' fees are watched too instead of vanishing.
      const legacyPads = (cfg.contracts.legacyLaunchpads ?? []).filter(Boolean) as Address[];
      const legacyLockers = (await Promise.all(legacyPads.map((p) =>
        readContract(wagmiConfig, { chainId: cfg.chainId, address: p, abi: padLockerAbi, functionName: "locker" }).catch(() => null),
      ))).filter(Boolean) as Address[];
      const allLockers: Address[] = [locker, ...legacyLockers];
      const locked = tokens.filter((t) => t.lpMode === "lock" && !t.lpToPlatform);
      const out: FeeRow[] = [];
      await Promise.all(locked.map(async (t) => {
        try {
          let held: Address | null = null;
          for (const lk of allLockers) {
            const p = (await readContract(wagmiConfig, {
              chainId: cfg.chainId, address: lk, abi: lockerAbi, functionName: "positionOf", args: [t.address as Address],
            }).catch(() => null)) as readonly [string, number, number, string, bigint, boolean, boolean] | null;
            if (p && p[5] && !p[6]) { held = lk; break; } // exists && !withdrawn
          }
          if (!held) return;
          // The exact pending amounts: simulate the real collect. Permissionless, so no
          // account is needed - the node runs the poke+collect and returns (amt0, amt1).
          const sim = await simulateContract(wagmiConfig, {
            chainId: cfg.chainId, address: held, abi: lockerAbi, functionName: "collectFees", args: [t.address as Address],
          });
          const [amt0, amt1] = sim.result as readonly [bigint, bigint];
          // v3 orders token0 < token1 by address; the launch token is 18dp, the quote's
          // decimals come from the chain's own quote table (18 if unlisted).
          const qdec = quotesFor(cfg).find((q) => q.address.toLowerCase() === (t.quote || "").toLowerCase())?.decimals ?? 18;
          const tokenIs0 = t.address.toLowerCase() < (t.quote || cfg.contracts.weth || "").toLowerCase();
          const tokenAmt = Number(formatUnits(tokenIs0 ? amt0 : amt1, 18));
          const quoteAmt = Number(formatUnits(tokenIs0 ? amt1 : amt0, qdec));
          out.push({ token: t, locker: held, tokenAmt, quoteAmt, quoteSymbol: t.quoteSymbol || cfg.baseSymbol });
        } catch { /* a single unreadable position must not blank the panel */ }
      }));
      // biggest quote-side fees first - that is the money
      out.sort((a, b) => b.quoteAmt - a.quoteAmt || b.tokenAmt - a.tokenAmt);
      setRows(out);
    } catch (e: any) {
      setErr(e?.shortMessage ?? e?.message ?? "read failed");
      setRows([]);
    }
  }, [chain, cfg, locker]);

  useEffect(() => { setRows(null); load(); }, [load]);

  async function collect(tokenAddr: string, viaLocker: Address) {
    if (!isConnected) { toast({ kind: "err", text: "Connect any wallet - the collect is permissionless, the split pays out regardless." }); return; }
    setBusy(tokenAddr);
    try {
      if (getAccount(wagmiConfig).chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      const hash = await writeContract(wagmiConfig, {
        chainId: cfg.chainId, address: viaLocker, abi: lockerAbi, functionName: "collectFees", args: [tokenAddr as Address],
      });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: "Fees collected and split" });
      load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Collect failed" });
    } finally {
      setBusy("");
    }
  }

  async function collectAll() {
    const targets = (rows ?? []).filter((r) => r.tokenAmt > 0 || r.quoteAmt > 0);
    for (const r of targets) {
      // sequential on purpose: one wallet prompt at a time, and a failure stops the run
      // where it happened instead of spraying N error toasts.
      await collect(r.token.address, r.locker);
    }
  }

  if (cfg.kind === "move") return null;

  const collectable = (rows ?? []).filter((r) => r.tokenAmt > 0 || r.quoteAmt > 0);

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Coins size={16} className="text-acc" />
          <h2 className="font-display font-bold">Platform LP fees</h2>
        </div>
        <div className="flex items-center gap-2">
          {collectable.length > 1 && (
            <button onClick={collectAll} disabled={busy !== ""} className="btn-primary btn-sm">Collect all ({collectable.length})</button>
          )}
          <button onClick={load} disabled={rows === null} className="btn-ghost btn-sm" title="re-read pending fees"><Refresh size={12} /> Refresh</button>
        </div>
      </div>
      <p className="hint mb-3">
        Permissionless collection · {" "}
        <b className="text-fg">{(10000 - platformBps) / 100}% creator / {platformBps / 100}% platform</b>
        {payTo ? <> · platform pays <span className="font-mono">{shortAddr(payTo)}</span></> : null}.
      </p>

      {err && <div className="mb-2 rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-xs text-warn">Couldn&apos;t read every position ({err}). <button onClick={load} className="underline">Retry</button></div>}

      {rows === null ? (
        <div className="space-y-2">{Array.from({ length: 2 }).map((_, i) => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-mut">No locked v3 positions on {cfg.label}.</p>
      ) : (
        <div className="grid gap-1.5">
          {rows.map((r) => (
            <div key={r.token.address} className="tile flex flex-wrap items-center gap-3">
              <Avatar address={r.token.address} symbol={r.token.symbol} size={32} logo={r.token.logo} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{r.token.name} <span className="font-mono text-xs text-mut">${r.token.symbol}</span></div>
                <div className="text-[11px] tabular-nums text-mut">
                  pending: <b className="text-fg">{fmtAmt(r.quoteAmt)} {r.quoteSymbol}</b> + {fmtAmt(r.tokenAmt)} {r.token.symbol}
                  {(r.quoteAmt > 0 || r.tokenAmt > 0) && <> · platform gets ~{fmtAmt(r.quoteAmt * platformBps / 10000)} {r.quoteSymbol} + {fmtAmt(r.tokenAmt * platformBps / 10000)} {r.token.symbol}</>}
                </div>
              </div>
              <button
                onClick={() => collect(r.token.address, r.locker)}
                disabled={busy !== "" || (r.tokenAmt <= 0 && r.quoteAmt <= 0)}
                className="btn-primary px-3 py-1.5 text-xs"
              >
                {busy === r.token.address ? "…" : r.tokenAmt <= 0 && r.quoteAmt <= 0 ? "Nothing yet" : "Collect"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
