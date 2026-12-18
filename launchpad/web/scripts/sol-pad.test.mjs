#!/usr/bin/env node
// lib/sol/padSol.ts against the Rust program (contracts/solana/pad_launch). Every fixture
// in scripts/fixtures/sol-pad/fixtures.json is produced by the generator next to it, which
// links the program crate itself: instruction bytes from `borsh::to_vec(&LaunchInstruction)`,
// account bytes from the program's structs, PDAs from `Pubkey::find_program_address`, math from
// `pad_launch::math`, and trade sequences from the program tests' independent model
// (tests/common/model.rs, incl. the 120-step fuzz of tests/trade.rs). Nothing here is hand-typed.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const sol = await import("../lib/sol/padSol.ts");
const { solCurve, summary } = await import("../lib/dev/curve.ts");
const fx = JSON.parse(readFileSync(new URL("./fixtures/sol-pad/fixtures.json", import.meta.url), "utf8"));
const { address } = await import("@solana/kit");

const PROGRAM = address("ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx");
const B = (s) => (s === undefined ? undefined : BigInt(s));
const ix = (name) => fx.instructions.find((i) => i.name === name);
const hex = sol.toHex;

// ── Instruction encoders: byte-exact against borsh::to_vec(&LaunchInstruction) ────────────────

test("every instruction encodes to the Rust bytes", () => {
  const e = sol.encode;
  const create = (a) => ({ name: a.name, symbol: a.symbol, uri: a.uri, virtualSol: B(a.virtualSol), maxCreateFee: B(a.maxCreateFee), antiSnipeBps: B(a.antiSnipeBps), antiSnipeDurationS: B(a.antiSnipeDurationS), allowlistDurationS: B(a.allowlistDurationS), allowlistMode: a.allowlistMode, maxBuyBps: B(a.maxBuyBps), maxBuyDurationS: B(a.maxBuyDurationS) });
  const cases = {
    InitializeConfig: (a) => e.initializeConfig(a.treasury),
    UpdateConfig: (a) => e.updateConfig({ feeBps: B(a.feeBps), creatorShareBps: B(a.creatorShareBps), createFee: B(a.createFee), paused: a.paused, platformSupplyBps: B(a.platformSupplyBps) }),
    UpdateConfigTreasury: (a) => e.updateConfig({ treasury: a.treasury, graduationFee: B(a.graduationFee), paused: a.paused }),
    AllowlistInit: () => e.allowlistInit(),
    AllowlistAppend: (a) => e.allowlistAppend(a.addresses),
    AllowlistAppend1: (a) => e.allowlistAppend(a.addresses),
    AllowlistClose: () => e.allowlistClose(),
    Create: (a) => e.create(create(a)),
    CreateMaxed: (a) => e.create(create(a)),
    Buy: (a) => e.buy(B(a.amountIn), B(a.minTokensOut), B(a.maxSolCost)),
    Sell: (a) => e.sell(B(a.amount), B(a.minSolOut)),
    ClaimFees: () => e.claimFees(),
    QuoteBuy: (a) => e.quoteBuy(B(a.amountIn), a.buyer),
    QuoteSell: (a) => e.quoteSell(B(a.amount)),
  };
  assert.equal(fx.instructions.length, Object.keys(cases).length);
  for (const f of fx.instructions) assert.equal(hex(cases[f.name](f.args)), f.hex, f.name);
  // Index bytes are the enum order of LaunchInstruction.
  assert.equal(ix("Buy").hex.slice(0, 2), "08");
  assert.equal(ix("QuoteSell").hex.slice(0, 2), "0c");
});

test("encoders refuse values the u64 fields cannot hold", () => {
  assert.throws(() => sol.encode.buy(-1n, 0n, 0n));
  assert.throws(() => sol.encode.buy(1n << 64n, 0n, 0n));
  assert.throws(() => sol.encode.sell(1, 0n)); // a number, not a bigint
});

// ── PDAs and ATAs: Pubkey::find_program_address for the devnet program id ─────────────────────

test("PDAs and Token-2022 ATAs match find_program_address", async () => {
  const cfg = fx.pdas.find((p) => p.kind === "config");
  assert.equal(await sol.configPda(PROGRAM), cfg.address);
  assert.equal(await sol.programDataPda(PROGRAM), fx.pdas.find((p) => p.kind === "programData").address);
  for (const p of fx.pdas.filter((x) => x.kind === "mint")) {
    const a = await sol.marketAddresses(PROGRAM, address(p.mint));
    assert.equal(a.market, p.market);
    assert.equal(a.vault, p.vault);
    assert.equal(a.allowlist, p.allowlist);
    assert.equal(await sol.ataFor(address(p.owner), address(p.mint)), p.ata);
  }
});

test("instruction account lists follow the program's order and roles", async () => {
  const { AccountRole } = await import("@solana/kit");
  const p = fx.pdas.find((x) => x.kind === "mint");
  const mint = address(p.mint);
  const buyer = address(p.owner);
  const b = await sol.buyIx(PROGRAM, buyer, mint, 1n, 1n, 1n);
  assert.deepEqual(b.accounts.map((a) => a.address), [buyer, p.market, mint, p.vault, p.ata, p.allowlist, sol.INSTRUCTIONS_SYSVAR, sol.TOKEN_2022_PROGRAM, sol.SYSTEM_PROGRAM]);
  assert.deepEqual(b.accounts.map((a) => a.role), [3, 1, 1, 1, 1, 0, 0, 0, 0]);
  const s = await sol.sellIx(PROGRAM, buyer, mint, 1n, 1n);
  assert.deepEqual(s.accounts.map((a) => a.role), [AccountRole.WRITABLE_SIGNER, 1, 0, 1, 1, 0]);
  const args = { name: "A", symbol: "A", uri: "https://a", virtualSol: 0n, maxCreateFee: 0n, antiSnipeBps: 0n, antiSnipeDurationS: 0n, allowlistDurationS: 0n, maxBuyBps: 0n, maxBuyDurationS: 0n };
  const treasury = address(fx.accounts.configFields.treasury);
  const c = await sol.createIx(PROGRAM, buyer, mint, args, treasury);
  assert.deepEqual(c.accounts.map((a) => a.role), [3, 3, 1, 1, 1, 0, 0, 1, 0, 0, 0]);
  // [creator, mint, config, market, vault, allowlist, treasury, treasury ATA, T22, ATA program, system]
  assert.deepEqual(c.accounts.slice(6).map((a) => a.address), [treasury, await sol.ataFor(treasury, mint), sol.TOKEN_2022_PROGRAM, sol.ATA_PROGRAM, sol.SYSTEM_PROGRAM]);
  const cAl = await sol.createIx(PROGRAM, buyer, mint, { ...args, allowlistDurationS: 60n }, treasury);
  assert.equal(cAl.accounts[5].role, 1, "the allowlist is writable when create seals it");
  const init = await sol.allowlistInitIx(PROGRAM, buyer, mint);
  assert.deepEqual(init.accounts.map((a) => a.role), [3, 2, 1, 0], "the mint keypair co-signs the allowlist init");
  const claim = sol.claimFeesIx(PROGRAM, address(p.market), buyer, mint);
  assert.deepEqual(claim.accounts.map((a) => a.role), [1, 1, 1]);
  const ata = await sol.createAtaIdempotentIx(buyer, buyer, mint);
  assert.deepEqual([...ata.data], [1]);
  assert.equal(ata.accounts[1].address, p.ata);
});

// ── Decoders ───────────────────────────────────────────────────────────────────────────────────

test("config, market and allowlist accounts decode from the program's own bytes", () => {
  const c = sol.decodeConfig(sol.fromHex(fx.accounts.config));
  assert.equal(c.bump, 254);
  assert.equal(c.paused, true);
  assert.equal(c.admin, fx.accounts.configFields.admin);
  assert.equal(c.pendingAdmin, fx.accounts.configFields.pendingAdmin);
  assert.equal(c.treasury, fx.accounts.configFields.treasury);
  assert.deepEqual([c.feeBps, c.creatorShareBps, c.createFee, c.graduationFee, c.launchCount, c.platformSupplyBps], [250n, 3333n, 10_000_000n, 1_500_000_000n, 77n, 60n]);
  assert.equal(sol.fromHex(fx.accounts.config).length, sol.CONFIG_LEN);

  const bytes = sol.fromHex(fx.accounts.market);
  assert.equal(bytes.length, sol.MARKET_LEN);
  const m = sol.decodeMarket(bytes);
  const f = fx.accounts.marketFields;
  assert.deepEqual([m.mint, m.creator, m.treasury, m.vault], [f.mint, f.creator, f.treasury, f.vault]);
  assert.equal(m.kLast, BigInt(f.kLast));
  assert.deepEqual([m.bump, m.vaultBump, m.graduated, m.index, m.feeBps, m.creatorShareBps], [253, 252, false, 5n, 100n, 2000n]);
  assert.deepEqual([m.vN, m.vT, m.realSol, m.realTokens, m.circulating], [10_000_000_000n, 965_700_000_000_000n, 1_000_000_000n, 685_800_000_000_000n, 107_300_000_000_000n]);
  assert.deepEqual([m.creatorFees, m.treasuryFees, m.creatorFeesUnclaimed, m.treasuryFeesUnclaimed], [1111n, 2222n, 333n, 444n]);
  assert.deepEqual([m.startTs, m.antiSnipeBps, m.antiSnipeDurationS, m.allowlistUntil, m.allowlistLen, m.maxBuyBps, m.maxBuyUntil], [1_800_000_000n, 3000n, 600n, 1_800_000_900n, 3n, 100n, -5n]);
  assert.deepEqual([m.platformSupply, m.curveSupply, m.poolSupply], [5_000_000_000_000n, 789_134_500_000_000n, 205_865_500_000_000n]);
  assert.throws(() => sol.decodeMarket(bytes.subarray(0, 395)));
  assert.throws(() => sol.decodeConfig(bytes), /not a UniPad config/);

  const al = sol.decodeAllowlist(sol.fromHex(fx.accounts.allowlist));
  assert.deepEqual([al.sealed, al.len, al.until, al.authority, al.mint], [true, 3, 1_800_000_900n, f.creator, f.mint]);
  assert.deepEqual(al.entries, fx.accounts.allowlistEntries);
});

test("BuyQuote / SellQuote return data decode", () => {
  const q = sol.decodeBuyQuote(sol.fromHex(fx.returnData.buy));
  assert.deepEqual(q, { tokensOut: 123n, solIn: 456n, fee: 7n, premium: 8n, refund: 9n, graduates: true, premiumBps: 2999n, allowed: false, maxTokens: sol.UNLIMITED });
  assert.deepEqual(sol.decodeSellQuote(sol.fromHex(fx.returnData.sell)), { solOut: 1_000_001n, fee: 10_101n });
  assert.throws(() => sol.decodeBuyQuote(new Uint8Array(57)));
});

test("events decode, and only inside the program's own invocation", () => {
  const t = sol.decodeEvent(sol.fromHex(fx.events.Trade));
  assert.equal(t.name, "Trade");
  assert.deepEqual([t.isBuy, t.solAmount, t.tokenAmount, t.fee, t.premium, t.vN, t.vT, t.realSol, t.realTokens, t.graduated, t.timestamp], [true, 11n, 22n, 33n, 44n, 55n, 66n, 77n, 88n, false, 1_800_000_123n]);
  const g = sol.decodeEvent(sol.fromHex(fx.events.Graduated));
  assert.deepEqual([g.poolSol, g.poolTokens, g.burned, g.graduationFee], [1n, 2n, 3n, 4n]);
  const l = sol.decodeEvent(sol.fromHex(fx.events.Launched));
  assert.deepEqual([l.name, l.tokenName, l.symbol, l.uri, l.index, l.virtualSol, l.timestamp, l.platformSupply], ["Launched", "Arc", "ARC", "https://x", 9n, 9_000_000_000n, 1_800_000_000n, 5_000_000_000_000n]);
  const r = sol.decodeEvent(sol.fromHex(fx.events.LaunchRulesSet));
  assert.deepEqual([r.startTs, r.antiSnipeBps, r.maxBuyUntil], [1n, 2n, 7n]);
  const c = sol.decodeEvent(sol.fromHex(fx.events.FeesClaimed));
  assert.deepEqual([c.creatorAmount, c.treasuryAmount], [5n, 6n]);
  const u = sol.decodeEvent(sol.fromHex(fx.events.ConfigUpdated));
  assert.deepEqual([u.name, u.feeBps, u.creatorShareBps, u.createFee, u.graduationFee, u.paused, u.platformSupplyBps], ["ConfigUpdated", 250n, 5000n, 7n, 8n, true, 50n]);

  const b64 = (h) => sol.toBase64(sol.fromHex(h));
  const other = "Other1111111111111111111111111111111111111";
  const logs = [
    `Program ${PROGRAM} invoke [1]`,
    `Program data: ${b64(fx.events.Trade)}`,
    `Program ${other} invoke [2]`,
    `Program data: ${b64(fx.events.Graduated)}`, // logged by another program: ignored
    `Program ${other} success`,
    `Program data: ${b64(fx.events.Graduated)}`,
    `Program ${PROGRAM} success`,
  ];
  assert.deepEqual(sol.eventsFromLogs(logs, PROGRAM).map((e) => e.name), ["Trade", "Graduated"]);
});

test("Token-2022 mint with on-mint metadata decodes", () => {
  // Built byte by byte from the Token-2022 layout: base mint, padding, account type, TLV.
  const mintKey = address(fx.pdas.find((p) => p.kind === "mint").mint);
  const buf = new Uint8Array(400);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0, true); // no mint authority
  dv.setBigUint64(36, sol.TOTAL_SUPPLY - 5n, true);
  buf[44] = 6;
  buf[45] = 1;
  buf[165] = 1; // AccountType::Mint
  let o = 166;
  dv.setUint16(o, 18, true); dv.setUint16(o + 2, 64, true); o += 4 + 64; // MetadataPointer
  const enc = new TextEncoder();
  const parts = [new Uint8Array(32), sol.addressBytes(mintKey)];
  for (const s of ["Arc Pad", "ARCP", "https://x/y.json"]) { const b = enc.encode(s); const l = new Uint8Array(4); new DataView(l.buffer).setUint32(0, b.length, true); parts.push(l, b); }
  parts.push(new Uint8Array(4));
  const md = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let k = 0; for (const p of parts) { md.set(p, k); k += p.length; }
  dv.setUint16(o, 19, true); dv.setUint16(o + 2, md.length, true); buf.set(md, o + 4);
  const m = sol.decodeMint(buf.subarray(0, o + 4 + md.length));
  assert.deepEqual([m.supply, m.decimals, m.mintAuthority, m.freezeAuthority], [sol.TOTAL_SUPPLY - 5n, 6, null, null]);
  assert.deepEqual(m.metadata, { updateAuthority: null, mint: mintKey, name: "Arc Pad", symbol: "ARCP", uri: "https://x/y.json" });
});

// ── Math: pad_launch::math and the tests' independent model ────────────────────────────────

test("math functions equal src/math.rs", () => {
  for (const r of fx.math) {
    const a = BigInt(r.a), b = BigInt(r.b), c = r.c === undefined ? undefined : BigInt(r.c);
    const got = r.fn === "feeOn" ? sol.feeOn(a, b)
      : r.fn === "grossForNet" ? sol.grossForNet(a, b)
        : r.fn === "linearDecay" ? sol.linearDecay(a, b, c)
          : r.fn === "swapOut" ? sol.swapOut(a, b, c)
            : sol.inputForOutput(a, b, c);
    assert.deepEqual(Array.isArray(got) ? got.map(String) : String(got), r.out, `${r.fn}(${r.a}, ${r.b}${r.c ? `, ${r.c}` : ""})`);
  }
  assert.throws(() => sol.feeOn(1n, 10_000n), (e) => e.code === 102);
  assert.throws(() => sol.inputForOutput(1n, 5n, 5n), (e) => e.code === 104);
  assert.throws(() => sol.swapOut(0n, 1n, 1n), (e) => e.code === 103);
});

function state(m) {
  return { v_n: String(m.vN), v_t: String(m.vT), real_sol: String(m.realSol), real_tokens: String(m.realTokens), pool_reserve: String(m.poolReserve), circulating: String(m.circulating), burned: String(m.burned), graduated: m.graduated, creator_fees: String(m.creatorFees), treasury_fees: String(m.treasuryFees) };
}

for (const seq of fx.sequences) {
  test(`replay equals the program tests' model: ${seq.name} (${seq.steps.length} steps)`, () => {
    let m = sol.freshMarket({ virtualSol: BigInt(seq.virtualSol), feeBps: BigInt(seq.feeBps), creatorShareBps: BigInt(seq.shareBps), graduationFee: BigInt(seq.gradFee), platformSupplyBps: BigInt(seq.platformBps) });
    assert.equal(m.circulating, sol.supplySplit(BigInt(seq.platformBps)).platform, "the platform supply starts circulating");
    let lastGrad = null;
    for (const [i, s] of seq.steps.entries()) {
      const at = `${seq.name} step ${i} (${s.op})`;
      if (s.op === "buy") {
        const q = sol.computeBuy(m, BigInt(s.payment), BigInt(s.premiumBps));
        assert.deepEqual([q.tokensOut, q.solIn, q.fee, q.premium, q.refund, q.graduates].map(String), [s.tokens, s.solIn, s.fee, s.premium, s.refund, String(s.graduates)], at);
        assert.equal(q.solIn + q.fee + q.premium + q.refund, BigInt(s.payment), `${at}: payment splits exactly`);
        const r = sol.applyBuy(m, q);
        m = r.market;
        lastGrad = r.graduation;
        assert.deepEqual(state(m), s.state, at);
        assert.equal(m.kLast, m.vN * m.vT, `${at}: k_last`);
      } else if (s.op === "sell") {
        const q = sol.computeSell(m, BigInt(s.amount));
        assert.deepEqual([q.solOut, q.fee, q.gross].map(String), [s.solOut, s.fee, s.gross], at);
        assert.ok(q.gross <= m.realSol, `${at}: a sell is never paid more than the real reserve`);
        m = sol.applySell(m, BigInt(s.amount), q);
        assert.deepEqual(state(m), s.state, at);
      } else {
        assert.ok(lastGrad, `${at}: the previous buy graduated`);
        assert.deepEqual([lastGrad.poolSol, lastGrad.poolTokens, lastGrad.burned].map(String), [s.poolSol, s.poolTokens, s.burned], at);
      }
      assert.equal(m.realTokens + m.poolReserve + m.circulating + m.burned, sol.TOTAL_SUPPLY, `${at}: fixed supply`);
    }
  });
}

test("rule terms: premium decay, creator exemption, allowlist and max-buy windows", () => {
  const creator = address(fx.accounts.marketFields.creator);
  const other = address(fx.accounts.marketFields.mint);
  const m = { ...sol.freshMarket({ virtualSol: sol.MIN_VIRTUAL_SOL, feeBps: 100n, creator }), startTs: 1000n, antiSnipeBps: 3000n, antiSnipeDurationS: 600n, allowlistUntil: 1300n, allowlistMode: sol.ALLOWLIST_GATE, maxBuyBps: 100n, maxBuyUntil: 1600n };
  assert.deepEqual(sol.termsFor(m, creator, 1000n), { premiumBps: 0n, allowed: true, maxTokens: sol.UNLIMITED });
  assert.deepEqual(sol.termsFor(m, other, 1000n, true), { premiumBps: 3000n, allowed: true, maxTokens: 10_000_000_000_000n });
  assert.equal(sol.termsFor(m, other, 1300n, null).premiumBps, 1500n);
  assert.equal(sol.termsFor(m, other, 1299n, null).allowed, null, "GATE: unknown while the window is open");
  assert.equal(sol.termsFor(m, other, 1300n, false).allowed, true, "the window ends at allowlist_until");
  // EXEMPT: no gate (anyone may buy), but a listed wallet pays no premium while a stranger does.
  const ex = { ...m, allowlistMode: sol.ALLOWLIST_EXEMPT };
  assert.deepEqual(sol.termsFor(ex, other, 1000n, true), { premiumBps: 0n, allowed: true, maxTokens: 10_000_000_000_000n }, "whitelisted: no premium");
  assert.equal(sol.termsFor(ex, other, 1000n, false).premiumBps, 3000n, "stranger pays the premium");
  assert.equal(sol.termsFor(ex, other, 1299n, null).allowed, true, "EXEMPT never gates buying");
  assert.equal(sol.termsFor(m, other, 1599n, true).premiumBps, 5n, "1 bps-ish in the last second: ceil(3000/600)");
  assert.equal(sol.termsFor(m, other, 1600n, true).premiumBps, 0n);
  assert.equal(sol.termsFor(m, other, 1600n, true).maxTokens, sol.UNLIMITED);
  assert.equal(sol.termsFor(m, other, 900n, true).premiumBps, 3000n, "a clock before start counts as elapsed 0");
  const q = sol.computeBuy(m, sol.LAMPORTS_PER_SOL, 3000n);
  assert.equal(sol.buyRefusal(q, { premiumBps: 3000n, allowed: false, maxTokens: sol.UNLIMITED }, 0n, sol.U64_MAX), 20);
  assert.equal(sol.buyRefusal(q, { premiumBps: 3000n, allowed: true, maxTokens: q.tokensOut - 1n }, 0n, sol.U64_MAX), 21);
  assert.equal(sol.buyRefusal(q, { premiumBps: 3000n, allowed: true, maxTokens: q.tokensOut }, q.tokensOut, sol.LAMPORTS_PER_SOL), null, "exactly the cap is allowed");
  assert.equal(sol.buyRefusal(q, { premiumBps: 0n, allowed: true, maxTokens: sol.UNLIMITED }, q.tokensOut + 1n, sol.U64_MAX), 9);
});

test("supply split equals src/constants.rs supply_split; the disclosure line", () => {
  for (const r of fx.splits) {
    const s = sol.supplySplit(BigInt(r.bps));
    assert.deepEqual([s.platform, s.curve, s.pool, s.virtualToken].map(String), [r.platform, r.curve, r.pool, r.virtualToken], `bps ${r.bps}`);
    assert.equal(s.platform + s.curve + s.pool, sol.TOTAL_SUPPLY);
  }
  assert.equal(sol.DEFAULT_CURVE_SUPPLY, 789_134_500_000_000n);
  assert.equal(sol.platformSupplyDisclosure(50n), "0.5% of supply (5,000,000 tokens) goes to UniPad at launch.");
  assert.equal(sol.platformSupplyDisclosure(100n), "1% of supply (10,000,000 tokens) goes to UniPad at launch.");
  assert.equal(sol.platformSupplyDisclosure(0n), "");
  assert.doesNotMatch(sol.platformSupplyDisclosure(50n), /Pad/i);
  // The curve is today's scaled by (1 − bps): virtual tokens too, so the raise is unchanged and the
  // opening market cap of the buyable supply equals the no-platform one.
  assert.equal(sol.DEFAULT_VIRTUAL_TOKEN, 1_067_635_000_000_000n);
  for (const bps of [0n, 50n, 100n]) {
    const s = sol.supplySplit(bps);
    const m = sol.freshMarket({ virtualSol: 0n, feeBps: 100n, platformSupplyBps: bps });
    assert.deepEqual([m.vN, m.vT, m.virtualToken], [sol.DEFAULT_VIRTUAL_SOL, s.virtualToken, s.virtualToken]);
    assert.equal(m.vN * (sol.TOTAL_SUPPLY - s.platform) * sol.VIRTUAL_TOKEN, sol.DEFAULT_VIRTUAL_SOL * sol.TOTAL_SUPPLY * m.vT);
    const r = sol.graduationRaise(0n, s.curve, s.virtualToken), r0 = sol.graduationRaise(0n, sol.CURVE_SUPPLY, sol.VIRTUAL_TOKEN);
    assert.ok(r - r0 <= 2n && r0 - r <= 2n, `${r} vs ${r0}`);
  }
  // A sell of more than the reserve can pay is paid the reserve (the platform supply's sell-back).
  const m = sol.freshMarket({ virtualSol: 0n, feeBps: 100n });
  const q = sol.computeBuy(m, sol.LAMPORTS_PER_SOL, 0n);
  const after = sol.applyBuy(m, q).market;
  const big = sol.computeSell(after, q.tokensOut + after.platformSupply);
  assert.equal(big.gross, after.realSol);
  assert.equal(big.newVN, after.virtualSol);
  assert.throws(() => sol.supplySplit(10_001n));
});

test("graduation target, progress and virtual-SOL bounds", () => {
  // At the 9 SOL floor the curve raises ~25.5 SOL (README) with or without the platform supply,
  // more than 2x the 2 SOL fee ceiling.
  const raise = sol.graduationRaise(sol.MIN_VIRTUAL_SOL);
  assert.ok(raise > 25_500_000_000n && raise < 25_510_000_000n, String(raise));
  const raise0 = sol.graduationRaise(sol.MIN_VIRTUAL_SOL, sol.CURVE_SUPPLY, sol.VIRTUAL_TOKEN);
  assert.ok(raise0 > 25_500_000_000n && raise0 < 25_510_000_000n, String(raise0));
  const max = sol.supplySplit(sol.MAX_PLATFORM_SUPPLY_BPS);
  assert.equal(sol.validVirtualSol(sol.MIN_VIRTUAL_SOL, sol.MAX_GRADUATION_FEE, max.curve, max.virtualToken), true);
  assert.equal(sol.validVirtualSol(sol.MIN_VIRTUAL_SOL, sol.MAX_GRADUATION_FEE), true);
  assert.equal(sol.validVirtualSol(sol.MIN_VIRTUAL_SOL - 1n, 0n), false);
  assert.equal(sol.validVirtualSol(sol.MAX_VIRTUAL_SOL + 1n, 0n), false);
  const m = sol.freshMarket({ virtualSol: sol.MIN_VIRTUAL_SOL, feeBps: 100n });
  assert.equal(sol.curveProgressBps(m), 0);
  assert.equal(sol.curveProgressBps({ ...m, realSol: raise / 2n }), 5000);
  assert.equal(sol.curveProgressBps({ ...m, realSol: raise - 1n }), 9999);
  assert.equal(sol.curveProgressBps({ ...m, graduated: true }), 10_000);
  // The float preview shape agrees with the exact raise (with and without a platform supply).
  const s = summary(sol.curveShape(sol.MIN_VIRTUAL_SOL), 1);
  assert.ok(Math.abs(s.graduationRaiseNative - Number(raise) / 1e9) < 1e-6, String(s.graduationRaiseNative));
  const s0 = summary(solCurve(9, 100, 0), 1);
  assert.ok(Math.abs(s0.graduationRaiseNative - Number(raise0) / 1e9) < 1e-6);
  assert.deepEqual(sol.curveShape(0n, 100n, 0n), solCurve(30, 100, 0));
  assert.deepEqual(sol.curveShape(0n), solCurve(30)); // default 0.5% cut: 789,134,500 on the curve, 1,067,635,000 virtual
});

// ── Client-side mirrors of the on-chain checks (src/validate.rs unit tests) ──────────────────

test("metadata rules mirror src/validate.rs", () => {
  for (const s of ["A", "ABCDEFGHI0"]) assert.equal(sol.validSymbol(s), true, s);
  for (const s of ["", "ABCDEFGHI01", "AB-C", "AB C"]) assert.equal(sol.validSymbol(s), false, s);
  for (const s of ["Arc Pad Token", "x".repeat(32)]) assert.equal(sol.validName(s), true, s);
  for (const s of ["x".repeat(33), " lead", "trail ", "double  space", "tab\tname", "café"]) assert.equal(sol.validName(s), false, s);
  for (const s of ["https://x", "ipfs://bafy", "ar://abc", `https://${"a".repeat(192)}`]) assert.equal(sol.validUri(s), true, s);
  for (const s of [`https://${"a".repeat(193)}`, "https://", "http://x", "javascript:alert(1)", "data:image/png", "https://user@evil", "https://a b"]) assert.equal(sol.validUri(s), false, s);
  // The site's own image URL fits the 200-byte limit.
  assert.equal(sol.validUri(`https://0xvault.dev/launchpad/api/token-image/${"a".repeat(64)}`), true);
});

test("rule bounds mirror create's validate_rules", () => {
  const z = { antiSnipeBps: 0n, antiSnipeDurationS: 0n, allowlistDurationS: 0n, maxBuyBps: 0n, maxBuyDurationS: 0n };
  assert.equal(sol.rulesProblem(z), null);
  assert.equal(sol.rulesProblem({ ...z, antiSnipeBps: 9990n, antiSnipeDurationS: 600n }), null);
  assert.match(sol.rulesProblem({ ...z, antiSnipeBps: 9991n, antiSnipeDurationS: 60n }), /Anti-snipe/);
  assert.match(sol.rulesProblem({ ...z, antiSnipeBps: 3000n, antiSnipeDurationS: 601n }), /Anti-snipe/);
  assert.match(sol.rulesProblem({ ...z, antiSnipeBps: 100n }), /Anti-snipe/);
  // A tax-exempt allowlist must cover the anti-snipe window.
  assert.match(sol.rulesProblem({ ...z, antiSnipeBps: 5000n, antiSnipeDurationS: 600n, allowlistDurationS: 60n, allowlistMode: sol.ALLOWLIST_EXEMPT }, 1), /tax-exempt allowlist/);
  assert.equal(sol.rulesProblem({ ...z, antiSnipeBps: 5000n, antiSnipeDurationS: 600n, allowlistDurationS: 600n, allowlistMode: sol.ALLOWLIST_EXEMPT }, 1), null);
  assert.match(sol.rulesProblem({ ...z, maxBuyBps: 9n, maxBuyDurationS: 60n }), /Max buy/);
  assert.equal(sol.rulesProblem({ ...z, maxBuyBps: 10_000n, maxBuyDurationS: 86_400n }), null);
  assert.match(sol.rulesProblem({ ...z, allowlistDurationS: 60n }, 0), /at least one address/);
  assert.match(sol.rulesProblem({ ...z, allowlistDurationS: 86_401n }, 1), /one day/);
});

test("allowlists sort by raw bytes, de-duplicate, and resume from what is staged", () => {
  const list = fx.accounts.allowlistEntries;
  const { sorted, invalid } = sol.sortAllowlist([list[2], list[0], " ", list[1], list[0], "not-an-address"]);
  assert.deepEqual(sorted, list);
  assert.deepEqual(invalid, ["not-an-address"]);
  const sortedBuf = [...list].map((a) => Buffer.from(sol.addressBytes(a))).sort(Buffer.compare).map((b) => sol.addressFromBytes(new Uint8Array(b)));
  assert.deepEqual(sorted, sortedBuf, "the README's Buffer.compare order");
  const many = ix("AllowlistAppend").args.addresses;
  const extra = fx.pdas.filter((x) => x.kind === "mint").map((x) => x.market); // 3 more distinct keys
  const all = sol.sortAllowlist([...many, ...list, ...extra]).sorted;
  assert.equal(all.length, 30, "27 + 3 new (the fixture list overlaps the append list)");
  const plan = sol.allowlistPlan(all, []);
  assert.deepEqual(plan.map((c) => c.length), [27, 3]);
  assert.deepEqual(sol.allowlistPlan(all, all.slice(0, 27)).map((c) => c.length), [3]);
  assert.deepEqual(sol.allowlistPlan(all, all), []);
  assert.equal(sol.allowlistPlan(all, [all[1]]), null, "a staged list that is not our prefix is refused");
});

test("transactions fit the 1,232-byte limit: create + ATA + opening buy, and a 27-address append", async () => {
  const p = fx.pdas.find((x) => x.kind === "mint");
  const creator = address(p.owner);
  const mint = address(p.mint);
  const maxed = ix("CreateMaxed").args;
  const args = { name: maxed.name, symbol: maxed.symbol, uri: maxed.uri, virtualSol: sol.MIN_VIRTUAL_SOL, maxCreateFee: sol.MAX_CREATE_FEE, antiSnipeBps: 3000n, antiSnipeDurationS: 3600n, allowlistDurationS: 86_400n, maxBuyBps: 10n, maxBuyDurationS: 86_400n };
  const treasury = address(fx.accounts.configFields.treasury);
  const plan = await sol.buildLaunch({ programId: PROGRAM, creator, mint, args, config: { feeBps: 100n, creatorShareBps: 0n, graduationFee: 0n, treasury, platformSupplyBps: 50n }, openingBuyLamports: sol.LAMPORTS_PER_SOL });
  assert.equal(plan.instructions.length, 3);
  const tx = sol.compileTx(creator, plan.instructions, sol.SIMULATION_LIFETIME);
  const bytes = sol.txWireBytes(tx);
  assert.ok(bytes.length <= sol.MAX_TX_BYTES, `create tx is ${bytes.length} bytes`);
  assert.deepEqual(Object.keys(tx.signatures).sort(), [creator, mint].sort(), "signers: creator (payer) and the mint keypair");
  // Opening buy: exact fresh-market quote, min out = quote less 1%, cost bounded by the payment.
  const q = sol.computeBuy(sol.freshMarket({ virtualSol: sol.MIN_VIRTUAL_SOL, feeBps: 100n }), sol.LAMPORTS_PER_SOL, 0n);
  assert.deepEqual(plan.opening, q);
  assert.equal(plan.instructions[0].accounts[6].address, treasury, "create names the config treasury");
  assert.deepEqual(plan.openingBounds, { amountIn: sol.LAMPORTS_PER_SOL, minTokensOut: sol.withSlippage(q.tokensOut, 100), maxSolCost: sol.LAMPORTS_PER_SOL });
  const [append] = await sol.buildAllowlistStaging(PROGRAM, creator, mint, [ix("AllowlistAppend").args.addresses], false);
  assert.ok(sol.txWireBytes(sol.compileTx(creator, append, sol.SIMULATION_LIFETIME)).length <= sol.MAX_TX_BYTES);
  // Round trip through the wire format, and the wallet-signature check.
  const back = sol.txFromWire(bytes);
  assert.deepEqual(new Uint8Array(back.messageBytes), new Uint8Array(tx.messageBytes));
  assert.throws(() => sol.assertWalletSigned(tx, bytes, creator), /did not sign/);
  const tampered = bytes.slice();
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => sol.assertWalletSigned(tx, tampered, creator), /changed the transaction/);
});

test("buy bounds: slippage floor, graduating buys bounded at the quoted cost", () => {
  assert.equal(sol.withSlippage(1000n, 100), 990n);
  assert.equal(sol.withSlippage(1n, 100), 1n, "never 0 for a positive quote");
  assert.equal(sol.withSlippage(0n, 100), 0n);
  const q = { tokensOut: 5n, solIn: 900n, fee: 9n, premium: 0n, refund: 91n, graduates: true };
  assert.deepEqual(sol.buyBounds(q, 1000n, 100), { amountIn: 1000n, minTokensOut: 4n, maxSolCost: 918n });
  assert.deepEqual(sol.buyBounds({ ...q, graduates: false }, 1000n, 100).maxSolCost, 1000n);
});

test("amounts parse and format exactly", () => {
  assert.equal(sol.parseUnits("1.5", 9), 1_500_000_000n);
  assert.equal(sol.parseUnits(".000001", 6), 1n);
  assert.equal(sol.parseUnits("1.0000001", 6), null);
  assert.equal(sol.parseUnits("abc", 6), null);
  assert.equal(sol.parseUnits("", 6), null);
  assert.equal(sol.formatUnits(1_234_567_890n, 9), "1.23456789");
  assert.equal(sol.formatUnits(1_000_000_000_000_000n, 6, 2), "1,000,000,000");
  assert.equal(sol.base58(new Uint8Array([0, 0, 1])), "112");
});

test("failures read as plain sentences, attributed to the failing program", () => {
  const custom = (n) => ({ InstructionError: [1, { Custom: n }] });
  const ours = (n) => [`Program ${PROGRAM} invoke [1]`, `Program ${PROGRAM} failed: custom program error: 0x${n.toString(16)}`];
  assert.match(new sol.SolTxError(custom(9), ours(9), PROGRAM).message, /slippage/);
  assert.match(new sol.SolTxError(custom(20), ours(20), PROGRAM).message, /allowlist-only/);
  assert.match(new sol.SolTxError(custom(22), ours(22), PROGRAM).message, /9 and 5,000 SOL/);
  // A Token-2022 CPI failure bubbles up as our instruction's Custom(1): not "not authorized".
  const tokenLogs = [`Program ${PROGRAM} invoke [1]`, `Program ${sol.TOKEN_2022_PROGRAM} invoke [2]`, "Program log: Error: insufficient funds", `Program ${sol.TOKEN_2022_PROGRAM} failed: custom program error: 0x1`, `Program ${PROGRAM} failed: custom program error: 0x1`];
  assert.match(new sol.SolTxError(custom(1), tokenLogs, PROGRAM).message, /fewer tokens/);
  const sysLogs = [`Program ${PROGRAM} invoke [1]`, "Program 11111111111111111111111111111111 invoke [2]", "Transfer: insufficient lamports 5, need 10", "Program 11111111111111111111111111111111 failed: custom program error: 0x1"];
  assert.match(new sol.SolTxError(custom(1), sysLogs, PROGRAM).message, /Not enough SOL/);
  assert.match(new sol.SolTxError("AccountNotFound", [], PROGRAM).message, /no SOL/);
  for (const code of [1, 2, 3, 5, 6, 7, 8, 9, 10, 13, 14, 15, 17, 19, 20, 21, 22, 30, 31, 32, 33, 34, 35, 36, 100, 101, 102, 103, 104]) {
    assert.ok(sol.ERROR_TEXT[code], `error ${code} has a sentence`);
  }
  assert.match(sol.explainSolError(new Error("User rejected the request.")), /declined/);
});
