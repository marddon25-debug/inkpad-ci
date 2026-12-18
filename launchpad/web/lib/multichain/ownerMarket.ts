// A Starknet market (UniOracleExtension, web/cairo/oracle_pool) set up from the OWNER'S OWN WALLETS (/owner/starknet-market):
// the same market the automatic setup job builds (lib/server/multichain/starknetSetupDrivers.ts), but every step signed
// by the owner - no platform account holds the STRK or the inventory. The owner's Starknet account is owner, treasury,
// platform-fee and creator-fee recipient; the keeper's pusher and guardian are the only other roles.
// Pure: limits, constructor, the calls of each step and the market's address (tested in scripts/multichain-owner-market.test.mjs).
import { hash } from "starknet";
import { limitsWords, pathAFeeBps, type MarketFeeChoice, type MarketLimitsRaw } from "./starknetSetup";
import type { StarknetWarpNet } from "./starknet";
import { hexFelt, u256, type SnCall } from "../starknet/encode";

/** Test-market limits by USD (max fill per trade, outflow per hour on each side), at the token's and STRK's prices. */
export function ownerLimits(p: { maxFillUsd: number; windowUsd: number; tokenUsd: number; strkUsd: number }): MarketLimitsRaw {
  if (!(p.tokenUsd > 0) || !(p.strkUsd > 0)) throw new Error("No price for the token or STRK.");
  if (!(p.maxFillUsd > 0) || !(p.windowUsd >= p.maxFillUsd)) throw new Error("The window must be at least one max fill.");
  const fri = (usd: number) => BigInt(Math.floor((usd / p.strkUsd) * 1e6)) * 10n ** 12n;
  const tokens = (usd: number) => BigInt(Math.floor((usd / p.tokenUsd) * 1e6)) * 10n ** 12n;
  return {
    minFillQuote: fri(0.01), maxFillTokens: tokens(p.maxFillUsd), maxFillQuote: fri(p.maxFillUsd),
    windowTokensOut: tokens(p.windowUsd), windowQuoteOut: fri(p.windowUsd), window: 3_600n,
    maxAge: 600n, aSpreadBps: 30n, reachTicks: 200n,
  };
}

export interface OwnerMarketPlan {
  net: StarknetWarpNet;
  classHash: string;
  copy: string; // the token's Starknet copy
  owner: string; // the owner's Starknet account
  pusher: string;
  guardian: string; // also the keeper role (the keeper never uses it)
  limits: MarketLimitsRaw;
  fee: MarketFeeChoice; // this chain's extra fee
  salt: string;
}

/** The constructor, in the order the extension takes it (the setup job's extCtor with the owner in every platform role). */
export function ownerMarketCtor(p: OwnerMarketPlan): string[] {
  const words = [
    p.net.ekubo.core, p.copy, p.net.strk, p.owner, p.pusher, p.guardian, p.guardian, p.owner,
    ...limitsWords(p.limits), BigInt(p.fee.buyBps), BigInt(p.fee.sellBps), BigInt(p.fee.creatorShareBps), p.owner, p.owner,
  ];
  return words.map((w) => hexFelt(BigInt(w)));
}

/** Where the UDC puts it (unique: the owner's account is mixed into the salt). */
export function ownerMarketAddress(p: OwnerMarketPlan): string {
  return "0x" + BigInt(hash.calculateContractAddressFromHash(hash.computePedersenHash(hexFelt(BigInt(p.owner)), p.salt), p.classHash, ownerMarketCtor(p), p.net.udc)).toString(16).padStart(64, "0");
}

/** Deploy PAUSED in one transaction: nothing trades until the keeper has pushed and the owner unpauses. */
export function deployCalls(p: OwnerMarketPlan): SnCall[] {
  for (const [k, v] of [["copy", p.copy], ["owner", p.owner], ["pusher", p.pusher], ["guardian", p.guardian]] as const) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(v) || BigInt(v) === 0n) throw new Error(`The ${k} address is missing.`);
  }
  if (BigInt(p.pusher) === BigInt(p.owner)) throw new Error("The pusher must be the keeper's own account, not the owner's.");
  const ctor = ownerMarketCtor(p);
  const ext = ownerMarketAddress(p);
  return [
    { contract_address: p.net.udc, entry_point: "deploy_contract", calldata: [hexFelt(BigInt(p.classHash)), p.salt, "0x1", hexFelt(ctor.length), ...ctor] },
    { contract_address: ext, entry_point: "set_paused", calldata: ["0x1"] },
  ];
}

/** STRK inventory: a plain transfer to the market (it counts its own balance). */
export const strkInventoryCalls = (net: StarknetWarpNet, ext: string, amount: bigint): SnCall[] => {
  if (amount <= 0n) throw new Error("Enter an amount of STRK.");
  return [{ contract_address: net.strk, entry_point: "transfer", calldata: [hexFelt(BigInt(ext)), ...u256(amount)] }];
};

/** Path A (the Ekubo pool routers and AVNU reach): its fee is Arc's larger side + this chain's larger extra + 50 bps. */
export const openCalls = (ext: string, arcSideBps: number, fee: MarketFeeChoice): SnCall[] =>
  [{ contract_address: ext, entry_point: "open", calldata: [hexFelt(pathAFeeBps(arcSideBps, fee)), hexFelt(100), "0x0", "0x0"] }];

export const unpauseCalls = (ext: string): SnCall[] => [{ contract_address: ext, entry_point: "set_paused", calldata: ["0x0"] }];
