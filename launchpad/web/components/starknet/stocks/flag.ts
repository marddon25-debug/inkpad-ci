// The Stocks tab's switch as the /starknet page reads it: the same rule as ./gate.ts (NEXT_PUBLIC_STARKNET_STOCKS_B=1
// AND a fully filled lib/starknet/stockRouteB.json), written WITHOUT importing lib/starknet/stockRouteB.ts, so
// Discover's first load carries none of the route's code (viem/starknet encoders, ABIs). The tab itself loads lazily
// and re-reads the full gate. scripts/starknet-stocks-b-ui.test.mjs pins that this and gate.ts agree on every fixture.
import CONFIG_JSON from "@/lib/starknet/stockRouteB.json";
import { isVirtualHost } from "@/lib/starknet/virtualHost";

const FELT_BOUND = 2n ** 251n; // lib/starknet/stockRouteB.ts FELT_BOUND (a contract address is below 2^251)
const isAddr = (a: unknown) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const isFelt = (a: unknown) => typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) > 0n && BigInt(a) < FELT_BOUND;
const isFee = (v: unknown) => typeof v === "string" && /^\d{1,9}$/.test(v);
type Obj = Record<string, unknown>;
/** lib/starknet/stockRouteB.ts LS_DEPOSITORY_RH: the boxes pay through Layerswap's own Robinhood Depository only. */
const LS_DEPOSITORY_RH = "0xe226e4825cb215abafad98fdd400583eab6a594f";

/** true only when the flag is "1" and every field parseRouteBConfig requires is present and well formed. */
export function stocksBShown(flag: string | undefined, json: unknown): boolean {
  if ((flag ?? "").trim() !== "1") return false;
  const c = (json ?? {}) as Obj;
  if (!["route", "buyImpl", "sellImpl", "homeImpl", "ism", "lsDepository"].every((k) => isAddr(c[k]))) return false;
  if ((c.lsDepository as string).toLowerCase() !== LS_DEPOSITORY_RH) return false;
  const u = (c.usdg ?? {}) as Obj;
  if (!isAddr(u.router) || !isFelt(u.sToken) || !isFelt(c.zeroFeeHook)) return false;
  const kf = (c.keeperFee ?? {}) as Obj;
  if (!isFee(kf.buy) || !isFee(kf.sell)) return false;
  // (absent = the deploy kit's 50, as parseRouteBConfig reads it; the real fee comes from the chain)
  const feeBps = c.feeBps === undefined || c.feeBps === null ? 50 : Number(c.feeBps);
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 100) return false;
  const venues = (c.venues ?? {}) as Obj;
  if (!Number.isInteger(venues.kyber)) return false;
  // KyberSwap is the only venue: a config naming another one is refused (parseRouteBConfig does the same)
  if (Object.keys(venues).some((k) => k !== "kyber" && venues[k] !== null && venues[k] !== undefined)) return false;
  const stocks = Object.values((c.stocks ?? {}) as Record<string, Obj>);
  if (!stocks.length) return false;
  return stocks.every((s0) => {
    const s = s0 ?? {};
    return isAddr(s.token) && isAddr(s.router) && isFelt(s.sToken) && typeof s.name === "string" && typeof s.symbol === "string" && Number.isInteger(s.decimals);
  });
}

// (written out in full: Next inlines NEXT_PUBLIC_ values only for the literal process.env.NAME)
export const STOCKS_B_ON: boolean = stocksBShown(process.env.NEXT_PUBLIC_STARKNET_STOCKS_B, CONFIG_JSON);

/** The hosts that may show the S- stocks (owner: within starkpad.fun only, never on another site's host, even one that
 *  serves STARKPad's pages): starkpad.fun itself, plus localhost for development (lib/starknet/virtualHost.ts, the same
 *  list that may offer the STARKPad account). www.starkpad.fun redirects to the apex in next.config.js. */
export const stocksBHost = (host: string | null | undefined): boolean => isVirtualHost(host ?? "");
