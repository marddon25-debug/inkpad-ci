import "server-only";
import { STRK } from "../../starknet/constants";
import { FEATURED_TOKENS, externalTokens } from "./external";
import { snBackground } from "./rpc";
import { planSwap } from "./swap";

/**
 * Keeps the swap planner warm: a quote-only plan for $STARKPAD and the 5 busiest board tokens shortly after boot, then
 * every 4 minutes. The first quote after a restart measured 4-9 s (token metadata, pool lists, venues all cold);
 * warm ones 0.5-0.8 s. Read-only: quoteOnly plans are never simulated or sent, the taker is a public address.
 */
const TAKER = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5"; // STARKPad's public fee recipient
const EVERY_MS = 4 * 60_000;
let started = false;

export async function warmQuotes(): Promise<{ token: string; ms: number; ok: boolean }[]> {
  const top = await externalTokens().catch(() => []);
  const busy = [...top].sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)).slice(0, 5).map((t) => t.token);
  const list = [...new Set([...FEATURED_TOKENS, ...busy].filter(Boolean).map((a) => a.toLowerCase()))];
  const out: { token: string; ms: number; ok: boolean }[] = [];
  for (const token of list) {
    const t0 = Date.now();
    const ok = await planSwap({ taker: TAKER, sell: STRK.address, buy: token, amount: "10", quoteOnly: true }).then(() => true, () => false);
    out.push({ token, ms: Date.now() - t0, ok });
  }
  return out;
}

export function bootQuoteWarm(): void {
  if (started || process.env.STARKNET_QUOTE_WARM === "0") return;
  started = true;
  const run = () => void snBackground(() => warmQuotes()).catch(() => {});
  setTimeout(run, 8_000).unref?.();
  setInterval(run, EVERY_MS).unref?.();
}
