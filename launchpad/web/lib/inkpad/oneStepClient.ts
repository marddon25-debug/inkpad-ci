"use client";
// The wallet's side of a one-confirmation trade: reads, one question to the wallet, the receipt. The bytes are the trade box's
// own (swap/route.ts). Called by lib/client/exec.ts (patches/web-zzzzzz-ink-trade.patch) for a pool token paired with ETH.
// null = this trade cannot go this way (another coin, a wallet whose ETH is not all plain): the pad's own route carries it.
import { heldFloor } from "@/lib/inkpad/liveQuote";
import { BaseError, encodeFunctionData, formatUnits, getAddress, maxUint256, type Address, type Hex, type TransactionReceipt } from "viem";
import { estimateGas, getBalance, getGasPrice, readContract, sendTransaction } from "wagmi/actions";
import { netMinOut } from "@/lib/feeRouter";
import { wagmiConfig } from "@/lib/wagmi";
import { assertWriteReceipt, type WalletWriteGuard } from "@/lib/client/walletWriteGuard";
import { siteFee, UNI_ROUTER, type PoolKey, type SiteFee } from "./oneStep";
import { INKPAD } from "./site";
import { gasRoom } from "./spend";
import { allowanceOf, callOf, type Call, type Route } from "./swap/route";
import { tellPlan, type Step } from "./tradeStep";

const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;
const VENUE = [
  { type: "function", name: "poolManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "keyOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }] },
] as const;

export interface OneStepTrade {
  chainId: number; guard: WalletWriteGuard; side: "buy" | "sell"; amount: bigint; slippageBps: number; /** the least the page showed at the press */ seen?: bigint; deadline: bigint;
  token: Address; quote: Address; weth: Address; /** the pad's v4 venue: it names the token's pool */ venue: Address; fee: SiteFee;
  /** Uniswap's quoter on the token's pool: what arrives for `amountIn` of `coin`, after the pool's own fees */
  price: (coin: Address, amountIn: bigint) => Promise<bigint>;
  wait: (hash: Hex) => Promise<TransactionReceipt>;
}
export interface OneStepDone { txHash: Hex; soldTokens: number; expectedOut: bigint; minOut: bigint; appFee: bigint }

/** The router stands where Uniswap says, and works on the pool manager that holds this venue's pools. Fixed on chain. */
const fits = new Map<string, Promise<boolean>>();
function routerFits(chainId: number, venue: Address): Promise<boolean> {
  const hit = fits.get(venue);
  if (hit) return hit;
  const ask = Promise.all([UNI_ROUTER, venue].map((address) => readContract(wagmiConfig, { chainId, address, abi: VENUE, functionName: "poolManager" })))
    .then(([a, b]) => String(a).toLowerCase() === String(b).toLowerCase());
  fits.set(venue, ask);
  ask.catch(() => fits.delete(venue)); // (not read is not "no": asked again next time)
  return ask;
}

const SLIPPED = "Price moved past your slippage limit, so nothing was traded. Try again or raise the tolerance.";
/** The gas to send with, which is also a last dry run of the exact call: one that would fail is never put to the wallet.
 *  A node can still be a block behind the allowance that just landed, so a refusal is asked about twice more. */
async function dryRun(chainId: number, account: Address, c: Call): Promise<bigint | undefined> {
  for (let tries = 1; ; tries++) {
    try { return ((await estimateGas(wagmiConfig, { chainId, account, ...c })) * 13n) / 10n + 30_000n; }
    catch (e) {
      const text = e instanceof BaseError ? `${e.shortMessage} ${e.details} ${e.message}` : String((e as Error)?.message ?? e);
      if (!/revert|0x[0-9a-f]{8}|insufficient funds/i.test(text)) return undefined; // the node did not answer: the wallet does its own check
      if (/insufficient funds/i.test(text)) throw new Error("Not enough ETH for this trade and its network fee.");
      if (tries < 3) { await new Promise((r) => setTimeout(r, 700)); continue; }
      // V4TooLittleReceived, InsufficientETH: less would arrive than the floor
      throw new Error(/8b063d73|6a12f104|TooLittleReceived|InsufficientETH/i.test(text) ? SLIPPED : "This trade would fail right now, so it was not sent. Try again in a moment.");
    }
  }
}

/** The allowance that just landed, read until a node shows it. A wallet lets its owner type a smaller one. */
async function allowed(read: () => Promise<bigint>, amount: bigint): Promise<void> {
  for (let n = 0; (await read().catch(() => 0n)) < amount; n++) {
    if (n >= 8) throw new Error("Your wallet allowed less than you are selling. Allow at least that amount, then sell again.");
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function inkOneStep(t: OneStepTrade): Promise<OneStepDone | null> {
  const { chainId, guard } = t, owner = guard.binding.account;
  if (chainId !== INKPAD.chainId || t.quote.toLowerCase() !== t.weth.toLowerCase() || !(await routerFits(chainId, t.venue).catch(() => false))) return null;
  const key = (await readContract(wagmiConfig, { chainId, address: t.venue, abi: VENUE, functionName: "keyOf", args: [t.token] })) as PoolKey, way: Route = { via: "uni", token: t.token, hops: [{ v: 4, key }] };
  const price = (coin: Address, amountIn: bigint) => t.price(coin, amountIn).catch(() => { throw new Error("Could not price this trade, so it was not sent. Try again in a moment."); });
  const send = async (to: Address, data: Hex, value: bigint, gas: bigint | undefined, quotedAt = 0) => {
    const hash = await guard.run((bound) => {
      if (quotedAt && (Date.now() - quotedAt > 120_000 || BigInt(Math.floor(Date.now() / 1000)) >= t.deadline)) throw new Error("The trade quote expired. Refresh it before signing.");
      return sendTransaction(wagmiConfig, { ...bound, to, data, value, ...(gas ? { gas } : {}) });
    });
    assertWriteReceipt(await t.wait(hash), hash, owner, getAddress(to));
    return hash;
  };

  if (t.side === "buy") {
    const [held, gasPrice] = await Promise.all([getBalance(wagmiConfig, { chainId, address: owner }), getGasPrice(wagmiConfig, { chainId }).catch(() => 0n)]);
    if (held.value < t.amount + gasRoom(gasPrice) / 2n) return null; // (part of it is wrapped already)
    tellPlan(["trade"]);
    const quotedAt = Date.now(), fee = siteFee(t.amount, t.fee.bps);
    const expectedOut = await price(t.weth, t.amount - fee), minOut = heldFloor(expectedOut, netMinOut(expectedOut, t.slippageBps), t.seen);
    const c = callOf(way, { side: "buy", amount: t.amount, minOut, fee: t.fee, deadline: t.deadline, who: owner }), gas = await dryRun(chainId, owner, c);
    return { txHash: await send(c.to, c.data, c.value, gas, quotedAt), soldTokens: 0, expectedOut, minOut, appFee: fee };
  }

  const { spender } = allowanceOf(way, "sell")!, given = () => readContract(wagmiConfig, { chainId, address: t.token, abi: ERC20, functionName: "allowance", args: [owner, spender] });
  const [balance, has] = await Promise.all([readContract(wagmiConfig, { chainId, address: t.token, abi: ERC20, functionName: "balanceOf", args: [owner] }), given()]);
  const amount = t.amount > balance ? balance : t.amount; // ("Max" is written with fewer digits than the balance has)
  if (amount === 0n) throw new Error("nothing to sell");
  tellPlan([...(has < amount ? ["allow" as const] : []), "trade"]);
  if (has < amount) {
    await send(t.token, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [spender, maxUint256] }), 0n, undefined);
    await allowed(given, amount);
  }
  const quotedAt = Date.now(), gross = await price(t.token, amount), fee = siteFee(gross, t.fee.bps);
  const expectedOut = gross - fee, minOut = heldFloor(expectedOut, netMinOut(expectedOut, t.slippageBps), t.seen);
  const c = callOf(way, { side: "sell", amount, minOut, fee: t.fee, deadline: t.deadline, who: owner }), gas = await dryRun(chainId, owner, c);
  return { txHash: await send(c.to, c.data, c.value, gas, quotedAt), soldTokens: Number(formatUnits(amount, 18)), expectedOut, minOut, appFee: fee };
}

/** The pad's own route, for the button's "1 of 3": what it will ask for. Shown only; the route itself decides.
 *  `then`: what is asked after it (a launch that hands tokens on). */
export async function inkTellRoute(t: { chainId: number; owner: Address; side: "buy" | "sell"; amount: bigint; coin: Address; spender: Address; then?: readonly Step[] }): Promise<void> {
  if (t.chainId !== INKPAD.chainId) return;
  try {
    const [held, allowed] = await Promise.all([
      readContract(wagmiConfig, { chainId: t.chainId, address: t.coin, abi: ERC20, functionName: "balanceOf", args: [t.owner] }),
      readContract(wagmiConfig, { chainId: t.chainId, address: t.coin, abi: ERC20, functionName: "allowance", args: [t.owner, t.spender] }),
    ]);
    tellPlan([...(t.side === "buy" && held < t.amount ? ["wrap" as const] : []), ...(allowed < t.amount ? [...(allowed > 0n ? ["allow" as const] : []), "allow" as const] : []), "trade", ...(t.then ?? [])]);
  } catch { /* the button then says what is asked, without a count */ }
}
