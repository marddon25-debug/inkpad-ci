"use client";
// "Claim dividends" on the Arc bundle dashboard (owner 2026-11-05: "bulk claim rewards/dividends from bundle page"), for
// the token being bundled. An Arc v4 launcher token pays holders from its ArcSplitVault (lib/client/dividends.ts), in
// USDC and in the token; bundle wallets HOLD the token, so each one is owed its share. One row per wallet that is owed
// anything (bundle wallets + the connected wallet), a Claim each and Claim all; hidden while nothing is owed.
//   - bundle wallets sign vault.claim() with their local key, 16 at a time, a send refused for capacity going again;
//   - the connected wallet claims in its own wallet.
// Creator fees / staking / referral rewards belong to the deployer's own wallet (token page, /fees), not to bundle wallets.
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { useAccount } from "wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { claimCalls, claimLocal, dividendVaultOf, owedOf, type DivVault, type Row } from "@/lib/client/bundleDividends";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { fmtCompact, shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";

export function BundleDividends({ token, symbol, wallets }: { token: string; symbol: string; wallets: readonly { address: Address; secret: Hex }[] }) {
  const toast = useToast();
  const { address: owner } = useAccount();
  const [vault, setVault] = useState<DivVault | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    setVault(null); setRows([]);
    dividendVaultOf(getAddress(token)).then((v) => live && setVault(v)).catch(() => {});
    return () => { live = false; };
  }, [token]);
  const key = useMemo(() => wallets.map((w) => w.address.toLowerCase()).join(","), [wallets]);
  const read = useCallback(async () => {
    if (!vault) return setRows([]);
    const all: Row[] = [...wallets.map((w) => ({ address: w.address, secret: w.secret, usdc: 0n, tokens: 0n }))];
    if (owner && !all.some((r) => r.address.toLowerCase() === owner.toLowerCase())) all.unshift({ address: owner, usdc: 0n, tokens: 0n });
    const owed = await Promise.all(all.map(async (r) => {
      const [u, t] = await owedOf(vault, r.address);
      return { ...r, usdc: u, tokens: t };
    }));
    setRows(owed.filter((r) => r.usdc > 0n || r.tokens > 0n));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the wallet set
  }, [vault, key, owner]);
  useEffect(() => { read().catch(() => {}); const iv = setInterval(() => read().catch(() => {}), 30_000); return () => clearInterval(iv); }, [read]);

  const claim = async (list: Row[]) => {
    if (!vault || !list.length) return;
    setBusy((b) => new Set([...b, ...list.map((r) => r.address)]));
    let ok = 0;
    const errs: string[] = [];
    const mine = list.find((r) => !r.secret);
    if (mine) {
      try {
        await ensureChain(ARC_MAINNET_CHAIN_ID);
        for (const data of claimCalls(vault, mine.usdc, mine.tokens)) {
          // wagmi's multi-chain config collapses sendTransaction's params to `never` (as in elysiumEngine / MultiChainBundle)
          const hash = await sendTransaction(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, account: mine.address, to: vault.vault, data } as never);
          const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, hash, pollingInterval: 500 });
          if (rc.status !== "success") throw new Error("The claim reverted.");
        }
        ok++;
      } catch (e) { errs.push(`your wallet: ${explainTradeError(e)}`); }
    }
    const local = list.filter((r) => r.secret);
    for (let i = 0; i < local.length; i += 16) {
      await Promise.all(local.slice(i, i + 16).map((r) => claimLocal(r, vault).then(() => { ok++; }, (e) => { errs.push(`${shortAddr(r.address)}: ${explainTradeError(e)}`); })));
    }
    setBusy((b) => { const n = new Set(b); for (const r of list) n.delete(r.address); return n; });
    if (ok) toast({ kind: "ok", text: `Claimed dividends in ${ok} wallet${ok === 1 ? "" : "s"}. Sweep moves them to your wallet.` });
    if (errs.length) toast({ kind: "err", text: `${errs.length} claim${errs.length === 1 ? "" : "s"} failed. ${errs[0]}` });
    await read().catch(() => {});
  };

  if (!vault || !rows.length) return null;
  const totU = rows.reduce((s, r) => s + r.usdc, 0n), totT = rows.reduce((s, r) => s + r.tokens, 0n);
  const amt = (u: bigint, t: bigint) => [u > 0n && `${fmtCompact(Number(formatUnits(u, 6)))} USDC`, t > 0n && `${fmtCompact(Number(formatUnits(t, 18)))} ${vault.kind === "split" ? symbol : "reward tokens"}`].filter(Boolean).join(" + ");
  return (
    <div className="glass space-y-2 border-up/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">Holder dividends</div>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy.size > 0} onClick={() => claim(rows)}>{busy.size ? "Claiming…" : `Claim all (${rows.length})`}</button>
      </div>
      <p className="text-xs text-mut">{amt(totU, totT)} owed to your wallets by the {symbol} dividend vault. Each wallet pays its own claim gas in USDC.</p>
      <ul className="max-h-48 space-y-1 overflow-y-auto text-xs">
        {rows.map((r) => (
          <li key={r.address} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] px-2 py-1">
            <span className="font-mono text-mut">{r.secret ? shortAddr(r.address) : "your wallet"}</span>
            <span className="font-mono text-up">{amt(r.usdc, r.tokens)}</span>
            <button type="button" className="btn-ghost btn-sm" disabled={busy.has(r.address)} onClick={() => claim([r])}>{busy.has(r.address) ? "…" : "Claim"}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}
