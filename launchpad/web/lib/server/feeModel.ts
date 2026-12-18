import "server-only";
import { encodeFunctionData, type Address } from "viem";
import { clientsFor, devAccount, type ChainClients } from "./client";
import { launchpadAbi } from "../generated/launchpad.abi";
import { routerAbi } from "../generated/router.abi";
import { ethUsdInfo, quoteUsd } from "./prices";
import { swrCache, mapLimited } from "./cache";
import { listTokens, getTrades, type TokenSummary, type Trade } from "./read";
import { requireChain } from "../chains";

/**
 * THE ECONOMICS OF A FREE LAUNCH.
 *
 * The question this module answers is "launching costs the creator ~nothing up front, so
 * who pays for it, and how much trading does it take to pay that back". Everything here is
 * measured, never assumed:
 *
 *   - the launch fee the CONTRACT charges  -> launchpad.creationFee()   (0 on every
 *     deployment today, but read live so a future non-zero value can't be missed)
 *   - the fee the platform takes per trade -> router.platformFeeBps() for pool trades,
 *     launchpad.tradeFeeBps() for bonding-curve trades. Two different contracts, two
 *     different numbers, both read from the chain. A hardcoded "1%" here would have been
 *     wrong: the deployed value is 25 bps.
 *   - the gas a launch burns              -> eth_estimateGas against the LIVE launchpad
 *     with a representative launch payload, at the LIVE gas price.
 *
 * ── BREAKEVEN, the whole business case ──────────────────────────────────────────────
 *
 *   One launch costs its payer, in USD:
 *
 *     costUsd = (gasUnits x gasPriceWei / 1e18) x nativeUsd   [+ the OP-stack L1 data fee]
 *
 *   The platform earns, on every trade, feeBps/10_000 of the quote-side amount:
 *
 *     feeUsd(volumeUsd) = volumeUsd x feeBps / 10_000
 *
 *   Set them equal and solve for volume:
 *
 *     breakevenVolumeUsd = costUsd x 10_000 / feeBps
 *
 *   "Volume" is GROSS traded value, so a buy and the sell that follows it are two taxed
 *   events, not one - which is exactly what the ledger below sums out of the trade log, so
 *   the forecast and the actuals are denominated in the same thing.
 *
 *   Worked, with numbers this file returned on 2026-07-31:
 *     Base Sepolia   6,501,638 gas x 0.006 gwei = 3.9e-5 ETH ~ $0.12 -> $0.12 x 10000/25 =    ~$47 of volume
 *     Ethereum Sep.  6,500,813 gas x 1.016 gwei = 6.6e-3 ETH ~ $19.8 -> $19.8 x 10000/25 = ~$7,900 of volume
 *   Same contracts, same fee, a 170x difference in what a free launch has to earn back.
 *   That gap IS the answer to "can we subsidise launches": on an L2, trivially; on L1, only
 *   if the average launch trades five figures.
 *
 * ── WHO ACTUALLY PAYS TODAY ─────────────────────────────────────────────────────────
 *
 *   A connected wallet signs its own launch, so the CREATOR pays the gas and the platform
 *   spends nothing. The unconnected fallback (/api/launch, dev-chains only) signs with the
 *   shared server wallet, and there the PLATFORM eats it. The ledger separates the two by
 *   reading the launch transaction's sender, because "we subsidise launches" and "creators
 *   pay their own gas" are completely different businesses and the operator needs to know
 *   which one is running.
 *
 * Nothing here changes what anyone is charged. It reports; the operator decides.
 */

const ZERO = "0x0000000000000000000000000000000000000000" as Address;

/** The two mechanics the v3 Launchpad can deploy. (The v4 venue is a separate launcher and
 *  is not deployed on any chain served here, so it gets no estimate of its own.) */
export type LaunchMode = "V3LP" | "CURVE";

export interface LaunchCost {
  mode: LaunchMode;
  /** Gas units from a live eth_estimateGas of a representative launch. 0 = node refused. */
  gasUnits: number;
  /** OP-stack L1 data fee for the same calldata, in native units. 0 off OP-stack. */
  l1DataFeeNative: number;
  /** gasUnits x gasPrice + l1DataFee, in native coin. */
  gasNative: number;
  /** Same, in USD. 0 when there is no live USD reference (see `nativeUsdLive`). */
  gasUsd: number;
  /** Everything the creator hands over to launch: gas + any on-chain creation fee. */
  totalUsd: number;
  /** Gross traded value that must flow through this launch before the platform's per-trade
   *  fee repays `totalUsd`. 0 when either input is unknown. */
  breakevenVolumeUsd: number;
}

export interface FeeModel {
  chain: string;
  label: string;
  chainId: number;
  nativeSymbol: string;
  mainnet: boolean;
  /** ms epoch this snapshot was computed. Gas and price both move - always show it. */
  at: number;
  rpcLive: boolean;
  gasPriceGwei: number;
  /** USD per native coin, and whether that is a REAL recent quote. `false` means the
   *  number came off the fixed fallback or a stale cache: show native units, not dollars. */
  nativeUsd: number;
  nativeUsdLive: boolean;
  /** launchpad.creationFee(), denominated in the launchpad's base asset. 0 = free. */
  creationFee: number;
  creationFeeSymbol: string;
  creationFeeUsd: number;
  /** router.platformFeeBps() - the platform's cut of a POOL trade. -1 = unreadable. */
  poolFeeBps: number;
  /** launchpad.tradeFeeBps() - the platform's cut of a BONDING-CURVE trade. -1 = unreadable. */
  curveFeeBps: number;
  costs: LaunchCost[];
  notes: string[];
}

/** USD for the coin gas is paid in. A pegged stable is a definition, not a quote, so it
 *  counts as live; ETH has to come back live from CoinGecko or we refuse to show dollars. */
async function nativeUsdInfo(sym: string): Promise<{ usd: number; live: boolean }> {
  const s = (sym || "").toUpperCase();
  if (s === "ETH" || s === "WETH") return ethUsdInfo();
  const usd = await quoteUsd(s).catch(() => 0);
  return { usd, live: usd > 0 };
}

/** A representative launch, matching the create page's defaults (meme, timelocked LP,
 *  90 days, no tax, canonical quote). The metadata string is deliberately small: a creator
 *  logo rides inside it at ~730 gas per byte, so a probe carrying one would overstate the
 *  cost of the launch most people actually do. */
function probeParams(mode: LaunchMode) {
  const meta = JSON.stringify({ description: "gas probe", sector: "meme", utilityUrl: "" });
  return {
    name: "Gas Probe",
    symbol: "PROBE",
    metadataURI: `data:application/json;utf8,${meta}`,
    mode: mode === "CURVE" ? 1 : 0,
    category: 0,
    taxBps: 0,
    lpMode: 0, // timelock, the create page default
    launchTaxBps: 0,
    launchTaxDuration: 0,
    quote: ZERO,
    lockDuration: 90 * 86400,
    holdersBps: 0,
    marketingBps: 0,
    marketing: ZERO,
  };
}

// The OP-stack gas oracle, at the same predeploy address on every OP chain. eth_estimateGas
// on an L2 returns L2 EXECUTION gas only; the L1 data fee for posting the calldata is billed
// separately and on a busy L1 it can dwarf it. Absent (non-OP chain) the eth_call returns
// "0x", viem fails to decode, and we book zero - which is correct there.
const L1_GAS_ORACLE = "0x420000000000000000000000000000000000000F" as Address;
const l1OracleAbi = [
  { type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ type: "bytes" }], outputs: [{ type: "uint256" }] },
] as const;

async function l1DataFee(c: ChainClients, mode: LaunchMode): Promise<bigint> {
  try {
    const data = encodeFunctionData({ abi: launchpadAbi as any, functionName: "launch", args: [probeParams(mode)] as any });
    return (await c.publicClient.readContract({ address: L1_GAS_ORACLE, abi: l1OracleAbi, functionName: "getL1Fee", args: [data] })) as bigint;
  } catch {
    return 0n; // not an OP-stack chain, or the oracle moved - book nothing rather than guess
  }
}

async function estimateLaunchGas(c: ChainClients, mode: LaunchMode): Promise<bigint> {
  const args = [probeParams(mode)] as any;
  const call = (account: Address) =>
    c.publicClient.estimateContractGas({ account, address: c.addr.launchpad, abi: launchpadAbi as any, functionName: "launch", args });
  try {
    return await call(devAccount.address);
  } catch {
    // Some nodes refuse an estimate from an account with no balance. Retry from a neutral
    // address: launch gas does not depend on the sender, so either answer is the same.
    try {
      return await call("0x0000000000000000000000000000000000000001" as Address);
    } catch {
      return 0n;
    }
  }
}

async function readBps(p: Promise<unknown>): Promise<number> {
  try {
    const v = Number(await p);
    return Number.isFinite(v) && v >= 0 && v <= 10_000 ? v : -1;
  } catch {
    return -1; // unreadable is NOT zero: a zero fee would make breakeven look infinite
  }
}

async function computeModel(chainKey: string): Promise<FeeModel> {
  const cfg = requireChain(chainKey);
  const c = clientsFor(cfg.key);
  const notes: string[] = [];

  const [gasPriceR, creationFeeR, poolFeeBps, curveFeeBps] = await Promise.all([
    c.publicClient.getGasPrice().then((v) => v).catch(() => -1n),
    c.publicClient
      .readContract({ address: c.addr.launchpad, abi: launchpadAbi, functionName: "creationFee" })
      .then((v) => v as bigint)
      .catch(() => -1n),
    readBps(c.publicClient.readContract({ address: c.addr.router, abi: routerAbi, functionName: "platformFeeBps" })),
    readBps(c.publicClient.readContract({ address: c.addr.launchpad, abi: launchpadAbi, functionName: "tradeFeeBps" })),
  ]);

  const rpcLive = gasPriceR >= 0n;
  const gasPrice = rpcLive ? gasPriceR : 0n;
  const { usd: nativeUsd, live: nativeUsdLive } = await nativeUsdInfo(cfg.nativeSymbol);
  if (!nativeUsdLive) notes.push("No live USD quote for the gas coin - amounts shown in native units.");
  if (!rpcLive) notes.push(`${cfg.label} RPC did not answer.`);

  const creationFeeWei = creationFeeR >= 0n ? creationFeeR : 0n;
  const baseDec = c.baseDecimals;
  const creationFee = Number(creationFeeWei) / 10 ** baseDec;
  const creationFeeUsd = creationFee > 0 ? creationFee * (await quoteUsd(c.baseSymbol).catch(() => 0)) : 0;
  if (creationFeeR < 0n) notes.push("Could not read creationFee() - treated as 0.");

  // The fee that pays a launch back is the one charged where that launch trades: a v3-LP
  // token trades in the pool (router), a curve token trades on the curve until it graduates.
  const feeFor = (mode: LaunchMode) => (mode === "CURVE" ? curveFeeBps : poolFeeBps);

  const modes: LaunchMode[] = ["V3LP", "CURVE"];
  const costs: LaunchCost[] = rpcLive
    ? await Promise.all(
        modes.map(async (mode): Promise<LaunchCost> => {
          const [units, l1] = await Promise.all([estimateLaunchGas(c, mode), l1DataFee(c, mode)]);
          const gasNative = (Number(units) * Number(gasPrice) + Number(l1)) / 1e18;
          const gasUsd = nativeUsdLive ? gasNative * nativeUsd : 0;
          const totalUsd = gasUsd + creationFeeUsd;
          const bps = feeFor(mode);
          return {
            mode,
            gasUnits: Number(units),
            l1DataFeeNative: Number(l1) / 1e18,
            gasNative,
            gasUsd,
            totalUsd,
            // breakevenVolume = cost / (bps/10000). Guarded: an unreadable or zero fee has
            // no breakeven at all, and printing Infinity as a business case would be a lie.
            breakevenVolumeUsd: totalUsd > 0 && bps > 0 ? (totalUsd * 10_000) / bps : 0,
          };
        }),
      )
    : modes.map((mode) => ({ mode, gasUnits: 0, l1DataFeeNative: 0, gasNative: 0, gasUsd: 0, totalUsd: 0, breakevenVolumeUsd: 0 }));

  if (rpcLive && costs.some((x) => x.gasUnits === 0)) notes.push("The node refused a gas estimate for at least one mode.");
  if (poolFeeBps < 0 || curveFeeBps < 0) notes.push("A per-trade fee could not be read on-chain.");

  return {
    chain: cfg.key,
    label: cfg.label,
    chainId: cfg.chainId,
    nativeSymbol: cfg.nativeSymbol,
    mainnet: cfg.mainnet === true,
    at: Date.now(),
    rpcLive,
    gasPriceGwei: Number(gasPrice) / 1e9,
    nativeUsd,
    nativeUsdLive,
    creationFee,
    creationFeeSymbol: c.baseSymbol,
    creationFeeUsd,
    poolFeeBps,
    curveFeeBps,
    costs,
    notes,
  };
}

/** Live launch cost + breakeven for one chain. Gas price moves, so this is short-lived. */
export const feeModel = swrCache<[], FeeModel>(computeModel, {
  fresh: 30_000,
  // Served stale (and refreshed in the background) for up to 6 h: the 4 s recompute used to land on whoever
  // opened the owner page after 5 quiet minutes. The rates only move on an owner tx; gas is advisory here.
  stale: 6 * 60 * 60_000,
  max: 32,
  // A create page that already showed a cost must degrade to a slightly old one rather
  // than to an error - the number is advisory, the wallet quotes the real gas at signing.
  serveStaleOnError: true,
});

// ---------------------------------------------------------------------------
// The ledger: what the model above actually produced, on-chain, so far.
// ---------------------------------------------------------------------------

/** How many of the most recent launches the ledger measures. Both sides of the comparison
 *  (gas burned, fees earned) are computed over EXACTLY this set, so `coverage` is never a
 *  full-history numerator over a truncated denominator. */
const WINDOW = 25;

export interface LedgerRow {
  token: string;
  symbol: string;
  /** Gas the launch transaction actually burned, in USD at today's native price. */
  gasUsd: number;
  /** True when the launch tx was sent by the shared platform signer, i.e. WE paid it. */
  subsidised: boolean;
  volumeUsd: number;
  feesUsd: number;
  trades: number;
  /** True when the trade log could not be read for this token. Its volume is NOT zero -
   *  it is unknown, and lumping the two together would flatter the fee side of the model. */
  tradesUnreadable: boolean;
}

export interface FeeLedger {
  chain: string;
  label: string;
  at: number;
  /** Total launches on this chain (whole history, from the on-chain token list). */
  launches: number;
  /** How many of them this ledger actually measured (<= WINDOW). */
  measured: number;
  /** Measured launches whose gas the PLATFORM paid. */
  subsidised: number;
  /** Gas burned by the measured launches, all payers, USD. This is the bill the platform
   *  would carry if launches were gas-free for creators too. */
  launchGasUsd: number;
  /** The slice of `launchGasUsd` the platform has actually already paid. */
  platformGasUsd: number;
  /** Measured launches whose trade history could not be read. While this is non-zero the
   *  fee side is a FLOOR, not a total, and "0% covered" is not a finding. */
  tradesUnreadable: number;
  /** Gross traded value on the measured launches, USD. */
  volumeUsd: number;
  /** Platform fee earned on that volume, USD (curve trades and pool trades priced with
   *  their own bps). */
  feesUsd: number;
  /** feesUsd - launchGasUsd: the model's P&L if the platform paid for every launch. */
  netUsd: number;
  /** feesUsd / launchGasUsd. >= 1 means free launches pay for themselves. 0 when no gas. */
  coverage: number;
  /** The per-trade fee, in bps, that would have made fees exactly equal launch gas over
   *  this window: launchGasUsd / volumeUsd x 10_000. Compare against the bps actually
   *  charged. This is a REPORT, not a change - nothing here rewrites the fee. */
  impliedBpsToCover: number;
  rows: LedgerRow[];
  notes: string[];
}

/** The launch transactions, newest first, from the Launched event log.
 *
 *  Read.ts enumerates tokens from allTokens() because free RPCs refuse archive getLogs -
 *  but a token address alone cannot tell us what its launch cost or who paid, and only the
 *  event carries the transaction hash. So this is a best-effort second source: Blockscout's
 *  keyless full-history endpoint in one call, the public RPC in windows as a fallback, and
 *  an empty list (=> "gas not measurable here") rather than an error when neither answers. */
async function launchTxs(c: ChainClients): Promise<{ token: Address; hash: `0x${string}` }[]> {
  const pick = (logs: any[]) =>
    logs.map((l) => ({ token: l.args?.token as Address, hash: l.transactionHash as `0x${string}` })).filter((x) => x.token && x.hash);
  let latest: bigint;
  try {
    latest = await c.publicClient.getBlockNumber();
  } catch {
    return [];
  }
  if (c.blockscout) {
    try {
      const logs = (await c.logClient.getContractEvents({
        address: c.addr.launchpad,
        abi: launchpadAbi as any,
        eventName: "Launched" as any,
        fromBlock: c.fromBlock,
        toBlock: latest,
      })) as any[];
      return pick(logs);
    } catch {
      /* fall through to the windowed public-RPC scan */
    }
  }
  const out: any[] = [];
  for (let from = c.fromBlock; from <= latest; from += c.logStep + 1n) {
    const to = from + c.logStep > latest ? latest : from + c.logStep;
    try {
      out.push(...((await c.publicClient.getContractEvents({ address: c.addr.launchpad, abi: launchpadAbi as any, eventName: "Launched" as any, fromBlock: from, toBlock: to })) as any[]));
    } catch {
      break; // archive-gated: keep whatever we collected
    }
  }
  return pick(out);
}

/** Gas actually burned by one transaction, in native units, plus its sender.
 *  Read raw (not through viem's typed receipt) so the OP-stack `l1Fee` field survives -
 *  on an L2 that field is a real part of the bill and dropping it understates every launch. */
async function txGas(c: ChainClients, hash: `0x${string}`): Promise<{ native: number; from: string } | null> {
  try {
    const r: any = await c.publicClient.request({ method: "eth_getTransactionReceipt", params: [hash] } as any);
    if (!r) return null;
    const used = BigInt(r.gasUsed ?? 0);
    const price = BigInt(r.effectiveGasPrice ?? r.gasPrice ?? 0);
    const l1 = r.l1Fee ? BigInt(r.l1Fee) : 0n;
    return { native: (Number(used) * Number(price) + Number(l1)) / 1e18, from: String(r.from ?? "") };
  } catch {
    return null;
  }
}

async function computeLedger(chainKey: string): Promise<FeeLedger> {
  const cfg = requireChain(chainKey);
  const c = clientsFor(cfg.key);
  const notes: string[] = [];

  const [model, all, txs] = await Promise.all([
    feeModel(cfg.key),
    listTokens(cfg.key).catch(() => [] as TokenSummary[]),
    launchTxs(c).catch(() => [] as { token: Address; hash: `0x${string}` }[]),
  ]);

  // listTokens is newest-first and is the authoritative launch count; the event log only
  // supplies the transaction hash, so a token with no log still counts as a launch and
  // simply contributes no measured gas.
  const window = all.slice(0, WINDOW);
  const hashByToken = new Map(txs.map((t) => [t.token.toLowerCase(), t.hash]));
  if (window.length && !txs.length) notes.push("Launch transactions are not readable on this chain - gas is not measured here.");

  const platformSigner = devAccount.address.toLowerCase();

  // Receipts first, trade scans second, and the trade phase runs NARROW. A trade scan is a
  // full event sweep per token; firing several at once rate-limits Blockscout, which trips
  // the 60s circuit breaker, which falls through to the public RPC, which refuses archive
  // getLogs and returns nothing. That reads as "this token never traded" - the one wrong
  // answer this page must not give, because it books real gas against fabricated $0 of fees.
  const gasByToken = await mapLimited(window, 4, async (t) => {
    const hash = hashByToken.get(t.address.toLowerCase());
    return hash ? txGas(c, hash) : null;
  });

  const rows = await mapLimited(window, 1, async (t, i): Promise<LedgerRow> => {
    const gas = gasByToken[i];
    // Historical gas was paid in native coin at the time; it is priced here at TODAY's
    // native price, which is the only price we have. Noted below rather than hidden.
    const gasUsd = gas && model.nativeUsdLive ? gas.native * model.nativeUsd : 0;

    // null (not []) on failure: free RPCs refuse archive getLogs, and a failed scan that
    // reads as "no trades" would report $0 of fees against a real gas bill.
    const trades = await getTrades(cfg.key, t.address).catch(() => null as Trade[] | null);
    // Curve trades are denominated in the launchpad's BASE asset and pay tradeFeeBps; pool
    // trades are denominated in the token's own QUOTE asset and pay platformFeeBps. Mixing
    // the two rates (or the two USD conversions) would silently misprice every curve token.
    const poolRate = t.priceBase > 0 && t.priceUsd > 0 ? t.priceUsd / t.priceBase : await quoteUsd(t.quoteSymbol).catch(() => 0);
    const curveRate = await quoteUsd(c.baseSymbol).catch(() => 0);
    let volumeUsd = 0;
    let feesUsd = 0;
    for (const tr of trades ?? []) {
      const onCurve = tr.venue === "curve";
      const bps = onCurve ? model.curveFeeBps : model.poolFeeBps;
      const usd = tr.baseAmount * (onCurve ? curveRate : poolRate);
      if (!Number.isFinite(usd) || usd <= 0) continue;
      volumeUsd += usd;
      // The router skims its cut off the input before the swap, so the logged amount is
      // already net of the fee; fee = volume x bps/10_000 understates it by bps/10_000 of
      // itself (0.25% of the fee at 25 bps). Not worth a second term.
      if (bps > 0) feesUsd += (usd * bps) / 10_000;
    }
    return {
      token: t.address,
      symbol: t.symbol,
      gasUsd,
      subsidised: !!gas && gas.from.toLowerCase() === platformSigner,
      volumeUsd,
      feesUsd,
      trades: trades?.length ?? 0,
      // An empty scan is only believable when the chain agrees the token never traded.
      // getTrades swallows a refused archive-getLogs and returns [], which is
      // indistinguishable from real silence - except that `realBase` only moves on a curve
      // buy and graduation only happens after enough of them. When that on-chain evidence
      // contradicts an empty scan, the scan failed, and saying so beats booking $0 of fees
      // against a real gas bill.
      tradesUnreadable: trades === null || ((trades?.length ?? 0) === 0 && (t.realBase > 0 || t.graduated || t.progressBps > 0)),
    };
  });

  const measured = rows.filter((r) => r.gasUsd > 0).length;
  const launchGasUsd = rows.reduce((s, r) => s + r.gasUsd, 0);
  const platformGasUsd = rows.reduce((s, r) => s + (r.subsidised ? r.gasUsd : 0), 0);
  const volumeUsd = rows.reduce((s, r) => s + r.volumeUsd, 0);
  const feesUsd = rows.reduce((s, r) => s + r.feesUsd, 0);

  if (!model.nativeUsdLive) notes.push("Gas is not priced in USD without a live coin price.");
  else if (measured) notes.push("Historical gas is priced at today's coin price.");
  if (all.length > window.length) notes.push(`Measured over the ${window.length} most recent of ${all.length} launches.`);
  const unreadable = rows.filter((r) => r.tradesUnreadable).length;
  if (unreadable) notes.push(`Trade history unreadable for ${unreadable} of ${rows.length} launches - fees are understated.`);
  else if (rows.length > 0 && feesUsd === 0) notes.push("No trades found. Fees come from the trade log, which some public RPCs refuse to serve.");

  return {
    chain: cfg.key,
    label: cfg.label,
    at: Date.now(),
    launches: all.length,
    measured,
    subsidised: rows.filter((r) => r.subsidised).length,
    launchGasUsd,
    platformGasUsd,
    tradesUnreadable: unreadable,
    volumeUsd,
    feesUsd,
    netUsd: feesUsd - launchGasUsd,
    coverage: launchGasUsd > 0 ? feesUsd / launchGasUsd : 0,
    // Suppressed while any trade history is unreadable: dividing a real gas bill by a volume
    // we know is incomplete would produce an inflated "you should charge N bps", which is
    // exactly the kind of number an operator would act on.
    impliedBpsToCover: unreadable === 0 && volumeUsd > 0 && launchGasUsd > 0 ? (launchGasUsd / volumeUsd) * 10_000 : 0,
    rows: rows.sort((a, b) => b.volumeUsd - a.volumeUsd),
    notes,
  };
}

/** Measured launch economics for one chain. Expensive (event scan + receipts + per-token
 *  trade history), so it is cached hard and degrades to the previous answer on failure. */
export const feeLedger = swrCache<[], FeeLedger>(computeLedger, {
  fresh: 5 * 60_000,
  stale: 30 * 60_000,
  max: 32,
  serveStaleOnError: true,
});
