// Starknet -> EVM over Circle CCTP V2 (lib/server/starknet/cctpOut.ts): the fee math the quote and the burn share,
// Circle's forwarding hook as a Cairo ByteArray, and the static guarantees (no destination caller, landed-only
// delivery, route ranking, the API's cctp:<hash> status).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CairoByteArray } from "starknet";
import { FORWARD_HOOK_DATA, feeSchedule, forwardBudget, maxFeeFor } from "../lib/cctp.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const src = read("lib/server/starknet/cctpOut.ts");
const out = read("lib/server/starknet/bridgeOut.ts");

// Circle's live answer for Starknet -> Ethereum (2026-12-06).
const ROWS = [
  { finalityThreshold: 1000, minimumFee: 12, forwardFee: { low: 453090, med: 627175, high: 801261 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 453090, med: 627175, high: 801261 } },
];

test("fee split: maxFee = Circle's fast fee + delivery budget, receive = burn - maxFee", () => {
  const s = feeSchedule(ROWS);
  assert.equal(s.fastBps, 12);
  const burn = 100_000_000n; // 100 USDC
  const fast = maxFeeFor(burn, 12) + forwardBudget(s.forward.fast);
  assert.equal(maxFeeFor(burn, 12), 120_001n);
  assert.equal(forwardBudget(s.forward.fast), 881_388n); // high + 10%, rounded up
  assert.equal(burn - fast, 98_998_611n);
  assert.equal(maxFeeFor(burn, 0), 0n); // standard: no protocol fee, delivery only
});

test("forwarding hook encodes as a ByteArray of the exact 32 bytes", () => {
  const bytes = Uint8Array.from(Buffer.from(FORWARD_HOOK_DATA.slice(2), "hex"));
  assert.equal(bytes.length, 32);
  const felts = new CairoByteArray(bytes).toApiRequest().map((x) => BigInt(x));
  // [1 full 31-byte word, word, pending_word (1 byte), pending_len 1]
  assert.equal(felts[0], 1n);
  assert.equal(felts[1], BigInt("0x" + Buffer.from(bytes.subarray(0, 31)).toString("hex")));
  assert.equal(felts[2], BigInt(bytes[31]));
  assert.equal(felts[3], 1n);
  assert.match(src, /forwardHookFelts\(\)/);
});

test("burn calldata: hooked deposit, destination caller 0, our own values only", () => {
  assert.match(src, /entry_point: "deposit_for_burn_with_hook"/);
  assert.match(src, /\.\.\.u256\(0n\), \.\.\.u256\(p\.maxFee\), hexFelt\(FINALITY\[p\.mode\]\)/); // forwarding refuses a destination caller
  assert.match(src, /0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a/); // TokenMessengerMinterV2 on Starknet
  assert.match(src, /entry_point: "approve"/);
  assert.match(src, /if \(bps === null \|\| !fwd\) return null/); // no forwarding offered = not offered at all
});

test("delivered only once Circle's mint is landed on the destination", () => {
  // The receipt is read over several endpoints (lib/server/starknet/bridgeRpc.ts, 2026-12-08).
  assert.match(src, /evmReceiptOk\(evmRpcs\(lane\.rpc, lane\.id\), hash\)/);
  assert.match(read("lib/server/starknet/bridgeRpc.ts"), /eth_getTransactionReceipt/);
  assert.match(src, /if \(ok === true\) return \{ status: "completed"/);
  assert.doesNotMatch(src, /phase === "delivered"\) return \{ status: "completed"/); // never on Circle's word alone
});

test("planner + builder: CCTP routes for USDC to EVM, ranked, sent back as via", () => {
  assert.match(out, /cctpOutDest\(p\.net\.type, p\.net\.chainId\)/);
  assert.match(out, /via === "cctp-fast" \|\| via === "cctp-standard"/);
  assert.match(out, /return rankInto\(rs\.map/, "ranked on net received (lib/starknet/bridgeRank.ts)");
  assert.match(out, /charged by Circle/);
  const route = read("app/api/starknet/bridge/route.ts");
  assert.match(route, /id\.startsWith\("cctp:"\) \? await cctpOutStatus/);
  const eng = read("components/starknet/bridgeOutEngine.ts");
  assert.match(eng, /via: route\.viaKey \?\? route\.bridgeToken/);
  assert.match(eng, /made\.id === "cctp" \? `cctp:\$\{hash\}`/);
});

test("Circle refuses delivery: mint_needed with the attested message; done only once the nonce is used on the destination", () => {
  assert.match(src, /if \(await nonceUsed\(lane, head\.nonce\)\) return \{ status: "completed"/);
  assert.match(src, /return \{ status: "mint_needed", txs, fail: .*mint: \{ chainId: lane\.id/);
  assert.match(src, /if \(head\.sourceDomain !== STARKNET_DOMAIN\) throw bad/);
  const ui = read("components/starknet/BridgeOut.tsx");
  assert.match(ui, /job\.status === "mint_needed" && job\.mint && <SelfMint/);
  assert.match(ui, /functionName: "receiveMessage", args: \[mint\.message as Hex, mint\.attestation as Hex\]/);
  const eng = read("components/starknet/bridgeOutEngine.ts");
  assert.match(eng, /fail: s\.fail, mint: s\.mint \}/);
  assert.doesNotMatch(eng, /FAILED = new Set\(\[[^\]]*mint_needed/); // keeps polling until the mint lands
});
