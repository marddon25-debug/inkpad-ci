// Server reads for the UniPad TON pad: factory launches (LaunchCreated events), curve state (getter),
// trades (TradeEvent external messages) and jetton balances, all through toncenter. Keyless toncenter
// allows ~1 request/s per IP, so every call goes through one paced queue and results are cached;
// set TONCENTER_KEY / TONCENTER_TESTNET_KEY for 10 req/s.
import "server-only";
import { Address, beginCell, Cell } from "@ton/core";
import { TonClient } from "@ton/ton";
import { parseTradeEvent, type TonConfig, type TonCurveState, type TonTrade } from "@/lib/ton/core";

const keyFor = (c: TonConfig) => (c.network === "testnet" ? process.env.TONCENTER_TESTNET_KEY : process.env.TONCENTER_KEY) || undefined;
const gapMs = (c: TonConfig) => (keyFor(c) ? 110 : 1100);

const clients = new Map<string, TonClient>();
const client = (c: TonConfig) => {
  let x = clients.get(c.key);
  if (!x) clients.set(c.key, (x = new TonClient({ endpoint: c.toncenter, apiKey: keyFor(c), timeout: 8000 })));
  return x;
};

// one paced queue per network
const tails = new Map<string, Promise<unknown>>();
const lastAt = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function paced<T>(c: TonConfig, fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    for (let i = 0; ; i++) {
      const wait = (lastAt.get(c.key) ?? 0) + gapMs(c) - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt.set(c.key, Date.now());
      try {
        return await fn();
      } catch (e) {
        const status = (e as { response?: { status?: number }; status?: number })?.response?.status ?? (e as { status?: number })?.status;
        if (i < 3 && (status === 429 || status === 502 || status === 503 || status === 504)) { await sleep(800 * (i + 1)); continue; }
        throw e;
      }
    }
  };
  const p = (tails.get(c.key) ?? Promise.resolve()).then(run, run);
  tails.set(c.key, p.catch(() => undefined));
  return p;
}

const cache = new Map<string, { at: number; v: unknown; p?: Promise<unknown> }>();
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v as T;
  if (hit?.p) return hit.p as Promise<T>;
  const p = load().then((v) => { cache.set(key, { at: Date.now(), v }); return v; }, (e) => { if (hit) cache.set(key, { ...hit, p: undefined }); else cache.delete(key); throw e; });
  cache.set(key, { at: hit?.at ?? 0, v: hit?.v, p });
  return hit && hit.v !== undefined ? (hit.v as T) : p; // stale-while-revalidate
}

const friendly = (c: TonConfig, a: Address, bounceable = true) => a.toString({ testOnly: c.network === "testnet", bounceable });

export async function readCurveState(c: TonConfig, curve: string): Promise<TonCurveState | null> {
  return cached(`ton:state:${c.key}:${curve}`, 3000, async () => {
    const addr = Address.parse(curve);
    const r = await paced(c, () => client(c).runMethod(addr, "state")).catch(() => null);
    if (!r) return null;
    const s = r.stack;
    s.readAddress(); // factory
    const index = s.readNumber();
    const creator = s.readAddress(), treasury = s.readAddress(), minter = s.readAddress();
    s.readAddress(); // wallet
    const locker = s.readAddress();
    const name = s.readString(), symbol = s.readString(), uri = s.readString();
    const ready = s.readBoolean(), graduated = s.readBoolean(), migrated = s.readBoolean();
    const virtualTon = s.readBigNumber();
    const t = s; // getter results are flat (nested structs too), unlike stored tuples
    t.readBigNumber(); t.readBigNumber(); t.readBigNumber(); // virtualTokens, curveSupply, poolSupply
    const sold = t.readBigNumber(), tonReserve = t.readBigNumber();
    const tradeFeeBps = t.readNumber(), creatorShareBps = t.readNumber(), gradFeeBps = t.readNumber();
    const platformSupply = t.readBigNumber(), creatorFees = t.readBigNumber(), platformFees = t.readBigNumber();
    const createdAt = t.readNumber(), graduatedAt = t.readNumber(), lockSeconds = t.readNumber();
    return {
      curve: friendly(c, addr), index, creator: friendly(c, creator, false), treasury: friendly(c, treasury, false),
      minter: friendly(c, minter), locker: friendly(c, locker), name, symbol, uri, ready, graduated, migrated,
      virtualTon, sold, tonReserve, tradeFeeBps, creatorShareBps, gradFeeBps, platformSupply, creatorFees, platformFees,
      createdAt, graduatedAt, lockSeconds,
    };
  });
}

interface V3Msg { destination: string | null; message_content?: { body?: string } }
interface V3Tx { hash: string; now: number; lt: string; out_msgs: V3Msg[] }

async function v3Transactions(c: TonConfig, account: string, limit: number): Promise<V3Tx[]> {
  return paced(c, async () => {
    const u = `${c.toncenterV3}/transactions?account=${encodeURIComponent(account)}&limit=${limit}&sort=desc`;
    const r = await fetch(u, { headers: keyFor(c) ? { "X-API-Key": keyFor(c)! } : {}, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw Object.assign(new Error(`toncenter v3 ${r.status}`), { status: r.status });
    return ((await r.json()) as { transactions?: V3Tx[] }).transactions ?? [];
  });
}

const extBodies = (tx: V3Tx) => tx.out_msgs.filter((m) => m.destination === null && m.message_content?.body).map((m) => Cell.fromBase64(m.message_content!.body!));

export interface TonLaunchRef { index: number; curve: string; creator: string; virtualTon: bigint; at: number }

/** LaunchCreated events of the factory, newest first (up to 100). */
export async function readLaunches(c: TonConfig): Promise<TonLaunchRef[]> {
  return cached(`ton:launches:${c.key}`, 15_000, async () => {
    const txs = await v3Transactions(c, c.factory, 100);
    const out: TonLaunchRef[] = [];
    for (const tx of txs) for (const b of extBodies(tx)) {
      try {
        const s = b.beginParse();
        if (s.loadUint(32) !== 0x554e0f01) continue;
        const index = Number(s.loadUintBig(64));
        out.push({ index, curve: friendly(c, s.loadAddress()), creator: friendly(c, s.loadAddress(), false), virtualTon: s.loadCoins(), at: tx.now });
      } catch { /* not ours */ }
    }
    return out;
  });
}

export interface TonTradeRow extends TonTrade { hash: string; at: number; lt: string }

export async function readTrades(c: TonConfig, curve: string, limit = 50): Promise<TonTradeRow[]> {
  return cached(`ton:trades:${c.key}:${curve}`, 4000, async () => {
    const txs = await v3Transactions(c, curve, Math.min(100, limit));
    const out: TonTradeRow[] = [];
    for (const tx of txs) for (const b of extBodies(tx)) {
      const t = parseTradeEvent(b);
      if (t) out.push({ ...t, trader: friendly(c, Address.parse(t.trader), false), hash: Buffer.from(tx.hash, "base64").toString("hex"), at: tx.now, lt: tx.lt });
    }
    return out;
  });
}

/** A holder's jetton balance (0 when the wallet is not deployed). */
export async function readJettonBalance(c: TonConfig, minter: string, owner: string): Promise<{ wallet: string; balance: bigint }> {
  return cached(`ton:bal:${c.key}:${minter}:${owner}`, 2500, async () => {
    const r = await paced(c, () => client(c).runMethod(Address.parse(minter), "get_wallet_address", [{ type: "slice", cell: beginCell().storeAddress(Address.parse(owner)).endCell() }]));
    const wallet = r.stack.readAddress();
    const d = await paced(c, () => client(c).runMethod(wallet, "get_wallet_data")).catch(() => null);
    return { wallet: friendly(c, wallet), balance: d ? d.stack.readBigNumber() : 0n };
  });
}

/** Metadata JSON at a launch's uri (our /api/token-meta host or any https URL), cached 10 min. */
export async function readMeta(uri: string): Promise<{ image?: string; description?: string } | null> {
  if (!/^https:\/\//.test(uri)) return null;
  return cached(`ton:meta:${uri}`, 600_000, async () => {
    const r = await fetch(uri, { signal: AbortSignal.timeout(4000) }).catch(() => null);
    if (!r?.ok) return null;
    const j = (await r.json().catch(() => null)) as { image?: unknown; description?: unknown } | null;
    return j ? { image: typeof j.image === "string" ? j.image : undefined, description: typeof j.description === "string" ? j.description.slice(0, 500) : undefined } : null;
  });
}

export interface TonFactoryView {
  owner: string; treasury: string; paused: boolean; launches: number;
  fees: { tradeFeeBps: number; creatorShareBps: number; gradFeeBps: number; platformSupplyBps: number; createFee: bigint };
  bounds: { defaultVirtualTon: bigint; minVirtualTon: bigint; maxVirtualTon: bigint; lockSeconds: number };
  minLockSeconds: number;
}

export async function readFactoryConfig(c: TonConfig): Promise<TonFactoryView> {
  return cached(`ton:factory:${c.key}`, 5000, async () => {
    const r = await paced(c, () => client(c).runMethod(Address.parse(c.factory), "config"));
    const s = r.stack;
    const owner = s.readAddress();
    s.readAddressOpt();
    const treasury = s.readAddress();
    const paused = s.readBoolean();
    const f = s; // flat getter result
    const fees = { tradeFeeBps: f.readNumber(), creatorShareBps: f.readNumber(), gradFeeBps: f.readNumber(), platformSupplyBps: f.readNumber(), createFee: f.readBigNumber() };
    const b = s;
    const bounds = { defaultVirtualTon: b.readBigNumber(), minVirtualTon: b.readBigNumber(), maxVirtualTon: b.readBigNumber(), lockSeconds: b.readNumber() };
    s.readAddress(); s.readAddress(); // stonfi router + pTON wallet
    const minLockSeconds = s.readNumber();
    const launches = s.readNumber();
    return { owner: friendly(c, owner, false), treasury: friendly(c, treasury, false), paused, launches, fees, bounds, minLockSeconds };
  });
}

/** Top holders of a launch's jetton (toncenter v3 index), largest first. */
export async function readHolders(c: TonConfig, minter: string, limit = 20): Promise<{ owner: string; balance: bigint }[]> {
  return cached(`ton:holders:${c.key}:${minter}`, 5000, async () => {
    const u = `${c.toncenterV3}/jetton/wallets?jetton_address=${encodeURIComponent(minter)}&limit=${limit}&sort=desc&exclude_zero_balance=true`;
    const j = await paced(c, async () => {
      const r = await fetch(u, { headers: keyFor(c) ? { "X-API-Key": keyFor(c)! } : {}, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw Object.assign(new Error(`toncenter v3 ${r.status}`), { status: r.status });
      return (await r.json()) as { jetton_wallets?: { owner: string; balance: string }[] };
    });
    return (j.jetton_wallets ?? []).map((w) => ({ owner: friendly(c, Address.parse(w.owner), false), balance: BigInt(w.balance) }));
  });
}
