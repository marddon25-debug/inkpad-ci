"use client";
// The chained route's second signature: once the USDC from Starknet has landed in the user's wallet on the destination
// chain, swap it into the coin they picked, in that wallet, through the chain's own router (Relay / KyberSwap / LI.FI
// on EVM, Jupiter on Solana). It sells only what arrived (never more than the plan said), and if it fails or is skipped
// the USDC simply stays in that wallet: the card says exactly where.
import { useState } from "react";
import { useAccount } from "wagmi";
import { Check, ExternalLink } from "@/components/icons";
import { WalletButton } from "@/components/wallet/WalletButton";
import { walletError } from "@/lib/client/walletError";
import { withBase } from "@/lib/basePath";
import { postJson } from "@/lib/client/starknetTx";
import { allowance, approveData, ensureChain, preflight, tokenBalance, waitReceipt, withGasRoom } from "@/lib/client/evmSend";
import { solanaSendTx } from "@/lib/client/communityWallets";
import { useHubSolana } from "@/lib/client/hubSolana";
import { rawToDecimal, swapInput } from "@/lib/starknet/bridgeCoins";

export interface OutSecond { provider: string; chainId: number; type: "evm" | "solana"; fromToken: string; fromSymbol: string; fromDecimals: number; fromRaw: string; toToken: string; toSymbol: string; toDecimals: number; chain: string; native: string; rpcs: string[]; explorerTx: string }

type EvmLeg = { provider?: string; approval: { token: string; spender: string; amount: string } | null; txs: { to: string; data: string; value: string; chainId: number }[]; track: string; toAmount: string; toAmountMin: string; toDecimals: number };
type SolLeg = { provider?: string; tx: string; track: string; toAmount: string; toAmountMin: string; toDecimals: number };
type State = { phase: "idle" | "busy" | "done" | "failed"; text?: string; hash?: string; received?: string };

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** The arrived USDC on Solana (the destination wallet's token accounts for that mint), or null when unreadable. */
async function solBalance(owner: string, mint: string): Promise<bigint | null> {
  try {
    const r = await fetch("https://solana-rpc.publicnode.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { mint }, { encoding: "jsonParsed" }] }), signal: AbortSignal.timeout(8000) });
    const j = (await r.json()) as { result?: { value?: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] } };
    if (!j.result?.value) return null;
    return j.result.value.reduce((a, v) => a + BigInt(v.account.data.parsed.info.tokenAmount.amount), 0n);
  } catch {
    return null;
  }
}

export function BridgeSecondLeg({ second, destAddress, onDone }: { second: OutSecond; destAddress: string; onDone?: () => void }) {
  const evm = useAccount();
  // the shared store's Solana connection (lib/client/hubSolana.ts): one disconnect anywhere drops it here too
  const { sol, solWallets, connectSol } = useHubSolana();
  const [st, setSt] = useState<State>({ phase: "idle" });

  const owner = second.type === "evm" ? evm.address : sol?.address;
  const same = !!owner && owner.toLowerCase() === destAddress.toLowerCase();
  const where = `${second.fromSymbol} stays at ${short(destAddress)} on ${second.chain}`;

  async function until(provider: string, id: string): Promise<string | null> {
    for (let k = 0; k < 200; k++) {
      const s = await fetch(withBase(`/api/starknet/route?srcStatus=${encodeURIComponent(id)}&provider=${provider}&from=${second.chainId}&to=${second.chainId}`)).then((r) => r.json()).catch(() => null);
      if (s?.status === "DONE") return s.received ?? null;
      if (s?.status === "FAILED") throw new Error("the swap failed");
      await new Promise((res) => setTimeout(res, 3000));
    }
    throw new Error("the swap is still confirming - check your wallet's activity");
  }

  async function go() {
    if (!owner || !same || st.phase === "busy") return;
    setSt({ phase: "busy", text: "Reading what arrived…" });
    try {
      const planned = BigInt(second.fromRaw);
      const base = { provider: second.provider, fromChainId: second.chainId, toChainId: second.chainId, fromToken: second.fromToken, toToken: second.toToken, toDecimals: second.toDecimals };
      if (second.type === "solana") {
        const amt = swapInput(planned, null, await solBalance(owner, second.fromToken)) || planned;
        const leg = await postJson<SolLeg>("/api/starknet/route", { src: { ...base, fromAmount: amt.toString(), solanaAddress: owner } });
        setSt({ phase: "busy", text: "Confirm the swap in your Solana wallet" });
        const sig = await solanaSendTx(sol!, leg.tx);
        setSt({ phase: "busy", text: "Confirming…", hash: sig });
        const got = await until(leg.provider ?? second.provider, sig);
        setSt({ phase: "done", hash: sig, received: got ?? leg.toAmountMin });
        onDone?.();
        return;
      }
      const p = await ensureChain(evm.connector as never, { chainId: second.chainId, name: second.chain, native: second.native, rpcUrls: second.rpcs, explorerTx: second.explorerTx });
      const amt = swapInput(planned, null, await tokenBalance(p, second.fromToken, owner).catch(() => null));
      if (amt <= 0n) throw new Error(`no ${second.fromSymbol} has arrived in this wallet yet`);
      const leg = await postJson<EvmLeg>("/api/starknet/route", { src: { ...base, fromAmount: amt.toString(), evmAddress: owner } });
      if (leg.approval) {
        const cur = await allowance(p, leg.approval.token, owner, leg.approval.spender);
        if (cur < BigInt(leg.approval.amount)) {
          if (cur > 0n) {
            setSt({ phase: "busy", text: "Reset the old approval in your wallet" });
            await waitReceipt(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: owner, to: leg.approval.token, data: approveData(leg.approval.spender, 0n), value: "0x0" })] })));
          }
          setSt({ phase: "busy", text: `Approve ${second.fromSymbol} in your wallet` });
          await waitReceipt(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: owner, to: leg.approval.token, data: approveData(leg.approval.spender, BigInt(leg.approval.amount)), value: "0x0" })] })));
        }
      }
      let hash = "";
      for (const t of leg.txs) {
        setSt({ phase: "busy", text: "Checking the price…" });
        await preflight(p, { from: owner, to: t.to, data: t.data, value: t.value }, "swap");
        setSt({ phase: "busy", text: "Confirm the swap in your wallet" });
        const h = String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: owner, to: t.to, data: t.data, value: t.value })] }));
        hash ||= h;
        setSt({ phase: "busy", text: "Confirming…", hash: h });
        await waitReceipt(p, h);
      }
      const got = await until(leg.provider ?? second.provider, leg.track || hash).catch(() => null);
      setSt({ phase: "done", hash, received: got ?? leg.toAmountMin });
      onDone?.();
    } catch (e) {
      const m = walletError(e);
      setSt({ phase: "failed", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled" : m });
    }
  }

  const link = st.hash && second.explorerTx ? second.explorerTx.replace("{0}", st.hash) : second.type === "solana" && st.hash ? `https://solscan.io/tx/${st.hash}` : "";
  return (
    <div className="space-y-2 rounded-xl border border-acc/30 bg-acc/[0.05] p-3 text-center text-xs" data-second-leg>
      <p className="font-semibold">Step 2 of 2: swap {second.fromSymbol} → {second.toSymbol} on {second.chain}</p>
      {st.phase === "done" ? (
        <p className="text-acc"><Check size={13} className="me-1 inline-block align-[-2px]" aria-hidden />Swapped{st.received ? `: ${Number(rawToDecimal(BigInt(st.received), second.toDecimals)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${second.toSymbol}` : ""} in your {second.chain} wallet</p>
      ) : (
        <>
          <p className="text-mut">The {second.fromSymbol} has landed in {short(destAddress)}. Sign the swap there (it sells at most what arrived from this transfer).</p>
          {!owner ? (
            second.type === "evm" ? <WalletButton fullWidth /> : (
              <div className="flex flex-wrap justify-center gap-2">
                {solWallets.length ? solWallets.map((w) => <button key={w.id} type="button" className="btn-ghost btn-sm" onClick={() => void connectSol(w).catch((e) => setSt({ phase: "failed", text: walletError(e) }))}>Connect {w.name}</button>) : <span className="text-warn">Install a Solana wallet (Phantom, Solflare, Backpack) to sign the swap</span>}
              </div>
            )
          ) : !same ? (
            <p className="text-warn">Connect the wallet that received it ({short(destAddress)}); this one is {short(owner)}.</p>
          ) : (
            <button type="button" disabled={st.phase === "busy"} onClick={() => void go()} className="btn btn-primary w-full justify-center disabled:opacity-50">
              {st.phase === "busy" ? st.text : st.phase === "failed" ? "Try the swap again" : `Swap to ${second.toSymbol}`}
            </button>
          )}
          {st.phase === "failed" && <p className="text-danger">{st.text}. Nothing is lost: the {where}.</p>}
          {st.phase !== "failed" && <p className="text-mut">If you skip this, the {where}.</p>}
        </>
      )}
      {link && <a href={link} target="_blank" rel="noreferrer" className="text-acc hover:underline">swap tx<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a>}
    </div>
  );
}
