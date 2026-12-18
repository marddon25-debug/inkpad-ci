import { parseAbi, type Address, type PublicClient } from "viem";
import { ZKSYNC, ZKSYNC_QUOTES, parseZkSyncDeployment } from "./profile";

const abi = parseAbi([
  "function factory() view returns (address)", "function WETH9() view returns (address)",
  "function base() view returns (address)", "function decimals() view returns (uint8)",
  "function symbol() view returns (string)", "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function router() view returns (address)", "function locker() view returns (address)",
  "function launchpad() view returns (address)", "function admin() view returns (address)",
  "function owner() view returns (address)", "function pendingOwner() view returns (address)",
  "function feeRecipient() view returns (address)", "function platformRecipient() view returns (address)",
  "function protocolFeeRecipient() view returns (address)", "function creatorFeeBps() view returns (uint16)",
  "function FEE_TIER() view returns (uint24)", "function feeTier() view returns (uint24)",
  "function tradeFeeBps() view returns (uint16)", "function platformFeeBps() view returns (uint16)",
  "function creationFee() view returns (uint256)", "function MIN_CURVE_VIRTUAL_BASE() view returns (uint256)",
  "function MIN_LOCK() view returns (uint256)", "function PRINCIPAL_ROUTING_VERSION() view returns (uint256)",
  "function SELL_TAX_POLICY_VERSION() view returns (uint256)", "function BASE_IS_18() view returns (bool)",
  "function quoteAllowed(address) view returns (bool)",
  // the rest of the stack (pad v3.1 on zkSync, 2026-10-15)
  "function graduator() view returns (address)", "function pad() view returns (address)",
  "function quote() view returns (address)", "function canonicalV2Factory() view returns (address)",
  "function MAX_IMPACT_BPS() view returns (uint16)", "function feeBps() view returns (uint16)",
  // pad v3.2 (2026-10-16): per-launch platform rate + the one-way V3LP switch
  "function v3lpOff() view returns (bool)", "function tokenFeeBps() view returns (uint16)",
]);

export type ZkSyncCheck = { id: string; ok: boolean; detail: string };

/** Read-only, snapshot-consistent verification, shared by the API and promotion CLI.
 * Failed RPCs return fixed messages: provider URLs/keys must never reach the API. */
export async function verifyZkSync(client: PublicClient, manifest: unknown, now = Date.now()) {
  const checks: ZkSyncCheck[] = [];
  async function check(id: string, work: () => Promise<boolean>) {
    try {
      const ok = await work();
      checks.push({ id, ok, detail: ok ? "Verified" : "Unexpected on-chain value" });
    } catch {
      checks.push({ id, ok: false, detail: "RPC read failed" });
    }
  }
  await check("chain-id", async () => await client.getChainId() === 324);
  if (!checks[0].ok) return { ready: false, networkReady: false, blockNumber: null, checks };
  const block = await client.getBlock({ blockTag: "latest" }).catch(() => null);
  if (!block || block.number == null || Math.abs(now / 1000 - Number(block.timestamp)) > 180) {
    checks.push({ id: "fresh-head", ok: false, detail: "RPC head missing or older than 180 seconds" });
    return { ready: false, networkReady: false, blockNumber: null, checks };
  }
  const blockNumber = block.number;
  const read = (address: Address, functionName: string, args?: readonly unknown[]) =>
    client.readContract({ address, abi, functionName, args, blockNumber } as Parameters<PublicClient["readContract"]>[0]);
  const eq = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();
  const field = (id: string, address: Address, fn: string, expected: unknown, args?: readonly unknown[]) =>
    check(id, async () => eq(await read(address, fn, args), expected));
  async function code(id: string, address: Address, at = blockNumber) {
    await check(id, async () => { const value = await client.getCode({ address, blockNumber: at }); return !!value && value !== "0x"; });
  }
  // Sequential batches bound concurrent requests on the public endpoint.
  await Promise.all([code("factory-code", ZKSYNC.factory), code("weth-code", ZKSYNC.weth), code("quoter-code", ZKSYNC.quoter)]);
  await Promise.all([
    field("factory-tier", ZKSYNC.factory, "feeAmountTickSpacing", 60, [3000]),
    field("base-decimals", ZKSYNC.weth, "decimals", 18), field("base-symbol", ZKSYNC.weth, "symbol", "WETH"),
  ]);
  await Promise.all([
    field("dex-factory", ZKSYNC.dexRouter, "factory", ZKSYNC.factory),
    field("dex-weth", ZKSYNC.dexRouter, "WETH9", ZKSYNC.weth),
    field("quoter-factory", ZKSYNC.quoter, "factory", ZKSYNC.factory),
  ]);
  const networkReady = checks.every((c) => c.ok);
  if (manifest == null) {
    checks.push({ id: "deployment", ok: false, detail: "Launchpad deployment has not been activated" });
    return { ready: false, networkReady, blockNumber: Number(blockNumber), checks };
  }
  const d = parseZkSyncDeployment(manifest);
  if (BigInt(d.fromBlock) > blockNumber) {
    checks.push({ id: "deployment-block", ok: false, detail: "Deployment block is ahead of RPC head" });
    return { ready: false, networkReady, blockNumber: Number(blockNumber), checks };
  }
  for (const [name, address] of Object.entries(d.contracts)) await code(`${name}-code`, address);
  // Prove the scan start covers pad creation, instead of losing early launches.
  await check("scan-start", async () => {
    const before = await client.getCode({ address: d.contracts.launchpad, blockNumber: BigInt(d.fromBlock - 1) });
    const at = await client.getCode({ address: d.contracts.launchpad, blockNumber: BigInt(d.fromBlock) });
    return (!before || before === "0x") && !!at && at !== "0x";
  });
  const expected: [string, Address, string, unknown, (readonly unknown[])?][] = [
    ["pad-factory", d.contracts.launchpad, "factory", ZKSYNC.factory],
    ["pad-base", d.contracts.launchpad, "base", ZKSYNC.weth],
    // pad v3.2 leaves the v3-only LaunchRouter UNWIRED (no v3 pool is ever opened, and a wired router is
    // tax-exempt on every token): the pad's router() is zero there, the deployed router stays in the config.
    ["pad-router", d.contracts.launchpad, "router", d.padV32 ? "0x0000000000000000000000000000000000000000" : d.contracts.router],
    ["pad-locker", d.contracts.launchpad, "locker", d.contracts.locker],
    ["pad-admin", d.contracts.launchpad, "admin", d.platformOwner],
    ["pad-treasury", d.contracts.launchpad, "feeRecipient", d.feeRecipient],
    ["pad-tier", d.contracts.launchpad, "FEE_TIER", 3000],
    ["pad-base-scale", d.contracts.launchpad, "BASE_IS_18", true],
    ["pad-base-allowed", d.contracts.launchpad, "quoteAllowed", true, [ZKSYNC.weth]],
    ["pad-trade-fee", d.contracts.launchpad, "tradeFeeBps", d.tradeFeeBps],
    ["pad-creation-fee", d.contracts.launchpad, "creationFee", d.creationFee],
    ["pad-curve-floor", d.contracts.launchpad, "MIN_CURVE_VIRTUAL_BASE", d.minCurveVirtualBase],
    ["router-pad", d.contracts.router, "launchpad", d.contracts.launchpad],
    ["router-factory", d.contracts.router, "factory", ZKSYNC.factory],
    ["router-base", d.contracts.router, "base", ZKSYNC.weth],
    ["router-tier", d.contracts.router, "feeTier", 3000],
    ["router-fee", d.contracts.router, "platformFeeBps", d.tradeFeeBps],
    ["router-treasury", d.contracts.router, "platformRecipient", d.feeRecipient],
    ["router-policy", d.contracts.router, "SELL_TAX_POLICY_VERSION", 2],
    ["locker-pad", d.contracts.locker, "launchpad", d.contracts.launchpad],
    ["locker-owner", d.contracts.locker, "owner", d.platformOwner],
    ["locker-handover", d.contracts.locker, "pendingOwner", "0x0000000000000000000000000000000000000000"],
    ["locker-treasury", d.contracts.locker, "protocolFeeRecipient", d.feeRecipient],
    ["locker-fee", d.contracts.locker, "creatorFeeBps", d.creatorLpFeeBps],
    ["locker-min-lock", d.contracts.locker, "MIN_LOCK", 90 * 86400],
    ["locker-policy", d.contracts.locker, "PRINCIPAL_ROUTING_VERSION", 2],
    ["presale-pad", d.contracts.presaleVault, "launchpad", d.contracts.launchpad],
    ["presale-base", d.contracts.presaleVault, "base", ZKSYNC.weth],
  ];
  if (d.padV32) {
    expected.push(
      ["pad-v3lp-off", d.contracts.launchpad, "v3lpOff", true],
      ["pad-platform-rate", d.contracts.launchpad, "tokenFeeBps", d.platformFeeBps ?? d.tradeFeeBps],
    );
  }
  // The optional rest of the stack: checked exactly when the manifest names it.
  const o = d.contracts;
  if (o.curveGraduator && o.curveV2Locker) {
    expected.push(
      ["pad-graduator", d.contracts.launchpad, "graduator", o.curveGraduator],
      ["graduator-pad", o.curveGraduator, "pad", d.contracts.launchpad],
      ["graduator-factory", o.curveGraduator, "factory", ZKSYNC.v2Factory],
      ["graduator-pinned-venue", o.curveGraduator, "canonicalV2Factory", ZKSYNC.v2Factory],
      ["graduator-quote", o.curveGraduator, "quote", ZKSYNC.weth],
      ["graduator-locker", o.curveGraduator, "locker", o.curveV2Locker],
      ["v2-locker-graduator", o.curveV2Locker, "launchpad", o.curveGraduator],
      ["v2-locker-min-lock", o.curveV2Locker, "MIN_LOCK", 90 * 86400],
    );
  }
  if (o.bundler) expected.push(["bundler-pad", o.bundler, "pad", d.contracts.launchpad]);
  if (o.quoter) expected.push(["quoter-factory-own", o.quoter, "factory", ZKSYNC.factory]);
  if (o.swapRouter) expected.push(["swap-router-factory", o.swapRouter, "factory", ZKSYNC.factory], ["swap-router-fee-recipient", o.swapRouter, "feeRecipient", d.feeRecipient]);
  if (o.cappedSwapRouter) expected.push(["capped-factory", o.cappedSwapRouter, "factory", ZKSYNC.factory], ["capped-cap", o.cappedSwapRouter, "MAX_IMPACT_BPS", 500]);
  // Every pairing asset the app offers must be allow-listed on the pad (the base is checked above).
  for (const q of ZKSYNC_QUOTES.slice(1)) expected.push([`pad-quote-${q.symbol}`, d.contracts.launchpad, "quoteAllowed", true, [q.address]]);
  // (Every contract's code, the optional ones included, was already checked above, once.)
  for (let i = 0; i < expected.length; i += 3) {
    await Promise.all(expected.slice(i, i + 3).map(([id, address, fn, value, args]) => field(id, address, fn, value, args)));
  }
  return { ready: checks.every((c) => c.ok), networkReady, blockNumber: Number(blockNumber), checks };
}
