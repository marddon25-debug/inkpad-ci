// What the Bundler has to know about a token before any wallet is opened: that it trades against ETH here. The bundle spends
// and returns ETH only; the money put into its wallets would otherwise have to be swept back.
import type { Abi, Address, PublicClient } from "viem";
import { getChain } from "@/lib/chains";
import { inkCoinName } from "@/lib/inkpad/coins";
import { ownerPadOf, type PadRead } from "@/lib/padWiring";
import { padAbiFor } from "@/lib/padShape";

const NONE = "0x0000000000000000000000000000000000000000";

/** Why it cannot be bundled, or null. Throws when the chain does not answer: "not asked" is not "not from here". `symbol` may still
 *  be on its way: only the words need it. */
export async function inkBundleBar(pub: PublicClient, token: Address, symbol: string | Promise<string | null>): Promise<{ error: string } | null> {
  const cfg = getChain("ink-mainnet"), c = cfg.contracts;
  const read: PadRead = (a) => pub.readContract({ address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });
  const found = await ownerPadOf({ chainId: cfg.chainId, contracts: { launchpad: c.launchpad, router: c.router, locker: c.locker, legacyLaunchpads: c.legacyLaunchpads } }, token, read,
    (pad) => padAbiFor(cfg.chainId, async (data) => (await pub.call({ to: pad, data })).data, pad) as Promise<Abi>);
  if (!found) return { error: `$${await symbol} was not launched here. The Bundler trades this site's tokens.` };
  const pair = String(found.launch.quote ?? NONE).toLowerCase();
  if (pair !== NONE && pair !== c.weth.toLowerCase()) {
    const coin = inkCoinName(cfg.quotes?.find((q) => q.address.toLowerCase() === pair)?.symbol) || "another coin";
    return { error: `$${await symbol} trades against ${coin}. The Bundler buys and sells with ETH only.` };
  }
  return null;
}
