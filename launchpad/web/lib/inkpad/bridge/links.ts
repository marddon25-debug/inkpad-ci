// The two sides of a transfer: what a link asks for (?from=8453:ETH&to=57073:USDC, a coin by name or by address), turning
// them round, and keeping the kind of coin when a chain changes. One side is always Ink. A wallet address is never taken
// from a link.
import { carried, chainOf, coinOf, firstCoin, INK, INK_ID, isNative, NATIVE, sameAddr, type Addr, type Chain, type Coin } from "./chains";

export interface Pair { from: number; coin: Addr; to: number; get: Addr }
/** What most visitors need first: ETH on Ink to launch and trade with. */
export const FIRST_PAIR: Pair = { from: 8453, coin: NATIVE, to: INK_ID, get: NATIVE };

const kind = (c: Coin) => (c.usd === "ETH" ? "ETH" : c.usd === "BTC" ? "BTC" : c.usd === 1 ? "USD" : c.symbol);
/** The coin of a chain that is most like this one: its own coin for a chain's own coin, the same name, the same money, else
 *  its first. */
export function twin(chain: Chain, coin: Coin | undefined): Coin {
  if (!coin || (isNative(coin.address) && isNative(firstCoin(chain).address))) return firstCoin(chain);
  const plain = (s: string) => s.replace(/^USDT0$/, "USDT");
  return chain.coins.find((c) => plain(c.symbol) === plain(coin.symbol)) ?? chain.coins.find((c) => kind(c) === kind(coin)) ?? firstCoin(chain);
}

/** A pair nobody carries (chains.ts) is never on the page: the nearest one takes its place. First another coin of the same
 *  kind, then any. `fixed`: the side whose coin was picked by hand just now, which stays if it goes anywhere at all. */
function carry(p: Pair, fixed: "from" | "to" | null): Pair {
  if (carried(p.from, p.coin, p.to, p.get)) return p;
  const swap = (side: "from" | "to", like: boolean): Pair[] => {
    const was = side === "from" ? coinOf(p.from, p.coin) : coinOf(p.to, p.get), all = chainOf(side === "from" ? p.from : p.to)?.coins ?? [];
    return all.filter((c) => !like || (was && kind(c) === kind(was))).map((c) => (side === "from" ? { ...p, coin: c.address } : { ...p, get: c.address }));
  };
  const sides = (["from", "to"] as const).filter((s) => s !== fixed);
  return [...sides.flatMap((s) => swap(s, true)), ...sides.flatMap((s) => swap(s, false))].find((x) => carried(x.from, x.coin, x.to, x.get)) ?? (fixed ? carry(p, null) : p);
}
/** The coins of a chain that go somewhere (or come from somewhere) on the other one. */
export const coinsOf = (side: "from" | "to", chainId: number, other: number): readonly Coin[] => {
  const there = chainOf(other)?.coins ?? [];
  return (chainOf(chainId)?.coins ?? []).filter((c) => there.some((o) => (side === "from" ? carried(chainId, c.address, other, o.address) : carried(other, o.address, chainId, c.address))));
};

function side(text: string | null): { chain: Chain; coin: Coin | undefined } | null {
  const [id, name] = (text ?? "").split(":"), chain = /^\d{1,9}$/.test(id) ? chainOf(Number(id)) : undefined;
  if (!chain) return null;
  return { chain, coin: chain.coins.find((c) => (name?.startsWith("0x") ? sameAddr(c.address, name) : !!name && c.symbol.toLowerCase() === name.toLowerCase())) };
}
export function pairOf(from: string | null, to: string | null): Pair {
  const f = side(from), t = side(to);
  const out = f?.chain.id === INK_ID && t?.chain.id !== INK_ID, away = out ? t : f?.chain.id === INK_ID ? null : f, ink = out ? f : t?.chain.id === INK_ID ? t : null;
  if (!away && !ink) return t && !f ? pairOf(`${INK_ID}`, to) : FIRST_PAIR;
  const chain = away?.chain ?? chainOf(FIRST_PAIR.from)!;
  const far = away?.coin ?? twin(chain, ink?.coin), near = ink?.coin ?? twin(INK, away?.coin);
  return carry(out ? { from: INK_ID, coin: near.address, to: chain.id, get: far.address } : { from: chain.id, coin: far.address, to: INK_ID, get: near.address }, null);
}
const word = (chainId: number, address: Addr) => `${chainId}:${coinOf(chainId, address)?.symbol ?? address}`;
export const linkOf = (p: Pair): { from: string; to: string } => ({ from: word(p.from, p.coin), to: word(p.to, p.get) });

export const flip = (p: Pair): Pair => carry({ from: p.to, coin: p.get, to: p.from, get: p.coin }, null);
/** Another chain (or coin) on the side that is not Ink. A coin of the same kind stays chosen on the other side. */
export function withFar(p: Pair, chainId: number, coin?: Addr): Pair {
  const chain = chainOf(chainId);
  if (!chain || chainId === INK_ID) return p;
  const out = p.from === INK_ID, was = out ? coinOf(p.to, p.get) : coinOf(p.from, p.coin), near = out ? coinOf(INK_ID, p.coin) : coinOf(INK_ID, p.get);
  const c = (coin && coinOf(chainId, coin)) || twin(chain, was);
  // (the other side follows only when it was the same kind of coin before)
  const n = was && near && kind(was) === kind(near) ? (kind(c) === kind(near) ? near : twin(INK, c)) : near ?? twin(INK, c);
  return carry(out ? { from: INK_ID, coin: n.address, to: chainId, get: c.address } : { from: chainId, coin: c.address, to: INK_ID, get: n.address }, coin ? (out ? "to" : "from") : null);
}
/** Another coin on Ink's side; the other side follows when both were the same kind and it has one. */
export function withNear(p: Pair, coin: Addr): Pair {
  const c = coinOf(INK_ID, coin), out = p.from === INK_ID, farId = out ? p.to : p.from, chain = chainOf(farId);
  if (!c || !chain) return p;
  const was = coinOf(INK_ID, out ? p.coin : p.get), far = coinOf(farId, out ? p.get : p.coin);
  const f = was && far && kind(was) === kind(far) && kind(c) !== kind(far) ? twin(chain, c) : far ?? twin(chain, c);
  return carry(out ? { ...p, coin: c.address, get: f.address } : { ...p, coin: f.address, get: c.address }, out ? "from" : "to");
}
