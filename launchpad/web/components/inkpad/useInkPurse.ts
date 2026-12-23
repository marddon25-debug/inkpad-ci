"use client";
// What the connected wallet has on Ink for trading one token: ETH, wrapped ETH, the token, and what gas costs now. One
// question to the chain for all of it, and the block it speaks of comes with it: after the wallet's own trade the amounts
// are set from its receipt at once, and an answer from before that block changes nothing any more.
import { useCallback, useEffect, useRef, useState } from "react";
import { multicall } from "wagmi/actions";
import { parseAbi, type Address } from "viem";
import { INKPAD } from "@/lib/inkpad/site";
import { WETH } from "@/lib/inkpad/swap/route";
import { wagmiConfig } from "@/lib/wagmi";

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const, EVERY_MS = 12_000;
const HERE = parseAbi(["function getEthBalance(address) view returns (uint256)", "function getBlockNumber() view returns (uint256)", "function getBasefee() view returns (uint256)"]);
const COIN = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface Purse { of: string; eth: bigint; weth: bigint; held: bigint; /** wei a unit of gas */ gas: bigint; block: number }
/** What a landed trade did to it. */
export interface Change { eth: bigint; weth: bigint; held: bigint; block: number }

async function look(token: Address, who: Address): Promise<Purse> {
  const at = { address: MULTICALL3, abi: HERE } as const;
  const [eth, weth, held, block, gas] = await multicall(wagmiConfig, {
    chainId: INKPAD.chainId, allowFailure: false,
    contracts: [
      { ...at, functionName: "getEthBalance", args: [who] }, { address: WETH, abi: COIN, functionName: "balanceOf", args: [who] }, { address: token, abi: COIN, functionName: "balanceOf", args: [who] },
      { ...at, functionName: "getBlockNumber" }, { ...at, functionName: "getBasefee" },
    ],
  });
  return { of: who, eth, weth, held, gas, block: Number(block) };
}

export function useInkPurse(token: Address, who: Address | undefined): { purse: Purse | null; changed: (c: Change) => void; again: () => void } {
  const [purse, setPurse] = useState<Purse | null>(null);
  const from = useRef(0), read = useRef<() => void>(() => {});
  useEffect(() => {
    setPurse(null); from.current = 0;
    if (!who) { read.current = () => {}; return; }
    let dead = false, timer = 0, at = 0;
    const next = (ms: number) => { window.clearTimeout(timer); timer = window.setTimeout(ask, ms); };
    const ask = () => {
      if (document.visibilityState === "hidden") return; // (read again on return)
      at = Date.now();
      look(token, who).then((p) => { if (!dead && p.block >= from.current) setPurse(p); return EVERY_MS; }, () => 2_500).then((ms) => { if (!dead) next(ms); });
    };
    const back = () => { if (document.visibilityState === "visible" && Date.now() - at > 2_000) next(0); };
    read.current = () => next(0);
    ask();
    document.addEventListener("visibilitychange", back); window.addEventListener("focus", back);
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [token, who]);
  const again = useCallback(() => read.current(), []);
  const changed = useCallback((c: Change) => {
    from.current = Math.max(from.current, c.block);
    const plus = (a: bigint, b: bigint) => (a + b > 0n ? a + b : 0n);
    setPurse((p) => (p ? { ...p, eth: plus(p.eth, c.eth), weth: plus(p.weth, c.weth), held: plus(p.held, c.held), block: Math.max(p.block, c.block) } : p));
    window.setTimeout(() => read.current(), 1_200); // (what the gas cost, and whatever else moved)
  }, []);
  return { purse: purse && who && purse.of === who ? purse : null, changed, again };
}
