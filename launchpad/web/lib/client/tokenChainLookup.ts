// Which network a token page opened WITHOUT ?chain= (a pasted address, a wallet's token link) belongs to.
// 2026-11-11 (owner: "what's in the wallet doesn't reflect on the dapp"): the page asked /api/discover, a FEED that hides
// the owner's own launches (lib/feedHidden.ts) and lists a few dozen tokens, so UNIPAD on Arc missed and the page fell back
// to the browser's last network: "Token not found on any HYPE pool", no balance, no trade box. Now:
//   - an EVM address: /api/token-info (every launch on every network, hidden ones included) and, at the same time, the
//     Elysium indexer (any Elysium launchpad's token); our own launch wins, the first answer that finds it is used;
//   - anything else (a Sui coin type, a Solana mint): the all-networks feed, as before.
// null = not found anywhere: the caller keeps the active network.

type Get = (url: string) => Promise<unknown | null>;
const EVM = /^0x[0-9a-fA-F]{40}$/;

export async function tokenHrefFor(address: string, get: Get, url: (path: string) => string = (p) => p): Promise<string | null> {
  const a = address.trim();
  if (EVM.test(a)) {
    const ours = get(url(`/api/token-info?address=${a}`)).then((d) => {
      const chain = (d as { token?: { chain?: unknown } } | null)?.token?.chain;
      return typeof chain === "string" && chain ? `/token/${a}?chain=${chain}` : null;
    }, () => null);
    const elysium = get(url(`/api/elysium/market/token/${a}`)).then((d) => ((d as { pool?: unknown } | null)?.pool ? `/token/${a}?chain=elysium-mainnet` : null), () => null);
    // our launch first; another Elysium launchpad's token only when it is not one of ours
    return (await ours) ?? (await elysium);
  }
  const d = (await get(url("/api/discover")).catch(() => null)) as { tokens?: { address: string; coinType?: string; href: string }[] } | null;
  const k = a.toLowerCase();
  return d?.tokens?.find((t) => t.address.toLowerCase() === k || t.coinType?.toLowerCase() === k)?.href ?? null;
}
