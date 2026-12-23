import { getAddress, maxUint256, type Address, type Hex, type TransactionReceipt } from "viem";
import { getAccount, getClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { isLocalDevChain } from "@/lib/devWallet";
import { askingWallet } from "@/lib/inkpad/tradeStep";
import { carriedFor, TurnedBack } from "@/lib/inkpad/swap/receipt";

const changed = () => new Error("The wallet account, connector or network changed. Restore the selected wallet and network, then retry.");

/** Networks whose own node has named itself in this visit: a node does not change its network, so it is asked once and not
 *  twice for every question to the wallet. */
const named = new Set<number>();
/** Asks it ahead of the first question to the wallet, which then does not wait for it. (Whatever goes wrong here, that question
 *  asks by itself.) */
export function nameNode(chainId: number): void {
  if (!named.has(chainId)) void (async () => { if (Number(await getClient(wagmiConfig, { chainId })?.request({ method: "eth_chainId" })) === chainId) named.add(chainId); })().catch(() => {});
}

/** Capture before any asynchronous work, including a network switch. Every write uses
 * this account and connector, even if the user changes the active wallet while waiting. */
export function walletWriteGuard(chainId: number, expectedOwner?: Address) {
  const selected = getAccount(wagmiConfig);
  if (!selected.address || !selected.connector) throw new Error("Connect a wallet first.");
  const account = getAddress(selected.address);
  const connector = selected.connector;
  if (expectedOwner && account.toLowerCase() !== expectedOwner.toLowerCase()) throw changed();
  const chain = wagmiConfig.chains.find((candidate) => candidate.id === chainId);
  if (!chain) throw new Error("The selected network is not configured for wallet transactions.");
  if (connector.id === "mock" && !isLocalDevChain(chain)) {
    throw new Error("The development wallet can only transact on a local development chain. Connect your own wallet.");
  }
  const binding = { chainId, account, connector };
  const assertLocal = () => {
    const current = getAccount(wagmiConfig);
    if (current.chainId !== chainId || current.address?.toLowerCase() !== account.toLowerCase() || current.connector?.uid !== connector.uid) throw changed();
  };
  const assert = async () => {
    assertLocal();
    const client = getClient(wagmiConfig, { chainId });
    if (!client) throw new Error("No public RPC is configured for this network.");
    const provider = await connector.getProvider({ chainId }) as { request?: (args: { method: string }) => Promise<unknown> };
    if (!provider?.request) throw new Error("The selected wallet cannot verify its network and account.");
    const [walletChain, accounts, rpcChain] = await Promise.all([
      provider.request({ method: "eth_chainId" }),
      provider.request({ method: "eth_accounts" }),
      named.has(chainId) ? chainId : client.request({ method: "eth_chainId" }),
    ]);
    if (Number(rpcChain) === chainId) named.add(chainId);
    if (Number(walletChain) !== chainId || Number(rpcChain) !== chainId || !Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== account.toLowerCase()) throw changed();
    assertLocal();
  };
  return {
    binding, assert, assertLocal,
    async run<T>(action: (bound: typeof binding) => Promise<T>): Promise<T> {
      const answered = askingWallet(); // (the trade box says what it waits for: a wallet whose line is dead does not even name its account)
      try {
        await assert();
        // No asynchronous work between the last snapshot and invoking the bound write.
        assertLocal();
        const r = await action(binding);
        answered(true);
        return r;
      } catch (e) { answered(false); throw e; }
    },
  };
}

export type WalletWriteGuard = ReturnType<typeof walletWriteGuard>;

export function positiveUint256(value: unknown, label: string): bigint {
  if (typeof value !== "bigint" || value <= 0n || value > maxUint256) throw new Error(`${label} must be a positive uint256 amount.`);
  return value;
}

/** viem's parseUnits rounds excess precision; a transaction must preserve the amount
 * entered by the user exactly, including for assets with fewer than 18 decimals. */
export function exactTradeAmount(value: string, decimals: number): bigint {
  if (typeof value !== "string" || value.length > 336 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error("Enter a positive decimal amount without spaces or exponent notation.");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Invalid token decimals.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error(`This asset supports at most ${decimals} decimal places; the amount will not be rounded.`);
  return positiveUint256(BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0"), "Trade amount");
}

/** A returned transaction hash is not a successful transaction. Attribute the receipt
 * to this write before allowing another approval-dependent action or reporting success. */
export function assertWriteReceipt(receipt: TransactionReceipt, hash: Hex, owner: Address, target: Address): void {
  if (receipt.status !== "success") throw new TurnedBack(hash);
  // a smart account's transaction is carried by somebody else, and its events say whether it did its work
  if (receipt.transactionHash?.toLowerCase() === hash.toLowerCase() && receipt.from?.toLowerCase() !== owner.toLowerCase() && carriedFor(receipt, owner)) return;
  if (receipt.transactionHash?.toLowerCase() !== hash.toLowerCase() || receipt.from?.toLowerCase() !== owner.toLowerCase() || receipt.to?.toLowerCase() !== target.toLowerCase()) {
    throw new Error(`Could not verify the receipt for transaction ${hash}. Check it before retrying.`);
  }
}
