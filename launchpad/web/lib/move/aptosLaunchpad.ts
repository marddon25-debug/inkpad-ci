/** THE PAD LAUNCHPAD ON APTOS: read model, exact amounts and the calls the page signs.
 *
 * Contract: contracts/aptos/pad_launch (module `launchpad`). Anyone creates a fixed-supply
 * fungible asset (1,000,000,000 whole tokens, 6 decimals) that trades against APT on a
 * virtual-reserve constant-product curve; the buy that sells the curve out graduates the market
 * into a built-in constant-product pool whose liquidity is locked forever. The SAME `buy` and
 * `sell` entry functions serve both phases, and `quote_buy` / `quote_sell` are the functions the
 * trades themselves run, so a quote here is what the chain will do at that state.
 *
 * Isomorphic (server feed + browser panel). Every amount that can be signed is a BigInt parsed
 * from its decimal text; a float is only ever used to DISPLAY a price.
 */

import { APP_SWAP_FEE_BPS } from "../appFee";

export interface AptosLaunchpadConfig {
  rpcUrl: string; // fullnode REST base, ending in /v1
  moduleAddress: string;
  module: string; // "launchpad"
  decimals: number; // launched tokens: 6
  nativeDecimals: number; // APT: 8
  /** The module's ABI: "v3" adds create_v3, quote_buy_for and launch rules. Absent = "v2". */
  abi?: "v2" | "v3";
  /** The module has the 2026-10-17 entries (buy_app / sell_app / bundle_buy_app / create_v3_app,
   *  quote_buy_app / quote_sell_app, the live platform share of creator fees): every trade the app
   *  builds then carries the app fee inside the call (`aptosAppFeeBps`). Only the mainnet module,
   *  published from that source, has them (`aptosAppFeeEntry`). */
  appFeeEntry?: boolean;
}

/** Whether the current module of a chain entry has the app-fee entries: the mainnet v3 module (a
 *  fresh publish of the 2026-10-17 source by the publish watcher). Legacy modules never do. */
export const aptosAppFeeEntry = (m: { network?: string; aptosAbi?: "v2" | "v3" } | undefined, moduleAbi?: "v2" | "v3", isCurrentModule = true) =>
  !!m && m.network === "mainnet" && (moduleAbi ?? m.aptosAbi) === "v3" && isCurrentModule;

/** One market as the `market` / `markets` views return it (u64 as decimal strings). */
export interface AptosMarketView {
  token: string;
  index: string;
  creator: string;
  created_at: string;
  name: string;
  symbol: string;
  icon_uri: string;
  project_uri: string;
  decimals: number;
  phase: number; // 0 curve, 1 pool
  graduated: boolean;
  fee_bps: string;
  creator_share_bps: string;
  real_n: string;
  real_t: string;
  pool_native: string;
  pool_tokens: string;
  reserve_native: string;
  reserve_token: string;
  sold: string;
  progress_bps: string;
  native_to_graduate: string;
  supply: string;
  trades: string;
  volume_native: string;
  [key: string]: unknown;
}

/** Abort codes from frontend.json, as the page should say them. */
const ABORTS: Record<string, string> = {
  "0x50001": "Only the launchpad admin can do that.",
  "0x30003": "New launches are paused right now. Trading is not affected.",
  "0x10004": "Enter an amount above zero.",
  "0x10005": "That amount is too small to receive anything.",
  "0x10006": "The price moved past your slippage limit, so nothing was traded. Try again or raise the tolerance.",
  "0x60007": "This address is not a market on the launchpad.",
  "0x10008": "The name must be 1-32 characters, with no leading or trailing space.",
  "0x10009": "The symbol must be 1-10 characters with no spaces.",
  "0x1000a": "The image link must be an https://, ipfs:// or ar:// URL.",
  "0x1000b": "The project link must be empty or an https://, ipfs:// or ar:// URL.",
  "0x10011": "You can sell at most what the curve has sold.",
  "0x20012": "That amount is outside what the market can process.",
  "0xb0013": "The market's accounting check failed, so the chain refused the trade. Nothing moved.",
  "0x10017": "The launch fee changed since this page loaded, so nothing was sent. Reload to see the new fee.",
  // v3 (contracts/aptos/pad_launch_v3)
  "0x10018": "Those launch rules are outside what the launchpad accepts: anti-snipe up to 30% for up to an hour, an allowlist of 1-500 addresses for up to a day, a max buy of 0.1%-100% for up to a day (each with both of its values set, or neither).",
  "0x50019": "This market's allowlist window is still open and this wallet is not on it. Buying opens to everyone when the window ends.",
  "0x2001a": "That buy is over this market's max-buy limit for its launch window. Buy less, or wait until the window ends.",
  "0x1001b": "The custom starting virtual liquidity must be at least 1,250 APT and give a valid curve.",
  "0x1001c": "The bundled buys are invalid: 1-200 per transaction, every amount above zero and every recipient a real address.",
  // v3 creator-rewards route (set_creator_receiver / set_community / claim_community)
  "0x1001d": "That community snapshot is invalid: the root must be 32 bytes, the total weight above zero and the snapshot reference short (or the receiver was the zero address).",
  "0x1001e": "That claim's proof does not match this epoch's snapshot, so nothing was paid. Reload the proof and try again.",
  "0x6001f": "This market has no community epoch with that number.",
  // 2026-10-17: platform share of creator fees + the app fee inside the call
  "0x10021": "The platform share of creator fees can be at most 50%.",
  "0x10022": "The app fee can be at most 1%, so the chain refused the trade. Nothing moved.",
};

/** Turn a Move abort (from a view or a failed transaction) into a sentence. The launchpad's own
 *  codes only apply to aborts raised BY the launchpad: the framework reuses the same numbers
 *  (0x1::fungible_asset's EINSUFFICIENT_BALANCE is 0x10004, the launchpad's E_ZERO_AMOUNT). */
export function explainAptosAbort(error: unknown): string {
  const text = String((error as { message?: string })?.message ?? error ?? "");
  const where = /Move abort in (0x[0-9a-f]+)::(\w+)/i.exec(text);
  const fromLaunchpad = !where || where[2] === "launchpad";
  const code = /0x[0-9a-f]{5}\b/i.exec(text.slice(where ? where.index : 0))?.[0]?.toLowerCase();
  if (/INSUFFICIENT_BALANCE|insufficient/i.test(text)) return "Not enough balance for that amount plus network gas.";
  if (fromLaunchpad && code && ABORTS[code]) return ABORTS[code];
  if (/rejected|denied|cancel/i.test(text)) return "You cancelled the request in your wallet. Nothing was sent.";
  if (/timed out|timeout|pending state/i.test(text)) return "The network has not confirmed this yet. Check your wallet's activity before trying again.";
  return text.slice(0, 160) || "The Aptos call failed.";
}

/** Exact decimal text -> raw integer, or null. No float touches it. Accepts "0.5", ".5" and "1.". */
export function parseAmount(text: string, decimals: number): bigint | null {
  const value = String(text ?? "").trim();
  const match = /^(\d{1,20})?(?:\.(\d*))?$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return null;
  const raw = BigInt(match[1] || "0") * 10n ** BigInt(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  return raw > 0n && raw < 2n ** 64n ? raw : null;
}

/** Raw integer -> exact decimal text, trailing zeros trimmed. */
export function formatAmount(raw: bigint | string, decimals: number, maxFraction = decimals): string {
  const value = typeof raw === "bigint" ? raw : BigInt(raw || "0");
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const unit = 10n ** BigInt(decimals);
  const whole = abs / unit;
  let fraction = (abs % unit).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  if (!fraction && abs > 0n && whole === 0n) fraction = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

/** floor(amount * (10000 - bps) / 10000): the minimum a trade may return. */
export function withSlippage(amount: bigint, bps: number): bigint {
  const b = BigInt(Math.max(0, Math.min(5000, Math.round(bps))));
  return (amount * (10000n - b)) / 10000n;
}

const fnId = (cfg: AptosLaunchpadConfig, name: string) => `${cfg.moduleAddress}::${cfg.module}::${name}`;

/** Call a view. A Move abort comes back as an Error carrying the node's vm_status. */
export async function aptosView(cfg: AptosLaunchpadConfig, name: string, args: unknown[] = [], fetchImpl: typeof fetch = fetch, timeoutMs = 8000): Promise<unknown[]> {
  const response = await fetchImpl(`${cfg.rpcUrl.replace(/\/$/, "")}/view`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ function: fnId(cfg, name), type_arguments: [], arguments: args }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(String(body?.message ?? body?.vm_error_code ?? `view ${name} failed (${response.status})`));
  if (!Array.isArray(body)) throw new Error(`view ${name} returned an unreadable response`);
  return body;
}

export async function aptosMarkets(cfg: AptosLaunchpadConfig, offset = 0, limit = 100, fetchImpl?: typeof fetch): Promise<AptosMarketView[]> {
  const [list] = await aptosView(cfg, "markets", [String(offset), String(limit)], fetchImpl);
  if (!Array.isArray(list)) throw new Error("markets() returned no list");
  return list as AptosMarketView[];
}

export async function aptosMarket(cfg: AptosLaunchpadConfig, token: string, fetchImpl?: typeof fetch): Promise<AptosMarketView> {
  const [market] = await aptosView(cfg, "market", [token], fetchImpl);
  if (!market || typeof market !== "object") throw new Error("market() returned nothing");
  return market as AptosMarketView;
}

/** One executed trade, from its `Trade` event (exact integers). `nativeAmount` follows the event:
 *  a buy's is what the buyer paid, fee included; a sell's is what the seller received, fee taken. */
export interface AptosTradeRow {
  version: string;
  hash: string;
  timeMs: number;
  trader: string;
  isBuy: boolean;
  nativeAmount: bigint;
  tokenAmount: bigint;
  fee: bigint;
  /** The market's reserves right after the trade (virtual on the curve, the pool's once
   *  graduated): their ratio is the spot price the trade left behind. */
  vN: bigint;
  vT: bigint;
  /** 0 = the trade filled on the curve, 1 = against the graduated pool. */
  phase: number;
  /** v3: the anti-snipe premium inside a buy's nativeAmount (absent on v2 modules). */
  premium?: bigint;
}

/** 0x + 64 lowercase hex: the form the indexer STORES (account_address, owner_address and FA
 *  asset_type are zero-padded there, measured 2026-10-12). The node's REST API instead prints
 *  addresses SHORT (leading zeros stripped: `0x7fd5…::thl_coin::…` for 0x07fd5…), so anything
 *  read from REST is compared only after normalising with this or `aptosTypeTag`. */
export const aptosAddress = (a: string) => `0x${a.trim().toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;

/** A Move type string with every address in it in the long form (`0x7fd5…::m::T` and
 *  `0x07fd5…::m::T` are the same type; REST prints the first, this file builds the second). */
export const aptosTypeTag = (t: string) => String(t ?? "").trim().replace(/0x[0-9a-fA-F]{1,64}(?=::)/g, (a) => aptosAddress(a));

/** Whether an event type (as the node printed it) is `<module>::<module name>::<name>`. */
export const aptosEventIs = (cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, type: unknown, name: string) =>
  typeof type === "string" && aptosTypeTag(type) === `${aptosAddress(cfg.moduleAddress)}::${cfg.module}::${name}`;

// Transactions never change once committed, so what a version says is cached for good.
const tradeTxCache = new Map<string, AptosTradeRow[]>();

type AptosTxBody = { success?: boolean; hash?: string; version?: string; timestamp?: string; events?: { type?: string; data?: Record<string, unknown> }[] };

/** A market's trades, oldest first: the indexer lists the transactions that touched the token's
 *  address (its Market lives there, so every trade does), newest first, and each transaction's own
 *  `Trade` event is read from the node. At most `limit` transactions are considered.
 *  - `headers` go to the INDEXER only (e.g. an API key the server holds; never logged here).
 *  - `rpcUrls`: REST endpoints for the by_version reads, tried in order (default: cfg.rpcUrl),
 *    so an archive mirror (Sentio) serves history before the metered Aptos Labs node.
 *  An indexer refusal throws an Error whose `status` is the HTTP status (429 = rate limited). */
export async function aptosTrades(
  cfg: AptosLaunchpadConfig & { indexerUrl: string },
  token: string,
  fetchImpl: typeof fetch = fetch,
  opts: { limit?: number; timeoutMs?: number; headers?: Record<string, string>; rpcUrls?: string[] } = {},
): Promise<AptosTradeRow[]> {
  const addr = aptosAddress(token);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const res = await fetchImpl(cfg.indexerUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...(opts.headers ?? {}) },
    body: JSON.stringify({
      query: "query($a:String!,$n:Int!){account_transactions(where:{account_address:{_eq:$a}},order_by:{transaction_version:desc},limit:$n){transaction_version}}",
      variables: { a: addr, n: Math.max(1, Math.min(200, opts.limit ?? 100)) },
    }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.data?.account_transactions) {
    const code = String(body?.errors?.[0]?.extensions?.code ?? "");
    const status = res.status === 200 && code === "429" ? 429 : res.status;
    throw Object.assign(new Error(String(body?.errors?.[0]?.message ?? `indexer read failed (${res.status})`)), { status });
  }
  const versions: string[] = (body.data.account_transactions as { transaction_version: string | number }[]).map((r) => String(r.transaction_version));
  const tradeType = `${aptosAddress(cfg.moduleAddress)}::${cfg.module}::Trade`;
  const urls = (opts.rpcUrls?.length ? opts.rpcUrls : [cfg.rpcUrl]).map((u) => u.replace(/\/$/, ""));
  const base = urls[0];
  const missing = versions.filter((v) => !tradeTxCache.has(`${base}|${tradeType}|${v}`));
  const readTx = async (v: string): Promise<AptosTxBody> => {
    let last: unknown = null;
    for (const u of urls) {
      try {
        const r = await fetchImpl(`${u}/transactions/by_version/${v}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
        if (!r.ok) throw new Error(`transaction ${v} read failed (${r.status})`);
        return (await r.json()) as AptosTxBody;
      } catch (e) {
        last = e;
      }
    }
    throw last;
  };
  // A handful at a time: the node meters by IP.
  for (let i = 0; i < missing.length; i += 6) {
    await Promise.all(missing.slice(i, i + 6).map(async (v) => {
      const tx = await readTx(v);
      const rows: AptosTradeRow[] = [];
      if (tx.success) {
        for (const e of tx.events ?? []) {
          const d = e.data ?? {};
          // REST prints the module address short (no leading zeros): compare normalised types.
          if (typeof e.type !== "string" || aptosTypeTag(e.type) !== tradeType || typeof d.token !== "string" || aptosAddress(d.token) !== addr) continue;
          rows.push({
            version: v, hash: String(tx.hash ?? ""), timeMs: Math.floor(Number(tx.timestamp ?? 0) / 1000),
            trader: aptosAddress(String(d.trader ?? "")), isBuy: d.is_buy === true,
            nativeAmount: BigInt(String(d.native_amount ?? "0")), tokenAmount: BigInt(String(d.token_amount ?? "0")),
            fee: BigInt(String(d.fee ?? "0")), vN: BigInt(String(d.v_n ?? "0")), vT: BigInt(String(d.v_t ?? "0")),
            phase: Number(d.phase ?? 0),
            ...(d.premium !== undefined ? { premium: BigInt(String(d.premium)) } : {}),
          });
        }
      }
      tradeTxCache.set(`${base}|${tradeType}|${v}`, rows);
      // Bounded: drop the oldest quarter past 20,000 versions (a Map iterates in insertion order).
      if (tradeTxCache.size > 20_000) for (const k of [...tradeTxCache.keys()].slice(0, 5_000)) tradeTxCache.delete(k);
    }));
  }
  return versions
    .flatMap((v) => tradeTxCache.get(`${base}|${tradeType}|${v}`) ?? [])
    .sort((a, b) => (BigInt(a.version) < BigInt(b.version) ? -1 : BigInt(a.version) > BigInt(b.version) ? 1 : 0));
}

/** A signed transaction whose outcome is unknown: it was submitted, but the network did not show
 *  it committed within the wait. It may still land, so it must never be signed again blindly. */
export class AptosUnconfirmedError extends Error {
  readonly hash: string;
  constructor(hash: string) {
    super(`Sent, but the network has not confirmed transaction ${hash.slice(0, 10)}… yet. Check your wallet's activity before trying again.`);
    this.name = "AptosUnconfirmedError";
    this.hash = hash;
  }
}

export interface AptosCommitted {
  hash: string;
  version: string;
  events: { type: string; data: Record<string, unknown> }[];
}

/** Waits until a submitted transaction is COMMITTED and returns it; an on-chain failure throws its
 *  vm_status. A slow or unreachable node is not a failure: the hash is looked up until
 *  `timeoutMs`, then AptosUnconfirmedError says "check before retrying" instead of "failed". */
export async function confirmAptosTx(rpcUrl: string, hash: string, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<AptosCommitted> {
  const base = rpcUrl.replace(/\/$/, "");
  const f = opts.fetchImpl ?? fetch;
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  // `wait_by_hash` long-polls on the node and answers the moment the transaction commits (Aptos
  // finality is well under a second); a node that has not seen it yet answers 404 at once, so the
  // loop asks again 250 ms later (1 s after the first 30 s), never 1.5 s.
  const started = Date.now();
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, Date.now() - started < 30_000 ? 250 : 1000));
    let tx: { type?: string; success?: boolean; vm_status?: string; hash?: string; version?: string; events?: AptosCommitted["events"] } | null = null;
    try {
      const r = await f(`${base}/transactions/wait_by_hash/${hash}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000), cache: "no-store" });
      if (r.ok) tx = await r.json();
    } catch {
      /* the node did not answer this time; ask again */
    }
    if (!tx || tx.type === "pending_transaction") continue;
    if (tx.success !== true) throw new Error(String(tx.vm_status || "The transaction failed on chain."));
    return { hash: String(tx.hash ?? hash), version: String(tx.version ?? ""), events: tx.events ?? [] };
  }
  throw new AptosUnconfirmedError(hash);
}

/** True when a committed transaction graduated its market (the launchpad's Graduated event). */
export const aptosGraduatedIn = (cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, tx: AptosCommitted) =>
  tx.events.some((e) => aptosEventIs(cfg, e.type, "Graduated"));

/** The new token's address, from the chain's own `Launched` event of the creator's transaction
 *  (never a prediction: another launch can land first). Type compared normalised. */
export function aptosLaunchedToken(cfg: Pick<AptosLaunchpadConfig, "moduleAddress" | "module">, tx: AptosCommitted): string {
  const launched = tx.events.find((e) => aptosEventIs(cfg, e.type, "Launched"));
  const token = String(launched?.data?.token ?? "");
  if (!/^0x[0-9a-f]{1,64}$/i.test(token)) throw new Error("Launched, but the new token's address was not in the receipt. Find it on Discover.");
  return aptosAddress(token);
}

export interface AptosBuyQuote {
  tokensOut: bigint; fee: bigint;
  /** Everything taken (trade fee, premium and app fee included). */
  nativeUsed: bigint;
  /** The app fee inside nativeUsed (`quote_buy_app`), and the rate the call must pass. */
  appFee?: bigint; appFeeBps?: number;
}
/** nativeOut is what the seller receives (after the app fee when `appFeeBps` is set). */
export interface AptosSellQuote { nativeOut: bigint; fee: bigint; appFee?: bigint; appFeeBps?: number }

export async function aptosQuoteBuy(cfg: AptosLaunchpadConfig, token: string, nativeIn: bigint, fetchImpl?: typeof fetch): Promise<AptosBuyQuote> {
  const [tokensOut, fee, nativeUsed] = await aptosView(cfg, "quote_buy", [token, nativeIn.toString()], fetchImpl);
  return { tokensOut: BigInt(String(tokensOut)), fee: BigInt(String(fee)), nativeUsed: BigInt(String(nativeUsed)) };
}

export async function aptosQuoteSell(cfg: AptosLaunchpadConfig, token: string, tokensIn: bigint, fetchImpl?: typeof fetch): Promise<AptosSellQuote> {
  const [nativeOut, fee] = await aptosView(cfg, "quote_sell", [token, tokensIn.toString()], fetchImpl);
  return { nativeOut: BigInt(String(nativeOut)), fee: BigInt(String(fee)) };
}

// ── the APP fee inside the call (`cfg.appFeeEntry` modules; contracts/aptos/pad_launch_v3) ──

/** The module's cap on app_fee_bps (1%). */
export const APTOS_MAX_APP_FEE_BPS = 100;

/** The app fee rate trades on this module carry: the app's live rate (lib/appFee.ts) when the module
 *  takes it in the call, else 0 (older modules: no app fee on single trades or bundles). */
export function aptosAppFeeBps(cfg: Pick<AptosLaunchpadConfig, "appFeeEntry">): number {
  if (!cfg.appFeeEntry) return 0;
  const bps = APP_SWAP_FEE_BPS;
  return Number.isInteger(bps) && bps > 0 ? Math.min(bps, APTOS_MAX_APP_FEE_BPS) : 0;
}

function assertAptosAppFee(bps: number) {
  if (!Number.isInteger(bps) || bps < 0 || bps > APTOS_MAX_APP_FEE_BPS) throw new Error("The app fee must be 0-1%.");
}

/** The module's app fee on one buy offered `nativeIn` whose trade took `tradeUsed` (fees and
 *  premium included): min(floor(nativeIn x bps / 10^4), floor(tradeUsed x bps / (10^4 - bps))). */
export function aptosBuyAppFee(nativeIn: bigint, tradeUsed: bigint, bps: number): bigint {
  if (bps <= 0) return 0n;
  const max = (nativeIn * BigInt(bps)) / 10_000n;
  const fair = (tradeUsed * BigInt(bps)) / (10_000n - BigInt(bps));
  return fair < max ? fair : max;
}

/** `quote_buy_app(token, buyer, native_in, app_fee_bps)`: the buy `buy_app` makes now for `buyer`;
 *  nativeUsed is everything it takes (app fee included). */
export async function aptosQuoteBuyApp(cfg: AptosLaunchpadConfig, token: string, buyer: string, nativeIn: bigint, appFeeBps: number, fetchImpl?: typeof fetch): Promise<AptosBuyQuote & { premium: bigint }> {
  assertAptosAppFee(appFeeBps);
  const [tokensOut, fee, premium, appFee, nativeUsed] = await aptosView(cfg, "quote_buy_app", [token, aptosAddress(buyer), nativeIn.toString(), String(appFeeBps)], fetchImpl);
  return {
    tokensOut: BigInt(String(tokensOut)), fee: BigInt(String(fee)), premium: BigInt(String(premium)),
    appFee: BigInt(String(appFee)), nativeUsed: BigInt(String(nativeUsed)), appFeeBps,
  };
}

/** `quote_sell_app(token, tokens_in, app_fee_bps)`: nativeOut is what the seller receives. */
export async function aptosQuoteSellApp(cfg: AptosLaunchpadConfig, token: string, tokensIn: bigint, appFeeBps: number, fetchImpl?: typeof fetch): Promise<AptosSellQuote> {
  assertAptosAppFee(appFeeBps);
  const [nativeOut, fee, appFee] = await aptosView(cfg, "quote_sell_app", [token, tokensIn.toString(), String(appFeeBps)], fetchImpl);
  return { nativeOut: BigInt(String(nativeOut)), fee: BigInt(String(fee)), appFee: BigInt(String(appFee)), appFeeBps };
}

/** The platform's live share of creator fees (bps of each creator fee), or null on a module
 *  without it / when the read fails. */
export async function aptosPlatformShareBps(cfg: AptosLaunchpadConfig, fetchImpl?: typeof fetch): Promise<bigint | null> {
  if (!cfg.appFeeEntry) return null;
  try {
    const [v] = await aptosView(cfg, "platform_share_bps", [], fetchImpl);
    return BigInt(String(v));
  } catch {
    return null;
  }
}

/** The entry-function payloads the wallet signs. u64 arguments travel as decimal strings. */
export const aptosCalls = {
  /** `buy_app(trader, token, native_in, min_tokens_out, app_fee_bps)`: `native_in` bounds everything taken. */
  buyApp: (cfg: AptosLaunchpadConfig, token: string, nativeIn: bigint, minTokensOut: bigint, appFeeBps: number) => {
    if (!cfg.appFeeEntry) throw new Error("This Aptos launchpad cannot take the app fee inside the trade.");
    assertAptosAppFee(appFeeBps);
    return { function: fnId(cfg, "buy_app") as `${string}::${string}::${string}`, functionArguments: [token, nativeIn.toString(), minTokensOut.toString(), String(appFeeBps)] };
  },
  /** `sell_app(trader, token, tokens_in, min_native_out, app_fee_bps)`: the minimum is on the NET. */
  sellApp: (cfg: AptosLaunchpadConfig, token: string, tokensIn: bigint, minNativeOut: bigint, appFeeBps: number) => {
    if (!cfg.appFeeEntry) throw new Error("This Aptos launchpad cannot take the app fee inside the trade.");
    assertAptosAppFee(appFeeBps);
    return { function: fnId(cfg, "sell_app") as `${string}::${string}::${string}`, functionArguments: [token, tokensIn.toString(), minNativeOut.toString(), String(appFeeBps)] };
  },
  /** `create_v3_app`: create_v3 + the app fee on the opening buy and every leg (one transfer). */
  createV3App: (cfg: AptosLaunchpadConfig, p: AptosCreateV3Params, appFeeBps: number) => {
    if (!cfg.appFeeEntry) throw new Error("This Aptos launchpad cannot take the app fee inside the trade.");
    assertAptosAppFee(appFeeBps);
    const v3 = aptosCalls.createV3(cfg, p);
    return { function: fnId(cfg, "create_v3_app") as `${string}::${string}::${string}`, functionArguments: [...v3.functionArguments, String(appFeeBps)] };
  },
  buy: (cfg: AptosLaunchpadConfig, token: string, nativeIn: bigint, minTokensOut: bigint) => ({
    function: fnId(cfg, "buy") as `${string}::${string}::${string}`,
    functionArguments: [token, nativeIn.toString(), minTokensOut.toString()],
  }),
  sell: (cfg: AptosLaunchpadConfig, token: string, tokensIn: bigint, minNativeOut: bigint) => ({
    function: fnId(cfg, "sell") as `${string}::${string}::${string}`,
    functionArguments: [token, tokensIn.toString(), minNativeOut.toString()],
  }),
  /** `maxCreateFee` is the launch fee the creator was SHOWN: the chain refuses to charge more,
   *  so a fee raised between display and signing aborts instead of costing more (review fix). */
  create: (cfg: AptosLaunchpadConfig, p: { name: string; symbol: string; iconUri: string; projectUri: string; initialBuy: bigint; minTokensOut: bigint; maxCreateFee: bigint }) => ({
    function: fnId(cfg, "create") as `${string}::${string}::${string}`,
    functionArguments: [p.name, p.symbol, p.iconUri, p.projectUri, p.initialBuy.toString(), p.minTokensOut.toString(), p.maxCreateFee.toString()],
  }),
  /** v3 `create_v3`: every v3 option in the contract's argument order (see AptosCreateV3Params).
   *  Refuses (throws) anything the contract would abort on, before a wallet ever sees it. */
  createV3: (cfg: AptosLaunchpadConfig, p: AptosCreateV3Params) => {
    if (cfg.abi !== "v3") throw new Error("This Aptos launchpad does not offer v3 launches.");
    const problem = aptosCreateV3Problem(p);
    if (problem) throw new Error(problem);
    const u = (v: bigint) => v.toString();
    return {
      function: fnId(cfg, "create_v3") as `${string}::${string}::${string}`,
      functionArguments: [
        p.name, p.symbol, p.iconUri, p.projectUri,
        u(p.virtualNative), u(p.antiSnipeBps), u(p.antiSnipeSecs),
        p.allowlist.map((a) => aptosAddress(a)), u(p.allowlistSecs),
        u(p.maxBuyBps), u(p.maxBuySecs),
        u(p.initialBuy), u(p.minTokensOut),
        p.bundle.map((l) => aptosAddress(l.recipient)), p.bundle.map((l) => u(l.octas)), p.bundle.map((l) => u(l.minTokensOut)),
        u(p.maxCreateFee),
      ],
    };
  },
  // ── v3 creator-rewards route. vector<u8> travels as a number[]: the SDK UTF-8-encodes a string
  //    passed for vector<u8>, so a "0x…" hex string would sign the wrong bytes. ──
  /** `claim_community(caller, token, epoch, holder, weight, proof)`: anyone may send it; the APT goes to `holder`. */
  claimCommunity: (cfg: AptosLaunchpadConfig, token: string, epoch: bigint, holder: string, weight: bigint, proof: string[]) => {
    if (cfg.abi !== "v3") throw new Error("This Aptos launchpad has no community rewards.");
    positiveU64(epoch, "The epoch");
    positiveU64(weight, "The weight");
    return {
      function: fnId(cfg, "claim_community") as `${string}::${string}::${string}`,
      functionArguments: [aptosAddress(token), epoch.toString(), aptosAddress(holder), weight.toString(), proof.map((p) => hashBytes(p, "A proof node"))],
    };
  },
  /** Admin only: `set_creator_receiver(admin, token, receiver)` (the creator's own address restores the default). */
  setCreatorReceiver: (cfg: AptosLaunchpadConfig, token: string, receiver: string) => {
    if (cfg.abi !== "v3") throw new Error("This Aptos launchpad has no creator-rewards route.");
    const r = aptosAddress(receiver);
    if (!/^0x[0-9a-f]{64}$/.test(r) || /^0x0+$/.test(r)) throw new Error("The receiver must be a non-zero address.");
    return { function: fnId(cfg, "set_creator_receiver") as `${string}::${string}::${string}`, functionArguments: [aptosAddress(token), r] };
  },
  /** Admin only: `set_community(admin, token, root, total_weight, snapshot_ref)` starts the next epoch. */
  setCommunity: (cfg: AptosLaunchpadConfig, token: string, root: string, totalWeight: bigint, snapshotRef: string) => {
    if (cfg.abi !== "v3") throw new Error("This Aptos launchpad has no community rewards.");
    positiveU64(totalWeight, "The total weight");
    if (new TextEncoder().encode(snapshotRef).length > 256) throw new Error("The snapshot reference is longer than 256 bytes.");
    return {
      function: fnId(cfg, "set_community") as `${string}::${string}::${string}`,
      functionArguments: [aptosAddress(token), hashBytes(root, "The root"), totalWeight.toString(), snapshotRef],
    };
  },
};

function positiveU64(v: bigint, what: string) {
  if (typeof v !== "bigint" || v <= 0n || v >= 2n ** 64n) throw new Error(`${what} must be a positive u64.`);
}
/** A 32-byte hash "0x" + 64 hex as the number[] the SDK encodes as vector<u8>. */
function hashBytes(h: string, what: string): number[] {
  const s = String(h ?? "").replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error(`${what} must be 32 bytes (0x + 64 hex).`);
  return (s.match(/../g) ?? []).map((x) => parseInt(x, 16));
}

/** Display figures from one market. Floats only here, and only for what a human reads. */
export function aptosMarketFigures(m: AptosMarketView, cfg: Pick<AptosLaunchpadConfig, "decimals" | "nativeDecimals">) {
  const native = 10 ** cfg.nativeDecimals;
  const unit = 10 ** cfg.decimals;
  const reserveNative = Number(m.reserve_native) / native;
  const reserveToken = Number(m.reserve_token) / unit;
  const priceNative = reserveToken > 0 ? reserveNative / reserveToken : 0; // APT per whole token
  const supply = Number(m.supply) / unit;
  const graduated = Number(m.phase) === 1 || m.graduated === true;
  return {
    priceNative,
    mcapNative: priceNative * supply,
    realNative: (graduated ? Number(m.pool_native) : Number(m.real_n)) / native,
    progressBps: graduated ? 10000 : Math.max(0, Math.min(10000, Number(m.progress_bps))),
    graduated,
    soldTokens: Number(m.sold) / unit,
    supply,
    nativeToGraduate: Number(m.native_to_graduate) / native,
    volumeNative: Number(m.volume_native) / native,
    trades: Number(m.trades),
    feeBps: Number(m.fee_bps),
    createdAt: Number(m.created_at),
  };
}

// ── creation ────────────────────────────────────────────────────────────────

export interface AptosLaunchConfigView {
  fee_bps: string;
  create_fee: string;
  virtual_native: string;
  virtual_token: string;
  curve_supply: string;
  paused: boolean;
  [key: string]: unknown;
}

export async function aptosConfig(cfg: AptosLaunchpadConfig, fetchImpl?: typeof fetch): Promise<AptosLaunchConfigView> {
  const [view] = await aptosView(cfg, "config", [], fetchImpl);
  if (!view || typeof view !== "object") throw new Error("config() returned nothing");
  return view as AptosLaunchConfigView;
}

const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** The creator's opening buy on a fresh market, replaying curve_math::curve_buy exactly (fee
 *  rounded up, reserve rounded in the market's favour, the sell-out cap). It is the first trade
 *  of the market and runs in the same transaction as `create`, so nothing can move the price
 *  first: the result is exact, and it is passed as the minimum. */
export function aptosOpeningBuy(config: Pick<AptosLaunchConfigView, "fee_bps" | "virtual_native" | "virtual_token" | "curve_supply">, gross: bigint) {
  const feeBps = BigInt(config.fee_bps);
  const vn = BigInt(config.virtual_native);
  const vt = BigInt(config.virtual_token);
  const realT = BigInt(config.curve_supply);
  if (gross <= 0n) return { tokensOut: 0n, fee: 0n, grossUsed: 0n, graduates: false };
  const fee = ceilDiv(gross * feeBps, BPS);
  const net = gross - fee;
  const k = vn * vt;
  const rawOut = vt - ceilDiv(k, vn + net);
  if (rawOut >= realT) {
    const netUsed = ceilDiv(k, vt - realT) - vn;
    const grossUsed = ceilDiv(netUsed * BPS, BPS - feeBps);
    return { tokensOut: realT, fee: grossUsed - netUsed, grossUsed, graduates: true };
  }
  return { tokensOut: rawOut, fee, grossUsed: gross, graduates: false };
}

/** The contract's own name/symbol/URI rules (launchpad.move, hardened after review), checked
 *  before anything is signed. ASCII only: invisible and lookalike Unicode (ZWJ, NBSP, U+3164,
 *  soft hyphen, tag characters...) is exactly how a fake "USDC" gets made. */
export function validateAptosLaunch(p: { name: string; symbol: string; iconUri: string; projectUri: string }): string | null {
  const uri = /^(https:\/\/|ipfs:\/\/|ar:\/\/)[\x21-\x7e]+$/;
  const badUri = (u: string) => !uri.test(u) || u.length > 512 || /[@\\"'<>^`{|}]/.test(u);
  if (!/^[\x20-\x7e]{1,32}$/.test(p.name) || p.name !== p.name.trim() || / {2}/.test(p.name)) return "The name must be 1-32 plain letters, digits or punctuation, with no leading, trailing or double spaces.";
  if (!/^[A-Za-z0-9]{1,10}$/.test(p.symbol)) return "The symbol must be 1-10 letters or digits.";
  if (badUri(p.iconUri)) return "Add an image: upload one, or paste an https://, ipfs:// or ar:// link (no @ or spaces).";
  if (p.projectUri && badUri(p.projectUri)) return "The website must be an https://, ipfs:// or ar:// link (no @ or spaces), or left empty.";
  return null;
}

// ── v3: custom curves, launch rules, bundled launch buys (contracts/aptos/pad_launch_v3) ──

const U64_MAX = (1n << 64n) - 1n;
/** `buy_terms` reports this max-buy cap when none applies. */
export const APTOS_UNLIMITED = U64_MAX;
/** `create_v3`'s floor on a creator-chosen virtual_native: 1,250 APT (MIN_CUSTOM_VIRTUAL_NATIVE). */
export const APTOS_CUSTOM_MIN_VIRTUAL_NATIVE = 125_000_000_000n;
/** The bounds `create_v3` enforces (`rule_limits()`); seconds after creation. */
export const APTOS_RULE_LIMITS = { maxAntiSnipeBps: 3_000n, maxAntiSnipeSecs: 3_600n, maxWindowSecs: 86_400n, maxAllowlist: 500, minMaxBuyBps: 10n, maxBundle: 200 } as const;

export interface AptosBundleLeg {
  recipient: string;
  /** Octas the creator pays for this leg, fee included. */
  octas: bigint;
  /** The leg's slippage bound: its exact quote (nothing can trade between legs of one create). */
  minTokensOut: bigint;
}

export interface AptosCreateV3Params {
  name: string; symbol: string; iconUri: string; projectUri: string;
  /** 0 = the launchpad's curve; else the creator's virtual APT (octas), >= 1,250 APT. */
  virtualNative: bigint;
  antiSnipeBps: bigint; antiSnipeSecs: bigint;
  allowlist: string[]; allowlistSecs: bigint;
  maxBuyBps: bigint; maxBuySecs: bigint;
  initialBuy: bigint; minTokensOut: bigint;
  bundle: AptosBundleLeg[];
  /** The launch fee the creator was shown; the chain aborts rather than charge more. */
  maxCreateFee: bigint;
}

const isAptosAddr = (a: string) => typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a.trim());
const isU64 = (v: unknown) => typeof v === "bigint" && v >= 0n && v <= U64_MAX;

/** The launch options as the creator sets them (no amounts priced yet): why `create_v3` would
 *  refuse them, or null. Mirrors validate_rules / validate_bundle and the custom-curve floor
 *  (the curve itself is re-checked on chain by `valid_custom_virtual_native`). */
export function aptosLaunchOptionsProblem(o: Pick<AptosCreateV3Params, "virtualNative" | "antiSnipeBps" | "antiSnipeSecs" | "allowlist" | "allowlistSecs" | "maxBuyBps" | "maxBuySecs"> & { bundle: Pick<AptosBundleLeg, "recipient" | "octas">[] }): string | null {
  const L = APTOS_RULE_LIMITS;
  for (const v of [o.virtualNative, o.antiSnipeBps, o.antiSnipeSecs, o.allowlistSecs, o.maxBuyBps, o.maxBuySecs]) if (!isU64(v)) return "Every launch setting must be a whole, non-negative number.";
  if (o.virtualNative !== 0n && o.virtualNative < APTOS_CUSTOM_MIN_VIRTUAL_NATIVE) return "Custom starting virtual liquidity must be at least 1,250 APT.";
  if ((o.antiSnipeBps === 0n) !== (o.antiSnipeSecs === 0n)) return "Set both the anti-snipe premium and its duration, or neither.";
  if (o.antiSnipeBps > L.maxAntiSnipeBps) return "The anti-snipe premium is at most 30%.";
  if (o.antiSnipeSecs > L.maxAntiSnipeSecs) return "The anti-snipe premium lasts at most one hour.";
  if ((o.allowlist.length === 0) !== (o.allowlistSecs === 0n)) return "An allowlist needs both addresses and a window.";
  if (o.allowlist.length > L.maxAllowlist) return "The allowlist holds at most 500 addresses.";
  if (o.allowlist.some((a) => !isAptosAddr(a))) return "Every allowlist entry must be an Aptos address (0x…).";
  if (new Set(o.allowlist.map((a) => aptosAddress(a))).size !== o.allowlist.length) return "The allowlist lists an address twice.";
  if (o.allowlistSecs > L.maxWindowSecs) return "The allowlist window is at most one day.";
  if ((o.maxBuyBps === 0n) !== (o.maxBuySecs === 0n)) return "Set both the max buy and its window, or neither.";
  if (o.maxBuyBps !== 0n && (o.maxBuyBps < L.minMaxBuyBps || o.maxBuyBps > 10_000n)) return "The max buy is between 0.1% and 100% of the supply.";
  if (o.maxBuySecs > L.maxWindowSecs) return "The max-buy window is at most one day.";
  if (o.bundle.length > L.maxBundle) return `At most ${L.maxBundle} bundled buys in the launch transaction.`;
  for (const l of o.bundle) {
    if (!isAptosAddr(l.recipient) || /^0x0+$/.test(l.recipient.trim())) return "Every bundled buy needs a real Aptos recipient address.";
    if (!isU64(l.octas) || l.octas <= 0n) return "Every bundled buy needs an APT amount above zero.";
  }
  return null;
}

/** Why `create_v3` would refuse these exact arguments, or null. */
export function aptosCreateV3Problem(p: AptosCreateV3Params): string | null {
  const problem = validateAptosLaunch(p) ?? aptosLaunchOptionsProblem(p);
  if (problem) return problem;
  for (const v of [p.initialBuy, p.minTokensOut, p.maxCreateFee]) if (!isU64(v)) return "Amounts must be whole octas within u64.";
  for (const l of p.bundle) if (!isU64(l.minTokensOut) || l.minTokensOut <= 0n) return "Every bundled buy must carry its minimum tokens out.";
  return null;
}

export interface AptosPlannedBuy {
  /** Octas the buyer sent as native_in (the cap). */
  octas: bigint;
  /** The app fee inside grossUsed (create_v3_app; 0 otherwise). */
  appFee?: bigint;
  tokensOut: bigint;
  fee: bigint;
  /** Octas actually charged (fee included): less than `octas` when it sells the curve out. */
  grossUsed: bigint;
  graduates: boolean;
}

export interface AptosLaunchPlan {
  opening: AptosPlannedBuy | null;
  legs: (AptosPlannedBuy & { recipient: string })[];
  /** Octas the creator is charged for every buy (fees included), launch fee excluded. */
  totalGross: bigint;
}

/** The creator's opening buy and then each bundled leg, replayed in order on the fresh market with
 *  curve_math::curve_buy_premium at premium 0 (the creator pays none, for every leg). Exact: these
 *  are the first trades of the market, inside `create_v3`, so nothing can trade in between, and
 *  each leg's minimum is its exact quote. SAFE BEHAVIOUR: a buy that sells the curve out must be
 *  the last one; a leg after it would trade the freshly seeded pool, which this plan refuses to
 *  price, so such a plan throws (lower the amounts or drop the later legs). */
export function aptosLaunchPlan(
  rawConfig: Pick<AptosLaunchConfigView, "fee_bps" | "virtual_native" | "virtual_token" | "curve_supply"> & { supply_cut_bps?: unknown; pool_supply?: unknown },
  initialBuy: bigint,
  bundle: { recipient: string; octas: bigint }[],
  virtualNative = 0n,
  appFeeBps = 0,
): AptosLaunchPlan {
  assertAptosAppFee(appFeeBps);
  // A module with the platform's supply cut launches on the config's curve scaled to the rest.
  const config = aptosLaunchSplit(rawConfig);
  const feeBps = BigInt(config.fee_bps);
  let vn = virtualNative > 0n ? virtualNative : BigInt(config.virtual_native);
  let vt = BigInt(config.virtual_token);
  let realT = BigInt(config.curve_supply);
  let graduated = false;
  const step = (gross: bigint): AptosPlannedBuy => {
    if (graduated) throw new Error("A bundled buy comes after the curve sells out. Lower the opening buy or the bundle, or remove the later buys.");
    // create_v3_app: the trade gets gross - floor(gross x bps / 10^4); the app fee is on what it took.
    const tradeIn = gross - (gross * BigInt(appFeeBps)) / 10_000n;
    const q = aptosOpeningBuy({ fee_bps: feeBps.toString(), virtual_native: vn.toString(), virtual_token: vt.toString(), curve_supply: realT.toString() }, tradeIn);
    if (q.tokensOut <= 0n) throw new Error("A buy in this launch is too small to receive any tokens.");
    const net = q.grossUsed - q.fee;
    vn += net;
    vt -= q.tokensOut;
    realT -= q.tokensOut;
    graduated = q.graduates;
    const appFee = aptosBuyAppFee(gross, q.grossUsed, appFeeBps);
    return { octas: gross, tokensOut: q.tokensOut, fee: q.fee, grossUsed: q.grossUsed + appFee, graduates: q.graduates, appFee };
  };
  const opening = initialBuy > 0n ? step(initialBuy) : null;
  const legs = bundle.map((l) => ({ recipient: l.recipient, ...step(l.octas) }));
  const totalGross = (opening?.grossUsed ?? 0n) + legs.reduce((s, l) => s + l.grossUsed, 0n);
  return { opening, legs, totalGross };
}

/** Every launched token's fixed supply (1,000,000,000 tokens, 6 decimals). */
const APTOS_SUPPLY = 1_000_000_000_000_000n;

/** The curve a NEW launch runs on, exactly as `create_internal` derives it: the platform's cut =
 *  floor(supply x supply_cut_bps / 10^4) goes to the treasury, and the config's virtual token reserve
 *  and curve supply are scaled by (supply - cut) / supply (floor), the pool getting the rest. A
 *  config without `supply_cut_bps` (modules from before the cut) is returned unchanged. */
export function aptosLaunchSplit<C extends { virtual_token: unknown; curve_supply: unknown; supply_cut_bps?: unknown; pool_supply?: unknown }>(config: C): C & { supply_cut: string } {
  if (config.supply_cut_bps === undefined || config.supply_cut_bps === null) return { ...config, supply_cut: "0" };
  const bps = BigInt(String(config.supply_cut_bps));
  if (bps < 0n || bps > 100n) throw new Error("The launchpad's supply cut is outside 0-1%.");
  const cut = (APTOS_SUPPLY * bps) / 10_000n;
  const keep = APTOS_SUPPLY - cut;
  const curve = (BigInt(String(config.curve_supply)) * keep) / APTOS_SUPPLY;
  const vt = (BigInt(String(config.virtual_token)) * keep) / APTOS_SUPPLY;
  return { ...config, virtual_token: vt.toString(), curve_supply: curve.toString(), pool_supply: (keep - curve).toString(), supply_cut: cut.toString() };
}

export interface AptosBuyQuoteFor extends AptosBuyQuote { premium: bigint }

/** v3 `quote_buy_for(token, buyer, native_in)`: the price THIS buyer pays now, premium included
 *  (native_used = fee + premium + net). Use it for every v3 buy quote with the connected address. */
export async function aptosQuoteBuyFor(cfg: AptosLaunchpadConfig, token: string, buyer: string, nativeIn: bigint, fetchImpl?: typeof fetch): Promise<AptosBuyQuoteFor> {
  const [tokensOut, fee, premium, nativeUsed] = await aptosView(cfg, "quote_buy_for", [token, aptosAddress(buyer), nativeIn.toString()], fetchImpl);
  return { tokensOut: BigInt(String(tokensOut)), fee: BigInt(String(fee)), premium: BigInt(String(premium)), nativeUsed: BigInt(String(nativeUsed)) };
}

export interface AptosBuyTerms { premiumBps: bigint; mayBuy: boolean; maxBuyTokens: bigint; unlimited: boolean }

/** v3 `buy_terms(token, buyer)`: (premium_bps_now, may_buy_now, max_buy_tokens_now). */
export async function aptosBuyTerms(cfg: AptosLaunchpadConfig, token: string, buyer: string, fetchImpl?: typeof fetch): Promise<AptosBuyTerms> {
  const [premiumBps, mayBuy, maxBuy] = await aptosView(cfg, "buy_terms", [token, aptosAddress(buyer)], fetchImpl);
  const maxBuyTokens = BigInt(String(maxBuy));
  return { premiumBps: BigInt(String(premiumBps)), mayBuy: mayBuy === true, maxBuyTokens, unlimited: maxBuyTokens === U64_MAX };
}

export interface AptosLaunchRules {
  hasRules: boolean; startSecs: bigint; antiSnipeBps: bigint; antiSnipeSecs: bigint;
  allowlistUntilSecs: bigint; allowlistLen: bigint; maxBuyBps: bigint; maxBuyUntilSecs: bigint;
}

/** v3 `launch_rules(token)`: fixed at creation; times absolute unix seconds, 0 = rule off. */
export async function aptosLaunchRules(cfg: AptosLaunchpadConfig, token: string, fetchImpl?: typeof fetch): Promise<AptosLaunchRules> {
  const v = await aptosView(cfg, "launch_rules", [token], fetchImpl);
  if (v.length !== 8) throw new Error("launch_rules returned an unexpected shape.");
  const b = (x: unknown) => BigInt(String(x));
  return { hasRules: v[0] === true, startSecs: b(v[1]), antiSnipeBps: b(v[2]), antiSnipeSecs: b(v[3]), allowlistUntilSecs: b(v[4]), allowlistLen: b(v[5]), maxBuyBps: b(v[6]), maxBuyUntilSecs: b(v[7]) };
}

/** v3 `is_allowlisted(token, who)`. */
export async function aptosIsAllowlisted(cfg: AptosLaunchpadConfig, token: string, who: string, fetchImpl?: typeof fetch): Promise<boolean> {
  const [v] = await aptosView(cfg, "is_allowlisted", [token, aptosAddress(who)], fetchImpl);
  return v === true;
}

/** v3 `custom_curve_limits()`: (min, max) virtual_native in octas. */
export async function aptosCustomCurveLimits(cfg: AptosLaunchpadConfig, fetchImpl?: typeof fetch): Promise<{ min: bigint; max: bigint }> {
  const [min, max] = await aptosView(cfg, "custom_curve_limits", [], fetchImpl);
  return { min: BigInt(String(min)), max: BigInt(String(max)) };
}

/** v3 `valid_custom_virtual_native(v)`: whether create_v3 accepts this custom curve now. */
export async function aptosValidCustomVirtualNative(cfg: AptosLaunchpadConfig, virtualNative: bigint, fetchImpl?: typeof fetch): Promise<boolean> {
  const [ok] = await aptosView(cfg, "valid_custom_virtual_native", [virtualNative.toString()], fetchImpl);
  return ok === true;
}

/** v3 `rule_limits()`. */
export async function aptosRuleLimits(cfg: AptosLaunchpadConfig, fetchImpl?: typeof fetch) {
  const v = await aptosView(cfg, "rule_limits", [], fetchImpl);
  const b = (x: unknown) => BigInt(String(x));
  return { maxAntiSnipeBps: b(v[0]), maxAntiSnipeSecs: b(v[1]), maxWindowSecs: b(v[2]), maxAllowlist: Number(v[3]), minMaxBuyBps: b(v[4]), maxBundle: Number(v[5]) };
}

/** What stops THIS buyer's quoted buy now (from `buy_terms`), as a sentence, or null. */
export function aptosBuyBlocked(terms: AptosBuyTerms | null, tokensOut: bigint | undefined, decimals: number, symbol: string): string | null {
  if (!terms) return null;
  if (!terms.mayBuy) return "This market's allowlist window is open and this wallet is not on it. Buying opens to everyone when the window ends.";
  if (!terms.unlimited && tokensOut !== undefined && tokensOut > terms.maxBuyTokens) {
    return `This market's launch window caps one transaction at ${formatAmount(terms.maxBuyTokens, decimals, 2)} ${symbol}. Buy less, or wait until the window ends.`;
  }
  return null;
}

// ── several launchpad modules on one network (a v2 module kept readable next to a v3 one) ──

export interface AptosModuleRef { moduleAddress: string; abi: "v2" | "v3" }

/** Markets read from several modules, merged: each market tagged with the module it belongs to
 *  (trades, quotes and history must go to THAT module), the current module first, and a token
 *  listed twice kept once (the first module that lists it wins). Addresses compare normalised. */
export function mergeAptosModuleMarkets(lists: { module: AptosModuleRef; markets: AptosMarketView[] }[]): { module: AptosModuleRef; market: AptosMarketView }[] {
  const seen = new Set<string>();
  const out: { module: AptosModuleRef; market: AptosMarketView }[] = [];
  for (const { module, markets } of lists) {
    const ref = { moduleAddress: aptosAddress(module.moduleAddress), abi: module.abi };
    for (const market of markets) {
      const id = aptosAddress(String(market.token ?? ""));
      if (!/^0x[0-9a-f]{64}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ module: ref, market });
    }
  }
  return out;
}

/** The modules a chain's Aptos config names: the current one, then each legacy one. */
export function aptosModulesOf(m: { moduleAddress?: string; aptosAbi?: "v2" | "v3"; legacy?: { moduleAddress: string; aptosAbi: "v2" }[] } | undefined): AptosModuleRef[] {
  if (!m?.moduleAddress) return [];
  const out: AptosModuleRef[] = [{ moduleAddress: aptosAddress(m.moduleAddress), abi: m.aptosAbi ?? "v2" }];
  for (const l of m.legacy ?? []) {
    const a = aptosAddress(l.moduleAddress);
    if (!out.some((o) => o.moduleAddress === a)) out.push({ moduleAddress: a, abi: "v2" });
  }
  return out;
}
