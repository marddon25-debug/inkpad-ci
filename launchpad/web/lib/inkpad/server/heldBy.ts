import "server-only";
// An Ink token's holders and launch time, read from Ink's own nodes (lib/inkpad/holderBook.ts says why). The log node
// answers 9,000 blocks a call at 20 calls a second and puts each block's time in its logs (measured 2026-12-22: the whole
// life of four tokens in 0.75 s, no call refused).
import { parseAbi, type Address } from "viem";
import { INKPAD } from "../site";
import { makeHolderBook, type InkHeld, type InkMove } from "../holderBook";
import { searchFirstBlock } from "../firstBlock";
import { clientsFor } from "../../server/client";
import { isRateLimitError, rateLimitBackoffMs } from "../../server/logSweep";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
interface RawLog { address: string; topics: string[]; data: string; blockNumber: string; blockTimestamp?: string | null }
const hex = (n: bigint) => `0x${n.toString(16)}`;
const who = (topic: string) => `0x${topic.slice(26)}`;

const theChain = () => clientsFor(INKPAD.chainKey);

async function firstBlock(token: string): Promise<bigint | null> {
  const c = theChain();
  const has = async (b: bigint) => { const code = await c.archiveClient.getCode({ address: token as Address, blockNumber: b }); return !!code && code !== "0x"; };
  const head = await c.archiveClient.getBlockNumber();
  // (no code now: not a token. Code at the pad's own first block: that node does not keep the past, so it cannot tell)
  const [now, then] = await Promise.all([has(head), has(c.fromBlock)]);
  return now && !then ? searchFirstBlock(c.fromBlock + 1n, head, has) : null;
}

async function moves(tokens: string[], from: bigint, to: bigint): Promise<InkMove[]> {
  const c = theChain();
  for (let n = 0; ; n++) {
    try {
      const logs = (await c.logClient.request({ method: "eth_getLogs", params: [{ address: tokens, topics: [TRANSFER], fromBlock: hex(from), toBlock: hex(to) }] } as never)) as RawLog[];
      return logs.filter((l) => l.topics.length === 3).map((l) => ({
        token: l.address, from: who(l.topics[1]), to: who(l.topics[2]), value: BigInt(l.data), block: BigInt(l.blockNumber), time: l.blockTimestamp ? Number(l.blockTimestamp) : null,
      }));
    } catch (e) {
      if (n >= (isRateLimitError(e) ? 3 : 1)) throw e;
      await new Promise((r) => setTimeout(r, rateLimitBackoffMs(n)));
    }
  }
}

let book: ReturnType<typeof makeHolderBook> | null = null;
function theBook() {
  const c = theChain();
  // (up to three blocks short of the log node's head: one of its machines may be a block behind, and answers an empty
  //  list for a block it does not have yet without a word)
  return (book ??= makeHolderBook({ floor: c.fromBlock, step: c.logStep, firstBlock, moves, head: async () => (await c.logClient.getBlockNumber({ cacheTime: 0 })) - 3n }));
}

/** Every address with a balance of the token, or null when the chain could not be read to the end. */
export const inkHeld = (token: string): Promise<InkHeld | null> => theBook().read(token);

const PAD = parseAbi(["function platformSupply() view returns (address)"]);
const SUPPLY = parseAbi(["function supplyRecipient() view returns (address)"]);
let cut: { at: number; list: string[] } | null = null;
/** The wallet the platform's share of every supply goes to: not an investor, so not a holder. */
export async function inkPlatformHolders(): Promise<string[]> {
  if (cut && Date.now() - cut.at < 3_600_000) return cut.list;
  const c = theChain();
  const share = await c.publicClient.readContract({ address: c.addr.launchpad, abi: PAD, functionName: "platformSupply" });
  const to = /^0x0+$/.test(share) ? "" : await c.publicClient.readContract({ address: share, abi: SUPPLY, functionName: "supplyRecipient" });
  cut = { at: Date.now(), list: [share, to].filter(Boolean).map((a) => a.toLowerCase()) };
  return cut.list;
}

const born = new Map<string, number>();
/** When the token was launched (unix seconds), or null when it did not read. It never changes, so it is kept.
 *  `held`: the same token's count, when the caller has it: its first transfer is the mint. */
export async function inkBornAt(tokenIn: string, held?: InkHeld | null): Promise<number | null> {
  const token = tokenIn.toLowerCase(), hit = born.get(token);
  if (hit) return hit;
  let at = held?.born.time ?? null;
  if (!at) {
    const block = held?.born.block ?? (await firstBlock(token));
    if (block === null) return null;
    at = Number((await theChain().archiveClient.getBlock({ blockNumber: block })).timestamp);
  }
  if (!(at > 0)) return null;
  if (born.size > 5_000) born.clear();
  born.set(token, at);
  return at;
}
