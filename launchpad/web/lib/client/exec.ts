import { encodeFunctionData, parseUnits, formatUnits, getAddress, parseEventLogs, maxUint256, toFunctionSelector, erc20Abi as fullErc20Abi, type Address, type TransactionReceipt } from "viem";
import { writeContract as write, readContract, simulateContract, waitForTransactionReceipt, switchChain, getAccount, getBytecode, getClient, getWalletClient, call, estimateGas, getBalance } from "wagmi/actions";
import { small } from "@/lib/inkpad/small";
import { wagmiConfig } from "@/lib/wagmi";
import { ELYSIUM_CHAIN, ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { CHAINS, getChain, requireChain, quotesFor, v4LauncherFor, v2LauncherFor, v2DividendRouterFor, hasCustomDividends, hasV2DividendRouter, v2DexName, hasV3, ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, type LaunchpadChain } from "@/lib/chains";
import { bundlerForToken } from "@/lib/client/padTools";
import { v2SellPairInput, v2BuyReceived, applySlippageBps } from "@/lib/client/v2Math";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { launchBundlerAbi } from "@/lib/generated/launchBundler.abi";
import { routerAbi } from "@/lib/generated/router.abi";
import { poolAbi } from "@/lib/generated/pool.abi";
import { wethAbi } from "@/lib/generated/weth.abi";
import { v2LauncherAbi } from "@/lib/generated/v2Launcher.abi";
import { v2DividendRouterAbi } from "@/lib/generated/v2DividendRouter.abi";
import { v4LauncherAbi } from "@/lib/generated/v4Launcher.abi";
import { externalV2For } from "@/lib/externalVenues";
import { guardedLaunchAction, V2_EXPECTED_CAPS, type LaunchGuardReader, type LaunchGuardTarget } from "@/lib/client/launchGuard";
import { assertWriteReceipt, exactTradeAmount, walletWriteGuard, type WalletWriteGuard } from "@/lib/client/walletWriteGuard";
import { isRevert } from "@/lib/client/rpcErrors";
import { tokenPad } from "@/lib/client/tokenPad";
import { bigBlocksRefusal, needsBigBlocks, readUsingBigBlocks, type JsonRpcRequester } from "@/lib/client/bigBlocks";
import { curveCustomMin, formatWei, virtualBaseProblem } from "@/lib/curveCustom";
import { ZKSYNC } from "@/lib/zksync/profile";
import { curveFeeBps, padV32 } from "@/lib/client/padFee";
import { venueHookOf, v4ExactInQuote, v4FeeBps } from "@/lib/client/v4Venue";
import { inkOneStep, inkTellRoute } from "@/lib/inkpad/oneStepClient";
import { telling, whileSwitching } from "@/lib/inkpad/tradeStep";
import { heldFloor } from "@/lib/inkpad/liveQuote";
import { INK_CHAIN_ID } from "@/lib/inkpad/nodes";
import { inkReceipt } from "@/lib/inkpad/swap/wait";
import { isNotSeenYet, moved } from "@/lib/inkpad/swap/receipt";
import { inkSend, type InkSending } from "@/lib/inkpad/sent";
import { inkAhead, inkNow } from "@/lib/inkpad/launchAhead";
import { fmtWei } from "@/lib/format";
import { RouterSellBlocked, directSellEligible } from "@/lib/client/directSell";
import { SKIP_APP_FEE_ONCHAIN } from "@/lib/onchainFeeFlag";
// PadFeeRouter: the app fee taken atomically in the trade, where one is configured (lib/feeRouter.ts).
import { PAD_FEE_ROUTER_ABI, feeRouterApproval, feeRouterArgs, feeRouterFn, feeRouterUsable, feeRouterVenue, netMinOut, routerAppFee, routerNetIn, type FeeRouteTargets, type FeeRouterVenue } from "@/lib/feeRouter";
import { arcBuyExactOut, arcExactOutRouter } from "@/lib/client/arcBuyExactOut";
import { feeRouterCandidate, readFeeRouter, type LiveFeeRouter } from "@/lib/client/feeRouter";
// The app's own 0.3% swap fee (one shared constant for every trading path) - see lib/appFee.ts.
import { APP_SWAP_FEE_BPS, appFeeOf, appFeeRecipientEvmOverride, evmFeeRecipient, netOfAppFee, splitAppFee, withAppFeeOnTop } from "@/lib/appFee";

// Client-side (connected wallet) equivalents of lib/server/actions.ts. Used when a
// user has connected MetaMask/etc; otherwise the app falls back to the server dev wallet.

const erc20Abi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;
const mintAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
] as const;
// The live anti-snipe state on the token itself. Only the creator tax (element 0) matters
// here: it is the slice of a fill the trader never sees, so it belongs in "you receive".
// THE CREATOR TAX ALONE IS NOT THE LEVY ON A DEX LEG - see `tokenLevyBps` / `legLevyBps`.
const antiSnipeAbi = [
  {
    type: "function", name: "antiSnipe", stateMutability: "view", inputs: [],
    outputs: [{ type: "uint16" }, { type: "uint16" }, { type: "uint16" }, { type: "uint256" }, { type: "uint256" }],
  },
] as const;
// `currentTaxBps() + platformFeeBps` in one call: everything `LaunchToken._levy` takes off a
// taxed leg. The token exposes it precisely so a UI does not have to add the two itself and
// forget one, which is the bug this ABI was added to fix.
const totalFeeAbi = [
  { type: "function", name: "totalFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

const ZERO = "0x0000000000000000000000000000000000000000" as const;
// The probe address for the permission-gate checks below. Deliberately the burn address:
// it is a real, well-known address that no allowlist grants and no blacklist singles out,
// so an answer reflects the token's rules rather than one account's status. Never the zero
// address - plenty of tokens special-case that one.
const DEAD_ADDR = "0x000000000000000000000000000000000000dEaD" as const;
// symbol() is split out because it is the one ERC-20 view that is optional in practice
// (a few pre-2018 tokens return bytes32), and a decode failure there must not take down a
// check that only really needs decimals().
const erc20MetaAbi = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 20 * 60);

// A creator logo rides inside the on-chain launch metadata, where every byte costs gas -
// an oversized one pushes the launch past the RPC's gas-estimate cap and the wallet
// rejects the whole thing. THIS is the single source of truth for how big a logo may be:
// lib/server/read.ts pins sanitizeLogo's LOGO_MAX to the same number, and the create
// form clamps its prefill to it. They must move together, or a logo that survives the
// launch is dropped at render time (or vice versa).

// ---- curve constants, mirrored from Launchpad.sol ----
// getLaunch does not expose tokensSold, but virtualToken only ever moves by the traded
// amount, so `CURVE_VIRTUAL_TOKEN - virtualToken` IS tokensSold - which is what the
// contract clamps the last (graduating) buy against.
const CURVE_SUPPLY = 800_000_000n * 10n ** 18n;
const CURVE_VIRTUAL_TOKEN = 1_000_000_000n * 10n ** 18n;
const Q96 = 2n ** 96n;
const Q192 = 2n ** 192n;

// The slippage defaults and the logo cap live in ./tradeConsts (tiny, synchronous) so the trade boxes can render
// without this module; re-exported so every importer of exec is unchanged.
export { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, HIGH_IMPACT_BPS, clampSlippageBps, LOGO_MAX_CHARS, stripOversizeLogo } from "./tradeConsts";
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, clampSlippageBps, LOGO_MAX_CHARS, stripOversizeLogo } from "./tradeConsts";

/** bigint only: a float here would round the guard the wrong way on dust amounts. */
const applySlippage = (out: bigint, bps: number) => {
  const floor = applySlippageBps(out, clampSlippageBps(bps));
  return floor > 0n ? floor : 1n;
};

export function requireAccount(): Address {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  return a.address;
}
export async function ensureChain(chainId: number) {
  // Elysium: added to the wallet first when it has never seen it (any wallet's "unknown chain" shape)
  if (chainId === ELYSIUM_CHAIN) return ensureElysiumNetwork();
  const a = getAccount(wagmiConfig);
  if (a.chainId !== chainId) await whileSwitching(() => switchChain(wagmiConfig, { chainId }));
}
const writeContract = telling(write); // (INK Launcher: the pressed button says when the wallet is asked and when it has answered)
import { settledAllowance } from "./settledAllowance";
async function wait(chainId: number, hash: `0x${string}`) {
  // INK Launcher: from the first node that has it, while the block is still being built. A line that breaks is no answer:
  // viem's wait ended there, and a trade that had landed was called failed.
  if (chainId === INK_CHAIN_ID) return inkReceipt(hash);
  return waitForTransactionReceipt(wagmiConfig, { hash, chainId });
}
/** A launch's own transaction, asked for and waited for. INK Launcher: for as long as it takes, and an answer of the wallet that
 *  is an error is looked into, so that a second press never launches or pays a second time (lib/inkpad/sent.ts). */
async function sendAndWait(chainId: number, owner: Address, to: Address, ask: () => Promise<`0x${string}`>, tell?: InkSending) {
  if (chainId === INK_CHAIN_ID) return inkSend(owner, to, ask, tell);
  const hash = await ask();
  return { hash, receipt: await wait(chainId, hash) };
}
/** INK Launcher: it landed under another name than the wallet gave it (sped up there, or a Safe's own name for it), or it was given up:
 *  what the chain shows says which. */
const elsewhere = (e: unknown): Error => { if (!isNotSeenYet(e)) throw e; return e; };
/** `known`: what is allowed now, where the caller has read it. */
async function ensureApproval(chainId: number, owner: Address, token: Address, spender: Address, amount: bigint, beforeWrite?: () => Promise<void>, tell?: InkSending, known?: bigint) {
  const allowed = () => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] }) as Promise<bigint>;
  const cur = known ?? (await allowed());
  if (cur < amount) {
    await beforeWrite?.();
    const approve = (n: bigint) => writeContract(wagmiConfig, { chainId, account: owner, address: token, abi: erc20Abi, functionName: "approve", args: [spender, n] });
    if (chainId === INK_CHAIN_ID) {
      // INK Launcher: exactly what is spent. An unlimited one stayed for good, on every dollar the wallet would ever hold.
      for (const n of cur > 0n ? [0n, amount] : [amount]) await sendAndWait(chainId, owner, token, () => approve(n), { ...tell, sign: async () => (await allowed()) === n }).catch(elsewhere);
      if ((await settledAllowance(allowed, amount)) < amount) throw new Error("Your wallet allowed less than the opening buy. Allow at least that amount, then launch again.");
      return;
    }
    await wait(chainId, await approve(maxUint256));
  }
}

/** Build a fresh guard for this one launch flow. Public chain identity comes from a raw
 * eth_chainId request, never the client's configured chain object or cached form state. */
function launchWriteGuard(
  cfg: LaunchpadChain, account: Address, venue: LaunchGuardTarget["venue"],
  quote?: { address: string; decimals: number }, requireDividendRouter = false,
  policy?: { lockMode: boolean; elevatedLaunchPremium: boolean },
) {
  const node = getClient(wagmiConfig, { chainId: cfg.chainId });
  if (!node) throw new Error(`No public RPC is configured for ${cfg.label}.`);
  const client = small(node);
  const v2 = venue === "v2";
  const target: LaunchGuardTarget = {
    label: cfg.label, chainId: cfg.chainId, account, venue,
    launcher: v2 ? v2LauncherFor(cfg) : cfg.contracts.launchpad,
    factory: (v2 ? cfg.contracts.v2Factory : cfg.contracts.factory) || "",
    router: (v2 ? cfg.contracts.v2Router : cfg.contracts.router) || "",
    base: cfg.contracts.weth, baseDecimals: cfg.baseDecimals ?? 18,
    locker: cfg.contracts.locker, feeTier: cfg.feeTier, quote,
    graduator: cfg.contracts.curveGraduator,
    graduationFactory: cfg.contracts.v2Factory,
    bundler: cfg.contracts.bundler,
    dividendRouter: requireDividendRouter ? v2DividendRouterFor(cfg) : undefined,
    v2Protocol: v2 ? externalV2For(cfg.chainId)?.protocol : undefined,
    lockMode: policy?.lockMode,
    elevatedLaunchPremium: policy?.elevatedLaunchPremium,
    bigBlocks: needsBigBlocks(cfg.chainId),
  };
  const assertAccount = () => {
    const current = getAccount(wagmiConfig);
    if (current.chainId !== cfg.chainId || current.address?.toLowerCase() !== account.toLowerCase()) {
      throw new Error("The wallet account or network changed. Restore the selected account and network, then retry the launch.");
    }
  };
  const reader: LaunchGuardReader = {
    rpcChainId: async () => Number(await client.request({ method: "eth_chainId" })),
    wallet: async () => {
      assertAccount();
      const wallet = await getWalletClient(wagmiConfig, { chainId: cfg.chainId, account });
      const [chainId, accounts] = await Promise.all([
        wallet.request({ method: "eth_chainId" }), wallet.request({ method: "eth_accounts" }),
      ]);
      assertAccount();
      return { chainId: Number(chainId), account: accounts[0] || "" };
    },
    block: () => client.getBlock({ blockTag: "latest" }),
    code: (address, blockNumber) => client.getCode({ address, blockNumber }),
    read: (input) => client.readContract(input),
    usingBigBlocks: (address) => readUsingBigBlocks(client as unknown as JsonRpcRequester, address),
  };
  // INK Launcher: what the checks ask is asked ahead, all at once, and is good for a minute (lib/inkpad/launchAhead.ts)
  const ready = () => (cfg.chainId === INK_CHAIN_ID ? inkAhead(reader, target) : reader);
  ready();
  return <T,>(action: () => Promise<T>): Promise<T> => guardedLaunchAction(ready(), target, () => {
    // No await between this last local snapshot and the account-bound write callback.
    assertAccount();
    return action();
  });
}

/** HyperEVM (lib/client/bigBlocks.ts): for the launch flows whose first wallet write is a wrap
 *  or an approval. A wallet with big blocks off is stopped before it spends anything; the launch
 *  guard asks again right before the launch itself. A no-op on every other chain. */
async function assertBigBlocksBeforeWrites(cfg: LaunchpadChain, account: Address) {
  if (!needsBigBlocks(cfg.chainId)) return;
  const client = getClient(wagmiConfig, { chainId: cfg.chainId });
  const refusal = await bigBlocksRefusal(client && ((address) => readUsingBigBlocks(client as unknown as JsonRpcRequester, address)), account, cfg.label);
  if (refusal) throw new Error(`Launch blocked on ${cfg.label}: ${refusal}`);
}

/** Ensure the connected wallet holds `amount` of the pairing asset. `known`: what it holds now, where the caller has read it;
 *  `eth`: its ETH, likewise (a wrap it cannot pay is not put to the wallet: some say only that something failed). */
async function ensureQuote(chainId: number, owner: Address, quote: Address, weth: Address, amount: bigint, tell?: InkSending, known?: bigint, eth?: bigint | null) {
  const holds = () => readContract(wagmiConfig, { chainId, address: quote, abi: erc20Abi, functionName: "balanceOf", args: [owner] }) as Promise<bigint>;
  const bal = known ?? (await holds());
  if (bal >= amount) return;
  const net = CHAINS.find((c) => c.chainId === chainId);
  // A base that is NOT a wrapper (Arc's USDC is a view of the native balance, with no deposit())
  // cannot be topped up by wrapping, and a real network has no faucet: say what is missing.
  if (net && (net.mainnet || net.baseIsWrappedNative === false) && !(quote.toLowerCase() === weth.toLowerCase() && net.baseIsWrappedNative !== false)) {
    const sym = quotesFor(net).find((q) => q.address.toLowerCase() === quote.toLowerCase())?.symbol ?? "the pairing asset";
    throw new Error(`Not enough ${sym} in your wallet for this amount.`);
  }
  if (quote.toLowerCase() === weth.toLowerCase()) {
    if (typeof eth === "bigint" && eth <= amount - bal) throw new Error(`Not enough ETH in your wallet: this takes ${fmtWei(amount, 18)} ETH and the network fee, it holds ${fmtWei(eth + bal, 18)} ETH.`);
    // wrap native → WETH for the shortfall
    const wrap = () => writeContract(wagmiConfig, { chainId, address: weth, abi: wethAbi, functionName: "deposit", value: amount - bal });
    const other = await sendAndWait(chainId, owner, weth, wrap, { ...tell, sign: async () => (await holds()) >= amount }).then(() => null, elsewhere);
    // (a node that is a block behind would call the launch unpaid)
    if (chainId === INK_CHAIN_ID && (await settledAllowance(holds, amount).catch(() => 0n)) < amount && other) throw other;
  } else {
    // testnet mock stables expose a public mint faucet; real quotes must be pre-held
    try {
      const hash = await writeContract(wagmiConfig, { chainId, address: quote, abi: mintAbi, functionName: "mint", args: [owner, amount - bal] });
      await wait(chainId, hash);
    } catch {
      throw new Error("Insufficient quote balance - fund your wallet with the pairing asset.");
    }
  }
}

/**
 * Bulletproof gas guard: the logo rides in the on-chain metadata, and an oversized one
 * pushes the launch past the RPC's gas cap (Infura Sepolia ≈ 16.77M) → the wallet rejects
 * it. If the metadata is bloated (only happens with a big logo, e.g. from a stale cached
 * build), strip the logo so the launch ALWAYS goes through - better a missing icon than a
 * failed launch. The upload UI already keeps logos tiny; this is the last line of defense.
 * Only a genuinely-oversized LOGO threatens the gas cap - keyed off the logo's own size,
 * not the whole metadata (a full utility launch legitimately runs ~5.5KB with pitch +
 * socials + a normal ~2.4KB logo, and must NOT lose its logo).
 * The threshold is LOGO_MAX_CHARS, the same cap the renderer enforces - a stricter one
 * here would silently drop logos that would have displayed perfectly well.
 * Shared by every launch venue: v3, and v4 below. metadataURI is immutable once launched,
 * so a caller that gets `logoStripped` MUST tell the user the icon is gone for good.
 */

export async function launchClient(chainKey: string, p: PadLaunchParams): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  return launchOnPad(chainKey, p, null);
}

export type PadLaunchParams = {
  name: string; symbol: string; metadataURI: string; mode: 0 | 1; category: 0 | 1;
  taxBps: number; lpMode: 0 | 1; launchTaxBps: number; launchTaxDuration: number; quote: string; lockDuration: number;
  holdersBps: number; marketingBps: number; marketing: string;
};

/** `launchClient` for a CURVE at a creator-chosen starting virtual base (`Launchpad.launchCurve`).
 *  Same body, same guard, same receipt handling; the only differences are the custom-curve
 *  preflight (`assertCustomCurve`) and the function the write names. `virtualBase` is wei of the
 *  chain's base. */
export async function launchCurveClient(
  chainKey: string,
  p: Omit<PadLaunchParams, "mode" | "quote"> & { virtualBase: bigint },
): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  const { virtualBase, ...rest } = p;
  return launchOnPad(chainKey, { ...rest, mode: 1, quote: "" }, virtualBase);
}

/**
 * THE CUSTOM-CURVE PREFLIGHT, shared by both custom entry points and run before the wallet is
 * asked for anything (wrap, approval or launch). The chain config says the pad HAS custom
 * curves; the pad itself says what its floor IS. Both have to agree before a write:
 *
 *   • no `curveCustom` on this chain -> refuse (a pad without `launchCurve` would revert, or
 *     worse, a selector clash could land somewhere else).
 *   • the value fails the contract's own `BadVBase` rule against the configured floor -> refuse
 *     with the rule, not a revert.
 *   • `MIN_CURVE_VIRTUAL_BASE()` read from the pad itself. A revert means the configured
 *     address is not an upgraded pad; an unanswered read means it is unknown. Both refuse:
 *     nothing about a launch is improved by guessing here. The on-chain floor is the one the
 *     transaction will meet, so it is checked again against that.
 */
async function assertCustomCurve(cfg: LaunchpadChain, virtualBase: bigint): Promise<void> {
  const min = curveCustomMin(cfg);
  if (min === null) throw new Error(`The launchpad on ${cfg.label} does not support a custom starting liquidity yet. Nothing was sent.`);
  const problem = virtualBaseProblem(virtualBase, min, cfg.baseSymbol, cfg.baseDecimals ?? 18);
  if (problem) throw new Error(`${problem} Nothing was sent.`);
  let onChain: bigint;
  try {
    onChain = (await readContract(wagmiConfig, {
      chainId: cfg.chainId, address: getAddress(cfg.contracts.launchpad), abi: launchpadAbi, functionName: "MIN_CURVE_VIRTUAL_BASE",
    })) as bigint;
  } catch (e) {
    throw new Error(isRevert(e)
      ? `The launchpad on ${cfg.label} does not have custom curves (MIN_CURVE_VIRTUAL_BASE is missing). Nothing was sent.`
      : `Could not read the launchpad's custom-curve floor on ${cfg.label}. Nothing was sent; retry in a moment.`);
  }
  if (typeof onChain !== "bigint" || onChain <= 0n) {
    throw new Error(`The launchpad on ${cfg.label} reported no custom-curve floor. Nothing was sent.`);
  }
  const live = virtualBaseProblem(virtualBase, onChain, cfg.baseSymbol, cfg.baseDecimals ?? 18);
  if (live) throw new Error(`${live} (the launchpad's floor is ${formatWei(onChain, cfg.baseDecimals ?? 18)} ${cfg.baseSymbol}). Nothing was sent.`);
}

/** The one v3-pad launch body behind `launchClient` and `launchCurveClient`. `virtualBase` null
 *  = the pad's default `launch`; a value = `launchCurve(p, virtualBase)` (curve only). */
async function launchOnPad(chainKey: string, p: PadLaunchParams, virtualBase: bigint | null): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  const cfg = getChain(chainKey);
  // Backstop for a served-but-undeployed chain (a staged mainnet target): fail before the
  // wallet is touched with the reason, not viem's opaque invalid-address on writeContract("").
  if (!hasV3(cfg)) throw new Error(`The v3 launchpad is not deployed on ${cfg.label}.`);
  if (virtualBase !== null && p.mode !== 1) throw new Error("A custom starting liquidity is a bonding-curve setting. Nothing was sent.");
  await ensureChain(cfg.chainId);
  const owner = requireAccount();
  if (virtualBase !== null) await assertCustomCurve(cfg, virtualBase);
  // Validate the optional marketing address before it goes on-chain - a malformed
  // string would otherwise revert opaquely inside writeContract.
  let marketing: Address = ZERO;
  if (p.marketing && p.marketing.trim()) {
    try {
      marketing = getAddress(p.marketing.trim());
    } catch {
      throw new Error("Marketing address is not a valid 0x… address.");
    }
  }
  if (p.holdersBps < 0 || p.marketingBps < 0 || p.holdersBps + p.marketingBps > 10000) {
    throw new Error("Fee split is out of range (holders + marketing must be ≤ 100%).");
  }
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const args = [{
    name: p.name, symbol: p.symbol, metadataURI, mode: p.mode, category: p.category,
    taxBps: p.taxBps, lpMode: p.lpMode, launchTaxBps: p.launchTaxBps, launchTaxDuration: p.launchTaxDuration,
    quote: (p.quote || ZERO) as Address, lockDuration: p.lockDuration,
    holdersBps: p.holdersBps, marketingBps: p.marketingBps, marketing,
  }] as const;
  const quote = getAddress(p.quote && p.quote !== ZERO ? p.quote : cfg.contracts.weth);
  const quoteConfig = quotesFor(cfg).find((q) => q.address.toLowerCase() === quote.toLowerCase());
  if (!quoteConfig) throw new Error("The selected pairing asset is not configured on this network. Refresh the form and choose an available asset.");
  // Mode { V3LP = 0, CURVE = 1 }. This read `p.mode === 0 ? "curve" : "v3"`, which is backwards,
  // and `venue` is not a label - it picks which preflight runs (launchGuard 166, 183), so a v3
  // launch was being checked as a curve and a curve as a v3.
  const guarded = launchWriteGuard(cfg, owner, p.mode === 1 ? "curve" : "v3", quoteConfig, false, {
    lockMode: p.lpMode === 0, elevatedLaunchPremium: p.launchTaxBps > p.taxBps,
  });
  const { hash, receipt } = await guarded(() => sendAndWait(cfg.chainId, owner, cfg.contracts.launchpad as Address, () => virtualBase !== null
    ? writeContract(wagmiConfig, { chainId: cfg.chainId, account: owner, address: cfg.contracts.launchpad as Address, abi: launchpadAbi, functionName: "launchCurve", args: [args[0], virtualBase] as any })
    : writeContract(wagmiConfig, { chainId: cfg.chainId, account: owner, address: cfg.contracts.launchpad as Address, abi: launchpadAbi, functionName: "launch", args: args as any })));
  return { token: launchedIn(receipt, owner).token, txHash: hash, logoStripped };
}

/** What a launch made, by its own receipt: the token, and what the wallet got of it. (It used to be read from the chain
 *  afterwards: a node that had not got the block yet turned a launch that had landed into an error, and into a second one.) */
export function launchedIn(receipt: Pick<TransactionReceipt, "logs">, owner: Address): { token: Address; symbol: string; tokensOut: bigint } {
  const all = parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: receipt.logs }) as unknown as { args: { token: Address; creator?: Address; symbol?: string } }[];
  const mine = all.find((l) => l.args.creator?.toLowerCase() === owner.toLowerCase()) ?? all[0];
  if (!mine) throw new Error("The transaction landed, but no token was launched in it. Look at it in your wallet before you try again.");
  const token = getAddress(mine.args.token);
  return { token, symbol: mine.args.symbol ?? "", tokensOut: moved(receipt, token, owner).got };
}

/** Launch a V3LP token AND make the creator's opening buy in ONE transaction.
 *
 *  The two-transaction shape is not merely slower: on Arc a bot front-ran the opening buy and
 *  back-ran the exit three blocks after the pool was created, taking 86% of a 5 USDC canary.
 *  Here the token does not exist until the transaction that also buys it, so there is no
 *  earlier block to act in. The floor is REQUIRED - the pad reverts NoFloor() on zero.
 */
export async function launchAndBuyV3Client(chainKey: string, p: {
  name: string; symbol: string; metadataURI: string; category: 0 | 1;
  taxBps: number; lpMode: 0 | 1; launchTaxBps: number; launchTaxDuration: number;
  quote: string; lockDuration: number; holdersBps: number; marketingBps: number; marketing: string;
  /** Creator's opening buy, in the PAIRING ASSET's own decimals - the pad pulls it in
   *  `L.quote`, not in the base. 0 launches without buying. */
  baseIn: bigint;
  /** Opening fully-diluted cap in RAW units of the pairing asset. Converted to the pad's
   *  opening-cap units here, against the unit the pad itself reports, at signing time. */
  openMcapRaw?: bigint;
  /** Seconds during which only allowlisted wallets may BUY. 0 = open to everyone. */
  allowlistWindow?: number;
  slippageBps?: number;
  /** INK Launcher: something that has to be ready before the wallet is asked, waited for beside the chain's own answers. */
  before?: Promise<void>;
  /** INK Launcher: the wallet is asked for the launch itself now (after the wrap and the approval), unless this throws. */
  onAsk?: () => void | Promise<void>;
  /** INK Launcher: the launch itself is on its way. */
  onSent?: InkSending["onSent"];
  /** INK Launcher: one of its transactions is on its way and Ink has not answered for a while; null: now it has. */
  onLate?: InkSending["onLate"];
  /** INK Launcher: whether the launch shows on the chain, for a wallet whose name for it no node knows. */
  sign?: InkSending["sign"];
}): Promise<{ token: Address; txHash: `0x${string}`; tokensOut: bigint; logoStripped: boolean }> {
  const cfg = getChain(chainKey);
  const owner = requireAccount();
  await ensureChain(cfg.chainId);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const marketing = (p.marketing || ZERO) as Address;
  const params = {
    name: p.name, symbol: p.symbol, metadataURI, mode: 0, category: p.category,
    taxBps: p.taxBps, lpMode: p.lpMode, launchTaxBps: p.launchTaxBps, launchTaxDuration: p.launchTaxDuration,
    quote: (p.quote || ZERO) as Address, lockDuration: p.lockDuration,
    holdersBps: p.holdersBps, marketingBps: p.marketingBps, marketing,
  };
  const pad = cfg.contracts.launchpad as Address;
  let deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const quote = getAddress(p.quote && p.quote !== ZERO ? p.quote : cfg.contracts.weth);
  const quoteConfig = quotesFor(cfg).find((q) => q.address.toLowerCase() === quote.toLowerCase());
  if (!quoteConfig) throw new Error("The selected pairing asset is not configured on this network. Refresh the form and choose an available asset.");
  // The quote goes to the guard, so `quoteAllowed` is checked against the chain before the
  // wallet opens. It was `undefined` here, which skipped the check on exactly the path Arc
  // uses - and 13 of Arc's 14 listed pairing assets were not allowed on its pad.
  const guarded = launchWriteGuard(cfg, owner, "v3", quoteConfig, false, {
    lockMode: p.lpMode === 0, elevatedLaunchPremium: p.launchTaxBps > p.taxBps,
  });
  // INK Launcher: checked before the wallet is asked for anything (a wrap and an approval were paid for launches that were then
  // refused), and all the chain has to say about it asked at once.
  const ink = cfg.chainId === INK_CHAIN_ID;
  const mine = async (functionName: "balanceOf" | "allowance", args: Address[]) => (p.baseIn > 0n ? readContract(wagmiConfig, { chainId: cfg.chainId, address: quote, abi: erc20Abi, functionName, args } as any) as Promise<bigint> : 0n);
  const first = ink ? Promise.all([mine("balanceOf", [owner]), mine("allowance", [owner, pad]), guarded(async () => {}), p.before, p.baseIn > 0n ? getBalance(wagmiConfig, { chainId: cfg.chainId, address: owner }).then((b) => b.value, () => null) : null]) : null;
  first?.catch(() => { /* told below */ });

  // THE OPENING CAP, IN THE PAD'S OWN UNITS. The pad prices at `count * mcapUnitOf(quote)`;
  // asking it here, at signing time, means the pool opens at exactly the amount the creator
  // typed whatever unit the table or the form assumed. A pad from before per-asset units has no
  // such getter - it reverts - and prices in whole tokens, which is then the truth. A node that
  // does not answer is NOT that: stop rather than guess a unit.
  let openMcapUnits = 0n;
  if (p.openMcapRaw !== undefined && p.openMcapRaw > 0n) {
    let unit: bigint;
    try {
      unit = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: pad, abi: launchpadAbi, functionName: "mcapUnitOf", args: [quote] })) as bigint;
    } catch (e) {
      if (!isRevert(e)) throw new Error(`Could not read the opening-cap unit from ${cfg.label}'s launcher. Nothing was sent; try again.`);
      unit = 10n ** BigInt(quoteConfig.decimals);
    }
    if (unit <= 0n) throw new Error("The launcher reported a zero opening-cap unit.");
    openMcapUnits = p.openMcapRaw / unit;
    if (openMcapUnits < 100n || openMcapUnits > 10_000_000n) {
      throw new Error("That opening market cap is outside what the launcher accepts. Adjust it and retry.");
    }
  }

  const has = await first;
  if (p.baseIn > 0n) {
    await assertBigBlocksBeforeWrites(cfg, owner);
    // Wrap the shortfall where the pairing asset IS the wrapped gas coin (WETH/WBNB/WMON);
    // anywhere else the wallet has to hold it already, and ensureQuote says so plainly.
    await ensureQuote(cfg.chainId, owner, quote, getAddress(cfg.contracts.weth), p.baseIn, { onLate: p.onLate }, has?.[0], has?.[4]);
    await ensureApproval(cfg.chainId, owner, quote as Address, pad, p.baseIn, undefined, { onLate: p.onLate }, has?.[1]);
  }
  if (ink) deadline = BigInt(inkNow() + 900); // (by the chain's clock, and counted from here)

  // Quote the whole atomic call, then re-send it with a real floor derived from that quote.
  // Simulating first also means a revert surfaces as a message instead of a paid-for failure.
  let minOut = 1n;
  if (p.baseIn > 0n) {
    const probe = await simulateContract(wagmiConfig, {
      chainId: cfg.chainId, account: owner, address: pad, abi: launchpadAbi,
      functionName: "launchAt",
      args: [params, openMcapUnits, p.allowlistWindow ?? 0, p.baseIn, 1n, deadline] as any,
    });
    const quoted = (probe.result as readonly unknown[])[1] as bigint;
    const bps = BigInt(clampSlippageBps(p.slippageBps));
    minOut = (quoted * (10000n - bps)) / 10000n;
    if (minOut <= 0n) minOut = 1n;
  }

  const { hash, receipt } = await guarded(() => sendAndWait(cfg.chainId, owner, pad, async () => { await p.onAsk?.(); return writeContract(wagmiConfig, {
    chainId: cfg.chainId, account: owner, address: pad, abi: launchpadAbi,
    functionName: "launchAt",
    args: [params, openMcapUnits, p.allowlistWindow ?? 0, p.baseIn, minOut, deadline] as any,
  }); }, { onSent: p.onSent, onLate: p.onLate, sign: p.sign }));
  const { token, tokensOut } = launchedIn(receipt, owner);
  return { token, txHash: hash, tokensOut, logoStripped };
}

/** INK Launcher: the form is complete and the launch is near. What its checks ask is asked now, and the wallet opens at once after
 *  the press. Nothing on any other chain. */
export function readyLaunch(chainKey: string, p: { quote: string; lpMode: 0 | 1 }): void {
  const cfg = getChain(chainKey), account = getAccount(wagmiConfig).address;
  const quote = quotesFor(cfg).find((q) => q.address.toLowerCase() === (p.quote || cfg.contracts.weth || "").toLowerCase());
  if (cfg.chainId !== INK_CHAIN_ID || !account || !quote) return;
  try { launchWriteGuard(cfg, account, "v3", quote, false, { lockMode: p.lpMode === 0, elevatedLaunchPremium: false }); } catch { /* the press says what is wrong */ }
}

const bundleInputs = [
  { name: "token", type: "address" },
  { name: "recipients", type: "address[]" },
  { name: "amounts", type: "uint256[]" },
  { name: "feeBps", type: "uint16" },
  { name: "deadline", type: "uint256" },
] as const;
const bundlerAbi = [
  { type: "function", name: "bundleBuyCurve", stateMutability: "payable", inputs: bundleInputs, outputs: [] },
  { type: "function", name: "bundleBuyV3LP", stateMutability: "payable", inputs: bundleInputs, outputs: [] },
] as const;

/** Bundle the opening buy across `recipients` (the creator's burner wallets) in one atomic tx.
 *  `amounts` are base (native) wei per recipient; the connected wallet sends sum(amounts) + the
 *  platform fee as native value and the bundler wraps it. `fn` picks the venue: the bonding
 *  curve (`bundleBuyCurve`) or the v3 pool via the pad's router (`bundleBuyV3LP`). */
async function bundle(chainKey: string, fn: "bundleBuyCurve" | "bundleBuyV3LP", p: {
  token: Address; recipients: Address[]; amounts: bigint[]; feeBps: number;
}): Promise<{ txHash: `0x${string}` }> {
  const cfg = getChain(chainKey);
  const bundler = await bundlerForToken(cfg, p.token); // the token's OWN pad's bundler (lib/padTools.ts)
  if (!bundler) throw new Error("No bundler on this chain.");
  await ensureChain(cfg.chainId);
  const owner = requireAccount();
  if (p.recipients.length !== p.amounts.length || p.recipients.length === 0) throw new Error("Bundle wallets/amounts mismatch.");
  const total = p.amounts.reduce((a, b) => a + b, 0n);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const guarded = launchWriteGuard(cfg, owner, fn === "bundleBuyCurve" ? "bundle-curve" : "bundle-v3");
  const hash = await guarded(() => writeContract(wagmiConfig, {
    chainId: cfg.chainId,
    account: owner,
    address: getAddress(bundler),
    abi: bundlerAbi,
    functionName: fn,
    args: [p.token, p.recipients, p.amounts, p.feeBps, deadline] as any,
    value: withAppFeeOnTop(total, p.feeBps), // the app fee rides ON TOP of the legs (bundler: total * feeBps / 1e4)
  }));
  await wait(cfg.chainId, hash);
  return { txHash: hash };
}

/** Multi-wallet opening bundle for a CURVE launch (buys on the bonding curve). */
export async function bundleBuyCurveClient(chainKey: string, p: { token: Address; recipients: Address[]; amounts: bigint[]; feeBps: number }) {
  return bundle(chainKey, "bundleBuyCurve", p);
}

/** Multi-wallet opening bundle for a base-quoted V3LP launch (buys the v3 pool via the router). */
export async function bundleBuyV3LPClient(chainKey: string, p: { token: Address; recipients: Address[]; amounts: bigint[]; feeBps: number }) {
  return bundle(chainKey, "bundleBuyV3LP", p);
}

/** 200-wallet bundles (lib/client/evmBundle.ts): ONE floored follow-up chunk through the pad v3.1
 *  bundler - `bundleBuyCurveMin` (curve) or `bundleBuyV3LPMin` (base-quoted V3LP) - simulated on
 *  live state first (a chunk the chain would refuse is never signed), then signed through the
 *  same launch guard as the opening bundle with the caller's measured gas limit.
 *  `bundleBuyV3LPFrom` is the ERC-20-base path (Arc: the base IS the gas token, Circle USDC at
 *  0x3600, which has no deposit()): no value; the bundler PULLS sum + fee, so this chunk's exact
 *  need is approved first when the allowance is short (never an unlimited approval). */
export async function bundleChunkMinClient(chainKey: string, fn: "bundleBuyCurveMin" | "bundleBuyV3LPMin" | "bundleBuyV3LPFrom", p: {
  token: Address; recipients: Address[]; amounts: bigint[]; minTokensOut: bigint[]; feeBps: number; value: bigint; gas: bigint;
  onSent?: () => void;
}): Promise<{ txHash: `0x${string}`; gasUsed: bigint }> {
  if (fn === "bundleBuyV3LPFrom") {
    const cfgF = getChain(chainKey);
    const spender = getAddress(await bundlerForToken(cfgF, p.token));
    const base = getAddress(cfgF.contracts.weth);
    const total = p.amounts.reduce((a, b) => a + b, 0n);
    const need = withAppFeeOnTop(total, p.feeBps);
    await ensureChain(cfgF.chainId);
    const who = requireAccount();
    const cur = (await readContract(wagmiConfig, { chainId: cfgF.chainId, address: base, abi: erc20Abi, functionName: "allowance", args: [who, spender] })) as bigint;
    if (cur < need) {
      const ah = await writeContract(wagmiConfig, { chainId: cfgF.chainId, account: who, address: base, abi: erc20Abi, functionName: "approve", args: [spender, need] });
      const ar = await wait(cfgF.chainId, ah);
      if (ar.status !== "success") throw new Error(`The ${cfgF.baseSymbol ?? "base"} approval for the bundle reverted (${ah}).`);
    }
    p = { ...p, value: 0n };
  }
  const cfg = getChain(chainKey);
  const bundler = await bundlerForToken(cfg, p.token);
  if (!bundler) throw new Error("No bundler on this chain.");
  if (p.recipients.length === 0 || p.recipients.length !== p.amounts.length || p.amounts.length !== p.minTokensOut.length) {
    throw new Error("Bundle wallets/amounts/floors mismatch.");
  }
  await ensureChain(cfg.chainId);
  const owner = requireAccount();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const request = {
    chainId: cfg.chainId, account: owner, address: getAddress(bundler), abi: launchBundlerAbi, functionName: fn,
    args: [p.token, p.recipients, p.amounts, p.minTokensOut, p.feeBps, deadline] as const,
    ...(fn === "bundleBuyV3LPFrom" ? {} : { value: p.value }),
  };
  await simulateContract(wagmiConfig, request as any);
  const guarded = launchWriteGuard(cfg, owner, fn === "bundleBuyCurveMin" ? "bundle-curve" : "bundle-v3");
  // zkSync Era meters EraVM gas plus pubdata (a bare WETH.decimals() call estimates 155k there),
  // so the EVM-fork leg measurements behind `p.gas` do not price a chunk on it: the node's own
  // estimate, which includes the pubdata, signs it instead.
  const gas = cfg.chainId === ZKSYNC.chainId ? undefined : p.gas;
  const hash = await guarded(() => writeContract(wagmiConfig, { ...(request as any), ...(gas !== undefined ? { gas } : {}) }));
  p.onSent?.();
  const receipt = await wait(cfg.chainId, hash);
  if (receipt.status !== "success") throw new Error(`The bundle transaction reverted (${hash}).`);
  return { txHash: hash, gasUsed: receipt.gasUsed };
}

// ── ATOMIC opening bundle (launch + buys in ONE transaction) ─────────────────
// The two-step path above launches, waits for the receipt, and only THEN buys - so between
// those two transactions the token is live, priced and buyable by anybody watching the
// mempool. That window is exactly what an opening bundle exists to close. `launchAndBuy`
// does the launch and every leg inside one call, so there is no window to snipe.
//
// Only pads deployed AFTER the atomic bundle was added carry the function; the pads live
// today do not. The selector is derived from the generated ABI (never hand-typed, so it
// cannot drift from the contract) and looked for in the deployed runtime bytecode, where
// Solidity's dispatcher keeps it. Chains are probed once and cached.
const ATOMIC_BUNDLE_SELECTOR = (() => {
  const item = (launchpadAbi as readonly any[]).find((x) => x?.type === "function" && x?.name === "launchAndBuy");
  return item ? toFunctionSelector(item) : null;
})();
const atomicBundleSupport = new Map<number, boolean>();

// Same trick for the V3LP atomic path. `launchAndBuyV3` landed on pad v2; pad v1 is still live
// on Arc and has no such function, so the UI must ASK the bytecode rather than assume the
// configured address is the newer build.
const ATOMIC_V3_SELECTOR = (() => {
  // `launchAt` (pad v3) supersedes `launchAndBuyV3` (v2): it does the same atomic launch +
  // opening buy AND sets the opening market cap, which is the thing that was broken. Probing
  // for it means the UI only offers a creator-set cap where the deployed pad can honour one.
  const item = (launchpadAbi as readonly any[]).find((x) => x?.type === "function" && x?.name === "launchAt");
  return item ? toFunctionSelector(item) : null;
})();
const atomicV3Support = new Map<number, boolean>();

/** The pad's own opening-cap unit for `quote`, in raw quote units. A pad from before
 *  per-asset units has no getter and prices in whole tokens, so a REVERT answers "one whole
 *  token". Null means the node did not answer, and the caller must not guess. */
export async function padCapUnitOf(chainKey: string, quote: string, decimals: number): Promise<bigint | null> {
  const cfg = getChain(chainKey);
  if (!hasV3(cfg)) return null;
  try {
    return (await readContract(wagmiConfig, {
      chainId: cfg.chainId, address: getAddress(cfg.contracts.launchpad), abi: launchpadAbi, functionName: "mcapUnitOf", args: [getAddress(quote)],
    })) as bigint;
  } catch (e) {
    return isRevert(e) ? 10n ** BigInt(decimals) : null;
  }
}

/** Does THIS chain's deployed pad have `launchAndBuyV3` - launch and opening buy in one
 *  transaction? False means the creator's first buy has to be a second transaction, which is
 *  the shape a bot sandwiched on Arc three blocks after the pool opened. */
export async function padSupportsAtomicV3(chainKey: string): Promise<boolean> {
  const cfg = getChain(chainKey);
  if (!ATOMIC_V3_SELECTOR || !hasV3(cfg)) return false;
  const cached = atomicV3Support.get(cfg.chainId);
  if (cached !== undefined) return cached;
  try {
    const code = await getBytecode(wagmiConfig, { chainId: cfg.chainId, address: cfg.contracts.launchpad as Address });
    const ok = !!code && code.toLowerCase().includes(ATOMIC_V3_SELECTOR.slice(2).toLowerCase());
    atomicV3Support.set(cfg.chainId, ok);
    return ok;
  } catch {
    return false;
  }
}

/** Does THIS chain's deployed pad have `launchAndBuy`? Answers false (two-step fallback)
 *  rather than throwing if the probe itself fails - an unreadable node must not block a
 *  launch, it must only cost the atomicity. */
export async function padSupportsAtomicBundle(chainKey: string): Promise<boolean> {
  const cfg = getChain(chainKey);
  if (!ATOMIC_BUNDLE_SELECTOR || !hasV3(cfg)) return false;
  const cached = atomicBundleSupport.get(cfg.chainId);
  if (cached !== undefined) return cached;
  try {
    const code = await getBytecode(wagmiConfig, { chainId: cfg.chainId, address: cfg.contracts.launchpad as Address });
    const ok = !!code && code.toLowerCase().includes(ATOMIC_BUNDLE_SELECTOR.slice(2).toLowerCase());
    atomicBundleSupport.set(cfg.chainId, ok);
    return ok;
  } catch {
    return false;
  }
}

/** Launch a CURVE token AND buy its opening supply across `recipients` in ONE transaction.
 *  `amounts` are base (WETH) wei per recipient; the pad pulls sum(amounts) from the creator,
 *  so unlike the native-value bundler this needs the base wrapped and approved first. Those
 *  two preparatory transactions are harmless: the atomicity that matters is launch+buy. */
export type CurveBundleParams = {
  name: string; symbol: string; metadataURI: string; category: 0 | 1;
  taxBps: number; lpMode: 0 | 1; launchTaxBps: number; launchTaxDuration: number; lockDuration: number;
  holdersBps: number; marketingBps: number; marketing: string;
  recipients: Address[]; amounts: bigint[];
};

export async function launchAndBuyClient(chainKey: string, p: CurveBundleParams): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  return launchAndBuyOnPad(chainKey, p, null);
}

/** `launchAndBuyClient` at a creator-chosen starting virtual base (`launchCurveAndBuy`): the
 *  launch and every opening leg in ONE transaction, through the same wrap, approval, big-blocks
 *  and launch guard. For a single opening buy by the creator, pass their own address as the one
 *  recipient. `virtualBase` is wei of the chain's base. */
export async function launchCurveAndBuyClient(
  chainKey: string,
  p: CurveBundleParams & { virtualBase: bigint },
): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  const { virtualBase, ...rest } = p;
  return launchAndBuyOnPad(chainKey, rest, virtualBase);
}

/** The one atomic curve-bundle body behind `launchAndBuyClient` and `launchCurveAndBuyClient`.
 *  `virtualBase` null = `launchAndBuy` (default curve); a value = `launchCurveAndBuy`. */
async function launchAndBuyOnPad(chainKey: string, p: CurveBundleParams, virtualBase: bigint | null): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  const cfg = getChain(chainKey);
  if (!hasV3(cfg)) throw new Error(`The v3 launchpad is not deployed on ${cfg.label}.`);
  if (p.recipients.length === 0 || p.recipients.length !== p.amounts.length) throw new Error("Bundle wallets/amounts mismatch.");
  if (p.recipients.length > 50) throw new Error("An opening bundle is capped at 50 wallets.");
  const total = p.amounts.reduce((a, b) => a + b, 0n);
  if (total <= 0n) throw new Error("Bundle total must be greater than zero.");
  await ensureChain(cfg.chainId);
  const owner = requireAccount();
  // Before the wrap and the approval below: a refused custom curve must not have cost a write.
  if (virtualBase !== null) await assertCustomCurve(cfg, virtualBase);

  let marketing: Address = ZERO;
  if (p.marketing && p.marketing.trim()) {
    try {
      marketing = getAddress(p.marketing.trim());
    } catch {
      throw new Error("Marketing address is not a valid 0x… address.");
    }
  }
  if (p.holdersBps < 0 || p.marketingBps < 0 || p.holdersBps + p.marketingBps > 10000) {
    throw new Error("Fee split is out of range (holders + marketing must be ≤ 100%).");
  }

  const weth = getAddress(cfg.contracts.weth as string);
  await assertBigBlocksBeforeWrites(cfg, owner);
  // Curve mode is hard-wired to the canonical base, so the bundle is always paid in it.
  await ensureQuote(cfg.chainId, owner, weth, weth, total);
  await ensureApproval(cfg.chainId, owner, weth, getAddress(cfg.contracts.launchpad as string), total);

  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const params = {
    // CURVE. The enum is `Mode { V3LP, CURVE }`, so CURVE is 1 - and `launchAndBuy` reverts
    // NotCurve() for anything else. This said 0, which is V3LP, so every atomic opening
    // bundle reverted; the UI only reaches this path when mode === "CURVE" anyway.
    name: p.name, symbol: p.symbol, metadataURI, mode: 1, category: p.category,
    taxBps: p.taxBps, lpMode: p.lpMode, launchTaxBps: p.launchTaxBps, launchTaxDuration: p.launchTaxDuration,
    quote: ZERO as Address, lockDuration: p.lockDuration,
    holdersBps: p.holdersBps, marketingBps: p.marketingBps, marketing,
  };
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const quoteConfig = quotesFor(cfg).find((q) => q.address.toLowerCase() === weth.toLowerCase());
  if (!quoteConfig) throw new Error("The base pairing asset is not configured on this network.");
  const guarded = launchWriteGuard(cfg, owner, "curve", quoteConfig, false, {
    lockMode: p.lpMode === 0, elevatedLaunchPremium: p.launchTaxBps > p.taxBps,
  });
  const { hash, receipt } = await guarded(() => sendAndWait(cfg.chainId, owner, cfg.contracts.launchpad as Address, () => virtualBase !== null
    ? writeContract(wagmiConfig, {
        chainId: cfg.chainId,
        account: owner,
        address: cfg.contracts.launchpad as Address,
        abi: launchpadAbi,
        functionName: "launchCurveAndBuy",
        args: [params, virtualBase, p.recipients, p.amounts, deadline] as any,
      })
    : writeContract(wagmiConfig, {
        chainId: cfg.chainId,
        account: owner,
        address: cfg.contracts.launchpad as Address,
        abi: launchpadAbi,
        functionName: "launchAndBuy",
        args: [params, p.recipients, p.amounts, deadline] as any,
      })));
  return { token: launchedIn(receipt, owner).token, txHash: hash, logoStripped };
}

// =============================================================================
//                        UNISWAP v4 + TAX HOOK VENUE
// =============================================================================
// contracts/src/v4/V4Launcher.sol. The reason this venue exists: on v3 the sell tax is
// skimmed by OUR router, so a sell through Uniswap / the Universal Router / an aggregator
// pays nothing. On v4 the TaxHook charges at the pool, so every route pays - which is the
// only way a sell tax or holder dividends actually work.
//
// The callable surface below is generated from the compiled V4Launcher artifact, so changes
// to the contract cannot silently leave this client on a hand-copied ABI. Once V4Launcher is
// deployed, set the address in deployment JSON (`contracts.v4Launcher`) or the matching
// NEXT_PUBLIC_V4_<CHAIN> override; the guard below handles chains without one.

/** A fresh CREATE2 salt for the launched token. Random, because the salt only has to be
 *  unused - re-running a griefed launch just needs a different one. */
function freshSalt(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as `0x${string}`;
}

export async function launchV4Client(chainKey: string, p: {
  name: string; symbol: string; metadataURI: string; category: 0 | 1;
  taxBps: number; lpMode: 0 | 1; launchTaxBps: number; launchTaxDuration: number; quote: string; lockDuration: number;
  /** v4-only anti-snipe: reject buys over `maxBuyBps` of supply for `maxBuyWindow` seconds. */
  maxBuyWindow?: number; maxBuyBps?: number;
  /** Where the creator tax lands. "" = the creator's own wallet. A split (holders /
   *  marketing) needs a RewardsVault address here - V4Launcher does not deploy one. */
  treasury?: string; holdersBps?: number; marketingBps?: number;
}): Promise<{ token: Address; txHash: `0x${string}`; logoStripped: boolean }> {
  const cfg = getChain(chainKey);
  const launcher = v4LauncherFor(cfg);
  // Fail here, before the wallet is touched, with the reason a user can act on. The UI
  // already disables the venue on a chain with no launcher; this is the backstop for a
  // stale form, a chain switched mid-flow, or a direct call.
  if (!launcher) throw new Error(`Uniswap v4 is not deployed on ${cfg.label} yet - pick another venue.`);
  // A split needs a rewards vault the v4 launcher does not create, so refuse rather than
  // launch a token whose dividends silently go to the creator instead.
  if ((p.holdersBps ?? 0) > 0 || (p.marketingBps ?? 0) > 0) {
    if (!p.treasury || !p.treasury.trim()) throw new Error("Fee splits on v4 need a rewards vault address - not wired yet.");
  }
  let treasury: Address = ZERO; // 0 = the launching wallet, per V4Launcher.launch
  if (p.treasury && p.treasury.trim()) {
    try {
      treasury = getAddress(p.treasury.trim());
    } catch {
      throw new Error("Treasury address is not a valid 0x… address.");
    }
  }
  await ensureChain(cfg.chainId);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const args = [{
    name: p.name, symbol: p.symbol, metadataURI,
    // The empty quote is resolved to a CONCRETE address here, not passed through as 0.
    // The two venues read address(0) differently: the v3 Launchpad treats it as "the
    // canonical base asset" (WETH), while on v4 address(0) IS native ETH. Sending 0 to v4
    // would therefore pair against a different asset than the one the UI showed, and would
    // revert with BadQuote unless native ETH also happens to be allow-listed.
    quote: (p.quote || cfg.contracts.weth) as Address,
    category: p.category, lpMode: p.lpMode,
    taxBps: p.taxBps, launchTaxBps: p.launchTaxBps, launchTaxDuration: p.launchTaxDuration,
    lockDuration: p.lockDuration,
    maxBuyWindow: p.maxBuyWindow ?? 0, maxBuyBps: p.maxBuyBps ?? 0,
    treasury, salt: freshSalt(),
  }] as const;
  const hash = await writeContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: v4LauncherAbi, functionName: "launch", args: args as any });
  const receipt = await wait(cfg.chainId, hash);
  const parsed = parseEventLogs({ abi: v4LauncherAbi, eventName: "Launched", logs: receipt.logs });
  const token = (parsed[0] as any)?.args?.token as Address;
  return { token: getAddress(token), txHash: hash, logoStripped };
}

// =============================================================================
//                            UNISWAP v2 PAIR VENUE
// =============================================================================
// contracts/src/v2/V2Launcher.sol. This venue exists for exactly one reason: a v2 pair
// derives amountIn from its own balance AFTER the caller has paid, so it tolerates a
// fee-on-transfer token. That lets V2LaunchToken tax `to == pair` as well as `from == pair`,
// i.e. the SELL side, charged by the token itself with no router in the path. On v3 the sell
// tax lives only in our router, so a sell through Uniswap or an aggregator pays zero. v2 is
// currently the only venue where an unavoidable sell tax actually works.
//
// The shape of the call is mirrored from LaunchParams in V2Launcher.sol field for field.
// Two things differ from v3 and both cost the creator money, so both are surfaced before
// signing rather than discovered in the wallet popup:
//   • `quoteAmount` - a v2 mint is sqrt(a0*a1), which is zero with one leg empty, so the
//     creator FUNDS the opening liquidity. v3 seeds single-sided and costs them nothing.
//   • `creationFee` - per-quote and possibly non-zero, pulled in the same transaction.
// Both are pulled with safeTransferFrom by the launcher, so the approval has to cover
// quoteAmount + creationFee together.
// Does the generated LaunchParams tuple carry the dividend token? Derived rather than
// assumed, because a stale ABI would silently omit a named object member while encoding.
export const V2_CARRIES_DIVIDEND_TOKEN: boolean = (() => {
  const fn = v2LauncherAbi.find((x) => x.type === "function" && x.name === "launch") as any;
  const comps = fn?.inputs?.[0]?.components as { name: string }[] | undefined;
  return !!comps?.some((c) => c.name === "dividendToken");
})();

// ── the two v2-only fee levers, and the caps V2Launcher._validate enforces ──────────────
// Mirrored constants, not guesses: every one of them is a `constant` in a contract with no
// setter, so the number below is the number in the deployed bytecode. They are duplicated
// here so the UI can refuse an out-of-range value BEFORE the wallet popup - the launcher
// reverts with BurnCap / SkimCap / SkimWithoutVault, which is a hex selector to a creator.

/** V2Launcher.MAX_BURN_BPS. Ceiling on the share of the CREATOR LEVY sent to 0x…dEaD on
 *  every taxed leg. Policy, not safety: the same levy funds the holder dividend and the
 *  marketing wallet, so a launch may not route all of it into the fire. */
export const V2_MAX_BURN_BPS = V2_EXPECTED_CAPS.MAX_BURN_BPS; // 50% of the creator levy

/** V2Launcher.MAX_QUOTE_SKIM_BPS. Ceiling on V2DividendRouter's cut of a buyer's INCOMING
 *  QUOTE. Deliberately outside the creator-tax caps: not one wei of it is creator revenue
 *  (it goes straight to holders), but it is still a cost the buyer pays. */
export const V2_MAX_QUOTE_SKIM_BPS = V2_EXPECTED_CAPS.MAX_QUOTE_SKIM_BPS; // 5% of the quote a buy brings in

/** V2LaunchToken.ANTI_SNIPE_PLATFORM_BPS, mirrored for a preview that has no token to read
 *  it off yet. Live surfaces read the real one (`v2FeeRates` / `feeConfig()`) instead. */
export const V2_ANTI_SNIPE_PLATFORM_BPS = V2_EXPECTED_CAPS.ANTI_SNIPE_PLATFORM_BPS; // 100% OF THE PREMIUM, and only of it

/** Where a taxed leg's levy lands, in bps of the transferred amount. Sums to
 *  creator tax + platform fee - the burn and the anti-snipe slice are carve-outs that MOVE
 *  wei between buckets, so a trader pays the same either way. */
export interface V2LevySplit {
  toTreasuryBps: number; // the creator, or the RewardsVault once a split is wired
  toPlatformBps: number; // the flat per-leg fee PLUS the anti-snipe slice below
  toBurnBps: number; // 0x…dEaD
  /** The platform's share of the ANTI-SNIPE PREMIUM alone, already counted inside
   *  `toPlatformBps`. Zero once the premium has decayed to the base tax, for ever. */
  antiSnipeSliceBps: number;
}

/**
 * V2LaunchToken._levy(10000, taxBps), in TypeScript, so a launch preview can show the split
 * before a token exists to ask. Deliberately the same arithmetic in the same order,
 * integer-floored the same way - a preview that rounds differently from the hook is a
 * preview that quotes a rate the token does not levy.
 *
 * `taxBps` is the tax IN FORCE at the moment being previewed (the elevated launch tax on
 * day one, the base tax after it decays), never the base rate with a premium bolted on.
 */
export function v2LevySplit(p: {
  baseTaxBps: number;
  taxBps: number;
  platformFeeBps: number;
  burnBps: number;
  antiSnipePlatformBps?: number;
}): V2LevySplit {
  const V = 10000;
  let creator = Math.floor((V * p.taxBps) / 10000);
  let platform = Math.floor((V * p.platformFeeBps) / 10000);
  // Unreachable under the launcher's caps (creator <= 30%, platform <= 2%), and kept for
  // the same reason the contract keeps it: a preview that can show >100% is worse than one
  // line of arithmetic.
  if (creator + platform > V) {
    creator = Math.min(creator, V);
    platform = V - creator;
  }
  const premiumBps = Math.max(0, p.taxBps - p.baseTaxBps);
  let antiSnipeSliceBps = 0;
  if (premiumBps !== 0) {
    const rate = p.antiSnipePlatformBps ?? V2_ANTI_SNIPE_PLATFORM_BPS;
    antiSnipeSliceBps = Math.min(Math.floor((Math.floor((V * premiumBps) / 10000) * rate) / 10000), creator);
    creator -= antiSnipeSliceBps;
    platform += antiSnipeSliceBps;
  }
  let burn = 0;
  if (p.burnBps !== 0 && creator !== 0) {
    burn = Math.floor((creator * p.burnBps) / 10000);
    creator -= burn;
  }
  return { toTreasuryBps: creator, toPlatformBps: platform, toBurnBps: burn, antiSnipeSliceBps };
}

/** The two rates the launcher charges every launch it makes, read off the launcher itself.
 *  Both are immutable there, so one read per chain for the life of the tab. */
export interface V2FeeRates {
  platformFeeBps: number;
  antiSnipePlatformBps: number;
}
const v2RatesCache = new Map<number, V2FeeRates>();
export async function v2FeeRates(chainKey: string): Promise<V2FeeRates> {
  const cfg = getChain(chainKey);
  const hit = v2RatesCache.get(cfg.chainId);
  if (hit) return hit;
  const launcher = v2LauncherFor(cfg);
  if (!launcher) throw new Error(`The v2 venue is not available on ${cfg.label}.`);
  const [fee, slice] = (await Promise.all([
    readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: v2LauncherAbi, functionName: "platformFeeBps" }),
    readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: v2LauncherAbi, functionName: "ANTI_SNIPE_PLATFORM_BPS" }),
  ])) as [number, number];
  const out: V2FeeRates = { platformFeeBps: Number(fee), antiSnipePlatformBps: Number(slice) };
  v2RatesCache.set(cfg.chainId, out);
  return out;
}

// Every fee lever a launched v2 token carries, in ONE call, plus where the levy is going
// right now. Both views live on V2LaunchToken, which has no owner and no setters, so what
// they answer is what the token will charge for the rest of its life.
const v2TokenFeeAbi = [
  {
    type: "function", name: "feeConfig", stateMutability: "view", inputs: [],
    outputs: [
      { name: "baseTax", type: "uint16" },
      { name: "launchTax", type: "uint16" },
      { name: "currentTax", type: "uint16" },
      { name: "platformFee", type: "uint16" },
      { name: "antiSnipePlatform", type: "uint16" },
      { name: "burn", type: "uint16" },
      { name: "quoteSkim", type: "uint16" },
    ],
  },
  {
    type: "function", name: "taxSplitBps", stateMutability: "view", inputs: [],
    outputs: [
      { name: "toTreasury", type: "uint16" },
      { name: "toPlatform", type: "uint16" },
      { name: "toBurn", type: "uint16" },
    ],
  },
  { type: "function", name: "pair", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "distributor", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export interface V2TokenFees {
  baseTaxBps: number;
  launchTaxBps: number;
  /** The creator tax in force at this block - the anti-snipe premium decays into it. */
  currentTaxBps: number;
  platformFeeBps: number;
  /** The platform's cut OF THE PREMIUM, as a rate. Worth zero once the premium is gone. */
  antiSnipePlatformBps: number;
  burnBps: number;
  quoteSkimBps: number;
  /** taxSplitBps(), i.e. where a taxed leg's levy goes right now. Live, not derived. */
  split: V2LevySplit;
  pair: Address;
  /** The RewardsVault, or the zero address when the launch configured no split. */
  vault: Address;
}

/**
 * Read a v2 launch token's whole fee picture. Returns null for anything that does not
 * answer `feeConfig()` - a v3/v4 launch token, or an address that is not one of ours - so
 * a caller can render this panel unconditionally and have it disappear where it does not
 * apply. Read-only: no wallet, no signature.
 */
export async function v2TokenFees(chainKey: string, tokenAddr: string): Promise<V2TokenFees | null> {
  const cfg = getChain(chainKey);
  let token: Address;
  try {
    token = getAddress(tokenAddr.trim());
  } catch {
    return null;
  }
  const call = (fn: "feeConfig" | "taxSplitBps" | "pair" | "distributor") =>
    readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: v2TokenFeeAbi, functionName: fn });
  let cfgTuple: readonly number[];
  let splitTuple: readonly number[];
  try {
    [cfgTuple, splitTuple] = (await Promise.all([call("feeConfig"), call("taxSplitBps")])) as [readonly number[], readonly number[]];
  } catch {
    return null; // not a V2LaunchToken
  }
  // The two addresses are nice-to-have context, never the reason this read fails.
  const [pair, vault] = await Promise.all([
    tryRead(() => call("pair") as Promise<Address>),
    tryRead(() => call("distributor") as Promise<Address>),
  ]);
  const [baseTax, launchTax, currentTax, platformFee, antiSnipePlatform, burn, quoteSkim] = cfgTuple.map(Number);
  const premiumBps = Math.max(0, currentTax - baseTax);
  return {
    baseTaxBps: baseTax,
    launchTaxBps: launchTax,
    currentTaxBps: currentTax,
    platformFeeBps: platformFee,
    antiSnipePlatformBps: antiSnipePlatform,
    burnBps: burn,
    quoteSkimBps: quoteSkim,
    split: {
      toTreasuryBps: Number(splitTuple[0]),
      toPlatformBps: Number(splitTuple[1]),
      toBurnBps: Number(splitTuple[2]),
      // Not part of taxSplitBps' return (it is already inside toPlatform); derived with the
      // same flooring the hook uses so the panel can name it as its own line.
      antiSnipeSliceBps: Math.floor((premiumBps * antiSnipePlatform) / 10000),
    },
    pair: (pair ?? ZERO) as Address,
    vault: (vault ?? ZERO) as Address,
  };
}

const v2FactoryAbi = [
  { type: "function", name: "getPair", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "address" }] },
] as const;
const v2PairAbi = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function", name: "getReserves", stateMutability: "view", inputs: [],
    outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }],
  },
] as const;

/** What a chain's v2 launcher demands of a pairing asset, read live. The launcher is the
 *  only authority here: `minLiquidity` and `creationFee` are denominated IN the quote, so
 *  they are per-quote numbers and a static table would go stale the moment admin moves one. */
export interface V2QuoteRules {
  allowed: boolean;
  minLiquidity: bigint;
  creationFee: bigint;
  decimals: number;
  symbol: string;
}

/** Is this chain's deployed V2Launcher the economic version this build launches through?
 *  The launch guard asks the same question at signing time and refuses a mismatch; asking it
 *  when the form loads means the venue is shown as unavailable instead of being offered and
 *  then refused after the creator has filled everything in. Measured 2026-09-21: Monad's
 *  launcher returns ANTI_SNIPE_PLATFORM_BPS = 2000 against this build's 10000.
 *  Returns null when the chain could not be read - unknown, not incompatible. */
export async function v2LauncherCompatible(chainKey: string): Promise<{ ok: boolean; mismatch?: string } | null> {
  const cfg = getChain(chainKey);
  const launcher = v2LauncherFor(cfg);
  if (!launcher) return { ok: false, mismatch: "not deployed" };
  try {
    for (const [name, expected] of Object.entries(V2_EXPECTED_CAPS)) {
      const got = Number(await readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: v2LauncherAbi, functionName: name as never }));
      if (got !== expected) return { ok: false, mismatch: `${name} is ${got}, this build needs ${expected}` };
    }
    return { ok: true };
  } catch {
    return null;
  }
}

export async function v2QuoteRules(chainKey: string, quoteAddr: string): Promise<V2QuoteRules> {
  const cfg = getChain(chainKey);
  const launcher = v2LauncherFor(cfg);
  if (!launcher) throw new Error(`The v2 venue is not available on ${cfg.label}.`);
  const quote = getAddress(quoteAddr || cfg.contracts.weth) as Address;
  const [allowed, minLiquidity, creationFee] = (await readContract(wagmiConfig, {
    chainId: cfg.chainId, address: launcher as Address, abi: v2LauncherAbi, functionName: "quoteConfig", args: [quote],
  })) as readonly [boolean, bigint, bigint];
  const table = quotesFor(cfg).find((q) => q.address.toLowerCase() === quote.toLowerCase());
  let decimals = table?.decimals;
  if (decimals === undefined) {
    // This scales the creator's OPENING LIQUIDITY (`parseUnits(quoteAmount, decimals)` in
    // launchV2Client), so an assumed 18 against a 6-decimal pairing asset would ask them to
    // sign 10^12 times what they typed - into a pool that opens at the ratio of its two legs
    // and cannot be undone. An unmeasured scale is refused, not defaulted.
    const probed = await quoteDecimalsInfo(cfg, quote);
    if (!probed.measured) throw new Error("Could not read that pairing asset's decimals, so its amount cannot be scaled - a launch will not be sent off a guess.");
    decimals = probed.decimals;
  }
  return { allowed, minLiquidity, creationFee, decimals, symbol: table?.symbol ?? "" };
}

/** The v2 factory the launcher was CONSTRUCTED against. Read off the launcher rather than
 *  taken from lib/chains config, so the pair the dividend check prices against is the exact
 *  one a launch would land in. Immutable on the launcher, so one read per chain per tab. */
const v2FactoryCache = new Map<number, Address>();
async function v2FactoryOf(cfg: LaunchpadChain): Promise<Address> {
  const hit = v2FactoryCache.get(cfg.chainId);
  if (hit) return hit;
  const launcher = v2LauncherFor(cfg);
  if (!launcher) throw new Error(`The v2 venue is not available on ${cfg.label}.`);
  const f = getAddress(
    (await readContract(wagmiConfig, { chainId: cfg.chainId, address: launcher as Address, abi: v2LauncherAbi, functionName: "factory" })) as Address,
  );
  v2FactoryCache.set(cfg.chainId, f);
  return f;
}

/**
 * Make sure the wallet holds `need` of the pairing asset before a v2 launch.
 *
 * Deliberately NOT ensureQuote(): that wraps native into WETH whenever the quote IS the
 * chain's base asset, and "the base asset is a wrapped native" is not true everywhere. On
 * Stable the base is the USDT0 ERC-20 (6 decimals, no deposit()), so the wrap branch would
 * revert opaquely on the one call that opens the pool. A wrapped native is 18-dp by
 * construction, so that is the test; anything else gets an honest shortfall message and
 * keeps its gas.
 */
async function ensureQuoteForLaunch(cfg: LaunchpadChain, owner: Address, quote: Address, need: bigint, dec: number, sym: string, beforeWrite: () => Promise<void>) {
  const bal = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: quote, abi: erc20Abi, functionName: "balanceOf", args: [owner] })) as bigint;
  if (bal >= need) return;
  const isBase = quote.toLowerCase() === cfg.contracts.weth.toLowerCase();
  if (isBase && (cfg.baseDecimals ?? 18) === 18) {
    await beforeWrite();
    try {
      const hash = await writeContract(wagmiConfig, { chainId: cfg.chainId, account: owner, address: quote, abi: wethAbi, functionName: "deposit", value: need - bal });
      await wait(cfg.chainId, hash);
      return;
    } catch {
      /* not a wrapped native after all, or the user declined - fall through to the message */
    }
  }
  const label = sym || "the pairing asset";
  throw new Error(`Not enough ${label} to open the pool: this launch needs ${formatUnits(need, dec)} and the wallet holds ${formatUnits(bal, dec)}.`);
}

export async function launchV2Client(chainKey: string, p: {
  name: string; symbol: string; metadataURI: string; category: 0 | 1;
  /** 3 = TIMED_PLATFORM (90 days, then the platform), only on a V2Launcher whose code supports it. */
  taxBps: number; lpMode: 0 | 1 | 3; launchTaxBps: number; launchTaxDuration: number; quote: string; lockDuration: number;
  /** The creator's opening liquidity, as typed (human units of the quote). */
  quoteAmount: string;
  maxBuyWindow?: number; maxBuyBps?: number;
  /** Per-transaction SELL cap, mirroring the buy pair. Both default to 0 = off. */
  maxSellWindow?: number; maxSellBps?: number;
  holdersBps: number; marketingBps: number; marketing: string;
  /** The ERC-20 holders are paid dividends in. "" (the default) = the pairing asset. */
  dividendToken?: string;
  /** Share of the CREATOR LEVY burned to 0x…dEaD on every taxed leg, in bps of that levy.
   *  0 (the default) turns the feature off entirely. <= V2_MAX_BURN_BPS. */
  burnBps?: number;
  /** V2DividendRouter's cut of a buyer's incoming QUOTE, in bps, 100% to holders.
   *  0 (the default) is off. <= V2_MAX_QUOTE_SKIM_BPS, and needs holdersBps != 0. */
  quoteSkimBps?: number;
}): Promise<{
  token: Address;
  pair: Address;
  txHash: `0x${string}`;
  logoStripped: boolean;
  /** What the CHAIN recorded, off the LaunchFees event - not what the form sent. undefined
   *  only if the event could not be parsed from the receipt. */
  fees?: {
    baseTaxBps: number; launchTaxBps: number; platformFeeBps: number;
    antiSnipePlatformBps: number; burnBps: number; quoteSkimBps: number;
  };
}> {
  const cfg = getChain(chainKey);
  const launcher = v2LauncherFor(cfg);
  // Fail before the wallet is touched, with the reason a creator can act on. The create page
  // already disables the venue where it is unavailable; this is the backstop for a stale
  // form or a chain switched mid-flow.
  if (!launcher) throw new Error(`A v2 pair cannot be launched on ${cfg.label} - pick another venue.`);
  // A dividend token other than the quote has to survive TWO gates, and failing either one
  // means the choice would be silently discarded. Refuse instead: the asset is baked into the
  // launch and there is no second chance to correct it.
  //   • the chain needs the converter that turns collected quote into that asset, and
  //   • the launcher's own LaunchParams has to carry the field, or it never reaches the chain.
  let dividendToken: Address = ZERO; // 0 = the pairing asset, the default everywhere today
  if (p.dividendToken && p.dividendToken.trim()) {
    if (!hasCustomDividends(cfg)) {
      throw new Error(`Dividends can only be paid in the pairing asset on ${cfg.label} - clear the custom dividend token.`);
    }
    if (!V2_CARRIES_DIVIDEND_TOKEN) {
      throw new Error("This launcher cannot record a dividend token yet - clear it and dividends will be paid in the pairing asset.");
    }
    try {
      dividendToken = getAddress(p.dividendToken.trim());
    } catch {
      throw new Error("Dividend token is not a valid 0x… address.");
    }
  }
  let marketing: Address = ZERO;
  if (p.marketing && p.marketing.trim()) {
    try {
      marketing = getAddress(p.marketing.trim());
    } catch {
      throw new Error("Marketing address is not a valid 0x… address.");
    }
  }
  if (p.holdersBps < 0 || p.marketingBps < 0 || p.holdersBps + p.marketingBps > 10000) {
    throw new Error("Fee split is out of range (holders + marketing must be ≤ 100%).");
  }

  // ── the two new levers, checked here exactly as V2Launcher._validate checks them ───────
  // Both are IMMUTABLE on the token once launched, so every one of these is a mistake that
  // cannot be corrected afterwards - which is why they are refused before the wallet opens
  // rather than left to a revert whose selector means nothing to a creator.
  const burnBps = Math.round(p.burnBps ?? 0);
  const quoteSkimBps = Math.round(p.quoteSkimBps ?? 0);
  if (!Number.isFinite(burnBps) || burnBps < 0 || burnBps > V2_MAX_BURN_BPS) {
    // V2Launcher.BurnCap. Half is the ceiling because the same levy also funds the holder
    // dividend and the marketing wallet.
    throw new Error(`The burn share must be between 0% and ${V2_MAX_BURN_BPS / 100}% of your tax.`);
  }
  if (!Number.isFinite(quoteSkimBps) || quoteSkimBps < 0 || quoteSkimBps > V2_MAX_QUOTE_SKIM_BPS) {
    // V2Launcher.SkimCap.
    throw new Error(`The dividend skim must be between 0% and ${V2_MAX_QUOTE_SKIM_BPS / 100}% of a buy.`);
  }
  if (dividendToken !== ZERO) {
    // V2Launcher.DividendWithoutVault / DividendWithoutFunding. A foreign payout asset
    // disables token-side holder funding, so it needs both a vault (holdersBps) and quote
    // arriving through the buy-side skim. Letting either omission reach the launcher costs
    // gas for a custom-error selector the form cannot explain.
    if (p.holdersBps === 0) {
      throw new Error("A custom dividend token needs a holders' share - without one there is no rewards vault to receive it.");
    }
    if (quoteSkimBps === 0) {
      throw new Error("A custom dividend token needs a buy-side dividend skim, which funds the payout asset from the pairing asset.");
    }
  }
  if (quoteSkimBps !== 0) {
    // V2Launcher.SkimWithoutVault. No holders' share means no RewardsVault is created, and
    // with no vault the router finds nothing to fund and skims nothing - a launch page
    // advertising a dividend that structurally cannot pay.
    if (p.holdersBps === 0) {
      throw new Error("A buy-side dividend skim needs a holders' share - without one there is no rewards vault to receive it.");
    }
    // Not a contract rule, and it is the honest half of the same promise: the skim is only
    // ever taken by V2DividendRouter, so on a chain where that router is not deployed the
    // setting would be baked into the token for ever and collect nothing.
    if (!hasV2DividendRouter(cfg)) {
      throw new Error(`The dividend router is not deployed on ${cfg.label} yet, so a buy-side skim would never be collected - set it to 0.`);
    }
  }

  await ensureChain(cfg.chainId);
  const owner = requireAccount();
  // The empty quote means "the canonical base" everywhere else in this file; resolve it to a
  // concrete address here because V2Launcher has no such convention - it looks the quote up
  // in its allowlist, and address(0) is simply not allow-listed.
  const quote = getAddress(p.quote || cfg.contracts.weth) as Address;
  if (dividendToken !== ZERO && dividendToken.toLowerCase() === quote.toLowerCase()) {
    // address(0) already means "pay in the pairing asset". Naming the quote explicitly
    // would put the same asset in both vault buckets, so the launcher refuses it.
    throw new Error("To pay dividends in the pairing asset, leave the custom dividend token empty.");
  }
  const rules = await v2QuoteRules(chainKey, quote);
  if (!rules.allowed) throw new Error(`${rules.symbol || "That asset"} is not an allowed pairing asset for v2 on ${cfg.label}.`);
  const amount = parseUnits((p.quoteAmount || "0").trim(), rules.decimals);
  if (amount <= 0n) throw new Error("A v2 pair opens at the ratio of its two legs, so it needs real opening liquidity.");
  if (amount < rules.minLiquidity) {
    throw new Error(`Opening liquidity is below the minimum for this pair: ${formatUnits(rules.minLiquidity, rules.decimals)} ${rules.symbol} is required.`);
  }
  // ONE approval covering both pulls. The launcher moves the creation fee to the fee
  // recipient and the opening liquidity to the pair in the same transaction, so an approval
  // that covers only one of them reverts the launch after the token has been deployed.
  const total = amount + rules.creationFee;
  const guarded = launchWriteGuard(cfg, owner, "v2", { address: quote, decimals: rules.decimals }, quoteSkimBps !== 0);
  const beforeWrite = () => guarded(async () => undefined);
  await ensureQuoteForLaunch(cfg, owner, quote, total, rules.decimals, rules.symbol, beforeWrite);
  await ensureApproval(cfg.chainId, owner, quote, launcher as Address, total, beforeWrite);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const args = [{
    name: p.name, symbol: p.symbol, metadataURI,
    quote, quoteAmount: amount,
    category: p.category, lpMode: p.lpMode,
    taxBps: p.taxBps, launchTaxBps: p.launchTaxBps, launchTaxDuration: p.launchTaxDuration,
    lockDuration: p.lockDuration,
    maxBuyWindow: p.maxBuyWindow ?? 0, maxBuyBps: p.maxBuyBps ?? 0,
    // DECLARED BY THE ABI, SO THEY MUST BE PRESENT. viem resolves a tuple's components BY
    // NAME: a member the ABI declares and this object omits arrives `undefined`, and
    // encodeAbiParameters throws before the wallet opens. Adding the pair to the ABI
    // without adding it here is what made every v2 launch from the browser fail.
    maxSellWindow: p.maxSellWindow ?? 0, maxSellBps: p.maxSellBps ?? 0,
    holdersBps: p.holdersBps, marketingBps: p.marketingBps, marketing,
    burnBps, quoteSkimBps,
    // Carried unconditionally: viem encodes only the components the ABI declares, so this is
    // inert until the launcher gains the field, and correct the moment it does. The guard
    // above is what guarantees it is never anything but ZERO while it is inert.
    dividendToken,
    salt: freshSalt(),
  }] as const;
  const hash = await guarded(() => writeContract(wagmiConfig, { chainId: cfg.chainId, account: owner, address: launcher as Address, abi: v2LauncherAbi, functionName: "launch", args: args as any }));
  const receipt = await wait(cfg.chainId, hash);
  const parsed = parseEventLogs({ abi: v2LauncherAbi, eventName: "Launched", logs: receipt.logs });
  const ev = (parsed[0] as any)?.args;
  // The fee contract as the CHAIN recorded it. Read back rather than echoed: the platform
  // fee and the anti-snipe slice are the launcher's numbers, not the form's, and this is the
  // one moment they can be reported to the creator against the transaction they just signed.
  const feeLog = (parseEventLogs({ abi: v2LauncherAbi, eventName: "LaunchFees", logs: receipt.logs })[0] as any)?.args;
  return {
    token: getAddress(ev?.token as Address),
    pair: getAddress(ev?.pair as Address),
    txHash: hash,
    logoStripped,
    fees: feeLog
      ? {
          baseTaxBps: Number(feeLog.baseTaxBps),
          launchTaxBps: Number(feeLog.launchTaxBps),
          platformFeeBps: Number(feeLog.platformFeeBps),
          antiSnipePlatformBps: Number(feeLog.antiSnipePlatformBps),
          burnBps: Number(feeLog.burnBps),
          quoteSkimBps: Number(feeLog.quoteSkimBps),
        }
      : undefined,
  };
}

// =============================================================================
//                        DIVIDEND TOKEN VALIDATION
// =============================================================================
// A creator who picks the asset holders are paid in is making a decision that cannot be
// undone after the launch. Two ways to get it wrong, and both are silent unless the UI says
// so BEFORE the signature:
//   1. Nothing can convert the collected tax into it, so dividends never accrue.
//   2. The token itself can refuse a holder - a permissioned / allowlisted token (most
//      tokenized stocks) or a token with a blacklist - so a holder who earned a dividend
//      can never claim it.
// (1) is a hard block. (2) is a warning, because a creator may genuinely want a permissioned
// asset and it is their call to make with their eyes open.

const gateProbeAbi = [
  // ERC-1404, the standard permissioned/restricted-token interface. Its mere PRESENCE is
  // the signal - a zero return only means "this particular transfer is allowed right now".
  { type: "function", name: "detectTransferRestriction", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }], outputs: [{ type: "uint8" }] },
  { type: "function", name: "isBlackListed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }, // Tether's spelling
  { type: "function", name: "isBlacklisted", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "isFrozen", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "isWhitelisted", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "canTransfer", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  // Not a real function anywhere. If THIS one answers, the contract has a fallback that
  // returns data and every probe above is meaningless - so the checks are reported as
  // inconclusive instead of as clean.
  { type: "function", name: "zzProbeNotAFunction7f3a", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

export interface DividendCheck {
  /** The token may be used. False means dividends would not work; `reason` says why. */
  ok: boolean;
  symbol: string;
  decimals: number;
  /** Symbols along the swap route the tax would take, e.g. ["WETH","PEPE"]. */
  route: string[];
  reason: string;
  /** Things a creator should know but that do not make the choice invalid. */
  warnings: string[];
}

async function tryRead<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

/** Reserves on both sides of a pair, or undefined when the pair is missing or empty.
 *  An empty pair is worse than no pair: it exists, so a naive route check passes, and then
 *  every swap through it reverts. */
async function v2PairLive(cfg: LaunchpadChain, factory: Address, a: Address, b: Address): Promise<boolean> {
  const pair = await tryRead(() =>
    readContract(wagmiConfig, { chainId: cfg.chainId, address: factory, abi: v2FactoryAbi, functionName: "getPair", args: [a, b] }) as Promise<Address>,
  );
  if (!pair || pair === ZERO) return false;
  const r = await tryRead(() =>
    readContract(wagmiConfig, { chainId: cfg.chainId, address: pair, abi: v2PairAbi, functionName: "getReserves" }) as Promise<readonly [bigint, bigint, number]>,
  );
  return !!r && r[0] > 0n && r[1] > 0n;
}

/**
 * Validate a candidate dividend token against the venue a launch would actually use.
 * Read-only: no wallet, no signature, no state change. Safe to call on every keystroke
 * (the picker debounces anyway).
 */
export async function checkDividendToken(chainKey: string, quoteAddr: string, tokenAddr: string): Promise<DividendCheck> {
  const cfg = getChain(chainKey);
  const bad = (reason: string): DividendCheck => ({ ok: false, symbol: "", decimals: 0, route: [], reason, warnings: [] });
  let token: Address;
  try {
    token = getAddress(tokenAddr.trim());
  } catch {
    return bad("That is not a valid 0x… address.");
  }
  if (token === ZERO) return bad("That is the zero address.");
  const quote = getAddress(quoteAddr || cfg.contracts.weth) as Address;
  const quoteSym = quotesFor(cfg).find((q) => q.address.toLowerCase() === quote.toLowerCase())?.symbol ?? cfg.baseSymbol;
  if (token.toLowerCase() === quote.toLowerCase()) return bad(`That is already the pairing asset - leave it on ${quoteSym}.`);

  const code = await tryRead(() => getBytecode(wagmiConfig, { chainId: cfg.chainId, address: token }));
  if (!code || code === "0x") return bad(`No contract at that address on ${cfg.label}.`);

  const [symbol, decimals] = await Promise.all([
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: erc20MetaAbi, functionName: "symbol" }) as Promise<string>),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: erc20Abi, functionName: "decimals" }) as Promise<number>),
  ]);
  // decimals() is the one that has to answer: it is arithmetic, not a label. A token whose
  // symbol is a bytes32 (a handful of 2017-era tokens) still works fine.
  if (decimals === undefined) return bad("That contract does not answer decimals(), so it is not a usable ERC-20.");
  const dec = Number(decimals);
  // Mirrors V2Launcher's own QuoteDecimals guard - past this the dividend-per-share maths
  // overflows long before anyone claims.
  if (!Number.isFinite(dec) || dec > 27) return bad("That token reports an unusable number of decimals.");
  const sym = (symbol && String(symbol).trim()) || "token";

  // ── the route (hard requirement) ─────────────────────────────────────────────────────
  const factory = await tryRead(() => v2FactoryOf(cfg));
  if (!factory) return bad(`The v2 venue is not available on ${cfg.label}, so this cannot be checked.`);
  const base = getAddress(cfg.contracts.weth) as Address;
  let route: string[] = [];
  if (await v2PairLive(cfg, factory, quote, token)) {
    route = [quoteSym, sym];
  } else if (
    base.toLowerCase() !== quote.toLowerCase() &&
    (await v2PairLive(cfg, factory, quote, base)) &&
    (await v2PairLive(cfg, factory, base, token))
  ) {
    route = [quoteSym, cfg.baseSymbol, sym];
  } else {
    return bad(`No liquid ${quoteSym} route to ${sym} on this chain - dividends would never pay out.`);
  }

  // ── permission gates (warnings) ──────────────────────────────────────────────────────
  const probe = DEAD_ADDR;
  const [restrict, blackA, blackB, frozen, white, canT, paused, sentinel] = await Promise.all([
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "detectTransferRestriction", args: [probe, probe, 0n] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "isBlackListed", args: [probe] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "isBlacklisted", args: [probe] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "isFrozen", args: [probe] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "isWhitelisted", args: [probe] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "canTransfer", args: [probe, probe, 0n] })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "paused" })),
    tryRead(() => readContract(wagmiConfig, { chainId: cfg.chainId, address: token, abi: gateProbeAbi, functionName: "zzProbeNotAFunction7f3a" })),
  ]);
  const warnings: string[] = [];
  if (sentinel !== undefined) {
    // A catch-all fallback answered a function that does not exist, so nothing below can be
    // trusted either way. Say that, rather than reporting a clean bill of health.
    warnings.push("This contract answers calls to functions it does not have, so its transfer rules could not be checked.");
  } else {
    if (restrict !== undefined || white !== undefined || canT !== undefined) {
      warnings.push("Transfers are permissioned - any holder who is not approved by the issuer will not be able to claim.");
    }
    if (blackA !== undefined || blackB !== undefined || frozen !== undefined) {
      warnings.push("The issuer can blacklist or freeze an individual address, which permanently blocks that holder's claims.");
    }
    if (paused !== undefined) warnings.push("The issuer can pause all transfers, which halts every claim while it lasts.");
  }
  return { ok: true, symbol: sym, decimals: dec, route, reason: "", warnings };
}

// =============================================================================
//                                  QUOTING
// =============================================================================
// Every trade used to be signed with minOut = 0, i.e. "fill me at any price" - free money
// for a sandwich bot on any chain with a public mempool. Everything below exists to put a
// real number in that slot.

/** The subset of getLaunch this file reads. The struct carries more; nothing else is used. */
type LaunchView = {
  mode: number;
  graduated: boolean;
  /** The venue is a Uniswap-v2 / PancakeSwap PAIR, not a v3 pool. Undefined on a pad
   *  deployed before the v2 graduation venue existed - see lib/padShape.ts. */
  gradV2?: boolean;
  pool: Address;
  quote: Address;
  virtualBase: bigint;
  virtualToken: bigint;
  baseTaxBps: number;
  /** The elevated anti-snipe rate this launch OPENED at, as the pad recorded it. Read here
   *  for one job only: to decide whether a `antiSnipe()` that did not come back is an ANSWER
   *  ("this launch never had a premium, so the base is the whole rate") or an OUTAGE ("there
   *  is a premium and we cannot see where it has decayed to"). See `creatorTaxBps`. */
  launchTaxBps: number;
  tickLower: number; // the seeded position's range - see swapLiquidity()
  tickUpper: number;
};

type DirectV2LaunchView = {
  quote: Address;
  pair: Address;
  baseTaxBps: number;
  launchTaxBps: number;
  launchTaxDuration: number;
  quoteSkimBps?: number;
};

/** Everything both the quote and the trade need, read once. */
type TradeCtx = {
  cfg: LaunchpadChain;
  token: Address;
  weth: Address;
  launchpad: Address;
  router: Address;
  st: LaunchView;
  onCurve: boolean;
  /** The launch graduated onto a v2 PAIR. Nothing on this path may touch `poolAbi` (a pair
   *  has no `slot0`) or `routerAbi` (LaunchRouter speaks v3's `swap`, which is a different
   *  selector) - see `v2Router`. */
  onPair: boolean;
  /** Pad v3.2 on a Uniswap-v4 chain: the launch trades in a v4 pool carrying PadFeeHook, through
   *  the pad's router (a PadV4Venue - same `buy`/`sell` as LaunchRouter). See lib/client/v4Venue.ts. */
  onV4: boolean;
  /** Pad v3.2 code (lib/client/padFee.ts): its tokens pay the platform fee ON-CHAIN on the pair / v4 pool. */
  v32: boolean;
  /** True for a token born in V2Launcher, rather than a core curve that later graduated
   *  onto a pair. Direct launches use V2DividendRouter so their configured quote skim can
   *  actually fund holders; graduated launches keep using the external periphery. */
  directV2: boolean;
  /** The CHAIN'S OWN v2 router (PancakeSwap on BSC), not ours. Set only when `onPair`.
   *  Trades on a graduated pair go through it and nothing else can carry them. */
  v2Router: Address;
  /** Our measured v2 path. Set only for a direct V2Launcher token. */
  dividendRouter: Address;
  /** A direct V2Launcher launch's buy-side dividend skim (undefined = unread / not direct). */
  quoteSkimBps?: number;
  spender: Address; // curve trades settle on the launchpad, pool trades on the router
  quote: Address;
  qdec: number; // decimals of the asset spent on a buy / received on a sell
  /** False when `qdec` is an ASSUMED 18 rather than a measured one - see quoteDecimalsInfo.
   *  Display may proceed on the assumption; a buy, whose input amount it multiplies, may not. */
  qdecMeasured: boolean;
};

/**
 * The chain's v2 periphery, kept to the two entry points a graduated launch needs.
 *
 * `swapExactTokensForTokensSupportingFeeOnTransferTokens` and NOT `swapExactTokensForTokens`,
 * and this is a hard requirement rather than a preference. A graduated curve token levies the
 * creator tax on the leg INTO the pair as well as out of it (`LaunchToken.v2Venue`, armed by
 * `Launchpad._graduateV2`), so the pair is paid LESS than the router quoted it. The plain
 * entry point computes the output from reserves, demands exactly that much back, and the pair
 * - which prices off its own realised balance - rejects the swap with `Pancake: K`. Every sell
 * through it reverts. `contracts/test/V2Launch.t.sol` asserts that revert deliberately,
 * because it is the proof the tax reached the pair's K check instead of being absorbed
 * somewhere upstream, and `contracts/test/BscGraduation.t.sol` drives the fee-on-transfer
 * variant against PancakeSwap's real router on a forked BNB Chain.
 *
 * `getAmountsOut` is the venue's OWN pricing, which is why it is asked instead of assumed:
 * PancakeSwap charges 25 bps and Uniswap v2 charges 30, and a quote hard-coded to either one
 * is wrong on half the chains this app serves.
 */
const v2RouterAbi = [
  {
    type: "function",
    name: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amountIn", type: "uint256" },
      { name: "amountOutMin", type: "uint256" },
      { name: "path", type: "address[]" },
      { name: "to", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "getAmountsOut",
    stateMutability: "view",
    inputs: [{ name: "amountIn", type: "uint256" }, { name: "path", type: "address[]" }],
    outputs: [{ name: "amounts", type: "uint256[]" }],
  },
] as const;


export interface TradeQuote {
  /** The number the venue's own minOut check is compared against - minOut derives from THIS.
   *  On EVERY venue that is the amount the trader actually walks away with, so it equals
   *  `receiveOut`: the curve's `buy()` returns its gross output but compares
   *  `tokensOut - tax` (Launchpad.sol:674), and both routers compare their own net. The two
   *  fields are kept separate because they are separate QUESTIONS, not because they differ. */
  expectedOut: bigint;
  /** What actually lands in the wallet. */
  receiveOut: bigint;
  /** Decimals of receiveOut/expectedOut: the token (18) on a buy, the quote on a sell. */
  outDecimals: number;
  /** The same trade at the headline price, with no fee, tax or book movement. */
  spotOut: bigint;
  /** How much worse the fill is than the headline price, fees and creator tax included. */
  impactBps: number;
  /** "sim" = an eth_call of the exact function that will run (authoritative).
   *  "est"  = derived from curve reserves / pool state because the wallet has not yet
   *           approved the input, so the real call cannot be simulated. Display only. */
  source: "sim" | "est";
  /** THE APP FEE (0.3%, lib/appFee.ts) on this trade, in the QUOTE asset's units (`appFeeDecimals`):
   *  off the INPUT on a buy (the venue trades the rest, and `expectedOut` is the quote of that rest),
   *  off the PROCEEDS on a sell (`receiveOut` is net of it; `expectedOut`, the venue's own check,
   *  is not). 0 on the pad's own curve, which takes the protocol fee in-contract. */
  appFee: bigint;
  appFeeBps: number;
  appFeeDecimals: number;
  /** The ON-CHAIN fees, a separate line from the app fee: the venue's platform fee charged on the
   *  quote leg (the pad's `tradeFeeBps` / the launch's own rate on the curve, the LaunchRouter's
   *  rate on a v3 pool; 0 where it is not on the quote leg) and the token's own levy on this leg
   *  (creator tax, plus the token-level platform fee on a pair / v3 buy / v4 leg). Display only. */
  onchainFeeBps: number;
  onchainLevyBps: number;
}

/** The app's fee rate on this venue: 0.3% on every venue EXCEPT the pad's own bonding curve,
 *  which already takes the protocol fee in-contract (the one exemption in lib/appFee.ts). */
export function appFeeBpsForVenue(onCurve: boolean): number {
  return onCurve ? 0 : APP_SWAP_FEE_BPS;
}

/** The venues that skip the app fee: always the pad's own curve; a pad v3.2 token on its v2 pair / v4 pool
 *  ONLY when NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN=1 (lib/onchainFeeFlag.ts). Default: the 0.3% app fee is
 *  charged there too, on top of the on-chain fee, each shown on its own line in the quote. */
function onchainFeeVenue(c: TradeCtx): boolean {
  return c.onCurve || (SKIP_APP_FEE_ONCHAIN && c.v32 && (c.onPair || c.onV4));
}

const feeRecipientAbi = [{ type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
const appFeeRecipientCache = new Map<string, Address>();
/**
 * Where the app fee goes: the operator's NEXT_PUBLIC_APP_FEE_RECIPIENT_EVM, else the trading pad's
 * own on-chain `feeRecipient()` (immutable: the platform treasury that already collects the
 * on-chain fee; for a direct-v2 token, its V2Launcher's). null when neither can be read: then NO
 * fee is charged (fail closed - a fee sent to a guessed address is unrecoverable).
 */
async function appFeeRecipient(c: TradeCtx): Promise<Address | null> {
  const override = appFeeRecipientEvmOverride();
  if (override) return getAddress(override);
  const src = c.directV2 ? (v2LauncherFor(c.cfg) as Address) : c.launchpad;
  if (!src || src === ZERO) return null;
  const key = `${c.cfg.chainId}:${src.toLowerCase()}`;
  const hit = appFeeRecipientCache.get(key);
  if (hit) return hit;
  try {
    const r = evmFeeRecipient((await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: src, abi: feeRecipientAbi, functionName: "feeRecipient" })) as string);
    if (!r) return null;
    const a = getAddress(r);
    appFeeRecipientCache.set(key, a);
    return a;
  } catch {
    return null;
  }
}

/**
 * Pay the app fee: one plain ERC-20 transfer of the quote asset to the fee wallet, simulated first,
 * sent AFTER the trade confirmed (a trade that fails or is rejected never costs a fee, and the fee
 * can never make the trade revert). A rejected or failed fee transfer does not undo the trade:
 * it comes back as `error` for the caller to show.
 */
async function payAppFee(guard: WalletWriteGuard, asset: Address, to: Address, amount: bigint): Promise<{ hash?: `0x${string}`; error?: string }> {
  if (amount <= 0n) return {};
  try {
    const { chainId, account } = guard.binding;
    const request = { ...guard.binding, address: asset, abi: fullErc20Abi, functionName: "transfer" as const, args: [to, amount] as const };
    await simulateContract(wagmiConfig, request);
    const hash = await guard.run(bound => writeContract(wagmiConfig, { ...request, ...bound }));
    assertWriteReceipt(await wait(chainId, hash), hash, account, asset);
    return { hash };
  } catch (e: any) {
    return { error: e?.shortMessage ?? e?.message ?? "the fee transfer was not sent" };
  }
}

/** A trade carried by PadFeeRouter (lib/feeRouter.ts): the router (live rate), its entry-point family,
 *  and the addresses its first arguments name. null = today's path. */
type FeeRoute = { router: LiveFeeRouter; venue: FeeRouterVenue; targets: FeeRouteTargets };

/** `src.feeRecipient()` on chain, ignoring the operator override (cached with the app-fee wallet). */
async function onchainFeeRecipientOf(chainId: number, src: string | undefined | null): Promise<Address | null> {
  if (!src || !/^0x[0-9a-fA-F]{40}$/.test(src) || /^0x0{40}$/i.test(src)) return null;
  const key = `${chainId}:${src.toLowerCase()}`;
  const hit = appFeeRecipientCache.get(key);
  if (hit) return hit;
  try {
    const r = evmFeeRecipient((await readContract(wagmiConfig, { chainId, address: src as Address, abi: feeRecipientAbi, functionName: "feeRecipient" })) as string);
    if (!r) return null;
    const a = getAddress(r);
    appFeeRecipientCache.set(key, a);
    return a;
  } catch {
    return null;
  }
}

const v2RouterFactoryAbi = [{ type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }] as const;
/** The router's v2Buy/v2Sell swap THE pair `router.factory().getPair(token, quote)`: it must be this
 *  launch's pair, never another fork's pair for the same two assets. */
async function v2PairIsOurs(c: TradeCtx): Promise<boolean> {
  if (!c.v2Router || c.v2Router === ZERO || !c.st.pool || c.st.pool === ZERO) return false;
  const factory = (await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.v2Router, abi: v2RouterFactoryAbi, functionName: "factory" })) as Address;
  const pair = (await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: factory, abi: v2FactoryAbi, functionName: "getPair", args: [c.token, c.quote] })) as Address;
  return !!pair && pair !== ZERO && getAddress(pair) === getAddress(c.st.pool);
}

/** The PadFeeRouter route for this trade, or null (no router configured / no bytecode / a recipient
 *  that is not the platform's / a pair the router would not hit / any read failing): today's path. */
async function feeRouteFor(c: TradeCtx, side: "buy" | "sell"): Promise<FeeRoute | null> {
  const venue = feeRouterVenue({ onCurve: c.onCurve, onPair: c.onPair, onV4: c.onV4, v32: c.v32, directV2: c.directV2, quoteSkimBps: c.quoteSkimBps, skipOnchain: SKIP_APP_FEE_ONCHAIN }, side);
  if (!venue) return null;
  try {
    const at = await feeRouterCandidate(c.cfg, venue, c.directV2 ? null : c.router);
    if (!at) return null;
    const router = await readFeeRouter(c.cfg.chainId, at);
    if (!router) return null;
    const src = c.directV2 ? v2LauncherFor(c.cfg) : c.launchpad;
    const accepted = [appFeeRecipientEvmOverride(), await onchainFeeRecipientOf(c.cfg.chainId, src), await onchainFeeRecipientOf(c.cfg.chainId, c.cfg.contracts.launchpad)];
    if (!feeRouterUsable(router, accepted)) return null;
    if (venue === "v2" && !(await v2PairIsOurs(c))) return null;
    return { router, venue, targets: { pad: c.launchpad, venue: c.router, v2Router: c.v2Router, token: c.token, quote: c.quote } };
  } catch {
    return null;
  }
}

/** eth_call the router entry point with min-out 0: the NET the recipient gets (every entry point
 *  returns what lands after the app fee, tax and on-chain fees). Needs the wallet funded + approved. */
async function simulateFeeRoute(c: TradeCtx, route: FeeRoute, side: "buy" | "sell", amountIn: bigint, owner: Address, dl: bigint): Promise<bigint> {
  const sim = await simulateContract(wagmiConfig, {
    chainId: c.cfg.chainId, address: route.router.at, abi: PAD_FEE_ROUTER_ABI, account: owner,
    functionName: feeRouterFn(route.venue, side) as never,
    args: feeRouterArgs(route.venue, route.targets, amountIn, 0n, owner, dl) as never,
  });
  return sim.result as unknown as bigint;
}

// decimals() is immutable, so one read per quote asset for the life of the tab.
const decimalsCache = new Map<string, number>();
/**
 * The quote asset's scale, PLUS whether that number was measured.
 *
 * The two answers are separated for the same reason `prices.ts` separates `quoteUsdInfo`
 * from `quoteUsd`: an assumed 18 is fine in a label and is NOT fine in `parseUnits(amount,
 * qdec)`, which is the multiplier on the sum a user is about to sign. On a 6-decimal quote
 * an assumed 18 turns a typed "100" into 100,000,000,000,000 raw units - 1e12x - and the
 * only thing that catches it is the wallet running out of balance. A holder large enough not
 * to run out signs the whole thing.
 *
 * `measured` is false only for a quote this deployment does not list AND whose on-chain
 * `decimals()` did not come back. Display continues on the assumption and says so; the buy
 * leg of `tradeClient` refuses, which is `kycPayments.ts`'s rule ("a price we cannot read
 * live is an outage, not a number") applied to a scale instead of a price.
 */
async function quoteDecimalsInfo(cfg: LaunchpadChain, quote: Address): Promise<{ decimals: number; measured: boolean }> {
  // The quote comes from the CHAIN (getLaunch), so don't trust the static UI table for
  // its decimals - a mismatch (e.g. a 6-dp stable treated as 18-dp) mis-scales the trade
  // by 10^12. The table is matched BY ADDRESS, so a hit is the deployment's own statement
  // about that exact asset; anything else is read on-chain.
  const table = quotesFor(cfg).find((q) => q.address.toLowerCase() === quote.toLowerCase())?.decimals;
  if (table !== undefined) return { decimals: table, measured: true };
  const key = `${cfg.chainId}:${quote.toLowerCase()}`;
  const hit = decimalsCache.get(key);
  if (hit !== undefined) return { decimals: hit, measured: true };
  try {
    const d = Number(await readContract(wagmiConfig, { chainId: cfg.chainId, address: quote, abi: erc20Abi, functionName: "decimals" }));
    decimalsCache.set(key, d); // only cache a real answer - an assumed 18 must not stick
    return { decimals: d, measured: true };
  } catch {
    return { decimals: 18, measured: false };
  }
}

// tradeFeeBps has no setter on the launchpad, so it is fixed per deployment.
const platformFeeCache = new Map<number, bigint>();
async function platformFeeBps(c: TradeCtx): Promise<bigint> {
  // Direct v2 charges its platform fee inside the token levy, which `tokenLevyBps` reads.
  // There is no quote-side Launchpad fee on this route (and BNB testnet deliberately has no
  // core launchpad address at all), so asking `tradeFeeBps()` here would be both wrong and an
  // invalid-address failure on the chain dedicated to rehearsing this venue.
  if (c.directV2) return 0n;
  // Pad v3.2: a CURVE trade pays the launch's own rate (its token's lower-only platformFeeBps),
  // not the pad-level number - see lib/client/padFee.ts. v3.1 pads fall back to tradeFeeBps there.
  if (c.onCurve) return curveFeeBps(c.cfg.chainId, c.launchpad, c.token);
  const hit = platformFeeCache.get(c.cfg.chainId);
  if (hit !== undefined) return hit;
  const v = BigInt(await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.launchpad, abi: launchpadAbi, functionName: "tradeFeeBps" }));
  platformFeeCache.set(c.cfg.chainId, v);
  return v;
}

/** The rate, and whether it was MEASURED. See `creatorTaxBps`. */
type LiveTax = { bps: bigint; measured: boolean };

/**
 * THE CREATOR TAX IN FORCE RIGHT NOW, AND WHETHER THE CHAIN ACTUALLY SAID SO.
 *
 * Never cached: the anti-snipe window is exactly the period where the rate changes minute to
 * minute, and that is when it matters most.
 *
 * This used to be the read path's own defect, one layer down. `catch { return base }` is the
 * shape `lib/unread.ts` was written about - a failed read handed back as a fully-formed
 * number that nothing downstream can tell from an answer - and here the number is an input to
 * `minOut`. It fails CLOSED (the tax is understated, so `out` is overstated, so `minOut` is
 * too high), which is why it is not a fund loss; it is a CERTAIN revert, paid for in the
 * user's gas, on exactly the launches where trading is busiest. Measured on a launch charging
 * the pad's 3000 bps ceiling over a 200 bps base, on a 0.05 quote curve buy at the 2% default:
 * the pad pays and checks against 16,906,562,576,238,106,855,330,569, and a `minOut` derived
 * from the base rate is 23,195,803,854,598,682,605,513,541 - over by 6.29e24 wei, so
 * `Slippage()`, every time. contracts/script/prove-write-path.mjs section 7 signs it.
 *
 * ABSENT IS NOT UNREAD, which is `kv.ts`'s distinction applied to a contract read, and the
 * LAUNCH RECORD is what draws the line. `LaunchToken.currentTaxBps` opens with
 * `if (launchTaxBps <= base) return base;`, so a launch the pad recorded with no premium has
 * one possible live rate for its whole life and the base IS the answer - which is also every
 * token minted before `antiSnipe()` existed, since a pad without the view is a pad that
 * recorded `launchTaxBps = 0`. A launch that DOES carry a premium is the other case: the base
 * is a lower bound, the ceiling is `launchTaxBps`, and nothing off-chain can say where between
 * them the two decay axes have got to. `measured: false` says so, and `bindingOut` refuses.
 *
 * The ceiling is deliberately NOT substituted for the missing rate. It would make `minOut`
 * clear every time - by handing a sandwich up to 30% of room, which is the same hole a
 * `minOut` of 0 is, wearing a number.
 */
async function creatorTaxBps(c: TradeCtx): Promise<LiveTax> {
  try {
    const s = (await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.token, abi: antiSnipeAbi, functionName: "antiSnipe" })) as readonly [number, number, number, bigint, bigint];
    return { bps: BigInt(s[0]), measured: true };
  } catch {
    const base = BigInt(c.st.baseTaxBps);
    // No premium on record -> the base is the token's own answer, not a guess.
    return { bps: base, measured: BigInt(c.st.launchTaxBps ?? 0) <= base };
  }
}

/**
 * THE WHOLE LEVY ON A TAXED DEX LEG: creator tax PLUS the token's own platform fee.
 *
 * `LaunchToken._levy` takes TWO cuts and `creatorTaxBps` above reports ONE. On the curve that
 * is right - the pad charges its fee in the QUOTE and the token's transfer hook is dormant
 * until a venue is named - but on a v2 pair, and on a v3 BUY, the token takes both off the leg
 * in flight, and a quote that nets only the first over-states what the counterparty is credited
 * by `platformFeeBps`. `minOut` then sits above the true fill by that margin and is unreachable
 * at any tolerance below it: INSUFFICIENT_OUTPUT_AMOUNT / "slippage", every time, on the user's
 * gas. `contracts/test/BscGraduation.t.sol` signs both halves on PancakeSwap's real router.
 *
 * `totalFeeBps()` is asked for rather than the two summed here, because the sum is exactly what
 * a caller forgets. Never cached, for the reason `creatorTaxBps` is not: the anti-snipe window
 * is when the rate moves and when it matters most.
 *
 * ABSENT IS NOT UNREAD, decided the same way and for the same reason as `creatorTaxBps`. A
 * token without this view predates the token-level platform fee, so it charges none and its
 * base tax IS the whole levy; a token that carries a premium but could not be read is the case
 * nothing off-chain can answer, and `measured: false` says so rather than guessing.
 */
async function tokenLevyBps(c: TradeCtx): Promise<LiveTax> {
  try {
    const v = await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.token, abi: totalFeeAbi, functionName: "totalFeeBps" });
    return { bps: BigInt(v as number | bigint), measured: true };
  } catch {
    const base = BigInt(c.st.baseTaxBps);
    return { bps: base, measured: BigInt(c.st.launchTaxBps ?? 0) <= base };
  }
}

/**
 * The rate THIS leg is netted by, which is not one number across the four venues. Resolved in
 * one place so a call site cannot pick the wrong one, which is how this was got wrong before.
 *
 *   CURVE (both sides)  `currentTaxBps`. `Launchpad.buy/sell` charge `tradeFeeBps` on the
 *                       QUOTE (already handled as `feeBps`) and `_effectiveTax` in tokens; the
 *                       token's hook is inert because `pair` is still zero. Adding the token's
 *                       platform fee here would net a fee that is not charged on this route.
 *   V2 PAIR (both)      `totalFeeBps`. `LaunchToken._update` levies any leg with the pair on
 *                       one end, and it levies BOTH cuts.
 *   V3 BUY              `totalFeeBps`. The pool pays the buyer DIRECTLY (`LaunchRouter.buy`
 *                       passes `to` as the swap recipient), so `from == pair` and the token
 *                       takes both cuts out of the tokens the wallet receives.
 *   V3 SELL             `currentTaxBps`. The token cannot levy this leg at all - the router is
 *                       tax-exempt and `v2Venue` is false - so `LaunchRouter.sell` skims it by
 *                       hand, and it skims `platformFeeBps` off the QUOTE (already handled as
 *                       `feeBps`) and then `ILaunchToken(token).currentTaxBps()`. Netting the
 *                       total here would double-count the platform fee on this one leg.
 */
async function legLevyBps(c: TradeCtx, side: "buy" | "sell"): Promise<LiveTax> {
  if (c.onCurve) return creatorTaxBps(c);
  if (c.onPair) return tokenLevyBps(c);
  return side === "buy" ? tokenLevyBps(c) : creatorTaxBps(c);
}

/** Said by BOTH signers, byte for byte - see the same constant in lib/server/actions.ts. */
export const UNREAD_TAX_REFUSAL =
  "Could not read this launch's live creator tax, and this launch has an elevated one - pricing the trade off the base rate would revert it and cost you the gas, so it was not sent. Try again in a moment.";

/** The pad ABI per pad lives in lib/client/tokenPad.ts (`padAbiAt`): a token is read against
 *  the pad that launched it, and replaced pads may answer `getLaunch` one word narrower. */
async function tradeContext(chainKey: string, tokenAddr: string): Promise<TradeCtx> {
  const cfg = getChain(chainKey);
  const token = getAddress(tokenAddr) as Address;
  const weth = cfg.contracts.weth as Address;
  const directLauncher = v2LauncherFor(cfg);

  // Ask the direct venue first. An unknown address returns ZERO rather than reverting, so
  // the normal core-pad path still costs only one cheap view. This branch is load-bearing on
  // BNB testnet, where direct v2 is the only launch venue and the core launchpad is blank.
  if (directLauncher) {
    const pair = (await readContract(wagmiConfig, {
      chainId: cfg.chainId,
      address: directLauncher as Address,
      abi: v2LauncherAbi,
      functionName: "pairOf",
      args: [token],
    })) as Address;
    if (pair && pair !== ZERO) {
      const L = (await readContract(wagmiConfig, {
        chainId: cfg.chainId,
        address: directLauncher as Address,
        abi: v2LauncherAbi,
        functionName: "getLaunch",
        args: [token],
      })) as DirectV2LaunchView;
      if (getAddress(L.pair) !== getAddress(pair)) throw new Error("This v2 launch's pair records disagree - trading is disabled.");
      const v2Router = (cfg.contracts.v2Router ?? "") as Address;
      const dividendRouter = v2DividendRouterFor(cfg) as Address;
      if (!v2Router || !dividendRouter) {
        throw new Error(`The complete ${v2DexName(cfg)} v2 trade path is not configured for ${cfg.label}.`);
      }
      const st: LaunchView = {
        mode: 2,
        graduated: true,
        gradV2: true,
        pool: getAddress(pair),
        quote: getAddress(L.quote),
        virtualBase: 0n,
        virtualToken: 0n,
        baseTaxBps: Number(L.baseTaxBps),
        launchTaxBps: Number(L.launchTaxBps),
        tickLower: 0,
        tickUpper: 0,
      };
      const quote = getAddress(L.quote);
      return {
        cfg, token, weth,
        launchpad: ZERO,
        router: ZERO,
        st,
        onCurve: false,
        onPair: true,
        onV4: false,
        v32: false,
        directV2: true,
        v2Router,
        dividendRouter,
        quoteSkimBps: L.quoteSkimBps === undefined ? undefined : Number(L.quoteSkimBps),
        spender: dividendRouter,
        quote,
        ...(await quoteDecimalsInfo(cfg, quote).then((d) => ({ qdec: d.decimals, qdecMeasured: d.measured }))),
      };
    }
  }

  if (!cfg.contracts.launchpad) throw new Error(`This address is not a launch on ${cfg.label}.`);
  // THE PAD THAT LAUNCHED THIS TOKEN, with ITS router - not the chain's current pair. A pad a
  // redeploy replaced still owns its tokens, and its router is the only one that recognises
  // their pools (`LaunchRouter` asks its own pad `poolOf`). Resolving every token against the
  // current pad sent trades of every earlier launch to a router that reverts.
  const owner = await tokenPad(cfg, token);
  if (!owner) throw new Error(`This address is not a launch on ${cfg.label}.`);
  const launchpad = owner.wiring.pad;
  const padRouter = owner.wiring.router;
  const st = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: launchpad, abi: owner.abi as any, functionName: "getLaunch", args: [token] })) as LaunchView;
  const onCurve = st.mode === 1 && !st.graduated;
  // A graduated curve on a v2 chain lives in a PAIR. Both of the app's other venues would
  // execute against it and fail: `LaunchRouter._venue` accepts it (the pad's `poolOf` and the
  // token's `pair` do agree - they are set together at graduation) and then calls v3's
  // `swap(address,bool,int256,uint160,bytes)` on a contract whose `swap` takes four different
  // arguments, so the trade reverts on a selector mismatch; and the on-screen quote asks the
  // "pool" for `slot0()`, which a pair does not have. Both were live before this branch.
  // Pad v3.2 on a Uniswap-v4 chain: the launch's `pool` is the PadFeeHook its router (a PadV4Venue)
  // serves - for a graduated curve AND a direct launch. Asked only off the curve.
  const v4Hook = onCurve ? null : await venueHookOf(cfg.chainId, padRouter);
  const onV4 = !!v4Hook && !!st.pool && getAddress(st.pool) === getAddress(v4Hook);
  const onPair = !onCurve && st.gradV2 === true && !onV4;
  const v2Router = (onPair ? (cfg.contracts.v2Router ?? "") : "") as Address;
  if (onPair && !v2Router) {
    // Refused rather than routed somewhere else: there is no second venue for this token, and
    // signing anything against the wrong one costs the user gas for a certain revert.
    throw new Error(
      `This token graduated onto ${v2DexName(cfg)}, and no ${v2DexName(cfg)} router is configured for ${cfg.label} - trading it here is disabled until one is.`,
    );
  }
  const quote = (st.quote && st.quote !== ZERO ? st.quote : weth) as Address;
  return {
    cfg, token, weth, launchpad,
    router: padRouter,
    st, onCurve, onPair, onV4, v32: (await padV32(cfg.chainId, launchpad)).v32, directV2: false, v2Router, dividendRouter: ZERO,
    spender: onCurve ? launchpad : onPair ? v2Router : padRouter,
    quote,
    ...(await quoteDecimalsInfo(cfg, quote).then((d) => ({ qdec: d.decimals, qdecMeasured: d.measured }))),
  };
}

/** The path a single-hop trade takes through the pair. */
const v2Path = (c: TradeCtx, side: "buy" | "sell"): readonly Address[] =>
  side === "buy" ? [c.quote, c.token] : [c.token, c.quote];

/**
 * What the PAIR will pay out for `amountIn` of the path's first asset, priced by the venue's
 * own `getAmountsOut`. Pre-tax on both sides; the caller applies the token's levy to whichever
 * leg carries it.
 */
async function v2AmountOut(c: TradeCtx, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  if (amountIn <= 0n) return 0n;
  const amounts = (await readContract(wagmiConfig, {
    chainId: c.cfg.chainId,
    address: c.v2Router,
    abi: v2RouterAbi,
    functionName: "getAmountsOut",
    args: [amountIn, v2Path(c, side) as Address[]],
  })) as readonly bigint[];
  return amounts[amounts.length - 1] ?? 0n;
}

/**
 * The trade as the chain will settle it, on a graduated v2 pair. EXACT rather than estimated,
 * which is the one thing this venue has over v3 here: a pair is a single constant-product
 * curve with no ticks to walk off, so `getAmountsOut` of the input the pair ACTUALLY receives
 * is the output it will ACTUALLY pay, to the wei, at this block.
 *
 * The levy is what makes the two sides asymmetric, and getting it backwards is the failure R1
 * is about:
 *   • SELL - the levy is taken on the way IN, so the pair is credited `amountIn` net of it and
 *     prices off that. Quoting the gross over-states the fill by the rate, and a user's 2%
 *     slippage tolerance cannot absorb a 6% levy: every sell reverts at their own minOut,
 *     which reads as "the app is broken", not "the tax is 6%".
 *   • BUY - the pair pays the full amount and the levy is taken out of the transfer to the
 *     buyer, so the pair's own quote is the GROSS and the wallet sees it net.
 *
 * `taxBps` IS `totalFeeBps()` ON THIS VENUE - creator tax AND `platformFeeBps`, both of which
 * `LaunchToken._levy` takes off any leg with the pair on one end. Passing `currentTaxBps()`
 * here is the same class of error as putting the levy on the wrong leg, and it fails the same
 * way: `minOut` above the true fill by the platform fee, unreachable at any tolerance below it.
 * `legLevyBps` is the only caller and it resolves this case; do not compute a rate here.
 *
 * The rate can only fall between quote and execution - both anti-snipe axes decay and neither
 * runs backwards, and `platformFeeBps` is one-shot per token so it cannot move at all - which
 * makes a minOut derived from the rate now only ever easier to clear later, never harder.
 */
async function v2Quote(c: TradeCtx, side: "buy" | "sell", amt: bigint, taxBps: bigint): Promise<Est> {
  const reservesP = readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.st.pool, abi: v2PairAbi, functionName: "getReserves" }) as Promise<readonly [bigint, bigint, number]>;
  const token0P = readContract(wagmiConfig, { chainId: c.cfg.chainId, address: c.st.pool, abi: v2PairAbi, functionName: "token0" }) as Promise<Address>;
  const [reserves, token0] = [await reservesP, await token0P];
  const tokenIsT0 = getAddress(token0) === getAddress(c.token);
  const rToken = tokenIsT0 ? reserves[0] : reserves[1];
  const rQuote = tokenIsT0 ? reserves[1] : reserves[0];
  if (rToken <= 0n || rQuote <= 0n) throw new Error("This pair has no liquidity to trade against yet.");

  if (side === "buy") {
    // A direct launch may skim part of the incoming quote for holders before the swap. Ask
    // that router for the pool's gross output after the exact skim; `getAmountsOut(amt)`
    // would price money that never reaches the pair and set an unreachable minOut.
    const gross = c.directV2
      ? ((await readContract(wagmiConfig, {
          chainId: c.cfg.chainId,
          address: c.dividendRouter,
          abi: v2DividendRouterAbi,
          functionName: "previewBuy",
          args: [c.token, amt],
        })) as readonly [bigint, bigint, bigint])[2]
      : await v2AmountOut(c, "buy", amt);
    if (gross <= 0n) throw new Error("That amount is too small to move this pair.");
    const out = v2BuyReceived(gross, taxBps); // the levy comes off the pair's payout, not the input
    return { expectedOut: out, receiveOut: out, spotOut: (amt * rToken) / rQuote };
  }
  const out = await v2AmountOut(c, "sell", v2SellPairInput(amt, taxBps)); // the pair is credited the NET
  if (out <= 0n) throw new Error("That amount is too small to move this pair.");
  return { expectedOut: out, receiveOut: out, spotOut: (amt * rQuote) / rToken };
}

/**
 * eth_call the exact function that will be signed, with minOut 0, and take its return
 * value as the quote. This is the only quote that prices EVERYTHING the way the chain
 * will - platform fee, pool fee, creator tax, the anti-snipe window, the supply clamp on
 * the graduating buy - because it is the same bytecode. It needs the wallet to already
 * hold and approve the input, which is why trades quote after ensureQuote/ensureApproval.
 */
async function simulateOut(c: TradeCtx, side: "buy" | "sell", amt: bigint, owner: Address, taxBps: bigint): Promise<bigint> {
  const dl = deadline();
  const chainId = c.cfg.chainId;
  if (c.directV2) {
    const sim = side === "buy"
      ? await simulateContract(wagmiConfig, {
          chainId, address: c.dividendRouter, abi: v2DividendRouterAbi, functionName: "buy",
          args: [c.token, amt, 0n, owner, dl], account: owner,
        })
      : await simulateContract(wagmiConfig, {
          chainId, address: c.dividendRouter, abi: v2DividendRouterAbi, functionName: "sell",
          args: [c.token, amt, 0n, owner, dl], account: owner,
        });
    return sim.result as bigint;
  }
  if (c.onCurve) {
    const sim = side === "buy"
      ? await simulateContract(wagmiConfig, { chainId, address: c.launchpad, abi: launchpadAbi, functionName: "buy", args: [c.token, amt, 0n, dl], account: owner })
      : await simulateContract(wagmiConfig, { chainId, address: c.launchpad, abi: launchpadAbi, functionName: "sell", args: [c.token, amt, 0n, dl], account: owner });
    return sim.result as bigint;
  }
  if (c.onPair) {
    // The fee-on-transfer entry point returns NOTHING - it measures the recipient's balance
    // delta internally and keeps it - so there is no return value to take as the quote. Both
    // halves of the v3 path's guarantee are still delivered, just by two calls instead of one:
    // the simulation proves the exact transaction that is about to be signed executes against
    // this block's state, and `v2Quote` supplies the number, which on a single pair is not an
    // estimate at all (see its note). A revert here propagates, exactly as on the other paths,
    // so `bindingOut` still refuses to sign anything it could not price.
    await simulateContract(wagmiConfig, {
      chainId, address: c.v2Router, abi: v2RouterAbi,
      functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
      args: [amt, 0n, v2Path(c, side) as Address[], owner, dl], account: owner,
    });
    return (await v2Quote(c, side, amt, taxBps)).expectedOut;
  }
  const sim = side === "buy"
    ? await simulateContract(wagmiConfig, { chainId, address: c.router, abi: routerAbi, functionName: "buy", args: [c.token, amt, 0n, owner, dl], account: owner })
    : await simulateContract(wagmiConfig, { chainId, address: c.router, abi: routerAbi, functionName: "sell", args: [c.token, amt, 0n, owner, dl], account: owner });
  return sim.result as bigint;
}

/** Send a direct-v2 trade with headroom over eth_estimateGas.
 *
 * On a fork of the deployed Sepolia stack, the first dividend-router buy executed every
 * state transition successfully during estimation but a wallet transaction sent with that
 * exact estimate exhausted gas inside the pair. Repeating the identical call with a larger
 * limit passed. The estimate is a lower bound on this route, not a safe limit, so both legs
 * get 50% plus a small fixed cushion. This changes only the limit, never the fee actually
 * paid: unused gas is not charged. */
async function writeDirectV2(
  c: TradeCtx,
  side: "buy" | "sell",
  amt: bigint,
  minOut: bigint,
  owner: Address,
  dl: bigint,
  guard: WalletWriteGuard,
  assertFresh: () => void,
): Promise<`0x${string}`> {
  const functionName = side;
  const args = [c.token, amt, minOut, owner, dl] as const;
  const data = encodeFunctionData({ abi: v2DividendRouterAbi, functionName, args });
  const estimate = await estimateGas(wagmiConfig, {
    chainId: c.cfg.chainId,
    account: owner,
    to: c.dividendRouter,
    data,
  });
  const gas = estimate + estimate / 2n + 25_000n;
  return guard.run(bound => { assertFresh(); return writeContract(wagmiConfig, {
    ...bound,
    address: c.dividendRouter,
    abi: v2DividendRouterAbi,
    functionName,
    args,
    gas,
  }); });
}

/**
 * Uniswap-v3 exact-input inside ONE liquidity range, in bigint (SqrtPriceMath, floored).
 * A launch pool holds a single position, so this is exact until a swap walks off the end
 * of that range - past there it OVER-states the output, which is precisely why it may
 * only ever feed the on-screen estimate and never a minOut.
 */
function v3ExactIn(sqrtP: bigint, liq: bigint, amountIn: bigint, zeroForOne: boolean, feePpm: bigint): bigint {
  if (liq <= 0n || sqrtP <= 0n || amountIn <= 0n) return 0n;
  const inNet = (amountIn * (1_000_000n - feePpm)) / 1_000_000n;
  if (inNet <= 0n) return 0n;
  if (zeroForOne) {
    // token0 in, token1 out: the sqrt price falls.
    const num = liq * Q96;
    const next = (num * sqrtP) / (num + inNet * sqrtP);
    return (liq * (sqrtP - next)) / Q96;
  }
  // token1 in, token0 out: the sqrt price rises.
  const next = sqrtP + (inNet * Q96) / liq;
  if (next <= sqrtP) return 0n;
  return (liq * Q96 * (next - sqrtP)) / (next * sqrtP);
}

/**
 * The liquidity a swap will actually meet. pool.liquidity() only counts the tick range the
 * price is standing in, and a single-sided launch parks its whole position just off the
 * spot price - so on a pool nobody has traded yet it reads 0. Pricing off the bare spot
 * price there over-stated a 100 USDC buy by 100x (more tokens than the supply). A v3 swap
 * walks to the position's boundary at no cost and then trades inside it, so fall back to
 * that position's own liquidity, read off the boundary tick the swap travels toward.
 * Starting the closed form at spot instead of at the boundary leaves an error the size of
 * the gap between the two, measured at ~0.1% against a real simulation.
 */
async function swapLiquidity(c: TradeCtx, pool: Address, active: bigint, tick: number, zeroForOne: boolean): Promise<bigint> {
  if (active > 0n) return active;
  // Outside its range a single position is reachable from ONE side only: a swap pushing
  // the price further away from it meets nothing at all.
  const reachable = zeroForOne ? tick > c.st.tickLower : tick < c.st.tickUpper;
  if (!reachable) throw new Error("This pool has no liquidity on that side of the price yet.");
  const boundary = zeroForOne ? c.st.tickUpper : c.st.tickLower;
  const t = (await readContract(wagmiConfig, { chainId: c.cfg.chainId, address: pool, abi: poolAbi, functionName: "ticks", args: [boundary] })) as readonly unknown[];
  const gross = t[0] as bigint; // liquidityGross, which for a one-position pool IS the position
  if (gross <= 0n) throw new Error("This pool has no liquidity to trade against yet.");
  return gross;
}

type Est = { expectedOut: bigint; receiveOut: bigint; spotOut: bigint };

/**
 * The fallback quote, used for the live preview before the wallet has an allowance (and
 * for the spot reference the impact figure divides by, which no simulation returns).
 * Exact on the curve; a single-range approximation on a pool.
 *
 * TWO DIFFERENT FEE LEVERS ARRIVE HERE AND THEY ARE NOT INTERCHANGEABLE.
 *   `feeBps` is the PAD's `tradeFeeBps` - charged on the QUOTE side by `Launchpad.buy/sell` and
 *            by `LaunchRouter`, and charged by nothing at all on a Pancake-router trade.
 *   `taxBps` is what the TOKEN takes out of the leg in flight, already resolved for this venue
 *            and side by `legLevyBps`: `totalFeeBps()` where the token levies both cuts (v2
 *            pair either way, v3 buy) and `currentTaxBps()` where something else charges the
 *            platform's half (the curve, the v3 sell). Do not add `platformFeeBps` to it here.
 */
async function estimateOut(c: TradeCtx, side: "buy" | "sell", amt: bigint, feeBps: bigint, taxBps: bigint, display = false): Promise<Est> {
  if (c.onCurve) {
    const vb = c.st.virtualBase;
    const vt = c.st.virtualToken;
    if (vb <= 0n || vt <= 0n) throw new Error("This curve has no reserves to price against.");
    const k = vb * vt;
    if (side === "buy") {
      const effIn = amt - (amt * feeBps) / 10000n; // platform fee comes off the input first
      let tokensOut = effIn > 0n ? vt - k / (vb + effIn) : 0n;
      const remaining = CURVE_SUPPLY - (CURVE_VIRTUAL_TOKEN - vt);
      if (tokensOut > remaining) tokensOut = remaining; // the graduating buy is clamped
      // The curve checks minTokensOut against what the buyer WALKS AWAY WITH, i.e. after the
      // creator tax (`tokensOut - tax >= minTokensOut`, Launchpad.sol:674) - even though
      // `buy()` RETURNS the gross. So the netted figure is both what the wallet sees and what
      // the guard is measured against; see bindingOut for why that distinction costs money.
      const net = tokensOut - (tokensOut * taxBps) / 10000n;
      return { expectedOut: net, receiveOut: net, spotOut: (amt * vt) / vb };
    }
    const newVt = vt + amt;
    const newVb = (k + newVt - 1n) / newVt; // ceilDiv, matching how the contract rounds
    const gross = vb > newVb ? vb - newVb : 0n;
    // Slight over-estimate of the haircut: the curve decays its tax on the time axis
    // alone, while antiSnipe() reports the higher of time and sales. Display only.
    const out = gross - (gross * feeBps) / 10000n - (gross * taxBps) / 10000n;
    return { expectedOut: out, receiveOut: out, spotOut: (amt * vb) / vt };
  }

  const pool = c.st.pool;
  if (!pool || pool === ZERO) throw new Error("This token has no pool to trade against yet.");
  // A graduated v2 launch is priced by the pair, not by the v3 code below: the very first
  // read there is `slot0()`, which a pair does not implement, so this branch is what stands
  // between a graduated BSC token and a preview that only ever says "could not price".
  //
  // `feeBps` is deliberately unused here, and it does NOT mean the platform earns nothing on
  // this route - it means the platform's cut is not on the quote side. `feeBps` is the PAD's
  // `tradeFeeBps`, charged by `Launchpad`/`LaunchRouter`, and neither contract is in the path
  // of a Pancake router trade. The platform is paid on this route by the TOKEN, out of the leg
  // in flight, which is why it is already inside `taxBps` here: `legLevyBps` resolves the pair
  // case to `totalFeeBps()`. Adding `feeBps` on top would charge it twice.
  if (c.onPair) return v2Quote(c, side, amt, taxBps);
  if (c.onV4) {
    // Uniswap's V4Quoter runs the pool AND the fee hook, so this is already net of the platform fee
    // and the creator tax (no `feeBps`/`taxBps` to apply). Spot: a 1/1000 probe scaled up and grossed
    // back up by the hook's rate, so the impact figure measures the book, not the fee.
    const tin = side === "buy" ? c.quote : c.token;
    const out = await v4ExactInQuote(c.cfg.chainId, c.router, c.token, tin, amt);
    const probe = amt / 1000n > 0n ? amt / 1000n : amt;
    const small = await v4ExactInQuote(c.cfg.chainId, c.router, c.token, tin, probe);
    const fee = await v4FeeBps(c.cfg.chainId, c.st.pool as Address, c.token);
    const tot = BigInt(fee.platform + fee.creator);
    const spot = tot < 10000n ? ((small * (amt / probe)) * 10000n) / (10000n - tot) : small * (amt / probe);
    return { expectedOut: out, receiveOut: out, spotOut: spot };
  }
  const readPool = () => Promise.all([
    readContract(wagmiConfig, { chainId: c.cfg.chainId, address: pool, abi: poolAbi, functionName: "slot0" }) as Promise<readonly unknown[]>,
    readContract(wagmiConfig, { chainId: c.cfg.chainId, address: pool, abi: poolAbi, functionName: "token0" }) as Promise<Address>,
    readContract(wagmiConfig, { chainId: c.cfg.chainId, address: pool, abi: poolAbi, functionName: "liquidity" }) as Promise<bigint>,
    // Ask the POOL its fee, never cfg.feeTier. Graduation walks candidate fee tiers when the
    // launch tier has been tampered with, so a migrated token trades on a tier the deploy-time
    // config does not name, and pricing it at the config tier misstates the quote and the
    // impact. Same trap LaunchRouter fell into on the pool address itself.
    readContract(wagmiConfig, { chainId: c.cfg.chainId, address: pool, abi: poolAbi, functionName: "fee" }) as Promise<number>,
  ] as const);
  const [slot0, token0, active, poolFeeRaw] = await (display ? cachedRead(ckey(c, "pool"), POOL_TTL_MS, readPool) : readPool());
  const sqrtP = slot0[0] as bigint;
  if (!sqrtP) throw new Error("This pool has no price yet.");
  const tokenIsT0 = getAddress(token0) === getAddress(c.token);
  // Buying the token spends the quote, so the quote is token0 exactly when the token is
  // token1 - the same test LaunchRouter makes on each side.
  const zeroForOne = side === "buy" ? !tokenIsT0 : tokenIsT0;
  const liq = await swapLiquidity(c, pool, active, Number(slot0[1]), zeroForOne);
  const s2 = sqrtP * sqrtP; // raw token1-per-token0, scaled by 2^192
  const poolFee = BigInt(poolFeeRaw);
  // token1 = s2/Q192 per token0, so each direction is one of the two reciprocals.
  const spotBuy = (q: bigint) => (tokenIsT0 ? (q * Q192) / s2 : (q * s2) / Q192);
  const spotSell = (t: bigint) => (tokenIsT0 ? (t * s2) / Q192 : (t * Q192) / s2);

  if (side === "buy") {
    const swapIn = amt - (amt * feeBps) / 10000n; // router skims the platform fee pre-swap
    const gross = v3ExactIn(sqrtP, liq, swapIn, zeroForOne, poolFee);
    if (gross <= 0n) throw new Error("That amount is too small to move this pool.");
    // The router measures tokensOut as the recipient's balance delta, i.e. already net of
    // the token's levy - so the slippage check and the wallet see the same number.
    //
    // `taxBps` IS THE TOTAL ON THIS LEG, not the creator tax. `LaunchRouter.buy` hands the
    // pool the BUYER as the swap recipient, so the credit is `pool -> buyer` and
    // `LaunchToken._update` takes both cuts - creator tax AND `platformFeeBps` - out of it.
    // `legLevyBps` resolves a v3 buy to `totalFeeBps()` for exactly that reason. The other
    // `feeBps` above is a different lever entirely (the pad's `tradeFeeBps`, skimmed off the
    // QUOTE before the swap), which is why both terms appear on this side.
    const out = gross - (gross * taxBps) / 10000n;
    return { expectedOut: out, receiveOut: out, spotOut: spotBuy(amt) };
  }
  const gross = v3ExactIn(sqrtP, liq, amt, zeroForOne, poolFee);
  if (gross <= 0n) throw new Error("That amount is too small to move this pool.");
  const net = gross - (gross * feeBps) / 10000n;
  // …and on THIS side `taxBps` is the creator tax alone, which is not an inconsistency: the
  // token cannot levy a v3 sell (the router is tax-exempt and `v2Venue` is false), so
  // `LaunchRouter.sell` does it by hand and charges `platformFeeBps` off the quote (the `net`
  // line above) and then `currentTaxBps()` of what is left. Netting the total here would take
  // the platform fee twice. `legLevyBps` is where the two sides are told apart.
  const out = net - (net * taxBps) / 10000n; // router skims the sell tax off the proceeds
  return { expectedOut: out, receiveOut: out, spotOut: spotSell(amt) };
}

/** Impact against the headline price, clamped to [0, 100%]. */
function impactOf(spotOut: bigint, receiveOut: bigint): number {
  if (spotOut <= 0n || receiveOut >= spotOut) return 0;
  const bps = ((spotOut - receiveOut) * 10000n) / spotOut;
  return Number(bps > 10000n ? 10000n : bps);
}

// DISPLAY-ONLY read caches (owner 2026-11-12: the exact quote "instant" too). quoteTrade - and only quoteTrade - asks
// with `display`: the fee route and the creator tax/levy barely change and are kept 30 s / 10 s, a v3 pool's slot0 /
// token0 / liquidity / fee 3 s, so a keystroke's exact quote is one round trip instead of four in a chain. NOTHING that
// signs reads these: tradeClient builds its own context and calls priceIt/feeRouteFor/legLevyBps without `display`.
// A landed trade drops the token's entries (invalidateQuoteCache).
const ROUTE_TTL_MS = 30_000, LEVY_TTL_MS = 10_000, POOL_TTL_MS = 3_000;
const displayCache = new Map<string, { at: number; ttl: number; p: Promise<unknown> }>();
function cachedRead<T>(key: string, ttl: number, read: () => Promise<T>): Promise<T> {
  const hit = displayCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p as Promise<T>;
  const p = read();
  displayCache.set(key, { at: Date.now(), ttl, p });
  p.catch(() => { if (displayCache.get(key)?.p === p) displayCache.delete(key); });
  if (displayCache.size > 500) displayCache.delete(displayCache.keys().next().value!);
  return p;
}
/** Forget every cached display read for `token` (call after a trade on it lands). */
export function invalidateQuoteCache(token: string): void {
  const t = token.toLowerCase();
  for (const k of [...displayCache.keys()]) if (k.includes(t)) displayCache.delete(k);
  for (const k of [...quoteCtxCache.keys()]) if (k.includes(t)) quoteCtxCache.delete(k); // (a curve's reserves are in there)
}
const ckey = (c: TradeCtx, what: string, side?: string) => `${what}|${c.cfg.chainId}|${String(c.token).toLowerCase()}|${String(c.st.pool ?? "").toLowerCase()}${side ? `|${side}` : ""}`;
const levyFor = (c: TradeCtx, side: "buy" | "sell", display: boolean) =>
  display ? cachedRead(ckey(c, "levy", side), LEVY_TTL_MS, () => legLevyBps(c, side)) : legLevyBps(c, side);

async function priceIt(c: TradeCtx, side: "buy" | "sell", gross: bigint, owner: Address | undefined, feeOn = true, route: FeeRoute | null = null, display = false): Promise<TradeQuote> {
  if (route) return priceViaFeeRoute(c, route, side, gross, owner, display);
  // The app fee: a buy trades `amt` = gross minus 0.3% (the venue never sees the fee, so the
  // quote and the floor are built from what it will actually trade); a sell trades all of
  // `gross` and the fee comes off the proceeds below.
  const appBps = feeOn ? appFeeBpsForVenue(onchainFeeVenue(c)) : 0;
  const amt = side === "buy" && appBps ? splitAppFee(gross, appBps).net : gross;
  // DISPLAY, so an unmeasured rate is used rather than refused: the base is the floor, the
  // figure on screen is a preview, and blanking the panel over a dropped read would be worse
  // than showing the floor. `bindingOut` is where the same value stops being a preview.
  const [feeBps, tax] = await Promise.all([platformFeeBps(c), levyFor(c, side, display)]);
  const taxBps = tax.bps;
  const est = await estimateOut(c, side, amt, feeBps, taxBps, display);
  let expectedOut = est.expectedOut;
  let receiveOut = est.receiveOut;
  let source: "sim" | "est" = "est";
  if (owner) {
    try {
      const simOut = await simulateOut(c, side, amt, owner, taxBps);
      // The curve's `buy()` returns the GROSS output but pays - and checks minOut against -
      // the net. Every other leg returns the net already. See bindingOut.
      expectedOut = c.onCurve && side === "buy" ? simOut - (simOut * taxBps) / 10000n : simOut;
      receiveOut = expectedOut;
      source = "sim";
    } catch {
      // Almost always "the wallet has not approved this yet" on a first trade. The
      // estimate stands for display; tradeClient re-quotes post-approval and refuses to
      // sign if the simulation still will not run.
    }
  }
  const appFee = side === "buy" ? gross - amt : appFeeOf(expectedOut, appBps);
  if (side === "sell") receiveOut = netOfAppFee(expectedOut, appBps);
  return {
    expectedOut, receiveOut, outDecimals: side === "buy" ? 18 : c.qdec, spotOut: est.spotOut,
    // Impact measures the BOOK (fees and tax in it, as before); the app fee is its own line.
    impactBps: impactOf(est.spotOut, expectedOut), source,
    appFee, appFeeBps: appBps, appFeeDecimals: c.qdec, onchainFeeBps: Number(feeBps), onchainLevyBps: Number(taxBps),
  };
}

/** The same quote for a trade the PadFeeRouter carries: the router's LIVE rate, the whole `gross` goes
 *  in, and the simulated router call (when the wallet can run it) is the NET the trader gets - the
 *  number min-out is set against. Before approval: the venue estimate of the post-fee input, minus the
 *  fee off a sell's proceeds. */
async function priceViaFeeRoute(c: TradeCtx, route: FeeRoute, side: "buy" | "sell", gross: bigint, owner: Address | undefined, display = false): Promise<TradeQuote> {
  const bps = route.router.bps;
  const [feeBps, tax] = await Promise.all([platformFeeBps(c), levyFor(c, side, display)]);
  const est = await estimateOut(c, side, routerNetIn(side, gross, bps), feeBps, tax.bps, display);
  let out = side === "sell" ? netOfAppFee(est.expectedOut, bps) : est.expectedOut;
  let source: "sim" | "est" = "est";
  if (owner) {
    try {
      out = await simulateFeeRoute(c, route, side, gross, owner, deadline());
      source = "sim";
    } catch {
      // not approved / not funded yet: the estimate stands for display; tradeClient re-simulates
    }
  }
  return {
    expectedOut: out, receiveOut: out, outDecimals: side === "buy" ? 18 : c.qdec, spotOut: est.spotOut,
    impactBps: impactOf(est.spotOut, side === "sell" ? est.expectedOut : out), source,
    appFee: routerAppFee(side, gross, out, bps), appFeeBps: bps, appFeeDecimals: c.qdec,
    onchainFeeBps: Number(feeBps), onchainLevyBps: Number(tax.bps),
  };
}

// DISPLAY-ONLY context cache: the panel re-quoted every keystroke through ~3 serial context reads (getLaunch, hook,
// pad version) before any pricing. 15 s is fine for a preview; tradeClient builds its own context (never this cache).
const quoteCtxCache = new Map<string, { at: number; ttl: number; p: Promise<TradeCtx> }>();
function quoteContext(chainKey: string, tokenAddr: string): Promise<TradeCtx> {
  const k = `${chainKey}|${tokenAddr.toLowerCase()}`;
  const hit = quoteCtxCache.get(k);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p;
  const p = tradeContext(chainKey, tokenAddr), kept = { at: Date.now(), ttl: 15_000, p };
  quoteCtxCache.set(k, kept);
  p.then((c) => { if (c.onCurve) kept.ttl = 3_000; }, () => quoteCtxCache.delete(k)); // (a curve is priced from the reserves in here)
  return p;
}

/** The asset a launch is quoted in (its pair), from the display-cached context; null when it can't be read. */
export async function launchQuoteOf(chainKey: string, tokenAddr: string): Promise<Address | null> {
  try { return (await quoteContext(chainKey, tokenAddr)).quote; } catch { /* not a pad launch: try the Arc launchers */ }
  // An Arc launcher token (AS / Dyn / the Uni-stock Pair launcher) trades on its launcher's PadV4Venue, which records
  // each token's quote (`quoteOf`): USDC, or the Uni stock a Pair launch opened against.
  if (chainKey !== "arc-mainnet") return null;
  try {
    const { arcTokenLauncher } = await import("@/lib/client/arcTokenLauncher");
    const owner = await arcTokenLauncher(tokenAddr);
    if (!owner) return null;
    const q = (await readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: owner.venue, abi: venueQuoteOfAbi, functionName: "quoteOf", args: [getAddress(tokenAddr)] })) as Address;
    return q && q !== ZERO ? getAddress(q) : null;
  } catch {
    return null;
  }
}
const venueQuoteOfAbi = [{ type: "function", name: "quoteOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] }] as const;

/** The UniPad venue a one-tap UniRouter trade goes THROUGH (LaunchRouter / PadV4Venue: the same buy/sell), or null
 *  when the launch trades elsewhere (its curve, a graduated pair, a direct-v2 router). Display-cached context. */
export async function fastVenueOf(chainKey: string, tokenAddr: string): Promise<{ venue: Address; quote: Address; qdec: number } | null> {
  const c = await quoteContext(chainKey, tokenAddr);
  if (c.onCurve || c.onPair || c.directV2 || !c.qdecMeasured || c.router === ZERO) return null;
  return { venue: c.router, quote: c.quote, qdec: c.qdec };
}

/** Price a trade for display. Never switches chain and never signs anything. `fast` skips the wallet simulation
 *  (the estimate from pool / curve state only), so the panel can show a number at once and the simulated one after. */
export async function quoteTrade(chainKey: string, tokenAddr: string, side: "buy" | "sell", amount: string, fast = false): Promise<TradeQuote> {
  const c = await quoteContext(chainKey, tokenAddr);
  const amt = parseUnits(amount, side === "buy" ? c.qdec : 18);
  if (amt <= 0n) throw new Error("amount too small for this quote");
  const owner = fast ? undefined : getAccount(wagmiConfig).address;
  // PadFeeRouter configured for this venue: one transaction, the router's on-chain rate. (Display: the route and the
  // levy/pool reads come from the short display caches above; the trade itself re-reads all of them.)
  const route = await cachedRead(ckey(c, "route", side), ROUTE_TTL_MS, () => feeRouteFor(c, side));
  if (route) return priceIt(c, side, amt, owner, true, route, true);
  // Quote the fee exactly when the trade will charge it: no readable fee wallet, no fee.
  const feeOn = appFeeBpsForVenue(onchainFeeVenue(c)) > 0 && !!(await appFeeRecipient(c));
  return priceIt(c, side, amt, owner, feeOn, null, true);
}

/**
 * The quote that becomes minOut. A silent 0 here is the sandwich hole this whole section
 * exists to close, so anything short of a real simulated number aborts the trade rather
 * than signing it unprotected.
 *
 * A SIMULATED NUMBER IS NOT AUTOMATICALLY THE RIGHT NUMBER. `minOut` is only meaningful
 * against the SAME quantity the venue compares it to, and on one of the four legs the
 * venue's return value is not that quantity:
 *
 *   Launchpad.buy   returns `tokensOut` (the GROSS curve output) and checks
 *                   `tokensOut - tax >= minTokensOut` (Launchpad.sol:669-674). Deriving
 *                   minOut from the return therefore asks the pad to guarantee a number it
 *                   never pays, and the buy reverts with `Slippage()` for every token whose
 *                   live creator tax exceeds the tolerance - which at the 2% default is
 *                   every taxed curve launch on the site. Measured, by signing:
 *                   contracts/script/prove-write-path.mjs section 1.
 *   Launchpad.sell  returns `baseOut`, checks `baseOut`. Same number.
 *   LaunchRouter    buy returns the recipient's BALANCE DELTA and checks it; sell returns
 *                   `baseOut` net of fee and tax and checks it. Same number both ways.
 *
 * So the curve buy is netted here, and the rate used is read LIVE. Both anti-snipe axes decay
 * and neither runs backwards, so a rate read now is >= the rate at execution: the net is
 * never over-stated and the guard is never one the fill cannot clear.
 */
async function bindingOut(c: TradeCtx, side: "buy" | "sell", amt: bigint, owner: Address): Promise<bigint> {
  const curveBuy = c.onCurve && side === "buy";
  // Read live, never cached: the anti-snipe window is exactly when the rate moves, and it is
  // the difference between a minOut a trade can clear and one it cannot. Needed on the v2
  // pair (whose router call returns nothing to quote off) and on the curve buy (above).
  //
  // AND ASKED FOR ON THOSE TWO LEGS ONLY. The other two (`Launchpad.sell`, both `LaunchRouter`
  // legs) return exactly the quantity they check, so the rate is not an input to their `minOut`
  // at all - refusing them on a read they never used would be a strictness that costs trades
  // and buys nothing.
  const tax = c.onPair || curveBuy ? await legLevyBps(c, side) : { bps: 0n, measured: true };
  // An unmeasured rate on a leg that needs it makes `minOut` a number the fill cannot clear -
  // a certain revert, paid in the user's gas. Refused, exactly as an unpriceable trade is.
  if (!tax.measured) throw new Error(UNREAD_TAX_REFUSAL);
  const taxBps = tax.bps;
  let out: bigint;
  try {
    out = await simulateOut(c, side, amt, owner, taxBps);
  } catch (e: any) {
    // The simulation ran the same code the transaction would: if it reverted, the trade
    // was going to revert anyway, so pass that reason through instead of a generic one.
    const why = e?.shortMessage ?? e?.message ?? "the call could not be simulated";
    throw new Error(`Could not price this trade, so it was not sent (signing it would mean no slippage protection). ${why}`);
  }
  if (curveBuy) out -= (out * taxBps) / 10000n; // what the pad's own check compares against
  if (out <= 0n) throw new Error("This trade would return nothing at the current price - it was not sent.");
  return out;
}

/** Funding and approvals belong to the same wallet intent as the trade. Each step is
 * bound separately because a wallet/network can change while a receipt is pending. */
async function tradeApproval(guard: WalletWriteGuard, token: Address, spender: Address, amount: bigint) {
  const { chainId, account } = guard.binding;
  const allowance = () => readContract(wagmiConfig, { chainId, address: token, abi: erc20Abi, functionName: "allowance", args: [account, spender] });
  const current = await allowance();
  if (current >= amount) return;
  for (const approved of current > 0n ? [0n, amount] : [amount]) {
    const request = { ...guard.binding, address: token, abi: erc20Abi, functionName: "approve" as const, args: [spender, approved] as const };
    const simulation = await simulateContract(wagmiConfig, request);
    if (simulation.result !== true) throw new Error("The token did not accept the approval simulation.");
    const hash = await guard.run(bound => writeContract(wagmiConfig, { ...request, ...bound }));
    const receipt = await wait(chainId, hash);
    assertWriteReceipt(receipt, hash, account, token);
    // read again for a few seconds before believing a mismatch: a public node can answer from before the receipt's block
    if (await settledAllowance(allowance, approved) !== approved) throw new Error("The token's allowance does not match the confirmed approval. Check it before retrying.");
  }
}

async function tradeFunding(c: TradeCtx, guard: WalletWriteGuard, amount: bigint) {
  const { chainId, account } = guard.binding;
  const balance = await readContract(wagmiConfig, { chainId, address: c.quote, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (balance >= amount) return;
  if (c.quote.toLowerCase() !== c.weth.toLowerCase() || c.cfg.baseIsWrappedNative === false) {
    throw new Error("Insufficient quote balance - fund your wallet with the pairing asset.");
  }
  const request = { ...guard.binding, address: c.weth, abi: wethAbi, functionName: "deposit" as const, value: amount - balance };
  await simulateContract(wagmiConfig, request);
  const hash = await guard.run(bound => writeContract(wagmiConfig, { ...request, ...bound }));
  assertWriteReceipt(await wait(chainId, hash), hash, account, c.weth);
}

export async function tradeClient(
  chainKey: string,
  tokenAddr: string,
  side: "buy" | "sell",
  amount: string,
  /** `guard`: sign with something other than the connected wallet - Instant mode's in-tab key (lib/client/localWriteGuard.ts).
   *  Absent (every page today): the connected wallet, exactly as before. */
  opts: { slippageBps?: number; guard?: WalletWriteGuard; /** the least the page showed when the button was pressed (INK) */ seen?: bigint } = {},
): Promise<{
  txHash: `0x${string}`; soldTokens: number; expectedOut: bigint; minOut: bigint;
  /** The app fee charged (quote units), its transfer, and why it was not paid if it was not. */
  appFee: bigint; appFeeTx?: `0x${string}`; appFeeError?: string;
}> {
  const cfg = requireChain(chainKey);
  if (side !== "buy" && side !== "sell") throw new Error("Trade side must be buy or sell.");
  if (typeof amount !== "string" || amount.length > 336 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount)) throw new Error("Enter a positive decimal amount without spaces or exponent notation.");
  tokenAddr = getAddress(tokenAddr);
  if (tokenAddr === ZERO) throw new Error("Select a nonzero token address.");
  if (opts.guard && opts.guard.binding.chainId !== cfg.chainId) throw new Error("The signing key is bound to another network. Nothing was sent.");
  const guard = opts.guard ?? walletWriteGuard(cfg.chainId);
  // Switch first: a rejected switch should cost nothing, and every read below is pointless
  // until the wallet is on the right chain. (An injected guard has no wallet network to switch.)
  if (!opts.guard && getAccount(wagmiConfig).chainId !== cfg.chainId) await whileSwitching(() => switchChain(wagmiConfig, { chainId: cfg.chainId, connector: guard.binding.connector }));
  await guard.assert();
  const owner = guard.binding.account;
  const c = await tradeContext(chainKey, tokenAddr);
  // Refuse missing venues before a token approval, including configured empty addresses.
  const spender = getAddress(c.spender);
  if (spender === ZERO) throw new Error("The trading venue is not deployed on this network.");
  const codes = await Promise.all([spender, c.token, c.quote].map(address => getBytecode(wagmiConfig, { chainId: cfg.chainId, address })));
  if (codes.some(code => !code || code === "0x")) throw new Error("The trading venue or token is not deployed on this network.");
  const inputDecimals = Number(await readContract(wagmiConfig, {
    chainId: cfg.chainId, address: side === "buy" ? c.quote : c.token, abi: erc20Abi, functionName: "decimals",
  }));
  if (!Number.isInteger(inputDecimals) || inputDecimals !== (side === "buy" ? c.qdec : 18)) {
    throw new Error("The input token's decimals do not match the displayed asset. Refresh its details before trading.");
  }
  const slippageBps = clampSlippageBps(opts.slippageBps);
  const dl = deadline();
  let quotedAt = 0;
  const assertFresh = () => {
    if (Date.now() - quotedAt > 120_000 || BigInt(Math.floor(Date.now() / 1000)) >= dl) throw new Error("The trade quote expired. Refresh it before signing.");
  };
  // A PadFeeRouter carries this venue: ONE transaction with the app fee inside it (no post-trade
  // transfer). Unset / undeployed / foreign recipient = null, and everything below runs as before.
  const route = await feeRouteFor(c, side);
  if (route) return tradeViaFeeRoute(c, route, guard, side, amount, slippageBps, dl, opts.seen);

  let hash: `0x${string}`;
  let soldTokens = 0; // ACTUAL tokens sold (post-clamp) - drives honest referral volume
  let expectedOut: bigint;
  let minOut: bigint;
  // THE APP FEE (0.3%, lib/appFee.ts): every venue but the pad's own curve. A buy trades the input
  // minus the fee and the fee is sent after the fill; a sell pays it out of the proceeds after the
  // fill. Separate transfers, never inside the trade, so the fee can never make the trade revert,
  // and a trade that does not happen costs no fee. No readable fee wallet = no fee (fail closed).
  const appBps = appFeeBpsForVenue(onchainFeeVenue(c));
  const feeTo = appBps ? await appFeeRecipient(c) : null;
  let appFee = 0n;
  let quoteBefore = 0n;
  if (side === "buy") {
    // `qdec` is the multiplier on the sum being signed, so an ASSUMED one is refused here
    // even though the preview happily ran on it. Getting it wrong by a factor of 10^12 is
    // not caught downstream by anything except the wallet running out of balance, and a
    // large enough holder does not run out. Same rule kycPayments.ts:107 applies to a price.
    if (!c.qdecMeasured) {
      throw new Error("Could not read this pairing asset's decimals, so the amount cannot be scaled - not sending a trade off a guess. Try again in a moment.");
    }
    const gross = exactTradeAmount(amount, c.qdec);
    // The venue trades `amt` (gross minus the fee): the quote and minOut below are of `amt`, so
    // the slippage floor already sits AFTER the fee and the fee cannot push the fill under it.
    const split = feeTo ? splitAppFee(gross, appBps) : { fee: 0n, net: gross };
    const amt = split.net;
    appFee = split.fee;
    await tradeFunding(c, guard, gross); // the wallet holds the trade AND the fee before anything signs
    await tradeApproval(guard, c.quote, spender, amt);
    // Quote only now: the simulation runs the real function, so it needs the wallet to
    // already hold and approve the input. Doing it here also means the quote is read one
    // block before signing rather than one debounce-tick before.
    quotedAt = Date.now();
    expectedOut = await bindingOut(c, "buy", amt, owner);
    minOut = heldFloor(expectedOut, applySlippage(expectedOut, slippageBps), opts.seen);
    hash = c.directV2
      ? await writeDirectV2(c, "buy", amt, minOut, owner, dl, guard, assertFresh)
      : await (async () => {
        const req = c.onCurve
          ? { address: c.launchpad, abi: launchpadAbi, functionName: "buy", args: [c.token, amt, minOut, dl] }
          : c.onPair
          ? { address: c.v2Router, abi: v2RouterAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [amt, minOut, v2Path(c, "buy") as Address[], owner, dl] }
          : { address: c.router, abi: routerAbi, functionName: "buy", args: [c.token, amt, minOut, owner, dl] };
        const gas = await headroomGas(c, owner, req);
        return guard.run(bound => { assertFresh(); return writeContract(wagmiConfig, { ...bound, ...req, ...(gas ? { gas } : {}) } as never); });
      })();
  } else {
    let amt = exactTradeAmount(amount, 18);
    // A "100%"/preset sell is reconstructed from the displayed balance, which can round
    // ABOVE the true on-chain balance and revert. Clamp to the real balance.
    const bal = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: c.token, abi: erc20Abi, functionName: "balanceOf", args: [owner] })) as bigint;
    if (amt > bal) amt = bal;
    if (amt === 0n) throw new Error("nothing to sell");
    // formatUnits, not Number(amt)/1e18: the referral ledger should read the same number
    // the chain moved, not a float reconstruction of it.
    soldTokens = Number(formatUnits(amt, 18));
    await tradeApproval(guard, c.token, spender, amt);
    // The proceeds are measured, not assumed: the fee is 0.3% of what actually arrived.
    if (feeTo) quoteBefore = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: c.quote, abi: erc20Abi, functionName: "balanceOf", args: [owner] })) as bigint;
    // Quote the CLAMPED amount - a quote for more tokens than are being sold would set
    // minOut above what the trade can possibly return and revert every dust sell.
    quotedAt = Date.now();
    try {
      expectedOut = await bindingOut(c, "sell", amt, owner);
    } catch (e: any) {
      // A LIVE pad v3 router pushes its fee legs inline in the quote asset; a blocklisted fee recipient
      // makes every router sell revert while the pool still trades. Offer the direct pool sell instead
      // (lib/client/directSell.ts). The router stays first: this runs only after ITS simulation failed.
      if (!c.onCurve && !c.onPair && !c.onV4 && !c.directV2 && directSellEligible(cfg, c.quote)) {
        throw new RouterSellBlocked(chainKey, c.token, c.quote, e?.shortMessage ?? e?.message ?? "the router's simulation reverted");
      }
      throw e;
    }
    minOut = heldFloor(expectedOut, applySlippage(expectedOut, slippageBps), opts.seen);
    hash = c.directV2
      ? await writeDirectV2(c, "sell", amt, minOut, owner, dl, guard, assertFresh)
      : await (async () => {
        const req = c.onCurve
          ? { address: c.launchpad, abi: launchpadAbi, functionName: "sell", args: [c.token, amt, minOut, dl] }
          : c.onPair
          // THE SELL R1 IS ABOUT. `swapExactTokensForTokens` here reverts with `Pancake: K` on
          // every single sell, because the pair is credited the input net of the token's levy
          // and the plain entry point demands the output it quoted off the gross. The
          // fee-on-transfer variant measures what the recipient actually received and checks
          // `minOut` against THAT, which is also the only reading under which a slippage
          // setting means anything on a taxed token.
          ? { address: c.v2Router, abi: v2RouterAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [amt, minOut, v2Path(c, "sell") as Address[], owner, dl] }
          : { address: c.router, abi: routerAbi, functionName: "sell", args: [c.token, amt, minOut, owner, dl] };
        const gas = await headroomGas(c, owner, req);
        return guard.run(bound => { assertFresh(); return writeContract(wagmiConfig, { ...bound, ...req, ...(gas ? { gas } : {}) } as never); });
      })();
  }
  assertWriteReceipt(await wait(cfg.chainId, hash), hash, owner, spender);
  if (feeTo && side === "sell") {
    const after = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: c.quote, abi: erc20Abi, functionName: "balanceOf", args: [owner] }).catch(() => quoteBefore)) as bigint;
    appFee = appFeeOf(after > quoteBefore ? after - quoteBefore : 0n, appBps);
  }
  const paid = feeTo && appFee > 0n ? await payAppFee(guard, c.quote, feeTo, appFee) : {};
  return { txHash: hash, soldTokens, expectedOut, minOut, appFee, appFeeTx: paid.hash, appFeeError: paid.error };
}

/** GAS HEADROOM on Robinhood Chain and BNB Chain (fork-reproduced 2026-11-12, BNB Chain pad, a token inside its
 *  stepped launch tax): the wallet's estimate is taken against the latest block, the trade runs in the next one, and
 *  when a tax step falls between the two the token takes a heavier path. A buy estimated at 210,384 gas used 208,699
 *  of it and REVERTED out of gas (rounds before it used ~184k). The limit is set here, the estimate + 25% + 40k; unused
 *  gas is not charged. Other chains keep the wallet's own estimate (undefined). */
const HEADROOM_GAS_CHAINS = new Set(["robinhood", "bsc-mainnet"]);
async function headroomGas(c: TradeCtx, account: Address, req: { address: Address; abi: unknown; functionName: string; args: readonly unknown[] }): Promise<bigint | undefined> {
  if (!HEADROOM_GAS_CHAINS.has(c.cfg.key)) return undefined;
  // A failed estimate falls back to the wallet's own (undefined): the wallet then shows the revert reason as before.
  try {
    const est = await estimateGas(wagmiConfig, { chainId: c.cfg.chainId, account, to: req.address, data: encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args } as never) });
    return est + est / 4n + 40_000n;
  } catch {
    return undefined;
  }
}

/**
 * A trade through PadFeeRouter (contracts/src/PadFeeRouter.sol): the router pulls exactly `amount`,
 * takes its on-chain `appFeeBps` (off the input on a buy, off the proceeds on a sell) and checks
 * min-out on the NET. Approvals: a buy approves the ROUTER for the quote; curve / v2 / v3 sells the
 * ROUTER for the tokens; a v4 sell the VENUE (its `sellFor` pulls from the seller). The quote is the
 * simulated router call itself, after funding and approval, so min-out is the floor under a real net.
 */
async function tradeViaFeeRoute(
  c: TradeCtx, route: FeeRoute, guard: WalletWriteGuard, side: "buy" | "sell", amount: string, slippageBps: number, dl: bigint, seen?: bigint,
): Promise<{ txHash: `0x${string}`; soldTokens: number; expectedOut: bigint; minOut: bigint; appFee: bigint }> {
  const chainId = c.cfg.chainId;
  const owner = guard.binding.account;
  // INK Launcher: a pool token paired with ETH trades in one confirmation, through Uniswap's own router
  // (lib/inkpad/oneStep.ts). null = it cannot go that way: the route below carries it, as before.
  if (route.venue === "v4") {
    const venue = getAddress(route.targets.venue);
    const one = await inkOneStep({
      chainId, guard, side, amount: exactTradeAmount(amount, 18), slippageBps, seen, deadline: dl, token: getAddress(c.token), quote: getAddress(c.quote), weth: getAddress(c.weth), venue,
      fee: { bps: route.router.bps, recipient: route.router.recipient }, price: (coin, n) => v4ExactInQuote(chainId, venue, c.token, coin, n), wait: (h) => wait(chainId, h),
    });
    if (one) return one;
  }
  let amt: bigint;
  let soldTokens = 0;
  if (side === "buy") {
    if (!c.qdecMeasured) {
      throw new Error("Could not read this pairing asset's decimals, so the amount cannot be scaled - not sending a trade off a guess. Try again in a moment.");
    }
    amt = exactTradeAmount(amount, c.qdec);
    await inkTellRoute({ chainId, owner, side, amount: amt, coin: getAddress(c.quote), spender: getAddress(route.router.at) });
    await tradeFunding(c, guard, amt);
    // FEE IN USDC: a v4 pool's hook takes its fee on the swap's UNSPECIFIED side, so a BUY must be exact-OUTPUT (USDC
    // in) for the platform+creator fee to land in USDC rather than the token. Only when UniRouter is live for the chain
    // (fastRouterFor); otherwise this is a no-op and the exact-input PadFeeRouter path below runs unchanged. The target
    // token amount is sized by a read-only quote (priceIt - no approval), cut by slippage; maxIn = amt (refunds unused).
    // GATE on quote == USDC: a stock-PAIR pool is token/<Uni-stock>, so an exact-output buy there would take the fee in
    // the STOCK, not USDC. Those pools keep the exact-input venue path - the fee stays in the stock by the owner's design.
    const quoteIsUsdc = getAddress(c.quote) === getAddress(ARC_MAINNET_USDC);
    if (route.venue === "v4" && quoteIsUsdc && arcExactOutRouter(c.cfg.key)) {
      const q = await priceIt(c, "buy", amt, undefined);
      const r = await arcBuyExactOut({
        chainKey: c.cfg.key, chainId, usdc: getAddress(c.quote), token: c.token, venue: getAddress(route.targets.venue),
        owner, to: owner, budget: amt, expectedOut: q.receiveOut, slippageBps, deadline: dl,
      });
      if (r) return { txHash: r.hash, soldTokens: 0, expectedOut: q.receiveOut, minOut: netMinOut(q.receiveOut, slippageBps), appFee: q.appFee };
    }
  } else {
    amt = exactTradeAmount(amount, 18);
    const bal = (await readContract(wagmiConfig, { chainId, address: c.token, abi: erc20Abi, functionName: "balanceOf", args: [owner] })) as bigint;
    if (amt > bal) amt = bal;
    if (amt === 0n) throw new Error("nothing to sell");
    soldTokens = Number(formatUnits(amt, 18));
    await inkTellRoute({ chainId, owner, side, amount: amt, coin: getAddress(c.token), spender: getAddress(feeRouterApproval(route.venue, side, route.router.at, route.targets).spender) });
  }
  const ap = feeRouterApproval(route.venue, side, route.router.at, route.targets);
  await tradeApproval(guard, getAddress(ap.asset), getAddress(ap.spender), amt);
  const quotedAt = Date.now();
  let net: bigint;
  try {
    // The simulation runs the real call, so it needs the wrap and the approval just confirmed to be visible. A public
    // node can still answer from the block before them (see settledAllowance), which reads as a revert: the same call
    // is tried twice more, a moment apart, before the revert is believed.
    net = await (async () => {
      for (let tries = 1; ; tries++) {
        try { return await simulateFeeRoute(c, route, side, amt, owner, dl); }
        catch (e) { if (tries >= 3) throw e; await new Promise((r) => setTimeout(r, 700)); }
      }
    })();
  } catch (e: any) {
    const why = e?.shortMessage ?? e?.message ?? "the call could not be simulated";
    // A LIVE pad v3 router's inline fee legs (blocklisted recipient) - the same direct-pool offer as today.
    if (side === "sell" && route.venue === "v3" && directSellEligible(c.cfg, c.quote)) throw new RouterSellBlocked(c.cfg.key, c.token, c.quote, why);
    throw new Error(`Could not price this trade, so it was not sent (signing it would mean no slippage protection). ${why}`);
  }
  const minOut = heldFloor(net, netMinOut(net, slippageBps), seen);
  const request = {
    address: route.router.at, abi: PAD_FEE_ROUTER_ABI,
    functionName: feeRouterFn(route.venue, side) as never,
    args: feeRouterArgs(route.venue, route.targets, amt, minOut, owner, dl) as never,
  };
  // A v2 pair leg runs the token's levy inside the pair (writeDirectV2 measured an estimate that ran
  // out of gas there): the same headroom. Unused gas is not charged.
  let gas: bigint | undefined;
  if (route.venue === "v2") {
    const est = await estimateGas(wagmiConfig, { chainId, account: owner, to: route.router.at, data: encodeFunctionData({ abi: PAD_FEE_ROUTER_ABI, functionName: request.functionName, args: request.args }) });
    gas = est + est / 2n + 25_000n;
  }
  const hash = await guard.run(bound => {
    if (Date.now() - quotedAt > 120_000 || BigInt(Math.floor(Date.now() / 1000)) >= dl) throw new Error("The trade quote expired. Refresh it before signing.");
    return writeContract(wagmiConfig, { ...bound, ...request, ...(gas ? { gas } : {}) } as never);
  });
  assertWriteReceipt(await wait(chainId, hash), hash, owner, route.router.at);
  return { txHash: hash, soldTokens, expectedOut: net, minOut, appFee: routerAppFee(side, amt, net, route.router.bps) };
}

/**
 * The numbers a CROSS-CHAIN (Relay) buy is built from (lib/server/relay.ts plans the calls):
 * the exact input in the quote asset's own decimals, and the minimum-out floor at the user's
 * slippage. The same refusals as a direct buy: an assumed decimals scale or an unread elevated
 * tax stops it here. Priced as an estimate (the paying wallet is on another chain, so nothing
 * here can simulate as the user); Relay then SIMULATES the exact destination call with this
 * floor before it quotes, and its solver's fill reverts - refunding the user - if the price has
 * moved past it.
 */
export async function relayBuyInputs(chainKey: string, tokenAddr: string, amount: string, slippageBps: number): Promise<{
  amountIn: bigint; minOut: bigint; expectedOut: bigint; qdec: number; quote: Address; impactBps: number; onCurve: boolean;
  /** The app fee inside `amountIn` (0 on the curve): the destination calls trade `amountIn - appFee`
   *  and send `appFee` to the fee wallet (lib/relayBuy.ts). */
  appFee: bigint;
}> {
  const c = await tradeContext(chainKey, getAddress(tokenAddr));
  if (c.directV2) throw new Error("This launch trades through its own v2 router and can only be bought on its chain.");
  if (!c.qdecMeasured) throw new Error("Could not read this pairing asset's decimals, so the amount cannot be scaled - not quoting a trade off a guess. Try again in a moment.");
  const amt = exactTradeAmount(amount, c.qdec);
  if (c.onCurve || c.onPair) {
    const tax = await legLevyBps(c, "buy");
    if (!tax.measured) throw new Error(UNREAD_TAX_REFUSAL);
  }
  // Priced on the amount AFTER the app fee (the server takes the same 0.3% off the same input).
  const q = await priceIt(c, "buy", amt, undefined);
  const minOut = applySlippage(q.receiveOut, clampSlippageBps(slippageBps));
  if (minOut <= 0n) throw new Error("This buy would return nothing at the current price.");
  return { amountIn: amt, minOut, expectedOut: q.receiveOut, qdec: c.qdec, quote: c.quote, impactBps: q.impactBps, onCurve: c.onCurve, appFee: q.appFee };
}
