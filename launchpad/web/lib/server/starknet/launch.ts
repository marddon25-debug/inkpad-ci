import "server-only";
import crypto from "node:crypto";
import { hash } from "starknet";
import { DEFAULT_LAUNCH_TIER, DEFAULT_ONCHAIN_PLATFORM_FEE_BPS, MAX_ONCHAIN_PLATFORM_FEE_BPS, type LaunchTier, EKUBO, LAUNCH_SUPPLY_DECIMALS, LP_LOCK_ADDRESS, MAX_DEV_BUY_PCT, MAX_TAX_BURN_BPS, MEME_TAX_CAP_BPS, MIN_START_MCAP_USD, OWNER_MIN_START_MCAP_USD, UTILITY_TAX_CAP_BPS, OZ_ERC20_CLASS, UDC, type SnToken } from "../../starknet/constants";
import { freshPoolBuyOut, launchCalls, launchPrice, type LaunchPrice } from "../../starknet/ekubo";
import { byteArray, hexFelt, sameAddress, snAddress, u256, type SnCall } from "../../starknet/encode";
import { protectedLookalike } from "../../starknet/tokenSearch";
import { snCall, snNonce, snRpc } from "./rpc";
import { kvMutate, kvRead } from "../kv";
import { simulateCalls, tokenDeltas, type SnEvent } from "./sim";
import { quoteUsd } from "./prices";
import { LAUNCH_PAIRS } from "../../starknet/launchPairs";
import { feeConfig, feeOf, holderRate, isPlatformOwner, supplyShareBps, swapFeeBps } from "./fees";
import { HOLDER_SHARES, PROTECTION, STARKPAD_LOCKERS, tokenClassFor, tokenCtorV2, V2, V5, V6, isFeeLocker, isV5Locker, taxPoolFor, type ProtectionKey, type V2Options } from "../../starknet/v2";
import { V7, buybackBpsFor, earlyFor, isV7Locker, isV7TokenClass } from "../../starknet/v7";
import { isV7Share, v7SplitError } from "../../starknet/launchPresets";
import { validateSplit, type FeeSplit } from "../../starknet/feeSplit";
import { checkSnipeInput, type SnipeInput } from "../../starknet/snipeTax";
import { taxPoolLive, v2Live, v5Live, v6Live, v7Live } from "./v2";

/**
 * A Starknet launch: the OpenZeppelin ERC20 preset deployed through the Universal Deployer,
 * ownership renounced, an Ekubo pool opened at the chosen market cap with the pooled supply as
 * single-sided liquidity, that position locked forever, and an optional opening buy by the
 * creator. All of it is ONE transaction the creator signs in their own wallet; this builds it
 * and dry-runs it on current mainnet state first.
 */
export interface LaunchRequest {
  creator: unknown;
  name: unknown;
  symbol: unknown;
  supply: unknown; // whole tokens
  poolPct: unknown; // share of supply in the pool, 80-100
  quote: unknown; // "STRK" | "USDC"
  startMcapUsd: unknown;
  devBuy?: unknown; // quote, decimal string
  allocations?: unknown; // [{ to, pct }] - pct of total supply, from the share outside the pool
  tier?: unknown; // pool fee tier: "1" (default) | "0.3"
  protection?: unknown; // v2: "off" | "standard" (default) | "strict"
  expectV2?: unknown; // the form's belief: refused when the chain says otherwise
  holdersPct?: unknown; // v2: share of the creator's part of the trading fees paid to holders (0-100, default 50)
  feeWallet?: unknown; // v2: where the creator's fee share goes (a marketing wallet), default the creator
  kind?: unknown; // v2: "meme" (default) | "utility"
  taxPct?: unknown; // v2: the creator's tax on every buy and sell, % (meme <= 2, utility <= 6)
  burnPct?: unknown; // v2: share of the tax's token side burned, % (<= 50)
  platformFeePct?: unknown; // fee locker: STARKPad's on-chain fee on every trade, % (inside the locker's range, <= 6; default 1)
  /** Fee locker + marketing wallet: the client sets the wallet in a second transaction after the launch lands
   *  (feeWalletCall, with the launch id read from the receipt). Without it such a plan is refused. */
  feeWalletAfter?: unknown;
  /** STARKPad v7 only (NEXT_PUBLIC_STARKPAD_BUYBACK + v7 deployed): the base fee's buyback-and-burn share, % (default 30).
   *  Legacy form input: ignored when `split` is sent. */
  buybackPct?: unknown;
  /** STARKPad v7 only: the per-launch split of the base fee, `FeeSplit` from lib/starknet/feeSplit.ts
   *  ({ holdersBps, buybackBps, marketingBps, creatorBps, marketingWallet }, bps summing to 10000), checked with
   *  validateSplit (the contract's caps). Fixed forever once the launch lands. Without it: holdersPct / buybackPct. */
  split?: unknown;
  /** STARKPad v7 only: the anti-snipe buy tax { bps, secs, whitelist } (bps at the open 0-9000, window 0-300 s, both or
   *  neither, up to 50 tax-free Starknet addresses, never zero or the creator, a list only with the tax on), checked
   *  with lib/starknet/snipeTax.ts checkSnipeInput (StarkPadTokenV7's constructor caps). Absent / all zero = off. */
  snipe?: unknown;
}

export interface LaunchPlan {
  calls: SnCall[];
  token: string;
  salt: string;
  quote: SnToken;
  price: Omit<LaunchPrice, "key"> & { key: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string } };
  supplyRaw: string;
  pooledRaw: string;
  devBuyRaw: string;
  quoteUsd: number;
  nftId: string;
  /** STARKPad's fee in this launch: share of supply + share of the opening buy (null = off). */
  /** `bps`: the launch fee on the supply (STARKPAD_FEE_BPS); `buyBps`/`quote`: the app swap fee
   *  (0.3%) on the creator's opening buy, a swap like any other. */
  platformFee: { bps: number; tokens: string; quote: string; buyBps: number } | null;
  pooledPct: number;
  /** v2 (StarkPadToken + fee locker) or the classic v1 launch. */
  version: 1 | 2;
  /** v2: the fee locker the launch registers with. `takeover`: locker v5, whose owner (the
   *  platform) can reassign the creator share / tax receiver or send them to the holders. */
  locker?: string;
  takeover?: boolean;
  /** v2 only: the launch protection and the holders' share of the creator's trading fees. */
  v2?: { protection: ProtectionKey; protectSecs: number; maxWalletBps: number; maxTxBps: number; holdersBps: number; platformBps: number; kind: "meme" | "utility"; taxBps: number; burnBps: number };
  /** Tokens the creator's opening buy gets (dry run, or the exact pool math for a new account). */
  devBuyOut: string;
  /** The server's clock (ms): the form dates the creator's profile signature with it. */
  serverTime: number;
  /** Allocations beyond the launch transaction: transfer multicalls the creator signs after it lands. */
  allocFollowUps?: SnCall[][];
  /** The creator's allocation wallets paid IN the launch transaction (STARKPad's supply share, when on, takes one
   *  of the ALLOCATIONS_IN_TX slots): follow-up batch i starts after allocInTx + i * ALLOCATIONS_PER_TX wallets. */
  allocInTx: number;
  /** Fee locker + marketing wallet: not part of the launch transaction (the locker's id for this launch is only
   *  known once it lands). After it lands, POST /api/starknet/launch { action: "feeWallet", txHash, feeWallet }
   *  returns the set_creator call with the id from the receipt. */
  feeWalletFollowUp?: { locker: string; feeWallet: string } | null;
  /** Fee-locker launches: the fees EVERY trade of the token pays on chain, on any app (the pool
   *  fee = tier + tax + platform fee, fixed forever; the platform part can only go down), and the
   *  launch id the locker gives it. null = an older locker (the app's own swap fee applies). */
  onchainFee?: { locker: string; platformBps: number; taxBps: number; tierBps: number; poolFeeBps: number; range: [number, number]; launchId: string; /** v7: buyback share of the base (bps), the whole per-launch split + the early window */ buybackBps?: number; split?: FeeSplit; earlySecs?: number; /** v7: the anti-snipe buy tax written into the token (only when on) */ snipe?: SnipeInput } | null;
  /** Dry run on current mainnet state. */
  /** simulated: false for an account not deployed yet (its first transaction deploys it): the
   *  figures are then computed, not dry-run. */
  sim: { ok: boolean; simulated: boolean; revertReason?: string; feeStrk: number; tokensToCreator: string; quoteSpent: string };
}

/** Allocation wallets per launch, and how they ride: in the launch transaction, then follow-ups. */
export const MAX_ALLOCATIONS = 200;
export const ALLOCATIONS_IN_TX = 60;
export const ALLOCATIONS_PER_TX = 100;
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status });

export function parseLaunch(r: LaunchRequest) {
  const creator = snAddress(r.creator);
  if (!creator) throw bad("connect a Starknet wallet first");
  const name = String(r.name ?? "").trim();
  const symbol = String(r.symbol ?? "").trim().toUpperCase();
  const nameProblem = launchNameProblem(name, symbol, creator);
  if (nameProblem) throw bad(nameProblem);
  const supply = Number(r.supply);
  if (!Number.isSafeInteger(supply) || supply < 1_000 || supply > 1e15) throw bad("supply: a whole number from 1,000 to 1,000,000,000,000,000");
  // The platform owner (STARKPad's own wallet) may keep more aside, open lower, buy more.
  const owner = isPlatformOwner(creator);
  const minPool = owner ? 10 : 80;
  const poolPct = Number(r.poolPct ?? 100);
  if (!Number.isInteger(poolPct) || poolPct < minPool || poolPct > 100) throw bad(`pool share: ${minPool}-100% of the supply (the rest goes to your wallet)`);
  // LAUNCH_PAIRS: LAUNCH_QUOTES plus the $STARKPAD pair (open since 2026-12-14; Pro pool launches only).
  const quote = LAUNCH_PAIRS.find((q) => q.symbol.toUpperCase() === String(r.quote ?? "STRK").trim().toUpperCase());
  if (!quote) throw bad(`pair with ${LAUNCH_PAIRS.map((q) => q.symbol).join(", ")}`);
  const startMcapUsd = Number(r.startMcapUsd);
  const minMcap = owner ? OWNER_MIN_START_MCAP_USD : MIN_START_MCAP_USD;
  if (!Number.isFinite(startMcapUsd) || startMcapUsd < minMcap || startMcapUsd > 1e9) throw bad(`starting market cap: $${minMcap.toLocaleString("en-US")} to $1,000,000,000`);
  const devBuy = String(r.devBuy ?? "").trim() || "0";
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(devBuy)) throw bad("opening buy: a plain number");
  const devBuyRaw = decimalToRaw(devBuy, quote.decimals);
  const supplyRaw = BigInt(supply) * 10n ** BigInt(LAUNCH_SUPPLY_DECIMALS);
  // With the platform fee on, STARKPAD_SUPPLY_BPS of supply (0.5%) goes to STARKPad, so at most
  // 100% minus that (rounded up to a whole %) can be pooled.
  // (no platform fee on the platform's own launches, or the fee wallet's: it would only pay itself)
  const cfg = feeConfig();
  const exempt = owner || cfg.starknet === creator;
  const fee = exempt ? { bps: 0, starknet: "", evm: "" } : cfg;
  const shareBps = exempt ? 0 : supplyShareBps();
  const feeSupplyRaw = feeOf(supplyRaw, shareBps);
  const maxPool = 100 - Math.ceil(shareBps / 100);
  const pooledPct = Math.min(poolPct, maxPool);
  const pooledRaw = (supplyRaw * BigInt(pooledPct)) / 100n;
  // Allocations: up to MAX_ALLOCATIONS wallets, each a share of the TOTAL supply (2 decimals), all
  // from the part that isn't pooled. The first ALLOCATIONS_IN_TX ride in the launch transaction;
  // the rest follow in transfer multicalls from the creator (allocFollowUps).
  const rawAlloc = Array.isArray(r.allocations) ? r.allocations : [];
  if (rawAlloc.length > MAX_ALLOCATIONS) throw bad(`allocations: up to ${MAX_ALLOCATIONS} wallets`);
  const allocations = rawAlloc.map((a: { to?: unknown; pct?: unknown; reserve?: unknown }) => {
    const to = snAddress(a?.to);
    if (a?.reserve === true && !owner) throw bad("a reserve wallet is for STARKPad's own launches");
    const pct = Number(a?.pct);
    if (!to) throw bad("allocations: each needs a Starknet address");
    if (to === creator) throw bad("allocations: you already keep the rest - list other wallets");
    // (finite and at most 100: Infinity passed the rounding test and then crashed BigInt())
    // Two decimals, tested in whole bps with a tolerance: 0.29 * 100 is 28.999999999999996 in floating point.
    if (!(pct > 0 && pct <= 100) || !isTwoDecimalPct(pct)) throw bad("allocations: a share like 1 or 2.5 (% of supply)");
    return { to, raw: (supplyRaw * BigInt(Math.round(pct * 100))) / 10_000n, reserve: a?.reserve === true };
  });
  const feeWallet = r.feeWallet ? snAddress(r.feeWallet) : "";
  if (r.feeWallet && !feeWallet) throw bad("marketing wallet: a Starknet address");
  if (new Set(allocations.map((a) => a.to)).size !== allocations.length) throw bad("allocations: each wallet once");
  if (allocations.reduce((s, a) => s + a.raw, 0n) + feeSupplyRaw > supplyRaw - pooledRaw) throw bad(`allocations: at most ${100 - pooledPct - shareBps / 100}% (the share outside the pool${shareBps ? `, after STARKPad's ${shareBps / 100}%` : ""})`);
  // The supply share is STARKPAD_SUPPLY_BPS; the opening buy is a swap, so it pays the app swap fee
  // (0.3%, never above STARKPAD_FEE_BPS, the rate the operator set for bridges and swaps).
  const buyBps = swapFeeBps(fee.bps);
  const feeTo = fee.starknet || (shareBps ? cfg.starknet : "");
  const platform = feeTo && (shareBps || buyBps) ? { to: feeTo, supplyRaw: feeSupplyRaw, quoteRaw: feeOf(devBuyRaw, buyBps), bps: shareBps, buyBps } : null;
  const tier: LaunchTier = r.tier === "0.3" || r.tier === "1" ? r.tier : DEFAULT_LAUNCH_TIER;
  const protection = (r.protection === undefined || r.protection === "" ? "standard" : String(r.protection)) as ProtectionKey;
  // Own keys only: `in` also accepts "constructor", "toString"... whose preset has no numbers.
  if (!Object.hasOwn(PROTECTION, protection)) throw bad("launch protection: off, standard or strict");
  const holdersPct = r.holdersPct === undefined || r.holdersPct === "" ? 50 : Number(r.holdersPct);
  // v6: HOLDER_SHARES only. v7 configured (flag + v7.json): also any 5-step share; planLaunch re-checks HOLDER_SHARES
  // when the launch does not end up on v7, so a v6 launch never takes a v7-only share.
  if (!(HOLDER_SHARES as readonly number[]).includes(holdersPct) && !(V7 && isV7Share(holdersPct))) throw bad(`holder rewards: ${HOLDER_SHARES.join(", ")}% of the creator's fee share`);
  // The creator's opening buy and allocations happen in the launch transaction itself and are
  // exempt; but an opening buy bigger than a whole wallet cap is a sign the cap is too tight.
  // A creator's tax on every buy and sell, inside the pool fee (the EVM launcher's caps).
  const kind: "meme" | "utility" = r.kind === "utility" ? "utility" : "meme";
  const taxBps = Math.round(Number(r.taxPct ?? 0) * 100);
  const cap = kind === "utility" ? UTILITY_TAX_CAP_BPS : MEME_TAX_CAP_BPS;
  if (!Number.isFinite(taxBps) || taxBps < 0 || taxBps > cap) throw bad(`tax: 0-${cap / 100}% for a ${kind} token`);
  const burnBps = Math.round(Number(r.burnPct ?? 0) * 100);
  if (!Number.isFinite(burnBps) || burnBps < 0 || burnBps > MAX_TAX_BURN_BPS) throw bad(`burn: 0-${MAX_TAX_BURN_BPS / 100}% of the tax`);
  return { creator, name, symbol, supply, poolPct: pooledPct, quote, startMcapUsd, devBuyRaw, supplyRaw, pooledRaw, allocations, platform, tier, protection, holdersBps: holdersPct * 100, owner, minMcap, feeWallet: feeWallet && feeWallet !== creator ? feeWallet : "", kind, taxBps, burnBps };
}

/**
 * The name / ticker rules of a launch, "" when they hold: printable ASCII name of 1-32 characters without < >
 * (Starknet tooling reads names as ASCII), ticker 1-11 capital letters or digits, and nothing that reads as
 * $STARKPAD / a core token ("5TARKPAD", "U5DC", "STARK PAD": audit 2026-12-07 M3; the platform owner is exempt).
 * The planner (parseLaunch) and the listing (launches.ts verifyLaunchEvents, on the token's ON-CHAIN name and
 * symbol) run the same rules, so a hand-built launch can't list what the form refuses (launch-flow audit #1).
 */
export function launchNameProblem(name: string, symbol: string, creator: string): string {
  if (!name || name.length > 32 || !/^[\x20-\x7e]+$/.test(name) || /[<>]/.test(name)) return "name: 1-32 plain letters, digits, spaces or punctuation";
  if (!/^[A-Z0-9]{1,11}$/.test(symbol)) return "symbol: 1-11 letters or digits";
  const lookalike = isPlatformOwner(creator) ? "" : protectedLookalike(symbol, name);
  if (lookalike) return `reserved: this reads like $${lookalike}, a ticker STARKPad protects. Pick another name and ticker.`;
  return "";
}

/** A % with at most two decimals (a whole number of bps), floating-point safe. */
export const isTwoDecimalPct = (pct: number) => Number.isFinite(pct) && Math.abs(pct * 100 - Math.round(pct * 100)) < 1e-6;

export function decimalToRaw(v: string, decimals: number): bigint {
  const [w, f = ""] = v.split(".");
  if (f.length > decimals) throw bad(`at most ${decimals} decimals`);
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** The address the Universal Deployer will give the token: not_from_zero mixes the caller in
 *  (salt' = pedersen(caller, salt)) and the UDC is the deployer. */
export function predictTokenAddress(creator: string, salt: string, ctor: string[], classHash: string = OZ_ERC20_CLASS): string {
  const salted = hash.computePedersenHash(creator, salt);
  return snAddress(hash.calculateContractAddressFromHash(salted, classHash, ctor, UDC));
}

export const tokenCtor = (name: string, symbol: string, supplyRaw: bigint, creator: string) => [...byteArray(name), ...byteArray(symbol), ...u256(supplyRaw), hexFelt(BigInt(creator)), hexFelt(BigInt(creator))];

/** Addresses a v7 marketing wallet may never be (the contract's own list: protocol hops anyone can `clear`, the pool's
 *  core, or places funds would be stranded). The token is checked once its address is known. */
const SPLIT_FORBIDDEN = [EKUBO.core, EKUBO.positions, EKUBO.router, V2.avnuExchange, V2.vault, "0xdead"];

/** The v7 split of a launch request (pure apart from `bad`): `split` when sent, else the legacy holders / buyback
 *  inputs (marketing 0, the creator the rest). Throws a 400 with every reason when the contract would refuse it. */
export function v7Split(r: Pick<LaunchRequest, "split">, holdersBps: number, askedPct: number | undefined, pool: { poolFeeBps: number; taxBps: number }, forbidden: string[]): FeeSplit {
  let want: Partial<FeeSplit>;
  if (r.split !== undefined && r.split !== null && r.split !== "") {
    if (typeof r.split !== "object" || Array.isArray(r.split)) throw bad("fee split: { holdersBps, buybackBps, marketingBps, creatorBps, marketingWallet }");
    want = r.split as Partial<FeeSplit>;
  } else {
    const b = buybackBpsFor(holdersBps, pool.poolFeeBps, askedPct === undefined ? undefined : askedPct * 100);
    want = { holdersBps, buybackBps: b, marketingBps: 0, creatorBps: 10000 - holdersBps - b, marketingWallet: "0x0" };
  }
  const chk = validateSplit(want, { pool, forbiddenWallets: [...forbidden, ...SPLIT_FORBIDDEN] });
  if (!chk.ok) throw bad(`fee split: ${chk.errors.join("; ")}`);
  return chk.split;
}

/** The launch request's anti-snipe tax (pure apart from `bad`): StarkPadTokenV7's constructor caps, in plain words.
 *  Off (SNIPE_OFF) when absent or all zero. */
export function parseSnipe(raw: unknown, creator: string): SnipeInput {
  const c = checkSnipeInput(raw, creator);
  if (c.error !== undefined) throw bad(c.error);
  return c.value;
}

export async function planLaunch(r: LaunchRequest): Promise<LaunchPlan> {
  const p = parseLaunch(r);
  // v7: the anti-snipe buy tax, checked like the token's constructor (and the locker's launch re-check) before any
  // chain read. Only a v7 token has it: asked for while v7 isn't confirmed on chain -> refused below (never a launch
  // that silently drops it).
  const snipe = parseSnipe(r.snipe, p.creator);
  const snipeOn = snipe.bps > 0;
  const usd = p.quote.symbol === "USDC" ? 1 : await quoteUsd(p.quote.address, p.quote.decimals);
  // A random salt: the token address is unknowable until this transaction is public.
  const salt = hexFelt(BigInt("0x" + crypto.randomBytes(31).toString("hex")) >> 4n);
  // v2 once its contracts are live on this chain (they switch on by themselves), else v1.
  const live = await v2Live();
  if (typeof r.expectV2 === "boolean" && r.expectV2 !== live) throw bad(live ? "STARKPad's anti-snipe launches just went live - reload the page to set them up" : "anti-snipe launches aren't available right now - reload the page", 409);
  const pr = PROTECTION[p.protection];
  // New launches go to locker v5 (takeover powers) once it is configured and on chain; until
  // then, and for everything already launched, v4.
  const useV5 = live && (await v5Live());
  // ...and to the fee locker (STARKPad's platform fee on chain, on every trade) once it is live.
  // ...and to STARKPad v7 (holders + buyback-and-burn, early buy) only with NEXT_PUBLIC_STARKPAD_BUYBACK=1, v7.json set
  // and the v7 locker on chain; otherwise exactly v6.
  const useV7 = live && !!V7 && (await v7Live());
  const useV6 = !useV7 && live && (await v6Live());
  const locker = useV7 ? V7!.locker : useV6 ? V6!.locker : useV5 ? V5!.locker : V2.locker;
  const taxPool = taxPoolFor(locker);
  // The listing accepts only fee-locker launches once the fee locker is live (registerLaunch / verifyLaunchEvents):
  // never plan a launch on an older locker (or v1) that would land and then be refused.
  // (v7 is the newer fee locker: only a launch on neither is refused)
  if (!useV7) { if (V6 && !useV6) throw bad("couldn't confirm STARKPad's fee locker on Starknet - try again in a minute", 503); }
  const fl = useV7 ? await feeLockerTerms(r.platformFeePct, V7!.locker, V7!.defaultBps) : useV6 ? await feeLockerTerms(r.platformFeePct, V6!.locker, V6!.defaultBps) : null;
  const tierBps = p.tier === "0.3" ? 30 : 100;
  if (!useV7 && !(HOLDER_SHARES as readonly number[]).includes(p.holdersBps / 100)) throw bad(`holder rewards: ${HOLDER_SHARES.join(", ")}% of the creator's fee share`);
  const askedPct = r.buybackPct === undefined || r.buybackPct === null || r.buybackPct === "" ? undefined : Number(r.buybackPct);
  // A v7 launch asked for (the form sends buybackPct only when the server said v7 is live) while v7 is configured but
  // its on-chain check failed: refuse rather than silently land on v6 without the buyback (snap12 audit M1).
  const splitAsked = r.split !== undefined && r.split !== null && r.split !== "";
  if (V7 && !useV7 && (askedPct !== undefined || splitAsked)) throw bad("couldn't confirm STARKPad's buyback locker on Starknet - try again in a minute", 503);
  if (!useV7 && splitAsked) throw bad("a custom fee split needs STARKPad's buyback locker, which isn't live right now");
  if (useV7 && !splitAsked) { const e = v7SplitError(p.holdersBps / 100, askedPct); if (e) throw bad(e); }
  else if (!useV7 && askedPct !== undefined && !(askedPct >= 0 && askedPct <= 100)) throw bad("buyback share: 0-100% of the base fee");
  // v7: the per-launch split (four buckets of the base fee), validated with the contract's caps (lib/starknet/feeSplit.ts).
  // Without `split`, the legacy holders / buyback inputs become one (marketing 0, the creator the rest).
  const split = useV7 && fl ? v7Split(r, p.holdersBps, askedPct, { poolFeeBps: tierBps + p.taxBps + fl.bps, taxBps: p.taxBps }, [locker, p.quote.address]) : undefined;
  if (split) p.holdersBps = split.holdersBps;
  const buybackBps = split?.buybackBps ?? 0;
  const early = useV7 ? earlyFor(V7) : undefined;
  if (snipeOn && V7 && !useV7) throw bad("couldn't confirm STARKPad's buyback locker on Starknet - try again in a minute", 503);
  if (snipeOn && !useV7) throw bad("the anti-snipe tax needs STARKPad's buyback locker, which isn't live right now");
  // A marketing wallet on the fee locker: its set_creator needs the launch id, which the locker gives only when the
  // launch lands. A predicted id (launch_count + 1) named the creator's EARLIER launch whenever another launch landed
  // first, redirecting that token's fee share (audit H2). Never in the launch transaction: a follow-up with the id
  // from the receipt (feeWalletCall), only when the client says it sends one.
  const feeWalletLater = !!(fl && p.feeWallet);
  if (feeWalletLater && r.feeWalletAfter !== true) throw bad("marketing wallet: on STARKPad's fee locker it is set in a second transaction after the launch lands (the launch id is only known then). Clear the field to launch now: your fee share then goes to your own wallet");
  // STARKPad's fee wallet takes its fee in the token on some routes: never capped by the window.
  const feeWallet = feeConfig().starknet;
  const v2: V2Options | undefined = live ? { protectSecs: pr.secs, maxWalletBps: pr.maxWalletBps, maxTxBps: pr.maxTxBps, holdersBps: p.holdersBps, exempt: feeWallet ? [feeWallet] : [], noRewards: [V2.vault, ...p.allocations.filter((a) => a.reserve).map((a) => a.to)], taxBps: p.taxBps, burnBps: p.burnBps, locker, ...(fl ? { platformFeeBps: fl.bps } : {}), ...(useV7 ? { split, early, ...(snipeOn ? { snipe } : {}) } : {}) } : undefined;
  if ((p.taxBps || p.burnBps) && !v2) throw bad("a buy/sell tax needs a v2 launch (not available right now)");
  // A taxed pool needs its extension (only the locked launch position may hold liquidity).
  if (p.taxBps && !useV6 && !useV7 && !(await taxPoolLive(taxPool))) throw bad("buy/sell taxes aren't available right now - launch without a tax, or try again later", 503);
  if (p.feeWallet && !v2) throw bad("a marketing wallet for the creator's fees needs an anti-snipe launch (not available right now)");
  const token = v2
    ? predictTokenAddress(p.creator, salt, tokenCtorV2(p.name, p.symbol, p.supplyRaw, p.creator, p.quote.address, v2), tokenClassFor(locker))
    : predictTokenAddress(p.creator, salt, tokenCtor(p.name, p.symbol, p.supplyRaw, p.creator));
  // (the contract refuses the token as the marketing wallet too; its address is known only now)
  if (split && split.marketingBps > 0 && sameAddress(split.marketingWallet, token)) throw bad("fee split: marketing wallet cannot be the token, pool or locker");
  const version: 1 | 2 = v2 ? 2 : 1;
  // The fee rule this launch is planned under (audit M2): the listing checks the supply share and the protection
  // exemption against THIS, not the env at listing time (a launch planned while the fee was off is not refused
  // after the env is fixed). Server-written, keyed by the predicted token address; a lost write only means the
  // listing applies the current env rule. Written only once the plan passed every check and its dry run, from a
  // deployed account (launch-flow audit #2: every request used to write a key before any refusal), into a bounded store.
  const rule: LaunchFeeRule = { shareBps: p.platform?.bps ?? 0, to: p.platform?.bps ? p.platform.to : "", exempt: v2 ? feeWallet : "", at: Date.now(), ...(v2 ? { kind: p.kind } : {}) };
  const v2Info = v2 ? { protection: p.protection, protectSecs: v2.protectSecs, maxWalletBps: v2.maxWalletBps, maxTxBps: v2.maxTxBps, holdersBps: v2.holdersBps, platformBps: V2.platformBps, kind: p.kind, taxBps: p.taxBps, burnBps: p.burnBps } : undefined;
  const price = launchPrice({ token, quote: p.quote, supplyTokens: p.supply, startMcapUsd: p.startMcapUsd, quoteUsd: usd, tier: p.tier, minMcapUsd: p.minMcap, taxBps: v2 ? p.taxBps : 0, taxPool, ...(fl ? { feeLocker: { address: locker, platformBps: fl.bps } } : {}) });
  const onchainFee: LaunchPlan["onchainFee"] = fl ? { locker, platformBps: fl.bps, taxBps: p.taxBps, tierBps, poolFeeBps: tierBps + p.taxBps + fl.bps, range: fl.range, launchId: String(fl.id), ...(useV7 ? { buybackBps, ...(split ? { split } : {}), earlySecs: early?.secs ?? 0, ...(snipeOn ? { snipe } : {}) } : {}) } : null;
  const [nft] = await snCall(EKUBO.positionsNft, "get_next_token_id");
  const nftId = BigInt(nft);
  // STARKPad's fee: its token share rides with the allocations; its cut of the opening buy is a
  // quote transfer, and the buy itself is made with the rest.
  const allAllocs = [...(p.platform ? [{ to: p.platform.to, raw: p.platform.supplyRaw }] : []), ...p.allocations];
  // Argent accounts echo every call's return data in one event capped at 300 felts (a transfer adds
  // 2): the launch carries the first ALLOCATIONS_IN_TX, the rest go in follow-up multicalls.
  const allocs = allAllocs.slice(0, ALLOCATIONS_IN_TX);
  const allocInTx = allocs.length - (p.platform ? 1 : 0);
  const feeWalletFollowUp = feeWalletLater ? { locker: snAddress(locker), feeWallet: p.feeWallet } : null;
  const allocFollowUps: SnCall[][] = [];
  for (let i = ALLOCATIONS_IN_TX; i < allAllocs.length; i += ALLOCATIONS_PER_TX)
    allocFollowUps.push(allAllocs.slice(i, i + ALLOCATIONS_PER_TX).map((a) => ({ contract_address: token, entry_point: "transfer", calldata: [hexFelt(BigInt(a.to)), ...u256(a.raw)] })));
  // The app swap fee on the opening buy (a swap through this app): ON TOP of a fee-locker launch's
  // on-chain platform fee too (the owner's rule: only the pad's own curve contract is exempt).
  // 0 when it rounds down (dust): then no transfer is added.
  // At the creator's $STARKPAD holder rate when the creator (who signs the launch) holds.
  const buyCutBps = p.platform?.buyBps ? (await holderRate(p.platform.buyBps, p.creator)).bps : 0;
  const buyCut = p.platform && buyCutBps ? feeOf(p.devBuyRaw, buyCutBps) : 0n;
  const netBuy = p.devBuyRaw - buyCut;
  // The creator's opening buy: at most MAX_DEV_BUY_PCT of the supply (exact pool math on the fresh
  // pool; the platform owner: no cap).
  // The estimate runs about 1 ppm under the real fill, so the cap is checked with a 10 ppm margin
  // (a buy right at the estimate's limit passed here and was then refused listing), and the dry
  // run's real fill is checked again below.
  const underCap = (out: bigint) => out * 100n * 100_000n <= p.supplyRaw * BigInt(MAX_DEV_BUY_PCT) * 99_999n;
  if (!p.owner && netBuy > 0n) {
    const est = freshPoolBuyOut(price, p.pooledRaw, netBuy);
    if (!underCap(est)) {
      // the largest buy under the cap, by bisection on the same math
      let lo = 0n, hi = netBuy;
      for (let i = 0; i < 60 && hi - lo > 1n; i++) { const m = (lo + hi) / 2n; if (underCap(freshPoolBuyOut(price, p.pooledRaw, m))) lo = m; else hi = m; }
      // What to type: the buy plus STARKPad's cut of it (the cut is a share of the typed amount,
      // not of the buy), rounded DOWN to 4 significant digits and written as a plain number.
      const max = buyCutBps ? (lo * 10_000n) / BigInt(10_000 - buyCutBps) : lo;
      const v = Number(max) / 10 ** p.quote.decimals;
      const dp = Math.max(0, Math.min(p.quote.decimals, 3 - Math.floor(Math.log10(v || 1))));
      const shown = (Math.floor(v * 10 ** dp) / 10 ** dp).toFixed(dp);
      throw bad(`opening buy: at most ${MAX_DEV_BUY_PCT}% of the supply - about ${shown} ${p.quote.symbol} at this starting cap`);
    }
  }
  const calls = launchCalls({ creator: p.creator, name: p.name, symbol: p.symbol, supplyRaw: p.supplyRaw, pooledRaw: p.pooledRaw, salt, token, price, quote: p.quote.address, nftId, devBuyRaw: netBuy, allocations: allocs, v2, feeWallet: feeWalletLater ? undefined : p.feeWallet || undefined });
  if (p.platform && buyCut > 0n) calls.push({ contract_address: snAddress(p.quote.address), entry_point: "transfer", calldata: [hexFelt(BigInt(p.platform.to)), ...u256(buyCut)] });
  const deployed = (await snNonce(p.creator)) !== null;
  if (!deployed) {
    // A brand-new account (MetaMask's Starknet Snap, Argent, Braavos deploy it with its first
    // transaction) cannot be dry-run: the plan carries the computed figures instead.
    const buyOut = netBuy > 0n ? freshPoolBuyOut(price, p.pooledRaw, netBuy) : 0n;
    return {
      calls, token, salt, quote: p.quote,
      price: { ...price, key: { ...price.key, fee: String(price.key.fee) } },
      supplyRaw: String(p.supplyRaw), pooledRaw: String(p.pooledRaw), devBuyRaw: String(p.devBuyRaw), quoteUsd: usd, nftId: String(nftId),
      platformFee: p.platform ? { bps: p.platform.bps, tokens: String(p.platform.supplyRaw), quote: String(buyCut), buyBps: buyCutBps } : null,
      pooledPct: p.poolPct,
      version, v2: v2Info, ...(v2 ? { locker, takeover: !useV7 && (useV5 || useV6) } : {}), onchainFee,
      devBuyOut: String(buyOut), serverTime: Date.now(), allocFollowUps, allocInTx, feeWalletFollowUp,
      sim: { ok: true, simulated: false, feeStrk: 0, tokensToCreator: String(p.supplyRaw - p.pooledRaw - allocs.reduce((s, a) => s + a.raw, 0n) + buyOut), quoteSpent: String(p.devBuyRaw) },
    };
  }
  const s = await simulateCalls(p.creator, calls);
  let sim: LaunchPlan["sim"] = { ok: s.ok, simulated: true, revertReason: s.revertReason, feeStrk: Number(s.feeFri) / 1e18, tokensToCreator: "0", quoteSpent: "0" };
  let bought = 0n;
  if (s.ok) {
    const problem = checkLaunchEvents(s.events, { creator: p.creator, token, nftId, version, locker: v2 ? locker : undefined });
    if (problem) sim = { ...sim, ok: false, revertReason: problem };
    const d = tokenDeltas(s.events, p.creator);
    sim.tokensToCreator = String(d.get(token) ?? 0n);
    sim.quoteSpent = String(-(d.get(snAddress(p.quote.address)) ?? 0n));
    // The opening buy: what the router paid the creator (the creator's token delta also holds the
    // dust Ekubo's mint hands back).
    for (const e of s.events) if (sameAddress(e.from, token) && e.keys.length === 3 && BigInt(e.keys[0]) === BigInt(NFT_TRANSFER) && sameAddress(e.keys[1], EKUBO.router) && sameAddress(e.keys[2], p.creator)) bought += BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n);
    // The registry measures the REAL opening buy: refuse here what it would refuse after landing.
    if (sim.ok && !p.owner && bought * 100n > p.supplyRaw * BigInt(MAX_DEV_BUY_PCT)) sim = { ...sim, ok: false, revertReason: `opening buy: at most ${MAX_DEV_BUY_PCT}% of the supply - lower it a little` };
  }
  // the opening buy's app fee as planned (its rate and recipient): the listing requires that transfer (audit #3)
  // (always written: 0 = this creator owes none, e.g. the fee is off or the creator is exempt; a rule without it is an
  // older record, and the listing then asks for the lowest rate)
  if (sim.ok) await saveLaunchRule(token, p.creator, { ...rule, buyBps: p.platform ? buyCutBps : 0, ...(p.platform && buyCutBps ? { buyTo: p.platform.to } : {}) });
  return {
    calls,
    token,
    salt,
    quote: p.quote,
    price: { ...price, key: { ...price.key, fee: String(price.key.fee) } },
    supplyRaw: String(p.supplyRaw),
    pooledRaw: String(p.pooledRaw),
    devBuyRaw: String(p.devBuyRaw),
    quoteUsd: usd,
    nftId: String(nftId),
    platformFee: p.platform ? { bps: p.platform.bps, tokens: String(p.platform.supplyRaw), quote: String(buyCut), buyBps: buyCutBps } : null,
    pooledPct: p.poolPct,
    version,
    v2: v2Info,
    ...(v2 ? { locker, takeover: !useV7 && (useV5 || useV6) } : {}),
    onchainFee,
    allocFollowUps,
    allocInTx,
    feeWalletFollowUp,
    devBuyOut: String(sim.ok ? bought : 0n),
    serverTime: Date.now(),
    sim,
  };
}

const CONTRACT_DEPLOYED = hash.getSelectorFromName("ContractDeployed");
const NFT_TRANSFER = hash.getSelectorFromName("Transfer");

/** What a launch's events must show; "" when they do, else the problem. Used on the dry run and
 *  again on the real receipt before a token is listed. */
export function checkLaunchEvents(events: SnEvent[], w: { creator: string; token: string; nftId?: bigint; version?: 1 | 2; locker?: string; waiveTaxExt?: boolean }): string {
  const dep = events.find((e) => sameAddress(e.from, UDC) && e.keys.length && BigInt(e.keys[0]) === BigInt(CONTRACT_DEPLOYED));
  if (!dep) return "the token was not deployed";
  // OZ UDC ContractDeployed data: address, deployer, not_from_zero, class_hash, calldata..., salt
  if (!sameAddress(dep.data[0], w.token)) return "the token landed at an unexpected address";
  if (!sameAddress(dep.data[1], w.creator)) return "the token was deployed by someone else";
  const version = w.version ?? (sameAddress(dep.data[3], V2.tokenClass) || isV7TokenClass(dep.data[3]) ? 2 : 1);
  const lockAt = version === 2 ? (w.locker ?? launchLocker(events)) : LP_LOCK_ADDRESS;
  // (v2: StarkPadToken, or StarkPadTokenV7 when the launch is on the v7 locker)
  if (!sameAddress(dep.data[3], version === 2 ? tokenClassFor(lockAt) : OZ_ERC20_CLASS)) return version === 2 ? "the token is not STARKPad's token contract" : "the token is not the standard OpenZeppelin preset";
  if (version === 2 && !STARKPAD_LOCKERS.some((l) => sameAddress(lockAt, l))) return "the position was not sent to STARKPad's fee locker";
  // The fee locker: no NFT at all; its Launched event (for THIS token, by the creator) says it
  // opened the pool as its extension and deposited the supply as the pool's only liquidity.
  if (version === 2 && isFeeLocker(lockAt)) {
    const ev = events.find((e) => sameAddress(e.from, lockAt) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(FEE_LOCKER_LAUNCHED) && sameAddress(e.keys[2], w.token));
    if (!ev) return "the pool was not opened by STARKPad's fee locker";
    if (!sameAddress(ev.data[0], w.creator)) return "the launch was made by someone else";
    // Launched data: ..., holders, [v7 only: buyback, marketing, creator_bps, marketing_wallet], tax, burn, platform_fee, liquidity
    if (!(BigInt(ev.data[isV7Locker(lockAt) ? 16 : 12] ?? "0x0") > 0n)) return "the launch holds no liquidity";
    return "";
  }
  const lock = events.find((e) => sameAddress(e.from, EKUBO.positionsNft) && e.keys.length && BigInt(e.keys[0]) === BigInt(NFT_TRANSFER) && nftTransferTo(e, lockAt));
  if (!lock) return "the liquidity position was not locked";
  if (w.nftId !== undefined && nftTransferId(lock) !== w.nftId) return "a different position was locked";
  if (version === 2) {
    // Registered in the locker for THIS token, by the creator.
    const reg = events.find((e) => sameAddress(e.from, lockAt) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(LOCKER_REGISTERED) && sameAddress(e.keys[2], w.token));
    if (!reg) return "the position was not registered in the fee locker";
    if (BigInt(reg.keys[1]) !== nftTransferId(lock)) return "a different position was registered";
    if (!sameAddress(reg.data[0], w.creator)) return "the position was registered by someone else";
    // A taxed pool: the tax-pool extension recorded THIS position as the pool's only one.
    // (Registered data: creator, quote, holders_bps, tax_bps, burn_bps; the extension's
    // LaunchPosition data: fee, tick_spacing, salt, bounds.)
    // (waiveTaxExt: a named legacy launch from before the extension rule, see LEGACY_LISTED.)
    if (BigInt(reg.data[3] ?? "0x0") > 0n && !w.waiveTaxExt) {
      const lp = events.find((e) => sameAddress(e.from, taxPoolFor(lockAt)) && e.keys.length === 3 && BigInt(e.keys[0]) === BigInt(TAX_LAUNCH_POSITION));
      if (!lp) return "the taxed pool was not opened with STARKPad's tax-pool extension";
      if (BigInt(lp.data[2]) !== nftTransferId(lock)) return "the taxed pool holds a different position";
    }
  }
  return "";
}
const LOCKER_REGISTERED = hash.getSelectorFromName("Registered");
export const FEE_LOCKER_LAUNCHED = hash.getSelectorFromName("Launched");
const TAX_LAUNCH_POSITION = hash.getSelectorFromName("LaunchPosition");

// Ekubo's NFT Transfer: keys [Transfer, from, to, id_low, id_high] (Cairo 1 ERC-721) or data.
function nftTransferTo(e: SnEvent, to: string): boolean {
  if (e.keys.length >= 3) return sameAddress(e.keys[2], to);
  return e.data.length >= 2 && sameAddress(e.data[1], to);
}
/** The id of the liquidity position a launch locked (the first position NFT sent to the lock:
 *  STARKPad's fee locker for v2, 0xdead for v1), or -1n. */
export function lockedPositionId(events: SnEvent[], version: 1 | 2, locker?: string): bigint {
  const lockAt = version === 2 ? (locker ?? launchLocker(events)) : LP_LOCK_ADDRESS;
  const lock = events.find((e) => sameAddress(e.from, EKUBO.positionsNft) && e.keys.length && BigInt(e.keys[0]) === BigInt(NFT_TRANSFER) && nftTransferTo(e, lockAt));
  return lock ? nftTransferId(lock) : -1n;
}
/** The current-generation fee locker (v5 when configured, else v4) a v2 launch sent its position
 *  NFT to; v4 when neither received one (the checks then say the position was not locked). */
export function launchLocker(events: SnEvent[]): string {
  // The fee locker mints no NFT: its own Launched event names it (v7 when active, then v6).
  if (V7 && events.some((e) => sameAddress(e.from, V7!.locker) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(FEE_LOCKER_LAUNCHED))) return V7.locker;
  if (V6 && events.some((e) => sameAddress(e.from, V6!.locker) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(FEE_LOCKER_LAUNCHED))) return V6.locker;
  // Every STARKPad locker a launch can have been made with (v5, v4, v3, the first v2): a launch on
  // an older one re-lists by the locker it was made with (it was refused as "not locked").
  for (const l of STARKPAD_LOCKERS) {
    if (events.some((e) => sameAddress(e.from, EKUBO.positionsNft) && e.keys.length && BigInt(e.keys[0]) === BigInt(NFT_TRANSFER) && nftTransferTo(e, l))) return l;
  }
  return V2.locker;
}
function nftTransferId(e: SnEvent): bigint {
  if (e.keys.length >= 5) return BigInt(e.keys[3]) + (BigInt(e.keys[4]) << 128n);
  if (e.data.length >= 4) return BigInt(e.data[2]) + (BigInt(e.data[3]) << 128n);
  return -1n;
}

export const devBuyEstimate = (price: LaunchPrice, pooledRaw: bigint, quoteInRaw: bigint) => freshPoolBuyOut(price, pooledRaw, quoteInRaw);

/** The fee locker's platform-fee range for new launches (read on chain: the owner may narrow it)
 *  and this launch's choice: a whole-bps % inside it (default 1%, or the range's edge), plus the
 *  id the launch is EXPECTED to get (launch_count + 1): shown only, never put in a call (another
 *  launch landing first takes it; see feeWalletCall). */
async function feeLockerTerms(pctIn: unknown, lockerAddr: string, defaultBps: number | undefined): Promise<{ bps: number; range: [number, number]; id: bigint }> {
  const [plat, count] = await Promise.all([snCall(lockerAddr, "platform"), snCall(lockerAddr, "launch_count")]);
  const min = Number(BigInt(plat[1])), max = Math.min(MAX_ONCHAIN_PLATFORM_FEE_BPS, Number(BigInt(plat[2])));
  const asked = pctIn === undefined || pctIn === null || pctIn === "" ? null : Math.round(Number(pctIn) * 100);
  if (asked !== null && !(Number.isFinite(asked) && Math.abs(Number(pctIn) * 100 - asked) < 1e-6)) throw bad("platform fee: a % with at most two decimals");
  const bps = asked ?? Math.min(max, Math.max(min, defaultBps ?? DEFAULT_ONCHAIN_PLATFORM_FEE_BPS));
  if (!(bps >= min && bps <= max)) throw bad(`platform fee: ${min / 100}% to ${max / 100}% of every trade`);
  return { bps, range: [min, max], id: BigInt(count[0]) + 1n };
}

// ── the fee rule a launch was planned under (audit M2) ───────────────────────────────────────────
/** `shareBps` of the supply to `to` in the launch transaction (0 = none: the fee was off, or an exempt creator);
 *  `exempt`: the fee wallet written into the token's protection exemptions ("" = none); `buyBps` / `buyTo`: the app
 *  fee the plan charged on the creator's opening buy (its holder rate included) and where it went (absent = none). */
export interface LaunchFeeRule { shareBps: number; to: string; exempt: string; at: number; /** v2: the kind the creator chose (board sections, lib/starknet/vetting.ts) */ kind?: "meme" | "utility"; buyBps?: number; buyTo?: string }
/**
 * The rules, in ONE bounded blob (launch-flow audit #2): newest first, at most RULES_MAX, at most RULES_PER_CREATOR
 * per creator (one account re-planning can't push others out), none older than RULE_TTL_SEC. A rule pushed out only
 * means its listing applies the current env rule, as before. Rules written per token under the v1 key before this are
 * still read until they expire.
 */
const RULE_TTL_SEC = 30 * 86_400;
export const RULES_MAX = 400;
export const RULES_PER_CREATOR = 3;
const RULES_KEY = "starknet:launch-rules:v2";
const ruleKey = (token: string) => `starknet:launch-rule:v1:${snAddress(token)}`;
export type StoredRule = LaunchFeeRule & { token: string; creator: string };
/** The blob after adding `e` (pure: tested in scripts/starknet-launch-flow-audit.test.mjs). */
export function addRule(list: readonly StoredRule[], e: StoredRule, now = Date.now()): StoredRule[] {
  const out: StoredRule[] = [e];
  const per = new Map<string, number>([[e.creator, 1]]);
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.token === e.token || !(now - Number(r.at) < RULE_TTL_SEC * 1000)) continue;
    const n = per.get(r.creator) ?? 0;
    if (n >= RULES_PER_CREATOR) continue;
    per.set(r.creator, n + 1);
    out.push(r);
    if (out.length >= RULES_MAX) break;
  }
  return out;
}
export async function saveLaunchRule(token: string, creator: string, rule: LaunchFeeRule): Promise<void> {
  const e: StoredRule = { ...rule, token: snAddress(token), creator: snAddress(creator) };
  try { await kvMutate<StoredRule[], null>(RULES_KEY, () => [], (cur) => ({ next: addRule(cur, e), result: null })); } catch { /* the listing then applies the current env rule */ }
}
const cleanRule = (v: LaunchFeeRule | null | undefined): LaunchFeeRule | null =>
  v && Number.isInteger(v.shareBps) && v.shareBps >= 0 && v.shareBps <= 10_000 && typeof v.to === "string"
    ? { shareBps: v.shareBps, to: snAddress(v.to) || "", exempt: snAddress(v.exempt) || "", at: Number(v.at) || 0, ...(v.kind === "utility" || v.kind === "meme" ? { kind: v.kind } : {}), ...(Number.isInteger(v.buyBps) && v.buyBps! >= 0 && v.buyBps! < 10_000 ? { buyBps: v.buyBps, ...(snAddress(v.buyTo) ? { buyTo: snAddress(v.buyTo) } : {}) } : {}) }
    : null;
/** The rule planLaunch recorded for `token`, or null (none recorded, expired, or the store didn't answer). */
export async function readLaunchRule(token: string): Promise<LaunchFeeRule | null> {
  const t = snAddress(token);
  if (!t) return null;
  const all = await kvRead<StoredRule[]>(RULES_KEY, []).catch(() => ({ v: [] as StoredRule[], read: false }));
  const hit = Array.isArray(all.v) ? all.v.find((r) => r && r.token === t) : undefined;
  if (hit && Date.now() - Number(hit.at) < RULE_TTL_SEC * 1000) return cleanRule(hit);
  const got = await kvRead<LaunchFeeRule | null>(ruleKey(t), null).catch(() => ({ v: null, read: false }));
  return got.read ? cleanRule(got.v) : null;
}

// ── the marketing wallet of a fee-locker launch, after it lands (audit H2) ─────────────────────────
/**
 * The set_creator call that points a landed fee-locker launch's creator share at `feeWallet`, with the launch id
 * read from THAT transaction's Launched event (keys: Launched, id, token; data[0]: creator). Only the launch's own
 * creator gets a call (the locker refuses anyone else anyway). Dry-run before it is returned. Nothing is sent.
 */
export async function feeWalletCall(r: { txHash?: unknown; feeWallet?: unknown }): Promise<{ pending: true } | { calls: SnCall[]; launchId: string; token: string; creator: string; sim: { ok: boolean; simulated: boolean; revertReason?: string } }> {
  if (!V6 && !V7) throw bad("STARKPad's fee locker isn't live", 503);
  const txHash = String(r.txHash ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("not a transaction hash");
  const feeWallet = snAddress(r.feeWallet);
  if (!feeWallet) throw bad("marketing wallet: a Starknet address");
  let rc: { finality_status?: string; execution_status?: string; events?: { from_address: string; keys: string[]; data: string[] }[] };
  try {
    rc = await snRpc("starknet_getTransactionReceipt", { transaction_hash: txHash });
  } catch (e) {
    if ((e as { code?: number }).code === 29) return { pending: true };
    throw e;
  }
  if (!rc.finality_status || rc.finality_status === "RECEIVED" || rc.finality_status === "PRE_CONFIRMED") return { pending: true };
  if (rc.execution_status !== "SUCCEEDED") throw bad("that launch transaction reverted");
  const tx = await snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash });
  const creator = snAddress(tx.sender_address);
  const ev = (rc.events ?? []).find((e) => isFeeLocker(e.from_address) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(FEE_LOCKER_LAUNCHED));
  if (!ev || !creator) throw bad("that transaction made no launch on STARKPad's fee locker");
  if (!sameAddress(ev.data[0], creator)) throw bad("only the launch's creator can set its marketing wallet", 403);
  if (feeWallet === creator) throw bad("marketing wallet: that is the creator wallet already");
  const id = BigInt(ev.keys[1]);
  const calls: SnCall[] = [{ contract_address: hexFelt(BigInt(ev.from_address)), entry_point: "set_creator", calldata: [hexFelt(id), hexFelt(BigInt(feeWallet))] }];
  const s = await simulateCalls(creator, calls).catch(() => null);
  return { calls, launchId: String(id), token: snAddress(ev.keys[2]), creator, sim: s ? { ok: s.ok, simulated: true, revertReason: s.revertReason } : { ok: true, simulated: false } };
}
