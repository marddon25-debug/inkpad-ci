"use client";

// Pad v3.2 (2026-10-16): the token page's disclosure of the ON-CHAIN fees - what every trade of
// this token pays, on any app. Renders only for a token whose pad runs v3.2 code; everything is
// read live from the token and its pad, nothing is assumed.
import { useEffect, useState } from "react";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { getAddress, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { onchainFeeDisclosure, padV32 } from "@/lib/client/padFee";
import { venueHookOf } from "@/lib/client/v4Venue";
import { LearnMore } from "@/components/LearnMore";
import { PadFeeFlow } from "@/components/fees/FeeFlowPanel";
import { feeRouterCandidate, readFeeRouter } from "@/lib/client/feeRouter";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { resolveArcTokenFees, type ArcResolvedFees } from "@/lib/arcFeeResolver";
import { type Abi } from "viem";

const tokenAbi = [
  { type: "function", name: "launchpad", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "platformFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "baseTaxBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "currentTaxBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "pair", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
const padAbi = [{ type: "function", name: "router", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;

type Fees = { platform: number; base: number; current: number; v4: boolean; routed: boolean };

/** `fotPanel` (the fee-on-transfer explainer) is shown for every token EXCEPT a v3.2 token on a Uniswap-v4
 *  venue, which is a plain ERC-20 there (the pool's hook charges, the token does not). */
export function OnchainFeePanel({ chainKey, token, dex, fotPanel }: { chainKey: string; token: string; dex?: string; fotPanel?: React.ReactNode }) {
  const [f, setF] = useState<Fees | null>(null);
  useEffect(() => {
    let live = true;
    setF(null);
    const cfg = getChain(chainKey);
    if (cfg.kind === "move") return;
    (async () => {
      const t = getAddress(token) as Address;
      const read = (fn: "launchpad" | "platformFeeBps" | "baseTaxBps" | "currentTaxBps" | "pair") =>
        readContract(wagmiConfig, { chainId: cfg.chainId, address: t, abi: tokenAbi, functionName: fn });
      const pad = (await read("launchpad")) as Address;
      if (!(await padV32(cfg.chainId, pad)).v32) return;
      const [p, b, c, pair, router] = await Promise.all([
        read("platformFeeBps"), read("baseTaxBps"), read("currentTaxBps"), read("pair"),
        readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: padAbi, functionName: "router" }),
      ]);
      const hook = router && (router as string) !== "0x0000000000000000000000000000000000000000" ? await venueHookOf(cfg.chainId, router as Address) : null;
      const v4 = !!hook && (pair as string).toLowerCase() === hook.toLowerCase();
      // A PadFeeRouter on this chain: the app fee is taken inside the trade, curve trades included.
      const fr = await feeRouterCandidate(cfg, "curve", router && (router as string) !== "0x0000000000000000000000000000000000000000" ? (router as Address) : null).catch(() => null);
      const routed = !!fr && !!(await readFeeRouter(cfg.chainId, fr));
      if (live) setF({ platform: Number(p), base: Number(b), current: Number(c), v4, routed });
    })().catch(() => {});
    return () => { live = false; };
  }, [chainKey, token]);

  if (!f) return <>{fotPanel}</>;
  const pct = (b: number) => `${(b / 100).toFixed(b % 100 === 0 ? 0 : 2)}%`;
  return (
    <>
    <PadFeeFlow chain={chainKey} token={token} platformBps={f.platform} creatorBps={f.base} />
    {f.current > f.base && <p className="-mt-1 px-1 text-xs text-warn">Launch premium {pct(f.current)} now (falls to the base rate)</p>}
    {!f.v4 && fotPanel}
    </>
  );
}

const PCT = (b: number) => `${(b / 100).toFixed(b % 100 === 0 ? 0 : 2)}%`;

/** Arc dynamic-fee launcher tokens: the LIVE buy/sell fee a trade pays, read with
 *  resolveArcTokenFees so a DYN token shows "Buy X% · Sell Y%" and a legacy/symmetric one shows a
 *  single fee - and a later platform-fee lowering is reflected, since the hook (not the launch
 *  event) is read. Rendered only behind NEXT_PUBLIC_ARC_DYN_FEE; throws are swallowed to nothing. */
const HOLDERS_ABI = [
  { type: "function", name: "vaultOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "holdersBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

export function ArcDynFeePanel({ token }: { token: string }) {
  const [r, setR] = useState<ArcResolvedFees | null>(null);
  const [holders, setHolders] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    setR(null);
    const read = (args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) =>
      readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: args.address, abi: args.abi, functionName: args.functionName, args: args.args });
    resolveArcTokenFees(read, getAddress(token) as Address)
      .then((res) => { if (live) setR(res); })
      .catch(() => { if (live) setR(null); });
    // Holders' share of the creator tax, from the token's dividend vault (launcher.vaultOf).
    (async () => {
      try {
        // The token's OWN launcher (AS or Dyn), resolved by getLaunch(token) — never one hardcoded address.
        const [{ resolveArcTokenLauncher }, { arcLaunchersFor }] = await Promise.all([import("@/lib/arcLaunchers"), import("@/lib/chains")]);
        const owner = await resolveArcTokenLauncher(read, token, arcLaunchersFor(getChain("arc-mainnet")));
        if (!owner) return;
        const launcher = owner.launcher;
        const vault = (await read({ address: launcher, abi: HOLDERS_ABI as Abi, functionName: "vaultOf", args: [getAddress(token)] })) as Address;
        if (!vault || /^0x0{40}$/i.test(vault)) return;
        const bps = (await read({ address: vault, abi: HOLDERS_ABI as Abi, functionName: "holdersBps", args: [] })) as number;
        if (live) setHolders(Number(bps));
      } catch { /* unread: the row is simply not shown */ }
    })();
    return () => { live = false; };
  }, [token]);

  if (!r) return null;
  // Public: the creator tax (and the holders' share of it, from the token's dividend vault) plus the
  // total a trade pays per side. The platform's own split is shown only on the owner/admin dashboards.
  const cBuy = r.live?.creatorBuyBps ?? r.creatorBps ?? 0;
  const cSell = r.live?.creatorSellBps ?? r.creatorBps ?? 0;
  const tBuy = r.buyBps ?? r.feeBps ?? 0;
  const tSell = r.sellBps ?? r.feeBps ?? 0;
  return (
    <div className="glass p-4 text-sm">
      <div className="label mb-2">Fees</div>
      <div className="space-y-1 text-[13px]">
        <div className="flex justify-between"><span className="text-mut">Creator tax</span><span className="font-mono tabular-nums text-fg">Buy {PCT(cBuy)} · Sell {PCT(cSell)}</span></div>
        {holders !== null && holders > 0 && (cBuy > 0 || cSell > 0) && (
          <div className="flex justify-between"><span className="text-mut">To holders (dividends)</span><span className="font-mono tabular-nums text-up">{PCT(holders)} of the tax</span></div>
        )}
        <div className="flex justify-between border-t border-white/[0.06] pt-1"><span className="text-mut">Total per trade</span><span className="font-mono tabular-nums text-fg">Buy {PCT(tBuy)} · Sell {PCT(tSell)}</span></div>
      </div>
    </div>
  );
}
