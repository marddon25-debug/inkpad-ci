// ── USDC → ARC over Circle's CCTP V2 (Cross-Chain Transfer Protocol) ──
//
// Arc's gas coin IS USDC, and Circle's own burn-and-mint protocol is the canonical way
// to move USDC onto it: the user's wallet burns USDC on the source chain, Circle's
// attestation service signs the burn, and `receiveMessage` on Arc mints the same amount
// of native USDC to the recipient. No liquidity pool, no wrapped IOU, no contract of ours
// in the path, and nothing custodied - the only parties are the user's wallet and Circle.
//
// Everything below is pure (no I/O) so it can be unit-tested with plain node. Addresses
// are Circle's canonical CCTP V2 deployments, identical on every EVM chain, and they are
// VERIFIED on-chain - by scripts/cctp-discover.mjs at generation time and again by the
// bridge UI before a burn - never trusted from this file alone (a deterministic deploy
// can put a different contract at the same address on another chain).
import { isAddress as viemIsAddress } from "viem";

const HEX40 = /^0x[0-9a-fA-F]{40}$/;

export const ARC_CHAIN_ID = 5042;
export const ARC_DOMAIN = 26; // Arc's CCTP domain (MessageTransmitterV2.localDomain() on 5042)
/** The ERC-20 interface of Arc's native USDC (6 decimals; the same money the gas coin
 *  reports at 18). CCTP mints through this interface, so a mint lands as spendable gas. */
export const ARC_USDC = "0x3600000000000000000000000000000000000000" as const;
/** Circle's public Arc mainnet endpoint (wallet-addable, CORS-enabled; no key in the URL). */
export const ARC_PUBLIC_RPC = "https://rpc.mainnet.arc.io";
/** Arc's explorer LINKS: Etherscan (api.etherscan.io/v2/chainlist lists "Arc Mainnet" 5042 at arc.etherscan.io).
 *  It puts bots through a Cloudflare check, so it is never fetched; reads use Circle's Blockscout (explorer.arc.io). */
export const ARC_EXPLORER = "https://arc.etherscan.io"; // links; Blockscout (explorer.arc.io) stays the API
export const USDC_DECIMALS = 6;
/** Measured 2026-09-16 over 10,000 blocks: 0.507 s. Used only to turn an expiry BLOCK into
 *  a human deadline; the block number itself is the truth. */
export const ARC_BLOCK_SECONDS = 0.5;

/** One side of a CCTP lane. The generated source list (lib/generated/cctpChains.ts) has this
 *  shape; Arc itself is the fixed `ARC_LANE` so the bridge can run in BOTH directions. */
export interface CctpLane {
  id: number; key: string; name: string; domain: number; usdc: `0x${string}`;
  burnLimitPerMessage: string; rpc: string; explorer: string; logoURI: string; multicall3: boolean;
}
/** Arc as a lane: verified on-chain 2026-09-16 - messenger registered for Ethereum/Base/Arbitrum,
 *  their USDC mapped to the 0x3600… predeploy, burn limit 10M USDC/msg, Multicall3 at the
 *  canonical address (3,808 bytes). `logoURI` is empty on purpose: the UI draws Arc's mark. */
export const ARC_LANE: CctpLane = {
  id: ARC_CHAIN_ID, key: "arc", name: "Arc", domain: ARC_DOMAIN, usdc: ARC_USDC, burnLimitPerMessage: "10000000000000",
  rpc: ARC_PUBLIC_RPC, explorer: ARC_EXPLORER, logoURI: "", multicall3: true,
};
/** Fallback endpoints, all CORS-enabled and chain-id-checked (2026-09-16). The DEFAULT Base
 *  endpoint (mainnet.base.org) answers 429 to three of eight parallel calls, and one throttled
 *  read surfaces as "HTTP request failed." - so every read gets a second and third door. Used
 *  by the browser (lib/wagmi.ts) and by the server's read clients alike. */
export const RPC_ALTERNATES: Record<number, string[]> = {
  // Ink: page reads fall over to these when the default endpoint fails. All three measured 2026-12-18 from a browser
  // origin: CORS open, answering in 0.11-0.46 s, at the chain's head. (A wallet still gets the one official URL.)
  57073: ["https://rpc-qnd.inkonchain.com", "https://ink.gateway.tenderly.co", "https://ink.drpc.org"],
  8453: ["https://base-rpc.publicnode.com", "https://base.drpc.org"],
  1: ["https://eth.drpc.org", "https://cloudflare-eth.com"],
  42161: ["https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.drpc.org"],
  10: ["https://optimism-rpc.publicnode.com", "https://optimism.drpc.org"],
  137: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
  43114: ["https://avalanche-c-chain-rpc.publicnode.com", "https://avalanche.drpc.org"],
  [ARC_CHAIN_ID]: ["https://arc.gateway.tenderly.co", "https://rpc.blockdaemon.mainnet.arc.io", "https://arc-mainnet.drpc.org", "https://5042.rpc.thirdweb.com"], // fastest first (measured 2026-10-26)
  // XDC's default endpoint rate-limits a burst of reads hard enough that lane discovery lost
  // the chain entirely over it. Both verified 2026-09-16: CORS `*` and answering chainId 0x32.
  50: ["https://rpc.xinfin.network", "https://rpc.xdcrpc.com"],
  // zkSync Era (launchpad chain since 2026-10-15; not a CCTP lane). Its one official endpoint
  // otherwise carries every browser read. Both verified 2026-10-16: CORS `*`, chainId 0x144.
  324: ["https://zksync.drpc.org", "https://1rpc.io/zksync2-era"],
};
/** Typical block time per chain, for turning a fast-message expiry BLOCK into a human deadline.
 *  Estimates only; the block number is the truth. */
export const BLOCK_SECONDS: Record<number, number> = {
  1: 12, 8453: 2, 10: 2, 42161: 0.25, 137: 2, 43114: 2, 130: 1, 59144: 2, 146: 0.5, 480: 2, 1329: 0.4, 999: 1,
  57073: 1, 143: 0.4, 98866: 2, 25: 5, 1776: 0.7, 2818: 1, 1672: 1, 9745: 1, 50: 2, [ARC_CHAIN_ID]: ARC_BLOCK_SECONDS,
};
export const blockSecondsFor = (chainId: number): number => BLOCK_SECONDS[chainId] ?? 2;
/** Chains built on Arbitrum's stack. There `block.number` inside the EVM is the ETHEREUM block,
 *  so a CCTP message's `expirationBlock` counts L1 blocks, not the chain's own (Circle's
 *  technical guide names Arbitrum, EDGE and Plume; EDGE is not a lane here). Compared against
 *  the L2 head, which is ~20x larger, every fast message looked expired the moment it landed. */
export const ARB_STACK_CHAIN_IDS: ReadonlySet<number> = new Set([42161, 98866]);
/** Seconds per block of the clock a destination's `expirationBlock` counts in. */
export const expiryBlockSecondsFor = (chainId: number): number => (ARB_STACK_CHAIN_IDS.has(chainId) ? BLOCK_SECONDS[1] : blockSecondsFor(chainId));

// ── the platform's own bridge fee ──────────────────────────────────────────────────────
// A service fee is ordinary for a bridge. It is DISCLOSED, always: the quote shows the fee
// line and "You receive" is net of it, because the alternative does not work here even on its
// own terms - a CCTP burn and its mint are both public on-chain, so anyone who sends 250 and
// receives 245 can see where the rest went, and the first person who checks tells everyone.
//
// Mechanically it can only be taken on the SOURCE chain: `receiveMessage` mints to the
// `mintRecipient` sealed inside Circle's attested message, so no amount can be diverted at the
// destination, by us or by anyone. So the fee is a USDC transfer on the source chain and the
// burn carries the remainder. `feeRecipient` unset => NO fee (fail closed; a fee to a wrong or
// zero address is unrecoverable).
export const DEFAULT_BRIDGE_FEE_BPS = 110; // 1.10% since 2026-10-29 (prod sets it explicitly in fly/starkpad.build.env); = lib/bridge/fee.ts BRIDGE_FEE_DEFAULT_BPS
export const MAX_BRIDGE_FEE_BPS = 500;     // a hard ceiling this app will not quote past
export interface BridgeFeeConfig { bps: number; recipient: `0x${string}` | null }
/** Reads the operator's fee settings. Anything unparsable or out of range means NO fee. */
export function bridgeFeeConfig(env: { bps?: string; recipient?: string }): BridgeFeeConfig {
  const recipient = (env.recipient ?? "").trim();
  if (!HEX40.test(recipient) || /^0x0{40}$/i.test(recipient)) return { bps: 0, recipient: null };
  // A mixed-case value carries an EIP-55 checksum, so hold it to the same bar as an address a
  // user types. One wrong character that still leaves 40 hex digits would send 2% of every
  // bridge, forever, to an address nobody controls - and this file's own note says that is
  // unrecoverable. All-lowercase input has no checksum to check and is accepted as before.
  if (/[A-F]/.test(recipient) && !viemIsAddress(recipient, { strict: true })) return { bps: 0, recipient: null };
  const raw = (env.bps ?? "").trim();
  const n = raw === "" ? DEFAULT_BRIDGE_FEE_BPS : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_BRIDGE_FEE_BPS) return { bps: 0, recipient: null };
  return { bps: Math.round(n), recipient: recipient.toLowerCase() as `0x${string}` };
}
/** The platform fee on `amount`, rounded DOWN so the fee can never exceed the stated rate. */
export function bridgeFeeFor(amount: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps <= 0 || bps > MAX_BRIDGE_FEE_BPS || amount <= 0n) return 0n;
  return (amount * BigInt(bps)) / 10_000n;
}
// Bridge referrals: the referrer earns REFERRAL_FEE_SHARE_PCT (20%) of the fee their referee
// generates. The rate (bps of the bridged amount) is DERIVED from the live fee by
// bridgeReferralBps() in lib/bridge/fee.ts - the single source the server credits with and the
// browser quotes - so at the live 1.1% fee it is 22 bps (at 1% it was 20, at 2% it would be 40), always
// exactly 20% of the fee. It used to be a static 20 here, which would silently become 10% of the
// fee if the fee were ever moved to 2%; deriving it closes that gap. Paid OUT of the fee, so the
// user pays exactly what was quoted.

// ── the Arc gas reserve ────────────────────────────────────────────────────────────────
// On Arc the gas coin IS USDC, so the money being bridged and the money that pays to bridge it
// are one balance. This is what "max" holds back and what a burn refuses to go below.
/** approve (~60k) + the fee transfer (~65k) + depositForBurn (~110k), rounded up. */
export const BRIDGE_FLOW_GAS = 320_000n;
/** 0.01 USDC. Never advertise a "max" that leaves too little to sign with, even if the chain
 *  reports a price of zero. */
export const MIN_GAS_RESERVE = 10_000n;
/** 0.50 USDC. A price spike must not quietly swallow a large part of someone's balance. */
export const MAX_GAS_RESERVE = 500_000n;
/** Turn a native gas cost in wei into the USDC (6 dp) reserve to keep back, clamped.
 *  The 1e12 is Arc counting one asset two ways - native at 18 dp, ERC-20 at 6 - not a
 *  conversion between two different coins. Rounds UP: reserving a hair too much costs a
 *  fraction of a cent, reserving too little costs the user a failed transaction. */
export function gasReserveUsdc(weiCost: bigint): bigint {
  if (weiCost <= 0n) return MIN_GAS_RESERVE;
  const usdc = (weiCost + 999_999_999_999n) / 1_000_000_000_000n;
  return usdc < MIN_GAS_RESERVE ? MIN_GAS_RESERVE : usdc > MAX_GAS_RESERVE ? MAX_GAS_RESERVE : usdc;
}

export const bpsPercent = (bps: number): string => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

/** Circle's CCTP V2 contracts - the SAME addresses on every supported EVM chain, Arc included. */
export const CCTP_V2 = {
  tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
  messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
  tokenMinter: "0xfd78EE919681417d192449715b2594ab58f5D002",
} as const;
/** keccak256("DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)") */
export const DEPOSIT_FOR_BURN_TOPIC = "0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5";

/** Circle's attestation service (mainnet). Status + attestation lookups, keyless. */
export const IRIS_API = "https://iris-api.circle.com";

/** CCTP V2 finality thresholds: 1000 = "fast" (soft finality, small fee, expires on the
 *  destination), 2000 = "standard" (hard finality, free). Passed as minFinalityThreshold. */
export const FINALITY = { fast: 1000, standard: 2000 } as const;
export type TransferMode = keyof typeof FINALITY;

// ── Circle's Forwarding Service ──
// A burn made with `depositForBurnWithHook` and this hook asks Circle to submit the mint on the
// destination ITSELF: the recipient needs no gas there and nobody has to come back to finish.
//
// What it costs, measured 2026-09-27 on 44 real forwarded burns (40 from Base, 4 from Arc):
// every burn Circle forwarded was charged feeExecuted == maxFee. Circle spends whatever maxFee
// leaves over the protocol fee as destination priority fee and refunds none of it, so with
// forwarding maxFee is the PRICE, not a ceiling - the quote shows it as such. The two burns
// Circle refused to forward (forwardState FAILED) had a maxFee that could not cover delivery,
// and were charged only the protocol fee; their recipients have to mint for themselves.
/** Circle's v0 single-hook format: "cctp-forward" padded to 24 bytes, uint32 version 0, uint32
 *  payload length 0. Forwarding refuses a burn with a destinationCaller, so none is ever set. */
export const FORWARD_HOOK_DATA = "0x636374702d666f72776172640000000000000000000000000000000000000000" as const;
/** The 24-byte hook name every forwarding frame opens with, in v0 and v1 alike. */
const FORWARD_NAME_HEX = `636374702d666f7277617264${"0".repeat(24)}`;
export const isForwardHook = (hookData: unknown): boolean => typeof hookData === "string" && hookData.toLowerCase().startsWith(`0x${FORWARD_NAME_HEX}`);
/** How long Circle gets to deliver after the attestation lands, before anyone else (our relayer,
 *  the user's wallet) is offered the mint. Circle usually delivers within seconds; a mint that
 *  races it only burns the racer's gas and changes nothing for the recipient. */
export const FORWARD_GRACE_MS = 3 * 60_000;
export type ForwardPhase = "pending" | "delivered" | "failed";
/** Circle's `forwardState`. Seen in the wild: COMPLETE and CONFIRMED (both carry the mint's
 *  hash), FAILED (never forwarded), PENDING, and SENT (the forwarder has broadcast its mint: 23 of
 *  68 live deliveries read SENT while the mint was already on-chain). An unknown word is "pending":
 *  the grace period, not the vocabulary, decides when to stop waiting. */
export function forwardPhase(state: unknown): ForwardPhase {
  const s = typeof state === "string" ? state.trim().toUpperCase() : "";
  return s === "FAILED" ? "failed" : s === "COMPLETE" || s === "CONFIRMED" ? "delivered" : "pending";
}
/** May someone other than Circle mint a forwarded transfer now? At once when Circle says it will
 *  not; after FORWARD_GRACE_MS from the attestation otherwise. A delivery Circle reports as done
 *  is given five times as long, since its mint is already mined and only the read is behind -
 *  but not for ever: a stuck row must always end with a button. */
export function forwardFallbackOpen(state: unknown, attestedAt: number | undefined, now: number): boolean {
  const p = forwardPhase(state);
  if (p === "failed") return true;
  if (attestedAt === undefined || !Number.isFinite(attestedAt)) return false;
  return now - attestedAt >= (p === "delivered" ? 5 : 1) * FORWARD_GRACE_MS;
}
/** Circle's delivery price for one lane: gas estimates plus the service fee, USDC base units. */
export interface ForwardFee { low: bigint; med: bigint; high: bigint }
/** Anything above this is read as a malformed answer, not a price (Ethereum, the dearest
 *  destination, measured 5.53 USDC). */
const MAX_FORWARD_FEE = 50_000_000n;
const feeUnits = (v: unknown): bigint | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v)
  : typeof v === "string" && /^\d{1,15}$/.test(v.trim()) ? BigInt(v.trim()) : null;
/** Circle's live API answers `med`; its OpenAPI spec says `medium`. Either is accepted, and an
 *  estimate that is missing, negative, out of order or absurd means "not offered". */
export function parseForwardFee(raw: unknown): ForwardFee | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const low = feeUnits(r.low), med = feeUnits(r.med ?? r.medium), high = feeUnits(r.high);
  if (low === null || med === null || high === null || low > med || med > high || high > MAX_FORWARD_FEE) return null;
  return { low, med, high };
}
/** What delivery is authorised to cost: the HIGH estimate plus 10%, rounded up. Circle spends
 *  all of it, so this is the price the quote shows; the 10% keeps a quote that is a minute old
 *  from being refused at the burn over an ordinary tick in gas. */
export const forwardBudget = (f: ForwardFee): bigint => f.high + (f.high + 9n) / 10n;

// ── ABI fragments (only what the bridge calls) ──
export const tokenMessengerV2Abi = [
  { type: "function", name: "depositForBurn", stateMutability: "nonpayable",
    inputs: [
      { name: "amount", type: "uint256" }, { name: "destinationDomain", type: "uint32" },
      { name: "mintRecipient", type: "bytes32" }, { name: "burnToken", type: "address" },
      { name: "destinationCaller", type: "bytes32" }, { name: "maxFee", type: "uint256" },
      { name: "minFinalityThreshold", type: "uint32" },
    ], outputs: [] },
  { type: "function", name: "depositForBurnWithHook", stateMutability: "nonpayable",
    inputs: [
      { name: "amount", type: "uint256" }, { name: "destinationDomain", type: "uint32" },
      { name: "mintRecipient", type: "bytes32" }, { name: "burnToken", type: "address" },
      { name: "destinationCaller", type: "bytes32" }, { name: "maxFee", type: "uint256" },
      { name: "minFinalityThreshold", type: "uint32" }, { name: "hookData", type: "bytes" },
    ], outputs: [] },
  { type: "function", name: "remoteTokenMessengers", stateMutability: "view", inputs: [{ name: "domain", type: "uint32" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "localMinter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const messageTransmitterV2Abi = [
  { type: "function", name: "receiveMessage", stateMutability: "nonpayable", inputs: [{ name: "message", type: "bytes" }, { name: "attestation", type: "bytes" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "localDomain", stateMutability: "view", inputs: [], outputs: [{ type: "uint32" }] },
  { type: "function", name: "usedNonces", stateMutability: "view", inputs: [{ name: "nonce", type: "bytes32" }], outputs: [{ type: "uint256" }] },
] as const;

export const tokenMinterV2Abi = [
  { type: "function", name: "getLocalToken", stateMutability: "view", inputs: [{ name: "remoteDomain", type: "uint32" }, { name: "remoteToken", type: "bytes32" }], outputs: [{ type: "address" }] },
  { type: "function", name: "burnLimitsPerMessage", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export const erc20Abi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

// ── addresses / hashes ──
/** Shape only - for machine-produced values (contract reads, generated config). */
export const isAddress = (a: unknown): a is `0x${string}` => typeof a === "string" && HEX40.test(a);
/** For values a HUMAN typed or pasted: a mixed-case address must also carry a valid EIP-55
 *  checksum. One corrupted character in a checksummed address fails here instead of
 *  minting to an address nobody controls. All-lowercase input has no checksum to check. */
export const isSafeRecipient = (a: unknown): a is `0x${string}` => isAddress(a) && viemIsAddress(a, { strict: true });
export const isTxHash = (h: unknown): h is `0x${string}` => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);

/** CCTP addresses recipients/callers as left-padded bytes32 (chain-agnostic encoding). */
export function addressToBytes32(addr: string): `0x${string}` {
  if (!isAddress(addr)) throw new Error(`not an EVM address: ${addr}`);
  return `0x${"0".repeat(24)}${addr.slice(2).toLowerCase()}`;
}
export function bytes32ToAddress(b32: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{64}$/.test(b32) || !/^0x0{24}/.test(b32)) throw new Error(`not an address-shaped bytes32: ${b32}`);
  return `0x${b32.slice(26).toLowerCase()}`;
}
export const ZERO_BYTES32 = `0x${"0".repeat(64)}` as const;

// ── amounts ──
/** "12.5" → 12500000n. Rejects anything that is not a plain non-negative decimal with at
 *  most 6 fractional digits - a 7th digit is NOT rounded, because a silent rounding is how
 *  a user sends a different amount than the one they typed. Returns null when invalid. */
export function parseUsdc(text: string): bigint | null {
  const t = (text ?? "").trim();
  if (!/^\d+(\.\d{0,6})?$/.test(t) && !/^\.\d{1,6}$/.test(t)) return null;
  const [whole = "0", frac = ""] = t.split(".");
  return BigInt(whole || "0") * 10n ** 6n + BigInt((frac + "000000").slice(0, 6));
}
export function formatUsdc(raw: bigint, maxFrac = 6): string {
  const neg = raw < 0n; const v = neg ? -raw : raw;
  const whole = v / 1_000_000n; const frac = (v % 1_000_000n).toString().padStart(6, "0").slice(0, maxFrac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
/** Native Arc USDC (18 decimals) for display. */
export function formatNative(wei: bigint, maxFrac = 4): string {
  const n = Number(wei) / 1e18;
  return n === 0 ? "0" : n < 10 ** -maxFrac ? `<${(10 ** -maxFrac).toFixed(maxFrac)}` : n.toLocaleString("en-US", { maximumFractionDigits: maxFrac });
}

// ── fees ──
/** Circle quotes the fast-transfer fee in basis points, possibly fractional (0.325 bps).
 *  maxFee = ceil(amount × bps / 10_000) computed in integers (bps scaled by 1e6 so six
 *  decimals of a bp stay exact), plus one base unit of headroom against a quote refresh
 *  between quoting and burning. Circle charges the ACTUAL fee (≤ maxFee); headroom is never
 *  taken. An UNDER-quoted maxFee is not refused by Circle - the burn is silently attested
 *  at standard finality instead, so rounding always goes up. */
export function maxFeeFor(amount: bigint, minimumFeeBps: number): bigint {
  if (!(minimumFeeBps >= 0) || !Number.isFinite(minimumFeeBps)) throw new Error("bad fee bps");
  if (minimumFeeBps === 0) return 0n;
  const scaled = BigInt(Math.round(minimumFeeBps * 1_000_000)); // 0.325 bps → 325000
  const denom = 10_000n * 1_000_000n;
  return (amount * scaled + denom - 1n) / denom + 1n;
}

export interface FeeSchedule {
  fastBps: number | null; standardBps: number;
  /** Circle's delivery price per mode (asked with `?forward=true`). null = not offered on this
   *  lane or not asked for - never "free". */
  forward: { fast: ForwardFee | null; standard: ForwardFee | null };
}
/** Parses Circle's `GET /v2/burn/USDC/fees/{src}/{dst}` rows into the two modes. A missing
 *  (or unparseable) fast row means fast is not offered on this lane - never "free". */
export function feeSchedule(rows: unknown): FeeSchedule {
  const out: FeeSchedule = { fastBps: null, standardBps: 0, forward: { fast: null, standard: null } };
  if (!Array.isArray(rows)) throw new Error("bad fee response");
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const t = Number((r as any).finalityThreshold);
    const raw = (r as any).minimumFee;
    const fee = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(fee) || fee < 0) continue;
    const fwd = parseForwardFee((r as any).forwardFee);
    if (t === FINALITY.fast) { out.fastBps = fee; out.forward.fast = fwd; }
    else if (t === FINALITY.standard) { out.standardBps = fee; out.forward.standard = fwd; }
  }
  return out;
}

// ── the CCTP V2 message ──
/** Header: version(4) · sourceDomain(4) · destinationDomain(4) · nonce(32) · sender(32) ·
 *  recipient(32) · destinationCaller(32) · minFinality(4) · finalityExecuted(4) = 148 bytes,
 *  then the BurnMessageV2 body. */
export const MESSAGE_HEADER_BYTES = 148;
export function messageHeader(message: string): { version: number; sourceDomain: number; destinationDomain: number; nonce: `0x${string}`; minFinalityThreshold: number; finalityThresholdExecuted: number } {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(message) || message.length < 2 + 2 * MESSAGE_HEADER_BYTES) throw new Error("not a CCTP message");
  const h = message.slice(2);
  const u32At = (byteOff: number) => Number.parseInt(h.slice(byteOff * 2, byteOff * 2 + 8), 16);
  return { version: u32At(0), sourceDomain: u32At(4), destinationDomain: u32At(8), nonce: `0x${h.slice(24, 24 + 64).toLowerCase()}`, minFinalityThreshold: u32At(140), finalityThresholdExecuted: u32At(144) };
}
/** BurnMessageV2 body: version(4) · burnToken(32) · mintRecipient(32) · amount(32) ·
 *  messageSender(32) · maxFee(32) · feeExecuted(32) · expirationBlock(32) · hookData (packed,
 *  to the end). `expirationBlock` is the DESTINATION block after which a fast message can no
 *  longer be received (0 = never; an L1 block on ARB-stack chains); Circle's re-attest endpoint
 *  refreshes it. */
export function burnBody(message: string): { bodyVersion: number; burnToken: `0x${string}`; mintRecipient: `0x${string}`; amount: bigint; messageSender: `0x${string}`; maxFee: bigint; feeExecuted: bigint; expirationBlock: bigint; hookData: `0x${string}` } {
  messageHeader(message);
  const h = message.slice(2); const off = MESSAGE_HEADER_BYTES * 2;
  if (h.length < off + 8 + 64 * 7) throw new Error("not a CCTP burn message");
  const word = (i: number) => h.slice(off + 8 + 64 * i, off + 8 + 64 * (i + 1));
  const addr = (w: string) => `0x${w.slice(24).toLowerCase()}` as `0x${string}`;
  return {
    bodyVersion: Number.parseInt(h.slice(off, off + 8), 16),
    burnToken: addr(word(0)), mintRecipient: addr(word(1)), amount: BigInt(`0x${word(2)}`), messageSender: addr(word(3)),
    maxFee: BigInt(`0x${word(4)}`), feeExecuted: BigInt(`0x${word(5)}`), expirationBlock: BigInt(`0x${word(6)}`),
    hookData: `0x${h.slice(off + 8 + 64 * 7).toLowerCase()}`,
  };
}

/** The burn a receipt actually performed, read from the DepositForBurn log Circle's messenger
 *  emits - the only proof that a mined transaction burned anything. A wallet "cancel" mines a
 *  0-value self-transfer with status success and NO such log; a "speed-up" mines under a
 *  different hash. Both are caught by insisting on this log, never on receipt.status. */
export interface BurnLog { burnToken: `0x${string}`; amount: bigint; depositor: `0x${string}`; mintRecipient: `0x${string}`; destinationDomain: number; maxFee: bigint; minFinalityThreshold: number; hookData: `0x${string}` }
/** The event's trailing `bytes hookData`: word 6 is its offset, then a length word and the
 *  bytes. Anything out of range reads as no hook - which is what a plain `depositForBurn` has. */
function eventHookData(d: string): `0x${string}` {
  const off = Number.parseInt(d.slice(6 * 64, 7 * 64), 16) * 2;
  if (!Number.isSafeInteger(off) || off < 7 * 64 || off + 64 > d.length) return "0x";
  const len = Number.parseInt(d.slice(off, off + 64), 16) * 2;
  if (!Number.isSafeInteger(len) || off + 64 + len > d.length) return "0x";
  return `0x${d.slice(off + 64, off + 64 + len).toLowerCase()}`;
}
export function burnFromReceiptLogs(logs: ReadonlyArray<{ address: string; topics: ReadonlyArray<string>; data: string }>): BurnLog | null {
  for (const l of logs) {
    if (l.address.toLowerCase() !== CCTP_V2.tokenMessenger.toLowerCase()) continue;
    if ((l.topics[0] ?? "").toLowerCase() !== DEPOSIT_FOR_BURN_TOPIC || l.topics.length < 4) continue;
    const d = l.data.slice(2); if (d.length < 64 * 7) continue;
    const w = (i: number) => d.slice(i * 64, i * 64 + 64);
    try {
      return {
        burnToken: bytes32ToAddress(l.topics[1]), depositor: bytes32ToAddress(l.topics[2]), minFinalityThreshold: Number(BigInt(l.topics[3])),
        amount: BigInt(`0x${w(0)}`), mintRecipient: bytes32ToAddress(`0x${w(1)}`), destinationDomain: Number(BigInt(`0x${w(2)}`)), maxFee: BigInt(`0x${w(5)}`),
        hookData: eventHookData(d),
      };
    } catch { continue; }
  }
  return null;
}

// ── Circle's attestation API ──
export type IrisStatus = "pending_confirmations" | "complete" | "unknown";
export interface IrisMessage {
  status: IrisStatus;
  version: number | null;          // cctpVersion (2 for every message this bridge makes)
  eventNonce: `0x${string}` | null;
  message: `0x${string}` | null;
  attestation: `0x${string}` | null;
  delayReason: string | null;
  /** Circle's Forwarding Service, for burns that asked for it: its state word (see
   *  `forwardPhase`) and the destination transaction it minted with. Both null otherwise. */
  forwardState: string | null;
  forwardTxHash: `0x${string}` | null;
  /** Amounts stay decimal STRINGS (base units) so the object survives JSON between the
   *  server proxy and the browser unchanged; convert with BigInt() at the point of use. */
  decoded: null | {
    sourceDomain: number; destinationDomain: number;
    mintRecipient: `0x${string}` | null; amount: string | null; feeExecuted: string | null;
    minFinalityThreshold: number | null; finalityThresholdExecuted: number | null;
    expirationBlock: string | null;    // "0" = never expires
    hookData: `0x${string}` | null;
  };
}
const hex = (v: unknown): `0x${string}` | null => (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) && v.length > 2 ? (v as `0x${string}`) : null);
const digits = (v: unknown): string | null => (v === null || v === undefined ? null : /^\d{1,40}$/.test(String(v)) ? String(v) : null);
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
/** Normalises `GET /v2/messages/{srcDomain}?transactionHash=…`. Returns null when the burn
 *  is not (yet) known to Circle - which is ALSO what a wrong hash looks like, so callers
 *  keep polling for a bounded time rather than declaring failure. */
/** "Is every burn in this transaction attested?", decided from Circle's `/v2/messages` body.
 *
 *  `null` is the honest answer whenever the body does not say clearly: no `messages` array, an
 *  empty one, or a row without a status. Callers MUST fall back on null rather than guess -
 *  this is only ever used to decide whether a waiting UI can skip a round trip, never to
 *  decide that money has moved.
 *
 *  "complete" alone is not enough: a row is only done when the attestation and the message are
 *  actually present, which is the same bar `parseIrisMessage` applies before anything is
 *  allowed to reach `receiveMessage`.
 *
 *  A transaction carrying SEVERAL burns answers null and takes the server path. This is not
 *  caution for its own sake: `parseIrisMessage` - the authoritative read - acts on `messages[0]`
 *  alone, so any rule here that weighs the other rows can disagree with it. Judging "all rows
 *  complete" made a batch whose first burn was attested and whose second was not answer a
 *  definite "not yet", which short-circuits the server poll forever: the row never leaves
 *  `burned`, never reaches the relayer hand-off, and no reload recovers it. A fast path is only
 *  worth having while it cannot outvote the thing it is a shortcut for. */
export function attestationComplete(json: unknown): boolean | null {
  const rows = (json as any)?.messages;
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const m = rows[0];
  if (!m || typeof m !== "object" || typeof m.status !== "string") return null;
  return m.status === "complete" && !!hex(m.attestation) && !!hex(m.message);
}
/** The first reason Circle gives for holding a burn up, if it gives one. Separate from
 *  `attestationComplete` because a delayed transfer is the one waiting state the user must be
 *  told about, and that sentence only travels with the full status. */
export function irisDelayReason(json: unknown): string | null {
  const rows = (json as any)?.messages;
  if (!Array.isArray(rows)) return null;
  for (const m of rows) if (typeof m?.delayReason === "string" && m.delayReason.trim()) return m.delayReason;
  return null;
}
export function parseIrisMessage(json: unknown): IrisMessage | null {
  const m = (json as any)?.messages?.[0];
  if (!m || typeof m !== "object") return null;
  const attestation = hex(m.attestation); const message = hex(m.message);
  const status: IrisStatus = m.status === "complete" && attestation && message ? "complete"
    : m.status === "pending_confirmations" || m.attestation === "PENDING" ? "pending_confirmations" : "unknown";
  const d = m.decodedMessage; const body = d?.decodedMessageBody;
  let mintRecipient: `0x${string}` | null = null;
  try { if (typeof body?.mintRecipient === "string") mintRecipient = isAddress(body.mintRecipient) ? (body.mintRecipient.toLowerCase() as `0x${string}`) : bytes32ToAddress(body.mintRecipient); } catch { mintRecipient = null; }
  return {
    status, version: num(m.cctpVersion), eventNonce: hex(m.eventNonce), message, attestation,
    delayReason: typeof m.delayReason === "string" ? m.delayReason : null,
    // A state word is shown and compared, never interpolated into anything; hold it to a shape.
    forwardState: typeof m.forwardState === "string" && /^[A-Za-z_]{1,32}$/.test(m.forwardState) ? m.forwardState.toUpperCase() : null,
    forwardTxHash: isTxHash(m.forwardTxHash) ? (m.forwardTxHash.toLowerCase() as `0x${string}`) : null,
    decoded: d && typeof d === "object" ? {
      sourceDomain: Number(d.sourceDomain), destinationDomain: Number(d.destinationDomain),
      mintRecipient, amount: digits(body?.amount), feeExecuted: digits(body?.feeExecuted),
      minFinalityThreshold: num(d.minFinalityThreshold), finalityThresholdExecuted: num(d.finalityThresholdExecuted),
      expirationBlock: digits(body?.expirationBlock),
      hookData: typeof body?.hookData === "string" && /^0x([0-9a-fA-F]{2})*$/.test(body.hookData) ? (body.hookData.toLowerCase() as `0x${string}`) : null,
    } : null,
  };
}

// ── the transfer record the browser (and the server queue) track ──
/** Lifecycle of one burn. Terminal phases never poll again. */
export type TransferPhase =
  | "submitted"   // wallet returned a hash; receipt not yet seen (the hash is persisted at this point)
  | "burned"      // receipt carried a DepositForBurn to Arc; waiting for Circle
  | "attested"    // Circle signed it; mint not yet on Arc
  | "minting"     // a receiveMessage tx was submitted (provisional until usedNonces flips)
  | "minted"      // Arc consumed the nonce - the money arrived
  | "cancelled"   // the wallet replaced/cancelled the burn before it mined - nothing burned
  | "failed"      // the burn reverted - nothing burned
  | "not_arc"     // a tracked hash that is a CCTP burn to some other chain
  | "unknown";    // Circle never saw this hash (wrong chain/hash) after the grace window
export const TERMINAL_PHASES: ReadonlySet<TransferPhase> = new Set(["minted", "cancelled", "failed", "not_arc", "unknown"]);
export const isTerminal = (p: TransferPhase) => TERMINAL_PHASES.has(p);

export interface CctpTransfer {
  v: 2;
  id: string;                 // `${sourceDomain}:${burnTx}`
  sourceChainId: number;
  sourceDomain: number;
  destinationChainId: number; // Arc (5042) for "to Arc"; the picked chain for "from Arc"
  destinationDomain: number;  // 26 for Arc; 0 until a tracked hash is decoded
  burnTx: `0x${string}`;      // the hash Circle indexes (the MINED hash after a speed-up)
  submittedTx?: `0x${string}`; // the hash the wallet first returned, when it was replaced
  amount: string;             // base units; "0" until known (a tracked hash)
  recipient: `0x${string}` | "0x"; // "0x" = unknown until Circle decodes it
  mode: TransferMode;
  createdAt: number;
  phase: TransferPhase;
  /** The platform fee charged on the source chain, and the transaction that paid it. Recorded
   *  so the history shows what was actually taken and a retry never charges twice. */
  platformFee?: string;
  platformFeeBps?: number;
  platformFeeTx?: `0x${string}`;
  reason?: string;            // why a terminal phase was reached / last error shown to the user
  nonce?: `0x${string}`;
  expirationBlock?: string;   // destination block after which the (fast) message expires; "0" = never
  reattestedAt?: number;
  /** The burn asked Circle's Forwarding Service to mint it (see FORWARD_HOOK_DATA). */
  forwarded?: boolean;
  /** When this browser first saw the attestation complete: the start of Circle's delivery grace. */
  attestedAt?: number;
  forwardState?: string;
  /** Circle's mint on the destination, when it delivered the transfer. */
  forwardTx?: `0x${string}`;
  arcTx?: `0x${string}`;
  arcTxAt?: number;
  finalizedBy?: "wallet" | "relayer" | "circle" | "other";
  /** A forwarded transfer seen minted before Circle reported its delivery: its label and link are
   *  still being settled with Circle until this time (Circle's report lags the chain by seconds). */
  labelUntil?: number;
  mintedAmount?: string;      // amount − feeExecuted, from the attestation
  mintedAt?: number;
  serverQueued?: boolean;     // the server accepted the burn into its queue (false = it said no / unreachable)
  lastPolledAt?: number;
  nextPollAt?: number;
  notFoundSince?: number;
  statusError?: string;       // last transport error, rendered as "status unavailable", never as pending
  relayAttemptAt?: number;
}
export const TRANSFERS_KEY = "0xvault.cctp.transfers.v2";
export const TRANSFERS_KEY_V1 = "0xvault.cctp.transfers.v1";
export const transferId = (sourceDomain: number, burnTx: string) => `${sourceDomain}:${burnTx.toLowerCase()}`;

/** Accepts a v1 or v2 record from storage and returns a valid v2 record, or null. */
export function migrateTransfer(raw: unknown): CctpTransfer | null {
  const r = raw as any;
  if (!r || typeof r !== "object" || !isTxHash(r.burnTx) || !Number.isInteger(r.sourceDomain) || !Number.isInteger(r.sourceChainId)) return null;
  const mode: TransferMode = r.mode === "fast" ? "fast" : "standard";
  const phase: TransferPhase = r.v === 2 && typeof r.phase === "string" ? r.phase : r.mintedAt ? "minted" : r.arcTx ? "minting" : "burned";
  return {
    v: 2, id: transferId(r.sourceDomain, r.burnTx), sourceChainId: r.sourceChainId, sourceDomain: r.sourceDomain, burnTx: r.burnTx.toLowerCase() as `0x${string}`,
    destinationChainId: Number.isInteger(r.destinationChainId) ? r.destinationChainId : ARC_CHAIN_ID,
    destinationDomain: Number.isInteger(r.destinationDomain) ? r.destinationDomain : ARC_DOMAIN,
    serverQueued: typeof r.serverQueued === "boolean" ? r.serverQueued : undefined,
    platformFee: digits(r.platformFee) ?? undefined,
    platformFeeBps: Number.isInteger(r.platformFeeBps) ? r.platformFeeBps : undefined,
    platformFeeTx: isTxHash(r.platformFeeTx) ? r.platformFeeTx : undefined,
    submittedTx: isTxHash(r.submittedTx) ? r.submittedTx : undefined,
    amount: /^\d+$/.test(String(r.amount)) ? String(r.amount) : "0",
    recipient: isAddress(r.recipient) ? (r.recipient.toLowerCase() as `0x${string}`) : "0x",
    mode, createdAt: Number.isFinite(r.createdAt) ? r.createdAt : 0, phase,
    reason: typeof r.reason === "string" ? r.reason : undefined,
    nonce: hex(r.nonce) ?? undefined, expirationBlock: digits(r.expirationBlock) ?? undefined, reattestedAt: num(r.reattestedAt) ?? undefined,
    forwarded: r.forwarded === true ? true : undefined, attestedAt: num(r.attestedAt) ?? undefined,
    forwardState: typeof r.forwardState === "string" && /^[A-Z_]{1,32}$/.test(r.forwardState) ? r.forwardState : undefined,
    forwardTx: isTxHash(r.forwardTx) ? r.forwardTx : undefined,
    arcTx: isTxHash(r.arcTx) ? r.arcTx : undefined, arcTxAt: num(r.arcTxAt) ?? undefined,
    finalizedBy: r.finalizedBy === "wallet" || r.finalizedBy === "relayer" || r.finalizedBy === "circle" || r.finalizedBy === "other" ? r.finalizedBy : undefined,
    mintedAmount: digits(r.mintedAmount) ?? undefined, mintedAt: num(r.mintedAt) ?? undefined, labelUntil: num(r.labelUntil) ?? undefined,
    lastPolledAt: num(r.lastPolledAt) ?? undefined, nextPollAt: num(r.nextPollAt) ?? undefined, notFoundSince: num(r.notFoundSince) ?? undefined,
    statusError: typeof r.statusError === "string" ? r.statusError : undefined, relayAttemptAt: num(r.relayAttemptAt) ?? undefined,
  };
}

/** How long to wait before the next status poll. Fast right after a burn (a fast transfer
 *  attests in seconds and the mint should follow within one poll), then backing off so a
 *  page with many old rows does not hammer Circle or the server. */
export function pollDelayMs(t: Pick<CctpTransfer, "createdAt" | "phase" | "notFoundSince" | "arcTxAt">, now: number): number {
  if (isTerminal(t.phase)) return Number.POSITIVE_INFINITY;
  // A submitted mint is watched closely for ten minutes, then at a pace that suits a transaction
  // that is either stuck or gone - 2 s for ever was a page hammering two services about a
  // hash that no longer existed.
  if (t.phase === "minting") return t.arcTxAt && now - t.arcTxAt > 10 * 60_000 ? 15_000 : 2_000;
  if (t.notFoundSince && now - t.notFoundSince > 30 * 60_000) return 120_000;
  const age = now - t.createdAt;
  // A fast transfer is attested within seconds, and the relayer mints on the very next poll -
  // so the first minute is where the whole wall-clock is decided. Poll it every second, then
  // fall away quickly: a transfer still running at 15 minutes is a standard one waiting on
  // source-chain finality, and there is nothing to learn from asking more often.
  if (age < 60_000) return 1_000;
  if (age < 3 * 60_000) return 2_000;
  if (age < 15 * 60_000) return 5_000;
  if (age < 60 * 60_000) return 15_000;
  return 60_000;
}

/** Typical wall-clock from burn to attestation. Standard waits for the SOURCE chain's hard
 *  finality (Ethereum and every L2 that settles to it: ~13-19 min); fast attests on soft
 *  finality in seconds. These are Circle's published typicals, shown as estimates only. */
export function typicalSeconds(sourceDomain: number, mode: TransferMode): [number, number] {
  if (mode === "fast") return [8, 30];
  switch (sourceDomain) {
    case 1: return [15, 40];          // Avalanche: near-instant finality
    case 7: return [6 * 60, 10 * 60]; // Polygon PoS
    case 13: case 16: case 19: return [10, 60]; // Sonic, Sei, HyperEVM
    case ARC_DOMAIN: return [30, 180];          // Arc: sub-second blocks, fast finality (estimate)
    default: return [13 * 60, 19 * 60]; // Ethereum + L2s settling to it
  }
}
export function fmtRange([lo, hi]: [number, number]): string {
  const f = (s: number) => (s < 90 ? `${s}s` : `${Math.round(s / 60)} min`);
  return `~${f(lo)} to ${f(hi)}`; // (UI copy: no en dash)
}
/** Seconds until an `expirationBlock` on `chainId` (Arc by default), from the head of the
 *  clock it counts in (Ethereum's for ARB-stack chains). Negative = already past. */
export function secondsUntilBlock(target: bigint, head: bigint, chainId: number = ARC_CHAIN_ID): number {
  return Number(target - head) * expiryBlockSecondsFor(chainId);
}
export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  const h = Math.floor(s / 3600); const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}
