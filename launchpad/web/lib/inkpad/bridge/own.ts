// Ink's own bridge: a contract on Ethereum, no company in between, no fee but gas. ETH from Ethereum to Ink only (the way back
// takes seven days: not offered). Nothing is asked of anybody: what goes in comes out, one for one, minutes later.
import { encodeFunctionData, parseAbi } from "viem";
import { INK_ID, isNative, OWN_BRIDGE } from "./chains";
import { keyOf, type Ask, type Route } from "./types";

const ABI = parseAbi(["function bridgeETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable"]);
/** Gas set aside for the payment on Ink: the figure this contract itself uses. */
const INK_GAS = 200_000;
/** What it costs on Ethereum: 470,714 was used on 2026-12-22 (the contract also pays there for the gas set aside on Ink). */
const GAS = 500_000n;
/** From the block on Ethereum to the money on Ink: 71, 76 and 90 seconds, read from both chains on 2026-12-22. */
export const OWN_SECONDS = 90;

export const ownServes = (a: Ask): boolean => a.from === 1 && a.to === INK_ID && isNative(a.coin) && isNative(a.get);
export function ownRoute(a: Ask): Route {
  return {
    by: "own", via: "Ink's own bridge", key: keyOf(a), out: a.amount, least: a.amount, seconds: OWN_SECONDS,
    tx: { to: OWN_BRIDGE.door, data: encodeFunctionData({ abi: ABI, functionName: "bridgeETHTo", args: [a.recipient, INK_GAS, "0x"] }), value: a.amount },
    spender: null, gas: GAS, feeUsd: 0, ref: null, mark: null, till: null,
  };
}
