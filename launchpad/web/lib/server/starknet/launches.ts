import "server-only";
import { hash } from "starknet";
import { EKUBO, UDC, LAUNCH_TIERS, launchFeeKey, type LaunchTier, MAX_DEV_BUY_PCT, MIN_START_MCAP_USD, OWNER_MIN_START_MCAP_USD, UTILITY_TAX_CAP_BPS, MEME_TAX_CAP_BPS } from "../../starknet/constants";
import { launchPairOf } from "../../starknet/launchPairs";
import { feeConfig, holderRate, isPlatformOwner, supplyShareBps, swapFeeBps } from "./fees";
import { holderDiscountPct, holderRateBps } from "../../starknet/holder";
import { decodeString, hexFelt, sameAddress, snAddress } from "../../starknet/encode";
import { priceOfTick } from "../../starknet/ekubo";
import { kvMutate, kvRead, kvSave } from "../kv";
import { snCall, snRpc } from "./rpc";
import { FEE_LOCKER_LAUNCHED, checkLaunchEvents, launchNameProblem, launchLocker, lockedPositionId, readLaunchRule, type LaunchFeeRule } from "./launch";
import { PROTECTION, V2, V6, isFeeLocker, isV5Locker, taxPoolFor } from "../../starknet/v2";
import { V7, earlyFor, isV7Locker, isV7TokenClass } from "../../starknet/v7";
import { snipeConfigError } from "../../starknet/snipeTax";
import { proxyable } from "../../logoSrc";
import type { SnEvent } from "./sim";
import { quoteUsd } from "./prices";
import { cleanProfile, kycTypedData, profileTypedData, PROFILE_CLOCK_SKEW, type TokenProfile } from "../../starknet/profile";
import { verifyStarknetTyped } from "../communityVerify";
import { withBase } from "../../basePath";
import { initStage } from "./launchStage";

/**
 * Starknet launches made on UniPad. A token is listed only after its REAL receipt is checked
 * here: deployed by the sender from the OpenZeppelin preset, ownership renounced, a launch-tier
 * Ekubo pool opened at or above the $1,000 floor, at least 80% of the supply pooled, and the
 * position sent to the lock address. Anyone can register any transaction; only ones that pass
 * are stored, so the list cannot be spoofed.
 */
export interface StarknetLaunch {
  token: string;
  name: string;
  symbol: string;
  creator: string;
  quote: string;
  quoteSymbol: string;
  pool: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string };
  initialTick: number;
  supply: string;
  pooledPct: number;
  startMcapUsd: number;
  nftId: string;
  txHash: string;
  /** Block the launch landed in: where a holder scan starts. */
  block: number;
  /** 2 = StarkPadToken + fee locker (launch protection, holder rewards); absent = v1. */
  version?: 1 | 2;
  /** v2 on locker v5: its address, and `takeover` = the platform can reassign the creator share
   *  and tax receiver (or send them to the holders). Absent = locker v4 (or older). */
  locker?: string;
  takeover?: true;
  /** A fee-locker launch: STARKPad's platform fee is charged ON CHAIN by the pool on every trade,
   *  on any app (the app adds no swap fee of its own). `platformFeeBps` is the rate it launched
   *  with (the platform may only lower it: read `terms` for the current one); `positionId` is the
   *  locker's launch id (its Core position's salt; there is no Positions NFT). */
  feeLocker?: true;
  platformFeeBps?: number;
  positionId?: string;
  /** STARKPad v7 (buyback locker): the base fee's buyback-and-burn share (bps). Present only on v7 launches. */
  buybackBps?: number;
  /** STARKPad v7: the launch's whole split of the base fee (from its Launched event; = the locker's get_split). */
  split?: { holdersBps: number; buybackBps: number; marketingBps: number; creatorBps: number; marketingWallet: string };
  /** STARKPad v7: the anti-snipe buy tax as deployed (constructor calldata; fixed forever): bps at the public open, the
   *  window (s) and the tax-free list (duplicates dropped, as the token stores it). Present only when on. The window's
   *  times are on chain only (snipe_tax(): it opens with public trading). */
  snipe?: { bps: number; secs: number; whitelist: string[] };
  /** v2: the launch protection written into the token, and the holders' share of fees. */
  protection?: { until: number; maxWallet: string; maxTx: string };
  holdersBps?: number;
  /** The creator's buy/sell tax inside the pool fee (bps), and the burned share of its token side. */
  taxBps?: number;
  burnBps?: number;
  /** The kind the creator chose ("utility": tax up to 6%), as its plan recorded it. Absent = unrecorded: read it with
   *  launchKind (lib/starknet/vetting.ts), which falls back to what the tax proves. */
  kind?: "meme" | "utility";
  /** Supply sent elsewhere in the launch (team, reserve, airdrop), % of supply; `fee`: STARKPad's
   *  launch fee (its fee wallet's share of supply). */
  allocations?: { to: string; pct: number; fee?: true }[];
  /** Launched by STARKPad itself (the platform owner's wallet). */
  official?: boolean;
  /** KYC: verified by STARKPad (the platform owner's signature) after checking the creator. */
  kyc?: { verified: boolean; at: number };
  /** The platform fee rule the launch was listed under (audit M2): its supply share (bps, 0 = none) and where it
   *  went. `source`: "plan" = recorded by planLaunch for this token, "fee-off" = a named launch made while the fee
   *  was off (FEE_OFF_LISTED), "env" = the env rule at listing time. Absent on records listed before 2026-12-07. */
  feeRule?: { shareBps: number; to: string; source: "plan" | "fee-off" | "env" };
  /** Logo / description / links, set by the creator's signature (see setProfile). */
  profile?: TokenProfile & { updatedAt: number };
  createdAt: number;
}

// Storage, built to take launch traffic: a SMALL index (token, symbol, name, time; newest first),
// one record per launch, and logos under their own keys. A list reads the index plus only the
// records it shows; a launch writes one record and one index entry. Old single-blob data (v1)
// migrates on first read.
const LEGACY_KEY = "starknet:launches:v1";
const INDEX_KEY = "starknet:launches:index:v2";
const recKey = (t: string) => `starknet:launch:v2:${t}`;
const imgKey = (t: string) => `starknet:launch-img:v2:${t}`;
const MAX = 5_000;
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status });
const SEL = (n: string) => BigInt(hash.getSelectorFromName(n));
const POOL_INITIALIZED = SEL("PoolInitialized");
const TRANSFER = SEL("Transfer");
const OWNERSHIP = SEL("OwnershipTransferred");
const POSITION_UPDATED = SEL("PositionUpdated");
const CONTRACT_DEPLOYED = SEL("ContractDeployed");
/** The store didn't answer: never read as "no launches" (a migration would then overwrite them). */
const unread = () => Object.assign(new Error("couldn't read STARKPad's launch list - try again"), { status: 503, expose: true });

export interface IndexEntry { token: string; symbol: string; name: string; createdAt: number }
const IMG_MARK = "kv"; // the record's profile.image when the logo lives under imgKey

let indexMemo: { at: number; v: IndexEntry[] } | null = null;
let emptyChecked = false;
const recMemo = new Map<string, { at: number; v: StarknetLaunch | null }>();

// Runs only when the index is ABSENT (the store answered "no such key"), and writes only what is
// absent: a record or an index written since is never replaced by the old blob.
async function migrateLegacy(): Promise<IndexEntry[] | null> {
  const got = await kvRead<Record<string, StarknetLaunch> | null>(LEGACY_KEY, null);
  if (!got.read) throw unread();
  const old = got.v;
  if (!old || !Object.keys(old).length) return null;
  const all = Object.values(old).sort((x, y) => y.createdAt - x.createdAt);
  for (const l of all) {
    const img = l.profile?.image;
    const rec = img?.startsWith("data:") ? { ...l, profile: { ...l.profile!, image: IMG_MARK } } : l;
    const wrote = await kvMutate<StarknetLaunch | null, boolean>(recKey(l.token), () => null, (cur) => (cur ? { result: false } : { next: rec, result: true }));
    if (wrote && img?.startsWith("data:")) await kvSave(imgKey(l.token), img);
  }
  const index = all.map((l) => ({ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt }));
  return kvMutate<IndexEntry[] | null, IndexEntry[]>(INDEX_KEY, () => null, (cur) => (cur ? { result: cur } : { next: index, result: index }));
}

/** The launch index, newest first (cached 5 s per instance). Throws (503) when the store
 *  doesn't answer: an empty list is a claim, and the migration must not run on a failed read. */
export async function launchIndex(): Promise<IndexEntry[]> {
  if (indexMemo && Date.now() - indexMemo.at < 5_000) return indexMemo.v;
  const got = await kvRead<IndexEntry[] | null>(INDEX_KEY, null);
  if (!got.read) {
    // The store didn't answer (2026-12-05: the whole Upstash database rate-limited): the launches as the CHAIN
    // records them (every locker's Registered event, each rebuilt by the listing's own checks), flagged degraded.
    // Never an empty list passed off as real: no chain answer either is still a 503.
    const chain = await chainLaunches().catch(() => null);
    if (!chain) throw unread();
    indexSource = "chain";
    return chain.map(({ token, symbol, name, createdAt }) => ({ token, symbol, name, createdAt }));
  }
  indexSource = "store";
  let v = got.v ?? (await migrateLegacy()) ?? [];
  if (!v.length && !emptyChecked) {
    // A store that answers but holds no index (a fresh file store, 2026-12-06 live regression: the board claimed no
    // launches while the chain had them) is never read as "no launches": the chain's launches are verified and
    // written in first, from the first block (~1.4 s, once per process), then the index is read again.
    emptyChecked = true;
    await syncChainLaunches(true, true).catch(() => 0);
    const again = await kvRead<IndexEntry[] | null>(INDEX_KEY, null);
    if (again.read && again.v?.length) v = again.v;
  } else void syncChainLaunches().catch(() => {}); // never awaited: new launches are picked up behind the read
  indexMemo = { at: Date.now(), v };
  return v;
}

/** Where the last index came from: "chain" = the store was unreadable (records carry no logos/profiles then). */
export let indexSource: "store" | "chain" = "store";

// ── the launch list from the chain (fallback) ────────────────────────────────────────────────────────────────
// Every STARKPad launch registers its locked LP with a locker (one Registered event, in the launch transaction);
// the lockers' events since their first launch rebuild the list with the same verifyLaunchEvents the listing uses.
// Seed: the registrations already on chain at block 19,053,495 (read 2026-12-05), so a cold read only scans what came
// after it instead of 3M blocks (measured: 45 s cold from block 16,000,000).
const SEED_TXS = ["0x435c1a184ae9c364bee655e1352d7055fa0ef719432e48dce25dd5929bb2c7c", "0x2b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0", "0x57780d3b3976a1790af294c7d6887a689b030c8cf51ef69cf23c899822dc23e"];
/**
 * Launches listed before today's tax-pool-extension rule (a taxed pool opened without STARKPad's
 * tax-pool extension). Named one by one; the waiver covers only that rule and only when the
 * launch list is read back from the chain, never a new registration.
 */
export const LEGACY_LISTED: string[] = ["0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc"]; // JOB, tx 0x435c1a…2c7c
export const isLegacyListed = (t: string) => LEGACY_LISTED.some((l) => BigInt(l) === BigInt(t));
const LOCKER_FROM_BLOCK = 19_053_496;
/**
 * The fee locker's first launch (id 1, tx 0x5490883c…f272, read 2026-12-07). From this block on, a listing (new or
 * read back from the chain) must be a fee-locker launch: older lockers and v1 skip STARKPad's on-chain fee (audit M1).
 */
export const FEE_LOCKER_FIRST_BLOCK = 19_057_837;
/**
 * Launches made while STARKPad's fee was OFF on the live server (STARKPAD_FEE_RECIPIENT missing at boot, before plans
 * recorded their rule): no supply share, no fee-wallet exemption. Named one by one; the waiver covers only the supply
 * share rule. NED: tx 0x033055d8…c37, fee-locker id 3.
 */
export const FEE_OFF_LISTED: string[] = ["0x06ec805068ff2254805bdde46e1e7d1f431e27d3d4e3e090de41a2bcefab7fbc"];
export const isFeeOffListed = (t: string) => FEE_OFF_LISTED.some((l) => BigInt(l) === BigInt(t));
/** A block's timestamp in ms (a read-back launch's createdAt); `fallback` when unreadable. */
async function launchTime(block: number, fallback: number): Promise<number> {
  if (!block) return fallback;
  const b = await snRpc<{ timestamp?: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: block } }).catch(() => null);
  return b?.timestamp ? b.timestamp * 1000 : fallback;
}
const REGISTERED = SEL("Registered");
/** A launch's event on a locker: Registered (v2-v5 lockers) or Launched (the fee locker, which never emits Registered:
 *  scanning Registered alone found 3 of 24 launches, audit H1). One OR filter on key 0 covers every locker. */
const LAUNCH_KEYS = [["0x" + REGISTERED.toString(16), "0x" + BigInt(FEE_LOCKER_LAUNCHED).toString(16)]];
/** The transactions of every launch on every STARKPad locker between two blocks (`to`: a number, or "latest"). */
async function lockerLaunchTxs(from: number, to: number | "latest", into: Set<string>): Promise<void> {
  const { STARKPAD_LOCKERS } = await import("../../starknet/v2");
  await Promise.all(STARKPAD_LOCKERS.map(async (address) => {
    let continuation_token: string | undefined;
    do {
      const r = await snRpc<{ events: { transaction_hash: string }[]; continuation_token?: string }>("starknet_getEvents", { filter: { address, keys: LAUNCH_KEYS, from_block: { block_number: from }, to_block: to === "latest" ? "latest" : { block_number: to }, chunk_size: 1000, ...(continuation_token ? { continuation_token } : {}) } });
      for (const e of r.events ?? []) into.add(e.transaction_hash);
      continuation_token = r.continuation_token;
    } while (continuation_token);
  }));
}
let chainMemo: { at: number; v: StarknetLaunch[] } | null = null;
let chainJob: Promise<StarknetLaunch[]> | null = null;
const chainRecs = new Map<string, StarknetLaunch>();
async function chainLaunches(): Promise<StarknetLaunch[]> {
  if (chainMemo && Date.now() - chainMemo.at < 10 * 60_000) return chainMemo.v;
  chainJob ??= (async () => {
    const txs = new Set<string>(SEED_TXS);
    // every locker at once, from the seed block on
    await lockerLaunchTxs(LOCKER_FROM_BLOCK, "latest", txs);
    const out: StarknetLaunch[] = [];
    await Promise.all([...txs].map(async (txHash) => {
      try {
        const rc = await snRpc<Receipt>("starknet_getTransactionReceipt", { transaction_hash: txHash });
        if (rc.execution_status !== "SUCCEEDED") return;
        const tx = await snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash });
        const creator = snAddress(tx.sender_address);
        if (!creator) return;
        const l = await verifyLaunchEvents(rc.events.map((e) => ({ from: e.from_address, keys: e.keys, data: e.data })), { creator, txHash, block: Number(rc.block_number ?? 0), legacy: true });
        l.createdAt = await launchTime(Number(rc.block_number ?? 0), l.createdAt); // the launch's own time, not this read's
        out.push(l);
        chainRecs.set(l.token, l);
      } catch { /* a registration the listing rules refuse is not a launch to show */ }
    }));
    out.sort((a, b) => b.createdAt - a.createdAt);
    chainMemo = { at: Date.now(), v: out };
    return out;
  })().finally(() => { chainJob = null; });
  return chainJob;
}

// ── the chain list INTO the store (2026-12-06, self-hosted with a file store) ───────────────────────────────────
// A store that answers but never saw a launch (a fresh store; a registration whose write was lost) would show
// fewer launches than the chain has. At most every 10 min (and at boot, through the cache warmer's board read)
// the lockers' Registered events since the last scanned block are read, only transactions not seen before are
// verified, and each launch the listing's checks pass is written as a record (only if absent: a stored record has
// the logo/profile) plus its index entry. The scan state (block + transactions seen) lives in the store, so a
// restart resumes from it instead of re-verifying everything. Never awaited by a reader.
// v2 (2026-12-07): v1 scanned Registered only and saved its head, so the fee locker's launches it missed were never
// read again; a new key scans from the first block once with both events.
const SCAN_KEY = "starknet:launches:chainscan:v2";
const SYNC_EVERY_MS = 10 * 60_000;
let syncAt = 0;
let syncJob: Promise<number> | null = null;
/** `rescan`: from the first block, ignoring the saved scan state (the index came back empty). */
export function syncChainLaunches(force = false, rescan = false): Promise<number> {
  if (!force && Date.now() - syncAt < SYNC_EVERY_MS) return syncJob ?? Promise.resolve(0);
  syncAt = Date.now();
  syncJob ??= (async () => {
    const got0 = await kvRead<{ block: number; txs: string[] } | null>(SCAN_KEY, null);
    if (!got0.read) return 0; // the store isn't answering: the read-side fallback (chainLaunches) covers it
    const got = rescan ? { v: null } : got0;
    const seen = new Set<string>(got.v?.txs ?? []);
    const from = got.v?.block ? got.v.block + 1 : LOCKER_FROM_BLOCK;
    const head = Number(await snRpc<number>("starknet_blockNumber", {}));
    if (!(head >= from)) return 0;
    const txs = new Set<string>(SEED_TXS); // (already seen ones are skipped below)
    await lockerLaunchTxs(from, head, txs);
    let added = 0;
    let gaveUp = false;
    await Promise.all([...txs].filter((t) => !seen.has(t)).map(async (txHash) => {
      let l: StarknetLaunch;
      try {
        const rc = await snRpc<Receipt>("starknet_getTransactionReceipt", { transaction_hash: txHash });
        if (rc.execution_status !== "SUCCEEDED") { seen.add(txHash); return; }
        const tx = await snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash });
        const creator = snAddress(tx.sender_address);
        if (!creator) { seen.add(txHash); return; }
        l = await verifyLaunchEvents(rc.events.map((e) => ({ from: e.from_address, keys: e.keys, data: e.data })), { creator, txHash, block: Number(rc.block_number ?? 0), legacy: true });
        l.createdAt = await launchTime(Number(rc.block_number ?? 0), l.createdAt); // the launch's own time, not this read's
      } catch (e) {
        // refused by the listing rules: seen for good; a read that failed: tried again next time
        if ((e as { status?: number }).status === 400) seen.add(txHash); else gaveUp = true;
        return;
      }
      const fresh = await kvMutate<StarknetLaunch | null, boolean>(recKey(l.token), () => null, (cur) => (cur ? { result: false } : { next: l, result: true }));
      // staged access (flag-dark): a launch first listed now starts "dev", hidden until its creator opens it
      if (fresh) await initStage(l.token, l.creator).catch(() => {});
      await kvMutate<IndexEntry[], null>(INDEX_KEY, () => [], (idx) => {
        if (idx.some((x) => x.token === l.token)) return { result: null };
        added++;
        return { next: [{ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt }, ...idx].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX), result: null };
      });
      recMemo.delete(l.token);
      seen.add(txHash);
    }));
    // a block range with a failed read is scanned again next time (its seen transactions are skipped)
    await kvSave(SCAN_KEY, { block: gaveUp ? from - 1 : head, txs: [...seen].slice(-5_000) });
    if (added) indexMemo = null;
    return added;
  })().finally(() => { syncJob = null; });
  return syncJob;
}

/** A launch record. A store that didn't answer: null for readers (`strict`: 503), never cached. */
async function loadRecord(token: string, strict = false): Promise<StarknetLaunch | null> {
  const hit = recMemo.get(token);
  if (hit && Date.now() - hit.at < 10_000) return hit.v;
  const got = await kvRead<StarknetLaunch | null>(recKey(token), null);
  if (!got.read) {
    // the store didn't answer: the chain-rebuilt record when the fallback list has it (no logo or profile)
    if (!chainRecs.has(token) && !chainMemo) await chainLaunches().catch(() => null); // a token page opened first
    const c = chainRecs.get(token);
    if (c) return c;
    if (strict) throw unread();
    return null;
  }
  const v = got.v;
  recMemo.set(token, { at: Date.now(), v });
  if (recMemo.size > 2_000) recMemo.delete(recMemo.keys().next().value!);
  return v;
}

/** Lists carry the logo as a URL (the image itself is served by ?image=), keeping them light. */
const light = (l: StarknetLaunch): StarknetLaunch =>
  l.profile?.image === IMG_MARK || l.profile?.image?.startsWith("data:") ? { ...l, profile: { ...l.profile!, image: withBase(`/api/starknet/launches?image=${l.token}&v=${l.profile!.updatedAt}`) } } : l;

export async function listLaunches(limit = 100): Promise<StarknetLaunch[]> {
  const idx = (await launchIndex()).slice(0, Math.max(1, Math.min(500, limit)));
  const recs = await Promise.all(idx.map((e) => loadRecord(e.token)));
  return recs.filter((r): r is StarknetLaunch => !!r).map(light);
}

/**
 * EVERY listed launch (the whole index; the board stops at 500), as stored: for the public token list's background
 * refresh (lib/server/starknet/tokenList.ts), never a visitor's request. `missing`: index entries whose record didn't
 * load this time (the store didn't answer: the caller keeps its last copy of those); `source`: "chain" = the store was
 * unreadable and the list is the chain's read-back (no logos then). Throws (503) as launchIndex does.
 */
export async function allLaunches(): Promise<{ launches: StarknetLaunch[]; missing: string[]; source: "store" | "chain" }> {
  const idx = await launchIndex();
  const source = indexSource;
  const launches: StarknetLaunch[] = [];
  const missing: string[] = [];
  for (let i = 0; i < idx.length; i += 16) {
    const part = idx.slice(i, i + 16);
    const recs = await Promise.all(part.map((e) => loadRecord(e.token).catch(() => null)));
    recs.forEach((r, j) => { if (r) launches.push(r); else missing.push(part[j].token); });
  }
  return { launches, missing, source };
}

/** The launch's logo is an upload STARKPad stores and serves itself (?image=), not a link. */
export const hasStoredLogo = (l: Pick<StarknetLaunch, "profile">): boolean => l.profile?.image === IMG_MARK || !!l.profile?.image?.startsWith("data:");

/** The stored logo of a launch, decoded: { type, bytes } or null. Only a launch whose profile
 *  says its logo is stored is read (a random address costs one memoized record read). */
export async function launchImage(token: string): Promise<{ type: string; bytes: Buffer } | null> {
  const t = snAddress(token);
  if (!t) return null;
  const rec = await loadRecord(t);
  const img = rec?.profile?.image;
  if (img !== IMG_MARK && !img?.startsWith("data:")) return null;
  const data = img === IMG_MARK ? (await kvRead<string | null>(imgKey(t), null)).v : img;
  const m = /^data:(image\/(?:webp|png|jpeg));base64,(.+)$/.exec(data ?? "");
  if (!m) return null;
  const bytes = Buffer.from(m[2], "base64");
  return imageKind(bytes) === m[1] ? { type: m[1], bytes } : null;
}

/**
 * A NEW logo link (audit L4): only a host the same-origin logo proxy serves (lib/logoSrc.ts LOGO_PROXY_HOSTS), so the
 * visitor's browser never calls the creator's host (no IP / Referer per board view) and the bytes come through the
 * proxy's checks. Any other link: upload the image instead (stored and served from STARKPad itself). Logos saved
 * before this rule are left as they are.
 */
export function assertLogoLink(url: string): void {
  if (!proxyable(url)) throw bad("logo: upload the image file instead of a link (links only from a known image host)");
}

/** What the bytes actually are (magic numbers), whatever the data URL claims. */
export function imageKind(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/**
 * Sets a launch's profile. Only its CREATOR can: the creator's account must accept the SNIP-12
 * signature over this exact profile (profileTypedData), within the clock window and newer
 * than the profile it replaces (no replays of an older one).
 */
export async function setProfile(r: { token: unknown; profile: unknown; at: unknown; signature: unknown }): Promise<StarknetLaunch> {
  const launch = await getLaunchStrict(r.token);
  if (!launch) throw bad("not a STARKPad launch");
  let profile: TokenProfile;
  try {
    profile = cleanProfile(r.profile);
  } catch (e) {
    throw bad((e as Error).message);
  }
  // The logo's bytes must be the image type it claims (it is served under that type).
  const dm = /^data:(image\/(?:webp|png|jpeg));base64,(.+)$/.exec(profile.image ?? "");
  if (dm && imageKind(Buffer.from(dm[2], "base64")) !== dm[1]) throw bad("logo: not a valid PNG, JPEG or WebP image");
  if (profile.image && !dm) assertLogoLink(profile.image);
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > PROFILE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  if (launch.profile && at < launch.profile.updatedAt) throw bad("that profile is older than the current one");
  const ok = await verifyStarknetTyped(launch.creator, profileTypedData(launch.token, profile, at), r.signature);
  if (ok === "unreachable") throw Object.assign(bad("couldn't reach Starknet to check your signature - try again", 503), { expose: true });
  if (!ok) throw bad("only the creator's wallet can set this token's profile", 403);
  // The same signed profile again (a retry after a lost response): already saved, so success.
  if (launch.profile && at === launch.profile.updatedAt) return launch;
  const dataImg = profile.image?.startsWith("data:") ? profile.image : null;
  let saved: StarknetLaunch | null = null;
  await kvMutate<StarknetLaunch | null, null>(recKey(launch.token), () => null, (cur) => {
    if (!cur) return { result: null };
    if (cur.profile && at <= cur.profile.updatedAt) return { result: null };
    saved = { ...cur, profile: { ...profile, image: dataImg ? IMG_MARK : profile.image, updatedAt: at } };
    return { next: saved, result: null };
  });
  if (!saved) throw bad("that profile is older than the current one");
  if (dataImg) await kvSave(imgKey(launch.token), dataImg);
  recMemo.delete(launch.token);
  return light(saved);
}

/**
 * Marks a launch KYC-verified (or not). Only STARKPad's owner can: their account must accept the
 * SNIP-12 signature over (token, verified, at), within the clock window and newer than the last mark.
 */
export async function setKyc(r: { token: unknown; kyc: unknown; at: unknown; signature: unknown }): Promise<StarknetLaunch> {
  const launch = await getLaunchStrict(r.token);
  if (!launch) throw bad("not a STARKPad launch");
  const verified = r.kyc === true;
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > PROFILE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  if (launch.kyc && at <= launch.kyc.at) throw bad("that mark is older than the current one");
  const ok = await verifyStarknetTyped(V2.platformRecipient, kycTypedData(launch.token, verified, at), r.signature);
  if (ok === "unreachable") throw Object.assign(bad("couldn't reach Starknet to check your signature - try again", 503), { expose: true });
  if (!ok) throw bad("only STARKPad's owner can mark KYC", 403);
  let saved: StarknetLaunch | null = null;
  await kvMutate<StarknetLaunch | null, null>(recKey(launch.token), () => null, (cur) => {
    if (!cur || (cur.kyc && at <= cur.kyc.at)) return { result: null };
    saved = { ...cur, kyc: { verified, at } };
    return { next: saved, result: null };
  });
  if (!saved) throw bad("that mark is older than the current one");
  recMemo.delete(launch.token);
  return light(saved);
}

export async function getLaunch(token: string): Promise<StarknetLaunch | null> {
  const t = snAddress(token);
  if (!t) return null;
  await launchIndex().catch(() => null); // runs the one-time migration if needed
  const r = await loadRecord(t);
  return r ? light(r) : null;
}

/** For writes: a store that didn't answer is a 503, not "not a STARKPad launch". */
async function getLaunchStrict(token: unknown): Promise<StarknetLaunch | null> {
  const t = snAddress(token);
  if (!t) return null;
  await launchIndex();
  const r = await loadRecord(t, true);
  return r ? light(r) : null;
}

/** Adds a listed launch to the index if it is missing (a write that failed after its record). */
async function ensureIndexed(l: Pick<StarknetLaunch, "token" | "symbol" | "name" | "createdAt">) {
  if ((await launchIndex()).some((e) => e.token === l.token)) return;
  await kvMutate<IndexEntry[], null>(INDEX_KEY, () => [], (idx) => {
    if (idx.some((e) => e.token === l.token)) return { result: null };
    return { next: [{ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt }, ...idx].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX), result: null };
  });
  indexMemo = null;
}

/** A v2 token's constructor arguments, read from the UDC's ContractDeployed event
 *  (address, deployer, not_from_zero, class_hash, calldata_len, calldata..., salt). */
/** StarkPadToken's constructor from the UDC event; `v7`: StarkPadTokenV7, whose calldata ends with the early window
 *  (early_secs, early_signer, early_cap_bps, early_wallet_bps) and then the anti-snipe tax (snipe_bps, snipe_secs,
 *  whitelist length, entries; a class without the tax ends after the early window = off). Exported for the tests. */
export function v2Ctor(data: string[], v7 = false) {
  try {
    const n = Number(BigInt(data[4]));
    const c = data.slice(5, 5 + n);
    if (c.length !== n) return null;
    let i = 0;
    const skipByteArray = () => { i += Number(BigInt(c[i])) + 3; };
    skipByteArray(); // name
    skipByteArray(); // symbol
    i += 2; // supply u256
    const felt = () => { if (i >= c.length) throw new Error("short"); return c[i++]; };
    const addr = () => snAddress(felt());
    const num = () => Number(BigInt(felt()));
    // StarkPadTokenV7 (audit H-1/H-2): no core / positions / router / exemption arguments; the token reads them from
    // its locker (the v7 locker, checked by the caller: wired to EKUBO + AVNU + STARKPad's vault by deploy-v7.mjs).
    if (v7) {
      const o = { creator: addr(), reward: addr(), locker: addr() };
      const out = { ...o, core: snAddress(EKUBO.core), positions: snAddress(EKUBO.positions), router: snAddress(EKUBO.router), protectSecs: num(), maxWalletBps: num(), maxTxBps: num(), passThrough: [snAddress(V2.avnuExchange), snAddress(V2.vault)], exempt: [] as string[], early: { secs: num(), signer: felt(), capBps: num(), walletBps: num() } as null | { secs: number; signer: string; capBps: number; walletBps: number }, snipe: { bps: 0, secs: 0, whitelist: [] as string[] } };
      if (i < c.length) {
        // the anti-snipe tax: raw entries as sent (zero / the creator stay visible to the cap check; the token refuses them)
        out.snipe = { bps: num(), secs: num(), whitelist: [] };
        for (let k = num(); k > 0; k--) out.snipe.whitelist.push("0x" + BigInt(felt()).toString(16).padStart(64, "0"));
      }
      return i === c.length ? out : null;
    }
    const out = { creator: addr(), reward: addr(), locker: addr(), core: addr(), positions: addr(), router: addr(), protectSecs: num(), maxWalletBps: num(), maxTxBps: num(), passThrough: [] as string[], exempt: [] as string[], early: null as null | { secs: number; signer: string; capBps: number; walletBps: number }, snipe: null as null | { bps: number; secs: number; whitelist: string[] } };
    for (let k = num(); k > 0; k--) out.passThrough.push(addr());
    for (let k = num(); k > 0; k--) out.exempt.push(addr());
    return i === c.length ? out : null;
  } catch {
    return null;
  }
}

interface Receipt {
  execution_status?: string;
  finality_status?: string;
  revert_reason?: string;
  block_number?: number;
  events: { from_address: string; keys: string[]; data: string[] }[];
}

/** Checks a launch transaction's receipt and lists the token. Idempotent. */
export async function registerLaunch(txHashIn: unknown): Promise<{ launch?: StarknetLaunch; pending?: boolean }> {
  const txHash = String(txHashIn ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("not a transaction hash");
  let rc: Receipt;
  try {
    rc = await snRpc<Receipt>("starknet_getTransactionReceipt", { transaction_hash: txHash });
  } catch (e) {
    if ((e as { code?: number }).code === 29) return { pending: true }; // not seen yet
    throw e;
  }
  if (!rc.finality_status || rc.finality_status === "RECEIVED" || rc.finality_status === "PRE_CONFIRMED") return { pending: true };
  if (rc.execution_status !== "SUCCEEDED") throw bad(`that transaction reverted${rc.revert_reason ? `: ${String(rc.revert_reason).slice(0, 120)}` : ""}`);
  const tx = await snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash });
  const creator = snAddress(tx.sender_address);
  if (!creator) throw bad("not an account transaction");
  const events: SnEvent[] = rc.events.map((e) => ({ from: e.from_address, keys: e.keys, data: e.data }));

  // The Universal Deployer's own event: any contract can emit an event named ContractDeployed,
  // and a decoy one (before the real deploy) carried clean constructor settings for the checks
  // below while the real token was deployed with others (a sniper exempted from protection).
  const dep = events.find((e) => sameAddress(e.from, UDC) && e.keys.length === 1 && BigInt(e.keys[0]) === CONTRACT_DEPLOYED);
  const token = snAddress(dep?.data[0]);
  if (!token) throw bad("no token was deployed in that transaction");
  const version: 1 | 2 = sameAddress(dep!.data[3], V2.tokenClass) || isV7TokenClass(dep!.data[3]) ? 2 : 1;
  // Already listed: a contract address is deployed once, so this IS that launch (and a launch
  // listed under older rules stays listed).
  const existing = await getLaunchStrict(token);
  if (existing) {
    await ensureIndexed(existing);
    return { launch: existing };
  }
  const launch = await verifyLaunchEvents(events, { creator, txHash, block: Number(rc.block_number ?? 0) });
  // One record (written only if absent: registering twice is a no-op) and one index entry.
  // (A racing registration of the same token: the CAS lets exactly one record in; both then make
  // sure the index has it, so an index write lost after the record is repaired by any retry.)
  const stored = await kvMutate<StarknetLaunch | null, StarknetLaunch>(recKey(token), () => null, (cur) => (cur ? { result: cur } : { next: launch, result: launch }));
  if (stored === launch) await initStage(token, creator).catch(() => {}); // staged access (flag-dark): starts "dev"
  if (stored === launch) console.info("[starknet] listed", JSON.stringify({ token, symbol: launch.symbol, creator, txHash: launch.txHash, version: launch.version ?? 1 }));
  await ensureIndexed(stored);
  recMemo.delete(token);
  return { launch: (await getLaunch(token)) ?? launch };
}

/** Chain read-backs from this block on must carry the opening-buy app fee too (the rule's first block, 2026-12-07). */
export const APP_FEE_BUY_FROM_BLOCK = 19_137_726;
/** The lowest app-fee rate a creator's opening buy can be planned at: the swap rate at the $STARKPAD holder discount. */
function minBuyFeeBps(): number {
  const normal = swapFeeBps();
  return normal ? holderRateBps(normal, holderDiscountPct(process.env.STARKPAD_HOLDER_DISCOUNT_PCT)) : 0;
}
const SEL_TRANSFER = BigInt(hash.getSelectorFromName("Transfer"));
/** A quote ERC-20 Transfer's (from, to, amount): Cairo 1 keys [Transfer, from, to] + data [low, high], or Cairo 0 data. */
function quoteTransfer(e: SnEvent): [string, string, bigint] | null {
  if (!e.keys.length || BigInt(e.keys[0]) !== SEL_TRANSFER) return null;
  if (e.keys.length === 3 && e.data.length >= 2) return [e.keys[1], e.keys[2], BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n)];
  if (e.keys.length === 1 && e.data.length >= 4) return [e.data[0], e.data[1], BigInt(e.data[2]) + (BigInt(e.data[3]) << 128n)];
  return null;
}
/**
 * "" when the creator's opening buy in these events paid STARKPad's app fee, else the problem. The buy is the quote
 * the creator sent to Ekubo's router (the planner's swap); the fee is the quote the creator sent to `to`, at least
 * `bps` of the buy (the planner charges `bps` of buy + fee, which is more). No buy: nothing owed. Pure (tests).
 */
const BUY_VENUES = [EKUBO.router, EKUBO.core, V2.avnuExchange];
export function openingBuyFeeProblem(events: SnEvent[], w: { creator: string; quote: string; to: string; bps: number }): string {
  let spent = 0n, paid = 0n;
  for (const e of events) {
    if (!sameAddress(e.from, w.quote)) continue;
    const t = quoteTransfer(e);
    if (!t || !sameAddress(t[0], w.creator)) continue;
    // the buy through ANY venue the listing accepts (audit 2026-12-07 F1: AVNU skipped the fee and still listed)
    if (BUY_VENUES.some((v) => sameAddress(t[1], v))) spent += t[2];
    else if (sameAddress(t[1], w.to)) paid += t[2];
  }
  const owed = (spent * BigInt(w.bps)) / 10_000n;
  return owed > paid ? `the opening buy must pay STARKPad's ${w.bps / 100}% app fee in the launch transaction` : "";
}

/** Live-contract audit M-2 (pure): the token's on-chain settings against what STARKPad deploys. "" = all match.
 *  `excluded`: is_excluded of Ekubo core, Positions, the router and the locker; `protection`: protection() felts. */
export function tokenConfigProblem(
  got: { reward: string; locker: string; creator: string; excluded: boolean[]; protection: string[] },
  want: { reward: string; locker: string; creator: string; supply: bigint; protectSecs: number; maxWalletBps: number; maxTxBps: number },
): string {
  const eq = (a: string, b: string) => { try { return BigInt(a) === BigInt(b) && BigInt(a) !== 0n; } catch { return false; } };
  if (!eq(got.reward, want.reward) || !eq(got.locker, want.locker) || !eq(got.creator, want.creator)) return "the token's on-chain settings don't match the launch";
  if (got.excluded.length !== 4 || got.excluded.some((x) => !x)) return "the token doesn't treat the real Ekubo pool, router and locker as the pool (a fake core)";
  const [at, until, mw0, mw1, mt0, mt1] = got.protection.map((x) => BigInt(x));
  const maxWallet = mw0 + (mw1 << 128n), maxTx = mt0 + (mt1 << 128n);
  if (until - at !== BigInt(want.protectSecs) || maxWallet !== (want.supply * BigInt(want.maxWalletBps)) / 10_000n || maxTx !== (want.supply * BigInt(want.maxTxBps)) / 10_000n) return "the token's anti-snipe settings aren't STARKPad's";
  return "";
}

/** Chain reads the listing checks make about the launched token and its locker. The default reads
 *  the chain now; a dry run of a launch that hasn't happened (scripts/starknet-mainnet-fee-dryrun.mjs)
 *  answers them from the simulation instead. */
export interface LaunchReads {
  call: (contract: string, entry: string, calldata?: string[]) => Promise<string[]>;
  /** The fee rule planLaunch recorded for the token (default: the store; null = none). */
  rule?: (token: string) => Promise<LaunchFeeRule | null>;
}
const chainReads: LaunchReads = { call: (c, e, d = []) => snCall(c, e, d), rule: readLaunchRule };

/**
 * The listing checks of a launch's events (its receipt's, or a simulation's): every rule below must
 * hold, else it throws (400) with the reason. Returns the record that would be stored. Exported
 * for dry runs; registerLaunch is the only writer.
 */
export async function verifyLaunchEvents(events: SnEvent[], meta: { creator: string; txHash: string; block: number; legacy?: boolean }, rd: LaunchReads = chainReads): Promise<StarknetLaunch> {
  const { creator, txHash } = meta;
  let ruleMemo: Promise<{ rule: LaunchFeeRule | null; shareBps: number; feeTo: string; source: "plan" | "fee-off" | "env" }> | null = null;
  const feeRuleOf = () => (ruleMemo ??= (async () => {
    const rule = token ? await (rd.rule ?? (async () => null))(token).catch(() => null) : null;
    if (rule) return { rule, shareBps: rule.shareBps, feeTo: rule.to, source: "plan" as const };
    if (meta.legacy && token && isFeeOffListed(token)) return { rule: null, shareBps: 0, feeTo: "", source: "fee-off" as const };
    return { rule: null, shareBps: supplyShareBps(), feeTo: feeConfig().starknet, source: "env" as const };
  })());
  const dep = events.find((e) => sameAddress(e.from, UDC) && e.keys.length === 1 && BigInt(e.keys[0]) === CONTRACT_DEPLOYED);
  const token = snAddress(dep?.data[0]);
  if (!token) throw bad("no token was deployed in that transaction");
  const version: 1 | 2 = sameAddress(dep!.data[3], V2.tokenClass) || isV7TokenClass(dep!.data[3]) ? 2 : 1;
  // v2: the fee locker the position went to (v5 for new launches once live, else v4).
  const locker = version === 2 ? launchLocker(events) : "";
  // The fee locker (on-chain platform fee): its pools hold its own Core position, not an NFT.
  const fl = version === 2 && isFeeLocker(locker);
  const flEv = fl ? events.find((e) => sameAddress(e.from, locker) && e.keys.length >= 3 && BigInt(e.keys[0]) === BigInt(FEE_LOCKER_LAUNCHED) && sameAddress(e.keys[2], token)) : undefined;
  // Only on the read-back of known launches (never a new registration), only for a named token.
  const waiveTaxExt = !!meta.legacy && isLegacyListed(token);
  const problem = checkLaunchEvents(events, { creator, token, version, locker: locker || undefined, waiveTaxExt });
  if (problem) throw bad(`not a STARKPad launch: ${problem}`);
  // Since the fee locker's first launch, only fee-locker launches are listed, new or read back from the chain: a
  // hand-built launch on an older locker (or v1) skips STARKPad's on-chain fee on every trade (audit M1). Block 0
  // (a dry run that hasn't landed) is "now".
  if (V6 && !fl && (!meta.block || meta.block >= FEE_LOCKER_FIRST_BLOCK)) throw bad("not listed: STARKPad launches go through the fee locker now (STARKPad's on-chain fee); this one used an older locker");
  const v7 = version === 2 && isV7Locker(locker);
  const ctor = version === 2 ? v2Ctor(dep!.data, v7) : null;
  if (version === 2 && !ctor) throw bad("not a STARKPad launch: unreadable token settings");

  // v1: ownership renounced, an OwnershipTransferred(creator -> 0) from the token. (A v2 token has
  // no owner at all: its class, checked above, is STARKPad's own.)
  const renounced = version === 2 || events.some((e) => sameAddress(e.from, token) && BigInt(e.keys[0]) === OWNERSHIP && e.keys.length === 3 && sameAddress(e.keys[1], creator) && BigInt(e.keys[2]) === 0n);
  if (!renounced) throw bad("not a STARKPad launch: ownership was not renounced");
  // The pool: a launch tier (+ tax), paired with a launch asset; no extension, or (taxed pools
  // only) STARKPad's tax-pool extension, which lets the pool hold nothing but the locked position.
  const init = events.find((e) => sameAddress(e.from, EKUBO.core) && BigInt(e.keys[0]) === POOL_INITIALIZED && (sameAddress(e.data[0], token) || sameAddress(e.data[1], token)));
  if (!init) throw bad("not a STARKPad launch: no pool was opened");
  const [t0, t1, fee, spacing, ext, tickMag, tickSign] = init.data;
  // A tier's own fee, or (v2) tier + the creator's tax recorded with the locked position.
  const regEv = events.find((e) => sameAddress(e.from, locker || V2.locker) && e.keys.length >= 3 && BigInt(e.keys[0]) === SEL("Registered") && sameAddress(e.keys[2], token));
  // Fee locker Launched data: creator, quote, pool_fee, tick_spacing, bounds(4), holders,
  // [v7: buyback, marketing, creator_bps, marketing_wallet], tax, burn, platform_fee, liquidity, ...
  const o7 = isV7Locker(locker) ? 4 : 0;
  const taxBps = fl && flEv ? Number(BigInt(flEv.data[9 + o7])) : version === 2 && regEv ? Number(BigInt(regEv.data[3] ?? "0x0")) : 0;
  const burnBps = fl && flEv ? Number(BigInt(flEv.data[10 + o7])) : version === 2 && regEv ? Number(BigInt(regEv.data[4] ?? "0x0")) : 0;
  const platformFeeBps = fl && flEv ? Number(BigInt(flEv.data[11 + o7])) : 0;
  const buybackBps = o7 && flEv ? Number(BigInt(flEv.data[9])) : 0;
  const split = o7 && flEv
    ? { holdersBps: Number(BigInt(flEv.data[8])), buybackBps, marketingBps: Number(BigInt(flEv.data[10])), creatorBps: Number(BigInt(flEv.data[11])), marketingWallet: snAddress(flEv.data[12]) }
    : undefined;
  const tierOk = (Object.keys(LAUNCH_TIERS) as LaunchTier[]).some((t) => { const k = launchFeeKey(t, taxBps, platformFeeBps); return k.fee === BigInt(fee) && k.tickSpacing === Number(BigInt(spacing)); });
  if (!tierOk) throw bad("not a STARKPad launch: not a launch pool tier");
  if (fl) {
    if (!flEv || BigInt(ext) !== BigInt(locker) || BigInt(flEv.data[2]) !== BigInt(fee)) throw bad("not a STARKPad launch: the pool is not the fee locker's");
  } else if (!(waiveTaxExt && taxBps > 0) && BigInt(ext) !== (taxBps > 0 ? BigInt(taxPoolFor(locker)) : 0n)) throw bad(taxBps > 0 ? "not a STARKPad launch: a taxed pool must use STARKPad's tax-pool extension" : "not a STARKPad launch: the pool has an extension");
  if (taxBps > UTILITY_TAX_CAP_BPS) throw bad("not a STARKPad launch: tax over the cap");
  const quoteAddr = sameAddress(t0, token) ? t1 : t0;
  if (ctor) {
    // The token's own settings, as deployed: STARKPad's venues and locker, a protection preset,
    // AVNU as the only pass-through (plus a reserve wallet, owner only), and no exemption other
    // than STARKPad's fee wallet. (A hand-built token could otherwise exempt a sniper.)
    const isOwner = isPlatformOwner(creator);
    const fee = feeConfig().starknet;
    const ruleExempt = (await feeRuleOf()).rule?.exempt ?? "";
    const same = (a: string, b: string) => !!a && !!b && sameAddress(a, b);
    if (!same(ctor.creator, creator) || !same(ctor.reward, quoteAddr)) throw bad("not a STARKPad launch: token settings don't match the launch");
    if (!same(ctor.locker, locker) || !same(ctor.core, EKUBO.core) || !same(ctor.positions, EKUBO.positions) || !same(ctor.router, EKUBO.router)) throw bad("not a STARKPad launch: the token trusts other contracts");
    if (!Object.values(PROTECTION).some((x) => x.secs === ctor.protectSecs && x.maxWalletBps === ctor.maxWalletBps && x.maxTxBps === ctor.maxTxBps)) throw bad("not a STARKPad launch: not a protection preset");
    // pass_through: AVNU, then STARKPad's vault (locked tokens earn no stranded rewards), then the
    // owner's reserve wallets (owner only).
    const pt = ctor.passThrough;
    // (The vault must be excluded: rewards it earned would be stuck in it for good.)
    // Launches on the lockers before v4 (v3, the first v2) predate the vault: AVNU alone was right then.
    const preVault = !same(locker, V2.locker) && !isV5Locker(locker) && !isFeeLocker(locker);
    const okPt = same(pt[0], V2.avnuExchange) && (same(pt[1], V2.vault) ? isOwner || pt.length === 2 : preVault && (isOwner || pt.length === 1));
    if (!okPt) throw bad("not a STARKPad launch: reward exclusions must be AVNU and STARKPad's vault (extra ones are owner-only)");
    // (the fee wallet the launch was PLANNED with counts too: the env may have changed since, audit M2)
    if (ctor.exempt.some((a) => !same(a, fee) && !same(a, V2.platformRecipient) && !same(a, ruleExempt))) throw bad("not a STARKPad launch: protection exemptions are not allowed");
    // v7: the early-buy window is STARKPad's preset with STARKPad's signer, or off (a creator's own signer or
    // bigger caps would hand out early access)
    if (v7) {
      const want = earlyFor(V7);
      const e = ctor.early;
      const off = !!e && e.secs === 0 && BigInt(e.signer) === 0n && e.capBps === 0 && e.walletBps === 0;
      const preset = !!e && e.secs === want.secs && e.capBps === want.capBps && e.walletBps === want.walletBps && want.secs > 0 && BigInt(e.signer) === BigInt(want.signer);
      if (!off && !preset) throw bad("not a STARKPad launch: the early-buy window is not STARKPad's");
      // the anti-snipe tax inside the token's own caps (its constructor refuses anything else; checked here too, as the
      // locker's launch does: <= 90% at the open, <= 300 s, both or neither, <= 50 tax-free, none zero or the creator)
      const sn = ctor.snipe;
      if (sn && snipeConfigError(sn.bps, sn.secs, sn.whitelist, creator)) throw bad("not a STARKPad launch: the anti-snipe tax is outside STARKPad's caps");
    }
  }
  const quote = launchPairOf(quoteAddr);
  if (!quote) throw bad("not a STARKPad launch: the pool is not paired with a launch asset");
  const initialTick = Number(BigInt(tickMag)) * (BigInt(tickSign) ? -1 : 1);

  // Supply and the pooled share (token Transfers into Positions).
  const [lo, hi] = await rd.call(token, "total_supply");
  const supply = BigInt(lo) + (BigInt(hi) << 128n);
  const sumTransfers = (pick: (from: string, to: string) => boolean) =>
    events
      .filter((e) => sameAddress(e.from, token) && BigInt(e.keys[0]) === TRANSFER && e.keys.length === 3 && pick(e.keys[1], e.keys[2]))
      .reduce((s, e) => s + BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n), 0n);
  // Pooled = what Positions actually paid into Ekubo's core (a deposit), less anything core paid
  // back to Positions in the same transaction. (Tokens merely sent to Positions and "cleared"
  // back never reach core, so depositing dust can't look fully pooled.)
  // (The fee locker pays Core itself: pooled = what it paid in.)
  const depositor = fl ? locker : EKUBO.positions;
  const pooled = sumTransfers((from, to) => sameAddress(from, depositor) && sameAddress(to, EKUBO.core)) - sumTransfers((from, to) => sameAddress(from, EKUBO.core) && sameAddress(to, depositor));
  // Rounded to the nearest 0.01% (a 99% pool read 98.99%: Ekubo's deposit takes a few wei less).
  const pooledPct = Number((pooled * 10_000n + (supply || 1n) / 2n) / (supply || 1n)) / 100;
  const owner = isPlatformOwner(creator);
  // The floor with the locker's own tolerance (79.9%): Ekubo's mint pools a few wei less than it is
  // sent, so a launch at exactly 80% (the form's minimum) landed, locked its liquidity, paid the
  // fee, and was then refused listing forever.
  if (pooled * 1000n < (supply || 1n) * (owner ? 99n : 799n)) throw bad(`not a STARKPad launch: less than ${owner ? 10 : 80}% of the supply was pooled`);
  // Every buy in the launch transaction (tokens out of the pool, the router or AVNU to ANY wallet:
  // a second wallet must not take what the creator can't): at most MAX_DEV_BUY_PCT of the supply,
  // except for the platform's own launches. Hops between those contracts are not counted twice.
  const venues = [EKUBO.core, EKUBO.router, V2.avnuExchange];
  const bought = sumTransfers((from, to) => venues.some((v) => sameAddress(from, v)) && ![...venues, EKUBO.positions].some((v) => sameAddress(to, v)));
  // Also every amount any Ekubo pool paid out of this token (core's Swapped events): a buy routed
  // to Ekubo Positions and then cleared to a wallet never shows as a venue-to-wallet Transfer.
  // Swapped data: locker, pool key (token0, token1, fee, tick_spacing, extension), params (6),
  // delta0 (mag, sign) at 12, delta1 at 14; a negative delta (sign 1) is paid out by the pool.
  const SWAPPED = SEL("Swapped");
  const swappedOut = events
    .filter((e) => sameAddress(e.from, EKUBO.core) && BigInt(e.keys[0]) === SWAPPED && e.data.length >= 16 && (sameAddress(e.data[1], token) || sameAddress(e.data[2], token)))
    .reduce((s, e) => {
      const i = sameAddress(e.data[1], token) ? 12 : 14;
      return BigInt(e.data[i + 1]) === 1n ? s + BigInt(e.data[i]) : s;
    }, 0n);
  const took = bought > swappedOut ? bought : swappedOut;
  if (!owner && took * 100n > supply * BigInt(MAX_DEV_BUY_PCT)) throw bad(`not listed: opening buys in the launch took more than ${MAX_DEV_BUY_PCT}% of the supply`);
  // Where the supply outside the pool went in the launch (team, reserve, airdrop): shown on the
  // token page. (Not the pool, the router, the locker; the creator keeps the rest.)
  const skip = [EKUBO.positions, EKUBO.core, EKUBO.router, V2.locker, ...(locker ? [locker] : []), creator];
  const sent = new Map<string, bigint>();
  for (const e of events) {
    if (!sameAddress(e.from, token) || BigInt(e.keys[0]) !== TRANSFER || e.keys.length !== 3 || !sameAddress(e.keys[1], creator) || skip.some((x) => sameAddress(x, e.keys[2]))) continue;
    const to = snAddress(e.keys[2]);
    sent.set(to, (sent.get(to) ?? 0n) + BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n));
  }
  // The platform's share of supply (STARKPAD_SUPPLY_BPS, 0.5%) rides in the launch transaction
  // (planLaunch). It is a transfer the app builds, not a contract rule: a launch that left it out is not
  // listed here (the platform's own launches and the fee wallet's excepted, as in parseLaunch).
  // The rule is the one in force when the launch was PLANNED (audit M2): the rule planLaunch recorded for this token,
  // else (chain read-back only) a named launch made while the fee was off, else today's env.
  const { shareBps, feeTo, source: ruleSource } = await feeRuleOf();
  if (shareBps && feeTo && !owner && !sameAddress(creator, feeTo) && (sent.get(feeTo) ?? 0n) < (supply * BigInt(shareBps)) / 10_000n)
    throw bad(`not listed: ${shareBps / 100}% of the supply must go to STARKPad in the launch`);
  // The app fee on the creator's opening buy (a quote transfer the planner adds after the buy: launch-flow audit #3).
  // It is not a contract rule, so a hand-built launch could leave it out; the listing requires it. The rate is the one
  // the plan charged (its holder rate), else the lowest rate any creator can get (the $STARKPAD holder rate).
  // New registrations, and chain read-backs from APP_FEE_BUY_FROM_BLOCK on (older launches were listed before it).
  if (!owner && (!meta.legacy || meta.block >= APP_FEE_BUY_FROM_BLOCK)) {
    const r = (await feeRuleOf()).rule;
    const planned = r?.buyBps !== undefined;
    const to = planned ? r!.buyTo ?? "" : feeConfig().starknet;
    // no stored rule (expired, or pushed out by the creator's own later plans: audit 2026-12-07 F1b): the creator's
    // actual rate now, never the lowest rate any holder could get
    const bps = planned ? r!.buyBps! : swapFeeBps() ? (await holderRate(swapFeeBps(), creator)).bps : minBuyFeeBps();
    const problem = to && bps && !sameAddress(creator, to) ? openingBuyFeeProblem(events, { creator, quote: quote.address, to, bps }) : "";
    if (problem) throw bad(`not listed: ${problem}`);
  }
  const feeMark = feeTo || feeConfig().starknet;
  const allocations = [...sent].map(([to, raw]) => ({ to, pct: Number((raw * 10_000n) / (supply || 1n)) / 100, ...(feeMark && to === feeMark ? { fee: true as const } : {}) })).filter((a) => a.pct > 0);
  const poolKey = [t0, t1, fee, spacing, ext];
  const deposits = (by?: string) => events.filter((e) => sameAddress(e.from, EKUBO.core) && e.keys.length >= 1 && BigInt(e.keys[0]) === POSITION_UPDATED && e.data.length >= 13 && (sameAddress(e.data[1], token) || sameAddress(e.data[2], token)) && (!by || sameAddress(e.data[0], by)) && BigInt(e.data[11]) !== 0n);
  if (fl) {
    // Every liquidity change in any pool of this token is the fee locker's own deposit into its
    // launch pool, under the launch id (its extension refuses everyone else; checked anyway).
    const all = deposits();
    const ok = (e: SnEvent) => sameAddress(e.data[0], locker) && BigInt(e.data[6]) === BigInt(flEv!.keys[1]) && poolKey.every((k, i) => BigInt(e.data[1 + i]) === BigInt(k)) && BigInt(e.data[12]) === 0n;
    if (!all.length || !all.every(ok)) throw bad("not a STARKPad launch: liquidity went somewhere other than the locked launch position");
    if (events.some((e) => sameAddress(e.from, EKUBO.positionsNft) && BigInt(e.keys[0]) === TRANSFER)) throw bad("not a STARKPad launch: a fee-locker launch mints no position NFT");
  }
  // Exactly one liquidity position minted: a second one could hold the real pool, unlocked.
  const minted = fl ? [null] : events.filter((e) => sameAddress(e.from, EKUBO.positionsNft) && BigInt(e.keys[0]) === TRANSFER && (e.keys.length >= 3 ? BigInt(e.keys[1]) === 0n : e.data.length >= 4 && BigInt(e.data[0]) === 0n));
  if (minted.length !== 1) throw bad("not a STARKPad launch: it minted more than one liquidity position");
  // Every deposit Positions made into a pool of this token went into the LOCKED position, in the
  // launch pool. ("Pooled" above counts all of Positions' deposits: one into a position minted
  // in an earlier transaction, and kept, would otherwise count as locked liquidity - a rug.)
  // Core's PositionUpdated: locker, pool_key(5), salt (= position id), bounds(4), liquidity_delta(mag, sign), delta.
  if (!fl) {
    const lockedId = lockedPositionId(events, version, locker || undefined);
    const byPositions = deposits(EKUBO.positions);
    const inLock = (e: SnEvent) => BigInt(e.data[6]) === lockedId && poolKey.every((k, i) => BigInt(e.data[1 + i]) === BigInt(k));
    if (!byPositions.some((e) => inLock(e) && BigInt(e.data[12]) === 0n)) throw bad("not a STARKPad launch: the locked position holds no liquidity in the launch pool");
    if (byPositions.some((e) => !inLock(e))) throw bad("not a STARKPad launch: liquidity went into a position that is not locked");
  }

  // Starting market cap at the opening tick, valued at the quote's price now.
  const tokenIsToken0 = sameAddress(t0, token);
  const raw = tokenIsToken0 ? priceOfTick(initialTick) : 1 / priceOfTick(initialTick);
  const quotePerToken = raw / 10 ** (quote.decimals - 18);
  // The chain read-back of an already listed launch (meta.legacy): the floor was checked when it was listed, so a
  // quote that fell since (or a price source that is down) never drops it; an unpriced quote stores 0 (shown "-").
  const usd = quote.symbol === "USDC" ? 1 : await quoteUsd(quote.address, quote.decimals).catch((e) => { if (meta.legacy) return 0; throw e; });
  const startMcapUsd = quotePerToken * usd * (Number(supply) / 1e18);
  // 10% grace for the quote's own price moving between launch and listing.
  const floor = owner ? OWNER_MIN_START_MCAP_USD : MIN_START_MCAP_USD;
  if (!meta.legacy && startMcapUsd < floor * 0.9) throw bad(`not listed: it opened at about $${Math.round(startMcapUsd)}, under the $${floor} floor`);

  const [name, symbol] = await Promise.all([rd.call(token, "name").then(decodeString), rd.call(token, "symbol").then(decodeString)]);
  // The planner's name / ticker rules on what the token says on chain (launch-flow audit #1): a hand-built launch
  // can't list a $STARKPAD / $ETH look-alike or a name the form refuses. Every listed launch passed them (2026-12-07).
  const nameProblem = launchNameProblem(name, symbol, creator);
  if (nameProblem) throw bad(`not listed: ${nameProblem}`);
  const lockAt = version === 2 ? BigInt(locker) : 0xdeadn;
  const nft = events.find((e) => sameAddress(e.from, EKUBO.positionsNft) && e.keys.length === 1 && e.data.length === 4 && BigInt(e.data[1]) === lockAt);
  let v2Extra: Pick<StarknetLaunch, "protection" | "holdersBps"> = {};
  if (version === 2) {
    const posId = fl ? BigInt(flEv!.keys[1]) : nft ? BigInt(nft.data[2]) : null;
    const [p, reg] = await Promise.all([rd.call(token, "protection"), posId !== null ? rd.call(locker, "position", [posId.toString()]) : Promise.resolve(null)]);
    // Live-contract audit M-2: the token's settings as the CHAIN holds them (not only its deploy calldata): reward
    // asset, locker, creator, the real Ekubo core / Positions / router (and the locker) excluded from rewards, and the
    // protection preset. A fake core would make the real one a capped, reward-earning holder (a honeypot).
    const ex = (a: string) => rd.call(token, "is_excluded", [hexFelt(BigInt(a))]).then((r) => BigInt(r[0]) === 1n);
    const [rw, lk, cr, ...excl] = await Promise.all([rd.call(token, "reward_token"), rd.call(token, "locker"), rd.call(token, "creator"), ex(EKUBO.core), ex(EKUBO.positions), ex(EKUBO.router), ex(locker)]);
    const cfg = tokenConfigProblem({ reward: rw[0], locker: lk[0], creator: cr[0], excluded: excl, protection: p }, { reward: quoteAddr, locker, creator, supply, protectSecs: ctor!.protectSecs, maxWalletBps: ctor!.maxWalletBps, maxTxBps: ctor!.maxTxBps });
    if (cfg) throw bad(`not listed: ${cfg}`);
    // protection(): (launched_at, protect_until, max_wallet u256, max_tx u256)
    v2Extra = { protection: { until: Number(BigInt(p[1])), maxWallet: String(BigInt(p[2]) + (BigInt(p[3]) << 128n)), maxTx: String(BigInt(p[4]) + (BigInt(p[5]) << 128n)) } };
    // position(): token, quote, pool_key(5), bounds(4), creator, holders_bps
    if (reg) v2Extra.holdersBps = Number(BigInt(reg[12]));
  }
  const plannedKind = version === 2 ? (await feeRuleOf()).rule?.kind : undefined;
  const launch: StarknetLaunch = {
    token,
    name: name.slice(0, 64),
    symbol: symbol.slice(0, 16),
    creator,
    quote: snAddress(quote.address),
    quoteSymbol: quote.symbol,
    pool: { token0: snAddress(t0), token1: snAddress(t1), fee: String(BigInt(fee)), tickSpacing: Number(BigInt(spacing)), extension: BigInt(ext) ? snAddress(ext) : "0x0" },
    initialTick,
    supply: String(supply),
    pooledPct,
    startMcapUsd: Math.round(startMcapUsd),
    nftId: nft ? String(BigInt(nft.data[2])) : "",
    txHash: "0x" + BigInt(txHash).toString(16).padStart(64, "0"),
    block: meta.block,
    ...(version === 2 ? { version: 2 as const, ...v2Extra } : {}),
    ...(isV5Locker(locker) || (fl && !o7) ? { locker: snAddress(locker), takeover: true as const } : o7 ? { locker: snAddress(locker) } : {}),
    ...(fl ? { feeLocker: true as const, platformFeeBps, positionId: String(BigInt(flEv!.keys[1])) } : {}),
    ...(o7 ? { buybackBps, ...(split ? { split } : {}) } : {}),
    ...(v7 && ctor?.snipe && ctor.snipe.bps > 0 ? { snipe: { bps: ctor.snipe.bps, secs: ctor.snipe.secs, whitelist: [...new Set(ctor.snipe.whitelist)] } } : {}),
    ...(allocations.length ? { allocations } : {}),
    ...(taxBps ? { taxBps, burnBps } : {}),
    // the planner's kind, never one the tax contradicts (over the meme cap is always utility)
    ...(plannedKind ? { kind: taxBps > MEME_TAX_CAP_BPS ? "utility" as const : plannedKind } : {}),
    ...(owner ? { official: true } : {}),
    feeRule: { shareBps: shareBps && feeTo ? shareBps : 0, to: shareBps && feeTo ? feeTo : "", source: ruleSource },
    createdAt: Date.now(),
  };
  return launch;
}
