import { useWarmLink } from "@/lib/client/warmRoute";
import { memo } from "react";
import { QuoteLogo } from "@/components/QuoteLogo";
import Link from "next/link";
import { Avatar, ModeBadge, TaxBadge, UtilityStatus, ProgressBar, SectorBadge } from "./ui";
import { CaretUp, CaretDown, Check } from "./icons";
import { isUnread, UNREAD_ANTISNIPE, type WithUnread } from "@/lib/unread";
import { readUsd } from "@/lib/usd";
import { ChainLogo } from "./ChainLogo";
import { networkOf } from "@/lib/networks";
import { ageShort, isNewLaunch, type HotScore, type TokenStats } from "@/lib/tokenStats";
import { BuySellBar, DASH, PairLogo, StatTile, devHoldsChip, devSoldFlag, money } from "./TokenStatsBits";
import { mirrorByAddress } from "@/lib/mirrors";
import { hideDev } from "@/lib/holderTags";

export interface TokenSummary {
  address: string;
  /** Sui only: the coin type the market trades; `address` is the Market object id. */
  coinType?: string;
  /** Aptos only: the launchpad module the market belongs to (legacy-aware trading). */
  moveModule?: string;
  /** Sui/Aptos markets: `taxBps` is a per-trade fee in SUI/APT, not a token tax. */
  tradeFee?: boolean;
  /** The feed this came from does not read the LP disposition: draw no LP badge at all. */
  lpUnknown?: boolean;
  name: string;
  symbol: string;
  description: string;
  creator: string;
  mode: "V3LP" | "CURVE" | "V2PAIR";
  graduated: boolean;
  pool: string;
  priceBase: number;
  mcapBase: number;
  priceUsd: number;
  mcapUsd: number;
  progressBps: number;
  realBase: number;
  /** A curve's own graduation target / opening virtual base, base units (lib/server/read.ts).
   *  Absent for non-curve and Move launches; the default curve is 8 / 2. */
  curveGradTarget?: number;
  curveVirtualBase?: number;
  createdAt: number;
  spark: number[];
  category: "meme" | "utility";
  taxBps: number;
  launchTaxBps: number;
  launchTaxDurationSec: number;
  currentTaxBps: number;
  launchTaxLeftSec: number;
  /** Anti-snipe pad curve launch: the tax is taken by the pad in the chain's coin (lib/padAntiSnipeMath.ts). */
  antiSnipeQuote?: import("@/lib/padAntiSnipeMath").AntiSnipeQuote;
  launchTaxVolumeLeft: number;
  lpMode: "lock" | "burn";
  /** Graduated onto a Uniswap-v2 / PancakeSwap PAIR, not a v3 pool. The token then charges
   *  its tax on every transfer into and out of that pair, so it is fee-on-transfer on BOTH
   *  sides and a plain (non fee-on-transfer) router sell reverts. */
  gradV2?: boolean;
  sector: string;
  utilityUrl: string;
  utilityLive: "live" | "down" | "none";
  quote: string;
  quoteSymbol: string;
  socials: { twitter?: string; telegram?: string; discord?: string; website?: string };
  pitch: string;
  logo: string;
  lockUnlockTime: number;
  /** Arc launcher: LP locked 90 days, then released to the platform owner (not the creator). */
  lpToPlatform?: boolean;
  /** True when the chain records this launch's LP lock as PLATFORM custody (the new pads:
   *  `V2LpLocker.platformCustody(token)`): locked 90 days, then the platform holds it. Absent
   *  when not read or not such a lock; the page then shows the lock exactly as read. */
  lpPlatformHeld?: boolean;
  vault: string;
  devHoldsBps: number;
  kyc: boolean;
  /** The reads that did not come back, by name - see lib/unread.ts. Optional because this
   *  type is also the shape a fixture hands the panels, and an absent list means "everything
   *  here was read", which is the normal case. */
  unread?: string[];
  /** Market stats from the discover feed (lib/server/tokenStats.ts). Absent = not read yet. */
  stats?: TokenStats | null;
  /** The Hot score (lib/tokenStats.ts). */
  hot?: HotScore | null;
}

/** Is an elevated launch tax still active, and what does it show as?
 *
 *  The condition is simply "the tax charged RIGHT NOW is above the steady base", read
 *  live from the token. Two earlier framings were both wrong:
 *    - `createdAt + duration` never fired at all, because the feed has no launch
 *      timestamp (createdAt is 0 for every token);
 *    - time-remaining alone hides a tax the SALES axis is still holding. A real case:
 *      MILADY's 1h timer has long expired, yet a buy still pays 25% because the first
 *      2% of volume has not traded. Reporting "no launch tax" there is a lie that costs
 *      the buyer 25%. */
export function launchTaxActive(
  t: {
    taxBps: number;
    launchTaxBps: number;
    launchTaxLeftSec: number;
    launchTaxVolumeLeft: number;
    currentTaxBps: number;
  } & WithUnread,
) {
  if (!t.launchTaxBps || t.launchTaxBps <= t.taxBps) return null;
  const base = {
    pct: t.launchTaxBps / 100, // where it started
    base: t.taxBps / 100, // where it settles
    now: t.currentTaxBps / 100, // what a buy pays right now
    secsLeft: t.launchTaxLeftSec,
    volumeLeft: t.launchTaxVolumeLeft,
    endsAt: Math.floor(Date.now() / 1000) + t.launchTaxLeftSec,
  };
  // THE ONE CASE THAT LOOKS EXACTLY LIKE "DECAYED". Both tests below read `currentTaxBps`,
  // and an unread rate arrives as 0 - so a launch posting an elevated tax whose live rate
  // did not come back would drop the chip entirely and the card would say nothing at all
  // about a trade that can cost 30%. This launch DOES post a window (`launchTaxBps` is off
  // the launch record and is read); what is unknown is whether it is still open.
  if (isUnread(t, UNREAD_ANTISNIPE)) return { ...base, unread: true, label: "launch tax: unknown" };
  if (!(t.currentTaxBps > t.taxBps)) return null; // decayed all the way to the base
  return { ...base, unread: false, label: `${base.now}% launch tax` };
}

/** The sentence a buyer needs before clicking, kept in the tooltip instead of the card. */
export function launchTaxTitle(lt: NonNullable<ReturnType<typeof launchTaxActive>>): string {
  if (lt.unread)
    return (
      `Anti-snipe tax up to ${lt.pct}%, decaying to the ${lt.base}% base. ` +
      "Live rate did not read, so whether the window is still open is unknown - treat the base as the floor, not the price."
    );
  return (
    `A buy pays ${lt.now}% now, stepping down 5% at a time to the ${lt.base}% base (started at ${lt.pct}%). ` +
    (lt.secsLeft > 0 ? `About ${Math.ceil(lt.secsLeft / 60)} min left on the timer. ` : "The timer has expired. ") +
    (lt.volumeLeft > 0 ? `Holds until another ${lt.volumeLeft.toFixed(3)} of buy volume trades, so bots cannot outrun the clock.` : "")
  );
}

const W = 104;
const H = 34;

/**
 * The card's price trace. Self-contained (no chart library, no per-card state) and drawn
 * in a FIXED box, so a card whose series arrives late never resizes the grid around it.
 * The dashed rule is the opening price: the shape alone says "above where it started".
 */
function Spark({ data, tone }: { data: number[]; tone: "up" | "down" | "flat" }) {
  const pts = data.length >= 2 ? data : [data[0] ?? 0, data[0] ?? 0];
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const pad = 4;
  const stepX = W / (pts.length - 1);
  const y = (v: number) => (max === min ? H / 2 : H - pad - ((v - min) / span) * (H - pad * 2));
  const line = pts.map((v, i) => `${i ? "L" : "M"}${(i * stepX).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const stroke = tone === "flat" ? "#828b9e" : tone === "up" ? "#14f195" : "#ff5f6d";
  const id = `tc-spark-${tone}`; // three gradients for the whole grid, not one per card
  const y0 = y(pts[0]);
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden className="shrink-0">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.3" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* The opening-price rule only helps once there is a shape to compare it against;
          on a 2-point series it just doubles the line. */}
      {pts.length > 2 && tone !== "flat" && (
        <line x1="0" y1={y0} x2={W} y2={y0} stroke="#ffffff" strokeOpacity="0.14" strokeWidth="1" strokeDasharray="2 3" />
      )}
      <path d={`${line}L${W},${H}L0,${H}Z`} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={W} cy={y(pts[pts.length - 1])} r="2.4" fill={stroke} />
    </svg>
  );
}

type CardProps = {
  t: TokenSummary;
  baseSymbol?: string;
  /** All-networks feeds: the page that opens this token ON ITS OWN network, and that network's
   *  key (drawn as a logo on the avatar). Without them the card links to the active chain. */
  href?: string;
  chain?: string;
  /** The link leaves this site (STARKPad from UniPad's hosts): a plain anchor. */
  external?: boolean;
  /** Why it trends ("$84K vol 24h · 312 holders · 1.9× turnover"), added to the hover. */
  why?: string;
};

/** Module level (a stable component), so a re-render never remounts the card under the pointer. */
function CardLink({ to, external, title, children }: { to: string; external?: boolean; title: string; children: React.ReactNode }) {
  if (external) return <a href={to} className="group block h-full rounded-[20px]" title={title}>{children}</a>;
  return <WarmLink to={to} title={title}>{children}</WarmLink>;
}
// Warmed on hover / touch / focus, so the tap opens a page that is already fetched (lib/client/warmRoute.ts).
function WarmLink({ to, title, children }: { to: string; title: string; children: React.ReactNode }) {
  const warm = useWarmLink(to);
  return <Link href={to} className="group block h-full rounded-[20px]" title={title} {...warm}>{children}</Link>;
}

function Card({ t, baseSymbol = "ETH", href, chain, external, why }: CardProps) {
  const onCurve = t.mode === "CURVE" && !t.graduated;
  const spark = t.spark?.length ? t.spark : [t.priceBase, t.priceBase];
  const first = spark[0] || t.priceBase;
  const changePct = first ? ((t.priceBase - first) / first) * 100 : 0;
  const flat = Math.abs(changePct) < 0.05; // no real movement yet (freshly launched / no trades)
  const up = changePct >= 0;
  const lt = launchTaxActive(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const st = t.stats;
  const created = t.createdAt || st?.createdAt || 0;
  const age = ageShort(created, nowSec);
  const liq = money(st, st?.liquidityUsd, st?.liquidityBase, st?.why.liquidity);
  const vol = money(st, st?.volume24hUsd, st?.volume24hBase, st?.why.volume, { partial: st?.volumePartial });
  const dev = devHoldsChip(st, st === undefined ? t.devHoldsBps : undefined);
  const sold = devSoldFlag(st?.devSold, st?.quoteSymbol || t.quoteSymbol, st?.devWallets ?? 1);
  // Both dollar figures on this card are `<quote units> * <the quote asset's USD price>`, and
  // the card carries `unread` precisely so it can tell a rate that was READ from ./server/
  // prices' anchor. One doctrine for the whole app - see lib/usd.ts.
  const unit = t.quoteSymbol || baseSymbol;
  const stockPair = t.quote ? mirrorByAddress(t.quote) : null;
  const price = readUsd({ data: t, usd: t.priceUsd, base: t.priceBase, quoteSymbol: unit, kind: "price", emptyText: "-" });
  const mcap = readUsd({ data: t, usd: t.mcapUsd, base: t.mcapBase, quoteSymbol: unit });

  // "New" is a claim about AGE, so it needs one: a flat line on a week-old token is "flat", and a
  // token whose age is unknown is neither.
  const fresh = isNewLaunch(created, nowSec);

  const net = chain ? networkOf(chain) : undefined;
  const to = href ?? `/token/${t.address}`;
  return (
    <CardLink to={to} external={external} title={why ? `${t.description || t.name}\n${why}` : t.description || t.name}>
      <article className="glass card-link sheen-host rise-in relative flex h-full flex-col overflow-hidden rounded-[20px] p-4 sm:p-[18px]">
        <span className="absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-acc/65 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
        <div className="flex items-start gap-3">
          <span className="relative shrink-0">
            <Avatar address={t.address} symbol={t.symbol} size={44} logo={t.logo} />
            {/* a light specular sweep over the avatar when the card is hovered (no idle motion in the feed) */}
            <span className="sheen rounded-[12px]" aria-hidden />
            {chain && (
              <span className="absolute -bottom-1 -right-1 z-[3] grid place-items-center rounded-full bg-ink p-px" title={net?.label ?? chain}>
                <ChainLogo chainKey={chain} color={net?.color} label={net?.label} size={12} shape="coin" />
              </span>
            )}
          </span>
          <div className="min-w-0 flex-1">
            {/* The name gets the whole line - sharing it with the ticker truncated real
                names to "Autonomo…" on a 2-up grid. elementtiming marks the app's real
                first meaningful paint: the moment a token becomes readable. Spread-cast
                because React's JSX types do not carry the Element Timing attribute. */}
            <div {...({ elementtiming: "token-card" } as Record<string, string>)} className="truncate font-display text-[15px] font-semibold leading-tight tracking-[-0.025em] text-white">
              {t.name}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px]">
              <span className="shrink-0 font-mono font-medium text-white/55">${t.symbol}</span>
              {age && (
                <>
                  <span className="text-white/20">·</span>
                  <span className="shrink-0 font-mono text-white/60" title={`Launched ${new Date(created * 1000).toLocaleString("en-US")}`}>{age}</span>
                </>
              )}
              {fresh && <span className="chip-new !px-1.5 !py-0 !text-[10px]" title="Launched in the last 24 hours">New</span>}
              {/* Paired with a Uni stock (pair launcher): bought and sold in USDC, priced against e.g. UniTSLA */}
              {stockPair && <span className="chip gap-1 !px-1.5 !py-0 !text-[10px] border-emerald-400/30 bg-emerald-400/10 text-emerald-300" title={`Paired with ${stockPair.mirrorSymbol}`}><QuoteLogo address={stockPair.token} symbol={stockPair.mirrorSymbol} size={12} />{stockPair.symbol} pair</span>}
            </div>
          </div>
          {/* Market cap is the headline: it is the number people compare launches by. */}
          <div className="shrink-0 text-right">
            <div className="text-[11px] font-medium text-mut">mcap</div>
            <div className="font-mono text-[15px] font-bold leading-tight tracking-[-0.035em] tabular-nums text-white" title={mcap.title || undefined}>
              {mcap.text}
            </div>
          </div>
        </div>

        <div className="mt-3 flex items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              {flat ? (
                <span className="chip-mut">flat</span>
              ) : (
                <span className={`chip ${up ? "border-up/30 bg-up/10 text-up" : "border-down/30 bg-down/10 text-down"}`}>
                  {up ? <CaretUp size={11} /> : <CaretDown size={11} />} {Math.abs(changePct).toFixed(1)}%
                </span>
              )}
            </div>
            <div className="mt-1.5 font-mono text-[12px] tabular-nums text-white/60" title={price.title || undefined}>
              {price.text}
            </div>
          </div>
          <Spark data={spark} tone={flat ? "flat" : up ? "up" : "down"} />
        </div>

        {/* The market in four figures: liquidity (with the pair asset), 24h volume, age, and
            who is trading. Unknown is "–" with the reason on hover, never a zero. */}
        <div className="mt-3 grid grid-cols-3 gap-1.5">
          <StatTile label="Liquidity" value={liq.text} title={liq.known && st ? `${liq.title} Pool pair: ${st.pair.symbol}.` : liq.title} icon={<PairLogo s={st} size={13} />} />
          <StatTile label="Vol 24h" value={vol.text} title={vol.title} />
          {/* Holders (age is already under the name): read on-chain from the token's transfers. */}
          <StatTile
            label="Holders"
            value={st?.holders != null ? st.holders.toLocaleString("en-US") : DASH}
            title={st?.holders != null ? `${st.holders.toLocaleString("en-US")} wallets hold $${t.symbol}${st.topHolderPct != null ? ` · top holder ${st.topHolderPct.toFixed(1)}%` : ""}` : st?.why.holders || "Holders not read yet."}
          />
        </div>
        <BuySellBar s={st} className="mt-2.5" />

        {/* Everything that decides whether this token is safe to touch, in one strip. */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {sold && (
            <span className="chip-bad font-semibold" title={sold.title}>
              {sold.text}
            </span>
          )}
          <SectorBadge sector={t.sector} />
          <ModeBadge mode={t.mode} graduated={t.graduated} />
          {/* lpUnknown: a network whose feed does not read the LP disposition (all-networks feed). No badge beats a guessed one. */}
          {t.taxBps > 0 && <TaxBadge taxBps={t.taxBps} kind={t.tradeFee ? "fee" : "tax"} />}
          {lt && (
            // One place decides the words, because two surfaces render this chip and the
            // unknown case is exactly the one a second copy would forget.
            <span className={`chip ${lt.unread ? "border-mut/40 bg-mut/10 text-mut" : "border-warn/40 bg-warn/10 text-warn"}`} title={launchTaxTitle(lt)}>
              {lt.label}
            </span>
          )}
          {t.kyc && (
            <span className="chip border-up/40 bg-up/10 text-up" title="Creator identity verified by the platform">
              <Check size={11} /> KYC
            </span>
          )}
          {!hideDev(t.address, t.creator) && (
            <span className={dev.cls} title={dev.title}>
              {dev.text}
            </span>
          )}
          <UtilityStatus sector={t.sector} utilityUrl={t.utilityUrl} utilityLive={t.utilityLive} compact />
        </div>

        {onCurve && (
          <div className="mt-auto pt-3.5">
            <div className="mb-1.5 flex items-center justify-between text-[12px]">
              <span className="text-mut">Bonding curve</span>
              <span className="font-mono font-semibold text-acc tabular-nums">{(t.progressBps / 100).toFixed(0)}%</span>
            </div>
            <ProgressBar bps={t.progressBps} />
          </div>
        )}
      </article>
    </CardLink>
  );
}

/** Fields the card actually draws. A poll that returns the same numbers must not re-render
 *  a grid of these - the payload is re-parsed into fresh objects every time, so identity
 *  comparison would never hit. */
function same(a: CardProps, b: CardProps): boolean {
  if (a.baseSymbol !== b.baseSymbol || a.href !== b.href || a.chain !== b.chain || a.external !== b.external || a.why !== b.why) return false;
  const x = a.t;
  const y = b.t;
  if (
    x.address !== y.address ||
    x.name !== y.name ||
    x.symbol !== y.symbol ||
    x.description !== y.description ||
    x.logo !== y.logo ||
    x.sector !== y.sector ||
    x.mode !== y.mode ||
    x.graduated !== y.graduated ||
    x.priceBase !== y.priceBase ||
    x.priceUsd !== y.priceUsd ||
    x.mcapBase !== y.mcapBase ||
    x.mcapUsd !== y.mcapUsd ||
    x.progressBps !== y.progressBps ||
    x.createdAt !== y.createdAt ||
    x.taxBps !== y.taxBps ||
    x.tradeFee !== y.tradeFee ||
    x.launchTaxBps !== y.launchTaxBps ||
    x.currentTaxBps !== y.currentTaxBps ||
    x.launchTaxLeftSec !== y.launchTaxLeftSec ||
    x.launchTaxVolumeLeft !== y.launchTaxVolumeLeft ||
    x.lpMode !== y.lpMode ||
    x.kyc !== y.kyc ||
    x.devHoldsBps !== y.devHoldsBps ||
    x.utilityUrl !== y.utilityUrl ||
    x.utilityLive !== y.utilityLive ||
    x.quoteSymbol !== y.quoteSymbol ||
    // A poll where a read STARTED or STOPPED coming back changes what this card claims, and
    // the numbers beside it can be identical across that change. Compared as a joined string
    // because the list is short, ordered by its producer, and never hot.
    (x.unread ?? []).join("|") !== (y.unread ?? []).join("|") ||
    // A new stats pass is a new object with a new `at`; the same pass re-served is equal.
    (x.stats?.at ?? 0) !== (y.stats?.at ?? 0) ||
    (x.stats === null) !== (y.stats === null) ||
    (x.hot?.score ?? null) !== (y.hot?.score ?? null)
  ) {
    return false;
  }
  const sa = x.spark ?? [];
  const sb = y.spark ?? [];
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
  return true;
}

export const TokenCard = memo(Card, same);

/**
 * The loading card. Same markup skeleton as the real card - same avatar size, same number
 * of lines, same spacing - so the grid does not resize the moment the feed lands.
 */
export function TokenCardSkeleton({ curve = false }: { curve?: boolean }) {
  const bar = "skeleton rounded-md";
  return (
    <div className="glass flex h-full flex-col p-4">
      <div className="flex items-start gap-3">
        <div className="skeleton h-11 w-11 shrink-0 rounded-2xl" />
        <div className="min-w-0 flex-1">
          <div className={`${bar} h-4 w-2/3`} />
          <div className="mt-1.5 flex gap-1.5">
            <div className={`${bar} h-[18px] w-16`} />
            <div className={`${bar} h-[18px] w-14`} />
          </div>
        </div>
        <div className="shrink-0 space-y-1">
          <div className={`${bar} ml-auto h-4 w-14`} />
          <div className={`${bar} ml-auto h-[18px] w-12`} />
        </div>
      </div>
      <div className="mt-3 flex items-end justify-between gap-3">
        <div className="space-y-1.5">
          <div className={`${bar} h-3 w-20`} />
          <div className={`${bar} h-4 w-16`} />
          <div className={`${bar} h-3 w-10`} />
        </div>
        <div className={`${bar} h-[34px] w-[104px]`} />
      </div>
      <div className="mt-3 grid grid-cols-3 gap-1.5">
        <div className={`${bar} h-[46px]`} />
        <div className={`${bar} h-[46px]`} />
        <div className={`${bar} h-[46px]`} />
      </div>
      <div className={`${bar} mt-2.5 h-[22px] w-full`} />
      <div className="mt-2.5 flex gap-1.5">
        <div className={`${bar} h-[18px] w-20`} />
        <div className={`${bar} h-[18px] w-14`} />
      </div>
      {curve && (
        <div className="mt-auto pt-3">
          <div className={`${bar} mb-1.5 h-3 w-full`} />
          <div className={`${bar} h-2 w-full`} />
        </div>
      )}
    </div>
  );
}
