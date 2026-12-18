// Max and the network-fee reserve (lib/client/gasReserve.ts): one rule set for the Starknet
// bridge in/out, the Arc/CCTP bridge and the Starknet swap.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  GAS_UNITS, clampOvershoot, feeWarning, gasEmpty, cctpTxs, defaultSourceTxs, evmFloorPerTx, evmReserve, fmtRaw, fmtReserve, gasLimitFor, gasShort, maxSpend,
  sourceTxs, starknetGasNeed, starknetReserve, STRK_FEE_SWAP, STRK_FLOOR,
} from "../lib/client/gasReserve.ts";

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const rbig = (digits) => BigInt(Array.from({ length: digits }, (_, i) => (i === 0 ? 1 + Math.floor(rnd() * 9) : Math.floor(rnd() * 10))).join(""));

test("Max never leaves less than the reserve (gas coin), over random balances and gas prices", () => {
  for (let i = 0; i < 5_000; i++) {
    const balance = rbig(1 + Math.floor(rnd() * 22));
    const gasPriceWei = rbig(1 + Math.floor(rnd() * 12));
    const txs = [["swap", "depositNative", "feeNative"], ["depositNative"], ["approve", "burn"]][i % 3];
    const reserve = evmReserve({ txs, gasPriceWei, chainId: [1, 8453, 56, 137, 999][i % 5] });
    const onTop = i % 4 === 0 ? rbig(5) : 0n;
    const max = maxSpend({ balance, gasCoin: true, reserve, onTop });
    assert.ok(max >= 0n);
    if (max > 0n) assert.ok(balance - max >= reserve + onTop, `left ${balance - max} < reserve ${reserve} + ${onTop}`);
    else assert.ok(balance <= reserve + onTop);
  }
});

test("the reserve covers every transaction's wallet gas limit at the live price x 1.3, with a per-chain floor", () => {
  const gp = 2_000_000_000n; // 2 gwei
  const txs = ["approve", "swap", "depositToken", "feeToken"];
  const limit = txs.reduce((s, k) => s + gasLimitFor(GAS_UNITS[k]), 0n);
  assert.equal(evmReserve({ txs, gasPriceWei: gp, chainId: 1 }), (limit * gp * 13n) / 10n);
  // A price read as 0 (or an L2's tiny L2 price) never makes the reserve 0: the floor holds.
  assert.equal(evmReserve({ txs: ["depositNative"], gasPriceWei: 0n, chainId: 8453 }), evmFloorPerTx(8453));
  assert.equal(evmReserve({ txs: ["swap", "feeNative"], gasPriceWei: 1n, chainId: 56 }), 2n * evmFloorPerTx(56));
  assert.equal(evmReserve({ txs: [], gasPriceWei: gp }), 0n);
});

test("ERC-20 Max is the exact balance, in raw units", () => {
  for (let i = 0; i < 2_000; i++) {
    const balance = rbig(1 + Math.floor(rnd() * 30));
    assert.equal(maxSpend({ balance, gasCoin: false, reserve: 10n ** 18n, onTop: 5n }), balance, "a token's Max ignores the gas reserve");
  }
  assert.equal(maxSpend({ balance: 0n, gasCoin: false, reserve: 1n }), 0n);
});

test("an 18-decimal balance typed back through a JS number is 'all of it' (clamp lowers only; never the gas coin)", () => {
  let clamped = 0;
  for (let i = 0; i < 5_000; i++) {
    const bal = rbig(15 + Math.floor(rnd() * 8));
    // The float round trip the float-balance-overshoot note measured.
    const typed = BigInt((Number(bal) / 1e18).toFixed(18).replace(".", "").replace(/^0+/, "") || "0");
    const got = clampOvershoot(typed, bal, false);
    assert.ok(got <= typed, "never raises the amount");
    if (typed > bal) { assert.equal(got, bal); clamped++; }
    assert.equal(clampOvershoot(typed, bal, true), typed, "the gas coin is never clamped");
  }
  assert.ok(clamped > 0, "the overshoot case was exercised");
  // A real shortfall is still a shortfall.
  assert.equal(clampOvershoot(1_001n * 10n ** 15n, 10n ** 18n, false), 1_001n * 10n ** 15n);
  assert.equal(clampOvershoot(2n * 10n ** 18n, 10n ** 18n, false), 2n * 10n ** 18n);
});

test("insufficient gas: below the estimate is a warning; only an EMPTY gas balance blocks; unknown is neither", () => {
  const reserve = evmReserve({ txs: sourceTxs([{ kind: "layerswap" }, { kind: "fee", chainId: 8453, token: "0xusdc" }], { chainId: 8453, token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }), gasPriceWei: 10_000_000n, chainId: 8453 });
  assert.equal(gasShort({ gasBalance: 0n, reserve }), true);
  assert.equal(gasShort({ gasBalance: reserve - 1n, reserve }), true);
  assert.equal(gasShort({ gasBalance: reserve, reserve }), false);
  assert.equal(gasShort({ gasBalance: null, reserve }), false, "an unread gas balance is reported as unreadable, not as empty");
  // What disables the button (EVM / Solana): exactly 0, never "below the estimate", never unknown.
  assert.equal(gasEmpty(0n), true);
  assert.equal(gasEmpty(1n), false);
  assert.equal(gasEmpty(reserve - 1n), false, "some gas but less than the estimate: warn, don't block");
  assert.equal(gasEmpty(null), false);
  assert.equal(feeWarning("0.0004", "ETH"), "Keep about 0.0004 ETH for network fees");
  assert.equal(feeWarning("0.08", "STRK", true), "Keep about 0.08 STRK for network fees, unless your wallet pays gas for you");
  // Gas coin sent: amount + reserve must fit.
  assert.equal(gasShort({ gasBalance: 10n, reserve: 4n, spend: 7n }), true);
  assert.equal(gasShort({ gasBalance: 11n, reserve: 4n, spend: 7n }), false);
});

test("counts every transaction a route sends on the source chain", () => {
  const ETH = "0x0000000000000000000000000000000000000000";
  const USDT = "0x55d398326f99059ff775485246999027b3197955";
  // Token -> swap on the source chain -> Layerswap deposit -> STARKPad fee transfer.
  assert.deepEqual(sourceTxs([
    { kind: "src", fromChainId: 56, toChainId: 56, fromToken: USDT, toToken: "0xusdc" },
    { kind: "layerswap" },
    { kind: "fee", chainId: 56, token: USDT },
  ], { chainId: 56, token: USDT }), ["approve", "swap", "depositToken", "feeToken"]);
  // Native: no approval; deposit is native; fee in the native coin.
  assert.deepEqual(sourceTxs([{ kind: "layerswap" }, { kind: "fee", chainId: 1, token: ETH }], { chainId: 1, token: ETH }), ["depositNative", "feeNative"]);
  // Circle: approve + burn (+ the fee after it).
  assert.deepEqual(sourceTxs([{ kind: "cctp" }, { kind: "fee", chainId: 8453, token: "0xusdc" }, { kind: "cctpMint" }], { chainId: 8453, token: "0xusdc" }), ["approve", "burn", "feeToken"]);
  // A cross-chain hop: the later deposit happens on the hub, not here.
  assert.deepEqual(sourceTxs([{ kind: "src", fromChainId: 56, toChainId: 42161, fromToken: ETH }, { kind: "layerswap" }, { kind: "avnu" }], { chainId: 56, token: ETH }), ["swap"]);
  assert.deepEqual(defaultSourceTxs(true), ["swap", "depositNative", "feeNative"]);
  assert.deepEqual(cctpTxs({ approve: true, fee: true }), ["approve", "feeToken", "burn"]);
  assert.deepEqual(cctpTxs({ approve: false, fee: false }), ["burn"]);
});

test("Starknet: STRK Max keeps max(1.5 STRK, 2x the fee); a non-STRK send needs 1.3x the fee in STRK", () => {
  assert.equal(starknetReserve(null), STRK_FLOOR);
  assert.equal(starknetReserve(10n ** 17n), STRK_FLOOR);
  assert.equal(starknetReserve(4n * 10n ** 17n), STRK_FLOOR, "twice a 0.4 STRK fee is under the floor");
  assert.equal(starknetReserve(10n ** 18n), 2n * 10n ** 18n);
  assert.equal(STRK_FLOOR, 15n * 10n ** 17n);
  assert.ok(STRK_FEE_SWAP >= 65n * 10n ** 16n, "the unmeasured swap estimate covers the measured median (0.65 STRK, 2026-12-08)");
  assert.equal(starknetGasNeed(STRK_FEE_SWAP), (STRK_FEE_SWAP * 13n) / 10n);
  for (let i = 0; i < 2_000; i++) {
    const bal = rbig(1 + Math.floor(rnd() * 21));
    const fee = rnd() < 0.5 ? null : rbig(15 + Math.floor(rnd() * 4));
    const r = starknetReserve(fee);
    const max = maxSpend({ balance: bal, gasCoin: true, reserve: r });
    if (max > 0n) assert.ok(bal - max >= r && bal - max >= (fee ?? 0n) * 2n);
  }
});

test("balances are shown truncated, never rounded up; the reserve is rounded up", () => {
  assert.equal(fmtRaw(1_999_999_999_999_999_999n, 18), "1.999999");
  assert.equal(fmtRaw(1_234_567_890_000_000_000_000n, 18, 2), "1,234.56");
  assert.equal(fmtRaw(0n, 6), "0");
  assert.equal(fmtReserve(412_345_678_901_234n, 18), "0.00042");
  assert.equal(fmtReserve(400_000_000_000_000n, 18), "0.0004");
  assert.equal(fmtReserve(0n, 18), "0");
});

// The policy as wired into the screens: a fee estimate never disables a button by itself.
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const disabledExprs = (code) => [...code.matchAll(/disabled=\{([^}]*)\}/g)].map((m) => m[1]);

test("Starknet never blocks on STRK for gas (paymasters): the warning shows, the button stays enabled", () => {
  const out = src("components/starknet/BridgeOut.tsx");
  const swap = src("components/starknet/SwapBox.tsx");
  for (const d of [...disabledExprs(out), ...disabledExprs(swap)]) {
    assert.doesNotMatch(d, /gasShortNow|strkShort|strkLow/, `a Starknet gas estimate disables a button: ${d}`);
  }
  assert.match(out, /gasShortNow && <p[^]*?feeWarning\(fmtReserve\(gasNeedRaw, 18\), "STRK", true\)/);
  assert.match(out, /strkLow && <p[^]*?feeWarning\(fmtReserve\(strkReserveRaw, 18\), "STRK", true\)/);
  assert.match(swap, /strkShort && <p[^]*?feeWarning\(fmtReserve\(gasNeed, 18\), "STRK", true\)/);
  // STRK Max still keeps its reserve.
  assert.match(src("components/starknet/bridgeOutEngine.ts"), /maxSpend\(\{ balance: BigInt\(balRaw\), gasCoin: isStrk, reserve: strkReserveRaw \}\)/);
});

test("EVM bridges disable only on an EMPTY gas coin; below the estimate is a warning", () => {
  const bin = src("components/starknet/BridgeAny.tsx");
  const eng = src("components/starknet/bridgeInEngine.ts");
  const arc = src("components/ArcBridge.tsx");
  assert.ok(disabledExprs(bin).some((d) => /gasEmptyNow/.test(d)), "bridge in: the empty-gas block");
  for (const d of disabledExprs(bin)) assert.doesNotMatch(d, /gasShortNow/, "bridge in: the estimate alone must not disable");
  assert.match(eng, /const gasEmptyNow = gasShortNow && gasEmpty\(bal!\.gasRaw\)/);
  // Native coin past Max: a warning while some is left for gas; blocked only for ALL of it.
  assert.match(eng, /const shortForGas = overSpend && gasCoin && [^;]*wantRaw < balRaw;/);
  const can = arc.match(/const canBridge = ([^;]*);/)?.[1] ?? "";
  assert.match(can, /!gasNone/);
  assert.doesNotMatch(can, /gasLow|arcGasLow/, "arc: an estimate alone must not disable");
  assert.match(arc, /const gasNone = gasLow && gasEmpty\(live\.value!\.gas\)/);
});
