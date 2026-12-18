// SOLANA SENDS ON A LOCAL VALIDATOR (opt-in: SOL_LOCAL=1; needs solana-test-validator + a mainnet read to clone the USDC
// mint). The REAL send code the /tools Multisender runs from a derived Solana wallet (lib/client/bulk.ts solKeySolSend,
// solKeyUsdcSend, solKeyTokenSend) against `solana-test-validator`, from a throwaway seed made here. Every Solana JSON-RPC
// POST goes to the local validator; nothing else leaves (the only outside read is the validator's own --clone of the
// mainnet USDC mint at start). The sender's USDC account is preloaded with --account (a 165-byte SPL token account).
//   SOL_LOCAL=1 node --test --test-force-exit scripts/sol-sends-local.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { toHex } from "viem";
import { generatePrivateKey } from "viem/accounts";

const skip = process.env.SOL_LOCAL === "1" ? false : "set SOL_LOCAL=1 (runs solana-test-validator)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const VALIDATOR = `${process.env.HOME}/.local/share/solana/install/active_release/bin/solana-test-validator`;
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const origFetch = globalThis.fetch;
let proc, RPC, dir, K, B, S, mid;
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
async function rpc(method, params = []) {
  const r = await origFetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
async function ata(owner, mint = USDC_MINT) {
  const [a] = await K.getProgramDerivedAddress({ programAddress: K.address(ATA_PROGRAM), seeds: [K.getAddressEncoder().encode(K.address(owner)), K.getAddressEncoder().encode(K.address(TOKEN_PROGRAM)), K.getAddressEncoder().encode(K.address(mint))] });
  return a;
}
const tokenBal = async (owner) => { try { return BigInt((await rpc("getTokenAccountBalance", [await ata(owner), { commitment: "confirmed" }])).value.amount); } catch { return 0n; } };
const lamports = async (a) => BigInt((await rpc("getBalance", [a, { commitment: "confirmed" }])).value);
const freshOwner = async () => K.getAddressFromPublicKey((await K.generateKeyPair()).publicKey);

/** An initialized SPL token account (165 bytes) holding `amount` of `mint` for `owner`. */
function tokenAccountData(mint, owner, amount) {
  const b = Buffer.alloc(165);
  Buffer.from(K.getAddressEncoder().encode(K.address(mint))).copy(b, 0);
  Buffer.from(K.getAddressEncoder().encode(K.address(owner))).copy(b, 32);
  b.writeBigUInt64LE(amount, 64);
  b[108] = 1; // state: initialized (delegate COption at 72..107 = none)
  return b.toString("base64");
}

before(async () => {
  if (skip) return;
  K = await import("@solana/kit");
  S = await import("../lib/client/solarc.ts");
  B = await import("../lib/client/bulk.ts");
  mid = await S.midWallet(toHex(generatePrivateKey()), 0);
  dir = mkdtempSync(path.join(tmpdir(), "sol-local-"));
  const senderAta = await ata(mid.address);
  const acctFile = path.join(dir, "sender-usdc.json");
  writeFileSync(acctFile, JSON.stringify({ pubkey: senderAta, account: { lamports: 2_039_280, data: [tokenAccountData(USDC_MINT, mid.address, 50_000_000n), "base64"], owner: TOKEN_PROGRAM, executable: false, rentEpoch: 0, space: 165 } }));
  const port = await freePort(), faucet = await freePort(), gossip = await freePort();
  const dyn = 20000 + Math.floor(Math.random() * 30000); // a 25-port range for the validator's TPU/TVU sockets (8000+ may be taken)
  RPC = `http://127.0.0.1:${port}`;
  proc = spawn(VALIDATOR, ["--reset", "--quiet", "--ledger", path.join(dir, "ledger"), "--rpc-port", String(port), "--faucet-port", String(faucet), "--gossip-port", String(gossip), "--dynamic-port-range", `${dyn}-${dyn + 25}`,
    "--url", "https://api.mainnet-beta.solana.com", "--clone", USDC_MINT, "--account", senderAta, acctFile], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await rpc("getHealth"); break; } catch { if (i > 240) throw new Error("validator did not start"); await new Promise((r) => setTimeout(r, 500)); } }
  // every Solana JSON-RPC (publicnode in node, the site's /api/sol-rpc in a browser) goes to the local validator
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if (/solana|sol-rpc/i.test(url) && body.includes('"jsonrpc"')) return origFetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body });
    return new Response(JSON.stringify({ error: "offline in this test" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const sig = await rpc("requestAirdrop", [mid.address, 2_000_000_000]);
  for (let i = 0; i < 60; i++) { const st = (await rpc("getSignatureStatuses", [[sig]])).value[0]; if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break; await new Promise((r) => setTimeout(r, 500)); }
  assert.equal(await tokenBal(mid.address), 50_000_000n, "the preloaded USDC account did not load");
});
after(() => { globalThis.fetch = origFetch; proc?.kill(); if (dir) rmSync(dir, { recursive: true, force: true }); });

test("SOL from a derived wallet to a fresh address: exact lamports arrive", { skip, timeout: 120_000 }, async () => {
  const to = await freshOwner();
  await B.solKeySolSend(mid, to, 5_000_000n);
  assert.equal(await lamports(to), 5_000_000n);
});

test("USDC from a derived wallet: the recipient's USDC account is created and gets the exact amount", { skip, timeout: 120_000 }, async () => {
  const a = await freshOwner(), b = await freshOwner();
  const before = await tokenBal(mid.address);
  await B.solKeyUsdcSend(mid, a, 1_250_000n);
  await B.solKeyTokenSend(mid, b, { mint: USDC_MINT, program: TOKEN_PROGRAM, decimals: 6 }, 2_000_000n);
  assert.equal(await tokenBal(a), 1_250_000n);
  assert.equal(await tokenBal(b), 2_000_000n);
  assert.equal(await tokenBal(mid.address), before - 3_250_000n);
  // a second send to an existing account (idempotent account creation must not fail)
  await B.solKeyUsdcSend(mid, a, 750_000n);
  assert.equal(await tokenBal(a), 2_000_000n);
});
