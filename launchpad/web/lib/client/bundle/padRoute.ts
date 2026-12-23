// THE PAD ROUTE for the EVM bundle on Robinhood Chain and BNB Chain (2026-11-12, listing both on the launchpad).
//
// lib/client/bundle/evmAdapter.ts routed every token through KyberSwap. UniPad's own launches there are not routable:
// a bonding-curve token lives only in the pad (no pool at all until it graduates), and KyberSwap has no route for the
// pad's v3 pools either (measured 2026-11-11 from prod's IP, lib/client/instant.ts INSTANT_TWAP_SOON_REASON). So a
// bundle of a UniPad token on these chains could fund wallets and then not buy. This route trades a UniPad launch where
// the app's own trade box does (lib/client/exec.ts tradeClient): on the pad's curve (pad.buy / pad.sell) until it
// graduates, then through THAT pad's router (router.buy / router.sell) - the pad that launched it, current or legacy
// (lib/padWiring.ts ownerPadOf), so a token from a replaced pad keeps trading where it lives.
//
// Bundle wallets hold the native coin; the pad and its router take the WRAPPED base as an ERC-20, so a buy wraps and
// approves exactly that amount first and a sell unwraps what it got (the same staged shape as Elysium's pad route).
// A curve that graduated onto a v2 PAIR (BNB Chain: Pancake v2, via the pad's CurveGraduator) trades on the chain's v2
// router with the fee-on-transfer entry points, native in / native out (the same router and the same entry points as the
// trade box, lib/client/exec.ts: the plain ones revert "Pancake: K" on a taxed token).
// Anything else returns null and the adapter asks KyberSwap as before: a token no pad launched, and a launch paired with
// another asset (USDG, USDT...: the bundle spends and returns the native coin only).
import { encodeFunctionData, getAddress, parseAbi, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { curveGraduatorFor, getChain, type LaunchpadChain } from "@/lib/chains";
import { ownerPadOf, type PadChain, type PadRead } from "@/lib/padWiring";
import { padAbiFor } from "@/lib/padShape";
import type { RouteTx, StagedRoute } from "@/lib/client/bundle/evmAdapter";

/** The chains whose bundle trades UniPad launches on the pad (the chains NEXT_PUBLIC_LAUNCH_EXTRA lists). */
export const PAD_ROUTE_CHAINS: readonly string[] = ["robinhood", "bsc-mainnet", "ink-mainnet"];

const PAD = parseAbi([
  "function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 tokensIn, uint256 minBaseOut, uint256 deadline) returns (uint256)",
]);
const ROUTER = parseAbi([
  "function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline) returns (uint256)",
]);
const V2 = parseAbi([
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])",
]);
const TOKEN_FEE = parseAbi(["function totalFeeBps() view returns (uint16)"]);
const ANTI_SNIPE = parseAbi(["function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)"]);
const WETH = parseAbi(["function deposit() payable", "function withdraw(uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO = "0x0000000000000000000000000000000000000000";
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
const floor = (out: bigint, slipBps: number) => { const f = (out * BigInt(10_000 - Math.min(Math.max(slipBps, 0), 5_000))) / 10_000n; return f > 0n ? f : 1n; };

/** lib/client/tokenPad.ts padChainOf, without its wagmi import (this module reads through the adapter's own RPC). */
const padChainOf = (cfg: LaunchpadChain): PadChain => ({
  chainId: cfg.chainId,
  contracts: {
    launchpad: cfg.contracts.launchpad, router: cfg.contracts.router, locker: cfg.contracts.locker,
    curveGraduator: curveGraduatorFor(cfg), curveV2Locker: cfg.contracts.curveV2Locker, legacyLaunchpads: cfg.contracts.legacyLaunchpads,
  },
});

type PadState = { venue: "curve" | "router" | "v2"; spender: Address; baseTaxBps: number; launchTaxBps: number } | null;

/** Which venue trades `token` now (cached 10 s: a graduation flips it), or null for "not a base-paired UniPad launch". */
function padStateReader(chainKey: string, pub: () => PublicClient) {
  const cache = new Map<string, { at: number; v: Promise<PadState> }>();
  const read: PadRead = (a) => pub().readContract({ address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });
  const stateOf = (token: Address, fresh = false): Promise<PadState> => {
    const k = token.toLowerCase();
    const hit = cache.get(k);
    if (!fresh && hit && Date.now() - hit.at < 10_000) return hit.v;
    const v = (async (): Promise<PadState> => {
      const cfg = getChain(chainKey);
      if (cfg.key !== chainKey || !cfg.contracts.launchpad?.trim()) return null;
      const found = await ownerPadOf(padChainOf(cfg), token, read, (pad) => padAbiFor(cfg.chainId, async (data) => (await pub().call({ to: pad, data })).data, pad) as Promise<Abi>);
      if (!found) return null;
      const L = found.launch as { mode?: number | bigint; graduated?: boolean; gradV2?: boolean; quote?: string; baseTaxBps?: number | bigint; launchTaxBps?: number | bigint };
      const tax = { baseTaxBps: Number(L.baseTaxBps ?? 0), launchTaxBps: Number(L.launchTaxBps ?? 0) };
      const quote = String(L.quote ?? ZERO).toLowerCase();
      if (quote !== ZERO && quote !== cfg.contracts.weth.toLowerCase()) return null; // paired with another asset
      const onCurve = Number(L.mode) === 1 && !L.graduated;
      if (!onCurve && L.gradV2) {
        const v2Router = cfg.contracts.v2Router?.trim();
        return v2Router ? { venue: "v2", spender: getAddress(v2Router), ...tax } : null; // no v2 router configured: KyberSwap
      }
      return onCurve ? { venue: "curve", spender: found.wiring.pad, ...tax } : { venue: "router", spender: found.wiring.router, ...tax };
    })();
    cache.set(k, { at: Date.now(), v });
    v.catch(() => cache.delete(k));
    return v;
  };
  return stateOf;
}

/** The creator tax the curve's buy check nets out (Launchpad._buyTo compares minOut with the output AFTER it; the buy
 *  call returns the gross). Live from the token, as the trade box reads it (exec.ts creatorTaxBps); the launch record's
 *  base rate only when the token has no premium on record. An elevated rate that cannot be read is refused: a floor off
 *  the base rate would revert every wallet's buy on its own gas. */
async function curveBuyTaxBps(pub: () => PublicClient, token: Address, st: NonNullable<PadState>): Promise<bigint> {
  try {
    const s = await pub().readContract({ address: token, abi: ANTI_SNIPE, functionName: "antiSnipe" });
    return BigInt(s[0]);
  } catch {
    if (st.launchTaxBps > st.baseTaxBps) throw new Error("could not read this launch's live creator tax; nothing was bought - try again in a moment");
    return BigInt(st.baseTaxBps);
  }
}

/** The adapter's `route` for a pad chain: a staged pad route for a UniPad launch, null (KyberSwap) for anything else. */
export function padRouteFor(chainKey: string, pub: () => PublicClient) {
  const stateOf = padStateReader(chainKey, pub);
  return async (tokenIn: Address, tokenOut: Address, amountIn: bigint, who: Address, slipBps: number): Promise<RouteTx | StagedRoute | null> => {
    const buy = tokenIn.toLowerCase() === NATIVE;
    const token = getAddress(buy ? tokenOut : tokenIn);
    const st = await stateOf(token);
    if (!st) return null;
    const weth = getAddress(getChain(chainKey).contracts.weth);
    const spender = getAddress(st.spender);
    if (st.venue === "v2") {
      // native in / native out through the v2 router: no wrap, no unwrap. Its swaps return nothing, so the floor comes from
      // getAmountsOut less the token's own levy on this leg (totalFeeBps: tax + platform fee) and the slippage.
      const path = buy ? [weth, token] : [token, weth];
      const call = (min: bigint): Hex => buy
        ? encodeFunctionData({ abi: V2, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [min, path, who, deadline()] })
        : encodeFunctionData({ abi: V2, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [amountIn, min, path, who, deadline()] });
      return {
        spender,
        async main(): Promise<RouteTx> {
          const [amounts, levy] = await Promise.all([
            pub().readContract({ address: spender, abi: V2, functionName: "getAmountsOut", args: [amountIn, path] }),
            pub().readContract({ address: token, abi: TOKEN_FEE, functionName: "totalFeeBps" }).then(Number, () => 0),
          ]);
          const out = amounts[amounts.length - 1] ?? 0n;
          if (out <= 0n) throw new Error("the pair quoted nothing for this size");
          const net = (out * BigInt(10_000 - Math.min(Math.max(levy, 0), 9_999))) / 10_000n;
          const min = floor(net, slipBps);
          await pub().call({ account: who, to: spender, data: call(min), value: buy ? amountIn : 0n }); // a revert here is never signed
          return { to: spender, data: call(min), value: buy ? amountIn : 0n };
        },
      };
    }
    const venue = st.venue;
    // what this wallet already holds of the wrapped base: only what THIS trade wraps / receives is unwrapped (a sell's
    // bundle fee is charged on the native it gained, so unwrapping older WETH would charge the fee on it too)
    // (INK Launcher: the adapter has made it ETH before it asks for a route, so all there is belongs to this trade)
    const ink = chainKey === "ink-mainnet", gas = ink ? { gas: 80_000n } : {};
    const wethBefore = ink ? 0n : await pub().readContract({ address: weth, abi: WETH, functionName: "balanceOf", args: [who] });
    const callData = (min: bigint): Hex => venue === "curve"
      ? encodeFunctionData({ abi: PAD, functionName: buy ? "buy" : "sell", args: [token, amountIn, min, deadline()] })
      : encodeFunctionData({ abi: ROUTER, functionName: buy ? "buy" : "sell", args: [token, amountIn, min, who, deadline()] });
    const unwrapNew = async (got = 0n): Promise<RouteTx[]> => {
      const has = await pub().readContract({ address: weth, abi: WETH, functionName: "balanceOf", args: [who] });
      const w = (has > got ? has : got) - wethBefore; // (`got`: a node that is a block behind does not show it yet)
      return w > 0n ? [{ to: weth, data: encodeFunctionData({ abi: WETH, functionName: "withdraw", args: [w] }), value: 0n }] : [];
    };
    return {
      spender,
      pre: buy ? [
        // no fixed gas limits: each is estimated (+30%) when signed. Robinhood Chain is an Arbitrum Orbit chain, whose gas
        // limit also carries the L1 data cost, so a fixed 80k that clears today can fall short when L1 fees rise
        // (Ink's does not carry it: there the two are not asked for, a second per wallet)
        { to: weth, data: encodeFunctionData({ abi: WETH, functionName: "deposit" }), value: amountIn, ...gas },
        { to: weth, data: encodeFunctionData({ abi: WETH, functionName: "approve", args: [spender, amountIn] }), value: 0n, ...gas }, // exact
      ] : [],
      // built after `pre` landed: this wallet's own simulated output from the pad / router, less slippage
      async main(): Promise<RouteTx> {
        let raw: Hex | undefined;
        try {
          raw = (await pub().call({ account: who, to: spender, data: callData(0n) })).data;
        } catch (e) {
          // the venue may have changed under this wave (another wallet's buy graduated the curve): read it again, so the
          // retry / the next run picks the pool; this wallet's wrapped amount is given back by `undo`
          const now = await stateOf(token, true).catch(() => st);
          if (now && now.venue !== venue) throw new Error(`the curve graduated during this bundle; nothing was bought by this wallet - buy again (it now trades on the ${now.venue === "v2" ? "pair" : "pool"})`);
          throw e;
        }
        let out = raw && raw.length >= 66 ? BigInt(raw.slice(0, 66)) : 0n;
        if (venue === "curve" && buy) out -= (out * (await curveBuyTaxBps(pub, token, st))) / 10_000n; // what the pad's check compares
        if (out <= 0n) throw new Error(venue === "curve" ? "the curve quoted nothing for this size" : "the pool quoted nothing for this size");
        return { to: spender, data: callData(floor(out, slipBps)), value: 0n };
      },
      // a sell pays the wrapped base: unwrap what it received to the native coin
      async after(got?: bigint): Promise<RouteTx[]> { return buy ? [] : unwrapNew(got); },
      // a buy that failed after wrapping gives the wrapped base back as the native coin (a sweep moves native + token)
      async undo(): Promise<RouteTx[]> { return unwrapNew(); },
    };
  };
}
