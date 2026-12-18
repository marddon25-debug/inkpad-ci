// ONE MARKET, EVERY CHAIN A DOOR (contracts/src/crosschain/UniDoorArc.sol). Pure: the buy order a buyer on another
// chain puts in Circle's CCTP hook data, the price guard, and the checks a relayer applies to an attested message
// before spending gas on it. Unit-tested in scripts/multichain.test.mjs (the encoding against the contract's decode).
import { encodeAbiParameters, decodeAbiParameters, pad, type Address, type Hex } from "viem";

export const ARC_CCTP_DOMAIN = 26;
export const ARC_HYPERLANE_DOMAIN = 5042;
/** Fast-transfer finality (Circle's ~20 s path); the mint on Arc happens as soon as the attestation is out. */
export const FAST_FINALITY = 1000;
/** What a relayer is paid per order on Arc, in USDC (6 dp): covers the ~0.6M (Arc delivery) to ~0.9M (cross-chain
 *  delivery) gas a fill takes at Arc's prices, with room. */
export const DEFAULT_RELAYER_FEE = 30_000n; // 0.03 USDC
/** A cross-chain buy lands ~20-60 s later than it is priced: the default allowance for the price to move meanwhile. */
export const DEFAULT_DOOR_SLIPPAGE_BPS = 300;
export const DOOR_DEADLINE_SECONDS = 15 * 60;

export interface DoorOrder {
  version: number;
  token: Address;
  launcher: Address;
  minOut: bigint;
  deadline: bigint;
  outDomain: number;
  outRecipient: Hex;
  homeRouter: Address;
  arcFallback: Address;
  refundDomain: number;
  refundRecipient: Hex;
  relayerFee: bigint;
}

const ORDER_ABI = [{
  type: "tuple", components: [
    { name: "version", type: "uint8" }, { name: "token", type: "address" }, { name: "launcher", type: "address" },
    { name: "minOut", type: "uint256" }, { name: "deadline", type: "uint64" }, { name: "outDomain", type: "uint32" },
    { name: "outRecipient", type: "bytes32" }, { name: "homeRouter", type: "address" }, { name: "arcFallback", type: "address" },
    { name: "refundDomain", type: "uint32" }, { name: "refundRecipient", type: "bytes32" }, { name: "relayerFee", type: "uint256" },
  ],
}] as const;

export const encodeOrder = (o: DoorOrder): Hex => encodeAbiParameters(ORDER_ABI, [o]);
export const decodeOrder = (h: Hex): DoorOrder => {
  const [o] = decodeAbiParameters(ORDER_ABI, h);
  return { ...o, deadline: BigInt(o.deadline) } as DoorOrder;
};
export const b32 = (a: string): Hex => pad(a as Hex, { size: 32 }).toLowerCase() as Hex;

/** The least tokens to accept for `usdcIn` (6 dp) at `priceUsd` per whole token, after the launch's buy fee and the
 *  allowed move. Null when there is no price: never sign an order with no guard. */
export function doorMinOut(usdcIn: bigint, priceUsd: number, buyFeeBps: number, slippageBps: number, decimals = 18): bigint | null {
  if (!(priceUsd > 0) || !Number.isFinite(priceUsd) || usdcIn <= 0n) return null;
  const keepBps = 10_000 - Math.max(0, buyFeeBps) - Math.max(0, slippageBps);
  if (keepBps <= 0) return null;
  // tokens = usdc / price, done in integers: scale the price to 1e12 fixed point
  const priceFp = BigInt(Math.round(priceUsd * 1e12));
  if (priceFp <= 0n) return null;
  const tokens = (usdcIn * 10n ** BigInt(decimals) * 10n ** 12n) / (priceFp * 10n ** 6n);
  return (tokens * BigInt(keepBps)) / 10_000n;
}

/** What a buyer on chain X actually spends on the Arc pool after Circle's fast fee, the relayer, and (when delivering
 *  off Arc) the Hyperlane gas the door holds back - `gasUsdc` = ceil(quoteGasPayment x 1.1 / 1e12), as the door does. */
export function doorSpend(usdcIn: bigint, fastFeeBps: number, relayerFee: bigint, gasUsdc = 0n): bigint {
  const cctpFee = (usdcIn * BigInt(Math.ceil(fastFeeBps * 100))) / 1_000_000n; // bps may be fractional (e.g. 1.3)
  const left = usdcIn - cctpFee - relayerFee - gasUsdc;
  return left > 0n ? left : 0n;
}

// CCTP V2 message offsets (header 148 bytes, then the burn body)
const H_DEST_CALLER = 108, BODY = 148, B_MINT_RECIPIENT = 36, B_AMOUNT = 68, B_FEE_EXECUTED = 164, B_HOOK = 228;
const slice32 = (m: string, at: number): Hex => `0x${m.slice(2 + at * 2, 2 + (at + 32) * 2)}` as Hex;

/** A relayer's checks before it pays gas for `buy(message, attestation)`: addressed to the door (caller and mint
 *  recipient), the order decodes, and its fee covers the relayer's minimum. Returns the reason it is not worth relaying. */
export function relayProblem(message: string, door: string, minRelayerFee: bigint): string | null {
  if (!/^0x([0-9a-fA-F]{2})+$/.test(message) || (message.length - 2) / 2 < BODY + B_HOOK) return "not a CCTP burn message";
  const caller = slice32(message, H_DEST_CALLER);
  if (caller !== b32(door) && !/^0x0{64}$/.test(caller)) return "not addressed to the door";
  if (slice32(message, BODY + B_MINT_RECIPIENT) !== b32(door)) return "does not mint to the door";
  const amount = BigInt(slice32(message, BODY + B_AMOUNT));
  const feeExecuted = BigInt(slice32(message, BODY + B_FEE_EXECUTED));
  if (amount <= feeExecuted) return "empty";
  try {
    const o = decodeOrder(`0x${message.slice(2 + (BODY + B_HOOK) * 2)}` as Hex);
    if (o.version !== 1) return "unknown order version";
    // what the relayer is actually paid: the promised fee, capped by what was minted
    const paid = o.relayerFee < amount - feeExecuted ? o.relayerFee : amount - feeExecuted;
    if (paid < minRelayerFee) return "relayer fee below the minimum";
  } catch {
    return "unreadable order (no relayer fee): the burner relays it themselves and the door refunds them";
  }
  return null;
}

/** The door's own reservation for a cross-chain delivery: quote + 10%, native 18 dp rounded up to USDC 6 dp. */
export const doorGasUsdc = (quoteWei: bigint): bigint => (quoteWei + quoteWei / 10n + 10n ** 12n - 1n) / 10n ** 12n;
