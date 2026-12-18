// Qubyt (qubyt.fun) on STARKPad, 2026-12-06: its Starknet launches listed like Launchy's, from its public markets API
// (polled lightly), trading on Ekubo; never above $STARKPAD in Trending.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { proxyable } = await import("../lib/logoSrc.ts");
const { parseQubyt, qubytLogo, qubytLinks, qubytBackoffMs, qubytClaimCall, qubytCollectCall, qubytCreatorOf, QBYT_TOKEN, QUBYT_LAUNCHERS, QUBYT_ORIGIN } = await import("../lib/starknet/qubytSource.ts");
const { boardRows, trendingSplit } = await import("../lib/starknet/boardRows.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NOW = 1_796_566_300;
const L = QUBYT_LAUNCHERS[0];
const STARKPAD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const meta = (o) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString("base64")}`;
const item = (token, o = {}) => ({
  token, name: "Quantum Inu", symbol: "QI", image: "/ipfs/bafkreic24n6sozj2whskcyy7qxkdceeipkwpu4u5ixqhek4qkkuxs6h7nm",
  metadataUri: meta({ name: "Quantum Inu", website: "https://qi.example", twitter: "https://x.com/qi", telegram: "javascript:alert(1)" }),
  createdAt: NOW - 7200, launcher: L, quote: { address: "0x4718", symbol: "STRK", decimals: 18 },
  creator: "0x0547428d094ed53edbba89f537da845f57535f72d181ce659f9c701f7776958c",
  priceQuote: "277331412489811", mcapUsd: 18909, volume24hUsd: 5000, change24hPct: 12.5, trades24h: 300, holders: 75, ...o,
});
const swap = (token, ts, priceQuote) => ({ token, timestamp: ts, priceQuote, quote: { decimals: 18 } });
const A = "0x04f814d6fc0dfeb37bac8c9db90e351d9ff898dd4399d96df53b1d85a3082c9c";

test("source pinned: qubyt.fun on Starknet, its launchers and API paths", () => {
  assert.equal(QUBYT_ORIGIN, "https://qubyt.fun");
  assert.deepEqual([...QUBYT_LAUNCHERS], ["0x07a8463abb62b8dbd2c9852ec82c9711122897eaf2b55800e22a63db03c81c06", "0x015ad1a0a686ec1d86706be04c615f4abfe31d8f926052b6909a911006977be3"]);
  const srv = read("lib/server/starknet/qubyt.ts");
  assert.match(srv, /\/api\/v1\/markets\?limit=200/);
  assert.match(srv, /\/api\/v1\/swaps\?limit=200/);
  assert.match(srv, /FRESH_MS = 5 \* 60_000/); // never per visitor, at most every 5 min
  assert.match(srv, /status === 429/);
  assert.match(read("lib/server/starknet/external.ts"), /Promise\.allSettled\(\[launchyTokens\(\), qubytTokens\(\)\]\)/);
});

test("parse: logo, links, launch time, quote price spark with real swap times, unknown stays null", () => {
  const [t] = parseQubyt([item(A)], [swap(A, NOW - 4000, "200000000000000"), swap(A, NOW - 100, "250000000000000")], NOW);
  assert.equal(t.source, "qubyt");
  assert.equal(t.pad, "qubyt");
  assert.equal(t.token, A);
  assert.equal(t.logo, "https://qubyt.fun/ipfs/bafkreic24n6sozj2whskcyy7qxkdceeipkwpu4u5ixqhek4qkkuxs6h7nm");
  assert.deepEqual(t.links, { website: "https://qi.example/", twitter: "https://x.com/qi" }); // no javascript: link
  assert.equal(t.url, `https://qubyt.fun/token/${A}`);
  assert.equal(t.createdAt, (NOW - 7200) * 1000);
  assert.equal(t.lastTradeAt, NOW - 100);
  assert.deepEqual(t.spark.at(-1), [NOW, 0.000277331412489811]);
  assert.equal(Math.round(t.ch1h), 39); // vs the swap 4000 s ago
  assert.equal(t.ch6h, null); // no swap 6 h old: "-"
  assert.equal(t.holders, 75);
  assert.equal(t.launcher, L);
  assert.equal(t.creator, "0x0547428d094ed53edbba89f537da845f57535f72d181ce659f9c701f7776958c");
  const [bare] = parseQubyt([item(A, { holders: null, mcapUsd: "x", image: "https://evil.example/a.png", metadataUri: "ipfs://x" })], [], NOW);
  assert.equal(bare.holders, null);
  assert.equal(bare.mcapUsd, null);
  assert.equal(bare.logo, "");
  assert.deepEqual(bare.links, {});
  assert.equal(bare.lastTradeAt, null);
});

test("listed: the real QBYT (owner 2026-12-13); skipped: QBYT look-alikes, QBYT pairs, other launchers, $STARKPAD lookalikes, duplicates", () => {
  const rows = parseQubyt([
    item(QBYT_TOKEN, { name: "Qubyt", symbol: "QBYT" }),
    item("0x0abf", { name: "Qubyt", symbol: "QBYT" }),
    item("0x0abc", { quote: { symbol: "QBYT", decimals: 18 } }),
    item("0x0abd", { launcher: "0x0123" }),
    item(STARKPAD, { name: "STARKPad", symbol: "STARKPAD" }),
    item("0x0abe", { name: "Stark Pad", symbol: "SPAD" }),
    item(A), item(A),
  ], [], NOW);
  assert.deepEqual(rows.map((r) => BigInt(r.token)), [BigInt(QBYT_TOKEN), BigInt(A)]);
});

test("board: tagged Qubyt (not Launchy); never above $STARKPAD in Trending, even when it out-trades it", () => {
  const [q] = parseQubyt([item(A, { volume24hUsd: 1e9, trades24h: 1e6 })], [swap(A, NOW - 30, "1")], NOW);
  const sp = { token: STARKPAD, name: "STARKPad", symbol: "STARKPAD", logo: "", quoteSymbol: "STRK", mcapUsd: 1, volume24hUsd: 1, change24hPct: 0, holders: 1, trades24h: 1, createdAt: 1, lastTradeAt: null, spark: [] };
  const rows = boardRows([q, sp], [], [STARKPAD], 0.07, NOW);
  assert.equal(rows[0].source, "qubyt");
  const { pinned, organic } = trendingSplit(rows, NOW * 1000, 1, rows);
  assert.equal(pinned[0].token, STARKPAD);
  assert.ok(organic.some((r) => r.token === STARKPAD), "owner 2026-12-12: pinned AND in its honest organic place");
  // $STARKPAD's row missing on a read: Qubyt rows go last, never first
  const other = { ...sp, token: "0x0777", name: "Other", symbol: "OTH", volume24hUsd: 0, trades24h: 0 };
  const r2 = boardRows([q, other], [], [STARKPAD], 0.07, NOW);
  const s2 = trendingSplit(r2, NOW * 1000, 1, r2);
  assert.equal(s2.pinned.length, 0);
  assert.equal(s2.organic.at(-1).source, "qubyt");
  assert.match(read("components/starknet/TerminalBoard.tsx"), /r\.source === "qubyt" && <span[^>]*>Qubyt<\/span>/);
});

test("logos go through the same-origin proxy; backoff on 429 is 5 min doubling to 1 h, Retry-After honoured", () => {
  assert.equal(proxyable(qubytLogo("/ipfs/bafkreic24n6sozj2whskcyy7qxkdceeipkwpu4u5ixqhek4qkkuxs6h7nm")), true);
  assert.equal(qubytLogo("/ipfs/../../api/x"), "");
  assert.deepEqual(qubytLinks("data:application/json;base64,!!"), {});
  assert.equal(qubytBackoffMs(0), 300_000);
  assert.equal(qubytBackoffMs(1), 600_000);
  assert.equal(qubytBackoffMs(10), 3_600_000);
  assert.equal(qubytBackoffMs(0, 1200), 1_200_000);
});

test("creator fees mirror Launchy's card: launcher get_launch names the creator, claim_creator_fees(token, account) pays it", () => {
  const ME = "0x0547428d094ed53edbba89f537da845f57535f72d181ce659f9c701f7776958c";
  assert.deepEqual(qubytClaimCall(L, A, ME), { contract_address: "0x7a8463abb62b8dbd2c9852ec82c9711122897eaf2b55800e22a63db03c81c06", entry_point: "claim_creator_fees", calldata: [A.replace(/^0x0*/, "0x"), ME.replace(/^0x0*/, "0x")] });
  assert.equal(qubytCreatorOf([A, ME, "0x4718"], A), ME);
  assert.equal(qubytCreatorOf(["0x99", ME], A), ""); // another token's record: no creator
  assert.equal(qubytCreatorOf([], A), "");
  const c = read("lib/server/starknet/creatorFees.ts");
  assert.match(c, /source: "qubyt", creator, payees: \[creator\], call: \(account\) => qubytClaimCall\(q\.launcher, token, account\)/);
  assert.match(c, /snCall\(q\.launcher, "get_launch", \[token\]\)/);
  // only after the Launchy check and only for tokens on Qubyt's list (no extra chain read for any other token)
  assert.ok(c.indexOf('"is_memecoin"') < c.indexOf("qubytTokens()") && c.indexOf("qubytTokens()") < c.indexOf("rewardsInfo(token)"));
  assert.match(read("components/starknet/ClaimCreatorFees.tsx"), /f\.source === "starkpad"\) return null;/); // the card shows for qubyt as for launchy
  assert.match(read("lib/server/starknet/creatorTokens.ts"), /t\.pad !== "qubyt" \|\| !t\.creator \|\| !sameAddress\(t\.creator, account\)/);
});

test("one signature pays everything waiting: collect_fees first (the creator's share is owed only after it), then the claim", () => {
  assert.deepEqual(qubytCollectCall(L, A), { contract_address: "0x7a8463abb62b8dbd2c9852ec82c9711122897eaf2b55800e22a63db03c81c06", entry_point: "collect_fees", calldata: [A.replace(/^0x0*/, "0x")] });
  const c = read("lib/server/starknet/creatorFees.ts");
  assert.match(c, /pre: \[qubytCollectCall\(q\.launcher, token\)\]/);
  assert.match(c, /simulateCalls\(account, \[\.\.\.\(t\.pre \?\? \[\]\), call\]\)/, "the dry run covers what is sent");
  const h = read("components/starknet/useCreatorFees.ts");
  assert.match(h, /export const claimCalls = \(f: CreatorFeesJson & \{ call: SnCallJson \}\): SnCallJson\[\] => \[\.\.\.\(f\.pre \?\? \[\]\), f\.call\];/);
  assert.match(h, /sendClaims\(conn, claimCalls\(f\)\)/);
  assert.match(read("app/(site)/starknet/creator/page.tsx"), /ready\.flatMap\(\(f\) => claimCalls\(/);
});

test("token page shows the token's own links (website / X / Telegram) from its pad's metadata, cold and full reads", () => {
  const t = read("lib/server/terminal.ts");
  assert.match(t, /launch\?\.profile\?\.website \?\? "", ext\?\.links\?\.website \?\? ""/);
  assert.match(t, /\.\.\.\(ext\?\.links\?\.twitter \? \[\{ type: "twitter", url: ext\.links\.twitter \}\] : \[\]\),/);
  assert.match(t, /\.\.\.\(ext\?\.links\?\.telegram \? \[\{ type: "telegram", url: ext\.links\.telegram \}\] : \[\]\),/);
  assert.match(t, /websites: launch\?\.profile\?\.website \? \[launch\.profile\.website\] : ext\?\.links\?\.website \? \[ext\.links\.website\] : \[\],/);
});
