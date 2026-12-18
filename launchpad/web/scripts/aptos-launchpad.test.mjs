#!/usr/bin/env node
// THE PAD LAUNCHPAD ON APTOS, AS THE WEB APP SEES IT.
//
// contracts/aptos/pad_launch is deployed on devnet; scripts/fixtures/aptos-markets.json holds
// real responses captured from it (the markets() view, the config() view, and quote_buy for a
// ladder of amounts on a live curve market, including the buy that sells the curve out). These
// tests pin the app's side to that: the opening-buy math must equal the chain's own quotes to
// the octa, amounts must parse exactly, figures must read the right reserves per phase, and the
// payloads the wallet signs must carry the arguments in the contract's order.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (specifier === "./kv" || specifier.endsWith("/server/kv")) return { url: "data:text/javascript,export async function kvLoad(){return null};export async function kvSave(){}", shortCircuit: true };
    return next(specifier, context);
  },
});
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/move/aptosLaunchpad.ts");
const IMG = await import("../lib/server/tokenImage.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(path.join(here, "fixtures/aptos-markets.json"), "utf8"));
const cfg = { rpcUrl: "https://api.devnet.aptoslabs.com/v1", moduleAddress: fx.module, module: "launchpad", decimals: 6, nativeDecimals: 8 };

test("the opening-buy math equals the chain's quote_buy to the octa, sell-out cap included", () => {
  const c = fx.curveBuyQuotes;
  const state = { fee_bps: c.fee_bps, virtual_native: c.v_n, virtual_token: c.v_t, curve_supply: c.real_t };
  let checked = 0;
  for (const q of c.quotes) {
    const local = L.aptosOpeningBuy(state, BigInt(q.gross));
    if (q.error) {
      assert.match(q.error, /0x10005/, "the only recorded refusal is zero output");
      assert.equal(local.tokensOut, 0n, `gross ${q.gross}: the chain refuses a trade that buys nothing, and so must the page`);
      continue;
    }
    assert.equal(local.tokensOut, BigInt(q.tokensOut), `gross ${q.gross}: tokens`);
    assert.equal(local.fee, BigInt(q.fee), `gross ${q.gross}: fee`);
    assert.equal(local.grossUsed, BigInt(q.nativeUsed), `gross ${q.gross}: APT charged`);
    checked++;
  }
  assert.ok(checked >= 5, "enough real quotes were compared");
  const over = c.quotes.at(-1);
  assert.ok(BigInt(over.nativeUsed) < BigInt(over.gross), "the fixture really contains a capped sell-out buy");
  assert.equal(L.aptosOpeningBuy(state, BigInt(over.gross)).graduates, true);
});

test("amounts parse exactly or not at all", () => {
  assert.equal(L.parseAmount("1", 8), 100000000n);
  assert.equal(L.parseAmount("0.00000001", 8), 1n);
  assert.equal(L.parseAmount("123456789.12345678", 8), 12345678912345678n);
  assert.equal(L.parseAmount("0.000000001", 8), null, "more precision than the asset has is refused, never rounded");
  assert.equal(L.parseAmount("0", 8), null);
  assert.equal(L.parseAmount("-1", 8), null);
  assert.equal(L.parseAmount("1e3", 8), null);
  assert.equal(L.parseAmount(" 2.5 ", 6), 2500000n);
  assert.equal(L.parseAmount("184467440737.09551616", 8), null, "above u64 is refused");
  assert.equal(L.parseAmount("184467440737.09551615", 8), 18446744073709551615n);
  assert.equal(L.formatAmount(12345678912345678n, 8), "123,456,789.12345678");
  assert.equal(L.formatAmount(1n, 8), "0.00000001", "a real balance never prints as 0");
  assert.equal(L.formatAmount(100000000n, 8, 4), "1");
  assert.equal(L.withSlippage(10000n, 100), 9900n);
  assert.equal(L.withSlippage(9999n, 50), 9949n, "floored: the minimum never exceeds what was quoted");
});

test("figures read the curve's reserves on the curve and the pool's after graduation", () => {
  const curve = fx.markets.find((m) => Number(m.phase) === 0);
  const pool = fx.markets.find((m) => Number(m.phase) === 1);
  const fc = L.aptosMarketFigures(curve, cfg);
  assert.equal(fc.graduated, false);
  assert.equal(fc.progressBps, Number(curve.progress_bps));
  assert.equal(fc.realNative, Number(curve.real_n) / 1e8);
  const expectPrice = (Number(curve.reserve_native) / 1e8) / (Number(curve.reserve_token) / 1e6);
  assert.ok(Math.abs(fc.priceNative - expectPrice) / expectPrice < 1e-12);
  const fp = L.aptosMarketFigures(pool, cfg);
  assert.equal(fp.graduated, true);
  assert.equal(fp.progressBps, 10000);
  assert.equal(fp.realNative, Number(pool.pool_native) / 1e8, "a graduated market reports its pool, not the emptied curve");
  assert.ok(fp.mcapNative > 0 && Number.isFinite(fp.mcapNative));
});

test("the payloads the wallet signs carry the contract's argument order, u64 as decimal strings", () => {
  const token = fx.markets[0].token;
  const buy = L.aptosCalls.buy(cfg, token, 123n, 45n);
  assert.equal(buy.function, `${fx.module}::launchpad::buy`);
  assert.deepEqual(buy.functionArguments, [token, "123", "45"]);
  const sell = L.aptosCalls.sell(cfg, token, 10n ** 13n, 7n);
  assert.deepEqual(sell.functionArguments, [token, "10000000000000", "7"]);
  const create = L.aptosCalls.create(cfg, { name: "Arc Cat", symbol: "ACAT", iconUri: "https://x.y/a.png", projectUri: "", initialBuy: 5n, minTokensOut: 6n, maxCreateFee: 1000000n });
  assert.equal(create.function, `${fx.module}::launchpad::create`);
  assert.deepEqual(create.functionArguments, ["Arc Cat", "ACAT", "https://x.y/a.png", "", "5", "6", "1000000"], "max_create_fee is the last argument, as frontend.json v2 specifies");
});

test("launch fields are checked by the contract's own rules before anything is signed", () => {
  const ok = { name: "Arc Cat", symbol: "ACAT", iconUri: "https://0xvault.dev/launchpad/api/token-image/" + "a".repeat(64), projectUri: "" };
  assert.equal(L.validateAptosLaunch(ok), null);
  assert.match(L.validateAptosLaunch({ ...ok, name: " Arc" }), /leading, trailing/);
  assert.match(L.validateAptosLaunch({ ...ok, name: "x".repeat(33) }), /1-32/);
  assert.match(L.validateAptosLaunch({ ...ok, symbol: "A CAT" }), /letters or digits/);
  assert.match(L.validateAptosLaunch({ ...ok, symbol: "ABCDEFGHIJK" }), /1-10/);
  assert.match(L.validateAptosLaunch({ ...ok, iconUri: "data:image/png;base64,AAAA" }), /image/i, "a data URI is not an on-chain image link");
  assert.match(L.validateAptosLaunch({ ...ok, iconUri: "javascript:alert(1)" }), /image/i);
  assert.equal(L.validateAptosLaunch({ ...ok, iconUri: "ipfs://bafy123" }), null);
  assert.match(L.validateAptosLaunch({ ...ok, projectUri: "http://plain.example" }), /website/);
  // The lookalike set the adversarial review used to mint fake "USDC"s: every one is refused.
  const sneaky = ["‍", "‌", "­", "⁢", "\u{E0041}", "͏", " ", "　", " ", "​"];
  for (const ch of sneaky) {
    assert.notEqual(L.validateAptosLaunch({ ...ok, symbol: `US${ch}DC` }), null, `symbol with U+${ch.codePointAt(0).toString(16)} must be refused`);
    assert.notEqual(L.validateAptosLaunch({ ...ok, name: `Coin US${ch}DC` }), null, `name with U+${ch.codePointAt(0).toString(16)} must be refused`);
  }
  assert.notEqual(L.validateAptosLaunch({ ...ok, name: "ㅤ" }), null, "a visually blank name is refused");
  assert.notEqual(L.validateAptosLaunch({ ...ok, symbol: "⠀" }), null, "a visually blank symbol is refused");
  assert.match(L.validateAptosLaunch({ ...ok, name: "Arc  Cat" }), /double/);
  assert.match(L.validateAptosLaunch({ ...ok, iconUri: "https://pad.fun@evil.example/claim.png" }), /no @/, "the displayed host must be the real host");
  assert.match(L.validateAptosLaunch({ ...ok, projectUri: "https://evil.example/‮exe.png" }), /website/, "no right-to-left override inside a link");
  assert.equal(L.validateAptosLaunch({ ...ok, symbol: "acat42" }), null, "ASCII letters and digits are fine");
});

test("a buy sends the QUOTED spend as its maximum, never the typed budget", () => {
  const panel = readFileSync(path.join(here, "../components/move/AptosTrade.tsx"), "utf8");
  // Re-quoted right before signing: the bounds come from the chain's state at click time.
  assert.match(panel, /const fresh = side === "buy" \? \{ buy: await quoteBuyNow\(raw\) \}/, "a fresh quote is taken before signing");
  // v3 prices THIS wallet's buy (anti-snipe premium included); v2 keeps the plain quote.
  // A module with the app-fee entries (2026-10-17, mainnet) prices buy_app for this wallet instead.
  assert.match(panel, /const quoteBuyNow = \(amount: bigint\): Promise<BuyQuote> => \(appBps > 0\n\s+\? aptosQuoteBuyApp\(lp, token, addr \|\| "0x0", amount, appBps\)\n\s+: v3 && addr \? aptosQuoteBuyFor\(lp, token, addr, amount\) : aptosQuoteBuy\(lp, token, amount\)\);/);
  assert.match(panel, /aptosCalls\.buyApp\(lp, token, nativeIn!, freshMin, feeBps\)/, "buy_app also gets the quoted native_used (app fee included) as its cap");
  assert.match(panel, /if \(freshOut < minOut\) throw/, "a price that moved past the shown minimum stops the trade");
  assert.match(panel, /const nativeIn = side === "buy" \? fresh\.buy!\.nativeUsed/, "the buy's native_in is the quoted native_used");
  assert.match(panel, /aptosCalls\.buy\(lp, token, nativeIn!, freshMin\)/);
  assert.ok(!/aptosCalls\.buy\(lp, token, raw,/.test(panel), "the typed budget never reaches the chain as the spend cap");
  assert.match(panel, /confirmAptosTx\(m\.rpcUrl, res\.hash\)/, "success is only reported once the chain committed it");
});

test("Move aborts become sentences a trader can act on", () => {
  assert.match(L.explainAptosAbort(new Error(fx.curveBuyQuotes.quotes[0].error)), /too small/);
  assert.match(L.explainAptosAbort(new Error("Move abort: E_SLIPPAGE(0x10006)")), /slippage/);
  assert.match(L.explainAptosAbort(new Error("Move abort: E_NOT_A_MARKET(0x60007)")), /not a market/);
  assert.match(L.explainAptosAbort(new Error("User rejected the request")), /cancelled/);
});

// ── token images ──────────────────────────────────────────────────────────────

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7c1b5e70000000049454e44ae426082", "hex");

test("token images: raster only, by magic bytes, capped, and named by their hash", () => {
  const png = `data:image/png;base64,${PNG.toString("base64")}`;
  const parsed = IMG.parseImageDataUri(png);
  assert.equal(parsed.type, "image/png");
  assert.equal(parsed.id, createHash("sha256").update(PNG).digest("hex"));
  assert.throws(() => IMG.parseImageDataUri(`data:image/svg+xml;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`), /PNG, JPEG, WebP or GIF/, "no SVG: it is a document that can run script");
  assert.throws(() => IMG.parseImageDataUri(`data:image/png;base64,${Buffer.from("<html>not a png</html>").toString("base64")}`), /not a PNG/, "the declared type is not trusted");
  assert.throws(() => IMG.parseImageDataUri(`data:image/png;base64,${Buffer.concat([PNG, Buffer.alloc(IMG.TOKEN_IMAGE_MAX_BYTES)]).toString("base64")}`), /limit is 96 KB/);
  assert.throws(() => IMG.parseImageDataUri("https://example.com/a.png"), /PNG, JPEG, WebP or GIF/);
  assert.throws(() => IMG.parseImageDataUri(undefined), /PNG, JPEG, WebP or GIF/);
  assert.equal(IMG.sniffImage(Buffer.from("GIF89a....")), "image/gif");
  assert.equal(IMG.sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(IMG.sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
});

test("the image route serves bytes that cannot execute", () => {
  const route = readFileSync(path.join(here, "../app/api/token-image/[id]/route.ts"), "utf8");
  assert.match(route, /x-content-type-options": "nosniff"/);
  assert.match(route, /default-src 'none'/);
  assert.match(route, /sandbox/);
  const upload = readFileSync(path.join(here, "../app/api/token-image/route.ts"), "utf8");
  assert.match(upload, /rateLimit\(`token-image:/, "uploads are rate limited per caller");
});

// ─── review round 2026-09-27 ────────────────────────────────────────────────────────────────
test("amounts accept .5 and 1. (as Sui does) and still refuse a bare dot, extra decimals and zero", () => {
  assert.equal(L.parseAmount(".5", 8), 50_000_000n);
  assert.equal(L.parseAmount("1.", 8), 100_000_000n);
  for (const bad of [".", "", "0", "0.", "1.123456789", "-1", "1e3"]) assert.equal(L.parseAmount(bad, 8), null, bad);
});

test("an abort is explained by the module that raised it: the framework's 0x10004 is not the launchpad's", () => {
  assert.match(L.explainAptosAbort(new Error("Move abort in 0x1::fungible_asset: EINSUFFICIENT_BALANCE(0x10004): nope")), /Not enough balance/);
  assert.equal(L.explainAptosAbort(new Error("Move abort in 0x5b2f::launchpad: E_ZERO_AMOUNT(0x10004): zero")), "Enter an amount above zero.");
  assert.match(L.explainAptosAbort(new Error("Move abort in 0x5b2f::launchpad: E_CREATE_FEE_ABOVE_MAX(0x10017): fee")), /launch fee changed/);
  assert.match(L.explainAptosAbort(new Error("Transaction 0xabc timed out in pending state after 20 seconds")), /not confirmed/);
});

test("confirmAptosTx waits out a pending transaction, reports an on-chain failure, and never calls an unknown outcome a failure", async () => {
  const answers = (list) => { let i = 0; return async () => { const a = list[Math.min(i++, list.length - 1)]; return a instanceof Error ? Promise.reject(a) : new Response(JSON.stringify(a.body), { status: a.status }); }; };
  const ok = await L.confirmAptosTx("https://node.test/v1", "0xh", { fetchImpl: answers([{ status: 404, body: {} }, { status: 200, body: { type: "pending_transaction" } }, { status: 200, body: { type: "user_transaction", success: true, hash: "0xh", version: "9", events: [] } }]), timeoutMs: 10_000 });
  assert.equal(ok.version, "9");
  await assert.rejects(L.confirmAptosTx("https://node.test/v1", "0xh", { fetchImpl: answers([{ status: 200, body: { type: "user_transaction", success: false, vm_status: "Move abort in 0x5b2f::launchpad: E_SLIPPAGE(0x10006)" } }]) }), /E_SLIPPAGE/);
  const lost = L.confirmAptosTx("https://node.test/v1", "0xh", { fetchImpl: answers([new Error("socket hang up")]), timeoutMs: 1 });
  await assert.rejects(lost, (e) => e instanceof L.AptosUnconfirmedError && e.hash === "0xh");
});
