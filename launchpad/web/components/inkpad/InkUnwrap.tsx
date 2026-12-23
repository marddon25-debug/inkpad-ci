"use client";
// Wrapped ETH back to ETH, for the launch page. A launch wraps what it buys with. When the wallet refuses a later step, or the
// next launch buys less, the rest stays wrapped, and a wallet app does not count that as ETH. The trade box has the same row.
import { parseAbi, type Address } from "viem";
import { fmtWei } from "@/lib/format";
import { askWrite } from "@/lib/inkpad/askWallet";
import { inkSend } from "@/lib/inkpad/sent";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import { wagmiConfig } from "@/lib/wagmi";
import { InkPressNote } from "./InkPressNote";
import { useInkPress } from "./useInkPress";

const WETH_ABI = parseAbi(["function withdraw(uint256 wad)"]);

/** `held`: the wrapped ETH in the wallet. `again`: read it once more. */
export function InkUnwrap({ chainId, weth, held, again }: { chainId: number; weth: Address; held: bigint; again: () => void }) {
  const p = useInkPress(), amount = inkUnwrapAmount(held);
  const go = async () => {
    await p.press("unwrap", async (me, tell) => {
      const { hash } = await inkSend(me, weth, () => askWrite(wagmiConfig, { chainId, account: me, address: weth, abi: WETH_ABI, functionName: "withdraw", args: [amount] }), tell);
      return { hash, text: "It is ETH again." };
    });
    again();
  };
  return (<>
    {amount > 0n ? (
      <div className="ink-wrapped" data-ink-unwrap>
        <span className="min-w-0 text-left text-mut">WETH in your wallet <span className="num font-semibold text-fg" data-ink-unwrap-held>{fmtWei(amount, 18)}</span></span>
        <button type="button" disabled={p.busy !== ""} onClick={() => void go()} data-ink-unwrap-go>{p.busy ? p.says : "Unwrap to ETH"}</button>
      </div>
    ) : null}
    <InkPressNote p={p} />
  </>);
}
