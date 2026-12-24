"use client";
// Small pieces of the bridge that are seen in more than one place: logos, the coin with its network, the figures that roll.
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { RemoteImg } from "@/components/TokenAvatar";
import { chainOf, coinSeen, INK_ID, type Coin } from "@/lib/inkpad/bridge/chains";
import { INKPAD } from "@/lib/inkpad/site";

export const vars = (v: Record<string, string | number>): CSSProperties => v as CSSProperties;

/** A network's own mark. */
export function Net({ id, size = 20 }: { id: number; size?: number }) {
  const c = chainOf(id);
  return <span className="ib-net" style={{ width: size, height: size }}>{id === INK_ID
    ? <ChainLogo bare chainKey={INKPAD.chainKey} label={INKPAD.chainLabel} size={size} />
    : <ChainLogo bare provider chainKey={`relay:${id}`} chainId={id} label={c?.name ?? `Chain ${id}`} size={size} src={c?.logo} />}</span>;
}
/** A coin's logo; one that does not load shows its first letter, never another coin's mark. */
export function CoinMark({ coin, size = 36 }: { coin: Pick<Coin, "logo" | "symbol"> | undefined; size?: number }) {
  const letter = <span aria-hidden className="ib-letter" style={{ width: size, height: size, fontSize: Math.round(size * 0.46) }}>{(coin?.symbol ?? "?").replace(/[^A-Za-z]/g, "").slice(0, 1).toUpperCase() || "?"}</span>;
  return coin ? <RemoteImg src={coin.logo} alt="" size={size} sized fallback={letter} className="ib-mark" style={{ width: size, height: size }} /> : letter;
}
/** The coin with the network it is on in its corner. */
export function OnNet({ chainId, coin, size = 38 }: { chainId: number; coin: string; size?: number }) {
  return <span className="ib-on" style={{ width: size, height: size }}><CoinMark coin={coinSeen(chainId, coin)} size={size} /><Net id={chainId} size={Math.round(size * 0.46)} /></span>;
}

/** A clock that runs back: past transfers. */
export const Clock = ({ size = 17 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4.2 9.2A8.4 8.4 0 1 1 3.6 12M3.6 4.4v4.9h4.9M12 7.4V12l3.1 2" /></svg>
);

/** A label over a figure. */
export function Fact({ k, children, title }: { k: string; children: ReactNode; title?: string }) {
  return <span className="ib-fact" title={title}><small>{k}</small><b className="lq-num">{children}</b></span>;
}
/** A figure that rolls in when it changes. */
export const Roll = ({ text, className }: { text: string; className?: string }) => <span key={text} className={clsx("lq-roll", className)}>{text}</span>;

/** Two or three choices with a bead that slides to the one in force. */
export function Bead<T extends string>({ name, value, options, onChange, disabled }: { name: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div role="group" aria-label={name} className="lq-pick" style={vars({ "--n": options.length, "--at": Math.max(0, options.findIndex((o) => o[0] === value)) })}>
      {options.map(([v, label]) => <button key={v} type="button" aria-pressed={v === value} disabled={disabled} onClick={() => onChange(v)}>{label}</button>)}
    </div>
  );
}
