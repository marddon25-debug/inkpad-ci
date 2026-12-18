import "server-only";
import { launchPairOf } from "../../starknet/launchPairs";
import { fromU256, hexFelt, sameAddress, snAddress, type SnCall } from "../../starknet/encode";
import { STARKPAD_LOCKERS, V2, isFeeLocker, isV5Locker } from "../../starknet/v2";
import { BUYBACK_GUARDS, isV7Locker, isV7TokenClass } from "../../starknet/v7";
import { collectSplitV7, payoutCalls } from "../../starknet/feePayout";
import { snCall, snRpc, StarknetRpcError } from "./rpc";

/**
 * Holder rewards and launch protection of a v2 STARKPad token, read from the chain: the fees its
 * locked position has earned and not yet collected, what has been shared and claimed, what an
 * account can claim, and the protection window. Also the calls to collect (anyone) and claim.
 */
export interface RewardsInfo {
  token: string;
  positionId: string;
  quote: { address: string; symbol: string; decimals: number };
  /** Fees waiting in the position, raw units, as they will arrive: Ekubo keeps 20% of every
   *  collection as its protocol fee, so this is 80% of what get_token_info reports. */
  pending: { quote: string; token: string };
  /** Rewards stream to holders over 24 h: the current rate (raw units per second, and per day:
   *  a 6- or 8-decimal quote streams well under one raw unit a second) and its end. */
  stream: { perSecond: string; perDay: string; until: number };
  /** Of the base fee (bps). v7 launches add the rest of their per-launch split (the locker's get_split, fixed at launch):
   *  buyback-and-burn, marketing (to `marketingWallet`) and creator; older lockers: the creator gets the rest. */
  split: { platformBps: number; holdersBps: number; buybackBps?: number; marketingBps?: number; creatorBps?: number; marketingWallet?: string };
  /** The creator's buy/sell tax inside the pool fee (bps of every trade), and its burned share. */
  tax: { bps: number; burnBps: number };
  /** Of the pending quote-side fees, what will go to holders (raw units). */
  pendingHolders: string;
  totals: { deposited: string; claimed: string; unshared: string };
  eligibleSupply: string;
  protection: { launchedAt: number; until: number; maxWallet: string; maxTx: string; active: boolean };
  creator: string;
  /** Who earns the launch's creator share and its tax now (the locker's record): a wallet, or
   *  the token's holders (community mode, locker v5 only). `adminable`: locker v5, whose owner
   *  (`owner`) can reassign them; v4 launches can't be changed by anyone but their creator. */
  shares: { locker: string; adminable: boolean; owner: string; creator: string; creatorCommunity: boolean; taxReceiver: string; taxCommunity: boolean };
  /** A fee-locker launch: STARKPad's fee on every trade, on chain (bps of each trade: now, and at
   *  launch - it can only have gone down), and the whole pool fee. Absent on older lockers. */
  onchainFee?: { platformBps: number; launchPlatformBps: number; poolFeeBps: number };
  account?: { address: string; claimable: string; balance: string };
  /** v7 `payout`: collect, then claim_marketing when the fixed marketing wallet will be owed (feePayout.payoutCalls). */
  calls: { collect: SnCall[]; claim: SnCall[]; payout?: SnCall[] };
  /** Every token sent to 0xdead (buybacks, the token side of fees, the tax's burned share) and the supply, raw. */
  burn: { burned: string; supply: string };
  /** v7 only: what "Pay out fees" pays now, raw units: the locker's own split of the waiting fees (exact, feePayout.collectSplitV7),
   *  and what the marketing wallet is owed already from earlier collects. */
  payout?: { quote: { platform: string; tax: string; holders: string; buyback: string; marketing: string; creator: string }; token: { burn: string; marketing: string; creator: string }; marketingOwed: { quote: string; token: string } };
  /** STARKPad v7 launches only: the buyback-and-burn share (bps of the base), the quote kept for it, the last run and
   *  the earliest next one (unix s), totals, and the permissionless call (collect first, then buyback). */
  buyback?: { bps: number; pending: string; lastAt: number; nextAt: number; totalSpent: string; totalBurned: string; call: SnCall[] };
}

/** When the next buyback may run (unix s): any time before the first, else MIN_INTERVAL after the last. Pure. */
export const nextBuybackAt = (lastAt: number, minInterval: number = BUYBACK_GUARDS.minIntervalSec) => (lastAt > 0 ? lastAt + minInterval : 0);

const u = (r: string[], i: number) => fromU256(r[i], r[i + 1]);

/** null when the token is not a v2 STARKPad token. The token's part (eight chain reads) is
 *  shared for a few seconds by every caller on this instance, one read at a time per token; only
 *  the account's two reads are made per request. */
export async function rewardsInfo(tokenIn: string, accountIn?: string): Promise<RewardsInfo | null> {
  const token = snAddress(tokenIn);
  if (!token) return null;
  const base = await tokenRewards(token);
  if (!base) return null;
  const acc = accountIn ? snAddress(accountIn) : "";
  if (!acc) return base;
  const [c, b] = await Promise.all([snCall(token, "claimable", [acc]), snCall(token, "balance_of", [acc])]);
  return { ...base, account: { address: acc, claimable: String(u(c, 0)), balance: String(u(b, 0)) } };
}

const memo = new Map<string, { at: number; v: RewardsInfo | null }>();
const reading = new Map<string, Promise<RewardsInfo | null>>();
function tokenRewards(token: string): Promise<RewardsInfo | null> {
  const hit = memo.get(token);
  // 5 s for a v2 token; "not one" 15 s (a token page opened before its launch lands asks again soon).
  if (hit && Date.now() - hit.at < (hit.v ? 5_000 : 15_000)) return Promise.resolve(hit.v);
  let job = reading.get(token);
  if (!job) {
    job = readRewards(token)
      .then((v) => {
        memo.set(token, { at: Date.now(), v });
        if (memo.size > 2_000) memo.delete(memo.keys().next().value!);
        return v;
      })
      .finally(() => reading.delete(token));
    reading.set(token, job);
  }
  return job;
}


async function readRewards(token: string): Promise<RewardsInfo | null> {
  const cls = await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: token }).catch((e) => (e instanceof StarknetRpcError ? null : Promise.reject(e)));
  if (!cls || (BigInt(cls) !== BigInt(V2.tokenClass) && !isV7TokenClass(cls))) return null;
  // The token's OWN locker (its constructor pinned it): launches made on the earlier STARKPad
  // locker (v3) had no rewards card at all, because only the current one was asked.
  const lockerR = await snCall(token, "locker").catch(() => [V2.locker]);
  const locker = STARKPAD_LOCKERS.find((l) => sameAddress(l, lockerR[0]));
  if (!locker) return null;
  const [idR, prot, totals, eligible, creatorR, platformR, streamR, supplyR, deadR] = await Promise.all([
    snCall(locker, "position_of_token", [token]),
    snCall(token, "protection"),
    snCall(token, "reward_totals"),
    snCall(token, "eligible_supply"),
    snCall(token, "creator"),
    snCall(locker, "platform"),
    snCall(token, "reward_stream"),
    snCall(token, "total_supply"),
    snCall(token, "balance_of", ["0xdead"]),
  ]);
  const id = BigInt(idR[0]);
  if (id === 0n) return null; // deployed but never registered: not a STARKPad launch
  // position(): token, quote, pool_key(token0, token1, fee, tick_spacing, extension), bounds(4), creator, holders_bps
  const pos = await snCall(locker, "position", [id]);
  const quoteAddr = snAddress(pos[1]);
  const key = pos.slice(2, 7);
  const bounds = pos.slice(7, 11);
  const holdersBps = Number(BigInt(pos[12]));
  const taxBps = Number(BigInt(pos[13] ?? "0x0")), burnBps = Number(BigInt(pos[14] ?? "0x0"));
  // receivers(): creator, creator_community, tax_receiver, tax_community (v5); v4: the creator gets both.
  const fl = isFeeLocker(locker);
  // v7 (buyback locker): a fee locker without owner powers (no receivers(): the creator and its own tax receiver)
  const v7 = isV7Locker(locker);
  const v5 = isV5Locker(locker) || (fl && !v7);
  const [recv, ownerR] = v5 ? await Promise.all([snCall(locker, "receivers", [id]), snCall(locker, "owner")]) : [null, null];
  // get_split(id): holders_bps, buyback_bps, marketing_bps, creator_bps, marketing_wallet (fixed at launch)
  const [taxTo, bb, gs, mo] = v7 ? await Promise.all([snCall(locker, "tax_receiver", [id]), snCall(locker, "buyback_state", [id]), snCall(locker, "get_split", [id]), snCall(locker, "marketing_owed", [id])]) : [null, null, null, null];
  const v7Split = gs ? { buybackBps: Number(BigInt(gs[1])), marketingBps: Number(BigInt(gs[2])), creatorBps: Number(BigInt(gs[3])), marketingWallet: snAddress(gs[4]) } : null;
  const shares: RewardsInfo["shares"] = recv
    ? { locker: snAddress(locker), adminable: true, owner: snAddress(ownerR![0]), creator: snAddress(recv[0]), creatorCommunity: BigInt(recv[1]) === 1n, taxReceiver: snAddress(recv[2]), taxCommunity: BigInt(recv[3]) === 1n }
    : { locker: snAddress(locker), adminable: false, owner: "", creator: snAddress(pos[11]), creatorCommunity: false, taxReceiver: snAddress(taxTo ? taxTo[0] : pos[11]), taxCommunity: false };
  // get_token_info(id, key, bounds): pool_price(sqrt u256, tick i129), liquidity, amount0, amount1, fees0, fees1.
  // The fee locker's position is its own in Ekubo Core: position_state(id) = (liquidity, fees0,
  // fees1), paid in full (no Positions contract keeping 20%); terms(id) = (pool_fee,
  // platform_fee_bps, launch_platform_fee_bps, tax, burn, holders).
  const [info, terms] = fl ? await Promise.all([snCall(locker, "position_state", [id]), snCall(locker, "terms", [id])]) : [await snCall(V2.positions(), "get_token_info", [id, ...key, ...bounds]), null];
  const fees0 = BigInt(fl ? info[1] : info[7]), fees1 = BigInt(fl ? info[2] : info[8]);
  const keepNum = fl ? 10n : 8n; // what arrives of the pending fees, in tenths (= ekuboPayable, lib/starknet/lockState.ts)
  const platformBps = fl ? Number(BigInt(terms![1])) : Number(BigInt(platformR[1]));
  const tokenIs0 = sameAddress(key[0], token);
  const q = launchPairOf(quoteAddr);
  const now = Math.floor(Date.now() / 1000);
  const collect: SnCall = { contract_address: hexFelt(BigInt(locker)), entry_point: "collect", calldata: [hexFelt(id)] };
  // v7: the locker's split of the waiting fees (the fee locker's position pays in full: keepNum 10), and the marketing wallet's owed
  const payS = v7 && v7Split ? collectSplitV7(((tokenIs0 ? fees1 : fees0) * keepNum) / 10n, ((tokenIs0 ? fees0 : fees1) * keepNum) / 10n, BigInt(key[2]), platformBps, taxBps, burnBps, holdersBps, v7Split.buybackBps, v7Split.marketingBps) : null;
  const owedM = mo ? { quote: u(mo, 0), token: u(mo, 2) } : { quote: 0n, token: 0n };
  return {
    token,
    positionId: String(id),
    quote: { address: quoteAddr, symbol: q?.symbol ?? "quote", decimals: q?.decimals ?? 18 },
    pending: { quote: String(((tokenIs0 ? fees1 : fees0) * keepNum) / 10n), token: String(((tokenIs0 ? fees0 : fees1) * keepNum) / 10n) },
    stream: { perSecond: String(u(streamR, 0) >> 128n), perDay: String((u(streamR, 0) * 86400n) >> 128n), until: Number(BigInt(streamR[2])) },
    split: { platformBps, holdersBps, ...(v7Split ?? {}) },
    ...(fl ? { onchainFee: { platformBps, launchPlatformBps: Number(BigInt(terms![2])), poolFeeBps: Math.round((Number(BigInt(terms![0])) / 2 ** 128) * 10_000) } } : {}),
    tax: { bps: taxBps, burnBps },
    pendingHolders: (() => {
      // The tax's share of the fee goes to the creator; the rest: platform, then holders.
      const q = ((tokenIs0 ? fees1 : fees0) * keepNum) / 10n;
      const feeQ = BigInt(key[2]);
      const qt = taxBps ? (q * ((BigInt(taxBps) << 128n) / 10000n)) / feeQ : 0n;
      // fee locker: the platform's part is its fee's share of the POOL fee; older lockers: a share
      // of what is left after the tax
      const flPlat = fl ? (q * ((BigInt(platformBps) << 128n) / 10000n)) / feeQ : 0n;
      const base = q - qt - flPlat;
      const plat = fl ? 0n : (base * BigInt(platformBps)) / 10000n;
      const holders = ((base - plat) * BigInt(holdersBps)) / 10000n;
      // community mode (v5): that share goes to the holders too
      return String(holders + (shares.creatorCommunity ? base - plat - holders : 0n) + (shares.taxCommunity ? qt : 0n));
    })(),
    totals: { deposited: String(u(totals, 0)), claimed: String(u(totals, 2)), unshared: String(u(totals, 4)) },
    eligibleSupply: String(u(eligible, 0)),
    protection: { launchedAt: Number(BigInt(prot[0])), until: Number(BigInt(prot[1])), maxWallet: String(u(prot, 2)), maxTx: String(u(prot, 4)), active: now < Number(BigInt(prot[1])) },
    creator: snAddress(creatorR[0]),
    shares,
    burn: { burned: String(u(deadR, 0)), supply: String(u(supplyR, 0)) },
    ...(payS ? { payout: {
      quote: { platform: String(payS.qPlatform), tax: String(payS.qTax), holders: String(payS.qHolders), buyback: String(payS.qBuyback), marketing: String(payS.qMarketing), creator: String(payS.qCreator) },
      token: { burn: String(payS.tBurn + payS.tTaxBurn), marketing: String(payS.tMarketing), creator: String(payS.tCreator) },
      marketingOwed: { quote: String(owedM.quote), token: String(owedM.token) },
    } } : {}),
    // Claiming first collects, but what that collects streams out over 24 h: the claim pays what had
    // already streamed (the button is off while nothing is claimable).
    calls: { collect: [collect], claim: [collect, { contract_address: token, entry_point: "claim", calldata: [] }], ...(v7 && v7Split ? { payout: payoutCalls(locker, id, payS, v7Split.marketingBps, owedM) } : {}) },
    // buyback_state(): pending u256, last_at, ref_sqrt u256, ref_at, total_spent u256, total_burned u256; terms()[6] = buyback_bps
    ...(v7 && bb && terms ? { buyback: { bps: v7Split?.buybackBps ?? Number(BigInt(terms[6] ?? "0x0")), pending: String(u(bb, 0)), lastAt: Number(BigInt(bb[2])), nextAt: nextBuybackAt(Number(BigInt(bb[2]))), totalSpent: String(u(bb, 6)), totalBurned: String(u(bb, 8)), call: [collect, { contract_address: hexFelt(BigInt(locker)), entry_point: "buyback", calldata: [hexFelt(id)] }] } } : {}),
  };
}

/** Every v2 STARKPad launch with fees waiting in its locked position, for the owner dashboard: the raw
 *  amounts, their USD value at the quote's current price (the token side unpriced, shown in units), and the
 *  calls that collect and share them (permissionless on chain; the app offers them to the creator and the
 *  platform owner only, as on Arc). Cached 60 s. */
export interface FeesWaitingRow { token: string; symbol: string; creator: string; quote: RewardsInfo["quote"]; pending: RewardsInfo["pending"]; pendingUsd: number; taxBps: number; holdersBps: number; collect: SnCall[] }
let waitingMemo: { at: number; p: Promise<FeesWaitingRow[]> } | null = null;
export function feesWaiting(): Promise<FeesWaitingRow[]> {
  if (waitingMemo && Date.now() - waitingMemo.at < 60_000) return waitingMemo.p;
  const p = (async () => {
    const { listLaunches } = await import("./launches");
    const { quoteUsd } = await import("./prices");
    const launches = await listLaunches(200);
    const rows: FeesWaitingRow[] = [];
    for (let i = 0; i < launches.length; i += 6) {
      const got = await Promise.all(launches.slice(i, i + 6).map((l) => rewardsInfo(l.token).then((r) => ({ l, r })).catch(() => ({ l, r: null }))));
      for (const { l, r } of got) {
        if (!r || BigInt(r.pending.quote) + BigInt(r.pending.token) === 0n) continue;
        const px = await quoteUsd(r.quote.address, r.quote.decimals).catch(() => 0);
        rows.push({ token: l.token, symbol: l.symbol, creator: r.creator, quote: r.quote, pending: r.pending, pendingUsd: (Number(BigInt(r.pending.quote)) / 10 ** r.quote.decimals) * px, taxBps: r.tax?.bps ?? 0, holdersBps: r.split.holdersBps, collect: r.calls.collect });
      }
    }
    return rows.sort((a, b) => b.pendingUsd - a.pendingUsd);
  })();
  waitingMemo = { at: Date.now(), p };
  p.catch(() => { if (waitingMemo?.p === p) waitingMemo = null; });
  return p;
}

/** Every STARKPad v2 launch where `holder` has rewards to claim (one batched read of claimable), with the claim calls:
 *  the portfolio's "Claim all" (Arc's collect-all for holders). Cached HOLDER_MEMO_MS per holder. */
export interface HolderRewardRow { token: string; symbol: string; quote: { address: string; symbol: string; decimals: number }; claimable: string; usd: number }
export type HolderRewards = { rows: HolderRewardRow[]; calls: SnCall[]; usd: number; /** some launches' reads did not answer: rows may be missing */ incomplete?: boolean; unread?: number };
const holderMemo = new Map<string, { at: number; p: Promise<HolderRewards> }>();
/** Claimable reads per JSON-RPC batch (launch-flow audit #5). */
export const HOLDER_BATCH = 50;
/** How long one holder's answer is kept (the portfolio polls every 60 s; a claim bumps its own re-read). */
export const HOLDER_MEMO_MS = 15_000;
export function holderRewards(holderIn: string): Promise<HolderRewards> {
  const holder = snAddress(holderIn);
  if (!holder) return Promise.resolve({ rows: [], calls: [], usd: 0 });
  const hit = holderMemo.get(holder);
  if (hit && Date.now() - hit.at < HOLDER_MEMO_MS) return hit.p;
  const p = (async () => {
    const { listLaunches } = await import("./launches");
    const { quoteUsd } = await import("./prices");
    const { batch } = await import("./market");
    const { selector } = await import("./rpc");
    const launches = (await listLaunches(200)).filter((l) => l.version === 2);
    const sel = selector("claimable");
    const calls = launches.map((l) => ({ method: "starknet_call", params: { request: { contract_address: hexFelt(BigInt(l.token)), entry_point_selector: sel, calldata: [hexFelt(BigInt(holder))] }, block_id: "latest" } }));
    // in batches of at most HOLDER_BATCH reads (launch-flow audit #5: one JSON-RPC batch per launch list was up to 200)
    const res: (string[] | null | undefined)[] = [];
    for (let i = 0; i < calls.length; i += HOLDER_BATCH) res.push(...(await readEach<string[] | null>(calls.slice(i, i + HOLDER_BATCH), batch, snRpc)));
    // 2026-12-07 audit L3: one unanswered read used to throw the whole batch away (`[]`, cached 15 s) and "Claim all"
    // vanished for a holder who had rewards. The reads that answered are kept; the rest make the answer `incomplete`.
    const unread = res.filter((x) => x === undefined).length;
    const rows: HolderRewardRow[] = [];
    for (let i = 0; i < launches.length; i++) {
      const f = res[i];
      if (!f || f.length < 2) continue;
      const due = BigInt(f[0]) + (BigInt(f[1]) << 128n);
      if (due <= 0n) continue;
      const l = launches[i];
      const q = launchPairOf(l.quote);
      if (!q) continue;
      const px = await quoteUsd(q.address, q.decimals).catch(() => 0);
      rows.push({ token: l.token, symbol: l.symbol, quote: { address: q.address, symbol: q.symbol, decimals: q.decimals }, claimable: due.toString(), usd: (Number(due) / 10 ** q.decimals) * px });
    }
    rows.sort((a, b) => b.usd - a.usd);
    return { rows, calls: rows.map((r) => ({ contract_address: hexFelt(BigInt(r.token)), entry_point: "claim", calldata: [] })), usd: rows.reduce((a, r) => a + r.usd, 0), ...(unread ? { incomplete: true, unread } : {}) };
  })();
  holderMemo.set(holder, { at: Date.now(), p });
  // an incomplete answer is served, never kept: the next ask reads again
  p.then((v) => { if (v.incomplete && holderMemo.get(holder)?.p === p) holderMemo.delete(holder); }, () => holderMemo.delete(holder));
  if (holderMemo.size > 5_000) holderMemo.delete(holderMemo.keys().next().value!);
  return p;
}

/**
 * Every read's answer, `undefined` for one that did not answer: the batch first, and when it gives up (it throws on any
 * unanswered read) each read again on its own, 8 at a time.
 */
export async function readEach<T>(
  calls: { method: string; params: unknown }[],
  batchFn: (c: { method: string; params: unknown }[]) => Promise<T[]>,
  one: (method: string, params: unknown) => Promise<T>,
): Promise<(T | undefined)[]> {
  try {
    return await batchFn(calls);
  } catch {
    const out: (T | undefined)[] = calls.map(() => undefined);
    for (let i = 0; i < calls.length; i += 8) {
      await Promise.all(calls.slice(i, i + 8).map(async (c, j) => { out[i + j] = await one(c.method, c.params).catch(() => undefined); }));
    }
    return out;
  }
}
