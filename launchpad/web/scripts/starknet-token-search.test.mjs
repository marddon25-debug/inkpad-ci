// Discover search finds any Starknet coin (2026-12-07): lib/starknet/tokenSearch.ts + components/starknet/TokenSearch.tsx
// + app/api/starknet/token-check. Name search, contract paste (leading zeros, uppercase), a non-token address, the
// ticker-only rule, look-alikes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { pushRecent, readRecent, splitMatch, partialFelt, NOT_DEPLOYED_MSG } from "../lib/starknet/tokenSearch.ts";
import { boardHits, checkErc20, enterAction, makeCache, mergeHits, parseFelt, tickerShape, NOT_TOKEN_MSG } from "../lib/starknet/tokenSearch.ts";
import { decodeString } from "../lib/starknet/encode.ts";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const ETH = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const row = (o) => ({ token: "0x1", symbol: "ONE", name: "One", logo: "", source: "launchy", priceUsd: 0.5, liqUsd: null, mcapUsd: 1000, ...o });
const tok = (o) => ({ address: "0x2", symbol: "TWO", name: "Two", logo: "", priceUsd: 0, bridgeable: false, ...o });

test("contract paste: any felt form -> one canonical address", () => {
  const canon = STRK;
  for (const v of [STRK, STRK.toUpperCase(), "0X" + STRK.slice(2).toUpperCase(), "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", `  ${STRK}\n`, `"${STRK}"`, STRK.slice(2), "0x" + "0".repeat(0) + STRK.slice(3)]) {
    assert.equal(parseFelt(v), canon, v);
  }
  assert.equal(parseFelt("0x0000000000000000000000000000000000000000000000000000000000000abc"), "0x" + "abc".padStart(64, "0"));
  assert.equal(parseFelt("0xABC"), "0x" + "abc".padStart(64, "0"));
  // not addresses: tickers (even hex-looking ones), zero, beyond the field, junk
  for (const v of ["BEEF", "dead", "eth", "0x", "0x0", "0x" + "f".repeat(64), "0xzz12", "", "0x1" + "0".repeat(64)]) assert.equal(parseFelt(v), "", v);
  // chat apps (audit 2026-12-07 #9): curly quotes, zero-width characters, wrapped / spaced, extra leading zeros
  for (const v of [`\u201C${STRK}\u201D`, `${STRK}\u200B`, `\uFEFF${STRK}`, STRK.slice(0, 30) + "\n" + STRK.slice(30), STRK.slice(0, 20) + " " + STRK.slice(20), "0x00" + STRK.slice(2)]) assert.equal(parseFelt(v), STRK, JSON.stringify(v));
  // a short typed felt also searches the board by address (audit #10); a full address does not
  assert.equal(partialFelt("0x4718"), true);
  assert.equal(partialFelt(STRK), false);
});

test("name search: board rows first (best match first), then all Starknet tokens, no duplicates", () => {
  const rows = [row({ token: "0x10", symbol: "PEPEX", name: "Pepe Extra" }), row({ token: "0x11", symbol: "DOGE", name: "Doge on Starknet" }), row({ token: "0x12", symbol: "PEPE", name: "Pepe", source: "starkpad" })];
  const b = boardHits(rows, "pepe");
  assert.deepEqual(b.map((h) => h.symbol), ["PEPE", "PEPEX"]); // exact ticker before prefix
  assert.equal(b[0].trust, "starkpad");
  assert.equal(b[1].trust, "listed");
  assert.deepEqual(boardHits(rows, "doge on").map((h) => h.symbol), ["DOGE"]); // by name
  const all = mergeHits(b, [tok({ address: "0x12", symbol: "PEPE" }), tok({ address: "0x13", symbol: "PEPECOIN", name: "Pepecoin" }), tok({ address: STRK, symbol: "STRK", name: "Starknet Token", bridgeable: true })]);
  assert.deepEqual(all.map((h) => [h.symbol, h.group]), [["PEPE", "board"], ["PEPEX", "board"], ["PEPECOIN", "all"], ["STRK", "all"]]);
  assert.equal(all.find((h) => h.symbol === "PEPECOIN").trust, "unverified");
  assert.equal(all.find((h) => h.symbol === "STRK").trust, "verified");
  // unknown numbers stay null ("-"), every hit carries the full canonical address
  assert.equal(all[2].priceUsd, null);
  assert.ok(all.every((h) => /^0x[0-9a-f]{64}$/.test(h.address)));
});

test("ticker-only rule: Enter never picks a token by a shared or unverified ticker", () => {
  const real = { address: ETH, symbol: "ETH", name: "Ether", logo: "", trust: "verified", priceUsd: 3000, liqUsd: null, mcapUsd: null, group: "all", lookalike: false };
  const fake = { ...real, address: "0x" + "9".repeat(63), name: "Ether", trust: "unverified", priceUsd: null };
  // two tokens use $ETH: the user has to pick one (arrow keys / tap), even with the verified one on top
  assert.equal(enterAction("eth", [real, fake], -1, "eth").kind, "choose");
  assert.deepEqual(enterAction("eth", [real, fake], 1, "eth"), { kind: "open", address: fake.address }); // an explicit pick is honoured
  // a single unverified match by ticker: not opened by Enter either
  assert.equal(enterAction("moon", [{ ...fake, symbol: "MOON" }], -1, "moon").kind, "choose");
  // a Cyrillic look-alike counts as the same ticker
  assert.equal(enterAction("eth", [real, { ...fake, symbol: "ЕТН" }], -1, "eth").kind, "choose");
  // the one verified/listed match: Enter opens it
  assert.deepEqual(enterAction("eth", [real], -1, "eth"), { kind: "open", address: ETH });
  // results still loading for an older query never open
  assert.equal(enterAction("eth", [real], -1, "et").kind, "none");
  // an address is checked on chain first, whatever the list says
  assert.deepEqual(enterAction(ETH.toUpperCase().replace("0X", "0x"), [], -1, ""), { kind: "check", address: ETH });
});

test("look-alikes: typing a verified ticker shows the real token first, ahead of board tokens using that ticker", () => {
  const usdc = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
  const b = boardHits([row({ token: "0x21", symbol: "USDC", name: "Ultra Sized Double Cups" }), row({ token: "0x22", symbol: "USDC1", name: "Fee USDC1", source: "starkpad" })], "usdc");
  const h = mergeHits(b, [tok({ address: usdc, symbol: "USDC", name: "USDC", bridgeable: true }), tok({ address: "0x23", symbol: "fyUSDC", bridgeable: true })], 20, "usdc");
  assert.deepEqual(h.map((x) => [x.symbol, x.trust, x.lookalike]), [["USDC", "verified", false], ["USDC", "listed", true], ["USDC1", "starkpad", true], ["fyUSDC", "verified", false]]);
  // and Enter still won't pick by the shared ticker
  assert.equal(enterAction("usdc", h, -1, "usdc").kind, "choose");
});

test("look-alikes: unverified tokens with a verified / core ticker are flagged", () => {
  assert.equal(tickerShape("ЕТН"), tickerShape("ETH"));
  assert.equal(tickerShape("$STRK"), "strk");
  assert.equal(tickerShape("ＵＳＤＣ"), "usdc");
  // accented / Cherokee-small / IPA look-alikes (audit #5)
  for (const [fake, real] of [["ÜSDC", "USDC"], ["U\u0323SDC", "USDC"], ["ЁТН", "ETH"], ["ETĦ", "ETH"], ["STRĶ", "STRK"], ["ꮪTRK", "STRK"], ["ꭼTH", "ETH"], ["ɛTH", "ETH"], ["ЕТҢ", "ETH"], ["SТRҚ", "STRK"]]) assert.equal(tickerShape(fake), tickerShape(real), fake);
  assert.notEqual(tickerShape("PEPE"), tickerShape("ETH"));
  const h = mergeHits([], [tok({ address: STRK, symbol: "STRK", bridgeable: true }), tok({ address: "0x5", symbol: "STRK" }), tok({ address: "0x6", symbol: "USDC" }), tok({ address: "0x7", symbol: "WOOF" })]);
  assert.deepEqual(h.map((x) => [x.symbol, x.lookalike]), [["STRK", false], ["STRK", true], ["USDC", true], ["WOOF", false]]);
});

test("non-token address: the chain's answer says 'not a token', a node outage never does", async () => {
  const err = (code) => Object.assign(new Error("rpc"), { code });
  const code = (e) => (typeof e?.code === "number" ? e.code : null);
  // an account / any contract without the ERC-20 entry points: ENTRYPOINT_NOT_FOUND / CONTRACT_ERROR
  const r1 = await checkErc20("0x123", async () => { throw err(40); }, code);
  assert.deepEqual(r1, { ok: false, reason: "not-token", error: NOT_TOKEN_MSG });
  // no contract deployed there (yet): a launch seconds old answers this, so it is NOT "not a token" (audit #7)
  assert.deepEqual(await checkErc20("0x123", async () => { throw err(20); }, code, decodeString), { ok: false, reason: "not-deployed", error: NOT_DEPLOYED_MSG });
  // the node timed out: unreachable (retry), never cached as "not a token" by the route
  assert.equal((await checkErc20("0x123", async () => { throw new Error("fetch failed"); }, code)).reason, "unreachable");
  // decimals out of range or no symbol: not a token
  const fake = (over) => async (e) => ({ decimals: ["0x12"], symbol: ["0x414243"], name: ["0x0"], total_supply: ["0x1", "0x0"], ...over })[e];
  assert.equal((await checkErc20("0x123", fake({ decimals: ["0x64"] }), code, decodeString)).reason, "not-token");
  assert.equal((await checkErc20("0x123", fake({ symbol: ["0x0"] }), code, decodeString)).reason, "not-token");
  // a real ERC-20 (camelCase totalSupply only): ok, canonical address, decoded symbol
  const camel = async (e) => { if (e === "total_supply") throw err(21); return { decimals: ["0x6"], symbol: ["0x55534443"], name: ["0x55534420436f696e"], totalSupply: ["0x5", "0x0"] }[e]; };
  assert.deepEqual(await checkErc20("0X00ABC", camel, code, decodeString), { ok: true, token: { address: "0x" + "abc".padStart(64, "0"), symbol: "USDC", name: "USD Coin", decimals: 6 } });
  assert.equal((await checkErc20("not-an-address", camel, code, decodeString)).ok, false);
});

test("recent tokens: newest first, one per address, bounded; stored junk is dropped", () => {
  const h = (a, sym) => ({ address: a, symbol: sym, name: sym, logo: "", trust: "verified", priceUsd: 1, liqUsd: null, mcapUsd: null, group: "board", lookalike: false });
  let r = [];
  for (let k = 1; k <= 8; k++) r = pushRecent(r, h("0x" + k.toString(16), "T" + k));
  assert.equal(r.length, 6);
  assert.equal(r[0].symbol, "T8");
  r = pushRecent(r, h("0X0005", "T5"));
  assert.deepEqual(r.slice(0, 2).map((x) => x.symbol), ["T5", "T8"]);
  assert.equal(r.filter((x) => x.symbol === "T5").length, 1);
  const stored = readRecent([...JSON.parse(JSON.stringify(r)), { address: "nope", symbol: "X" }, { address: "0x9", symbol: 5 }, { address: "0xa", symbol: "EVIL", logo: "javascript:alert(1)", trust: "admin" }, null]);
  assert.equal(stored.length, 6);
  assert.ok(stored.every((x) => /^0x[0-9a-f]{64}$/.test(x.address) && x.priceUsd === null));
  const evil = readRecent([{ address: "0xa", symbol: "EVIL", logo: "javascript:alert(1)", trust: "admin" }])[0];
  assert.equal(evil.logo, "");
  assert.equal(evil.trust, "unverified"); // a forged trust value never reads as verified
  assert.deepEqual(readRecent("garbage"), []);
});

test("match highlight: first case-insensitive hit", () => {
  assert.deepEqual(splitMatch("Pepe Extra", "EXT"), ["Pepe ", "Ext", "ra"]);
  assert.deepEqual(splitMatch("LORDS", "$lo"), ["", "LO", "RDS"]);
  assert.deepEqual(splitMatch("LORDS", "zz"), ["LORDS", "", ""]);
});

test("answer cache: short-lived and bounded", () => {
  const c = makeCache(1000, 2);
  c.set("a", 1, 0);
  assert.equal(c.get("a", 500), 1);
  assert.equal(c.get("a", 1501), undefined);
  c.set("a", 1, 0); c.set("b", 2, 0); c.set("c", 3, 0);
  assert.equal(c.get("a", 1), undefined);
  assert.equal(c.get("c", 1), 3);
});

test("wiring: the boards use the any-coin search; the route checks ERC-20 read-only; the token page uses on-chain decimals", () => {
  for (const f of ["components/starknet/TerminalBoard.tsx", "components/starknet/LaunchBoard.tsx"]) assert.match(read(f), /<TokenSearch /, f);
  const ui = read("components/starknet/TokenSearch.tsx");
  assert.match(ui, /DEBOUNCE_MS = \d+/);
  assert.match(ui, /api\/starknet\/route\?starknet=1&q=/);
  assert.match(ui, /api\/starknet\/token-check\?address=/);
  assert.match(ui, /onPaste=/);
  assert.match(ui, /ArrowDown/);
  assert.match(ui, /break-all font-mono/); // the full address on every row
  assert.match(ui, /checking\.current !== a\) return/); // a late check never navigates (paste A, then B)
  assert.doesNotMatch(ui, /onMouseEnter|onPointerEnter/); // hover never picks or warms a row
  assert.match(ui, /const active = activeAddr \? hits\.findIndex/); // the pick follows the token, not a row number (audit #2)
  assert.match(ui, /!list\.failed \? s/); // a failed full list answers nothing: Enter can't pick a board impostor (audit #4)
  assert.match(ui, /if \(checking\.current !== felt\) checking\.current = ""/); // typing on drops a pending check (audit #1)
  assert.doesNotMatch(ui, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u); // no emojis
  const route = read("app/api/starknet/token-check/route.ts");
  assert.match(route, /rateLimit\(/);
  assert.match(route, /checkErc20\(/);
  assert.doesNotMatch(route, /export async function POST/);
  assert.match(route, /sn:token-check:new:/); // uncached addresses capped per caller (audit #8)
  assert.match(route, /r\.reason === "unreachable" \? \(await trustOf/); // the trust survives an RPC outage (audit #6)
  const page = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(page, /token-check\?address=/);
  assert.match(page, /<SwapBox token=\{snTok\}/);
  assert.doesNotMatch(page, /SwapBox token=\{\{[^}]*decimals: d\.info\.decimals \|\| 18/);
  assert.match(page, /snChk \? \{ address: d\.address, symbol: d\.info\.symbol \|\| snChk\.symbol, name: d\.info\.name \|\| snChk\.name, decimals: snChk\.decimals \}/); // on-chain decimals win (audit #3)
  assert.doesNotMatch(page, /decimals: d\.info\.decimals \|\| 18/); // `0 || 18`
  assert.match(page, /data-unchecked-token/); // a warning even when the check can't run
});
