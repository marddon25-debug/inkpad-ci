// Buying on Ink with what a wallet holds on another chain: Relay carries it over, one confirmation there. Which coin to
// offer, and how much of it can be spent. Pure; tested in scripts/inkpad-funds.test.mjs.
import { NATIVE_EVM, originKey, type RelayOrigin } from "@/lib/relayBuy";

/** originKey -> what is held, in the coin's smallest unit. A coin that did not read is not in it. */
export type Funds = ReadonlyMap<string, bigint>;

const isEth = (o: RelayOrigin) => o.symbol === "ETH" && o.currency === NATIVE_EVM;
/** ETH that has to stay on the paying chain for that chain's own fee. */
const roomOn = (chainId: number): bigint => (chainId === 1 ? 4n * 10n ** 14n : 3n * 10n ** 13n);
/** `usd` dollars in wei of ETH. */
const wei = (usd: number, ethUsd: number): bigint => (ethUsd > 0 && Number.isFinite(usd / ethUsd) ? BigInt(Math.round((usd / ethUsd) * 1e9)) * 10n ** 9n : 0n);

/** `percent` of what is held there, as the ETH it buys with on Ink. Relay's own cost comes on top of that amount, so the
 *  most is what is held less the paying chain's fee and Relay's cost: asked for $1.50 to $730 on 2026-12-22 it was about
 *  2.5 cents and 0.11% in ETH, up to 0.5% in USDC; twice that is left over here. 0 when nothing can be spent. */
export function payable(o: RelayOrigin, held: bigint, percent: number, ethUsd: number): bigint {
  const eth = isEth(o), room = eth ? roomOn(o.chainId) : 0n;
  const free = eth ? (held > room ? held - room : 0n) : o.symbol === "USDC" ? wei(Number(held) / 10 ** o.decimals, ethUsd) : 0n;
  const flat = wei(0.05, ethUsd) || 3n * 10n ** 13n, most = (free * (eth ? 997n : 990n)) / 1000n - flat, part = (free * BigInt(percent)) / 100n;
  const out = part < most ? part : most;
  return out > 0n ? out : 0n;
}

/** Where the money is, first: the coins held, the largest value on top; then what did not read; then the empty ones. */
export function byMoney(origins: readonly RelayOrigin[], funds: Funds, ethUsd: number): RelayOrigin[] {
  const worth = (o: RelayOrigin) => { const h = funds.get(originKey(o)); return h === undefined ? 0 : h === 0n ? -1 : Number(h) / 10 ** o.decimals * (isEth(o) ? ethUsd || 3000 : 1); };
  return origins.map((o, i) => ({ o, i, w: worth(o) })).sort((a, b) => b.w - a.w || a.i - b.i).map((x) => x.o);
}

/** ETH on Ink does not reach: the coin elsewhere that buys the most, when it covers `need` (wei; 0 = nothing typed yet) and
 *  is worth a trade at all. USDC only where the same wallet has ETH for that chain's fee. */
export function payFrom(origins: readonly RelayOrigin[], funds: Funds, need: bigint, ethUsd: number): RelayOrigin | null {
  const least = 2n * 10n ** 14n;
  let best: { o: RelayOrigin; most: bigint } | null = null;
  for (const o of origins) {
    const most = payable(o, funds.get(originKey(o)) ?? 0n, 100, ethUsd);
    if (most < (need > least ? need : least)) continue;
    if (!isEth(o) && (funds.get(originKey({ chainId: o.chainId, currency: NATIVE_EVM })) ?? 0n) < roomOn(o.chainId)) continue;
    if (!best || most > best.most) best = { o, most };
  }
  return best?.o ?? null;
}
