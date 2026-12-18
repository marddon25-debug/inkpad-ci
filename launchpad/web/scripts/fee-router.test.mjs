#!/usr/bin/env node
// PADFEEROUTER + PLATFORMSUPPLY IN THE EVM TRADE PATH (contracts 4216351 / 678f74d / 3c0d73d / 8a98093).
//
// Pins the pure half (lib/feeRouter.ts): which venue goes through the router (configured vs not is the
// caller's null), the entry point and its exact argument tuple, which contract the wallet approves for
// which asset, the net min-out, the app fee the router takes (replayed from PadFeeRouter._takeIn /
// _payOutNet), the recipient gate, and the PlatformSupply release gating + disclosure. Plus the wiring:
// the ABI matches the Solidity, exec.ts skips the post-trade transfer on a routed trade, and every pad
// v3.2 chain has its NEXT_PUBLIC_PAD_FEE_ROUTER_<KEY>. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/feeRouter.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(here, rel), "utf8");
const A = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const T = { pad: A(1), venue: A(2), v2Router: A(3), token: A(4), quote: A(5) };
const ROUTER = A(9);
const base = { onCurve: false, onPair: false, onV4: false, v32: true, directV2: false };

test("routing: each venue family, the v3.2-only curve, the direct-v2 skim and the skip flag", () => {
  for (const side of ["buy", "sell"]) {
    assert.equal(F.feeRouterVenue({ ...base, onCurve: true }, side), "curve");
    assert.equal(F.feeRouterVenue({ ...base, onCurve: true, v32: false }, side), null, "a live v3/v3.1 curve keeps today's exempt path");
    assert.equal(F.feeRouterVenue({ ...base, onV4: true }, side), "v4");
    assert.equal(F.feeRouterVenue({ ...base, onPair: true }, side), "v2");
    assert.equal(F.feeRouterVenue({ ...base, onPair: true, v32: false }, side), "v2", "a live pad's graduated pair");
    assert.equal(F.feeRouterVenue({ ...base, v32: false }, side), "v3", "a live pad's v3 LaunchRouter pool");
    assert.equal(F.feeRouterVenue({ ...base, onPair: true, skipOnchain: true }, side), null, "skip flag: no app fee on a v3.2 pair");
    assert.equal(F.feeRouterVenue({ ...base, onV4: true, skipOnchain: true }, side), null);
    assert.equal(F.feeRouterVenue({ ...base, onPair: true, v32: false, skipOnchain: true }, side), "v2", "the skip covers v3.2 only");
  }
  const direct = { ...base, v32: false, directV2: true, onPair: true };
  assert.equal(F.feeRouterVenue({ ...direct, quoteSkimBps: 0 }, "buy"), "v2");
  assert.equal(F.feeRouterVenue({ ...direct, quoteSkimBps: 150 }, "buy"), null, "a skimming launch's buy keeps V2DividendRouter");
  assert.equal(F.feeRouterVenue({ ...direct }, "buy"), null, "an unread skim is a skim");
  assert.equal(F.feeRouterVenue({ ...direct, quoteSkimBps: 150 }, "sell"), "v2", "sells never skim");
});

test("entry points and exact argument tuples", () => {
  assert.equal(F.feeRouterFn("curve", "buy"), "curveBuy");
  assert.equal(F.feeRouterFn("v4", "sell"), "v4Sell");
  assert.equal(F.feeRouterFn("v2", "buy"), "v2Buy");
  assert.equal(F.feeRouterFn("v3", "sell"), "v3Sell");
  const to = A(7);
  assert.deepEqual(F.feeRouterArgs("curve", T, 100n, 90n, to, 55n), [T.pad, T.token, 100n, 90n, to, 55n]);
  assert.deepEqual(F.feeRouterArgs("v4", T, 100n, 90n, to, 55n), [T.venue, T.token, 100n, 90n, to, 55n]);
  assert.deepEqual(F.feeRouterArgs("v3", T, 100n, 90n, to, 55n), [T.venue, T.token, 100n, 90n, to, 55n]);
  assert.deepEqual(F.feeRouterArgs("v2", T, 100n, 90n, to, 55n), [T.v2Router, T.token, T.quote, 100n, 90n, to, 55n]);
  for (const fn of ["curveBuy", "curveSell", "v2Buy", "v2Sell", "v3Buy", "v3Sell", "v4Buy", "v4Sell"]) {
    const item = F.PAD_FEE_ROUTER_ABI.find((x) => x.name === fn);
    assert.ok(item, fn);
    assert.equal(item.inputs.length, fn.startsWith("v2") ? 7 : 6, fn);
    assert.equal(item.stateMutability, "nonpayable");
  }
});

test("approvals: buys approve the ROUTER for the quote; v4 sells the VENUE, other sells the ROUTER, for the token", () => {
  for (const v of ["curve", "v2", "v3", "v4"]) {
    assert.deepEqual(F.feeRouterApproval(v, "buy", ROUTER, T), { asset: T.quote, spender: ROUTER }, v);
  }
  assert.deepEqual(F.feeRouterApproval("curve", "sell", ROUTER, T), { asset: T.token, spender: ROUTER });
  assert.deepEqual(F.feeRouterApproval("v2", "sell", ROUTER, T), { asset: T.token, spender: ROUTER });
  assert.deepEqual(F.feeRouterApproval("v3", "sell", ROUTER, T), { asset: T.token, spender: ROUTER });
  assert.deepEqual(F.feeRouterApproval("v4", "sell", ROUTER, T), { asset: T.token, spender: T.venue }, "venue.sellFor pulls from the seller");
});

test("net min-out: the floor under the simulated NET, never zero, refused at zero", () => {
  assert.equal(F.netMinOut(10_000n, 200), 9_800n);
  assert.equal(F.netMinOut(10_000n, 0), 10_000n);
  assert.equal(F.netMinOut(1n, 5000), 1n, "a positive quote never floors to 0 (0 = no protection)");
  assert.equal(F.netMinOut(10_000n, 99_999), 1n, "clamped at 100%");
  assert.throws(() => F.netMinOut(0n, 200), /return nothing/);
});

// PadFeeRouter._takeIn / _payOutNet, verbatim arithmetic.
const takeIn = (amountIn, bps) => { const fee = (amountIn * BigInt(bps)) / 10000n; return { fee, net: amountIn - fee }; };
const payOut = (gross, bps) => { const fee = (gross * BigInt(bps)) / 10000n; return { fee, net: gross - fee }; };

test("the app fee the router takes: exact on a buy, recovered from the net on a sell (display, within 1 wei)", () => {
  for (const bps of [0, 1, 30, 99, 100]) {
    for (const amt of [1n, 333n, 10n ** 6n + 7n, 10n ** 18n + 12345n]) {
      assert.equal(F.routerAppFee("buy", amt, 0n, bps), takeIn(amt, bps).fee, `buy ${bps} ${amt}`);
      assert.equal(F.routerNetIn("buy", amt, bps), takeIn(amt, bps).net);
      assert.equal(F.routerNetIn("sell", amt, bps), amt, "a sell trades the whole input");
      const { fee, net } = payOut(amt, bps);
      const got = F.routerAppFee("sell", 0n, net, bps);
      assert.ok(got >= fee - 1n && got <= fee + 1n, `sell ${bps} ${amt}: ${got} vs ${fee}`);
    }
  }
  assert.equal(F.routerAppFee("buy", 1000n, 0n, 10_000), 0n, "an invalid rate is no fee");
  assert.equal(F.routerAppFee("sell", 0n, 0n, 30), 0n);
});

test("recipient gate: a router is used only at a valid rate paying a recipient the app already pays", () => {
  const rec = "0x00000000000000000000000000000000000000Aa";
  assert.equal(F.feeRouterUsable({ bps: 30, recipient: rec }, [null, rec.toLowerCase()]), true, "case-insensitive");
  assert.equal(F.feeRouterUsable({ bps: 30, recipient: rec }, [A(1), undefined]), false, "a foreign recipient: today's path");
  assert.equal(F.feeRouterUsable({ bps: 101, recipient: rec }, [rec]), false, "above the contract cap");
  assert.equal(F.feeRouterUsable({ bps: 0, recipient: rec }, [rec]), true, "0 bps is a valid owner setting");
  assert.equal(F.feeRouterUsable({ bps: 30, recipient: A(0) }, [A(0)]), false, "zero recipient");
  assert.equal(F.cleanRouterAddress(""), "");
  assert.equal(F.cleanRouterAddress(" 0x0000000000000000000000000000000000000000 "), "");
  assert.equal(F.cleanRouterAddress("0x123"), "");
  assert.equal(F.cleanRouterAddress(` ${A(5)} `), A(5));
});

test("platform supply: release offered only when held AND graduated; states and lines", () => {
  const s = (stamped, bps, held, graduated) => ({ stamped, bps, held, graduated });
  assert.equal(F.platformSupplyState(s(false, 0, 0n, false)), "none");
  assert.equal(F.platformSupplyState(s(true, 0, 0n, true)), "zero");
  assert.equal(F.platformSupplyState(s(true, 100, 10n ** 25n, false)), "held");
  assert.equal(F.platformSupplyState(s(true, 100, 10n ** 25n, true)), "releasable");
  assert.equal(F.platformSupplyState(s(true, 100, 0n, true)), "paid", "released (or a direct launch)");
  assert.equal(F.platformSupplyState(s(true, 100, 0n, false)), "paid", "a direct launch pays at once");
  assert.equal(F.canReleasePlatformSupply(s(true, 100, 10n ** 25n, false)), false, "before graduation release() reverts NotGraduated");
  assert.equal(F.canReleasePlatformSupply(s(true, 100, 0n, true)), false, "nothing held: release() is a no-op");
  assert.equal(F.canReleasePlatformSupply(s(false, 0, 0n, true)), false);
  assert.equal(F.canReleasePlatformSupply(s(true, 100, 1n, true)), true);
  assert.equal(F.platformSupplyAmount(100), 10_000_000n * 10n ** 18n, "1% of 1B");
  assert.equal(F.platformSupplyAmount(50), 5_000_000n * 10n ** 18n);
  assert.match(F.platformSupplyDisclosure(100, true), /^1% of the supply goes to the platform at launch: held by the pad until graduation, then released to the platform\.$/);
  assert.equal(F.platformSupplyDisclosure(100, false), "1% of the supply goes to the platform at launch.");
  assert.match(F.platformSupplyDisclosure(0, true), /No supply/);
  assert.equal(F.platformSupplyStatusLine("none", 100), null);
  assert.match(F.platformSupplyStatusLine("held", 100), /held by the pad until graduation/);
  assert.match(F.platformSupplyStatusLine("releasable", 100), /anyone can release it/);
  assert.match(F.platformSupplyStatusLine("paid", 50), /^0\.5% of the supply went to the platform\.$/);
});

const contracts = path.join(here, "../../contracts/src");
test("the ABIs match the Solidity (PadFeeRouter, PlatformSupply, PadV4Venue.feeRouter, Launchpad.platformSupply)", { skip: !existsSync(contracts) }, () => {
  const sigs = (file) => {
    const src = readFileSync(path.join(contracts, file), "utf8");
    const out = new Map();
    for (const m of src.matchAll(/function\s+(\w+)\s*\(([^)]*)\)/g)) {
      const params = m[2].split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split(/\s+/)[0]);
      out.set(m[1], params);
    }
    for (const m of src.matchAll(/(?:uint16|address|bool|uint256)\s+public\s+(?:immutable\s+)?(\w+)\s*[;=]/g)) out.set(m[1], []);
    for (const m of src.matchAll(/mapping\(address\s*=>\s*\w+\)\s+public\s+(\w+)/g)) out.set(m[1], ["address"]);
    return out;
  };
  const check = (abi, file) => {
    const s = sigs(file);
    for (const item of abi) {
      assert.ok(s.has(item.name), `${file}: ${item.name}`);
      assert.deepEqual(item.inputs.map((i) => i.type), s.get(item.name), `${file}: ${item.name} params`);
    }
  };
  check(F.PAD_FEE_ROUTER_ABI, "PadFeeRouter.sol");
  check(F.PLATFORM_SUPPLY_ABI, "PlatformSupply.sol");
  check(F.VENUE_FEE_ROUTER_ABI, "v4/PadV4Venue.sol");
  check(F.PAD_PLATFORM_SUPPLY_ABI, "Launchpad.sol");
  assert.equal(F.PAD_FEE_ROUTER_MAX_BPS, Number(/MAX_APP_FEE_BPS\s*=\s*(\d+)/.exec(readFileSync(path.join(contracts, "PadFeeRouter.sol"), "utf8"))[1]));
  // The V2 swap-sides fix (678f74d) is in the source this app routes v2 trades through.
  assert.match(readFileSync(path.join(contracts, "PadFeeRouter.sol"), "utf8"), /swap\(t0 \? poolOut : 0, t0 \? 0 : poolOut, to, ""\)/);
});

test("wiring: a routed trade skips the post-trade transfer; unrouted keeps it; per-chain env names", () => {
  const exec = read("../lib/client/exec.ts");
  const tc = exec.slice(exec.indexOf("export async function tradeClient("), exec.indexOf("async function tradeViaFeeRoute("));
  const routeAt = tc.indexOf("if (route) return tradeViaFeeRoute(");
  assert.ok(routeAt > 0, "tradeClient hands routed trades off");
  assert.ok(routeAt < tc.indexOf("payAppFee(guard"), "before any post-trade fee transfer");
  const via = exec.slice(exec.indexOf("async function tradeViaFeeRoute("), exec.indexOf("export async function relayBuyInputs("));
  assert.doesNotMatch(via, /payAppFee|transferAppFee/, "one transaction: no separate fee transfer");
  assert.match(via, /netMinOut\(net, slippageBps\)/, "min-out on the simulated NET");
  assert.match(via, /feeRouterApproval\(/);
  assert.match(exec, /if \(route\) return priceIt\(c, side, amt, owner, true, route(, true)?\)/, "quotes simulate the router call"); // `, true` = display-only caches
  // ...from the connected wallet; only the display-only `fast` estimate skips the simulation.
  assert.match(exec, /const owner = fast \? undefined : getAccount\(wagmiConfig\)\.address;/);
  const chains = read("../lib/chains.ts");
  for (const key of ["base-mainnet", "bsc-mainnet", "monad-mainnet", "arbitrum-one", "op-mainnet", "polygon-mainnet", "avalanche-mainnet", "hyperevm-mainnet",
    "plasma-mainnet", "ink-mainnet", "unichain-mainnet", "worldchain-mainnet", "xlayer-mainnet", "mantle-mainnet", "berachain-mainnet", "flare-mainnet", "sei-mainnet"]) {
    const env = `NEXT_PUBLIC_PAD_FEE_ROUTER_${key.toUpperCase().replace(/-/g, "_")}`;
    assert.match(chains, new RegExp(`"?${key}"?: process\\.env\\.${env},`), key);
  }
  assert.match(chains, /padFeeRouter: \(PAD_FEE_ROUTER_ENV\[d\.key\] && PAD_FEE_ROUTER_ENV\[d\.key\]!\.trim\(\)\) \|\| d\.contracts\.padFeeRouter,/);
  const client = read("../lib/client/feeRouter.ts");
  assert.match(client, /if \(venueKind === "v4"\) return venueFeeRouterAddress\(/, "v4 trades use the venue's own bound router");
  assert.match(client, /if \(!code \|\| code === "0x"\) return false;/, "no bytecode = no router");
});

test("disclosures and the release button are wired on the create and token pages", () => {
  const create = read("../app/(site)/create/page.tsx");
  assert.match(create, /<PlatformSupplyLine chainKey=\{chain\} mode=\{mode\} arcV4=\{arcV4\} \/>/);
  const token = read("../app/(site)/token/[address]/TokenPageClient.tsx");
  assert.match(token, /<PlatformSupplyCard chainKey=\{chain\} token=\{token\.address\}/);
  const card = read("../components/PlatformSupplyCard.tsx");
  assert.match(card, /canReleasePlatformSupply\(/);
  assert.match(card, /Release platform allocation/);
  assert.doesNotMatch(card, /useEffect\([^)]*release\(/, "never sent automatically");
});
