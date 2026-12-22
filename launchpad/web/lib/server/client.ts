import "server-only"; // hard build error if this module is ever pulled into client JS
import { createPublicClient, createWalletClient, defineChain, fallback, http, type Address, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { requireChain, quotesFor, curveGraduatorFor, type LaunchpadChain, type QuoteAsset } from "../chains";
import { serverRpcPolicy } from "../rpcPolicy";
import { INK_SPARE, inkNodes } from "../inkpad/nodes";
import { elysiumReadTransport } from "./elysiumTransport";

// ---- Dev / server-signing wallet ----
// Defaults to Anvil's well-known account #1 (a throwaway devnet key, no value) so
// the app is clickable against the LOCAL forks with no browser extension. For a
// real testnet, set DEV_PRIVATE_KEY in the server env to a FUNDED throwaway key so
// the create/trade buttons work; it is read server-side only (never NEXT_PUBLIC,
// never bundled to the client - this module is `server-only`). On mainnet this
// path is replaced by the user's injected wallet.
const ANVIL_DEV_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const envKey = process.env.DEV_PRIVATE_KEY?.trim();
export const DEV_PRIVATE_KEY = (envKey && /^0x[0-9a-fA-F]{64}$/.test(envKey) ? envKey : ANVIL_DEV_KEY) as `0x${string}`;
export const devAccount = privateKeyToAccount(DEV_PRIVATE_KEY);

export interface ChainClients {
  cfg: LaunchpadChain;
  viemChain: ReturnType<typeof defineChain>;
  publicClient: PublicClient;
  /** Historical state, including governance snapshots. Private URL stays server-side. */
  archiveClient: PublicClient;
  // Full-history log client (Blockscout eth-rpc). Free public RPCs refuse archive
  // getLogs, so event scans (chart/trades) route here; falls back to publicClient when
  // no Blockscout instance is configured for the chain.
  logClient: PublicClient;
  /** Where log windows are read when the explorer (Blockscout) does not answer: the chain's log RPC when it has one
   *  (its getLogs window is the one `logStep` was measured against), else the read client. */
  logFallbackClient: PublicClient;
  blockscout?: string; // Blockscout REST base (holders / wallet-age / stats APIs)
  blockscoutDownUntil?: number; // circuit-breaker: skip Blockscout log-fetches until this ms epoch
  walletClient: WalletClient;
  /**
   * The contracts a server read may need to NAME.
   *
   * `locker` is the pad's own v3 `TimelockLocker` and for four rounds it was the only lock
   * this object could reach - which meant no server path could even ASK where a graduated
   * v2 curve's LP went, because that LP is an ERC-20 balance in a different contract
   * (`V2LpLocker`) deployed by the `CurveGraduator`. A read that cannot be expressed comes
   * back "not found", and "not found" about a lock reads as "there is no lock": /api/scan
   * called an honestly locked launch a rug on exactly that path. Both addresses are carried
   * here so the question can be asked, and `lib/client/lockRead.ts:v2LockerAddress` is the
   * one place that decides which of them answers.
   */
  addr: {
    launchpad: Address;
    router: Address;
    weth: Address;
    locker: Address;
    factory: Address;
    /** Direct V2 launch venue. Null on chains where V2 is unavailable or not deployed. */
    v2Launcher: Address | null;
    /** The `CurveGraduator`, "" when curves on this chain still graduate into a v3 pool.
     *  Authoritative for the v2 locker: it DEPLOYS that locker in its constructor. */
    curveGraduator: string;
    /** The `V2LpLocker` as the deploy recorded it - the fallback for a chain whose
     *  graduator address was never configured. "" when the deploy did not record one. */
    curveV2Locker: string;
    /** Prior launchpads on this chain (a replaced deploy). The read layer enumerates their
     *  `allTokens` and resolves each token's `getLaunch` against them, so a redeploy does not
     *  erase old launches from the feed. Empty on a chain that has only ever had one pad. */
    legacyLaunchpads: Address[];
  };
  feeTier: number;
  baseSymbol: string;
  nativeSymbol: string;
  baseDecimals: number;
  quotes: QuoteAsset[];
  logStep: bigint;
  fromBlock: bigint;
}

/**
 * EVERY JSON-RPC CALL THIS SERVER MAKES, MARKED UNCACHEABLE. Not a preference: without it
 * the app serves numbers that were never true.
 *
 * Next patches `globalThis.fetch` and, inside a route handler's async store, decides on its
 * own whether to PERSIST the response body to the Data Cache on disk. viem's http transport
 * hands its `init` straight to that patched fetch, so a JSON-RPC POST is just another fetch
 * to Next, and the rule it applies (next/dist/server/lib/patch-fetch.js) is:
 *
 *     autoNoCache = (authHeader || method not GET/HEAD) && store.revalidate === 0
 *
 * `export const dynamic = "force-dynamic"` sets `forceDynamic`, and NOTHING ELSE - the route
 * module then runs `store.revalidate ??= userland.revalidate ?? false`, i.e. `false`, not 0.
 * `false !== 0`, so `autoNoCache` is false, the call is filed under `cacheReason: "auto cache"`
 * and written with `revalidate: 31536000`. A YEAR. And viem's request-id counter restarts at
 * 0 in every fresh process, so a cold instance's first calls are byte-identical to a dead
 * instance's and hit that year-old entry. (Routes that export POST/OPTIONS escape by accident,
 * because `hasNonStaticMethods` sets `store.revalidate = 0` and revives `autoNoCache`; the
 * GET-only ones - market, trades, scan, tokens, backing - do not.)
 *
 * What that looks like to a reader is the reason this is a blocker rather than a slow page.
 * A pool's WBNB reserve was doubled on a fork, 8 to 16, and the restarted server served
 * `liquidityBase 24`: 16 fresh plus 8 from a year-old cached leg, a figure that was never on
 * chain at any instant. Only `eth_getLogs` stays live, because its `toBlock` moves - so the
 * trade feed keeps ticking beside a frozen price, which reads as a quiet market rather than
 * as an outage.
 *
 * `no-store` is the whole fix: it sets `curRevalidate = 0`, so nothing is keyed and nothing
 * is written. Deduplication of RPC traffic is `swrCache`'s job (lib/server/cache.ts), and
 * that is in-process, AHEAD of the transport, so it is untouched: a hit there never reaches
 * this fetch at all. Measured on a token page, one process: 13 requests, then 0, then 0.
 * The entire cost is 9 requests on a COLD process (4 -> 13), once, and those 9 requests are
 * precisely the reads the Data Cache was answering off a year-old file.
 *
 * `contracts/script/prove-stale.mjs` measures all of it - the entries on disk under both
 * runtimes, a reader following a changed reserve, and the cost.
 */
const RPC_FETCH = { fetchOptions: { cache: "no-store" } } as const;

/** Public read endpoints tried after a chain's configured one refuses (see clientsFor). */
export const READ_FALLBACKS: Record<string, string[]> = {
  // Measured 2026-10-26: Tenderly 59 ms (full history), Blockdaemon 64 ms (prunes old blocks), arc.io 81 ms.
  "arc-mainnet": ["https://arc.gateway.tenderly.co", "https://rpc.blockdaemon.mainnet.arc.io", "https://rpc.mainnet.arc.io"],
  // Its one configured node refusing a call used to take prices, holders and token pages with it (lib/inkpad/nodes.ts).
  "ink-mainnet": [...INK_SPARE],
};

const cache = new Map<string, ChainClients>();

/** A 20-byte hex address that is not the zero address. Local rather than imported because
 *  `lib/chains.ts` keeps its copy private and `lockRead`'s deliberately admits 0x0. A
 *  zero-address locker must read as "not configured", never as a contract to call. */
const isAddr = (a: string | undefined | null): boolean => {
  const s = (a ?? "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0+$/.test(s);
};

/** Resolve viem clients + deployed addresses for a chain key (base/robinhood/arc). */
export function clientsFor(chainKey: string | null | undefined): ChainClients {
  // STRICT on purpose: a chain key the deployment doesn't serve must 400, not silently
  // fall back to the default chain and label another network's tokens as this one's.
  // (null/undefined still means "the default chain".)
  const cfg = requireChain(chainKey);
  const cached = cache.get(cfg.key);
  if (cached) return cached;

  const rpc = serverRpcPolicy(cfg.key, cfg.rpcUrl, process.env);
  const chain = defineChain({
    id: cfg.chainId,
    name: cfg.label,
    // native coin (used for gas value formatting) - 18-dec on all supported chains' nodes
    nativeCurrency: { name: cfg.nativeSymbol, symbol: cfg.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });

  // A chain whose public RPC rate-limits per IP (`logConcurrency` set: Arc) refuses eth_call too
  // once the server's budget is spent: measured 2026-10-17 from one IP, 8 of 40 parallel
  // balanceOf calls came back -32005 and every Arc card read "Liquidity -" / "Dev -". viem retries
  // a -32005 by itself; its default ladder (3 tries, 150 ms doubling, ~1 s) ends inside the same
  // refusal window, so these chains get a longer one (4 tries, 300 ms doubling, ~4.5 s worst).
  const readOpts = cfg.logConcurrency ? { ...RPC_FETCH, retryCount: 4, retryDelay: 300 } : RPC_FETCH;
  // A second public endpoint for the same chain's READS, tried when the primary refuses (viem's
  // fallback transport). Arc on production 2026-10-17: the configured endpoint refused even
  // eth_getBalance (Portfolio: native, base and holdings all unread on every wallet) and the pool
  // reserve reads (every Arc card "Liquidity -"), while Blockdaemon's public Arc node answered 12
  // of 12 parallel calls. It keeps only recent history (a historical call is refused there and
  // falls through to the next endpoint), so it is a fallback, never the primary.
  const extra = (READ_FALLBACKS[cfg.key] ?? []).filter((u) => u !== rpc.primary);
  const readTransport = cfg.chainId === 99901 ? elysiumReadTransport(rpc.primary) : cfg.key === "ink-mainnet" ? inkNodes(rpc.primary) : extra.length
    ? fallback([http(rpc.primary, { ...RPC_FETCH, retryCount: 1, retryDelay: 300 }), ...extra.map((u) => http(u, { ...RPC_FETCH, retryCount: 2, retryDelay: 300 }))])
    : http(rpc.primary, readOpts);
  const publicClient = createPublicClient({ chain, transport: readTransport }) as PublicClient;
  const archiveClient = rpc.archive === rpc.primary ? publicClient
    : createPublicClient({ chain, transport: http(rpc.archive, readOpts) }) as PublicClient;
  const walletClient = createWalletClient({ account: devAccount, chain, transport: http(rpc.primary, RPC_FETCH) });
  // Blockscout's JSON-RPC proxy serves keyless full-history eth_getLogs (unlike the free
  // public RPCs). Use it for event scans; if the chain has no Blockscout, reuse publicClient.
  const logClient = cfg.blockscout
    ? (createPublicClient({ chain, transport: http(`${cfg.blockscout}/api/eth-rpc`, RPC_FETCH) }) as PublicClient)
    : cfg.logRpcUrl
      ? (createPublicClient({ chain, transport: cfg.key === "ink-mainnet" ? inkNodes(cfg.logRpcUrl, true) : http(cfg.logRpcUrl, RPC_FETCH) }) as PublicClient)
      : archiveClient;

  const clients: ChainClients = {
    cfg,
    viemChain: chain,
    publicClient,
    archiveClient,
    logClient,
    logFallbackClient: cfg.logRpcUrl ? (createPublicClient({ chain, transport: http(cfg.logRpcUrl, RPC_FETCH) }) as PublicClient) : publicClient,
    blockscout: cfg.blockscout,
    walletClient,
    addr: {
      launchpad: cfg.contracts.launchpad as Address,
      router: cfg.contracts.router as Address,
      weth: cfg.contracts.weth as Address,
      locker: cfg.contracts.locker as Address,
      factory: cfg.contracts.factory as Address,
      v2Launcher: isAddr(cfg.contracts.v2Launcher) ? (cfg.contracts.v2Launcher!.trim() as Address) : null,
      // Gated through the chain table's own accessor rather than read raw, so the server
      // believes a graduator on exactly the chains the create page promises one on: a
      // graduator is CONSTRUCTED against a v2 factory, so an address on a chain with no v2
      // cannot be one. The locker fallback is validated the same way the accessor does it.
      curveGraduator: curveGraduatorFor(cfg),
      curveV2Locker: isAddr(cfg.contracts.curveV2Locker) ? cfg.contracts.curveV2Locker!.trim() : "",
      legacyLaunchpads: (cfg.contracts.legacyLaunchpads ?? []).filter(isAddr).map((a) => a.trim() as Address),
    },
    feeTier: cfg.feeTier,
    baseSymbol: cfg.baseSymbol,
    nativeSymbol: cfg.nativeSymbol,
    baseDecimals: cfg.baseDecimals ?? 18,
    quotes: quotesFor(cfg),
    logStep: BigInt(cfg.logStep ?? 9000),
    fromBlock: BigInt(cfg.fromBlock ?? 0),
  };
  cache.set(cfg.key, clients);
  return clients;
}
