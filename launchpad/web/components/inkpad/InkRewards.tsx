"use client";
// The rewards of a token whose creator shares its tax: how it is shared, what is there for this wallet, and what waits. A claim
// brings everything that waits along by itself (lib/inkpad/taxes.ts), so what it says is what it pays, whether or not anybody has
// shared it out before. The part in ETH goes on into the wallet's ETH in the same press (lib/inkpad/bringEth.ts). Shown for INK
// Launcher by components/RewardsPanel.tsx.
import { useCallback, useEffect, useRef, useState } from "react";
import { getAddress, type Address } from "viem";
import { SplitBar } from "@/components/ui";
import { fmtWei } from "@/lib/format";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { inkPaidAsEth, inkPaysTwice, isEthToken } from "@/lib/inkpad/bringEth";
import { inkClaim, inkPayOut, inkShareOut, inkVault, type InkVault } from "@/lib/inkpad/taxes";
import { moved } from "@/lib/inkpad/swap/receipt";
import { tellPlan } from "@/lib/inkpad/tradeStep";
import { inkChain } from "./inkChain";
import { InkPressNote } from "./InkPressNote";
import { InkShareBuys } from "./InkShareBuys";
import { InkUnwrap, useInkEthLeft } from "./InkUnwrap";
import { useInkPress } from "./useInkPress";

const FACT = "num mt-0.5 font-semibold text-fg";

export function InkRewards({ vault, quoteSymbol, quoteDecimals = 18, onDone }: { vault: string; quoteSymbol: string; quoteDecimals?: number; onDone?: () => void }) {
  const cfg = inkChain(), p = useInkPress(), me = p.me;
  const [r, setR] = useState<InkVault | null>(null);
  const turn = useRef(0), again = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), paid = useRef(false); // (`paid`: something came to this wallet from here, on this visit)
  const eth = useInkEthLeft(paid.current || (me && r?.creator.toLowerCase() === me.toLowerCase() && isEthToken(r.coin)) ? me : undefined);
  const load = useCallback(async (): Promise<void> => {
    if (!cfg) return;
    clearTimeout(again.current);
    const n = ++turn.current;
    try { const now = await inkVault(cfg, getAddress(vault), me); if (n === turn.current) setR(now); }
    catch { if (n === turn.current) again.current = setTimeout(() => void load(), 4_000); } // (the last figures stay)
  }, [cfg, vault, me]);
  useEffect(() => {
    setR((x) => (x ? { ...x, mine: null } : x)); // (another wallet's rewards are not this one's)
    void load();
    const stop = visiblePoll(load, 12_000);
    return () => { stop(); clearTimeout(again.current); turn.current++; };
  }, [load]);
  if (!cfg || !r) return null;

  const [coin, other] = [(n: bigint) => fmtWei(n, quoteDecimals, quoteSymbol), (n: bigint) => (r.second ? fmtWei(n, r.second.decimals, r.second.symbol) : "")];
  const token = (n: bigint) => fmtWei(n, 18, r.symbol);
  const list = (rows: string[]) => (rows.length ? rows.map((x) => <span key={x} className="block">{x}</span>) : coin(0n));
  const after = async () => { eth.again(); await load(); onDone?.(); };
  const claim = () => p.press("claim", async (owner, tell) => {
    const now = await inkVault(cfg, r.vault, owner);
    if (!now.mine || now.mine.coin + now.mine.second + now.mine.token === 0n) throw new Error("Nothing is waiting for this wallet any more.");
    if (inkPaysTwice(now.coin, now.mine.coin)) tellPlan(["trade", "unwrap"]);
    const { hash, receipt } = await inkPayOut(owner, inkClaim(now, owner), tell);
    const got = (a: Address) => moved(receipt, a, owner).got, c = got(now.coin), s = now.second ? got(now.second.address) : 0n;
    const t = now.second && now.second.address === now.token ? 0n : got(now.token);
    if (c + s + t === 0n) throw new Error("Nothing was paid out. Your rewards are still there.");
    setR({ ...now, waiting: { token: 0n, coin: 0n }, mine: { coin: 0n, second: 0n, token: 0n } });
    const all = [...(c > 0n ? [coin(c)] : []), ...(s > 0n ? [fmtWei(s, now.second!.decimals, now.second!.symbol)] : []), ...(t > 0n ? [token(t)] : [])];
    paid.current ||= c > 0n && isEthToken(now.coin);
    return { hash, text: `Claimed ${all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0]}.${await inkPaidAsEth(owner, now.coin, c, tell)}` };
  }).then(after);
  const shareOut = () => p.press("share-out", async (owner, tell) => {
    const now = await inkVault(cfg, r.vault, owner), calls = inkShareOut(now);
    if (!calls.length) throw new Error("Everything is shared out already.");
    if (now.creator.toLowerCase() === owner.toLowerCase() && inkPaysTwice(now.coin, (now.waiting.coin * BigInt(10_000 - now.holdersBps - now.marketingBps)) / 10_000n)) tellPlan(["trade", "unwrap"]); // (the creator's part is paid out with it)
    const { hash, receipt } = await inkPayOut(owner, calls, tell);
    // (each call stands for itself: that this one did its work is in the events it left)
    if (!receipt.logs.some((l) => l.address.toLowerCase() === now.vault.toLowerCase())) throw new Error("It could not be shared out. It is still there.");
    setR({ ...now, waiting: { token: 0n, coin: 0n } });
    const c = moved(receipt, now.coin, owner).got;
    paid.current ||= c > 0n && isEthToken(now.coin);
    return { hash, text: `Shared out.${await inkPaidAsEth(owner, now.coin, c, tell)}` };
  }).then(after);

  const { holdersBps: h, marketingBps: m } = r, waiting = [...(r.waiting.coin > 0n ? [coin(r.waiting.coin)] : []), ...(r.waiting.token > 0n ? [token(r.waiting.token)] : [])];
  const mine = r.mine ? [...(r.mine.coin > 0n ? [coin(r.mine.coin)] : []), ...(r.mine.second > 0n ? [other(r.mine.second)] : []), ...(r.mine.token > 0n ? [token(r.mine.token)] : [])] : [];
  return (
    <section className="card space-y-4 p-5" aria-label="Rewards" data-ink-rewards-card>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-fg">Rewards</h2>
        <span className="text-[11.5px] text-mut">Shares of the creator tax</span>
      </div>
      <div className="space-y-2.5">
        <SplitBar parts={[{ label: "holders", pct: h / 100, color: "#fff" }, { label: "creator", pct: (10_000 - h - m) / 100, color: "rgb(var(--acc-rgb) / 0.75)" }, { label: "marketing", pct: m / 100, color: "rgb(var(--acc2-rgb))" }].filter((x) => x.pct > 0)} />
        <p className="text-[12.5px] text-mut" data-ink-split-note>The creator can change this split at any time.</p>
        {h > 0 ? <InkShareBuys r={r} onDone={() => void after()} /> : null}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[13px]">
        {h > 0 || mine.length ? <div><dt className="text-mut">Yours</dt><dd className={FACT} data-ink-rewards-mine>{r.mine ? list(mine) : "-"}</dd></div> : null}
        <div><dt className="text-mut">Not shared out yet</dt><dd className={FACT} data-ink-rewards-waiting>{list(waiting)}</dd></div>
      </dl>
      {me ? (
        <div className="flex flex-wrap gap-2.5">
          {h > 0 || mine.length ? <button type="button" className="btn-primary min-h-[44px] flex-1 px-4" disabled={!!p.busy || !mine.length} onClick={() => void claim()} data-ink-rewards-claim>{p.busy === "claim" ? p.says : "Claim"}</button> : null}
          <button type="button" className="btn-ghost min-h-[44px] flex-1 px-4" disabled={!!p.busy || !waiting.length} onClick={() => void shareOut()} data-ink-rewards-share-out>{p.busy === "share-out" ? p.says : "Distribute"}</button>
        </div>
      ) : null}
      <InkPressNote p={p} />
      {p.busy ? null : <InkUnwrap held={eth.left} again={eth.again} />}
    </section>
  );
}
