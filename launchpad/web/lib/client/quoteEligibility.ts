"use client";
/** WHICH PAIRING ASSETS A VENUE'S CONTRACT WILL ACTUALLY TAKE, read from the chain.
 *
 *  The chain config lists every asset worth pairing against on a network; each venue's
 *  contract keeps its OWN allow-list, and the two drifted. Measured 2026-09-21: the Arc pad
 *  accepted 1 of the 14 assets the create page offered, and the DLMM factories whitelisted 1
 *  (Arc) and 2 (Robinhood) of 14 and 96. On the v3 pad a stranger asset only costs a refused
 *  launch. On the DLMM venue it was far worse: the first HoodLaunchpad never asked the factory,
 *  so a curve paired against an unlisted asset sold out and then could not graduate, with every
 *  buyer's money inside it. Offering only what the contract accepts is the fix on this side.
 *
 *  An unreadable answer is UNKNOWN, never "allowed" and never "refused": the caller decides
 *  what unknown means for its venue (the DLMM venue treats it as a stop).
 */
import { multicall, readContract } from "wagmi/actions";
import { getAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain, quotesFor, dlmmFor, hasV3 } from "@/lib/chains";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { lbFactoryAbi } from "@/lib/generated/lbFactory.abi";

export type Eligible = { allowed: Set<string>; checked: number };

/** v3 pad: `quoteAllowed(asset)` for every listed pairing asset. The base is always allowed by
 *  the pad's own constructor, so it is included without a read. */
export async function v3AllowedQuotes(chainKey: string): Promise<Eligible> {
  const cfg = getChain(chainKey);
  if (!hasV3(cfg)) throw new Error(`The v3 launchpad is not deployed on ${cfg.label}.`);
  const pad = getAddress(cfg.contracts.launchpad);
  const base = cfg.contracts.weth.toLowerCase();
  const others = quotesFor(cfg).filter((q) => q.address.toLowerCase() !== base);
  const rows = others.length
    ? await multicall(wagmiConfig, {
        chainId: cfg.chainId,
        allowFailure: true,
        contracts: others.map((q) => ({
          address: pad, abi: launchpadAbi, functionName: "quoteAllowed" as const, args: [getAddress(q.address)] as const,
        })),
      })
    : [];
  if (rows.some((r) => r.status !== "success")) {
    throw new Error(`${cfg.label}'s launcher did not answer for every pairing asset.`);
  }
  const allowed = new Set<string>([base]);
  rows.forEach((r, i) => { if (r.result === true) allowed.add(others[i].address.toLowerCase()); });
  return { allowed, checked: others.length + 1 };
}

/** DLMM: the factory's own quote-asset whitelist, enumerated. Only a whitelisted asset can be
 *  tokenY of a pool, so only those can ever graduate. */
export async function dlmmAllowedQuotes(chainKey: string): Promise<Eligible> {
  const cfg = getChain(chainKey);
  const d = dlmmFor(cfg);
  if (!d) throw new Error(`The DLMM venue is not fully deployed on ${cfg.label}.`);
  const factory = getAddress(d.factory);
  const n = Number(await readContract(wagmiConfig, {
    chainId: cfg.chainId, address: factory, abi: lbFactoryAbi, functionName: "getNumberOfQuoteAssets",
  }));
  if (!Number.isInteger(n) || n < 0 || n > 512) throw new Error("The DLMM factory returned an implausible quote-asset count.");
  const rows = n
    ? await multicall(wagmiConfig, {
        chainId: cfg.chainId,
        allowFailure: true,
        contracts: Array.from({ length: n }, (_, i) => ({
          address: factory, abi: lbFactoryAbi, functionName: "getQuoteAssetAtIndex" as const, args: [BigInt(i)] as const,
        })),
      })
    : [];
  if (rows.some((r) => r.status !== "success")) throw new Error("The DLMM factory did not answer for every quote asset.");
  const allowed = new Set<string>(rows.map((r) => String(r.result).toLowerCase()));
  return { allowed, checked: n };
}

/** One asset, asked directly, for the last check before a DLMM config is signed. */
export async function dlmmQuoteIsWhitelisted(chainKey: string, quote: Address): Promise<boolean> {
  const cfg = getChain(chainKey);
  const d = dlmmFor(cfg);
  if (!d) throw new Error(`The DLMM venue is not fully deployed on ${cfg.label}.`);
  return Boolean(await readContract(wagmiConfig, {
    chainId: cfg.chainId, address: getAddress(d.factory), abi: lbFactoryAbi, functionName: "isQuoteAsset", args: [getAddress(quote)],
  }));
}
