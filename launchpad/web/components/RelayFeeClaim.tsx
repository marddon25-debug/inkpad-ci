"use client";
import { bridgeFeeLabel } from "@/lib/bridge/fee";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { bridgeErrorText } from "@/lib/cctpRecovery";
import { feeWallet } from "@/lib/client/feeSweep";
import { fetchRelayFeeBalances, claimRelayFees, type RelayFeeBalance } from "@/lib/client/relayClaim";

const CHAIN_NAME: Record<number, string> = {
  8453: "Base", 1: "Ethereum", 42161: "Arbitrum", 10: "OP Mainnet", 137: "Polygon",
  56: "BNB Chain", 43114: "Avalanche", 59144: "Linea", 5042: "Arc",
};
const chainName = (id: number) => CHAIN_NAME[id] ?? `chain ${id}`;

/** OWNER-ONLY: the platform's accrued Relay app fees (the bridge fee Relay holds off-chain under the fee
 *  wallet), with a one-signature claim per balance. Relay pays the fee to this EVM wallet; Base is
 *  the cheapest chain to claim on. Shows nothing actionable unless the connected wallet is 4444. */
export function RelayFeeClaim() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const wallet = feeWallet();
  const isOwner = isConnected && !!wallet && !!address && address.toLowerCase() === wallet.toLowerCase();

  const [balances, setBalances] = useState<RelayFeeBalance[] | null>(null);
  const [totalUsd, setTotalUsd] = useState(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [claiming, setClaiming] = useState<number | null>(null); // chainId being claimed

  const load = useCallback(async () => {
    if (!wallet) return;
    setLoading(true); setErr("");
    try {
      const r = await fetchRelayFeeBalances(wallet);
      setBalances(r.balances); setTotalUsd(r.availableUsd);
    } catch (e: any) { setErr(bridgeErrorText(e)); setBalances([]); }
    finally { setLoading(false); }
  }, [wallet]);
  useEffect(() => { load(); }, [load]);

  async function claim(b: RelayFeeBalance) {
    if (!isOwner || !address) return;
    setClaiming(b.chainId);
    try {
      await claimRelayFees({ wallet: address, chainId: b.chainId, currency: b.currency, recipient: address });
      toast({ kind: "ok", text: `Claimed ${b.amountFormatted} ${b.symbol} on ${chainName(b.chainId)}.` });
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: bridgeErrorText(e) });
    } finally { setClaiming(null); }
  }

  const hasBalances = (balances?.length ?? 0) > 0;

  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-fg">Relay fees to claim</h2>
          <p className="mt-0.5 text-[11px] leading-relaxed text-mut">
            Relay holds the {bridgeFeeLabel()} bridge fee from Solana / cross-chain bridges off-chain under your fee wallet. Claim it here, one signature, cheapest on Base.
          </p>
        </div>
        {isOwner && <button onClick={load} disabled={loading} className="shrink-0 text-[11px] text-mut transition hover:text-acc disabled:opacity-50">{loading ? "…" : "refresh"}</button>}
      </div>

      {!isConnected ? (
        <ConnectWallet />
      ) : !isOwner ? (
        <div className="rounded-lg border border-warn/25 bg-warn/[0.06] p-3 text-[11px] leading-relaxed text-warn">
          Connect the fee wallet{wallet ? <> <b className="font-mono">{shortAddr(wallet)}</b></> : ""} to see and claim Relay fees.
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between rounded-lg border border-acc/25 bg-acc/[0.05] px-3 py-2.5 text-[12px]">
            <span className="font-semibold text-fg">Available to claim</span>
            <span className="font-mono font-bold text-acc tabular-nums">${totalUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>
          </div>

          {loading && !balances ? (
            <div className="py-4 text-center text-[11px] text-mut">Reading your Relay balance…</div>
          ) : err ? (
            <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[11px] text-danger">{err} <button onClick={load} className="underline">retry</button></div>
          ) : !hasBalances ? (
            <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-center text-[11px] text-mut">
              Nothing to claim right now. Fees from Solana &amp; cross-chain bridges accrue here, check back after more bridges.
            </div>
          ) : (
            <div className="divide-y divide-white/[0.04] overflow-hidden rounded-lg border border-white/[0.06]">
              {balances!.map((b) => (
                <div key={`${b.chainId}:${b.currency}`} className="flex items-center gap-2 px-3 py-2 text-[12px]">
                  <span className="flex-1 truncate font-semibold text-fg">{b.amountFormatted} {b.symbol}</span>
                  <span className="shrink-0 text-[11px] text-mut">on {chainName(b.chainId)}</span>
                  <button onClick={() => claim(b)} disabled={claiming !== null}
                    className="shrink-0 rounded-lg border border-acc/40 bg-acc/10 px-2.5 py-1 text-[11px] font-semibold text-acc transition hover:bg-acc/20 disabled:opacity-50">
                    {claiming === b.chainId ? "claiming…" : "Claim"}
                  </button>
                </div>
              ))}
            </div>
          )}
          <p className="text-center text-[10px] leading-relaxed text-mut">
            Paid to your wallet by Relay. We never hold funds or keys. Or claim at <a href="https://relay.link/claim-app-fees" target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">relay.link</a>.
          </p>
        </>
      )}
    </div>
  );
}
