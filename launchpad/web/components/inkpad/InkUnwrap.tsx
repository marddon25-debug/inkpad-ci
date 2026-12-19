"use client";
// Wrapped ETH back to ETH.
//
// The pad's contracts trade against wrapped ETH (WETH): a buy wraps what it needs from the wallet's ETH, but a sell
// pays WETH, which a wallet app does not count as ETH. So after the viewer's own trade lands, if the wallet holds any
// WETH, this asks the wallet to unwrap all of it (one confirmation, WETH's own `withdraw`), and whenever WETH sits
// in the wallet it shows the amount with a button to do the same. Nothing is reported as unwrapped before its receipt.
import { useCallback, useEffect, useRef, useState } from "react";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { erc20Abi, formatUnits, parseAbi, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";

const WETH_ABI = parseAbi(["function withdraw(uint256 wad)"]);

export function InkUnwrap({ chainId, weth, owner, tradeTick }: { chainId: number; weth: Address; owner: Address | undefined; tradeTick: number }) {
  const [held, setHeld] = useState<bigint | null>(null);
  const [state, setState] = useState<"" | "asking" | "pending" | "failed">("");
  const busy = useRef(false);

  const read = useCallback(async () => {
    if (!owner) { setHeld(null); return 0n; }
    try {
      const v = await readContract(wagmiConfig, { chainId, address: weth, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
      setHeld(v);
      return v;
    } catch { return 0n; }
  }, [chainId, weth, owner]);

  const unwrap = useCallback(async () => {
    if (!owner || busy.current) return;
    busy.current = true;
    try {
      const amount = inkUnwrapAmount(await read());
      if (amount === 0n) return;
      setState("asking");
      const hash = await writeContract(wagmiConfig, { chainId, account: owner, address: weth, abi: WETH_ABI, functionName: "withdraw", args: [amount] });
      setState("pending");
      const r = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
      setState(r.status === "success" ? "" : "failed");
    } catch {
      setState("failed");
    } finally {
      busy.current = false;
      void read();
    }
  }, [chainId, weth, owner, read]);

  useEffect(() => { void read(); }, [read]);
  // the viewer's own trade landed: unwrap what it paid out
  const seen = useRef(tradeTick);
  useEffect(() => {
    if (tradeTick === seen.current) return;
    seen.current = tradeTick;
    void unwrap();
  }, [tradeTick, unwrap]);

  if (!owner || held === null || inkUnwrapAmount(held) === 0n) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] px-3.5 py-2.5 text-[13px]" data-ink-unwrap>
      <span className="text-mut">WETH in your wallet <span className="num font-semibold text-fg" data-ink-unwrap-held>{Number(formatUnits(held, 18)).toLocaleString("en-US", { maximumFractionDigits: 6 })}</span></span>
      <button type="button" disabled={state === "asking" || state === "pending"} onClick={() => void unwrap()} className="btn-ghost min-h-[40px] !px-4 !text-[13px] [@media(pointer:coarse)]:min-h-[44px]" data-ink-unwrap-go>
        {state === "asking" ? "Confirm in your wallet" : state === "pending" ? "Unwrapping" : state === "failed" ? "Not unwrapped. Try again" : "Unwrap to ETH"}
      </button>
    </div>
  );
}
