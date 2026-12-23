"use client";
// What the connected wallet holds, in ETH and USDC, on the other chains this site connects to. Asked when the trade box
// needs it (its "Pay with" list is open, or ETH on Ink does not reach): one request per chain, again every half minute
// while it is needed and the page is looked at, and at once on coming back to it.
import { useEffect, useState } from "react";
import { parseAbi, type Address } from "viem";
import { multicall } from "wagmi/actions";
import { INKPAD } from "@/lib/inkpad/site";
import type { Funds } from "@/lib/inkpad/funds";
import { NATIVE_EVM, originKey, RELAY_ORIGINS, type RelayOrigin } from "@/lib/relayBuy";
import { wagmiConfig } from "@/lib/wagmi";
import { isWalletChainId } from "@/lib/walletChains";

const elsewhere = RELAY_ORIGINS.filter((o) => o.vm === "evm" && o.chainId !== INKPAD.chainId);
/** ETH and USDC on the chains this site's wallet window names: their amounts are shown. */
export const INK_ORIGINS: readonly RelayOrigin[] = elsewhere.filter((o) => isWalletChainId(o.chainId) && (o.symbol === "ETH" || o.symbol === "USDC"));
/** Every other coin Relay takes. */
export const MORE_ORIGINS: readonly RelayOrigin[] = elsewhere.filter((o) => !INK_ORIGINS.includes(o));

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const ABI = parseAbi(["function getEthBalance(address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
const KEEP_MS = 30_000, NONE: Funds = new Map();
let kept: { of: string; tick: unknown; at: number; funds: Funds } | null = null;

async function readFunds(of: Address): Promise<Funds> {
  const out = new Map<string, bigint>();
  await Promise.all([...new Set(INK_ORIGINS.map((o) => o.chainId))].map(async (chainId) => {
    const coins = INK_ORIGINS.filter((o) => o.chainId === chainId);
    const r = await multicall(wagmiConfig, {
      chainId, allowFailure: true,
      contracts: coins.map((o) => (o.currency === NATIVE_EVM ? { address: MULTICALL3, abi: ABI, functionName: "getEthBalance", args: [of] } : { address: o.currency as Address, abi: ABI, functionName: "balanceOf", args: [of] })),
    }).catch(() => []);
    coins.forEach((o, i) => { const x = r[i]; if (x?.status === "success") out.set(originKey(o), x.result as bigint); });
  }));
  return out;
}

/** `tick` changes when a payment went through: what was kept is then read again. */
export function useInkFunds(of: string | undefined, want: boolean, tick: unknown): Funds {
  const [read, setRead] = useState<{ of?: string; funds: Funds }>({ funds: NONE });
  useEffect(() => {
    if (!of || !want) return;
    let dead = false, timer = 0, busy = false;
    const go = async () => {
      if (busy || document.visibilityState !== "visible") return;
      window.clearTimeout(timer);
      const mine = kept && kept.of === of && kept.tick === tick ? kept : null, age = mine ? Date.now() - mine.at : KEEP_MS;
      if (mine) setRead(mine);
      if (age >= KEEP_MS) {
        busy = true;
        const got = await readFunds(of as Address);
        busy = false;
        if (dead) return;
        const funds: Funds = new Map([...(mine?.funds ?? NONE), ...got]); // (a chain that did not answer this time keeps its last figure)
        if (got.size) kept = { of, tick, at: Date.now(), funds };
        setRead({ of, funds });
      }
      timer = window.setTimeout(() => void go(), age < KEEP_MS ? KEEP_MS - age : KEEP_MS);
    };
    const back = () => void go();
    void go();
    document.addEventListener("visibilitychange", back); window.addEventListener("focus", back);
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [of, want, tick]);
  return of && read.of === of ? read.funds : NONE; // (never another wallet's)
}
