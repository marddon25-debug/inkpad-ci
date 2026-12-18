"use client";
// Owner-only cards: deploy an Arc bundle contract in the browser (the owner's own wallet signs the
// contract-creation tx — no server-held key), then register its address owner-signed so the bundle
// UIs pick it up with NO redeploy. Shows the current address once set.
//   ArcBundleFunder     — ONE tx pays the fee + funds every wallet; each wallet then buys ITSELF.
//   ArcBundleBuyRouter  — ONE tx buys + disperses (the connected wallet pays; used by Fund & buy).
//   ArcBundleTradeRouter — ONE tx buys or sells for every bundle wallet from its own funds.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, readContract, signMessage, switchChain } from "wagmi/actions";
import { getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { deployBundleRouter } from "@/lib/client/bundleRouterDeploy";
import { deployBundleFunder } from "@/lib/client/bundleFunderDeploy";
import { deployBundleTrader } from "@/lib/client/bundleTraderDeploy";
import { deployBundleSwap } from "@/lib/client/bundleSwapDeploy";
import { deployUniRouter, UNI_ROUTER_DEPLOY_ABI, UNI_ROUTER_VERSION } from "@/lib/client/uniRouterDeploy";
import { deployUniBook, deployUniPoolHook } from "@/lib/client/unipoolDeploy";
import { getArcContracts, getUniPool } from "@/lib/client/arcContractsClient";
import { deployPairBuyer } from "@/lib/client/pairBuyerDeploy";
import { arcContractMessage, type ArcContractKind } from "@/lib/arcContracts";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";

const EXPLORER = getChain("arc-mainnet").explorer;

const SPECS: Record<Exclude<ArcContractKind, "arc-pair-launcher" | "arc-clean-launcher">, { title: string; field: "bundleRouter" | "bundleFunder" | "bundleTrader" | "bundleSwap" | "uniRouter" | "unipoolHook" | "unibook" | "pairBuyer"; label: string; body: string; deploy: (a: Address) => Promise<Address>;
  /** A newer version exists for the registered contract: offer to deploy it (the new address replaces the old one). */
  upgrade?: { check: (registered: Address) => Promise<boolean>; label: string; note: string } }> = {
  "arc-unipool-hook": {
    title: "UniPool (our own v4 pools, fees you set)",
    field: "unipoolHook",
    label: "UniPool hook",
    body: "Deploys the UniPool hook on Arc from your own wallet (its address is mined in your browser so it carries the hook's permissions). Anyone can then create a pool with its own LP fee, platform share and owner share, each from zero, changeable any time: the pool owner sets the LP fee and their share, you (admin) set everything. New pools start with a 0.05% platform share. Fees accrue in the hook and are claimed to the fee wallet.",
    deploy: deployUniPoolHook,
  },
  "arc-pair-buyer": {
    title: "One-signature pair buys (PairBuyIntent)",
    field: "pairBuyer",
    label: "Pair buyer",
    body: "Deploys the PairBuyIntentFactory on Arc from your own wallet, wired to the registered pair launcher (register that first). A USDC buy of a token paired with a Uni stock then takes ONE signature: the instant desk delivers the stock to an address that can only buy that token for that buyer (or hand the stock back if the buy can't fill), and the delivery runs the buy. A keeper (its own key) runs each buy and is paid 0.10% of the delivered stock for gas (capped at 0.50% in the contract), so buyers never sign twice. No owner, no admin, nothing held between buys.",
    deploy: async (a: Address) => {
      const { pairLauncher } = await getArcContracts(true);
      if (!/^0x[0-9a-fA-F]{40}$/.test(pairLauncher)) throw new Error("Register the pair launcher first.");
      // the keeper (its own key, a Fly secret) that runs each buy; it is paid 0.10% of the delivered stock as gas
      // The pair-buyer keeper (its key is only the Fly secret PAIR_BUYER_KEEPER_KEY); the env var overrides it.
      const keeper = (process.env.NEXT_PUBLIC_PAIR_BUYER_KEEPER ?? "").trim() || "0x27BAC4E5f2eFa6a2201D624B8846f820675E6527";
      if (!/^0x[0-9a-fA-F]{40}$/.test(keeper)) throw new Error("Set NEXT_PUBLIC_PAIR_BUYER_KEEPER to the keeper's address first.");
      return deployPairBuyer(a, pairLauncher as Address, keeper as Address);
    },
  },
  "arc-unibook": {
    title: "UniBook (shared, self-running order books)",
    field: "unibook",
    label: "UniBook",
    body: "Deploys the order books for UniPools (register the UniPool hook first). Anyone deposits tokens or USDC into a pool's book and gets shares; the contract lays the buy and sell ladders around the pool's price in the shape the pool owner picks (levels, spread, step, size curve, price bands), with no keeper. Fills earn the depositors the spread; the taker fee is split between depositors, the pool owner and the platform. The router fills the book first when it beats the pool.",
    deploy: async (a: Address) => {
      const { hook } = await getUniPool(true);
      if (!/^0x[0-9a-fA-F]{40}$/.test(hook)) throw new Error("Deploy and register the UniPool hook first.");
      return deployUniBook(a, hook as Address);
    },
  },
  "arc-uni-router": {
    title: "UniRouter (one-tap Quick trade)",
    field: "uniRouter",
    label: "UniRouter",
    body: "Deploys UniPad's own swap router on Arc from your own wallet. Once live, the Quick trade buttons on Arc token pages ($5 / $25 / $100 / $500 buys, 25 / 50 / 100% sells) trade through it: no reads between the tap and your wallet, and 2-18% less gas than Uniswap's Universal Router or today's path. The 0.30% fee goes to the fee wallet. No owner, no admin, the fee is fixed at deploy, and it holds nothing between trades.",
    deploy: deployUniRouter,
    upgrade: {
      // v1 has no VERSION(): anything below 2 is offered the general router
      check: async (a) => {
        const v = await readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a, abi: UNI_ROUTER_DEPLOY_ABI, functionName: "VERSION" }).catch(() => 0n);
        return (v as bigint) < UNI_ROUTER_VERSION;
      },
      label: "Deploy UniRouter v2 (replaces this one)",
      note: "v2 is the general router: every Arc route (UniPad pads, every v4 pool, UniPool + book, and KyberSwap's whole Arc network as a hop) runs through it in one transaction, with exact one-shot approvals. The fee, fee wallet and admin stay the same.",
    },
  },
  "arc-bundle-funder": {
    title: "Bundle funder (one-tx funding)",
    field: "bundleFunder",
    label: "Funder",
    body: "Deploys ArcBundleFunder on Arc from your own wallet. Once live, a bundle is ONE transaction from the user (platform fee + every wallet funded), then each wallet signs its own buy, every wallet is the real on-chain buyer.",
    deploy: deployBundleFunder,
  },
  "arc-bundle-trader": {
    title: "One-tx bundle trading (buy + sell)",
    field: "bundleTrader",
    label: "Trader",
    body: "Deploys ArcBundleTradeRouter on Arc from your own wallet. Once live, a bulk buy or sell from the bundle wallets is ONE transaction: every wallet signs its own order (no popups), one swap fills the whole bundle, and each wallet gets its exact share back. The bundle fee (3%) goes to the fee wallet inside the same transaction. No owner, no admin, holds nothing.",
    deploy: deployBundleTrader,
  },
  "arc-bundle-swap": {
    title: "One-tx bundles for ANY token (other launchpads)",
    field: "bundleSwap",
    label: "Swap router",
    body: "Deploys ArcBundleSwapRouter on Arc from your own wallet. Once live, a bulk buy or sell of a token from another launchpad (Argus, Peach, any Arc pool) is ONE transaction: every wallet signs its order, one KyberSwap swap fills the whole bundle, and each wallet gets its exact share. The bundle fee goes to the fee wallet in the same transaction. No owner, no admin, holds nothing; it can only ever call the KyberSwap router.",
    deploy: deployBundleSwap,
  },
  "arc-bundle-router": {
    title: "One-tx bundle router",
    field: "bundleRouter",
    label: "Router",
    body: "ArcBundleBuyRouter: Fund & buy in ONE transaction - your wallet pays, one swap buys for the whole bundle and every wallet receives its tokens plus gas.",
    deploy: deployBundleRouter,
  },
};

export function DeployArcContract({ kind }: { kind: Exclude<ArcContractKind, "arc-pair-launcher" | "arc-clean-launcher"> }) {
  const spec = SPECS[kind];
  const { isConnected } = useAccount();
  const toast = useToast();
  const [addr, setAddr] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    setOutdated(false);
    if (!addr || !spec.upgrade) return;
    let dead = false;
    spec.upgrade.check(getAddress(addr)).then((o) => { if (!dead) setOutdated(o); }).catch(() => {});
    return () => { dead = true; };
  }, [addr, spec]);

  const load = useCallback(() => {
    fetch(withBase(`/api/arc/contracts?_=${Date.now()}`), { cache: "no-store" }).then((r) => r.json())
      .then((d) => { setAddr(d?.[spec.field] || ""); setLoaded(true); }).catch(() => setLoaded(true));
  }, [spec.field]);
  useEffect(load, [load]);

  const deploy = useCallback(async () => {
    const acct = getAccount(wagmiConfig).address;
    if (!acct) return;
    setBusy(true);
    try {
      if (getAccount(wagmiConfig).chainId !== ARC_MAINNET_CHAIN_ID) await switchChain(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID });
      const address = await spec.deploy(getAddress(acct));
      // Register the address, owner-signed, so the app picks it up with no redeploy.
      const at = Date.now();
      const signature = await signMessage(wagmiConfig, { account: getAddress(acct), message: arcContractMessage({ address, at, kind }) });
      const res = await fetch(withBase("/api/arc/contracts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, address, at, signature }) });
      const d = await res.json();
      if (!res.ok) throw new Error(d?.error || "Could not register the address.");
      setAddr(d[spec.field] || address);
      toast({ kind: "ok", text: `${spec.label} deployed & live` });
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 160) ?? "Deploy failed." });
    } finally { setBusy(false); }
  }, [kind, spec, toast]);

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">{spec.title}</h3>
        {addr && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Live</span>}
      </div>
      <p className="mb-3 text-[12px] leading-relaxed text-mut">{spec.body}</p>
      {!loaded ? (
        <p className="text-[12px] text-mut">Checking…</p>
      ) : addr ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2 text-[12px]">
          <span className="text-mut">{spec.label}</span>
          <span className="font-mono text-fg">{shortAddr(addr)}</span>
          {EXPLORER && <a href={`${EXPLORER}/address/${addr}`} target="_blank" rel="noreferrer" className="text-acc hover:underline">explorer ↗</a>}
          {outdated && spec.upgrade && (
            <div className="mt-2 w-full space-y-2">
              <p className="text-[12px] text-acc">{spec.upgrade.note}</p>
              {isConnected ? (
                <button type="button" disabled={busy} onClick={deploy} className="btn btn-primary w-full disabled:opacity-50">
                  {busy ? "Deploying… confirm in your wallet" : spec.upgrade.label}
                </button>
              ) : <ConnectWallet />}
            </div>
          )}
        </div>
      ) : !isConnected ? (
        <ConnectWallet />
      ) : (
        <button type="button" disabled={busy} onClick={deploy} className="btn btn-primary w-full disabled:opacity-50">
          {busy ? "Deploying… confirm in your wallet" : `Deploy ${spec.label.toLowerCase()}`}
        </button>
      )}
    </div>
  );
}

/** Kept for the owner page's existing import: the funder first (the live bundle path), then the router. */
export function DeployBundleRouter() {
  return (
    <>
      <DeployArcContract kind="arc-uni-router" />
      <DeployArcContract kind="arc-unipool-hook" />
      <DeployArcContract kind="arc-unibook" />
      <DeployArcContract kind="arc-pair-buyer" />
      <DeployArcContract kind="arc-bundle-trader" />
      <DeployArcContract kind="arc-bundle-swap" />
      <DeployArcContract kind="arc-bundle-funder" />
      <DeployArcContract kind="arc-bundle-router" />
    </>
  );
}
