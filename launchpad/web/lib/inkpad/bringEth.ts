"use client";
// The contracts here pay ETH out in its token form: a creator's tax, rewards, the money of a launch that was not finished. A wallet
// app does not count that as ETH, so the press that asked for it brings it over in the same go: the coin's own `withdraw`, one
// more confirmation. Where its owner says no to that, the page shows how much waits, with a button (InkUnwrap).
import { readContract } from "wagmi/actions";
import { erc20Abi, parseAbi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { askWrite } from "./askWallet";
import { INK_CHAIN_ID } from "./nodes";
import { inkRefused, inkSend, inkUnnamed, type InkSending } from "./sent";
import { WETH } from "./swap/route";

const INK: number = INK_CHAIN_ID, OUT = parseAbi(["function withdraw(uint256 wad)"]);
/** Less than this is not worth a question to the wallet (0.000001 ETH; the network's fee is a thousandth of it). */
const LEAST = 10n ** 12n;
export const isEthToken = (coin: string): boolean => coin.toLowerCase() === WETH.toLowerCase();

/** How much of it the wallet holds now. */
export const inkEthLeft = (owner: Address): Promise<bigint> => readContract(wagmiConfig, { chainId: INK, address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [owner] } as never) as Promise<bigint>;
/** So much of it into the wallet's ETH. */
export const inkBringEth = (owner: Address, wad: bigint, tell?: InkSending): Promise<{ hash: Hex }> =>
  inkSend(owner, WETH, () => askWrite(wagmiConfig, { chainId: INK, account: owner, address: WETH, abi: OUT, functionName: "withdraw", args: [wad] }), tell);

/** Whether a payout of `wad` in this coin asks the wallet a second time. */
export const inkPaysTwice = (coin: string, wad: bigint): boolean => isEthToken(coin) && wad >= LEAST;
/** The second half of a payout that has landed: exactly what it brought, never what the wallet held before. "": it is ETH now, or
 *  there was nothing to bring. Else what is left to say; the page shows the amount with its button. */
export async function inkPaidAsEth(owner: Address, coin: string, wad: bigint, tell?: InkSending): Promise<string> {
  if (!inkPaysTwice(coin, wad)) return "";
  try { await inkBringEth(owner, wad, tell); return ""; }
  catch (e) { return inkUnnamed(e) ? ` ${(e as Error).message}` : inkRefused(e) ? " It waits below: one more confirmation brings it into your ETH." : " It is not in your ETH yet: press Collect below."; }
}
