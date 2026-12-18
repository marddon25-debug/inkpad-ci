import "server-only";
import { erc20Abi, getAddress, parseAbi, type Address } from "viem";
import { arcLaunchersFor, requireChain } from "@/lib/chains";
import { clientsFor } from "./client";
import { arcLauncherSummary } from "./arcLauncherRead";
import { mirrorUsd } from "./mirrors";
import { quoteMeta, feeSideUsd } from "@/lib/arcQuoteFees";
import { swr } from "./swr";

// CREATOR TAX + PLATFORM FEES, per Arc launch. Every swap's creator tax goes to the launch's split vault (holders /
// marketing / creator); the platform fee goes to the platform wallet. Two things sit WAITING until someone triggers them:
//   - the vault's undistributed balance (its `distribute()` pays creator + marketing and credits the holders), and
//   - fees the pool's hook took IN TOKENS: the hook can't pay those mid-swap, so it holds them (escrow) for the vault and
//     the platform until `redeemEscrow` (the vault's distribute() redeems its own share first).
// Both calls are permissionless on chain but can ONLY pay the configured receivers. The app offers the buttons to the
// deployer (creator / payee / marketing) and the platform owner only, and the dividend keeper triggers them hourly once
// $100+ is waiting. Holder dividends are never touched here: distribute() only CREDITS them; they're paid by claimFor.

const LAUNCHER = parseAbi([
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function vaultOf(address) view returns (address)",
  "function hook() view returns (address)",
]);
const VAULT = parseAbi([
  "function holdersBps() view returns (uint16)",
  "function marketingBps() view returns (uint16)",
  "function creator() view returns (address)",
  "function marketing() view returns (address)",
  "function payee() view returns (address)",
  "function reserved(uint256) view returns (uint256)",
  "function owedTotal(uint256) view returns (uint256)",
]);
const HOOK = parseAbi([
  "function platform() view returns (address)",
  "function quoteOf(address) view returns (address)",
  "function feesOf(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
]);

export type TaxRow = {
  token: Address; symbol: string; priceUsd: number;
  vault: Address; hook: Address; quote: Address;
  /** The pool's quote: USDC (6 dp) or, on a Uni-stock pair, the stock (18 dp). Every "Usdc" raw field below is in it. */
  quoteSymbol: string; quoteDecimals: number; quoteUsd: number;
  creator: Address; payee: Address | null; marketing: Address; platform: Address;
  holdersBps: number; marketingBps: number; creatorBps: number;
  /** in the vault, not yet distributed (raw: the quote at quoteDecimals, token 18 dp) */
  vaultUsdc: string; vaultToken: string;
  /** held by the hook for the vault (creator side) and for the platform */
  heldCreatorUsdc: string; heldCreatorToken: string; heldPlatformUsdc: string; heldPlatformToken: string;
  /** creator side (vault + its hook escrow) and platform side, at market price */
  creatorSideUsd: number; platformSideUsd: number;
  /** lifetime fees the hook has taken */
  totalCreatorUsdc: string; totalCreatorToken: string; totalPlatformUsdc: string; totalPlatformToken: string;
};



async function readAll(): Promise<TaxRow[]> {
  const pub = clientsFor("arc-mainnet").publicClient;
  let launchers: string[] = [];
  try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
  const listed = (await Promise.all(launchers.map(async (l) => {
    const launcher = getAddress(l);
    try {
      const [n, hook] = await Promise.all([
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "tokenCount" }),
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "hook" }),
      ]);
      const tokens = await Promise.all(Array.from({ length: Number(n > 500n ? 500n : n) }, (_, i) =>
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "allTokens", args: [BigInt(i)] })));
      const vaults = await Promise.all(tokens.map((t) => pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "vaultOf", args: [t] })));
      return tokens.map((t, i) => ({ token: getAddress(t), vault: getAddress(vaults[i]), hook: getAddress(hook) }));
    } catch { return []; }
  }))).flat();
  const rows = await Promise.all(listed.map(async ({ token, vault, hook }): Promise<TaxRow | null> => {
    try {
      const [hb, mb, creator, marketing, payee, r0, r1, o0, o1, vU, vT, platform, quote, fees, meta] = await Promise.all([
        pub.readContract({ address: vault, abi: VAULT, functionName: "holdersBps" }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "marketingBps" }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "creator" }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "marketing" }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "payee" }).catch(() => "0x0000000000000000000000000000000000000000" as Address),
        pub.readContract({ address: vault, abi: VAULT, functionName: "reserved", args: [0n] }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "reserved", args: [1n] }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "owedTotal", args: [0n] }),
        pub.readContract({ address: vault, abi: VAULT, functionName: "owedTotal", args: [1n] }),
        // the vault's quote balance is read below, once the quote is known (USDC, or a Uni stock on a pair)
        Promise.resolve(0n),
        pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [vault] }),
        pub.readContract({ address: hook, abi: HOOK, functionName: "platform" }),
        pub.readContract({ address: hook, abi: HOOK, functionName: "quoteOf", args: [token] }),
        pub.readContract({ address: hook, abi: HOOK, functionName: "feesOf", args: [token] }),
        arcLauncherSummary(token).catch(() => null),
      ]);
      const price = Number(meta?.priceUsd) || 0;
      const qm = quoteMeta(quote);
      const [vQ, qUsd] = await Promise.all([
        pub.readContract({ address: getAddress(quote), abi: erc20Abi, functionName: "balanceOf", args: [vault] }),
        qm.isUsdc ? Promise.resolve(1) : mirrorUsd(requireChain("arc-mainnet").chainId, quote).then((v) => v ?? 0).catch(() => 0),
      ]);
      void vU;
      const waitU = vQ > r0 + o0 ? vQ - r0 - o0 : 0n;
      const waitT = vT > r1 + o1 ? vT - r1 - o1 : 0n;
      // feesOf: [platformInToken, creatorInToken, platformInQuote, creatorInQuote, pendPlatToken, pendCreatorToken, pendPlatQuote, pendCreatorQuote]
      const [pT, cT, pQ, cQ, hPT, hCT, hPQ, hCQ] = fees;
      return {
        token, symbol: meta?.symbol ?? "TOKEN", priceUsd: price, vault, hook, quote: getAddress(quote),
        quoteSymbol: qm.symbol, quoteDecimals: qm.decimals, quoteUsd: qUsd,
        creator: getAddress(creator), payee: /^0x0{40}$/i.test(payee) ? null : getAddress(payee), marketing: getAddress(marketing), platform: getAddress(platform),
        holdersBps: Number(hb), marketingBps: Number(mb), creatorBps: 10_000 - Number(hb) - Number(mb),
        vaultUsdc: waitU.toString(), vaultToken: waitT.toString(),
        heldCreatorUsdc: hCQ.toString(), heldCreatorToken: hCT.toString(), heldPlatformUsdc: hPQ.toString(), heldPlatformToken: hPT.toString(),
        creatorSideUsd: feeSideUsd(waitU + hCQ, qm.decimals, qUsd, waitT + hCT, price), platformSideUsd: feeSideUsd(hPQ, qm.decimals, qUsd, hPT, price),
        totalCreatorUsdc: cQ.toString(), totalCreatorToken: cT.toString(), totalPlatformUsdc: pQ.toString(), totalPlatformToken: pT.toString(),
      };
    } catch { return null; }
  }));
  return rows.filter((r): r is TaxRow => !!r);
}

/** Every launch's waiting creator tax + held platform fees (cached 20 s, refreshed in the background;
 *  an older copy is served instantly for up to an hour while it refreshes - the full read takes ~5 s cold). */
export function taxRows(fresh = false): Promise<TaxRow[]> {
  return fresh ? readAll() : swr("creator-tax:all", 20_000, 3_600_000, readAll);
}
