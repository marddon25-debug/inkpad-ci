#!/usr/bin/env node
// End-to-end proof of lib/sol/padSol.ts against the REAL UniPad Solana program on a LOCAL
// validator. Nothing touches devnet or mainnet, and no key file is read or written: every key is
// a throwaway generated in memory here, including the program's upgrade authority (passed to
// the validator as a pubkey with --upgradeable-program, so InitializeConfig can run).
//
//   node --experimental-strip-types scripts/sol-local-e2e.mjs [--ledger DIR] [--rpc-port 18899] [--keep]
//
// Steps (each checked against the exact BigInt replay in padSol.ts):
//   config init + update -> allowlist staging (init + 2 append txs) -> create with rules + ATA +
//   opening buy in one tx (the 0.5% platform supply minted to the treasury's ATA in the same tx)
//   -> quotes/buys/sells from other wallets (anti-snipe premium, allowlist refusal, max-buy
//   refusal) -> the treasury sells its platform supply -> claim fees -> second market bought to
//   graduation (refund, burn, pool) -> pool buy/sell -> claim fees.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, openSync, readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const sol = await import("../lib/sol/padSol.ts");
const { address, generateKeyPairSigner } = await import("@solana/kit");

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const PROGRAM = address("ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx");
const SO = path.resolve(here, "../../contracts/solana/pad_launch/target/deploy/pad_launch.so");
const LEDGER = path.resolve(arg("--ledger", path.join(process.env.TMPDIR ?? "/tmp", "pad-sol-e2e-ledger")));
const RPC_PORT = Number(arg("--rpc-port", "18899"));
const RPC_URL = `http://127.0.0.1:${RPC_PORT}`;
const KEEP = process.argv.includes("--keep");
const SOL = sol.LAMPORTS_PER_SOL;

const transcript = [];
const log = (step, data) => {
  const row = { step, ...data };
  transcript.push(row);
  console.log(`\n== ${step}`);
  for (const [k, v] of Object.entries(data)) console.log(`   ${k}: ${typeof v === "bigint" ? v.toString() : typeof v === "object" ? JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)) : v}`);
};

// ── validator ──────────────────────────────────────────────────────────────────────────────────

const authority = await generateKeyPairSigner(); // throwaway upgrade authority, in memory only
const genesisMint = await generateKeyPairSigner(); // so the validator never reads ~/.config/solana/id.json
if (!existsSync(SO)) throw new Error(`missing ${SO}: run cargo build-sbf in contracts/solana/pad_launch`);
mkdirSync(LEDGER, { recursive: true });
const validatorArgs = [
  "--ledger", LEDGER, "--reset", "--quiet",
  "--bind-address", "127.0.0.1",
  "--rpc-port", String(RPC_PORT), "--faucet-port", String(RPC_PORT + 1001), "--gossip-port", String(RPC_PORT + 1101),
  "--dynamic-port-range", `${RPC_PORT + 1200}-${RPC_PORT + 1300}`,
  "--mint", genesisMint.address,
  "--upgradeable-program", PROGRAM, SO, authority.address,
];
// stderr goes to a file (not a pipe), so a validator left running with --keep never dies of SIGPIPE.
const errLog = path.join(path.dirname(LEDGER), "validator-stderr.log");
const validator = spawn("solana-test-validator", validatorArgs, { stdio: ["ignore", "ignore", openSync(errLog, "w")], detached: KEEP });
const validatorErr = () => { try { return readFileSync(errLog, "utf8").slice(-2000); } catch { return ""; } };
const stop = () => { if (!KEEP && validator.exitCode === null) validator.kill("SIGTERM"); };
process.on("exit", stop);
process.on("SIGINT", () => { stop(); process.exit(130); });

const rpc = sol.solRpc(RPC_URL);
for (let i = 0; ; i++) {
  try { if ((await rpc.call("getHealth", [])) === "ok") break; } catch { /* starting */ }
  if (validator.exitCode !== null) throw new Error(`validator exited: ${validatorErr()}`);
  if (i > 120) throw new Error("validator did not become healthy in 60 s");
  await new Promise((r) => setTimeout(r, 500));
}
const [progAcct, t22, ata] = await rpc.getAccounts([PROGRAM, sol.TOKEN_2022_PROGRAM, sol.ATA_PROGRAM]);
assert.ok(progAcct?.executable && t22?.executable && ata?.executable, "program, Token-2022 and ATA are loaded");
log("validator", { rpc: RPC_URL, ledger: LEDGER, program: PROGRAM, upgradeAuthority: authority.address, token2022: "loaded", ata: "loaded", version: (await rpc.call("getVersion", []))["solana-core"] });

async function airdrop(to, lamports) {
  const sig = await rpc.call("requestAirdrop", [to, Number(lamports), { commitment: "confirmed" }]);
  for (let i = 0; i < 60; i++) {
    const st = await rpc.getStatus(sig);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("airdrop did not confirm");
}

/** Compile with a fresh blockhash, simulate, sign with the given kit signers, send, confirm. */
async function run(label, feePayer, ixs, signers) {
  const lifetime = await rpc.getLatestBlockhash();
  const tx = sol.compileTx(feePayer.address, ixs, lifetime);
  const sim = await rpc.simulate(tx);
  if (sim.err) throw new sol.SolTxError(sim.err, sim.logs, PROGRAM);
  const signed = await sol.addKeyPairSignatures(tx, signers.map((s) => s.keyPair));
  const bytes = sol.txWireBytes(signed).length;
  const ex = await sol.sendAndConfirm(rpc, signed, lifetime, PROGRAM);
  return { ...ex, bytes, simulatedUnits: sim.unitsConsumed };
}

/** Expect a transaction to be refused in simulation with `code`; returns the plain sentence. */
async function refused(feePayer, ixs, code) {
  const tx = sol.compileTx(feePayer.address, ixs, sol.SIMULATION_LIFETIME);
  const sim = await rpc.simulate(tx);
  assert.ok(sim.err, "expected a refusal");
  const e = new sol.SolTxError(sim.err, sim.logs, PROGRAM);
  assert.equal(e.code, code, `expected error ${code}, got ${e.code}: ${e.message}`);
  return e.message;
}

const market = async (mint) => sol.readMarket(rpc, PROGRAM, mint);
const tokens = (owner, mint) => sol.readTokenBalance(rpc, owner, mint);
const balanceOf = (a) => rpc.getBalance(a);
/** The fields the replay tracks, for exact comparison. */
const fields = (m) => {
  const { bump, vaultBump, vault, mint, creator, treasury, index, ...rest } = m;
  return rest;
};

// ── 1. config ──────────────────────────────────────────────────────────────────────────────────

const treasury = await generateKeyPairSigner();
const creator = await generateKeyPairSigner();
const buyerB = await generateKeyPairSigner(); // allowlisted
const buyerD = await generateKeyPairSigner(); // not allowlisted
for (const [who, amt] of [[authority, 10n], [treasury, 1n], [creator, 50n], [buyerB, 200n], [buyerD, 50n]]) await airdrop(who.address, amt * SOL);

let r = await run("init", authority, [await sol.initializeConfigIx(PROGRAM, authority.address, treasury.address)], [authority]);
let cfg = await sol.readConfig(rpc, PROGRAM);
assert.equal(cfg.admin, authority.address);
assert.equal(cfg.treasury, treasury.address);
assert.equal(cfg.feeBps, 100n);
assert.equal(cfg.platformSupplyBps, sol.DEFAULT_PLATFORM_SUPPLY_BPS, "0.5% platform supply by default");
assert.deepEqual(r.events.map((e) => e.name), ["ConfigUpdated"]);
log("InitializeConfig (upgrade authority only)", { signature: r.signature, admin: cfg.admin, treasury: cfg.treasury, feeBps: cfg.feeBps, platformSupplyBps: cfg.platformSupplyBps, events: r.events.map((e) => e.name) });

r = await run("update", authority, [await sol.updateConfigIx(PROGRAM, authority.address, { creatorShareBps: 5_000n, createFee: SOL / 100n })], [authority]);
cfg = await sol.readConfig(rpc, PROGRAM);
assert.deepEqual([cfg.creatorShareBps, cfg.createFee, cfg.feeBps, cfg.graduationFee], [5_000n, SOL / 100n, 100n, 0n]);
log("UpdateConfig (creator share 50%, create fee 0.01 SOL)", { signature: r.signature, creatorShareBps: cfg.creatorShareBps, createFee: cfg.createFee });

// The chain enforces the 9 SOL floor (error 22) and that only the upgrade authority initializes.
const lowArgs = { name: "Low", symbol: "LOW", uri: "https://x", virtualSol: 8n * SOL, maxCreateFee: SOL, antiSnipeBps: 0n, antiSnipeDurationS: 0n, allowlistDurationS: 0n, maxBuyBps: 0n, maxBuyDurationS: 0n };
const okArgs = { ...lowArgs, virtualSol: 9n * SOL };
log("refusals (simulated, nothing sent)", {
  belowFloor: await refused(creator, [await sol.createIx(PROGRAM, creator.address, (await generateKeyPairSigner()).address, lowArgs, cfg.treasury)], 22),
  reinitByOther: await refused(creator, [await sol.initializeConfigIx(PROGRAM, creator.address, creator.address)], 1),
  platformSupplyOverMax: await refused(authority, [await sol.updateConfigIx(PROGRAM, authority.address, { platformSupplyBps: sol.MAX_PLATFORM_SUPPLY_BPS + 1n })], 5),
  wrongTreasury: await refused(creator, [await sol.createIx(PROGRAM, creator.address, (await generateKeyPairSigner()).address, okArgs, creator.address)], 30),
});

// ── 2. market A: allowlist staging + create with rules + opening buy ─────────────────────────

const mintA = await generateKeyPairSigner();
const randoms = await Promise.all(Array.from({ length: 40 }, () => generateKeyPairSigner()));
const { sorted: allowlist, invalid } = sol.sortAllowlist([buyerB.address, ...randoms.map((k) => k.address)]);
assert.equal(invalid.length, 0);
const plan = sol.allowlistPlan(allowlist, []);
const stagingTxs = await sol.buildAllowlistStaging(PROGRAM, creator.address, mintA.address, plan, true);
const staged = [];
for (const [i, ixs] of stagingTxs.entries()) {
  const ex = await run(`stage ${i}`, creator, ixs, i === 0 ? [creator, mintA] : [creator]);
  staged.push({ signature: ex.signature, bytes: ex.bytes, addresses: i === 0 ? 0 : plan[i - 1].length });
}
const alAcct = await rpc.getAccount(await sol.allowlistPda(PROGRAM, mintA.address));
const al = sol.decodeAllowlist(alAcct.data);
assert.deepEqual(al.entries, allowlist);
assert.equal(al.sealed, false);
assert.equal(al.authority, creator.address);
log("allowlist staged (init co-signed by the mint keypair, then 27 + 14 addresses)", { txs: staged, stored: al.len, sortedMatches: true, rentLamports: alAcct.lamports });

const argsA = {
  name: "Arc Local Rules", symbol: "ALR", uri: "https://0xvault.dev/launchpad/api/token-meta/" + "a".repeat(64),
  virtualSol: 9n * SOL, maxCreateFee: cfg.createFee, antiSnipeBps: 3_000n, antiSnipeDurationS: 600n,
  allowlistDurationS: 900n, maxBuyBps: 500n, maxBuyDurationS: 900n,
};
assert.equal(sol.rulesProblem(argsA, allowlist.length), null);
const OPEN = SOL;
const launchPlan = await sol.buildLaunch({ programId: PROGRAM, creator: creator.address, mint: mintA.address, args: argsA, config: cfg, openingBuyLamports: OPEN });
const creatorBefore = await balanceOf(creator.address);
r = await run("create A", creator, launchPlan.instructions, [creator, mintA]);
const mA0 = await market(mintA.address);
// Replay: fresh market (create fee credited to the treasury), then the creator's exempt buy.
const freshA = { ...sol.freshMarket({ virtualSol: argsA.virtualSol, feeBps: cfg.feeBps, creatorShareBps: cfg.creatorShareBps, graduationFee: cfg.graduationFee, platformSupplyBps: cfg.platformSupplyBps }), treasuryFees: cfg.createFee, treasuryFeesUnclaimed: cfg.createFee, startTs: mA0.startTs, antiSnipeBps: 3_000n, antiSnipeDurationS: 600n, allowlistUntil: mA0.startTs + 900n, allowlistLen: BigInt(allowlist.length), maxBuyBps: 500n, maxBuyUntil: mA0.startTs + 900n };
const openQ = sol.computeBuy(freshA, OPEN, 0n);
const expectA0 = sol.applyBuy(freshA, openQ).market;
assert.deepEqual(fields(mA0), fields(expectA0));
const rdOpen = sol.decodeBuyQuote(r.returnData);
assert.deepEqual([rdOpen.tokensOut, rdOpen.solIn, rdOpen.fee, rdOpen.premium, rdOpen.refund, rdOpen.premiumBps, rdOpen.allowed], [openQ.tokensOut, openQ.solIn, openQ.fee, openQ.premium, 0n, 0n, true]);
assert.deepEqual(launchPlan.opening, openQ);
assert.equal(await tokens(creator.address, mintA.address), openQ.tokensOut);
const mintAcct = sol.decodeMint((await rpc.getAccount(mintA.address)).data);
assert.deepEqual([mintAcct.supply, mintAcct.decimals, mintAcct.mintAuthority, mintAcct.freezeAuthority], [sol.TOTAL_SUPPLY, 6, null, null]);
// The platform supply landed in the treasury's Token-2022 ATA in this same transaction.
const split = sol.supplySplit(cfg.platformSupplyBps);
const treasuryAta = await sol.ataFor(treasury.address, mintA.address);
const tAtaAcct = await rpc.getAccount(treasuryAta);
assert.equal(tAtaAcct.owner, sol.TOKEN_2022_PROGRAM);
assert.equal(sol.decodeTokenAmount(tAtaAcct.data), split.platform);
assert.equal(split.platform, 5_000_000_000_000n);
assert.equal(sol.decodeTokenAmount((await rpc.getAccount(launchPlan.market.vault)).data), split.curve + split.pool - openQ.tokensOut);
assert.deepEqual([mA0.platformSupply, mA0.curveSupply, mA0.poolSupply], [split.platform, split.curve, split.pool]);
assert.deepEqual([mintAcct.metadata.name, mintAcct.metadata.symbol, mintAcct.metadata.uri, mintAcct.metadata.updateAuthority], [argsA.name, argsA.symbol, argsA.uri, null]);
const alAfter = sol.decodeAllowlist((await rpc.getAccount(await sol.allowlistPda(PROGRAM, mintA.address))).data);
assert.equal(alAfter.sealed, true);
assert.equal(alAfter.until, mA0.allowlistUntil);
const evNames = r.events.map((e) => e.name);
assert.deepEqual(evNames, ["Launched", "LaunchRulesSet", "Trade"]);
const launched = r.events[0];
assert.deepEqual([launched.tokenName, launched.symbol, launched.createFee, launched.virtualSol, launched.platformSupply], [argsA.name, argsA.symbol, cfg.createFee, argsA.virtualSol, split.platform]);
assert.equal(mA0.vT, split.virtualToken - openQ.tokensOut, "the curve opened at VIRTUAL_TOKEN x (1 - bps)");
assert.equal(mA0.virtualToken, split.virtualToken);
log("create + ATA + opening buy in ONE transaction (creator exempt)", {
  signature: r.signature, txBytes: r.bytes, computeUnits: r.simulatedUnits, mint: mintA.address, market: launchPlan.market.market,
  openingBuy: { tokensOut: rdOpen.tokensOut, solIn: rdOpen.solIn, fee: rdOpen.fee, premiumBps: rdOpen.premiumBps, minTokensOut: launchPlan.openingBounds.minTokensOut },
  replayMatches: "market state + return data + local quote (exact)", events: evNames,
  mintAccount: { supply: mintAcct.supply, decimals: mintAcct.decimals, mintAuthority: mintAcct.mintAuthority, freezeAuthority: mintAcct.freezeAuthority, metadata: `${mintAcct.metadata.name} / ${mintAcct.metadata.symbol}` },
  allowlistSealedUntil: alAfter.until, creatorSpent: creatorBefore - (await balanceOf(creator.address)),
  platformSupply: { treasuryAta, tokens: split.platform, ataRentLamports: tAtaAcct.lamports, disclosure: sol.platformSupplyDisclosure(cfg.platformSupplyBps) },
});

// ── 3. market A: quotes and trades from other wallets ─────────────────────────────────────────

// Not allowlisted: the chain's quote says so, and the buy is refused with error 20.
const qD = await sol.quoteBuyOnChain(rpc, PROGRAM, mintA.address, SOL / 10n, buyerD.address, buyerD.address);
assert.equal(qD.allowed, false);
const refusedD = await refused(buyerD, await sol.buildBuy(PROGRAM, buyerD.address, mintA.address, { amountIn: SOL / 10n, minTokensOut: 1n, maxSolCost: SOL / 10n }), 20);
log("non-allowlisted buyer refused", { quoteAllowed: qD.allowed, quotePremiumBps: qD.premiumBps, error: refusedD });

// Allowlisted buyer B: quote with the anti-snipe premium, then buy.
const BUY_B = SOL / 5n;
const mA1 = await market(mintA.address);
const qB = await sol.quoteBuyOnChain(rpc, PROGRAM, mintA.address, BUY_B, buyerB.address, buyerB.address);
assert.equal(qB.allowed, true);
assert.ok(qB.premiumBps > 2_900n && qB.premiumBps <= 3_000n, `premium ${qB.premiumBps}`);
assert.equal(qB.maxTokens, sol.TOTAL_SUPPLY * 500n / 10_000n);
const qBLocal = sol.computeBuy(mA1, BUY_B, qB.premiumBps);
assert.deepEqual([qB.tokensOut, qB.solIn, qB.fee, qB.premium, qB.refund, qB.graduates], [qBLocal.tokensOut, qBLocal.solIn, qBLocal.fee, qBLocal.premium, qBLocal.refund, qBLocal.graduates]);
const noPremium = sol.computeBuy(mA1, BUY_B, 0n);
const boundsB = sol.buyBounds(qB, BUY_B, 100);
const solB0 = await balanceOf(buyerB.address);
r = await run("buy B", buyerB, await sol.buildBuy(PROGRAM, buyerB.address, mintA.address, boundsB), [buyerB]);
const exB = sol.decodeBuyQuote(r.returnData);
const replayB = sol.computeBuy(mA1, BUY_B, exB.premiumBps);
assert.deepEqual([exB.tokensOut, exB.solIn, exB.fee, exB.premium, exB.refund], [replayB.tokensOut, replayB.solIn, replayB.fee, replayB.premium, replayB.refund]);
const mA2 = await market(mintA.address);
assert.deepEqual(fields(mA2), fields(sol.applyBuy(mA1, replayB).market));
const clockPremium = sol.linearDecay(3_000n, BigInt(r.blockTime) - mA1.startTs, 600n);
const ataRent = (await rpc.getAccount(await sol.ataFor(buyerB.address, mintA.address))).lamports;
const spentB = solB0 - (await balanceOf(buyerB.address));
assert.equal(spentB, exB.solIn + exB.fee + exB.premium + r.fee + ataRent);
assert.equal(await tokens(buyerB.address, mintA.address), exB.tokensOut);
const trade = r.events.find((e) => e.name === "Trade");
assert.deepEqual([trade.isBuy, trade.solAmount, trade.tokenAmount, trade.fee, trade.premium, trade.vN, trade.vT], [true, exB.solIn, exB.tokensOut, exB.fee, exB.premium, mA2.vN, mA2.vT]);
log("allowlisted buyer: on-chain quote (premium visible) -> buy", {
  signature: r.signature, quote: { tokensOut: qB.tokensOut, premiumBps: qB.premiumBps, premium: qB.premium, fee: qB.fee, maxTokens: qB.maxTokens },
  executed: { tokensOut: exB.tokensOut, premiumBps: exB.premiumBps, premium: exB.premium, fee: exB.fee, minTokensOut: boundsB.minTokensOut },
  premiumBpsFromBlockTime: clockPremium, tokensWithoutPremium: noPremium.tokensOut,
  replayMatches: "quote == replay(quote premium); executed == replay(executed premium); market state exact",
  buyerSolDelta: { total: spentB, spent: exB.solIn + exB.fee + exB.premium, txFee: r.fee, ataRent },
});

// Max buy: a buy above 5% of supply in the window is refused (error 21).
const bigQ = await sol.quoteBuyOnChain(rpc, PROGRAM, mintA.address, 2n * SOL, buyerB.address, buyerB.address);
assert.ok(bigQ.tokensOut > bigQ.maxTokens);
const refusedMax = await refused(buyerB, await sol.buildBuy(PROGRAM, buyerB.address, mintA.address, sol.buyBounds(bigQ, 2n * SOL, 100)), 21);
log("max buy enforced", { quoteTokensOut: bigQ.tokensOut, maxTokens: bigQ.maxTokens, error: refusedMax });

// Sell half (sells are never taxed by the premium).
const heldB = await tokens(buyerB.address, mintA.address);
const SELL_B = heldB / 2n;
const qS = await sol.quoteSellOnChain(rpc, PROGRAM, mintA.address, SELL_B, buyerB.address);
const sLocal = sol.computeSell(mA2, SELL_B);
assert.deepEqual([qS.solOut, qS.fee], [sLocal.solOut, sLocal.fee]);
const solBs = await balanceOf(buyerB.address);
r = await run("sell B", buyerB, await sol.buildSell(PROGRAM, buyerB.address, mintA.address, SELL_B, sol.withSlippage(qS.solOut, 100)), [buyerB]);
const exS = sol.decodeSellQuote(r.returnData);
assert.deepEqual(exS, { solOut: sLocal.solOut, fee: sLocal.fee });
const mA3s = await market(mintA.address);
assert.deepEqual(fields(mA3s), fields(sol.applySell(mA2, SELL_B, sLocal)));
assert.equal((await balanceOf(buyerB.address)) - solBs, exS.solOut - r.fee);
let mA3 = mA3s;
log("sell (no premium on sells)", { signature: r.signature, amount: SELL_B, quote: qS, executed: exS, gross: sLocal.gross, replayMatches: "quote, return data and market state exact", sellerSolDelta: exS.solOut - r.fee });

// The treasury sells its whole platform supply into market A (counted as already sold, so the
// program accepts it); the payout is the curve price, never more than the real reserve.
const mT0 = await market(mintA.address);
const qT = await sol.quoteSellOnChain(rpc, PROGRAM, mintA.address, split.platform, treasury.address);
const tLocal = sol.computeSell(mT0, split.platform);
assert.deepEqual([qT.solOut, qT.fee], [tLocal.solOut, tLocal.fee]);
assert.ok(tLocal.gross <= mT0.realSol);
const solT0 = await balanceOf(treasury.address);
r = await run("treasury sells platform supply", treasury, await sol.buildSell(PROGRAM, treasury.address, mintA.address, split.platform, sol.withSlippage(qT.solOut, 100)), [treasury]);
const mT1 = await market(mintA.address);
assert.deepEqual(fields(mT1), fields(sol.applySell(mT0, split.platform, tLocal)));
assert.equal((await balanceOf(treasury.address)) - solT0, tLocal.solOut - r.fee);
assert.equal(await tokens(treasury.address, mintA.address), 0n);
mA3 = mT1;
log("treasury sells its platform supply (market A)", { signature: r.signature, amount: split.platform, gross: tLocal.gross, solOut: tLocal.solOut, reserveBefore: mT0.realSol, capped: tLocal.gross === mT0.realSol, replayMatches: "quote, market state exact" });

// Claim fees on market A (permissionless; paid to the market's own creator and treasury).
const cBefore = await balanceOf(creator.address);
const tBefore = await balanceOf(treasury.address);
const owedC = mA3.creatorFeesUnclaimed;
const owedT = mA3.treasuryFeesUnclaimed;
r = await run("claim A", buyerD, [sol.claimFeesIx(PROGRAM, launchPlan.market.market, mA3.creator, mA3.treasury)], [buyerD]);
const claimEv = r.events.find((e) => e.name === "FeesClaimed");
assert.deepEqual([claimEv.creatorAmount, claimEv.treasuryAmount], [owedC, owedT]);
assert.equal((await balanceOf(creator.address)) - cBefore, owedC);
assert.equal((await balanceOf(treasury.address)) - tBefore, owedT);
const mA4 = await market(mintA.address);
assert.deepEqual([mA4.creatorFeesUnclaimed, mA4.treasuryFeesUnclaimed], [0n, 0n]);
log("ClaimFees market A (sent by a third wallet)", { signature: r.signature, creatorAmount: owedC, treasuryAmount: owedT, treasuryIncludes: { createFee: cfg.createFee, premiums: exB.premium } });

// ── 4. market B: bought to graduation, then the pool ──────────────────────────────────────────

const mintB = await generateKeyPairSigner();
const argsB = { name: "Arc Local Grad", symbol: "ALG", uri: "ipfs://bafypadlocal", virtualSol: 9n * SOL, maxCreateFee: cfg.createFee, antiSnipeBps: 0n, antiSnipeDurationS: 0n, allowlistDurationS: 0n, maxBuyBps: 0n, maxBuyDurationS: 0n };
const planB = await sol.buildLaunch({ programId: PROGRAM, creator: creator.address, mint: mintB.address, args: argsB, config: cfg });
r = await run("create B", creator, planB.instructions, [creator, mintB]);
const mB0 = await market(mintB.address);
log("create market B (no rules, 9 SOL floor, no opening buy)", { signature: r.signature, txBytes: r.bytes, mint: mintB.address, graduationRaise: sol.graduationRaise(argsB.virtualSol) });

const GRAD = 30n * SOL;
const qG = await sol.quoteBuyOnChain(rpc, PROGRAM, mintB.address, GRAD, buyerB.address, buyerB.address);
const gLocal = sol.computeBuy(mB0, GRAD, 0n);
assert.equal(qG.graduates, true);
assert.deepEqual([qG.tokensOut, qG.solIn, qG.fee, qG.refund], [gLocal.tokensOut, gLocal.solIn, gLocal.fee, gLocal.refund]);
const boundsG = sol.buyBounds(qG, GRAD, 100);
const solG0 = await balanceOf(buyerB.address);
r = await run("graduate B", buyerB, await sol.buildBuy(PROGRAM, buyerB.address, mintB.address, boundsG), [buyerB]);
const exG = sol.decodeBuyQuote(r.returnData);
const { market: expectB1, graduation } = sol.applyBuy(mB0, gLocal);
const mB1 = await market(mintB.address);
assert.deepEqual(fields(mB1), fields(expectB1));
assert.equal(exG.graduates, true);
assert.equal(exG.refund, gLocal.refund);
const gradEv = r.events.find((e) => e.name === "Graduated");
assert.deepEqual([gradEv.poolSol, gradEv.poolTokens, gradEv.burned, gradEv.graduationFee], [graduation.poolSol, graduation.poolTokens, graduation.burned, graduation.graduationFee]);
const mintBAcct = sol.decodeMint((await rpc.getAccount(mintB.address)).data);
assert.equal(mintBAcct.supply, sol.TOTAL_SUPPLY - graduation.burned);
const vaultB = sol.decodeTokenAmount((await rpc.getAccount(planB.market.vault)).data);
assert.equal(vaultB, graduation.poolTokens);
const ataRentG = (await rpc.getAccount(await sol.ataFor(buyerB.address, mintB.address))).lamports;
const spentG = solG0 - (await balanceOf(buyerB.address));
assert.equal(spentG, exG.solIn + exG.fee + exG.premium + r.fee + ataRentG, "the refund never left the buyer");
log("buy to graduation (exact sell-out, refund, burn, pool)", {
  signature: r.signature, payment: GRAD, executed: { tokensOut: exG.tokensOut, solIn: exG.solIn, fee: exG.fee, refund: exG.refund, maxSolCost: boundsG.maxSolCost },
  graduated: gradEv, mintSupplyAfterBurn: mintBAcct.supply, vaultTokens: vaultB, buyerSpent: spentG,
  replayMatches: "quote, return data, Graduated event, market state, mint supply and vault exact",
});

// Pool trades after graduation.
const POOL_BUY = 2n * SOL;
const qP = await sol.quoteBuyOnChain(rpc, PROGRAM, mintB.address, POOL_BUY, buyerD.address, buyerD.address);
const pLocal = sol.computeBuy(mB1, POOL_BUY, 0n);
assert.deepEqual([qP.tokensOut, qP.fee, qP.graduates], [pLocal.tokensOut, pLocal.fee, false]);
r = await run("pool buy D", buyerD, await sol.buildBuy(PROGRAM, buyerD.address, mintB.address, sol.buyBounds(qP, POOL_BUY, 100)), [buyerD]);
const exP = sol.decodeBuyQuote(r.returnData);
const mB2 = await market(mintB.address);
assert.deepEqual(fields(mB2), fields(sol.applyBuy(mB1, pLocal).market));
assert.ok(mB2.kLast >= mB1.kLast);
const poolBuySig = r.signature;
const SELL_P = (await tokens(buyerB.address, mintB.address)) / 4n;
const qPs = await sol.quoteSellOnChain(rpc, PROGRAM, mintB.address, SELL_P, buyerB.address);
const psLocal = sol.computeSell(mB2, SELL_P);
assert.deepEqual([qPs.solOut, qPs.fee], [psLocal.solOut, psLocal.fee]);
r = await run("pool sell B", buyerB, await sol.buildSell(PROGRAM, buyerB.address, mintB.address, SELL_P, sol.withSlippage(qPs.solOut, 100)), [buyerB]);
const mB3 = await market(mintB.address);
assert.deepEqual(fields(mB3), fields(sol.applySell(mB2, SELL_P, psLocal)));
assert.ok(mB3.kLast >= mB2.kLast);
log("pool trades after graduation", { buy: { signature: poolBuySig, tokensOut: exP.tokensOut, fee: exP.fee }, sell: { signature: r.signature, amount: SELL_P, solOut: qPs.solOut, fee: qPs.fee }, kNonDecreasing: true, replayMatches: "exact" });

const owedC2 = mB3.creatorFeesUnclaimed;
const owedT2 = mB3.treasuryFeesUnclaimed;
const c2 = await balanceOf(creator.address);
r = await run("claim B", creator, [sol.claimFeesIx(PROGRAM, planB.market.market, mB3.creator, mB3.treasury)], [creator]);
assert.equal((await balanceOf(creator.address)) - c2, owedC2 - r.fee);
const mB4 = await market(mintB.address);
assert.deepEqual([mB4.creatorFeesUnclaimed, mB4.treasuryFeesUnclaimed], [0n, 0n]);
log("ClaimFees market B (by the creator)", { signature: r.signature, creatorAmount: owedC2, treasuryAmount: owedT2 });

// Market lamports cover rent + reserves (+ nothing unclaimed) on both markets.
for (const [name, mint, m] of [["A", mintA.address, mA4], ["B", mintB.address, mB4]]) {
  const acct = await rpc.getAccount(await sol.marketPda(PROGRAM, mint));
  const rent = BigInt(await rpc.call("getMinimumBalanceForRentExemption", [sol.MARKET_LEN]));
  assert.ok(acct.lamports >= rent + m.realSol, `market ${name} backing`);
}

const out = path.join(LEDGER, "..", "pad-sol-e2e-transcript.json");
writeFileSync(out, JSON.stringify(transcript, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
console.log(`\nALL CHECKS PASSED (${transcript.length} steps). Transcript: ${out}`);
if (KEEP) {
  console.log(`Validator left running (pid ${validator.pid}) at ${RPC_URL}; stop it with: kill ${validator.pid}`);
  validator.unref();
  process.exit(0);
}
stop();
await new Promise((r) => setTimeout(r, 500));
try { execFileSync("pgrep", ["-f", `--ledger ${LEDGER}`], { stdio: "ignore" }); console.log("validator still stopping…"); } catch { console.log("validator stopped"); }
process.exit(0);
