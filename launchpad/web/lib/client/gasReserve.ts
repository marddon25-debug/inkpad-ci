// What "Max" keeps back for network fees, and whether the wallet holds enough gas for a route:
// one set of rules for the Starknet bridge in/out, the Arc/CCTP bridge and the Starknet swap.
// Pure (no imports) so node --test can check it directly.
//
//   gas coin selected (ETH, BNB, POL, AVAX, SOL, STRK on Starknet…):
//       Max = balance − reserve for every transaction the route sends − any fee in that coin
//             charged on top of the amount
//   any other token:
//       Max = the whole balance, exactly (raw units, never through a JS number)
//   both: the gas coin must cover the reserve, or the action is disabled with
//       "Keep about X <coin> for network fees".

/** One transaction a route sends from the user's wallet, by what it does. */
export type TxKind = "approve" | "swap" | "burn" | "depositNative" | "depositToken" | "feeNative" | "feeToken";

/** Typical gas used by each kind (measured ranges, upper end). The wallet is then asked for the
 *  limit withGasRoom sets (estimate × 1.3 + 30k, lib/client/evmSend.ts), which is what it checks
 *  the balance against. */
export const GAS_UNITS: Record<TxKind, bigint> = {
  approve: 60_000n,
  swap: 400_000n, // Relay / KyberSwap / LI.FI calldata, incl. cross-chain hops
  burn: 200_000n, // Circle depositForBurn(WithHook)
  depositNative: 30_000n,
  depositToken: 100_000n, // Layerswap deposit (transfer or its deposit contract)
  feeNative: 21_000n,
  feeToken: 65_000n,
};
export const gasLimitFor = (units: bigint) => (units * 13n) / 10n + 30_000n;

/** Per-transaction minimum, in the chain's gas coin (wei-like units, 18 decimals): covers what a
 *  gas-price read cannot see (OP-stack / Arbitrum L1 data fees) and a price that read as 0. */
const ETH_L2 = [10, 130, 324, 480, 1101, 8453, 42161, 42170, 57073, 59144, 81457, 534352, 7777777, 167000, 1868, 34443];
export function evmFloorPerTx(chainId: number | undefined): bigint {
  if (chainId === 1) return 30_000_000_000_000n; // 0.00003 ETH
  if (chainId !== undefined && ETH_L2.includes(chainId)) return 20_000_000_000_000n; // 0.00002 ETH
  if (chainId === 56) return 50_000_000_000_000n; // 0.00005 BNB
  if (chainId === 137) return 10_000_000_000_000_000n; // 0.01 POL
  if (chainId === 43114) return 200_000_000_000_000n; // 0.0002 AVAX
  return 100_000_000_000_000n; // 0.0001 of an 18-decimal gas coin
}

/** Reserve for `txs` at the live gas price: Σ gas limit × price × 1.3, at least the floor. */
export function evmReserve(p: { txs: TxKind[]; gasPriceWei: bigint; chainId?: number; floorPerTxWei?: bigint }): bigint {
  if (!p.txs.length) return 0n;
  const units = p.txs.reduce((s, k) => s + gasLimitFor(GAS_UNITS[k]), 0n);
  const live = (units * (p.gasPriceWei > 0n ? p.gasPriceWei : 0n) * 13n) / 10n;
  const floor = (p.floorPerTxWei ?? evmFloorPerTx(p.chainId)) * BigInt(p.txs.length);
  return live > floor ? live : floor;
}

/** Solana: signature fees + priority + rent for token accounts a swap may open (the server's own
 *  0.01 SOL rule, lib/server/starknet/router.ts sourceBalance). */
export const SOL_RESERVE_LAMPORTS = 10_000_000n;

/** Starknet: STRK pays gas. Max keeps 1.5 STRK, or twice the measured fee when a transaction costs
 *  more (the swap server's own refusal rule is max(0.5 STRK, 2x the fee): this is never below it), so Max is never
 *  refused as "leave STRK for gas". 1.5 = about twice a swap's fee as measured 2026-12-08 (0.39-0.81 STRK). */
export const STRK_FLOOR = 15n * 10n ** 17n;
/** Fee estimates (fri) when no dry run measured one: the bridge-out server's own figures. */
export const STRK_FEE_PLAIN = 6n * 10n ** 16n; // 0.06 STRK: a transfer + the bridge deposit
export const STRK_FEE_SWAP = 8n * 10n ** 17n; // 0.8 STRK: + an AVNU swap in the same multicall (p90 on mainnet, 2026-12-08)
export function starknetReserve(feeFri?: bigint | null): bigint {
  const twice = (feeFri ?? 0n) * 2n;
  return twice > STRK_FLOOR ? twice : STRK_FLOOR;
}
/** STRK a non-STRK send needs to pay its own multicall: the estimate × 1.3. */
export const starknetGasNeed = (feeFri: bigint) => (feeFri * 13n) / 10n;

/** Max, in raw units. Gas coin: balance − reserve − on-top fees (never below 0). Other tokens:
 *  the whole balance. */
export function maxSpend(p: { balance: bigint; gasCoin: boolean; reserve: bigint; onTop?: bigint }): bigint {
  if (!p.gasCoin) return p.balance > 0n ? p.balance : 0n;
  const left = p.balance - p.reserve - (p.onTop ?? 0n);
  return left > 0n ? left : 0n;
}

/** Below the estimate for the route's gas? `spend` = how much of the gas coin the route also
 *  sends. A WARNING only ("Keep about X for network fees"): the estimate is an estimate, and on
 *  Starknet a wallet's paymaster may pay the gas, so the action stays enabled. */
export function gasShort(p: { gasBalance: bigint | null; reserve: bigint; spend?: bigint }): boolean {
  if (p.gasBalance === null) return false; // unknown is said separately ("balance unavailable"), not as "no gas"
  return p.gasBalance < p.reserve + (p.spend ?? 0n);
}

/** EVM / Solana: the action is DISABLED only when the gas coin balance is exactly 0 (nothing
 *  can be signed). Starknet never blocks on gas (paymasters). Unknown (null) never blocks. */
export const gasEmpty = (gasBalance: bigint | null) => gasBalance === 0n;

/** The one-line warning, for every bridge and the swap. */
export const feeWarning = (amount: string, symbol: string, starknet = false) =>
  `Keep about ${amount} ${symbol} for network fees${starknet ? ", unless your wallet pays gas for you" : ""}`;

/** A typed amount a hair above the balance (≤ 1e-9 of it: the float round-trip noise of an
 *  18-decimal balance, see the float-balance-overshoot note) means "all of it". Lowers only, and
 *  never for the gas coin (sending all of it leaves nothing for gas: say so instead). */
export function clampOvershoot(want: bigint, balance: bigint, gasCoin: boolean): bigint {
  if (gasCoin || want <= balance || balance <= 0n) return want;
  return (want - balance) * 1_000_000_000n <= balance ? balance : want;
}

/** Raw → decimal string, TRUNCATED (a balance shown rounded up invites typing more than is held). */
export function fmtRaw(raw: bigint, decimals: number, maxFrac = 6): string {
  const neg = raw < 0n;
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals) || "0";
  const f = decimals ? s.slice(s.length - decimals).slice(0, maxFrac).replace(/0+$/, "") : "";
  const whole = w.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + (f ? `${whole}.${f}` : whole);
}

/** A reserve in a short "~0.0004" form: 2 significant digits, rounded UP (never understates it). */
export function fmtReserve(raw: bigint, decimals: number): string {
  if (raw <= 0n) return "0";
  const digits = raw.toString().length;
  const keep = 2;
  const cut = digits > keep ? 10n ** BigInt(digits - keep) : 1n;
  const up = ((raw + cut - 1n) / cut) * cut;
  const s = up.toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals) || "0";
  const f = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return f ? `${w}.${f}` : w;
}

/** The EVM gas coin as a token address (0x00…00 or 0xEe…Ee). */
export const isNativeEvm = (a: string | null | undefined) => !!a && (/^0x0{40}$/i.test(a) || /^0xe{40}$/i.test(a));

/** A bridge-in route leg, as far as gas on the SOURCE chain goes (components/starknet/bridgeInEngine.ts Leg). */
export type LegLike = { kind: string; chainId?: number; token?: string; fromChainId?: number; toChainId?: number; fromToken?: string; toToken?: string };

/** Every transaction the route sends from the wallet on the source chain, in order: approvals,
 *  the swap or hop, Circle's burn, the bridge deposit and STARKPad's separate fee transfer
 *  (payFee / feeAfter in the engine). A cross-chain hop moves the later legs to a hub chain, whose
 *  gas is checked there (the LI.FI hub-ETH check), so they are not counted here. */
export function sourceTxs(legs: LegLike[], p: { chainId?: number; token: string }): TxKind[] {
  const out: TxKind[] = [];
  let onSource = true;
  let held = p.token;
  for (const l of legs) {
    if (l.kind === "fee") {
      if (l.chainId === undefined || l.chainId === p.chainId) out.push(isNativeEvm(l.token) ? "feeNative" : "feeToken");
      continue;
    }
    if (!onSource) continue;
    if (l.kind === "src") {
      if (!isNativeEvm(l.fromToken ?? held)) out.push("approve");
      out.push("swap");
      if (l.fromChainId !== undefined && l.toChainId !== undefined && l.fromChainId !== l.toChainId) onSource = false;
      else held = l.toToken ?? held;
    } else if (l.kind === "cctp") out.push("approve", "burn");
    else if (l.kind === "layerswap") out.push(isNativeEvm(held) ? "depositNative" : "depositToken");
  }
  return out;
}
/** Before a route is quoted: the most a bridge-in sends from the source chain. */
export const defaultSourceTxs = (native: boolean): TxKind[] => (native ? ["swap", "depositNative", "feeNative"] : ["approve", "swap", "depositToken", "feeToken"]);
/** The Arc/CCTP bridge: [approve], [fee transfer], the burn. */
export const cctpTxs = (p: { approve: boolean; fee: boolean }): TxKind[] => [...(p.approve ? (["approve"] as TxKind[]) : []), ...(p.fee ? (["feeToken"] as TxKind[]) : []), "burn"];
