"use client";
// Owner card: deploy the tab-closed TWAP contract (UniTwapExecutor) from the owner's own wallet, then the exact steps that
// turn the feature on (it stays dark until NEXT_PUBLIC_TWAP_EXECUTOR_ARC is set and the site rebuilt) and the keeper's
// state (TWAP_KEEPER_KEY: a gas-only key, absent = off). The contract has no owner and holds nothing between slices.
import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, switchChain } from "wagmi/actions";
import { formatUnits, isAddress, getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { TWAP_EXEC_CHAIN_ID, TWAP_EXEC_ROUTER, PERMIT2_ADDRESS, twapExecutorAddress } from "@/lib/twapExecutor";
import { checkTwapExecutor, deployTwapExecutor, TWAP_EXECUTOR_DEPLOY_GAS } from "@/lib/client/twapExecutorDeploy";

type Report = { executor: Address | null; key: "none" | "invalid" | "ok"; keeper: Address | null; gasWei: string | null; open: number; lastTickAt: number; lastError: string | null; sent: number };
const EXPLORER = getChain("arc-mainnet").explorer;
const LS = "unipad:twap-executor-deployed";

export function DeployTwapExecutor() {
  const { isConnected } = useAccount();
  const toast = useToast();
  const live = twapExecutorAddress();
  const [deployed, setDeployed] = useState<Address | null>(null);
  const [ok, setOk] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [rep, setRep] = useState<Report | null>(null);
  useEffect(() => {
    try { const a = localStorage.getItem(LS); if (a && isAddress(a)) setDeployed(getAddress(a)); } catch { /* private window */ }
    void fetch(withBase("/api/twap/onchain/keeper"), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then(setRep).catch(() => {});
  }, []);
  const shown = live ?? deployed;
  useEffect(() => { if (shown) void checkTwapExecutor(shown).then(setOk); }, [shown]);

  async function deploy() {
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== TWAP_EXEC_CHAIN_ID) await switchChain(wagmiConfig, { chainId: TWAP_EXEC_CHAIN_ID });
      const at = await deployTwapExecutor();
      setDeployed(at);
      try { localStorage.setItem(LS, at); } catch { /* fine */ }
      toast({ kind: "ok", text: `TWAP contract deployed at ${at}` });
    } catch (e) {
      toast({ kind: "err", text: String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 160) });
    } finally { setBusy(false); }
  }

  const gasUsdc = rep?.gasWei ? Number(formatUnits(BigInt(rep.gasWei), 18)) : null;
  return (
    <section className="card space-y-3 p-4" aria-label="Tab-closed TWAP">
      <h2 className="text-[15px] font-bold text-white">Tab-closed TWAP (Arc)</h2>
      <p className="text-[12px] text-mut">
        Lets a trader sign one TWAP order that runs with their tab closed. The contract pulls one slice at a time from the trader&apos;s
        wallet and checks every slice on chain: its turn, its time window, its size and the price limit, all fees included. It has no
        owner, admin, upgrade or pause, and holds nothing between slices. UniPad&apos;s keeper only pays gas. Reviewed with 30 forge
        tests, including 16 attack repros and an Arc mainnet fork run on the real route.
      </p>
      <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
        <div className="flex justify-between gap-2"><span className="text-mut">Deploy cost</span><b>{TWAP_EXECUTOR_DEPLOY_GAS.toLocaleString()} gas, about 0.04 USDC at 22 gwei</b></div>
        <div className="flex justify-between gap-2"><span className="text-mut">Constructor</span><b className="font-mono text-[11px]">router {TWAP_EXEC_ROUTER.slice(0, 8)}…, Permit2 {PERMIT2_ADDRESS.slice(0, 8)}…</b></div>
        <div className="flex justify-between gap-2"><span className="text-mut">Keeper gas</span><b>about 0.01 USDC per slice (the trader pays a 0.1% keeper fee per slice)</b></div>
      </div>

      {shown ? (
        <p className="text-[12px]">
          Contract: <a className="font-mono text-acc hover:underline" href={`${EXPLORER}/address/${shown}`} target="_blank" rel="noreferrer">{shown}</a>{" "}
          {ok === true ? <span className="text-acc">checked: right router and Permit2</span> : ok === false ? <span className="text-danger">not a matching TWAP contract</span> : null}
          {live ? " · live on the site" : " · not live yet"}
        </p>
      ) : !isConnected ? <ConnectWallet fullWidth /> : (
        <button type="button" className="btn-primary btn-lg w-full" disabled={busy} onClick={() => void deploy()}>{busy ? "Deploying…" : "Deploy the TWAP contract from my wallet"}</button>
      )}

      <ol className="list-decimal space-y-1 pl-5 text-[12px] text-mut">
        <li className={shown ? "line-through" : ""}>Deploy above, from your wallet on Arc (about 0.04 USDC of gas).</li>
        <li className={live ? "line-through" : ""}>Send the contract address to the build session, which sets <code>NEXT_PUBLIC_TWAP_EXECUTOR_ARC</code> and redeploys. The site shows the option only after that.</li>
        <li className={rep?.key === "ok" ? "line-through" : ""}>Make a fresh wallet that holds gas only. Set it on the server with <code>fly secrets set TWAP_KEEPER_KEY=0x…</code>. With no key the keeper is off and orders wait.</li>
        <li>Send the keeper wallet about 2 USDC of Arc gas (around 200 slices). It never holds anyone&apos;s funds.</li>
      </ol>

      {rep && (
        <div className="space-y-0.5 rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px]">
          <div className="flex justify-between gap-2"><span className="text-mut">Keeper key</span><b>{rep.key === "ok" ? "set" : rep.key === "invalid" ? "set but not a valid key" : "not set (off)"}</b></div>
          {rep.keeper && <div className="flex justify-between gap-2"><span className="text-mut">Keeper wallet</span><a className="font-mono text-[11px] text-acc hover:underline" href={`${EXPLORER}/address/${rep.keeper}`} target="_blank" rel="noreferrer">{rep.keeper}</a></div>}
          {gasUsdc != null && <div className="flex justify-between gap-2"><span className="text-mut">Keeper gas</span><b className={gasUsdc < 0.1 ? "text-warn" : ""}>{gasUsdc.toFixed(4)} USDC</b></div>}
          <div className="flex justify-between gap-2"><span className="text-mut">Open orders</span><b>{rep.open}</b></div>
          {rep.lastError && <div className="flex justify-between gap-2"><span className="text-mut">Last error</span><b className="text-warn">{rep.lastError}</b></div>}
        </div>
      )}
    </section>
  );
}
