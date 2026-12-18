import "server-only";
import { parseAbi, type Address } from "viem";
import { kvRead, kvMutate } from "./kv";
import { clientsFor } from "./client";
import { BUNDLE_FEE_WALLET } from "../arcWalletBundle";
import { recoverSettingSigner, isFeeOwner, FEE_CLOCK_SKEW } from "../platformFees";
import { arcContractMessage, normAddr, isArcContractKind, type ArcContractKind } from "../arcContracts";

// Durable owner-signed registry of Arc contract addresses the owner deploys from /owner (the
// ArcBundleBuyRouter, ArcBundleFunder and ArcBundleTradeRouter). One JSON blob in the app's durable store (KV in
// prod, filesystem in dev). "" means not deployed yet → the app falls back to the per-wallet
// bundle. Mirrors lib/server/platformSettings.ts.

const KEY = "arc-contracts";
type Store = { bundleRouter?: string; bundleFunder?: string; bundleTrader?: string; bundleSwap?: string; uniRouter?: string; unipoolHook?: string; unibook?: string; pairLauncher?: string; pairBuyer?: string; cleanLauncher?: string };
const FIELD: Record<ArcContractKind, keyof Store> = { "arc-bundle-router": "bundleRouter", "arc-bundle-funder": "bundleFunder", "arc-bundle-trader": "bundleTrader", "arc-bundle-swap": "bundleSwap", "arc-uni-router": "uniRouter", "arc-unipool-hook": "unipoolHook", "arc-unibook": "unibook", "arc-pair-launcher": "pairLauncher", "arc-pair-buyer": "pairBuyer", "arc-clean-launcher": "cleanLauncher" };
/** The size limit tells the contracts apart (all expose usdc()/feeWallet()); the trader names it MAX_WALLETS. */
type BundleKind = Exclude<ArcContractKind, "arc-uni-router" | "arc-unipool-hook" | "arc-unibook" | "arc-pair-launcher" | "arc-pair-buyer" | "arc-clean-launcher">;
const MAX_OF: Record<BundleKind, bigint> = { "arc-bundle-router": 50n, "arc-bundle-funder": 100n, "arc-bundle-trader": 50n, "arc-bundle-swap": 50n };
const MAX_FN: Record<BundleKind, "MAX_RECIPIENTS" | "MAX_WALLETS"> = { "arc-bundle-router": "MAX_RECIPIENTS", "arc-bundle-funder": "MAX_RECIPIENTS", "arc-bundle-trader": "MAX_WALLETS", "arc-bundle-swap": "MAX_WALLETS" };
/** Arc's Uniswap v4 PoolManager: the only one a registered UniRouter may be built on. */
const ARC_POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const UNI_VIEWS = parseAbi([
  "function poolManager() view returns (address)",
  "function feeWallet() view returns (address)",
  "function feeBps() view returns (uint16)",
  "function MAX_FEE_BPS() view returns (uint16)",
]);
const POOL_VIEWS = parseAbi([
  "function poolManager() view returns (address)",
  "function platformRecipient() view returns (address)",
  "function MAX_LP_FEE_PIPS() view returns (uint24)",
  "function hook() view returns (address)",
]);
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const BUYER_VIEWS = parseAbi(["function launcher() view returns (address)", "function VERSION() view returns (uint256)"]);
const PAIR_VIEWS = parseAbi([
  "function usdc() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function venue() view returns (address)",
  "function hook() view returns (address)",
  "function poolManager() view returns (address)",
  "function pad() view returns (address)",
]);
const VIEWS = parseAbi([
  "function usdc() view returns (address)",
  "function feeWallet() view returns (address)",
  "function MAX_RECIPIENTS() view returns (uint256)",
  "function MAX_WALLETS() view returns (uint256)",
  "function swapTarget() view returns (address)",
]);
/** KyberSwap's MetaAggregationRouterV2 on Arc: the only target the swap router may be built for. */
export const KYBER_ROUTER_ARC = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";

async function isOurContract(kind: ArcContractKind, address: Address): Promise<boolean> {
  try {
    const pub = clientsFor("arc-mainnet").publicClient;
    const code = await pub.getCode({ address });
    if (!code || code === "0x") return false;
    if (kind === "arc-uni-router") {
      // UniRouter: wired to Arc's PoolManager and the fee wallet, at a fee under its own 1% cap
      const [pm, fw, bps, cap] = await Promise.all([
        pub.readContract({ address, abi: UNI_VIEWS, functionName: "poolManager" }),
        pub.readContract({ address, abi: UNI_VIEWS, functionName: "feeWallet" }),
        pub.readContract({ address, abi: UNI_VIEWS, functionName: "feeBps" }),
        pub.readContract({ address, abi: UNI_VIEWS, functionName: "MAX_FEE_BPS" }),
      ]);
      return pm.toLowerCase() === ARC_POOL_MANAGER && fw.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase() && cap === 100 && bps <= 100;
    }
    if (kind === "arc-unipool-hook") {
      // UniPoolHook: its ADDRESS carries the hook's flags, and it is wired to Arc's PoolManager and the fee wallet
      if ((Number(BigInt(address) & 0x3fffn)) !== 0x20c4) return false;
      const [pm, pr, cap] = await Promise.all([
        pub.readContract({ address, abi: POOL_VIEWS, functionName: "poolManager" }),
        pub.readContract({ address, abi: POOL_VIEWS, functionName: "platformRecipient" }),
        pub.readContract({ address, abi: POOL_VIEWS, functionName: "MAX_LP_FEE_PIPS" }),
      ]);
      return pm.toLowerCase() === ARC_POOL_MANAGER && pr.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase() && cap === 100_000;
    }
    if (kind === "arc-pair-launcher") {
      // ArcV4LauncherPair: Arc USDC + the fee wallet, wired to a venue that names it back, on Arc's PoolManager
      const [u, fr, venue, hook, pm] = await Promise.all([
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "usdc" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "feeRecipient" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "venue" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "hook" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "poolManager" }),
      ]);
      if (BigInt(venue) === 0n || BigInt(hook) === 0n) return false;
      const pad = await pub.readContract({ address: venue, abi: PAIR_VIEWS, functionName: "pad" });
      return u.toLowerCase() === ARC_USDC && fr.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase()
        && pm.toLowerCase() === ARC_POOL_MANAGER && pad.toLowerCase() === address.toLowerCase();
    }
    if (kind === "arc-clean-launcher") {
      // ArcV4LauncherClean: Arc USDC + the fee wallet, wired to a venue that names it back, on Arc's PoolManager
      // (same shape as the pair launcher; the difference is the clean, scanner-plain token it mints, off-chain of this check).
      const [u, fr, venue, hook, pm] = await Promise.all([
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "usdc" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "feeRecipient" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "venue" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "hook" }),
        pub.readContract({ address, abi: PAIR_VIEWS, functionName: "poolManager" }),
      ]);
      if (BigInt(venue) === 0n || BigInt(hook) === 0n) return false;
      const pad = await pub.readContract({ address: venue, abi: PAIR_VIEWS, functionName: "pad" });
      return u.toLowerCase() === ARC_USDC && fr.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase()
        && pm.toLowerCase() === ARC_POOL_MANAGER && pad.toLowerCase() === address.toLowerCase();
    }
    if (kind === "arc-pair-buyer") {
      // PairBuyIntentFactory: built on the REGISTERED pair launcher (the only venue source its intents trust)
      const registered = normAddr((await getArcContracts()).pairLauncher);
      if (!registered) return false;
      const [l, v] = await Promise.all([
        pub.readContract({ address, abi: BUYER_VIEWS, functionName: "launcher" }),
        pub.readContract({ address, abi: BUYER_VIEWS, functionName: "VERSION" }),
      ]);
      return l.toLowerCase() === registered.toLowerCase() && v === 2n;
    }
    if (kind === "arc-unibook") {
      // UniBook: built on the REGISTERED hook (register the hook first)
      const registeredHook = normAddr((await getArcContracts()).unipoolHook);
      if (!registeredHook) return false;
      const h = await pub.readContract({ address, abi: POOL_VIEWS, functionName: "hook" });
      return h.toLowerCase() === registeredHook.toLowerCase();
    }
    const [u, f, m] = await Promise.all([
      pub.readContract({ address, abi: VIEWS, functionName: "usdc" }),
      pub.readContract({ address, abi: VIEWS, functionName: "feeWallet" }),
      pub.readContract({ address, abi: VIEWS, functionName: MAX_FN[kind] }),
    ]);
    if (kind === "arc-bundle-swap") {
      const t = await pub.readContract({ address, abi: VIEWS, functionName: "swapTarget" });
      if (t.toLowerCase() !== KYBER_ROUTER_ARC.toLowerCase()) return false;
    }
    return u.toLowerCase() === ARC_USDC && f.toLowerCase() === BUNDLE_FEE_WALLET.toLowerCase() && m === MAX_OF[kind];
  } catch {
    return false; // unreadable = not verified; fail closed
  }
}

/** Every registered address ("" when unset / the store did not answer). */
export async function getArcContracts(): Promise<{ bundleRouter: string; bundleFunder: string; bundleTrader: string; bundleSwap: string; uniRouter: string; unipoolHook: string; unibook: string; pairLauncher: string; pairBuyer: string; cleanLauncher: string }> {
  const { v, read } = await kvRead<Store>(KEY, {});
  if (!read) return { bundleRouter: "", bundleFunder: "", bundleTrader: "", bundleSwap: "", uniRouter: "", unipoolHook: "", unibook: "", pairLauncher: "", pairBuyer: "", cleanLauncher: "" };
  return { bundleRouter: normAddr(v?.bundleRouter), bundleFunder: normAddr(v?.bundleFunder), bundleTrader: normAddr(v?.bundleTrader), bundleSwap: normAddr(v?.bundleSwap), uniRouter: normAddr(v?.uniRouter), unipoolHook: normAddr(v?.unipoolHook), unibook: normAddr(v?.unibook), pairLauncher: normAddr(v?.pairLauncher), pairBuyer: normAddr(v?.pairBuyer), cleanLauncher: normAddr(v?.cleanLauncher) };
}

/** The registered ArcBundleBuyRouter address, or "". */
export async function getArcBundleRouter(): Promise<string> {
  return (await getArcContracts()).bundleRouter;
}

/** Register a deployed contract. Requires the platform owner's personal_sign over
 *  arcContractMessage({address, at, kind}); fails CLOSED (400 bad input, 403 not the owner). */
export async function setArcContract(input: { kind?: unknown; address: unknown; at: unknown; signature: unknown }): Promise<string> {
  const kind: ArcContractKind = input.kind == null ? "arc-bundle-router" : isArcContractKind(input.kind) ? input.kind : (() => { throw Object.assign(new Error("unknown contract kind"), { status: 400 }); })();
  const address = normAddr(input.address);
  if (!address) throw Object.assign(new Error("a valid 0x contract address is required"), { status: 400 });
  if (typeof input.at !== "number" || !Number.isFinite(input.at) || Math.abs(Date.now() - input.at) > FEE_CLOCK_SKEW) {
    throw Object.assign(new Error("the signature timestamp is stale"), { status: 403 });
  }
  const signer = await recoverSettingSigner(arcContractMessage({ address, at: input.at, kind }), input.signature);
  if (!signer || !isFeeOwner(signer)) {
    throw Object.assign(new Error("signature is not from the platform-owner wallet"), { status: 403 });
  }
  // Users sign USDC permits to these addresses, so never register anything that isn't the contract
  // we built: it must have code, its IMMUTABLE usdc() / feeWallet() must be Arc USDC and the owner
  // fee wallet, and MAX_RECIPIENTS must match the kind. Catches a mis-pasted address before a permit.
  if (!(await isOurContract(kind, address as Address))) {
    throw Object.assign(new Error(`that address is not the ${kind} contract wired to Arc USDC and the fee wallet`), { status: 400 });
  }
  const field = FIELD[kind];
  await kvMutate<Store, void>(KEY, () => ({}), (s) => { s[field] = address; return { next: s, result: undefined }; });
  return address;
}

/** Back-compat alias (router only). */
export const setArcBundleRouter = (input: { address: unknown; at: unknown; signature: unknown }) => setArcContract({ ...input, kind: "arc-bundle-router" });
