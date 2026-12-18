"use client";

// /simulate — an EASY, no-transaction dry run of the real Arc launch (ArcV4LauncherAS + PadV4Venue). It mirrors the
// /create form (name, ticker, image, USDC pair, $5k opening mcap, Advanced taxes) and adds a bundle step, then shows
// the resulting price, mcap, per-wallet supply, fees, and what a follow-on buy/sell does. Pure client math built on
// the SAME libraries the live pad uses — lib/arcV4Math (seed range + price + position), lib/arcV4Quote (the v4
// single-range exact-in quote with the fee-taking hook) and lib/arcAntiSnipe (the pro-rata bundle split) — so the
// numbers track the chain without running anything. Nothing here signs or sends.

import { useMemo, useState, type ReactNode, type ChangeEvent } from "react";
import { ARC_V4_SUPPLY, arcV4Price, arcV4SeedRange, arcV4PositionAmounts } from "@/lib/arcV4Math";
import { arcCandidateSqrtPriceAtTick } from "@/lib/arcCandidatePreparation";
import { quoteArcV4, type V4PoolState } from "@/lib/arcV4Quote";
import { arcAsBundleShares } from "@/lib/arcAntiSnipe";
import { fmtUsd, fmtUsdCompact, fmtCompact, fmtPct } from "@/lib/format";

// Live ArcV4LauncherAS defaults (contracts/src/arc/v2/ArcV4LauncherAS.sol). The simulator starts from these; the
// Advanced panel lets a creator try their own taxes / anti-snipe exactly as /create does.
const SUPPLY_WHOLE = 1_000_000_000;
const DEFAULT_MCAP_USD = 5_000; // DEFAULT_OPEN_MCAP_USDC
const PLATFORM_FEE_BPS = 100; // DEFAULT_PLATFORM_FEE_BPS, per side (buy + sell)
const PLATFORM_SUPPLY_BPS = 100; // platformSupplyBps, 1% of supply to the platform
const DEFAULT_PREMIUM_BPS = 3_000; // DEFAULT_OPENING_PREMIUM_BPS (anti-snipe), 30% at block 0
const DEFAULT_WINDOW_SECS = 300; // DEFAULT_OPENING_WINDOW
const MAX_OPENING_TOTAL_BPS = 6_000; // the hook's combined opening-buy cap (never bricks a buy)
const APP_FEE_BPS = 30; // PadFeeRouter app fee on the input, 0.3%
const T0 = false; // token is currency1 (Arc USDC 0x3600…0000 sorts below most token addresses)

const usdcRaw = (dollars: number) => BigInt(Math.max(0, Math.round(dollars * 1e6)));
const tok = (raw: bigint) => Number(raw) / 1e18;
const clampPremium = (platform: number, creator: number, premium: number) =>
  Math.max(0, Math.min(premium, MAX_OPENING_TOTAL_BPS - platform - creator));

interface OpeningPool {
  state: V4PoolState;
  price: number; // USDC per whole token
  mcap: number; // USDC, on the full 1e9 supply (FDV)
  sellableRaw: bigint;
}

/** The pool the venue seeds at open: single-sided token over [lower, upper], price at the top edge (token=currency1),
 *  carrying the sellable supply (full supply minus the 1% platform cut). Matches lib/server/arcLauncherRead. */
function openingPool(mcapUsd: number): OpeningPool {
  const mcapRaw = usdcRaw(mcapUsd);
  const { lower, upper } = arcV4SeedRange(mcapRaw, T0);
  const sqrt = arcCandidateSqrtPriceAtTick(T0 ? lower : upper); // single-sided token edge
  const sellableRaw = (ARC_V4_SUPPLY * BigInt(10_000 - PLATFORM_SUPPLY_BPS)) / 10_000n;
  const probeL = 10n ** 24n;
  const held = arcV4PositionAmounts(probeL, sqrt, lower, upper, T0).token;
  const liquidity = held > 0n ? (probeL * sellableRaw) / held : 0n;
  const state: V4PoolState = { sqrtPriceX96: sqrt, liquidity, lower, upper, tokenIsCurrency0: T0, lpFeePips: 0 };
  const price = arcV4Price(sqrt, T0);
  return { state, price, mcap: price * SUPPLY_WHOLE, sellableRaw };
}

/** One exact-input buy: the 0.3% app fee comes off the USDC input, then the hook fee off the token output. Returns the
 *  tokens out and the pool state after (so the next buy / a follow-on trade continues from the moved price). */
function buy(state: V4PoolState, usdcIn: bigint, hookFeeBps: number) {
  const appFee = (usdcIn * BigInt(APP_FEE_BPS)) / 10_000n;
  const q = quoteArcV4(state, "buy", usdcIn - appFee, 0, hookFeeBps);
  return { out: q.out, appFee, impactBps: q.priceImpactBps, next: { ...state, sqrtPriceX96: q.sqrtAfter } };
}

function sell(state: V4PoolState, tokenIn: bigint, hookFeeBps: number) {
  const q = quoteArcV4(state, "sell", tokenIn, 0, hookFeeBps);
  return { out: q.out, impactBps: q.priceImpactBps, next: { ...state, sqrtPriceX96: q.sqrtAfter } };
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <span className="hint">{label}</span>
      <span className="text-right font-medium tabular-nums">{children}</span>
    </div>
  );
}

export function SimLaunch() {
  const [name, setName] = useState("My Token");
  const [ticker, setTicker] = useState("MYT");
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [mcapUsd, setMcapUsd] = useState(DEFAULT_MCAP_USD);
  const [advanced, setAdvanced] = useState(false);
  const [creatorBuyPct, setCreatorBuyPct] = useState(0); // creator tax, buy side (%)
  const [creatorSellPct, setCreatorSellPct] = useState(0); // creator tax, sell side (%)
  const [premiumPct, setPremiumPct] = useState(DEFAULT_PREMIUM_BPS / 100); // anti-snipe opening premium (%)
  const [windowSecs, setWindowSecs] = useState(DEFAULT_WINDOW_SECS);

  const [wallets, setWallets] = useState(5);
  const [perWalletUsd, setPerWalletUsd] = useState(50);
  const [followBuyUsd, setFollowBuyUsd] = useState(50);

  function onImage(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    setImageUrl(f ? URL.createObjectURL(f) : null); // local preview only, never uploaded
  }

  const sim = useMemo(() => {
    const mcap = Math.min(10_000_000, Math.max(1_000, mcapUsd || 0)); // MIN/MAX_OPEN_MCAP_USDC
    const op = openingPool(mcap);
    const creatorBuyBps = Math.round(Math.max(0, Math.min(10, creatorBuyPct)) * 100);
    const creatorSellBps = Math.round(Math.max(0, Math.min(10, creatorSellPct)) * 100);
    // 10%/side cap: platform + creator never exceeds 1000 bps (ArcDynFeeHookAS.MAX_TOTAL_FEE_BPS_SIDE).
    const buyBase = Math.min(1_000, PLATFORM_FEE_BPS + creatorBuyBps);
    const sellBase = Math.min(1_000, PLATFORM_FEE_BPS + creatorSellBps);
    const premiumBps = clampPremium(PLATFORM_FEE_BPS, creatorBuyBps, Math.round(Math.max(0, Math.min(50, premiumPct)) * 100));

    const n = Math.max(0, Math.floor(wallets || 0));
    const each = usdcRaw(Math.max(0, perWalletUsd || 0));
    const amounts = Array.from({ length: n }, () => each);
    const totalUsdc = each * BigInt(n);

    // THE BUNDLE = the launch's own seed buy (launchAndBundle): ONE aggregate buy of the whole bundle, EXEMPT from the
    // anti-snipe premium, then the tokens split pro-rata. Fee on the buy is the base buy side only.
    let bundle: null | { totalUsdc: bigint; appFee: bigint; tokensOut: bigint; shares: bigint[]; impactBps: number; stateAfter: V4PoolState; priceAfter: number; mcapAfter: number } = null;
    let state = op.state;
    if (n > 0 && each > 0n) {
      const b = buy(op.state, totalUsdc, buyBase);
      const shares = arcAsBundleShares(amounts, b.out);
      state = b.next;
      bundle = {
        totalUsdc, appFee: b.appFee, tokensOut: b.out, shares, impactBps: b.impactBps,
        stateAfter: b.next, priceAfter: arcV4Price(b.next.sqrtPriceX96, T0), mcapAfter: arcV4Price(b.next.sqrtPriceX96, T0) * SUPPLY_WHOLE,
      };
    }

    // FOLLOW-ON, from the post-bundle price. A normal buyer AFTER the seed pays base buy + the FULL opening premium
    // (block 0), capped at 60% combined. The matching outside-sniper round trip shows the anti-snipe cost.
    const followIn = usdcRaw(Math.max(0, followBuyUsd || 0));
    const followHookBuy = Math.min(MAX_OPENING_TOTAL_BPS, buyBase + premiumBps);
    const fb = followIn > 0n ? buy(state, followIn, followHookBuy) : null;
    // That same buyer selling straight back (sells never pay the premium): the immediate round-trip result.
    const fs = fb && fb.out > 0n ? sell(fb.next, fb.out, sellBase) : null;
    const roundTripOut = fs ? fs.out : 0n;

    return {
      mcap, opening: op, buyBase, sellBase, premiumBps, creatorBuyBps, creatorSellBps,
      platformSupplyTokens: (SUPPLY_WHOLE * PLATFORM_SUPPLY_BPS) / 10_000,
      n, bundle,
      follow: fb ? { in: followIn, out: fb.out, impactBps: fb.impactBps, roundTripOut, premiumBps: followHookBuy - buyBase } : null,
    };
  }, [mcapUsd, creatorBuyPct, creatorSellPct, premiumPct, windowSecs, wallets, perWalletUsd, followBuyUsd]);

  const initials = (ticker || name || "?").replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase() || "?";

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {/* ── 1. the launch form (mirror of /create) ───────────────────────────── */}
      <section className="card space-y-3 p-4">
        <h2 className="font-display text-lg font-bold">1 · Your launch</h2>
        <div className="flex items-center gap-3">
          <label className="relative grid h-14 w-14 shrink-0 cursor-pointer place-items-center overflow-hidden rounded-full border border-white/15 bg-white/5 text-sm font-bold">
            {imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={imageUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <span className="text-gradient">{initials}</span>
            )}
            <input type="file" accept="image/*" onChange={onImage} className="absolute inset-0 cursor-pointer opacity-0" />
          </label>
          <div className="grid flex-1 grid-cols-2 gap-2">
            <div>
              <div className="label">Name</div>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
            </div>
            <div>
              <div className="label">Ticker</div>
              <input className="input" value={ticker} onChange={(e) => setTicker(e.target.value.toUpperCase())} maxLength={10} />
            </div>
          </div>
        </div>

        <div>
          <div className="label">Pair</div>
          <div className="input flex items-center justify-between opacity-80">
            <span>USDC</span>
            <span className="hint">Arc · fixed</span>
          </div>
        </div>

        <div>
          <div className="label">Starting market cap</div>
          <div className="flex items-center gap-2">
            <input
              type="range" min={1_000} max={50_000} step={500} value={Math.min(50_000, mcapUsd)}
              onChange={(e) => setMcapUsd(Number(e.target.value))} className="flex-1"
            />
            <input
              type="number" className="input w-28" value={mcapUsd} min={1_000} max={10_000_000}
              onChange={(e) => setMcapUsd(Number(e.target.value))}
            />
          </div>
          <p className="hint mt-1">FDV at open, on the full {fmtCompact(SUPPLY_WHOLE)} supply. $1k-$10M.</p>
        </div>

        <button type="button" className="btn-ghost btn-sm" onClick={() => setAdvanced((v) => !v)}>
          {advanced ? "Hide" : "Advanced"} · taxes & anti-snipe
        </button>
        {advanced && (
          <div className="grid grid-cols-2 gap-2 rounded-lg border border-white/10 p-3">
            <div>
              <div className="label">Creator buy tax %</div>
              <input type="number" className="input" value={creatorBuyPct} min={0} max={10} step={0.1} onChange={(e) => setCreatorBuyPct(Number(e.target.value))} />
            </div>
            <div>
              <div className="label">Creator sell tax %</div>
              <input type="number" className="input" value={creatorSellPct} min={0} max={10} step={0.1} onChange={(e) => setCreatorSellPct(Number(e.target.value))} />
            </div>
            <div>
              <div className="label">Anti-snipe premium %</div>
              <input type="number" className="input" value={premiumPct} min={0} max={50} step={1} onChange={(e) => setPremiumPct(Number(e.target.value))} />
            </div>
            <div>
              <div className="label">Decay window (s)</div>
              <input type="number" className="input" value={windowSecs} min={0} max={259_200} step={30} onChange={(e) => setWindowSecs(Number(e.target.value))} />
            </div>
            <p className="hint col-span-2">
              Platform fee is 1%/side (fixed, lower-only). With the creator tax the total per side is capped at 10%.
              The opening premium decays to 0 over the window and is paid to the platform; your bundle seed is exempt.
            </p>
          </div>
        )}
      </section>

      {/* ── 2. the bundle ────────────────────────────────────────────────────── */}
      <section className="card space-y-3 p-4">
        <h2 className="font-display text-lg font-bold">2 · Bundle</h2>
        <p className="hint">One transaction seeds the opening buy and splits the tokens across your wallets, pro-rata, exactly as the real launch bundle does.</p>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <div className="label">Wallets</div>
            <input type="number" className="input" value={wallets} min={0} max={50} onChange={(e) => setWallets(Number(e.target.value))} />
          </div>
          <div>
            <div className="label">USDC per wallet</div>
            <input type="number" className="input" value={perWalletUsd} min={0} step={5} onChange={(e) => setPerWalletUsd(Number(e.target.value))} />
          </div>
        </div>
        <Row label="Bundle total">{fmtUsd(sim.n * (perWalletUsd || 0))}</Row>
        {sim.bundle ? (
          <>
            <Row label="Tokens bought">{fmtCompact(tok(sim.bundle.tokensOut))} {ticker}</Row>
            <Row label="Per wallet">{fmtCompact(tok(sim.bundle.shares[0] ?? 0n))} {ticker}</Row>
            <Row label="Each wallet owns">{fmtPct((tok(sim.bundle.shares[0] ?? 0n) / SUPPLY_WHOLE) * 100, { dp: 3 })} of supply</Row>
            <Row label="Bundle owns">{fmtPct((tok(sim.bundle.tokensOut) / SUPPLY_WHOLE) * 100, { dp: 2 })} of supply</Row>
            <Row label="Price impact">{fmtPct(sim.bundle.impactBps / 100, { dp: 2 })}</Row>
          </>
        ) : (
          <p className="hint">Set wallets and a per-wallet size to see the split.</p>
        )}
      </section>

      {/* ── 3. the result ────────────────────────────────────────────────────── */}
      <section className="card space-y-3 p-4 lg:col-span-2">
        <h2 className="font-display text-lg font-bold">3 · Result <span className="hint font-normal">· no transaction, modelled on the live pad</span></h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="rounded-lg border border-white/10 p-3">
            <div className="hint mb-1">At open</div>
            <Row label="Price">{fmtUsd(sim.opening.price)}</Row>
            <Row label="Market cap">{fmtUsdCompact(sim.opening.mcap)}</Row>
            <Row label="LP (seeded)">{fmtPct((Number(sim.opening.sellableRaw) / Number(ARC_V4_SUPPLY)) * 100, { dp: 0 })} · locked 90d → platform</Row>
          </div>
          <div className="rounded-lg border border-white/10 p-3">
            <div className="hint mb-1">After the bundle</div>
            {sim.bundle ? (
              <>
                <Row label="Price">{fmtUsd(sim.bundle.priceAfter)}</Row>
                <Row label="Market cap">{fmtUsdCompact(sim.bundle.mcapAfter)}</Row>
                <Row label="Up">{fmtPct((sim.bundle.priceAfter / sim.opening.price - 1) * 100, { dp: 1, sign: true })}</Row>
              </>
            ) : (
              <p className="hint">No bundle.</p>
            )}
          </div>
          <div className="rounded-lg border border-white/10 p-3">
            <div className="hint mb-1">Fees & cuts</div>
            <Row label="Creation fee">{fmtUsd(0)}</Row>
            <Row label="Platform supply">{fmtCompact(sim.platformSupplyTokens)} {ticker} <span className="hint">(1%)</span></Row>
            <Row label="Buy fee / side">{fmtPct(sim.buyBase / 100, { dp: 2 })}</Row>
            <Row label="Sell fee / side">{fmtPct(sim.sellBase / 100, { dp: 2 })}</Row>
            {sim.bundle && <Row label="App fee (0.3%)">{fmtUsd(Number(sim.bundle.appFee) / 1e6)}</Row>}
          </div>
        </div>

        {/* follow-on + anti-snipe check */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-white/10 p-3 space-y-1">
            <div className="hint mb-1">Follow-on buy (from the post-bundle price)</div>
            <div className="flex items-center gap-2">
              <input type="number" className="input w-28" value={followBuyUsd} min={0} step={5} onChange={(e) => setFollowBuyUsd(Number(e.target.value))} />
              <span className="hint">USDC</span>
            </div>
            {sim.follow && sim.follow.out > 0n ? (
              <>
                <Row label="Tokens out">{fmtCompact(tok(sim.follow.out))} {ticker}</Row>
                <Row label="Price impact">{fmtPct(sim.follow.impactBps / 100, { dp: 2 })}</Row>
                {sim.follow.premiumBps > 0 && <Row label="Anti-snipe now">+{fmtPct(sim.follow.premiumBps / 100, { dp: 1 })} <span className="hint">(block 0, to platform)</span></Row>}
              </>
            ) : (
              <p className="hint">Enter a USDC amount.</p>
            )}
          </div>
          <div className="rounded-lg border border-white/10 p-3 space-y-1">
            <div className="hint mb-1">…and selling it straight back</div>
            {sim.follow && sim.follow.roundTripOut > 0n ? (
              <>
                <Row label="USDC back">{fmtUsd(Number(sim.follow.roundTripOut) / 1e6)}</Row>
                <Row label="Round-trip result">
                  {fmtPct((Number(sim.follow.roundTripOut) / Number(sim.follow.in) - 1) * 100, { dp: 1, sign: true })}
                </Row>
                <p className="hint">
                  A block-0 sniper loses fees + the opening premium + impact on an instant flip, which is what the
                  anti-snipe window is for. Your bundle seed paid no premium.
                </p>
              </>
            ) : (
              <p className="hint">-</p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
