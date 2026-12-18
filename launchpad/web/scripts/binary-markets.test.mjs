// Up / Down markets (lib/binary): offline, no network.
//   1. the payout math is BinaryRounds.sol's, unit for unit (numbers from the contract tests and
//      the devnet demo), and never pays out more than the pool minus the fee;
//   2. round phases and ticket checks mirror the contract;
//   3. market hours agree with the keeper's copy of the same logic;
//   4. the geo gate fails closed; the deployment table never yields an unconfirmed mainnet;
//   5. the flag is off by default and the ABI copy matches the contract build.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const m = await import("../lib/binary/math.ts");
const hours = await import("../lib/binary/hours.ts");
const geo = await import("../lib/binary/geo.ts");
const cfg = await import("../lib/binary/config.ts");
const { keccak256, toHex } = await import("viem");

const U = 1_000_000n;
const round = (o = {}) => ({ status: 1, feeBps: 300, betCloseTime: 1000n, strikeTime: 1015n, expiry: 1315n, resolveDeadline: 3115n, strikePublishTime: 0n, upPool: 150n * U, downPool: 250n * U, fee: 0n, minBet: U, maxWalletStake: 500n * U, maxPool: 50_000n * U, ...o });

test("payout math is the contract's", () => {
  // devnet demo: Up 100 + Down 250, carol adds 50 Up -> quoted and paid 129.333333
  assert.equal(m.impliedPayout(100n * U, 250n * U, 300, true, 50n * U), 129_333_333n);
  // contract test: 100 + 100 Up vs 300 Down at 3%: each Up 100 gets 242.5
  assert.equal(m.impliedPayout(100n * U, 300n * U, 300, true, 100n * U), 242_500_000n);
  assert.equal(m.impliedPayout(0n, 0n, 300, true, 0n), 0n);
  // settled round: alice 100 of the 150 Up pool, fee 12
  const settled = round({ status: 2, fee: 12n * U });
  assert.equal(m.claimableOf(settled, { up: 100n * U, down: 0n, claimed: false }), 258_666_666n);
  assert.equal(m.claimableOf(settled, { up: 0n, down: 250n * U, claimed: false }), 0n);
  assert.equal(m.claimableOf(settled, { up: 100n * U, down: 0n, claimed: true }), 0n);
  assert.equal(m.claimableOf(round({ status: 4 }), { up: 7n, down: 5n, claimed: false }), 12n);
  assert.equal(m.claimableOf(round(), { up: 7n, down: 5n, claimed: false }), 0n); // still open
});

test("a quote never exceeds the pool minus the fee, whatever the sizes", () => {
  let seed = 7n;
  const next = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n));
  for (let i = 0; i < 2000; i++) {
    const up = next() % 10n ** (1n + (next() % 14n));
    const down = next() % 10n ** (1n + (next() % 14n));
    const amt = 1n + (next() % 10n ** (1n + (next() % 12n)));
    const fee = Number(next() % 501n);
    const total = up + down + amt;
    for (const side of [true, false]) {
      const q = m.impliedPayout(up, down, fee, side, amt);
      assert.ok(q <= total - (total * BigInt(fee)) / 10_000n);
      assert.ok(q >= 0n);
    }
  }
});

test("multiples: shown only when both sides have money", () => {
  assert.equal(m.sideMultiple(150n * U, 250n * U, 300, true), 2.5866);
  assert.equal(m.sideMultiple(150n * U, 250n * U, 300, false), 1.552);
  assert.equal(m.sideMultiple(0n, 250n * U, 300, true), null);
  assert.equal(m.sideMultiple(150n * U, 0n, 300, true), null); // one-sided: it would refund
  assert.equal(m.multipleOf(129_333_333n, 50n * U), 2.5866);
  assert.equal(m.multipleOf(1n, 0n), null);
  assert.deepEqual(m.estimateIfWins(round(), { up: 100n * U, down: 0n, claimed: false }), { up: 258_666_666n, down: 0n });
});

test("phases follow the contract's clock", () => {
  const r = round();
  assert.equal(m.roundPhase(r, 999), "betting");
  assert.equal(m.roundPhase(r, 1000), "closed");
  assert.equal(m.roundPhase(r, 1015), "awaiting-strike");
  assert.equal(m.roundPhase(round({ strikePublishTime: 1015n }), 1100), "live");
  assert.equal(m.roundPhase(r, 1315), "settling");
  assert.equal(m.roundPhase(r, 3115), "settling");
  assert.equal(m.roundPhase(r, 3116), "overdue");
  assert.equal(m.roundPhase(round({ status: 2 }), 5000), "up");
  assert.equal(m.roundPhase(round({ status: 3 }), 5000), "down");
  assert.equal(m.roundPhase(round({ status: 4 }), 5000), "refunded");
});

test("ticket checks mirror BinaryRounds.bet", () => {
  const r = round();
  assert.equal(m.ticketProblem(r, null, U, 10n * U, 999), null);
  assert.equal(m.ticketProblem(r, null, U, 10n * U, 1000), "closed");
  assert.equal(m.ticketProblem(r, null, U - 1n, 10n * U, 0), "below-min");
  assert.equal(m.ticketProblem(r, { up: 300n * U, down: 200n * U, claimed: false }, U, 10n * U, 0), "above-wallet-limit");
  assert.equal(m.ticketProblem(round({ maxPool: 400n * U }), null, U, 10n * U, 0), "above-pool-limit");
  assert.equal(m.ticketProblem(r, null, 11n * U, 10n * U, 0), "balance");
  assert.equal(m.ticketProblem(r, null, 11n * U, null, 0), null); // balance unknown: the wallet will say
});

test("amounts are parsed exactly or not at all", () => {
  assert.equal(m.parseAmount("12.5", 6), 12_500_000n);
  assert.equal(m.parseAmount("1,000", 6), 1_000_000_000n);
  assert.equal(m.parseAmount(".5", 6), 500_000n);
  assert.equal(m.parseAmount("0.0000001", 6), null); // more decimals than the token has: no silent rounding
  for (const bad of ["", ".", "0", "-1", "1e3", "abc", "1.2.3"]) assert.equal(m.parseAmount(bad, 6), null, bad);
  assert.equal(m.countdown(125), "02:05");
  assert.equal(m.countdown(3725), "1:02:05");
  assert.equal(m.countdown(-4), "00:00");
  assert.equal(m.durationLabel(300), "5 min");
  assert.equal(m.durationLabel(3600), "1 hour");
  assert.equal(m.durationLabel(19_800), "5 h 30 min");
  assert.equal(m.oraclePrice(9_725_000_000_000n, -8, 1n), 97_250);
  assert.equal(m.oraclePrice(0n, -8, 0n), null);
});

test("market hours match the keeper's logic", async () => {
  const keeper = await import("../../../binary-markets/keeper/hours.mjs");
  const ts = (iso) => Math.floor(Date.parse(iso) / 1000);
  for (const sched of [cfg.EQUITY_SCHEDULE, cfg.CRYPTO_SCHEDULE]) {
    const a = hours.parseSchedule(sched);
    const b = keeper.parseSchedule(sched);
    for (let t = ts("2026-11-20T00:00:00Z"); t < ts("2027-01-10T00:00:00Z"); t += 1700) {
      assert.equal(hours.isOpen(a, t), keeper.isOpen(b, t));
      assert.deepEqual(hours.sessionAt(a, t), keeper.sessionAt(b, t));
    }
  }
  const eq = hours.parseSchedule(cfg.EQUITY_SCHEDULE);
  assert.equal(hours.isOpen(eq, ts("2026-12-08T15:00:00Z")), true);
  assert.equal(hours.isOpen(eq, ts("2026-12-25T15:00:00Z")), false);
  assert.equal(hours.isOpen(eq, ts("2026-11-27T18:30:00Z")), false); // half day
  assert.equal(hours.nextOpen(eq, ts("2026-12-11T22:00:00Z")), ts("2026-12-14T14:30:00Z"));
});

test("geo gate fails closed", () => {
  const on = geo.geoConfig({});
  assert.equal(on.mode, "block");
  for (const c of ["US", "GB", "CA", "AU", "IL", "DE", "FR", "IR", "KP"]) assert.equal(geo.geoDecision(c, on).allowed, false, c);
  assert.deepEqual(geo.geoDecision("ae", on), { allowed: true, reason: "ok", country: "AE" });
  for (const unknown of [null, undefined, "", "XX", "T1", "USA"]) assert.equal(geo.geoDecision(unknown, on).reason, "unknown-country");
  const allow = geo.geoConfig({ NEXT_PUBLIC_BINARY_ALLOWED: "AE, ae ,bad" });
  assert.deepEqual(allow.allowed, ["AE", "AE"]);
  assert.equal(geo.geoDecision("AE", allow).allowed, true);
  assert.equal(geo.geoDecision("MX", allow).reason, "not-on-allow-list");
  assert.deepEqual(geo.geoConfig({ NEXT_PUBLIC_BINARY_BLOCKED: "mx" }).blocked, ["MX"]);
  assert.equal(geo.geoDecision("US", geo.geoConfig({ NEXT_PUBLIC_BINARY_GEO: "off" })).allowed, true);
  assert.equal(geo.countryFromHeaders((n) => (n === "cf-ipcountry" ? "MA" : null)), "MA");
  assert.equal(geo.countryFromHeaders(() => null), null);
});

test("deployments: nothing live by default, never an unconfirmed mainnet", () => {
  const dep = { key: "t", label: "T", chainId: 5042002, testnet: true, rpcUrls: ["https://x"], explorer: "https://e", address: `0x${"11".repeat(20)}`, stake: { address: `0x${"22".repeat(20)}`, symbol: "USDC", decimals: 6 } };
  assert.equal(cfg.binaryDeployment({}), null); // the shipped table is empty
  assert.equal(cfg.binaryDeployment({}, { "arc-testnet": dep }).chainId, 5042002);
  const main = { ...dep, chainId: 5042, testnet: false };
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_CHAIN: "arc" }, { arc: main }), null);
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_CHAIN: "arc" }, { arc: { ...main, confirmed: true } }).chainId, 5042);
  // the env override is for testnets and local devnets only
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_DEPLOYMENT: JSON.stringify({ ...main, confirmed: true }) }), null);
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_DEPLOYMENT: JSON.stringify(dep) }).testnet, true);
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_DEPLOYMENT: "{bad" }), null);
  assert.equal(cfg.binaryDeployment({ NEXT_PUBLIC_BINARY_DEPLOYMENT: JSON.stringify({ ...dep, address: "0x12" }) }), null);
});

test("catalogue: the keeper's markets, in the keeper's order; flag off by default", () => {
  const keeper = JSON.parse(fs.readFileSync(new URL("../../../binary-markets/markets.json", import.meta.url), "utf8"));
  assert.deepEqual(cfg.BINARY_CATALOG.map((x) => [x.key, x.feedId, x.kind, x.symbol]), keeper.markets.map((x) => [x.key, x.feedId, x.kind, x.symbol]));
  assert.equal(cfg.EQUITY_SCHEDULE, keeper.equitySchedule);
  assert.equal(cfg.CRYPTO_SCHEDULE, keeper.cryptoSchedule);
  assert.equal(cfg.marketByFeed(cfg.BINARY_CATALOG[9].feedId.toUpperCase().replace("0X", "0x")).key, "BTC");
  assert.equal(cfg.BINARY_MARKETS_ENABLED, false);
  assert.match(keccak256(toHex(cfg.BINARY_TERMS_TEXT)), /^0x[0-9a-f]{64}$/);
  assert.ok(cfg.BINARY_TERMS_TEXT.includes("lose its whole stake"));
});

test("the ABI copy matches the contract build, and the page is flag-gated", () => {
  const built = JSON.parse(fs.readFileSync(new URL("../../../binary-markets/contracts/out/BinaryRounds.sol/BinaryRounds.json", import.meta.url), "utf8")).abi;
  const copy = JSON.parse(fs.readFileSync(new URL("../lib/binary/abi.json", import.meta.url), "utf8"));
  for (const item of copy) {
    const src = built.find((x) => x.type === item.type && x.name === item.name);
    assert.deepEqual(item, src, `${item.name} differs from the build: run binary-markets/scripts/sync-web-abi.mjs`);
  }
  const page = fs.readFileSync(new URL("../app/(site)/binary/page.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(!BINARY_MARKETS_ENABLED\) notFound\(\)/);
  const route = fs.readFileSync(new URL("../app/api/binary/geo/route.ts", import.meta.url), "utf8");
  assert.match(route, /if \(!BINARY_MARKETS_ENABLED\) return NextResponse\.json\(\{ error: "Not found\." \}, \{ status: 404 \}\)/);
});
