"use client";
// What a wallet holds on Ink: its ETH and the tokens launched here (the site's own wallet read), and every other token of the
// terminal's list, which the visitor's browser asks a node for. The Portfolio page and the wallet's sheet both take it from
// here, so the two always say the same.
import { useEffect, useMemo, useRef, useState } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { HELD_MOST, heldBy, tradedHere, type Held } from "@/lib/inkpad/held";
import { openRow, type MarketRow, type PackedRow } from "@/lib/inkpad/market";
import { INK_EARLY, INK_SPARE, ownNode } from "@/lib/inkpad/nodes";
import { inkPortfolioRows, inkPrices, withOthers, type InkWallet } from "@/lib/inkpad/portfolio";
import { INKPAD } from "@/lib/inkpad/site";
import { askAt, firstNode } from "@/lib/inkpad/swap/ask";
import { UNREAD_QUOTE_USD } from "@/lib/unread";
import { useInkTokens } from "./InkToken";
import { useInkMarket } from "./useInkMarket";

const AGAIN_MS = 60_000;
/** The last reading, shared by whoever shows it. `asked`: the tokens it was about; `lost`: tokens that are no longer in the
 *  list, as their own pages know them. */
const last = { of: "", at: 0, missed: 0, asking: 0, asked: new Set<string>(), held: null as readonly Held[] | null, lost: new Map<string, MarketRow | null>() }, told = new Set<() => void>();
const tell = () => { for (const f of told) f(); };
let turn = 0;

async function read(owner: string, rows: readonly MarketRow[]): Promise<void> {
  const mine = (last.asking = ++turn), all = new Set([...tradedHere(), ...rows.map((r) => r.address.toLowerCase())]), tokens = [...all].slice(0, HELD_MOST);
  const first = firstNode(), nodes = ownNode(first) ? [first] : [INK_SPARE[0], INK_EARLY, INK_SPARE[2], INK_SPARE[1]];
  const held = await heldBy(askAt(nodes[last.missed % nodes.length], 8_000), owner, tokens).catch(() => null);
  if (mine !== last.asking) return;
  Object.assign(last, { asking: 0, at: Date.now(), missed: held ? 0 : last.missed + 1, held: held ?? last.held, asked: all });
  tell();
  const listed = new Set(rows.map((r) => r.address.toLowerCase()));
  for (const { address } of last.held ?? []) if (!listed.has(address) && !last.lost.has(address)) {
    last.lost.set(address, null);
    const r = await fetch(withBase(`/api/ink-market/${address}`), { signal: AbortSignal.timeout(12_000) }).then((x) => (x.ok ? (x.json() as Promise<{ row: PackedRow }>) : null), () => null).catch(() => null);
    if (r?.row) { last.lost.set(address, openRow(r.row)); tell(); }
  }
}

/** `held` null: not read yet. `late`: the tokens from elsewhere were asked for and did not come. */
export function useInkHeld(address: string | null | undefined): { held: ReturnType<typeof inkPortfolioRows> | null; error: boolean; late: boolean } {
  const owner = address?.toLowerCase() ?? "", [, bump] = useState(0);
  const { data, error } = usePoll<InkWallet>(owner ? withBase(`/api/wallet?chain=${encodeURIComponent(INKPAD.chainKey)}&address=${address}`) : null, { every: 20_000 });
  // the prices: the same feeds the board and the terminal show (the wallet read has balances only)
  const { tokens: feed } = useInkTokens(true), market = useInkMarket(), rows = market.rows, now = useRef(rows), ready = !!rows;
  now.current = rows;
  useEffect(() => {
    if (!owner || !ready) return;
    if (last.of !== owner) Object.assign(last, { of: owner, at: 0, missed: 0, asking: 0, held: null });
    const on = () => bump((n) => n + 1), look = () => {
      const list = now.current ?? [], wait = last.missed ? Math.min(20_000, 700 * 2 ** last.missed) : AGAIN_MS;
      if (document.visibilityState === "hidden" || last.asking) return;
      // (the list kept from the last visit is followed by today's: what is new in it is asked for at once)
      if (Date.now() - last.at >= wait || (!last.missed && list.some((r) => !last.asked.has(r.address.toLowerCase())))) void read(owner, list);
    };
    told.add(on);
    look();
    const id = window.setInterval(look, 1_000);
    return () => { told.delete(on); window.clearInterval(id); };
  }, [owner, ready]);
  const prices = useMemo(() => inkPrices(feed ?? [], UNREAD_QUOTE_USD), [feed]), by = useMemo(() => new Map((rows ?? []).map((r) => [r.address.toLowerCase(), r] as const)), [rows]);
  const others = owner && last.of === owner ? last.held : null;
  const held = data && owner ? inkPortfolioRows(withOthers(data, others, (a) => by.get(a) ?? last.lost.get(a) ?? undefined), prices) : null;
  return { held, error: !!error, late: !others && (last.missed > 0 || (!rows && !!market.error)) };
}
