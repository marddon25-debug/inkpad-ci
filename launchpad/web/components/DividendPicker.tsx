"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { checkDividendToken, type DividendCheck } from "@/lib/client/exec";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Check, Info, Lock, Refresh } from "@/components/icons";

/**
 * What backs the holder dividend: a tokenised equity, or the pairing asset itself.
 *
 * Neither answer sells the launch token. V2DividendRouter skims `quoteSkimBps` off the
 * QUOTE a buy brings in and hands it to the rewards vault, which either accrues that quote
 * or converts it into the creator's asset. The token is never on the sell side of anything,
 * which is the whole reason the feature exists - so nothing in here may describe the payout
 * as coming "out of the token".
 *
 * The conversion is the part that can go wrong, and it goes wrong quietly. A tokenised
 * equity with no depth converts at a loss the creator never sees, because the loss lands on
 * a holder's claim months later. So every row carries the live cost of buying it at the
 * probe size, and an asset with no route is shown as unavailable rather than as an ugly
 * number that a creator might read as a price worth paying.
 *
 * `blocked` is the important half of the contract with the caller. A creator who has opened
 * the stock mode and not resolved a choice must NOT quietly launch with quote dividends
 * instead; the create page disables its launch button while blocked is true. `token` is only
 * ever a fully resolved address or "".
 */
export interface DividendChoice {
  /** "" = the pairing asset (default). Otherwise a resolved ERC-20 address. */
  token: string;
  /** True while the creator is mid-choice: the launch must not proceed. */
  blocked: boolean;
  /** Ticker of the chosen asset, so the caller can name it without a second lookup. */
  symbol?: string;
  /** Issuer-gated transfers: an unallowlisted holder cannot receive it. */
  permissioned?: boolean;
}

/* ─────────────────────────────────────────────────────── GET /api/backing?chain=&size= */

/** One point of the size ladder: what a conversion of `sizeBase` costs on the payable route. */
export interface BackingPoint {
  sizeBase: string;
  /** null = unknown at this size. NEVER rendered as 0 - see the module note on depth. */
  costBps: number | null;
}

/** One payout asset, priced by an actual quote at the probe size rather than a token list. */
export interface BackingAsset {
  address: string;
  symbol: string;
  name: string;
  /** Cost of buying it at the probe size, bps of the trade. null = it could not be priced. */
  costBps: number | null;
  /** False = no route, or impact bad enough that converting is a loss, not a cost. */
  available: boolean;
  /** Why it cannot be used, in words a creator can act on. */
  reason: string;
  /** Issuer allowlist on transfer. The single most common way a dividend never arrives. */
  permissioned: boolean;
  /**
   * `unpayable` is not a thin pool and must not be shown as one: it means the dividend
   * vault's swapper has no route to this asset at all, so no amount of liquidity arriving
   * anywhere else will ever make it payable. Grouped and worded separately for that reason.
   */
  band: "free" | "cheap" | "moderate" | "expensive" | "unavailable" | "unpayable" | "unknown";
  /**
   * LP DEPTH: the base-asset side of the pool the conversion would actually drive, in whole
   * units. `null` = it could not be read, and it renders as "-", never as 0. `undefined` = the
   * route is two-legged, so no single number is the depth and none is invented.
   */
  depthBase: number | null | undefined;
  /** The payable route's cost at each ladder size. This is where the cliff is visible. */
  curve: BackingPoint[];
  /** The best fill anywhere at the same size, when that is NOT the route the vault would take
   *  - i.e. depth that exists and cannot be reached. Rendered as the reason it is refused. */
  observedRoute: string;
  /**
   * THE ROUTE THE CONVERSION ACTUALLY TAKES: venue, fee tier, and the hop when there is one,
   * with BOTH venues named when the two legs are on different ones. On BNB Chain that is the
   * normal case for an equity - the deep WBNB -> USDT pool is Uniswap's while most of the
   * equities are only reachable on PancakeSwap - so a row that named one venue would be
   * describing a trade that does not happen.
   */
  route: string;
  /** Which adapter that route belongs to. The two reach different sets of assets, and the
   *  creator has to wire the right one, so it is named rather than implied. */
  adapter: "v2" | "v3" | "none" | "";
  /** What the creator must do to make that adapter their vault's swapper. */
  adapterHow: string;
  /** Grouping, so the assets most creators should pick are not buried under fifteen rows that
   *  all read 0.00%. Unknown values fall through to the bottom group rather than being
   *  promoted into one they were not measured for. */
  category: string;
}

export interface BackingQuote {
  assets: BackingAsset[];
  /** When the costs were measured on the server, ms epoch. 0 = the API did not say. */
  measuredAt: number;
  /** The trade size they were measured at, human units of the quote. */
  size: string;
  /** The venue the vault's swapper can trade on - whose depth every number here describes. */
  payableVenue: string;
  /** The cost floor the SERVER gated on, in bps. Read from the payload rather than restated
   *  here, so the sentence explaining the gate can never describe a different gate. */
  floorBps: number;
  /** False = this chain prices nothing, so the whole mode is unusable here. */
  available: boolean;
  reason: string;
}

/** At or under this the conversion is rounding, not a cost worth a creator's attention. */
const FREE_BPS = 10; // 0.10%
/** Past this an "as measured" number is a claim about the past, and it is styled as one. */
const STALE_MS = 120_000;
/** The size the ladder is read at when the payload does not say. Used for display only - the
 *  server picks the real one (one buy at this pad's skim ceiling) and reports it back. */
const FALLBACK_FLOOR_BPS = 500;

/** Cheapest first, everything unpriceable last - the order IS the recommendation. */
function byCost(a: BackingAsset, b: BackingAsset): number {
  if (a.available !== b.available) return a.available ? -1 : 1;
  if (a.available) return (a.costBps ?? 0) - (b.costBps ?? 0);
  return a.symbol.localeCompare(b.symbol);
}

/**
 * ASSET MARK. A remote image is the nice-to-have, not the contract: the row must be readable
 * with every CDN in the world down, so the monogram is always painted and the <img> lays over
 * it only once it has actually loaded. onError hides it again, so a 404 degrades to the
 * monogram rather than to a broken-image glyph.
 *
 * The hue is derived from the ADDRESS, not the ticker, so two tokens calling themselves TSLA
 * do not get the same mark - which is the whole point of a visual identity in a list where an
 * impersonator is the thing a creator has to notice.
 */
function AssetMark({ address, symbol }: { address: string; symbol: string }) {
  const [ok, setOk] = useState(false);
  const hue = useMemo(() => {
    let h = 0;
    for (let i = 2; i < address.length; i++) h = (h * 31 + address.charCodeAt(i)) % 360;
    return h;
  }, [address]);
  const src = `https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/smartchain/assets/${address}/logo.png`;
  return (
    <span
      className="relative grid h-5 w-5 shrink-0 place-items-center overflow-hidden rounded-full text-[8px] font-bold"
      style={{ background: `hsl(${hue} 45% 22%)`, color: `hsl(${hue} 70% 78%)` }}
      aria-hidden
    >
      {symbol.slice(0, 3)}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        loading="lazy"
        onLoad={() => setOk(true)}
        onError={() => setOk(false)}
        className={clsx("absolute inset-0 h-full w-full object-cover transition-opacity", ok ? "opacity-100" : "opacity-0")}
      />
    </span>
  );
}

const BANDS = ["free", "cheap", "moderate", "expensive", "unavailable", "unpayable", "unknown"] as const;

/**
 * HOW MUCH THIS ASSET CAN ABSORB PER CONVERSION, read off the curve rather than off a reserve.
 *
 * The largest ladder rung whose payable cost is still under 1%. It is the depth number a
 * creator can act on, because it is stated in the units they convert in: "fine up to 0.25 BNB
 * a buy" answers the question a raw pool balance only gestures at.
 *
 * A rung with a null cost STOPS the scan rather than being skipped. Skipping it would let a
 * later readable rung certify capacity across a gap we never measured, which is the same
 * unread-as-zero mistake in a different costume.
 */
/**
 * THE VERDICT ON A TYPED ADDRESS, as one expression, so the list and the escape hatch cannot
 * drift apart. Both halves are required and both fail closed:
 *   `idOk`  - it is a real ERC-20 with a route and no transfer gate (`checkDividendToken`);
 *   `row`   - the SAME live measurement and the SAME floor the list is gated by.
 * A null row is a measurement that has not come back, and an unmeasured address is refused
 * rather than waved through. This used to be `idOk` alone, under a caption that admitted
 * "nothing measured its depth".
 */
export function customPasses(idOk: boolean, row: BackingAsset | null): boolean {
  return idOk && row?.available === true;
}

const CAPACITY_CAP_BPS = 100;
export function capacityOf(curve: BackingPoint[]): string | null {
  let best: string | null = null;
  for (const p of curve) {
    if (p.costBps === null || p.costBps > CAPACITY_CAP_BPS) break;
    best = p.sizeBase;
  }
  return best;
}

/**
 * Read the API defensively. This payload decides which asset a creator is married to for the
 * life of the token, so a row that is malformed in any way that matters is dropped rather
 * than rendered half-right: an address that is not an address cannot be launched with, and a
 * cost that is not a number is not a cost.
 */
function readQuote(raw: unknown): BackingQuote | null {
  const d = raw as Record<string, any> | null;
  if (!d || typeof d !== "object") return null;
  const assets: BackingAsset[] = [];
  for (const a of Array.isArray(d.assets) ? d.assets : []) {
    const address = typeof a?.address === "string" ? a.address.trim() : "";
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
    // `typeof === "number"` for the same reason as `depthBase` below, and it matters MORE
    // here: `Number(null)` is 0, and the server sends `costBps: null` for every asset it could
    // not price - which is most of them on this chain. Coerced, "we have no number" became
    // "this conversion is free", on the one number the whole panel exists to compare. It was
    // masked while a refused row printed the word "unavailable" instead of its cost; the
    // moment the cost cell started rendering, every unpriced row read 0.00%.
    const rawCost = a?.costBps;
    const raw = typeof rawCost === "number" ? rawCost : NaN;
    const priced = Number.isFinite(raw) && raw >= 0;
    const symbol = String(a?.symbol ?? "").trim().slice(0, 12);
    // DEPTH IS THREE-VALUED AND STAYS THREE-VALUED. `undefined` (the server sent no key,
    // because the route has two legs) and `null` (it sent one and we could not read it) both
    // mean "no number", and neither may collapse into 0 - a pool rendered as holding 0 is a
    // claim we did not measure, about the one number this panel exists to show.
    // `typeof === "number"`, NOT `Number(x)`. `Number(null)` is 0 and `Number("")` is 0, so a
    // coercing read turns the two ways the server says "no depth here" into a pool this panel
    // then renders as measurably empty. That is the exact defect this column exists to avoid,
    // reintroduced in the parser.
    const rawDepth = a?.depthBase;
    const depthBase =
      rawDepth === undefined ? undefined : typeof rawDepth === "number" && Number.isFinite(rawDepth) && rawDepth >= 0 ? rawDepth : null;
    const curve: BackingPoint[] = [];
    for (const p of Array.isArray(a?.curve) ? a.curve : []) {
      const size = String(p?.sizeBase ?? "").trim();
      if (!size) continue;
      const c = Number(p?.costBps);
      curve.push({ sizeBase: size, costBps: Number.isFinite(c) && c >= 0 ? c : null });
    }
    const band = BANDS.includes(a?.band) ? (a.band as BackingAsset["band"]) : "unknown";
    assets.push({
      address,
      symbol: symbol || `${address.slice(0, 6)}…`,
      name: String(a?.name ?? "").trim().slice(0, 64),
      costBps: priced ? raw : null,
      // Unpriced is UNAVAILABLE whatever the flag says. "We could not measure it" and "it is
      // fine" cannot both be true, and a row with a blank cost column reads as free.
      // `unpayable` is refused on the same principle from the other direction: the server can
      // send a band that says the vault has no route while `available` was never cleared, and
      // the stricter of the two answers is the one a permanent choice has to obey.
      available: a?.available !== false && priced && band !== "unpayable" && band !== "unavailable",
      reason: String(a?.reason ?? "").trim() || (priced ? "" : "No live quote came back for this one."),
      permissioned: a?.permissioned === true,
      band,
      depthBase,
      curve,
      observedRoute: String(a?.observedRoute ?? "").trim().slice(0, 48),
      // 64, not 48: a cross-venue two-leg route is "Uniswap v3 0.01% -> USDT -> PancakeSwap
      // v3 0.25%", and truncating it at 48 would cut off the venue that actually holds the
      // asset - the half of the sentence a creator needs.
      route: String(a?.route ?? "").trim().slice(0, 64),
      adapter: a?.adapter === "v2" || a?.adapter === "v3" || a?.adapter === "none" ? a.adapter : "",
      adapterHow: String(a?.adapterHow ?? "").trim().slice(0, 120),
      category: String(a?.category ?? "").trim().slice(0, 16),
    });
  }
  assets.sort(byCost);
  const at = Number(d.measuredAt);
  const floor = Number(d.floorBps);
  // The API spells these `sizeBase` and `unpriceableReason`, and it reports an unpriceable
  // chain by SENDING A REASON rather than by clearing a flag - there is no `available` key
  // on the wire at all. Reading `d.available`/`d.reason` therefore made the chain-level
  // branch unreachable: a chain with no verified venue rendered as 24 rows each repeating
  // the same failure instead of one sentence explaining it. Both spellings are accepted so
  // this cannot regress into that state again silently.
  const reason = String(d.unpriceableReason ?? d.reason ?? "").trim();
  return {
    assets,
    measuredAt: Number.isFinite(at) && at > 0 ? at : 0,
    size: String(d.sizeBase ?? d.size ?? "").trim(),
    // 96, not 40. `payableVenue` used to be one venue name; it is now every venue an adapter
    // this pad ships can reach ("PancakeSwap v2 + PancakeSwap v3 + Uniswap v3" is 43), and a
    // 40-char cut printed "…+ Uniswa" mid-word in the sentence that tells a creator whose
    // depth the numbers describe.
    payableVenue: String(d.payableVenue ?? "").trim().slice(0, 96),
    floorBps: Number.isFinite(floor) && floor > 0 ? floor : FALLBACK_FLOOR_BPS,
    available: d.available !== false && !reason,
    reason,
  };
}

const pctOf = (bps: number) => `${(bps / 100).toFixed(2)}%`;

/**
 * A pool size a human can read. TRUNCATED, never rounded: rounding is a coin flip that lands
 * on "the pool is bigger than it is" half the time, and every other number in this panel is
 * biased the safe way on purpose. Small pools keep their digits, because the small ones are
 * the ones a creator has to be able to see.
 */
function amt(v: number): string {
  const cut = (x: number, dp: number) => (Math.floor(x * 10 ** dp) / 10 ** dp).toFixed(dp);
  if (v >= 1000) return `${Math.floor(v / 1000)}k`;
  if (v >= 10) return cut(v, 0);
  if (v >= 1) return cut(v, 2);
  if (v >= 0.001) return cut(v, 3);
  return v > 0 ? "<0.001" : "0";
}

/**
 * THE DEPTH CELL. Three distinct states and none of them is allowed to look like another:
 *   • a number  - the base-asset side of the pool the conversion would drive;
 *   • "2 pools" - the route has two legs, so no single reserve is the depth;
 *   • "-"       - we did not read it. Never 0. A pool shown as empty is a measurement, and
 *                 this one was never taken.
 */
export function depthLabel(a: BackingAsset, quoteSymbol: string): string {
  if (a.depthBase === undefined) return a.band === "unpayable" ? "no pool" : "2 pools";
  if (a.depthBase === null) return "-";
  return `${amt(a.depthBase)} ${quoteSymbol}`;
}

function depthTitle(a: BackingAsset, quoteSymbol: string): string {
  if (a.band === "unpayable") return `No pool any adapter this pad ships can reach${a.observedRoute ? ` - the depth is on ${a.observedRoute}` : ""}.`;
  if (a.depthBase === undefined) {
    // Three different reasons there is no single reserve to print, and they are not the same
    // fact. A concentrated-liquidity pool has no reserve that means "depth" at all - its book
    // is per tick - so the capacity read off the size ladder is the honest number there, and
    // borrowing the v2 pair's reserves for a v3 route would describe a pool the conversion
    // never touches.
    const cap = capacityOf(a.curve);
    const why = a.adapter === "v3" ? "Concentrated-liquidity route, so no single reserve is the depth" : "Two-legged route, so no single pool is the depth";
    return `${why}${cap ? `. Stays under 1% up to ${cap} ${quoteSymbol} a conversion.` : "."}`;
  }
  if (a.depthBase === null) return "Depth could not be read - it is not being shown as zero.";
  const cap = capacityOf(a.curve);
  return `${a.depthBase} ${quoteSymbol} in the pool the conversion would drive${cap ? `. Stays under 1% up to ${cap} ${quoteSymbol} a conversion.` : ""}`;
}

/** The venue and the hop, as the row shows them. "-" only when the server sent no route,
 *  which is every refused row and no accepted one. */
export function routeLabel(a: BackingAsset): string {
  return a.route || (a.observedRoute ? `${a.observedRoute} (unreachable)` : "-");
}

function routeTitle(a: BackingAsset, quoteSymbol: string): string {
  if (!a.route) {
    return a.observedRoute
      ? `The depth is on ${a.observedRoute}, which no adapter this pad ships can trade on.`
      : "No route was measured for this one.";
  }
  const via =
    a.adapter === "none"
      ? `It is already the pairing asset, so nothing is converted.`
      : a.adapter === "v3"
        ? `Executed by V3DividendRouter, which prices every venue and tier and takes the best - the two legs can sit on different venues.`
        : `Executed by UniV2RewardSwapper, which takes the direct pair when one exists and hops only when it does not - it does not shop.`;
  return `${quoteSymbol} converts through ${a.route}. ${via}${a.adapterHow ? ` To wire it: ${a.adapterHow}.` : ""}`;
}

/** The whole of a choice, as one comparable string. */
const sigOf = (c: DividendChoice) => `${c.token}|${c.blocked ? 1 : 0}|${c.symbol ?? ""}|${c.permissioned ? 1 : 0}`;

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
}

/* ───────────────────────────────────────────────────────────────────────── the picker */

export default function DividendPicker({
  chain,
  quoteSymbol,
  quoteAddress,
  available,
  unavailableReason,
  size,
  value,
  onChange,
}: {
  chain: string;
  quoteSymbol: string;
  quoteAddress: string;
  /** False where nothing on-chain can convert the skim into another asset. */
  available: boolean;
  unavailableReason: string;
  /**
   * Trade size the costs are measured at, human units of the quote. LEAVE IT UNSET unless the
   * caller genuinely knows better: the server derives the size from the contracts (one buy at
   * `V2Launcher.MAX_QUOTE_SKIM_BPS`) and reports back which size it used. This used to default
   * to "1" here while the server's own default was "0.25", so the panel measured a conversion
   * twenty times larger than the biggest one this pad can produce, and said "1 BNB" under it.
   */
  size?: string;
  value: DividendChoice;
  onChange: (c: DividendChoice) => void;
}) {
  // A collapsed disclosure unmounts this component, so mount state is rebuilt from `value`
  // rather than defaulted - otherwise re-opening the row silently discards the choice.
  const [stock, setStock] = useState(!!value.token);
  // Rebuilt from the caller's choice, not measured: everything numeric starts UNKNOWN and is
  // replaced by the live row the moment one arrives (see `live` below, which wins on every
  // render). A restored pick carrying an invented depth or cost would be the panel's own
  // numbers lying about a measurement that has not happened yet in this mount.
  const [pick, setPick] = useState<BackingAsset | null>(
    value.token
      ? {
          address: value.token,
          symbol: value.symbol ?? "",
          name: "",
          costBps: null,
          available: true,
          reason: "",
          permissioned: !!value.permissioned,
          band: "unknown",
          depthBase: null,
          curve: [],
          observedRoute: "",
          // Empty for the same reason every number above is: a restored pick knows the
          // ADDRESS the creator chose and nothing about which venue reaches it today. Naming
          // a route here would be inventing the one fact this panel exists to measure.
          route: "",
          adapter: "",
          adapterHow: "",
          category: "",
        }
      : null,
  );
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0); // keyboard cursor into the flattened row list
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState(value.token);
  const [state, setState] = useState<"idle" | "checking" | "done">("idle");
  const [res, setRes] = useState<DividendCheck | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Every custom check is tagged so a slow answer for an address the creator has already
  // replaced can never overwrite the result for the one on screen.
  const runId = useRef(0);
  // What the choice on screen was validated against. Compared, not counted: a "skip the
  // first run" flag is exactly what StrictMode's replayed mount defeats, and the replay
  // would wipe a restored choice.
  const validatedFor = useRef({ chain, quoteAddress });
  const listRef = useRef<HTMLDivElement>(null);
  const uid = useId();

  // onChange fires from handlers and from data, and the data path can re-run on every poll
  // tick. Deduping here means the parent's setState is called when the ANSWER changes, not
  // when the component re-renders - a render-loop guard that lives in one place.
  const sent = useRef("");
  function emit(c: DividendChoice) {
    const sig = sigOf(c);
    if (sig === sent.current) return;
    sent.current = sig;
    onChange(c);
  }

  const asked = (size ?? "").trim();
  const poll = usePoll<unknown>(
    withBase(`/api/backing?chain=${encodeURIComponent(chain)}${asked ? `&size=${encodeURIComponent(asked)}` : ""}`),
    {
      every: 45_000,
      // Nothing is fetched until the mode is actually open: this is the create page, and a
      // creator who never touches the dividend row should never pay for a pricing round-trip.
      enabled: stock && available && !custom,
    },
  );
  const data = useMemo(() => readQuote(poll.data), [poll.data]);
  // The size the SERVER measured at, never the one we asked for. They are the same until the
  // server clamps or defaults, and a caption naming a size nothing was measured at is exactly
  // the kind of confident wrong number this panel exists to stop printing.
  const probe = data?.size || asked;

  // ── THE CUSTOM ADDRESS IS PRICED BY THE SAME ENDPOINT AND GATED BY THE SAME FLOOR. ──
  // Typing an address used to skip the measurement entirely: the panel said "Nothing measured
  // its depth" and let the launch through. A creator pasting a ticker they found on a token
  // list is exactly the creator most likely to pick something unpayable.
  const customAddr = custom && /^0x[0-9a-fA-F]{40}$/.test(draft.trim()) ? draft.trim() : "";
  const customPoll = usePoll<unknown>(
    customAddr
      ? withBase(
          `/api/backing?chain=${encodeURIComponent(chain)}${asked ? `&size=${encodeURIComponent(asked)}` : ""}&token=${encodeURIComponent(customAddr)}`,
        )
      : null,
    { every: 45_000, enabled: !!customAddr && available },
  );
  const customRow = useMemo(() => {
    const q = readQuote(customPoll.data);
    if (!q || !customAddr) return null;
    return q.assets.find((a) => a.address.toLowerCase() === customAddr.toLowerCase()) ?? null;
  }, [customPoll.data, customAddr]);

  // A chain or pairing-asset switch invalidates everything on screen: the costs were
  // measured on that chain, against that quote, and a token validated there means nothing
  // here. Drop back to the pairing asset rather than carry a stale pass forward.
  useEffect(() => {
    // ...but a MOUNT is not a switch. Collapsing the advanced row unmounts this component, so
    // most mounts are a re-open, and wiping the choice there would quietly relaunch as quote
    // dividends a creator who believes they picked a stock. Nothing changed = nothing to
    // invalidate. While this component is unmounted the create page clears the choice on
    // these same two keys, so a switch made behind its back is still caught.
    const at = validatedFor.current;
    if (at.chain === chain && at.quoteAddress === quoteAddress) {
      sent.current = sigOf(value); // the parent already holds this, so it is not news
      return;
    }
    validatedFor.current = { chain, quoteAddress };
    runId.current++;
    setStock(false);
    setPick(null);
    setCustom(false);
    setDraft("");
    setRes(null);
    setState("idle");
    setQ("");
    emit({ token: "", blocked: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, quoteAddress]);

  // A venue that is not there cannot back anything. Backstop for the one path the switch
  // above misses: mounting into a chain with no converter while still holding the caller's
  // older choice, which would otherwise sit in the form as a token nothing can convert into.
  useEffect(() => {
    if (available || (!stock && !pick)) return;
    setStock(false);
    setPick(null);
    setCustom(false);
    emit({ token: "", blocked: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available]);

  // "Measured live" is a claim, so the age has to keep counting while the panel sits open.
  useEffect(() => {
    if (!stock) return;
    const t = setInterval(() => setNow(Date.now()), 10_000);
    setNow(Date.now());
    return () => clearInterval(t);
  }, [stock]);

  // The custom escape hatch, validated exactly as before: debounced, tagged, and blocking
  // until it passes, because a typo here is baked into the launch.
  useEffect(() => {
    if (!custom || !available) return;
    const addr = draft.trim();
    const id = ++runId.current;
    if (!addr) {
      setRes(null);
      setState("idle");
      emit({ token: "", blocked: true }); // custom row open, nothing resolved yet
      return;
    }
    setState("checking");
    emit({ token: "", blocked: true });
    const t = setTimeout(() => {
      checkDividendToken(chain, quoteAddress, addr)
        .then((r) => {
          if (id !== runId.current) return;
          setRes(r);
          setState("done");
          // Passing the identity check is NOT the verdict any more, so this stays blocked and
          // the effect below unblocks only once the depth measurement has also come back and
          // cleared the floor. Emitting the pass here is what let an unmeasured address
          // through: `checkDividendToken` asks whether a pair EXISTS, and a pair holding a few
          // dollars exists just as hard as one holding a few thousand.
          emit({ token: "", blocked: true });
        })
        .catch((e: any) => {
          if (id !== runId.current) return;
          setRes({ ok: false, symbol: "", decimals: 0, route: [], reason: e?.shortMessage ?? e?.message ?? "Could not check that token.", warnings: [] });
          setState("done");
          emit({ token: "", blocked: true });
        });
    }, 500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, custom, available, chain, quoteAddress]);

  // BOTH CHECKS OR NEITHER. Identity (`checkDividendToken`: a real ERC-20, a route, no
  // transfer gate) and depth (`/api/backing`: the vault's own swapper can reach it, at a cost
  // under the floor) answer different questions and a launch is permanent, so this waits for
  // both and fails closed on either - including on the depth call simply not answering, which
  // leaves `customRow` null and the choice blocked rather than quietly approved.
  useEffect(() => {
    if (!custom || !available) return;
    const addr = draft.trim();
    if (!addr || state !== "done" || !res?.ok) return; // still checking, or already refused
    const pass = customPasses(true, customRow);
    emit({ token: pass ? addr : "", blocked: !pass, symbol: res.symbol, permissioned: customRow?.permissioned });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custom, available, draft, state, res, customRow]);

  // The chosen asset's LIVE row. A pick made two minutes ago can lose its route while the
  // creator is still filling the form, and a launch is for ever - so the fresh measurement
  // wins over the one that was on screen when they clicked.
  const live = useMemo(
    () => (pick && data ? (data.assets.find((a) => a.address.toLowerCase() === pick.address.toLowerCase()) ?? null) : null),
    [pick, data],
  );
  const lost = !!live && !live.available;

  useEffect(() => {
    if (!stock || custom || !pick) return;
    emit({ token: lost ? "" : pick.address, blocked: lost, symbol: (live ?? pick).symbol, permissioned: (live ?? pick).permissioned });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stock, custom, pick, lost, live]);

  function pickQuote() {
    runId.current++;
    setStock(false);
    setCustom(false);
    setPick(null);
    setRes(null);
    setState("idle");
    emit({ token: "", blocked: false });
  }

  function pickStock() {
    setStock(true);
    if (!pick && !custom) emit({ token: "", blocked: true }); // mode open, nothing chosen yet
  }

  function choose(a: BackingAsset) {
    if (!a.available) return;
    setPick(a);
    setCustom(false);
    emit({ token: a.address, blocked: false, symbol: a.symbol, permissioned: a.permissioned });
  }

  const rows = useMemo(() => {
    const all = data?.assets ?? [];
    const s = q.trim().toLowerCase();
    return s ? all.filter((a) => a.symbol.toLowerCase().includes(s) || a.name.toLowerCase().includes(s) || a.address.toLowerCase() === s) : all;
  }, [data, q]);

  // STABLECOINS COME OUT OF THE COST GROUPING AND SIT AT THE TOP.
  //
  // Not decoration. Once the picker learned the v3 adapter's routes, fifteen rows on this
  // chain read 0.00% at the probe size - the four stables, the bluechips, gold, and nine
  // tokenised equities - so "cheapest first" stopped separating anything, and USDT and USDC
  // ended up buried in the middle of a wall of stock tickers that all cost the same. Cost was
  // never the reason to prefer a stable anyway: a stable dividend is worth what it was worth
  // when it was earned, and an equity dividend hands every holder one company's price risk on
  // top of the launch's own. That is a fact about RISK, which the cost column cannot show, so
  // it gets its own heading instead of a better sort key.
  //
  // The refusals stay SEPARATE headings for the same reason they always did. "Too thin" is a
  // fact about a pool that can change by tomorrow; "no adapter reaches it" is a fact about the
  // venues that no liquidity can fix; "not measured" is a fact about us. Pooling them under
  // one "cannot be used" heading told a creator to go and find liquidity for an asset no
  // liquidity can fix.
  const okRows = rows.filter((a) => a.available);
  // GROUPED BY ASSET CLASS, NOT BY COST. Cost still orders the rows INSIDE each section, but a
  // creator decides what they want holders exposed to first and what the conversion costs
  // second. It also stopped separating anything: once the v3 routes landed, fifteen rows read
  // 0.00% at the probe size, so "free" and "costs a slice" put nearly everything in one bucket.
  const inCat = (...c: string[]) => okRows.filter((a) => c.includes(a.category)).sort(byCost);
  const KNOWN = ["stable", "equity", "etf", "bluechip", "commodity"];
  const stables = inCat("stable");
  const equities = inCat("equity", "etf");
  const crypto = inCat("bluechip", "commodity");
  const other = okRows.filter((a) => !KNOWN.includes(a.category)).sort(byCost);
  const thin = rows.filter((a) => !a.available && a.band === "unavailable");
  const unreachable = rows.filter((a) => !a.available && a.band === "unpayable");
  const unmeasured = rows.filter((a) => !a.available && a.band !== "unavailable" && a.band !== "unpayable");
  const groups: { head: string; rows: BackingAsset[] }[] = [
    { head: "Stablecoins", rows: stables },
    { head: "Stocks and ETFs", rows: equities },
    { head: "Crypto", rows: crypto },
    { head: "Other", rows: other },
    { head: "Pool too thin to pay through", rows: thin },
    { head: "No adapter this pad ships can buy these", rows: unreachable },
    { head: "Not measured - not offered", rows: unmeasured },
  ].filter((g) => g.rows.length > 0);
  const flat = groups.flatMap((g) => g.rows);

  useEffect(() => setActive(0), [q]);

  function onKey(e: React.KeyboardEvent) {
    if (flat.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? flat.length - 1 : Math.min(flat.length - 1, Math.max(0, active + (e.key === "ArrowDown" ? 1 : -1)));
      setActive(next);
      listRef.current?.querySelector(`[data-i="${next}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const a = flat[active];
      if (a) choose(a);
    }
  }

  const measuredAt = data?.measuredAt || poll.updatedAt;
  const age = measuredAt ? now - measuredAt : 0;
  const stale = !!measuredAt && age > STALE_MS;
  const chosen = live ?? pick;
  const ok = state === "done" && res?.ok;

  return (
    <div>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="label">Backing</span>
        {/* The exact rule, not a rounded-up version of it. RewardsVault.setRewardToken keeps
            `require(rewardAsset == 0 || rt == rewardAsset || reservedReward == 0)`, so the
            asset is re-pointable until a holder has accrued in it and welded shut after -
            and the first taxed buy is what accrues. Saying "cannot be changed later" would
            be the safer-sounding lie, and a creator who then discovered the setter would
            stop believing the rest of this panel. */}
        <span className="ml-auto text-[11px] text-mut">locks once holders earn in it</span>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <button
          type="button"
          disabled={!available}
          aria-pressed={stock}
          onClick={pickStock}
          className={clsx(
            "rounded-xl border p-3 text-left transition",
            !available ? "cursor-not-allowed border-white/[0.05] opacity-50" : stock ? "border-acc/60 bg-acc/10" : "border-white/[0.08] hover:border-white/20",
          )}
        >
          {/* "A stock" was the whole label, and the list has not been only stocks for a long
              time: it carries USDT, USDC, USD1, FDUSD, DAI, BTCB, ETH, CAKE and gold as well.
              Naming the stables first is not decoration - they are the choice most launches
              should make, and a creator who reads "A stock" never opens the panel to find
              them. */}
          <span className="flex items-center gap-1.5 text-sm font-bold">
            {stock && <Check size={11} />} A stablecoin or a stock
          </span>
          <span className="mt-1 block text-[11px] text-mut">Paid out as a stablecoin, gold, or a tokenised share.</span>
        </button>

        <button
          type="button"
          aria-pressed={!stock}
          onClick={pickQuote}
          className={clsx("rounded-xl border p-3 text-left transition", !stock ? "border-acc/60 bg-acc/10" : "border-white/[0.08] hover:border-white/20")}
        >
          <span className="flex items-center gap-1.5 text-sm font-bold">
            {!stock && <Check size={11} />} Straight {quoteSymbol}
          </span>
          <span className="mt-1 block text-[11px] text-mut">Paid out as {quoteSymbol}. Nothing is converted.</span>
        </button>
      </div>

      {!available && <p className="mt-1.5 text-[11px] text-mut">{unavailableReason}</p>}

      {/* Trimmed to the one fact a creator is actually afraid of: that a non-standard payout
          makes the token non-standard. It does not - the payout asset lives in the vault and
          the pair never sees it. The pointer to the burn lever went: it is the next control
          on the page and did not need a sentence. */}
      

      {stock && available && !custom && (
        <div className="mt-3">
          <input
            className="input text-[13px]"
            // "stocks and ETFs" would be a count of 24 things of which 10 are not either -
            // the list carries the stables, the bluechips and the gold token too, and all of
            // them are legitimate backing. Naming the tab's own contents wrongly is the kind
            // of small inaccuracy that makes a creator distrust the column next to it.
            placeholder={data ? `Search ${data.assets.length} payout assets…` : "Search payout assets…"}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            role="combobox"
            aria-expanded
            aria-controls={`${uid}-list`}
            aria-activedescendant={flat[active] ? `${uid}-r${active}` : undefined}
            aria-label="Search payout assets"
            spellCheck={false}
            autoComplete="off"
          />

          {poll.loading && !data ? (
            <div className="mt-2 space-y-1.5" aria-live="polite">
              {/* No size is named here unless the CALLER named one: before the first payload
                  lands the server has not yet said which size it measured, and printing a
                  guess would put a number on screen that the results may not match. */}
              <p className="text-[11px] text-mut">
                {probe ? `Pricing every asset at ${probe} ${quoteSymbol}…` : "Pricing every asset against live depth…"}
              </p>
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton h-9 rounded-lg" />
              ))}
            </div>
          ) : poll.error && !data ? (
            // No costs means no informed choice, so this offers a retry rather than an empty
            // list: a creator must not read "nothing here" as "nothing to worry about".
            <p className="mt-2 flex items-center gap-2 text-[11px] text-danger">
              <span>Live pricing is not answering ({poll.error}).</span>
              <button type="button" onClick={() => void poll.refresh()} className="font-semibold text-mut transition hover:text-acc">
                Retry
              </button>
            </p>
          ) : data && !data.available ? (
            <p className="mt-2 text-[11px] text-mut">{data.reason || `Nothing is priceable on this chain yet - holders can be paid in ${quoteSymbol}.`}</p>
          ) : (
            <div ref={listRef} id={`${uid}-list`} role="listbox" aria-label="Payout assets" className="mt-2 max-h-64 overflow-auto pr-0.5">
              {flat.length === 0 && <p className="p-3 text-center text-[11px] text-mut">No match.</p>}
              {groups.map((g) => (
                <div key={g.head}>
                  <div className="sticky top-0 z-10 bg-panel2/80 px-1 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-mut backdrop-blur">{g.head}</div>
                  {g.rows.map((a) => {
                    const i = flat.indexOf(a);
                    const on = !!chosen && chosen.address.toLowerCase() === a.address.toLowerCase();
                    return (
                      <div
                        key={a.address}
                        id={`${uid}-r${i}`}
                        data-i={i}
                        role="option"
                        aria-selected={on}
                        aria-disabled={!a.available}
                        onClick={() => choose(a)}
                        onMouseEnter={() => setActive(i)}
                        className={clsx(
                          "flex items-center gap-2 rounded-lg border px-2.5 py-2 transition",
                          !a.available ? "cursor-not-allowed border-transparent opacity-60" : "cursor-pointer",
                          on ? "border-acc/60 bg-acc/10" : i === active && a.available ? "border-white/15 bg-white/[0.06]" : "border-transparent",
                        )}
                      >
                        {/* The tick's slot is reserved in every row, selected or not: a column
                            of tickers that shifts sideways as the selection moves is harder to
                            read than the one number this list exists to compare. */}
                        <span className="w-3 shrink-0 text-acc">{on && <Check size={11} />}</span>
                        <AssetMark address={a.address} symbol={a.symbol} />
                        <span className="shrink-0 font-mono text-[13px] font-bold">{a.symbol}</span>
                        {a.permissioned && (
                          <span className="chip-warn shrink-0" title="Issuer allowlist: an unverified holder cannot receive it">
                            <Lock size={9} /> gated
                          </span>
                        )}
                        <span className="flex-1 truncate text-[11px] text-mut">{a.available ? a.name : a.reason || a.name}</span>
                        {/* THE ROUTE: venue, tier and hop, which is the column that answers
                            "where does my dividend actually come from". It replaced a bare
                            depth number as the visible cell because a depth number is only
                            meaningful for a single v2 pair, and after this round most rows
                            convert through a concentrated-liquidity pool via USDT, where a
                            reserve is not the depth. The depth is still in the title, with
                            the same three-valued discipline: read, two-legged, or unread -
                            and never a zero for a pool nobody measured. */}
                        <span
                          className="hidden shrink-0 truncate text-[10px] text-mut sm:block sm:max-w-[13rem]"
                          title={`${routeTitle(a, quoteSymbol)} Depth: ${depthLabel(a, quoteSymbol)} - ${depthTitle(a, quoteSymbol)}`}
                        >
                          {routeLabel(a)}
                        </span>
                        {a.available ? (
                          <span
                            className={clsx(
                              "num shrink-0 text-[12px] font-bold",
                              (a.costBps ?? 0) <= FREE_BPS ? "text-up" : (a.costBps ?? 0) <= 100 ? "text-fg" : "text-warn",
                            )}
                          >
                            {pctOf(a.costBps ?? 0)}
                          </span>
                        ) : (
                          // Four distinct refusals, and `?? 0` appears in none of them. A row
                          // with no cost that falls through to `pctOf(a.costBps ?? 0)` prints
                          // "0.00%" in red next to the word that refused it, which is the one
                          // number a creator must never see against an asset nobody priced.
                          <span className="shrink-0 text-[11px] font-semibold text-danger">
                            {a.costBps !== null
                              ? pctOf(a.costBps)
                              : a.band === "unpayable"
                                ? "no route"
                                : a.band === "unavailable"
                                  ? "no fill"
                                  : "unread"}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          {/* The claim and its receipt on the same line. A cost measured ten minutes ago is
              not a live cost, so it says so instead of looking identical to a fresh one.
              Suppressed entirely when the chain prices nothing: "Measured 0s ago" under a
              sentence that just said conversion cost CANNOT be measured here is a receipt
              for a measurement that never happened, and it is the caption on an empty list
              that a creator would read as "nothing costs anything". */}
          {!!measuredAt && data?.available !== false && (
            <p className={clsx("mt-1.5 flex items-center gap-1.5 text-[11px]", stale ? "text-warn" : "text-mut")}>
              <span>
                Measured {ago(age)} ago at {probe} {quoteSymbol}
                {stale && " - refresh before you launch"}
              </span>
              <button type="button" onClick={() => void poll.refresh()} aria-label="Re-measure now" className="text-mut transition hover:text-acc">
                <Refresh size={11} />
              </button>
            </p>
          )}

        </div>
      )}

      {/* Selection consequences, restated where the decision is made. The gate is the one a
          creator finds out about from an angry holder, so it is said twice on purpose. */}
      {stock && available && !custom && chosen && (
        <div className="mt-2">
          {lost ? (
            <p className="flex items-start gap-1.5 text-[11px] text-danger">
              <span className="mt-px shrink-0"><Info size={11} /></span>
              {chosen.symbol} lost its route since you picked it: {live?.reason || "it cannot be bought right now."} Pick another.
            </p>
          ) : (
            <>
              <p className="text-[11px] text-mut">
                Holders will be paid in <b className="text-fg">{chosen.symbol}</b>
                {chosen.costBps !== null && <> at {pctOf(chosen.costBps)} conversion cost</>}
                {chosen.route && chosen.adapter !== "none" && <>, through {chosen.route}</>}.
              </p>
              {/* THE STEP THE LAUNCH DOES NOT TAKE FOR THEM. `V2Launcher._wireVault` records
                  the asset and deliberately does NOT set the vault's swapper - handing every
                  launch a platform-chosen adapter would be a new trust assumption, since an
                  adapter is given the holders' slice to convert. The consequence is real and
                  belongs on this screen rather than in a contract comment: until the creator
                  wires one, the vault takes its documented fallback and pays those rounds in
                  the pairing asset, emitting RewardSwapFailed each time. Nothing is lost, but
                  a creator who thinks they have shipped a stock dividend has not yet. */}
              {/* WHICH adapter, not just "an adapter". The two this pad ships reach different
                  sets: the v2 one has no route to NVDAB, AAPLB, QQQB, METAB or MSFTB at all,
                  and the v3 one is the only thing that reaches them - so "connect a venue"
                  without naming which one is advice a creator can follow and still end up
                  with a dividend that never converts. */}
              <p className="mt-1 flex items-start gap-1.5 text-[11px] leading-snug text-warn">
                <span className="mt-px shrink-0"><Info size={11} /></span>
                Your launch records {chosen.symbol} but does not wire a venue for it. The one that reaches it is{" "}
                <b className="text-fg">{chosen.adapter === "v3" ? "V3DividendRouter" : "UniV2RewardSwapper"}</b>
                {chosen.adapterHow ? ` (${chosen.adapterHow})` : ""}, connected from the token’s own page. Until you do, those rounds
                pay out in {quoteSymbol} instead - nothing is lost, and it starts converting the moment a venue exists.
              </p>
              {/* THE CLIFF, stated for the asset actually chosen. A cost measured at one size
                  says nothing about the next one up on a concentrated or tiny pool, and the
                  ladder is already in the payload - so the size this asset stops being cheap
                  at is shown rather than left for a creator to discover from a holder. */}
              {(() => {
                const cap = capacityOf(chosen.curve);
                const last = chosen.curve[chosen.curve.length - 1];
                if (!last || last.costBps === null || last.sizeBase === cap) return null;
                return (
                  <p className={clsx("mt-1 text-[11px] leading-snug", cap ? "text-mut" : "text-warn")}>
                    {/* `cap === null` is NOT the quiet case. It means the asset is already over
                        1% at the smallest conversion this pad can make, so saying nothing
                        because there is no reassuring number to print would hide the loudest
                        version of exactly what this line is for. */}
                    {cap
                      ? `It stays under 1% up to ${cap} ${quoteSymbol} a conversion`
                      : `It is already over 1% at the smallest conversion this pad makes`}
                    , and costs {pctOf(last.costBps)} at {last.sizeBase} {quoteSymbol}.
                  </p>
                );
              })()}
            </>
          )}
          {chosen.permissioned && !lost && (
            <p className="mt-1 flex items-start gap-1.5 text-[11px] leading-snug text-warn">
              <span className="mt-px shrink-0"><Info size={11} /></span>
              {chosen.symbol} is issuer-gated: holders who are not allowlisted with the issuer cannot receive it, and their claim fails.
            </p>
          )}
        </div>
      )}

      {stock && available && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => {
              const nxt = !custom;
              setCustom(nxt);
              if (nxt) {
                setPick(null);
                emit({ token: "", blocked: true }); // an open custom row is an unresolved choice
              } else {
                runId.current++;
                setRes(null);
                setState("idle");
                emit({ token: "", blocked: true }); // back to the list with nothing selected
              }
            }}
            className="text-[11px] font-semibold text-mut transition hover:text-acc"
          >
            {custom ? "← Back to the list" : "Or use a custom address"}
          </button>
        </div>
      )}

      {stock && available && custom && (
        <>
          <input
            className={clsx("input mt-2 font-mono text-[13px]", state === "done" && !res?.ok && "border-danger/60")}
            placeholder="0x… the token holders are paid in"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={42}
            aria-label="Dividend token address"
            spellCheck={false}
          />
          {state === "checking" && <p className="mt-1.5 text-[11px] text-mut">Checking the token and its route…</p>}
          {state === "done" && res && !res.ok && <p className="mt-1.5 text-[11px] text-danger">{res.reason}</p>}
          {ok && res && (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] text-up">
              <span className="font-bold">{res.symbol}</span>
              <span className="text-mut">{res.decimals} dp</span>
              <span className="font-mono text-mut">{res.route.join(" → ")}</span>
            </p>
          )}
          {/* THE SECOND HALF OF THE VERDICT. Passing the identity check above buys nothing on
              its own - the row below is the same measurement and the same floor the list is
              gated by, and until it comes back and clears, the launch stays blocked. */}
          {ok && !customRow && !customPoll.error && (
            <p className="mt-1.5 text-[11px] text-mut">Measuring what it would cost the dividend to buy it…</p>
          )}
          {ok && !customRow && !!customPoll.error && (
            <p className="mt-1.5 flex items-center gap-2 text-[11px] text-danger">
              <span>Depth could not be measured ({customPoll.error}), so this address cannot be used yet.</span>
              <button type="button" onClick={() => void customPoll.refresh()} className="font-semibold text-mut transition hover:text-acc">
                Retry
              </button>
            </p>
          )}
          {ok && customRow && !customRow.available && (
            <p className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-snug text-danger">
              <span className="mt-px shrink-0"><Info size={11} /></span>
              {customRow.reason || "It cannot be bought at this size, so the dividend would never pay out in it."}
            </p>
          )}
          {/* The route, not the depth number. `depthLabel` is only a real number for a single
              v2 pair; for the concentrated-liquidity routes most assets now take it renders
              "2 pools", and "through a pool holding 2 pools" is a sentence that says nothing.
              The route says which venues the money crosses, which is the fact, and the depth
              stays in the row's title where it can stay three-valued. */}
          {ok && customRow?.available && (
            <p className="mt-1.5 text-[11px] leading-snug text-mut">
              Buying it costs <b className="text-fg">{pctOf(customRow.costBps ?? 0)}</b> of the dividend at {probe} {quoteSymbol}
              {customRow.route ? <>, through {customRow.route}</> : ""}. Nobody has verified who issues this address - only that the
              dividend can be paid in it.
            </p>
          )}
          {ok && customRow?.available && customRow.permissioned && (
            <p className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-snug text-warn">
              <span className="mt-px shrink-0"><Info size={11} /></span>
              Issuer-gated: holders who are not allowlisted cannot receive it, and their claim fails.
            </p>
          )}
          {ok &&
            res!.warnings.map((w) => (
              <p key={w} className="mt-1.5 flex items-start gap-1.5 text-[11px] text-warn">
                <span className="mt-px shrink-0"><Info size={11} /></span>
                {w}
              </p>
            ))}
        </>
      )}
    </div>
  );
}
