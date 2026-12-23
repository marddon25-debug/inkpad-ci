// The token's tape exactly as /api/token/<a>/trades answers it (no `since`): a multi-chain copy reads its home token, the
// trade store first (chain read when the store did not open), remote fills merged in. Shared with the candles route so
// candles and tape are folded from the same trades (lib/server/tokenCandles.ts).
import { getTrades, tradesUnread, type Trade } from "./read";
import { isMoveChain, moveTrades } from "./moveRead";
import { CHAINS } from "@/lib/chains";
import { remoteFillsSettled, withRemoteFills } from "./remoteFills";
import { homeOfCopy } from "@/lib/multichain/oraclePools";
import { storeReady } from "./tradeStore";
import { padTrades } from "./tradeIndexer";
import type { TradeHistory } from "@/lib/tradeHistory";

export interface Tape { chain: string; address: string; trades: Trade[]; syncing?: boolean; history?: TradeHistory; settled: boolean }

export function tapeTarget(chain: string, address: string): { chain: string; address: string; homeId: number | undefined } {
  const copyOf = homeOfCopy(CHAINS.find((c) => c.key === chain)?.chainId ?? -1, address);
  const homeKey = copyOf ? CHAINS.find((c) => c.chainId === copyOf.home)?.key : null;
  if (copyOf && homeKey) { chain = homeKey; address = copyOf.homeToken; }
  return { chain, address, homeId: CHAINS.find((c) => c.key === chain)?.chainId };
}

export async function tokenTape(chainIn: string, addressIn: string): Promise<Tape> {
  const { chain, address, homeId } = tapeTarget(chainIn, addressIn);
  if (chain !== "ink-mainnet" && storeReady()) { // (Ink's one source is the pad's history: read.ts getTrades)
    const a = padTrades(chain, address, null);
    const trades = await withRemoteFills(homeId, address, a.trades);
    return { chain, address, trades, syncing: a.syncing, history: a.history, settled: !a.syncing && remoteFillsSettled(homeId, address) };
  }
  if (isMoveChain(chain)) return { chain, address, trades: await moveTrades(chain, address), settled: true };
  const tape = await getTrades(chain, address);
  // A scan that failed is not an empty history (the trades route says the same): folded into candles it drew an empty chart,
  // and that was kept.
  if (tape.length === 0 && tradesUnread(chain, address)) throw Object.assign(new Error("The trade history could not be read just now."), { status: 503, expose: true });
  return { chain, address, trades: await withRemoteFills(homeId, address, tape), settled: true };
}
