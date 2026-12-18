// Any Arc token on other chains through Circle's CCTP for third-party tokens (CrossChainTokenService, "CCTPx"): the
// ONE module the Uni stocks, $UNIPAD and every UniPad-launched token use (owner 2026-11-02/03: "check if that helpful to
// move stocks crosschains .. if yes, let's go for it", then "let's go for 2-3": $UNIPAD and launched tokens too).
// OWNERLESS connections: the token stays LOCKED on Arc in its Circle TokenManager (LOCK_UNLOCK) and Circle mints a 1:1
// wrapper (CrossChainToken) on the other chain; moving back burns the wrapper and releases the token on Arc. No UniPad
// key can touch what is locked (no owner or operator is set; only Circle can step in, above a TVL threshold), and the
// token needs no mint rights for it. Registration is permanent and only ever on the token's home (Arc).
//
// Verified against the live mainnet service, not the docs (pump-launcher lib/crosschain/cts.ts, 2026-09-27; re-measured
// 2026-11-02/03 on Arc mainnet: registerOwnerlessToken simulates at 522,640 gas for a v2 Uni stock and 523,521 for
// $UNIPAD, a LaunchToken; testnet: a clean UniPadToken registered and Circle delivered its Base Sepolia wrapper in 11 s).
// Pure call builders + reads; nothing here signs.
import { encodeFunctionData, encodePacked, type Address, type Hex } from "viem";

/** CrossChainTokenService: the same CREATE3 address on every supported mainnet. */
export const CCTS: Address = "0x431871229103b780868f8C6BB820cd16ECf942BC";
export const ARC_DOMAIN = 26;
/** Where a token can go, cheapest first (Circle's wrapper deploy, quoted from Arc 2026-11-02, Arc USDC per token:
 *  OP 0.057, Base 0.088, Polygon 0.108, Avalanche 0.174, Arbitrum 0.207, Ethereum 7.85; a transfer Arc -> Base is ~0.056
 *  USDC forwarded, Base -> Arc ~0.0000085 ETH). */
export const CCTPX_DESTINATIONS = [
  { key: "op", name: "OP Mainnet", domain: 2, chainId: 10 },
  { key: "base", name: "Base", domain: 6, chainId: 8453 },
  { key: "polygon", name: "Polygon", domain: 7, chainId: 137 },
  { key: "avalanche", name: "Avalanche", domain: 1, chainId: 43114 },
  { key: "arbitrum", name: "Arbitrum", domain: 3, chainId: 42161 },
  { key: "ethereum", name: "Ethereum", domain: 0, chainId: 1 },
] as const;
export type CctpxDestination = (typeof CCTPX_DESTINATIONS)[number];
/** The chains a launched token goes to by default (owner 2026-11-03: OP, Base and Arbitrum). */
export const DEFAULT_DOMAINS = [2, 6, 3] as const;
export const destinationOf = (domain: number) => CCTPX_DESTINATIONS.find((d) => d.domain === domain) ?? null;
export const FINALITY = { fast: 1000, standard: 2000 } as const;
/** A deploy fee quoted in the chain's coin moves between quotes (26% over ~20 s, measured): sign at most this above
 *  the fee the owner reviewed. */
export const DEPLOY_FEE_HEADROOM_BPS = 3_000n;
/** Arc refuses a transaction above 2^24 gas; a registration is ~0.52M, so 10 per batch is ~5.2M. */
export const REGISTER_BATCH = 10;

const CLAIM = { name: "claim", type: "tuple", components: [{ name: "signedQuote", type: "bytes" }, { name: "refundAddress", type: "address" }] } as const;
export const CCTS_ABI = [
  { type: "function", name: "registerOwnerlessToken", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "tokenId", type: "bytes32" }] },
  { type: "function", name: "deployRemoteOwnerlessToken", stateMutability: "payable", inputs: [{ name: "token", type: "address" }, { name: "destinationDomain", type: "uint32" }, CLAIM], outputs: [] },
  { type: "function", name: "getOwnerlessTokenId", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ name: "tokenId", type: "bytes32" }] },
  { type: "function", name: "resolveTokenAddress", stateMutability: "view", inputs: [{ name: "tokenId", type: "bytes32" }], outputs: [{ name: "token", type: "address" }] },
  { type: "function", name: "resolveTokenManager", stateMutability: "view", inputs: [{ name: "tokenId", type: "bytes32" }], outputs: [{ name: "tokenManager", type: "address" }] },
  { type: "function", name: "crossChainTransfer", stateMutability: "payable",
    inputs: [
      { name: "tokenId", type: "bytes32" }, { name: "amount", type: "uint256" },
      { name: "destinationDomain", type: "uint32" }, { name: "destinationAddress", type: "bytes" },
      { name: "destinationCaller", type: "bytes32" }, { name: "minFinalityThreshold", type: "uint32" },
      CLAIM, { name: "autoExecuteHookData", type: "bool" }, { name: "hookData", type: "bytes" },
    ], outputs: [] },
] as const;
export const TOKEN_MANAGER_ABI = [
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "maxTransferAmount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

const ZERO32 = `0x${"0".repeat(64)}` as Hex;
const HEX64 = /^0x[0-9a-fA-F]{64}$/;
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a);
export const ERC20_MIN_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;
export interface Call { to: Address; data: Hex; value: bigint }

export function registerCall(token: Address): Call {
  if (!isAddr(token)) throw new Error("Not a token address.");
  return { to: CCTS, value: 0n, data: encodeFunctionData({ abi: CCTS_ABI, functionName: "registerOwnerlessToken", args: [token] }) };
}
export function deployRemoteCall(token: Address, destinationDomain: number, signedQuote: Hex, fee: bigint, refundTo: Address): Call {
  if (!isAddr(token) || !isAddr(refundTo)) throw new Error("Not an address.");
  if (fee <= 0n || !/^0x([0-9a-fA-F]{2})+$/.test(signedQuote)) throw new Error("A wrapper deploy needs Circle's signed quote and its fee.");
  return { to: CCTS, value: fee, data: encodeFunctionData({ abi: CCTS_ABI, functionName: "deployRemoteOwnerlessToken", args: [token, destinationDomain, { signedQuote, refundAddress: refundTo }] }) };
}
/** Move `amount` of a registered token to `recipient` on `destinationDomain`. The token's TokenManager must be approved
 *  first (approvals target the manager, not the service). The fee is paid as value against Circle's signed quote. */
export function transferCall(p: { tokenId: Hex; amount: bigint; destinationDomain: number; recipient: Address; signedQuote: Hex; fee: bigint; refundTo: Address; fast?: boolean }): Call {
  if (p.amount <= 0n) throw new Error("The amount must be positive.");
  if (!HEX64.test(p.tokenId)) throw new Error("A token id is 32 bytes.");
  if (!isAddr(p.recipient) || !isAddr(p.refundTo)) throw new Error("The recipient must be a non-zero address.");
  if (p.fee < 0n || !/^0x([0-9a-fA-F]{2})+$/.test(p.signedQuote)) throw new Error("A transfer needs Circle's signed quote.");
  return {
    to: CCTS, value: p.fee,
    data: encodeFunctionData({
      abi: CCTS_ABI, functionName: "crossChainTransfer",
      args: [p.tokenId, p.amount, p.destinationDomain, encodePacked(["address"], [p.recipient]), ZERO32, p.fast ? FINALITY.fast : FINALITY.standard, { signedQuote: p.signedQuote, refundAddress: p.refundTo }, false, "0x"],
    }),
  };
}

/** The Iris quote request body: a wrapper deploy, or a transfer (forwarded = Circle delivers, the recipient needs no gas). */
export function quoteBody(kind: "deploy" | "transfer", p: { amount?: bigint; fast?: boolean; forwardTo?: Address | null } = {}): string {
  if (kind === "deploy") return JSON.stringify({ amount: "1", feeToken: "0x0000000000000000000000000000000000000000", requests: [{ type: "FORWARD", params: { msgType: "DeployTokenMessage", autoExecuteHookData: false } }] });
  const requests: unknown[] = [];
  if (p.fast) requests.push({ type: "PRE_FINALITY" });
  if (p.forwardTo) requests.push({ type: "FORWARD", params: { msgType: "TransferMessage", destinationAddress: p.forwardTo } });
  return JSON.stringify({ amount: String(p.amount ?? 0n), feeToken: "0x0000000000000000000000000000000000000000", requests });
}
export function isQuoteDomain(d: number): boolean {
  return d === ARC_DOMAIN || CCTPX_DESTINATIONS.some((x) => x.domain === d);
}
