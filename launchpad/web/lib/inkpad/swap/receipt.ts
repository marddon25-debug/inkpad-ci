// What became of a transaction that was sent, as early as anybody can know it.
//
// Ink's own node hands out the receipt while the block is still being built: 0.3 to 0.4 s sooner than its other public nodes.
// 201 of 201 of those early receipts were the final ones, to the last event (2026-12-22). viem's wait watches for new
// blocks instead, on a line whose first node shows them a second late, and gives up at the first question that breaks: a
// phone that lost its line for two seconds was told "failed" for a trade that had landed, and pressed again.
//
// Here every node is asked on its own, the first receipt counts, and a question that breaks is only "not known yet". Three
// ends: the receipt; "it never got in" (its place was taken by another transaction of the same wallet); "not seen", after a
// long wait, which is neither yes nor no and is never shown as a failure.
// Pure but for the asking, which is handed in. Tested in scripts/inkpad-receipt.test.mjs.
import { formatTransactionReceipt, type Address, type Hex, type TransactionReceipt } from "viem";

export type Ask = (method: string, params: unknown[]) => Promise<unknown>;
export interface Witness { name: string; ask: Ask; /** the pause between two questions, at first */ everyMs: number }

/** Sent, and nobody can say yet what became of it. Never a failure: pressing again could do it twice. */
export class NotSeenYet extends Error {
  hash: Hex;
  replaced: boolean;
  constructor(hash: Hex, replaced = false) {
    super(replaced
      ? "Your wallet sent another transaction in place of this one. Look at your balance before you try again."
      : "Sent, but Ink has not confirmed it yet. Look at your balance before you try again.");
    this.name = "NotSeenYet"; this.hash = hash; this.replaced = replaced;
  }
}
export const isNotSeenYet = (e: unknown): e is NotSeenYet => (e as { name?: string } | null)?.name === "NotSeenYet";

/** It landed and was turned back: only the network's fee is gone. */
export class TurnedBack extends Error {
  hash: Hex;
  constructor(hash: Hex, what = "The transaction was turned back on Ink. Only the network fee was spent.") { super(what); this.name = "TurnedBack"; this.hash = hash; }
}

export const GIVE_UP_MS = 120_000;
/** The first seconds are asked quickly; whatever takes longer than that is not hurried by asking more often. */
export const pace = (everyMs: number, waitedMs: number): number =>
  waitedMs < 6_000 ? everyMs : waitedMs < 20_000 ? Math.max(everyMs, 400) : waitedMs < 60_000 ? Math.max(everyMs, 1_000) : Math.max(everyMs, 2_500);

export interface WaitOptions {
  giveUpMs?: number;
  /** The wallet that sent it and the number its transaction was to have: how a replaced one is told from a slow one. The
   *  number may still be on its way (null: nobody said); the receipt is not kept waiting for it. */
  from?: Address; nonce?: number | Promise<number | null>;
  now?: () => number; pause?: (ms: number) => Promise<void>;
}

export function firstReceipt(hash: Hex, witnesses: readonly Witness[], o: WaitOptions = {}): Promise<TransactionReceipt> {
  const now = o.now ?? Date.now, pause = o.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const began = now(), giveUp = o.giveUpMs ?? GIVE_UP_MS;
  return new Promise((yes, no) => {
    let over = false;
    const end = (f: () => void) => { if (!over) { over = true; f(); } };
    const watch = async (w: Witness) => {
      let broke = 0;
      while (!over) {
        let r: unknown = null;
        try { r = await w.ask("eth_getTransactionReceipt", [hash]); broke = 0; } catch { broke++; }
        if (over) return;
        const got = r as { status?: string; transactionHash?: string; blockNumber?: string } | null;
        // (a receipt without its verdict, or of something else, says nothing)
        if (got && (got.status === "0x1" || got.status === "0x0") && got.blockNumber && String(got.transactionHash).toLowerCase() === hash.toLowerCase()) {
          return end(() => yes(formatTransactionReceipt(got as never)));
        }
        const waited = now() - began;
        if (waited >= giveUp) return end(() => no(new NotSeenYet(hash)));
        // (a node that broke is given room, and asked again: the line comes back)
        await pause(broke ? Math.min(2_000, Math.max(w.everyMs, 250 * 2 ** Math.min(broke, 3))) : pace(w.everyMs, waited));
      }
    };
    for (const w of witnesses) void watch(w);
    if (o.from && o.nonce !== undefined) void (async () => {
      const nonce = await o.nonce;
      if (typeof nonce !== "number") return;
      // its number was used and it has no receipt, seen twice a while apart: something else of this wallet went in its place
      let used = 0;
      for (await pause(5_000); !over; await pause(4_000)) {
        for (const w of witnesses) {
          const n = await w.ask("eth_getTransactionCount", [o.from, "latest"]).catch(() => null);
          if (typeof n !== "string") continue;
          used = Number(n) > nonce ? used + 1 : 0;
          break;
        }
        if (used >= 3) end(() => no(new NotSeenYet(hash, true)));
      }
    })();
  });
}

/** Smart accounts: their transactions are carried by somebody else, and the entry point says for each whether it did its work. */
const CARRIED = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f"; // UserOperationEvent(hash, sender, paymaster, nonce, success, …)
/** An address as an event carries it. */
export const word = (a: string): Hex => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;
/** What the transaction did for this wallet, when the receipt does not name the wallet itself: "no" when the entry point says
 *  that its part failed, or when no event in it speaks of the wallet at all. */
export function carriedFor(receipt: Pick<TransactionReceipt, "logs">, owner: Address): boolean {
  const me = word(owner);
  let named = false;
  for (const l of receipt.logs) {
    const topics = l.topics as readonly string[];
    if (topics[0] === CARRIED) { if (topics[2]?.toLowerCase() === me && BigInt(`0x${l.data.slice(66, 130) || "0"}`) === 0n) return false; }
    else if (topics.slice(1).some((t) => t.toLowerCase() === me)) named = true;
  }
  return named;
}

/** Whether what landed is what was asked for. The plain case: this wallet called this contract. A smart account's transaction
 *  is carried by somebody else (the receipt names the carrier), and there its events say whether it did its work. `did`: what
 *  they must show besides. */
export function landed(receipt: TransactionReceipt, hash: Hex, owner: Address, target: Address, did: (r: TransactionReceipt) => boolean = () => true, turnedBack?: string): void {
  if (receipt.status !== "success") throw new TurnedBack(hash, turnedBack);
  if (receipt.from?.toLowerCase() === owner.toLowerCase() && receipt.to?.toLowerCase() === target.toLowerCase()) return;
  if (!carriedFor(receipt, owner) || !did(receipt)) throw new TurnedBack(hash, "Your wallet's transaction landed, but what you asked for did not happen in it. Look at your balance before you try again.");
}

export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** The tokens a wallet got and gave in one transaction, from the transaction's own events. */
export function moved(receipt: Pick<TransactionReceipt, "logs">, token: Address, who: Address): { got: bigint; gave: bigint } {
  let got = 0n, gave = 0n;
  const me = word(who);
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== token.toLowerCase() || l.topics[0] !== TRANSFER || l.topics.length < 3) continue;
    const n = /^0x[0-9a-fA-F]{64}/.test(l.data) ? BigInt(l.data.slice(0, 66)) : 0n;
    if (l.topics[2]?.toLowerCase() === me) got += n;
    if (l.topics[1]?.toLowerCase() === me) gave += n;
  }
  return { got, gave };
}
