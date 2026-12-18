import { registerHooks } from "node:module";
import { encodePacked, keccak256 } from "viem";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith("/arcV3Markets.ts") && ["../arcV3Preparation", "../arcCandidatePreparation"].includes(specifier)) return nextResolve(`${specifier}.ts`, context);
  if (context.parentURL?.endsWith("/arcV3Preparation.ts") && specifier === "./arcCandidatePreparation") return nextResolve(`${specifier}.ts`, context);
  return nextResolve(specifier, context);
} });
const { loadArcV3Markets, ARC_V3_MARKET_USDC, ARC_V3_MARKET_FACTORY } = await import("../../lib/server/arcV3Markets.ts");
const { prepareArcV3Draft, ARC_V3_TOTAL_SUPPLY } = await import("../../lib/arcV3Preparation.ts");
const { arcCandidateSqrtPriceAtTick } = await import("../../lib/arcCandidatePreparation.ts");

// Explicitly synthetic fixtures. Production routes must never import this helper.
export const ARC_V3_FIXTURE = Object.freeze({
  launcher: "0x5555555555555555555555555555555555555555", router: "0x6666666666666666666666666666666666666666",
  locker: "0x7777777777777777777777777777777777777777", platform: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  launcherOwner: "0xcccccccccccccccccccccccccccccccccccccccc", lockerOwner: "0xdddddddddddddddddddddddddddddddddddddddd",
  quote: ARC_V3_MARKET_USDC, factory: ARC_V3_MARKET_FACTORY,
  zero: "0x0000000000000000000000000000000000000000", dead: "0x000000000000000000000000000000000000dead",
  now: 1_800_000_000n, supply: ARC_V3_TOTAL_SUPPLY,
});
export const arcV3FixtureHash = value => `0x${BigInt(value).toString(16).padStart(64, "0")}`;
const a = value => `0x${BigInt(value).toString(16).padStart(40, "0")}`;
const keyOf = (address, name, args = []) => `${address.toLowerCase()}:${name}:${args.map(value => String(value).toLowerCase()).join(",")}`;

export function createArcV3MarketsFixture(options = {}) {
  const C = ARC_V3_FIXTURE;
  const state = { now: C.now, headTimestamp: C.now, deployTimestamp: C.now - 100_000_000n, headNumber: 102n,
    chain: "0x13b2", ...options.state };
  const values = new Map(); const codes = new Map(); const calls = []; const rows = [];
  const set = (address, name, value, args = []) => values.set(keyOf(address, name, args), value);
  const get = (address, name, args = []) => values.get(keyOf(address, name, args));
  const setMany = (address, entries) => { for (const [name, value] of Object.entries(entries)) set(address, name, value); };
  const makePin = address => {
    if (!codes.has(address.toLowerCase())) codes.set(address.toLowerCase(), `0x60${(codes.size + 1).toString(16).padStart(2, "0")}600055`);
    return { address, runtimeHash: keccak256(codes.get(address.toLowerCase())) };
  };
  const manifest = { schemaVersion: 1, ownership: "reviewed-own-deployment", chainId: 5042,
    launcher: { ...makePin(C.launcher), deploymentBlock: 100n, deploymentBlockHash: arcV3FixtureHash(100) },
    router: makePin(C.router), locker: makePin(C.locker), factory: makePin(C.factory), quote: makePin(C.quote),
    launcherOwner: C.launcherOwner, lockerOwner: C.lockerOwner, launcherPendingOwner: C.zero, lockerPendingOwner: C.zero,
    policy: { platform: C.platform, tradeFeeBps: 100, tokenFeeBps: 100, creatorLpFeeBps: 5000, creationFeeUsdcRaw: 2_000_000n, feeTier: 10000, tickSpacing: 200, sellTaxPolicyVersion: 2, principalRoutingVersion: 2 }, launches: [] };
  setMany(C.launcher, { factory: C.factory, usdc: C.quote, router: C.router, locker: C.locker, owner: C.launcherOwner, pendingOwner: C.zero,
    FEE_TIER: 10000, MIN_LOCK: 7776000n, feeRecipient: C.platform, tradeFeeBps: 100, tokenFeeBps: 100, creationFeeUsdc: 2000000n });
  setMany(C.router, { factory: C.factory, base: C.quote, feeTier: 10000, launchpad: C.launcher, platformRecipient: C.platform, platformFeeBps: 100, SELL_TAX_POLICY_VERSION: 2n });
  setMany(C.locker, { launchpad: C.launcher, owner: C.lockerOwner, pendingOwner: C.zero, protocolFeeRecipient: C.platform, creatorFeeBps: 5000, MIN_LOCK: 7776000n, PRINCIPAL_ROUTING_VERSION: 2n });
  set(C.quote, "decimals", 6); set(C.factory, "feeAmountTickSpacing", 200, [10000]);

  function addRow(rowOptions = {}) {
    const index = BigInt(rows.length);
    const tokenIsCurrency0 = rowOptions.tokenIsCurrency0 ?? true;
    const token = a((tokenIsCurrency0 ? 0x1100000000000000000000000000000000000000n : 0x8800000000000000000000000000000000000000n) + index);
    const pool = a(0x9900000000000000000000000000000000000000n + index);
    const creator = a(0xaa00000000000000000000000000000000000000n + index);
    const lpMode = rowOptions.lpMode ?? "lock"; const withdrawn = rowOptions.withdrawn ?? false;
    const elapsed = rowOptions.elapsed ?? (withdrawn ? 7776001n : 3600n); const created = state.headTimestamp - elapsed;
    const base = rowOptions.baseTaxBps ?? 200; const launchTax = rowOptions.launchTaxBps ?? 3000;
    const duration = rowOptions.duration ?? (launchTax > base ? 600n : 0n);
    const percent = bps => `${bps / 100 | 0}.${String(bps % 100).padStart(2, "0")}`;
    const prepared = prepareArcV3Draft({ name: "Fixture V3", symbol: "FV3", startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40",
      creatorTaxPercent: percent(base), launchTaxPercent: percent(launchTax), launchTaxDurationSeconds: duration.toString(), lpMode, lockDurationSeconds: "7776000", tokenIsCurrency0 });
    const lower = prepared.tickLower; const upper = prepared.tickUpper;
    const ownLiquidity = BigInt(prepared.liquidity); const positionOwner = lpMode === "burn" ? C.dead : C.locker;
    const positionKey = keccak256(encodePacked(["address", "int24", "int24"], [positionOwner, lower, upper]));
    const midTick = lower + (upper - lower) / 2;
    const slot = [arcCandidateSqrtPriceAtTick(midTick), midTick, 0, 1, 1, 0, true];
    const originalUnlock = lpMode === "burn" ? 0n : created + 7776000n;
    const unlockTime = rowOptions.unlockTime ?? originalUnlock;
    const beneficiary = rowOptions.beneficiary ?? creator;
    const launch = { creator, pool, lpMode: lpMode === "burn" ? 1 : 0, quote: C.quote, tickLower: lower, tickUpper: upper, unlockTime: originalUnlock,
      createdAt: created, startMarketCapUsdc: 3000000000n, endMarketCapUsdc: 69000000000n, initialBuyUsdc: 40000000n, allocatedBps: 0 };
    const lock = lpMode === "burn" ? [C.zero, C.zero, 0n, false, false, false] : [pool, beneficiary, unlockTime, true, withdrawn, !withdrawn && state.headTimestamp >= unlockTime];
    const lockerPosition = lpMode === "burn" ? [C.zero, 0, 0, C.zero, 0n, false, false] : [pool, lower, upper, beneficiary, unlockTime, true, withdrawn];
    const owedToken = withdrawn ? 0n : 123456789012345678901n; const owedUsdc = withdrawn ? 0n : 3000001n;
    const position = [withdrawn ? 0n : ownLiquidity, 0n, 0n, tokenIsCurrency0 ? owedToken : owedUsdc, tokenIsCurrency0 ? owedUsdc : owedToken];
    const volume = launchTax > base ? C.supply / 50n : 0n;
    const bought = rowOptions.bought ?? volume / 2n;
    const premium = BigInt(launchTax - base);
    let expectedTax = BigInt(base);
    if (launchTax > base) {
      if (elapsed < duration) { const steps = (premium + 499n) / 500n; const timeRate = BigInt(launchTax) - elapsed * steps / duration * 500n; if (timeRate > expectedTax) expectedTax = timeRate; }
      if (bought < volume) { const volumeRate = BigInt(base) + premium * ((volume - bought) * 10n ** 18n / volume) / 10n ** 18n; if (volumeRate > expectedTax) expectedTax = volumeRate; }
    }
    const current = Number(expectedTax);
    const tokenPin = makePin(token); const poolPin = makePin(pool);
    const evidence = { registryIndex: index, token, tokenRuntimeHash: tokenPin.runtimeHash, pool, poolRuntimeHash: poolPin.runtimeHash, creator,
      baseTaxBps: base, launchTaxBps: launchTax, launchTaxDurationSeconds: duration };
    manifest.launches.push(evidence);
    set(C.launcher, "allTokens", token, [index]); set(C.launcher, "getLaunch", launch, [token]); set(C.launcher, "poolOf", pool, [token]);
    set(C.launcher, "quoteOf", C.quote, [token]); set(C.launcher, "isOurPool", true, [pool]);
    set(C.factory, "getPool", pool, [token, C.quote, 10000]); set(C.router, "poolFor", pool, [token]); set(C.router, "quoteFor", C.quote, [token]);
    setMany(pool, { factory: C.factory, token0: tokenIsCurrency0 ? token : C.quote, token1: tokenIsCurrency0 ? C.quote : token, fee: 10000, tickSpacing: 200,
      slot0: slot, liquidity: withdrawn ? 0n : ownLiquidity }); set(pool, "positions", position, [positionKey]);
    setMany(token, { name: "Fixture V3", symbol: "FV3", creator, treasury: creator, launchpad: C.launcher, pair: pool, distributor: C.zero, v2Venue: false,
      decimals: 18, totalSupply: C.supply, platformRecipient: C.platform, platformFeeBps: 100, ANTI_SNIPE_PLATFORM_BPS: 10000,
      maxWalletTokens: 0n, maxSellTokens: 0n, maxWalletWindow: 0, maxSellWindow: 0, launchTaxCount: 0,
      baseTaxBps: base, launchTaxBps: launchTax, currentTaxBps: current, launchTaxDuration: duration, launchTaxVolume: volume,
      boughtVolume: bought, launchTime: created, totalFeeBps: current + 100, taxSplitBps: [base, current - base + 100] });
    for (const recipient of [C.locker, C.router, C.launcher, C.platform]) set(token, "taxExempt", true, [recipient]);
    set(C.locker, "lockInfo", lock, [token]); set(C.locker, "positionOf", lockerPosition, [token]);
    const row = { index, token, pool, creator, tokenIsCurrency0, lpMode, prepared, ownLiquidity, positionKey, position, slot, launch, lock, lockerPosition, evidence,
      base, launchTax, duration, volume, bought, current };
    rows.push(row); set(C.launcher, "tokenCount", BigInt(rows.length)); return row;
  }
  const client = {
    async request(params) { calls.push(["chain", params]); return state.chain; },
    async getBlock(params) { calls.push(["block", params]); const number = params.blockNumber ?? state.headNumber;
      return { number, hash: arcV3FixtureHash(number), timestamp: number === 100n ? state.deployTimestamp : state.headTimestamp }; },
    async getBytecode(params) { calls.push(["code", params]); return codes.get(params.address.toLowerCase()); },
    async readContract(params) { calls.push(["read", params]); const key = keyOf(params.address, params.functionName, params.args);
      if (!values.has(key)) throw new Error(`Missing synthetic getter ${key}`); return values.get(key); },
  };
  const source = { kind: "fixture", manifest, client };
  for (let i = 0; i < (options.count ?? 1); i++) addRow(options.rows?.[i] ?? options.row ?? {});
  if (!rows.length) set(C.launcher, "tokenCount", 0n);
  return { source, client, manifest, rows, calls, values, codes, state, set, get, addRow,
    load: (extra = {}) => loadArcV3Markets({ source, nowSeconds: state.now, ...extra }) };
}
