// Stock route B, fast buy leg via Arbitrum (docs/STOCK_ROUTE_B_GO.md, "Speed-up via Arbitrum"): the Starknet multicall
// the user signs. Starknet USDC is burned with Circle CCTP V2 (fast) to the ArbDollarForwarder on Arbitrum, which in the
// same transaction it is minted hands it to Across for USDG on Robinhood, paid to the order's box.
// Pure: builds calldata only, no network. NOT wired into the order path: the forwarder is not deployed yet and this
// stays off until the owner deploys it and sets STOCK_ARB_FORWARDER. Tests: scripts/stock-route-b-cctp-fast-buy.test.mjs.
//
// Safety rules enforced here (each one is a way to lose or strand the user's money if broken):
//  1. destination_caller = the forwarder. With 0, anyone may submit Circle's message to Circle directly: the USDC
//     would mint to the forwarder without the hook running and stay there (it has no owner to rescue it).
//  2. mint_recipient = the forwarder, and the forwarder only (the hook is meaningless anywhere else).
//  3. minOut <= amount - maxFee. The forwarder sends the whole order back to Starknet when minOut exceeds what was
//     minted, so a too-high minimum is a guaranteed refund, never a loss, but it is refused here anyway.
//  4. The fill deadline sits inside the forwarder's window (>= 60 s after relay, <= Across's 6 h buffer) with room for
//     the attestation: a deadline outside it is also a refund, refused here.
//  5. refundTo = the signer's own Starknet address: every failure path pays there.

export const STARKNET_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
export const STARKNET_TOKEN_MESSENGER = "0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a";
export const ARBITRUM_DOMAIN = 3;
export const FAST_FINALITY = 1000;
/** Circle's Starknet -> Arbitrum fast fee measured 2026-12-12: 12 bps. Above this cap the order is refused, not paid. */
export const FAST_FEE_BPS_DEFAULT = 12;
export const FAST_FEE_BPS_CAP = 30;
const ACROSS_FILL_BUFFER_S = 21_600;
const MIN_WINDOW_S = 600; // attestation (~20 s) + relay + the forwarder's own 60 s floor, with a wide margin
const U128 = (1n << 128n) - 1n;
const FELT_MAX = (1n << 251n) - 1n;

export type FastBuyInput = {
  /** USDC, 6 decimals */
  amount6: bigint;
  /** the order's box on Robinhood (EVM address) */
  box: string;
  /** least USDG (6 decimals on Robinhood) the box must receive from Across */
  minOut6: bigint;
  /** the signer's Starknet address: refunds go here */
  starknetUser: string;
  /** ArbDollarForwarder on Arbitrum (EVM address) */
  forwarder: string;
  nowS: number;
  /** seconds Across has to fill after the order is signed; default 30 min */
  fillWindowS?: number;
  feeBps?: number;
};

export type StarknetCall = { contractAddress: string; entrypoint: string; calldata: string[] };

const hex = (n: bigint) => "0x" + n.toString(16);
const u256 = (n: bigint) => [hex(n & U128), hex(n >> 128n)];

function evm(a: string, what: string): bigint {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`${what} is not an EVM address`);
  const n = BigInt(a);
  if (n === 0n) throw new Error(`${what} is zero`);
  return n;
}

function felt(a: string, what: string): bigint {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(a)) throw new Error(`${what} is not a Starknet address`);
  const n = BigInt(a);
  if (n === 0n || n > FELT_MAX) throw new Error(`${what} is out of range`);
  return n;
}

/** Cairo ByteArray calldata: full 31-byte words, then the pending word and its length. */
export function byteArrayCalldata(bytes: Uint8Array): string[] {
  const full = Math.floor(bytes.length / 31);
  const out = [hex(BigInt(full))];
  const word = (from: number, to: number) => {
    let n = 0n;
    for (let i = from; i < to; i++) n = (n << 8n) | BigInt(bytes[i]);
    return hex(n);
  };
  for (let i = 0; i < full; i++) out.push(word(i * 31, i * 31 + 31));
  out.push(word(full * 31, bytes.length), hex(BigInt(bytes.length - full * 31)));
  return out;
}

const word32 = (n: bigint) => {
  const b = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { b[i] = Number(n & 0xffn); n >>= 8n; }
  return b;
};

/** The 128-byte hook the forwarder decodes: abi.encode(bytes32 box, uint256 minOut, uint256 deadline, bytes32 refundTo). */
export function forwarderHook(box: bigint, minOut6: bigint, deadlineS: bigint, refundTo: bigint): Uint8Array {
  const out = new Uint8Array(128);
  [box, minOut6, deadlineS, refundTo].forEach((v, i) => out.set(word32(v), i * 32));
  return out;
}

export function fastFee6(amount6: bigint, feeBps = FAST_FEE_BPS_DEFAULT): bigint {
  return (amount6 * BigInt(feeBps) + 9_999n) / 10_000n;
}

/** approve + deposit_for_burn_with_hook, ready for the user's wallet to sign as one multicall. */
export function buildFastBuyCalls(i: FastBuyInput): { calls: StarknetCall[]; maxFee6: bigint; deadlineS: number; hook: Uint8Array } {
  const feeBps = i.feeBps ?? FAST_FEE_BPS_DEFAULT;
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > FAST_FEE_BPS_CAP) throw new Error("fast fee outside the cap");
  if (i.amount6 < 1_000_000n) throw new Error("amount below 1 USDC");
  if (i.amount6 > U128) throw new Error("amount too large");
  const fwd = evm(i.forwarder, "forwarder");
  const box = evm(i.box, "box");
  const user = felt(i.starknetUser, "Starknet user");
  const maxFee6 = fastFee6(i.amount6, feeBps);
  if (i.minOut6 <= 0n) throw new Error("minimum out must be positive");
  if (i.minOut6 > i.amount6 - maxFee6) throw new Error("minimum out exceeds what reaches Arbitrum after Circle's fee");
  const win = i.fillWindowS ?? 1_800;
  if (!Number.isInteger(win) || win < MIN_WINDOW_S || win > ACROSS_FILL_BUFFER_S - 300) throw new Error("fill window outside Across's");
  if (!Number.isInteger(i.nowS) || i.nowS <= 0) throw new Error("bad clock");
  const deadlineS = i.nowS + win;
  const hook = forwarderHook(box, i.minOut6, BigInt(deadlineS), user);
  const fwd256 = u256(fwd);
  return {
    maxFee6,
    deadlineS,
    hook,
    calls: [
      { contractAddress: STARKNET_USDC, entrypoint: "approve", calldata: [STARKNET_TOKEN_MESSENGER, ...u256(i.amount6)] },
      {
        contractAddress: STARKNET_TOKEN_MESSENGER,
        entrypoint: "deposit_for_burn_with_hook",
        calldata: [
          ...u256(i.amount6),
          hex(BigInt(ARBITRUM_DOMAIN)),
          ...fwd256, // mint_recipient
          STARKNET_USDC,
          ...fwd256, // destination_caller: rule 1
          ...u256(maxFee6),
          hex(BigInt(FAST_FINALITY)),
          ...byteArrayCalldata(hook),
        ],
      },
    ],
  };
}
