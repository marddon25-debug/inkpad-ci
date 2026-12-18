// The Uni mirrors MAINNET deploy for the EVM routes, as data: what to send, on which chain, in what
// order, and how to tell from the chain alone that a step is done. One engine, two drivers: the /owner
// panel (the owner's own wallet; components/owner/OwnerMirrorsDeploy.tsx) and the fork rehearsal
// (contracts/script/mirror-owner-rehearsal.mjs). Nothing here signs or holds a key.
//
//   Robinhood Chain MirrorVaultEvm -> Base MirrorRelay (rh)  -> Arc MirrorHubEvm (rh)
//   BNB Chain       MirrorVaultEvm -> Base MirrorRelay (bsc) -> Arc MirrorHubEvm (bsc)
//   Arc: MirrorOracle, MirrorDesk v5 (both hubs), MirrorPegKeeper (Uniswap v4 pools)
//
// Every contract is created through the standard CREATE2 deployer (0x4e59…956C, on all four chains),
// so its address is known before it exists; each mirror is the hub's next CREATE nonce in listing
// order. lib/generated/mirrors-mainnet.json is written from this plan ahead of time (`pending`) and the
// app lists mainnet mirrors once the deploy is confirmed on chain.
import {
  encodeAbiParameters, encodeDeployData, encodeFunctionData, getContractAddress, keccak256, toHex, concatHex,
  type Abi, type Address, type EncodeDeployDataParameters, type EncodeFunctionDataParameters, type Hex, type PublicClient, type ReadContractParameters,
} from "viem";
import artifacts from "@/lib/generated/mirrorArtifacts.json";
import catalog from "@/lib/generated/mirrors.json";
import { MIRROR_ADDED, MIRROR_EVM_SOURCES, MIRROR_FOCUS, type MirrorAsset, type MirrorEvmSource } from "@/lib/mirrors";

export const OWNER: Address = "0xa6274c9b22C127143B201294EDdc51C344444444"; // deployer, owner, guardian, fee recipient
export const QUOTE_SIGNER: Address = "0x1F1cfB5AE2f3B0ae9BbD8bBA572F1F243448a1c5";
export const PRICE_REPORTER: Address = "0xB55cb0ccf5b4A0C44BB51a057d883E6dB9888cD2";
/** The Express has NO operator (owner's call 2026-10-29: users' money only, no bot float): take/redeem
 *  are uncallable. Kept as a constant so the plan states it. */
export const OPERATOR: Address = "0x0000000000000000000000000000000000000000";
/** Express v3's operator: the fill bot (contracts/script/mirror-fill-bot.mjs, key .secrets/mirrors-operator.key).
 *  Owner's call 2026-10-29 "escrow + bot, fee-insured": it draws a waiting buy's USDC under a daily limit
 *  and the insurance cover, buys and locks the real stock, and fast-mints it to the buyer. */
export const FILL_OPERATOR: Address = "0x0A35e02cFD8dFBb859b151ef7446CD115CAa8058";
/** Hub v2 fast mint: signs a voucher for a vault deposit it has checked on the home chain (the
 *  /api/mirror/fast-voucher route, key MIRROR_FAST_KEY). Bounded per mirror by LIMITS.fastCapUsd. */
export const FAST_SIGNER: Address = "0xB824570c64F0364020b105C2E74fd3889140629c";
/** The independent cosigner (launchpad/cosigner, its own Fly app and key). With FAST_SIGNER it forms the 2-of-2
 *  MirrorQuorum every instant voucher needs (owner 2026-10-30: "no single signer can breach the safety"). */
export const COSIGNER: Address = "0x46e9Eebb191B9b4a040D463DC3248142e5E0eEC7";
/** The guardian of the v3 hub, vault and quorums: a key SEPARATE from the owner (owner 2026-10-30: a watchdog key on the
 *  ops Mac, contracts/.secrets/mirrors-guardian.key). It can only narrow (pause, freeze, revoke a signer, lower caps)
 *  and veto what the owner queues; it can never move funds. A stolen owner key alone can therefore move nothing. */
export const GUARDIAN: Address = "0x9b5353970960A6092A5654CAb52502E30a1a1F80";
/** v1 hubs (deployed 2026-10-28, empty): the desk was created knowing these, so its address does too. */
const HUBS_V1 = { robinhood: "0x7b59B8Df7415bB1425D0712c6Fce7c5d1594c2cC", bsc: "0xBE1360D54f4DeFf534aBC8996eCe79Ac85FD970a" } as const;
export const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const USDC_ARC: Address = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const STATE_VIEW: Address = "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b"; // Uniswap v4 StateView on Arc (lib/externalVenues.ts)
const ZERO_ADDR: Address = "0x0000000000000000000000000000000000000000";
/** Price pools (arc-price-pools): USD per stock pool, half USDC + half the stock (owner 2026-11-01: "the minimum, we
 *  just want it to show the real price"; editable on /owner). Uniswap fee tier 0.05% / tick spacing 10. */
export const PRICE_POOL_SEED_USD = 100;
const PRICE_POOL_FEE = 500, PRICE_POOL_SPACING = 10;
/** Active liquidity of a v4 pool (0 = empty or not opened). */
async function poolLiquidity(c: PublicClient, key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }): Promise<bigint> {
  const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
  return (await c.readContract({ address: STATE_VIEW, abi: [{ type: "function", name: "getLiquidity", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "uint128" }] }] as const, functionName: "getLiquidity", args: [id] })) as bigint;
}
const SALT_TAG = "unipad.mirrors.v1";

export const CHAIN = {
  arc: { id: 5042, router: "0xB79791184973589c38e114D43Eb8E4588C283A18" as Address, selector: 6370580034781731079n, name: "Arc", native: "USDC" },
  base: { id: 8453, router: "0x881e3A65B4d4a04dD529061dd0071cf975F58bCD" as Address, selector: 15971525489660198786n, name: "Base", native: "ETH" },
  robinhood: { id: 4663, router: "0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9" as Address, selector: 6180753054346818345n, name: "Robinhood Chain", native: "ETH" },
  bsc: { id: 56, router: "0x34B03Cb9086d7D758AC55af71584F81A598759FE" as Address, selector: 11344663589394136015n, name: "BNB Chain", native: "BNB" },
} as const;

/** Limits, per mirror, in USD (raw units come from the live price at listing time). */
/** sellPayoutPerHourUsd: USDG the sell router may pay out per hour (a payout id can't be proven on chain: this bounds what
 *  even a hijacked signer could redirect before the guardian watchdog revokes it). Raising it waits 2 days in public. */
// owner 2026-10-30: "raise the limits to $250k per hour" (v5: first caps apply at once, before any supply). Worst case
// with BOTH signers stolen: $250k of unbacked fast supply per stock and $250k/hour of sale payouts until the guardian
// watchdog revokes them (it checks every minute).
export const LIMITS = { sellPayoutPerHourUsd: 250_000, fastCapUsd: 50_000, mintCapUsd: 250_000, mintPerDayUsd: 6_000_000, deskTokenCapUsd: 50_000, deskTokenPerDayUsd: 50_000, deskCapUsd: 500_000, deskPerDayUsd: 1_000_000 };
/** MirrorExpress: instant buy/sell at the on-chain price, no pool; per-trade cap and the operator's daily limit. */
export const EXPRESS = { feeBps: 40, maxOrderUsd: 5_000 };
/** Express v3 bot fills: 3% fee (the contract allows up to 5%); 70% of it (2.1% of the order) is drawn
 *  for the route (LI.FI ~$0.21 fixed + swap + the 0.40% fast-mint fee), half of the rest kept as insurance;
 *  the bot moves at most dailyUsd a day, and at most uncoveredUsd beyond what insurance covers is ever
 *  out with it. The app takes bot-filled buys from $25 (below that the fixed fees eat the margin). */
export const FILL = { feeBps: 300, drawCostBps: 7_000, insuranceBps: 5_000, uncoveredUsd: 1_000, dailyUsd: 5_000, minUsd: 25 };
/** The on-demand buy route (owner's call 2026-10-30: "USDC on Arc -> USDG on Robinhood -> TSLA -> UniTSLA on Arc,
 *  one signature, instant"): Relay's solver fronts the bridge in ~1 s and calls MirrorBuyRouter on Robinhood, which
 *  buys the real stock on KyberSwap and locks it in the vault for MirrorCourier on Arc; the courier fast-mints it
 *  and hands it to the buyer. No UniPad float: the buyer's own USDC pays for everything. */
export const ROUTE = {
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address, // Robinhood Chain USDG
  kyber: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5" as Address, // KyberSwap MetaAggregationRouterV2 on Robinhood
  relayDepository: "0x4cD00E387622C35bDDB9b4c962C136462338BC31" as Address, // Relay's depository on Robinhood (sells pay out through it)
};
/** v6 instant buys (MirrorQueueRouter on Robinhood + MirrorBatchCourier on Arc): the bridge call only enqueues, UniPad's
 *  relayer executes and shares one vault deposit / CCIP message per stock per transaction. Its executor is the relayer
 *  (FILL_OPERATOR, key MIRROR_RELAYER_KEY): it pays gas + CCIP in ETH, repaid in USDG up to each buyer's signed cap.
 *  false until the owner has deployed both from /owner: the app file then lists them (scripts/mirrors-mainnet-plan.mjs). */
export const QUEUE_LIVE = false;
const EXECUTOR_FLOAT_WEI = 10n ** 16n; // 0.01 ETH on Robinhood (~180 CCIP fees at $0.13; refilled from its USDG)
/** Which Express the app trades on: "v2" until v3 is deployed and configured from /owner, then "v3". */
export const EXPRESS_LIVE: "v2" | "v3" = "v2";
/** The hub's instant-delivery fee (owner 2026-11-01: no platform fee on Uni stocks; was 40 = 0.4%). Lowering applies at
 *  once on chain (MirrorHubBase.setFastFee: a raise would wait FAST_DELAY), from the /owner "Arc: list" step. */
export const HUB_FAST_FEE_BPS = 0;
const RELAY_FLOAT_WEI = 4n * 10n ** 15n; // 0.004 ETH on each Base relay for its forward hop (~60-75 hops at ~0.00006 ETH each, measured 2026-10-31)
const ORACLE_HEARTBEAT = 3_600; // 1 h (the v2 feeds were configured with this); the keeper refreshes every 50 min (REFRESH_S 3000) and pushes any move > 0.3% at once
export const POOLS = ["TSLA", "NVDA", "AAPL", "MSTR", "CRCL", "SPY"];
const ARC_LIST_CHUNK = 8; // ~1.7M gas per mirror token; Arc caps a transaction at 2^24 gas
const EVM_LIST_CHUNK = 25;

type Art = { abi: readonly unknown[]; bytecode: Hex };
const ART = artifacts as unknown as Record<"MirrorHubEvm" | "MirrorRelay" | "MirrorVaultEvm" | "MirrorOracle" | "MirrorDesk" | "MirrorPegKeeper" | "MirrorExpress" | "MirrorExpressV3" | "MirrorBuyRouter" | "MirrorCourier" | "MirrorSellRouter" | "MirrorQuorum" | "MirrorQueueRouter" | "MirrorBatchCourier", Art>;
const enc = (n: keyof typeof ART, functionName: string, args: unknown[]): Hex =>
  encodeFunctionData({ abi: ART[n].abi as Abi, functionName, args } as unknown as EncodeFunctionDataParameters);
const rd = (c: PublicClient, address: Address, n: keyof typeof ART, functionName: string, args: unknown[] = []): Promise<unknown> =>
  c.readContract({ address, abi: ART[n].abi as Abi, functionName, args } as unknown as ReadContractParameters);

/** The EVM routes this deploy builds. Robinhood first (the owner's call, 2026-10-28): every ticker is
 *  backed by a Robinhood Stock Token. BNB Chain comes later as its own run (add "bsc"): the desk is
 *  created knowing the BNB hub's fixed address, so adding it later needs no redeploy. */
export const ACTIVE: MirrorEvmSource[] = ["robinhood"];

// ---------------------------------------------------------------- which backing per ticker
export interface PlannedAsset extends MirrorAsset { source: MirrorEvmSource }
type CatRow = MirrorAsset & { rt50kBps?: number | null };

/** One backing per ticker on the ACTIVE routes: the deepest at $50k (rt50kBps) among the ticker's
 *  rows there. Tickers with no row on an active route wait for a later run. Catalog order. */
export function plannedAssets(active: MirrorEvmSource[] = ACTIVE): PlannedAsset[] {
  const c = catalog as unknown as { assets: CatRow[]; alternates?: CatRow[] };
  const out: PlannedAsset[] = [];
  for (const primary of c.assets) {
    const rows = [primary, ...(c.alternates ?? []).filter((x) => x.symbol === primary.symbol)].filter((r) => (active as string[]).includes(r.source));
    if (!rows.length) continue;
    const depth = (r: CatRow) => (typeof r.rt50kBps === "number" ? r.rt50kBps : 1e9);
    const pick = rows.reduce((a, b) => (depth(b) < depth(a) ? b : a));
    out.push({ ...pick, source: pick.source as MirrorEvmSource });
  }
  return out;
}

// ---------------------------------------------------------------- addresses (CREATE2, then hub nonces)
const salt = (name: string) => keccak256(toHex(`${SALT_TAG}:${name}`));
function initcode(n: keyof typeof ART, args: unknown[]): Hex {
  return encodeDeployData({ abi: ART[n].abi as Abi, bytecode: ART[n].bytecode, args } as unknown as EncodeDeployDataParameters);
}
interface Deployable { key: string; chainId: number; art: keyof typeof ART; args: unknown[]; address: Address; initcode: Hex; salt: Hex }
function deployable(key: string, chainId: number, art: keyof typeof ART, args: unknown[]): Deployable {
  const code = initcode(art, args);
  const s = salt(key);
  return { key, chainId, art, args, initcode: code, salt: s, address: getContractAddress({ from: CREATE2_DEPLOYER, salt: s, bytecode: code, opcode: "CREATE2" }) };
}

export interface Plan {
  hub: Record<MirrorEvmSource, Deployable>;
  relay: Record<MirrorEvmSource, Deployable>;
  vault: Record<MirrorEvmSource, Deployable>;
  oracle: Deployable;
  desk: Deployable;
  keeper: Deployable;
  express: Deployable;
  expressV3: Deployable;
  courier: Deployable;
  buyRouter: Deployable;
  sellRouter: Deployable;
  quorum: { arc: Deployable; robinhood: Deployable };
  batchCourier: Deployable;
  queueRouter: Deployable;
  assets: (PlannedAsset & { token: Address })[];
}

export function mirrorsPlan(): Plan {
  const src: MirrorEvmSource[] = ["robinhood", "bsc"];
  // v2 (fast mint), v3 (an intermediate build, deployed 2026-10-30 then retired), v4 (the audited release: 2-of-2
  // quorum, separate guardian, timelocks): each time new hub, relay and vault keys, since their wiring is one-shot.
  // v5 (2026-10-30): the hub lets an amount CCIP hasn't confirmed yet be redeemed to the instant sell router (sells
  // right after a buy, no 40-min wait). v4 held only the owner's own test buys.
  // None of the earlier ones holds anything (supply 0, vaults empty).
  const hub = Object.fromEntries(src.map((k) => [k, deployable(`hub.v5.${k}`, CHAIN.arc.id, "MirrorHubEvm", [CHAIN.arc.router, CHAIN.base.selector, OWNER, GUARDIAN])])) as Plan["hub"];
  const relay = Object.fromEntries(src.map((k) => [k, deployable(`relay.v5.${k}`, CHAIN.base.id, "MirrorRelay", [CHAIN.base.router, CHAIN[k].selector, CHAIN.arc.selector, OWNER])])) as Plan["relay"];
  const vault = Object.fromEntries(src.map((k) => [k, deployable(`vault.v5.${k}`, CHAIN[k].id, "MirrorVaultEvm", [CHAIN[k].router, CHAIN.base.selector, OWNER])])) as Plan["vault"];
  const oracle = deployable("oracle", CHAIN.arc.id, "MirrorOracle", [OWNER, OWNER, PRICE_REPORTER]);
  const desk = deployable("desk", CHAIN.arc.id, "MirrorDesk", [USDC_ARC, [HUBS_V1.robinhood, HUBS_V1.bsc], OWNER, QUOTE_SIGNER, OWNER, 30, oracle.address]); // 30 = the constructor fee it was DEPLOYED with (its address depends on it); the live fee is set on /owner (40 since 2026-10-29)
  const keeper = deployable("keeper", CHAIN.arc.id, "MirrorPegKeeper", [POOL_MANAGER, USDC_ARC, oracle.address, OWNER, OWNER]);
  const express = deployable("express", CHAIN.arc.id, "MirrorExpress", [USDC_ARC, oracle.address, desk.address, OWNER, OPERATOR, OPERATOR, OWNER, EXPRESS.feeBps, usdc(EXPRESS.maxOrderUsd)]);
  const expressV3 = deployable("express.v3", CHAIN.arc.id, "MirrorExpressV3", [USDC_ARC, oracle.address, desk.address, OWNER, FILL_OPERATOR, FILL_OPERATOR, OWNER, EXPRESS.feeBps, usdc(EXPRESS.maxOrderUsd)]);
  const signers = [FAST_SIGNER, COSIGNER];
  const quorum = {
    arc: deployable("quorum.arc.v5", CHAIN.arc.id, "MirrorQuorum", [OWNER, GUARDIAN, signers, 2n]),
    robinhood: deployable("quorum.robinhood.v5", CHAIN.robinhood.id, "MirrorQuorum", [OWNER, GUARDIAN, signers, 2n]),
  };
  const courier = deployable("courier.v5", CHAIN.arc.id, "MirrorCourier", [hub.robinhood.address, quorum.arc.address, OWNER]);
  const buyRouter = deployable("buy-router.v5", CHAIN.robinhood.id, "MirrorBuyRouter", [ROUTE.usdg, ROUTE.kyber, vault.robinhood.address, courier.address, OWNER]);
  const sellRouter = deployable("sell-router.v5", CHAIN.robinhood.id, "MirrorSellRouter", [ROUTE.usdg, ROUTE.kyber, vault.robinhood.address, ROUTE.relayDepository, quorum.robinhood.address, OWNER, GUARDIAN, usdc(LIMITS.sellPayoutPerHourUsd)]);
  // v6 (2026-11-01): no hub, vault or quorum change; two new contracts beside v5's courier and buy router
  const batchCourier = deployable("batch-courier.v6", CHAIN.arc.id, "MirrorBatchCourier", [hub.robinhood.address, quorum.arc.address, OWNER]);
  const queueRouter = deployable("queue-router.v6", CHAIN.robinhood.id, "MirrorQueueRouter", [ROUTE.usdg, ROUTE.kyber, vault.robinhood.address, batchCourier.address, FILL_OPERATOR]);
  const nonce: Record<MirrorEvmSource, number> = { robinhood: 1, bsc: 1 }; // a contract's first CREATE nonce
  // v3 lists only the focus stocks (owner 2026-10-30: "gas at the minimal"): each Arc listing is ~1.7M gas
  // the focus set first (catalog order: the live tokens' addresses), then MIRROR_ADDED in its own order (appended)
  const planned = plannedAssets();
  const order = [...planned.filter((a) => (MIRROR_FOCUS as readonly string[]).includes(a.symbol)), ...MIRROR_ADDED.flatMap((x) => planned.filter((a) => a.symbol === x))];
  const assets = order.map((a) => ({ ...a, token: getContractAddress({ from: hub[a.source].address, nonce: BigInt(nonce[a.source]++) }) }));
  return { hub, relay, vault, oracle, desk, keeper, express, expressV3, courier, buyRouter, sellRouter, quorum, batchCourier, queueRouter, assets };
}

// ---------------------------------------------------------------- steps
export type Call = { to: Address; data: Hex; value?: bigint };
/** Batches: each runs as ONE atomic wallet batch where the wallet can (EIP-5792), else call by call. */
export type Batches = Call[][];
export interface StepCtx {
  read: (chainId: number) => PublicClient;
  /** USD per whole RAW token, by ticker (from /api/mirror/prices). */
  prices: Record<string, number>;
  /** arc-price-pools: USD per stock pool, split half USDC / half the stock (default PRICE_POOL_SEED_USD). */
  poolSeedUsd?: number;
}
export interface Step {
  id: string;
  chainId: number;
  title: string;
  /** Done (read from the chain), with a short progress note. */
  status: (ctx: StepCtx) => Promise<{ done: boolean; note: string }>;
  /** What is still to send (empty when done). */
  build: (ctx: StepCtx) => Promise<Batches>;
}

/** Is there code at `a`? An RPC that fails to answer is an ERROR, never "no": a deploy or a listing
 *  decided on a failed read would be resent over what already exists (a CREATE2 that reverts, or a
 *  second listing that shifts every planned token address). Three tries, then throw. */
async function has(c: PublicClient, a: Address): Promise<boolean> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const code = await c.getCode({ address: a });
      return !!code && code !== "0x";
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw new Error(`couldn't read ${a} from the chain (RPC didn't answer): try again in a moment. ${(last as Error)?.message?.slice(0, 120) ?? ""}`);
}
const ZERO32 = "0x" + "0".repeat(64);
const create2Call = (d: Deployable): Call => ({ to: CREATE2_DEPLOYER, data: concatHex([d.salt, d.initcode]) });
const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const rawFor = (usd: number, price: number, dec: number) => (BigInt(Math.floor((usd / price) * 1e6)) * 10n ** BigInt(dec)) / 1_000_000n;
const perSec = (perDay: bigint) => (perDay / 86_400n > 0n ? perDay / 86_400n : 1n);
const usdc = (usd: number) => BigInt(Math.round(usd * 1e6));

function deployStep(id: string, title: string, ds: Deployable[], group: number[][]): Step {
  return {
    id, chainId: ds[0].chainId, title,
    status: async ({ read }) => {
      const live = await Promise.all(ds.map((d) => has(read(d.chainId), d.address)));
      return { done: live.every(Boolean), note: `${live.filter(Boolean).length}/${ds.length} deployed` };
    },
    build: async ({ read }) => {
      const live = await Promise.all(ds.map((d) => has(read(d.chainId), d.address)));
      return group.map((g) => g.filter((i) => !live[i]).map((i) => create2Call(ds[i]))).filter((b) => b.length);
    },
  };
}

export function mirrorsSteps(plan = mirrorsPlan()): Step[] {
  const P = plan;
  const src = ACTIVE;
  const of = (s: MirrorEvmSource) => P.assets.filter((a) => a.source === s);
  const steps: Step[] = [];

  // FIRST: the old P2P Express (v2, live) is retired (audit 2026-10-30 F1/F2: its waiting-sell queue could be clogged and kept
  // stale prices): halted, so nothing trades on it. The instant routes do all buying and selling.
  steps.push({
    id: "arc-express-halt", chainId: CHAIN.arc.id, title: "Arc: halt the old Express (the instant routes replace it)",
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      if (!(await has(c, P.express.address))) return { done: true, note: "not deployed" };
      const h = await rd(c, P.express.address, "MirrorExpress", "halted").then(Boolean).catch(() => false);
      return { done: h, note: h ? "halted" : "trading" };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      if (!(await has(c, P.express.address))) return [];
      const h = await rd(c, P.express.address, "MirrorExpress", "halted").then(Boolean).catch(() => false);
      return h ? [] : [[{ to: P.express.address, data: enc("MirrorExpress", "setHalted", [true]) }]];
    },
  });
  const hubs = src.map((s) => P.hub[s]);
  steps.push(deployStep("arc-deploy", `Arc: hub${hubs.length > 1 ? "s" : ""}, signer quorum, courier (oracle, desk already live)`, [...hubs, P.oracle, P.desk, P.keeper, P.quorum.arc, P.courier], [hubs.map((_, i) => i), [hubs.length, hubs.length + 1], [hubs.length + 2], [hubs.length + 3, hubs.length + 4]]));
  steps.push(deployStep("base-deploy", `Base: the relay${src.length > 1 ? "s" : ""}`, src.map((s) => P.relay[s]), src.map((_, i) => [i])));
  // the vault, its signer quorum and the instant routers: all exist before the vault is configured (its instant-sell
  // caps go in before it can take any deposit: audit 2026-10-30 F3)
  for (const s of src) {
    steps.push(s === "robinhood"
      ? deployStep(`${s}-deploy`, `${CHAIN[s].name}: the vault, signer quorum, buy + sell routers`, [P.vault[s], P.quorum.robinhood, P.sellRouter, P.buyRouter], [[0, 1], [2, 3]])
      : deployStep(`${s}-deploy`, `${CHAIN[s].name}: the vault`, [P.vault[s]], [[0]]));
  }

  // Base: wire each relay to its vault + hub (one-shot) and fund its forward float.
  steps.push({
    id: "base-wire", chainId: CHAIN.base.id, title: "Base: wire the relay",
    status: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const r = await Promise.all(src.map(async (s) => {
        const v = (await rd(c, P.relay[s].address, "MirrorRelay", "vault").catch(() => null)) as Address | null;
        return !!v && v.toLowerCase() === P.vault[s].address.toLowerCase();
      }));
      return { done: r.every(Boolean), note: `${r.filter(Boolean).length}/${src.length} wired` };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const out: Batches = [];
      for (const s of src) {
        const v = (await rd(c, P.relay[s].address, "MirrorRelay", "vault").catch(() => null)) as Address | null;
        if (!v || /^0x0+$/.test(v)) out.push([{ to: P.relay[s].address, data: enc("MirrorRelay", "wire", [P.vault[s].address, P.hub[s].address]) }]);
      }
      return out;
    },
  });

  // ORDER (audit 2026-10-30 F1-F3): each side is fully configured (listed, quorum, fee, first caps) BEFORE it is wired,
  // the hub before the vault: until the vault is wired nothing can be deposited, until the hub is wired nothing minted,
  // so every first cap applies at once and nobody can push one into the 2-day queue. A queued cap shows its time and
  // is applied (never re-sent) when due. Reads that fail throw: a step never reports done on a read it couldn't make.
  const now = () => BigInt(Math.floor(Date.now() / 1000));
  const capCalls = async (c: PublicClient, kind: "MirrorHubEvm" | "MirrorVaultEvm", at: Address, key: Address, want: bigint): Promise<{ calls: Call[]; ok: boolean; queued?: bigint }> => {
    const [cap, pendAt] = (await Promise.all([rd(c, at, kind, "fastCap", [key]), rd(c, at, kind, "pendingFastCapAt", [key])])) as [bigint, bigint];
    if (cap > 0n && pendAt === 0n) return { calls: [], ok: true };
    if (pendAt > 0n) return pendAt <= now() ? { calls: [{ to: at, data: enc(kind, "applyFastCap", [key]) }], ok: false } : { calls: [], ok: false, queued: pendAt };
    return { calls: [{ to: at, data: enc(kind, "setFastCap", [key, want]) }], ok: false };
  };
  const needPrices = (prices: Record<string, number>, rows: PlannedAsset[]) => {
    const miss = rows.filter((a) => !(prices[a.symbol] > 0)).map((a) => a.symbol);
    if (miss.length) throw new Error(`no live price for ${miss.join(", ")}: retry shortly (nothing was sent)`);
  };

  // Arc: list the mirrors (plan order = CREATE nonces), the quorum, fee and every first cap, THEN wire the hub.
  steps.push({
    id: "arc-list", chainId: CHAIN.arc.id, title: `Arc: list ${P.assets.length} Uni tokens, signer quorum, instant caps, then wire the hub`,
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      let ok = true;
      const notes: string[] = [];
      for (const s of src) {
        const hub = P.hub[s].address;
        if (!(await has(c, hub))) return { done: false, note: "deploy first" };
        const [rs, q, fb, ft] = await Promise.all([rd(c, hub, "MirrorHubEvm", "remoteSender"), rd(c, hub, "MirrorHubEvm", "fastSigner"), rd(c, hub, "MirrorHubEvm", "fastFeeBps"), rd(c, hub, "MirrorHubEvm", "fastFeeTo")]);
        const live = await Promise.all(of(s).map((a) => has(c, a.token)));
        const n = live.filter(Boolean).length;
        let capped = 0;
        let queued = 0;
        for (const a of of(s)) {
          if (!(await has(c, a.token))) continue;
          const [cap, pend] = (await Promise.all([rd(c, hub, "MirrorHubEvm", "fastCap", [a.token]), rd(c, hub, "MirrorHubEvm", "pendingFastCapAt", [a.token])])) as [bigint, bigint];
          if (cap > 0n && pend === 0n) capped++;
          if (pend > 0n) queued++;
        }
        const good = rs !== ZERO32 && String(q).toLowerCase() === P.quorum.arc.address.toLowerCase() && Number(fb) === HUB_FAST_FEE_BPS && String(ft).toLowerCase() === OWNER.toLowerCase();
        ok &&= good && n === of(s).length && capped === of(s).length;
        notes.push(`${n}/${of(s).length} listed · ${capped}/${of(s).length} capped${queued ? ` (${queued} queued)` : ""} · ${good ? "quorum + fee + wired" : "quorum/fee/wiring pending"}`);
      }
      return { done: ok, note: notes.join(" | ") };
    },
    build: async ({ read, prices }) => {
      const c = read(CHAIN.arc.id);
      const out: Batches = [];
      for (const s of src) {
        const hub = P.hub[s].address;
        const rows = of(s);
        needPrices(prices, rows);
        // 1. list, in plan order from the first unlisted (the nonce sequence the addresses were computed from)
        const live = await Promise.all(rows.map((a) => has(c, a.token)));
        const first = live.indexOf(false);
        if (first >= 0) {
          for (const ch of chunks(rows.slice(first), ARC_LIST_CHUNK)) {
            const ls = ch.map((a) => ({
              name: a.mirrorName, symbol: a.mirrorSymbol, decimals: a.decimals, underlying: a.underlying,
              mintCap: rawFor(LIMITS.mintCapUsd, prices[a.symbol], a.decimals), mintRatePerSec: perSec(rawFor(LIMITS.mintPerDayUsd, prices[a.symbol], a.decimals)),
              minRedeem: 10n ** BigInt(a.decimals) / 1000n,
            }));
            out.push([{ to: hub, data: enc("MirrorHubEvm", "listStocks", [ls]) }]);
          }
        }
        // 2. quorum, fee and first caps (the tokens exist by the time these run: the batches go in order)
        const cfg: Call[] = [];
        const [q, fb, ft] = await Promise.all([rd(c, hub, "MirrorHubEvm", "fastSigner"), rd(c, hub, "MirrorHubEvm", "fastFeeBps"), rd(c, hub, "MirrorHubEvm", "fastFeeTo")]);
        if (String(q).toLowerCase() !== P.quorum.arc.address.toLowerCase()) cfg.push({ to: hub, data: enc("MirrorHubEvm", "setFastSigner", [P.quorum.arc.address]) });
        if (Number(fb) !== HUB_FAST_FEE_BPS || String(ft).toLowerCase() !== OWNER.toLowerCase()) cfg.push({ to: hub, data: enc("MirrorHubEvm", "setFastFee", [HUB_FAST_FEE_BPS, OWNER]) });
        for (const a of rows) {
          const want = rawFor(LIMITS.fastCapUsd, prices[a.symbol], a.decimals);
          if (!(await has(c, a.token))) { cfg.push({ to: hub, data: enc("MirrorHubEvm", "setFastCap", [a.token, want]) }); continue; }
          cfg.push(...(await capCalls(c, "MirrorHubEvm", hub, a.token, want)).calls);
        }
        // v5: the instant sell router (set once) may take amounts CCIP hasn't confirmed yet
        if (s === "robinhood" && String(await rd(c, hub, "MirrorHubEvm", "sellRouter")).toLowerCase() !== P.sellRouter.address.toLowerCase()) cfg.push({ to: hub, data: enc("MirrorHubEvm", "setSellRouter", [P.sellRouter.address]) });
        for (const ch of chunks(cfg, 10)) out.push(ch);
        // 3. wired LAST
        if ((await rd(c, hub, "MirrorHubEvm", "remoteSender")) === ZERO32) out.push([{ to: hub, data: enc("MirrorHubEvm", "wireRelay", [P.relay[s].address]) }]);
      }
      return out;
    },
  });

  // Each vault: list its tokens with release limits, the instant-sell quorum + router and every first cap, THEN wire it
  // (after the hub: a deposit can only exist once both sides are fully configured).
  for (const s of src) {
    steps.push({
      id: `${s}-list`, chainId: CHAIN[s].id, title: `${CHAIN[s].name}: list ${of(s).length} tokens${s === "robinhood" ? ", instant-sell quorum + caps" : ""}, then wire the vault`,
      status: async ({ read }) => {
        const c = read(CHAIN[s].id);
        const v = P.vault[s].address;
        if (!(await has(c, v))) return { done: false, note: "deploy first" };
        const relay = (await rd(c, v, "MirrorVaultEvm", "relay")) as Address;
        let n = 0, capped = 0, queued = 0;
        for (const a of of(s)) {
          const cfg = (await rd(c, v, "MirrorVaultEvm", "tokenCfg", [a.underlying])) as unknown as [boolean];
          if (cfg[0]) n++;
          if (s === "robinhood") {
            const [cap, pend] = (await Promise.all([rd(c, v, "MirrorVaultEvm", "fastCap", [a.underlying]), rd(c, v, "MirrorVaultEvm", "pendingFastCapAt", [a.underlying])])) as [bigint, bigint];
            if (cap > 0n && pend === 0n) capped++;
            if (pend > 0n) queued++;
          }
        }
        let fastOk = true;
        if (s === "robinhood") {
          const [q, to] = await Promise.all([rd(c, v, "MirrorVaultEvm", "fastSigner"), rd(c, v, "MirrorVaultEvm", "fastTo")]);
          const g = await rd(c, v, "MirrorVaultEvm", "guardian");
          fastOk = String(q).toLowerCase() === P.quorum.robinhood.address.toLowerCase() && String(to).toLowerCase() === P.sellRouter.address.toLowerCase() && capped === of(s).length && String(g).toLowerCase() === GUARDIAN.toLowerCase();
        }
        const wired = relay.toLowerCase() === P.relay[s].address.toLowerCase();
        return { done: wired && n === of(s).length && fastOk, note: `${n}/${of(s).length} listed${s === "robinhood" ? ` · ${capped}/${of(s).length} instant-sell caps${queued ? ` (${queued} queued)` : ""}` : ""} · ${wired ? "wired" : "not wired yet"}` };
      },
      build: async ({ read, prices }) => {
        const c = read(CHAIN[s].id);
        const v = P.vault[s].address;
        const out: Batches = [];
        // the hub first: never open a vault whose hub isn't fully configured
        const ac = read(CHAIN.arc.id);
        if ((await rd(ac, P.hub[s].address, "MirrorHubEvm", "remoteSender")) === ZERO32) throw new Error("Run the Arc step first (hub listed, capped and wired): nothing was sent");
        needPrices(prices, of(s));
        const todo: PlannedAsset[] = [];
        for (const a of of(s)) {
          const cfg = (await rd(c, v, "MirrorVaultEvm", "tokenCfg", [a.underlying])) as unknown as [boolean];
          if (!cfg[0]) todo.push(a);
        }
        for (const ch of chunks(todo, EVM_LIST_CHUNK)) {
          const caps = ch.map((a) => rawFor(LIMITS.mintCapUsd, prices[a.symbol], a.decimals));
          const rates = ch.map((a) => perSec(rawFor(LIMITS.mintPerDayUsd, prices[a.symbol], a.decimals)));
          out.push([{ to: v, data: enc("MirrorVaultEvm", "listTokens", [ch.map((a) => a.underlying), ch.map((a) => 10n ** BigInt(a.decimals) / 1000n), caps, rates]) }]);
        }
        if (s === "robinhood") {
          const fast: Call[] = [];
          if (String(await rd(c, v, "MirrorVaultEvm", "guardian")).toLowerCase() !== GUARDIAN.toLowerCase()) fast.push({ to: v, data: enc("MirrorVaultEvm", "setGuardian", [GUARDIAN]) });
          const [q, to] = await Promise.all([rd(c, v, "MirrorVaultEvm", "fastSigner"), rd(c, v, "MirrorVaultEvm", "fastTo")]);
          if (String(q).toLowerCase() !== P.quorum.robinhood.address.toLowerCase() || String(to).toLowerCase() !== P.sellRouter.address.toLowerCase()) {
            fast.push({ to: v, data: enc("MirrorVaultEvm", "setFast", [P.quorum.robinhood.address, P.sellRouter.address]) });
          }
          for (const a of of(s)) {
            const want = rawFor(LIMITS.fastCapUsd, prices[a.symbol], a.decimals);
            const listed = !todo.includes(a);
            if (!listed) { fast.push({ to: v, data: enc("MirrorVaultEvm", "setFastCap", [a.underlying, want]) }); continue; }
            fast.push(...(await capCalls(c, "MirrorVaultEvm", v, a.underlying as Address, want)).calls);
          }
          for (const ch of chunks(fast, 10)) out.push(ch);
        }
        const relay = (await rd(c, v, "MirrorVaultEvm", "relay")) as Address;
        if (/^0x0+$/.test(relay)) out.push([{ to: v, data: enc("MirrorVaultEvm", "wireRelay", [P.relay[s].address]) }]);
        return out;
      },
    });
  }

  // Arc: oracle feeds + first prices (the owner is the guardian). No pools and no desk inventory: the
  // Express trades at this price (owner's call 2026-10-29: no platform liquidity).
  steps.push({
    id: "arc-config", chainId: CHAIN.arc.id, title: "Arc: on-chain prices",
    status: async ({ read }) => {
      const c = read(CHAIN.arc.id);
      const priced = await Promise.all(P.assets.map((a) => rd(c, P.oracle.address, "MirrorOracle", "priceOf", [a.token]).then((x) => (x as unknown as [bigint])[0] > 0n).catch(() => false)));
      const np = priced.filter(Boolean).length;
      return { done: np === P.assets.length, note: `${np}/${P.assets.length} priced` };
    },
    build: async ({ read, prices }) => {
      const c = read(CHAIN.arc.id);
      const out: Batches = [];
      const toks = P.assets.map((a) => a.token);
      const feeds = await Promise.all(toks.map((t) => rd(c, P.oracle.address, "MirrorOracle", "feeds", [t]).then((x) => Number((x as unknown as unknown[])[5])).catch(() => 0)));
      const unconf = toks.filter((_, i) => feeds[i] === 0);
      if (unconf.length) out.push([{ to: P.oracle.address, data: enc("MirrorOracle", "configure", [unconf, ORACLE_HEARTBEAT]) }]);
      const firsts: { token: Address; price: bigint }[] = [];
      for (const a of P.assets) {
        const p = (await rd(c, P.oracle.address, "MirrorOracle", "priceOf", [a.token]).catch(() => [0n])) as unknown as [bigint];
        if (p[0] === 0n && prices[a.symbol] > 0) firsts.push({ token: a.token, price: BigInt(Math.round(prices[a.symbol] * 1e8)) });
      }
      const now = BigInt(Math.floor(Date.now() / 1000) - 30);
      for (const ch of chunks(firsts, 30)) out.push([{ to: P.oracle.address, data: enc("MirrorOracle", "confirmPrices", [ch.map((x) => x.token), ch.map((x) => x.price), ch.map(() => now)]) }]);
      return out;
    },
  });
  // Last: the relay's ETH float on Base, which pays the second CCIP hop of every mint and release.
  // Nothing above needs it; bridging does (a hop it can't pay stays retryable in CCIP until topped up).
  steps.push({
    id: "base-float", chainId: CHAIN.base.id, title: `Base: fund the relay's forward float (${Number(RELAY_FLOAT_WEI) / 1e18} ETH)`,
    status: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const bal = await Promise.all(src.map((s) => c.getBalance({ address: P.relay[s].address }).catch(() => 0n)));
      return { done: bal.every((x) => x >= RELAY_FLOAT_WEI), note: bal.map((x) => `${(Number(x) / 1e18).toFixed(4)} ETH`).join(", ") };
    },
    build: async ({ read }) => {
      const c = read(CHAIN.base.id);
      const out: Batches = [];
      for (const s of src) {
        const bal = await c.getBalance({ address: P.relay[s].address }).catch(() => 0n);
        if (bal < RELAY_FLOAT_WEI) out.push([{ to: P.relay[s].address, data: "0x", value: RELAY_FLOAT_WEI - bal }]);
      }
      return out;
    },
  });
  // v6 instant buys: two plain deploys (no wiring: the hub fast-mints to any courier on a quorum voucher, the vault takes
  // deposits from anyone), then the executor's ETH float on Robinhood. Nothing here touches funds or live settings.
  steps.push(deployStep("v6-arc-deploy", "v6 · Arc: the batch courier (splits each shared deposit per buyer, 2-of-2)", [P.batchCourier], [[0]]));
  steps.push(deployStep("v6-robinhood-deploy", "v6 · Robinhood Chain: the queue router (the bridge call only enqueues)", [P.queueRouter], [[0]]));
  steps.push({
    id: "v6-executor-float", chainId: CHAIN.robinhood.id, title: `v6 · Robinhood Chain: fund the executor's ETH float (${Number(EXECUTOR_FLOAT_WEI) / 1e18} ETH)`,
    status: async ({ read }) => {
      const b = await read(CHAIN.robinhood.id).getBalance({ address: FILL_OPERATOR });
      return { done: b >= EXECUTOR_FLOAT_WEI / 2n, note: `${(Number(b) / 1e18).toFixed(4)} ETH` };
    },
    build: async ({ read }) => {
      const b = await read(CHAIN.robinhood.id).getBalance({ address: FILL_OPERATOR });
      return b >= EXECUTOR_FLOAT_WEI / 2n ? [] : [[{ to: FILL_OPERATOR, data: "0x", value: EXECUTOR_FLOAT_WEI - b }]];
    },
  });
  // Last (after the prices: a pool opens at the oracle price): one UniX/USDC Uniswap v4 price pool per live Uni stock, held by the live MirrorPegKeeper (owner 2026-11-01:
  // "it just needs to be shown on dexscreener, dextools ... the real price"). DexScreener / GeckoTerminal price a token
  // from SWAPS in its pools (measured: Arc v4 pools priced at $0.009-$2.5k of liquidity; GeckoTerminal drops a price
  // after 7 days without a swap), and the keeper's `rebalance` makes real swaps back to the oracle price whenever the
  // stock moves (the price keeper calls it with MIRROR_POOLS=1). Seed: PRICE_POOL_SEED_USD of USDC + the same value of
  // the Uni stock, in a ±25% range (~10x full-range depth, so rebalances stay small and unflagged). Owner-held:
  // MirrorPegKeeper.withdraw / modifyLiquidity(-) take it back any time.
  steps.push({
    id: "arc-price-pools", chainId: CHAIN.arc.id, title: "Arc: price pools for DexScreener / GeckoTerminal / DEXTools (half USDC, half the stock)",
    status: async ({ read, poolSeedUsd }) => {
      const half = (poolSeedUsd ?? PRICE_POOL_SEED_USD) / 2;
      const c = read(CHAIN.arc.id);
      const k = P.keeper.address;
      if (!(await has(c, k))) return { done: false, note: "keeper not deployed" };
      let live = 0, pooled = 0;
      for (const a of P.assets) {
        if (!(await has(c, a.token))) continue;
        live++;
        const m = (await rd(c, k, "MirrorPegKeeper", "marketOf", [a.token])) as [{ currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }, boolean, boolean];
        if (m[2] && (await poolLiquidity(c, m[0])) > 0n) pooled++;
      }
      return { done: live > 0 && pooled === live, note: `${pooled}/${live} pooled${pooled < live ? ` · each needs ~$${half} of that Uni stock in this wallet (buy it on /stocks/arc) + $${half} USDC` : ""}` };
    },
    build: async ({ read, prices, poolSeedUsd }) => {
      const half = Math.max(1, poolSeedUsd ?? PRICE_POOL_SEED_USD) / 2;
      const c = read(CHAIN.arc.id);
      const k = P.keeper.address;
      const out: Batches = [];
      const erc = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }, { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }] as const;
      const bal = (t: Address, who: Address) => c.readContract({ address: t, abi: erc, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
      for (const a of P.assets) {
        if (!(await has(c, a.token))) continue;
        const px = prices[a.symbol];
        if (!(px > 0)) continue;
        const tokenIs0 = a.token.toLowerCase() < USDC_ARC.toLowerCase();
        const key = { currency0: tokenIs0 ? a.token : USDC_ARC, currency1: tokenIs0 ? USDC_ARC : a.token, fee: PRICE_POOL_FEE, tickSpacing: PRICE_POOL_SPACING, hooks: ZERO_ADDR };
        const m = (await rd(c, k, "MirrorPegKeeper", "marketOf", [a.token])) as [unknown, boolean, boolean];
        if (m[2] && (await poolLiquidity(c, key)) > 0n) continue;
        const calls: Call[] = [];
        if (!m[2]) calls.push({ to: k, data: enc("MirrorPegKeeper", "setMarket", [a.token, PRICE_POOL_FEE, PRICE_POOL_SPACING]) });
        calls.push({ to: k, data: enc("MirrorPegKeeper", "initializePool", [a.token]) });
        // the seed: whatever the keeper lacks of $SEED USDC and $SEED of the stock, from the owner's own wallet
        const wantUsdc = usdc(half), wantTok = rawFor(half, px, a.decimals);
        const [kU, kT, oT] = await Promise.all([bal(USDC_ARC, k), bal(a.token, k), bal(a.token, OWNER)]);
        if (kU < wantUsdc) calls.push({ to: USDC_ARC, data: encodeFunctionData({ abi: erc, functionName: "transfer", args: [k, wantUsdc - kU] }) });
        const sendTok = kT >= wantTok ? 0n : (oT < wantTok - kT ? oT : wantTok - kT);
        if (sendTok > 0n) calls.push({ to: a.token, data: encodeFunctionData({ abi: erc, functionName: "transfer", args: [k, sendTok] }) });
        const haveTok = kT + sendTok, haveUsdc = kU > wantUsdc ? kU : wantUsdc;
        if (haveTok === 0n) continue; // the owner holds none of this stock yet: buy some on /stocks/arc, then run this again
        // ±25% around the oracle price, liquidity sized to 95% of what the keeper will hold of the scarcer side
        const raw = (usd: number) => (tokenIs0 ? (usd * 1e6) / 10 ** a.decimals : 10 ** a.decimals / (usd * 1e6)); // currency1 per currency0, raw
        const tickOf = (p: number) => Math.floor(Math.log(p) / Math.log(1.0001));
        const lo = Math.ceil(tickOf(raw(px * (tokenIs0 ? 0.75 : 1.25))) / PRICE_POOL_SPACING) * PRICE_POOL_SPACING;
        const hi = Math.floor(tickOf(raw(px * (tokenIs0 ? 1.25 : 0.75))) / PRICE_POOL_SPACING) * PRICE_POOL_SPACING;
        const sP = Math.sqrt(raw(px)), sA = Math.pow(1.0001, lo / 2), sB = Math.pow(1.0001, hi / 2);
        const amt0 = Number(tokenIs0 ? haveTok : haveUsdc), amt1 = Number(tokenIs0 ? haveUsdc : haveTok);
        const L = Math.min((amt0 * sP * sB) / (sB - sP), amt1 / (sP - sA)) * 0.95;
        if (!(L > 0) || !(lo < hi)) continue;
        calls.push({ to: k, data: enc("MirrorPegKeeper", "modifyLiquidity", [a.token, lo, hi, BigInt(Math.floor(L))]) });
        out.push(calls);
      }
      return out;
    },
  });

  // MirrorExpress (added 2026-10-29, the owner's call: no platform liquidity): instant buy and sell at
  // the on-chain price from what trades leave behind, escrow orders otherwise. Deploy, list, limit.
  return steps;
}

/** The app file (lib/generated/mirrors-mainnet.json) for this plan. */
export function mirrorsAppFile(plan = mirrorsPlan(), pending = true) {
  return {
    pending,
    chainId: CHAIN.arc.id,
    hubs: Object.fromEntries(ACTIVE.map((s) => [s, plan.hub[s].address])),
    desk: plan.desk.address,
    usdc: USDC_ARC,
    oracle: plan.oracle.address,
    keeper: plan.keeper.address,
    express: null, // the old Express is halted (arc-express-halt): the instant routes do all trading
    // expressV3 is left out until it exists on chain (audit 2026-11-02 #11: a planned, never-deployed address read as live)
    courier: plan.courier.address,
    buyRouter: plan.buyRouter.address,
    sellRouter: plan.sellRouter.address,
    ...(QUEUE_LIVE ? { queueRouter: plan.queueRouter.address, batchCourier: plan.batchCourier.address } : {}),
    quorum: { arc: plan.quorum.arc.address, robinhood: plan.quorum.robinhood.address },
    poolManager: POOL_MANAGER,
    reserves: Object.fromEntries(ACTIVE.map((s) => [s, { chainId: CHAIN[s].id, vault: plan.vault[s].address, rpc: MIRROR_EVM_SOURCES[s].rpc }])),
    relays: Object.fromEntries(ACTIVE.map((s) => [s, plan.relay[s].address])),
    assets: Object.fromEntries(plan.assets.map((a) => [a.symbol, { token: a.token, underlying: a.underlying, source: a.source }])),
  };
}
