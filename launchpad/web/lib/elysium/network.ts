// Put the connected wallet on Elysium (99901), adding the network first when the wallet has never seen it. ONE place for
// every Elysium action (launch, trade, bundle funding, swap, bridge, mirror, the owner pages): owner 2026-11-03, "rpc
// could be added as well from the swap, launchpad and everything .. to execute transactions".
// wagmi's own switchChain adds a chain only on error code 4902; Rabby, OKX and MetaMask mobile report an unknown chain
// with other codes or only a message (-32603 "Unrecognized chain ID", 4100, "not been added"), so a wallet without
// Elysium got an error instead of the add prompt. Pure (an EIP-1193 provider in, nothing else) so tests can drive it.

export const ELYSIUM_HEX = "0x1863d"; // 99901
/** what the wallet stores: ElysPad's relayer (posts each signed tx to HyperEVM's inbox - Elysium has no public
 *  sequencer - and reads through a head-pinned node), its tx/address views as the explorer */
export const ELYSIUM_ADD_PARAMS = {
  chainId: ELYSIUM_HEX,
  chainName: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: ["https://elyspad-api.fly.dev/rpc"],
  blockExplorerUrls: ["https://elyspad-api.fly.dev"],
} as const;

export type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
type ErrLike = { code?: number; message?: string; data?: { originalError?: { code?: number; message?: string } }; cause?: unknown };

/** A wallet's "I do not know this chain", in any of the shapes wallets use. */
export function isUnknownChain(e: unknown): boolean {
  const x = (e ?? {}) as ErrLike;
  const codes = [x.code, x.data?.originalError?.code, (x.cause as ErrLike | undefined)?.code];
  if (codes.includes(4902)) return true;
  const msg = [x.message, x.data?.originalError?.message, (x.cause as ErrLike | undefined)?.message].filter(Boolean).join(" ");
  return /unrecognized chain|unknown chain|not been added|chain .*not (been )?(added|configured|supported|found)|no such chain|try adding the chain|wallet_addEthereumChain/i.test(msg);
}
export const isUserRejection = (e: unknown) => {
  const x = (e ?? {}) as ErrLike;
  return x.code === 4001 || (x.cause as ErrLike | undefined)?.code === 4001 || /user rejected|user denied|rejected the request/i.test(String(x.message ?? ""));
};

/** A plain-words "declined" that still carries EIP-1193's 4001, so callers that stay quiet on a user's "no" (the header's
 *  wrong-network chip) can tell it from a fault. */
export const declined = (message: string) => Object.assign(new Error(message), { code: 4001 });

/** Switch the wallet to Elysium; add it first when unknown; switch again (some wallets add without switching). */
export async function ensureElysiumOn(p: Eip1193): Promise<void> {
  const now = String(await p.request({ method: "eth_chainId" }).catch(() => "")).toLowerCase();
  if (now === ELYSIUM_HEX || now === "99901") return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: ELYSIUM_HEX }] });
    return;
  } catch (e) {
    if (isUserRejection(e)) throw declined("Switching to Elysium was declined in the wallet.");
    if (!isUnknownChain(e)) throw e;
  }
  try {
    await p.request({ method: "wallet_addEthereumChain", params: [ELYSIUM_ADD_PARAMS] });
  } catch (e) {
    if (isUserRejection(e)) throw declined("Adding Elysium was declined in the wallet.");
    throw e;
  }
  const after = String(await p.request({ method: "eth_chainId" }).catch(() => "")).toLowerCase();
  if (after === ELYSIUM_HEX) return;
  await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: ELYSIUM_HEX }] });
}

/** "Add Elysium to wallet", pressed on purpose: ALWAYS send wallet_addEthereumChain, even when the wallet already knows
 *  99901. A wallet that saved Elysium earlier under another name or RPC (an old or slow node) never sees ElysPad's RPC
 *  through the switch-first path above (the switch just succeeds), so its transactions keep going to that node.
 *  MetaMask answers an add for a known chain id with a different RPC by offering that RPC (an approval, nothing
 *  silent); with the same entry it switches. A wallet that refuses the add for a chain it already has (some return
 *  -32602 or "already exists") falls back to the plain switch. Ends on Elysium, or throws. */
export async function addElysiumNetwork(p: Eip1193): Promise<void> {
  try {
    await p.request({ method: "wallet_addEthereumChain", params: [ELYSIUM_ADD_PARAMS] });
  } catch (e) {
    if (isUserRejection(e)) throw declined("Adding Elysium was declined in the wallet.");
    return ensureElysiumOn(p); // the wallet would not re-add a chain it has: switch instead
  }
  const after = String(await p.request({ method: "eth_chainId" }).catch(() => "")).toLowerCase();
  if (after === ELYSIUM_HEX || after === "99901") return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: ELYSIUM_HEX }] });
  } catch (e) {
    if (isUserRejection(e)) throw declined("Switching to Elysium was declined in the wallet.");
    throw e;
  }
}
