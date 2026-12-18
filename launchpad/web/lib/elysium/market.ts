// The Elysium all-launchpad market (client side): types of the ElysPad indexer's answers (via /api/elysium/market),
// and calldata for UniElysiumRouter, our router that trades ANY Elysium venue (11 Uniswap-v4 PoolManagers, v3 incl.
// custom-callback forks, v2). Router facts, fork tests and per-venue table: pushapp/elysium/contracts/README.md.
// Live since 2026-11-03 (proven: buy 0x1162…bd83, sell 0xc53d…1497). Pure: no React, no wagmi.
import { decodeFunctionData, encodeFunctionData, toFunctionSelector, type Address, type Hex } from "viem";
import { withBase } from "@/lib/basePath";
import { inSenderOrder } from "@/lib/elysium/bundleClaims";

export const ELYSIUM_ID = 99901;
export const ELYSIUM_ROUTER = "0x05b8DA268ED4c3f26ab3eCcC784885c4829d0ab1" as const;
export const NATIVE = "0x0000000000000000000000000000000000000000" as const;
/** UniPad's fee, taken by the router on the HYPE side of every trade. */
export const ROUTER_FEE_BPS = 100;

export type Tf = "5m" | "1h" | "6h" | "24h";
export interface ElysiumPool { key: string; v: "v2" | "v3" | "v4"; venue: string; id?: Hex; addr?: Address; t0: Address; t1: Address; fee: number; tickSpacing?: number; hooks?: Address;
  /** live pool state from the indexer (moves with every Swap / Sync), for client-side quotes */
  sqrtP?: string; liq?: string; r0?: string; r1?: string }
export interface ElysiumToken {
  address: Address; name: string; symbol: string; decimals: number; supply: number;
  priceHype: number; priceUsd: number; mcapUsd: number; liqUsd: number; created: number; lastTrade: number; trades: number;
  launchpad: string; launchpadName: string; pool: ElysiumPool; img?: boolean;
  /** every HYPE pool with real liquidity (/api/token only), deepest first: the swap routes to the one paying more */
  pools?: ElysiumPool[];
  w: Record<Tf, { vol: number; buys: number; sells: number; change: number }>;
  spark: number[];
  /** liqUsd in HYPE: every HYPE pool's real reserves, both sides at the pool price, counted up to twice the HYPE side
   *  (elyspad-api liqOf, 2026-11-11); `reserves` = what those pools hold (null while the indexer's positions backfill) */
  liquidityHype?: number;
  reserves?: { hype: number; tokens: number } | null;
}
/** [unix s, 1 buy / 0 sell, HYPE, tokens, price in HYPE, tx hash, block, pool key, trader (tx sender; filled in by the
 *  indexer shortly after the trade, so it can be missing on the newest rows)] */
export type ElysiumTrade = [number, 0 | 1, number, number, number, Hex, number, string, (string | null)?, number?];
export { elysiumTxUrl, toTapeTrade, pickElysiumTrades, elysiumTapeKey, foldLive, mergeTape, filterTape, type ElysiumTapeTrade, type TapeFilter } from "./tape";
export interface ElysiumList { ready: boolean; total: number; counts: Record<string, number>; hypeUsd: number; volume24hUsd: number; tokens: ElysiumToken[] }
/** `recentPartial`: a server seed (the token page's HTML) carried only the newest trades; the panel reads the full tape
 *  once after hydration. elyspad-api itself never sets it. */
export interface ElysiumDetail extends ElysiumToken { hypeUsd: number; recent: ElysiumTrade[]; recentPartial?: boolean }
export interface ElysiumCandle { time: number; open: number; high: number; low: number; close: number; vol: number }

export const LAUNCHPADS: Record<string, { name: string; logo: string }> = {
  boxa: { name: "Boxa", logo: "boxa.svg" },
  kleos: { name: "Kleos", logo: "kleos.png" },
  elyspump: { name: "Elys Pump", logo: "elyspump.png" },
  ronspad: { name: "RonsPad", logo: "ronspad.svg" },
  stockium: { name: "Stockium", logo: "stockium.svg" },
  montra: { name: "Montra", logo: "other.svg" },
  uniswap: { name: "Uniswap", logo: "uniswap.svg" },
  other: { name: "Other", logo: "other.svg" },
};
/** $ELYSPAD, ElysPad's platform token (owner 2026-11-05), featured on the Elysium home. Shown as our own token: no
 *  launchpad label or link anywhere (owner: "alllll boxa from elyspad token must be removed"). */
export const ELYSPAD_TOKEN = "0x75fd3a84395a642597447126846ae00d58f10d57";
export const ELYSPAD_LINKS: { x: string | null; telegram: string | null } = {
  x: process.env.NEXT_PUBLIC_ELYSPAD_X || "https://x.com/unipad_arc", // owner 2026-11-05: @unipad_arc
  telegram: process.env.NEXT_PUBLIC_ELYSPAD_TELEGRAM || null,
};
export const isElyspadToken = (a: string) => a.toLowerCase() === ELYSPAD_TOKEN;
/** $UNIPAD on Elysium = 0x1a47…811e (owner 2026-11-06, after v392: "add this … to the main page as main token for unipad
 *  .. it needs to be this"): UniPad's MAIN token there, the ONLY featured card on unipad.club, the second on
 *  elysium.unipad.club. The owner's other two Elysium UNIPADs (0x7792…1020 launched on UniPad, 0x7b2f…3cdc on Boxa) keep the
 *  UniPad mark (OWN_UNIPADS) but are not featured. Not the Arc $UNIPAD (0xc2ff…6c5c, hidden from feeds). */
export const UNIPAD_ELYSIUM_TOKEN = "0x1a47c4b439d1c7a17df56b4aebf2ffece809811e";
/** $UNIPAD launched on Volta (owner 2026-11-08: "add this as well to unipad.club"), featured next to the main one on unipad.club. */
export const UNIPAD_VOLTA_TOKEN = "0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26";
export const OWN_UNIPADS: readonly string[] = [UNIPAD_ELYSIUM_TOKEN, UNIPAD_VOLTA_TOKEN, "0x779214368dc921ee5203a7285c14692b0c0a1020", "0x7b2fb16b2abb6b56e67e13ef39a3cd9884623cdc"];
export const UNIPAD_LINKS: { x: string | null; telegram: string | null } = { x: "https://x.com/unipad_arc", telegram: "https://t.me/unipad_official" };
export type OwnBrand = "elyspad" | "unipad";
/** Our own platform tokens on Elysium: which brand's, with its logo and links (null for every other token). */
export function ownToken(a: string): { brand: OwnBrand; logo: string; links: { x: string | null; telegram: string | null } } | null {
  const k = a.toLowerCase();
  if (k === ELYSPAD_TOKEN) return { brand: "elyspad", logo: "/elyspad-512.png", links: ELYSPAD_LINKS };
  if (OWN_UNIPADS.includes(k)) return { brand: "unipad", logo: "/unipad-512.png", links: UNIPAD_LINKS };
  return null;
}
export const launchpadLogo = (lp: string) => withBase(`/elysium/launchpads/${(LAUNCHPADS[lp] ?? LAUNCHPADS.other).logo}`);
// Native HYPE (the zero address) is a static file: no indexer round trip on every swap page (it took 1.3 s cold).
export const tokenLogo = (a: string) => withBase(/^0x0{40}$/.test(a) ? "/elysium/hype.svg" : ownToken(a)?.logo ?? `/api/elysium/market/img/${a}`);

// One read per path in flight (2026-11-11, page weight: the chain page asked market/tokens?q=<addr> 4+ times for the same
// two tokens in its first 12 s); a caller that asks while it is pending shares the answer.
const inflight = new Map<string, Promise<unknown>>();
export function market<T>(path: string): Promise<T> {
  const had = inflight.get(path);
  if (had) return had as Promise<T>;
  const p = (async () => {
    const r = await fetch(withBase(`/api/elysium/market/${path}`), { cache: "no-store" });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error || `Elysium market ${r.status}`);
    return j as T;
  })().finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] } as const;
export const ROUTER_ABI = [
  { type: "function", name: "swapV4", stateMutability: "payable", inputs: [{ name: "poolManager", type: "address" }, { name: "key", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "recipient", type: "address" }, { name: "deadline", type: "uint256" }, { name: "hookData", type: "bytes" }], outputs: [{ name: "amountOut", type: "uint256" }] },
  { type: "function", name: "swapV3", stateMutability: "payable", inputs: [{ name: "pool", type: "address" }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "recipient", type: "address" }, { name: "deadline", type: "uint256" }, { name: "wrappedNative", type: "address" }], outputs: [{ name: "amountOut", type: "uint256" }] },
  { type: "function", name: "swapV2", stateMutability: "payable", inputs: [{ name: "pair", type: "address" }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" }, { name: "recipient", type: "address" }, { name: "deadline", type: "uint256" }, { name: "wrappedNative", type: "address" }, { name: "feeBpsOfPair", type: "uint256" }], outputs: [{ name: "amountOut", type: "uint256" }] },
] as const;

/** UniElysiumRouterV2: the same calls with the app fee as a trailing per-call argument (cap 1000 bps), so the Elysium
 *  swap charges UniPad's LIVE app fee (/api/fee-model, owner-set; Arc's) instead of V1's immutable 1%. */
export const ROUTER_V2_ABI = ROUTER_ABI.map((f) => ({ ...f, inputs: [...f.inputs, { name: "appFeeBps", type: "uint256" }] })) as unknown as readonly [
  { type: "function"; name: "swapV4"; stateMutability: "payable"; inputs: readonly unknown[]; outputs: readonly [{ name: "amountOut"; type: "uint256" }] },
  { type: "function"; name: "swapV3"; stateMutability: "payable"; inputs: readonly unknown[]; outputs: readonly [{ name: "amountOut"; type: "uint256" }] },
  { type: "function"; name: "swapV2"; stateMutability: "payable"; inputs: readonly unknown[]; outputs: readonly [{ name: "amountOut"; type: "uint256" }] },
];

/** Which router the app trades through and at what app fee: V2 + the live app fee once ElysPad publishes V2
 *  (/api/elysium/market/config → routerV2), else V1 at its fixed 1%. Cached 60 s; sync readers see the last load. */
export type RouterPlan = { address: Address; v2: boolean; appFeeBps: number };
let plan: RouterPlan = { address: ELYSIUM_ROUTER, v2: false, appFeeBps: ROUTER_FEE_BPS };
let planAt = 0;
let planP: Promise<RouterPlan> | null = null;
export const routerPlan = (): RouterPlan => plan;
export const routerAddress = (): Address => plan.address;
export const appFeeBps = (): number => plan.appFeeBps;
export function loadRouterPlan(): Promise<RouterPlan> {
  if (planP && Date.now() - planAt < 60_000) return planP;
  planAt = Date.now();
  planP = (async () => {
    try {
      const [cfg, fee] = await Promise.all([
        market<{ routerV2?: string | null }>("config"),
        fetch(withBase("/api/fee-model?app=1"), { cache: "no-store" }).then((r) => r.json()).catch(() => null) as Promise<{ appFeeBps?: number } | null>,
      ]);
      const v2 = typeof cfg.routerV2 === "string" && /^0x[0-9a-fA-F]{40}$/.test(cfg.routerV2) ? (cfg.routerV2 as Address) : null;
      const live = Number(fee?.appFeeBps);
      plan = v2 ? { address: v2, v2: true, appFeeBps: Number.isInteger(live) && live >= 0 && live <= 1000 ? live : 30 } : { address: ELYSIUM_ROUTER, v2: false, appFeeBps: ROUTER_FEE_BPS };
    } catch { /* keep the last plan */ }
    return plan;
  })();
  return planP;
}

/** Before a bundle sends anything: can ElysPad's relayer post right now? It pays HyperEVM gas to put each tx in Elysium's
 *  inbox (~12 s). When it can't (dry, 2026-11-06: "Sold from 0/34 wallets"), sends go DIRECTLY to Elysium's public node
 *  through this site's /api/elysium/rpc?direct=1 (measured 2026-11-06: accepted in 160 ms, included in ~48 s) instead of
 *  refusing. Checked once per 10 s; never throws. */
let relayAt = 0;
let relayP: Promise<void> | null = null;
let direct = false;
export const relayIsDirect = () => direct;
/** Forget the relay check (the next send reads the relay's config again): the tests start a case from the relay path
 *  without waiting out the 10 s it is kept. */
export function resetRelayCheck(): void { relayAt = 0; relayP = null; direct = false; }
export function assertRelayReady(): Promise<void> {
  if (relayP && Date.now() - relayAt < 10_000) return relayP;
  relayAt = Date.now();
  relayP = (async () => {
    let cfg: { relay?: string } | null = null;
    try { cfg = await market("config"); } catch { return; }
    direct = !!cfg?.relay && cfg.relay !== "relayer";
  })();
  return relayP;
}

async function postRaw(url: string, raw: Hex): Promise<Hex> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] }) });
  const j = (await r.json().catch(() => null)) as { result?: Hex; error?: { code?: number; message?: string; data?: unknown } } | null;
  if (j?.result) return j.result;
  const e = new Error(j?.error?.message ?? `HTTP ${r.status}`) as Error & { code?: number; details?: string; data?: unknown };
  e.code = j?.error?.code; e.details = j?.error?.message; e.data = j?.error?.data;
  throw e;
}
/** Straight to Elysium's public node (this site's server posts it; the browser can't reach that node). */
export const directSend = (raw: Hex): Promise<Hex> => postRaw(withBase("/api/elysium/rpc?direct=1"), raw);
// The relayer can't pay, or the relay can't be reached at all (a fetch that never connected, Fly's 502/503/504 while
// it restarts): the direct path delivers the same bytes (scripts/elysium-bundle-send.test.mjs "relay unreachable").
const relayDown = (e: unknown) => e instanceof TypeError || /relay unavailable|out of HyperEVM gas|relayer is out|^HTTP 50[234]$/i.test(String((e as Error)?.message ?? e));
/** One signed Elysium tx: through the relay (`relayRpc`) while it can pay, else - or when it refuses for that - direct. */
export async function elysiumSendRaw(relayRpc: string, raw: Hex): Promise<Hex> {
  await assertRelayReady();
  if (direct) return directSend(raw);
  try { return await postRaw(relayRpc, raw); }
  catch (e) { if (relayDown(e)) { direct = true; relayAt = Date.now(); return directSend(raw); } throw e; }
}

/** One signed tx's outcome in a burst: its hash once accepted, or the refusal (same shape postRaw throws). */
export type BurstAnswer = { hash: Hex } | { error: unknown };
/** A burst goes to the relay as ONE request of up to this many signed txs (lib/relay.mjs handle: a sends-only batch is
 *  held and planned into posts together, so every wallet lands in the same Elysium block or back-to-back ones). In
 *  chunks of 20 the relay posted whatever had arrived each 120 ms: "the buys they don't land at once .. like maybe 5 or
 *  10" (owner 2026-11-08). */
const RELAY_BATCH = 500;
const rpcErrorOf = (x: { code?: number; message?: string; data?: unknown } | undefined, status: number) =>
  Object.assign(new Error(x?.message ?? `HTTP ${status}`), { code: x?.code, details: x?.message, data: x?.data });
/** MANY signed Elysium txs at ONCE (the bundle's burst, owner 2026-11-08: "the bundler needs to be instant"): JSON-RPC
 *  batches of 20 to the relay, every batch in flight together, answers in `raws` order. The relay keeps each sender's
 *  nonces in order whatever order they arrive in, and packs everything arriving within 120 ms into one inbox post. While
 *  the relayer can't pay (or can't be reached), every tx goes the direct path, all concurrently. Never throws: each entry
 *  is a hash or that tx's own refusal, so a caller retries exactly the ones that failed. */
export async function elysiumSendBatch(relayRpc: string, raws: readonly Hex[]): Promise<BurstAnswer[]> {
  await assertRelayReady();
  // the public node takes txs one at a time: each wallet's in nonce order (concurrently, a later one arrived first and was
  // dropped), every wallet at once
  const viaDirect = (rs: readonly Hex[]) => inSenderOrder(rs, directSend);
  if (direct) return viaDirect(raws);
  const chunks: Hex[][] = [];
  for (let i = 0; i < raws.length; i += RELAY_BATCH) chunks.push(raws.slice(i, i + RELAY_BATCH));
  const out = await Promise.all(chunks.map(async (chunk): Promise<BurstAnswer[]> => {
    try {
      const r = await fetch(relayRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(chunk.map((raw, id) => ({ jsonrpc: "2.0", id, method: "eth_sendRawTransaction", params: [raw] }))) });
      const j = (await r.json().catch(() => null)) as { id?: number; result?: Hex; error?: { code?: number; message?: string; data?: unknown } }[] | { error?: { code?: number; message?: string; data?: unknown } } | null;
      if (!Array.isArray(j)) throw rpcErrorOf(j?.error, r.status);
      const byId = new Map(j.map((x) => [Number(x.id), x]));
      const answers: BurstAnswer[] = chunk.map((_, id) => { const x = byId.get(id); return x?.result ? { hash: x.result } : { error: rpcErrorOf(x?.error ?? { message: "no answer for this transaction" }, r.status) }; });
      // a tx the relay refused because it can't deliver right now (relayer out of gas): that one goes direct
      const down = answers.flatMap((a, i) => ("error" in a && relayDown(a.error) ? [i] : []));
      if (down.length) {
        direct = true; relayAt = Date.now();
        const again = await viaDirect(down.map((i) => chunk[i]));
        down.forEach((i, k) => { answers[i] = again[k]; });
      }
      return answers;
    } catch (e) {
      // the relay is down or can't pay: this chunk goes direct (the same bytes; a later chunk will follow it there)
      if (relayDown(e)) { direct = true; relayAt = Date.now(); return viaDirect(chunk); }
      return chunk.map(() => ({ error: e }));
    }
  }));
  return out.flat();
}

// v2 pairs don't expose their fee; passing at/above the real one only trims output, below it reverts ("k").
// Measured by the router's fork tests: 0x97f4 charges 100 in / 101 out, 0x92cb 100, 0xfcb6 30. Unknown pairs get 101.
const V2_FEE: Record<string, bigint> = { "0xfcb6b74ef2f5f574b164040f6b509ab282061f4e": 30n };

/** Router calldata for buying (native HYPE in) or selling (token in, native HYPE out) on the token's primary pool.
 *  Throws for a v4 pool quoted in WHYPE rather than native HYPE (the router needs WHYPE in hand there), unless `erc20`:
 *  then the pool's other side is an ERC-20 the CALLER holds and approved (WHYPE, or a hop's token such as KLEOS), paid
 *  in and out as that token, never wrapped or unwrapped by the router (the bundle wraps / unwraps around it). */
// `deadlineS`: how long the signed swap stays valid (600 s for the bundle's legs, which can fall back to Elysium's slow
// delayed inbox; a wallet's own swap passes lib/autoSlippage.ts SWAP_DEADLINE_S = 60 s, owner 2026-11-09 anti-MEV pass)
export function swapCall(t: Pick<ElysiumToken, "address" | "pool">, buy: boolean, amountIn: bigint, minOut: bigint, recipient: Address, nowSec = Math.floor(Date.now() / 1000), feeBpsOverride?: number, erc20 = false, deadlineS = 600): Hex {
  if (plan.v2) {
    // V2 appends one uint256 (the app fee) to every swap function - new signatures, so re-encode V1's args with it.
    const fee = BigInt(feeBpsOverride ?? plan.appFeeBps);
    const v1 = swapCallV1(t, buy, amountIn, minOut, recipient, nowSec, erc20, deadlineS);
    const fn = ROUTER_ABI.find((f) => v1.startsWith(selectorOf(f.name)))!;
    const args = decodeFunctionData({ abi: ROUTER_ABI, data: v1 }).args as readonly unknown[];
    // V2's ABI is V1's plus one input, built at runtime: encode untyped (args are V1's, already validated by viem).
    const encodeLoose = encodeFunctionData as unknown as (x: { abi: unknown; functionName: string; args: readonly unknown[] }) => Hex;
    return encodeLoose({ abi: ROUTER_V2_ABI, functionName: fn.name, args: [...args, fee] });
  }
  return swapCallV1(t, buy, amountIn, minOut, recipient, nowSec, erc20, deadlineS);
}
const selectorOf = (name: string) => toFunctionSelector(ROUTER_ABI.find((f) => f.name === name)! as never);
function swapCallV1(t: Pick<ElysiumToken, "address" | "pool">, buy: boolean, amountIn: bigint, minOut: bigint, recipient: Address, nowSec: number, erc20 = false, deadlineS = 600): Hex {
  const p = t.pool;
  const token = t.address.toLowerCase();
  const hypeIs0 = p.t1.toLowerCase() === token; // the pool's other side is HYPE (native or wrapped)
  const zeroForOne = buy ? hypeIs0 : !hypeIs0;
  const quote = (hypeIs0 ? p.t0 : p.t1) as Address;
  const deadline = BigInt(nowSec + deadlineS);
  if (p.v === "v4") {
    if (quote.toLowerCase() !== NATIVE && !erc20) throw new Error("This pool trades against WHYPE, not native HYPE. Not supported yet.");
    const key = { currency0: p.t0, currency1: p.t1, fee: p.fee, tickSpacing: p.tickSpacing ?? 0, hooks: (p.hooks ?? NATIVE) as Address };
    return encodeFunctionData({ abi: ROUTER_ABI, functionName: "swapV4", args: [p.venue as Address, key, zeroForOne, amountIn, minOut, recipient, deadline, "0x"] });
  }
  // (wrappedNative 0: a pure token swap, the router neither wraps the input nor unwraps the output)
  const wn = erc20 ? NATIVE : quote;
  if (p.v === "v3") return encodeFunctionData({ abi: ROUTER_ABI, functionName: "swapV3", args: [p.addr!, zeroForOne, amountIn, minOut, recipient, deadline, wn] });
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: "swapV2", args: [p.addr!, zeroForOne, amountIn, minOut, recipient, deadline, wn, V2_FEE[(p.addr ?? "").toLowerCase()] ?? 101n] });
}

const Q96 = 2 ** 96;
/** Fees taken INSIDE the swap by a launchpad hook (the pool itself reports fee 0), in bps, measured on mainnet forks
 *  (2026-11-03/05 audit): ELYSPAD's Boxa hook 5%, BLOB's and SENDU's hooks 1%. A hook not listed is assumed 1% and the
 *  swap page then learns the real rate from its exact simulation. */
export const HOOK_FEE_BPS: Record<string, number> = {
  "0x00c002cdae688f39a90cf2ad74c59421c9502acc": 500,
  "0xe11cafa5901b0aab51eb78251488400f9e4320cc": 100,
};
/** The pool's own fee in bps: its LP fee, or (a hooked v4 pool reporting 0) its hook's in-swap fee. */
export function poolFeeOf(p: Pick<ElysiumPool, "v" | "fee" | "hooks">): number {
  if (p.fee > 0 && p.fee < 0x800000) return Math.round(p.fee / 100);
  const hooked = p.v === "v4" && !!p.hooks && BigInt(p.hooks) !== 0n;
  return hooked ? HOOK_FEE_BPS[p.hooks!.toLowerCase()] ?? 100 : 0;
}
/** Launchpads whose own contracts can still restrict their tokens after launch (audit 2026-11-05: the Kleos launchpad
 *  can switch on a max-wallet limit at any time, which blocks buys and transfers above it). */
export const LAUNCHPAD_RISK: Record<string, string> = {
  kleos: "Kleos's launchpad can switch on a max-wallet limit for its tokens at any time, which blocks buys and transfers above it.",
};
/** Instant quote from the pool's live state, no RPC: the router's 1% on the HYPE side, the pool's LP fee (unknown for a
 *  dynamic-fee v4 pool → 0, the simulation confirms), then constant-product math (v2 reserves; v3/v4 within the
 *  current liquidity: sqrtP' = L·s/(L + dx·s) one way, s + dy/L the other). Accurate for sizes that stay in range;
 *  the page shows it marked "≈" until the eth_call simulation returns the exact amount. null = no usable state. */
export function localQuote(t: Pick<ElysiumToken, "address" | "decimals" | "pool">, buy: boolean, amountIn: bigint): bigint | null {
  const p = t.pool;
  const tokenIs1 = p.t1.toLowerCase() === t.address.toLowerCase(); // so HYPE is token0
  const zeroForOne = buy ? tokenIs1 : !tokenIs1;
  // A v4 pool reporting fee 0 behind a hook is charged by the hook: 1% on BLOB / SENDU (measured 2026-11-03: local
  // was exactly 1.01% over the eth_call there, exact on the v3 pools). The page also learns each token's ratio.
  const lpFee = poolFeeOf(p) / 10_000;
  let dIn = Number(amountIn);
  if (buy) dIn *= 1 - plan.appFeeBps / 10_000;
  dIn *= 1 - lpFee;
  let out: number;
  if (p.v === "v2") {
    const r0 = Number(p.r0 ?? 0), r1 = Number(p.r1 ?? 0);
    if (!(r0 > 0 && r1 > 0)) return null;
    const [rin, rout] = zeroForOne ? [r0, r1] : [r1, r0];
    out = (rout * dIn) / (rin + dIn);
  } else {
    const L = Number(p.liq ?? 0), sp = Number(p.sqrtP ?? 0) / Q96;
    if (!(L > 0 && sp > 0)) return null;
    if (zeroForOne) { const s2 = (L * sp) / (L + dIn * sp); out = L * (sp - s2); }
    else { const s2 = sp + dIn / L; out = L * (1 / sp - 1 / s2); }
  }
  if (!buy) out *= 1 - plan.appFeeBps / 10_000;
  return Number.isFinite(out) && out > 0 ? BigInt(Math.floor(out)) : null;
}

/** The token once per HYPE pool it trades in (its primary pool when the API sent no list). */
export const routesOf = <T extends Pick<ElysiumToken, "pool" | "pools">>(t: T): T[] => (t.pools?.length ? t.pools.map((pool) => ({ ...t, pool })) : [t]);

/** Expected output after the router fee at the spot price, and the slippage floor under it. */
export function quote(t: Pick<ElysiumToken, "priceHype">, buy: boolean, amountIn: number, slippagePct: number): { out: number; min: number } {
  const afterFee = amountIn * (1 - plan.appFeeBps / 10_000);
  const out = t.priceHype > 0 ? (buy ? afterFee / t.priceHype : afterFee * t.priceHype) : 0;
  return { out, min: out * (1 - slippagePct / 100) };
}
