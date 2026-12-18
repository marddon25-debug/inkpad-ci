"use client";
// Elysium's BundleAdapter: the shared EVM adapter (derive, balances, fund, parallel trade, sweep) with its route swapped
// from KyberSwap to Elysium's own venues, and its RPC set to ElysPad's /rpc (CORS-open; it delivers signed txs through
// the HyperEVM inbox from our relayer, else the public node).
//  - A token launched on UniPad's ElysPad pad trades on the PAD: its bonding curve (pad.buy / pad.sell) until it
//    graduates, then the pad's v4 venue (venue.buy / venue.sell). Both take WHYPE as an ERC-20, so a buy wraps and
//    approves first and a sell unwraps after; the curve charges its platform fee in-contract, so the full bundle fee
//    applies on top as on every chain.
//  - Every other Elysium token trades through UniElysiumRouter (any launchpad's pools); its 1% comes off the bundle fee
//    so the total matches the other chains'.
import { createPublicClient, encodeFunctionData, getAddress, http, parseAbi, type Address } from "viem";
import type { BundleAdapter } from "@/lib/bundle/adapter";
import { makeEvmAdapter, type EvmAdapterOpts, type RouteTx, type StagedRoute } from "@/lib/client/bundle/evmAdapter";
import { elysiumSpec, ELYSPAD_VIEW } from "@/lib/bundle/specs/elysium";
import { ELYSIUM_ID, ROUTER_FEE_BPS, loadRouterPlan, market, routerAddress, swapCall, type ElysiumDetail, assertRelayReady, elysiumSendRaw, elysiumSendBatch, poolFeeOf, localQuote } from "@/lib/elysium/market";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { NO_SELL_ROUTE, sellPreflight } from "@/lib/elysium/sellPreflight";
import { getChain } from "@/lib/chains";

const RPC = `${ELYSPAD_VIEW}/rpc`;
const NATIVE_E = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const NATIVE_Z = "0x0000000000000000000000000000000000000000";
/** ElysPad pad v3.2 on Elysium mainnet (owner deploy 2026-11-03). Read from lib/chains.ts once listed - but only when
 *  getChain really returned Elysium (it falls back to the default chain for an unserved key). */
const PAD_LIVE = { launchpad: "0x24b5bCB1791e5f5356e4F4C614F5731820373FBC", venue: "0x7d8089cb104325656f28D40aEa8CF309866Bf167", whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" } as const;
function padAddrs() {
  const c = getChain("elysium-mainnet");
  const listed = Number(c.chainId) === ELYSIUM_ID && c.contracts?.launchpad?.trim();
  return {
    pad: getAddress(listed ? String(c.contracts.launchpad) : PAD_LIVE.launchpad),
    venue: getAddress(listed && c.contracts.router?.trim() ? String(c.contracts.router) : PAD_LIVE.venue),
    whype: getAddress(PAD_LIVE.whype),
  };
}
const VENUE = parseAbi([
  "function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
]);
const WETH = parseAbi(["function deposit() payable", "function withdraw(uint256)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);

const pub = createPublicClient({ chain: { id: ELYSIUM_ID, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, transport: http(RPC, { retryCount: 2, timeout: 15_000, batch: { batchSize: 20, wait: 8 } }) }); // 20 per request: what ElysPad's /rpc serves

/** Is `token` an ElysPad pad launch, and is it still on its curve? Cached 10 s (graduation flips it). */
const padCache = new Map<string, { at: number; v: Promise<{ pad: boolean; graduated: boolean }> }>();
export function padState(token: string): Promise<{ pad: boolean; graduated: boolean }> {
  const k = token.toLowerCase();
  const hit = padCache.get(k);
  if (hit && Date.now() - hit.at < 10_000) return hit.v;
  const v = pub.readContract({ address: padAddrs().pad, abi: launchpadAbi, functionName: "getLaunch", args: [getAddress(token)] })
    .then((l) => { const L = l as { mode: number; quote: Address; graduated: boolean; virtualBase: bigint; pool: Address }; // getLaunch answers EVERY address, filling `quote` with the base (WHYPE) for tokens the pad never launched
      // (BLOB: quote = WHYPE, pool = 0, virtualBase = 0), so only a pool or a curve marks one of ours.
      // A DIRECT launch (mode 0, V3LP on the v4 venue) never had a curve: it trades on the venue from its first block,
      // exactly like a graduated curve (pad.buy reverts on it).
      return { pad: BigInt(L.pool) !== 0n || L.virtualBase > 0n, graduated: L.graduated || Number(L.mode) === 0 }; })
    .catch(() => ({ pad: false, graduated: false }));
  padCache.set(k, { at: Date.now(), v });
  return v;
}

/** One market read per token per 10 s, shared by every wallet in a wave. */
const cache = new Map<string, { at: number; t: Promise<ElysiumDetail> }>();
function detail(token: string): Promise<ElysiumDetail> {
  const k = token.toLowerCase();
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < 10_000) return hit.t;
  const t = market<ElysiumDetail>(`token/${k}`);
  cache.set(k, { at: Date.now(), t });
  t.catch(() => cache.delete(k));
  return t;
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const floor = (out: bigint, slipBps: number) => (out * BigInt(10_000 - slipBps)) / 10_000n;

/** This swap's output if `ahead` of the same side lands before it in the same block, as a share of its output alone
 *  (from the pool's own math, localQuote; fees and a hook's tax cancel in the ratio). 1 when there is nothing ahead or
 *  no model. 2026-11-08 (owner: "the buys they don't land at once .. like maybe 5 or 10"): every wallet was floored at
 *  its output ALONE, so after 8-13 of a bundle's swaps in one block the rest missed their floor and reverted (34 of 42
 *  in block 2507187), then went again ~12 s later, block after block. */
export function impactScale(t: Pick<ElysiumDetail, "address" | "decimals" | "pool">, buy: boolean, amountIn: bigint, ahead: bigint | undefined): number {
  if (!ahead || ahead <= 0n || amountIn <= 0n || (globalThis as { __BURST_NO_IMPACT?: boolean }).__BURST_NO_IMPACT) return 1; // (the switch: fork before/after runs)
  const solo = localQuote(t, buy, amountIn), before = localQuote(t, buy, ahead), after = localQuote(t, buy, ahead + amountIn);
  if (!solo || !before || !after || after <= before) return 1;
  const r = Number(after - before) / Number(solo);
  return Number.isFinite(r) && r > 0 && r < 1 ? r : 1;
}
/** impactScale for a pad launch: on its curve, constant product over its live reserves (base = virtualBase + realBase,
 *  token = virtualToken); graduated, the venue pool from the indexer when it has it. 1 when neither is known. */
async function padImpactScale(token: Address, buy: boolean, amountIn: bigint, ahead: bigint, graduated: boolean): Promise<number> {
  if ((globalThis as { __BURST_NO_IMPACT?: boolean }).__BURST_NO_IMPACT) return 1;
  if (graduated) { const t = await detail(token).catch(() => null); return t ? impactScale(t, buy, amountIn, ahead) : 1; }
  const L = (await pub.readContract({ address: padAddrs().pad, abi: launchpadAbi, functionName: "getLaunch", args: [token] })) as { virtualBase: bigint; virtualToken: bigint; realBase: bigint };
  const rin = Number(buy ? L.virtualBase + L.realBase : L.virtualToken), x = Number(amountIn), a = Number(ahead);
  if (!(rin > 0 && x > 0)) return 1;
  const cp = (v: number) => v / (rin + v); // output share of the other reserve for input v (that reserve cancels in the ratio)
  const r = (cp(a + x) - cp(a)) / cp(x);
  return Number.isFinite(r) && r > 0 && r < 1 ? r : 1;
}
/** The floor for a swap that executes after `ahead`: its simulated output scaled to its place in the block, less slippage. */
const impactFloor = (t: ElysiumDetail, buy: boolean, amountIn: bigint, out: bigint, ahead: bigint | undefined, slipBps: number) => {
  const k = impactScale(t, buy, amountIn, ahead);
  return floor(k < 1 ? (out * BigInt(Math.floor(k * 1e9))) / 1_000_000_000n : out, slipBps);
};

/** The pad route: curve (pad.buy/sell) or graduated (venue.buy/sell), WHYPE in and out. */
function padRoute(token: Address, buy: boolean, amountIn: bigint, who: Address, slipBps: number, graduated: boolean): StagedRoute {
  const { pad, venue, whype } = padAddrs();
  const spender = graduated ? venue : pad;
  const sim = async (data: `0x${string}`) => (await pub.call({ account: who, to: spender, data })).data;
  const callData = (min: bigint) => graduated
    ? encodeFunctionData({ abi: VENUE, functionName: buy ? "buy" : "sell", args: [token, amountIn, min, who, deadline()] })
    : encodeFunctionData({ abi: launchpadAbi, functionName: buy ? "buy" : "sell", args: [token, amountIn, min, deadline()] });
  const unwrapAll = async (): Promise<RouteTx[]> => {
    const w = await pub.readContract({ address: whype, abi: WETH, functionName: "balanceOf", args: [who] });
    return w > 0n ? [{ to: whype, data: encodeFunctionData({ abi: WETH, functionName: "withdraw", args: [w] }), value: 0n }] : [];
  };
  return {
    spender,
    pre: buy ? [
      { to: whype, data: encodeFunctionData({ abi: WETH, functionName: "deposit" }), value: amountIn, gas: 80_000n },
      { to: whype, data: encodeFunctionData({ abi: WETH, functionName: "approve", args: [spender, amountIn] }), value: 0n, gas: 80_000n }, // exact (audit: no unlimited approvals)
    ] : [],
    // Built after `pre` landed: simulate the exact output from this wallet, scale it to its place in the block (the
    // bundle's swaps ahead of it on the same curve / venue pool), then take slippage off it.
    async main(ahead?: bigint): Promise<RouteTx> {
      const raw = await sim(callData(0n));
      const out = raw && raw.length >= 66 ? BigInt(raw.slice(0, 66)) : 0n;
      if (out <= 0n) throw new Error("the pad quoted nothing for this size");
      const k = ahead && ahead > 0n ? await padImpactScale(token, buy, amountIn, ahead, graduated).catch(() => 1) : 1;
      return { to: spender, data: callData(floor(k < 1 ? (out * BigInt(Math.floor(k * 1e9))) / 1_000_000_000n : out, slipBps)), value: 0n };
    },
    // A sell pays WHYPE: unwrap all of it to HYPE.
    async after(): Promise<RouteTx[]> { return buy ? [] : unwrapAll(); },
    // A buy that failed after wrapping: give the WHYPE back as HYPE (sweep moves HYPE and the token, not WHYPE).
    async undo(): Promise<RouteTx[]> { return unwrapAll(); },
  };
}

/** A v4 pool paired with a WRAPPED HYPE (owner 2026-11-05: "fix me the bundle for boxa pairs, and others on elysium"):
 *  668 of Elysium's 7.5k tokens (e/acc's pool among them) trade against WHYPE 0xba87… and a few against Kleos' own
 *  "Wrapped HYPE" 0x0269…eef. The router takes that currency as an ERC-20 (measured: it pulls it, pays it out, never
 *  wraps on v4), so the wallet wraps its HYPE into that wrapper and approves the router first, and a sell unwraps what
 *  it got. Its 1% comes off the input like every router trade. (v2/v3 pools need none of this: the router wraps for them
 *  through `wrappedNative`, Kleos' wrapper included.) Fork-proven 2026-11-05 on every such pool type, buy and sell. */
function wrappedV4Route(t: ElysiumDetail, wrapper: Address, buy: boolean, amountIn: bigint, who: Address, slipBps: number): StagedRoute {
  const router = routerAddress();
  const unwrapAll = async (): Promise<RouteTx[]> => {
    const w = await pub.readContract({ address: wrapper, abi: WETH, functionName: "balanceOf", args: [who] });
    return w > 0n ? [{ to: wrapper, data: encodeFunctionData({ abi: WETH, functionName: "withdraw", args: [w] }), value: 0n }] : [];
  };
  const call = (min: bigint) => swapCall(t, buy, amountIn, min, who, undefined, 0, true);
  return {
    spender: router,
    pre: buy ? [
      { to: wrapper, data: encodeFunctionData({ abi: WETH, functionName: "deposit" }), value: amountIn, gas: 80_000n },
      { to: wrapper, data: encodeFunctionData({ abi: WETH, functionName: "approve", args: [router, amountIn] }), value: 0n, gas: 80_000n }, // exact
    ] : [],
    // after `pre` landed: this wallet's exact output from the router itself, at its place in the block, less slippage
    async main(ahead?: bigint): Promise<RouteTx> {
      const raw = (await pub.call({ account: who, to: router, data: call(0n) })).data;
      const out = raw && raw.length >= 66 ? BigInt(raw.slice(0, 66)) : 0n;
      if (out <= 0n) throw new Error("the pool quoted nothing for this size");
      return { to: router, data: call(impactFloor(t, buy, amountIn, out, ahead, slipBps)), value: 0n };
    },
    async after(): Promise<RouteTx[]> { return buy ? [] : unwrapAll(); },
    async undo(): Promise<RouteTx[]> { return unwrapAll(); },
  };
}

/** One round-trip simulation per token per minute (a wave of 50 wallets asks once): buy and sell back inside one
 *  eth_call. A sell leg that fails stops the bundle before anything is bought. */
const sellable = new Map<string, { at: number; ok: Promise<boolean> }>();
async function sellableOrThrow(t: ElysiumDetail, router: Address, amountIn: bigint): Promise<void> {
  const k = t.address.toLowerCase();
  const hit = sellable.get(k);
  let ok = hit && Date.now() - hit.at < 60_000 ? hit.ok : null;
  if (!ok) {
    ok = sellPreflight(pub as never, {
      router, token: getAddress(t.address), amountIn,
      buyCall: (rcp) => swapCall(t, true, amountIn, 0n, rcp, undefined, 0),
      sellCall: (amt, rcp) => swapCall(t, false, amt, 0n, rcp, undefined, 0),
    }).then((r) => r.ok || r.leg !== "sell");
    sellable.set(k, { at: Date.now(), ok });
  }
  if (!(await ok)) throw new Error(NO_SELL_ROUTE);
}

/** Elysium's adapter options (exported for the fork harness: FORK_LEGACY=1 rebuilds the pre-burst wave adapter). */
export const elysiumAdapterOpts: EvmAdapterOpts = {
  spec: elysiumSpec,
  rpc: RPC,
  // through the relay while it can pay HyperEVM gas, else straight to Elysium's public node (market.ts)
  sendRaw: (raw) => elysiumSendRaw(RPC, raw),
  routerFeeBps: ROUTER_FEE_BPS,
  // V1 takes a fixed 1% on router trades (netted from the bundle fee); V2 is told 0 here, so a bundle pays exactly the
  // flat bundle fee like every chain. Pad tokens never touch the router.
  routerFeeBpsFor: async (token) => ((await padState(token)).pad || (await loadRouterPlan()).v2 ? 0 : ROUTER_FEE_BPS),
  chainId: ELYSIUM_ID,
  weth: PAD_LIVE.whype,
  // BURSTS (owner 2026-11-08: "the bundler needs to be instant, rather than doing transactions in batches"): every
  // wallet's txs signed up front and sent at once, JSON-RPC batches to the relay (one inbox post), no 24-wallet waves.
  // A refused send is resent alone, same bytes (lib/elysium/bundleClaims.ts burstSend).
  sendBatch: (raws) => elysiumSendBatch(RPC, raws),
  // the optimistic row/balance on accept (ElysPad's indexer price, cached with the route's own read)
  priceOf: async (token) => { const t = await detail(getAddress(token)).catch(() => null); return t && t.priceHype > 0 ? { price: t.priceHype, decimals: t.decimals ?? 18, feeBps: poolFeeOf(t.pool) } : null; },
  async route(tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: number) {
    await assertRelayReady(); // refuse up front, before any wallet signs (see market.ts)
    const buy = tokenIn.toLowerCase() === NATIVE_E;
    const token = getAddress(buy ? tokenOut : tokenIn);
    const ps = await padState(token);
    if (ps.pad) return padRoute(token, buy, amountIn, getAddress(who), slipBps, ps.graduated);
    const t = await detail(token);
    if (!(t.priceHype > 0)) throw new Error("no HYPE pool");
    await loadRouterPlan();
    const side = (t.pool.t0.toLowerCase() === token.toLowerCase() ? t.pool.t1 : t.pool.t0).toLowerCase();
    if (t.pool.v === "v4" && side !== NATIVE_Z) return wrappedV4Route(t, getAddress(side), buy, amountIn, getAddress(who), slipBps);
    // The floor from the router's own answer for this wallet, not the indexer's price: a pool whose hook takes its own
    // fee (Boxa's) pays less than the price says, and that floor reverted every buy InsufficientOutput (fork 2026-11-05).
    const router = routerAddress();
    // Before any wallet buys: can it be sold back? (KNTQ pairs, a token whose sells revert - lib/elysium/pairRisk.ts)
    if (buy) await sellableOrThrow(t, router, amountIn);
    const call = (min: bigint) => swapCall(t, buy, amountIn, min, getAddress(who), undefined, 0);
    const value = buy ? amountIn : 0n;
    return {
      spender: router,
      // its own simulated output, scaled to its place in the block (the bundle's swaps ahead of it), less slippage
      async main(ahead?: bigint): Promise<RouteTx> {
        const raw = (await pub.call({ account: getAddress(who), to: router, data: call(0n), value })).data;
        const out = raw && raw.length >= 66 ? BigInt(raw.slice(0, 66)) : 0n;
        if (out <= 0n) throw new Error("the pool quoted nothing for this size");
        return { to: router, data: call(impactFloor(t, buy, amountIn, out, ahead, slipBps)), value };
      },
    };
  },
};
export const elysiumAdapter: BundleAdapter = makeEvmAdapter("elysium-mainnet", elysiumAdapterOpts);
