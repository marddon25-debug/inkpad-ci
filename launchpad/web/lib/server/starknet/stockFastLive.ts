import "server-only";
// STARKPad stocks fast lane (design S v2): the LIVE parts behind the injected interfaces (SolverIo, QuoteDeps,
// FastWatchIo). NOTHING IN THIS FILE HAS RUN AGAINST A CHAIN: the contracts are not deployed and the pinned file is
// empty. It exists so the lane can be switched on by configuration; a rehearsal on a fork and then a $5 canary must
// come first (see the final report's "before a live test"). The logic it serves is tested through mocks elsewhere.
//
// Keys are read from the environment BY NAME, only inside the two send functions, and never logged, stored or returned:
//   STOCK_FAST_SN_ACCOUNT / STOCK_FAST_SN_KEY   the solver's Starknet account
//   STOCK_FAST_RH_KEY                           the solver's Robinhood Chain key (an operator of RhKeeperRelay)
//   STOCK_FAST_HMAC_KEY                         the order path's quote HMAC key (at least 32 characters)
//   STOCK_FAST_QUOTE_KEY                        instant mode: the Stark private key that signs quotes (its public key
//                                               is stockFast.json quoteKey and the escrow's quote_key); used only
//                                               when STOCK_FAST_ROLE names "quoter"
//   STOCK_FAST_BAND_ACCOUNT / STOCK_FAST_BAND_KEY     the escrow's band key: set_price_band only (role "band")
//   STOCK_FAST_GUARD_ACCOUNT / STOCK_FAST_GUARD_KEY   the escrow's guardian (or pauser) account: pause() and
//                                               set_quote_key(0) ONLY, sent only with STOCK_FAST_ROLE naming
//                                               "guardian" and the kill switch already on
// STOCK_FAST_ROLE: comma list of quoter, guardian, inventory, band. A process without a role signs and sends none of those.
// Copied instead of imported (their sources are files this work may not edit, and neither exports the piece):
//   - the KyberSwap route + build calls (lib/server/starknet/stockRouteB.ts `kyberRoute` is not exported);
//   - the reference price: lib/server/stockQuotes.ts caches for 30 s, the lane needs 5 s, so CNBC is fetched fresh here
//     and Yahoo's chart endpoint is the second source. Fewer than two fresh sources = no reference = no fast quote.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createWalletClient, fallback, http, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Account, RpcProvider, ec, hash } from "starknet";
import FAST_JSON from "../../starknet/stockFast.json";
import { decodeMessage, encodeMessage, messageId, processCalldata, type SignedCheckpoint } from "../../multichain/starknetRelay";
import { STARKNET_WARP } from "../../multichain/starknet";
import { SN_USDC, SN_STRK } from "../../starknet/stockRoute";
import { u256 } from "../../starknet/encode";
import {
  RH_CHAIN_ID, RH_MAILBOX, RH_MERKLE_HOOK, RH_THRESHOLD, RH_VALIDATORS, SN_DOMAIN, USDG, checkpointUrl, ismMetadata, messageIdMetadata, snBurnOf, type RouteBConfig, type SellOrder,
} from "../../starknet/stockRouteB";
import { mailboxAbi } from "../../starknet/stockRouteBAbi";
import { FAST, fastBuildGate, fastStock, type FastConfig, type FastStock, type RefPrice } from "../../starknet/stockFast";
import {
  ESCROW_ENTRY, EVENT, INSTANT_EVENT, decodeConfig, decodeInstantConfig, decodeOrderOpened, decodeStoredOrder, decodeSwapEvent, decodeSwapRoom, decodeTokenInfo, deskAbi, idBytes32,
  decodeBand, pauseCall, quoteHash, quoteKeyOffCall, voidQuotesCall, relayAbi, revertText, solverBoxAbi, type SnEventLike, type SwapEvent,
} from "../../starknet/stockFastAbi";
import { INSTANT, instantOf, verifyQuoteSig } from "../../starknet/stockFastInstant";
import { simulateCalls } from "./sim";
import { instantQuote, type InstantDeps, type InstantRecord, type InstantSigner } from "./stockFastInstantQuote";
import type { InventoryIo } from "./stockFastInventory";
import type { BandIo } from "./stockFastBand";
import { snCall, snRpc, snRpcEachNode, starknetNodes } from "./rpc";
import { KYBER_CLIENT_ID, kyberAnswered, kyberPausedMs, stockRouteBConfig, stockRouteBEnabled } from "./stockRouteB";
import { laneReader, liveOrderGate, newOrdersProblem, routeBAccess, stageOf, type HeadersLike } from "./stockRouteBGuard";
import { liveDeps, rhClient } from "./stockRouteBRelay";
import { dropLease, takeLease, waitLease } from "./stockRouteBLease";
import { K, keyConflict, kvFastStore, noteEpoch, readKill, type FastBeat, type FastWatchRow } from "./stockFastStore";
import type { BoughtFact, FastJob, OpenedSeen, SolverEnv, SolverIo } from "./stockFastSolver";
import type { QuoteDeps } from "./stockFastQuote";
import { ipHash } from "./stockFastQuote";
import type { CanaryFact, FastWatchIo, FillFact, SwapFact, TickerFacts } from "./stockFastWatch";
import { guardedExecutor, type FloatExecutor, type LedgerEntry } from "./stockFastFloat";

// ───────────────────────────── flags and config ─────────────────────────────

export const fastServerOn = () => process.env.STARKNET_STOCK_FAST === "1" && stockRouteBEnabled();
/** Both switches on, both pinned files filled, the HMAC key present. null = the lane is off. */
export function fastEnv(): (SolverEnv & { b: RouteBConfig; fast: FastConfig }) | null {
  if (!fastServerOn()) return null;
  const g = fastBuildGate(process.env.NEXT_PUBLIC_STARKNET_STOCKS_FAST, FAST_JSON), b = stockRouteBConfig();
  if (!g.on || !b) return null;
  return { fast: g.config, b, usdc: SN_USDC, snMailbox: STARKNET_WARP.mainnet.mailbox, by: OWNER };
}
export const OWNER = `${process.pid}-${crypto.randomBytes(5).toString("hex")}`;
const hmacKey = () => { const k = (process.env.STOCK_FAST_HMAC_KEY || "").trim(); return k.length >= 32 ? k : null; };
export const hasRole = (r: "quoter" | "guardian" | "inventory" | "band") => (process.env.STOCK_FAST_ROLE || "").split(",").map((x) => x.trim()).includes(r);
export { keyConflict };
const killFile = () => (process.env.STOCK_FAST_KILL_FILE || "").trim() || path.join(process.cwd(), ".data", "stock-fast.KILL");
/** The three kill switches: the env flag, the kill file, the store row. A throw = unread (callers fail closed). */
export async function liveKill(): Promise<string | null> {
  if (process.env.STOCK_FAST_KILL === "1") return "STOCK_FAST_KILL is set";
  if (fs.existsSync(killFile())) return "the kill file exists";
  const row = await readKill(kvFastStore);
  if (!row.read) throw new Error("kill row unread");
  return row.v ? row.v.reason || "killed" : null;
}

// ───────────────────────────── KyberSwap (copied, see the header) ─────────────────────────────

const KYBER_API = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
async function kyberJson(url: string, init: RequestInit): Promise<any> {
  if (kyberPausedMs() > 0) return null;
  const r = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(2_500) }).catch(() => null);
  if (!r) return null;
  kyberAnswered(r.status);
  return r.ok ? r.json().catch(() => null) : null;
}
/** A route for exactly `amountIn`; with `receiver`, also the calldata that pays it. RFQ sources are always excluded. */
export async function kyberLive(tokenIn: Address, tokenOut: Address, amountIn: bigint, receiver: Address | null): Promise<{ data: Hex; out: bigint; at: number } | null> {
  const at = Date.now();
  const r = await kyberJson(`${KYBER_API}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`, { headers: { "x-client-id": KYBER_CLIENT_ID } });
  const sum = r?.data?.routeSummary;
  if (!sum?.amountOut) return null;
  if (!receiver) return { data: "0x", out: BigInt(sum.amountOut), at };
  const b = await kyberJson(`${KYBER_API}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": KYBER_CLIENT_ID }, body: JSON.stringify({ routeSummary: sum, sender: receiver, recipient: receiver, slippageTolerance: FAST.kyberFloorBps }) });
  if (!b?.data?.data) return null;
  return { data: b.data.data as Hex, out: BigInt(b.data.amountOut ?? sum.amountOut), at };
}

// ───────────────────────────── reference price: two fresh sources ─────────────────────────────

const refCache = new Map<string, { at: number; v: RefPrice | null }>();
async function cnbc(sym: string): Promise<number | null> {
  const r = await fetch(`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(sym)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=0&output=json&events=1`, { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(2_500) }).catch(() => null);
  const j = (r?.ok ? await r.json().catch(() => null) : null) as { FormattedQuoteResult?: { FormattedQuote?: { symbol?: string; last?: string }[] } } | null;
  const v = Number(String(j?.FormattedQuoteResult?.FormattedQuote?.[0]?.last ?? "").replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
}
async function yahoo(sym: string): Promise<number | null> {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&range=1d`, { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(2_500) }).catch(() => null);
  const j = (r?.ok ? await r.json().catch(() => null) : null) as { chart?: { result?: { meta?: { regularMarketPrice?: number; regularMarketTime?: number } }[] } } | null;
  const m = j?.chart?.result?.[0]?.meta, v = Number(m?.regularMarketPrice);
  // a price whose own timestamp is over a minute old is not a fresh second opinion
  if (!Number.isFinite(v) || v <= 0 || !m?.regularMarketTime || Date.now() / 1000 - m.regularMarketTime > 60) return null;
  return v;
}
/** The reference for one ticker: the mean of two sources read now, with how far apart they are. One source = null. */
export async function referenceLive(stock: Pick<FastStock, "ticker">): Promise<RefPrice | null> {
  const hit = refCache.get(stock.ticker);
  if (hit && Date.now() - hit.at < 1_500) return hit.v;
  const at = Date.now();
  const [a, b] = await Promise.all([cnbc(stock.ticker), yahoo(stock.ticker)]);
  const v: RefPrice | null = a !== null && b !== null ? { usd: (a + b) / 2, at, sources: 2, spreadBps: (Math.abs(a - b) / Math.min(a, b)) * 10_000 } : null;
  refCache.set(stock.ticker, { at, v });
  return v;
}

// ───────────────────────────── Starknet and Robinhood reads ─────────────────────────────

const sel = (name: string) => hash.getSelectorFromName(name);
const u = (r: string[], i = 0) => BigInt(r[i] ?? "0x0") + (BigInt(r[i + 1] ?? "0x0") << 128n);
const snBal = async (token: string, who: string, tag: "latest" | "pre_confirmed" = "latest") => { try { return u(await snCall(token, "balance_of", [who], tag)); } catch { return null; } };
async function snHead(): Promise<{ number: number; time: number } | null> {
  const b = await snRpc<{ block_number?: number; timestamp?: number }>("starknet_getBlockWithTxHashes", { block_id: "latest" }).catch(() => null);
  return b && Number.isInteger(b.block_number) && Number.isInteger(b.timestamp) ? { number: b.block_number!, time: b.timestamp! } : null;
}
type Receipt = { execution_status?: string; finality_status?: string; block_number?: number; revert_reason?: string; events?: SnEventLike[] };
const snReceipt = (tx: string) => snRpc<Receipt>("starknet_getTransactionReceipt", { transaction_hash: tx }).catch(() => null);
const accepted = (f?: string) => /ACCEPTED_ON_L2|ACCEPTED_ON_L1/.test(f ?? "");
/** The number of a block at or before unix time `t` (s): an estimate from the head at 1 block per second (Starknet's
 *  blocks are slower, so the estimate lands earlier), checked against that block's timestamp and pushed back while it
 *  is later. null = unread. */
async function blockAtOrBefore(t: number): Promise<number | null> {
  const head = await snHead();
  if (!head) return null;
  if (t >= head.time) return head.number;
  let n = Math.max(0, head.number - (head.time - t));
  for (let i = 0; i < 6 && n > 0; i++) {
    const b = await snRpc<{ timestamp?: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: n } }).catch(() => null);
    if (!b || !Number.isInteger(b.timestamp)) return null;
    if (b.timestamp! <= t) return n;
    n = Math.max(0, n - (b.timestamp! - t) * 2 - 100);
  }
  return n;
}
/** Every event of `address` with `keys` from block `from` to pre-confirmed (continuation pages, at most `max` events). */
async function eventsFrom(address: string, keys: string[][], from: number, max = 1_000): Promise<(SnEventLike & { transaction_hash?: string; block_number?: number })[]> {
  const out: (SnEventLike & { transaction_hash?: string; block_number?: number })[] = [];
  let token: string | undefined;
  for (let page = 0; page < 50 && out.length < max; page++) {
    const r = await snRpc<{ events: (SnEventLike & { transaction_hash?: string; block_number?: number })[]; continuation_token?: string }>("starknet_getEvents", { filter: { from_block: { block_number: from }, to_block: "pre_confirmed", address, keys, chunk_size: 100, ...(token ? { continuation_token: token } : {}) } });
    out.push(...(r.events ?? []).map((e) => ({ ...e, from_address: e.from_address ?? address })));
    if (!r.continuation_token) break;
    token = r.continuation_token;
  }
  return out.slice(0, max);
}
async function escrowOrder(escrow: string, id: string, tag: "pre_confirmed" | "latest") {
  const r = await snCall(escrow, ESCROW_ENTRY.getOrder, [id], tag).catch(() => null);
  return decodeStoredOrder(r);
}
const lanesOf = (b: RouteBConfig) => laneReader(b);

let rhSendChain: Promise<unknown> = Promise.resolve(), snSendChain: Promise<unknown> = Promise.resolve();
const rhKey = () => { const k = (process.env.STOCK_FAST_RH_KEY || "").trim(); return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as Hex) : null; };
const RH_RPC = () => [process.env.STOCK_ROUTE_B_RH_RPC, "https://rpc.mainnet.chain.robinhood.com"].filter((x): x is string => !!x);
/** Every Robinhood send of the solver key: one at a time in this process, and under a store lease across processes. */
function rhWrite(expect: Address, p: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; value?: bigint }): Promise<{ tx: string; nonce: number }> {
  const go = async () => {
    const k = rhKey();
    if (!k) throw new Error("The solver's Robinhood key isn't configured.");
    const account = privateKeyToAccount(k);
    if (account.address.toLowerCase() !== expect.toLowerCase()) throw new Error("The solver's Robinhood key isn't the pinned solver address.");
    if (!(await waitLease("fast:send:rh", 20_000, 8_000))) throw new Error("Another solver process is sending.");
    try {
      const w = createWalletClient({ account, transport: fallback(RH_RPC().map((x) => http(x))) });
      const nonce = await rhClient().getTransactionCount({ address: account.address, blockTag: "pending" });
      const tx = await w.writeContract({ chain: null, address: p.address, abi: p.abi, functionName: p.functionName, args: p.args, value: p.value ?? 0n, nonce } as never);
      return { tx, nonce };
    } finally { await dropLease("fast:send:rh"); }
  };
  const r = rhSendChain.then(go, go);
  rhSendChain = r.catch(() => {});
  return r;
}
function snWrite(expect: string, calls: { contract_address: string; entry_point: string; calldata: string[] }[]): Promise<{ tx: string; nonce?: number }> {
  const go = async () => {
    const address = (process.env.STOCK_FAST_SN_ACCOUNT || "").trim(), signer = (process.env.STOCK_FAST_SN_KEY || "").trim();
    if (!address || !signer) throw new Error("The solver's Starknet account isn't configured.");
    if (BigInt(address) !== BigInt(expect)) throw new Error("The solver's Starknet account isn't the pinned solver address.");
    if (!(await waitLease("fast:send:sn", 20_000, 8_000))) throw new Error("Another solver process is sending.");
    try {
      const acct = new Account({ provider: new RpcProvider({ nodeUrl: starknetNodes()[0] }), address, signer });
      const r = await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
      return { tx: r.transaction_hash };
    } finally { await dropLease("fast:send:sn"); }
  };
  const r = snSendChain.then(go, go);
  snSendChain = r.catch(() => {});
  return r;
}

// ───────────────────────────── the solver's io ─────────────────────────────

/** The journal: one JSON object per line, append-only, fsynced. Field values only; no key or signature ever reaches it. */
export function journalWriter(file = (process.env.STOCK_FAST_JOURNAL || "").trim() || path.join(process.cwd(), ".data", "stock-fast-journal.jsonl")) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a");
  return (row: Record<string, unknown>) => { fs.writeSync(fd, JSON.stringify({ t: new Date().toISOString(), ...row }) + "\n"); fs.fsyncSync(fd); };
}

export function liveSolverIo(env: SolverEnv, o: { log(row: Record<string, unknown>): void; alarm(a: { key: string; level: "page" | "warn" | "info"; text: string }): Promise<void> }): SolverIo {
  const { fast, b } = env, relay = liveDeps(), escrows = [...new Set(Object.values(fast.tickers).map((t) => t.escrow))];
  const cps = async (buckets: readonly { bucket: string }[], index: number) => Promise.all(buckets.map((x) => relay.fetchCheckpoint(checkpointUrl(x.bucket, index)).catch(() => null))) as Promise<(SignedCheckpoint | null)[]>;
  return {
    now: () => Date.now(), store: kvFastStore, log: o.log, alarm: o.alarm,
    lease: (name, ttl) => takeLease(`fast:${name}`, ttl, { owner: OWNER }),
    unlease: (name) => dropLease(`fast:${name}`, { owner: OWNER }),
    hmacKey,
    snOpened: async () => {
      const cur = (await kvFastStore.get<{ block: number }>(K.cursor)).v, head = await snHead();
      if (!head) throw new Error("head unread");
      const from = cur?.block ?? head.number;
      const events: OpenedSeen[] = [];
      for (const escrow of escrows) {
        let token: string | undefined;
        do {
          const r = await snRpc<{ events: (SnEventLike & { transaction_hash?: string })[]; continuation_token?: string }>("starknet_getEvents", { filter: { from_block: { block_number: Math.max(0, from - 1) }, to_block: "pre_confirmed", address: escrow, keys: [[EVENT.OrderOpened], [], [], [fast.solverSn]], chunk_size: 200, ...(token ? { continuation_token: token } : {}) } });
          for (const e of r.events ?? []) { const ev = decodeOrderOpened(e, escrow); if (ev) events.push({ ev, escrow, tx: e.transaction_hash ?? null }); }
          token = r.continuation_token;
        } while (token);
      }
      return { events, cursor: String(head.number) };
    },
    snCursorSave: (c) => kvFastStore.set(K.cursor, { block: Number(c) }),
    snOpenStatus: async (escrow, id, tx) => {
      const nodes = await snRpcEachNode<string[]>("starknet_call", { request: { contract_address: escrow, entry_point_selector: sel(ESCROW_ENTRY.getOrder), calldata: [id] }, block_id: "pre_confirmed" }).catch(() => []);
      const seenBy = nodes.filter((n) => { const r = (n as { result?: string[] }).result; const s = decodeStoredOrder(r); return !!s && s.state !== 0; }).length;
      const rc = tx ? await snReceipt(tx) : null;
      let blockTime: number | null = null;
      if (rc?.block_number !== undefined) blockTime = (await snRpc<{ timestamp?: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: rc.block_number } }).catch(() => null))?.timestamp ?? null;
      const onLatest = (await escrowOrder(escrow, id, "latest"))?.state;
      return { seenBy: Math.min(2, seenBy), accepted: (rc?.execution_status === "SUCCEEDED" && accepted(rc.finality_status)) || (onLatest !== undefined && onLatest !== 0), blockTime };
    },
    snOrder: escrowOrder,
    snTx: async (tx) => {
      const r = await snReceipt(tx);
      if (!r?.execution_status) return { status: null, accepted: false, block: null };
      if (r.execution_status === "REVERTED") return { status: "reverted", accepted: accepted(r.finality_status), block: r.block_number ?? null, reason: revertText(r.revert_reason).slice(0, 300) };
      return { status: "success", accepted: accepted(r.finality_status), block: r.block_number ?? null, events: r.events ?? [] };
    },
    snHead,
    snDelivered: (id) => relay.snDelivered(id),
    snSend: (calls) => snWrite(fast.solverSn, calls),
    snProcess: (metadata, message) => snWrite(fast.solverSn, [{ contract_address: env.snMailbox, entry_point: "process", calldata: processCalldata(metadata, decodeMessage(message)) }]),
    snBurn: async (p) => {
      let tx = p.tx;
      if (!tx && p.escrow && p.orderId) {
        // the fill is on chain but this row doesn't hold its transaction: find the escrow's SellFilled of this order
        const from = await blockAtOrBefore(Math.floor((p.since ?? Date.now() - 3_600_000) / 1000) - 120);
        tx = from === null ? undefined : (await eventsFrom(p.escrow, [[EVENT.SellFilled], [p.orderId]], from, 1))[0]?.transaction_hash;
      }
      if (!tx) return null;
      const r = await snReceipt(tx);
      if (r?.execution_status !== "SUCCEEDED") return null;
      const hit = snBurnOf((r.events ?? []) as never, { mailbox: env.snMailbox, sToken: p.sToken, router: p.router, box: p.box, amount: p.amount });
      return hit ? { tx, block: r.block_number ?? null, message: encodeMessage(hit.msg), index: hit.index } : null;
    },
    snBalances: async () => { const [usdc6, strk] = await Promise.all([snBal(SN_USDC, fast.solverSn, "pre_confirmed"), snBal(SN_STRK, fast.solverSn, "pre_confirmed")]); return usdc6 === null || strk === null ? null : { usdc6, strk }; },
    rhDone: (id) => rhClient().readContract({ address: fast.desk, abi: deskAbi, functionName: "doneFor", args: [fast.solverRh, idBytes32(id)] }),
    rhBought: async (id): Promise<BoughtFact | null> => {
      const logs = await rhClient().getContractEvents({ address: fast.desk, abi: deskAbi, eventName: "Bought", args: { orderId: idBytes32(id), solver: fast.solverRh }, fromBlock: "earliest" as never });
      const l = logs[0];
      if (!l) return null;
      const rc = await rhClient().getTransactionReceipt({ hash: l.transactionHash });
      const ev = parseEventLogs({ abi: mailboxAbi, logs: rc.logs });
      for (const d of ev) {
        if (d.eventName !== "Dispatch" || d.address.toLowerCase() !== RH_MAILBOX.toLowerCase() || Number(d.args.destination) !== SN_DOMAIN) continue;
        const msg = decodeMessage(d.args.message), mid = messageId(msg);
        if (mid.toLowerCase() !== (l.args.messageId as string).toLowerCase() || msg.origin !== RH_CHAIN_ID) continue;
        const ins = ev.find((x) => x.eventName === "InsertedIntoTree" && x.address.toLowerCase() === RH_MERKLE_HOOK.toLowerCase() && x.args.messageId.toLowerCase() === mid.toLowerCase());
        if (ins && ins.eventName === "InsertedIntoTree") return { tx: l.transactionHash, usdgIn: l.args.usdgIn!, got: l.args.got!, locked: l.args.locked!, messageId: mid, message: d.args.message, index: Number(ins.args.index) };
      }
      return null;
    },
    rhTx: async (tx) => { const r = await rhClient().getTransactionReceipt({ hash: tx as Hex }).catch(() => null); return { status: r ? (r.status === "success" ? "success" : "reverted") : null }; },
    rhBuyAndLock: (p) => rhWrite(fast.solverRh, { address: fast.desk, abi: deskAbi, functionName: "buyAndLock", args: [idBytes32(p.id), p.stock, p.usdgIn, p.minStock, p.route, idBytes32(p.snRecipient)], value: p.value }),
    rhSettle: (p) => rhWrite(fast.solverRh, { address: fast.relay, abi: relayAbi, functionName: "sellOrRevert", args: [p.metadata, p.message, p.order, b.venues.kyber, p.route, 0n] }),
    rhSettled: async (order: SellOrder, box) => {
      const code = await rhClient().getCode({ address: box }).catch(() => undefined);
      if (code === undefined) return null;
      if (!code || code === "0x") return { sold: false, got: null };
      const state = await rhClient().readContract({ address: box, abi: solverBoxAbi, functionName: "state" });
      if (Number(state) === 0) return { sold: false, got: null };
      const logs = await rhClient().getContractEvents({ address: box, abi: solverBoxAbi, eventName: "SolverSold", fromBlock: "earliest" as never }).catch(() => []);
      return { sold: true, got: logs[0]?.args.got ?? null };
    },
    rhRoom: (router) => relay.rhRoom(b.ism, router),
    rhBalances: async () => {
      const [usdg6, eth] = await Promise.all([
        rhClient().readContract({ address: USDG, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const, functionName: "balanceOf", args: [fast.solverRh] }),
        rhClient().getBalance({ address: fast.solverRh }),
      ]);
      return { usdg6, eth };
    },
    rhHypFee: async (router) => rhClient().readContract({ address: router, abi: [{ type: "function", name: "quoteGasPayment", stateMutability: "view", inputs: [{ type: "uint32" }], outputs: [{ type: "uint256" }] }] as const, functionName: "quoteGasPayment", args: [SN_DOMAIN] }),
    rhToSnMetadata: async (message, index) => messageIdMetadata(decodeMessage(message), await cps(RH_VALIDATORS, index), { validators: b.snIsmValidators, threshold: RH_THRESHOLD }),
    snToRhMetadata: async (message, index) => ismMetadata(await relay.rhIsmTree(b.ism, message), decodeMessage(message), await cps(relay.buckets.sn, index)),
    kyber: kyberLive,
    reference: referenceLive,
    lane: async (l) => (await lanesOf(b).read(l)).ok,
    stage: async (user) => (await stageOf(user)).ok,
    flags: async () => {
      const kill = await liveKill().catch(() => "the kill switch couldn't be read");
      const w = await kvFastStore.get<FastWatchRow>(K.watch);
      const stale = !w.read || !w.v || Date.now() - w.v.at > FAST.watchStaleMs;
      return { kill, buysOff: stale || !!w.v?.fastOff || !!w.v?.buysOff, sellsOff: stale || !!w.v?.fastOff || !!w.v?.sellsOff, tickersOff: w.v?.tickersOff ?? [] };
    },
  };
}

// ───────────────────────────── the quote API's deps ─────────────────────────────

export function liveQuoteDeps(headers: HeadersLike, ip: string): QuoteDeps {
  return {
    now: () => Date.now(), store: kvFastStore, hmacKey,
    env: () => { const e = fastEnv(); return e && hmacKey() ? { fast: e.fast, b: e.b, usdc: e.usdc } : null; },
    salt: () => `0x${crypto.randomBytes(16).toString("hex")}`,
    access: async (user) => { const a = await routeBAccess(headers, user); return a.ok ? null : a.reason ?? "Stock trading isn't open to you on STARKPad."; },
    standard: async (side) => { const b = stockRouteBConfig(); return b ? newOrdersProblem(side, liveOrderGate(b)) : "off"; },
    ipKey: () => ipHash(ip),
    snHeadTime: async () => (await snHead())?.time ?? null,
    escrow: async (stock, user) => {
      const [cfg, info, fee] = await Promise.all([snCall(stock.escrow, ESCROW_ENTRY.config, [], "latest"), snCall(stock.escrow, ESCROW_ENTRY.tokenInfo, [stock.sToken], "latest"), snCall(stock.escrow, ESCROW_ENTRY.feeFor, [user], "latest")]);
      const c = decodeConfig(cfg), t = decodeTokenInfo(info);
      if (!c || !t || fee.length < 1 || t.rhRouter !== BigInt(stock.router)) return null;
      return { paused: c.paused, maxOrder6: c.maxOrderUsdc, feeBps: Number(BigInt(fee[0])), listed: t.listed, enabled: t.enabled, usdc: c.usdc };
    },
    balance: (token, user) => snBal(token, user, "latest"),
    kyber: (a, b, n) => kyberLive(a, b, n, null),
    reference: referenceLive,
    lane: async (l) => { const b = stockRouteBConfig(); return b ? (await lanesOf(b).read(l)).ok : false; },
    rhRoom: async (router) => { const b = stockRouteBConfig(); return b ? liveDeps().rhRoom(b.ism, router) : null; },
  };
}

// ───────────────────────────── the watchdog's io ─────────────────────────────

/** Live readers for stockFastWatch.ts. null = the lane is off. Its only senders are the guardian's pause and quote-key-off
 *  (STOCK_FAST_ROLE=guardian plus the guard account; the watchdog sends them only with the kill switch on). A refund
 *  sender is not wired: an order's refund is the user's own call (or anyone's after its deadline). */
export function liveWatchIo(): FastWatchIo | null {
  const env = fastEnv();
  if (!env) return null;
  const { fast, b } = env, stocks = Object.keys(fast.tickers).map((t) => fastStock(fast, b, t)).filter((s): s is FastStock => !!s);
  const erc20 = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const;
  const jobs = async (): Promise<FastJob[] | null> => {
    const ids = await kvFastStore.get<string[]>(K.active);
    if (!ids.read) return null;
    const out: FastJob[] = [];
    for (const id of ids.v ?? []) { const j = (await kvFastStore.get<FastJob>(K.job(id))).v; if (j) out.push(j); }
    return out;
  };
  return {
    now: () => Date.now(), store: kvFastStore, jobs,
    tickers: async () => Promise.all(stocks.map(async (s): Promise<TickerFacts> => {
      // in transit: a buy locks on Robinhood BEFORE it mints on Starknet and a sell burns on Starknet BEFORE it releases
      // on Robinhood, so at any single instant supply <= backing. Reading supply FIRST and backing right after keeps
      // that true for the pair: a lock between the reads only raises backing, and a release between them needs a burn
      // that happened before the supply read (a full Starknet-to-Robinhood relay cannot fit between the two reads,
      // which are refused as unread when more than 5 s apart). So no in-transit allowance is needed: inTransit = 0.
      const t0 = Date.now();
      const supply = await snCall(s.sToken, "total_supply", [], "pre_confirmed").then((r) => u(r), () => null);
      const backingRaw = supply === null ? null : await rhClient().readContract({ address: s.stock, abi: erc20, functionName: "balanceOf", args: [s.router] }).catch(() => null);
      const backing = Date.now() - t0 > 5_000 ? null : backingRaw;
      const [sol, tok, atDesk, atSolver, room] = await Promise.all([
        snCall(s.escrow, ESCROW_ENTRY.tokenSolvency, [s.sToken], "latest").then((r) => ({ bal: u(r), open: BigInt(r[2] ?? "0x0") }), () => null),
        snCall(s.escrow, ESCROW_ENTRY.inventoryOf, [s.sToken], "latest").then((r) => (r.length === 1 ? BigInt(r[0]) : null), () => null),
        rhClient().readContract({ address: s.stock, abi: erc20, functionName: "balanceOf", args: [fast.desk] }).catch(() => null),
        rhClient().readContract({ address: s.stock, abi: erc20, functionName: "balanceOf", args: [fast.solverRh] }).catch(() => null),
        liveDeps().rhRoom(b.ism, s.router).catch(() => null),
      ]);
      const ref = await referenceLive(s).catch(() => null);
      const rest = atDesk !== null && atSolver !== null && ref ? BigInt(Math.round((Number(atDesk + atSolver) / 1e18) * ref.usd * 1e6)) : null;
      return { ticker: s.ticker, supply, backing, inTransit: 0n, escrowTokens: sol?.bal ?? null, openTokens: sol?.open ?? null, inventory: fast.quoteKey ? tok : 0n, atRest6: rest, room, maxSaleTokens: ref ? BigInt(Math.round((Number(FAST.orderCap6) / 1e6 / ref.usd) * 1e18)) : null };
    })),
    escrowUsdc: async () => {
      let balance = 0n, open = 0n, fees = 0n, inventory = 0n;
      for (const e of new Set(stocks.map((s) => s.escrow))) {
        const r = await snCall(e, ESCROW_ENTRY.solvency, [], "latest"); balance += u(r); open += BigInt(r[2]); fees += BigInt(r[3]);
        if (fast.quoteKey) inventory += BigInt((await snCall(e, ESCROW_ENTRY.inventoryOf, [SN_USDC], "latest"))[0]);
      }
      return { balance, open, fees, inventory };
    },
    fills: async (): Promise<FillFact[] | null> => {
      const js = await jobs();
      if (!js) return null;
      const out: FillFact[] = [];
      for (const j of js) {
        if (!j.fillTx || j.userOutcome !== "filled") continue;
        const r = await snReceipt(j.fillTx);
        out.push({ id: j.id, side: j.side, delivered: BigInt(j.side === "buy" ? j.buy?.locked ?? "0" : j.sell?.gross ?? "0"), minOut: BigInt(j.minOut), tx: j.fillTx, onChain: !j.landed || r?.execution_status === "SUCCEEDED" });
      }
      return out;
    },
    lanes: async () => { const [a, c] = await Promise.all([lanesOf(b).read("rhsn"), lanesOf(b).read("snrh")]); return { rhsn: a.ok, snrh: c.ok }; },
    configDigest: async () => {
      const parts: string[] = [];
      for (const e of new Set(stocks.map((s) => s.escrow))) parts.push((await snCall(e, ESCROW_ENTRY.config, [], "latest")).join(","));
      return crypto.createHash("sha256").update(parts.join("|")).digest("hex");
    },
    allowances: () => liveAllowances(fast, stocks),
    swaps: fast.quoteKey ? () => liveSwapFacts(stocks) : undefined,
    canary: fast.quoteKey ? () => liveCanary(stocks) : undefined,
    pauseEscrow: guardOn() ? () => guardSend(stocks, "pause") : undefined,
    quoteKeyOff: guardOn() ? () => guardSend(stocks, "quote_key_off") : undefined,
    voidQuotes: guardOn() && hotOn() ? () => hotVoid(stocks) : undefined,
    ledger: async () => { const l = await kvFastStore.get<LedgerEntry[]>(K.ledger); return l.read ? l.v ?? [] : null; },
  };
}
export type { FastBeat };

// ───────────────────────────── instant mode: the quote signer, the guardian, the inventory solver ─────────────────────────────

/** The quote signer of this process: null unless STOCK_FAST_ROLE names "quoter" and STOCK_FAST_QUOTE_KEY is a valid
 *  Stark private key. The key is read here only, never logged, stored or returned; only its public key leaves. */
export function quoteSigner(): InstantSigner | null {
  if (!hasRole("quoter") || keyConflict()) return null;
  const k = (process.env.STOCK_FAST_QUOTE_KEY || "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(k)) return null;
  let pub: string;
  try { const v = BigInt(k); if (v <= 0n || v >= ec.starkCurve.CURVE.n) return null; pub = ec.starkCurve.getStarkKey(k); } catch { return null; }
  return { key: pub, sign: (h: string) => { const sg = ec.starkCurve.sign(h, k); return ["0x" + sg.r.toString(16), "0x" + sg.s.toString(16)]; } };
}

const guardOn = () => hasRole("guardian") && !!(process.env.STOCK_FAST_GUARD_ACCOUNT || "").trim() && !!(process.env.STOCK_FAST_GUARD_KEY || "").trim();
/** The guardian's two calls, to every pinned escrow, and nothing else: pause() or set_quote_key(0). The account must
 *  be the escrow's guardian or pauser as read from its config (pause), or its guardian (quote key off). */
async function guardSend(stocks: FastStock[], what: "pause" | "quote_key_off"): Promise<string> {
  if (!guardOn()) throw new Error("The guardian role isn't configured.");
  const kill = await liveKill().catch(() => "unread");
  if (!kill) throw new Error("A guardian action needs the kill switch on first.");
  const address = (process.env.STOCK_FAST_GUARD_ACCOUNT || "").trim(), signer = (process.env.STOCK_FAST_GUARD_KEY || "").trim();
  const refs: string[] = [];
  for (const e of new Set(stocks.map((s) => s.escrow))) {
    const c = decodeConfig(await snCall(e, ESCROW_ENTRY.config, [], "latest"));
    if (!c) throw new Error("The escrow's config couldn't be read.");
    const me = BigInt(address), ok = what === "pause" ? me === BigInt(c.guardian) || me === BigInt(c.pauser) || me === BigInt(c.owner) : me === BigInt(c.guardian);
    if (!ok) throw new Error("The guard account isn't the escrow's guardian or pauser.");
    if (what === "pause" && c.paused) { refs.push("already paused"); continue; }
    if (!(await waitLease("fast:send:guard", 20_000, 8_000))) throw new Error("Another process is sending as the guardian.");
    try {
      const call = what === "pause" ? pauseCall(e) : quoteKeyOffCall(e);
      const acct = new Account({ provider: new RpcProvider({ nodeUrl: starknetNodes()[0] }), address, signer });
      refs.push((await acct.execute([{ contractAddress: call.contract_address, entrypoint: call.entry_point, calldata: call.calldata }])).transaction_hash);
    } finally { await dropLease("fast:send:guard"); }
  }
  return refs.join(",");
}

const hotOn = () => !!(process.env.STOCK_FAST_SN_ACCOUNT || "").trim();
/** void_quotes() on every pinned escrow: only the hot solver (or the cold address) may call it, so it is sent as the hot
 *  solver account, from the watchdog process (guardian role), and only with the kill switch already on. */
async function hotVoid(stocks: FastStock[]): Promise<string> {
  const kill = await liveKill().catch(() => "unread");
  if (!kill) throw new Error("Voiding quotes from the watchdog needs the kill switch on first.");
  const env = fastEnv();
  if (!env) throw new Error("The fast lane is off.");
  const refs: string[] = [];
  for (const e of new Set(stocks.map((s) => s.escrow))) refs.push((await snWrite(env.fast.solverSn, [voidQuotesCall(e)])).tx);
  return refs.join(",");
}

/** W9: allowances that should not exist. Starknet: the solver's USDC and S- allowances to each escrow are exact and
 *  consumed in the same transaction, so any left is a finding. Robinhood: the solver's USDG allowance to the desk and
 *  the relay above one order plus one restock. Extra spenders to check: STOCK_FAST_WATCH_SPENDERS (comma list of
 *  Starknet addresses). An unreadable allowance throws (the watchdog reports it unread). */
async function liveAllowances(fast: FastConfig, stocks: FastStock[]): Promise<string[]> {
  const out: string[] = [];
  const extra = (process.env.STOCK_FAST_WATCH_SPENDERS || "").split(",").map((x) => x.trim()).filter((x) => /^0x[0-9a-fA-F]{1,64}$/.test(x));
  const spenders = [...new Set([...stocks.map((s) => s.escrow), ...extra])];
  for (const token of [SN_USDC, ...new Set(stocks.map((s) => s.sToken))]) for (const sp of spenders) {
    const a = u(await snCall(token, "allowance", [fast.solverSn, sp], "latest"));
    if (a > 0n) out.push(`Starknet ${token.slice(0, 10)} allowance ${a} from the solver to ${sp.slice(0, 10)}`);
  }
  const erc20 = [{ type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] }] as const;
  const cap = FAST.orderCap6 + INSTANT.inventory.restockMax6;
  for (const sp of [fast.desk, fast.relay]) {
    const a = await rhClient().readContract({ address: USDG, abi: erc20, functionName: "allowance", args: [fast.solverRh, sp] });
    if (a > cap) out.push(`Robinhood USDG allowance ${a} from the solver to ${sp.slice(0, 10)} (more than one order and one restock)`);
  }
  return out;
}

const SWAP_WATCH_CURSOR = "snf:watch:swapblock";
/** W10i: SwapBuy / SwapSell of the pinned escrows since the last cycle, each checked against this server's quotes. */
async function liveSwapFacts(stocks: FastStock[]): Promise<SwapFact[]> {
  const cur = await kvFastStore.get<number>(SWAP_WATCH_CURSOR);
  if (!cur.read) throw new Error("cursor unread");
  const head = await snHead();
  if (!head) throw new Error("head unread");
  const from = cur.v ?? Math.max(0, head.number - 50);
  const out: SwapFact[] = [];
  for (const e of new Set(stocks.map((s) => s.escrow))) {
    const evs = await eventsFrom(e, [[INSTANT_EVENT.SwapBuy, INSTANT_EVENT.SwapSell, INSTANT_EVENT.QuotesVoided]], from);
    for (const ev of evs) {
      // QuotesVoided (void_quotes AND every set_quote_key): raise the epoch fence, so no quote is signed below it
      if (BigInt(ev.keys?.[0] ?? 0) === BigInt(INSTANT_EVENT.QuotesVoided)) {
        const ep = ev.data?.[0];
        if (ep !== undefined) await noteEpoch(kvFastStore, e, BigInt(ep));
        continue;
      }
      const sw = decodeSwapEvent(ev, e);
      if (!sw) continue;
      const stock = stocks.find((s) => BigInt(s.sToken) === BigInt(sw.token));
      const rec = await kvFastStore.get<InstantRecord>(K.iquote(sw.quoteId));
      if (!rec.read) throw new Error("quote store unread");
      const usd6 = sw.side === "buy" ? sw.usdcIn - sw.fee : sw.usdcGross, tokens = sw.side === "buy" ? sw.tokensOut : sw.tokensIn;
      const ref = stock ? await referenceLive(stock).catch(() => null) : null;
      let offBps: number | null = null;
      if (ref && stock && tokens > 0n) {
        const px = Number(usd6) / 1e6 / (Number(tokens) / 10 ** stock.decimals);
        offBps = Math.round((sw.side === "buy" ? 1 - px / ref.usd : px / ref.usd - 1) * 10_000);
      }
      out.push({ quoteId: sw.quoteId, ticker: stock?.ticker ?? "?", side: sw.side, usd6, tokens, tx: ev.transaction_hash ?? "", issued: !!rec.v, offBps });
    }
  }
  await kvFastStore.set(SWAP_WATCH_CURSOR, head.number + 1);
  return out;
}

/** W11: a $50 buy quote and a sell quote of the matching size per ticker, made by the quote code itself, for the escrow
 *  as the "user" (the escrow can't call itself, so the quote is unusable), then checked with the browser's rules:
 *  hash, signature against the PINNED key, amounts and price. Not stored, no room reserved. */
async function liveCanary(stocks: FastStock[]): Promise<CanaryFact[]> {
  const env = fastEnv();
  if (!env?.fast.quoteKey) return [];
  const d = liveInstantDeps({ get: () => null }, "canary");
  const out: CanaryFact[] = [];
  // refusals a stranger can cause (pool price, feeds) or that are legitimate states are "skipped", never a failure
  // (rule 8.0): only a quote that doesn't verify, a key that doesn't match, or a quoter that can't sign fails
  const SKIP = new Set(["market_closed", "near_close", "inventory", "size", "hourly", "min", "token_off", "paused", "killed", "busy", "watchdog", "clock", "no_route", "reference_unavailable", "reference_stale", "sources_disagree", "price_out_of_band"]);
  for (const s of stocks) {
    const a = await instantQuote(d, { side: "buy", ticker: s.ticker, user: s.escrow, amount: String(50_000_000n) }, { canary: true }).catch((e) => ({ lane: "none" as const, reason: "error", text: String((e as Error)?.message ?? e).slice(0, 80), retryAfterS: null }));
    if (a.lane !== "instant") { out.push({ ticker: s.ticker, status: SKIP.has(a.reason) ? "skipped" : "fail", why: a.reason }); continue; }
    const q = instantOf(a.wire);
    const ok = verifyQuoteSig(quoteHash(s.escrow, q), a.wire.sig, env.fast.quoteKey) && q.amountOut > 0n && BigInt(q.token) === BigInt(s.sToken) && Number(q.expiry) * 1000 > Date.now();
    out.push({ ticker: s.ticker, status: ok ? "ok" : "fail", why: ok ? "signed and verified" : "the quote didn't verify against the pinned key" });
  }
  return out;
}

/** The instant quote API's deps. */
export function liveInstantDeps(headers: HeadersLike, ip: string): InstantDeps {
  const base = liveQuoteDeps(headers, ip);
  return {
    now: () => Date.now(), store: kvFastStore,
    env: () => { const e = fastEnv(); return e ? { fast: e.fast, b: e.b, usdc: e.usdc } : null; },
    access: base.access, ipKey: base.ipKey, snHeadTime: base.snHeadTime, escrow: base.escrow, reference: referenceLive,
    instant: async (stock) => {
      const [c, r] = await Promise.all([snCall(stock.escrow, ESCROW_ENTRY.instantConfig, [], "latest"), snCall(stock.escrow, ESCROW_ENTRY.swapRoom, [stock.sToken], "latest")]);
      const config = decodeInstantConfig(c), room = decodeSwapRoom(r);
      return config && room ? { config, room } : null;
    },
    kyber: (a, b, n) => kyberLive(a, b, n, null),
    band: async (stock) => decodeBand(await snCall(stock.escrow, ESCROW_ENTRY.priceBand, [stock.sToken], "latest")),
    signer: quoteSigner,
    quoteId: () => "0x" + crypto.randomBytes(31).toString("hex"),
    simulate: async (user, calls) => { const r = await simulateCalls(user, calls); return { ok: r.ok, reason: r.revertReason }; },
    receipt: async (tx) => {
      const r = await snReceipt(tx);
      if (!r || !r.execution_status) return null;
      return { status: r.execution_status === "SUCCEEDED" ? "success" : r.execution_status === "REVERTED" ? "reverted" : null, accepted: accepted(r.finality_status), events: r.events ?? [], reason: r.revert_reason };
    },
  };
}

/** The inventory solver's io: null unless instant mode is pinned and this process holds STOCK_FAST_ROLE=inventory. It
 *  sends as the solver's Starknet account, which must be the escrow's inventory_solver (the escrow refuses others). */
export function liveInventoryIo(env: SolverEnv & { b: RouteBConfig; fast: FastConfig }, io: SolverIo): InventoryIo | null {
  if (!env.fast.quoteKey || !hasRole("inventory")) return null;
  const { fast, b } = env, stocks = Object.keys(fast.tickers).map((t) => fastStock(fast, b, t)).filter((s): s is FastStock => !!s);
  return {
    now: io.now, store: io.store, log: io.log, alarm: io.alarm, snSend: io.snSend, snProcess: io.snProcess, snDelivered: io.snDelivered, snTx: io.snTx, snBalances: io.snBalances,
    rhBuyAndLock: io.rhBuyAndLock, rhBought: io.rhBought, rhTx: io.rhTx, rhBalances: io.rhBalances, rhHypFee: io.rhHypFee, rhToSnMetadata: io.rhToSnMetadata, kyber: io.kyber, reference: io.reference,
    stocks: () => stocks, solverSn: fast.solverSn, desk: fast.desk, usdc: SN_USDC,
    room: async (s) => decodeSwapRoom(await snCall(s.escrow, ESCROW_ENTRY.swapRoom, [s.sToken], "latest")),
    inventoryOf: async (e, a) => { const r = await snCall(e, ESCROW_ENTRY.inventoryOf, [a], "latest"); return r.length === 1 ? BigInt(r[0]) : null; },
    snTokenBalance: (t) => snBal(t, fast.solverSn, "pre_confirmed"),
    swapEvents: async () => {
      const cur = await io.store.get<number>(K.swapCursor);
      if (!cur.read) return null;
      const head = await snHead();
      if (!head) return null;
      const from = cur.v ?? Math.max(0, head.number - 50);
      const events: (SwapEvent & { escrow: string; tx: string })[] = [];
      for (const e of new Set(stocks.map((s) => s.escrow))) for (const ev of await eventsFrom(e, [[INSTANT_EVENT.SwapBuy, INSTANT_EVENT.SwapSell]], from)) {
        const sw = decodeSwapEvent(ev, e);
        if (sw) events.push({ ...sw, escrow: e, tx: ev.transaction_hash ?? "" });
      }
      // re-reading the last blocks next time is harmless: booking is once per quote id
      return { events, cursor: String(Math.max(from, head.number - 5)) };
    },
    swapCursorSave: (c) => io.store.set(K.swapCursor, Number(c)),
    newId: () => "0x" + crypto.randomBytes(31).toString("hex"),
  };
}

/** The float executor behind STOCK_FAST_EXECUTE_TRANSFERS (default off; runFloatPlan checks the flag). Wired: the
 *  same-chain sweep to the configured own sweep wallets (STOCK_FAST_SWEEP_SN, STOCK_FAST_SWEEP_RH), through the
 *  guard (own addresses only, EXEC_CAPS). NOT wired: the cross-chain rebalance and the gas refill (their rails need a
 *  funder key and Relay / CCTP sends this work does not hold); those stay planned and alarmed. */
const execSpent: { at: number; type: string; amount: bigint }[] = [];
export function liveFloatExecutor(): FloatExecutor | undefined {
  const env = fastEnv();
  if (!env) return undefined;
  const snSweep = (process.env.STOCK_FAST_SWEEP_SN || "").trim() || null, rhSweep = (process.env.STOCK_FAST_SWEEP_RH || "").trim() || null;
  const erc20 = [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }] as const;
  return guardedExecutor({
    sweep: async (a) => a.from === "starknet"
      ? (await snWrite(env.fast.solverSn, [{ contract_address: SN_USDC, entry_point: "transfer", calldata: [a.to, ...u256(a.amount6)] }])).tx
      : (await rhWrite(env.fast.solverRh, { address: USDG, abi: erc20, functionName: "transfer", args: [a.to as Address, a.amount6] })).tx,
  }, { snSolver: env.fast.solverSn, rhSolver: env.fast.solverRh, snSweep, rhSweep, arc: null }, execSpent, Date.now);
}

/** The band job's io: null unless instant mode is pinned and this process holds STOCK_FAST_ROLE=band with the dedicated
 *  band key account (STOCK_FAST_BAND_ACCOUNT / STOCK_FAST_BAND_KEY). That account must be the escrow's band_key as read
 *  from instant_config() before every send: the band key can set bands and nothing else (build notes 9.6). */
export function liveBandIo(env: SolverEnv & { b: RouteBConfig; fast: FastConfig }, io: SolverIo): BandIo | null {
  const address = (process.env.STOCK_FAST_BAND_ACCOUNT || "").trim();
  if (!env.fast.quoteKey || !hasRole("band") || !address || keyConflict()) return null;
  const stocks = Object.keys(env.fast.tickers).map((t) => fastStock(env.fast, env.b, t)).filter((s): s is FastStock => !!s);
  return {
    now: io.now, store: io.store, log: io.log, alarm: io.alarm, stocks: () => stocks, reference: referenceLive,
    band: async (s) => decodeBand(await snCall(s.escrow, ESCROW_ENTRY.priceBand, [s.sToken], "latest")),
    send: async (calls) => {
      const signer = (process.env.STOCK_FAST_BAND_KEY || "").trim();
      if (!signer) throw new Error("The band key isn't configured.");
      for (const e of new Set(calls.map((c) => c.contract_address))) {
        const c = decodeInstantConfig(await snCall(e, ESCROW_ENTRY.instantConfig, [], "latest"));
        if (!c || BigInt(c.bandKey) !== BigInt(address)) throw new Error("The band account isn't the escrow's band key.");
      }
      if (!(await waitLease("fast:send:band", 20_000, 8_000))) throw new Error("Another process is sending as the band key.");
      try {
        const acct = new Account({ provider: new RpcProvider({ nodeUrl: starknetNodes()[0] }), address, signer });
        return { tx: (await acct.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })))).transaction_hash };
      } finally { await dropLease("fast:send:band"); }
    },
  };
}
