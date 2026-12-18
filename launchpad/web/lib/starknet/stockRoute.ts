// Uni stocks on Starknet, DIRECT (owner 2026-12-07: "we don't need stock reserve, we need to go directly for it .. just
// like arc"). No inventory anywhere: every buy buys the real stock on Robinhood Chain through the live Arc instant route,
// every sale sells it there. Starknet has no Relay route, so each order goes through its own Arc box
// (contracts/src/mirror/StarknetStockBox.sol, an ownerless EIP-1167 clone at a CREATE2 address fixed by the order):
//
//   BUY  (one Starknet signature)  approve USDC + CCTP fast burn (Circle forwarding: Circle mints on Arc, ~40 s) to the box
//        -> box.run: exactly the quoted Relay deposit (target, calldata hash, value are in the order hash) -> Relay's
//        solver buys the stock on Robinhood + locks it -> courier fast-mints the Uni stock to the box (~10 s)
//        -> box.forward: Hyperlane to the user's Starknet address (~30-60 s, self-relayed)        ~1.5-2 min in all
//   SELL (one Starknet signature)  approve the STRK fee + transfer_remote of the Uni stock copy to the box (~10 s)
//        -> box.sell: hub.redeem into the instant sell router -> Relay pays USDC to the box (~10 s)
//        -> box.home: CCTP fast back to the user's Starknet address (~40 s + the mint)              ~1-1.5 min in all
//
// Pure (viem + starknet only) so node tests run it.
import { CairoByteArray } from "starknet";
import { encodeAbiParameters, getContractAddress, keccak256, type Address, type Hex } from "viem";

export const ARC_CCTP_DOMAIN = 26;
export const ARC_HYP_DOMAIN = 5042;
export const SN_TOKEN_MESSENGER = "0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a";
export const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
export const SN_STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** Circle's forwarding hook ("cctp-forward", version 0): Circle submits the Arc mint itself. */
const FORWARD_HOOK_DATA = "0x636374702d666f72776172640000000000000000000000000000000000000000";
/** The relay targets the box accepts (StarknetStockBox.RELAY_A / RELAY_B). */
export const BOX_RELAY_TARGETS = ["0x0729e2a4716d9f7dd17858d5d504426d228697f7", "0x4cd00e387622c35bddb9b4c962c136462338bc31"];
/** StarknetStockBox.MAX_CCTP_FEE_BPS. */
export const BOX_MAX_CCTP_FEE_BPS = 50;
/** A buy box runs its Relay deposit only this long after the quote (the Relay quote and the swap floor must still hold). */
export const BUY_TTL_S = 300;
/** An unsold Uni stock may be sent back to Starknet this long after the sale was quoted. */
export const SELL_TTL_S = 3600;
/** Typical seconds per leg, measured (Circle fast attestation + forwarded mint to Arc; the Arc route; Hyperlane Arc ->
 *  Starknet self-relayed 29-48 s, Hyperlane's own 67 s; Starknet -> Arc 6 s; Circle fast to Starknet ~20 s + mint). */
export const LEG_SECONDS = { cctpIn: 40, arcRoute: 12, hypOut: 45, hypIn: 10, cctpOut: 35 } as const;

export interface BoxOrder {
  snUser: Hex; // bytes32
  buy: boolean;
  stock: Address;
  warp: Address;
  relayTo: Address;
  relayHash: Hex;
  relayValue: bigint; // 18 dp
  deadline: bigint;
  cctpFeeBps: number;
  salt: Hex;
}

const ORDER_TUPLE = [{
  type: "tuple",
  components: [
    { name: "snUser", type: "bytes32" }, { name: "buy", type: "bool" }, { name: "stock", type: "address" }, { name: "warp", type: "address" },
    { name: "relayTo", type: "address" }, { name: "relayHash", type: "bytes32" }, { name: "relayValue", type: "uint256" },
    { name: "deadline", type: "uint64" }, { name: "cctpFeeBps", type: "uint16" }, { name: "salt", type: "bytes32" },
  ],
}] as const;

export const boxAbi = [
  { type: "function", name: "run", stateMutability: "nonpayable", inputs: [ORDER_TUPLE[0], { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "forward", stateMutability: "payable", inputs: [ORDER_TUPLE[0]], outputs: [] },
  { type: "function", name: "sell", stateMutability: "payable", inputs: [ORDER_TUPLE[0]], outputs: [] },
  { type: "function", name: "home", stateMutability: "nonpayable", inputs: [ORDER_TUPLE[0]], outputs: [] },
  { type: "function", name: "ran", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "fronter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
export const boxFactoryAbi = [
  { type: "function", name: "open", stateMutability: "nonpayable", inputs: [ORDER_TUPLE[0]], outputs: [{ type: "address" }] },
  { type: "function", name: "boxOf", stateMutability: "view", inputs: [ORDER_TUPLE[0]], outputs: [{ type: "address" }] },
  { type: "function", name: "implementation", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/** keccak256(abi.encode(order)): the box's CREATE2 salt and the only thing it stores. */
export const orderHash = (o: BoxOrder): Hex => keccak256(encodeAbiParameters(ORDER_TUPLE, [o]));

/** The box's address before it exists: OpenZeppelin Clones.predictDeterministicAddress(implementation, orderHash, factory). */
export function boxAddress(factory: Address, implementation: Address, o: BoxOrder): Address {
  const code = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` as Hex;
  return getContractAddress({ opcode: "CREATE2", from: factory, salt: orderHash(o), bytecode: code });
}

/** A Starknet address as the bytes32 the box sends to. */
export function snBytes32(a: string): Hex {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new Error("That isn't a Starknet address.");
  const v = BigInt(a);
  if (v === 0n || v >= 2n ** 251n) throw new Error("That isn't a Starknet address.");
  return `0x${v.toString(16).padStart(64, "0")}` as Hex;
}

export type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
const felt = (v: bigint | number) => `0x${BigInt(v).toString(16)}`;
const u256 = (v: bigint) => [felt(v & ((1n << 128n) - 1n)), felt(v >> 128n)];
const forwardHookFelts = () => new CairoByteArray(Uint8Array.from(Buffer.from(FORWARD_HOOK_DATA.slice(2), "hex"))).toApiRequest().map((x) => felt(BigInt(x as string)));

/** Circle's fast fee for `burn` (6 dp) at `bps`, rounded up (lib/cctp.ts maxFeeFor) + the forwarded mint's budget. */
export function cctpInFee(burn: bigint, bps: number, delivery: bigint): bigint {
  if (!(bps >= 0) || !Number.isFinite(bps)) throw new Error("bad fee bps");
  const fee = bps === 0 ? 0n : (burn * BigInt(Math.round(bps * 1e6)) + 10_000n * 1_000_000n - 1n) / (10_000n * 1_000_000n) + 1n;
  return fee + delivery;
}

/** What the user burns on Starknet for a buy: Circle mints `burn - maxFee` on Arc, which must cover the Relay deposit
 *  (`relay6`) and the Hyperlane fee reserve (`hypReserve6`), all 6 dp. */
export function buyBurn(p: { relay6: bigint; hypReserve6: bigint; bps: number; delivery: bigint }): { burn: bigint; maxFee: bigint } {
  const net = p.relay6 + p.hypReserve6;
  // fee grows with burn: two passes settle it (the fee on the fee is under a cent)
  let burn = net + cctpInFee(net, p.bps, p.delivery);
  burn = net + cctpInFee(burn, p.bps, p.delivery);
  return { burn, maxFee: burn - net };
}

/** The buyer's ONE Starknet multicall: approve USDC + CCTP fast burn with forwarding, minted to the box on Arc. */
export function buyCalls(p: { burn: bigint; maxFee: bigint; box: Address }): SnCall[] {
  if (p.burn <= 0n || p.maxFee >= p.burn) throw new Error("The amount is too small for Circle's fee.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(p.box)) throw new Error("bad box");
  return [
    { contract_address: SN_USDC, entry_point: "approve", calldata: [SN_TOKEN_MESSENGER, ...u256(p.burn)] },
    {
      contract_address: SN_TOKEN_MESSENGER,
      entry_point: "deposit_for_burn_with_hook",
      calldata: [...u256(p.burn), felt(ARC_CCTP_DOMAIN), ...u256(BigInt(p.box)), SN_USDC, ...u256(0n), ...u256(p.maxFee), felt(1000), ...forwardHookFelts()],
    },
  ];
}

/** The seller's ONE Starknet multicall: approve the STRK protocol fee to the copy + transfer_remote to the box on Arc.
 *  `fee` must be the copy's fresh quote_gas_payment (never padded: the copy keeps any excess). */
export function sellCalls(p: { copy: string; box: Address; amount: bigint; fee: bigint }): SnCall[] {
  if (p.amount <= 0n) throw new Error("Nothing to sell.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(p.box)) throw new Error("bad box");
  return [
    { contract_address: SN_STRK, entry_point: "approve", calldata: [p.copy, ...u256(p.fee)] },
    { contract_address: p.copy, entry_point: "transfer_remote", calldata: [felt(ARC_HYP_DOMAIN), ...u256(BigInt(p.box)), ...u256(p.amount), ...u256(p.fee), "0x1", "0x1"] },
  ];
}

/** Seconds a buy / sale typically takes end to end (shown as an estimate). */
export const buySeconds = () => LEG_SECONDS.cctpIn + LEG_SECONDS.arcRoute + LEG_SECONDS.hypOut;
export const sellSeconds = () => LEG_SECONDS.hypIn + LEG_SECONDS.arcRoute + LEG_SECONDS.cctpOut;

/** Where an order is, from what the keeper reads (pure: the UI and the keeper agree on the words). */
export type BoxStage = "paying" | "buying" | "delivering" | "done" | "refunding" | "refunded" | "selling" | "paying-out";
export function buyStage(s: { usdcOnBox: bigint; relayValue6: bigint; ran: boolean; uniOnBox: bigint; forwarded: boolean; expired: boolean; homed: boolean }): BoxStage {
  if (s.forwarded) return "done";
  if (s.homed) return "refunded";
  if (s.uniOnBox > 0n) return "delivering";
  if (!s.ran) return s.expired ? (s.usdcOnBox > 0n ? "refunding" : "paying") : s.usdcOnBox >= s.relayValue6 ? "buying" : "paying";
  return s.expired && s.usdcOnBox >= s.relayValue6 / 2n ? "refunding" : "buying";
}
