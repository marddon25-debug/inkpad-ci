"use client";
// Shared pieces for the /tools single-purpose tools: the visitor's EVM wallet (EIP-6963), a result line with an
// explorer link, and the error box. Solana tools use useSolanaWallet + SolConnectList like the multisender.
import { useEffect, useState, type ReactNode } from "react";
import type { Address } from "viem";
import { connectEvm, discoverEvmWallets, type EvmWalletInfo } from "@/lib/client/bulk";
import { txLink, type BulkChain } from "@/lib/bulk/chains";
import { short } from "@/components/solarc/ui";
import { ExternalLink } from "@/components/icons";

const TOOL_ERRORS: ReadonlyArray<[string, string]> = [
  ["StillLocked", "Still locked: it opens on the unlock date."],
  ["NothingToWithdraw", "Nothing to withdraw yet."],
  ["NotBeneficiary", "Only the wallet that receives this lock can do that."],
  ["NotLater", "Pick a date after the current unlock date."],
  ["BadSchedule", "Pick an unlock date in the future (and a start before it)."],
  ["ZeroAmount", "Nothing arrived: the token sent 0 (check the amount, or the token blocks transfers)."],
  ["UnexpectedNft", "That position could not be moved into the locker."],
  ["NotNftLock", "Only position locks earn fees to collect."],
  ["AlreadyClaimed", "Already claimed."],
  ["BadProof", "This wallet is not on the list for that amount."],
  ["Ended", "This airdrop has ended."],
  ["NotEnded", "You can take back what is left after the end date."],
  ["PoolExhausted", "The pool is empty."],
];
export const errText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied|rejected the request/i.test(m)) return "You cancelled it in your wallet.";
  // the locker's and airdrop's own refusals, in words (viem puts the error name below the first line)
  for (const [name, say] of TOOL_ERRORS) if (new RegExp(`\\b${name}\\b`).test(m)) return say;
  if (/insufficient allowance|transfer amount exceeds allowance/i.test(m)) return "The approval was too small. Try again; it asks for a new approval.";
  if (/transfer amount exceeds balance|insufficient balance/i.test(m)) return "Your wallet holds less than that amount.";
  return m.split("\n")[0].slice(0, 300);
};

export interface EvmConn { info: EvmWalletInfo; address: Address }
/** The visitor's EVM wallet: every announced extension, connect on click. */
export function useEvm() {
  const [wallets, setWallets] = useState<EvmWalletInfo[]>([]);
  const [evm, setEvm] = useState<EvmConn | null>(null);
  // `looked`: discovery has had its moment (wallets announce within a few ms of the request). Until then the page -
  // server-rendered since 2026-11-11, so this state shows for seconds on a slow phone - says it is looking, never
  // "No EVM wallet found", which was a false statement for everyone who has one.
  const [looked, setLooked] = useState(false);
  useEffect(() => {
    const stop = discoverEvmWallets((x) => setWallets((l) => (l.some((y) => y.id === x.id) ? l : [...l, x])));
    const t = setTimeout(() => setLooked(true), 400);
    return () => { clearTimeout(t); if (typeof stop === "function") stop(); };
  }, []);
  return { wallets, evm, setEvm, looked };
}

export function EvmConnect({ state, onError }: { state: ReturnType<typeof useEvm>; onError: (e: string) => void }) {
  const { wallets, evm, setEvm } = state;
  if (evm) return (
    <div className="tile flex items-center justify-between gap-3 px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">{/* eslint-disable-next-line @next/next/no-img-element */}<img src={evm.info.icon} alt="" className="h-5 w-5" /><div className="min-w-0"><div className="text-[13px] font-semibold text-fg">{evm.info.name}</div><div className="num truncate text-[12px] text-mut">{short(evm.address)}</div></div></div>
      <button type="button" className="btn-ghost btn-sm" onClick={() => setEvm(null)}>Disconnect</button>
    </div>
  );
  return wallets.length ? (
    <div className="flex flex-wrap gap-2">
      {wallets.map((x) => (
        <button key={x.id} type="button" className="btn-ghost btn-sm" onClick={async () => { try { setEvm({ info: x, address: await connectEvm(x) }); } catch (e) { onError(errText(e)); } }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}<img src={x.icon} alt="" className="h-4 w-4" />{x.name}
        </button>
      ))}
    </div>
  ) : <p className="text-[13px] text-mut">{state.looked ? "No EVM wallet found in this browser. Install MetaMask or Rabby." : "Looking for wallets in this browser…"}</p>;
}

/** "Done" line with a link to the transaction on the chain's explorer. */
export function Done({ c, hash, children }: { c: BulkChain; hash: string; children: ReactNode }) {
  return (
    <p className="rounded-lg border border-up/30 bg-up/[0.06] px-3 py-2 text-[13px] text-up">
      {children} <a className="underline" href={txLink(c, hash)} target="_blank" rel="noreferrer">View transaction<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>
    </p>
  );
}
