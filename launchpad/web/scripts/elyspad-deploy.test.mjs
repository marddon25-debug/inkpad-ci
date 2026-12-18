import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { create2Address, fill, manifest, mineHookSalt, needs, target } from "../lib/elysium/padDeploy.ts";

const plan = JSON.parse(readFileSync(new URL("../lib/generated/elyspadDeploy.json", import.meta.url), "utf8"));
const R = new URL("../../contracts/ops/pad-v3.2-elysium-2026-11-03/rehearsal-2026-11-03/", import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, R), "utf8"));
const FEE = "0xa6274c9b22C127143B201294EDdc51C344444444";

// the rehearsal's own transactions, in order (what the plan was generated from)
const raw = [];
for (const f of ["padv3", "v4venue", "quotes", "bundler", "swap"]) {
  if (f === "quotes") { const t = read("quotes-elysium-mainnet.tx.json"); raw.push({ to: t.to, data: t.input, created: null, type: "CALL" }); continue; }
  for (const t of read(`${f}-elysium-mainnet.json`).transactions) raw.push({ to: t.transaction.to, data: t.transaction.input, created: t.contractAddress, type: t.transactionType });
}
const rehearsal = { a: Object.fromEntries(raw.map((r, i) => [i, r.created]).filter(([, a]) => a)), locker: read("plan-elysium-mainnet.json").contracts.locker, fee: FEE };

test("the plan replays the rehearsal byte for byte (fee recipient 4444 everywhere)", () => {
  assert.equal(plan.steps.length, raw.length);
  assert.equal(plan.steps.length, 21);
  for (const s of plan.steps) {
    const r = raw[s.id];
    // the swap layer named the ops deployer as its fee recipient in the rehearsal (bug, fixed): the plan says 4444
    const want = (s.kind === "create2hook" ? "0x" + r.data.slice(2 + 64) : r.data).toLowerCase()
      .split("c80f546912cb17f3c3bcdb4da0dc6358e498fc72").join(FEE.slice(2).toLowerCase());
    assert.equal(fill(s.data, rehearsal), want, `step ${s.id} ${s.label}`);
    if (s.kind === "call") assert.equal(target(s, rehearsal).toLowerCase(), r.to.toLowerCase(), `target ${s.id}`);
  }
});

test("only the deployer-independent CREATE2 libraries are literal; nothing names the rehearsal sender", () => {
  for (const s of plan.steps) assert.ok(!s.data.includes("f39fd6e51aad88f6f4ce6ab8827279cfffb92266"), `step ${s.id}`);
  const libs = plan.steps.filter((s) => s.kind === "create2");
  assert.equal(libs.length, 2);
  for (const s of libs) assert.equal(create2Address(plan.create2, s.data.slice(0, 66), "0x" + s.data.slice(66)).toLowerCase(), s.expect);
});

test("a step refuses to run before the steps it depends on", () => {
  const pad3 = plan.steps[4]; // LaunchRouter needs the pad
  assert.deepEqual(needs(pad3.data), ["A3"]);
  assert.throws(() => fill(pad3.data, { a: {}, fee: FEE }), /A3 is not known yet/);
  assert.throws(() => target(plan.steps[7], { a: {}, fee: FEE }), /locker/);
});

test("the hook salt is mined for the CONNECTED wallet's venue and carries exactly the hook flags", () => {
  const hook = plan.steps.find((s) => s.kind === "create2hook");
  const k = { ...rehearsal, a: { ...rehearsal.a, 10: "0x1111111111111111111111111111111111111111" } };
  const init = fill(hook.data, k);
  const { salt, address } = mineHookSalt(plan.create2, init, Number(plan.hookFlags));
  assert.equal(create2Address(plan.create2, salt, init), address);
  assert.equal(parseInt(address.slice(-4), 16) & 0x3fff, 0x2044);
  // and the rehearsal's own mined salt satisfies the same rule for its venue
  const r = raw.find((x) => x.type === "CREATE2" && x.created && x.data.length > 2000 && parseInt(x.created.slice(-4), 16) % 0x4000 === 0x2044);
  assert.ok(r, "the rehearsal's hook carries the flags");
});

test("the manifest carries every address rewire-elysium.py requires", () => {
  const m = manifest(rehearsal, { platformSupply: "0x2222222222222222222222222222222222222222", fromBlock: 1, minCurveVirtualBase: plan.minCurveVirtualBase });
  for (const k of ["PAD_ELYSIUM_MAINNET_launchpad", "PAD_ELYSIUM_MAINNET_locker", "PAD_ELYSIUM_MAINNET_presaleVault", "PAD_ELYSIUM_MAINNET_padFeeRouter",
    "PAD_ELYSIUM_MAINNET_platformSupply", "V4VENUE_ELYSIUM_MAINNET", "BUNDLER_ELYSIUM_MAINNET", "SWAPROUTER_ELYSIUM_MAINNET", "QUOTER_ELYSIUM_MAINNET",
    "CAPPED_ELYSIUM_MAINNET", "PAD_ELYSIUM_MAINNET_fromBlock", "PAD_ELYSIUM_MAINNET_minCurveVirtualBase"]) {
    assert.match(m, new RegExp(`^${k}=\\S+$`, "m"), k);
  }
  assert.match(m, /^PAD_ELYSIUM_MAINNET_minCurveVirtualBase=12000000000000000000$/m);
});

test("the generated plan is current", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, [new URL("./gen-elyspad-deploy.mjs", import.meta.url).pathname, "--check"], { stdio: "pipe" });
});

test("the page reads each call step back by its position: the plan keeps that order", () => {
  const at = Object.fromEntries(plan.steps.filter((s) => s.kind === "call").map((s) => [s.id, s.label]));
  assert.deepEqual(at, {
    7: "Locker: community implementation", 8: "Pad: V3LP off (v3.2)", 11: "Venue: app fee router", 13: "Venue: fee hook",
    14: "Pad: router = venue", 15: "Pad: graduator = venue", 16: "Pad: WHYPE pairing + cap unit",
  });
  assert.equal(plan.steps[3].label, "Launchpad (pad v3.2)");
  assert.equal(plan.steps[12].kind, "create2hook");
});

// ---- runSteps against a fake Elysium: the page's Run all / Next step / reload paths ----
import { runSteps } from "../lib/elysium/padDeploy.ts";
const ME = "0x1234567890123456789012345678901234567890";
function fakeChain() {
  const code = new Set(); // addresses with code
  const calls = new Map(); // step id -> calldata seen
  const receipts = new Map();
  let n = 0;
  const sentLog = [];
  const io = {
    deployer: ME,
    saved: null,
    hasCode: async (a) => code.has(a.toLowerCase()),
    padInfo: async () => ({ locker: "0x00000000000000000000000000000000000000cc", admin: ME }),
    callDone: async (s) => calls.has(s.id),
    send: async (req) => {
      const hash = "0x" + (++n).toString(16).padStart(64, "0");
      sentLog.push({ id: io._current, req, hash });
      const s = plan.steps[io._current];
      let contractAddress = null;
      if (s.kind === "create") { contractAddress = "0x" + (0xa000 + io._current).toString(16).padStart(40, "0"); code.add(contractAddress); }
      else if (s.kind === "create2" || s.kind === "create2hook") code.add((s.kind === "create2" ? s.expect : io.saved.a[s.id]).toLowerCase());
      else calls.set(io._current, req.data);
      receipts.set(hash, { status: "success", contractAddress, blockNumber: 100n + BigInt(n) });
      return hash;
    },
    receipt: async (h) => receipts.get(h) ?? null,
    save: (st) => { io.saved = st; },
    onStep: (s) => { io._current = s.id; },
  };
  return { io, code, calls, receipts, sentLog };
}

test("Run all, fresh: every step in ONE pass; step 12 gets the app fee router created in step 10 of the same run (the A9 bug)", async () => {
  const { io, sentLog } = fakeChain();
  const st = await runSteps(plan, io, { a: {} });
  assert.equal(sentLog.length, 21);
  assert.deepEqual(sentLog.map((x) => x.id), plan.steps.map((s) => s.id));
  const a9 = st.a[9].slice(2).toLowerCase();
  assert.ok(sentLog[11].req.data.includes(a9), "venue.setFeeRouter carries A9");
  assert.equal(sentLog[11].req.to.toLowerCase(), st.a[10].toLowerCase());
  assert.ok(sentLog[7].req.to.endsWith("cc"), "step 8 goes to the pad's locker");
  assert.equal(parseInt(st.a[12].slice(-4), 16) & 0x3fff, 0x2044);
  assert.equal(st.fromBlock > 0, true);
  assert.equal(st.pending, undefined);
});

test("resume: A9 was mined in an earlier page load; Run all continues from step 11 without re-sending anything", async () => {
  const first = fakeChain();
  // first load: stops after step 10 (index 9) - as if the tab was closed there
  const mid = await runSteps(plan, first.io, { a: {} }, 10);
  assert.equal(first.sentLog.length, 10);
  assert.ok(mid.a[9]);
  // reload: a fresh page with the saved state and the same chain
  const before = first.sentLog.length;
  const st = await runSteps(plan, first.io, JSON.parse(JSON.stringify(first.io.saved)));
  const again = first.sentLog.slice(before);
  assert.deepEqual(again.map((x) => x.id), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.ok(again[1].req.data.includes(mid.a[9].slice(2).toLowerCase()));
  // 11 CREATE steps + the mined hook (the two CREATE2 libraries keep their fixed addresses)
  assert.equal(Object.keys(st.a).length, 12);
});

test("reload while a step was in flight: its hash is resolved from the receipt, never sent twice", async () => {
  const c = fakeChain();
  await runSteps(plan, c.io, { a: {} }, 9); // steps 1..9 done
  // step 10 (A9) sent, then the tab closed before the receipt was read
  c.io.onStep(plan.steps[9]);
  const hash = await c.io.send({ data: "0x" });
  const saved = { ...c.io.saved, pending: { id: 9, hash } };
  const sentBefore = c.sentLog.length;
  const st = await runSteps(plan, c.io, saved, 1);
  assert.ok(st.a[9], "A9 recovered from the receipt");
  assert.equal(c.sentLog[sentBefore].id, 10, "the next send is step 11, not step 10 again");
});

test("Next step sends exactly one; a pad owned by another wallet is refused", async () => {
  const c = fakeChain();
  await runSteps(plan, c.io, { a: {} }, 1);
  assert.equal(c.sentLog.length, 1);
  await runSteps(plan, c.io, c.io.saved, 4); // through the pad
  const other = { ...c.io, padInfo: async () => ({ locker: "0x00000000000000000000000000000000000000cc", admin: "0x9999999999999999999999999999999999999999" }) };
  await assert.rejects(runSteps(plan, other, c.io.saved), /admin is 0x9999/);
});

// ---- recoverState: the owner wallet's live 2026-11-03 state (v336 left duplicates; the pad at nonce 7 is the wired one) ----
import { recoverState } from "../lib/elysium/padDeploy.ts";
import { getContractAddress } from "viem";
test("recoverState continues the WIRED pad among duplicates and leaves only the swap layer to run", async () => {
  const D = "0xa6274c9b22C127143B201294EDdc51C344444444";
  const at = (n) => getContractAddress({ from: D, nonce: BigInt(n) });
  const size = { 0: 10732, 6: 18896, 7: 24408, 9: 5198, 10: 11571, 11: 3852, 12: 5198, 13: 11571, 14: 3852, 17: 8278, 18: 15779, 19: 5198, 20: 11571, 21: 8278, 22: 15779, 23: 5198, 24: 11571, 25: 8278, 27: 5198, 28: 11571, 35: 9266 };
  const pad = at(7), venue = at(22), fr = at(25), locker = "0xD925d8c163107eEDe6c2262256ba4313B8dCa872", hook = "0xfEaa124EcEEc7CaCE63f5d4c5601C1C66F8CE044";
  const reads = {
    [pad]: { admin: D, router: venue, vaultFactory: at(6), locker },
    [venue]: { feeRouter: fr, hook },
    [locker]: { communityImpl: at(11) },
    ...Object.fromEntries([10, 13, 20, 24, 28].map((n) => [at(n), { launchpad: pad }])),
    [at(35)]: { pad },
  };
  const io = {
    deployer: D,
    nonce: async () => 37,
    codeSize: async (a) => { for (const [n, s] of Object.entries(size)) if (at(Number(n)).toLowerCase() === a.toLowerCase()) return s; return 0; },
    readAddress: async (a, fn) => reads[a]?.[fn],
  };
  const r = await recoverState(plan, io);
  assert.equal(r.a[3], pad);
  assert.equal(r.a[10], venue);
  assert.equal(r.a[9], fr);
  assert.equal(r.a[12], hook);
  assert.equal(r.a[6], at(11));
  assert.equal(r.a[2], at(6));
  assert.equal(r.a[5], at(28), "the latest PresaleVault bound to the pad");
  assert.equal(r.a[17], at(35));
  assert.equal(r.a[18], undefined, "swap layer not deployed yet: those steps still run");
  assert.equal(r.a[19], undefined);
  assert.equal(r.a[20], undefined);
});
test("recoverState ignores a pad this wallet does not administer", async () => {
  const D = "0x1234567890123456789012345678901234567890";
  const p = getContractAddress({ from: D, nonce: 0n });
  const r = await recoverState(plan, { deployer: D, nonce: async () => 1, codeSize: async (a) => (a === p ? 24408 : 0), readAddress: async (_a, fn) => (fn === "admin" ? "0x9999999999999999999999999999999999999999" : undefined) });
  assert.deepEqual(r.a, {});
});

// ---- Uni stocks as Elysium pairing assets ----
import { ELYSIUM_STOCK_QUOTES, capUnit } from "../lib/elysium/stockQuotes.ts";
test("stock cap units follow cap-units.mjs's rule: each unit is $0.95-$4.75 of the stock, so the 100-unit floor is ~$100-475", () => {
  assert.equal(ELYSIUM_STOCK_QUOTES.length, 10);
  assert.equal(new Set(ELYSIUM_STOCK_QUOTES.map((q) => q.address.toLowerCase())).size, 10);
  for (const q of ELYSIUM_STOCK_QUOTES) {
    const u = capUnit(q.decimals, q.priceUsd);
    assert.ok(u > 0n, q.symbol);
    const usd = (Number(u) / 10 ** q.decimals) * q.priceUsd;
    assert.ok(usd >= 0.95 && usd < 4.76, `${q.symbol}: one unit is $${usd}`);
  }
  // the rule's own fixed points (WHYPE at $87.16 -> 0.02, matching the live pad's mcapUnitOf)
  assert.equal(capUnit(18, 87.16), 20_000_000_000_000_000n);
  assert.equal(capUnit(6, 1), 0n); // a $1 stable: whole units
  assert.equal(capUnit(18, 397.39), 5_000_000_000_000_000n);
});
test("USDC is offered as a stablecoin pair: 6 dp, whole-unit cap (a $1 asset)", async () => {
  const { ELYSIUM_STABLE_QUOTES } = await import("../lib/elysium/stockQuotes.ts");
  assert.deepEqual(ELYSIUM_STABLE_QUOTES.map((q) => [q.symbol, q.decimals]), [["USDC", 6]]);
  assert.equal(capUnit(6, 1), 0n);
});
