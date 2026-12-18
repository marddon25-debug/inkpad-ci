// StarkTools launch tools (2026-12-13, launchpad/docs/launch-tools-feasibility.md): the external Ekubo pad's launch
// calls (lib/starknet/extLaunch.ts) against a real mainnet launch, the opening-buy split under the pool's 2% per-swap
// cap, the browser's second lock on the calls, the dry-run parsing, and the shared split helper. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
import { createRequire } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const X = await import("../lib/starknet/extLaunch.ts");
const T = await import("../lib/starknet/padLaunchTool.ts");
const C = await import("../lib/starknet/starktools/catalog.ts");
const { hash } = createRequire(import.meta.url)("starknet");
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("token address = deploy(salt, class, ctor) from the factory (real launch, tx 0x10efc50d…ab72)", () => {
  const owner = "0x8499754915f15461e92667aa84dd88c67183d4178bfe24d9b51c5309ef22fb";
  const ctor = [owner, X.EXT.factory, X.shortString("Birch Harbor"), X.shortString("BRCH"), "0x33b2e3c9fd0803ce8000000", "0x0"];
  const a = hash.calculateContractAddressFromHash("0x287034ba49fe19cdebeb3e1998ce978d5d304be201d62bc182d4eec0c008f7", "0x6000107f1e05731f8d97fb547c9f96b4f393f5ba34b95b4d1b4828bdc74be93", ctor, X.EXT.factory);
  assert.equal(BigInt(a), 0x3a2b4789f889446d23335a055c8e91fb8b68edf514e018fef5add1ee96c1187n);
  assert.equal(X.shortString("Birch Harbor"), "0x426972636820486172626f72");
  assert.equal(BigInt(X.TRANSFER_SELECTOR), BigInt(hash.getSelectorFromName("Transfer")));
});

test("names: short strings only, tickers plain", () => {
  assert.equal(X.shortString("a".repeat(32)), null);
  assert.equal(X.shortString("emoji 🚀"), null);
  assert.equal(X.nameError(""), "Add a name.");
  assert.equal(X.tickerError("AB CD") !== "", true);
  assert.equal(X.tickerError("DOGE"), "");
});

test("opening price: $5,000 market cap from the factory's own fee price (mainnet read 2026-12-13)", () => {
  const usd = X.strkUsdOf(38965279597961434000n, 1_500_000n);
  assert.ok(Math.abs(usd - 0.0384958) < 1e-6);
  const t = X.startTick(usd);
  assert.equal(t.negative, true);
  assert.ok(Math.abs(t.mag - 8_948_871) <= 1, String(t.mag)); // the planner's value, dry-run on mainnet
  assert.ok(Math.abs(t.priceStrk * 1e9 * usd - 5000) < 1);
});

test("legs: even split, each under the cap estimate, nothing lost", () => {
  const p = X.startTick(0.0384958).priceStrk;
  const legs = X.planLegs(15_000n * 10n ** 18n, ["0x111", "0x222", "0x333"], p);
  assert.equal(legs.reduce((a, l) => a + l.strkRaw, 0n), 15_000n * 10n ** 18n);
  for (const l of legs) assert.ok(X.pctOfSupply(l.estTokensRaw) <= X.EXT.legBps / 100 + 1e-9);
  // dry run on mainnet 2026-12-13: these 7 legs passed, one 4,000 STRK leg reverted "launch buy cap exceeded"
  assert.equal(legs.length, 7);
  assert.deepEqual([...new Set(legs.map((l) => l.to))], ["0x111", "0x222", "0x333"]);
  assert.deepEqual(X.planLegs(0n, ["0x1"], p), []);
  assert.throws(() => X.planLegs(10n ** 30n, ["0x1"], p), /more than 25 buys/);
  // 25 wallets x 1 buy each fits; 26 wallets cannot
  assert.equal(X.planLegs(2500n * 10n ** 18n, Array.from({ length: 25 }, (_, i) => "0x" + (i + 1).toString(16)), p).length, 25);
  assert.throws(() => X.planLegs(2600n * 10n ** 18n, Array.from({ length: 26 }, (_, i) => "0x" + (i + 1).toString(16)), p), /more than 25 buys/);
  assert.equal(X.MAX_WALLETS, 25);
});

test("calls: the pad's own launch values, buys to each wallet, allowance cleared", () => {
  const token = "0x3a2b4789f889446d23335a055c8e91fb8b68edf514e018fef5add1ee96c1187";
  const legs = [{ to: "0x111", strkRaw: 10n ** 20n, estTokensRaw: 1n, minOutRaw: 5n }];
  const calls = X.extLaunchCalls({ creator: "0xabc", name: "Test", symbol: "tst", salt: "0x5", token, feeRaw: 1000n, tick: { mag: 8948871, negative: true }, legs });
  assert.deepEqual(calls.map((c) => c.entry_point), ["approve", "create_memecoin", "transfer", "register_token", "launch_on_ekubo", "transfer", "swap", "clear_minimum_to_recipient", "approve"]);
  assert.equal(BigInt(calls[0].calldata[1]), 1050n); // fee + 5%
  assert.equal(BigInt(calls[1].calldata[2]), BigInt(X.shortString("TST")));
  const l = calls[4].calldata.map((x) => BigInt(x));
  // token, STRK, quote 0, lp = supply, 900 s, creator-buy 0, 1% fee, 20000 spacing, tick, negative, bound
  assert.deepEqual(l, [BigInt(token), BigInt(X.EXT.strk), 0n, 0n, X.EXT.supply, 0n, 900n, 0n, X.EXT.fee, 20000n, 8948871n, 1n, 88712960n]);
  assert.equal(BigInt(calls[7].calldata[1]), 5n);
  assert.equal(BigInt(calls[7].calldata[3]), 0x111n); // straight to the wallet
  assert.equal(BigInt(calls[8].calldata[1]), 0n);
  assert.equal(X.callsAllowed(calls, token), true);
  const fee = { contract_address: X.EXT.strk, entry_point: "transfer", calldata: ["0xfee", "0x1", "0x0"] };
  assert.equal(X.callsAllowed([...calls, fee], token, "0xfee"), true);
  assert.equal(X.callsAllowed([...calls, fee], token, null), false);
  assert.equal(X.callsAllowed([...calls, { ...calls[0], calldata: ["0xbad", "0x1", "0x0"] }], token), false); // approve elsewhere
  assert.equal(X.callsAllowed([...calls, { contract_address: token, entry_point: "transfer", calldata: ["0xbad", "0x1", "0x0"] }], token), false);
  assert.equal(X.callsAllowed([], token), false);
});

test("dry-run parsing: each leg's own Transfer, in order (data-layout tokens)", () => {
  const tok = "0x99";
  const CORE = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e"; // Ekubo router: pays each wallet
  const ev = (to, amt, from = CORE) => ({ from: tok, keys: [X.TRANSFER_SELECTOR], data: [from, to, "0x" + amt.toString(16), "0x0"] });
  // the mint and the registry round trip also pay the creator: never read as a buy
  const got = X.receivedInOrder([ev("0x111", 10n ** 27n, "0x0"), ev("0x111", 1n, "0x64bdb4"), ev("0x199", 5n, "0x5dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b"), ev("0x111", 7n), { from: "0x1", keys: [X.TRANSFER_SELECTOR], data: [] }, ev("0x222", 8n), ev("0x111", 9n)], tok);
  assert.deepEqual(X.exactOuts([{ to: "0x111" }, { to: "0x222" }], got), [7n, 8n]);
  assert.deepEqual(X.exactOuts([{ to: "0x111" }, { to: "0x111" }], got), [7n, 9n]);
  assert.equal(X.exactOuts([{ to: "0x333" }], got), null);
});

test("evenSplit / sameWallet", () => {
  const s = T.evenSplit("10", ["0x1", "0x2", "0x3"]);
  assert.deepEqual(s.map((x) => x.strk), ["3.333333333333333333", "3.333333333333333333", "3.333333333333333334"]);
  assert.equal(T.evenSplit("0", ["0x1"]), null);
  assert.equal(T.evenSplit("abc", ["0x1"]), null);
  assert.equal(T.evenSplit("1", []), null);
  assert.equal(T.sameWallet("0x01", "0x1"), true);
  assert.equal(T.sameWallet("0x1", null), false);
});

test("hub: both launch tools defined (behind their flag), neutral names, no keys asked, the second lock before signing", () => {
  assert.deepEqual(C.LAUNCH_TOOLS.map((t) => t.id), ["vanity", "launch-pad", "launch-ext"], "the vanity tool sits with the launch tools, behind the same flag");
  for (const f of ["components/starknet/starktools/ExtLaunchTool.tsx", "components/starknet/starktools/PadLaunchTool.tsx"]) {
    const visible = read(f).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(visible, /UniPad|Launchy|Elysium/, f);
    assert.doesNotMatch(visible, /privateKey|mnemonic|secretKey/, f);
    assert.doesNotMatch(visible, /\p{Extended_Pictographic}/u, f);
    assert.match(visible, /waitStarknetTx/, f); // done only after the receipt
  }
  assert.match(read("components/starknet/starktools/ExtLaunchTool.tsx"), /if \(!callsAllowed\(plan\.calls, plan\.token, plan\.appFee\?\.to\)\)/);
  assert.match(read("app/api/starknet/ext-launch/route.ts"), /rateLimit\(/);
});

test("launch records: merge, store, state (never reads unread as zero)", async () => {
  const R = await import("../lib/starknet/launchRecords.ts");
  const w = R.walletsOf([{ to: "0x1", tokens: "10" }, { to: "0x01", tokens: "5" }, { to: "0x2", tokens: "7" }]);
  assert.deepEqual(w, [{ to: "0x1", bought: "15" }, { to: "0x2", bought: "7" }]);
  const rec = { token: "0xabc", symbol: "T", name: "T", kind: "ext", creator: "0x9", tx: "0x1", at: 1, decimals: 18, wallets: [...w, { to: "0x3", bought: "4" }, { to: "0x4", bought: "4" }] };
  const list = R.addRecord(R.addRecord([], rec), { ...rec, at: 2 });
  assert.equal(list.length, 1); assert.equal(list[0].at, 2);
  assert.deepEqual(R.readRecords("not json"), []);
  assert.equal(R.readRecords(JSON.stringify([rec, { token: 1 }])).length, 1);
  assert.equal(R.recordsFor(list, "0x09", "ext").length, 1);
  assert.equal(R.recordsFor(list, "0x09", "pad").length, 0);
  assert.equal(R.recordsFor(list, null, "ext").length, 0);
  const s = R.launchState(rec, [15n, 3n, 0n, null]);
  assert.deepEqual(s.rows.map((r) => r.status), ["holding", "some sold", "all sold", "unread"]);
  assert.equal(s.heldRaw, 18n); assert.equal(s.unread, 1);
  assert.equal(R.launchState(rec, [20n, 7n, 4n, 4n]).rows[0].status, "added");
  assert.match(R.walletsCsv(s, 0), /^wallet,bought,now\n0x1,15,15\n.*\n0x4,4,\n$/s);
  let many = []; for (let i = 0; i < 40; i++) many = R.addRecord(many, { ...rec, token: "0x" + (i + 1).toString(16) });
  assert.equal(many.length, R.MAX_RECORDS);
});

test("launch tools are flag-gated, off by default", async () => {
  const { readFileSync } = await import("node:fs");
  const r = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  assert.match(r("lib/starknet/starktools/flag.ts"), /STARKTOOLS_LAUNCH = process\.env\.NEXT_PUBLIC_STARKTOOLS_LAUNCH === "1"/);
  assert.match(r("app/api/starknet/ext-launch/route.ts"), /if \(!STARKTOOLS_LAUNCH\) return NextResponse\.json\(\{ error: "not found" \}, \{ status: 404 \}\)/);
  assert.match(r("components/starknet/starktools/StarkToolsHub.tsx"), /STARKTOOLS_LAUNCH && active\.tool === "launch-pad"/);
  assert.match(r("components/starknet/starktools/StarkToolsHub.tsx"), /STARKTOOLS_LAUNCH && active\.tool === "launch-ext"/);
  const C = await import("../lib/starknet/starktools/catalog.ts");
  if (process.env.NEXT_PUBLIC_STARKTOOLS_LAUNCH !== "1") {
    assert.equal(C.STARK_TOOLS.some((t) => t.id.startsWith("launch-")), false);
    assert.equal(C.starkToolById("launch-ext"), null);
  }
  for (const t of C.LAUNCH_TOOLS) assert.doesNotMatch(`${t.name} ${t.desc} ${t.cost}`, /launchy/i);
});
