"use client";
// The window where a network or a coin is picked. For the side the money leaves from, what the wallet holds comes first,
// worth the most on top: most people only tap that. Picking a network keeps the kind of coin. Opens like the site's wallet
// window (same material, same gestures).
import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Check, Close } from "@/components/icons";
import { ChainLogo } from "@/components/ChainLogo";
import { chainOf, CHAINS, INK, OTHERS, sameAddr, type Addr, type Chain, type Coin } from "@/lib/inkpad/bridge/chains";
import { coinsOf } from "@/lib/inkpad/bridge/links";
import { amount, usd, worth } from "@/lib/inkpad/bridge/show";
import { mountWet } from "@/lib/inkpad/motion/ui";
import { holdWindow, mountPull } from "@/lib/inkpad/motion/window";
import { useHeld, usePrices } from "./hooks";
import { CoinMark, Net, OnNet } from "./parts";

const ALL = CHAINS.map((c) => c.id);
const NAME: Record<string, string> = { ETH: "Ether", WETH: "Wrapped ETH", USDC: "USD Coin", USDT: "Tether dollar", USDT0: "Tether dollar", USDG: "Global Dollar", kBTC: "Kraken Bitcoin", POL: "Polygon", BNB: "BNB", AVAX: "Avalanche", MON: "Monad", HYPE: "Hyperliquid" };
/** Dust is not offered: a tenth of a cent. */
const LEAST = 0.001;

export function Pick({ side, what, chainId, other, coin, owner, onNet, onCoin, onSolana, onClose }: {
  side: "from" | "to"; what: "net" | "coin"; chainId: number; /** the network on the other side */ other: number; coin: Addr;
  owner: Addr | null;
  onNet: (chainId: number) => void; onCoin: (chainId: number, coin: Addr) => void; onSolana: () => void; onClose: () => void;
}) {
  const nets = what === "net", chain = chainOf(chainId) ?? INK, wide = nets && side === "from";
  const held = useHeld(owner, wide ? ALL : [chainId]), prices = usePrices(wide ? ALL : [chainId], ["BTC"]);
  const panel = useRef<HTMLDivElement>(null), top = useRef<HTMLDivElement>(null), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const shut = () => close.current(), free = holdWindow(el, shut), wet = mountWet(el), pull = top.current ? mountPull(top.current, el, shut) : () => {};
    return () => { pull(); wet(); free(); };
  }, []);
  const value = (c: Chain, x: Coin) => { const h = held.of(c.id, x.address); return h === null ? null : worth(x, h, prices); };
  // what can be sent, the most valuable first (only where a price says that it is something)
  const mine = useMemo(() => (!wide || !owner ? [] : OTHERS.flatMap((c) => c.coins.map((x) => ({ c, x, v: value(c, x) ?? 0 }))).filter((r) => r.v > LEAST).sort((a, b) => b.v - a.v).slice(0, 4)), [wide, owner, held, prices]); // eslint-disable-line react-hooks/exhaustive-deps
  const row = (c: Chain, x: Coin) => {
    const h = held.of(c.id, x.address), v = value(c, x), on = c.id === chainId && sameAddr(x.address, coin);
    return (
      <li key={`${c.id}${x.address}`}>
        <button type="button" className="lq-wal-row ib-coin" aria-pressed={on} onClick={() => onCoin(c.id, x.address)} data-coin={`${c.id}:${x.symbol}`}>
          {nets ? <OnNet chainId={c.id} coin={x.address} size={42} /> : <CoinMark coin={x} size={42} />}
          <span><b>{x.symbol}</b><small>{nets ? `on ${c.name}` : NAME[x.symbol] ?? c.name}</small></span>
          <span className="ib-held">{on ? <Check size={16} aria-hidden /> : null}{owner ? <span><b className="lq-num">{amount(h, x.decimals)}</b>{h && v !== null ? <small>{usd(v)}</small> : null}</span> : null}</span>
        </button>
      </li>
    );
  };
  const title = nets ? (side === "from" ? "Send from" : "Send to") : `Coin on ${chain.name}`;
  return createPortal(
    <div className="lq lq-wal" data-ink-bridge="pick">
      <div className="lq-wal-veil" onClick={onClose} aria-hidden />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="lq-wal-in ib-window" data-at="mid">
        <div ref={top} className="lq-wal-top f-lit ib-window-top" data-wet="4">
          <i className="lq-wal-grip" aria-hidden />
          <button type="button" onClick={onClose} aria-label="Close" className="lq-wal-x"><Close size={17} /></button>
          <h2 className="lq-h3">{title}</h2>
        </div>
        <div className="lq-wal-body">
          {nets ? (
            <>
              {mine.length ? <><h3 className="ib-h">In your wallet</h3><ul>{mine.map((r) => row(r.c, r.x))}</ul><h3 className="ib-h">Networks</h3></> : null}
              <div className="ib-nets" role="group" aria-label="Networks">
                {OTHERS.map((c) => <button key={c.id} type="button" aria-pressed={c.id === chainId} onClick={() => onNet(c.id)} data-net={c.id}><Net id={c.id} size={26} /><span>{c.name}</span></button>)}
                <button type="button" aria-pressed={false} onClick={onSolana} data-net="solana"><span className="ib-net" style={{ width: 26, height: 26 }}><ChainLogo bare chainKey="solana-mainnet" label="Solana" size={26} /></span><span>Solana</span></button>
              </div>
            </>
          ) : <ul data-coins={chain.id}>{coinsOf(side, chain.id, other).map((x) => row(chain, x))}</ul>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
