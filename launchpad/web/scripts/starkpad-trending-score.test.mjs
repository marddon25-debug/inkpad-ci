// STARKPad's Trending score (owner 2026-12-12: "a good algo for trending"): lib/starknet/trendingScore.ts. Organic,
// hard to game, unknown never zero; featured tokens are pinned, never boosted in the score.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/starknet/trendingScore.ts");
const F = await import("../lib/starknet/featuredTokens.ts");
const B = await import("../lib/starknet/boardRows.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW = 1_900_000_000;
const base = { vol24hUsd: null, txns24h: null, ch24h: null, liqUsd: null, holders: null, createdAtMs: 0, lastTradeAt: null };
const score = (o) => S.trendingScore({ ...base, ...o }, NOW).score;
const buy = (wallet, usd, t, side = "buy") => ({ wallet, side, usd, t: NOW - t });

test("wash-heavy loses to organic: round trips and self-trades are dropped, the same volume from many wallets wins", () => {
  // one wallet flipping $1k in and out every 2 minutes, plus self-trades: $48k of raw volume
  const wash = [];
  for (let k = 0; k < 20; k++) { wash.push(buy("0xw", 1000, 3000 - k * 120), buy("0xw", 1000, 2940 - k * 120, "sell")); }
  wash.push({ wallet: "0xz", side: "buy", usd: 8000, t: NOW - 100, to: "0xz" });
  // 40 distinct buyers and 10 sellers, $12k
  const organic = [];
  for (let k = 0; k < 40; k++) organic.push(buy(`0xb${k}`, 250, 200 + k * 60));
  for (let k = 0; k < 10; k++) organic.push(buy(`0xs${k}`, 200, 300 + k * 60, "sell"));
  const c = S.cleanTape(wash, NOW);
  assert.equal(c.vol24hUsd, 0, "every wash leg cancels; the self-trade is dropped");
  assert.ok(c.roundTripShare > 0.99);
  const w = S.trendingScore({ ...base, trades: wash, holders: 50, lastTradeAt: NOW - 60, liqUsd: 20_000 }, NOW);
  const o = S.trendingScore({ ...base, trades: organic, holders: 50, lastTradeAt: NOW - 60, liqUsd: 20_000 }, NOW);
  assert.ok(o.score > w.score * 2, `organic ${o.score} vs wash ${w.score}`);
  assert.ok(w.gates.some((g) => g.key === "cycling"));
  assert.ok(w.gates.some((g) => g.key === "thin"));
});

test("a single-whale pump: capped wallet share, capped price move, gated as thin / one wallet", () => {
  const whale = [buy("0xwhale", 50_000, 600)];
  const crowd = Array.from({ length: 30 }, (_, k) => buy(`0xc${k}`, 300, 300 + k * 50));
  const c = S.cleanTape(whale, NOW);
  assert.equal(c.vol24hUsd, 50_000 * S.WALLET_CAP, "one wallet counts for at most WALLET_CAP of the volume");
  const pump = S.trendingScore({ ...base, trades: whale, ch1h: 900, lastTradeAt: NOW - 600, holders: 40 }, NOW);
  const real = S.trendingScore({ ...base, trades: crowd, ch1h: 25, lastTradeAt: NOW - 300, holders: 40 }, NOW);
  assert.ok(real.score > pump.score, `crowd ${real.score} vs whale ${pump.score}`);
  assert.ok(pump.gates.some((g) => g.key === "oneWallet") && pump.gates.some((g) => g.key === "thin"));
  // the price term saturates: +900% scores like +100%
  assert.equal(score({ ch24h: 900, vol24hUsd: 5000, holders: 10, lastTradeAt: NOW - 60 }), score({ ch24h: 100, vol24hUsd: 5000, holders: 10, lastTradeAt: NOW - 60 }));
});

test("new vs old: the same activity scores higher on a new token, and the boost fades", () => {
  const act = { vol24hUsd: 20_000, txns24h: 80, holders: 120, lastTradeAt: NOW - 120, ch24h: 10 };
  const fresh = score({ ...act, createdAtMs: (NOW - 3_600) * 1000 });
  const week = score({ ...act, createdAtMs: (NOW - 7 * 86_400) * 1000 });
  const year = score({ ...act, createdAtMs: (NOW - 365 * 86_400) * 1000 });
  assert.ok(fresh > week && week >= year, `${fresh} ${week} ${year}`);
  assert.ok(fresh / year < 1.31, "at most +30%");
  assert.ok(week / year < 1.01, "faded within a week");
});

test("ties keep the given order; equal inputs score equal", () => {
  const a = { token: "a", vol24hUsd: 1000, txns24h: 10, ch24h: 1, liqUsd: null, holders: 20, createdAtMs: 0, lastTradeAt: NOW - 60 };
  const list = [a, { ...a, token: "b" }, { ...a, token: "c" }];
  assert.deepEqual(S.rankByTrending(list, (x) => x, NOW).map((x) => x.token), ["a", "b", "c"]);
  assert.deepEqual(S.rankByTrending([...list].reverse(), (x) => x, NOW).map((x) => x.token), ["c", "b", "a"]);
});

test("unknown is never zero: unread terms are left out and named; too little read = null, ranked last", () => {
  const blind = S.trendingScore({ ...base }, NOW);
  assert.equal(blind.score, null);
  assert.ok(blind.unread.includes("vol24h") && blind.unread.includes("buyers"));
  // a token with unknown holders is not scored as one with ZERO holders
  const unknownHolders = score({ vol24hUsd: 5000, txns24h: 30, lastTradeAt: NOW - 60, ch24h: 5, holders: null });
  const zeroHolders = score({ vol24hUsd: 5000, txns24h: 30, lastTradeAt: NOW - 60, ch24h: 5, holders: 0 });
  assert.ok(unknownHolders > zeroHolders);
  // the trade count stands in for unread buyers, and buyers stays named as unread
  const r = S.trendingScore({ ...base, vol24hUsd: 5000, txns24h: 30, lastTradeAt: NOW - 60, holders: 10 }, NOW);
  assert.ok(r.unread.includes("buyers") && r.terms.buyers > 0);
  const ranked = S.rankByTrending([{ k: "blind", ...base }, { k: "seen", ...base, vol24hUsd: 100, txns24h: 5, holders: 5, lastTradeAt: NOW - 3600 }], (x) => x, NOW);
  assert.deepEqual(ranked.map((x) => x.k), ["seen", "blind"]);
});

test("gates: unlocked / look-alike / no liquidity push a token down; depth caps volume over liquidity", () => {
  const act = { vol24hUsd: 20_000, txns24h: 80, holders: 120, lastTradeAt: NOW - 120, ch24h: 10, liqUsd: 30_000 };
  const clean = score(act);
  assert.ok(score({ ...act, flags: { unlocked: true } }) < clean * 0.2);
  assert.ok(score({ ...act, flags: { lookalike: true } }) < clean * 0.25);
  assert.ok(score({ ...act, liqUsd: 200 }) < clean * 0.5);
  assert.ok(S.trendingScore({ ...base, ...act, vol24hUsd: 2_000_000, liqUsd: 10_000 }, NOW).gates.some((g) => g.key === "depth"));
});

test("the board's Trending sort has no featured boost: $STARKPAD ranks on its own activity; pins are separate", () => {
  const SP = F.STARKPAD_PIN, PERPS = F.FEATURED_EXTRA[0].token;
  const row = (token, o = {}) => ({ token, symbol: token.slice(0, 6), name: token, quoteSymbol: "STRK", source: "launchy", priceUsd: 1, ch5m: null, ch1h: null, ch6h: null, ch24h: null, volUsd: null, liqUsd: null, mcapUsd: null, txns: null, holders: null, createdAt: 0, lastTradeAt: null, ...o });
  const rows = [row(SP, { source: "featured", volUsd: 10, txns: 2, holders: 5, lastTradeAt: NOW - 80_000 }), row("0xa", { volUsd: 50_000, txns: 300, holders: 400, lastTradeAt: NOW - 30 }), row(PERPS, { volUsd: 5, txns: 1, holders: 3, lastTradeAt: NOW - 80_000 })];
  const view = B.viewRows(rows, "trending", { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false }, "trend", true, NOW * 1000);
  assert.equal(view[0].token, "0xa", "the busiest token is #1, not the featured one");
  const split = B.trendingSplit(view, NOW * 1000, undefined, rows);
  assert.deepEqual(split.pinned.map((r) => r.token), [SP, PERPS], "$STARKPAD, then STARKPerps, pinned");
  assert.ok(split.organic.some((r) => r.token === SP) && split.organic.some((r) => r.token === PERPS), "both keep their honest ranked place");
});

test("STARKs Ecosystem tag: exactly that text, STARKPerps only; the pill never says who built it", () => {
  assert.equal(F.ECOSYSTEM_TAG, "STARKs Ecosystem");
  assert.equal(F.ecosystemTagOf(F.FEATURED_EXTRA[0].token), "STARKs Ecosystem");
  assert.equal(F.ecosystemTagOf("0x5024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd"), "STARKs Ecosystem");
  assert.equal(F.ecosystemTagOf(F.STARKPAD_PIN), null);
  assert.doesNotMatch(F.ECOSYSTEM_HINT, /built by|made by|by the STARKPad team|STARKPad team/i);
  assert.doesNotMatch(S.TRENDING_HOW, /launchy/i);
  for (const f of ["components/starknet/MarketGrid.tsx", "components/starknet/PhoneBoard.tsx", "components/starknet/MarketList.tsx", "components/starknet/TerminalBoard.tsx", "components/starknet/DiscoverSections.tsx", "components/starknet/FeaturedSide.tsx", "components/starknet/StarkpadTrendingBar.tsx", "components/starknet/PinnedFeatured.tsx", "components/TerminalSearch.tsx", "components/starknet/TokenSearch.tsx", "app/(site)/terminal/[address]/page.tsx", "components/bundle/DeskTokenPicker.tsx"]) {
    assert.match(read(f), /EcosystemPill/, `${f} renders the tag`);
  }
});

test("the pinned Featured block: $STARKPAD then STARKPerps on every board, no rank", () => {
  assert.deepEqual(F.featuredPins([{ token: F.FEATURED_EXTRA[0].token }, { token: "0x1" }, { token: F.STARKPAD_PIN }]).map((i) => i.token), [F.STARKPAD_PIN, F.FEATURED_EXTRA[0].token]);
  const grid = read("components/starknet/MarketGrid.tsx");
  assert.match(grid, /<PinnedFeatured items=\{phonePins\}/);
  assert.doesNotMatch(grid, /exclude,/, "featured tokens are no longer cut from the ranked grid");
  assert.doesNotMatch(read("lib/starknet/marketGrid.ts"), /source === "featured" \? 1e9/, "no fake rank");
  assert.match(read("components/starknet/StarkpadTrendingBar.tsx"), /pinTrending\(list0, featuredPins\(items\)\)\.pinned/);
  assert.match(read("components/TerminalSearch.tsx"), /data-search-featured/);
});
