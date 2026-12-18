// Server read of an Arc launch's creator-tax split (ArcSplitVault), for /api/arc/split. Flag-gated by the route
// (NEXT_PUBLIC_ARC_TAX_SPLIT). Relative imports only: the fork rehearsal calls this same function.
import { getAddress, type Address, type PublicClient } from "viem";
import { arcSplitVaultAbi, arcV4LauncherSplitAbi } from "../arcTaxSplit";

const ZERO = "0x0000000000000000000000000000000000000000";

export interface ArcTaxSplitView {
  token: Address;
  vault: Address | null;
  holdersBps: number;
  creatorBps: number;
  marketingBps: number;
  creator: Address | null;
  marketing: Address | null;
  totalShares: string;
  holder: Address | null;
  holderShares: string;
  claimableUsdc: string; // raw 6-dp (already distributed; claim() also distributes first)
  claimableToken: string; // raw 18-dp
}

export async function readArcTaxSplit(client: PublicClient, launcher: Address, token: Address, holder?: Address | null): Promise<ArcTaxSplitView> {
  const block = await client.getBlock({ blockTag: "latest" });
  const at = { blockNumber: block.number };
  const vault = await client.readContract({ ...at, address: launcher, abi: arcV4LauncherSplitAbi, functionName: "vaultOf", args: [token] });
  const empty: ArcTaxSplitView = {
    token, vault: null, holdersBps: 0, creatorBps: 10_000, marketingBps: 0, creator: null, marketing: null,
    totalShares: "0", holder: holder ?? null, holderShares: "0", claimableUsdc: "0", claimableToken: "0",
  };
  if (vault === ZERO) return empty;
  const r = <F extends "holdersBps" | "marketingBps" | "creator" | "marketing" | "totalShares">(functionName: F) =>
    client.readContract({ ...at, address: vault, abi: arcSplitVaultAbi, functionName });
  const [h, m, creator, marketing, total] = await Promise.all([r("holdersBps"), r("marketingBps"), r("creator"), r("marketing"), r("totalShares")]);
  let shares = 0n;
  let q = 0n;
  let t = 0n;
  if (holder) {
    [shares, [q, t]] = await Promise.all([
      client.readContract({ ...at, address: vault, abi: arcSplitVaultAbi, functionName: "sharesOf", args: [holder] }),
      client.readContract({ ...at, address: vault, abi: arcSplitVaultAbi, functionName: "claimableOf", args: [holder] }),
    ]);
  }
  return {
    token, vault: getAddress(vault), holdersBps: Number(h), marketingBps: Number(m), creatorBps: 10_000 - Number(h) - Number(m),
    creator: getAddress(creator), marketing: getAddress(marketing), totalShares: total.toString(), holder: holder ?? null,
    holderShares: shares.toString(), claimableUsdc: q.toString(), claimableToken: t.toString(),
  };
}
