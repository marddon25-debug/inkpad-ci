"use client";
// The creator tax of a token's buys: the pool keeps it until somebody asks for it. Shows what waits and for whom, and brings it to
// them with one confirmation. The tax of sales is paid to them in the same moment, and what of it is not in their ETH yet is shown
// and brought there as well (lib/inkpad/bringEth.ts). Nothing waits: nothing is shown, but to the one who launched it. What waits for
// a launch that shares its tax is on its rewards card.
import { useCallback, useEffect, useRef, useState } from "react";
import { shortAddr, fmtWei } from "@/lib/format";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { inkPaidAsEth, inkPaysTwice, isEthToken } from "@/lib/inkpad/bringEth";
import { inkCollect, inkPayOut, inkTaxed, inkTaxWaiting, type InkWaiting } from "@/lib/inkpad/taxes";
import { moved } from "@/lib/inkpad/swap/receipt";
import { tellPlan } from "@/lib/inkpad/tradeStep";
import { inkUnwrapAmount } from "@/lib/inkpad/unwrap";
import { inkAddressUrl, inkChain } from "./inkChain";
import { InkPressNote } from "./InkPressNote";
import { InkUnwrap, useInkEthLeft } from "./InkUnwrap";
import { useInkPress } from "./useInkPress";

const same = (a: string | undefined, b: string | null) => !!a && a.toLowerCase() === b?.toLowerCase();

/** `tick`: any number that changes when a trade has landed: it is looked at again. `own`: this wallet launched the token, and its
 *  tools lead here. */
export function InkCreatorTax({ token, symbol, quoteSymbol, quoteDecimals = 18, tick = 0, own = false, onDone }: { token: string; symbol: string; quoteSymbol: string; quoteDecimals?: number; tick?: number; own?: boolean; onDone?: () => void }) {
  const cfg = inkChain(), p = useInkPress(), me = p.me;
  const [read, setRows] = useState<InkWaiting[] | null>(null), rows = read ?? []; // (null: nobody has answered yet)
  const turn = useRef(0), paid = useRef(false); // (`paid`: something came to this wallet from here, on this visit)
  const eth = useInkEthLeft(own || paid.current ? me : undefined, tick), waits = inkUnwrapAmount(eth.left) > 0n;
  /** (the rewards contract's part is not here: its own card collects it) */
  const look = useCallback(async (who?: string) => {
    const t = cfg ? await inkTaxed(cfg, token) : null;
    return { t, rows: t ? (await inkTaxWaiting(t, who)).filter((r) => !same(r.to, t.vault)) : [] };
  }, [cfg, token]);
  const load = useCallback(async () => {
    const n = ++turn.current;
    try { const now = await look(me); if (n === turn.current) setRows(now.rows); } catch { /* no node answered: what was there stays */ }
  }, [look, me]);
  useEffect(() => { void load(); const stop = visiblePoll(load, 15_000); return () => { stop(); turn.current++; }; }, [load, tick]);
  if (!cfg || (!rows.length && !(own && read) && !waits && !p.busy && !p.error && !p.done)) return null; // (what is on its way or went wrong is still said)

  const what = (r: Pick<InkWaiting, "token" | "coin">) => [...(r.token > 0n ? [fmtWei(r.token, 18, symbol)] : []), ...(r.coin > 0n ? [fmtWei(r.coin, quoteDecimals, quoteSymbol)] : [])];
  const collect = (to: string) => p.press(to, async (owner, tell) => {
    const { t, rows: now } = await look(owner), r = now.find((x) => same(x.to, to));
    if (!t || !r) throw new Error("Nothing is waiting any more.");
    const mine = same(owner, r.to);
    if (mine && inkPaysTwice(t.coin, r.coin)) tellPlan(["trade", "unwrap"]);
    const { hash, receipt } = await inkPayOut(owner, inkCollect(t, r), tell);
    const coin = moved(receipt, t.coin, r.to).got, came = what({ token: moved(receipt, t.token, r.to).got, coin });
    if (!came.length) throw new Error("Nothing was paid out. It is still there.");
    setRows((x) => (x ?? []).filter((y) => !same(y.to, r.to)));
    paid.current ||= mine && isEthToken(t.coin);
    return { hash, text: `${mine ? "Collected" : "Paid out"} ${came.join(" and ")}.${mine ? await inkPaidAsEth(owner, t.coin, coin, tell) : ""}` };
  }).then(async () => { eth.again(); await load(); onDone?.(); });
  return (
    <section className="card space-y-3 p-5" aria-label="Creator tax" data-ink-creator-tax>
      <h2 className="text-[15px] font-semibold text-fg">Creator tax to collect</h2>
      {rows.map((r) => {
        const mine = same(me, r.to), url = inkAddressUrl(cfg, r.to);
        return (
          <div key={r.to} className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              {what(r).map((x) => <span key={x} className="num block text-[15px] font-semibold text-fg" data-ink-creator-tax-waiting>{x}</span>)}
              <span className="block text-[12px] text-mut">{mine ? "For you" : <>For <a href={url} target="_blank" rel="noopener noreferrer" className="tap num hover:text-acc">{shortAddr(r.to)}</a></>}</span>
            </div>
            {me ? <button type="button" disabled={!!p.busy} onClick={() => void collect(r.to)} className={`${mine ? "btn-primary" : "btn-ghost"} min-h-[44px] !px-5 !text-[13.5px]`} data-ink-creator-tax-collect={r.to}>{p.busy === r.to ? p.says : mine ? "Collect" : "Pay it out"}</button> : null}
          </div>
        );
      })}
      {rows.length || waits || p.busy || p.done ? null : <p className="text-[13px] text-mut" data-ink-creator-tax-none>Nothing is waiting right now.</p>}
      <InkPressNote p={p} />
      {p.busy ? null : <InkUnwrap held={eth.left} again={eth.again} />}
    </section>
  );
}
