// The universal bridge (any chain ⇄ Arc, both directions) over Relay: the curated token list
// only offers what a live Relay quote actually fills both ways with Arc, and the Solana origin
// deposit a bridge signs is checked EXACTLY as the buy's is. Offline: no network, no wallet, no
// key. The route-existence proof itself is a live quote, run by hand and recorded in the agent's
// report (api.relay.link); this file locks the wiring and the list those quotes validated.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const {
  RELAY_ORIGINS, NATIVE_EVM, SOL_NATIVE, RELAY_SOLANA, ARC_CHAIN_ID,
  arcBridgeOrigin, nonArcBridgeOrigins, findOrigin, originKey, checkSolanaDeposit, COMPUTE_BUDGET,
} = await import("../lib/relayBuy.ts");

test("the universal bridge keeps Arc on one side and offers everything else as the other", () => {
  const arc = arcBridgeOrigin();
  assert.equal(arc.chainId, ARC_CHAIN_ID);
  assert.equal(arc.chainId, 5042);
  assert.equal(arc.symbol, "USDC");
  assert.equal(arc.currency, NATIVE_EVM, "Arc's bridgeable coin is its 18-dp native USDC");
  assert.equal(arc.decimals, 18);
  const others = nonArcBridgeOrigins();
  assert.ok(others.every((o) => o.chainId !== ARC_CHAIN_ID), "the other side is never Arc");
  assert.equal(others.length, RELAY_ORIGINS.length - 1);
});

test("only curated, live-verified tokens are offered: Solana SOL+USDC, and no un-routable token", () => {
  // Every entry is native (0x0 / SOL system program) or a lowercase 40-hex ERC-20; no duplicates.
  const keys = new Set();
  for (const o of RELAY_ORIGINS) {
    const k = originKey(o);
    assert.ok(!keys.has(k), `duplicate ${k}`); keys.add(k);
    if (o.vm === "evm") assert.ok(o.currency === NATIVE_EVM || /^0x[0-9a-f]{40}$/.test(o.currency), `bad evm currency ${k}`);
    else { assert.equal(o.chainId, RELAY_SOLANA); assert.ok(o.currency === SOL_NATIVE || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(o.currency), `bad svm currency ${k}`); }
  }
  // Solana offers exactly SOL + USDC (both quote Solana<->Arc live). USDT does NOT route
  // Solana->Arc (live: NO_SWAP_ROUTES_FOUND, 2026-10-22), so its mint is never a curated origin.
  const sol = RELAY_ORIGINS.filter((o) => o.chainId === RELAY_SOLANA).map((o) => o.symbol).sort();
  assert.deepEqual(sol, ["SOL", "USDC"]);
  assert.equal(findOrigin(RELAY_SOLANA, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"), undefined, "Solana USDT is not offered - it doesn't quote to Arc");
  // A chain Relay doesn't serve (or a token it can't route) is simply never in the list.
  assert.equal(findOrigin(1, "0x0000000000000000000000000000000000000001"), undefined);
});

test("breadth: the expanded list carries Arc, Solana and the EVM majors both ways", () => {
  const have = (id, sym) => RELAY_ORIGINS.some((o) => o.chainId === id && o.symbol === sym);
  // Each pair below returned a valid live Relay quote BOTH chain->Arc AND Arc->chain (2026-10-22).
  assert.ok(have(5042, "USDC"));          // Arc
  assert.ok(have(RELAY_SOLANA, "SOL") && have(RELAY_SOLANA, "USDC")); // Solana
  for (const id of [1, 8453, 42161, 10, 56, 324, 59144, 130, 57073, 480, 2741, 999, 747474]) assert.ok(have(id, "ETH") || have(id, "BNB") || have(id, "HYPE"), `native missing for ${id}`);
  for (const id of [1, 8453, 42161, 10, 56, 137, 43114, 59144, 130, 57073, 480, 80094, 146, 5000, 143, 100, 42220, 999, 2741, 98866, 747474]) assert.ok(have(id, "USDC"), `USDC missing for ${id}`);
  assert.ok(RELAY_ORIGINS.length >= 30, `expected a broad list, got ${RELAY_ORIGINS.length}`);
});

// ── The Solana origin deposit a bridge signs is checked exactly as the buy's is ──────────────
// Fixture: the real instruction from a LIVE Relay quote, 10 USDC Solana -> Arc (2026-10-22).
const DEPOSITORY = "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2";
const VAULT = "7uTT8Xi5RWXzy7h9XL244GRgEycDYDhLjr3ZyNdXi8pZ";
const SOL_USER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const LIVE_IX = {
  programId: DEPOSITORY,
  data: "0b9c60da27a3b41380969800000000007f46786ebd1c9bf40f85022fb6331f8af876a9e1bca1bdf6a8c2bad328c73e3b",
  keys: [
    { pubkey: "Dodg2HifwU8rmaVVyMyUZDGTRbqAJTyVYxXPwcbNpBKc", isSigner: false, isWritable: false },
    { pubkey: SOL_USER, isSigner: true, isWritable: true },
    { pubkey: SOL_USER, isSigner: false, isWritable: false },
    { pubkey: VAULT, isSigner: false, isWritable: false },
    { pubkey: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", isSigner: false, isWritable: false },
    { pubkey: "C4PRXFV6Gf5mytVZb6RoeLsG8CjcFWzR2EJ3dvwPTUJH", isSigner: false, isWritable: true },
    { pubkey: "4nvJ5zWdVspxJiNZzB127U6amPH98SFFkBx2JZrAduia", isSigner: false, isWritable: true },
    { pubkey: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", isSigner: false, isWritable: false },
    { pubkey: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", isSigner: false, isWritable: false },
    { pubkey: "11111111111111111111111111111111", isSigner: false, isWritable: false },
  ],
};

test("a bridge's Solana deposit pays Relay's depository exactly the quoted amount, user-signed", () => {
  const w = { user: SOL_USER, depository: DEPOSITORY, vault: VAULT, amount: 10_000_000n };
  // Accepts the genuine deposit (bytes 8..16 LE of the data = 10_000_000 = 10 USDC).
  checkSolanaDeposit([LIVE_IX], w);
  // Compute-budget hints alongside are allowed.
  checkSolanaDeposit([{ programId: COMPUTE_BUDGET, keys: [], data: "02" }, LIVE_IX], w);
  // Wrong amount, wrong program, a second signer, and two deposits are all refused.
  assert.throws(() => checkSolanaDeposit([LIVE_IX], { ...w, amount: 10_000_001n }), /deposit amount/);
  assert.throws(() => checkSolanaDeposit([{ ...LIVE_IX, programId: "Evil111111111111111111111111111111111111111" }], w), /program/);
  assert.throws(() => checkSolanaDeposit([{ ...LIVE_IX, keys: [...LIVE_IX.keys, { pubkey: "Hm9fUgcn7qwDaiNTFiGh6pNtVATgnaRcmK6Bbx6EMZfP", isSigner: true, isWritable: true }] }], w), /signer/);
  assert.throws(() => checkSolanaDeposit([LIVE_IX, LIVE_IX], w), /deposit count/);
});

test("source guards: the universal transfer runs the same server checks and the client holds no key", () => {
  const server = fs.readFileSync(new URL("../lib/server/relay.ts", import.meta.url), "utf8");
  const client = fs.readFileSync(new URL("../lib/client/relay.ts", import.meta.url), "utf8");
  const route = fs.readFileSync(new URL("../app/api/relay/route.ts", import.meta.url), "utf8");
  // The transfer is validated against the curated list and checked before the wallet sees it.
  const fn = server.slice(server.indexOf("export async function quoteRelayTransfer"));
  for (const f of ["findOrigin(", "relayServes(", "checkIn(", "originSteps(", 'tradeType: "EXACT_INPUT"', "minDeliver"]) assert.ok(fn.includes(f), `quoteRelayTransfer must use ${f}`);
  // Destination and origin both come from the curated list, never from browser calldata.
  assert.doesNotMatch(server, /b\.txs|b\.data|body\.txs/);
  assert.match(route, /case "transfer":/);
  assert.match(client, /op: "transfer"/);
  for (const src of [server, client, route]) {
    const code = src.replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /privateKey|secretKey|mnemonic|seedPhrase|fromSecretKey|privateKeyToAccount|walletClient/i);
  }
});
