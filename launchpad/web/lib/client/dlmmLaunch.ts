"use client";
/** Launching a token onto the HoodPool dynamic bonding curve, which graduates into DLMM.
 *
 *  TWO TRANSACTIONS, and it has to be two. `createConfig` registers the curve template and
 *  `createLaunch` mints against it; the contract separates them so a partner can publish a
 *  template many creators reuse. We create a fresh config per launch because a creator here
 *  is choosing their own opening cap and graduation multiple, and silently reusing someone
 *  else's template would mean the numbers on screen were not the numbers on chain.
 *
 *  The curve arithmetic lives in ./dlmmCurve and is checked against the DEPLOYED contract on
 *  an Arc fork by scripts/dlmm-curve-fork.mjs - five cases, opening FDV matching to 0.0000%.
 */
import { simulateContract, writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { decodeEventLog, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain, dlmmFor, quotesFor } from "@/lib/chains";
import { hoodLaunchpadAbi } from "@/lib/generated/hoodLaunchpad.abi";
import { deriveCurve, CurveError, FEE_DENOMINATOR, MIN_BASE_FEE } from "./dlmmCurve";
import { ensureChain, requireAccount } from "./exec";
import { dlmmQuoteIsWhitelisted } from "./quoteEligibility";

export type DlmmLaunchParams = {
  name: string;
  symbol: string;
  /** Opening fully-diluted cap in WHOLE quote units. Ignored when `openMcapQuoteRaw` is set. */
  openMcapUnits: bigint;
  /** Opening fully-diluted cap in RAW quote units - what the create page sends. */
  openMcapQuoteRaw?: bigint;
  /** Total supply in WHOLE base units. */
  supplyUnits: bigint;
  /** Graduate when the price reaches this multiple of the opening price. */
  graduateAtMultiple: bigint;
  /** Pairing asset. Must be allow-listed on the DLMM factory as a quote asset. */
  quote?: Address;
  /** Creator's share of the trading fee, bps of the non-protocol part. */
  creatorTradingFeeBps?: number;
  /** Opening fee, scaled by FEE_DENOMINATOR (1e9). Decays to the floor over the schedule. */
  cliffFeeNumerator?: bigint;
  floorFeeNumerator?: bigint;
  feePeriods?: number;
  feePeriodSeconds?: number;
};

export type DlmmLaunchResult = {
  configId: bigint;
  launchId: bigint;
  token: Address;
  configTx: `0x${string}`;
  launchTx: `0x${string}`;
  /** What the contract will actually mint, not what was asked for. */
  baseSupplyRaw: bigint;
  capacityQuoteRaw: bigint;
};

export async function launchDlmmClient(chainKey: string, p: DlmmLaunchParams): Promise<DlmmLaunchResult> {
  const cfg = getChain(chainKey);
  const d = dlmmFor(cfg);
  // Named before the wallet is touched. dlmmFor returns null for a partial deployment, and
  // writeContract("") would otherwise surface as viem's opaque "invalid address".
  if (!d) throw new Error(`The DLMM venue is not fully deployed on ${cfg.label}.`);

  const quotes = quotesFor(cfg);
  const quote = (p.quote ?? quotes[0].address) as Address;
  const q = quotes.find((x) => x.address.toLowerCase() === quote.toLowerCase());
  if (!q) throw new Error("That pairing asset is not configured on this chain.");

  const baseDecimals = 18;
  let curve;
  try {
    curve = deriveCurve({
      openMcapUnits: p.openMcapUnits,
      openMcapQuoteRaw: p.openMcapQuoteRaw,
      supplyUnits: p.supplyUnits,
      quoteDecimals: q.decimals,
      baseDecimals,
      graduateAtMultiple: p.graduateAtMultiple,
    });
  } catch (e) {
    // A CurveError is a message written for a creator; anything else is a bug and should not
    // be dressed up as advice.
    if (e instanceof CurveError) throw new Error(e.message);
    throw e;
  }

  const cliff = p.cliffFeeNumerator ?? 30_000_000n; // 3%
  const floor = p.floorFeeNumerator ?? MIN_BASE_FEE; // 0.25%, the contract's own minimum
  if (floor < MIN_BASE_FEE) throw new Error(`The floor fee cannot be below ${Number(MIN_BASE_FEE) / 1e7}%.`);
  if (floor > cliff) throw new Error("The floor fee cannot exceed the opening fee.");
  const periods = p.feePeriods ?? 10;
  const periodSeconds = p.feePeriodSeconds ?? 60;
  // The contract takes a schedule as fully present or fully absent; half of one reverts
  // InvalidFeeSchedule, which reads like a contract bug rather than a form mistake.
  if ((periods === 0) !== (periodSeconds === 0)) {
    throw new Error("A fee schedule needs both a number of periods and a period length, or neither.");
  }

  // Bins per side is the chain's gas budget: graduation mints 2n+1 positions in ONE
  // transaction and Arc refuses anything above 2**24 gas. Clamp rather than let the sale
  // complete and the graduation revert, which is the worst possible moment to find out.
  const binsPerSide = Math.min(20, d.maxBinsPerSide);

  await ensureChain(cfg.chainId);
  const owner = requireAccount();

  // THE FACTORY DECIDES WHAT CAN GRADUATE, so ask it before anything is signed. Only a
  // whitelisted quote can be tokenY of an LB pool. The first HoodLaunchpad never asked, so a
  // curve paired against anything else traded, sold out, and then could not graduate - with
  // every buyer's quote locked inside it. The redeployed launchpad refuses such a config
  // itself; this check stays because it is the one that runs against EITHER contract, and an
  // unreadable answer stops the launch rather than guessing.
  let whitelisted: boolean;
  try {
    whitelisted = await dlmmQuoteIsWhitelisted(chainKey, quote);
  } catch {
    throw new Error(`Could not confirm with ${cfg.label}'s DLMM factory that ${q.symbol} can graduate. Nothing was sent; try again.`);
  }
  if (!whitelisted) {
    throw new Error(`${q.symbol} is not a quote asset on ${cfg.label}'s DLMM factory, so a curve paired against it could never graduate. Pick another pairing asset.`);
  }

  const params = {
    quoteToken: quote,
    sqrtStartPrice: curve.sqrtStartPrice,
    migrationQuoteThreshold: curve.migrationQuoteThreshold,
    fees: {
      cliffFeeNumerator: cliff,
      floorFeeNumerator: floor,
      numberOfPeriods: periods,
      periodFrequency: periodSeconds,
      exponential: false,
    },
    creatorTradingFeeBps: p.creatorTradingFeeBps ?? 5000,
    migrationFeePercent: 0,
    tokenDecimals: baseDecimals,
    binStep: 25,
    migrationBinsPerSide: binsPerSide,
  } as const;
  const segments = curve.segments.map((s) => ({ sqrtPriceUpper: s.sqrtPriceUpper, liquidity: s.liquidity }));

  const sim1 = await simulateContract(wagmiConfig, {
    chainId: cfg.chainId, account: owner, address: d.launchpad as Address,
    abi: hoodLaunchpadAbi, functionName: "createConfig", args: [params, segments],
  });
  const configTx = await writeContract(wagmiConfig, sim1.request);
  const configRcpt = await waitForTransactionReceipt(wagmiConfig, { hash: configTx, chainId: cfg.chainId });
  if (configRcpt.status !== "success") throw new Error("The DLMM config transaction reverted. Nothing was launched.");

  // THE ID THE CHAIN ASSIGNED, not the one the simulation guessed. createConfig returns
  // `_configs.length` at EXECUTION time; any other createConfig mined between the simulation
  // and this transaction shifts it, and createLaunch has no owner check - so launching with the
  // simulated id would launch under SOMEONE ELSE'S template: their quote, their curve, their
  // address collecting the partner share. The event is emitted by this exact call, filtered to
  // this launchpad and to this wallet as partner.
  let configId: bigint | null = null;
  for (const log of configRcpt.logs) {
    if (log.address.toLowerCase() !== (d.launchpad as string).toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: hoodLaunchpadAbi, data: log.data, topics: log.topics });
      if (ev.eventName !== "ConfigCreated") continue;
      const a = ev.args as { configId?: bigint; partner?: string; quoteToken?: string };
      if (typeof a.configId === "bigint" && a.partner?.toLowerCase() === owner.toLowerCase() && a.quoteToken?.toLowerCase() === quote.toLowerCase()) {
        configId = a.configId;
        break;
      }
    } catch {
      // not an event this ABI carries
    }
  }
  if (configId === null) {
    throw new Error(`The config landed in ${configTx} but its ConfigCreated event could not be read, so no launch was sent against a guessed id. Check the transaction before retrying.`);
  }

  const sim2 = await simulateContract(wagmiConfig, {
    chainId: cfg.chainId, account: owner, address: d.launchpad as Address,
    abi: hoodLaunchpadAbi, functionName: "createLaunch", args: [configId, p.name, p.symbol],
  });
  const launchTx = await writeContract(wagmiConfig, sim2.request);
  const rcpt = await waitForTransactionReceipt(wagmiConfig, { hash: launchTx, chainId: cfg.chainId });
  if (rcpt.status !== "success") throw new Error(`The launch transaction ${launchTx} reverted. The config exists (id ${configId}); nothing was minted.`);

  // Prefer the RECEIPT's event over the simulation's return: the simulation ran against a
  // pre-config state and a reorg or a racing launch would shift the id. The chain's own log
  // is the only account of what happened.
  let launchId = (sim2.result as readonly unknown[])[0] as bigint;
  let token = (sim2.result as readonly unknown[])[1] as Address;
  for (const log of rcpt.logs) {
    if (log.address.toLowerCase() !== (d.launchpad as string).toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: hoodLaunchpadAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "LaunchCreated") {
        const a = ev.args as Record<string, unknown>;
        if (typeof a.launchId === "bigint") launchId = a.launchId;
        if (typeof a.token === "string") token = a.token as Address;
        break;
      }
    } catch {
      // Not one of ours, or an event shape this ABI does not carry. Keep the simulated value.
    }
  }

  return {
    configId, launchId, token, configTx, launchTx,
    baseSupplyRaw: curve.baseSupplyRaw, capacityQuoteRaw: curve.capacityQuoteRaw,
  };
}
