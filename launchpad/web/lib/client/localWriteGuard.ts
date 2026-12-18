"use client";
// A WalletWriteGuard for an IN-TAB key (Instant mode's trading wallet), so the pad trade path (lib/client/exec.ts
// tradeClient) can sign with it instead of the connected wallet, unchanged otherwise. Same shape as walletWriteGuard:
//   binding.account  the ADDRESS (every read, simulate, balance and receipt check uses it, exactly as today)
//   run(action)      hands the write the LOCAL ACCOUNT object instead: wagmi's writeContract then signs in the tab
//                    (wagmi >= 2.x: a `type: "local"` account uses the config's public client, no connector)
//   assert()         the chain the public RPC answers is the order's chain (the connected path also checks the wallet;
//                    a local key has no wallet network to drift)
// The key never leaves this module's caller (lib/client/instant.ts keeps it in tab memory only).
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { WalletWriteGuard } from "@/lib/client/walletWriteGuard";

export function localWriteGuard(chainId: number, secret: Hex): WalletWriteGuard {
  const local = privateKeyToAccount(secret);
  const account = getAddress(local.address) as Address;
  const binding = { chainId, account, connector: undefined as unknown as WalletWriteGuard["binding"]["connector"] };
  const assert = async () => {
    const client = getPublicClient(wagmiConfig, { chainId });
    if (!client) throw new Error("No public RPC is configured for this network.");
    if (Number(await client.request({ method: "eth_chainId" })) !== chainId) throw new Error("The network's RPC answered for another chain. Nothing was sent.");
  };
  return {
    binding,
    assert,
    assertLocal: () => {},
    async run<T>(action: (bound: typeof binding) => Promise<T>): Promise<T> {
      await assert();
      // the write signs with the local account; everything else keeps the address
      return action({ chainId, account: local as unknown as Address, connector: binding.connector });
    },
  } as WalletWriteGuard;
}
