import { getAddress, parseAbi, type Abi, type Address } from "viem";
import { launchpadAbi } from "../generated/launchpad.abi";
import { routerAbi } from "../generated/router.abi";
import { v2LauncherAbi } from "../generated/v2Launcher.abi";
import { bigBlocksRefusal } from "./bigBlocks";
import type { V2Protocol } from "../externalVenues";

/** Same economic-version probes as the operator preflight, shared with the create preview. */
export const V2_EXPECTED_CAPS = { MAX_BURN_BPS: 5000, MAX_QUOTE_SKIM_BPS: 500, ANTI_SNIPE_PLATFORM_BPS: 10000 } as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const MIN_LOCK = 7_776_000n;
const wiringAbi = parseAbi([
  "function launchpad() view returns (address)",
  "function MIN_LOCK() view returns (uint256)",
  "function protocolFeeRecipient() view returns (address)",
  "function PRINCIPAL_ROUTING_VERSION() view returns (uint256)",
  "function SELL_TAX_POLICY_VERSION() view returns (uint256)",
  "function factory() view returns (address)",
  "function WETH() view returns (address)",
  "function pad() view returns (address)",
  "function router() view returns (address)",
  "function base() view returns (address)",
  "function quote() view returns (address)",
  "function locker() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function launcher() view returns (address)",
  "function pricer() view returns (address)",
  "function decimals() view returns (uint8)",
  "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function hook() view returns (address)",
  "function feeRouter() view returns (address)",
  "function poolManager() view returns (address)",
]);

export interface LaunchGuardReader {
  rpcChainId(): Promise<number>;
  wallet(): Promise<{ chainId: number; account: string }>;
  block(): Promise<{ number: bigint | null; timestamp: bigint }>;
  /** The time (seconds) that block's age is measured against, where something better than this device's clock is at hand. */
  now?(): Promise<bigint>;
  code(address: Address, blockNumber: bigint): Promise<string | undefined>;
  read(input: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; blockNumber: bigint }): Promise<unknown>;
  /** `eth_usingBigBlocks(account)`; asked only when the target sets `bigBlocks`. */
  usingBigBlocks?(account: Address): Promise<boolean>;
}

export interface LaunchGuardTarget {
  label: string;
  chainId: number;
  account: Address;
  venue: "v2" | "v3" | "curve" | "bundle-v3" | "bundle-curve";
  launcher: string;
  factory: string;
  base: string;
  baseDecimals: number;
  router: string;
  locker?: string;
  feeTier?: number;
  quote?: { address: string; decimals: number };
  graduator?: string;
  graduationFactory?: string;
  bundler?: string;
  dividendRouter?: string;
  /** Only Stable's reviewed V2 venue settles ERC-20 USDT0 directly; Router.WETH is irrelevant there. */
  v2Protocol?: V2Protocol;
  /** New V3 locks require the corrected principal route; burn and existing exits do not. */
  lockMode?: boolean;
  /** New elevated launch taxes need the router that preserves premium recipient policy. */
  elevatedLaunchPremium?: boolean;
  /** HyperEVM: a launch only fits a big block, so the wallet must have them on (lib/client/bigBlocks.ts). */
  bigBlocks?: boolean;
}

class LaunchGuardError extends Error {}

function address(value: unknown, label: string): Address {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value) || value.toLowerCase() === ZERO) {
    throw new LaunchGuardError(`${label} has no valid contract address. Refresh the app; this venue needs a verified deployment.`);
  }
  return getAddress(value);
}

function same(actual: unknown, expected: string, label: string) {
  if (typeof actual !== "string" || actual.toLowerCase() !== expected.toLowerCase()) {
    throw new LaunchGuardError(`${label} does not match this app's deployment. The operator must verify the contract wiring before new launches.`);
  }
}

async function walletMatches(reader: LaunchGuardReader, target: LaunchGuardTarget) {
  const wallet = await reader.wallet();
  if (wallet.chainId !== target.chainId || wallet.account.toLowerCase() !== target.account.toLowerCase()) {
    throw new LaunchGuardError("The connected wallet account or network changed. Restore the selected account and network, then retry.");
  }
}

/** Fresh, pinned compatibility checks for NEW launches only. This is not an audit or an
 * authority review; it does not impose deployment-wallet funding floors or gate exits. */
export async function assertLaunchCompatibility(reader: LaunchGuardReader, target: LaunchGuardTarget): Promise<void> {
  try {
    await walletMatches(reader, target);
    if (await reader.rpcChainId() !== target.chainId) throw new LaunchGuardError(`The RPC serves a different chain than ${target.chainId}. Fix the network RPC before launching.`);
    if (target.bigBlocks) {
      const refusal = await bigBlocksRefusal(reader.usingBigBlocks && ((account) => reader.usingBigBlocks!(account as Address)), target.account, target.label);
      if (refusal) throw new LaunchGuardError(refusal);
    }
    const block = await reader.block();
    if (block.number === null) throw new LaunchGuardError("The RPC returned no confirmed block. Retry when it is healthy.");
    const age = (reader.now ? await reader.now() : BigInt(Math.floor(Date.now() / 1000))) - block.timestamp;
    if (age > 180n || age < -30n) throw new LaunchGuardError("The RPC's latest block is stale or has an invalid timestamp. Use a current RPC before launching.");
    const blockNumber = block.number;
    const read = (contract: Address, abi: Abi, functionName: string, args?: readonly unknown[]) =>
      reader.read({ address: contract, abi, functionName, args, blockNumber });
    const wired = (contract: Address, functionName: string) => read(contract, wiringAbi, functionName);
    const code = async (raw: unknown, label: string) => {
      const contract = address(raw, label);
      const bytes = await reader.code(contract, blockNumber);
      if (!bytes || !/^0x(?:[0-9a-f]{2})+$/i.test(bytes)) throw new LaunchGuardError(`${label} has no bytecode on this network. Refresh the app; no launch can use that address.`);
      return contract;
    };
    const [launcher, factory, base, router] = await Promise.all([
      code(target.launcher, "Launcher"), code(target.factory, "DEX factory"),
      code(target.base, "Base asset"), code(target.router, "Router"),
    ]);
    if (Number(await wired(base, "decimals")) !== target.baseDecimals) throw new LaunchGuardError("The base asset decimals differ from this build. Correct the network configuration before launching.");
    if (target.quote) {
      const quote = await code(target.quote.address, "Pairing asset");
      if (Number(await wired(quote, "decimals")) !== target.quote.decimals) throw new LaunchGuardError("The pairing asset decimals changed or were configured incorrectly. Approval was blocked to prevent a wrongly scaled amount.");
    }

    if (target.venue === "v2") {
      // Read the immutable economic version before any wrapping or token approval. This
      // rejects the old Monad deployment's 2000-bps split against this build's 10000.
      for (const [name, expected] of Object.entries(V2_EXPECTED_CAPS)) {
        const got = Number(await read(launcher, v2LauncherAbi, name));
        if (got !== expected) throw new LaunchGuardError(`Incompatible V2 deployment: ${name} is ${got}, but this build requires ${expected}. The operator must deploy the matching contract version.`);
      }
      same(await read(launcher, v2LauncherAbi, "factory"), factory, "V2 launcher factory");
      same(await wired(router, "factory"), factory, "V2 router factory");
      if (target.v2Protocol === "stable-v2") {
        if (target.chainId !== 988 || target.baseDecimals !== 6) throw new LaunchGuardError("Stable's direct-settlement adapter requires chain 988 and its verified 6-decimal base asset.");
      } else {
        same(await wired(router, "WETH"), base, "V2 router base asset");
      }
      const locker = await code(await read(launcher, v2LauncherAbi, "locker"), "V2 locker");
      same(await wired(locker, "launchpad"), launcher, "V2 locker launcher");
      if (BigInt(String(await wired(locker, "MIN_LOCK"))) !== MIN_LOCK) throw new LaunchGuardError("V2 locker minimum duration differs from the required 90 days.");
      if (target.quote) {
        const rules = await read(launcher, v2LauncherAbi, "quoteConfig", [address(target.quote.address, "Pairing asset")]) as readonly unknown[];
        if (rules?.[0] !== true) throw new LaunchGuardError("The pairing asset is no longer enabled by this launcher. Choose an enabled asset.");
      }
      if (target.dividendRouter) {
        const dividendRouter = await code(target.dividendRouter, "Dividend router");
        same(await wired(dividendRouter, "launcher"), launcher, "Dividend router launcher");
        same(await wired(dividendRouter, "pricer"), router, "Dividend router DEX");
      }
    } else {
      const locker = await code(target.locker, "V3 locker");
      const padRead = (name: string, args?: readonly unknown[]) => read(launcher, launchpadAbi, name, args);

      // A NON-18-DECIMAL BASE IS NOT DISQUALIFYING ANY MORE - it is a question about which pad
      // this is. The pad gained an immutable `BASE_IS_18`, set from the base's own decimals()
      // at construction, and enforces `mode == V3LP || BASE_IS_18` itself. So instead of
      // refusing every non-18 base (which blocked every launch on Arc, whose base is 6-dp
      // USDC and whose pad is built for exactly that), ask the bytecode and require it to
      // AGREE with the configuration. That is a stricter check than the one it replaces: a
      // config claiming 6 decimals against a pad compiled for 18 now fails loudly here rather
      // than reverting deep inside the launch.
      let padBaseIs18: boolean | null = null;
      try {
        padBaseIs18 = Boolean(await padRead("BASE_IS_18"));
      } catch {
        // Pads deployed before BASE_IS_18 existed have no such getter. Those are 18-dp only,
        // which is exactly what the old blanket rule assumed - so keep it, for them alone.
        padBaseIs18 = null;
      }
      if (padBaseIs18 === null) {
        if (target.baseDecimals !== 18) {
          throw new LaunchGuardError("This launcher predates non-18-decimal support and cannot pair against this base. The operator must redeploy the pad.");
        }
      } else if (padBaseIs18 !== (target.baseDecimals === 18)) {
        throw new LaunchGuardError(`The launcher was built for ${padBaseIs18 ? "an 18-decimal" : "a non-18-decimal"} base but this network is configured with ${target.baseDecimals} decimals. Correct the network configuration before launching.`);
      }
      // The curve prices in 18-decimal units - its virtual reserves are `ether` literals - so
      // the pad reverts Base18() for a curve on a 6-dp base. Say so here, with the reason,
      // rather than letting it fail as an opaque revert after the user has signed.
      if (padBaseIs18 === false && (target.venue === "curve" || target.venue === "bundle-curve")) {
        throw new LaunchGuardError("A bonding curve cannot run on this network: the curve prices in 18-decimal units and this chain's base asset does not. Launch to a v3 pool instead.");
      }
      const routerRead = (name: string) => read(router, routerAbi, name);
      const [padFactory, padBase, padRouter, padLocker, padTier, feeRecipient, tradeFee] = await Promise.all([
        padRead("factory"), padRead("base"), padRead("router"), padRead("locker"),
        padRead("FEE_TIER"), padRead("feeRecipient"), padRead("tradeFeeBps"),
      ]);
      same(padFactory, factory, "V3 launcher factory");
      same(padBase, base, "V3 launcher base asset");
      same(padRouter, router, "V3 launcher router");
      same(padLocker, locker, "V3 launcher locker");
      if (Number(padTier) !== target.feeTier) throw new LaunchGuardError("V3 launcher fee tier differs from the selected network configuration.");
      // pad v3.2 with a Uniswap v4 venue (PadV4Venue, e.g. Elysium): the pad's router IS the venue, which
      // is also its graduator. It has no V3 LaunchRouter getters (launchpad/feeTier/platformFeeBps), so it
      // is verified by its own wiring instead: venue.pad == pad, venue.quote == base, and live code at its
      // hook, PoolManager and app-fee router. A V3 router answers none of pad()/hook(), so it never takes this path.
      const venuePad = await wired(router, "pad").catch(() => null);
      const isVenue = venuePad !== null && String(venuePad).toLowerCase() === launcher.toLowerCase();
      const [lockerPad, lockerFloor] = await Promise.all([wired(locker, "launchpad"), wired(locker, "MIN_LOCK")]);
      if (isVenue) {
        same(await wired(router, "quote"), base, "v4 venue base asset");
        await code(await wired(router, "hook"), "v4 venue hook");
        await code(await wired(router, "poolManager"), "v4 PoolManager");
        await code(await wired(router, "feeRouter"), "v4 venue app-fee router");
      } else {
        const [routerPad, routerFactory, routerBase, routerTier, routerRecipient, routerFee] = await Promise.all([
          routerRead("launchpad"), routerRead("factory"), routerRead("base"), routerRead("feeTier"),
          routerRead("platformRecipient"), routerRead("platformFeeBps"),
        ]);
        same(routerPad, launcher, "V3 router launcher");
        same(routerFactory, factory, "V3 router factory");
        same(routerBase, base, "V3 router base asset");
        same(routerRecipient, address(feeRecipient, "Fee recipient"), "V3 router fee recipient");
        if (Number(routerTier) !== target.feeTier || Number(routerFee) !== Number(tradeFee)) throw new LaunchGuardError("V3 router fees disagree with its launcher. The operator must repair the deployment wiring.");
      }
      same(lockerPad, launcher, "V3 locker launcher");
      if (BigInt(String(lockerFloor)) !== MIN_LOCK) throw new LaunchGuardError("V3 locker minimum duration differs from the required 90 days.");
      // A venue pad's curves graduate into the venue itself, never into a V3 pool.
      const graduatorExpected = target.graduator || (isVenue ? router : "");
      const usesV3Liquidity = target.venue === "v3" || (target.venue === "curve" && !graduatorExpected);
      if (target.lockMode && usesV3Liquidity) {
        let version: unknown;
        try { version = await wired(locker, "PRINCIPAL_ROUTING_VERSION"); }
        catch { throw new LaunchGuardError("The V3 locker could not prove principal-routing version 2. New locked launches require the corrected locker and a healthy RPC; use burn only if permanent LP disposal is your intent."); }
        if (BigInt(String(version)) !== 2n) throw new LaunchGuardError("This V3 locker has an incompatible principal route. New locked launches require a verified principal-routing version 2 deployment.");
      }
      if (target.elevatedLaunchPremium && usesV3Liquidity && !isVenue) {
        let version: unknown;
        try { version = await wired(router, "SELL_TAX_POLICY_VERSION"); }
        catch { throw new LaunchGuardError("The V3 router could not prove sell-tax policy version 2. New launches with an elevated launch tax require the corrected router and a healthy RPC."); }
        if (BigInt(String(version)) !== 2n) throw new LaunchGuardError("This V3 router uses an incompatible sell-premium policy. New launches with elevated launch tax require a verified sell-tax policy version 2 deployment.");
      }
      const spacing = Number(await read(factory, wiringAbi, "feeAmountTickSpacing", [target.feeTier]));
      if (!Number.isInteger(spacing) || spacing <= 0) throw new LaunchGuardError("The configured V3 fee tier is not enabled on this factory.");
      if (target.quote && await padRead("quoteAllowed", [address(target.quote.address, "Pairing asset")]) !== true) throw new LaunchGuardError("The pairing asset is no longer enabled by this launcher.");

      if (target.venue === "curve" || target.venue === "bundle-curve") {
        const actual = await padRead("graduator");
        same(actual, graduatorExpected || ZERO, "Curve graduation destination");
        if (target.graduator && !isVenue) {
          const graduator = await code(target.graduator, "Curve graduator");
          same(await wired(graduator, "pad"), launcher, "Curve graduator launcher");
          same(await wired(graduator, "quote"), base, "Curve graduator base asset");
          const graduationFactory = await code(target.graduationFactory, "Curve graduation factory");
          same(await wired(graduator, "factory"), graduationFactory, "Curve graduator factory");
        }
      }
      if (target.venue.startsWith("bundle-")) {
        const bundler = await code(target.bundler, "Opening-buy bundler");
        same(await wired(bundler, "pad"), launcher, "Opening-buy bundler launcher");
        same(await wired(bundler, "router"), router, "Opening-buy bundler router");
        same(await wired(bundler, "base"), base, "Opening-buy bundler base asset");
        same(await wired(bundler, "feeRecipient"), address(feeRecipient, "Fee recipient"), "Opening-buy bundler fee recipient");
      }
    }
    // Recheck after all asynchronous reads. Never let a wallet switch or an RPC mismatch
    // observed during the checks flow through into an approval/signing callback.
    if (await reader.rpcChainId() !== target.chainId) throw new LaunchGuardError("The RPC changed networks during validation. Retry after fixing its configuration.");
    await walletMatches(reader, target);
  } catch (error) {
    const detail = error instanceof LaunchGuardError ? error.message : "The RPC or wallet did not complete the deployment compatibility checks. Retry with a healthy connection; the operator should verify this contract version if it persists.";
    throw new Error(`Launch blocked on ${target.label}: ${detail}`);
  }
}

/** What the checks above ask about a launch on a pad with a v4 venue, for a caller that wants the answers ahead of them (INK
 *  Launcher). A head start and no more: whatever is not in here is asked for in its turn. `codeOf`: the getters whose answers are
 *  contracts to be looked at too. */
export function launchQuestions(t: LaunchGuardTarget): { code: Address[]; read: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }[]; codeOf: string[] } {
  const at = (a: string | undefined): Address[] => (a && /^0x[0-9a-f]{40}$/i.test(a) ? [getAddress(a)] : []);
  const ask = (a: string | undefined, abi: Abi, names: readonly string[], args?: readonly unknown[]) => at(a).flatMap((address) => names.map((functionName) => ({ address, abi, functionName, ...(args ? { args } : {}) })));
  return {
    code: [t.launcher, t.factory, t.base, t.router, t.locker, t.quote?.address].flatMap(at),
    read: [
      ...ask(t.base, wiringAbi, ["decimals"]), ...ask(t.quote?.address, wiringAbi, ["decimals"]),
      ...ask(t.launcher, launchpadAbi, ["BASE_IS_18", "factory", "base", "router", "locker", "FEE_TIER", "feeRecipient", "tradeFeeBps"]),
      ...ask(t.quote ? t.launcher : undefined, launchpadAbi, ["quoteAllowed"], at(t.quote?.address)),
      ...ask(t.router, wiringAbi, ["pad", "quote", "hook", "poolManager", "feeRouter"]),
      ...ask(t.locker, wiringAbi, ["launchpad", "MIN_LOCK", ...(t.lockMode ? ["PRINCIPAL_ROUTING_VERSION"] : [])]),
      ...ask(t.factory, wiringAbi, ["feeAmountTickSpacing"], [t.feeTier]),
    ],
    codeOf: ["hook", "poolManager", "feeRouter"],
  };
}

/** The caller supplies the only side effect; a failed read never invokes it. */
export async function guardedLaunchAction<T>(reader: LaunchGuardReader, target: LaunchGuardTarget, action: () => Promise<T>): Promise<T> {
  await assertLaunchCompatibility(reader, target);
  return action();
}
