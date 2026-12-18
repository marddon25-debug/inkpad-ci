import "server-only";
// UniStockDesk server side: the live confirmed price cache (Arc's two-source rule, lib/server/oracleOnDemand.ts
// confirmedPrices, read-only: nothing is pushed from here), the desk's on-chain state, and the price signer.
// The signer key lives only in the server env (STARKNET_DESK_SIGNER_KEY, set by the owner): with no key the desk
// shows prices but quotes say "not open yet".
import { privateKeyToAccount, sign } from "viem/accounts";
import { mirrorDeploymentFor } from "@/lib/mirrors";
import { confirmedPrices } from "@/lib/server/oracleOnDemand";
import { buildQuote, deskCapacity, toPriceE18, type DeskOnchain, type Quote, type SideState } from "@/lib/starknet/stockDesk";
import { STOCK_DESK } from "@/lib/starknet/stockDeskConfig";
import { snCall } from "./rpc";

const ARC = 5042;
const REFRESH_MS = 10_000;

// ── prices: a warm cache so a quote never waits on the market read ──
let cache: { at: number; prices: Map<string, number | null> } | null = null;
let inflight: Promise<void> | null = null;

async function refresh(): Promise<void> {
  const dep = mirrorDeploymentFor(ARC);
  if (!dep || !STOCK_DESK) return;
  const want = new Set(STOCK_DESK.stocks.map((s) => s.arcToken.toLowerCase()));
  const stocks = dep.stocks.filter((s) => want.has(s.token.toLowerCase()));
  const live = await confirmedPrices(stocks);
  cache = { at: Math.floor(Date.now() / 1000), prices: new Map(live.map((l) => [l.token.toLowerCase(), l.price])) };
}

/** USD per whole Arc Uni stock (= per whole Starknet copy: 1:1), with the read time. */
export async function deskPrice(arcToken: string): Promise<{ usd: number | null; at: number }> {
  const stale = !cache || Date.now() / 1000 - cache.at > REFRESH_MS / 1000;
  if (stale && !inflight) inflight = refresh().catch(() => {}).finally(() => { inflight = null; });
  if (!cache && inflight) await inflight; // only the very first quote waits
  return { usd: cache?.prices.get(arcToken.toLowerCase()) ?? null, at: cache?.at ?? 0 };
}

// ── on-chain state ──
const big = (lo: string, hi: string) => BigInt(lo) + (BigInt(hi) << 128n);

/** null = not deployed, or a read failed (a token not deployed yet, an RPC hiccup): shown as "not available yet". */
export async function deskOnchain(token: string): Promise<DeskOnchain | null> {
  if (!STOCK_DESK) return null;
  return deskOnchainRaw(token).catch(() => null);
}

async function deskOnchainRaw(token: string): Promise<DeskOnchain | null> {
  if (!STOCK_DESK) return null;
  const d = STOCK_DESK.desk;
  const [st, room, paused, held, usdc] = await Promise.all([
    snCall(d, "stock", [token]),
    snCall(d, "room", [token]),
    snCall(d, "paused"),
    snCall(token, "balance_of", [d]),
    snCall(STOCK_DESK.usdc, "balance_of", [d]),
  ]);
  return {
    listed: BigInt(st[0]) === 1n, halted: BigInt(st[1]) === 1n, decimals: Number(st[2]), spreadBps: Number(st[3]), bandBps: Number(st[4]),
    maxDriftBpsDay: Number(st[5]), anchor: big(st[6], st[7]), anchorAt: Number(st[8]),
    roomBuy: BigInt(room[0]), roomSell: BigInt(room[1]), paused: BigInt(paused[0]) === 1n,
    stockHeld: big(held[0], held[1]), usdcHeld: big(usdc[0], usdc[1]),
  };
}

// ── the signer ──
function signerKey(): `0x${string}` | null {
  const k = process.env.STARKNET_DESK_SIGNER_KEY?.trim();
  return k && /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as `0x${string}`) : null;
}

export async function deskQuote(a: { token: string; side: "buy" | "sell"; amount: bigint; slippageBps?: number }): Promise<Quote> {
  if (!STOCK_DESK) return { ok: false, why: "The reserve isn't deployed yet" };
  const stock = STOCK_DESK.stocks.find((s) => s.token.toLowerCase() === a.token.toLowerCase());
  if (!stock) return { ok: false, why: "Not a reserve stock" };
  const key = signerKey();
  if (!key) return { ok: false, why: "The reserve isn't open yet" };
  // the configured signer must be the key's address, or every fill would revert
  if (privateKeyToAccount(key).address.toLowerCase() !== STOCK_DESK.signer.toLowerCase()) return { ok: false, why: "The reserve isn't open yet" };
  const [px, onchain] = await Promise.all([deskPrice(stock.arcToken), deskOnchain(stock.token)]);
  if (!onchain) return { ok: false, why: `${stock.ticker} is not available yet` };
  return buildQuote({
    desk: STOCK_DESK.desk, chainId: BigInt(STOCK_DESK.chainId), token: stock.token, side: a.side, amount: a.amount, slippageBps: a.slippageBps,
    ticker: stock.ticker, now: Math.floor(Date.now() / 1000), priceUsd: px.usd, priceAt: px.at, onchain,
    sign: async (hash) => {
      const s = await sign({ hash, privateKey: key });
      return { r: BigInt(s.r), s: BigInt(s.s), v: Number(s.v ?? 27n) };
    },
  });
}

// ── the desk at a glance: inventory, value, what each side can fill now (the Stocks tab picker + the owner panel) ──
export interface DeskStockStatus {
  token: string; ticker: string; name: string; decimals: number;
  listed: boolean; halted: boolean; spreadBps: number | null;
  /** raw stock the desk holds (null = unknown) */
  held: string | null;
  priceUsd: number | null;
  /** USD value of what it holds (null = unknown: no confirmed price) */
  valueUsd: number | null;
  /** USDC (6 dp) a buy can spend now; raw stock a sale can bring now; their USD side */
  maxBuyUsdc: string; maxSellRaw: string; maxSellUsdc: string;
  buy: SideState; sell: SideState;
}
export interface DeskStatus { desk: string; usdc: string; owner: string | null; paused: boolean | null; usdcHeld: string | null; stocks: DeskStockStatus[]; at: number }

let statusCache: { at: number; v: DeskStatus } | null = null;
let statusInflight: Promise<DeskStatus> | null = null;
const STATUS_MS = 5_000;

export async function deskStatus(): Promise<DeskStatus | null> {
  if (!STOCK_DESK) return null;
  if (statusCache && Date.now() - statusCache.at < STATUS_MS) return statusCache.v;
  if (!statusInflight) statusInflight = readStatus().then((v) => { statusCache = { at: Date.now(), v }; return v; }).finally(() => { statusInflight = null; });
  return statusInflight;
}

async function readStatus(): Promise<DeskStatus> {
  const D = STOCK_DESK!;
  const [owner, rows] = await Promise.all([
    snCall(D.desk, "owner").then((r) => "0x" + BigInt(r[0]).toString(16)).catch(() => null),
    Promise.all(D.stocks.map(async (s) => ({ s, o: await deskOnchain(s.token), px: await deskPrice(s.arcToken).catch(() => ({ usd: null, at: 0 })) }))),
  ]);
  const first = rows.find((r) => r.o)?.o ?? null;
  const usdcHeld = first ? first.usdcHeld : await snCall(D.usdc, "balance_of", [D.desk]).then((r) => big(r[0], r[1])).catch(() => null);
  return {
    desk: D.desk, usdc: D.usdc, owner, paused: first ? first.paused : null, usdcHeld: usdcHeld === null ? null : usdcHeld.toString(), at: Math.floor(Date.now() / 1000),
    stocks: rows.map(({ s, o, px }) => {
      const usd = px.usd && px.usd > 0 ? px.usd : null;
      const cap = o ? deskCapacity(o, usd ? toPriceE18(usd) : 0n) : null;
      return {
        token: s.token, ticker: s.ticker, name: s.name, decimals: s.decimals,
        listed: !!o?.listed, halted: !!o?.halted, spreadBps: o ? o.spreadBps : null,
        held: o ? o.stockHeld.toString() : null,
        priceUsd: usd,
        valueUsd: o && usd ? (Number(o.stockHeld) / 10 ** s.decimals) * usd : null,
        maxBuyUsdc: (cap?.maxBuyUsdc ?? 0n).toString(), maxSellRaw: (cap?.maxSellRaw ?? 0n).toString(), maxSellUsdc: (cap?.maxSellUsdc ?? 0n).toString(),
        // no price yet: the sides read "not available yet", never an error
        buy: !cap ? "not-listed" : !usd && cap.buy === "open" ? "no-price" : cap.buy,
        sell: !cap ? "not-listed" : !usd && cap.sell === "open" ? "no-price" : cap.sell,
      };
    }),
  };
}

/** A wallet's USDC + each desk stock (raw strings; null = the read failed, shown as "-"). */
export async function deskWalletBalances(owner: string): Promise<Record<string, string | null>> {
  if (!STOCK_DESK || !/^0x[0-9a-fA-F]{1,64}$/.test(owner)) return {};
  const tokens = [STOCK_DESK.usdc, ...STOCK_DESK.stocks.map((s) => s.token)];
  const vals = await Promise.all(tokens.map((t) => snCall(t, "balance_of", [owner]).then((r) => big(r[0], r[1]).toString()).catch(() => null)));
  return Object.fromEntries(tokens.map((t, i) => [t.toLowerCase(), vals[i]]));
}
