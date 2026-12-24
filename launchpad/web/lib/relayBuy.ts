// "Pay from any chain": the isomorphic half of the Relay buy (api.relay.link, keyless).
//
// A user connected on ONE chain buys a launch on another without connecting there. They pay
// on the chain they are on (Base ETH, Base USDC, Solana SOL…); Relay's solver fills on the
// launch's chain and, in the same fill, runs OUR pad's buy with the user's own EVM address as
// the recipient, so the tokens land in their wallet. Non-custodial end to end: the user signs
// one deposit into Relay's depository on the origin chain; nothing here holds a key or funds.
//
// This file is pure (viem encoding only) so the node tests load it as-is, and the server
// (lib/server/relay.ts) and the browser use the SAME rules:
//   - which destination calls exist (encodeBuyTxs): our bundler's curve buy, our LaunchRouter's
//     buy, or the chain's v2 router on a graduated pair - each with `to = the user`;
//   - that Relay's order executes exactly those calls (checkDestinationCalls);
//   - that a Solana deposit pays Relay's depository exactly the quoted amount and nothing else
//     (checkSolanaDeposit).
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { APP_SWAP_FEE_BPS, appFeeOf } from "./appFee";

export const RELAY_API = "https://api.relay.link";
/** Relay's chain id for Solana mainnet. */
export const RELAY_SOLANA = 792703809;
export const NATIVE_EVM = "0x0000000000000000000000000000000000000000" as const;
export const SOL_NATIVE = "11111111111111111111111111111111";

/** Where a user can pay FROM. Curated, so every token the origin step may approve is one we
 *  named here (the server refuses any other origin currency). Decimals are the token's own. */
export interface RelayOrigin {
  chainId: number;
  /** Chain label for the picker. */
  chain: string;
  vm: "evm" | "svm";
  currency: string;
  symbol: string;
  decimals: number;
}

const evmNative = (chainId: number, chain: string, symbol: string): RelayOrigin => ({ chainId, chain, vm: "evm", currency: NATIVE_EVM, symbol, decimals: 18 });
const evmUsdc = (chainId: number, chain: string, address: string, decimals = 6): RelayOrigin => ({ chainId, chain, vm: "evm", currency: address.toLowerCase(), symbol: "USDC", decimals });

/**
 * Where a user can pay FROM and, for the universal bridge, bridge BETWEEN (any of these ⇄ Arc,
 * both directions). EVERY entry below is a (chain, token) a LIVE Relay quote fills BOTH ways
 * with Arc (verified 2026-10-22, addresses taken from Relay's own /chains registry, only tokens
 * whose `supportsBridging` is true). A native coin is listed only where Relay actually bridges it
 * (so Polygon/Avalanche/Sonic/Celo/Berachain/Mantle/Monad are USDC-only here - their native coin
 * is not bridgeable through Relay); a USDC entry is listed only where that chain has a bridgeable
 * USDC. The EVM chains are all ones wagmi can sign on (they are LI.FI source chains, which
 * lib/wagmi.ts registers regardless of NEXT_PUBLIC_CHAINS), so a burn can be signed on each.
 * The server refuses any origin/destination currency not named here.
 */
export const RELAY_ORIGINS: readonly RelayOrigin[] = [
  // Arc's gas coin IS USDC (18-dp native; the 6-dp ERC-20 at 0x3600… is the same balance). Arc is
  // one side of every universal-bridge route, and a pad chain Relay buys fill on.
  evmNative(5042, "Arc", "USDC"),
  // ── EVM majors (native where bridgeable + USDC where present) ──
  evmNative(8453, "Base", "ETH"),
  evmUsdc(8453, "Base", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
  evmNative(1, "Ethereum", "ETH"),
  evmUsdc(1, "Ethereum", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
  evmNative(42161, "Arbitrum", "ETH"),
  evmUsdc(42161, "Arbitrum", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"),
  evmNative(10, "OP Mainnet", "ETH"),
  evmUsdc(10, "OP Mainnet", "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85"),
  evmNative(56, "BNB Chain", "BNB"),
  evmUsdc(56, "BNB Chain", "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18),
  evmUsdc(137, "Polygon", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"),
  evmUsdc(43114, "Avalanche", "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"),
  evmNative(324, "zkSync Era", "ETH"),
  evmNative(59144, "Linea", "ETH"),
  evmUsdc(59144, "Linea", "0x176211869cA2b568f2A7D4EE941E073a821EE1ff"),
  evmNative(130, "Unichain", "ETH"),
  evmUsdc(130, "Unichain", "0x078D782b760474a361dDA0AF3839290b0EF57AD6"),
  evmNative(57073, "Ink", "ETH"),
  evmUsdc(57073, "Ink", "0x2d270e6886D130d724215A266106e6832161eAED"),
  evmNative(480, "World Chain", "ETH"),
  evmUsdc(480, "World Chain", "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1"),
  evmUsdc(80094, "Berachain", "0x549943e04f40284185054145c6e4e9568C1D3241"),
  evmUsdc(146, "Sonic", "0x29219dd400f2Bf60E5a23d13Be72B486D4038894"),
  evmUsdc(5000, "Mantle", "0x09Bc4E0D864854c6aFB6eB9A9cdF58aC190D0dF9"),
  evmUsdc(143, "Monad", "0x754704bC059F8c67012FED69bC8A327a5AAFB603"),
  evmNative(100, "Gnosis", "xDAI"),
  evmUsdc(100, "Gnosis", "0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0"),
  evmUsdc(42220, "Celo", "0xcebA9300f2b948710d2653dD7B07f33A8B32118C"),
  evmNative(999, "HyperEVM", "HYPE"),
  // Elysium (Kinetiq's L3 on HyperEVM): Relay's solvers serve its native HYPE both ways (owner 2026-11-09: "the bridge
  // that sends hype directly and instantly from elysium to hyperevm and other chains"). Live quotes 2026-11-09: 0.5 HYPE
  // -> HyperEVM HYPE in ~2 s, -> Base ETH / Arbitrum USDC in one deposit; Elysium's own withdrawal waits its challenge period. Relay's own fee there moves
  // with exit demand (2.7% on 11-09, 6.7% on 11-11; no UniPad fee), so the picker quotes it live (lib/client/elysiumExitCost.ts).
  evmNative(99901, "Elysium", "HYPE"),
  // Elysium USDC (the Orbit gateway token): live Relay quotes 2026-11-11 in all four directions (-> Arc 18.95 / Arc -> 19.97 / -> Solana 18.80 /
  // Solana -> 19.97 on 20 USDC) and -> HyperEVM USDC at 5.1-5.2%, so USDC leaves Elysium instantly too.
  evmUsdc(99901, "Elysium", "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"),
  evmUsdc(999, "HyperEVM", "0xb88339CB7199b77E23DB6E890353E22632Ba630f"),
  evmNative(2741, "Abstract", "ETH"),
  evmUsdc(2741, "Abstract", "0x84A71ccD554Cc1b02749b35d22F684cc8ec987e1"),
  evmNative(33139, "ApeChain", "APE"),
  evmUsdc(98866, "Plume", "0x78adD880A697070c1e765Ac44D65323a0DcCE913"),
  evmNative(747474, "Katana", "ETH"),
  evmUsdc(747474, "Katana", "0x203A662b0BD271A6eD5a60EdFbd04bFce608FD36"),
  evmNative(4663, "Robinhood Chain", "ETH"),
  // ── added 2026-10-28: each one filled by a live Relay quote in all four directions (Solana USDC
  //    -> it, Arc USDC -> it, it -> Solana USDC, it -> Arc USDC), so Solana now reaches these chains
  //    (before, nothing did). Left out on a failed direction: Flow FLOW (no Solana route), Stable
  //    USDT0 / MegaETH USDT / Plasma XPL + USDT0 (no route into Arc). ──
  evmUsdc(25, "Cronos", "0x3D7F2C478aAfdB65542BCB44bCeeC05849999d2D"), // also its CCTP USDC (CCTP stays preferred to Arc)
  evmNative(25, "Cronos", "CRO"),
  evmNative(2818, "Morph", "ETH"),
  evmNative(534352, "Scroll", "ETH"),
  evmNative(34443, "Mode", "ETH"),
  evmNative(1135, "Lisk", "ETH"),
  evmNative(1868, "Soneium", "ETH"),
  { chainId: 1868, chain: "Soneium", vm: "evm", currency: "0xba9986d2381edf1da03b0b9c1f8b00dc4aacc369", symbol: "USDC.e", decimals: 6 },
  evmNative(4326, "MegaETH", "ETH"),
  evmNative(2020, "Ronin", "RON"),
  evmUsdc(2020, "Ronin", "0x0B7007c13325C48911F73A2daD5FA5dCBf808aDc"),
  evmUsdc(747, "Flow", "0xF1815bd50389c46847f0Bda824eC8da914045D14"),
  evmUsdc(4217, "Tempo", "0x20C000000000000000000000b9537d11c60E8b50"),
  { chainId: 1088, chain: "Metis", vm: "evm", currency: "0x420000000000000000000000000000000000000a", symbol: "ETH", decimals: 18 },
  evmNative(5031, "Somnia", "SOMI"),
  // ── Solana (SVM) ──
  { chainId: RELAY_SOLANA, chain: "Solana", vm: "svm", currency: SOL_NATIVE, symbol: "SOL", decimals: 9 },
  { chainId: RELAY_SOLANA, chain: "Solana", vm: "svm", currency: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 },
];

export const originKey = (o: Pick<RelayOrigin, "chainId" | "currency">) => `${o.chainId}:${o.currency.toLowerCase()}`;
export const findOrigin = (chainId: number, currency: string): RelayOrigin | undefined =>
  RELAY_ORIGINS.find((o) => o.chainId === chainId && o.currency.toLowerCase() === String(currency).toLowerCase());

/** Arc's chain id - Arc is always one side of a universal bridge route. */
export const ARC_CHAIN_ID = 5042;
/** The Arc end of a bridge (native USDC). */
export const arcBridgeOrigin = (): RelayOrigin => RELAY_ORIGINS.find((o) => o.chainId === ARC_CHAIN_ID)!;
/** The tokens on the OTHER side of an Arc bridge (every verified Relay token except Arc itself). */
export const nonArcBridgeOrigins = (): RelayOrigin[] => RELAY_ORIGINS.filter((o) => o.chainId !== ARC_CHAIN_ID);

/** Native gas Relay brings along on a top-up ("Get gas on <chain>"): enough for a few trades. */
export const GAS_TOPUP: Record<number, bigint> = {
  1: 2_000_000_000_000_000n, // 0.002 ETH (L1 gas)
  8453: 300_000_000_000_000n, 42161: 300_000_000_000_000n, 10: 300_000_000_000_000n,
  4663: 300_000_000_000_000n, 324: 300_000_000_000_000n, 57073: 300_000_000_000_000n,
  56: 2_000_000_000_000_000n, // 0.002 BNB
  143: 2_000_000_000_000_000_000n, // 2 MON
  137: 1_000_000_000_000_000_000n, // 1 POL
  43114: 30_000_000_000_000_000n, // 0.03 AVAX
  5042: 500_000_000_000_000_000n, // 0.5 USDC (Arc gas, 18-dp native)
};

// ── The destination calls ────────────────────────────────────────────────────────────────
export const RELAY_BUY_ABI = parseAbi([
  "function deposit() payable",
  "function approve(address spender, uint256 amount) returns (bool)",
  // The app's 0.3% (lib/appFee.ts): a plain transfer of the delivered quote asset to the fee wallet.
  "function transfer(address to, uint256 amount) returns (bool)",
  // LaunchBundler (contracts/src/LaunchBundler.sol): payable, wraps, buys the CURVE for each
  // recipient, floor per leg, fee 0 here (the pad's own fee is on-chain already).
  "function bundleBuyCurveMin(address token, address[] recipients, uint256[] amounts, uint256[] minTokensOut, uint16 feeBps, uint256 deadline) payable",
  // LaunchRouter / PadV4Venue: pays `to` directly.
  "function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) returns (uint256)",
  // The chain's v2 router on a graduated pair (fee-on-transfer safe; see lib/client/exec.ts).
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);

export type BuyVenue = "curve" | "router" | "pair";

export interface BuyPlan {
  venue: BuyVenue;
  token: Address;
  /** The quote asset the launch is priced in (WETH/WBNB/WMON, Arc USDC…). */
  quote: Address;
  /** True when the quote is the chain's wrapped native: Relay delivers native and the call wraps. */
  quoteIsWrappedNative: boolean;
  /** Who the venue call goes to: bundler (curve), the owning pad's router, or the v2 router. */
  target: Address;
  amountIn: bigint;
  minOut: bigint;
  recipient: Address;
  deadline: bigint;
  /** Where the app fee goes (the pad's own on-chain feeRecipient, or the operator override), or
   *  null for NO fee: always null on the curve (the pad's own curve takes the protocol fee
   *  in-contract), and null when the fee wallet could not be read (fail closed). */
  feeTo?: Address | null;
  /** The fee goes out as the chain's own coin, before the rest is wrapped (INK Launcher: nobody is paid in a wrapped coin). */
  feeNative?: boolean;
  /** Native coin handed to the recipient beside the tokens: a buyer who has none there could not sell again. */
  gas?: bigint;
}

/** The app fee a plan pays: 0.3% of `amountIn` on a router / pair buy with a fee wallet, else 0. */
export function relayAppFee(p: Pick<BuyPlan, "venue" | "amountIn" | "feeTo">): bigint {
  return p.venue !== "curve" && p.feeTo ? appFeeOf(p.amountIn, APP_SWAP_FEE_BPS) : 0n;
}

export interface RelayTx { to: string; value: string; data: Hex }

/**
 * The calls Relay's solver will run on the destination chain, in order. Every venue pays the
 * RECIPIENT (the user), never the caller: Relay executes through its own router, so anything
 * paid to `msg.sender` would land with Relay.
 *   curve  -> bundler.bundleBuyCurveMin{value}([user]) (needs native quote: the bundler wraps)
 *   router -> [wrap] + [fee transfer] + approve(router) + router.buy(…, to = user)
 *             (`feeNative`: the fee as the chain's own coin, then the wrap of the rest)
 *   pair   -> [wrap] + [fee transfer] + approve(v2Router) + swap…SupportingFeeOnTransferTokens(…, to = user)
 * The app fee (relayAppFee) is paid IN the same fill, before the buy, out of the delivered amount:
 * the venue is approved for and trades `amountIn - fee`, and `minOut` (priced by the browser on
 * that same net amount) is untouched, so the fee cannot push the fill under the user's floor.
 * `destCurrency`: what Relay must deliver for these calls (native when the quote is wrapped
 * native, else the quote token itself) and `amount` = exactly amountIn (EXACT_OUTPUT).
 */
export function encodeBuyTxs(p: BuyPlan): { txs: RelayTx[]; destCurrency: string; amount: bigint } {
  if (p.amountIn <= 0n) throw new Error("amount must be positive");
  if (p.minOut <= 0n) throw new Error("a minimum-out floor is required");
  const to = getAddress(p.recipient);
  const enc = (functionName: string, args: readonly unknown[]) => encodeFunctionData({ abi: RELAY_BUY_ABI, functionName: functionName as never, args: args as never });
  const gas = p.quoteIsWrappedNative ? p.gas ?? 0n : 0n, along: RelayTx[] = gas > 0n ? [{ to, value: gas.toString(), data: "0x" }] : [];
  if (p.venue === "curve") {
    if (!p.quoteIsWrappedNative) throw new Error("the curve bundler only takes the native coin");
    return {
      txs: [{ to: getAddress(p.target), value: p.amountIn.toString(), data: enc("bundleBuyCurveMin", [p.token, [to], [p.amountIn], [p.minOut], 0, p.deadline]) }, ...along],
      destCurrency: NATIVE_EVM,
      amount: p.amountIn + gas,
    };
  }
  const fee = relayAppFee(p);
  const net = p.amountIn - fee;
  if (net <= 0n) throw new Error("amount too small to cover the app fee");
  const txs: RelayTx[] = [];
  const plain = fee > 0n && !!p.feeNative && p.quoteIsWrappedNative;
  if (plain) txs.push({ to: getAddress(p.feeTo!), value: fee.toString(), data: "0x" });
  if (p.quoteIsWrappedNative) txs.push({ to: getAddress(p.quote), value: (plain ? net : p.amountIn).toString(), data: enc("deposit", []) });
  if (fee > 0n && !plain) txs.push({ to: getAddress(p.quote), value: "0", data: enc("transfer", [getAddress(p.feeTo!), fee]) });
  txs.push({ to: getAddress(p.quote), value: "0", data: enc("approve", [getAddress(p.target), net]) });
  txs.push({
    to: getAddress(p.target),
    value: "0",
    data: p.venue === "router"
      ? enc("buy", [p.token, net, p.minOut, to, p.deadline])
      : enc("swapExactTokensForTokensSupportingFeeOnTransferTokens", [net, p.minOut, [p.quote, p.token], to, p.deadline]),
  });
  txs.push(...along);
  return { txs, destCurrency: p.quoteIsWrappedNative ? NATIVE_EVM : getAddress(p.quote).toLowerCase(), amount: p.amountIn + gas };
}

// ── Checking Relay's answer ──────────────────────────────────────────────────────────────
const refuse = (why: string) => Object.assign(new Error(`the Relay route didn't check out (${why}) - nothing was sent`), { status: 502, expose: true });

/**
 * One call of Relay's order, as `protocol.v2.orderData.output.calls[i]`. Measured layout
 * (2026-10-16, every route tried): word0 = to, word1 = offset of the data, word2 = value, and at
 * the offset one 0x20 word, then the data's length and bytes. The plain ABI layout
 * abi(address,bytes,uint256) - the same thing without that extra word - is accepted too.
 */
export function decodeRelayCall(raw: string): { to: string; data: string; value: bigint } {
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(raw)) throw refuse("destination call encoding");
  const hex = raw.slice(2);
  const word = (i: number) => BigInt("0x" + (hex.slice(i * 64, i * 64 + 64) || "0"));
  const words = hex.length / 64;
  if (words < 4) throw refuse("destination call encoding");
  const to = "0x" + hex.slice(24, 64);
  const value = word(2);
  const off = Number(word(1));
  if (off % 32 !== 0 || off / 32 >= words) throw refuse("destination call encoding");
  const at = off / 32;
  const read = (lenIdx: number) => {
    const len = Number(word(lenIdx));
    const start = (lenIdx + 1) * 64;
    if (!Number.isSafeInteger(len) || start + len * 2 > hex.length) return null;
    return "0x" + hex.slice(start, start + len * 2);
  };
  // Relay's layout first (the extra 0x20 word), then the plain ABI one.
  const data = (word(at) === 32n && at + 1 < words ? read(at + 1) : null) ?? read(at);
  if (data === null) throw refuse("destination call encoding");
  return { to, data, value };
}

/**
 * Relay's order must execute EXACTLY our calls: same targets, same calldata, same values, same
 * order. A route that does not show them is refused: we never let a wallet sign a deposit whose
 * destination we cannot see.
 */
export function checkDestinationCalls(output: { calls?: unknown; chainId?: unknown } | null | undefined, txs: readonly RelayTx[]): void {
  const calls = output?.calls;
  if (!Array.isArray(calls) || calls.length !== txs.length) throw refuse("destination calls");
  calls.forEach((raw, i) => {
    const c = decodeRelayCall(raw as string);
    const want = txs[i];
    if (c.to.toLowerCase() !== want.to.toLowerCase() || c.data.toLowerCase() !== want.data.toLowerCase() || c.value !== BigInt(want.value)) throw refuse(`destination call ${i + 1}`);
  });
}

/** A Relay Solana instruction as the API returns it. */
export interface RelaySolIx { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

/**
 * A Solana origin step pays Relay's depository program the quoted amount, signed by the user
 * and nobody else. Only the depository program (and compute-budget hints) may appear: no
 * System/Token transfer to an arbitrary account. The deposit's u64 amount (bytes 8..16, LE,
 * after the 8-byte Anchor discriminator) must equal what the quote charges.
 * Returns the 32 bytes after the amount (hex): the number of the order this money pays for.
 */
export function checkSolanaDeposit(ixs: readonly RelaySolIx[], w: { user: string; depository: string; vault?: string; amount: bigint }): string {
  if (!Array.isArray(ixs) || !ixs.length) throw refuse("no instructions");
  let deposits = 0, order = "";
  for (const ix of ixs) {
    if (ix.programId === COMPUTE_BUDGET) continue;
    if (ix.programId !== w.depository) throw refuse(`program ${String(ix.programId).slice(0, 8)}…`);
    deposits++;
    const keys: RelaySolIx["keys"] = Array.isArray(ix.keys) ? ix.keys : [];
    for (const k of keys) if (k.isSigner && k.pubkey !== w.user) throw refuse("signer");
    if (!keys.some((k) => k.isSigner && k.pubkey === w.user)) throw refuse("payer");
    if (w.vault && !keys.some((k) => k.pubkey === w.vault)) throw refuse("vault");
    const hex = String(ix.data ?? "");
    if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 32) throw refuse("deposit data");
    let amt = 0n;
    for (let b = 15; b >= 8; b--) amt = (amt << 8n) | BigInt(parseInt(hex.slice(b * 2, b * 2 + 2), 16));
    if (amt !== w.amount) throw refuse("deposit amount");
    order = hex.slice(32, 96).toLowerCase();
  }
  if (deposits !== 1) throw refuse("deposit count");
  return order;
}

/** The slippage floor: `out * (1 - bps)`, never 0. Same rule as lib/client/exec.ts. */
export function minOutFor(expectedOut: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(1, Math.min(5000, Math.round(slippageBps))));
  const m = (expectedOut * (10000n - bps)) / 10000n;
  return m > 0n ? m : 0n;
}
