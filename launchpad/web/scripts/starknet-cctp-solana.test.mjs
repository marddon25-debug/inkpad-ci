// Starknet -> Solana over Circle CCTP V2 (lib/server/starknet/cctpOut.ts + bridgeOut.ts): Layerswap's Starknet -> Solana
// capacity measured 0.345077 USDC at 100 and 5000 STRK (2026-12-12), so Solana needed its own route. Circle's
// Forwarding Service mints on Solana (developers.circle.com/cctp supported chains: Forwarding Service yes for Solana;
// fee API 25 -> 5 ?forward=true answered), to the receiver's USDC token account (ATA), created by Circle when missing.
// Also the dry-route sentence that replaces "too large" when Layerswap's maximum is a few dollars.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { CairoByteArray } from "starknet";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { feeSchedule, forwardBudget, maxFeeFor, FORWARD_HOOK_DATA } = await import("../lib/cctp.ts");
const S = await import("../lib/solarc/solCctp.ts");
const E = await import("../lib/starknet/bridgeErrors.ts");
const { address, getAddressEncoder } = await import("@solana/kit");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const src = read("lib/server/starknet/cctpOut.ts");
const out = read("lib/server/starknet/bridgeOut.ts");

// Circle's live answers for Starknet (25) -> Solana (5), 2026-12-12.
const ROWS = [
  { finalityThreshold: 1000, minimumFee: 12, forwardFee: { low: 70808, med: 71700, high: 85015 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 70808, med: 71700, high: 85015 } },
];
const ROWS_SETUP = [
  { finalityThreshold: 1000, minimumFee: 12, forwardFee: { low: 114116, med: 115008, high: 128323 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 114116, med: 115008, high: 128323 } },
];

test("Solana lane: domain 5, forwarding offered both modes; a 5000-STRK-sized burn lands nearly whole (no $0.35 cap)", () => {
  assert.equal(S.SOLANA_CCTP_DOMAIN, 5);
  const s = feeSchedule(ROWS), su = feeSchedule(ROWS_SETUP);
  assert.equal(s.fastBps, 12);
  assert.ok(s.forward.fast && s.forward.standard, "forwarded both ways");
  const burn = 200_000_000n; // ~200 USDC (5000 STRK-ish)
  const fast = maxFeeFor(burn, 12) + forwardBudget(s.forward.fast);
  assert.ok(burn - fast > 199_000_000n, `${burn - fast}`);
  // opening the receiver's USDC account costs more delivery
  assert.ok(forwardBudget(su.forward.fast) > forwardBudget(s.forward.fast));
  assert.match(src, /includeRecipientSetup=true/);
  assert.match(src, /const key = `\$\{domain\}:\$\{setup \? 1 : 0\}`/, "the two prices are cached apart");
});

test("mint recipient is the wallet's USDC ATA (not the wallet), and the setup hook carries the wallet", async () => {
  const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const ata = await S.usdcAta(address(owner));
  assert.notEqual(ata, owner);
  const hook = S.forwardHookData(new Uint8Array(getAddressEncoder().encode(address(owner))));
  const bytes = Buffer.from(hook.slice(2), "hex");
  assert.equal(bytes.length, 65); // 24 name + 4 version + 4 length + 1 flag + 32 owner
  assert.equal(bytes.subarray(0, 32).toString("hex"), Buffer.from(FORWARD_HOOK_DATA.slice(2), "hex").subarray(0, 28).toString("hex") + "00000021");
  assert.equal(bytes[32], 1);
  assert.deepEqual(new Uint8Array(bytes.subarray(33)), new Uint8Array(getAddressEncoder().encode(address(owner))));
  // as a Cairo ByteArray: two full 31-byte words + a 3-byte pending word
  const felts = new CairoByteArray(Uint8Array.from(bytes)).toApiRequest().map((x) => BigInt(x));
  assert.equal(felts[0], 2n);
  assert.equal(felts[felts.length - 1], 3n);
  // the source wires it that way
  assert.match(src, /bytesBig\(solBytes\(await usdcAta\(address\(owner\)\)\)\)/);
  assert.match(src, /const mintRecipient = toSolana \? p\.solana!\.ata : evmRecipient\(p\.recipient\)/);
  assert.match(src, /toSolana && p\.solana!\.setup \? forwardHookFelts\(forwardHookData\(solBytes\(p\.recipient\)\)\) : forwardHookFelts\(\)/);
  assert.match(src, /\.\.\.u256\(mintRecipient\), hexFelt\(BigInt\(usdc\)\), \.\.\.u256\(0n\), \.\.\.u256\(p\.maxFee\)/, "no destination caller (forwarding refuses one)");
});

test("planner + builder: USDC to Solana gets the Circle routes; the send reads the ATA for sure, the quote never guesses low", () => {
  assert.match(src, /if \(type === "solana"\) return \{ \.\.\.SOLANA_OUT, solana: true \}/);
  assert.match(out, /const cctpLane = p\.destToken === "USDC" \? cctpDest : null/);
  assert.match(out, /const lane = p\.destToken === "USDC" \? cctpOutDest\(p\.net\.type, p\.net\.chainId\) : null/);
  assert.match(out, /setup: await solanaSetup\(lane, p\.destAddress, true\)/);
  assert.match(out, /if \(has === null && strict\) throw bad\("couldn't read the Solana wallet right now - try again", 503\)/);
  assert.match(out, /return has !== true;/, "unknown at quote time prices the account setup in");
  // SOL / USDT on Solana: chained on the same USDC routes (Circle or Layerswap), then Jupiter in the user's Solana wallet
  assert.match(out, /const firsts = \(await planOut\(\{ \.\.\.r, destToken: "USDC" \}, \{ refuel, noChain: true \}\)\)\.routes\.slice\(0, 2\)/);
  assert.match(out, /p\.net\.type === "solana" \|\| \(p\.net\.type === "evm"/);
});

test("delivered only once Circle's mint is confirmed on Solana", () => {
  assert.match(src, /if \(head\.destinationDomain === SOLANA_CCTP_DOMAIN\) return solanaOutStatus\(m\.forwardTxHash, m\.forwardState\)/);
  assert.match(src, /const ok = sig \? await solanaLanded\(sig\) : null;\n  if \(ok === true\) return \{ status: "completed", txs \}/);
  assert.match(read("lib/server/starknet/bridge.ts"), /export async function solanaLanded\(sig: string\)/);
  assert.match(read("components/starknet/BridgeOut.tsx"), /job\.status === "mint_needed" && !job\.mint && job\.fail &&/);
});

test("dry Layerswap route: a maximum under $5 reads as out of liquidity, with what works instead", () => {
  assert.equal(E.lsDry(0.345077), true);
  assert.equal(E.lsDry(4.99), true);
  assert.equal(E.lsDry(5), false);
  assert.equal(E.lsDry(58736), false);
  assert.equal(E.lsDry(undefined), false);
  assert.equal(E.lsDry(NaN), false);
  assert.equal(E.lsDryAlt("SOL", "Solana", true), "USDC on Solana");
  assert.equal(E.lsDryAlt("USDC", "Solana", true), "another chain, like Base or Arbitrum");
  assert.equal(E.lsDryAlt("SOL", "Tron", false), "another chain, like Base or Arbitrum");
  const m = E.lsDryMessage("0.345077 USDC", "USDC on Solana");
  assert.deepEqual(E.bridgeErrorKey(m), { key: "Layerswap can't take this route right now (it can move at most {max}). Try {alt}.", vars: { max: "0.345077 USDC", alt: "USDC on Solana" } });
  const t = (en, vars) => en.replace(/\{(\w+)\}/g, (x, k) => (vars && k in vars ? String(vars[k]) : x));
  assert.equal(E.bridgeErrorText(t, "bridge: " + m), "Layerswap can't take this route right now (it can move at most 0.345077 USDC). Try USDC on Solana.");
  // the plain sentence still maps when the maximum is real
  assert.equal(E.bridgeErrorKey("too large to bridge in one go - the maximum is 58736 USDC")?.key, "Too large to bridge in one go: the maximum is {max} {token}.");
  // the planner says it only when EVERY limit is a dry maximum, valued in dollars
  assert.match(out, /lims\.every\(\(e\) => e\.code !== "LESS_THAN_MIN_ERROR" && lsDry\(\(e as \{ limitUsd\?: number \}\)\.limitUsd\)\)/);
  assert.match(out, /Object\.assign\(x, \{ limitUsd: lim \* unit, limitText: `\$\{lim\} \$\{c\.src\.symbol\}` \}\)/);
  assert.match(out, /throw Object\.assign\(bad\(lsDryMessage\(dry\.limitText, lsDryAlt\(p\.destToken, p\.net\.display, !!cctpDest\)\), 503\)/);
  for (const s of [m, ...Object.values(E.BRIDGE_ERROR_KEYS)]) assert.doesNotMatch(s, /UniPad|Launchy|\p{Extended_Pictographic}/u);
});
