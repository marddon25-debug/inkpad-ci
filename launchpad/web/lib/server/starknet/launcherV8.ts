import "server-only";
import crypto from "node:crypto";
import { hash } from "starknet";
import { STRK, DEFAULT_ONCHAIN_PLATFORM_FEE_BPS } from "../../starknet/constants";
import { freshPoolBuyOut, launchPrice } from "../../starknet/ekubo";
import { hexFelt, snAddress, type SnCall } from "../../starknet/encode";
import { V8 } from "../../starknet/launcherV8/config";
import {
  EVENT_OPENING_BOUGHT, EVENT_RESERVE_SENT, VIEW, decodeAddr, decodeBool, decodeReserveSent, decodeAddressArray, decodeBuyTax, decodeBuyback, decodeConfig, decodeDefaultTiers,
  decodeMaxWalletStatus, decodeMaxWalletTiers, decodeNum, decodeOpeningBought, decodeOwed, decodePair256, decodePendingSplit, decodePendingWallet,
  decodePlatform, decodePosition, decodeSnipe, decodeSplit, decodeTerms,
  decodeU256, decodeWiring, tokenCtorCalldata, type OpeningBuy, type TokenCtor,
} from "../../starknet/launcherV8/abi";
import { actionCalls, inputsToWire, launchCallsV8, type ActionArg, type LaunchInputs } from "../../starknet/launcherV8/calls";
import {
  ACTION_IDS, airdropDrops, caps, checkDraft, dashActions, defaultDraft, openingProblems, parseAirdrop, parseStrk, poolFee, splitProblem, supplyRawOf, tierRowsOf,
  type ActionId, type Draft, type LaunchView, type Limits, type Problem,
} from "../../starknet/launcherV8/rules";
import { predictTokenAddress } from "./launch";
import { bundleAppFeeFor } from "./fees";
import { quoteUsd } from "./prices";
import { snCall, snNonce, snRpc } from "./rpc";
import { simulateCalls } from "./sim";

/**
 * STARKPad launcher v8, server side (app/api/starknet/v8): the platform limits read from the locker's on-chain config,
 * the launch planner (validated with the same rules as the page, built, dry-run from the creator), a launched token's
 * dashboard view, and the dry run of one dashboard action. Nothing is signed or sent here; no key is taken.
 * Dark unless V8 is active (flag + lib/starknet/v8.json).
 */
export class V8Error extends Error { status: number; expose = true; constructor(m: string, status = 400) { super(m); this.status = status; } }
const need = () => { if (!V8) throw new V8Error("The STARKPad launcher v8 isn't live.", 404); return V8; };

let limitsMemo: { at: number; v: Promise<Limits> } | null = null;
const LIMITS_MS = 30_000;
async function readLimitsNow(): Promise<Limits> {
  const v8 = need();
  const [cfg, tiers, plat, wiring, qok] = await Promise.all([
    snCall(v8.locker, VIEW.config), snCall(v8.locker, VIEW.defaultTiers), snCall(v8.locker, VIEW.platform), snCall(v8.locker, VIEW.wiring),
    snCall(v8.locker, VIEW.quoteAllowed, [STRK.address]),
  ]);
  const w = decodeWiring(wiring);
  const p = decodePlatform(plat);
  return {
    config: decodeConfig(cfg), defaultTiers: decodeDefaultTiers(tiers), feeMinBps: p.feeMinBps, feeMaxBps: p.feeMaxBps, platformRecipient: p.recipient,
    locker: snAddress(v8.locker), protocol: [w.core, w.positions, w.router, w.avnu, w.vault].filter((x) => BigInt(x) !== 0n),
    // fail-closed (audit M-2): until the owner runs set_quote(STRK, true) once, every launch reverts
    quoteAllowed: decodeBool(qok),
  };
}
export function readLimits(fresh = false): Promise<Limits> {
  if (!fresh && limitsMemo && Date.now() - limitsMemo.at < LIMITS_MS) return limitsMemo.v;
  const v = readLimitsNow();
  limitsMemo = { at: Date.now(), v };
  v.catch(() => { if (limitsMemo?.v === v) limitsMemo = null; });
  return v;
}
/** The platform fee slice a new launch takes: STARKPad's default, inside the locker's live range. */
export const platformFeeFor = (l: Limits) => { const c = caps(l); return Math.max(c.feeMinBps, Math.min(c.feeMaxBps, DEFAULT_ONCHAIN_PLATFORM_FEE_BPS)); };

const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
export const toWire = <T>(v: T): unknown => JSON.parse(JSON.stringify(v, big));

/** GET ?what=config: the limits, the form's defaults, the STRK price and the platform fee. */
export async function configView() {
  const l = await readLimits();
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  return toWire({ limits: l, defaults: defaultDraft(l), strkUsd, platformFeeBps: platformFeeFor(l), quote: STRK.address, locker: V8!.locker, tokenClass: V8!.tokenClass });
}

const asDraft = (raw: unknown): Draft => {
  if (!raw || typeof raw !== "object") throw new V8Error("bad draft");
  const d = raw as Draft;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
  const s = (d.split ?? {}) as Draft["split"];
  return {
    name: String(d.name ?? "").slice(0, 64), symbol: String(d.symbol ?? "").slice(0, 16), supplyTokens: num(d.supplyTokens), startMcapUsd: num(d.startMcapUsd), tier: d.tier === "0.3" ? "0.3" : "1",
    airdrop: String(d.airdrop ?? "").slice(0, 12_000), poolTaxBps: num(d.poolTaxBps), buyTaxBps: num(d.buyTaxBps), buyTaxMaxBps: num(d.buyTaxMaxBps), buyTaxMktBps: num(d.buyTaxMktBps),
    split: { holdersBps: num(s.holdersBps), buybackBps: num(s.buybackBps), marketingBps: num(s.marketingBps), creatorBps: num(s.creatorBps) }, marketingWallet: String(d.marketingWallet ?? ""),
    snipeBps: num(d.snipeBps), snipeSecs: num(d.snipeSecs), whitelist: Array.isArray(d.whitelist) ? d.whitelist.slice(0, 60).map(String) : [],
    tiersOn: d.tiersOn === true, tiersUsd: Array.isArray(d.tiersUsd) ? d.tiersUsd.slice(0, 5).map((r) => ({ fromUsd: num(r?.fromUsd), pct: num(r?.pct), ...(r?.txPct !== undefined ? { txPct: num(r.txPct) } : {}) })) : [],
    bundle: Array.isArray(d.bundle) ? d.bundle.slice(0, 101).map((b) => ({ to: String(b?.to ?? ""), quoteIn: String(b?.quoteIn ?? "") })) : [],
  };
};

/** POST kind=launch: validate, build ONE multicall, dry-run it from the creator. Problems come back as i18n keys. */
export async function planLaunchV8(b: { creator?: unknown; draft?: unknown }) {
  const v8 = need();
  const creator = snAddress(b.creator);
  if (!creator) throw new V8Error("Connect your wallet first.");
  const d = asDraft(b.draft);
  const l = await readLimits(true);
  if (!l.quoteAllowed) throw new V8Error("Launches aren't open yet: STARKPad hasn't enabled STRK on the new launcher.", 409);
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  if (!(strkUsd > 0)) throw new V8Error("No STRK price right now. Try again in a moment.", 503);
  const platformFeeBps = platformFeeFor(l);
  const problems: Problem[] = checkDraft(d, l, { creator, quote: STRK.address, platformFeeBps, strkUsd });
  if (problems.length) return toWire({ problems });
  const rows = tierRowsOf(d, strkUsd) ?? [];
  const supply = supplyRawOf(d.supplyTokens);
  const wl = d.whitelist.filter((x) => x.trim()).map((x) => snAddress(x));
  const ctor: TokenCtor = {
    name: d.name, symbol: d.symbol, supply, creator, rewardToken: STRK.address, locker: v8.locker,
    protectSecs: 0, maxWalletBps: 0, maxTxBps: 0, earlySecs: 0, earlySigner: "0x0", earlyCapBps: 0, earlyWalletBps: 0,
    snipeBps: d.snipeBps, snipeSecs: d.snipeSecs, whitelist: wl, buyTaxBps: d.buyTaxBps, buyTaxMaxBps: d.buyTaxMaxBps, buyTaxMktBps: d.buyTaxMktBps, tiers: rows,
  };
  const salt = hexFelt(BigInt("0x" + crypto.randomBytes(31).toString("hex")));
  const token = predictTokenAddress(creator, salt, tokenCtorCalldata(ctor), v8.tokenClass);
  let price: ReturnType<typeof launchPrice>;
  try {
    price = launchPrice({ token, quote: STRK, supplyTokens: d.supplyTokens, startMcapUsd: d.startMcapUsd, quoteUsd: strkUsd, tier: d.tier, taxBps: d.poolTaxBps, feeLocker: { address: v8.locker, platformBps: platformFeeBps } });
  } catch (e) { return toWire({ problems: [{ field: "startMcap", key: (e as Error).message }] }); }
  const pf = poolFee(d.tier, platformFeeBps, d.poolTaxBps);
  // the reserve airdrop is sent first and never enters the pool
  const air = airdropDrops(parseAirdrop(d.airdrop, supply));
  // the opening legs, in order: each one's gross tokens from the fresh pool (the price walks up leg by leg)
  const pooled = supply - air.total;
  let cum = 0n, prevOut = 0n;
  const legs: { to: string; tokens: bigint }[] = [];
  const opening: OpeningBuy[] = d.bundle.map((x) => {
    const q = parseStrk(x.quoteIn)!;
    cum += q;
    const out = freshPoolBuyOut(price, pooled, cum);
    const tokens = out - prevOut;
    prevOut = out;
    legs.push({ to: snAddress(x.to), tokens });
    return { recipient: snAddress(x.to), quoteIn: q, minOut: tokens > 20n ? (tokens * 95n) / 100n : 1n };
  });
  const mcap0 = BigInt(Math.floor((price.startMcapUsd / strkUsd) * 1e6)) * 10n ** 12n;
  const op = openingProblems(legs, supply, caps(l).openingBps, rows, mcap0, air.per);
  if (op.length) return toWire({ problems: op, legs });
  const legsTotal = opening.reduce((s, o) => s + o.quoteIn, 0n);
  const fee = legsTotal > 0n ? await bundleAppFeeFor(legsTotal, creator).catch(() => null) : null;
  const inputs: LaunchInputs = {
    tokenClass: v8.tokenClass, salt, token, locker: v8.locker, quote: STRK.address, ctor,
    params: {
      token, quote: STRK.address, fee: BigInt(price.key.fee), tickSpacing: Number(price.key.tickSpacing), initialTick: price.initialTick, split: d.split, marketingWallet: d.marketingWallet.trim() ? snAddress(d.marketingWallet) : "0x0",
      taxBps: d.poolTaxBps, platformFeeBps, reserve: air.drops,
    },
    opening,
    appFee: fee ? { to: fee.to, amount: fee.amount } : null,
  };
  const calls = launchCallsV8(inputs);
  const deployed = (await snNonce(creator)) !== null;
  const s = deployed ? await simulateCalls(creator, calls) : null;
  return toWire({
    problems: [], inputs: inputsToWire(inputs), calls, token, legs, strkUsd, platformFeeBps, poolFeeBps: pf.bps,
    startMcapUsd: price.startMcapUsd, startPriceStrk: price.startPriceQuote,
    sim: s ? { ok: s.ok, simulated: true, revertReason: s.revertReason ?? "", feeFri: s.feeFri } : { ok: true, simulated: false, revertReason: "", feeFri: 0n },
  });
}

// ---- a launched token ------------------------------------------------------------------------------------------------
/** One launch's events of one kind (keys [selector, id]), all pages (bounded); throws when unreadable. */
async function launchEvents<T>(locker: string, name: string, id: bigint, fromBlock: number, decode: (d: string[]) => T): Promise<T[]> {
  const sel = hash.getSelectorFromName(name);
  const out: T[] = [];
  let token: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await snRpc<{ events: { data: string[] }[]; continuation_token?: string }>("starknet_getEvents", {
      filter: { from_block: { block_number: fromBlock }, to_block: "latest", address: hexFelt(BigInt(locker)), keys: [[sel], [hexFelt(id)]], chunk_size: 100, ...(token ? { continuation_token: token } : {}) },
    });
    for (const e of r.events) out.push(decode(e.data));
    if (!r.continuation_token) return out;
    token = r.continuation_token;
  }
  return out;
}
/** The chain's clock: the latest block's timestamp (countdowns run on it, never on this server's clock). */
const chainNow = () => snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).then((x) => Number(x.timestamp));

/** A v8 launch as the dashboard and the token page read it; null = not a v8 launch. */
export async function readLaunchV8(tokenIn: unknown): Promise<LaunchView | null> {
  const v8 = need();
  const token = snAddress(tokenIn);
  if (!token) return null;
  const id = BigInt(decodeNum(await snCall(v8.locker, VIEW.positionOfToken, [token])));
  if (id === 0n) return null;
  const L = (e: string, cd: (string | bigint)[] = [id]) => snCall(v8.locker, e, cd);
  const T = (e: string, cd: (string | bigint)[] = []) => snCall(token, e, cd);
  const [pos, creator, taxTo, mkt, terms, split, ps, pm, bb, pfee, share, pstate, buyTax, owed, snipe, wl, supply] = await Promise.all([
    L(VIEW.position), L(VIEW.creatorOf), L(VIEW.taxReceiver), L(VIEW.marketingWallet), L(VIEW.launchTerms), L(VIEW.getSplit), L(VIEW.pendingSplit), L(VIEW.pendingMarketing),
    L(VIEW.buybackState), L(VIEW.platformFeeOf), L(VIEW.platformShareOf), L(VIEW.positionState),
    T(VIEW.buyTax), T(VIEW.owed), T(VIEW.snipeTax), T(VIEW.snipeWhitelist), T(VIEW.totalSupply),
  ]);
  const p = decodePosition(pos);
  const mktWallet = decodeAddr(mkt);
  const [mw, mwRows, mOwed, reserveTotal, sends, opening, now] = await Promise.all([
    T(VIEW.maxWalletStatus).then(decodeMaxWalletStatus).catch(() => null),
    T(VIEW.maxWalletTiers).then(decodeMaxWalletTiers).catch(() => []),
    BigInt(mktWallet) !== 0n ? L(VIEW.marketingOwed, [id, mktWallet]).then(decodePair256) : Promise.resolve<[bigint, bigint]>([0n, 0n]),
    L(VIEW.reserveOf).then(decodeU256),
    v8.deployBlock ? launchEvents(v8.locker, EVENT_RESERVE_SENT, id, v8.deployBlock, decodeReserveSent).catch(() => null) : Promise.resolve(null),
    v8.deployBlock ? launchEvents(v8.locker, EVENT_OPENING_BOUGHT, id, v8.deployBlock, decodeOpeningBought).catch(() => null) : Promise.resolve(null),
    chainNow(),
  ]);
  const quoteIs0 = BigInt(p.token0) === BigInt(p.quote);
  const fees = pstate.map((x) => BigInt(x));
  return {
    token, id: id.toString(), creator: decodeAddr(creator), taxReceiver: decodeAddr(taxTo), marketingWallet: mktWallet, supply: decodeU256(supply),
    terms: decodeTerms(terms), split: decodeSplit(split), pendingSplit: decodePendingSplit(ps), pendingMarketing: decodePendingWallet(pm),
    buyback: decodeBuyback(bb), platformFeeBps: Number(BigInt(pfee[0])), shareBps: decodeNum(share), poolFeeBps: Number((p.fee * 10_000n + (1n << 128n) - 1n) >> 128n),
    poolQuoteFees: (quoteIs0 ? fees[1] : fees[2]) ?? 0n,
    buyTax: decodeBuyTax(buyTax), owed: decodeOwed(owed), snipe: decodeSnipe(snipe), whitelist: decodeAddressArray(wl), marketingOwed: mOwed,
    maxWallet: mw, maxWalletRows: mwRows, reserve: { total: reserveTotal, sends }, opening, chainNow: now,
  };
}

/** GET ?token=: the view and, for `account`, each action's state. null when not a v8 launch. */
export async function launchView(tokenIn: unknown, accountIn: unknown) {
  const v = await readLaunchV8(tokenIn);
  if (!v) return { launch: null };
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  return toWire({ launch: v, actions: dashActions(v, snAddress(accountIn), v.chainNow), strkUsd, locker: V8!.locker });
}

/** POST kind=action: the ONE multicall of `action`, from a fresh read, refused unless `account` may send it now,
 *  dry-run from `account`. */
export async function planActionV8(b: { token?: unknown; account?: unknown; action?: unknown; arg?: unknown }) {
  const v8 = need();
  const account = snAddress(b.account);
  if (!account) throw new V8Error("Connect your wallet first.");
  const action = ACTION_IDS.includes(b.action as ActionId) ? (b.action as ActionId) : null;
  if (!action) throw new V8Error("Unknown action.");
  const v = await readLaunchV8(b.token);
  if (!v) throw new V8Error("Not a STARKPad v8 launch.");
  const st = dashActions(v, account, v.chainNow).find((x) => x.id === action);
  if (!st?.available) throw new V8Error(st?.reason || "Not available now.");
  const raw = (b.arg ?? {}) as ActionArg;
  const arg: ActionArg = {};
  if (action === "lowerTax" || action === "raiseTax") {
    const bps = Number(raw.bps);
    if (!Number.isInteger(bps) || bps < 0) throw new V8Error("Enter the new buy fee.");
    if (action === "lowerTax" && !(bps < v.buyTax.nowBps)) throw new V8Error("The new buy fee must be lower than now.");
    if (action === "raiseTax" && !(bps > v.buyTax.nowBps && bps <= v.buyTax.maxBps)) throw new V8Error("The raise must be above now and at most the ceiling.");
    arg.bps = bps;
  }
  if (action === "setBurn") { if (typeof raw.burn !== "boolean") throw new V8Error("Choose burn or keep."); arg.burn = raw.burn; }
  if (action === "proposeMarketing") { const w = snAddress(raw.wallet); if (!w) throw new V8Error("Marketing wallet: not a Starknet address"); arg.wallet = w; }
  if (action === "proposeSplit") {
    const s = raw.split;
    if (!s) throw new V8Error("Enter the new split.");
    const p = decodePosition(await snCall(v8.locker, VIEW.position, [BigInt(v.id)]));
    const bad = splitProblem(s, p.fee, p.taxBps, BigInt(v.marketingWallet || "0x0") !== 0n);
    if (bad) throw new V8Error(bad);
    arg.split = s;
  }
  const calls = actionCalls({ locker: v8.locker, id: v.id, token: v.token, marketingWallet: v.marketingWallet }, action, arg);
  if (!calls) throw new V8Error("This action needs a value.");
  const sim = await simulateCalls(account, calls as SnCall[]);
  return toWire({ calls, sim: { ok: sim.ok, revertReason: sim.revertReason ?? "", feeFri: sim.feeFri } });
}
