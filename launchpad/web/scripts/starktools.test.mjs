// StarkTools (/starknet/tools): the planning and validation logic of the hub and its three new tools (balance checker,
// approvals + revoke, holder snapshot), the copy rules, the flag gate, and what STARKPad's sign policy does with every
// call list the approvals tool builds. Throwaway addresses; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

process.env.NEXT_PUBLIC_STARKPAD_ROUTER = "0x0888";
process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK = "0x0999";
const A = await import("../lib/starknet/starktools/addresses.ts");
const M = await import("../lib/starknet/starktools/multicall.ts");
const B = await import("../lib/starknet/starktools/balances.ts");
const AP = await import("../lib/starknet/starktools/approvals.ts");
const S = await import("../lib/starknet/starktools/snapshot.ts");
const C = await import("../lib/starknet/starktools/catalog.ts");
const P = await import("../lib/starknet/signPolicy.ts");
const VP = await import("../lib/client/virtualSignPolicy.ts");
const BS = await import("../lib/starknet/bulkSend.ts");
const { hash } = await import("starknet");

const addr = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const ME = addr(0xabc123);

test("selectors are the real ones", () => {
  assert.equal(BigInt(M.SEL_BALANCE_OF), BigInt(hash.getSelectorFromName("balance_of")));
  assert.equal(BigInt(M.SEL_ALLOWANCE), BigInt(hash.getSelectorFromName("allowance")));
});

test("address lists: header, repeats, bad lines, limits", () => {
  const r = A.parseAddressList(`address,amount\n0x1,5\n0x01\n\n# note\nnope\n0x${"f".repeat(64)}\n0x2`, { amounts: true });
  assert.deepEqual(r.addresses, [addr(1), addr(2)]);
  assert.deepEqual(r.amounts, ["5", ""]);
  assert.equal(r.duplicates, 1);
  assert.deepEqual(r.bad.map((b) => b.line), [6, 7]); // "nope" and an address >= 2^251
  assert.equal(r.refused, undefined);
  const many = Array.from({ length: 501 }, (_, i) => addr(i + 1)).join("\n");
  assert.match(A.parseAddressList(many).refused, /At most 500/);
  assert.equal(A.parseAddressList(many, { max: 600 }).addresses.length, 501);
});

test("address lists never take keys or phrases", () => {
  assert.match(A.parseAddressList("address,privateKey\n0x1,0x2").refused, /key/);
  assert.match(A.parseAddressList("wallet;seed\n0x1;abc").refused, /key|phrase/);
  assert.match(A.parseAddressList("privateKey=0x123 account=0x456").refused, /private key/);
  assert.match(A.parseAddressList("abandon ability able about above absent absorb abstract absurd abuse access accident").refused, /recovery phrase/);
  assert.equal(A.parseAddressList("0x1\n0x2").refused, undefined);
});

test("exact decimals both ways, CSV cells safe", () => {
  assert.equal(A.rawToDec(1500000000000000000n, 18), "1.5");
  assert.equal(A.rawToDec(0n, 6), "0");
  assert.equal(A.rawToDec(123n, 0), "123");
  assert.equal(A.decToRaw("1.5", 18), 1500000000000000000n);
  assert.equal(A.decToRaw("0.0000001", 6), null);
  assert.equal(A.decToRaw("-1", 6), null);
  assert.equal(A.decToRaw(".5", 2), 50n);
  for (const s of ["0.000001", "123456789.123456", "7"]) assert.equal(A.rawToDec(A.decToRaw(s, 6), 6), s);
  assert.equal(A.csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(A.toCsv(["a", "b"], [["x,y", "-1"]]), "a,b\nx y,'-1\n");
});

test("multicall: encode, decode, never mixes contracts, a failing group stays unknown", async () => {
  const calls = [{ to: "0x5", selector: "0x9", calldata: ["0x1"] }, { to: "0x6", selector: "0x9", calldata: [] }];
  assert.deepEqual(M.aggregateCalldata(calls), ["0x2", "0x5", "0x9", "0x1", "0x1", "0x6", "0x9", "0x0"]);
  assert.deepEqual(M.decodeAggregate(["0x10", "0x2", "0x2", "0x7", "0x0", "0x1", "0x3"], 2), [["0x7", "0x0"], ["0x3"]]);
  assert.throws(() => M.decodeAggregate(["0x10", "0x1"], 2));
  assert.equal(M.u256Of(["0x1", "0x1"]), (1n << 128n) + 1n);
  assert.equal(M.u256Of([]), null);
  const many = [...Array.from({ length: 120 }, (_, i) => ({ to: "0xa", selector: "0x9", calldata: [String(i)] })), { to: "0xb", selector: "0x9", calldata: [] }];
  const g = M.groupByContract(many);
  assert.deepEqual(g.map((x) => x.calls.length), [50, 50, 20, 1]);
  assert.ok(g.every((x) => new Set(x.calls.map((c) => c.to)).size === 1));
  // one token reverts: its reads are null, the others answer
  const out = await M.runGrouped(many, async (cd) => {
    if (BigInt(cd[1]) === 0xbn) throw new Error("reverted");
    const n = Number(BigInt(cd[0]));
    return ["0x1", "0x" + n.toString(16), ...Array.from({ length: n }, () => ["0x2", "0x5", "0x0"]).flat()];
  });
  assert.equal(out.filter((x) => x === null).length, 1);
  assert.equal(out[120], null);
  assert.deepEqual(out[0], ["0x5", "0x0"]);
  assert.equal(M.balanceRoundTrips(500, 4), 40);
});

test("balance checker: rows, totals with unread, CSV prints '-' for unknown", () => {
  const owners = [addr(1), addr(2)];
  const toks = [{ address: addr(10), symbol: "STRK", decimals: 18 }, { address: addr(11), symbol: "USDC", decimals: 6 }];
  const reads = B.balanceReads(owners, toks);
  assert.equal(reads.length, 4);
  assert.deepEqual(reads.map((r) => [r.to, r.calldata[0]]), [[addr(10), addr(1)], [addr(10), addr(2)], [addr(11), addr(1)], [addr(11), addr(2)]]);
  const rows = B.balanceRows(owners, toks, [["0xde0b6b3a7640000", "0x0"], null, ["0x1e8480", "0x0"], ["0x0", "0x0"]]);
  assert.deepEqual(rows[0].raws, [10n ** 18n, 2_000_000n]);
  assert.deepEqual(rows[1].raws, [null, 0n]);
  assert.deepEqual(B.totals(rows, toks), [{ raw: 10n ** 18n, unread: 1 }, { raw: 2_000_000n, unread: 0 }]);
  assert.equal(B.balancesCsv(rows, toks), `address,STRK,USDC\n${addr(1)},1,2\n${addr(2)},'-,0\n`);
  assert.deepEqual(B.sortRows(rows, 0).map((r) => r.address), [addr(1), addr(2)]);
  assert.deepEqual(B.sortRows([rows[1], rows[0]], 1).map((r) => r.address), [addr(1), addr(2)]);
});

test("approvals: reads, standing (unread never 'none'), revokes chunked, only zero approvals", () => {
  const tA = { address: addr(20), symbol: "AAA", decimals: 18 }, tB = { address: addr(21), symbol: "BBB", decimals: 6 };
  const known = [{ address: addr(30), label: "AVNU exchange", role: "avnu" }];
  const m = AP.mergeSpenders(known, ["0x1f", "nope", addr(30), ""]);
  assert.equal(m.spenders.length, 2);
  assert.deepEqual(m.bad, ["nope"]);
  assert.equal(AP.mergeSpenders([], Array.from({ length: 30 }, (_, i) => addr(100 + i))).spenders.length, AP.MAX_EXTRA_SPENDERS);
  const { calls, pairs } = AP.allowanceReads(ME, [tA, tB], m.spenders);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], { to: addr(20), selector: M.SEL_ALLOWANCE, calldata: [ME, addr(30)] });
  assert.throws(() => AP.allowanceReads("0xzz", [tA], m.spenders));
  const s = AP.standing(pairs, [0n, null, (1n << 128n) - 1n, 1n << 200n]);
  assert.equal(s.unread, 1);
  assert.equal(s.approvals.length, 2);
  assert.equal(s.approvals[0].unlimited, true);
  assert.equal(s.approvals[1].unlimited, false);
  const list = Array.from({ length: 45 }, (_, i) => ({ token: { address: addr(1000 + i) }, spender: { address: addr(30) } }));
  const batches = AP.revokeCalls(list);
  assert.deepEqual(batches.map((b) => b.length), [20, 20, 5]);
  assert.deepEqual(batches[0][0], { contract_address: addr(1000), entry_point: "approve", calldata: [addr(30), "0x0", "0x0"] });
  assert.ok(batches.every(AP.onlyRevokes));
  assert.equal(AP.onlyRevokes([{ contract_address: addr(1), entry_point: "approve", calldata: [addr(2), "0x1", "0x0"] }]), false);
  assert.equal(AP.onlyRevokes([{ contract_address: addr(1), entry_point: "transfer", calldata: [addr(2), "0x0", "0x0"] }]), false);
  assert.equal(AP.onlyRevokes([]), false);
});

test("approvals journal: old or malformed entries dropped, pending pairs held back", () => {
  const now = 1_000_000_000_000;
  const j = AP.pruneJournal([{ hash: "0xaa", keys: ["k1"], at: now - 1000 }, { hash: "bad", keys: [], at: now }, { hash: "0xbb", keys: ["k2"], at: now - AP.JOURNAL_TTL_MS - 1 }], now);
  assert.deepEqual(j.map((e) => e.hash), ["0xaa"]);
  assert.deepEqual([...AP.pendingKeys([{ hash: "0xaa", keys: ["k1", "k2"], at: now }, { hash: "0xcc", keys: ["k3"], at: now }], new Set(["0xcc"]))], ["k1", "k2"]);
});

test("sign policy: revokes to the contracts it knows sign without the sheet; others show it (AUTO_REVOKE_ROLES pinned)", async () => {
  const policy = VP.starkpadSignPolicy(ME);
  const { knownSpenders } = await import("../lib/client/starktools.ts");
  const spenders = knownSpenders();
  assert.ok(spenders.length >= 8);
  // every known spender is a contract the sign policy itself knows, under the same role
  const roles = new Map(Object.entries(policy.contracts).map(([a, r]) => [P.feltKey(a), r]));
  for (const s of spenders) assert.equal(roles.get(P.feltKey(s.address)), s.role, s.label);
  for (const s of spenders) {
    const [calls] = AP.revokeCalls([{ token: { address: addr(0x777) }, spender: s }]);
    const rv = P.reviewCalls(calls, policy);
    assert.equal(rv.auto, AP.AUTO_REVOKE_ROLES.has(s.role), `${s.label} (${s.role}): ${rv.reviews[0]?.why}`);
  }
  // a pasted contract: the sheet asks (proposed diff in docs/STARKTOOLS_PARITY_PLAN.md section 6)
  const [pasted] = AP.revokeCalls([{ token: { address: addr(0x777) }, spender: { address: addr(0x5555) } }]);
  assert.equal(P.reviewCalls(pasted, policy).auto, false);
  // a batch of revokes to auto roles stays auto as one transaction
  const auto = spenders.filter((s) => AP.AUTO_REVOKE_ROLES.has(s.role));
  const [batch] = AP.revokeCalls(auto.flatMap((s) => [{ token: { address: addr(0x777) }, spender: s }, { token: { address: addr(0x778) }, spender: s }]));
  assert.equal(P.reviewCalls(batch, policy).auto, true);
});

test("snapshot: market contracts and repeats out, exact split, multisend accepts the lines", () => {
  const hs = [{ address: addr(1), raw: "600" }, { address: addr(2), raw: "300" }, { address: S.DEAD, raw: "5000" }, { address: addr(3), raw: "100" }, { address: addr(1), raw: "600" }, { address: addr(4), raw: "0" }, { address: addr(9), raw: "50" }];
  const kept = S.eligible(hs, [addr(9)]);
  assert.deepEqual(kept.map((h) => h.address), [addr(1), addr(2), addr(3)]);
  for (const total of [1n, 7n, 1000n, 10n ** 18n + 3n]) {
    const sh = S.split(kept, total, "holding");
    assert.equal(sh.reduce((a, s) => a + s.raw, 0n), total, `holding ${total}`);
    const eq = S.split(kept, total, "equal");
    assert.equal(eq.reduce((a, s) => a + s.raw, 0n), total, `equal ${total}`);
  }
  assert.deepEqual(S.split(kept, 1000n, "holding").map((s) => s.raw), [600n, 300n, 100n]);
  assert.deepEqual(S.split(kept, 10n, "equal").map((s) => s.raw), [4n, 3n, 3n]);
  assert.deepEqual(S.split(kept, 0n, "equal"), []);
  assert.deepEqual(S.split([], 5n, "holding"), []);
  const sh = S.split(kept, 2_500_000n, "holding");
  const lines = S.multisendLines(sh, 6);
  const plan = BS.parseBulk(lines, 6);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.total, 2_500_000n);
  assert.match(S.snapshotCsv(sh, 18, 6), /^address,holds,amount\n/);
});

test("catalog: STARKPad copy only, no artificial-volume tools, links stay in STARKPad", () => {
  const all = C.STARK_TOOLS;
  assert.equal(new Set(all.map((t) => t.id)).size, all.length);
  for (const t of all) {
    const text = `${t.name} ${t.desc} ${t.cost} ${t.group}`;
    assert.doesNotMatch(text, /unipad|launchy|elysium/i, t.id);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, t.id);
    assert.doesNotMatch(text, /[–—]/, t.id);
    assert.doesNotMatch(text, /\b(?:volume bot|wash|meming|chart paint|rotate|two-sided)\b/i, t.id);
    assert.ok(t.tool || (t.href && t.href.startsWith("/starknet")), t.id);
  }
  assert.ok(C.starkToolById("balances") && C.starkToolById("approvals") && C.starkToolById("snapshot"));
  assert.equal(C.starkToolById("multisend"), null); // a linked page is not opened in place
  assert.equal(C.visibleTools({ starknetTools: false }).some((t) => t.id === "wallets"), false);
  assert.equal(C.visibleTools({ starknetTools: true }).some((t) => t.id === "wallets"), true);
});

test("flag gate, nav behind the flag, and the new files keep the brand and key rules", () => {
  assert.match(read("lib/starknet/starktools/flag.ts"), /NEXT_PUBLIC_STARKTOOLS === "1"/);
  const page = read("app/(site)/starknet/tools/page.tsx");
  assert.match(page, /if \(!STARKTOOLS\) notFound\(\)/);
  assert.match(read("app/(site)/starknet/page.tsx"), /\{STARKTOOLS && <Link role="menuitem" href="\/starknet\/tools"/);
  const files = ["components/starknet/starktools/StarkToolsHub.tsx", "components/starknet/starktools/BalanceChecker.tsx", "components/starknet/starktools/ApprovalsTool.tsx", "components/starknet/starktools/HolderSnapshot.tsx", "app/(site)/starknet/tools/page.tsx"];
  for (const f of files) {
    const src = read(f);
    // user-facing text: JSX text and string literals (comments may name the plan)
    const visible = src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(visible, /UniPad|Launchy|Elysium/, f);
    assert.doesNotMatch(visible, /\p{Extended_Pictographic}/u, f);
    assert.doesNotMatch(visible, /privateKey|mnemonic|secretKey/, f);
    assert.doesNotMatch(visible, /console\.(log|info|debug)/, f);
  }
  // the only thing the approvals tool signs is a zero approval, checked right before signing
  assert.match(read("components/starknet/starktools/ApprovalsTool.tsx"), /if \(!onlyRevokes\(calls\)\)/);
  // a row shows revoked only after the receipt and a fresh read of 0
  assert.match(read("components/starknet/starktools/ApprovalsTool.tsx"), /u256Of\(again\[k\]\) === 0n/);
});
