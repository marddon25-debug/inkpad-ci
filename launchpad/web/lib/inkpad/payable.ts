// Can the wallets that a launch names, or the one that a sweep goes to, be paid at all? A contract that turns ETH back is no
// wallet (a token's or a pool's address, pasted by mistake: what is sent there stays there), and a marketing wallet that the
// pair's coin refuses stops the rewards of every holder (contracts/src/RewardsVault.sol distribute pays it first). Asked while the
// form is filled in, with one question to a node that sends nothing. Tested in scripts/inkpad-launchfix.test.mjs and scripts/inkpad-second-launch.test.mjs.
import { decodeFunctionResult, encodeFunctionData, erc20Abi, getAddress, parseAbi, toHex, type Address, type Hex } from "viem";
import { INK_TYPO, inkAddressTypo } from "./airdrop";
import { witnesses } from "./swap/ask";

const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ALL = parseAbi(["function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
/** Whoever pays in the question has to have a little ETH: the wrapped-ETH contract always does. */
const PAYER = "0x4200000000000000000000000000000000000006";
/** A wallet like any other: a coin that refuses this one too refuses the question, not the wallet. */
const ANYBODY = "0x000000000000000000000000000000000000c0de";

type Fault = "" | "eth" | "coin";
const known = new Map<string, Fault>();
const at = (coin: string, wallet: string) => `${coin}:${wallet}`.toLowerCase();

async function look(coin: Address, wallets: readonly Address[]): Promise<void> {
  const calls = [...wallets.map((w) => ({ target: w, allowFailure: true, value: 1n, callData: "0x" as Hex })), ...[...wallets, getAddress(ANYBODY)].map((w) => ({ target: coin, allowFailure: true, value: 0n, callData: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [w, 0n] }) }))];
  const tx = { from: PAYER, to: MC3, value: toHex(wallets.length), data: encodeFunctionData({ abi: ALL, functionName: "aggregate3Value", args: [calls] }) };
  for (const node of witnesses()) {
    const said = await node.ask("eth_call", [tx, "latest"]).then((data) => decodeFunctionResult({ abi: ALL, functionName: "aggregate3Value", data: data as Hex }), () => null);
    if (said?.length !== calls.length) continue; // (the next node)
    const pays = said[calls.length - 1].success;
    wallets.forEach((w, i) => known.set(at(coin, w), !said[i].success ? "eth" : pays && !said[wallets.length + i].success ? "coin" : ""));
    return;
  }
}

/** The first of `rows` that cannot be paid, in words; "": all of them can be, or no node said otherwise. */
export async function inkUnpayable(rows: readonly { who: string; wallet: string }[], coin: { address: string; symbol: string }): Promise<string> {
  const open = [...new Set(rows.map((r) => r.wallet.toLowerCase()))].filter((w) => !known.has(at(coin.address, w)));
  if (open.length) await look(getAddress(coin.address), open.map((w) => getAddress(w))).catch(() => {});
  for (const r of rows) {
    const fault = known.get(at(coin.address, r.wallet));
    if (fault) return `${r.who} cannot be paid: ${fault === "eth" ? "it is a contract that turns ETH back" : `${coin.symbol} refuses it`}. Use another wallet.`;
  }
  return "";
}

/** Why all that some wallets hold should not go to this address, in words: a typo in it, or a contract that turns ETH back (a token's
 *  own address, a pool's: what is sent there stays there). "": nothing says so. */
export async function inkNoWallet(to: string): Promise<string> {
  return inkAddressTypo(to) ? `This address ${INK_TYPO}` : inkUnpayable([{ who: "This address", wallet: to }], { address: PAYER, symbol: "ETH" });
}
