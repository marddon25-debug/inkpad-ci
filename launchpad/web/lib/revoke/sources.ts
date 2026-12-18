// Where the revoke app finds a wallet's approval history, per chain. Pure: no network, no browser globals.
//
// An approval scan needs every Approval / ApprovalForAll / Permit2 log whose first indexed topic is the wallet, across
// ALL contracts and the chain's whole history. Few keyless endpoints answer that, so each chain lists the ones that
// were MEASURED to (scripts/revoke-source-check.mjs plants a control: it takes real approval logs from old, middle and
// recent blocks and requires the source to return each one for its owner). A chain with no such source is shown as
// "not scanned", never as "no approvals".
//   rpc         eth_getLogs with no address filter. `maxRange` unset = the endpoint answers the whole chain in one call;
//               set = it caps the block span, so the scan is cut into spans (lib/revoke/discover.ts planSpans).
//   blockscout  the explorer's Etherscan-style logs API (1,000 logs a page). Only an instance that passed the control:
//               Polygon's and Arbitrum's answered 0 logs for a wallet with 1,896 and 6, World Chain's and Base's missed
//               the planted log, and the hosted *.blockscout.com quota is ~15 keyless calls (measured 2026-11-11).
//   etherscan   UniPad's own proxy (/api/revoke/logs) to Etherscan's V2 API; answers only when the server holds a key.
import { WITHIN_CHAINS, type BulkChain } from "@/lib/bulk/chains";
import { PROXY_CHAINS, proxyPath } from "@/lib/revoke/rpcProxy";

export type LogSource =
  | { kind: "rpc"; url: string; maxRange?: number; /** spans one visit asks this endpoint for (default: lib/revoke/logs.ts) */ budget?: number;
      /** in a browser, ask UniPad's same-origin door at this path instead of `url` (lib/revoke/rpcProxy.ts) */
      sameOrigin?: string;
      /** calls a second this endpoint accepts from one address; the span scan is paced to it */
      rps?: number }
  | { kind: "blockscout"; url: string }
  | { kind: "etherscan" };

const td = (slug: string): LogSource => ({ kind: "rpc", url: `https://${slug}.gateway.tenderly.co` });
const rpc = (url: string, maxRange?: number, budget?: number): LogSource => ({ kind: "rpc", url, ...(maxRange ? { maxRange } : {}), ...(budget ? { budget } : {}) });
const bs = (url: string): LogSource => ({ kind: "blockscout", url });
const KEYED: LogSource = { kind: "etherscan" };

/** Tried in order; the first that answers wins. Keys are lib/bulk/chains.ts chain keys. */
export const REVOKE_SOURCES: Readonly<Record<string, readonly LogSource[]>> = {
  arc: [td("arc")],
  eth: [td("mainnet"), rpc("https://rpc.mevblocker.io")],
  // Base, BNB Chain, Monad, World Chain, Sei, Cronos, XDC: no keyless endpoint returns a wallet's whole log history
  // (measured 2026-11-11: public RPCs cap the span at 100 to 10,000 blocks of 56M to 133M, thirdweb at 1,000, Tatum at
  // 5 requests a minute, Pocket answers differently per backend; Blockscout's keyless quota ran out after ~15 calls
  // and Base's missed a planted log). They get the quick check (lib/revoke/labels.ts) until the server holds a key.
  bas: [KEYED],
  arb: [td("arbitrum")],
  opt: [rpc("https://optimism.gateway.tenderly.co")],
  pol: [td("polygon")],
  ava: [td("avalanche")],
  uni: [td("unichain")],
  ink: [td("ink")],
  lna: [td("linea")],
  mantle: [td("mantle")],
  bera: [td("berachain")],
  son: [td("sonic")],
  pla: [td("plasma")],
  celo: [td("celo")],
  zksync: [td("zksync"), rpc("https://mainnet.era.zksync.io")],
  scroll: [td("scroll-mainnet"), rpc("https://rpc.scroll.io")],
  mop: [rpc("https://rpc.morph.network")],
  plu: [rpc("https://rpc.plume.org")],
  mode: [rpc("https://mainnet.mode.network")],
  abstract: [rpc("https://api.mainnet.abs.xyz")],
  // Elysium's nodes answer logs over at most 10,000 blocks at a time
  elysium: [rpc("https://elyspad-api.fly.dev/rpc", 10_000), rpc("https://elysium-node.fly.dev", 10_000)],
  cro: [KEYED],
  inj: [bs("https://blockscout.injective.network")],
  // World Chain's Blockscout MISSED the control (2 logs back, the planted one absent), so it is not a source
  wcc: [KEYED],
  // Robinhood Chain: its RPC answers 30,000 blocks a call of 111M and slows down under a long run (600 spans took
  // over 3 minutes and dropped calls, measured 2026-11-11), so one visit reads the newest 240 spans (7.2M blocks)
  // and the page says from which date
  // The RPC takes about 50 calls per 10 seconds from one address and answers the rest 429 with a doubled CORS header
  // ("*,*"), which a browser reports as "Failed to fetch" (measured 2026-11-11: 10 of every 60 calls, at any width).
  // So the scan is paced to 4 calls a second from the visitor's own address, and a call that still fails is asked
  // again through UniPad's same-origin door (lib/revoke/rpcProxy.ts), where a 429 is an answer, not a CORS error.
  robinhood: [{ kind: "rpc", url: PROXY_CHAINS.robinhood.url, maxRange: PROXY_CHAINS.robinhood.maxRange, budget: 240, rps: 4, sameOrigin: proxyPath("robinhood") }],
  hyp: [rpc("https://rpc.purroofgroup.com", 100_000)],
  bsc: [KEYED],
  mon: [KEYED],
  sei: [KEYED],
  xdc: [KEYED],
  phr: [],
};

/** The EVM chains the app covers: every EVM chain UniPad lists. */
export const REVOKE_CHAINS: readonly BulkChain[] = WITHIN_CHAINS.filter((c) => c.family === "evm");
export const sourcesFor = (chainKey: string): readonly LogSource[] => REVOKE_SOURCES[chainKey] ?? [];
/** True when the chain has at least one source that needs no key. */
export const keylessScan = (chainKey: string) => sourcesFor(chainKey).some((s) => s.kind !== "etherscan");
/** Every browser-side origin the scan may call (for a connect-src list). */
export const REVOKE_ORIGINS: readonly string[] = [...new Set(Object.values(REVOKE_SOURCES).flat().flatMap((s) => (s.kind === "etherscan" ? [] : [new URL(s.url).origin])))];
