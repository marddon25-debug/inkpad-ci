"use client";
// Owner dashboard: the allowance revokes from the 2026-11-02 on-chain audit (round 4, FINDINGS-R4.md), one button
// each, signed by the owner's own wallet. Each row reads the CURRENT allowance from a public RPC and disappears once it
// is zero. Revoking can't break the site: swaps approve the exact amount each time (audit SL-3).
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { encodeFunctionData, erc20Abi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";
import { OWNER } from "@/lib/mirrorsDeploy";

interface Revoke { id: string; chainId: number; chain: string; rpc: string; token: Address; symbol: string; spender: Address; spenderName: string; why: string }
const REVOKES: Revoke[] = [
  { id: "arc-kyber", chainId: 5042, chain: "Arc", rpc: "https://rpc.mainnet.arc.io", token: "0x3600000000000000000000000000000000000000", symbol: "USDC",
    spender: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", spenderName: "KyberSwap router (Arc)",
    why: "Unlimited, and Arc's router has a different owner and bytecode from Kyber's other chains. Your fee balance is exposed." },
  { id: "arc-retired-47c0", chainId: 5042, chain: "Arc", rpc: "https://rpc.mainnet.arc.io", token: "0x3600000000000000000000000000000000000000", symbol: "USDC",
    spender: "0x47C00317Cc8ca7358223215497165Dca7F0E44D4", spenderName: "retired UniPad contract", why: "Unlimited approval to a contract the site no longer uses." },
  { id: "arc-retired-4888", chainId: 5042, chain: "Arc", rpc: "https://rpc.mainnet.arc.io", token: "0x3600000000000000000000000000000000000000", symbol: "USDC",
    spender: "0x4888f5D9546C886d534327D0ac5d25Adc9A0FB46", spenderName: "retired UniPad contract", why: "Unlimited approval to a contract the site no longer uses." },
  { id: "bsc-lifi", chainId: 56, chain: "BNB Chain", rpc: "https://bsc-rpc.publicnode.com", token: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT",
    spender: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", spenderName: "LI.FI diamond", why: "Unlimited; the 2024 LI.FI exploit drained exactly this kind of approval." },
  { id: "polygon-lifi", chainId: 137, chain: "Polygon", rpc: "https://polygon-bor-rpc.publicnode.com", token: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", symbol: "USDT",
    spender: "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", spenderName: "LI.FI diamond", why: "Unlimited; the 2024 LI.FI exploit drained exactly this kind of approval." },
];

async function allowance(r: Revoke): Promise<bigint | null> {
  try {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [OWNER, r.spender] });
    const res = await fetch(r.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: r.token, data }, "latest"] }) });
    const j = (await res.json()) as { result?: string };
    return typeof j.result === "string" && j.result.length >= 66 ? BigInt(j.result) : null;
  } catch { return null; }
}

export function SecurityCleanup({ isOwner }: { isOwner: boolean }) {
  const toast = useToast();
  const { address } = useAccount();
  const [left, setLeft] = useState<Record<string, bigint | null>>({});
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    const vals = await Promise.all(REVOKES.map(allowance));
    setLeft(Object.fromEntries(REVOKES.map((r, i) => [r.id, vals[i]])));
  }, []);
  useEffect(() => { void load(); }, [load]);

  const revoke = async (r: Revoke) => {
    setBusy(r.id);
    try {
      await switchChain(wagmiConfig, { chainId: r.chainId as never });
      const hash = await writeContract(wagmiConfig, { chainId: r.chainId as never, address: r.token, abi: erc20Abi, functionName: "approve", args: [r.spender, 0n] });
      await waitForTransactionReceipt(wagmiConfig, { chainId: r.chainId as never, hash });
      toast({ kind: "ok", text: `Revoked ${r.symbol} → ${r.spenderName} on ${r.chain}.` });
      await load();
    } catch (e) {
      toast({ kind: "err", text: (e as { shortMessage?: string }).shortMessage ?? (e instanceof Error ? e.message : "Revoke failed") });
    } finally { setBusy(""); }
  };

  const open = REVOKES.filter((r) => left[r.id] !== 0n);
  const wrongWallet = !!address && address.toLowerCase() !== OWNER.toLowerCase();
  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`h-2.5 w-2.5 rounded-full ${open.length ? "bg-warn" : "bg-up"}`} />
        <h2 className="text-sm font-semibold text-fg">Security clean-up</h2>
        <span className="text-[11px] text-mut">{Object.keys(left).length === 0 ? "reading allowances…" : open.length ? `${open.length} allowance${open.length === 1 ? "" : "s"} to revoke` : "all clean"}</span>
      </div>
      <p className="text-[11px] text-mut">From the 2026-11-02 on-chain audit: unlimited token approvals your wallet {shortAddr(OWNER)} still grants. Each revoke sets the allowance to 0 and costs only gas.</p>
      {wrongWallet && <p className="text-[12px] text-warn">Connect {shortAddr(OWNER)}: these approvals belong to that wallet.</p>}
      {open.map((r) => {
        const v = left[r.id];
        return (
          <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-white/10 p-2.5 text-[12px]">
            <div className="min-w-0 flex-1">
              <div className="text-fg"><b>{r.symbol}</b> on {r.chain} → {r.spenderName} <code className="text-[11px] text-mut">{shortAddr(r.spender)}</code></div>
              <div className="text-[11px] text-mut">Allowance now: {v === undefined ? "reading…" : v === null ? "-" : v > 10n ** 30n ? "unlimited" : v.toString()} · {r.why}</div>
            </div>
            <button type="button" className="btn-primary btn-sm" disabled={!isOwner || wrongWallet || !!busy || v === null || v === undefined} onClick={() => void revoke(r)}>
              {busy === r.id ? "Revoking…" : "Revoke"}
            </button>
          </div>
        );
      })}
    </div>
  );
}
