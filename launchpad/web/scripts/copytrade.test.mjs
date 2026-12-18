// pump.fun copytrading (lib/copytrade): offline, no network, no key.
//   1. the log decoder on REAL mainnet transactions (scripts/fixtures/copytrade-pump-logs.json,
//      fetched by scripts/copytrade-mainnet.mjs, which also checked each against the chain's
//      balances and simulated our copies on mainnet);
//   2. the builder: our instructions name EXACTLY the accounts real mainnet trades named;
//   3. the sizing rules (fixed / percent / caps / filters / mirror sells) and the quote math.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ev = await import("../lib/copytrade/pumpEvents.ts");
const tx = await import("../lib/copytrade/pumpTx.ts");
const sz = await import("../lib/copytrade/sizing.ts");
const { getProgramDerivedAddress, getAddressEncoder, address } = await import("@solana/kit");
const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/copytrade-pump-logs.json", import.meta.url), "utf8")).txs;
const bySig = (p) => FIX.find((f) => f.sig.startsWith(p));

// ── 1. Decoder ───────────────────────────────────────────────────────────────────────────────
test("every fixture transaction decodes to at least one pump trade", () => {
  assert.ok(FIX.length >= 20);
  for (const f of FIX) assert.ok(ev.decodeLogs(f.logs).length >= 1, f.sig);
});

test("a v1 curve buy: exact amounts, fees added back, buyback NOT counted twice", () => {
  const [t] = ev.decodeLogs(bySig("3gTz32AT").logs);
  assert.equal(t.venue, "curve");
  assert.equal(t.side, "buy");
  assert.equal(t.ixName, "buy");
  assert.equal(t.mint, "Ajx2CSrUetui3akNzvDejo5BZh3UazwfwvpPya4gpump");
  assert.equal(t.user, "GmnXJvR1g3CfLxcCWDhwpYbyTARkSEy3Gfezve3bq8Az");
  assert.equal(t.tokenAmount, 389125515835n);
  // sol 90752314 + protocol fee 862147 (its buyback slice 431073 is inside it) + creator 272257
  assert.equal(t.solAmount, 90752314n + 862147n + 272257n);
  assert.equal(t.feeBps, 125);
  assert.equal(t.quoteMint, ev.WSOL_MINT);
  assert.deepEqual(t.reservesAfter, { quote: 86690583965n, base: 371320605251600n });
});

test("v3 trades, sells and Token-2022 are read", () => {
  const [b] = ev.decodeLogs(bySig("2GDQQVVJ").logs);
  assert.equal(b.ixName, "buy_exact_quote_in", "the program names the v3 handler without its suffix");
  assert.equal(b.side, "buy");
  assert.equal(b.tokenAmount, 1740995406288n);
  assert.ok(ev.logsUseToken2022(bySig("2GDQQVVJ").logs));
  const [s] = ev.decodeLogs(bySig("4kvTc5yx").logs);
  assert.equal(s.side, "sell");
  assert.equal(s.ixName, "sell");
  assert.equal(s.tokenAmount, 13077472651701n);
  assert.ok(s.solAmount > 0n);
});

test("a multi-hop route yields its curve leg and its PumpSwap leg", () => {
  const ts = ev.decodeLogs(bySig("HtKntKUD").logs);
  assert.deepEqual(ts.map((t) => t.venue).sort(), ["amm", "curve"]);
  const amm = ts.find((t) => t.venue === "amm");
  assert.equal(amm.pool, "o1aBdQShB55PZbUJGAkX5yBiKdCMKcdaX84zAEoW3Lx");
  assert.equal(amm.quoteMint, null, "an AMM quote side is unknown until the pool is read");
  assert.ok(amm.userBaseBefore !== null);
});

test("tradesBy keeps only the wallet's own trades and drops a same-tx round trip", () => {
  const f = bySig("3gTz32AT");
  assert.equal(ev.tradesBy("GmnXJvR1g3CfLxcCWDhwpYbyTARkSEy3Gfezve3bq8Az", f.logs).length, 1);
  assert.equal(ev.tradesBy("11111111111111111111111111111111", f.logs).length, 0);
  // A buy and a sell of one mint in one transaction (a sandwich / volume bot) is nothing to copy.
  const sell = bySig("4kvTc5yx").logs.filter((l) => l.startsWith("Program data:"));
  const [s] = ev.decodeLogs(sell);
  const buyOfSame = FIX.flatMap((x) => x.logs).filter((l) => l.startsWith("Program data:")).find((l) => { const [t] = ev.decodeLogs([l]); return t && t.mint === s.mint && t.side === "buy" && t.user === s.user; });
  if (buyOfSame) assert.equal(ev.tradesBy(s.user, [...sell, buyOfSame]).length, 0);
});

test("truncated, foreign and garbage log lines are ignored, never thrown on", () => {
  const line = bySig("3gTz32AT").logs.find((l) => l.startsWith("Program data:"));
  const raw = Buffer.from(line.slice(14), "base64");
  assert.equal(ev.decodeLogs([`Program data: ${raw.subarray(0, 60).toString("base64")}`]).length, 0);
  assert.equal(ev.decodeLogs(["Program data: !!!", "Program log: hi", "Program data: AAAA"]).length, 0);
  // An event cut right after the reserves still decodes (older, shorter layouts).
  const t = ev.decodeLogs([`Program data: ${raw.subarray(0, 8 + 32 + 8 + 8 + 1 + 32 + 8 + 32).toString("base64")}`]);
  assert.equal(t.length, 1);
  assert.equal(t[0].tokenAmount, 389125515835n);
});

// ── 2. Builder: same accounts as real mainnet trades ─────────────────────────────────────────
const keys = (ix) => ix.accounts.map((a) => a.address);
test("fixed PDAs re-derive", async () => {
  const enc = getAddressEncoder();
  const d = async (prog, seeds) => (await getProgramDerivedAddress({ programAddress: address(prog), seeds })) [0];
  assert.equal(await d(ev.PUMP_PROGRAM, [Buffer.from("global")]), tx.PUMP_GLOBAL);
  assert.equal(await d(ev.PUMP_PROGRAM, [Buffer.from("__event_authority")]), tx.PUMP_EVENT_AUTHORITY);
  assert.equal(await d(tx.PUMP_FEE_PROGRAM, [Buffer.from("fee_config"), enc.encode(address(ev.PUMP_PROGRAM))]), tx.PUMP_FEE_CONFIG);
  assert.equal(await d(ev.PUMP_AMM_PROGRAM, [Buffer.from("global_config")]), tx.AMM_GLOBAL_CONFIG);
  assert.equal(await d(ev.PUMP_AMM_PROGRAM, [Buffer.from("__event_authority")]), tx.AMM_EVENT_AUTHORITY);
  assert.equal(await d(tx.PUMP_FEE_PROGRAM, [Buffer.from("fee_config"), enc.encode(address(ev.PUMP_AMM_PROGRAM))]), tx.AMM_FEE_CONFIG);
});

test("curve sell_v3: the 17 accounts of mainnet tx 4kvTc5yx…, and its exact data", async () => {
  // That trader sold from a token account of their own that is not their ATA (the program takes
  // any account the user owns); ours is always the copy wallet's canonical ATA.
  const ixs = await tx.legInstructions({
    user: "5Pd7FKe9wtGpUXTtjD8CgGfcMcjfcJzKYg5KwTK641G8", side: "sell", amountIn: 0x0be4d61ca9b5n, minOut: 1n,
    venue: { kind: "curve", mint: "DhELfXw8A9xPwY4EA5rei42ButNLeGBoH2cfojJepump", tokenProgram: ev.TOKEN_2022_PROGRAM },
    buyback: "5cjcW9wExnJJiqgLjq7DEG75Pm6JBgE1hNv4B2vHXUW6",
  });
  assert.deepEqual(keys(ixs[0]), [
    "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf", "DhELfXw8A9xPwY4EA5rei42ButNLeGBoH2cfojJepump", "So11111111111111111111111111111111111111112",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "8DcHtr6Yi17gc5pYG7oVKpqaBAzdMSVpW4668Nd7mm6m",
    "AxMRr4wpswBECEubUSN8Cn3Jr9MGivFGd6cHzGRA8zYz", "DZ3BSmKUn7jWjE4zjUuRnFRHMojuLN4abgf81mSDuBdo", "5Pd7FKe9wtGpUXTtjD8CgGfcMcjfcJzKYg5KwTK641G8",
    await tx.ata("5Pd7FKe9wtGpUXTtjD8CgGfcMcjfcJzKYg5KwTK641G8", "DhELfXw8A9xPwY4EA5rei42ButNLeGBoH2cfojJepump", ev.TOKEN_2022_PROGRAM), "CcgnNTKRZk4AkvZ7ayHWnVG9JZfczDUbLiydh5wM5zdM", "67rBNmDYjUZjhsgPdUSout7xvHyM6QSZWwKNCDKmxm6R",
    "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt", "5cjcW9wExnJJiqgLjq7DEG75Pm6JBgE1hNv4B2vHXUW6", "11111111111111111111111111111111",
    "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1", "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  ]);
  assert.equal(Buffer.from(ixs[0].data).toString("hex"), "1c92de7726c469d5b5a91cd6e40b00000100000000000000");
  assert.equal(ixs.length, 1, "no close unless asked");
});

test("curve buy_exact_quote_in_v3: the accounts of mainnet tx 2GDQQVVJ… and its exact data", async () => {
  const ixs = await tx.legInstructions({
    user: "5zJ52tCHcYDV8o8SBZ7t2HUsqzn9WtFYAgxuHN8nRxEG", side: "buy", amountIn: 0x02f44a7fn, minOut: 0x0144713312_5an,
    venue: { kind: "curve", mint: "5jD1Rt9xWvatto824a2EsqAisz4mY99drFNrEUH1pump", tokenProgram: ev.TOKEN_2022_PROGRAM },
    buyback: "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD",
  });
  assert.equal(ixs.length, 2, "create the token account (idempotent), then buy");
  const buy = ixs[1];
  assert.deepEqual(keys(buy).slice(5, 12), [
    "4TG86d1UNNxbyS4eQN4fDTERpJWPcUHxyShRCfpN58Qh", "87qUsVze5Gi2dN67cVWfgAiUvWt5dRqHgT1t5BPobNZ1", "iRE9XbCo5UDRTDN78jziiC2f5Shc2TNe2DGk85k7oxq",
    "5zJ52tCHcYDV8o8SBZ7t2HUsqzn9WtFYAgxuHN8nRxEG", "E9dS8SCuH8CphacSZGABRDhHKuL7PBzdzQyyWUBi3ddK", "G1q7KsRETJ8cD3L5kErdPSQscz24LZYnP4F2vZQn4cjy",
    "65uxRjfCmcsDeuNpachVu4mK9bvKjnJtpRZ7k3FjV6Ux",
  ]);
  assert.equal(Buffer.from(buy.data).toString("hex"), "e1f7501ed5b384887f4af402000000005a1233714401000000");
  assert.equal(keys(ixs[0])[1], "E9dS8SCuH8CphacSZGABRDhHKuL7PBzdzQyyWUBi3ddK", "the ATA it creates is the one the buy names");
});

test("PumpSwap sell_v2 / buy_exact_quote_in_v2: the accounts of mainnet txs 3MQvKf… and 2aDuQ1…", async () => {
  const sell = await tx.legInstructions({
    user: "2VTqf3vJaBgChjHXNxNNyjZeGtaWUSBvH9WVcustwzyJ", side: "sell", amountIn: 0x6d2d2fcfb2n, minOut: 0n,
    venue: { kind: "amm", pool: "o1aBdQShB55PZbUJGAkX5yBiKdCMKcdaX84zAEoW3Lx", mint: "J8wrk834d5CUjrVMKp26pwosKZBM1C1dLuMnv9tTpump", tokenProgram: ev.TOKEN_2022_PROGRAM, poolBase: "6iPQsThEAyLjHp4KUKDuJfEBWyh7DZoKjQSPvRxW49YU", poolQuote: "DgfKbLCAmFS3TiApVH2SVX8VZ6E9NvXZjyWXdqoXin4T" },
    buyback: "GAFuhgcd328SkkBYHpfadzmef9hTGAFRCi9QoCnsZQug",
  });
  const swap = sell.find((i) => i.programAddress === ev.PUMP_AMM_PROGRAM);
  assert.deepEqual(keys(swap), [
    "o1aBdQShB55PZbUJGAkX5yBiKdCMKcdaX84zAEoW3Lx", "2VTqf3vJaBgChjHXNxNNyjZeGtaWUSBvH9WVcustwzyJ", "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw",
    "J8wrk834d5CUjrVMKp26pwosKZBM1C1dLuMnv9tTpump", "So11111111111111111111111111111111111111112", "DhC4oWQ2oFBXPogVG5qqAq55VQXm1S1YUESgcyKn4MFb",
    "EoiKGiTE79rPuporZNAiuQsKBnNaxzTfyew86JXC8Nbq", "6iPQsThEAyLjHp4KUKDuJfEBWyh7DZoKjQSPvRxW49YU", "DgfKbLCAmFS3TiApVH2SVX8VZ6E9NvXZjyWXdqoXin4T",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "11111111111111111111111111111111",
    "2FB9jx28bRKqrREd1ZnQAnM7q9xmTVyYErvcKu5NEijb", "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx", "GAFuhgcd328SkkBYHpfadzmef9hTGAFRCi9QoCnsZQug",
    "GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  ]);
  assert.equal(Buffer.from(swap.data).toString("hex"), "5df6823ce7e940b2b2cf2f2d6d0000000000000000000000");
  assert.equal(sell.at(-1).data[0], 9, "the WSOL account is closed (unwrapped) last");

  const buy = await tx.legInstructions({
    user: "7Xwtcmgxf758obBHFU3x3QfyF98HrXsYiB1gBPWAXbgC", side: "buy", amountIn: 0x25f91a3bn, minOut: 1n,
    venue: { kind: "amm", pool: "GnicFd5WkN4uc3hiwHA77pMyYDkBNwaChjEiZqQqskNt", mint: "7dVpVqUEbJ9csNWWrDavsA8iAEwvb6BqWu1yVsQgpump", tokenProgram: ev.TOKEN_2022_PROGRAM, poolBase: "2rivjjKs5cfYqtU4YhNhbuC39bix9wCjBDkwvxn44xA6", poolQuote: "8W4skVVUxQNfv8FPG8vSiXAcDDbU9819G9pBH6FTHQWB" },
    buyback: "CA7v8gHfbquYXyDnDx6QxWW8hmL1H7X6Y2RYDrGLnuck",
  });
  const b = buy.find((i) => i.programAddress === ev.PUMP_AMM_PROGRAM);
  assert.deepEqual(keys(b).slice(5, 7), ["Erj8PhA2BPAWNB9KFNhjka13aTbapTj7JiibAj5tYnms", "FvkQuFstwS4qa1uYjVaA7SydrUCUuEfcwZUU3NvDeBfM"]);
  assert.equal(keys(b)[12], "Cpw18TLfewUXcXQzmLYsAWKRt4UyNaZQMDnij18Ugiqy");
  assert.equal(Buffer.from(b.data).toString("hex"), "c2ab1c46684d5b2f3b1af925000000000100000000000000");
  // wrap (create WSOL acct, transfer, sync) before; unwrap after
  const progs = buy.map((i) => i.programAddress);
  assert.ok(progs.indexOf(tx.SYSTEM_PROGRAM) < progs.indexOf(ev.PUMP_AMM_PROGRAM));
  assert.equal(buy.at(-1).data[0], 9);
});

test("the whole copy transaction: one signer (the copy wallet), app fee and tip last, budget first", async () => {
  const leg = { user: "5Pd7FKe9wtGpUXTtjD8CgGfcMcjfcJzKYg5KwTK641G8", side: "buy", amountIn: 10_000_000n, minOut: 1n, initVolume: true,
    venue: { kind: "curve", mint: "DhELfXw8A9xPwY4EA5rei42ButNLeGBoH2cfojJepump", tokenProgram: ev.TOKEN_2022_PROGRAM }, buyback: tx.CURVE_BUYBACK_WALLETS[0] };
  const t = await tx.buildCopyTx({ leg, blockhash: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1n }, computeUnits: tx.unitsFor(leg), priorityLamports: 100_000n,
    tip: { to: tx.SENDER_TIP_ACCOUNTS[0], lamports: 1_000_000n }, appFee: { to: "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", lamports: 30_000n } });
  assert.deepEqual(Object.keys(t.signatures), [leg.user]);
  const { getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  const prog = (i) => m.staticAccounts[m.instructions[i].programAddressIndex];
  assert.equal(prog(0), tx.COMPUTE_BUDGET);
  assert.equal(prog(1), tx.COMPUTE_BUDGET);
  assert.equal(prog(m.instructions.length - 1), tx.SYSTEM_PROGRAM);
  assert.equal(prog(m.instructions.length - 2), tx.SYSTEM_PROGRAM);
  assert.ok(t.messageBytes.length + 65 < 1232, "fits a packet without lookup tables");
  assert.ok(tx.unitsFor(leg) >= 110_000, "covers the 85.6k measured for a fresh-wallet curve buy");
});

test("account parsers read the layouts", () => {
  const d = new Uint8Array(300);
  const dv = new DataView(d.buffer);
  dv.setBigUint64(8, 1000n, true); dv.setBigUint64(16, 30n * 10n ** 9n, true); d[48] = 1; d[82] = 0;
  const c = tx.parseCurve(d);
  assert.equal(c.virtualToken, 1000n);
  assert.equal(c.complete, true);
  assert.equal(c.quoteMint, ev.WSOL_MINT, "a zero quote mint is SOL");
  dv.setBigUint64(245, 5n, true);
  assert.equal(tx.parsePool("p", d).virtualQuote, 5n);
  assert.equal(tx.parsePool("p", d.subarray(0, 100)), null);
});

// ── 3. Sizing ────────────────────────────────────────────────────────────────────────────────
const S = (o = {}) => sz.sanitizeSettings({ wallet: "W", ...sz.DEFAULT_SETTINGS, ...o });
const T = (o = {}) => ({ venue: "curve", side: "buy", user: "W", mint: "M", pool: null, solAmount: 1_000_000_000n, tokenAmount: 1_000_000n, reservesAfter: { quote: 30n * 10n ** 9n, base: 10n ** 15n }, feeBps: 125, quoteMint: ev.WSOL_MINT, ixName: "buy", cashback: false, mayhem: false, userBaseBefore: null, timestamp: 0, ...o });
const ST = (o = {}) => ({ spentToday: 0n, walletLamports: null, heldTokens: 0n, buysOfToken: 0, targetRemaining: null, ...o });
const L = (sol) => sz.solToLamports(sol);

test("buy sizing: fixed, percent, max, daily cap, balance, filters", () => {
  assert.deepEqual(sz.decideCopy(S({ fixedSol: 0.05 }), T(), ST()), { action: "buy", lamports: L(0.05) });
  assert.deepEqual(sz.decideCopy(S({ mode: "percent", percent: 10, maxSol: 5 }), T(), ST()), { action: "buy", lamports: L(0.1) });
  assert.deepEqual(sz.decideCopy(S({ mode: "percent", percent: 50, maxSol: 0.2 }), T(), ST()), { action: "buy", lamports: L(0.2) }, "max per trade");
  assert.deepEqual(sz.decideCopy(S({ fixedSol: 0.5, dailyCapSol: 1 }), T(), ST({ spentToday: L(0.8) })), { action: "buy", lamports: L(0.2) }, "clamped to what the cap leaves");
  assert.equal(sz.decideCopy(S({ dailyCapSol: 1 }), T(), ST({ spentToday: L(1) })).reason, "daily cap reached");
  const poor = sz.decideCopy(S({ fixedSol: 1 }), T(), ST({ walletLamports: L(0.3) }));
  assert.equal(poor.action, "buy");
  assert.equal(poor.lamports, L(0.3) - sz.SOL_RESERVE_LAMPORTS - L(0.001) - L(0.0005), "leaves the reserve, tip and priority fee");
  assert.equal(sz.decideCopy(S(), T(), ST({ walletLamports: L(0.006) })).reason, "copy wallet is out of SOL");
  assert.match(sz.decideCopy(S({ minTargetSol: 2 }), T(), ST()).reason, /under your 2 SOL filter/);
  assert.match(sz.decideCopy(S({ maxBuysPerToken: 1 }), T(), ST({ buysOfToken: 1 })).reason, /already copied 1 buy/);
  assert.equal(sz.decideCopy(S({ paused: true }), T(), ST()).reason, "paused");
  assert.match(sz.decideCopy(S(), T({ curveComplete: true }), ST()).reason, /completed the curve/);
  // Fees and auto slippage.
  // 1% per copied trade; a referred trader pays 0.9%, of which 0.2% of the trade goes to the referrer.
  assert.equal(sz.COPYTRADE_FEE_BPS, 100);
  assert.equal(sz.copyFeeBps(false), 100);
  assert.equal(sz.copyFeeBps(true), 90, "10% less with a referral");
  const charged = (L(1) * 90n) / 10_000n; // 0.009 SOL on a 1 SOL referred trade
  assert.deepEqual(sz.splitReferral(charged, 90, true), { platform: L(0.007), referrer: L(0.002) }, "referrer gets 20% of the base 1%");
  assert.deepEqual(sz.splitReferral(L(0.01), 100, false), { platform: L(0.01), referrer: 0n }, "no referral: all to UniPad");
  const big = T({ solAmount: L(10), tokenAmount: 250_000_000_000_000n, reservesAfter: { quote: L(40), base: 500_000_000_000_000n } }); // a 10 SOL buy into a 30 SOL curve
  assert.ok(sz.impactBps(big) > 5000, "a 10 SOL buy on a 30 SOL curve moves the price > 50%");
  assert.equal(sz.slippageFor(S(), big), 4500, "auto buy slippage is capped at the max");
  assert.equal(sz.slippageFor(S(), T({ solAmount: 1_000_000n, tokenAmount: 1000n })), 1000, "a dust buy gets the 10% floor");
  assert.equal(sz.slippageFor(S(), T({ solAmount: 1_000_000n, tokenAmount: 1000n }), 2000), 3000, "a learned bump widens it");
  assert.equal(sz.slippageFor(S({ autoSlippage: false, slippageBps: 700 }), big), 700, "fixed when auto is off");
  assert.equal(sz.slippageFor(S(), { ...big, side: "sell" }) <= 6750, true, "sells cap at 1.5× the max");
  assert.equal(S().maxBuysPerToken, 1, "buy once per coin by default");
  // Our own exits: cost 1 SOL.
  const X = (o) => ({ takeProfitPct: 0, takeProfitSellPct: 100, stopLossPct: 0, trailingPct: 0, ...o });
  assert.equal(sz.exitFor(X({}), L(1), L(0.1), L(1), false), null, "all off = hold");
  assert.deepEqual(sz.exitFor(X({ stopLossPct: 30 }), L(1), L(0.69), L(1), false), { reason: "stop loss (-31%)", bps: 10_000 });
  assert.equal(sz.exitFor(X({ stopLossPct: 30 }), L(1), L(0.75), L(1), false), null);
  assert.deepEqual(sz.exitFor(X({ takeProfitPct: 100, takeProfitSellPct: 50 }), L(1), L(2.1), L(2.1), false), { reason: "take profit (+110%)", bps: 5000 });
  assert.equal(sz.exitFor(X({ takeProfitPct: 100, takeProfitSellPct: 50 }), L(1), L(2.1), L(2.1), true), null, "take profit fires once per bag");
  assert.deepEqual(sz.exitFor(X({ trailingPct: 20 }), L(1), L(1.6), L(2), false), { reason: "trailing stop (20% off the top)", bps: 10_000 });
  assert.equal(sz.exitFor(X({ trailingPct: 20 }), L(1), L(0.7), L(0.9), false), null, "trailing only arms once the bag was in profit");
  // Market cap off the event's reserves: 30 SOL quote for the whole 1B supply = 30 SOL cap.
  assert.equal(sz.mcapLamports({ quote: L(30), base: 10n ** 15n }), L(30));
  assert.equal(sz.mcapLamports({ quote: L(85), base: 2n * 10n ** 14n }), L(425), "a fifth of the supply left at 85 SOL = 425 SOL cap");
  assert.match(sz.decideCopy(S({ maxMcapSol: 20 }), T(), ST()).reason, /market cap 30 SOL is over your 20 SOL limit/);
  assert.equal(sz.decideCopy(S({ maxMcapSol: 0 }), T({ reservesAfter: { quote: L(1e6), base: 10n ** 12n } }), ST()).action, "buy", "0 = no limit");
  assert.equal(sz.decideCopy(S({ maxMcapSol: 20 }), T({ side: "sell" }), ST({ heldTokens: 5n })).action, "sell", "sells are never filtered by cap");
  assert.match(sz.decideCopy(S(), T({ cashback: true }), ST()).reason, /cashback/);
  assert.equal(sz.decideCopy(S(), T({ quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }), ST()).reason, "not a SOL pair");
  assert.equal(sz.decideCopy(S({ fixedSol: 0.0001 }), T(), ST()).reason, "copy size is under 0.001 SOL");
});

test("sell sizing: mirror the fraction of their bag, all, none", () => {
  const sell = (o) => T({ side: "sell", tokenAmount: 250n, ...o });
  assert.deepEqual(sz.decideCopy(S(), sell({ venue: "amm", userBaseBefore: 1000n }), ST({ heldTokens: 4000n })), { action: "sell", tokens: 1000n, all: false }, "AMM: 25% of theirs → 25% of ours");
  assert.deepEqual(sz.decideCopy(S(), sell(), ST({ heldTokens: 4000n, targetRemaining: 750n })), { action: "sell", tokens: 1000n, all: false }, "curve: remaining read live");
  assert.deepEqual(sz.decideCopy(S(), sell(), ST({ heldTokens: 4000n, targetRemaining: 0n })), { action: "sell", tokens: 4000n, all: true }, "they exited → we exit");
  assert.deepEqual(sz.decideCopy(S(), sell(), ST({ heldTokens: 4000n, targetRemaining: 4n })), { action: "sell", tokens: 4000n, all: true }, "≥98% counts as all");
  assert.deepEqual(sz.decideCopy(S(), sell(), ST({ heldTokens: 4000n })), { action: "sell", tokens: 4000n, all: true }, "unknown bag → all");
  assert.deepEqual(sz.decideCopy(S({ sells: "all" }), sell({ userBaseBefore: 10n ** 9n }), ST({ heldTokens: 7n })), { action: "sell", tokens: 7n, all: true });
  assert.equal(sz.decideCopy(S({ sells: "none" }), sell(), ST({ heldTokens: 7n })).reason, "buy-only target");
  assert.equal(sz.decideCopy(S(), sell(), ST()).reason, "no position to sell");
});

test("quotes: constant product with fees, slippage floor, app fee from input / min proceeds", () => {
  const r = { quote: 30n * 10n ** 9n, base: 10n ** 15n };
  const out = sz.quoteBuy(r, 10n ** 9n, 125);
  const net = (10n ** 9n * 10_000n) / 10_125n;
  assert.equal(out, (r.base * net) / (r.quote + net));
  const a = sz.buyAmounts(10n ** 9n, r, 125, 1500, 30);
  assert.equal(a.appFee, 3_000_000n, "0.3% of 1 SOL");
  assert.equal(a.amountIn, 997_000_000n);
  assert.equal(a.minOut, (sz.quoteBuy(r, a.amountIn, 125) * 8500n) / 10_000n);
  const s = sz.sellAmounts(10n ** 12n, r, 125, 1000, 30);
  assert.equal(s.appFee, (s.minOut * 30n) / 10_000n, "fee on the minimum proceeds");
  assert.ok(s.appFee < s.minOut);
  assert.equal(sz.buyAmounts(10n ** 6n, { quote: 0n, base: 0n }, 0, 100, 30).minOut, 1n, "never a zero minimum");
});

test("settings from storage are clamped, never trusted", () => {
  const s = sz.sanitizeSettings({ wallet: "W", fixedSol: -1, slippageBps: 99999, sells: "x", mode: "y", walletIndex: 5.7, tipSol: 9 });
  assert.equal(s.fixedSol, 0);
  assert.equal(s.slippageBps, 9000);
  assert.equal(s.sells, "mirror");
  assert.equal(s.mode, "fixed");
  assert.equal(s.walletIndex, 6);
  assert.equal(s.tipSol, 0.1);
});

// ── 4. Copy wallets ──────────────────────────────────────────────────────────────────────────
test("copy wallets derive byte-for-byte from the main wallet's signature, and export importable keys", async () => {
  const w = await import("../lib/copytrade/wallets.ts");
  const { getBase58Encoder, createKeyPairFromBytes, getAddressFromPublicKey } = await import("@solana/kit");
  const sig = new Uint8Array(64).map((_, i) => i);
  const seed = await w.copySeedFromSignature(sig);
  // Pinned: a changed derivation would hand every user a new, empty set of wallets.
  assert.equal((await w.deriveCopyWallet(seed, 0)).address, "Gq1GXeFBWzV6kuAKGTuyTcebWGoS6xtzJ7USBCrNBYSE");
  assert.equal((await w.deriveCopyWallet(seed, 1)).address, "3prKci9LwJi2dqzHsiGumNXDfx6kmddh78bqAqEn3y1m");
  const k = await w.deriveCopyWallet(seed, 0);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", k.keys.privateKey), "the signing key is not extractable");
  const secret = getBase58Encoder().encode(await w.exportSecret(seed, 0));
  assert.equal(secret.length, 64);
  assert.equal(await getAddressFromPublicKey((await createKeyPairFromBytes(secret)).publicKey), k.address, "the exported 64-byte key is that wallet");
  await assert.rejects(w.copySeedFromSignature(new Uint8Array(10)));
  assert.match(w.COPY_DERIVE_MESSAGE, /never share it/);
});

// ── 5. Relay ─────────────────────────────────────────────────────────────────────────────────
test("the relay forwards only pump transactions, trimmed to the lines the copier reads", async () => {
  const { trimLogs, isSwapLike } = await import("../lib/server/copytradeRelay.ts");
  assert.ok(isSwapLike(["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]", "Program log: Instruction: SharedAccountsRoute"]), "a Jupiter route is a swap");
  assert.ok(isSwapLike(["Program log: Instruction: SwapV2"]), "a CLMM swap");
  assert.ok(!isSwapLike(["Program 11111111111111111111111111111111 invoke [1]", "Program log: Instruction: TransferChecked"]), "a transfer that mentions the wallet is not");
  const f = bySig("2GDQQVVJ");
  const full = ["Program 11111111111111111111111111111111 invoke [1]", ...f.logs, "Program log: noise"];
  const t = trimLogs(full);
  assert.ok(t.every((l) => l.startsWith("Program data: ") || l.startsWith(`Program ${ev.TOKEN_2022_PROGRAM} invoke`)));
  assert.deepEqual(ev.decodeLogs(t), ev.decodeLogs(full), "nothing the decoder needs is dropped");
  assert.equal(ev.logsUseToken2022(t), ev.logsUseToken2022(full));
  assert.equal(trimLogs(["Program 11111111111111111111111111111111 invoke [1]", "Program data: AAAA"]), null, "not pump = not forwarded");
});
