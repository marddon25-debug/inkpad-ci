// Audit round 6 (2026-11-11) fixes, pinned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/bulk/chains.ts");
const R = await import("../lib/bulk/route.ts");
const evm = (n) => `0x${n.toString(16).padStart(40, "0")}`;

test("'Split a total' delivers exactly the total for every shape (r6-tools-1: 100 senders -> 50 sent 2x)", () => {
  const arc = C.bulkChain("arc"), base = C.bulkChain("bas");
  const total = 100_000_000n;
  for (const [ns, nr] of [[100, 50], [50, 100], [10, 10], [7, 3]]) {
    const senders = Array.from({ length: ns }, (_, i) => evm(0x1000 + i));
    const recipients = Array.from({ length: nr }, (_, i) => evm(0x9000 + i));
    const shape = nr === 1 ? "many-one" : "many-many";
    const per = total / BigInt(R.transferCount(shape, ns, nr));
    const plan = R.planRoute({ from: arc, to: base, senders, recipients, sizing: { kind: "same", amount: per }, oneSender: false });
    const sent = plan.legs.reduce((s, l) => s + l.deliver, 0n);
    assert.equal(plan.legs.length, R.transferCount(shape, ns, nr), `${ns}->${nr} leg count`);
    assert.ok(sent <= total && total - sent < BigInt(plan.legs.length), `${ns}->${nr}: sent ${sent} of ${total}`); // only integer-division dust
  }
});

test("on-chain message reader: text reads as text, contract calldata is 'no message' (r6-tools-3)", async () => {
  const { messageText } = await import("../lib/client/tools/actions.ts");
  const { toHex } = await import("viem");
  assert.equal(messageText(toHex("gm. Saw your wallet, let's talk.")), "gm. Saw your wallet, let's talk.");
  assert.equal(messageText(toHex("héllo ✓ 世界\nline 2")), "héllo ✓ 世界\nline 2");
  // a Universal Router execute(...) call
  assert.equal(messageText("0x3593564c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a0"), null);
  assert.equal(messageText("0x"), null);
  assert.equal(messageText("0xa9059cbb000000000000000000000000c0ffee7700000000000000000000000000000000"), null);
});

test("Arc USDC allowance override: slot 10 mapping[owner][spender] (bundle sizing for a fresh wallet, r6 fork run)", async () => {
  const A = await import("../lib/arcUsdcAllowance.ts");
  const o = A.usdcAllowanceOverride("0x1111111111111111111111111111111111111234", "0x3eC3D0b5d30611F8BDB918c4c15A9F978C8360e1");
  assert.equal(o.length, 1);
  assert.equal(o[0].address, "0x3600000000000000000000000000000000000000");
  // = cast index address <spender> (cast index address <owner> 10)
  assert.equal(o[0].stateDiff[0].slot, "0x8fd0ecf7168bca0188e7d5addfccfdbc028a78ae475703b12bc95adae12ed17f");
  assert.equal(o[0].stateDiff[0].value, `0x${"f".repeat(64)}`);
});

test("the bundle's slow (no-simulator) buy passes null as exactOutRouter, the quote after it", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../lib/client/arcWalletBundle.ts", import.meta.url), "utf8");
  // signature: burnerBuy(secret, who, token, buyUsdc, venue, router, slipBps, exactOutRouter, quote). The fork run
  // (scripts/arc-bundle-fork.test.mjs, ARC_FORK=1) proves it end to end; this pins the call shape without a network.
  assert.match(src, /async function burnerBuy\(secret: Hex, who: Address, token: Address, buyUsdc: bigint, venue: Address, router: Address \| null, slipBps: bigint, exactOutRouter: Address \| null = null, quote: Address = USDC\)/);
  for (const call of src.match(/burnerBuy\([^)]*\)/g).filter((c) => !c.includes("secret: Hex"))) {
    const args = call.slice(10, -1).split(",").map((a) => a.trim());
    if (args.length >= 9) assert.notEqual(args[7], "v.quote", call);
    if (args.length === 8) assert.ok(!/quote/i.test(args[7]), `quote passed as exactOutRouter: ${call}`);
  }
  assert.match(src, /usdcAllowanceOverride\(who, router \?\? venue\)/);
});
