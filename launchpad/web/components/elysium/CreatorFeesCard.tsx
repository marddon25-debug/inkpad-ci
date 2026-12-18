"use client";
// "Claim creator fees" for an Elysium token whose pool hook keeps a per-wallet fee ledger (Boxa-family v4 hooks, e.g.
// ELYSPAD's 0x00c0…2acc: 5% of every trade, ~3.76% credited to the creator, collected with claim(currency, to) from
// the creator's wallet - measured on a mainnet fork 2026-11-05: claimable → 0, the HYPE lands in the wallet). Shown
// only to a connected wallet that has something claimable there; renders nothing otherwise.
import { useCallback, useEffect, useState } from "react";
import { formatUnits, parseAbi, type Address } from "viem";
import { getAccount, readContract, sendTransaction } from "wagmi/actions";
import { encodeFunctionData } from "viem";
import { useAccount } from "wagmi";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { useToast } from "@/components/Toast";
import { fmtCompact, shortAddr } from "@/lib/format";
import { ELYSIUM_ID, NATIVE, type ElysiumToken } from "@/lib/elysium/market";
import { waitElysiumLanded } from "@/lib/client/elysiumConfirm";

const CID = ELYSIUM_ID as number;
const HOOK_FEES = parseAbi(["function claimable(address who, address currency) view returns (uint256)", "function claim(address currency, address to)"]);

export function CreatorFeesCard({ t }: { t: Pick<ElysiumToken, "address" | "symbol" | "decimals" | "pool"> }) {
  const toast = useToast();
  const { address: account } = useAccount();
  const hook = t.pool.v === "v4" && t.pool.hooks && BigInt(t.pool.hooks) !== 0n ? (t.pool.hooks as Address) : null;
  const [owed, setOwed] = useState<{ hype: bigint; token: bigint } | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    if (!hook || !account) return setOwed(null);
    try {
      const [hype, token] = await Promise.all([
        readContract(wagmiConfig, { chainId: CID, address: hook, abi: HOOK_FEES, functionName: "claimable", args: [account, NATIVE] }),
        readContract(wagmiConfig, { chainId: CID, address: hook, abi: HOOK_FEES, functionName: "claimable", args: [account, t.address] }).catch(() => 0n),
      ]);
      setOwed({ hype, token });
    } catch { setOwed(null); } // a hook without this ledger: nothing to show
  }, [hook, account, t.address]);
  useEffect(() => { read(); const iv = setInterval(read, 30_000); return () => clearInterval(iv); }, [read]);

  if (!owed || (owed.hype === 0n && owed.token === 0n)) return null;
  const claim = async () => {
    const me = getAccount(wagmiConfig).address;
    if (!me || !hook) return;
    setBusy(true);
    try {
      await ensureElysiumNetwork();
      for (const [cur, amt, label] of [[NATIVE, owed.hype, "HYPE"], [t.address, owed.token, t.symbol]] as const) {
        if (amt === 0n) continue;
        const hash = await sendTransaction(wagmiConfig, { account: me, chainId: CID, to: hook, data: encodeFunctionData({ abi: HOOK_FEES, functionName: "claim", args: [cur as Address, me] }) });
        const r = await waitElysiumLanded(hash);
        if (r.status !== "success") throw new Error(`Claim of ${label} reverted (${shortAddr(hash)}).`);
        toast({ kind: "ok", text: `Claimed ${fmtCompact(Number(formatUnits(amt, cur === NATIVE ? 18 : t.decimals)))} ${label} of creator fees.` });
      }
      await read();
    } catch (e) {
      const m = (e as { shortMessage?: string }).shortMessage || (e as Error).message;
      toast({ kind: "err", text: /rejected|denied/i.test(m) ? "Cancelled in the wallet." : m.slice(0, 160) });
    } finally { setBusy(false); }
  };
  return (
    <div className="glass space-y-2 border-up/30 p-3">
      <div className="text-sm font-semibold">Your creator fees</div>
      <p className="text-xs text-mut">This pool&rsquo;s hook keeps a share of every {t.symbol} trade for you. It waits in the hook until you claim it.</p>
      <div className="font-mono text-lg text-up">
        {owed.hype > 0n && <div>{fmtCompact(Number(formatUnits(owed.hype, 18)))} HYPE</div>}
        {owed.token > 0n && <div>{fmtCompact(Number(formatUnits(owed.token, t.decimals)))} {t.symbol}</div>}
      </div>
      <button type="button" disabled={busy} onClick={claim} className="btn btn-primary w-full">{busy ? "Claiming…" : "Claim creator fees"}</button>
    </div>
  );
}
