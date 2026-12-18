// What one deploy serves (2026-12-07 perf audit): a STARKPad-only machine (Fly) can turn off the UniPad-wide background
// work it does not serve. Every default keeps today's behaviour (the Mac self-host serves all of UniPad), so nothing
// changes until a flag is set.
//
//   STARKNET_ONLY=1           shorthand: CACHE_WARMER=starknet + TRADE_INDEXER_CHAINS=starknet + the EVM and Sui order
//                             watchers off (the Starknet watcher keeps its own STARKNET_CONDITION_WATCHER flag)
//   CACHE_WARMER=off|starknet off = no warmer (existing); starknet = only the STARKPad board + page are warmed
//   TRADE_INDEXER_CHAINS=a,b  the trade indexer reads only these chain keys (e.g. "starknet"); unset = every chain
//   CONDITION_WATCHER=off, SUI_CONDITION_WATCHER=off   (existing) the EVM / Sui order watchers
//
// Pure, no Next or "server-only" imports: instrumentation-time boot modules import it (scripts/deployScope.test.mjs).

type Env = Record<string, string | undefined>;

export const starknetOnly = (env: Env = process.env): boolean => env.STARKNET_ONLY?.trim() === "1";

/** "all" (default), "starknet" or "off". */
export function warmScope(env: Env = process.env): "all" | "starknet" | "off" {
  const v = env.CACHE_WARMER?.trim().toLowerCase();
  if (v === "off") return "off";
  if (v === "starknet" || starknetOnly(env)) return "starknet";
  return "all";
}

/** The trade indexer's chain filter: null = every chain (default). */
export function indexerChains(env: Env = process.env): Set<string> | null {
  const raw = env.TRADE_INDEXER_CHAINS?.trim();
  if (raw) {
    const list = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length) return new Set(list);
  }
  return starknetOnly(env) ? new Set(["starknet"]) : null;
}

/** Whether the indexer reads `chain` under `env` (asked per stream every 250 ms tick: the parse is memoised). */
let memo: { k: string; v: Set<string> | null } | null = null;
export function indexesChain(chain: string, env: Env = process.env): boolean {
  const k = `${env.TRADE_INDEXER_CHAINS ?? ""}|${env.STARKNET_ONLY ?? ""}`;
  if (!memo || memo.k !== k) memo = { k, v: indexerChains(env) };
  return !memo.v || memo.v.has(chain.toLowerCase());
}

/** The EVM ("live") and Sui order watchers: off on a Starknet-only deploy, or by their own existing flags. */
export function watcherOff(kind: "evm" | "sui", env: Env = process.env): boolean {
  if (starknetOnly(env)) return true;
  return (kind === "evm" ? env.CONDITION_WATCHER : env.SUI_CONDITION_WATCHER)?.trim() === "off";
}
