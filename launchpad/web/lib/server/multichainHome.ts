import "server-only";
// The token page's summary for a multi-chain token whose home pool is registered (lib/multichain/oraclePools.ts
// HOME_POOLS) but which is not a launch of ours (the testnet test token): its ERC-20 name/symbol and the pool's price,
// read live. Everything a launch would carry and this token doesn't (tax, curve, lock, vault) is its neutral value,
// and `unread` says the launch record wasn't read, so no consumer grades a default.
import { parseAbi, type Address } from "viem";
import { clientsFor } from "./client";
import { homePoolOf } from "../multichain/oraclePools";
import type { TokenSummary } from "./read";

const ERC20 = parseAbi(["function name() view returns (string)", "function symbol() view returns (string)", "function totalSupply() view returns (uint256)"]);
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)"]);
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b"; // the canonical StateView on Arc (mainnet + testnet)

// (name / symbol / supply never change: read once; the last good summary answers while the RPC is briefly out, so a
// rate-limited read never shows the token as not found)
type Meta = { name: string; symbol: string; supply: bigint };
const G = globalThis as { __mcHomeMeta?: Map<string, Meta>; __mcHomeLast?: Map<string, { at: number; s: TokenSummary }> };
const META = (G.__mcHomeMeta ??= new Map());
const LAST = (G.__mcHomeLast ??= new Map());
const retry = async <T,>(f: () => Promise<T>, n = 3): Promise<T> => { for (let i = 0; ; i++) { try { return await f(); } catch (e) { if (i >= n - 1) throw e; await new Promise((r) => setTimeout(r, 250 * (i + 1))); } } };

export async function multichainHomeSummary(chainKey: string, address: string): Promise<TokenSummary | null> {
  const c = clientsFor(chainKey);
  const hp = homePoolOf(c.cfg.chainId, address);
  if (!hp) return null;
  const k = `${chainKey}:${address.toLowerCase()}`;
  try {
    return await read(c, hp, address, k);
  } catch (e) {
    const last = LAST.get(k);
    if (last && Date.now() - last.at < 10 * 60_000) return last.s;
    throw e;
  }
}

async function read(c: ReturnType<typeof clientsFor>, hp: NonNullable<ReturnType<typeof homePoolOf>>, address: string, k: string): Promise<TokenSummary> {
  const pc = c.publicClient;
  const a = address as Address;
  const meta = META.get(k) ?? (await retry(async () => {
    const [name, symbol, supply] = await Promise.all([
      pc.readContract({ address: a, abi: ERC20, functionName: "name" }),
      pc.readContract({ address: a, abi: ERC20, functionName: "symbol" }),
      pc.readContract({ address: a, abi: ERC20, functionName: "totalSupply" }),
    ]);
    const m = { name, symbol, supply };
    META.set(k, m);
    return m;
  }));
  const { name, symbol, supply } = meta;
  const slot0 = await retry(() => pc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [hp.poolId] }));
  const s = Number(slot0[0]) / 2 ** 96;
  const raw = s * s; // currency1 per currency0, raw units
  const priceBase = (hp.tokenIs0 ? raw : 1 / raw) * 10 ** (18 - hp.quoteDecimals); // quote per token
  const mcapBase = priceBase * (Number(supply) / 1e18);
  const summary = {
    address: a, name, symbol, description: "", creator: "", mode: "V3LP", graduated: true, pool: hp.poolId,
    priceBase, mcapBase, priceUsd: priceBase, mcapUsd: mcapBase, progressBps: 10_000, realBase: 0, createdAt: 0, spark: [],
    category: "meme", taxBps: 0, launchTaxBps: 0, launchTaxDurationSec: 0, currentTaxBps: 0, launchTaxLeftSec: 0, launchTaxVolumeLeft: 0,
    lpMode: "lock", sector: "meme", utilityUrl: "", utilityLive: "none", quote: "", quoteSymbol: "USDC", socials: {}, pitch: "",
    logo: "", lockUnlockTime: 0, vault: "0x0000000000000000000000000000000000000000", devHoldsBps: 0, kyc: false, gradV2: false, unread: ["launch"],
  } as TokenSummary;
  LAST.set(k, { at: Date.now(), s: summary });
  return summary;
}
