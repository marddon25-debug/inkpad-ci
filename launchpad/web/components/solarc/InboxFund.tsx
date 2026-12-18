"use client";
// Inbox chains (Elysium): bring the parent chain's coin (HYPE on HyperEVM) to one generated wallet, which then pays
// the run. Two steps: your wallet sends it on the parent chain, the generated wallet deposits it through the inbox.
import { useState, type ReactNode } from "react";
import { createWalletClient, custom, http, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bulkChain, txLink, type BulkChain } from "@/lib/bulk/chains";
import { evmConfirm, evmGasPrice, switchEvm, viemChain, type EvmWalletInfo } from "@/lib/client/bulk";
import { fundViaParent } from "@/lib/client/inbox";
import { Field, More, Problem, short } from "./ui";

export function InboxFund({ chain, evm, evmConnect, wallets, target, onDone }: {
  chain: BulkChain; evm: { info: EvmWalletInfo; address: Address } | null; evmConnect: () => ReactNode;
  wallets: ReadonlyArray<{ label: string; address: Address; key: Hex }>; target: string; onDone: () => void;
}) {
  const parent = bulkChain(chain.inbox!.parent);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("0.05");
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<{ text: string; hash?: Hex } | null>(null);
  const [error, setError] = useState("");
  const pick = wallets.find((x) => x.address.toLowerCase() === (to || target).toLowerCase()) ?? wallets[0];
  const run = async () => {
    setError(""); setBusy(true);
    try {
      if (!evm) throw new Error(`Connect your EVM wallet first (it holds the ${parent.gasSymbol} on ${parent.name}).`);
      if (!pick) throw new Error("Generate wallets in step 2 first.");
      const value = parseEther(amount || "0");
      if (value <= 0n) throw new Error(`Enter an amount of ${parent.gasSymbol}.`);
      await fundViaParent({
        chain, parent, target: pick, amount: value, gasPrice: await evmGasPrice(parent),
        walletSend: async (c, a, v) => { await switchEvm(evm.info, c); return createWalletClient({ account: evm.address, chain: viemChain(c), transport: custom(evm.info.provider) }).sendTransaction({ to: a, value: v } as never); },
        waitParent: (h) => evmConfirm(parent, h),
        keyClient: (key) => createWalletClient({ account: privateKeyToAccount(key), chain: viemChain(parent), transport: http(parent.rpc) }) as never,
        onStep: (text, hash) => setStep({ text, hash }),
      });
      onDone();
    } catch (e) { setError(e instanceof Error ? e.message.split("\n")[0] : String(e)); } finally { setBusy(false); }
  };
  return (
    <More label={`Bring ${parent.gasSymbol} to ${chain.name}`}>
      <p className="text-[12px] text-mut">{chain.name} has no bridge your wallet can sign for directly. Your wallet sends {parent.gasSymbol} on {parent.name} to one of your generated wallets, and that wallet deposits it into {chain.name} at the same address. It can then pay everyone.</p>
      {!evm && evmConnect()}
      <Field label="To wallet">
        <select className="input" value={pick?.address ?? ""} onChange={(e) => setTo(e.target.value)}>
          {wallets.map((x) => <option key={x.address} value={x.address}>{x.label} · {short(x.address)}</option>)}
        </select>
      </Field>
      <Field label={`Amount (${parent.gasSymbol})`} hint="Plus a little for the deposit's gas, sent along with it."><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      <button type="button" className="btn-ghost w-full" disabled={busy || !evm || !pick} onClick={() => void run()}>{busy ? "Working…" : `Bring ${amount || "0"} ${parent.gasSymbol} to ${chain.name}`}</button>
      {step && <p className="text-[12px] text-mut">{step.text} {step.hash && <a className="text-acc underline" href={txLink(parent, step.hash)} target="_blank" rel="noreferrer">view ↗</a>}</p>}
      <Problem text={error} />
    </More>
  );
}
