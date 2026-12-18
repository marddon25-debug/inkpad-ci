#!/usr/bin/env node
// THE PAIRING-ASSET LISTS, THE OWNER'S PENDING LIST, AND THEIR LOGOS.
//
// A pairing asset is only offered where the live pad accepts it (lib/chains.ts `quotes`, Starknet
// LAUNCH_QUOTES); liquid majors the pad does not accept yet wait in lib/pendingQuotes.ts for the
// owner's setQuotes call. These tests pin the shape of both lists (well-formed, deduplicated,
// disjoint), the zkSync stablecoin hold, the pad's on-chain guards (decimals <= 27, unit <= 1e20),
// and that every offered asset has a logo in the picker.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const LIVE = ["arc-mainnet", "robinhood", "bsc-mainnet", "base-mainnet", "monad-mainnet", "zksync-mainnet"];
process.env.NEXT_PUBLIC_CHAINS = LIVE.join(",");
const { CHAINS, quotesFor } = await import("../lib/chains.ts");
const { LAUNCH_QUOTES } = await import("../lib/starknet/constants.ts");
const { PENDING_QUOTES, PAD_ADMIN, ownerCall } = await import("../lib/pendingQuotes.ts");
const { pairLogo, NO_BRAND_MARK } = await import("../lib/pairLogos.ts");
const { proxyable } = await import("../lib/logoSrc.ts");
const { localTokenLogo } = await import("../lib/coinLogos.ts");
const { depthTier, TIER_LABEL } = await import("../lib/pairing.ts");
const { getAddress } = await import("viem");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(here, "..", f), "utf8");

const live = LIVE.map((k) => {
  const c = CHAINS.find((x) => x.key === k);
  assert.ok(c, `${k} missing from CHAINS`);
  return c;
});

/** A mixed-case EVM address must carry a valid EIP-55 checksum (viem refuses a bad one). */
function wellFormedEvm(a) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return false;
  if (a === a.toLowerCase()) return true;
  try {
    return getAddress(a) === a;
  } catch {
    return false;
  }
}
const felt = (a) => BigInt(a);

test("every offered EVM quote is a well-formed address, listed once, with decimals the pad takes", () => {
  for (const c of live) {
    const seen = new Set();
    for (const q of c.quotes ?? []) {
      assert.ok(wellFormedEvm(q.address), `${c.key} ${q.symbol}: malformed or mis-checksummed ${q.address}`);
      const k = q.address.toLowerCase();
      assert.ok(!seen.has(k), `${c.key} lists ${q.symbol} (${q.address}) twice`);
      seen.add(k);
      assert.ok(Number.isInteger(q.decimals) && q.decimals >= 0 && q.decimals <= 27, `${c.key} ${q.symbol} decimals ${q.decimals}: the pad's QDec guard is <= 27`);
      assert.ok(q.symbol && q.symbol.trim() === q.symbol, `${c.key} ${q.address} has no clean symbol`);
    }
    if (c.quotes?.length) assert.equal(c.quotes[0].address.toLowerCase(), c.contracts.weth.toLowerCase(), `${c.key}: the base asset leads the list`);
  }
});

test("zkSync keeps USDC, USDC.e and USDT out of new launches until the escrow fix", () => {
  const zk = live.find((c) => c.key === "zksync-mainnet");
  const offered = quotesFor(zk).map((q) => q.symbol);
  for (const s of ["USDC", "USDC.e", "USDT"]) assert.ok(!offered.includes(s), `zkSync offers ${s}`);
  assert.ok(offered.includes("WETH"), "zkSync still offers its base");
  assert.ok((zk.quotes ?? []).some((q) => q.symbol === "USDC"), "the hold is in quotesFor, not a deletion from the list");
  // No other chain loses its dollar stables to the zkSync rule.
  const base = live.find((c) => c.key === "base-mainnet");
  assert.ok(quotesFor(base).some((q) => q.symbol === "USDC"));
});

test("Starknet: every pair is a distinct felt and a distinct symbol (the launch API matches by symbol)", () => {
  const addrs = new Set();
  const syms = new Set();
  for (const q of LAUNCH_QUOTES) {
    assert.match(q.address, /^0x[0-9a-f]{64}$/, `${q.symbol} is not a padded felt`);
    assert.ok(!addrs.has(felt(q.address)), `${q.symbol} listed twice`);
    addrs.add(felt(q.address));
    const s = q.symbol.toUpperCase();
    assert.ok(!syms.has(s), `two Starknet pairs answer to ${s}`);
    syms.add(s);
    assert.ok(q.decimals >= 0 && q.decimals <= 18);
  }
  assert.equal(LAUNCH_QUOTES[0].symbol, "STRK", "STRK stays the default pair");
});

test("Starknet's new pairs are StarkGate's DAI v2 and USDC.e, never the retired DAI v1", () => {
  const dai = LAUNCH_QUOTES.find((q) => q.symbol === "DAI");
  assert.ok(dai);
  assert.equal(felt(dai.address), felt("0x05574eb6b8789a91466f902c380d978e472db68170ff82a5b650b95a58ddf4ad"));
  assert.equal(dai.decimals, 18);
  assert.ok(!LAUNCH_QUOTES.some((q) => felt(q.address) === felt("0x00da114221cb83fa859dbdb4c44beeaa0bb37c7537ad5ae66fe5e0efd20e6eb3")), "DAI v1 is retired");
  const e = LAUNCH_QUOTES.find((q) => q.symbol === "USDC.e");
  assert.ok(e);
  assert.equal(felt(e.address), felt("0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8"));
  assert.equal(e.decimals, 6);
});

test("the owner's pending list is well-formed, deduplicated, inside the pad's guards, and NOT offered", () => {
  const CEILING = 10n ** 27n / 10_000_000n; // Launchpad: TOTAL_SUPPLY / MAX_OPEN_MCAP (BadMcap)
  const chains = new Set();
  for (const p of PENDING_QUOTES) {
    assert.ok(!chains.has(p.chain), `${p.chain} appears twice`);
    chains.add(p.chain);
    const c = live.find((x) => x.key === p.chain);
    assert.ok(c, `${p.chain} is not a live chain`);
    assert.equal(p.chainId, c.chainId);
    assert.equal(p.launchpad.toLowerCase(), c.contracts.launchpad.toLowerCase(), `${p.chain}: the call must go to the live pad`);
    assert.ok(wellFormedEvm(p.launchpad));
    const offered = new Set((c.quotes ?? []).map((q) => q.address.toLowerCase()));
    const seen = new Set();
    assert.ok(p.rows.length > 0);
    for (const r of p.rows) {
      assert.ok(wellFormedEvm(r.address) && r.address !== r.address.toLowerCase(), `${p.chain} ${r.symbol}: give the checksummed address`);
      const k = r.address.toLowerCase();
      assert.ok(!seen.has(k), `${p.chain} ${r.symbol} pending twice`);
      seen.add(k);
      assert.ok(!offered.has(k), `${p.chain} ${r.symbol} is both pending and offered: move it, do not copy it`);
      assert.ok(Number.isInteger(r.decimals) && r.decimals <= 27, `${p.chain} ${r.symbol}: decimals over 27 revert QDec`);
      assert.match(r.unit, /^\d+$/);
      const u = r.unit === "0" ? 10n ** BigInt(r.decimals) : BigInt(r.unit);
      assert.ok(u > 0n && u <= CEILING, `${p.chain} ${r.symbol}: unit ${u} is above the pad's ceiling and setQuotes would revert`);
      assert.ok(r.poolUsd >= 250_000, `${p.chain} ${r.symbol}: pending rows need a deep pool for the depth display`);
    }
  }
  assert.ok(wellFormedEvm(PAD_ADMIN));
});

test("ownerCall is the exact setQuotes call, rows in order, allowed = true", () => {
  for (const p of PENDING_QUOTES) {
    const call = ownerCall(p.chain);
    assert.ok(call);
    assert.equal(call.signature, "setQuotes(address[],bool,uint256[])");
    assert.equal(call.to, p.launchpad);
    assert.equal(call.from, PAD_ADMIN);
    assert.equal(call.allowed, true);
    assert.deepEqual(call.quotes, p.rows.map((r) => r.address));
    assert.deepEqual(call.units, p.rows.map((r) => r.unit));
    assert.equal(call.quotes.length, call.units.length, "setQuotes reverts BadSplit on a length mismatch");
    assert.match(call.cast, /^cast send 0x[0-9a-fA-F]{40} "setQuotes\(address\[\],bool,uint256\[\]\)" "\[0x/);
  }
  assert.equal(ownerCall("arc-mainnet"), null);
});

test("every offered and pending pairing asset has a logo the proxy will serve", () => {
  const check = (chain, q) => {
    const exempt = NO_BRAND_MARK[chain]?.has(q.symbol);
    // A coin with its own file in /public (TokenAvatar draws localTokenLogo first): STARKPad's own token.
    const local = chain === "starknet" ? localTokenLogo(q.address, "starknet") : undefined;
    if (local) {
      assert.ok(existsSync(path.join(here, "..", "public", local)), `${q.symbol}: ${local} is missing from public/`);
      return;
    }
    const url = pairLogo(q.symbol, { chain, address: q.address });
    if (exempt) {
      assert.equal(url, "", `${chain} ${q.symbol} must not wear a company's mark`);
      return;
    }
    assert.ok(url, `${chain} ${q.symbol} (${q.address}) has no logo`);
    assert.ok(proxyable(url), `${chain} ${q.symbol}: ${url} is not on the /api/logo allowlist`);
  };
  for (const c of live) for (const q of c.quotes ?? []) check(c.key, q);
  for (const q of LAUNCH_QUOTES) check("starknet", q);
  for (const p of PENDING_QUOTES) for (const r of p.rows) check(p.chain, r);
  // Native pairs of the Move / NEAR / Stellar pads, by symbol.
  for (const s of ["SUI", "APT", "NEAR", "XLM"]) assert.ok(pairLogo(s), `${s} has no logo`);
});

test("the address map wins over the symbol map, and the exemption is per chain", () => {
  // Robinhood's tokenized NVDA has CoinGecko's mark; Arc's NVDA-named token has none.
  const rh = live.find((c) => c.key === "robinhood").quotes.find((q) => q.symbol === "NVDA");
  assert.ok(pairLogo("NVDA", { chain: "robinhood", address: rh.address }));
  const arc = live.find((c) => c.key === "arc-mainnet").quotes.find((q) => q.symbol === "NVDA");
  assert.equal(pairLogo("NVDA", { chain: "arc-mainnet", address: arc.address }), "");
  // A Starknet felt finds its logo with or without the leading zero.
  const strk = LAUNCH_QUOTES[0];
  assert.equal(pairLogo("STRK", { chain: "starknet", address: "0x" + BigInt(strk.address).toString(16) }), pairLogo("STRK", { chain: "starknet", address: strk.address }));
  // Symbol-only callers (token stats) still get a mark.
  assert.ok(pairLogo("USDC"));
  assert.equal(pairLogo("NOT-A-QUOTE"), "");
});

test("the picker draws a logo on every option and keeps depth tiers: unmeasured is never thin", () => {
  const src = read("components/PairingPicker.tsx");
  assert.match(src, /<PairAssetLogo chain=\{chain\} address=\{o\.address\} symbol=\{o\.symbol\}/);
  assert.match(src, /pairLogo\(symbol, \{ chain, address \}\)/);
  assert.match(read("components/starknet/PairSelect.tsx"), /<PairAssetLogo chain="starknet"/); // (the launch form's pair dropdown, 2026-12-07)
  assert.equal(depthTier(null), "unknown");
  assert.equal(depthTier(undefined), "unknown");
  assert.equal(depthTier(Number.NaN), "unknown");
  assert.equal(TIER_LABEL.unknown, "Unmeasured");
  // The only depth text left is the thin warning, and it fires on a measured "thin" tier alone (unread = "unknown").
  assert.match(src, /\{selTier === "thin" && <p role="alert"/, "the thin warning is gated on a measured thin tier");
});
