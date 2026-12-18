// HyperEVM (chain 999) runs two block streams: a 3,000,000-gas block every second and a
// 30,000,000-gas "big block" about once a minute (gasLimit read on chain, 2026-09-27). A
// transaction goes into the big blocks only when its SENDER has turned them on, with Hyperliquid's
// `evmUserModify {usingBigBlocks: true}` action; one that needs more than a small block holds
// never lands otherwise.
//
// On a HyperEVM fork with this pad (2026-09-27) a v3 launch took 7.50M to 7.71M gas and a curve
// launch 7.19M, and a presale finalize launches the token too: every launch needs big blocks.
// Trades, approvals and the buy that graduates a curve (0.78M) fit a small block and need nothing.
//
// The flag belongs to the address and stays until it is turned off. While it is on, EVERY
// transaction from that address waits for a big block, which is why the create page says so.

export const BIG_BLOCKS_DOCS = "https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/dual-block-architecture";

const BIG_BLOCK_CHAINS: ReadonlySet<number> = new Set([999]);

/** True where a token launch only fits a big block. */
export function needsBigBlocks(chainId: number): boolean {
  return BIG_BLOCK_CHAINS.has(chainId);
}

export interface JsonRpcRequester {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
}

/** `eth_usingBigBlocks(address)` from the chain's own RPC. Anything but a boolean is no answer,
 *  so this throws rather than guess "on" or "off". */
export async function readUsingBigBlocks(rpc: JsonRpcRequester, account: string): Promise<boolean> {
  const answer = await rpc.request({ method: "eth_usingBigBlocks", params: [account] });
  if (typeof answer !== "boolean") throw new Error("eth_usingBigBlocks returned no boolean");
  return answer;
}

/** Why `what` (a noun phrase: "a launch", "finalizing a presale") cannot be sent from a wallet
 *  whose big blocks are off (`false`) or could not be read (`null`). Worded for before anything is
 *  attempted; `bigBlocksRefusal` adds that nothing was sent. */
export function bigBlocksReason(label: string, state: false | null, what = "a launch"): string {
  if (state === null) {
    return `Could not read whether big blocks are on for this wallet, and ${what} only fits a big block on ${label}. Retry when the RPC answers.`;
  }
  const What = what.charAt(0).toUpperCase() + what.slice(1);
  return `${What} needs over 7M gas and ${label}'s regular blocks hold 3M, so it only fits a big block (30M, one a minute). Big blocks are off for this wallet: turn them on for this address with Hyperliquid's evmUserModify action, then retry.`;
}

/** "" when this wallet can send `what` here, otherwise the reason it cannot, for a send that was
 *  just stopped. Never throws: an RPC that does not answer is a refusal, not a pass. */
export async function bigBlocksRefusal(
  read: ((account: string) => Promise<boolean>) | undefined, account: string, label: string, what = "a launch",
): Promise<string> {
  let on: boolean | null = null;
  try {
    if (read) on = await read(account);
  } catch {
    on = null;
  }
  return on === true ? "" : `${bigBlocksReason(label, on === false ? false : null, what)} Nothing was sent.`;
}
