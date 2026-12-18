"use client";
// Creator fees (the token's tax) and holder dividends for a VOLTA-family Elysium token on the bundle dashboard (owner
// 2026-11-09: "claim dividends and related taxes are not shown there .. make sure can claim all dividends for all
// wallets"). lib/elysium/voltaFees.ts says where Volta keeps what: the fee escrow, per wallet (collected by that wallet),
// and the keeper-only pool vault. Every bundle wallet's escrow balance is read and claimed in ONE burst with its own key;
// the connected wallet's (the token's fee recipient, e.g. the fee wallet) is claimed from that wallet.
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { useAccount } from "wagmi";
import { getAccount, sendTransaction } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";
import { ELYSIUM_ID, elysiumSendBatch, elysiumSendRaw } from "@/lib/elysium/market";
import { claimBurst, elysiumClient } from "@/lib/elysium/bundleClaims";
import { readVoltaOwed, voltaVaultHeld, voltaWithdrawTx, type VoltaFees } from "@/lib/elysium/voltaFees";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { fmtCompact, shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { waitElysiumLanded } from "@/lib/client/elysiumConfirm";

const RPC = `${ELYSPAD_VIEW}/rpc`;
const CID = ELYSIUM_ID as number;
const hype = (v: bigint) => `${fmtCompact(Number(formatUnits(v, 18)))} HYPE`;

export function VoltaClaims({ v, symbol, wallets, bare }: { v: VoltaFees; symbol: string; wallets: readonly { address: Address; secret: Hex }[]; bare: boolean }) {
  const box = bare ? "rounded-xl border border-white/[0.06] bg-black/20" : "glass";
  const toast = useToast();
  const { address: account } = useAccount();
  const p = useMemo(() => elysiumClient(RPC), []);
  // undefined = not read yet; per bundle wallet what it can collect
  const [rows, setRows] = useState<{ address: Address; secret: Hex; amount: bigint }[] | undefined>(undefined);
  const [unread, setUnread] = useState(0);
  const [mine, setMine] = useState<bigint | null>(null);
  const [vault, setVault] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<"" | "all" | "mine">("");
  const key = useMemo(() => wallets.map((w) => w.address.toLowerCase()).join(","), [wallets]);
  const read = useCallback(async () => {
    const [owed, held, me] = await Promise.all([
      readVoltaOwed(p, v, wallets.map((w) => getAddress(w.address))),
      voltaVaultHeld(p, v),
      account ? readVoltaOwed(p, v, [getAddress(account)]).then((r) => r[0]) : Promise.resolve(null),
    ]);
    setRows(wallets.flatMap((w, i) => (owed[i] && owed[i]! > 0n ? [{ address: getAddress(w.address), secret: w.secret, amount: owed[i]! }] : [])));
    setUnread(owed.filter((x) => x == null).length);
    setVault(held); setMine(me ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the wallet set
  }, [p, v, key, account]);
  useEffect(() => { void read().catch(() => {}); const iv = setInterval(() => void read().catch(() => {}), 30_000); return () => clearInterval(iv); }, [read]);

  const claimAll = async () => {
    if (!rows?.length) return;
    setBusy("all");
    try {
      // every wallet's withdraw in ONE burst, each to itself, signed with its own key (they land together)
      const { ok, failed } = await claimBurst(RPC, rows.map((r) => ({ address: r.address, secret: r.secret, txs: [voltaWithdrawTx(v, r.address)] })), (raws) => elysiumSendBatch(RPC, raws), (raw) => elysiumSendRaw(RPC, raw));
      if (ok.length) toast({ kind: "ok", text: `Claimed ${symbol} creator fees on ${ok.length} wallet${ok.length === 1 ? "" : "s"}.` });
      if (failed.length) toast({ kind: "err", text: `${failed.length} claim${failed.length === 1 ? "" : "s"} failed. ${shortAddr(failed[0].address)}: ${explainTradeError(failed[0].error)}` });
    } finally { setBusy(""); await read().catch(() => {}); }
  };
  const claimMine = async () => {
    const me = getAccount(wagmiConfig).address;
    if (!me || !mine) return;
    setBusy("mine");
    try {
      await ensureElysiumNetwork();
      const tx = voltaWithdrawTx(v, me);
      const hash = await sendTransaction(wagmiConfig, { account: me, chainId: CID, to: tx.to, data: tx.data });
      const r = await waitElysiumLanded(hash);
      if (r.status !== "success") throw new Error(`The claim reverted (${shortAddr(hash)}).`);
      toast({ kind: "ok", text: `Claimed ${hype(mine)} of ${symbol} creator fees to your wallet.` });
    } catch (e) {
      const m = (e as { shortMessage?: string }).shortMessage || (e as Error).message;
      toast({ kind: "err", text: /rejected|denied/i.test(m) ? "Cancelled in the wallet." : explainTradeError(e) || m.slice(0, 160) });
    } finally { setBusy(""); await read().catch(() => {}); }
  };

  const total = (rows ?? []).reduce((s, r) => s + r.amount, 0n);
  return (
    <div className={bare ? "grid gap-2 sm:grid-cols-2" : "space-y-2"}>
      <div className={`${box} space-y-2 p-3 ${total > 0n || (mine ?? 0n) > 0n ? "border-up/30" : ""}`}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-semibold">Creator fees (tax)</div>
          <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || !rows?.length} onClick={() => void claimAll()}>{busy === "all" ? "Claiming…" : `Claim all (${rows?.length ?? 0})`}</button>
        </div>
        {account && mine != null && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] px-2 py-1.5 text-xs">
            <span className="text-mut">Your wallet {shortAddr(account)}</span>
            <span className={`font-mono ${mine > 0n ? "text-up" : "text-fg"}`}>{hype(mine)}</span>
            <button type="button" className="btn-ghost btn-sm" disabled={!!busy || mine === 0n} onClick={() => void claimMine()}>{busy === "mine" ? "…" : "Claim"}</button>
          </div>
        )}
        {rows === undefined ? <p className="text-xs text-mut">Checking what your bundle wallets are owed…</p>
          : rows.length ? (
            <>
              <p className="text-xs text-mut">{hype(total)} of {symbol}&rsquo;s tax is waiting for {rows.length} bundle wallet{rows.length === 1 ? "" : "s"} in Volta&rsquo;s fee escrow. Claim all sends one transaction per wallet, all at once, each paying its own gas.</p>
              <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                {rows.map((r) => <li key={r.address} className="flex justify-between gap-2 font-mono"><span className="text-mut">{shortAddr(r.address)}</span><span className="text-up">{hype(r.amount)}</span></li>)}
              </ul>
            </>
          ) : (
            <p className="text-xs text-mut">
              <span className="font-mono text-fg">0 HYPE</span> for your {wallets.length} bundle wallet{wallets.length === 1 ? "" : "s"}: {symbol}&rsquo;s tax goes to its fee recipient{account ? ", shown above if that is your connected wallet" : "; connect that wallet to claim it here"}.
              {unread > 0 && <> {unread} couldn&rsquo;t be read; it checks again every 30 s.</>}
            </p>
          )}
      </div>
      <div className={`${box} space-y-2 p-3`}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-semibold">Holder dividends</div>
          <button type="button" className="btn btn-primary btn-sm" disabled>Claim all (0)</button>
        </div>
        <p className="text-xs text-mut">
          <span className="font-mono text-fg">0 HYPE</span> claimable per wallet. On Volta the holders&rsquo; share of each {symbol} trade goes into Volta&rsquo;s pool vault
          {vault != null ? <> (<span className="font-mono text-fg">{hype(vault)}</span> held now)</> : null}, which only Volta&rsquo;s keepers can pay out. No wallet can claim it on chain, so there is nothing to claim here.
        </p>
      </div>
    </div>
  );
}
