// The token's data on the Bundler's page: its figures, the chart, every trade and who holds it (components/inkpad/InkDeskData.tsx),
// and the wallets' own list with what they made of it (InkDeskWallets.tsx in components/bundle/MultiChainBundle.tsx). Played on the
// made-up Ink of inkpad-launchfix-world.mjs: what the site's own addresses answer stands in C.api.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import * as WORLD from "./inkpad-launchfix-world.mjs";
const { all, app, at, button, calm, draw, E, end, files, leave, leaveAll, makeInk, ME, pause, press, say, setAccount, shown, skip, store, text, toasts, TOKEN, type, until, wallet } = WORLD;

beforeEach(() => WORLD.speed(30));
afterEach(async () => { WORLD.speed(60); wallet.polls = false; setAccount(ME); await calm(); leaveAll(); await skip(120_000, 100); });
after(end);
const low = (a) => String(a).toLowerCase(), who = (n) => `0x5eed${n.toString(16).padStart(36, "0")}`, H = await app("lib/inkpad/holderBook.ts"), { inkAddr: short } = await app("lib/inkpad/address.ts");

/** The site's list of trades, oldest first: [seconds ago, who, "buy" or "sell", ETH, tokens]. Each leaves the price it was made at. */
const tape = (...rows) => rows.map(([ago, trader, side, baseAmount, tokenAmount], i) => ({ time: Math.floor(Date.now() / 1000) - ago, side, venue: "pool", trader, baseAmount, tokenAmount, priceBase: baseAmount / tokenAmount, txHash: `0x${(i + 1).toString(16).padStart(64, "0")}` }));
/** Two wallets of the desk, the connected one and four others: one that gained and left, one that was sent its tokens. */
const story = () => tape([172_800, who(11), "buy", 1, 1_000_000], [90_000, who(12), "buy", 2, 1_000_000], [10_800, who(1), "buy", 0.99, 990_000], [7_200, who(2), "buy", 0.495, 247_500],
  [3_600, who(12), "sell", 3, 1_000_000], [1_800, who(13), "buy", 3, 1_000_000], [600, who(1), "sell", 0.99, 330_000], [300, ME, "buy", 0.6, 200_000]);
const HELD = [[who(11), 1_000_000], [who(13), 1_000_000], [who(1), 660_000], [who(14), 500_000], [who(2), 247_500], [ME, 200_000]];
const market = (more) => ({ market: { priceBase: 3e-6, priceUsd: 0.0075, quoteUsd: 2500, quoteSymbol: "WETH", liquidityBase: 12, volume24hBase: 1, buys24h: 7, sells24h: 7, priceChange24hPct: 7, holders: 99, topHolders: [{ pct: 5 }, { pct: 4 }], ...more } });
const NAMES = { token: TOKEN, symbol: "INKY", wallets: [who(1), who(2)], look: null };
/** The panel by itself. What it is told by the desk can change while it stands there; `looks`: the wallets it asked to look at. */
async function panel(C, api = {}, props = {}) {
  Object.assign(C.api, { "/market": market(), "/trades": { trades: story() }, "/holders": { n: 8, count: 6, born: 1, creator: who(11), rows: HELD } }, api);
  for (const k of Object.keys(api)) if (!api[k]) delete C.api[k];
  const looks = [], give = async (more) => { h.props = { ...h.props, ...more }; h.render(); await pause(30); };
  const h = await draw("components/inkpad/InkDeskData.tsx?real", "InkDeskData", { ...NAMES, ...props, onLook: (a) => { looks.push(a); void give({ look: a }); } });
  await pause(500);
  return { h, looks, give };
}
/** What stands in the well of that name (in this part of the page). */
const fig = (h, name) => { const f = all(h).find((e) => e.props?.className === "ink-dk-fig" && text(all(e).find((x) => x.type === "dt")) === name); return f ? all(f).filter((x) => x.type === "dd").map((x) => text(x).replace(/\s+/g, " ").trim()).join(" | ") : undefined; };
const figs = (h, ...names) => Object.fromEntries(names.map((k) => [k, fig(h, k)]));
const lists = (h) => at(h, "data-desk-lists"), linked = (e) => all(e).find((x) => x.type === "a").props.href.split("/").at(-1);
const cells = (row) => Object.fromEntries(all(row).filter((e) => e.type !== "#" && e.props?.["data-c"] && !["has", "did"].includes(e.props["data-c"])).map((e) => [e.props["data-c"], text(e).replace(/\s+/g, " ").trim()]));
const trades = (h) => all(h).filter((e) => e.type === "tr" && e.props["data-side"]), holders = (h) => { const l = at(h, "data-desk-holders"); return l ? all(l).filter((e) => e.type === "li") : []; };

test("the token's figures, each from what the site read, and the chart with my own trades marked", async () => {
  const { h } = await panel(await makeInk());
  assert.deepEqual(figs(h, "Market cap", "24h", "Price", "Liquidity", "Volume 24h", "Holders", "Top 10", "Trades 24h"), { "Market cap": "$7.5M", "24h": "+50.0%", Price: "$0.0075", Liquidity: "$30K", "Volume 24h": "$22.7K", Holders: "6", "Top 10": "0.36%", "Trades 24h": "4 buys / 2 sells" });
  const c = shown.chart; assert.equal(c.trades.length, 8); assert.equal(c.supply, 1_000_000_000); assert.equal(c.usd, true); assert.deepEqual(c.quote, { symbol: "ETH", usd: 2500 }); assert.equal(c.creator, who(11));
  assert.deepEqual([...c.dev].sort(), [low(ME), who(1), who(2)].sort()); assert.match(text(h), /Your buysYour sells/);
  assert.doesNotMatch(text(h), /WETH/i);
});

test("trades: newest first, in dollars and ETH and with the market cap at each; whose, and which side", async () => {
  const { h } = await panel(await makeInk()), rows = () => trades(h).map((r) => [r.props["data-side"], low(linked(r))]);
  assert.match(text(button(h, "data-desk-tab")), /^Trades 8$/); assert.equal(trades(h).length, 8);
  assert.deepEqual(cells(trades(h)[0]), { side: "Buy", amount: "200K INKY", value: "$1,500.00", coin: "0.6 ETH", cap: "$7.5M", who: `${short(ME)}You`, time: "5m", tx: "" });
  assert.match(cells(trades(h)[1]).who, /W1$/); assert.equal(cells(trades(h)[7]).cap, "$2.5M"); assert.match(cells(trades(h)[7]).who, /Creator$/);
  await press(h, "Mine", 30); assert.deepEqual(rows(), [["buy", low(ME)], ["sell", who(1)], ["buy", who(2)], ["buy", who(1)]]);
  await press(h, "Sells", 30); assert.deepEqual(rows(), [["sell", who(1)]]); await press(h, "Buys", 30); assert.equal(rows().length, 3);
  await press(h, "Others", 30); assert.deepEqual(rows(), [["buy", who(13)], ["buy", who(12)], ["buy", who(11)]]);
  await press(h, "Buys", 30); assert.equal(rows().length, 4, "pressed again: both sides"); await press(h, "All", 30); assert.equal(rows().length, 8);
});

test("one wallet's trades: what it has and made stands above them, and one press brings the others back", async () => {
  const { h, looks, give } = await panel(await makeInk()); await press(h, "Others", 20); await press(h, "Sells", 20); await give({ look: who(1) });
  assert.equal(lists(h).props["data-desk-lists"], "trades"); assert.deepEqual(trades(h).map((r) => [r.props["data-side"], linked(r)]), [["sell", who(1)], ["buy", who(1)]]);
  // (it paid 1 ETH with the bundle's 1%, got 0.9801 for a third, and has 1.98 ETH's worth)
  const row = cells(at(h, "data-desk-look-at")); assert.match(row.who, /^W1/); assert.equal(row.tok, "660,000 $INKY 0.07%"); assert.equal(row.buy, "Bought 1"); assert.equal(row.sell, "Sold 0.9801"); assert.equal(row.entry, "Entry $2.5M"); assert.equal(row.pl, "+1.9601 ETH +196%"); assert.equal(row.time, "Held 3h");
  assert.equal(say(h, "data-desk-all"), `W1 ${short(who(1))}`); await press(h, "data-desk-all", 30); assert.deepEqual(looks, [null]); assert.equal(at(h, "data-desk-look-at"), undefined); assert.equal(trades(h).length, 4);
  await give({ look: who(14) }); assert.equal(say(h, "data-desk-none"), "This wallet has not traded yet."); assert.match(cells(at(h, "data-desk-look-at")).who, /Received$/);
});

test("a long list: twenty at first, fifty more with each press", async () => {
  const many = tape(...Array.from({ length: 75 }, (_, i) => [1_000 - i, who(20 + (i % 30)), "buy", 0.001, 1_000]));
  const { h } = await panel(await makeInk(), { "/trades": { trades: many }, "/holders": { n: 75, count: 30, born: 1, creator: who(11), rows: Array.from({ length: 30 }, (_, i) => [who(20 + i), i < 15 ? 3_000 : 2_000]) } });
  assert.equal(trades(h).length, 20); assert.equal(say(h, "data-desk-more"), "Load more 55"); await press(h, "data-desk-more", 30); assert.equal(trades(h).length, 70); await press(h, "data-desk-more", 30); assert.equal(trades(h).length, 75); assert.equal(at(h, "data-desk-more"), undefined);
  await press(h, /^Holders/, 30); assert.equal(holders(h).length, 20, "the other list starts at its top"); await press(h, "data-desk-more", 30); assert.equal(holders(h).length, 30);
});

test("holders: how many, how they stand, and the lists of them", async () => {
  const { h, looks } = await panel(await makeInk()); await press(h, /^Holders/, 100); const L = lists(h), names = () => holders(h).map((r) => low(linked(r)));
  assert.deepEqual(figs(lists(h), "Holders", "New in 24h", "Sold out", "Came back", "Top 10", "Top 50"), { Holders: "6", "New in 24h": "4", "Sold out": "1", "Came back": "0", "Top 10": "0.36%", "Top 50": "0.36%" }); assert.ok(L);
  // (8.1 ETH paid; sales gained 1.6468, and what is held 3.5558 more)
  assert.deepEqual(figs(lists(h), "Invested", "Realized", "Unrealized", "Total P&L", "In profit", "Median hold"), { Invested: "$20,250.00 | 8.1 ETH", Realized: "+$4,116.92 | 1.6467 ETH", Unrealized: "+$8,889.58 | 3.5558 ETH", "Total P&L": "+$13,006.50 | +64.2%", "In profit": "4 of 6", "Median hold": "2h" });
  assert.deepEqual(names(), [who(11), who(13), who(1), who(14), who(2), low(ME)]);
  const first = cells(holders(h)[0]); assert.deepEqual([first.lead, first.tok, first.time, first.buy, first.entry, first.pl], ["1", "1M $INKY 0.1%", "Held 2d", "Bought 1", "Entry $2.5M", "+2 ETH +200%"]); assert.match(first.who, /Creator$/);
  const gift = cells(holders(h)[3]); assert.deepEqual([gift.time, gift.buy, gift.entry, gift.pl], ["Held -", "Bought 0", "Entry -", "-"]); assert.match(gift.who, /Received$/); assert.match(cells(holders(h)[5]).who, /You$/); assert.match(cells(holders(h)[2]).who, /^W1/);
  await press(h, "In profit", 30); assert.deepEqual(names(), [who(11), who(1), who(12), who(2)]); await press(h, "At a loss", 30); assert.equal(say(h, "data-desk-none"), "No wallet is on this list yet."); assert.equal(button(h, "Download").props.disabled, true);
  await press(h, "Newest", 30); assert.equal(names()[0], low(ME)); await press(h, "Longest", 30); assert.equal(names()[0], who(11));
  await press(h, "Sold out", 30); assert.deepEqual(names(), [who(12)]); assert.equal(cells(holders(h)[0]).time, "Left 1h ago"); assert.equal(cells(holders(h)[0]).pl, "+1 ETH +50%");
  // a press on a wallet shows its trades, also on the one that was looked at before
  for (let i = 0; i < 2; i++) { at(h, "data-desk-look", who(12)).props.onClick({ preventDefault() {} }); await pause(50); assert.equal(lists(h).props["data-desk-lists"], "trades"); assert.equal(trades(h).length, 2); await press(h, /^Holders/, 50); }
  assert.deepEqual(looks, [who(12), who(12)]);
});

test("holders without my own wallets, and mine alone: every figure is that group's", async () => {
  const { h } = await panel(await makeInk()); await press(h, /^Holders/, 100); await press(h, "Others", 50);
  assert.deepEqual(holders(h).map((r) => linked(r)), [who(11), who(13), who(14)]); assert.deepEqual(figs(lists(h), "Holders", "New in 24h", "Sold out", "Invested", "In profit"), { Holders: "3", "New in 24h": "1", "Sold out": "1", Invested: "$15,000.00 | 6 ETH", "In profit": "2 of 3" });
  await press(h, "Mine", 50); assert.deepEqual(holders(h).map((r) => low(linked(r))), [who(1), who(2), low(ME)]); assert.deepEqual(figs(lists(h), "Holders", "New in 24h", "Sold out", "Invested", "In profit"), { Holders: "3", "New in 24h": "3", "Sold out": "0", Invested: "$5,250.00 | 2.1 ETH", "In profit": "2 of 3" });
});

test("the list as a file: what is shown, with every figure in full, and nothing where nobody can tell", async () => {
  const { h } = await panel(await makeInk(), {}, { symbol: "INK Y/../$" }); await press(h, /^Holders/, 100); await press(h, "Download", 50);
  const { name, text: file } = files.at(-1), rows = file.split("\n"); assert.equal(name, "holders-inky.csv"); assert.equal(rows.length, 7); assert.match(rows[0], /^address,name,tokens,percent_of_supply,buys,sells,bought_eth,/);
  assert.match(rows[3], new RegExp(`^${who(1)},W1,660000,0\\.066,1,1,1,0\\.9801,`)); assert.match(rows[4], new RegExp(`^${who(14)},,500000,0\\.05,0,0,0,0,,,,,,$`)); assert.match(rows[1], /,Creator,/);
  await press(h, "Sold out", 30); await press(h, "Download", 50); assert.equal(files.at(-1).text.split("\n").length, 2, "the list on the page is the list in the file");
});

test("a token with more holders than are sent: how many there are is still said", async () => {
  const { h } = await panel(await makeInk(), { "/holders": { n: 8, count: 40_000, cut: true, born: 1, creator: who(11), rows: HELD } }); await press(h, /^Holders/, 100);
  assert.equal(fig(h, "Holders"), "40.00K"); assert.match(text(lists(h)), /The largest 6 of 40\.00K are listed\./); await press(h, "Others", 50); assert.equal(fig(lists(h), "Holders"), "40.00K"); await press(h, "Mine", 50); assert.equal(fig(lists(h), "Holders"), "3");
});

test("what did not read is a dash and says so, and comes when it is there", async () => {
  const C = await makeInk(); wallet.polls = true;
  const { h } = await panel(C, { "/market": null, "/trades": null, "/holders": null }), names = ["Market cap", "24h", "Price", "Liquidity", "Volume 24h", "Holders", "Top 10", "Trades 24h"];
  assert.deepEqual(figs(h, ...names), Object.fromEntries(names.map((k) => [k, "-"]))); assert.doesNotMatch(text(h), /No trade|\$0|NaN|undefined|null/); assert.match(text(button(h, "data-desk-tab")), /^Trades -$/);
  await pause(14_000); assert.match(text(h), /The trades could not be read just now\. Retrying\./); await press(h, /^Holders/, 50); assert.match(text(h), /The holders could not be read just now\. Retrying\./);
  Object.assign(C.api, { "/market": market(), "/trades": { trades: story() }, "/holders": { n: 8, count: 6, born: 1, creator: who(11), rows: HELD } });
  await until(() => holders(h).length === 6, () => text(h).slice(0, 700), 40_000); assert.equal(fig(h, "Market cap"), "$7.5M"); assert.doesNotMatch(text(h), /could not be read/);
});

test("an answer about the market without its largest holders: they are unknown, and the rest of the desk stands", async () => {
  const { h } = await panel(await makeInk(), { "/market": market({ topHolders: undefined }), "/holders": null });
  assert.deepEqual([fig(h, "Top 10"), fig(h, "Market cap")], ["-", "$7.5M"]); assert.ok(trades(h).length > 0);
});

test("the price of ETH did not read: sums stand in ETH, and no dollar is made up", async () => {
  const { h } = await panel(await makeInk(), { "/market": market({ quoteUsd: 2500, unread: ["the quote asset's USD price"] }) });
  assert.equal(fig(h, "Market cap"), "3,000 ETH"); assert.deepEqual([cells(trades(h)[0]).value, cells(trades(h)[0]).coin, cells(trades(h)[0]).cap], ["-", "0.6 ETH", "-"]); assert.equal(shown.chart.usd, false); assert.equal(shown.chart.quote, null);
  await press(h, /^Holders/, 50); assert.equal(fig(lists(h), "Invested"), "8.1 ETH"); assert.equal(fig(lists(h), "Total P&L"), "+5.2026 ETH | +64.2%"); assert.equal(cells(holders(h)[0]).entry, "Entry -"); assert.doesNotMatch(text(lists(h)), /\$\d/);
});

test("a token without a trade yet: the lists say so, and there is no price to make up", async () => {
  const { h } = await panel(await makeInk(), { "/market": market({ priceBase: 0, priceUsd: 0, volume24hBase: 0 }), "/trades": { trades: [] }, "/holders": { n: 0, count: 0, born: 1, creator: who(11), rows: [] } });
  assert.equal(say(h, "data-desk-none"), "No trade has landed yet."); assert.equal(fig(h, "Market cap"), "-"); assert.equal(fig(h, "Holders"), "0"); assert.equal(fig(h, "Trades 24h"), "0 buys / 0 sells");
  await press(h, /^Holders/, 50); assert.equal(say(h, "data-desk-none"), "No wallet is on this list yet."); assert.deepEqual(figs(lists(h), "Realized", "Total P&L", "In profit", "Median hold"), { Realized: "-", "Total P&L": "-", "In profit": "-", "Median hold": "-" });
});

test("who holds it is read once when the desk opens, and again while the list is looked at", async () => {
  const C = await makeInk(); wallet.polls = true; const got = [], through = globalThis.fetch; globalThis.fetch = (u, o) => { if (String(u).includes("/holders")) got.push(Date.now()); return through(u, o); };
  try {
    const { h } = await panel(C), step = async (s) => { for (let i = 0; i < s; i += 5) await skip(4_800, 200); };
    await step(150); assert.equal(got.length, 1, "nobody looks at the list"); await press(h, /^Holders/, 50); assert.equal(got.length, 2, "it is there with the tab"); await step(130); assert.ok(got.length >= 3 && got.length <= 5, `${got.length} times`);
    leave(h); const n = got.length; await step(130); assert.equal(got.length, n);
  } finally { globalThis.fetch = through; }
});

/* ── the desk itself ── */
async function desk({ n = 3, props = {} } = {}) {
  (await app("lib/client/bundleDerive.ts")).clearBundleSeed(); (await app("lib/inkpad/bundleSeed.ts")).forgetInkSeeds(); (await app("lib/inkpad/ownWallets.ts")).forgetOwnWallets(); shown.data = null;
  const h = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", initialToken: TOKEN, only: true, ...props });
  await until(() => button(h, "Unlock bundle wallets"), () => `the token is loaded: ${text(h).slice(0, 600)}`, 20_000);
  if (n) await unlock(h, n);
  return h;
}
const free = (h) => until(() => button(h, "Refresh") && !button(h, "Refresh").props.disabled, () => `the desk is free again: ${text(h).slice(0, 900)}`, 120_000);
async function unlock(h, n) { await type(h, "Wallets", String(n)); await press(h, "Unlock bundle wallets"); await free(h); }
const rowsOf = (h) => all(at(h, "data-desk-wallets")).filter((e) => e.type === "label"), listed = (h) => rowsOf(h).map(linked), picked = (h) => rowsOf(h).map((r) => all(r).find((e) => e.type === "input").props.checked);
/** Three wallets of a bundle: the first is up, the second down, the third passed its tokens on. */
async function three() {
  const C = await makeInk(); C.api["/market"] = market(); C.api["/trades"] = { trades: [] }; let h = await desk(); const ws = listed(h).map(low); leave(h);
  C.api["/trades"] = { trades: tape([900, ws[0], "buy", 0.99, 990_000], [800, ws[1], "buy", 0.99, 198_000], [700, ws[2], "buy", 0.99, 330_000]) };
  for (const [i, tokens, eth] of [[0, 990_000n, E / 2n], [1, 198_000n, E / 4n], [2, 1_000n, E]]) { C.setTok(ws[i], tokens * E); C.setEth(ws[i], eth); }
  h = await desk(); await pause(1_000); assert.deepEqual(listed(h).map(low), ws); return { C, h, ws };
}

test("the desk's wallets: what each has, did and made, what all of them made, and who is left out of that and why", async () => {
  const { h, ws } = await three(), rows = rowsOf(h).map(cells); assert.ok(at(h, "data-desk-open"));
  // (each paid 1 ETH. The first has 2.97 ETH's worth, the second 0.594, and nobody knows what became of the third's)
  assert.deepEqual([rows[0].coin, rows[0].tok, rows[0].buy, rows[0].sell, rows[0].entry, rows[0].pl], ["0.5 ETH", "990,000 $launcher 0.1%", "Bought 1", "Sold 0", "Entry $2.5M", "+1.97 ETH +197%"]);
  assert.equal(rows[1].pl, "-0.406 ETH -40.6%"); assert.equal(rows[2].pl, "-"); assert.match(rows[2].who, /Moved out$/); assert.match(rows[0].who, new RegExp(`^W1 ${short(ws[0])}$`));
  const all3 = at(h, "data-desk-sums"); assert.equal(text(all(all3).find((e) => e.props?.["data-big"] === "")).replace(/\s+/g, " ").trim(), "P&L +1.564 ETH +78.2% +$3,910.00");
  assert.deepEqual(figs(all3, "Bought", "Sold", "Held worth", "Entry", "Supply", "In profit"), { Bought: "3 ETH | $7,500.00", Sold: "0 ETH | $0.00", "Held worth": "3.567 ETH | $8,917.50", Entry: "$4.9M | market cap", Supply: "0.12% | 1.18M", "In profit": "1 of 2 | wallets" });
  assert.equal(say(h, "data-desk-left"), "1 left out of the P&L: tokens moved out without a sale");
});

test("the wallets in another order, those in profit or at a loss picked with one press, and their addresses copied", async () => {
  const { h, ws } = await three(), order = async (by) => { at(h, "data-desk-sort").props.onChange({ target: { value: by } }); await pause(30); return listed(h).map((a) => ws.indexOf(low(a)) + 1); };
  assert.deepEqual([await order("tokens"), await order("eth"), await order("pnl"), await order("list")], [[1, 2, 3], [3, 1, 2], [1, 2, 3], [1, 2, 3]]);
  let clip = ""; Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { clip = t; } } });
  await press(h, "Copy addresses", 50); assert.deepEqual(clip.split("\n").map(low), ws, "nothing picked: all of them"); assert.equal(toasts.at(-1), "Copied 3 addresses.");
  await press(h, "In profit 1", 30); assert.deepEqual(picked(h), [true, false, false]); await press(h, "At a loss 1", 30); assert.deepEqual(picked(h), [false, true, false]); await press(h, "Copy addresses", 50); assert.equal(low(clip), ws[1]); assert.equal(toasts.at(-1), "Copied 1 address.");
  // (in the order of the gain, the numbers stay the wallets' own)
  await order("eth"); assert.match(cells(rowsOf(h)[0]).who, /^W3/);
});

test("a wallet's trades are asked for from its row, and an amount of its own is typed there", async () => {
  const { h, ws } = await three(), is = () => at(h, "data-desk-look", listed(h)[1]), row = () => rowsOf(h)[1]; await until(() => shown.data, "the token's data");
  assert.deepEqual([shown.data.token, shown.data.symbol, shown.data.wallets.map(low), shown.data.look], [TOKEN, "launcher", ws, null]);
  let kept = false; is().props.onClick({ preventDefault() { kept = true; } }); await pause(30); assert.ok(kept, "the row is not picked by it"); assert.equal(low(shown.data.look), ws[1]); assert.equal(is().props["aria-pressed"], true); assert.deepEqual(picked(h), [false, false, false]);
  is().props.onClick({ preventDefault() {} }); await pause(30); assert.equal(shown.data.look, null);
  assert.equal(at(h, "data-desk-list").props["data-with"], undefined); await press(h, "Per wallet", 50); assert.equal(at(h, "data-desk-list").props["data-with"], "amt");
  await type(h, `Buy amount for ${short(listed(h)[1])}`, "0,25x"); assert.equal(all(row()).filter((e) => e.type === "input")[1].props.value, "0.25"); assert.equal(cells(row()).buy, undefined, "the field stands where it said what it did");
});

test("a trade of a moment ago: how long the run took, and no wallet is said to have got or lost tokens another way before the list has it", async () => {
  const { C, h, ws } = await three(); await press(h, "In profit 1", 30); await press(h, "Same amount", 30); await type(h, "Buy per wallet", "0.1"); await press(h, "Buy", 200); await free(h);
  assert.match(text(h), /Results · 1 landed · \d+\.\d s/); assert.ok(C.tok(ws[0]) > 990_000n * E); assert.doesNotMatch(cells(rowsOf(h)[0]).who, /Received/); assert.match(cells(rowsOf(h)[2]).who, /Moved out/, "what was so before is still said");
  C.api["/trades"].trades.push(...tape([0, ws[0], "buy", 0.099, Number(C.tok(ws[0]) / E) - 990_000])); await skip(20_000, 1_500); assert.equal(cells(rowsOf(h)[0]).buy, "Bought 1.1"); assert.doesNotMatch(cells(rowsOf(h)[0]).who, /Received/);
});

test("the trades did not read: no gain is made up, and nothing is said about tokens sent", async () => {
  const C = await makeInk(); C.api["/market"] = market(); const h = await desk(); for (const a of listed(h)) { C.setTok(a, 1_000n * E); C.setEth(a, E); } await press(h, "Refresh"); await pause(300); await free(h);
  const row = cells(rowsOf(h)[0]); assert.deepEqual([row.buy, row.sell, row.entry, row.pl], ["Bought -", "Sold -", "Entry -", "-"]); assert.doesNotMatch(row.who, /Received|Moved/);
  assert.deepEqual(figs(at(h, "data-desk-sums"), "Bought", "Sold", "Held worth", "Entry", "In profit"), { Bought: "-", Sold: "-", "Held worth": "0.009 ETH | $22.50", Entry: "- | market cap", "In profit": "-" }); assert.match(text(at(h, "data-desk-sums")), /^P&L -/);
});

test("the page round it: with a token open one line for the title, no lists of other tokens, and a way back to them", async () => {
  const opened = [], C = await makeInk(); C.api["/market"] = market(); C.api["/trades"] = { trades: [] };
  const page = await draw("components/bundle/MultiChainBundle.tsx", "MultiChainBundle", { chain: "ink-mainnet", only: true, onOpen: (is) => opened.push(is) }); await until(() => all(page).some((e) => e.type === "input"), "the desk", 20_000);
  assert.equal(at(page, "data-desk-close"), undefined); assert.equal(at(page, "data-desk-open"), undefined); assert.deepEqual(opened, []);
  all(page).find((e) => e.type === "input").props.onChange({ target: { value: TOKEN } }); await pause(20); await press(page, "Load", 50); await until(() => button(page, "Unlock bundle wallets"), "the token", 20_000);
  assert.deepEqual(opened, [true]); assert.ok(at(page, "data-desk-open")); const back = at(page, "data-desk-close"); assert.equal(back.type, "a", "the page is loaded again: nothing of this desk stays"); assert.match(back.props.href, /\/ink\/bundle$|^\/bundle$/); assert.equal(back.props["aria-label"], "Other tokens");
  assert.equal(shown.data.token, TOKEN, "the token's data is there before a wallet is");
});

test("another chain's desk is as it was: its own rows, its own market, and nothing of Ink's", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../components/bundle/MultiChainBundle.tsx", import.meta.url), "utf8");
  assert.match(src, /\{only && <p [^>]*data-fee-preview="sweep">/); assert.match(src, /\{!only && token && mkt && ad\.family === "evm" && <BundleMarket /); assert.match(src, /only && token \? <InkDeskData /);
  assert.match(src, /const pnlTotal = only \? null :/); for (const part of ["InkDeskTotals", "InkDeskWallets"]) assert.equal(src.split(`<${part} `).length, 2, part);
});

test("rounding is neither a gain nor a loss", () => {
  const h = (total) => ({ total }); assert.deepEqual([h(null), h(0), h(4e-16), h(-4e-16), h(1e-6), h(-1e-6)].map(H.inkWon), [0, 0, 0, 0, 1, -1]);
});
