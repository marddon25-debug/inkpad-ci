"use client";
// /token/<curve>?chain=ton-*: a UniPad TON curve. State, trades and balances come from /api/ton
// (toncenter behind a paced server queue); quotes are computed here with the contract's exact math
// (lib/ton/core.ts, pinned by scripts/ton-pad.test.mjs); trades are signed through TonConnect.
import { useCallback, useEffect, useState } from "react";
import { TonConnectButton, useTonAddress, useTonConnectUI } from "@tonconnect/ui-react";
import { WalletChainNote } from "@/components/wallet/WalletChainNote";
import { isWalletChain } from "@/lib/walletChains";
import clsx from "clsx";
import { Address } from "@ton/core";
import {
  BUY_GAS, buyBody, claimFeesBody, kCutFor, quoteBuy, quoteSell, SELL_VALUE, sellTransferBody, tonExplorer, type TonConfig,
} from "@/lib/ton/core";
import { parseTon, tonSend } from "@/lib/client/tonTx";
import { Avatar, ProgressBar } from "@/components/ui";
import { liveUsd, useNativeUsd } from "@/components/dev/devUi";
import { fmtAmount, fmtBps, fmtCompact, fmtPrice, fmtUsdCompact, shortAddr, timeAgo, unitsToInput } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { TonCreatorFees } from "@/components/fees/TonCreatorFees";

interface MarketView {
  curve: string; name: string; symbol: string; image: string | null; description: string | null;
  creator: string; minter: string; locker: string; ready: boolean; graduated: boolean; migrated: boolean;
  virtualTon: string; sold: string; tonReserve: string; tradeFeeBps: number; creatorShareBps: number; gradFeeBps: number;
  creatorFees: string; platformFees: string; platformSupply: string; price: number; mcapTon: number; progress: number; createdAt: number; lockSeconds: number;
}
interface TradeRow { trader: string; isBuy: boolean; tonAmount: string; tokenAmount: string; hash: string; at: number }

const n9 = (s: string | bigint) => Number(BigInt(s)) / 1e9;
/** The curve address in the same non-bounceable form the holders list uses. */
const curveFriendly = (a: string) => { try { const x = Address.parse(a); return x.toString({ bounceable: false, testOnly: a.startsWith("k") || a.startsWith("0") }); } catch { return a; } };
const SLIPPAGE_BPS = 300n;

export function TonMarket({ cfg, curve }: { cfg: TonConfig; curve: string }) {
  const [ui] = useTonConnectUI();
  const me = useTonAddress();
  const [m, setM] = useState<MarketView | null>(null);
  const [trades, setTrades] = useState<TradeRow[]>([]);
  const [holders, setHolders] = useState<{ owner: string; balance: string }[] | null>(null);
  const [bal, setBal] = useState<{ wallet: string; balance: string } | null>(null);
  const [err, setErr] = useState("");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const tonUsd = liveUsd(useNativeUsd("TON"));

  const read = useCallback(async () => {
    const get = (q: string) => fetch(withBase(`/api/ton?${q}&chain=${cfg.key}`), { cache: "no-store" }).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`); return j; });
    try {
      const mv = (await get(`op=market&curve=${encodeURIComponent(curve)}`)) as MarketView;
      setM(mv);
      setErr("");
      get(`op=trades&curve=${encodeURIComponent(curve)}`).then((j) => setTrades(j.trades)).catch(() => {});
      get(`op=holders&minter=${encodeURIComponent(mv.minter)}`).then((j) => setHolders(j.holders)).catch(() => {});
      if (me) get(`op=balance&minter=${encodeURIComponent(mv.minter)}&owner=${encodeURIComponent(me)}`).then(setBal).catch(() => {});
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [cfg.key, curve, me]);

  useEffect(() => {
    read();
    const t = visibleInterval(read, 5000);
    return () => clearInterval(t);
  }, [read]);

  if (!m) return <div className="glass mx-auto max-w-xl p-5 text-sm text-mut">{err || "Loading the TON market…"}</div>;

  const pos = { virtualTon: BigInt(m.virtualTon), sold: BigInt(m.sold), tonReserve: BigInt(m.tonReserve), tradeFeeBps: m.tradeFeeBps, kCut: kCutFor(cfg.curveVersion, BigInt(m.platformSupply)) };
  const amt = parseTon(amount);
  const held = bal ? BigInt(bal.balance) : 0n;
  const bq = side === "buy" && amt ? quoteBuy(pos, amt) : null;
  const sq = side === "sell" && amt ? quoteSell(pos, amt) : null;
  const sellTooMuch = side === "sell" && amt !== null && amt > held;

  async function trade() {
    setNote("");
    try {
      if (!amt || amt <= 0n) throw new Error("Enter an amount.");
      const deadline = Math.floor(Date.now() / 1000) + 300;
      if (side === "buy") {
        const q = quoteBuy(pos, amt);
        if (q.tokensOut <= 0n) throw new Error("That buy gets no tokens.");
        setBusy("Confirm in your wallet…");
        await tonSend(ui, cfg, m!.curve, amt + BUY_GAS, buyBody({ tonIn: amt, minTokensOut: (q.tokensOut * (10000n - SLIPPAGE_BPS)) / 10000n, deadline }));
        setNote(`Buying ≈ ${fmtAmount(n9(q.tokensOut), m!.symbol)}. Unused gas comes back to you.`);
      } else {
        if (!bal) throw new Error("Your balance has not loaded yet.");
        if (amt > held) throw new Error("More than you hold.");
        const q = quoteSell(pos, amt);
        setBusy("Confirm in your wallet…");
        await tonSend(ui, cfg, bal.wallet, SELL_VALUE, sellTransferBody({ amount: amt, curve: m!.curve, owner: me, minTonOut: (q.tonOut * (10000n - SLIPPAGE_BPS)) / 10000n, deadline }));
        setNote(`Selling for ≈ ${fmtAmount(n9(q.tonOut), "TON")}. If the price moves past 3% the tokens come back.`);
      }
      setAmount("");
      setTimeout(read, 4000);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function claim() {
    setNote("");
    try {
      setBusy("Confirm in your wallet…");
      await tonSend(ui, cfg, m!.curve, 50_000_000n, claimFeesBody());
      setNote("Fees sent to the creator and the platform.");
      setTimeout(read, 4000);
    } catch (e) { setNote(e instanceof Error ? e.message : String(e)); } finally { setBusy(""); }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <header className="glass flex flex-wrap items-center gap-4 p-4">
        <Avatar address={m.curve} symbol={m.symbol} size={64} logo={m.image} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-xl font-semibold">{m.name} <span className="text-mut">${m.symbol}</span></h1>
          <p className="text-xs text-mut">{cfg.label} · by <a className="underline" href={tonExplorer(cfg, m.creator)} target="_blank" rel="noreferrer">{shortAddr(m.creator)}</a> · {timeAgo(m.createdAt)} · <a className="underline" href={tonExplorer(cfg, m.minter)} target="_blank" rel="noreferrer">jetton</a></p>
          {m.description && <p className="mt-1 line-clamp-2 text-sm text-mut">{m.description}</p>}
        </div>
        {isWalletChain("ton") ? <TonConnectButton /> : <WalletChainNote className="max-w-[16rem]" />}
      </header>

      <div className="grid gap-4 md:grid-cols-[1fr_340px]">
        <section className="space-y-4">
          <div className="glass grid grid-cols-3 gap-3 p-4 text-sm">
            <div><div className="text-xs text-mut">Price</div>{fmtPrice(m.price)} TON</div>
            <div><div className="text-xs text-mut">Market cap</div>{tonUsd ? fmtUsdCompact(m.mcapTon * tonUsd) : `${fmtCompact(m.mcapTon)} TON`}</div>
            <div><div className="text-xs text-mut">In the curve</div>{fmtAmount(n9(m.tonReserve), "TON")}</div>
          </div>
          <div className="glass space-y-2 p-4 text-sm">
            <div className="flex justify-between"><span>{m.graduated ? (m.migrated ? "Graduated: trading on STON.fi" : "Graduated: moving to STON.fi") : "Bonding curve"}</span><span className="text-mut">{(m.progress * 100).toFixed(1)}%</span></div>
            <ProgressBar bps={Math.round(m.progress * 10000)} />
            <p className="text-xs text-mut">
              Fee {fmtBps(m.tradeFeeBps)} per trade ({fmtBps(m.creatorShareBps)} to the creator). At 100% the curve moves into STON.fi
              with a {fmtBps(m.gradFeeBps)} graduation fee; the LP is locked in <a className="underline" href={tonExplorer(cfg, m.locker)} target="_blank" rel="noreferrer">its locker</a> for {Math.round(m.lockSeconds / 86400) || `${Math.round(m.lockSeconds / 60)} min`}{m.lockSeconds >= 86400 ? " days" : ""}, then goes to the UniPad platform.
            </p>
          </div>
          <div className="glass p-4">
            <h2 className="mb-2 text-sm font-semibold">Trades</h2>
            {trades.length === 0 ? <p className="text-sm text-mut">No trades yet.</p> : (
              <table className="w-full text-xs">
                <tbody>
                  {trades.slice(0, 30).map((t) => (
                    <tr key={t.hash + t.trader + t.tokenAmount} className="border-t border-line">
                      <td className={clsx("py-1", t.isBuy ? "text-up" : "text-down")}>{t.isBuy ? "Buy" : "Sell"}</td>
                      <td>{fmtAmount(n9(t.tonAmount), "TON")}</td>
                      <td>{fmtAmount(n9(t.tokenAmount), m.symbol)}</td>
                      <td><a className="underline" href={tonExplorer(cfg, t.trader)} target="_blank" rel="noreferrer">{shortAddr(t.trader)}</a>{t.trader === m.creator ? " DEV" : ""}</td>
                      <td className="text-right text-mut">{timeAgo(t.at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="glass p-4">
            <h2 className="mb-2 text-sm font-semibold">Holders</h2>
            {holders === null ? <p className="text-sm text-mut">-</p> : (
              <table className="w-full text-xs">
                <tbody>
                  {holders.map((h) => {
                    const pct = Number((BigInt(h.balance) * 1_000_000n) / 1_000_000_000_000_000_000n) / 10_000;
                    const label = h.owner === curveFriendly(m.curve) ? " (bonding curve)" : h.owner === m.creator ? " DEV" : "";
                    return (
                      <tr key={h.owner} className="border-t border-line">
                        <td className="py-1"><a className="underline" href={tonExplorer(cfg, h.owner)} target="_blank" rel="noreferrer">{shortAddr(h.owner)}</a>{label}</td>
                        <td>{fmtAmount(n9(h.balance), m.symbol)}</td>
                        <td className="text-right text-mut">{pct.toFixed(2)}%</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <aside className="glass h-fit space-y-3 p-4">
          {m.graduated ? (
            <p className="text-sm">This token graduated. Trade it on <a className="underline" href={`https://app.ston.fi/swap?ft=TON&tt=${m.minter}`} target="_blank" rel="noreferrer">STON.fi</a>.</p>
          ) : !m.ready ? (
            <p className="text-sm text-mut">The curve is still being set up (a few seconds).</p>
          ) : (
            <>
              <div className="flex gap-2" role="tablist">
                {(["buy", "sell"] as const).map((s) => (
                  <button key={s} type="button" role="tab" aria-selected={side === s} onClick={() => { setSide(s); setAmount(""); }}
                    className={clsx("flex-1 rounded-lg border py-1.5 text-sm capitalize", side === s ? "border-acc text-acc" : "border-line text-mut")}>{s}</button>
                ))}
              </div>
              <label className="block text-sm">
                <span className="text-mut">{side === "buy" ? "TON to spend" : `${m.symbol} to sell`}</span>
                <input className="input mt-1 w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
              </label>
              {side === "sell" && (
                <div className="flex gap-1 text-xs">
                  {[25n, 50n, 75n, 100n].map((p) => (
                    <button key={String(p)} type="button" className="rounded border border-line px-2 py-0.5" disabled={!held} onClick={() => setAmount(unitsToInput((held * p) / 100n, 9))}>{p === 100n ? "Max" : `${p}%`}</button>
                  ))}
                  <span className="ml-auto text-mut">You hold {fmtAmount(n9(held), m.symbol)}</span>
                </div>
              )}
              {/* Always on screen: the amount and the 3% floor the trade carries (a fill past it is returned). */}
              <div className="space-y-0.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-xs" aria-live="polite" data-you-get={bq || sq ? "amount" : "empty"}>
                <div className="flex justify-between"><span className="text-mut">You get</span><span className="font-mono text-fg">{bq ? `≈ ${fmtAmount(n9(bq.tokensOut), m.symbol)}` : sq ? `≈ ${fmtAmount(n9(sq.tonOut), "TON")}` : amt ? "Getting a quote" : "Enter an amount"}</span></div>
                <div className="flex justify-between"><span className="text-mut">Min received (3% slippage)</span><span className="font-mono">{bq ? fmtAmount(n9((bq.tokensOut * 97n) / 100n), m.symbol) : sq ? fmtAmount(n9((sq.tonOut * 97n) / 100n), "TON") : "-"}</span></div>
                {bq && <p className="text-mut">Fee {fmtAmount(n9(bq.fee), "TON")} · +0.12 TON gas, mostly returned{bq.refund > 0n ? ` · fills to graduation, ${fmtAmount(n9(bq.refund), "TON")} back` : ""}</p>}
                {sq && <p className="text-mut">Fee {fmtAmount(n9(sq.fee), "TON")} · 0.2 TON gas, mostly returned</p>}
              </div>
              {sellTooMuch && <p className="text-xs text-down">More than you hold.</p>}
              <button type="button" className="btn btn-primary w-full" disabled={!!busy || !me || !amt || sellTooMuch} onClick={trade}>
                {busy || (me ? (side === "buy" ? `Buy ${m.symbol}` : `Sell ${m.symbol}`) : isWalletChain("ton") ? "Connect a TON wallet" : "Wallet connection not available on TON")}
              </button>
            </>
          )}
          {note && <p className="text-xs">{note}</p>}
          <TonCreatorFees cfg={cfg} m={m} me={me} ui={ui} tonUsd={tonUsd || null} busy={!!busy} onPublicClaim={claim} onDone={() => setTimeout(read, 4000)} />
        </aside>
      </div>
    </div>
  );
}
