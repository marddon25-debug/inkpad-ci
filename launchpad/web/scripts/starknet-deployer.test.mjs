// One deployer per Starknet token for the holders list's single DEV tag (owner 2026-12-14: "only label deployer .. i
// don't see the deployer wallet labeled on starkpad"). The tag read only a STARKPad pool launch's creator, so Launchy,
// Qubyt, curve and featured tokens had none. Now lib/server/starknet/deployer.ts resolves one for every token (launch
// record first, else the deploy transaction's real sender), cached for good, and the terminal payload carries it.
// Measured on mainnet 2026-12-14: CUIT 0x02dae171..bb44 and $STARKPAD 0x06c91769..3ae5 (Launchy factory creator() and
// their deploy transaction's sender agree), QBYT 0x0705a670..388d (its Qubyt launcher's record; the deploy transaction
// was sent by 0x042f0772..1f20, which paid the launcher for it).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(WEB + p, "utf8");

const PROBE = `
const D = await import(${JSON.stringify(WEB + "lib/server/starknet/deployer.ts")});
const { hash } = await import("starknet");
const sel = (n) => hash.getSelectorFromName(n);
const ACC = "0x0705a670b682eb377b39e4a33f7d6641e705c202e09d82f1251502b72ab7388d";
const RELAYER = "0x042f07722e69f59173f15256970262b9f236d35d16c4b704cbe61a8c42d41f20";
const plain = D.realSender({ type: "INVOKE", sender_address: RELAYER, calldata: ["0x1", "0x7a8463", sel("launch"), "0x1", "0x5"] });
const outside = D.realSender({ type: "INVOKE", sender_address: RELAYER, calldata: ["0x2", "0x123", sel("transfer"), "0x2", "0x1", "0x2", ACC, sel("execute_from_outside_v2"), "0x1", "0x9"] });
const declare = D.realSender({ type: "DECLARE", sender_address: RELAYER });
// bisection: deployed at block 19,069,470 of a 20,000,000 head
const at = (b) => async (_t, n) => n >= b;
const found = await D.deployBlock("0x1", 20_000_000, at(19_069_470));
let calls = 0;
const counted = await D.deployBlock("0x1", 20_000_000, async (_t, n) => (calls++, n >= 5));
const pruned = await D.deployBlock("0x1", 20_000_000, async (_t, n) => (n < 1_000_000 ? null : true));
const absent = await D.deployBlock("0x1", 20_000_000, async () => false);
// a recorded creator answers without any read (fetch would fail: no network here)
globalThis.fetch = async () => { throw new Error("no network in tests"); };
const fromLaunch = await D.deployerOf("0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779", { launchCreator: "0x6c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5" });
const cached = D.deployerCached("0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779");
// nothing readable: unknown (null), never a guess, and the page waits at most waitMs
const t0 = Date.now();
const unknown = await D.deployerOf("0x0123", {}, 300);
console.log(JSON.stringify({ plain, outside, declare, found, counted, calls, pruned, absent, fromLaunch, cached, unknown, waited: Date.now() - t0 }));
`;

test("deployer: the real sender (relayer-carried outside executions resolve to the account), the deploy block by bisection, records first, unknown = null", () => {
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "inherit"], timeout: 90_000,
  });
  const o = JSON.parse(raw.trim().split("\n").pop());
  assert.equal(o.plain, "0x042f07722e69f59173f15256970262b9f236d35d16c4b704cbe61a8c42d41f20");
  assert.equal(o.outside, "0x0705a670b682eb377b39e4a33f7d6641e705c202e09d82f1251502b72ab7388d", "an outside execution names its account, not the relayer");
  assert.equal(o.declare, null);
  assert.equal(o.found, 19_069_470);
  assert.equal(o.counted, 5);
  assert.ok(o.calls <= 27, `bisection stays small (${o.calls} reads)`);
  assert.equal(o.pruned, null, "a node that can't answer for old blocks gives no deployer (never a guess)");
  assert.equal(o.absent, null);
  assert.equal(o.fromLaunch, "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5");
  assert.equal(o.cached, o.fromLaunch);
  assert.equal(o.unknown, null);
  assert.ok(o.waited < 2_000, `the page never waits on a slow resolution (${o.waited} ms)`);
});

test("deployer: order of sources, kept for good, background lane; served in the terminal payload; one DEV tag in holders", () => {
  const d = read("lib/server/starknet/deployer.ts");
  assert.match(d, /\[\["launchy", launchyCreator\], \["qubyt", qubytCreator\], \["curve", curveCreator\]\]/);
  assert.match(d, /if \(!takeBisect\(\)\) return retrySoon\("capped"\);/);
  assert.match(d, /`starknet:deployer:v1:\$\{t\}`/);
  assert.match(d, /snBackground\(\(\) => resolve\(token\)\)/);
  assert.match(d, /if \(hit && \(hit\.d \|\| Date\.now\(\) - hit\.at < UNKNOWN_TTL_MS\)\) return hit\.d;/);
  const t = read("lib/server/terminal.ts");
  assert.match(t, /deployer\?: string;/);
  assert.match(t, /deployerOf\(address, \{ launchCreator: l\?\.creator \}\)/);
  assert.match(t, /\.\.\.\(deployer \? \{ deployer \} : \{\}\),/);
  assert.match(t, /deployerCached\(address\)/);
  const pg = read("app/(site)/terminal/[address]/page.tsx");
  assert.match(pg, /const snDeployer = starknet \? d\?\.deployer \|\| d\?\.starknetLaunch\?\.creator \|\| "" : "";/);
  assert.match(pg, /deployer=\{snDeployer \|\| undefined\}/);
  assert.match(pg, /\{snDeployer && canonical\(h\.address\) === canonical\(snDeployer\) && <span/);
  const ah = read("components/starknet/AllHolders.tsx");
  assert.equal((ah.match(/>DEV</g) ?? []).length, 1, "AllHolders still tags one wallet only");
});

const CAP = `
const D = await import(${JSON.stringify(WEB + "lib/server/starknet/deployer.ts")});
const store = new Map(); let saves = 0;
D.deps.load = async (k) => store.get(k) ?? null;
D.deps.save = async (k, v) => (saves++, store.set(k, v));
let live = 0, peak = 0, bisects = 0;
const slow = (v) => async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 150)); live--; return v; };
D.deps.records = [["rec", slow(null)]];
D.deps.bisect = async (t) => (bisects++, "0x" + t.slice(-4));
const tok = (i) => "0x" + (0x1000 + i).toString(16);
// 1) a crawler opens 30 token pages at once: only 2 resolutions run; the rest answer unknown at once
const first = await Promise.all(Array.from({ length: 30 }, (_, i) => D.deployerOf(tok(i), {}, 1000)));
const resolvedNow = first.filter(Boolean).length;
// 2) the per-minute bisect budget: 25 tokens resolved one after another, 20 bisect, 5 come back unknown (not stored)
D.resetDeployerForTests(); store.clear(); saves = 0; bisects = 0;
D.deps.records = [["rec", async () => null]];
const seq = [];
for (let i = 0; i < 25; i++) seq.push(await D.deployerOf(tok(100 + i), {}, 1000));
const cappedUnknown = seq.filter((x) => x === null).length;
const storedUnknown = [...store.values()].filter((e) => e.d === null).length;
// 3) a record lookup needs no bisect budget: with the budget spent, a record still answers
D.deps.records = [["rec", async () => "0xabc"]];
const recordWhileCapped = await D.deployerOf(tok(500), {}, 1000);
// 4) a capped token is asked again later (RETRY_MS), not kept as unknown for 6 h
const again = D.takeBisect(Date.now() + 61_000);
console.log(JSON.stringify({ peak, resolvedNow, bisects, cappedUnknown, storedUnknown, saves, recordWhileCapped, again, MAX: [D.MAX_RUNNING, D.MAX_BISECTS_PER_MIN, D.RETRY_MS] }));
`;

test("deployer caps: 2 resolutions at a time, 20 new deploy-tx bisects a minute; over the cap unknown (no label), not stored, asked again; records outside the bisect cap", () => {
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", CAP], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "inherit"], timeout: 90_000,
  });
  const o = JSON.parse(raw.trim().split("\n").pop());
  assert.deepEqual(o.MAX, [2, 20, 60_000]);
  assert.equal(o.peak, 2, "never more than 2 resolutions running");
  assert.equal(o.resolvedNow, 2, "30 pages at once: 2 resolve, 28 show no label for now");
  assert.equal(o.bisects, 20, "20 deploy-tx bisects in the minute, no more");
  assert.equal(o.cappedUnknown, 5);
  assert.equal(o.storedUnknown, 0, "a capped answer is never stored as unknown");
  assert.equal(o.saves, 21, "20 bisect answers + the record answer stored; capped ones not");
  assert.equal(o.recordWhileCapped, "0x" + "abc".padStart(64, "0"), "a record lookup answers while the bisect budget is spent");
  assert.equal(o.again, true, "the budget frees after a minute");
});
