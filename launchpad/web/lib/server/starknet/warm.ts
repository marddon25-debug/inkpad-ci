import "server-only";
import { after } from "next/server";
import { kvLoad, kvSave } from "../kv";
import { terminalFor } from "../terminal";
import { starknetCandles } from "./chart";

/**
 * Keeps the board's token pages warm: every few minutes (at most, across every server, through
 * the shared store) the most-visited tokens' pages and 15m charts are rebuilt behind a board
 * read, so a visitor clicking one is served a copy minutes old at most instead of waiting on a
 * fresh chain read. Visitor traffic is the clock: no traffic, no reads.
 */
const EVERY_MS = 600_000;
const MAX_TOKENS = 5;
let lastHere = 0;

export function warmBoard(tokens: string[]) {
  if (Date.now() - lastHere < EVERY_MS) return;
  lastHere = Date.now();
  const job = async () => {
    const at = await kvLoad<number>("starknet:warm:at", 0).catch(() => 0);
    if (Date.now() - (Number(at) || 0) < EVERY_MS) return;
    await kvSave("starknet:warm:at", Date.now()).catch(() => {});
    const list = [...new Set(tokens)].slice(0, MAX_TOKENS);
    // Two at a time: public nodes rate-limit, and visitors' own reads come first.
    for (let i = 0; i < list.length; i += 2) {
      await Promise.all(list.slice(i, i + 2).map(async (t) => {
        await terminalFor("starknet", t).catch(() => {});
        await starknetCandles(t, "15m").catch(() => {});
      }));
    }
  };
  try {
    after(job);
  } catch {
    void job().catch(() => {});
  }
}
