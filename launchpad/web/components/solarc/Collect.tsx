"use client";
// "Collect": one click empties the selected (or all) generated wallets back into your main wallet. Shows what comes
// back before anything is signed, and what actually arrived after (your wallet's balance, read before and after).
import { useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import type { Address as SolAddress } from "@solana/kit";
import { WITHIN_CHAINS, bulkChain, txLink } from "@/lib/bulk/chains";
import { evmBalances } from "@/lib/client/bulk";
import { solBalances, type MidWallet } from "@/lib/client/solarc";
import { evmCollect, evmCollectPlan, solCollect, solCollectPlan, type EvmCollectPlan, type SolCollectPlan } from "@/lib/client/collect";
import { usdcText } from "@/lib/solarc/plan";
import { Field, Problem, Receipt, short } from "./ui";
import { ChainPicker } from "./ChainPicker";
import { recipientBlockReason } from "@/lib/recipientSafety";
import { RecipientCheck } from "@/components/RecipientCheck";

const sol = (l: bigint) => (Number(l) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 6 });
const coin = (w: bigint) => (Number(w) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 6 });
const errText = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e));
const EVM_CHAINS = WITHIN_CHAINS.filter((c) => c.family === "evm");

export function Collect({ kind, owner, mids, gens, onDone }: {
  kind: "sol" | "evm"; owner: string | null; mids: readonly MidWallet[]; gens: ReadonlyArray<{ address: Address; key: Hex }>; onDone: () => void;
}) {
  const [chainKey, setChainKey] = useState("arc");
  const [to, setTo] = useState("");
  const [solPlan, setSolPlan] = useState<SolCollectPlan | null>(null);
  const [evmPlan, setEvmPlan] = useState<EvmCollectPlan | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ text: string; links: Array<{ label: string; href: string }>; failed: string[] } | null>(null);
  const chain = bulkChain(chainKey);
  const reset = () => { setSolPlan(null); setEvmPlan(null); setResult(null); setError(""); };

  const preview = async () => {
    reset(); setBusy("preview");
    try {
      if (kind === "sol") {
        if (!owner) throw new Error("Connect your Solana wallet first.");
        setSolPlan(await solCollectPlan(mids, owner as SolAddress));
      } else {
        if (!isAddress(to)) throw new Error("Paste the EVM address to collect into (your MetaMask, Rabby…).");
        { const blocked = recipientBlockReason(to); if (blocked) throw new Error(blocked); }
        setEvmPlan(await evmCollectPlan(chain, gens, to as Address));
      }
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  const run = async () => {
    setBusy("run"); setError("");
    const links: Array<{ label: string; href: string }> = [], failed: string[] = [];
    try {
      if (kind === "sol" && solPlan) {
        const before = await solBalances(solPlan.to);
        await solCollect(solPlan, (g, sig, err) => {
          if (sig) links.push({ label: `${g.length} wallet${g.length === 1 ? "" : "s"}`, href: `https://solscan.io/tx/${sig}` });
          if (err) failed.push(`${g.map((w) => short(w.mid.address)).join(", ")}: ${err}`);
        });
        const after = await solBalances(solPlan.to);
        const dSol = (after.lamports ?? 0n) - (before.lamports ?? 0n), dUsdc = (after.usdc ?? 0n) - (before.usdc ?? 0n);
        setResult({ text: `Arrived in your wallet: ${sol(dSol)} SOL${dUsdc > 0n ? ` and ${usdcText(dUsdc)} USDC` : ""}.`, links, failed });
      } else if (kind === "evm" && evmPlan) {
        const before = (await evmBalances(evmPlan.chain, [evmPlan.to])).get(evmPlan.to.toLowerCase());
        await evmCollect(evmPlan, (w, hashes, err) => {
          for (const h of hashes) links.push({ label: short(w.address), href: txLink(evmPlan.chain, h) });
          if (err) failed.push(`${short(w.address)}: ${err}`);
        });
        const after = (await evmBalances(evmPlan.chain, [evmPlan.to])).get(evmPlan.to.toLowerCase());
        const dGas = (after?.gas ?? 0n) - (before?.gas ?? 0n), dUsdc = (after?.usdc ?? 0n) - (before?.usdc ?? 0n);
        setResult({ text: `Arrived at ${short(evmPlan.to)}: ${coin(dGas)} ${evmPlan.chain.gasSymbol}${!evmPlan.chain.gasInUsdc && dUsdc > 0n ? ` and ${usdcText(dUsdc)} USDC` : ""} (transfers still confirming may add more).`, links, failed });
      }
    } catch (e) { setError(errText(e)); } finally { setBusy(""); setSolPlan(null); setEvmPlan(null); onDone(); }
  };

  const count = kind === "sol" ? mids.length : gens.length;
  const solSwept = solPlan ? solPlan.groups.flat().length : 0;
  const evmOk = evmPlan ? evmPlan.wallets.filter((w) => w.ok) : [];
  return (
    <div className="space-y-3 rounded-xl border border-white/[0.08] bg-white/[0.015] p-3.5">
      <div>
        <div className="text-[14px] font-semibold text-fg">Collect everything back</div>
        <p className="text-[12px] text-mut">{kind === "sol"
          ? `Empties ${count} Solana wallet${count === 1 ? "" : "s"} into your wallet: USDC, the USDC-account deposits and every last lamport. No wallet prompt.`
          : `Empties ${count} EVM wallet${count === 1 ? "" : "s"} on one chain into your address: USDC, then the gas coin.`}</p>
      </div>
      {kind === "evm" && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <ChainPicker label="Chain" value={chainKey} onChange={(k) => { setChainKey(k); reset(); }} chains={EVM_CHAINS} />
          <Field label="Collect into"><input className="input font-mono text-[12px]" value={to} onChange={(e) => { setTo(e.target.value.trim()); reset(); }} placeholder="0x… your address" /></Field>
          {chain.chainId ? <RecipientCheck addresses={[to]} chainId={chain.chainId} /> : null}
        </div>
      )}
      {!solPlan && !evmPlan && <button type="button" className="btn-ghost w-full" disabled={!!busy || !count} onClick={() => void preview()}>{busy === "preview" ? "Reading wallets…" : "See what comes back"}</button>}
      {solPlan && (
        <Receipt
          lines={[
            ["Wallets emptied", `${solSwept}${solPlan.skipped ? ` (${solPlan.skipped} can't pay a fee)` : ""}`],
            ["USDC-account deposits back", `${sol(solPlan.deposits)} SOL`],
            ["Network fees", `${sol(solPlan.fees)} SOL (${solPlan.groups.length} transaction${solPlan.groups.length === 1 ? "" : "s"})`],
            ...(solPlan.usdc > 0n ? [["USDC back", `${usdcText(solPlan.usdc)} USDC`] as [string, string]] : []),
          ]}
          total={["You get back", `${sol(solPlan.sol)} SOL`]}
          notes={[`Into ${short(solPlan.to)}. Every emptied wallet ends at exactly 0.`]}
          problems={solSwept ? [] : ["Nothing to collect: these wallets are already empty."]}
          action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || !solSwept} onClick={() => void run()}>{busy === "run" ? "Collecting…" : `Collect ${sol(solPlan.sol)} SOL`}</button>} />
      )}
      {evmPlan && (
        <Receipt
          lines={[
            ["Wallets emptied", `${evmOk.length} of ${evmPlan.wallets.length} on ${evmPlan.chain.name}`],
            ...(!evmPlan.chain.gasInUsdc && evmPlan.usdc > 0n ? [["USDC back", `${usdcText(evmPlan.usdc)} USDC`] as [string, string]] : []),
          ]}
          total={["You get back", `${coin(evmPlan.gasBack)} ${evmPlan.chain.gasSymbol}${!evmPlan.chain.gasInUsdc && evmPlan.usdc > 0n ? ` + ${usdcText(evmPlan.usdc)} USDC` : ""}`]}
          notes={[`Fees already taken out. Into ${short(evmPlan.to)}.`, ...evmPlan.wallets.filter((w) => !w.ok && w.why !== "nothing worth more than the fee").slice(0, 3).map((w) => `${short(w.address)}: ${w.why}`)]}
          problems={evmOk.length ? [] : ["Nothing worth collecting on this chain."]}
          action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || !evmOk.length} onClick={() => void run()}>{busy === "run" ? "Collecting…" : "Collect"}</button>} />
      )}
      {result && (
        <div className="space-y-1.5 rounded-lg border border-up/30 bg-up/5 p-3 text-[13px] text-fg">
          <p className="font-semibold">{result.text}</p>
          {result.links.length > 0 && <p className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]">{result.links.slice(0, 30).map((l, i) => <a key={i} className="text-acc hover:underline" href={l.href} target="_blank" rel="noreferrer">{l.label}</a>)}</p>}
          {result.failed.map((f) => <p key={f} className="text-[12px] text-danger">{f}</p>)}
        </div>
      )}
      <Problem text={error} />
    </div>
  );
}
